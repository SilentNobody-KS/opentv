import { BRAND } from '../../shared/brand.ts';
import { reserveH3 } from '../storage-maintenance.ts';
import { runCommand as execFileAsync, spawnManaged as spawn, stopChild } from '../child-processes.ts';
import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync } from 'node:fs';
import { bundledH3, bundledMediaEnv, computeH3cDimensions, hasBundledH3, verifyBundledH3 } from './h3-runtime.ts';
import { receiptPath, verifiedWeights } from '../../scripts/local-h3/weights.mjs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import {
  buildH3NcnnArgs,
  computeH3NcnnDimensions,
  generateViaH3NcnnCli,
  hasH3NcnnWeights,
  resolveH3NcnnConfig,
  testH3NcnnConnection,
  verifyH3NcnnEngine,
} from './h3-ncnn.ts';
import {
  DEFAULT_TELA_URL,
  generateViaTelaImage,
  generateViaTelaVideo,
  isTelaEndpointUrl,
  pickTelaCheckpointId,
  testTelaConnection,
  validateHttpEndpointUrl,
} from './h3-tela.ts';
import { buildLocalVideoModels } from './local-video-models.ts';
export { buildH3NcnnArgs, computeH3NcnnDimensions, hasH3NcnnWeights, resolveH3NcnnConfig };
export { DEFAULT_TELA_URL, isTelaEndpointUrl, pickTelaCheckpointId, validateHttpEndpointUrl };
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { LocalH3DoctorReport, ModelDescriptor, ProviderConfig, ProviderTestResult } from '../../shared/types.ts';
import { buildProviderConnectionFailure, extractSafeEndpointTarget } from '../../shared/provider-errors.ts';


export const DEFAULT_LOCAL_H3_URL = 'http://127.0.0.1:8188';
export type LocalVideoEngine = 'freevideo' | 'comfyui' | 'sglang' | 'tela' | 'h3c' | 'h3-ncnn';

export interface LocalMediaOutput {
  buffer: Buffer;
  mimeType: string;
  sourceUrl?: string;
}

export interface LocalVideoGenerationOptions {
  baseUrl?: string;
  apiKey?: string;
  notes?: string;
  model: string;
  prompt: string;
  image?: string | Buffer;
  lastImage?: string | Buffer;
  referenceImages?: Array<string | Buffer>;
  duration?: number;
  resolution?: string;
  aspectRatio?: string;
  seed?: number;
  signal?: AbortSignal;
  onProgress?: (status: string) => void | Promise<void>;
}

export interface LocalImageGenerationOptions {
  baseUrl?: string;
  apiKey?: string;
  notes?: string;
  model: string;
  prompt: string;
  negativePrompt?: string;
  aspectRatio?: string;
  resolution?: string;
  referenceImages?: Array<string | Buffer>;
  seed?: number;
  signal?: AbortSignal;
  onProgress?: (status: string) => void | Promise<void>;
}

export interface LocalGenerationResult {
  outputs: LocalMediaOutput[];
  predictionId?: string;
}

const DOCTOR_CACHE_TTL_MS = 15_000;
let doctorCache: { repoRoot: string; fetchedAt: number; report: LocalH3DoctorReport } | null = null;

export function clearLocalH3DoctorCache(): void {
  doctorCache = null;
}

function parseNotesMap(notes?: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!notes) return out;
  for (const part of notes.split(/[;\n]+/)) {
    const trimmed = part.trim();
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim().toLowerCase();
    const value = trimmed.slice(eq + 1).trim();
    if (key && value) {
      out[key] = value;
    }
  }
  return out;
}

function cleanHttpBaseUrl(baseUrl?: string): string {
  const trimmed = (baseUrl || DEFAULT_LOCAL_H3_URL).trim().replace(/\/+$/, '');
  return trimmed || DEFAULT_LOCAL_H3_URL;
}

function buildAuthHeaders(apiKey?: string, extra: Record<string, string> = {}): Record<string, string> {
  const headers: Record<string, string> = {
    'User-Agent': 'OpenTV/1.0',
    ...extra,
  };
  if (apiKey?.trim()) {
    headers.Authorization = `Bearer ${apiKey.trim()}`;
  }
  return headers;
}

function withTimeout(signal: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  const t = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, t]) : t;
}

/** 本地脚本管家（Butler）HTTP 地址；后端只触发管家拉起，引擎进程归管家托管。 */
const BUTLER_URL = 'http://127.0.0.1:8960';

/**
 * 渠道引擎 → 管家 services.json 条目 id 映射。
 * 也可在 provider.notes 里用 `butler=<id>` 显式覆盖。
 */
function butlerServiceId(engine: string, notes?: string): string | undefined {
  const note = parseNotesMap(notes);
  if (note.butler) return note.butler;
  const map: Record<string, string> = {
    freevideo: 'ui_freevideo',
    comfyui: 'comfyui',
  };
  return map[engine];
}

/**
 * VRAM handoff between the local chat model (llama.cpp) and the render engine.
 * Opt-in per channel via notes `vram=swap; llmurl=http://127.0.0.1:8080`.
 * 12 GB cards cannot hold Qwen3.6-35B and a MiniMax H3 video graph at once,
 * so the chat model is unloaded before a render and pulled back afterwards.
 */
const BUTLER_LLAMA_SERVICE_ID = 'llama';
const DEFAULT_LOCAL_LLM_URL = 'http://127.0.0.1:8080';
const VRAM_RELEASE_TIMEOUT_MS = 60_000;
const VRAM_RESTORE_TIMEOUT_MS = 300_000;

async function butlerCall(id: string, action: 'start' | 'stop', signal?: AbortSignal): Promise<boolean> {
  try {
    const res = await fetch(`${BUTLER_URL}/api/action`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id, action }),
      signal: withTimeout(signal, 10_000),
    });
    return res.ok;
  } catch {
    // fail-open: a missing butler must not break renders that can already run.
    return false;
  }
}

async function localModelOnline(llmUrl: string, signal?: AbortSignal): Promise<boolean> {
  try {
    const res = await fetch(`${llmUrl.replace(/\/+$/, '')}/v1/models`, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: withTimeout(signal, 3_000),
    });
    return res.ok;
  } catch {
    // fail-open: an unreachable model server reads as "not loaded".
    return false;
  }
}

async function freeComfyMemory(
  baseUrl: string,
  apiKey: string | undefined,
  signal?: AbortSignal,
): Promise<void> {
  try {
    await fetch(`${baseUrl}/free`, {
      method: 'POST',
      headers: buildAuthHeaders(apiKey, { 'Content-Type': 'application/json' }),
      body: JSON.stringify({ unload_models: true, free_memory: true }),
      signal: withTimeout(signal, 20_000),
    });
  } catch {
    // fail-open: memory release after a finished render is best effort.
  }
}

async function releaseVramForRender(
  llmUrl: string,
  signal?: AbortSignal,
  onProgress?: (status: string) => void | Promise<void>,
): Promise<void> {
  if (!(await localModelOnline(llmUrl, signal))) return;
  await onProgress?.('Rendering needs the GPU: unloading the local chat model first...');
  await butlerCall(BUTLER_LLAMA_SERVICE_ID, 'stop', signal);
  const deadline = Date.now() + VRAM_RELEASE_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (!(await localModelOnline(llmUrl, signal))) return;
    await delay(1_000, undefined, { signal });
  }
  throw new Error(
    'The local chat model is still holding VRAM; stop it before starting a local render.',
  );
}

async function restoreVramAfterRender(
  baseUrl: string,
  apiKey: string | undefined,
  llmUrl: string,
  signal?: AbortSignal,
  onProgress?: (status: string) => void | Promise<void>,
): Promise<void> {
  await freeComfyMemory(baseUrl, apiKey, signal);
  if (await localModelOnline(llmUrl, signal)) return;
  await onProgress?.('Render done, reloading the local chat model...');
  const started = await butlerCall(BUTLER_LLAMA_SERVICE_ID, 'start', signal);
  if (!started) return;
  const deadline = Date.now() + VRAM_RESTORE_TIMEOUT_MS;
  while (Date.now() < deadline) {
    await delay(3_000, undefined, { signal });
    if (await localModelOnline(llmUrl, signal)) {
      await onProgress?.('Local chat model is back online');
      return;
    }
  }
  await onProgress?.('Local chat model did not come back in time; restart it from the butler console.');
}

async function probeEngineReady(
  baseUrl: string,
  apiKey?: string,
  signal?: AbortSignal,
): Promise<boolean> {
  try {
    const res = await fetch(`${baseUrl}/system_stats`, {
      method: 'GET',
      headers: buildAuthHeaders(apiKey, { Accept: 'application/json' }),
      signal: withTimeout(signal, 4_000),
    });
    return res.ok;
  } catch {
    // fail-open: probe failure reads as the engine being offline; no error to surface here
    return false;
  }
}

/**
 * 提交任务前确保本地引擎在线：先探测 /system_stats，离线则经脚本管家拉起对应条目，
 * 轮询直到就绪。管家不可用、无映射条目或超时都不阻断流程，交回原生成路径报离线错误。
 */
async function ensureLocalEngineStarted(
  engine: string,
  baseUrl: string,
  notes: string | undefined,
  apiKey: string | undefined,
  signal: AbortSignal | undefined,
  onProgress?: (message: string) => void,
): Promise<void> {
  if (await probeEngineReady(baseUrl, apiKey, signal)) return;

  const svcId = butlerServiceId(engine, notes);
  if (!svcId) return;

  onProgress?.(`本地引擎离线，经脚本管家拉起 ${svcId}…`);
  try {
    await fetch(`${BUTLER_URL}/api/action`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: svcId, action: 'start' }),
      signal: withTimeout(signal, 10_000),
    });
  } catch {
    // fail-open: butler unreachable or start request failed; fall through to the normal offline error
    return;
  }

  const deadline = Date.now() + 150_000;
  while (Date.now() < deadline) {
    await delay(3_000, undefined, { signal });
    if (await probeEngineReady(baseUrl, apiKey, signal)) {
      onProgress?.('本地引擎已就绪');
      return;
    }
  }
}

export function detectLocalVideoEngine(
  provider: Pick<ProviderConfig, 'baseUrl' | 'notes'>,
): LocalVideoEngine {
  const notesMap = parseNotesMap(provider.notes);
  const explicit = notesMap.engine?.toLowerCase();
  if (
    explicit === 'freevideo' ||
    explicit === 'comfyui' ||
    explicit === 'sglang' ||
    explicit === 'tela' ||
    explicit === 'h3c' ||
    explicit === 'h3-ncnn'
  ) {
    return explicit;
  }

  const rawUrl = (provider.baseUrl || '').trim();
  const lowerUrl = rawUrl.toLowerCase();
  if (lowerUrl.startsWith('h3c://')) return 'h3c';
  if (lowerUrl.startsWith('h3ncnn://')) return 'h3-ncnn';
  if (isTelaEndpointUrl(rawUrl)) return 'tela';
  if (
    lowerUrl.includes(':30000') ||
    lowerUrl.includes(':8000') ||
    lowerUrl.endsWith('/v1') ||
    lowerUrl.includes('/v1/')
  ) {
    return 'sglang';
  }

  const lowerNotes = (provider.notes || '').toLowerCase();
  if (lowerNotes.includes('h3-ncnn') || lowerNotes.includes('h3ncnnbin=')) return 'h3-ncnn';
  if (lowerNotes.includes('h3.c') || lowerNotes.includes('h3cbin=')) return 'h3c';
  if (lowerNotes.includes('tela')) return 'tela';
  if (lowerNotes.includes('sglang')) return 'sglang';
  if (lowerNotes.includes('comfyui')) return 'comfyui';
  return 'freevideo';
}

export function listLocalVideoModels(provider: ProviderConfig): ModelDescriptor[] {
  return buildLocalVideoModels(provider, detectLocalVideoEngine(provider));
}

function resolveH3cPaths(baseUrl?: string, notes?: string): { bin: string; modelDir: string } {
  const notesMap = parseNotesMap(notes);
  const exeName = process.platform === 'win32' ? 'h3.exe' : 'h3';
  const defaultInstallDir = path.join(os.homedir(), '.opentv', 'local-h3');

  // v0.1.2 registered the locally built CLI and its sibling model directory
  // together. Never infer this opt-in from a stray binary or a missing receipt.
  const bundled = hasBundledH3();
  if (bundled && notesMap.h3cmodeldir && path.isAbsolute(notesMap.h3cmodeldir)) {
    const root = path.dirname(path.dirname(notesMap.h3cmodeldir));
    const legacy = path.join(root, 'h3.c', 'h3');
    if (notesMap.h3cbin === legacy && notesMap.h3cmodeldir === path.join(root, 'models', 'MiniMax-H3') &&
        baseUrl === 'h3c://' + notesMap.h3cmodeldir) {
      const options = { throwIfNoEntry: false } as const;
      const install = lstatSync(root, options);
      const cli = lstatSync(path.dirname(legacy), options);
      const info = lstatSync(legacy, options);
      const uid = process.getuid?.();
      // Even a dangling receipt link means this isn't a receipt-free installation.
      if (install?.isDirectory() && cli?.isDirectory() && info?.isFile() && info.nlink === 1 && (info.mode & 0o111) &&
          (uid === undefined || [install, cli, info].every(entry => entry.uid === uid && !(entry.mode & 0o002))) &&
          !lstatSync(receiptPath(root), options)) {
        return { bin: legacy, modelDir: notesMap.h3cmodeldir };
      }
    }
  }
  const binCandidates = [
    bundled ? bundledH3 : undefined,
    notesMap.h3cbin,
    path.join(defaultInstallDir, 'h3.c', exeName),
    path.join(os.homedir(), 'h3.c', exeName),
  ].filter((v): v is string => Boolean(v));

  let bin = binCandidates.find((p) => existsSync(p)) || notesMap.h3cbin || 'h3';

  let modelDir = notesMap.h3cmodeldir || '';
  if (!modelDir && baseUrl?.toLowerCase().startsWith('h3c://')) {
    modelDir = baseUrl.slice('h3c://'.length);
  }
  if (!modelDir) {
    modelDir = path.join(defaultInstallDir, 'models', 'MiniMax-H3');
  }

  return { bin, modelDir };
}

export async function testLocalVideoConnection(
  provider: ProviderConfig,
): Promise<ProviderTestResult> {
  const startedAt = Date.now();
  const engine = detectLocalVideoEngine(provider);
  const modelCount = listLocalVideoModels(provider).length;

  try {
    if (engine === 'h3c') {
      const { bin, modelDir } = resolveH3cPaths(provider.baseUrl, provider.notes);
      if (bin === bundledH3) {
        await verifyBundledH3();
        if (!verifiedWeights(path.join(os.homedir(), '.opentv', 'local-h3'), modelDir)) {
          return { ok: false, message: 'Verify FL2VA weights in Local H3 settings.' };
        }
      }
      try {
        await execFileAsync(bin, ['--help'], { timeout: 5_000 });
      } catch (err: unknown) {
        const execErr = err as { code?: string | number; stdout?: string; stderr?: string };
        // Many C CLIs print usage on --help and exit with code 1; only fail if ENOENT / spawn failure
        if (execErr?.code === 'ENOENT' || (!execErr?.stdout && !execErr?.stderr)) {
          return {
            ok: false,
            message: 'h3.c binary not runnable. Run setup-h3.sh --engine h3c first.',
            latencyMs: Date.now() - startedAt,
          };
        }
      }
      const weightsPresent = existsSync(modelDir);
      return {
        ok: true,
        message: weightsPresent
          ? 'h3.c ready'
          : 'h3.c binary ready, model directory not found yet.',
        modelCount,
        latencyMs: Date.now() - startedAt,
      };
    }

    if (engine === 'h3-ncnn') return testH3NcnnConnection(provider, modelCount, startedAt);
    if (engine === 'tela') return testTelaConnection(provider, modelCount, startedAt);

    const baseUrl = cleanHttpBaseUrl(provider.baseUrl);
    const safeTarget = extractSafeEndpointTarget(baseUrl);
    const targetSuffix = safeTarget ? ` (${safeTarget})` : '';
    if (engine === 'sglang') {
      const modelsUrl = baseUrl.endsWith('/v1') ? `${baseUrl}/models` : `${baseUrl}/v1/models`;
      const res = await fetch(modelsUrl, {
        method: 'GET',
        headers: buildAuthHeaders(provider.apiKey, { Accept: 'application/json' }),
        signal: AbortSignal.timeout(5_000),
      });
      if (!res.ok) {
        return {
          ok: false,
          message: `SGLang endpoint returned HTTP ${res.status}${targetSuffix}`,
          latencyMs: Date.now() - startedAt,
        };
      }
      const json = (await res.json().catch(() => null)) as { data?: unknown[] } | null;
      const remoteCount = Array.isArray(json?.data) ? json.data.length : undefined;
      return {
        ok: true,
        message:
          remoteCount !== undefined
            ? `Connected to SGLang local video server (${remoteCount} server models)`
            : 'Connected to SGLang local video server',
        modelCount: Math.max(modelCount, remoteCount ?? 0),
        latencyMs: Date.now() - startedAt,
      };
    }

    // FreeVideo / ComfyUI
    const res = await fetch(`${baseUrl}/system_stats`, {
      method: 'GET',
      headers: buildAuthHeaders(provider.apiKey, { Accept: 'application/json' }),
      signal: AbortSignal.timeout(5_000),
    });
    if (!res.ok) {
      return {
        ok: false,
        message: `${engine} endpoint returned HTTP ${res.status}${targetSuffix}`,
        latencyMs: Date.now() - startedAt,
      };
    }
    const stats = (await res.json().catch(() => null)) as {
      system?: { comfyui_version?: string };
      devices?: Array<{ name?: string }>;
    } | null;
    const device = stats?.devices?.[0]?.name;
    const ver = stats?.system?.comfyui_version;
    const meta = [ver ? `v${ver}` : null, device || null].filter(Boolean).join(' · ');
    return {
      ok: true,
      message: `Connected to local ${engine === 'freevideo' ? 'FreeVideo' : 'ComfyUI'}${meta ? ` (${meta})` : ''}`,
      modelCount,
      latencyMs: Date.now() - startedAt,
    };
  } catch (err) {
    return buildProviderConnectionFailure(err, {
      providerKind: 'local-video',
      baseUrl: cleanHttpBaseUrl(provider.baseUrl),
      apiKey: provider.apiKey,
      latencyMs: Date.now() - startedAt,
    });
  }
}

function computeDimensions(
  aspectRatio?: string,
  resolution?: string,
): { width: number; height: number } {
  const shortSide = resolution === '480p' ? 480 : resolution === '1080p' ? 1080 : 720;
  const round16 = (n: number) => Math.max(256, Math.round(n / 16) * 16);

  switch (aspectRatio) {
    case '9:16':
      return { width: round16(shortSide), height: round16((shortSide * 16) / 9) };
    case '1:1':
      return { width: round16(shortSide), height: round16(shortSide) };
    case '4:3':
      return { width: round16((shortSide * 4) / 3), height: round16(shortSide) };
    case '3:4':
      return { width: round16(shortSide), height: round16((shortSide * 4) / 3) };
    case '16:9':
    default:
      return { width: round16((shortSide * 16) / 9), height: round16(shortSide) };
  }
}

async function resolveInputMedia(
  input: string | Buffer,
  fallbackName: string,
  signal?: AbortSignal,
): Promise<{ buffer: Buffer; filename: string; mimeType: string }> {
  if (Buffer.isBuffer(input)) {
    return { buffer: input, filename: fallbackName, mimeType: 'image/png' };
  }
  const trimmed = input.trim();
  if (trimmed.startsWith('data:')) {
    const match = /^data:([^;,]+);base64,(.+)$/i.exec(trimmed);
    if (!match) throw new Error('Invalid data URL for local video input media');
    const mimeType = match[1];
    const ext = mimeType.includes('jpeg') || mimeType.includes('jpg') ? 'jpg' : mimeType.includes('webp') ? 'webp' : 'png';
    return {
      buffer: Buffer.from(match[2], 'base64'),
      filename: `${path.parse(fallbackName).name}.${ext}`,
      mimeType,
    };
  }
  if (/^https?:\/\//i.test(trimmed)) {
    const res = await fetch(trimmed, { signal: withTimeout(signal, 30_000) });
    if (!res.ok) throw new Error(`Failed to fetch input media (${res.status}): ${trimmed}`);
    const mimeType = res.headers.get('content-type')?.split(';')[0]?.trim() || 'image/png';
    return {
      buffer: Buffer.from(await res.arrayBuffer()),
      filename: fallbackName,
      mimeType,
    };
  }
  // Local file path
  const buf = await readFile(trimmed);
  const ext = path.extname(trimmed).toLowerCase();
  const mimeType = ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg' : ext === '.webp' ? 'image/webp' : 'image/png';
  return {
    buffer: buf,
    filename: path.basename(trimmed) || fallbackName,
    mimeType,
  };
}

function inferMimeTypeFromFilename(filename: string, fallback = 'video/mp4'): string {
  const ext = path.extname(filename).toLowerCase();
  if (ext === '.mp4') return 'video/mp4';
  if (ext === '.webm') return 'video/webm';
  if (ext === '.mov') return 'video/quicktime';
  if (ext === '.gif') return 'image/gif';
  if (ext === '.png') return 'image/png';
  if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg';
  if (ext === '.webp') return 'image/webp';
  return fallback;
}

async function uploadComfyImage(
  baseUrl: string,
  apiKey: string | undefined,
  media: string | Buffer,
  fallbackName: string,
  signal?: AbortSignal,
  subfolder?: string,
): Promise<string> {
  const resolved = await resolveInputMedia(media, fallbackName, signal);
  const form = new FormData();
  const uint8 = new Uint8Array(resolved.buffer);
  form.append('image', new Blob([uint8], { type: resolved.mimeType }), resolved.filename);
  form.append('type', 'input');
  form.append('overwrite', 'true');
  if (subfolder) form.append('subfolder', subfolder);

  const res = await fetch(`${baseUrl}/upload/image`, {
    method: 'POST',
    headers: buildAuthHeaders(apiKey),
    body: form,
    signal: withTimeout(signal, 60_000),
  });
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`ComfyUI /upload/image failed (HTTP ${res.status}): ${errText.slice(0, 300)}`);
  }
  const json = (await res.json().catch(() => null)) as { name?: string; subfolder?: string } | null;
  if (!json?.name) {
    throw new Error('ComfyUI /upload/image returned no filename');
  }
  return json.subfolder ? `${json.subfolder}/${json.name}` : json.name;
}

/**
 * Load a user-provided /prompt graph template and substitute {{PLACEHOLDER}} tokens.
 * Template source: channel notes `workflow=<path|inline-json>`, then OPENTV_LOCAL_H3_WORKFLOW.
 */
async function loadCustomWorkflowTemplate(
  vars: Record<string, string | number>,
  templatePath?: string,
): Promise<Record<string, unknown> | null> {
  const spec = templatePath?.trim() || process.env.OPENTV_LOCAL_H3_WORKFLOW?.trim();
  if (!spec) return null;

  let rawText = spec;
  if (!spec.startsWith('{')) {
    const candidates = [spec, path.resolve(spec)];
    const found = candidates.find((candidate) => existsSync(candidate));
    if (!found) {
      throw new Error(`Local video workflow template not found: ${spec}`);
    }
    rawText = await readFile(found, 'utf8');
  }

  let substituted = rawText;
  for (const [key, val] of Object.entries(vars)) {
    const token = `{{${key}}}`;
    const replacement = typeof val === 'number' ? String(val) : JSON.stringify(val).slice(1, -1);
    substituted = substituted.split(token).join(replacement);
  }
  return JSON.parse(substituted) as Record<string, unknown>;
}

/**
 * Drop LoadImage nodes whose source medium was not provided (no first frame, no
 * reference image) together with every input edge pointing at them, so a single
 * template can serve text-to-video, image-to-video and first/last-frame runs.
 */
function pruneUnboundLoadImages(graph: Record<string, unknown>): void {
  const dead = new Set<string>();
  for (const [id, node] of Object.entries(graph)) {
    const typed = node as { class_type?: string; inputs?: Record<string, unknown> } | null;
    if (typed?.class_type !== 'LoadImage') continue;
    const image = typed.inputs?.image;
    if (typeof image !== 'string' || image.trim() === '') dead.add(id);
  }
  if (dead.size === 0) return;
  for (const id of dead) delete graph[id];
  for (const node of Object.values(graph)) {
    const inputs = (node as { inputs?: Record<string, unknown> } | null)?.inputs;
    if (!inputs) continue;
    for (const [key, value] of Object.entries(inputs)) {
      if (Array.isArray(value) && typeof value[0] === 'string' && dead.has(value[0])) {
        delete inputs[key];
        continue;
      }
      // Multi-link inputs hold a list of [nodeId, outputIndex] pairs (reference image stacks).
      if (Array.isArray(value) && value.some((entry) => Array.isArray(entry))) {
        const kept = value.filter(
          (entry) => !(Array.isArray(entry) && typeof entry[0] === 'string' && dead.has(entry[0])),
        );
        inputs[key] = kept;
        continue;
      }
      // Autogrow inputs map slot names to links (`ref_images: { ref_image_0: [id, out] }`).
      if (value && typeof value === 'object' && !Array.isArray(value)) {
        const slots = Object.entries(value as Record<string, unknown>);
        if (slots.length && slots.every(([, slot]) => Array.isArray(slot))) {
          const kept = slots.filter(
            ([, slot]) => !(typeof (slot as unknown[])[0] === 'string' && dead.has((slot as string[])[0])),
          );
          if (kept.length) inputs[key] = Object.fromEntries(kept);
          else delete inputs[key];
        }
      }
    }
  }
}

// MiniMax H3 graphs require multiples of 32 on both axes.
function snapToH3Grid(value: number): number {
  return Math.max(256, Math.round(value / 32) * 32);
}

async function buildComfyVideoWorkflow(opts: {
  baseUrl: string;
  apiKey?: string;
  notes?: string;
  templatePath?: string;
  model: string;
  prompt: string;
  width: number;
  height: number;
  frames: number;
  fps: number;
  seed: number;
  firstFrameName?: string;
  lastFrameName?: string;
  refImageNames: string[];
  unetOverride?: string;
  steps?: number;
  signal?: AbortSignal;
}): Promise<Record<string, unknown>> {
  const custom = await loadCustomWorkflowTemplate(
    {
      PROMPT: opts.prompt,
      MODEL: opts.model,
      UNET: opts.unetOverride || 'minimax_h3_ref2va_pruned_int8_convrot.safetensors',
      WIDTH: snapToH3Grid(opts.width),
      HEIGHT: snapToH3Grid(opts.height),
      FRAMES: opts.frames,
      FPS: opts.fps,
      SECONDS: Math.round((opts.frames / (opts.fps || 24)) * 100) / 100,
      SEED: opts.seed,
      STEPS: opts.steps ?? 25,
      FIRST_FRAME: opts.firstFrameName || '',
      LAST_FRAME: opts.lastFrameName || '',
      REF_IMAGE_1: opts.refImageNames[0] || '', REF_IMAGE_2: opts.refImageNames[1] || '', REF_IMAGE_3: opts.refImageNames[2] || '',
      REF_IMAGE_4: opts.refImageNames[3] || '', REF_IMAGE_5: opts.refImageNames[4] || '', REF_IMAGE_6: opts.refImageNames[5] || '',
      REF_IMAGE_7: opts.refImageNames[6] || '', REF_IMAGE_8: opts.refImageNames[7] || '', REF_IMAGE_9: opts.refImageNames[8] || '',
    },
    opts.templatePath,
  );
  if (custom) {
    pruneUnboundLoadImages(custom);
    return custom;
  }

  // Probe /object_info softly to adapt to FreeVideo custom nodes if registered
  let objectInfoKeys: string[] = [];
  try {
    const infoRes = await fetch(`${opts.baseUrl}/object_info`, {
      method: 'GET',
      headers: buildAuthHeaders(opts.apiKey, { Accept: 'application/json' }),
      signal: withTimeout(opts.signal, 3_000),
    });
    if (infoRes.ok) {
      const infoJson = (await infoRes.json().catch(() => null)) as Record<string, unknown> | null;
      if (infoJson && typeof infoJson === 'object') {
        objectInfoKeys = Object.keys(infoJson);
      }
    }
  } catch {
    /* fail soft and use default workflow graph */
  }

  const freeVideoNode = objectInfoKeys.find((k) =>
    /^(FreeVideoMiniMaxH3|FreeVideoGenerate|MiniMaxH3Generate)$/i.test(k),
  );

  const workflow: Record<string, unknown> = {};
  let nextId = 1;
  const allocId = () => String(nextId++);

  let firstFrameRef: [string, number] | undefined;
  let lastFrameRef: [string, number] | undefined;
  const refNodeRefs: Array<[string, number]> = [];

  if (opts.firstFrameName) {
    const id = allocId();
    workflow[id] = {
      class_type: 'LoadImage',
      inputs: { image: opts.firstFrameName },
    };
    firstFrameRef = [id, 0];
  }
  if (opts.lastFrameName) {
    const id = allocId();
    workflow[id] = {
      class_type: 'LoadImage',
      inputs: { image: opts.lastFrameName },
    };
    lastFrameRef = [id, 0];
  }
  for (const refName of opts.refImageNames) {
    const id = allocId();
    workflow[id] = {
      class_type: 'LoadImage',
      inputs: { image: refName },
    };
    refNodeRefs.push([id, 0]);
  }

  if (freeVideoNode) {
    const genId = allocId();
    const saveId = allocId();
    workflow[genId] = {
      class_type: freeVideoNode,
      inputs: {
        model: opts.model,
        prompt: opts.prompt,
        width: opts.width,
        height: opts.height,
        num_frames: opts.frames,
        fps: opts.fps,
        seed: opts.seed,
        ...(firstFrameRef ? { first_frame: firstFrameRef } : {}),
        ...(lastFrameRef ? { last_frame: lastFrameRef } : {}),
        ...(refNodeRefs[0] ? { reference_image: refNodeRefs[0] } : {}),
      },
    };
    workflow[saveId] = {
      class_type: objectInfoKeys.includes('SaveVideo') ? 'SaveVideo' : 'VHS_VideoCombine',
      inputs: {
        images: [genId, 0],
        frame_rate: opts.fps,
        format: 'video/h264-mp4',
        filename_prefix: 'opentv_h3',
      },
    };
    return workflow;
  }

  // Standard ComfyUI MiniMax H3 workflow graph
  const loaderId = allocId();
  const samplerId = allocId();
  const saveId = allocId();

  workflow[loaderId] = {
    class_type: 'MiniMaxH3Loader',
    inputs: {
      model_name: opts.model.includes('ref2va') ? 'minimax-h3-ref2va' : 'minimax-h3-fl2va',
    },
  };
  workflow[samplerId] = {
    class_type: 'MiniMaxH3Sampler',
    inputs: {
      model: [loaderId, 0],
      prompt: opts.prompt,
      width: opts.width,
      height: opts.height,
      frames: opts.frames,
      fps: opts.fps,
      seed: opts.seed,
      ...(firstFrameRef ? { first_frame: firstFrameRef } : {}),
      ...(lastFrameRef ? { last_frame: lastFrameRef } : {}),
      ...(refNodeRefs[0] ? { reference_image: refNodeRefs[0] } : {}),
    },
  };
  workflow[saveId] = {
    class_type: objectInfoKeys.includes('SaveVideo') ? 'SaveVideo' : 'VHS_VideoCombine',
    inputs: {
      images: [samplerId, 0],
      frame_rate: opts.fps,
      format: 'video/h264-mp4',
      filename_prefix: 'opentv_h3',
    },
  };

  return workflow;
}

interface ComfyHistoryOutputItem {
  filename?: string;
  subfolder?: string;
  type?: string;
  format?: string;
}

function extractComfyOutputs(
  historyEntry: Record<string, unknown>,
  preferImages = false,
): ComfyHistoryOutputItem[] {
  const outputsObj = historyEntry.outputs as Record<string, Record<string, unknown>> | undefined;
  if (!outputsObj || typeof outputsObj !== 'object') return [];

  const keys = preferImages
    ? ['images', 'files', 'gifs', 'videos', 'video']
    : ['videos', 'video', 'gifs', 'files', 'images'];

  const found: ComfyHistoryOutputItem[] = [];
  for (const nodeOut of Object.values(outputsObj)) {
    if (!nodeOut || typeof nodeOut !== 'object') continue;
    for (const k of keys) {
      const list = nodeOut[k];
      if (!Array.isArray(list)) continue;
      for (const item of list) {
        if (item && typeof item === 'object' && typeof (item as ComfyHistoryOutputItem).filename === 'string') {
          found.push(item as ComfyHistoryOutputItem);
        }
      }
      if (found.length > 0 && !preferImages && (k === 'videos' || k === 'video' || k === 'gifs')) {
        return found;
      }
    }
  }
  return found;
}

async function runComfyPromptAndDownload(opts: {
  baseUrl: string;
  apiKey?: string;
  workflow: Record<string, unknown>;
  preferImages?: boolean;
  timeoutMs?: number;
  signal?: AbortSignal;
  onProgress?: (status: string) => void | Promise<void>;
}): Promise<LocalGenerationResult> {
  const clientId = `opentv-${randomUUID()}`;
  await opts.onProgress?.('Submitting workflow to local server...');

  const promptRes = await fetch(`${opts.baseUrl}/prompt`, {
    method: 'POST',
    headers: buildAuthHeaders(opts.apiKey, { 'Content-Type': 'application/json' }),
    body: JSON.stringify({ prompt: opts.workflow, client_id: clientId }),
    signal: withTimeout(opts.signal, 30_000),
  });
  if (!promptRes.ok) {
    const errText = await promptRes.text().catch(() => '');
    throw new Error(`Local ComfyUI/FreeVideo /prompt failed (HTTP ${promptRes.status}): ${errText.slice(0, 400)}`);
  }

  const promptJson = (await promptRes.json()) as {
    prompt_id?: string;
    error?: unknown;
    node_errors?: Record<string, unknown>;
  };
  if (promptJson.error) {
    throw new Error(`Local server rejected prompt: ${JSON.stringify(promptJson.error)}`);
  }
  const promptId = promptJson.prompt_id;
  if (!promptId) {
    throw new Error('Local server /prompt response missing prompt_id');
  }

  await opts.onProgress?.(`Queued local job ${promptId}...`);

  const deadline = Date.now() + (opts.timeoutMs ?? 45 * 60_000);
  let pollDelayMs = 150;
  let completedEntry: Record<string, unknown> | null = null;

  while (Date.now() < deadline) {
    if (opts.signal?.aborted) {
      throw new Error('Local generation cancelled by user');
    }

    const histRes = await fetch(`${opts.baseUrl}/history/${encodeURIComponent(promptId)}`, {
      method: 'GET',
      headers: buildAuthHeaders(opts.apiKey, { Accept: 'application/json' }),
      signal: withTimeout(opts.signal, 15_000),
    });

    if (histRes.ok) {
      const histJson = (await histRes.json().catch(() => null)) as Record<string, Record<string, unknown>> | null;
      const entry = histJson?.[promptId];
      if (entry && typeof entry === 'object') {
        const statusObj = entry.status as { status_str?: string; completed?: boolean; messages?: unknown[] } | undefined;
        const statusStr = statusObj?.status_str?.toLowerCase();
        if (statusStr === 'error' || statusStr === 'failed') {
          throw new Error(
            `Local generation failed (${promptId}): ${JSON.stringify(statusObj?.messages ?? statusObj)}`,
          );
        }
        const items = extractComfyOutputs(entry, opts.preferImages);
        if (statusObj?.completed === true || statusStr === 'success' || items.length > 0) {
          completedEntry = entry;
          break;
        }
      }
    }

    await opts.onProgress?.(`Generating locally (${promptId})...`);
    await delay(pollDelayMs, undefined, { signal: opts.signal }).catch(() => {
      throw new Error('Local generation cancelled');
    });
    pollDelayMs = Math.min(1500, Math.round(pollDelayMs * 1.6));
  }

  if (!completedEntry) {
    throw new Error(`Local generation timed out waiting for job ${promptId}`);
  }

  const outputItems = extractComfyOutputs(completedEntry, opts.preferImages);
  if (!outputItems.length) {
    throw new Error(`Local job ${promptId} completed without output media files`);
  }

  const outputs: LocalMediaOutput[] = [];
  for (const item of outputItems) {
    const filename = item.filename!;
    const qs = new URLSearchParams({
      filename,
      subfolder: item.subfolder || '',
      type: item.type || 'output',
    });
    const viewUrl = `${opts.baseUrl}/view?${qs.toString()}`;
    const viewRes = await fetch(viewUrl, {
      method: 'GET',
      headers: buildAuthHeaders(opts.apiKey),
      signal: withTimeout(opts.signal, 120_000),
    });
    if (!viewRes.ok) {
      throw new Error(`Failed to download local output ${filename} (HTTP ${viewRes.status})`);
    }
    const buffer = Buffer.from(await viewRes.arrayBuffer());
    const headerMime = viewRes.headers.get('content-type')?.split(';')[0]?.trim();
    const mimeType =
      headerMime && headerMime !== 'application/octet-stream'
        ? headerMime
        : inferMimeTypeFromFilename(filename, opts.preferImages ? 'image/png' : 'video/mp4');
    outputs.push({ buffer, mimeType, sourceUrl: viewUrl });
  }

  await opts.onProgress?.('Local generation complete');
  return { outputs, predictionId: promptId };
}

async function generateViaSglangVideo(opts: LocalVideoGenerationOptions): Promise<LocalGenerationResult> {
  const baseUrl = cleanHttpBaseUrl(opts.baseUrl);
  const videosUrl = baseUrl.endsWith('/v1') ? `${baseUrl}/videos` : `${baseUrl}/v1/videos`;
  const { width, height } = computeDimensions(opts.aspectRatio, opts.resolution);

  const payload: Record<string, unknown> = {
    model: opts.model,
    prompt: opts.prompt,
    size: `${width}x${height}`,
    seconds: String(opts.duration ?? 5),
    duration: opts.duration ?? 5,
    ...(opts.seed !== undefined ? { seed: opts.seed } : {}),
  };

  if (opts.image) {
    const resolved = await resolveInputMedia(opts.image, 'first_frame.png', opts.signal);
    payload.input_reference = `data:${resolved.mimeType};base64,${resolved.buffer.toString('base64')}`;
  }
  if (opts.lastImage) {
    const resolved = await resolveInputMedia(opts.lastImage, 'last_frame.png', opts.signal);
    payload.last_frame = `data:${resolved.mimeType};base64,${resolved.buffer.toString('base64')}`;
  }

  await opts.onProgress?.('Submitting video job to SGLang server...');
  const createRes = await fetch(videosUrl, {
    method: 'POST',
    headers: buildAuthHeaders(opts.apiKey, { 'Content-Type': 'application/json' }),
    body: JSON.stringify(payload),
    signal: withTimeout(opts.signal, 60_000),
  });
  if (!createRes.ok) {
    const errText = await createRes.text().catch(() => '');
    throw new Error(`SGLang /v1/videos failed (HTTP ${createRes.status}): ${errText.slice(0, 400)}`);
  }

  let job = (await createRes.json()) as {
    id?: string;
    status?: string;
    url?: string;
    video_url?: string;
    output_url?: string;
    outputs?: string[];
    data?: Array<{ url?: string; b64_json?: string }>;
    error?: unknown;
  };

  const extractDirectOutput = async (
    body: typeof job,
  ): Promise<LocalMediaOutput[] | null> => {
    if (Array.isArray(body.data) && body.data.length > 0) {
      const outs: LocalMediaOutput[] = [];
      for (const item of body.data) {
        if (item.b64_json) {
          outs.push({ buffer: Buffer.from(item.b64_json, 'base64'), mimeType: 'video/mp4' });
        } else if (item.url) {
          const resolvedUrl = new URL(item.url, `${baseUrl}/`).toString();
          const dl = await fetch(resolvedUrl, {
            headers: buildAuthHeaders(opts.apiKey),
            signal: withTimeout(opts.signal, 120_000),
          });
          if (!dl.ok) throw new Error(`Failed to download SGLang video (${dl.status})`);
          outs.push({
            buffer: Buffer.from(await dl.arrayBuffer()),
            mimeType: dl.headers.get('content-type')?.split(';')[0]?.trim() || 'video/mp4',
            sourceUrl: resolvedUrl,
          });
        }
      }
      if (outs.length > 0) return outs;
    }

    const singleUrl = body.url || body.video_url || body.output_url || body.outputs?.[0];
    if (singleUrl) {
      const resolvedUrl = new URL(singleUrl, `${baseUrl}/`).toString();
      const dl = await fetch(resolvedUrl, {
        headers: buildAuthHeaders(opts.apiKey),
        signal: withTimeout(opts.signal, 120_000),
      });
      if (!dl.ok) throw new Error(`Failed to download SGLang video (${dl.status})`);
      return [
        {
          buffer: Buffer.from(await dl.arrayBuffer()),
          mimeType: dl.headers.get('content-type')?.split(';')[0]?.trim() || 'video/mp4',
          sourceUrl: resolvedUrl,
        },
      ];
    }
    return null;
  };

  // Immediate synchronous result?
  const immediate = await extractDirectOutput(job);
  if (immediate) {
    return { outputs: immediate, predictionId: job.id };
  }

  const jobId = job.id;
  if (!jobId) {
    throw new Error('SGLang /v1/videos returned neither video outputs nor a job id');
  }

  const deadline = Date.now() + 15 * 60_000;
  let pollDelayMs = 150;

  while (Date.now() < deadline) {
    if (opts.signal?.aborted) {
      throw new Error('SGLang video generation cancelled');
    }

    const status = (job.status || '').toLowerCase();
    if (status === 'failed' || status === 'error' || status === 'cancelled') {
      throw new Error(`SGLang video job ${jobId} failed: ${JSON.stringify(job.error ?? job)}`);
    }
    if (status === 'completed' || status === 'succeeded' || status === 'done') {
      const outputs = await extractDirectOutput(job);
      if (outputs) {
        return { outputs, predictionId: jobId };
      }
      // OpenAI Videos API fallback: GET /v1/videos/{id}/content
      const contentUrl = `${videosUrl}/${encodeURIComponent(jobId)}/content`;
      const contentRes = await fetch(contentUrl, {
        method: 'GET',
        headers: buildAuthHeaders(opts.apiKey),
        signal: withTimeout(opts.signal, 120_000),
      });
      if (!contentRes.ok) {
        throw new Error(`SGLang video content download failed (HTTP ${contentRes.status})`);
      }
      return {
        outputs: [
          {
            buffer: Buffer.from(await contentRes.arrayBuffer()),
            mimeType: contentRes.headers.get('content-type')?.split(';')[0]?.trim() || 'video/mp4',
            sourceUrl: contentUrl,
          },
        ],
        predictionId: jobId,
      };
    }

    await opts.onProgress?.(`SGLang job ${jobId}: ${job.status || 'running'}...`);
    await delay(pollDelayMs, undefined, { signal: opts.signal }).catch(() => {
      throw new Error('SGLang video generation cancelled');
    });
    pollDelayMs = Math.min(1500, Math.round(pollDelayMs * 1.6));

    const pollRes = await fetch(`${videosUrl}/${encodeURIComponent(jobId)}`, {
      method: 'GET',
      headers: buildAuthHeaders(opts.apiKey, { Accept: 'application/json' }),
      signal: withTimeout(opts.signal, 15_000),
    });
    if (!pollRes.ok) {
      throw new Error(`SGLang video poll failed (HTTP ${pollRes.status})`);
    }
    job = (await pollRes.json()) as typeof job;
  }

  throw new Error(`SGLang video job ${jobId} timed out`);
}

async function generateViaH3cCli(opts: LocalVideoGenerationOptions): Promise<LocalGenerationResult> {
  const { bin, modelDir } = resolveH3cPaths(opts.baseUrl, opts.notes);
  if (bin === bundledH3) {
    await verifyBundledH3(opts.signal);
    if (!verifiedWeights(path.join(os.homedir(), '.opentv', 'local-h3'), modelDir)) {
      throw new Error('Verify FL2VA weights in Local H3 settings.');
    }
  }
  const { width, height } = computeH3cDimensions(opts.aspectRatio, opts.resolution);
  const fps = 24;
  const frames = Math.min(362, Math.max(5, Math.round((opts.duration ?? 5) * fps)));
  const binDir = path.dirname(bin);
  const cwd = binDir && binDir !== '.' && existsSync(binDir) ? binDir : undefined;

  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'opentv-h3c-'));
  try {
    const outPath = path.join(tmpDir, 'output.mp4');
    const args: string[] = [
      '-d',
      modelDir,
      '-p',
      opts.prompt,
      '--width',
      String(width),
      '--height',
      String(height),
      '--frames',
      String(frames),
      '--layers',
      '45',
      '--reuse',
      '2',
      '--ssd-streaming',
      '-o',
      outPath,
    ];

    if (opts.seed !== undefined) {
      args.push('--seed', String(opts.seed));
    }
    if (opts.image) {
      const first = await resolveInputMedia(opts.image, 'first.png', opts.signal);
      const firstPath = path.join(tmpDir, first.filename);
      await writeFile(firstPath, first.buffer);
      args.push('--first-frame', firstPath);
    }
    if (opts.lastImage) {
      const last = await resolveInputMedia(opts.lastImage, 'last.png', opts.signal);
      const lastPath = path.join(tmpDir, last.filename);
      await writeFile(lastPath, last.buffer);
      args.push('--last-frame', lastPath);
    }
    if (!opts.image && !opts.lastImage && opts.referenceImages?.length) {
      for (let i = 0; i < opts.referenceImages.length; i++) {
        const ref = await resolveInputMedia(opts.referenceImages[i], `ref-${i}.png`, opts.signal);
        const refPath = path.join(tmpDir, ref.filename);
        await writeFile(refPath, ref.buffer);
        args.push('--ref-image', refPath);
      }
    }

    await opts.onProgress?.(`Running h3.c (${width}x${height}, ${frames} frames)...`);

    await new Promise<void>((resolve, reject) => {
      const child = spawn(bin, args, { cwd, env: bin === bundledH3 ? bundledMediaEnv() : process.env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
      let outputTail = '';

      const onAbort = () => {
        void stopChild(child);
        reject(new Error('h3.c generation cancelled'));
      };
      if (opts.signal) {
        if (opts.signal.aborted) {
          onAbort();
          return;
        }
        opts.signal.addEventListener('abort', onAbort, { once: true });
      }

      const handleChunk = (chunk: Buffer) => {
        const text = chunk.toString('utf8');
        outputTail = (outputTail + text).slice(-2000);
        const lines = text.split(/[\r\n]+/).map((s) => s.trim()).filter(Boolean);
        const lastLine = lines.pop();
        if (lastLine) {
          void opts.onProgress?.(lastLine);
        }
      };

      child.stdout?.on('data', handleChunk);
      child.stderr?.on('data', handleChunk);

      child.on('error', (err) => {
        opts.signal?.removeEventListener('abort', onAbort);
        reject(new Error(`Failed to launch h3.c binary "${bin}": ${err.message}`));
      });

      child.on('close', (code) => {
        opts.signal?.removeEventListener('abort', onAbort);
        if (code === 0) {
          resolve();
        } else {
          reject(new Error(`h3.c exited with code ${code}: ${outputTail.trim() || 'no output'}`));
        }
      });
    });

    const buffer = await readFile(outPath);
    return {
      outputs: [{ buffer, mimeType: 'video/mp4' }],
      predictionId: `h3c-${Date.now().toString(36)}`,
    };
  } finally {
    await rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

// FreeVideo agent API: /freevideo/agent/v1 on the FreeVideo engine (8189).
// Bearer token lives in <FreeVideo engine>/agent/token; override with notes token=<path>.
// POST /jobs {kind:"generate"} → poll GET /jobs/{id}?wait=N → download result.video.url.
const FREEVIDEO_AGENT_TOKEN_PATH =
  'E:\\FreeVideo\\FreeVideo-comfyui\\FreeVideo-engine\\agent\\token';
const FREEVIDEO_AGENT_PREFIX = '/freevideo/agent/v1';

function freeVideoAgentBase(baseUrl: string): string {
  return `${baseUrl.replace(/\/+$/, '')}${FREEVIDEO_AGENT_PREFIX}`;
}

async function readFreeVideoAgentToken(notes: Record<string, string>): Promise<string> {
  const tokenPath = notes.token || FREEVIDEO_AGENT_TOKEN_PATH;
  try {
    const raw = await readFile(tokenPath, 'utf8');
    return raw.trim();
  } catch {
    throw new Error(
      `FreeVideo agent token is unreadable at ${tokenPath}; set token=<path> in the provider notes.`,
    );
  }
}

async function freeVideoAgentJson(
  url: string,
  token: string,
  init: { method?: string; body?: unknown; signal?: AbortSignal; timeoutMs?: number },
): Promise<Record<string, unknown>> {
  const res = await fetch(url, {
    method: init.method ?? 'GET',
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/json',
      ...(init.body === undefined ? {} : { 'Content-Type': 'application/json' }),
    },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
    signal: withTimeout(init.signal, init.timeoutMs ?? 60_000),
  });
  const text = await res.text();
  let parsed: Record<string, unknown> = {};
  try {
    parsed = text ? (JSON.parse(text) as Record<string, unknown>) : {};
  } catch {
    // fail-open: a non-JSON body only matters when the status is an error, handled below.
    parsed = {};
  }
  if (!res.ok) {
    const err = (parsed.error ?? {}) as { code?: string; message?: string; next?: string };
    throw new Error(
      `FreeVideo agent ${init.method ?? 'GET'} ${url} failed (HTTP ${res.status})` +
        `${err.code ? ` [${err.code}]` : ''}: ${err.message ?? text.slice(0, 300)}` +
        `${err.next ? ` — ${err.next}` : ''}`,
    );
  }
  return parsed;
}

async function uploadFreeVideoAgentMedia(
  base: string,
  token: string,
  buffer: Buffer,
  name: string,
  signal?: AbortSignal,
): Promise<string> {
  const res = await freeVideoAgentJson(`${base}/media`, token, {
    method: 'POST',
    body: { name, data_base64: buffer.toString('base64') },
    signal,
    timeoutMs: 180_000,
  });
  const file = (res.file ?? res.name ?? (res.media as Record<string, unknown> | undefined)?.file) as
    | string
    | undefined;
  if (!file) throw new Error('FreeVideo agent media upload returned no file name');
  return file;
}

function jobStatusOf(job: Record<string, unknown>): string {
  return String(job.status ?? '');
}

function jobFailureText(job: Record<string, unknown>): string {
  const err = (job.error ?? {}) as { code?: string; message?: string; next?: string };
  return `${err.code ?? 'failed'}: ${err.message ?? 'the job ended without a result'}` +
    `${err.next ? ` — ${err.next}` : ''}`;
}

async function generateViaFreeVideoAgent(
  opts: LocalVideoGenerationOptions,
): Promise<LocalGenerationResult> {
  const baseUrl = cleanHttpBaseUrl(opts.baseUrl);
  const notes = parseNotesMap(opts.notes);
  const base = freeVideoAgentBase(baseUrl);
  const token = await readFreeVideoAgentToken(notes);
  const llmUrl = notes.llmurl || DEFAULT_LOCAL_LLM_URL;
  const swapVram = notes.vram === 'swap';

  if (swapVram) await releaseVramForRender(llmUrl, opts.signal, opts.onProgress);

  try {
    await freeVideoAgentJson(`${base}/connect/hello`, token, {
      method: 'POST',
      body: { client: 'OpenTV', via: 'http' },
      signal: opts.signal,
    }).catch(() => {
      // fail-open: hello only labels the connection in the FreeVideo UI.
      return {};
    });

    const media: Record<string, unknown> = {};
    if (opts.image) {
      await opts.onProgress?.('Uploading first frame to FreeVideo...');
      const first = await resolveInputMedia(opts.image, 'first_frame.png', opts.signal);
      media.first = await uploadFreeVideoAgentMedia(
        base,
        token,
        first.buffer,
        `opentv-first-${randomUUID().slice(0, 8)}${path.extname(first.filename) || '.png'}`,
        opts.signal,
      );
    }
    if (opts.lastImage) {
      await opts.onProgress?.('Uploading last frame to FreeVideo...');
      const last = await resolveInputMedia(opts.lastImage, 'last_frame.png', opts.signal);
      media.last = await uploadFreeVideoAgentMedia(
        base,
        token,
        last.buffer,
        `opentv-last-${randomUUID().slice(0, 8)}${path.extname(last.filename) || '.png'}`,
        opts.signal,
      );
    }
    const refs: string[] = [];
    for (let i = 0; i < (opts.referenceImages?.length ?? 0); i++) {
      const refMedia = await resolveInputMedia(
        opts.referenceImages![i],
        `ref_${i + 1}.png`,
        opts.signal,
      );
      refs.push(
        await uploadFreeVideoAgentMedia(
          base,
          token,
          refMedia.buffer,
          `opentv-ref-${i + 1}-${randomUUID().slice(0, 8)}${path.extname(refMedia.filename) || '.png'}`,
          opts.signal,
        ),
      );
    }
    if (refs.length) media.references = refs;

    const seconds = Math.max(1.625, opts.duration ?? 5);
    const submitted = await freeVideoAgentJson(`${base}/jobs`, token, {
      method: 'POST',
      body: {
        kind: 'generate',
        prompt: opts.prompt,
        seconds,
        aspect: opts.aspectRatio || '16:9',
        label: notes.label || 'OpenTV clip',
        ref: `opentv-${Date.now()}-${randomUUID().slice(0, 8)}`,
        ...(opts.seed ? { seed: opts.seed } : {}),
        ...(Object.keys(media).length ? { media } : {}),
      },
      signal: opts.signal,
      timeoutMs: 120_000,
    });
    let job = (submitted.job ?? {}) as Record<string, unknown>;
    const jobId = String(job.id ?? '');
    if (!jobId) throw new Error('FreeVideo agent /jobs returned no job id');
    await opts.onProgress?.(`FreeVideo is rendering (${jobId})...`);

    const deadline = Date.now() + 40 * 60_000;
    let lastPhase = '';
    while (Date.now() < deadline) {
      const status = jobStatusOf(job);
      if (['succeeded', 'failed', 'cancelled', 'interrupted'].includes(status)) break;
      const fraction = Number((job.progress as { fraction?: number } | undefined)?.fraction ?? 0);
      const phase = String((job.progress as { phase?: string } | undefined)?.phase ?? '');
      const label = phase ? `${phase} ${Math.round(fraction * 100)}%` : 'waiting';
      if (label !== lastPhase) {
        lastPhase = label;
        await opts.onProgress?.(`FreeVideo ${label} (${jobId})...`);
      }
      const polled = await freeVideoAgentJson(`${base}/jobs/${jobId}?wait=25`, token, {
        signal: opts.signal,
        timeoutMs: 60_000,
      }).catch((error: unknown) => {
        if (opts.signal?.aborted) throw new Error('Local generation cancelled by user');
        throw error;
      });
      job = (polled.job ?? job) as Record<string, unknown>;
    }

    const finalStatus = jobStatusOf(job);
    if (finalStatus !== 'succeeded') {
      throw new Error(`FreeVideo job ${jobId} ${finalStatus || 'timed out'}: ${jobFailureText(job)}`);
    }

    const result = (job.result ?? {}) as {
      video?: { url?: string; file?: string };
      seconds?: number;
      width?: number;
      height?: number;
    };
    const relUrl = result.video?.url;
    if (!relUrl) throw new Error(`FreeVideo job ${jobId} finished without a video url`);
    const origin = baseUrl.replace(/\/+$/, '');
    const dlUrl = relUrl.startsWith('http') ? relUrl : `${origin}${relUrl}`;
    const dlRes = await fetch(dlUrl, {
      method: 'GET',
      headers: { Authorization: `Bearer ${token}` },
      signal: withTimeout(opts.signal, 300_000),
    });
    if (!dlRes.ok) {
      throw new Error(`Failed to download FreeVideo output (HTTP ${dlRes.status}) for job ${jobId}`);
    }
    const buffer = Buffer.from(await dlRes.arrayBuffer());
    await opts.onProgress?.(
      `FreeVideo clip ready: ${Math.round(result.seconds ?? seconds)}s ${result.width ?? ''}x${result.height ?? ''}`,
    );
    return {
      outputs: [{ buffer, mimeType: 'video/mp4', sourceUrl: dlUrl }],
      predictionId: jobId,
    };
  } finally {
    await freeVideoAgentJson(`${base}/gpu/release`, token, {
      method: 'POST',
      body: {},
      signal: undefined,
      timeoutMs: 60_000,
    }).catch(() => {
      // fail-open: releasing FreeVideo VRAM after the clip is best effort.
      return {};
    });
    if (swapVram) {
      try {
        await restoreVramAfterRender(baseUrl, opts.apiKey, llmUrl, opts.signal, opts.onProgress);
      } catch {
        // fail-open: the clip must still reach the caller when the model restart is slow.
      }
    }
  }
}

export async function generateLocalVideo(
  opts: LocalVideoGenerationOptions,
): Promise<LocalGenerationResult> {
  const engine = detectLocalVideoEngine({ baseUrl: opts.baseUrl, notes: opts.notes });
  const noteMap = parseNotesMap(opts.notes);

  if (engine === 'freevideo' && noteMap.api === 'agent') {
    return generateViaFreeVideoAgent(opts);
  }

  if (engine === 'h3c') {
    const release = await reserveH3('use');
    return generateViaH3cCli(opts).finally(release);
  }
  if (engine === 'h3-ncnn') {
    const release = await reserveH3('use');
    return generateViaH3NcnnCli({ ...opts, resolveMedia: resolveInputMedia }).finally(release);
  }
  if (engine === 'sglang') {
    return generateViaSglangVideo(opts);
  }
  if (engine === 'tela') {
    const { width, height } = computeDimensions(opts.aspectRatio, opts.resolution);
    return generateViaTelaVideo({
      ...opts,
      width,
      height,
      resolveMedia: resolveInputMedia,
    });
  }

  // ComfyUI / FreeVideo adapter
  const baseUrl = cleanHttpBaseUrl(opts.baseUrl);
  const notes = parseNotesMap(opts.notes);
  const llmUrl = notes.llmurl || DEFAULT_LOCAL_LLM_URL;
  const swapVram = notes.vram === 'swap';
  // A channel can host several H3 checkpoints: notes carry per-model overrides
  // (`wf.<model>` template path, `unet.<model>` checkpoint, `steps.<model>`).
  const modelKey = (opts.model || '').toLowerCase();
  const templatePath = notes[`wf.${modelKey}`] || notes.workflow;
  const unetOverride = notes[`unet.${modelKey}`];
  const stepsOverride = Number(notes[`steps.${modelKey}`] || notes.steps || '') || undefined;
  await ensureLocalEngineStarted(engine, baseUrl, opts.notes, opts.apiKey, opts.signal, opts.onProgress);
  if (swapVram) {
    await releaseVramForRender(llmUrl, opts.signal, opts.onProgress);
  }
  try {
    const { width, height } = computeDimensions(opts.aspectRatio, opts.resolution);
    const fps = 24;
    const frames = Math.max(24, Math.round((opts.duration ?? 5) * fps));
    const seed = opts.seed ?? Math.floor(Math.random() * 2_147_483_647);

    let firstFrameName: string | undefined;
    let lastFrameName: string | undefined;
    const refImageNames: string[] = [];

    if (opts.image) {
      await opts.onProgress?.('Uploading first frame to local server...');
      firstFrameName = await uploadComfyImage(baseUrl, opts.apiKey, opts.image, 'first_frame.png', opts.signal);
    }
    if (opts.lastImage) {
      await opts.onProgress?.('Uploading last frame to local server...');
      lastFrameName = await uploadComfyImage(baseUrl, opts.apiKey, opts.lastImage, 'last_frame.png', opts.signal);
    }
    for (let i = 0; i < (opts.referenceImages?.length ?? 0); i++) {
      const ref = opts.referenceImages![i];
      const uploaded = await uploadComfyImage(baseUrl, opts.apiKey, ref, `ref_${i + 1}.png`, opts.signal);
      refImageNames.push(uploaded);
    }

    const workflow = await buildComfyVideoWorkflow({
      baseUrl,
      apiKey: opts.apiKey,
      notes: opts.notes,
      templatePath,
      model: opts.model,
      prompt: opts.prompt,
      width,
      height,
      frames,
      fps,
      seed,
      firstFrameName,
      lastFrameName,
      refImageNames,
      unetOverride,
      steps: stepsOverride,
      signal: opts.signal,
    });

    return await runComfyPromptAndDownload({
      baseUrl,
      apiKey: opts.apiKey,
      workflow,
      preferImages: false,
      signal: opts.signal,
      onProgress: opts.onProgress,
    });
  } finally {
    if (swapVram) {
      try {
        await restoreVramAfterRender(baseUrl, opts.apiKey, llmUrl, opts.signal, opts.onProgress);
      } catch {
        // fail-open: the render result must still reach the caller when the model restart is slow.
      }
    }
  }
}

// FreeVideo private image generation protocol (not a standard ComfyUI /prompt node):
// GET /freevideo/image-gen for the one-time token → POST /freevideo/image-gen/generate
// → POST /freevideo/image-gen/status polling → GET /view to download the output.
const FREEVIDEO_IMAGE_REF_FOLDER = 'freevideo-image-ref';

// Bare ComfyUI (8188) · Qwen-Image 2.1 still-image stack.
// Filenames follow the local H3-V30 install; if the weights move, update these constants.
const QWEN21_UNET_GGUF = 'qwen-image-2.1-UC-Q6_K.gguf';
const QWEN21_CLIP = 'qwen3vl_8b_bf16.safetensors';
const QWEN21_VAE = 'qwen_image_2.1_vae_bf16.safetensors';
const QWEN21_CTRL_PATCH = 'qwen_image_2.1_fun_controlnet_union_int8_convrot.safetensors';

const SDXL_CKPT = 'RealVisXL_V5.0_fp16.safetensors';
const SDXL_OPENPOSE_CTRL = 'controlnet-openpose-sdxl.safetensors';

function isQwen21Model(model?: string): boolean {
  return /qwen[-_ ]?image[-_ ]?2\.?1/i.test(model || '');
}

function isSdxlModel(model?: string): boolean {
  return /realvis|sdxl[-_ ]?(open)?pose/i.test(model || '');
}

// SDXL on a 12 GB card: keep the long side ≤ 1216 and short side ≤ 832, snapped to 16.
function clampSdxlDimensions(width: number, height: number): { width: number; height: number } {
  const round16 = (n: number) => Math.max(256, Math.round(n / 16) * 16);
  const MAX_LONG = 1216;
  const MAX_SHORT = 832;
  const scale = Math.min(1, MAX_LONG / Math.max(width, height), MAX_SHORT / Math.min(width, height));
  return { width: round16(width * scale), height: round16(height * scale) };
}

/**
 * Build a standard ComfyUI /prompt workflow for the bare ComfyUI Qwen-Image 2.1 stack.
 * refNames[0] is the identity/clothing reference (fed to the text encoder as image_1);
 * refNames[1] is an optional pose reference (DWPose skeleton → Fun ControlNet patch).
 */
function buildQwen21ComfyImageWorkflow(
  opts: { prompt: string; negativePrompt?: string; seed?: number },
  refNames: string[],
): Record<string, unknown> {
  const seed = opts.seed ?? Math.floor(Math.random() * 2_147_483_647);
  const wf: Record<string, unknown> = {};
  let nextId = 1;
  const allocId = () => String(nextId++);

  const unetId = allocId();
  wf[unetId] = { class_type: 'UnetLoaderGGUF', inputs: { unet_name: QWEN21_UNET_GGUF } };
  const clipId = allocId();
  wf[clipId] = { class_type: 'CLIPLoader', inputs: { clip_name: QWEN21_CLIP, type: 'qwen_image' } };
  const vaeId = allocId();
  wf[vaeId] = { class_type: 'VAELoader', inputs: { vae_name: QWEN21_VAE } };

  let identityRefNode: string | undefined;
  if (refNames[0]) {
    identityRefNode = allocId();
    wf[identityRefNode] = { class_type: 'LoadImage', inputs: { image: refNames[0] } };
  }

  // Optional pose reference: skeleton → Fun ControlNet patch injected into the model.
  let modelRef: [string, number] = [unetId, 0];
  if (refNames[1]) {
    const poseImgId = allocId();
    wf[poseImgId] = { class_type: 'LoadImage', inputs: { image: refNames[1] } };
    const dwId = allocId();
    wf[dwId] = {
      class_type: 'DWPreprocessor',
      inputs: { image: [poseImgId, 0], detect_hand: 'enable', detect_body: 'enable', detect_face: 'enable' },
    };
    const patchId = allocId();
    wf[patchId] = { class_type: 'ModelPatchLoader', inputs: { name: QWEN21_CTRL_PATCH } };
    const ctrlId = allocId();
    wf[ctrlId] = {
      class_type: 'QwenImageDiffsynthControlnet',
      inputs: {
        model: [unetId, 0],
        model_patch: [patchId, 0],
        vae: [vaeId, 0],
        image: [dwId, 0],
        strength: 1.0,
      },
    };
    modelRef = [ctrlId, 0];
  }

  const encId = allocId();
  const encInputs: Record<string, unknown> = {
    clip: [clipId, 0],
    prompt: opts.prompt,
    negative_prompt: opts.negativePrompt || '',
    resolution: 1024,
    vae: [vaeId, 0],
  };
  if (identityRefNode) encInputs['images.image_1'] = [identityRefNode, 0];
  wf[encId] = { class_type: 'TextEncodeQwenImage21', inputs: encInputs };

  const samplerId = allocId();
  wf[samplerId] = {
    class_type: 'KSampler',
    inputs: {
      model: modelRef,
      positive: [encId, 0],
      negative: [encId, 1],
      latent_image: [encId, 2],
      seed,
      steps: 20,
      cfg: 1.0,
      sampler_name: 'euler',
      scheduler: 'simple',
      denoise: 1.0,
    },
  };
  const decodeId = allocId();
  wf[decodeId] = { class_type: 'VAEDecode', inputs: { samples: [samplerId, 0], vae: [vaeId, 0] } };
  const saveId = allocId();
  wf[saveId] = { class_type: 'SaveImage', inputs: { images: [decodeId, 0], filename_prefix: 'opentv_qwen21_img' } };
  return wf;
}

/**
 * Build a standard ComfyUI /prompt workflow for the bare ComfyUI SDXL stack:
 * RealVisXL V5 fp16 checkpoint + SDXL OpenPose ControlNet.
 * refNames[1] is the optional pose reference (DWPose skeleton → OpenPose controlnet).
 * The identity/clothing reference (refNames[0]) is not wired here yet; face/identity
 * consistency can be layered on later with the local SDXL IPAdapter.
 */
function buildSdxlComfyImageWorkflow(
  opts: { prompt: string; negativePrompt?: string; seed?: number },
  refNames: string[],
  width: number,
  height: number,
): Record<string, unknown> {
  const seed = opts.seed ?? Math.floor(Math.random() * 2_147_483_647);
  const wf: Record<string, unknown> = {};
  let nextId = 1;
  const allocId = () => String(nextId++);

  const ckptId = allocId();
  wf[ckptId] = { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: SDXL_CKPT } };

  const ctrlId = allocId();
  wf[ctrlId] = { class_type: 'ControlNetLoader', inputs: { control_net_name: SDXL_OPENPOSE_CTRL } };

  // Optional pose reference: skeleton → SDXL OpenPose controlnet.
  let dwId: string | undefined;
  if (refNames[1]) {
    const poseImgId = allocId();
    wf[poseImgId] = { class_type: 'LoadImage', inputs: { image: refNames[1] } };
    dwId = allocId();
    wf[dwId] = {
      class_type: 'DWPreprocessor',
      inputs: { image: [poseImgId, 0], detect_hand: 'disable', detect_body: 'enable', detect_face: 'enable' },
    };
  }

  const posId = allocId();
  wf[posId] = {
    class_type: 'CLIPTextEncode',
    inputs: { clip: [ckptId, 1], text: opts.prompt },
  };
  const negId = allocId();
  wf[negId] = {
    class_type: 'CLIPTextEncode',
    inputs: { clip: [ckptId, 1], text: opts.negativePrompt || '' },
  };

  const latentId = allocId();
  wf[latentId] = { class_type: 'EmptyLatentImage', inputs: { width, height, batch_size: 1 } };

  const advInputs: Record<string, unknown> = {
    positive: [posId, 0],
    negative: [negId, 0],
    control_net: [ctrlId, 0],
    strength: 0.9,
    start_percent: 0.0,
    end_percent: 1.0,
  };
  if (dwId) advInputs.image = [dwId, 0];
  const advId = allocId();
  wf[advId] = { class_type: 'ControlNetApplyAdvanced', inputs: advInputs };

  const samplerId = allocId();
  wf[samplerId] = {
    class_type: 'KSampler',
    inputs: {
      model: [ckptId, 0],
      positive: [advId, 0],
      negative: [advId, 1],
      latent_image: [latentId, 0],
      seed,
      steps: 25,
      cfg: 6.5,
      sampler_name: 'dpmpp_2m',
      scheduler: 'karras',
      denoise: 1.0,
    },
  };
  const decodeId = allocId();
  wf[decodeId] = { class_type: 'VAEDecode', inputs: { samples: [samplerId, 0], vae: [ckptId, 2] } };
  const saveId = allocId();
  wf[saveId] = { class_type: 'SaveImage', inputs: { images: [decodeId, 0], filename_prefix: 'opentv_sdxl_img' } };
  return wf;
}

function normalizeFreeVideoModelId(model?: string): string | undefined {
  if (!model) return undefined;
  const stripped = model.trim();
  return stripped.startsWith('local/') ? stripped.slice('local/'.length) : stripped;
}

async function generateViaFreeVideoImage(opts: LocalImageGenerationOptions): Promise<LocalGenerationResult> {
  const baseUrl = cleanHttpBaseUrl(opts.baseUrl);
  const modelId = normalizeFreeVideoModelId(opts.model);
  const { width, height } = computeDimensions(opts.aspectRatio, opts.resolution);

  // 1. Fetch the token and available model info.
  const infoRes = await fetch(`${baseUrl}/freevideo/image-gen`, {
    headers: buildAuthHeaders(opts.apiKey, { Accept: 'application/json' }),
    signal: withTimeout(opts.signal, 8_000),
  });
  const infoJson = (await infoRes.json().catch(() => null)) as {
    token?: string;
    ready?: boolean;
    error?: string;
    message_zh?: string;
    models?: Array<{ id: string; ready?: boolean; available?: boolean }>;
  } | null;
  if (!infoRes.ok || !infoJson?.token) {
    const reason = infoJson?.error || infoJson?.message_zh || `HTTP ${infoRes.status}`;
    throw new Error(`FreeVideo image engine is not ready: ${reason}`);
  }
  if (infoJson.error) {
    throw new Error(`FreeVideo image engine error: ${infoJson.error || infoJson.message_zh}`);
  }

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'X-FreeVideo-Image': infoJson.token,
  };
  if (opts.apiKey?.trim()) headers.Authorization = `Bearer ${opts.apiKey.trim()}`;

  // 2. Upload reference images.
  const images: string[] = [];
  const referenceImages = opts.referenceImages ?? [];
  for (let i = 0; i < referenceImages.length; i++) {
    const name = await uploadComfyImage(
      baseUrl, opts.apiKey, referenceImages[i], `fv_ref_${i + 1}.png`, opts.signal, FREEVIDEO_IMAGE_REF_FOLDER,
    );
    images.push(name);
  }

  // 3. Submit the generation request.
  const seed = opts.seed ?? Math.floor(Math.random() * 2_147_483_647);
  const body: Record<string, unknown> = {
    prompt: opts.prompt,
    width,
    height,
    seed,
    ...(modelId ? { model: modelId } : {}),
    ...(images.length ? { images } : {}),
  };
  const startRes = await fetch(`${baseUrl}/freevideo/image-gen/generate`, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
    signal: withTimeout(opts.signal, 30_000),
  });
  const startJson = (await startRes.json().catch(() => null)) as {
    job?: string; error?: string; message_zh?: string; phase?: string;
  } | null;
  if (!startRes.ok || !startJson?.job) {
    const reason = startJson?.error || startJson?.message_zh || `HTTP ${startRes.status}`;
    throw new Error(`FreeVideo image submission failed: ${reason}`);
  }
  const job = startJson.job;
  await opts.onProgress?.(`Submitted local image job ${job}...`);

  // 4. Poll the job status.
  const deadline = Date.now() + 15 * 60_000;
  let delayMs = 200;
  let completed: { file?: string } | null = null;
  while (Date.now() < deadline) {
    if (opts.signal?.aborted) throw new Error('Local generation cancelled by user');
    const stRes = await fetch(`${baseUrl}/freevideo/image-gen/status`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ job, ...(modelId ? { model: modelId } : {}) }),
      signal: withTimeout(opts.signal, 15_000),
    });
    const st = (await stRes.json().catch(() => null)) as {
      phase?: string; file?: string; error?: string; message_zh?: string; fraction?: number;
    } | null;
    const phase = st?.phase;
    if (phase === 'complete') {
      completed = st;
      break;
    }
    if (phase === 'failed' || phase === 'cancelled') {
      const reason = st?.error || st?.message_zh || phase;
      throw new Error(`FreeVideo image generation ${phase === 'cancelled' ? 'cancelled' : 'failed'}: ${reason}`);
    }
    if (!stRes.ok || st?.error) {
      const reason = st?.error || st?.message_zh || `HTTP ${stRes.status}`;
      throw new Error(`FreeVideo image status error: ${reason}`);
    }
    const pct = typeof st?.fraction === 'number' ? ` ${Math.round(st.fraction * 100)}%` : '';
    await opts.onProgress?.(`Generating locally (${phase || 'queued'}${pct})...`);
    await delay(delayMs, undefined, { signal: opts.signal }).catch(() => {
      throw new Error('Local generation cancelled by user');
    });
    delayMs = Math.min(1500, Math.round(delayMs * 1.6));
  }
  if (!completed?.file) throw new Error(`FreeVideo image job ${job} timed out or produced no image`);

  // 5. Download the output (finished pictures live under the input folder's freevideo-image subfolder).
  const at = completed.file.lastIndexOf('/');
  const filename = at < 0 ? completed.file : completed.file.slice(at + 1);
  const subfolder = at < 0 ? '' : completed.file.slice(0, at);
  const qs = new URLSearchParams({ filename, subfolder, type: 'input' });
  const viewUrl = `${baseUrl}/view?${qs.toString()}`;
  const viewRes = await fetch(viewUrl, {
    headers: buildAuthHeaders(opts.apiKey),
    signal: withTimeout(opts.signal, 120_000),
  });
  if (!viewRes.ok) throw new Error(`Failed to download local image ${filename} (HTTP ${viewRes.status})`);
  const buffer = Buffer.from(await viewRes.arrayBuffer());
  const headerMime = viewRes.headers.get('content-type')?.split(';')[0]?.trim();
  const mimeType = headerMime && headerMime !== 'application/octet-stream'
    ? headerMime
    : inferMimeTypeFromFilename(filename, 'image/png');
  return { outputs: [{ buffer, mimeType, sourceUrl: viewUrl }], predictionId: job };
}

export async function generateLocalImage(
  opts: LocalImageGenerationOptions,
): Promise<LocalGenerationResult> {
  const engine = detectLocalVideoEngine({ baseUrl: opts.baseUrl, notes: opts.notes });
  const { width, height } = computeDimensions(opts.aspectRatio, opts.resolution);

  if (engine === 'tela') {
    return generateViaTelaImage({
      ...opts,
      width,
      height,
      resolveMedia: resolveInputMedia,
    });
  }

  if (engine === 'sglang') {
    const baseUrl = cleanHttpBaseUrl(opts.baseUrl);
    const imagesUrl = baseUrl.endsWith('/v1') ? `${baseUrl}/images/generations` : `${baseUrl}/v1/images/generations`;
    const res = await fetch(imagesUrl, {
      method: 'POST',
      headers: buildAuthHeaders(opts.apiKey, { 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        model: opts.model,
        prompt: opts.prompt,
        size: `${width}x${height}`,
      }),
      signal: withTimeout(opts.signal, 120_000),
    });
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(`Local /v1/images/generations failed (HTTP ${res.status}): ${errText.slice(0, 300)}`);
    }
    const json = (await res.json()) as { data?: Array<{ b64_json?: string; url?: string }> };
    const outputs: LocalMediaOutput[] = [];
    for (const item of json.data ?? []) {
      if (item.b64_json) {
        outputs.push({ buffer: Buffer.from(item.b64_json, 'base64'), mimeType: 'image/png' });
      } else if (item.url) {
        const dlUrl = new URL(item.url, `${baseUrl}/`).toString();
        const dl = await fetch(dlUrl, {
          headers: buildAuthHeaders(opts.apiKey),
          signal: withTimeout(opts.signal, 60_000),
        });
        if (!dl.ok) throw new Error(`Failed to download local image (${dl.status})`);
        outputs.push({
          buffer: Buffer.from(await dl.arrayBuffer()),
          mimeType: dl.headers.get('content-type')?.split(';')[0]?.trim() || 'image/png',
          sourceUrl: dlUrl,
        });
      }
    }
    if (!outputs.length) throw new Error('Local image endpoint returned no images');
    return { outputs };
  }

  if (engine === 'h3c' || engine === 'h3-ncnn') {
    throw new Error(`${engine} CLI engine only supports video generation. Use FreeVideo/ComfyUI or a cloud image model for still images.`);
  }

  const baseUrl = cleanHttpBaseUrl(opts.baseUrl);
  await ensureLocalEngineStarted(engine, baseUrl, opts.notes, opts.apiKey, opts.signal, opts.onProgress);

  // FreeVideo 走自己的图片生成协议（私有端点），不是标准 ComfyUI 节点
  if (engine === 'freevideo') {
    return generateViaFreeVideoImage(opts);
  }

  // ComfyUI image workflow
  const seed = opts.seed ?? Math.floor(Math.random() * 2_147_483_647);

  // Upload all reference images: [0] identity/clothing, [1] optional pose reference.
  const refNames: string[] = [];
  if (opts.referenceImages?.length) {
    for (let i = 0; i < opts.referenceImages.length; i++) {
      refNames.push(await uploadComfyImage(baseUrl, opts.apiKey, opts.referenceImages[i], `qwen_ref_${i + 1}.png`, opts.signal));
    }
  }

  let workflow: Record<string, unknown>;
  if (isSdxlModel(opts.model)) {
    const sdxlSize = clampSdxlDimensions(width, height);
    workflow = buildSdxlComfyImageWorkflow(
      { prompt: opts.prompt, negativePrompt: opts.negativePrompt, seed },
      refNames,
      sdxlSize.width,
      sdxlSize.height,
    );
  } else if (isQwen21Model(opts.model)) {
    workflow = buildQwen21ComfyImageWorkflow(
      { prompt: opts.prompt, negativePrompt: opts.negativePrompt, seed },
      refNames,
    );
  } else {
    const refName = refNames[0];
    workflow = {
      '1': {
        class_type: 'MiniMaxH3ImageGenerate',
        inputs: {
          prompt: opts.prompt,
          ...(opts.negativePrompt ? { negative_prompt: opts.negativePrompt } : {}),
          width,
          height,
          seed,
          ...(refName ? { reference_image: ['3', 0] } : {}),
        },
      },
      '2': {
        class_type: 'SaveImage',
        inputs: {
          images: ['1', 0],
          filename_prefix: 'opentv_h3_img',
        },
      },
    };
    if (refName) {
      workflow['3'] = {
        class_type: 'LoadImage',
        inputs: { image: refName },
      };
    }
  }

  return runComfyPromptAndDownload({
    baseUrl,
    apiKey: opts.apiKey,
    workflow,
    preferImages: true,
    signal: opts.signal,
    onProgress: opts.onProgress,
  });
}

export async function runLocalH3Doctor(
  repoRoot: string,
  opts?: { refresh?: boolean },
): Promise<LocalH3DoctorReport> {
  const now = Date.now();
  if (
    !opts?.refresh &&
    doctorCache &&
    doctorCache.repoRoot === repoRoot &&
    now - doctorCache.fetchedAt < DOCTOR_CACHE_TTL_MS
  ) {
    return doctorCache.report;
  }

  const scriptPath = path.join(repoRoot, 'scripts', 'local-h3', 'doctor-h3.mjs');
  const { stdout } = await execFileAsync(process.execPath, [scriptPath, '--json'], {
    cwd: repoRoot,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', OPENTV_DOCTOR_DISPLAY_NAME: BRAND.displayName },
    windowsHide: true,
    timeout: 10_000,
    maxBuffer: 2 * 1024 * 1024,
  });

  const report = JSON.parse(stdout) as LocalH3DoctorReport;
  doctorCache = { repoRoot, fetchedAt: now, report };
  return report;
}

export async function verifyLocalH3Engine(report: LocalH3DoctorReport, targetEngine?: 'h3c' | 'h3-ncnn'): Promise<boolean> {
  if (targetEngine === 'h3-ncnn') return verifyH3NcnnEngine(report);
  const service = report.services.find((item) => item.engine === 'h3c' && item.running);
  if (!service?.binaryPath || !service.endpoint) return false;
  try {
    if (service.binaryPath === bundledH3) await verifyBundledH3();
    await execFileAsync(service.binaryPath, ['--info', '-d', service.endpoint.slice('h3c://'.length)], {
      cwd: path.dirname(service.binaryPath), timeout: 10_000,
    });
    return true;
  } catch {
    return false;
  }
}
