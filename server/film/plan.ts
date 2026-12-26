import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AssetRef, AspectRatio, CanvasEdge, CanvasNode } from '../../shared/types.ts';

const presetDir = path.join(path.dirname(fileURLToPath(import.meta.url)), 'presets');

export interface FilmRefSpec {
  key: string;
  label: string;
  prompt: string;
}

export interface FilmShotSpec {
  id: string;
  label: string;
  mode: 'text-to-video' | 'reference-to-video';
  provider?: 'freevideo' | 'comfyui';
  durationSec: number;
  refKeys: string[];
  prompt: string;
}

export interface FilmPreset {
  id: string;
  version: number;
  name: string;
  summary: string;
  aspectRatio: AspectRatio;
  resolution: string;
  durationSec: number;
  refs: FilmRefSpec[];
  shots: FilmShotSpec[];
}

/** Local channels this workstation actually runs. Overridable per call. */
export const FILM_CHANNELS = {
  comfyui: { model: 'local/minimax-h3-v3', providerId: 'local-comfyui-8188' },
  freevideo: { model: 'local/minimax-h3-agent', providerId: 'local-minimax-h3' },
} as const;

export interface FilmChannelOverride {
  comfyui?: { model?: string; providerId?: string };
  freevideo?: { model?: string; providerId?: string };
}

export interface FilmSummary {
  id: string;
  name: string;
  summary: string;
  shotCount: number;
  aspectRatio: string;
  resolution: string;
  totalDurationSec: number;
  refs: Array<{ key: string; label: string }>;
  shots: Array<{ id: string; label: string; refKeys: string[]; durationSec: number }>;
}

function assertPreset(value: unknown, file: string): FilmPreset {
  const preset = value as FilmPreset;
  const valid = preset && typeof preset.id === 'string' && Array.isArray(preset.shots) && preset.shots.length > 0
    && preset.shots.every(shot => shot && typeof shot.id === 'string' && typeof shot.prompt === 'string');
  if (!valid) throw new Error(`Film preset is malformed: ${file}`);
  return preset;
}

export async function listFilmPresets(): Promise<FilmSummary[]> {
  let files: string[] = [];
  try {
    files = (await readdir(presetDir)).filter(name => name.endsWith('.json')).sort();
  } catch {
    // fail-open: a missing preset directory only means no presets are installed yet.
    return [];
  }
  const summaries: FilmSummary[] = [];
  for (const file of files) {
    const preset = assertPreset(JSON.parse(await readFile(path.join(presetDir, file), 'utf8')), file);
    summaries.push(summarizeFilmPreset(preset));
  }
  return summaries;
}

export async function loadFilmPreset(id: string): Promise<FilmPreset> {
  const safe = id.trim().replace(/[^a-z0-9-]/gi, '');
  if (!safe) throw new Error('Film preset id is required');
  const file = path.join(presetDir, `${safe}.json`);
  return assertPreset(JSON.parse(await readFile(file, 'utf8')), `${safe}.json`);
}

export function summarizeFilmPreset(preset: FilmPreset): FilmSummary {
  return {
    id: preset.id,
    name: preset.name,
    summary: preset.summary,
    shotCount: preset.shots.length,
    aspectRatio: preset.aspectRatio,
    resolution: preset.resolution,
    totalDurationSec: preset.shots.reduce((sum, shot) => sum + (shot.durationSec || preset.durationSec), 0),
    refs: preset.refs.map(ref => ({ key: ref.key, label: ref.label })),
    shots: preset.shots.map(shot => ({
      id: shot.id,
      label: shot.label,
      refKeys: shot.refKeys,
      durationSec: shot.durationSec || preset.durationSec,
    })),
  };
}

export interface BuildFilmCanvasInput {
  preset: FilmPreset;
  /** Bound project assets by reference key, e.g. { hero: asset, armor: asset }. */
  assets: Record<string, AssetRef>;
  name?: string;
  aspectRatio?: AspectRatio;
  resolution?: string;
  channels?: FilmChannelOverride;
}

export interface BuildFilmCanvasResult {
  name: string;
  nodes: CanvasNode[];
  edges: CanvasEdge[];
  shots: FilmShotSpec[];
  missingReferenceKeys: string[];
}

function channelFor(shot: FilmShotSpec, channels: FilmChannelOverride | undefined) {
  const kind = shot.provider ?? 'comfyui';
  const base = FILM_CHANNELS[kind];
  const override = channels?.[kind] ?? {};
  return { model: override.model ?? base.model, providerId: override.providerId ?? base.providerId };
}

function composedPrompt(preset: FilmPreset, shot: FilmShotSpec, refs: FilmRefSpec[]) {
  const definitions = refs.map(ref => ref.prompt.trim()).filter(Boolean).join(' ');
  return [definitions, shot.prompt.trim()].filter(Boolean).join('\n');
}

export function buildFilmCanvas(input: BuildFilmCanvasInput): BuildFilmCanvasResult {
  const { preset } = input;
  const aspectRatio = input.aspectRatio ?? preset.aspectRatio;
  const resolution = input.resolution ?? preset.resolution;
  const refByKey = new Map(preset.refs.map(ref => [ref.key, ref]));
  const nodes: CanvasNode[] = [];
  const edges: CanvasEdge[] = [];
  const missingReferenceKeys = new Set<string>();
  let edgeSeq = 0;
  const edge = (source: string, target: string, targetHandle: string): CanvasEdge => {
    edgeSeq += 1;
    return { id: `e-${edgeSeq}`, source, target, targetHandle };
  };

  preset.refs.forEach((ref, index) => {
    const asset = input.assets[ref.key];
    if (!asset) return;
    nodes.push({
      id: `ref-${ref.key}`,
      type: 'image',
      position: { x: 60, y: 80 + index * 260 },
      data: {
        nodeType: 'image',
        label: ref.label,
        status: 'completed',
        outputAssets: [asset],
      },
    });
  });

  const shotNodes: CanvasNode[] = [];
  preset.shots.forEach((shot, index) => {
    const neededRefs = shot.refKeys.length > 0 ? shot.refKeys : [];
    const wiredRefs: Array<{ key: string; ref: FilmRefSpec; asset: AssetRef }> = [];
    for (const key of neededRefs) {
      const ref = refByKey.get(key);
      const asset = input.assets[key];
      if (!ref || !asset) {
        missingReferenceKeys.add(key);
        continue;
      }
      wiredRefs.push({ key, ref, asset });
    }
    const channel = channelFor(shot, input.channels);
    const mode = shot.mode === 'reference-to-video' && wiredRefs.length > 0 ? 'reference-to-video' : 'text-to-video';
    const node: CanvasNode = {
      id: shot.id,
      type: 'video',
      position: { x: 520, y: 80 + (index % 4) * 300 },
      data: {
        nodeType: 'video',
        label: shot.label,
        status: 'idle',
        prompt: composedPrompt(preset, shot, wiredRefs.map(item => item.ref)),
        model: channel.model,
        providerId: channel.providerId,
        mode,
        aspectRatio,
        resolution,
        durationSec: shot.durationSec || preset.durationSec,
      },
    };
    shotNodes.push(node);
    nodes.push(node);
  });

  // Reference edges follow preset order: <Picture 1> is the first wired key.
  preset.shots.forEach((shot) => {
    for (const key of shot.refKeys) {
      if (!input.assets[key] || !input.assets[key].relativePath) continue;
      if (!refByKey.has(key)) continue;
      edges.push(edge(`ref-${key}`, shot.id, 'ref_image'));
    }
  });

  const editorId = 'edit-final';
  nodes.push({
    id: editorId,
    type: 'editor',
    position: { x: 1020, y: 80 },
    data: {
      nodeType: 'editor',
      label: preset.name,
      status: 'idle',
      aspectRatio,
      resolution,
    },
  });
  // The stitcher keeps the order of its incoming edges, so add them in shot order.
  for (const shot of preset.shots) edges.push(edge(shot.id, editorId, 'video'));

  return {
    name: input.name?.trim() || preset.name,
    nodes,
    edges,
    shots: preset.shots,
    missingReferenceKeys: [...missingReferenceKeys],
  };
}
