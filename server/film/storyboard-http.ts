import type { Hono } from 'hono';
import type { CanvasDocument } from '../../shared/types.ts';
import type { ProjectStore } from '../projects/store.ts';
import {
  buildFilmCanvasFromStoryboard,
  previewStoryboardFilm,
  type StoryboardAssetOptions,
  type StoryboardInputOptions,
} from './storyboard.ts';

export interface StoryboardHttpDeps {
  store: ProjectStore;
  startRun: (projectId: string, canvasId: string, retries: number) => Promise<unknown>;
  onCanvasCreated: (projectId: string, canvas: CanvasDocument) => void;
}

function readBody(body: Record<string, unknown>): StoryboardInputOptions & StoryboardAssetOptions & { allowMissingRefs: boolean } {
  const input = body as unknown as StoryboardInputOptions & StoryboardAssetOptions;
  return { ...input, allowMissingRefs: Boolean(body.allowMissingRefs) };
}

/** HTTP endpoints for importing a shuohao storyboard.json into a stitched film canvas. */
export function registerStoryboardFilmRoutes(app: Hono, deps: StoryboardHttpDeps): void {
  app.post('/projects/:id/films/storyboard-preview', async (c) => {
    const projectId = c.req.param('id');
    const body = (await c.req.json().catch(() => {
      // fail-open: empty or malformed JSON body is rejected by required-field checks below.
      return {};
    })) as Record<string, unknown>;
    try {
      const preview = await previewStoryboardFilm(deps.store, projectId, readBody(body));
      return c.json(preview, 200, { 'Cache-Control': 'no-store' });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  app.post('/projects/:id/films/from-storyboard', async (c) => {
    const projectId = c.req.param('id');
    const body = (await c.req.json().catch(() => {
      // fail-open: empty or malformed JSON body is rejected by required-field checks below.
      return {};
    })) as Record<string, unknown>;
    try {
      const result = await buildFilmCanvasFromStoryboard(deps.store, projectId, readBody(body));
      deps.onCanvasCreated(projectId, result.canvas);
      let run: unknown = null;
      let startError: string | undefined;
      if (body.start === true) {
        try {
          run = await deps.startRun(projectId, result.canvas.id, typeof body.retries === 'number' ? body.retries : 1);
        } catch (err) {
          startError = err instanceof Error ? err.message : String(err);
        }
      }
      return c.json({
        canvas: result.canvas,
        name: result.name,
        shotCount: result.shotCount,
        totalDurationSec: result.totalDurationSec,
        preset: result.preset,
        assetMap: result.assetMap,
        missingSubjects: result.missingSubjects,
        importedAssets: result.importedAssets,
        fallbackSegments: result.fallbackSegments,
        warnings: result.warnings,
        ...(result.gate ? { gate: result.gate } : {}),
        ...(run ? { run } : {}),
        ...(startError ? { startError } : {}),
      }, 201);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });
}
