import { openSync, closeSync, promises as fs } from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { request as httpRequest } from 'node:http';
import { randomUUID } from 'node:crypto';
import { ROUTES } from './model-router.ts';

/**
 * On-demand startup for the local llama.cpp chat brain, coordinated with the
 * GPU dual-mode guard (gpu-dual-mode-guard.ps1) instead of fighting it.
 *
 * Cooperation protocol:
 *  - Probe the target baseUrl first: online means no-op.
 *  - Check render engine busyness (ComfyUI queue and torch VRAM). When busy, do
 *    NOT start or load the LLM; report engine-busy so the caller can fall back
 *    to the cloud route without stealing VRAM from a render in progress.
 *  - When idle, write a demand record into guard-ipc/llm-demand.json. A live
 *    guard notices within one cycle, skips its idle debounce and starts llama.
 *  - Only when the guard is absent (stale status.json) do we spawn llama-server
 *    directly once (detached, hidden window), with a long cooldown.
 *  - Poll the target /models endpoint until ready or timeout. Concurrent
 *    callers share one in-flight ensure operation (single-flight, idempotent).
 */

const GUARD_IPC_DIR = 'E:\\AI\\Qwen36-35B\\guard-ipc';
export const DEFAULT_LOCAL_LLM_BASE_URL = 'http://127.0.0.1:8080/v1';
const DEMAND_PATH = path.join(GUARD_IPC_DIR, 'llm-demand.json');
const GUARD_STATUS_PATH = path.join(GUARD_IPC_DIR, 'status.json');

const LLAMA_SERVER_EXE = 'E:\\AI\\Qwen36-35B\\llama.cpp\\llama-server.exe';
const LLAMA_BASE_DIR = 'E:\\AI\\Qwen36-35B';
const LLAMA_MODEL = path.join(LLAMA_BASE_DIR, 'models', 'Qwen3.6-35B-A3B-Uncensored-HauhauCS-Aggressive-Q4_K_M.gguf');
const LLAMA_MMPROJ = path.join(LLAMA_BASE_DIR, 'models', 'mmproj-Qwen3.6-35B-A3B-Uncensored-HauhauCS-Aggressive-f16.gguf');
const LLAMA_DIRECT_LOG = path.join(LLAMA_BASE_DIR, 'server_8080_direct.log');

const GENERATOR_PORTS = [8189, 8188];
const DEFAULT_BUSY_VRAM_GB = 2.0;
const GUARD_FRESH_MS = 40_000;
const DEMAND_TTL_MS = 600_000;
const DEMAND_WRITE_INTERVAL_MS = 5_000;
const DIRECT_SPAWN_COOLDOWN_MS = 180_000;
const POLL_INTERVAL_MS = 2_000;

export type LocalLlmEnsureReason = 'engine-busy' | 'timeout';
export type LocalLlmEnsureResult =
  | { ok: true; waitedMs: number }
  | { ok: false; reason: LocalLlmEnsureReason; waitedMs: number };

export interface GuardStatusSnapshot {
  updatedAtUnixMs: number;
  engineBusy: boolean;
  llmOnline: boolean;
}

export interface LocalLlmAutostartDeps {
  isOnline: (baseUrl: string) => Promise<boolean>;
  isEngineBusy: (busyVramGb: number) => Promise<boolean>;
  writeDemand: () => Promise<void>;
  readGuardStatus: () => Promise<GuardStatusSnapshot | null>;
  directStart: () => Promise<void>;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
}

export interface EnsureLocalLlmOptions {
  baseUrl: string;
  timeoutMs?: number;
  busyVramGb?: number;
  signal?: AbortSignal;
  onWaiting?: () => void | Promise<void>;
  deps?: Partial<LocalLlmAutostartDeps>;
}

interface HttpProbe {
  status: number;
  body: string;
}

function httpGet(urlString: string, timeoutMs: number): Promise<HttpProbe> {
  return new Promise((resolve, reject) => {
    let settled = false;
    // Fresh socket per probe (no keep-alive pool): avoids reusing a half-closed llama socket.
    const req = httpRequest(urlString, {
      method: 'GET',
      agent: false,
      headers: { Accept: 'application/json', Connection: 'close' },
    }, (res) => {
      const chunks: Buffer[] = [];
      let total = 0;
      res.on('data', (chunk: Buffer) => {
        total += chunk.length;
        if (total <= 1024 * 1024) chunks.push(chunk);
      });
      res.on('end', () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') });
      });
      res.on('error', (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err);
      });
    });
    const timer = setTimeout(() => {
      if (settled) return;
      req.destroy(new Error('Local probe timed out'));
    }, timeoutMs);
    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
    req.end();
  });
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => { setTimeout(resolve, ms); });
}

/** True for the local llama.cpp chat provider or an explicit loopback :8080 baseUrl. */
export function isLocalLlmRoute(providerId: string | undefined, baseUrl: string): boolean {
  if (providerId === ROUTES.light.providerId) return true;
  try {
    const url = new URL(baseUrl);
    const host = url.hostname.toLowerCase();
    const loopback = host === '127.0.0.1' || host === 'localhost' || host === '[::1]' || host === '::1';
    return loopback && url.port === '8080';
  } catch {
    // fail-open: malformed baseUrl is not treated as a local llama route
    return false;
  }
}

function modelsUrl(baseUrl: string): string {
  return baseUrl.replace(/\/+$/, '') + '/models';
}

function healthUrl(baseUrl: string): string {
  const u = new URL(baseUrl);
  return `${u.origin}/health`;
}

/** True when the queue payload has running or pending render jobs. */
export function queueHasWork(payload: unknown): boolean {
  if (!payload || typeof payload !== 'object') return false;
  const q = payload as { queue_running?: unknown; queue_pending?: unknown };
  return (Array.isArray(q.queue_running) && q.queue_running.length > 0)
    || (Array.isArray(q.queue_pending) && q.queue_pending.length > 0);
}

/** Max torch-allocated VRAM (in GB) reported by a ComfyUI system_stats payload. */
export function torchVramUsedGb(payload: unknown): number {
  if (!payload || typeof payload !== 'object') return 0;
  const devices = (payload as { devices?: unknown }).devices;
  if (!Array.isArray(devices)) return 0;
  let maxBytes = 0;
  for (const dev of devices) {
    if (!dev || typeof dev !== 'object') continue;
    const t = (dev as { torch_vram_total?: unknown }).torch_vram_total;
    if (typeof t === 'number' && Number.isFinite(t) && t > maxBytes) maxBytes = t;
  }
  return maxBytes / (1024 * 1024 * 1024);
}

export function isGuardStatusFresh(snapshot: GuardStatusSnapshot | null, nowMs: number): boolean {
  if (!snapshot || !Number.isFinite(snapshot.updatedAtUnixMs)) return false;
  const age = nowMs - snapshot.updatedAtUnixMs;
  return age >= -30_000 && age <= GUARD_FRESH_MS;
}

async function defaultIsOnline(baseUrl: string): Promise<boolean> {
  try {
    const health = await httpGet(healthUrl(baseUrl), 2_000);
    if (health.status === 200) return true;
    if (health.status !== 404) return false;
  } catch {
    // fail-open: connection refused means the local model is offline
    return false;
  }
  try {
    const res = await httpGet(modelsUrl(baseUrl), 2_000);
    return res.status === 200 && res.body.includes('"data"');
  } catch {
    // fail-open: unreachable models endpoint means the local model is offline
    return false;
  }
}

function parseJson(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    // fail-open: partial or non-JSON response is treated as no usable payload
    return null;
  }
}

async function safeHttpGet(urlString: string): Promise<HttpProbe | null> {
  try {
    return await httpGet(urlString, 2_000);
  } catch {
    // fail-open: an offline render engine refuses loopback connections
    return null;
  }
}

async function defaultIsEngineBusy(busyVramGb: number): Promise<boolean> {
  let anyEngineReached = false;
  let busy = false;
  await Promise.all(GENERATOR_PORTS.map(async (port) => {
    const origin = `http://127.0.0.1:${port}`;
    const [queueRes, statsRes] = await Promise.all([
      safeHttpGet(`${origin}/queue`),
      safeHttpGet(`${origin}/system_stats`),
    ]);
    if (queueRes?.status === 200) {
      anyEngineReached = true;
      if (queueHasWork(parseJson(queueRes.body))) busy = true;
    }
    if (statsRes?.status === 200) {
      anyEngineReached = true;
      if (torchVramUsedGb(parseJson(statsRes.body)) >= busyVramGb) busy = true;
    }
  }));
  if (!anyEngineReached) {
    const snap = await readGuardStatusFile();
    if (isGuardStatusFresh(snap, Date.now()) && snap?.engineBusy) return true;
  }
  return busy;
}

async function readGuardStatusFile(): Promise<GuardStatusSnapshot | null> {
  try {
    const raw = (await fs.readFile(GUARD_STATUS_PATH, 'utf8')).replace(/^\uFEFF/, '');
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (typeof parsed.updatedAtUnixMs !== 'number') return null;
    return {
      updatedAtUnixMs: parsed.updatedAtUnixMs,
      engineBusy: parsed.engineBusy === true,
      llmOnline: parsed.llmOnline === true,
    };
  } catch {
    // fail-open: missing status file means no guard heartbeat is available
    return null;
  }
}

async function writeDemandFile(): Promise<void> {
  await fs.mkdir(GUARD_IPC_DIR, { recursive: true });
  const tmp = `${DEMAND_PATH}.${randomUUID().slice(0, 8)}.tmp`;
  const payload = JSON.stringify({
    requestedAtUnixMs: Date.now(),
    ttlMs: DEMAND_TTL_MS,
    source: 'opentv',
  });
  await fs.writeFile(tmp, payload, 'utf8');
  await fs.rename(tmp, DEMAND_PATH);
}

function defaultDirectStart(): Promise<void> {
  return new Promise((resolve, reject) => {
    const fd = openSync(LLAMA_DIRECT_LOG, 'a');
    try {
      const child = spawn(LLAMA_SERVER_EXE, [
        '-m', LLAMA_MODEL,
        '--mmproj', LLAMA_MMPROJ,
        '--alias', 'qwen36-vl',
        '--port', '8080',
        '--host', '127.0.0.1',
        '-c', '131072',
        '-ngl', '99',
        '--cpu-moe',
        '--moe-cache-mib', '5120',
        '-fa', 'on',
        '-ctk', 'q8_0',
        '-ctv', 'q8_0',
        '-t', '16',
        '-tb', '16',
        '--parallel', '1',
        '--jinja',
      ], {
        cwd: LLAMA_BASE_DIR,
        detached: true,
        windowsHide: true,
        stdio: ['ignore', fd, fd],
      });
      child.once('error', (err) => { closeSync(fd); reject(err); });
      child.once('spawn', () => {
        child.unref();
        closeSync(fd);
        resolve();
      });
    } catch (error) {
      closeSync(fd);
      reject(error instanceof Error ? error : new Error('Direct LLM spawn failed'));
    }
  });
}

const defaultDeps: LocalLlmAutostartDeps = {
  isOnline: defaultIsOnline,
  isEngineBusy: defaultIsEngineBusy,
  writeDemand: writeDemandFile,
  readGuardStatus: readGuardStatusFile,
  directStart: defaultDirectStart,
  sleep: defaultSleep,
  now: () => Date.now(),
};

let inflightDefault: Promise<LocalLlmEnsureResult> | null = null;
let lastDirectSpawnAt = 0;

async function runEnsureLoop(
  baseUrl: string,
  timeoutMs: number,
  busyVramGb: number,
  signal: AbortSignal | undefined,
  deps: LocalLlmAutostartDeps,
  onWaiting?: () => void | Promise<void>,
): Promise<LocalLlmEnsureResult> {
  const start = deps.now();
  const deadline = start + timeoutMs;
  let lastDemandWrite = 0;
  let notifiedWaiting = false;

  for (;;) {
    signal?.throwIfAborted();
    if (await deps.isOnline(baseUrl)) return { ok: true, waitedMs: deps.now() - start };
    if (await deps.isEngineBusy(busyVramGb)) {
      // A render owns the GPU (or the guard says so): never fight it for VRAM.
      return { ok: false, reason: 'engine-busy', waitedMs: deps.now() - start };
    }
    if (deps.now() >= deadline) {
      return { ok: false, reason: 'timeout', waitedMs: deps.now() - start };
    }
    if (!notifiedWaiting) {
      notifiedWaiting = true;
      await onWaiting?.();
    }

    if (deps.now() - lastDemandWrite >= DEMAND_WRITE_INTERVAL_MS) {
      await deps.writeDemand();
      lastDemandWrite = deps.now();
    }
    const guard = await deps.readGuardStatus();
    if (!isGuardStatusFresh(guard, deps.now())) {
      if (deps.now() - lastDirectSpawnAt >= DIRECT_SPAWN_COOLDOWN_MS) {
        lastDirectSpawnAt = deps.now();
        await deps.directStart();
      }
    }

    const remaining = Math.max(0, deadline - deps.now());
    await deps.sleep(Math.min(POLL_INTERVAL_MS, remaining));
  }
}

/**
 * Ensure the local llama.cpp endpoint is ready to answer. Returns a structured
 * result instead of throwing for expected unavailability (render busy / timeout).
 */
export function ensureLocalLlmReady(options: EnsureLocalLlmOptions): Promise<LocalLlmEnsureResult> {
  const timeoutMs = options.timeoutMs ?? 150_000;
  const busyVramGb = options.busyVramGb ?? DEFAULT_BUSY_VRAM_GB;

  if (options.deps) {
    const deps: LocalLlmAutostartDeps = { ...defaultDeps, ...options.deps };
    return runEnsureLoop(options.baseUrl, timeoutMs, busyVramGb, options.signal, deps, options.onWaiting);
  }

  if (!inflightDefault) {
    inflightDefault = runEnsureLoop(options.baseUrl, timeoutMs, busyVramGb, undefined, defaultDeps, options.onWaiting)
      .finally(() => { inflightDefault = null; });
  }
  return inflightDefault.then(async (result) => {
    options.signal?.throwIfAborted();
    return result;
  });
}
