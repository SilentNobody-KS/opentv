import { apiFetch } from './transport';

export interface StoryboardPreviewSubjectDto {
  key: string;
  kind: 'scene' | 'char' | 'prop';
  id: string;
  label: string;
  descriptor: string;
  usages: Array<{ segmentId: string; picture: number }>;
  resolvedAssetPath: string | null;
  suggestedLocalImage: string | null;
  candidateAssets: Array<{ relativePath: string; name: string }>;
}

export interface StoryboardSegmentPreviewDto {
  segmentId: string;
  episode: number;
  shotId: string;
  label: string;
  sceneIndex: number;
  sceneId: string | null;
  durationSec: number;
  cutCount: number;
  refs: Array<{ picture: number; key: string; label: string; kind: 'scene' | 'char' | 'prop' }>;
}

export interface StoryboardFilmPreviewDto {
  name: string;
  aspectRatio: string;
  resolution: string;
  totalDurationSec: number;
  segmentCount: number;
  channel: string;
  subjects: StoryboardPreviewSubjectDto[];
  segments: StoryboardSegmentPreviewDto[];
  preset: Record<string, unknown>;
  missingCount: number;
  warnings: string[];
  gate?: { ran: boolean; ok: boolean; detail: string };
}

export interface StoryboardFilmBuildDto {
  canvas: import('@shared/types').CanvasDocument;
  name: string;
  shotCount: number;
  totalDurationSec: number;
  missingSubjects: Array<{ key: string; label: string }>;
  importedAssets: Array<{ key: string; relativePath: string }>;
  fallbackSegments: string[];
  warnings: string[];
  run?: unknown;
  startError?: string;
}

async function postFilmJson<T>(path: string, body: Record<string, unknown>): Promise<T> {
  const res = await apiFetch(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let parsed: unknown = undefined;
  try { parsed = text ? JSON.parse(text) : undefined; } catch { parsed = text; }
  if (!res.ok) {
    const msg = parsed && typeof parsed === 'object' && 'error' in parsed && typeof parsed.error === 'string'
      ? parsed.error : `HTTP ${res.status}`;
    throw new Error(msg);
  }
  return parsed as T;
}

export function previewStoryboardFilm(projectId: string, input: Record<string, unknown>): Promise<StoryboardFilmPreviewDto> {
  return postFilmJson<StoryboardFilmPreviewDto>(`/projects/${encodeURIComponent(projectId)}/films/storyboard-preview`, input);
}

export function buildFilmFromStoryboard(projectId: string, input: Record<string, unknown>): Promise<StoryboardFilmBuildDto> {
  return postFilmJson<StoryboardFilmBuildDto>(`/projects/${encodeURIComponent(projectId)}/films/from-storyboard`, input);
}
