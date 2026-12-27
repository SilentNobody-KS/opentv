import ZH from './zh-copy.json' with { type: 'json' };
import path from 'node:path';
import { z } from 'zod';
import type { McpDeps, McpToolDefinition } from '../mcp/tools.ts';
import { buildFilmCanvasFromStoryboard } from '../film/storyboard.ts';
import { runShuohaoPipeline, type PipelineRuntime } from './pipeline.ts';
import type { StoryboardChannel } from '../film/storyboard.ts';

export interface ShuohaoToolHooks {
  startRun: (deps: McpDeps, projectId: string, canvasId: string, retries: number) => Promise<Record<string, unknown>>;
  onBuilt: (deps: McpDeps, projectId: string, canvasId: string) => void;
}

function scopedProjectId(deps: McpDeps, requested: string | undefined): string {
  const projectId = requested?.trim() || deps.projectScope?.id || deps.turn?.binding.projectId || deps.state?.currentProjectId;
  if (!projectId) throw new Error('projectId is required.');
  const allowed = (id: string) => id === projectId
    && (!deps.projectScope || id === deps.projectScope.id)
    && (!deps.turn || id === deps.turn.binding.projectId)
    && (deps.canAccessProject?.(id) ?? true);
  if (!allowed) throw new Error('Project not found');
  return projectId;
}

/**
 * Native one-call shuohao five-layer pipeline tool for Studio agents.
 * Official seed/validate gates run on the server; LLM only writes compact creative
 * fragments and never hand-copies big JSON. Any failed gate stops before canvas build.
 */
export function createShuohaoMcpTools(hooks: ShuohaoToolHooks): McpToolDefinition[] {
  return [
    {
      name: 'opentv_shuohao_pipeline',
      title: ZH["m7"],
      description:
        'One-shot native shuohao novel-to-film pipeline. Give it novelText or novelPath (a .txt file) plus optional imagesDir / assets (subject id or name -> project asset fragment like "ref1", or local image path) and it: (1) runs all five official shuohao layers (outline, characters, art, script, storyboard) via server LLM compact fragments + deterministic JSON builders, validating EVERY layer with official validate gates and stopping with an error BEFORE touching any canvas if a gate still fails after retries; (2) prepares character/scene/prop reference sheets by reusing project assets / imagesDir or OpenTV image generation; (3) renders official HTML reports and H3 pack; (4) builds a fresh reference-image film canvas via the storyboard bridge and (when start:true, the default) immediately starts the background render and stitch run. Call ONLY this one tool for novel-to-film requests: do NOT call opentv_film_presets, opentv_film_build, opentv_create_canvas or opentv_film_start.',
      inputShape: {
        projectId: z.string().min(1).optional(),
        novelText: z.string().min(20).optional().describe('Inline original novel/story text (use instead of novelPath).'),
        novelPath: z.string().min(1).optional().describe(ZH["m6"]),
        title: z.string().min(1).max(40).optional().describe('Short work title (defaults to novel filename or generated title).'),
        targetSeconds: z.number().min(15).max(90).optional().describe('Target duration per episode in seconds (default 30).'),
        workDir: z.string().min(1).optional().describe('Optional output directory for the five JSON layers, reports and sheets.'),
        imagesDir: z.string().min(1).optional().describe(ZH["m5"]),
        assets: z.record(z.string(), z.string()).optional().describe(ZH["m4"]),
        style: z.string().max(600).optional().describe('Optional English style sentence for H3 prompts.'),
        channel: z.enum(['v3', 'official', 'freevideo']).optional().describe('Render channel: v3 (Singularity V3, default), official (steadier faces), freevideo.'),
        resolution: z.string().min(1).optional().describe('Optional output resolution override.'),
        retries: z.number().int().min(0).max(3).optional().describe('Per-segment render retries (default 1).'),
        maxGateAttempts: z.number().int().min(1).max(4).optional().describe('Max attempts per official quality gate before stopping (default 3).'),
        generateMissingSheets: z.boolean().optional().describe('Generate still-missing sheets via OpenTV image channel (default true).'),
        start: z.boolean().optional().describe('Default true: start background render immediately after building canvas. Never call opentv_film_start afterwards when runStarted is true.'),
        skillsRoot: z.string().min(1).optional().describe('Optional shuohao-skills skills folder override.'),
      },
      handler: async (args, deps) => {
        const projectId = scopedProjectId(deps, args.projectId as string | undefined);
        const userImageModel = (await deps.providers.getUserSettings()).defaultModels?.image || undefined;
        const runtime: PipelineRuntime = {
          store: deps.projectStore,
          providers: deps.providers,
          projectId,
          ...(userImageModel ? { imageModel: userImageModel } : {}),
          buildCanvas: async (opts) => {
            const built = await buildFilmCanvasFromStoryboard(deps.projectStore, projectId, opts);
            hooks.onBuilt(deps, projectId, built.canvas.id);
            return built;
          },
          startRun: async (canvasId, retries) => hooks.startRun(deps, projectId, canvasId, retries),
        };
        const res = await runShuohaoPipeline({
          ...(typeof args.novelText === 'string' ? { novelText: args.novelText } : {}),
          ...(typeof args.novelPath === 'string' ? { novelPath: args.novelPath } : {}),
          ...(typeof args.title === 'string' ? { title: args.title } : {}),
          ...(typeof args.targetSeconds === 'number' ? { targetSeconds: args.targetSeconds } : {}),
          ...(typeof args.workDir === 'string' ? { workDir: args.workDir } : {}),
          ...(typeof args.imagesDir === 'string' ? { imagesDir: args.imagesDir } : {}),
          ...(args.assets && typeof args.assets === 'object' ? { assets: args.assets as Record<string, string> } : {}),
          ...(typeof args.style === 'string' ? { style: args.style } : {}),
          ...(args.channel ? { channel: args.channel as StoryboardChannel } : {}),
          ...(typeof args.resolution === 'string' ? { resolution: args.resolution } : {}),
          ...(typeof args.retries === 'number' ? { retries: args.retries } : {}),
          ...(typeof args.maxGateAttempts === 'number' ? { maxGateAttempts: args.maxGateAttempts } : {}),
          ...(typeof args.generateMissingSheets === 'boolean' ? { generateMissingSheets: args.generateMissingSheets } : {}),
          ...(typeof args.start === 'boolean' ? { start: args.start } : {}),
          ...(typeof args.skillsRoot === 'string' ? { skillsRoot: args.skillsRoot } : {}),
          ...(deps.signal ? { signal: deps.signal } : {}),
        }, runtime);

        const f = res.film;
        const gateText = res.gateSummary.map((g) => g.attempts === 0 ? `${g.layer}${ZH["m8"]}` : `${g.layer}=${g.attempts}${ZH["m3"]}`).join('，');
        const out = {
          canvasId: f?.canvasId,
          canvasRevision: f ? (await deps.projectStore.getCanvas(projectId, f.canvasId)).revision : undefined,
          name: f?.name,
          shotCount: f?.shotCount ?? res.storyboardSummary.segmentCount,
          totalDurationSec: f?.totalDurationSec ?? res.storyboardSummary.totalDurationSec,
          runStarted: Boolean(f?.runStarted),
          ...(f?.runId ? { runId: f.runId } : {}),
          run: f?.runStarted ? { id: f.runId, status: 'running', shots: f.shotCount } : null,
          storyboardSummary: res.storyboardSummary,
          gates: gateText,
          sheetSources: res.sheetSources,
          workDir: res.workDir,
          storyboardJsonPath: path.join(res.workDir, 'storyboard.json'),
          fallbackSegments: f?.fallbackSegments || [],
          missingSubjects: f?.missingSubjects || [],
          next: f?.runStarted
            ? `${ZH["m1"]}${gateText}${ZH["m2"]}`
            : ZH["m0"],
        };
        return out;
      },
    },
  ];
}

