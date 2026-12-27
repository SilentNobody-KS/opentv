import { z } from 'zod';
import { buildFilmCanvasFromPreset } from '../film/build.ts';
import { buildFilmCanvasFromStoryboard } from '../film/storyboard.ts';
import { listFilmPresets } from '../film/plan.ts';
import { getFilmRunner } from '../film/runner.ts';
import { createShuohaoMcpTools } from '../shuohao/mcp-tool.ts';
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

async function startFilmRun(
  deps: McpDeps, projectId: string, canvasId: string,
  opts: { retries?: number; presetId?: string } = {},
) {
  const runner = runnerFor(deps);
  const run = await runner.start({
    projectId,
    canvasId,
    retries: opts.retries ?? 1,
    canAccessProject: (id: string) => id === projectId,
    ...(opts.presetId ? { presetId: opts.presetId } : {}),
  });
  if (deps.turn) {
    deps.turn.filmStarted = {
      canvasId,
      runId: String((run as { id?: string }).id ?? ''),
      shots: Array.isArray((run as { shots?: unknown[] }).shots) ? (run as { shots: unknown[] }).shots.length : 0,
    };
  }
  return run;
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
      title: 'Build a film canvas from a preset or storyboard JSON',
      description:
        'Build a multi-shot film canvas with reference images, per-shot video nodes and an in-order stitcher, without hand-wiring nodes. Mode A (preset): pass presetId and assets (reference key -> project asset path or fragment like "ref1"). Mode B (shuohao storyboard.json): pass storyboardPath (or inline storyboard object) instead of presetId, plus optional scriptPath/outlinePath/artPath (auto-detected next to storyboardPath when omitted), imagesDir (folder of <label>-sheet.png or character-refs folders to auto-import), assets mapping subject id (C01/S02/P01) -> project asset fragment, channel ("v3" default action, "official" steady faces, "freevideo"), and allowMissingRefs (default true: segments missing refs run as text-to-video with a warning). Pass start: true to build AND immediately start the background render in one call (never call opentv_film_start after start: true).',
      inputShape: {
        projectId: z.string().min(1).optional(),
        presetId: z.string().min(1).optional().describe('Preset id from opentv_film_presets (omit when passing a storyboard).'),
        storyboardPath: z.string().min(1).optional().describe('Local path to a shuohao storyboard.json file.'),
        storyboard: z.record(z.string(), z.unknown()).optional().describe('Inline shuohao storyboard JSON object (alternative to storyboardPath).'),
        scriptPath: z.string().min(1).optional(),
        script: z.record(z.string(), z.unknown()).optional(),
        outlinePath: z.string().min(1).optional(),
        outline: z.record(z.string(), z.unknown()).optional(),
        artPath: z.string().min(1).optional(),
        art: z.record(z.string(), z.unknown()).optional(),
        imagesDir: z.string().min(1).optional().describe('Optional directory of reference sheet PNGs to auto-import and match by subject name.'),
        style: z.string().max(600).optional().describe('One English style sentence inserted after detailed_description:.'),
        channel: z.enum(['v3', 'official', 'freevideo']).optional(),
        segmentIds: z.array(z.string().min(1)).max(40).optional(),
        startSegment: z.number().int().min(0).optional(),
        maxSegments: z.number().int().min(1).max(40).optional(),
        allowMissingRefs: z.boolean().optional(),
        start: z.boolean().optional().describe('When true, start the background film run immediately after building the canvas.'),
        retries: z.number().int().min(0).max(3).optional(),
        validatorScriptPath: z.string().min(1).optional().describe('Optional path to shuohao novel-storyboard.mjs to run its 18-gate validation before building.'),
        assets: z.record(z.string(), z.string()).optional().describe('Reference/subject key -> project asset relativePath or unique fragment (e.g. ref1).'),
        name: z.string().min(1).max(120).optional(),
        aspectRatio: ASPECT_RATIO_SCHEMA.optional(),
        resolution: z.string().min(1).optional(),
      },
      handler: async (args, deps) => {
        const projectId = scopedProjectId(deps, args.projectId as string | undefined);
        const assets = (args.assets ?? {}) as Record<string, string>;
        const hasStoryboard = args.storyboard !== undefined || (typeof args.storyboardPath === 'string' && args.storyboardPath.trim().length > 0);
        const startNow = args.start === true;
        const retries = (args.retries as number | undefined) ?? 1;

        if (hasStoryboard) {
          const result = await buildFilmCanvasFromStoryboard(deps.projectStore, projectId, {
            ...(args.storyboardPath ? { storyboardPath: String(args.storyboardPath) } : {}),
            ...(args.storyboard ? { storyboard: args.storyboard } : {}),
            ...(args.scriptPath ? { scriptPath: String(args.scriptPath) } : {}),
            ...(args.script ? { script: args.script } : {}),
            ...(args.outlinePath ? { outlinePath: String(args.outlinePath) } : {}),
            ...(args.outline ? { outline: args.outline } : {}),
            ...(args.artPath ? { artPath: String(args.artPath) } : {}),
            ...(args.art ? { art: args.art } : {}),
            ...(args.imagesDir ? { imagesDir: String(args.imagesDir) } : {}),
            ...(args.style ? { style: String(args.style) } : {}),
            ...(args.channel ? { channel: args.channel as 'v3' | 'official' | 'freevideo' } : {}),
            ...(args.segmentIds ? { segmentIds: args.segmentIds as string[] } : {}),
            ...(args.startSegment !== undefined ? { startSegment: Number(args.startSegment) } : {}),
            ...(args.maxSegments !== undefined ? { maxSegments: Number(args.maxSegments) } : {}),
            ...(args.validatorScriptPath ? { validatorScriptPath: String(args.validatorScriptPath) } : {}),
            ...(typeof args.name === 'string' && args.name.trim() ? { name: args.name.trim() } : {}),
            ...(typeof args.resolution === 'string' && args.resolution.trim() ? { resolution: args.resolution.trim() } : {}),
            assets,
            allowMissingRefs: args.allowMissingRefs === undefined ? true : Boolean(args.allowMissingRefs),
          });
          rememberCurrent(deps, projectId, result.canvas.id);
          builtFilmCanvas.set(projectId, result.canvas.id);
          const run = startNow ? await startFilmRun(deps, projectId, result.canvas.id, { retries }) : null;
          return {
            canvasId: result.canvas.id,
            canvasRevision: result.canvas.revision,
            name: result.canvas.name,
            shotCount: result.shotCount,
            totalDurationSec: result.totalDurationSec,
            segments: result.preset.shots.map(s => ({ id: s.id, label: s.label, mode: s.mode, durationSec: s.durationSec, refKeys: s.refKeys })),
            assetMap: result.assetMap,
            missingSubjects: result.missingSubjects,
            fallbackSegments: result.fallbackSegments,
            warnings: result.warnings,
            ...(result.gate ? { gate: result.gate } : {}),
            ...(run ? { run, runStarted: true } : {}),
            next: run
              ? `Run already started in the background on canvas ${result.canvas.id}. Do NOT call opentv_film_start again. Report the canvas id, segment count and missing/fallback notes to the user now; video rendering continues in the background and auto-stitches when all shots finish.`
              : 'Call opentv_film_start with this canvasId to generate every shot and stitch the film.',
            activeRun: await runnerFor(deps).activeRun(projectId, result.canvas.id),
          };
        }

        if (!args.presetId || typeof args.presetId !== 'string' || !args.presetId.trim()) {
          throw new Error('opentv_film_build needs either presetId (from opentv_film_presets) or storyboardPath / storyboard.');
        }
        const result = await buildFilmCanvasFromPreset(deps.projectStore, {
          projectId,
          presetId: args.presetId,
          assets,
          ...(typeof args.name === 'string' && args.name.trim() ? { name: args.name.trim() } : {}),
          ...(args.aspectRatio ? { aspectRatio: args.aspectRatio as AspectRatio } : {}),
          ...(typeof args.resolution === 'string' && args.resolution.trim() ? { resolution: args.resolution.trim() } : {}),
        });
        rememberCurrent(deps, projectId, result.canvas.id);
        builtFilmCanvas.set(projectId, result.canvas.id);
        const run = startNow ? await startFilmRun(deps, projectId, result.canvas.id, { retries, presetId: args.presetId }) : null;
        return {
          canvasId: result.canvas.id,
          canvasRevision: result.canvas.revision,
          name: result.canvas.name,
          shotCount: result.shotCount,
          totalDurationSec: result.summary.totalDurationSec,
          shots: result.summary.shots,
          ...(run ? { run, runStarted: true } : {}),
          next: run
            ? `Run already started in the background on canvas ${result.canvas.id}. Do NOT call opentv_film_start again; report that rendering has started.`
            : 'Call opentv_film_start with this canvasId to generate every shot and stitch the film.',
          activeRun: await runnerFor(deps).activeRun(projectId, result.canvas.id),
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
        const run = await startFilmRun(deps, projectId, canvasId, {
          retries: (args.retries as number | undefined) ?? 1,
          ...(typeof args.presetId === 'string' && args.presetId.trim() ? { presetId: args.presetId.trim() } : {}),
        });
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
    ...createShuohaoMcpTools({
      startRun: async (deps, projectId, canvasId, retries) => ({ ...(await startFilmRun(deps, projectId, canvasId, { retries })) }),
      onBuilt: (deps, projectId, canvasId) => {
        rememberCurrent(deps, projectId, canvasId);
        builtFilmCanvas.set(projectId, canvasId);
      },
    }),
  ];
}

export const FILM_MCP_TOOL_CATEGORIES: Record<string, 'canvas' | 'execution'> = {
  opentv_film_presets: 'execution',
  opentv_film_build: 'canvas',
  opentv_film_start: 'execution',
  opentv_film_status: 'execution',
  opentv_film_cancel: 'execution',
  opentv_shuohao_pipeline: 'canvas',
};

