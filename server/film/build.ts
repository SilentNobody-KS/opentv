import type { AssetRef, AspectRatio, CanvasDocument } from '../../shared/types.ts';
import type { ProjectStore } from '../projects/store.ts';
import {
  buildFilmCanvas,
  loadFilmPreset,
  summarizeFilmPreset,
  type FilmChannelOverride,
  type FilmPreset,
  type FilmSummary,
} from './plan.ts';

export interface FilmBuildInput {
  projectId: string;
  presetId: string;
  /** Reference key -> project asset relativePath (see the preset's refs list). */
  assets: Record<string, string>;
  name?: string;
  aspectRatio?: AspectRatio;
  resolution?: string;
  channels?: FilmChannelOverride;
}

export interface FilmBuildResult {
  canvas: CanvasDocument;
  summary: FilmSummary;
  shotCount: number;
  missingReferenceKeys: string[];
}

/**
 * Turns a preset plus already-imported project assets into a ready-to-run canvas.
 * Nothing is generated here: every added node starts idle so the caller can confirm first.
 */
/**
 * Accepts a fragment such as "ref1" or "优雅都市" so the agent can name an asset
 * without pasting a long relative path. A fragment must match exactly one image.
 */
function fuzzyAsset(assets: AssetRef[], wanted: string): AssetRef | undefined {
  const token = wanted.toLowerCase().replace(/\\/g, '/');
  const bare = token.replace(/\.[a-z0-9]+$/, '');
  const hits = assets.filter((asset) => {
    if (asset.kind !== 'image') return false;
    const relative = asset.relativePath.toLowerCase();
    const base = relative.split('/').pop() ?? relative;
    return base.includes(token) || base.includes(bare) || token.includes(base.replace(/\.[a-z0-9]+$/, ''));
  });
  return hits.length === 1 ? hits[0] : undefined;
}

export async function buildFilmCanvasFromPreset(
  store: ProjectStore,
  input: FilmBuildInput,
): Promise<FilmBuildResult> {
  const preset = await loadFilmPreset(input.presetId);
  return buildFilmCanvasFromData(store, { ...input, preset });
}

export interface FilmBuildFromDataInput {
  projectId: string;
  preset: FilmPreset;
  assets: Record<string, string>;
  name?: string;
  aspectRatio?: AspectRatio;
  resolution?: string;
  channels?: FilmChannelOverride;
  /** When true, segments whose refs cannot all be resolved run as text-to-video instead of failing. */
  allowMissingRefs?: boolean;
}

export interface FilmBuildFromDataResult extends FilmBuildResult {
  fallbackSegments: string[];
}

export async function buildFilmCanvasFromData(
  store: ProjectStore,
  input: FilmBuildFromDataInput,
): Promise<FilmBuildFromDataResult> {
  const { preset } = input;
  const projectAssets = await store.listAssets(input.projectId);
  const byPath = new Map<string, AssetRef>();
  for (const asset of projectAssets) byPath.set(asset.relativePath, asset);

  const resolved: Record<string, AssetRef> = {};
  const unresolved: string[] = [];
  for (const ref of preset.refs) {
    const wanted = input.assets[ref.key]?.trim();
    if (!wanted) continue;
    const asset = byPath.get(wanted) ?? fuzzyAsset(projectAssets, wanted);
    if (asset) resolved[ref.key] = asset;
    else unresolved.push(`${ref.key}=${wanted}`);
  }
  if (unresolved.length > 0 && !input.allowMissingRefs) {
    throw new Error(
      `Unknown project asset: ${unresolved.join(', ')}. Pass a relativePath or a unique fragment such as "ref1". Available images: ${imagesPreview(projectAssets)}`,
    );
  }

  const fallbackSegments: string[] = [];
  const missingPresetKeys = preset.refs.filter(ref => !resolved[ref.key]).map(ref => ref.key);
  const shots = missingPresetKeys.length === 0
    ? preset.shots
    : preset.shots.map((shot) => {
      const missingHere = shot.refKeys.filter(key => missingPresetKeys.includes(key));
      if (missingHere.length === 0) return shot;
      fallbackSegments.push(`${shot.id} (${missingHere.join(', ')})`);
      // Text-to-video fallback: wiring only a subset would shift <Picture N> indices,
      // so omit all refs on this shot and neutralise <Picture N> tags in the prompt.
      return {
        ...shot,
        mode: 'text-to-video' as const,
        refKeys: [],
        prompt: neutralisePictureTags(shot.prompt),
      };
    });
  if (missingPresetKeys.length > 0 && !input.allowMissingRefs) {
    throw new Error(`This preset needs these reference images: ${missingPresetKeys.join(', ')}`);
  }
  const effectivePreset: FilmPreset = shots === preset.shots ? preset : { ...preset, shots };

  const built = buildFilmCanvas({
    preset: effectivePreset,
    assets: resolved,
    ...(input.name ? { name: input.name } : {}),
    ...(input.aspectRatio ? { aspectRatio: input.aspectRatio } : {}),
    ...(input.resolution ? { resolution: input.resolution } : {}),
    ...(input.channels ? { channels: input.channels } : {}),
  });
  const canvas = await store.createCanvas(input.projectId, {
    name: built.name,
    nodes: built.nodes,
    edges: built.edges,
  });
  return {
    canvas,
    summary: summarizeFilmPreset(effectivePreset),
    shotCount: built.shots.length,
    missingReferenceKeys: built.missingReferenceKeys,
    fallbackSegments,
  };
}

function imagesPreview(assets: AssetRef[]): string {
  return assets
    .filter(asset => asset.kind === 'image')
    .slice(0, 20)
    .map(asset => asset.relativePath)
    .join(', ') || '(none imported yet)';
}

/** Remove dangling <Picture N> mentions when a shot has no wired reference images. */
export function neutralisePictureTags(prompt: string): string {
  return prompt
    .replace(/\s+in\s+<Picture\s+\d+>/g, '')
    .replace(/<Picture\s+(\d+)>/g, '<Subject $1>');
}
