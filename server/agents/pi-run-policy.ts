import type { OpenTvToolContext } from './pi-contract.ts';

// Nodes that produce media, i.e. the ones a run actually costs time or credits for.
const mediaNodeTypes = new Set(['image', 'video', 'audio']);
const runTools = new Set(['opentv_run_node', 'opentv_run_workflow']);

type CanvasNodes = { nodes: Array<{ id: string; type: string; data?: Record<string, unknown> }> };
type ProviderList = { listProviders(): Promise<Array<{ id: string; enabled?: boolean; kind?: string }>> };
type CanvasStore = { getCanvas(projectId: string, canvasId: string): Promise<CanvasNodes> };

// The Pi loop registers MCP tool names, so a bare name in the prose prompt never resolves
// there. Kept out of runtime.ts to hold that file under its size budget.
export const EXECUTION_TOOL_HINT = 'Registered execution tools in this session: `opentv_run_node`, `opentv_run_workflow` (pass nodeIds, or all:true for the whole canvas), `opentv_stitch_video`, `opentv_get_job` / `opentv_list_jobs`. Use these exact registered names instead of the bare names mentioned above. Run tools block until the job finishes, and each run rewrites the canvas revision, so never issue two run calls in parallel: await one before starting the next, or issue a single `opentv_run_workflow` with the full nodeIds list and concurrency 1. After the media nodes are done, call `opentv_stitch_video` so the user gets a finished clip without touching the UI. '
  + 'Video wiring: feed an image into a video node with `targetHandle` `first_frame` (`last_frame` only for a first-last-frame run); on the local ComfyUI engine a `ref_image` edge alone fails with `video_i2v_missing_first_frame` unless the node runs in `reference-to-video` mode. On the local FreeVideo engine set mode `image-to-video` with model `local/minimax-h3-fl2va`; never pick `local/minimax-h3-ref2va` there, because the workflow it builds needs a LoadImage node FreeVideo does not provide. Rewire with `opentv_disconnect_nodes` and `opentv_connect_nodes` instead of deleting nodes. '
  + 'Two-reference shots (r2v): provider `local-comfyui-8188` hosts two H3 checkpoints — `local/minimax-h3-v3` (Singularity V3: sharper metal, light and costume detail, best for transformation, fight and effect shots) and `local/minimax-h3-ref2v-official` (steadier faces, use it for dialogue and strict face matching). Set the video node `mode` to `reference-to-video`, leave first/last frames empty, and connect each reference image node with `targetHandle` `ref_image`; edge order becomes <Picture 1>, <Picture 2>. Write the prompt as an H3 block (subject_definitions, summary, retention_analysis, detailed_description, overall_soundscape, non_diegetic_music) and refer to the pictures as <Picture 1>/<Picture 2>. 480p/8s costs about 590 s per clip, so plan one shot per run. '
  + 'Multi-shot film requests: when the user wants a whole film of several shots stitched together, do not hand-wire and run nodes one by one, and do not open an old canvas to plan it. Call `opentv_film_presets` first: the preset already holds the shot list, prompts and channels. Then call `opentv_film_build` with the preset id and a reference-key to asset map (a short unique fragment such as "ref1" or "armor" is enough, no need to copy long paths), then `opentv_film_start`. That run continues in the background after the turn ends, so poll `opentv_film_status` every few minutes and report per-shot progress plus the final video path; use `opentv_film_cancel` to abort. A single failed shot only needs that shot re-run on the canvas, not the whole film. Never read a truncated tool result back chunk by chunk: if a result was cut, call the film tool you need instead. '
  + 'Canvas edits (connect, disconnect, stage, prompt, model) never need approval, so do not stop to ask the user about them; only run, stitch and export reach the execution layer.';

/** Short reminder injected in adapter (non-MCP) mode, where the long hint above is skipped. */
export const FILM_TOOL_HINT = 'Multi-shot film requests have dedicated tools: for an original novel/story text or .txt file (especially when the user mentions shuohao novel writing), call `opentv_shuohao_pipeline` ONCE with novelPath/novelText and start:true (it runs all five official quality gates, builds the reference canvas and starts background rendering in one call); otherwise use `opentv_film_presets` (shot list per preset), `opentv_film_build` (preset id + reference-key to asset map, fragments like "ref1" are fine), `opentv_film_start`, `opentv_film_status`, `opentv_film_cancel`. Never open an old canvas or create a blank canvas to plan a film; do not read a truncated tool result back chunk by chunk.';

/**
 * Decides whether a run only touches local, free engines. A turn that already runs in
 * auto-approve mode then skips the confirmation it would otherwise stop at, while any
 * cloud or paid node keeps the gate.
 */
export function localFreeRunCheck(
  providers: ProviderList, store: CanvasStore, projectId: string, canvasId: string,
): NonNullable<OpenTvToolContext['isLocalFreeRun']> {
  return async (name, args) => {
    if (!runTools.has(name)) return false;
    const locals = new Set((await providers.listProviders())
      .filter(provider => provider.enabled && provider.kind === 'local-video').map(provider => provider.id));
    if (!locals.size) return false;
    const mediaNodes = (await store.getCanvas(projectId, canvasId)).nodes.filter(node => mediaNodeTypes.has(node.type));
    const wanted = name === 'opentv_run_node'
      ? [String(args.nodeId ?? '')]
      : Array.isArray(args.nodeIds) ? args.nodeIds.map(String)
        : args.all === true ? mediaNodes.map(node => node.id) : [];
    const targets = mediaNodes.filter(node => wanted.includes(node.id));
    if (!targets.length || targets.length !== (name === 'opentv_run_node' ? 1 : wanted.length)) return false;
    return targets.every(node => {
      const providerId = typeof node.data?.providerId === 'string' ? node.data.providerId : '';
      const model = typeof node.data?.model === 'string' ? node.data.model : '';
      return (providerId !== '' && locals.has(providerId)) || model.startsWith('local/');
    });
  };
}
