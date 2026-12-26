import { z } from 'zod';
import { buildFilmCanvasFromPreset } from '../film/build.ts';
import { listFilmPresets } from '../film/plan.ts';
import { getFilmRunner } from '../film/runner.ts';
import type { AspectRatio } from '../../shared/types.ts';
import type { McpDeps, McpToolDefinition } from './tools.ts';

const ASPECT_RATIO_SCHEMA = z.enum(['auto', '9:16', '16:9', '1:1', '4:3', '3:4', '3:2', '2:3', '21:9', '2.39:1']);

function scopedProjectId(deps: McpDeps, requested: string | undefined) {
  const projectId = requested?.trim() || deps.projectScope?.id || deps.turn?.binding.projectId || deps.state?.currentProjectId;
  if (!projectId) throw new Error('projectId is required.');
  const allowed = (id: string) => id === projectId
    && (!deps.projectScope || id === deps.projectScope.id)
    && (!deps.turn || id === deps.turn.binding.projectId)
    && (deps.canAccessProject?.(id) ?? true);
  if (!allowed(projectId)) throw new Error('Project not found');
  return projectId;
}

function runnerFor(deps: McpDeps) {
  return getFilmRunner({
    store: deps.projectStore,
    executor: deps.executor,
  });
}

function rememberCurrent(deps: McpDeps, projectId: string, canvasId: string) {
  if (!deps.state) deps.state = {};
  deps.state.currentProjectId = projectId;
  deps.state.currentCanvasId = canvasId;
}

// Canvas built by the last opentv_film_build, per project. The adapter injects the
// session's bound canvas as canvasId, so the film tools cannot trust that default.
const builtFilmCanvas = new Map<string, string>();

async function isFilmCanvas(deps: McpDeps, projectId: string, canvasId: string | undefined) {
  if (!canvasId) return false;
  try {
    const canvas = await deps.projectStore.getCanvas(projectId, canvasId);
    return canvas.nodes.some(node => node.id === 'edit-final')
      || canvas.nodes.some(node => /^shot-\d+$/.test(node.id));
  } catch {
    // fail-open: an unknown canvas id here simply means "not a film canvas".
    return false;
  }
}

/**
 * Picks the canvas a film action should target: the canvas this turn just built wins over a
 * stale explicit id, then an explicit film canvas, then the bound canvas when it really is a film.
 * A small model likes to repeat an old canvas id it saw earlier, which used to re-render a
 * finished film instead of the freshly built one.
 */
async function filmCanvasId(
  deps: McpDeps, projectId: string, requested: string | undefined,
  runner?: { latestRun: (projectId: string, canvasId: string) => Promise<unknown> },
) {
  const explicit = requested?.trim();
  const built = builtFilmCanvas.get(projectId);
  if (built && explicit && explicit !== built && await isFilmCanvas(deps, projectId, built)) {
    // Only overrule the explicit id while the built canvas has not been run yet.
    const builtRun = runner
      ? await runner.latestRun(projectId, built).catch(() => {
        // fail-open: an unreadable run record means "unknown", so the explicit id still wins.
        return undefined;
      })
      : undefined;
    if (!builtRun && await isFilmCanvas(deps, projectId, explicit)) return built;
  }
  if (await isFilmCanvas(deps, projectId, explicit)) return explicit!;
  if (await isFilmCanvas(deps, projectId, built)) return built!;
  const bound = deps.state?.currentCanvasId;
  if (await isFilmCanvas(deps, projectId, bound)) return bound!;
  throw new Error('No film canvas in this project yet. Call opentv_film_build first and pass the canvasId it returns.');
}

/**
 * One-shot film production: build a wired preset canvas, run every shot in the
 * background, then stitch. The agent starts a run and polls instead of blocking.
 */
export function createFilmMcpTools(): McpToolDefinition[] {
  return [
    {
      name: 'opentv_film_presets',
      title: 'List multi-shot film presets',
      description:
        'List built-in multi-shot film presets: shot count, total runtime, aspect ratio and the reference image slots each preset needs. Read this before opentv_film_build.',
      readOnlyHint: true,
      inputShape: {},
      handler: async () => {
        const presets = await listFilmPresets();
        return {
          presets,
          next: 'Call opentv_film_build with presetId plus assets = { <refKey>: <asset fragment or relativePath> } using the refs listed on the preset, then opentv_film_start.',
        };
      },
    },
    {
      name: 'opentv_film_build',
      title: 'Build a film canvas from a preset',
      description:
        'Create a canvas from a film preset: one reference image node per supplied asset, one idle video node per shot wired to the right references, and a stitcher wired in shot order. Nothing is generated here, so it costs nothing. Pass assets as a map of preset reference key to project asset relativePath (see opentv_list_assets).',
      inputShape: {
        projectId: z.string().min(1).optional(),
        presetId: z.string().min(1).describe('Preset id from opentv_film_presets, e.g. henshin-duel.'),
        assets: z.record(z.string(), z.string()).describe('Reference key -> project asset relativePath.'),
        name: z.string().min(1).max(80).optional(),
        aspectRatio: ASPECT_RATIO_SCHEMA.optional(),
        resolution: z.string().min(1).optional(),
      },
      handler: async (args, deps) => {
        const projectId = scopedProjectId(deps, args.projectId as string | undefined);
        const assets = (args.assets ?? {}) as Record<string, string>;
        const result = await buildFilmCanvasFromPreset(deps.projectStore, {
          projectId,
          presetId: String(args.presetId),
          assets,
          ...(typeof args.name === 'string' && args.name.trim() ? { name: args.name.trim() } : {}),
          ...(args.aspectRatio ? { aspectRatio: args.aspectRatio as AspectRatio } : {}),
          ...(typeof args.resolution === 'string' && args.resolution.trim() ? { resolution: args.resolution.trim() } : {}),
        });
        rememberCurrent(deps, projectId, result.canvas.id);
        builtFilmCanvas.set(projectId, result.canvas.id);
        const runner = runnerFor(deps);
        return {
          canvasId: result.canvas.id,
          canvasRevision: result.canvas.revision,
          name: result.canvas.name,
          shotCount: result.shotCount,
          totalDurationSec: result.summary.totalDurationSec,
          shots: result.summary.shots,
          next: 'Call opentv_film_start with this canvasId to generate every shot and stitch the film.',
          activeRun: await runner.activeRun(projectId, result.canvas.id),
        };
      },
    },
    {
      name: 'opentv_film_start',
      title: 'Start a film run',
      description:
        'Run every video node on a film canvas in shot order, then stitch, all in the background. Returns immediately with a run record; poll opentv_film_status for progress. A failed shot is retried `retries` times before the run stops.',
      inputShape: {
        projectId: z.string().min(1).optional(),
        canvasId: z.string().min(1).optional(),
        presetId: z.string().min(1).optional(),
        retries: z.number().int().min(0).max(3).optional(),
      },
      handler: async (args, deps) => {
        const projectId = scopedProjectId(deps, args.projectId as string | undefined);
        const canvasId = await filmCanvasId(deps, projectId, args.canvasId as string | undefined, runnerFor(deps));
        const runner = runnerFor(deps);
        const run = await runner.start({
          projectId,
          canvasId,
          retries: (args.retries as number | undefined) ?? 1,
          canAccessProject: (id: string) => id === projectId,
          ...(typeof args.presetId === 'string' && args.presetId.trim() ? { presetId: args.presetId.trim() } : {}),
        });
        if (deps.turn) {
          deps.turn.filmStarted = {
            canvasId,
            runId: String((run as { id?: string }).id ?? ''),
            shots: Array.isArray((run as { shots?: unknown[] }).shots) ? (run as { shots: unknown[] }).shots.length : 0,
          };
        }
        return {
          canvasId,
          run,
          note: `Run started on ${canvasId}. Poll opentv_film_status with canvasId ${canvasId}; a full eight-shot film takes about an hour on this machine.`,
        };
      },
    },
    {
      name: 'opentv_film_status',
      title: 'Check a film run',
      description: 'Read the latest film run for a canvas: per-shot status, attempts, output path, final stitched video and any error message.',
      readOnlyHint: true,
      inputShape: {
        projectId: z.string().min(1).optional(),
        canvasId: z.string().min(1).optional(),
      },
      handler: async (args, deps) => {
        const projectId = scopedProjectId(deps, args.projectId as string | undefined);
        const canvasId = await filmCanvasId(deps, projectId, args.canvasId as string | undefined);
        const runner = runnerFor(deps);
        const run = await runner.latestRun(projectId, canvasId);
        if (!run) return { canvasId, run: null, note: 'No film run has been started on this canvas yet.' };
        const done = run.shots.filter(shot => shot.status === 'completed').length;
        return {
          canvasId,
          run,
          progress: `${done}/${run.shots.length} shots completed`,
        };
      },
    },
    {
      name: 'opentv_film_cancel',
      title: 'Cancel a film run',
      description: 'Abort the active film run on a canvas. Already generated shots stay on the canvas and can be reused.',
      inputShape: {
        projectId: z.string().min(1).optional(),
        canvasId: z.string().min(1).optional(),
      },
      handler: async (args, deps) => {
        const projectId = scopedProjectId(deps, args.projectId as string | undefined);
        const canvasId = await filmCanvasId(deps, projectId, args.canvasId as string | undefined);
        const runner = runnerFor(deps);
        const run = await runner.cancel(projectId, canvasId);
        return { canvasId, run: run ?? null };
      },
    },
  ];
}

export const FILM_MCP_TOOL_CATEGORIES: Record<string, 'canvas' | 'execution'> = {
  opentv_film_presets: 'execution',
  opentv_film_build: 'canvas',
  opentv_film_start: 'execution',
  opentv_film_status: 'execution',
  opentv_film_cancel: 'execution',
};
