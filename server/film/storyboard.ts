import { readdir, readFile, stat, mkdtemp, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { AssetRef, AspectRatio, CanvasDocument } from '../../shared/types.ts';
import { runCommand } from '../child-processes.ts';
import type { ProjectStore } from '../projects/store.ts';
import { buildFilmCanvasFromData } from './build.ts';
import { FILM_CHANNELS, summarizeFilmPreset, type FilmChannelOverride, type FilmPreset, type FilmRefSpec, type FilmShotSpec } from './plan.ts';

export const STORYBOARD_MAX_REFERENCES = 9;
const H3_SECTION_HEADERS = [
  'subject_definitions',
  'summary',
  'retention_analysis',
  'detailed_description',
  'overall_soundscape',
  'non_diegetic_music',
] as const;
const IMAGE_EXT = new Set(['.png', '.jpg', '.jpeg', '.webp']);

export type StoryboardChannel = 'v3' | 'official' | 'freevideo';
export type StoryboardSubjectKind = 'scene' | 'char' | 'prop';

export interface StoryboardInputOptions {
  storyboard?: unknown;
  storyboardPath?: string;
  script?: unknown;
  scriptPath?: string;
  outline?: unknown;
  outlinePath?: string;
  art?: unknown;
  artPath?: string;
  name?: string;
  style?: string;
  channel?: StoryboardChannel;
  resolution?: string;
  episodes?: number[];
  segmentIds?: string[];
  startSegment?: number;
  maxSegments?: number;
  maxSegmentSeconds?: number;
  /** Optional path to shuohao novel-storyboard.mjs to run its 18-gate check before building. */
  validatorScriptPath?: string;
}

export interface StoryboardAssetOptions {
  /** Project asset relativePath or unique filename fragment per subject key (e.g. C01 / S02 / P01). */
  assets?: Record<string, string>;
  /** Local image file absolute path per subject key to import into project assets. */
  localImages?: Record<string, string>;
  /** Directory holding shuohao exported sheets (<slug>-sheet.png) or character-refs folders. */
  imagesDir?: string;
}

export interface StoryboardSubjectInfo {
  key: string;
  kind: StoryboardSubjectKind;
  id: string;
  label: string;
  descriptor: string;
  /** Segments and Picture numbers where this subject is used. */
  usages: Array<{ segmentId: string; picture: number }>;
}

export interface StoryboardSegmentPreview {
  segmentId: string;
  episode: number;
  shotId: string;
  label: string;
  sceneIndex: number;
  sceneId: string | null;
  durationSec: number;
  cutCount: number;
  refs: Array<{ picture: number; key: string; label: string; kind: StoryboardSubjectKind }>;
}

export interface StoryboardPlan {
  preset: FilmPreset;
  subjects: StoryboardSubjectInfo[];
  segments: StoryboardSegmentPreview[];
  warnings: string[];
  totalDurationSec: number;
  aspectRatio: AspectRatio;
  channel: StoryboardChannel;
  channels: FilmChannelOverride;
  name: string;
}

export interface StoryboardPreviewSubject extends StoryboardSubjectInfo {
  /** Project asset relativePath suggested by explicit map or auto-match, if any. */
  resolvedAssetPath: string | null;
  /** Local image file path on disk suggested for import (used when imagesDir is given). */
  suggestedLocalImage: string | null;
  candidateAssets: Array<{ relativePath: string; name: string }>;
}

export interface StoryboardPreviewResult {
  name: string;
  aspectRatio: AspectRatio;
  resolution: string;
  totalDurationSec: number;
  segmentCount: number;
  channel: StoryboardChannel;
  subjects: StoryboardPreviewSubject[];
  segments: StoryboardSegmentPreview[];
  preset: FilmPreset;
  missingCount: number;
  warnings: string[];
  gate?: StoryboardGateResult;
}

export interface StoryboardGateResult {
  ran: boolean;
  ok: boolean;
  detail: string;
}

export interface StoryboardBuildResult {
  canvas: CanvasDocument;
  name: string;
  shotCount: number;
  totalDurationSec: number;
  summary: ReturnType<typeof summarizeFilmPreset>;
  preset: FilmPreset;
  assetMap: Record<string, string>;
  missingSubjects: Array<{ key: string; label: string }>;
  importedAssets: Array<{ key: string; relativePath: string }>;
  fallbackSegments: string[];
  warnings: string[];
  gate?: StoryboardGateResult;
}

interface RecordLike { [key: string]: unknown }

interface LoadedBundle {
  storyboard: RecordLike;
  script?: RecordLike;
  outline?: RecordLike;
  art?: RecordLike;
  dir: string | null;
}

interface SegmentSpecLike {
  id?: unknown;
  sceneIndex?: unknown;
  cuts?: Array<{ seconds?: unknown; characters?: unknown; props?: unknown; size?: unknown }>;
  h3Prompt?: unknown;
}

function isRecord(value: unknown): value is RecordLike {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

async function readJsonObject(filePath: string, label: string): Promise<RecordLike> {
  const abs = path.resolve(filePath);
  if (path.extname(abs).toLowerCase() !== '.json') throw new Error(`${label} must be a .json file: ${abs}`);
  const info = await stat(abs);
  if (!info.isFile()) throw new Error(`${label} is not a file: ${abs}`);
  if (info.size > 20 * 1024 * 1024) throw new Error(`${label} is larger than 20 MB: ${abs}`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(abs, 'utf8'));
  } catch (err) {
    throw new Error(`${label} is not valid JSON (${abs}): ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!isRecord(parsed)) throw new Error(`${label} top-level value must be a JSON object.`);
  return parsed;
}

function pickSiblingJson(files: string[], exact: string, suffix: string): string | null {
  if (files.includes(exact)) return exact;
  const matches = files.filter(f => f.toLowerCase().endsWith(suffix)).sort();
  return matches[0] ?? null;
}

async function loadBundle(opts: StoryboardInputOptions): Promise<LoadedBundle> {
  let storyboard: RecordLike | undefined;
  let dir: string | null = null;
  let dirFiles: string[] = [];
  if (opts.storyboard !== undefined && opts.storyboard !== null) {
    if (!isRecord(opts.storyboard)) throw new Error('storyboard must be a JSON object.');
    storyboard = opts.storyboard;
  }
  if (!storyboard && opts.storyboardPath?.trim()) {
    const abs = path.resolve(opts.storyboardPath.trim());
    storyboard = await readJsonObject(abs, 'storyboardPath');
    dir = path.dirname(abs);
  }
  if (!storyboard) throw new Error('Provide either storyboard (inline JSON) or storyboardPath (a storyboard.json path on disk).');
  if (dir) {
    try { dirFiles = (await readdir(dir)).filter(f => f.toLowerCase().endsWith('.json')); } catch {
      // fail-open: sibling JSON auto-discovery is optional; explicit paths still work.
    }
  }
  const loadSibling = async (inline: unknown, filePath: string | undefined, label: string, exact: string, suffix: string) => {
    if (inline !== undefined && inline !== null) {
      if (!isRecord(inline)) throw new Error(`${label} must be a JSON object.`);
      return inline as RecordLike;
    }
    if (filePath?.trim()) return readJsonObject(filePath.trim(), label);
    if (dir) {
      const sibling = pickSiblingJson(dirFiles, exact, suffix);
      if (sibling && path.resolve(path.join(dir, sibling)) !== path.resolve(opts.storyboardPath ?? '')) {
        return readJsonObject(path.join(dir, sibling), label);
      }
    }
    return undefined;
  };
  const script = await loadSibling(opts.script, opts.scriptPath, 'script', 'script.json', '-script.json');
  const outline = await loadSibling(opts.outline, opts.outlinePath, 'outline', 'outline.json', '-outline.json');
  const art = await loadSibling(opts.art, opts.artPath, 'art', 'art.json', '-art.json');
  return { storyboard, ...(script ? { script } : {}), ...(outline ? { outline } : {}), ...(art ? { art } : {}), dir };
}

/** shuohao slug: keep Chinese characters, turn whitespace and reserved filename chars into '-'. */
export function storyboardSlug(value: string): string {
  return value.trim().replace(/[\s/\\:*?"<>|·]+/g, '-').replace(/^-+|-+$/g, '');
}

/** Insert the style sentence on the line right after `detailed_description:`, per shuohao H3 convention. */
export function applyH3Style(h3Prompt: string, style: string | undefined): string {
  const cleanStyle = (style ?? '').replace(/\s+/g, ' ').trim();
  if (!cleanStyle) return h3Prompt.trim();
  const lines = h3Prompt.replace(/\r\n/g, '\n').split('\n');
  const idx = lines.findIndex(line => /^detailed_description:\s*$/i.test(line.trim()));
  if (idx < 0) return `${cleanStyle}\n${h3Prompt.trim()}`;
  const body = lines[idx + 1]?.trim() ?? '';
  if (body.startsWith(cleanStyle)) return lines.join('\n').trim();
  lines.splice(idx + 1, 0, '', cleanStyle, '');
  return lines.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

function extractSection(prompt: string, header: string): string {
  const start = prompt.indexOf(`${header}:`);
  if (start < 0) return '';
  const after = prompt.slice(start + header.length + 1);
  const nextIdx = H3_SECTION_HEADERS
    .filter(h => h !== header)
    .map(h => after.indexOf(`\n${h}:`))
    .filter(i => i >= 0)
    .sort((a, b) => a - b)[0];
  return (nextIdx !== undefined ? after.slice(0, nextIdx) : after).trim();
}

function firstDescriptorPhrase(lineBody: string): string {
  const phrase = lineBody.split(/,| with | wearing /i)[0]?.trim() ?? lineBody.trim();
  return phrase.length > 48 ? `${phrase.slice(0, 45).trim()}...` : phrase;
}

function nameMap(list: unknown): Map<string, string> {
  const map = new Map<string, string>();
  if (!Array.isArray(list)) return map;
  for (const item of list) {
    if (isRecord(item) && typeof item.id === 'string' && typeof item.name === 'string' && item.name.trim()) {
      map.set(item.id, item.name.trim());
    }
  }
  return map;
}

function parsePictureSubjects(subDefs: string): Map<number, { descriptor: string }> {
  const result = new Map<number, { descriptor: string }>();
  for (const rawLine of subDefs.split('\n')) {
    const line = rawLine.trim();
    if (!line.startsWith('<Subject ')) continue;
    const subMatch = line.match(/<Subject (\d+)>/);
    const picMatch = line.match(/<Picture (\d+)>/);
    if (!subMatch || !picMatch) continue;
    const subNum = Number(subMatch[1]);
    const picNum = Number(picMatch[1]);
    if (subNum !== picNum) {
      throw new Error(`subject_definitions maps <Subject ${subNum}> to <Picture ${picNum}>; shuohao expects N == N.`);
    }
    const body = line.replace(/^<Subject \d+>\s*is\s*/i, '').replace(/\s*in\s*<Picture \d+>.*$/, '').trim();
    result.set(picNum, { descriptor: body });
  }
  return result;
}

function resolveChannel(input?: StoryboardChannel): { channel: StoryboardChannel; provider: 'comfyui' | 'freevideo'; channels: FilmChannelOverride } {
  const channel: StoryboardChannel = input === 'official' || input === 'freevideo' ? input : 'v3';
  if (channel === 'freevideo') return { channel, provider: 'freevideo', channels: {} };
  const model = channel === 'official' ? 'local/minimax-h3-ref2v-official' : FILM_CHANNELS.comfyui.model;
  return { channel, provider: 'comfyui', channels: { comfyui: { model, providerId: FILM_CHANNELS.comfyui.providerId } } };
}

export function buildStoryboardPlan(bundle: {
  storyboard: RecordLike;
  script?: RecordLike;
  outline?: RecordLike;
  art?: RecordLike;
}, opts: StoryboardInputOptions = {}): StoryboardPlan {
  const { storyboard, script, outline, art } = bundle;
  const episodes = Array.isArray(storyboard.episodes) ? storyboard.episodes : [];
  if (!episodes.length) throw new Error('Storyboard JSON has no episodes array (expected shuohao storyboard.json format).');
  if (script && !Array.isArray(script.episodes)) {
    throw new Error('script JSON was provided but has no episodes array.');
  }
  const maxSegmentSeconds = Number(opts.maxSegmentSeconds) > 0 ? Number(opts.maxSegmentSeconds) : 15;
  const charNames = nameMap(outline?.characters);
  const sceneNames = nameMap(art?.scenes);
  const propNames = nameMap(art?.props);
  const warnings: string[] = [];
  const errors: string[] = [];
  const warnOnce = (msg: string) => { if (!warnings.includes(msg)) warnings.push(msg); };

  const epFilter = Array.isArray(opts.episodes) && opts.episodes.length ? new Set(opts.episodes.map(Number)) : null;
  type FlatSeg = { epNum: number; epIndex: number; seg: SegmentSpecLike };
  const flat: FlatSeg[] = [];
  episodes.forEach((epRaw, epIndex) => {
    if (!isRecord(epRaw)) return;
    const epNum = Number(epRaw.ep ?? epIndex + 1);
    if (epFilter && !epFilter.has(epNum)) return;
    const segs = Array.isArray(epRaw.segments) ? epRaw.segments : [];
    for (const seg of segs) if (isRecord(seg)) flat.push({ epNum, epIndex, seg: seg as SegmentSpecLike });
  });
  let selected = flat;
  if (Array.isArray(opts.segmentIds) && opts.segmentIds.length) {
    const wanted = new Set(opts.segmentIds.map(String));
    selected = selected.filter(item => wanted.has(String(item.seg.id ?? '')));
  }
  const startSegment = Math.max(0, Math.floor(Number(opts.startSegment) || 0));
  if (startSegment > 0) selected = selected.slice(startSegment);
  if (opts.maxSegments && Number(opts.maxSegments) > 0) selected = selected.slice(0, Math.floor(Number(opts.maxSegments)));
  if (!selected.length) throw new Error('Storyboard segment selection is empty (check episodes / segmentIds / startSegment).');

  const { channel, provider, channels } = resolveChannel(opts.channel);
  const style = opts.style?.trim() ?? '';
  if (!style) warnOnce('No style sentence supplied; prompts may be missing their style opening sentence after detailed_description:.');
  if (!script) warnOnce('script.json was not supplied; scene reference order falls back to <Picture 1> inference. Pass script.json for exact scene mapping.');

  const refByKey = new Map<string, FilmRefSpec>();
  const subjectMap = new Map<string, StoryboardSubjectInfo>();
  const subjects: StoryboardSubjectInfo[] = [];
  const shots: FilmShotSpec[] = [];
  const segments: StoryboardSegmentPreview[] = [];
  const usedShotIds = new Set<string>();
  let totalDurationSec = 0;

  for (const { epNum, epIndex, seg } of selected) {
    const segmentId = String(seg.id ?? '').trim();
    if (!segmentId) { errors.push(`ep ${epNum}: a segment is missing its id.`); continue; }
    const cuts = Array.isArray(seg.cuts) ? seg.cuts : [];
    if (!cuts.length) { errors.push(`${segmentId}: has no cuts.`); continue; }
    const durationSec = Math.round(cuts.reduce((sum, cut) => sum + (Number(cut?.seconds) || 0), 0) * 100) / 100;
    if (!(durationSec > 0) || durationSec > maxSegmentSeconds) {
      errors.push(`${segmentId}: duration ${durationSec}s is outside (0, ${maxSegmentSeconds}s].`);
      continue;
    }
    const h3Raw = typeof seg.h3Prompt === 'string' ? seg.h3Prompt.trim() : '';
    if (!h3Raw) { errors.push(`${segmentId}: h3Prompt is empty.`); continue; }
    if (!h3Raw.startsWith('subject_definitions:')) {
      errors.push(`${segmentId}: only Ref2VA six-section h3Prompt (starting with subject_definitions:) is supported by this importer.`);
      continue;
    }
    let missingHeader = '';
    for (const h of H3_SECTION_HEADERS) {
      if (!new RegExp(`(^|\\n)${h}:`).test(h3Raw)) { missingHeader = h; break; }
    }
    if (missingHeader) { errors.push(`${segmentId}: h3Prompt is missing section ${missingHeader}:.`); continue; }
    const desc = extractSection(h3Raw, 'detailed_description');
    const shotTags = [...desc.matchAll(/\[Shot (\d+)\]/g)].map(m => Number(m[1]));
    if (shotTags.length !== cuts.length) {
      errors.push(`${segmentId}: detailed_description has ${shotTags.length} [Shot k] markers but cuts has ${cuts.length}.`);
      continue;
    }

    const subDefs = extractSection(h3Raw, 'subject_definitions');
    let picMap: Map<number, { descriptor: string }>;
    try {
      picMap = parsePictureSubjects(subDefs);
    } catch (err) {
      errors.push(`${segmentId}: ${err instanceof Error ? err.message : String(err)}`);
      continue;
    }
    const pictureNumbers = [...picMap.keys()].sort((a, b) => a - b);
    const pictureCount = pictureNumbers[pictureNumbers.length - 1] ?? 0;
    if (pictureCount !== pictureNumbers.length || pictureCount === 0) {
      errors.push(`${segmentId}: subject_definitions <Picture N> numbering is not contiguous starting at 1.`);
      continue;
    }

    const scriptEps = Array.isArray(script?.episodes) ? script.episodes.filter(isRecord) : [];
    const scriptEp = scriptEps.find(e => Number(e.ep) === epNum) ?? scriptEps[epIndex];
    const scenes = Array.isArray(scriptEp?.scenes) ? scriptEp.scenes.filter(isRecord) : [];
    const sceneIndex = Number(seg.sceneIndex) || 1;
    const sceneObj = scenes[sceneIndex - 1];
    const sceneId = typeof sceneObj?.sceneId === 'string' && sceneObj.sceneId.trim() ? sceneObj.sceneId.trim() : null;

    const charIds: string[] = [];
    const propIds: string[] = [];
    for (const cut of cuts) {
      const chars = Array.isArray(cut.characters) ? cut.characters.map(String) : [];
      for (const cid of chars) if (cid !== 'VO' && cid && !charIds.includes(cid)) charIds.push(cid);
      const props = Array.isArray(cut.props) ? cut.props.map(String) : [];
      for (const pid of props) if (pid && !propIds.includes(pid)) propIds.push(pid);
    }

    type ResolvedSubj = { kind: StoryboardSubjectKind; id: string; label: string; descriptor: string };
    const ordered: ResolvedSubj[] = [];
    if (sceneId) {
      ordered.push({ kind: 'scene', id: sceneId, label: sceneNames.get(sceneId) ?? sceneId, descriptor: picMap.get(1)?.descriptor ?? sceneId });
    }
    for (const cid of charIds) ordered.push({ kind: 'char', id: cid, label: charNames.get(cid) ?? cid, descriptor: '' });
    for (const pid of propIds) ordered.push({ kind: 'prop', id: pid, label: propNames.get(pid) ?? pid, descriptor: '' });

    if (ordered.length !== pictureCount) {
      if (!sceneId && ordered.length + 1 === pictureCount) {
        const firstDesc = picMap.get(1)?.descriptor ?? `Scene ${sceneIndex}`;
        ordered.unshift({
          kind: 'scene',
          id: `scene-e${epNum}-s${sceneIndex}`,
          label: firstDescriptorPhrase(firstDesc),
          descriptor: firstDesc,
        });
        warnOnce(`Segment ${segmentId} scene slot was inferred from <Picture 1> because script.json sceneId was unavailable.`);
      } else {
        errors.push(`${segmentId}: prompt defines ${pictureCount} pictures, but script/subjects resolved to ${ordered.length} (check script.json match).`);
        continue;
      }
    }

    const refKeys: string[] = [];
    const refsForPreview: StoryboardSegmentPreview['refs'] = [];
    ordered.forEach((subj, i) => {
      const picture = i + 1;
      const picDef = picMap.get(picture);
      if (!picDef) {
        errors.push(`${segmentId}: missing <Picture ${picture}> definition in subject_definitions.`);
        return;
      }
      // Prefer a real key collision-safe id; suffix kind when two kinds share an id string.
      const rawKey = subj.id;
      const key = subjectMap.has(rawKey) && subjectMap.get(rawKey)!.kind !== subj.kind ? `${subj.kind}:${rawKey}` : rawKey;
      const descriptor = subj.descriptor || picDef.descriptor;
      let entry = subjectMap.get(key);
      if (!entry) {
        entry = { key, kind: subj.kind, id: subj.id, label: subj.label, descriptor, usages: [] };
        subjectMap.set(key, entry);
        subjects.push(entry);
      }
      entry.usages.push({ segmentId, picture });
      if (!refByKey.has(key)) refByKey.set(key, { key, label: entry.label, prompt: '' });
      refKeys.push(key);
      refsForPreview.push({ picture, key, label: entry.label, kind: entry.kind });
    });
    if (refKeys.length > STORYBOARD_MAX_REFERENCES) {
      errors.push(`${segmentId}: needs ${refKeys.length} reference images, exceeding H3 limit of ${STORYBOARD_MAX_REFERENCES}.`);
      continue;
    }

    const baseShotId = `shot-${segmentId.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`;
    let shotId = baseShotId || `shot-${shots.length + 1}`;
    let suffix = 2;
    while (usedShotIds.has(shotId)) shotId = `${baseShotId}-${suffix++}`;
    usedShotIds.add(shotId);
    const label = `${segmentId} · ${durationSec}s · ${cuts.length} cuts`;
    shots.push({
      id: shotId,
      label,
      mode: refKeys.length ? 'reference-to-video' : 'text-to-video',
      provider,
      durationSec,
      refKeys,
      prompt: applyH3Style(h3Raw, style),
    });
    totalDurationSec += durationSec;
    segments.push({
      segmentId,
      episode: epNum,
      shotId,
      label,
      sceneIndex,
      sceneId,
      durationSec,
      cutCount: cuts.length,
      refs: refsForPreview,
    });
  }

  if (errors.length) throw new Error(`Storyboard conversion failed:\n${errors.slice(0, 12).join('\n')}${errors.length > 12 ? `\n...and ${errors.length - 12} more` : ''}`);

  const sourceName = typeof storyboard.source === 'string' && storyboard.source.trim() ? storyboard.source.trim() : 'Storyboard';
  const name = opts.name?.trim() || `${sourceName} (${shots.length} segments · ${Math.round(totalDurationSec * 100) / 100}s)`;
  const totalRounded = Math.round(totalDurationSec * 100) / 100;
  const aspectRatio: AspectRatio = storyboard.aspectRatio === '9:16' || storyboard.aspectRatio === '1:1' ? storyboard.aspectRatio : '16:9';
  const resolution = opts.resolution?.trim() || '480p';
  const preset: FilmPreset = {
    id: `storyboard-${shots.length}-${Math.round(totalRounded)}s`,
    version: 1,
    name,
    summary: `Imported from shuohao storyboard (${segments.length} segments, per-segment reference nodes).`,
    aspectRatio,
    resolution,
    durationSec: totalRounded,
    refs: [...refByKey.values()],
    shots,
    perShotRefNodes: true,
  };
  return { preset, subjects, segments, warnings, totalDurationSec: totalRounded, aspectRatio, channel, channels, name };
}

export async function runShuohaoStoryboardGate(
  storyboard: RecordLike,
  bundle: { script?: RecordLike; outline?: RecordLike; art?: RecordLike },
  validatorScriptPath: string,
): Promise<StoryboardGateResult> {
  const scriptPath = validatorScriptPath.trim();
  if (!scriptPath) return { ran: false, ok: false, detail: '' };
  if (!bundle.script) {
    return { ran: false, ok: false, detail: 'shuohao 18-gate check skipped: script.json is required for validation.' };
  }
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'opentv-sb-gate-'));
  try {
    const writeTmp = async (name: string, data: RecordLike) => {
      const file = path.join(tmp, name);
      await writeFile(file, JSON.stringify(data), 'utf8');
      return file;
    };
    const args = [scriptPath, 'validate', await writeTmp('storyboard.json', storyboard), '--script', await writeTmp('script.json', bundle.script), '--no-log'];
    if (bundle.outline) args.push('--outline', await writeTmp('outline.json', bundle.outline));
    if (bundle.art) args.push('--art', await writeTmp('art.json', bundle.art));
    try {
      const out = await runCommand(process.execPath, args, { cwd: tmp, timeout: 60_000, maxBuffer: 8 * 1024 * 1024 });
      return { ran: true, ok: true, detail: out.stdout.trim().slice(-1500) };
    } catch (err) {
      const outText = err && typeof err === 'object' && 'stdout' in err ? String((err as { stdout?: unknown }).stdout ?? '') : '';
      const errText = err && typeof err === 'object' && 'stderr' in err ? String((err as { stderr?: unknown }).stderr ?? '') : '';
      const detail = `${outText}\n${errText}`.trim().slice(-2000) || (err instanceof Error ? err.message : String(err));
      return { ran: true, ok: false, detail };
    }
  } finally {
    try { await rm(tmp, { recursive: true, force: true }); } catch { /* temp dir cleanup best-effort */ }
  }
}

function fuzzyImageMatch(images: AssetRef[], wanted: string): AssetRef | undefined {
  const norm = (s: string) => s.replace(/\\/g, '/').toLowerCase();
  const byPath = images.find(a => norm(a.relativePath) === norm(wanted));
  if (byPath) return byPath;
  const w = norm(wanted);
  const matches = images.filter(a => norm(a.relativePath).includes(w) || norm(path.basename(a.relativePath)).includes(w));
  if (matches.length === 1) return matches[0];
  const stemExact = images.filter(a => norm(path.basename(a.relativePath, path.extname(a.relativePath))) === w);
  return stemExact.length === 1 ? stemExact[0] : undefined;
}

async function listImagesDirFiles(rootDir: string): Promise<string[]> {
  const out: string[] = [];
  const walk = async (dir: string, depth: number) => {
    let entries;
    try { entries = await readdir(dir, { withFileTypes: true }); } catch {
      // fail-open: an unreadable subfolder is skipped during image directory scan.
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory() && depth < 3) await walk(full, depth + 1);
      else if (entry.isFile() && IMAGE_EXT.has(path.extname(entry.name).toLowerCase())) out.push(full);
    }
  };
  await walk(rootDir, 0);
  return out.sort();
}

function pickLocalImageCandidate(files: string[], dirRoot: string, subject: StoryboardSubjectInfo): string | null {
  const slugLabel = storyboardSlug(subject.label).toLowerCase();
  const labelLower = subject.label.trim().toLowerCase();
  const stemOf = (f: string) => path.basename(f, path.extname(f)).toLowerCase();
  const sheetExact = files.find(f => stemOf(f) === `${slugLabel}-sheet` || stemOf(f) === `${labelLower}-sheet` || stemOf(f) === `${subject.id.toLowerCase()}-sheet`);
  if (sheetExact) return sheetExact;

  if (subject.kind === 'char') {
    const dirNorm = (p: string) => p.toLowerCase();
    const frontInLabelDir = files.filter(f => {
      const parent = path.basename(path.dirname(f)).toLowerCase();
      const base = stemOf(f);
      return dirNorm(parent) === dirNorm(labelLower) && /^front-full(\.v\d+)?$/.test(base);
    });
    if (frontInLabelDir.length) {
      const score = (f: string) => {
        const m = stemOf(f).match(/^front-full\.v(\d+)$/);
        return m ? Number(m[1]) : 999999; // plain front-full.png wins if present
      };
      frontInLabelDir.sort((a, b) => score(b) - score(a));
      return frontInLabelDir[0];
    }
  }
  const stemExact = files.find(f => stemOf(f) === slugLabel || stemOf(f) === labelLower);
  if (stemExact) return stemExact;
  void dirRoot;
  return null;
}

async function resolveStoryboardSubjects(store: ProjectStore, projectId: string, plan: StoryboardPlan, opts: StoryboardAssetOptions, importLocal: boolean) {
  const projectAssets = (await store.listAssets(projectId)).filter(a => a.kind === 'image');
  const imagesDir = opts.imagesDir?.trim() ? path.resolve(opts.imagesDir.trim()) : null;
  const localFiles = imagesDir ? await listImagesDirFiles(imagesDir) : [];
  const assetMap: Record<string, AssetRef> = {};
  const importedAssets: Array<{ key: string; relativePath: string }> = [];
  const subjectsOut: StoryboardPreviewSubject[] = [];

  for (const subj of plan.subjects) {
    const explicitProject = opts.assets?.[subj.key]?.trim();
    const explicitLocal = opts.localImages?.[subj.key]?.trim();
    let resolved: AssetRef | undefined;
    let suggestedLocal: string | null = null;
    let suggestedProject: string | null = null;

    if (explicitLocal) {
      if (!importLocal) {
        suggestedLocal = path.resolve(explicitLocal);
      } else {
        resolved = await store.importAssetFile(projectId, path.resolve(explicitLocal), {
          filename: path.basename(explicitLocal),
          kind: 'image',
          category: 'image',
          role: 'reference',
          source: 'local',
        });
        importedAssets.push({ key: subj.key, relativePath: resolved.relativePath });
      }
    } else if (explicitProject) {
      resolved = projectAssets.find(a => a.relativePath === explicitProject) ?? fuzzyImageMatch(projectAssets, explicitProject);
      if (!resolved && !importLocal) {
        // Leave unresolved; surface in preview so user can pick another asset.
      } else if (!resolved && importLocal) {
        throw new Error(`Explicit asset mapping for ${subj.key} ("${explicitProject}") did not match any project image.`);
      }
    } else {
      const slugLabel = storyboardSlug(subj.label);
      const autoCandidates = projectAssets.filter(a => {
        const stem = path.basename(a.relativePath, path.extname(a.relativePath)).toLowerCase();
        return stem === `${slugLabel}-sheet`.toLowerCase() || stem === `${subj.id}-sheet`.toLowerCase() || stem === subj.label.toLowerCase();
      });
      if (autoCandidates.length === 1) resolved = autoCandidates[0];

      if (!resolved && localFiles.length) {
        const candidate = pickLocalImageCandidate(localFiles, imagesDir ?? '', subj);
        if (candidate) {
          if (!importLocal) suggestedLocal = candidate;
          else {
            resolved = await store.importAssetFile(projectId, candidate, {
              filename: path.basename(candidate),
              kind: 'image',
              category: 'image',
              role: 'reference',
              source: 'local',
            });
            importedAssets.push({ key: subj.key, relativePath: resolved.relativePath });
          }
        }
      }
    }

    if (resolved) suggestedProject = resolved.relativePath;
    const candLower = [subj.label.toLowerCase(), subj.id.toLowerCase()];
    const candidateAssets = projectAssets
      .filter(a => candLower.some(c => c.length >= 2 && path.basename(a.relativePath).toLowerCase().includes(c)))
      .slice(0, 8)
      .map(a => ({ relativePath: a.relativePath, name: path.basename(a.relativePath) }));

    subjectsOut.push({ ...subj, resolvedAssetPath: suggestedProject, suggestedLocalImage: suggestedLocal, candidateAssets });
    if (resolved) assetMap[subj.key] = resolved;
  }

  const missingSubjects = plan.subjects
    .filter(s => !assetMap[s.key] && !subjectsOut.find(x => x.key === s.key)?.suggestedLocalImage)
    .map(s => ({ key: s.key, label: s.label }));
  return { assetMap, missingSubjects, importedAssets, subjectsOut };
}

export async function previewStoryboardFilm(store: ProjectStore, projectId: string, opts: StoryboardInputOptions & StoryboardAssetOptions): Promise<StoryboardPreviewResult> {
  const bundle = await loadBundle(opts);
  const gate = opts.validatorScriptPath?.trim()
    ? await runShuohaoStoryboardGate(bundle.storyboard, bundle, opts.validatorScriptPath)
    : undefined;
  const plan = buildStoryboardPlan(bundle, opts);
  const resolved = await resolveStoryboardSubjects(store, projectId, plan, opts, false);
  return {
    name: plan.name,
    aspectRatio: plan.aspectRatio,
    resolution: plan.preset.resolution,
    totalDurationSec: plan.totalDurationSec,
    segmentCount: plan.segments.length,
    channel: plan.channel,
    subjects: resolved.subjectsOut,
    segments: plan.segments,
    preset: plan.preset,
    missingCount: resolved.subjectsOut.filter(s => !s.resolvedAssetPath && !s.suggestedLocalImage).length,
    warnings: plan.warnings,
    ...(gate ? { gate } : {}),
  };
}

export async function buildFilmCanvasFromStoryboard(store: ProjectStore, projectId: string, opts: StoryboardInputOptions & StoryboardAssetOptions & { allowMissingRefs?: boolean }): Promise<StoryboardBuildResult> {
  const bundle = await loadBundle(opts);
  let gate: StoryboardGateResult | undefined;
  if (opts.validatorScriptPath?.trim()) {
    gate = await runShuohaoStoryboardGate(bundle.storyboard, bundle, opts.validatorScriptPath);
    if (gate.ran && !gate.ok) {
      throw new Error(`shuohao storyboard 18-gate check failed; canvas not built. Details:\n${gate.detail}`);
    }
  }
  const plan = buildStoryboardPlan(bundle, opts);
  const resolved = await resolveStoryboardSubjects(store, projectId, plan, opts, true);
  if (resolved.missingSubjects.length && !opts.allowMissingRefs) {
    const list = resolved.missingSubjects.map(m => `${m.key} (${m.label})`).join(', ');
    throw new Error(`Missing reference images for subjects: ${list}. Map them to project images, provide imagesDir / localImages, or enable text-to-video fallback (allowMissingRefs).`);
  }

  const assetFragments: Record<string, string> = {};
  for (const [key, asset] of Object.entries(resolved.assetMap)) assetFragments[key] = asset.relativePath;

  const built = await buildFilmCanvasFromData(store, {
    projectId,
    preset: plan.preset,
    assets: assetFragments,
    name: plan.name,
    aspectRatio: plan.aspectRatio,
    resolution: plan.preset.resolution,
    channels: plan.channels,
    allowMissingRefs: Boolean(opts.allowMissingRefs),
  });
  const warnings = [...plan.warnings];
  if (built.fallbackSegments.length) {
    warnings.push(`Segments fell back to text-to-video because reference images were missing: ${built.fallbackSegments.join('; ')}`);
  }
  return {
    canvas: built.canvas,
    name: plan.name,
    shotCount: built.shotCount,
    totalDurationSec: plan.totalDurationSec,
    summary: summarizeFilmPreset(plan.preset),
    preset: plan.preset,
    assetMap: assetFragments,
    missingSubjects: resolved.missingSubjects,
    importedAssets: resolved.importedAssets,
    fallbackSegments: built.fallbackSegments,
    warnings,
    ...(gate ? { gate } : {}),
  };
}
