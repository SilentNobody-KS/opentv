import type { AssetRef, AspectRatio, CanvasDocument } from '../../shared/types.ts';
import type { ProjectStore } from '../projects/store.ts';
import {
  buildFilmCanvas,
  loadFilmPreset,
  summarizeFilmPreset,
  type FilmChannelOverride,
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
export async function buildFilmCanvasFromPreset(
  store: ProjectStore,
  input: FilmBuildInput,
): Promise<FilmBuildResult> {
  const preset = await loadFilmPreset(input.presetId);
  const projectAssets = await store.listAssets(input.projectId);
  const byPath = new Map<string, AssetRef>();
  for (const asset of projectAssets) byPath.set(asset.relativePath, asset);

  const resolved: Record<string, AssetRef> = {};
  const unresolved: string[] = [];
  for (const ref of preset.refs) {
    const wanted = input.assets[ref.key]?.trim();
    if (!wanted) continue;
    const asset = byPath.get(wanted);
    if (asset) resolved[ref.key] = asset;
    else unresolved.push(`${ref.key}=${wanted}`);
  }
  if (unresolved.length > 0) {
    const images = projectAssets
      .filter(asset => asset.kind === 'image')
      .slice(0, 20)
      .map(asset => asset.relativePath);
    throw new Error(
      `Unknown project asset: ${unresolved.join(', ')}. Available images: ${images.join(', ') || '(none imported yet)'}`,
    );
  }

  const built = buildFilmCanvas({
    preset,
    assets: resolved,
    ...(input.name ? { name: input.name } : {}),
    ...(input.aspectRatio ? { aspectRatio: input.aspectRatio } : {}),
    ...(input.resolution ? { resolution: input.resolution } : {}),
    ...(input.channels ? { channels: input.channels } : {}),
  });
  if (built.missingReferenceKeys.length > 0) {
    throw new Error(`This preset needs these reference images: ${built.missingReferenceKeys.join(', ')}`);
  }
  const canvas = await store.createCanvas(input.projectId, {
    name: built.name,
    nodes: built.nodes,
    edges: built.edges,
  });
  return {
    canvas,
    summary: summarizeFilmPreset(preset),
    shotCount: built.shots.length,
    missingReferenceKeys: built.missingReferenceKeys,
  };
}
