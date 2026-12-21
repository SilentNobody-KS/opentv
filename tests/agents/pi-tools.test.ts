import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import JSZip from 'jszip';
import type { OpenTvToolContext, OpenTvToolResult } from '../../server/agents/pi-contract.ts';
import { createOpenTvAgentTools } from '../../server/agents/pi-tools.ts';
import { AgentRuntime, NATIVE_AGENT_TOOLS } from '../../server/agents/runtime.ts';
import { TurnGuard } from '../../server/agents/turn-guard.ts';
import { eventBus } from '../../server/events.ts';
import { TemplateStore } from '../../server/projects/templates.ts';
import { ffmpegMedia, type StitchOptions } from '../../server/media/ffmpeg.ts';
import { makeValidPng, VALID_MP4_BUFFER, VALID_WAV_BUFFER } from '../fixtures/media.ts';
import {
  createDefaultMcpDeps,
  listMcpToolSchemas,
  OPENTV_MCP_TOOL_MAP,
} from '../../server/mcp/tools.ts';

async function fixture(t: TestContext) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'pi-tools-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const templatesPath = path.join(root, 'templates.json');
  const deps = createDefaultMcpDeps({
    projectsRoot: path.join(root, 'projects'),
    templatesPath,
    configPath: path.join(root, 'config.json'),
  });
  // Keep project-tool tests on the bundled templates instead of a live catalog fetch.
  deps.templateStore = new TemplateStore(templatesPath, { env: 'off' });
  const { project, canvas } = await deps.projectStore.createProject({ name: 'Test' });
  const ctx: OpenTvToolContext = {
    projectId: project.id, canvasId: canvas.id, mode: 'auto',
    confirm: async () => assert.fail('Only the execution layer requests confirmation'),
  };
  const tools = createOpenTvAgentTools(deps);
  const tool = (name: string) => {
    const item = tools.find(tool => tool.name === 'opentv_' + name);
    assert.ok(item, name);
    return item;
  };
  return { deps, ctx, tools, tool, root };
}

function text(result: OpenTvToolResult) {
  const first = result.content[0];
  assert.equal(first.type, 'text');
  return first.text;
}

test('embedded H3 readiness is read-only in every mode, including forged setup arguments', async t => {
  const { ctx, tool } = await fixture(t);
  const status = tool('local_h3_status');
  assert.equal(status.readOnly, true);
  assert.deepEqual(Object.keys(status.parameters.properties as object), ['refresh']);
  assert.doesNotMatch(status.description, /start|install/i);
  const external = OPENTV_MCP_TOOL_MAP.get(status.name)!;
  assert.ok(Object.hasOwn(external.inputShape, 'action'));
  const handler = t.mock.method(external, 'handler', async (_args: Record<string, unknown>) => ({ available: false }));
  for (const mode of ['auto', 'plan', 'canvas-only'] as const) {
    for (const askBeforeExecution of [true, false]) {
      const result = await status.execute({ action: 'start', mirror: 'cn', engine: 'h3c', refresh: true },
        { ...ctx, mode, askBeforeExecution });
      assert.ok(!result.isError);
      const [args] = handler.mock.calls.at(-1)!.arguments;
      assert.equal(args.action, 'status');
      assert.equal(args.refresh, true);
      assert.ok(!('mirror' in args || 'engine' in args));
    }
  }
});

test('native script tools accept a linked parent but refuse a linked project root even on creation', async t => {
  const { deps, ctx, root } = await fixture(t);
  const runtime = new AgentRuntime(deps);
  const session = await runtime.createSession(ctx.projectId);
  const dir = await deps.projectStore.resolveProjectRoot(ctx.projectId);
  const parent = path.join(root, 'alias');
  await symlink(path.dirname(dir), parent, 'junction');
  let via = path.join(parent, path.basename(dir));
  t.mock.method(deps.projectStore, 'resolveProjectRoot', async () => via);
  const relativePath = 'assets/scripts/notes.md';
  const clipPath = 'assets/videos/clip.mp4';
  await mkdir(path.join(dir, 'assets/videos'), { recursive: true });
  await writeFile(path.join(dir, clipPath), VALID_MP4_BUFFER);
  await runtime.executeNativeTool(session, 'write_canvas_file', { relativePath, content: 'original' });
  assert.deepEqual(await runtime.executeNativeTool(session, 'read_canvas_file', { relativePath }),
    { relativePath, content: 'original' });
  const stitch = t.mock.method(ffmpegMedia, 'stitchClips', async () => ({}));
  await runtime.executeNativeTool(session, 'stitch_video_clips', { clipUrlsOrPaths: [clipPath] });
  assert.equal(stitch.mock.callCount(), 1);
  via = path.join(root, 'linked-project');
  await symlink(dir, via, 'junction');
  for (const [name, args] of [
    ['write_canvas_file', { relativePath: 'assets/scripts/new.md', content: 'bad' }],
    ['read_canvas_file', { relativePath }],
    ['stitch_video_clips', { clipUrlsOrPaths: [clipPath] }],
  ] as const) await assert.rejects(runtime.executeNativeTool(session, name, args), /Linked project roots/);
  assert.equal(stitch.mock.callCount(), 1);
  await assert.rejects(readFile(path.join(dir, 'assets/scripts/new.md')), { code: 'ENOENT' });
});

test('all 37 project tools execute in process against a session project', async t => {
  const { deps, ctx, tool, tools, root } = await fixture(t);
  const { projectStore, providers } = deps;
  t.mock.method(providers, 'listProviders', async () => []);
  t.mock.method(providers, 'getAccountStatus', async () => null);
  t.mock.method(providers, 'listModels', async () => []);
  t.mock.method(providers, 'generateText', async () => ({
    content: JSON.stringify({ entities: [{ name: 'June', kind: 'character', description: 'Lead' }] }),
  }));
  t.mock.method(ffmpegMedia, 'getMediaToolStatus', async () => ({}));
  t.mock.method(ffmpegMedia, 'probeMedia', async () => ({ width: 1, height: 1 }));
  const stitch = t.mock.method(ffmpegMedia, 'stitchClips', async (opts: StitchOptions) => {
    await writeFile(opts.outputPath, 'video');
    return { outputPath: opts.outputPath, width: opts.width, height: opts.height, durationSec: 1 };
  });
  const save = (filename: string, buffer: Buffer = Buffer.from('fixture')) => projectStore.saveAssetBuffer(ctx.projectId, {
    filename, buffer,
  });
  const imageBuffer = makeValidPng();
  const image = await save('photo.png', imageBuffer);
  // These three handlers require the external Sculta engine or local hardware probes.
  for (const name of ['build_3d_sculta', 'render_3d_views', 'local_h3_status']) {
    t.mock.method(OPENTV_MCP_TOOL_MAP.get('opentv_' + name)!, 'handler', async () =>
      name === 'local_h3_status' ? { available: false } : { previewAsset: image });
  }
  const passed = new Set<string>();
  async function call(name: string, args = {}, changed = false) {
    const item = tool(name);
    const result = await item.execute({ projectId: 'wrong', ...args }, ctx);
    assert.ok(!result.isError, name + ' ' + text(result));
    assert.equal(Boolean(result.canvasChanged), changed, name);
    assert.ok(!text(result).includes(root));
    if (name === 'import_asset') {
      assert.doesNotMatch(text(result), /\/api\//);
      assert.equal(JSON.parse(text(result)).asset.relativePath, image.relativePath);
    }
    if (name === 'import_asset' || name.endsWith('3d_views') || name === 'build_3d_sculta') {
      assert.deepEqual(result.content[1], { type: 'image', mimeType: 'image/png', data: imageBuffer.toString('base64') });
    }
    passed.add(item.name);
    return JSON.parse(text(result));
  }

  assert.equal((await call('doctor')).workspace.activeCanvasId, ctx.canvasId);
  await call('create_canvas', { name: 'Other tab' }, true);
  await call('list_canvases');
  assert.equal((await call('get_canvas')).canvas.id, ctx.canvasId);
  const nodeId = (await call('add_node', { type: 'text', prompt: 'story' }, true)).node.id;
  await call('update_node', { nodeId, label: 'Edited' }, true);
  assert.equal((await call('get_node', { nodeId })).node.data.label, 'Edited');
  await call('batch_build_workflow', { nodes: [{ id: 'second', type: 'text' }] }, true);
  const edge = { source: nodeId, target: 'second' };
  await call('connect_nodes', edge, true);
  await call('disconnect_nodes', edge, true);
  await call('delete_node', { nodeId: 'second' }, true);
  await call('list_models');
  await call('run_node', { nodeId }, true);
  const jobId = (await call('run_workflow', { nodeIds: [nodeId] }, true)).job.id;
  assert.equal((await call('get_job', { jobId })).job.status, 'completed');
  await call('list_jobs');
  assert.equal((await call('cancel_job', { jobId })).cancelled, false);
  await call('list_assets');
  await call('import_asset', { assetRelativePath: image.relativePath });
  await call('import_asset', { assetRelativePath: image.relativePath, createNode: true }, true);
  assert.equal((await call('inspect_media', { relativePath: image.relativePath })).ok, true);
  const presets = t.mock.method(projectStore, 'createUserMaterial', async () => ({}));
  await call('extract_entities', { text: 'June', createCharacterNodes: true }, true);
  assert.equal(presets.mock.callCount(), 0);
  await call('list_templates');
  const [template] = await deps.templateStore!.listTemplates();
  await call('instantiate_template', { templateId: template.id }, true);
  await call('local_h3_status');
  await call('build_3d_sculta', { presetId: 'cyber-street-lamp' });
  await call('render_3d_views', { glbRelativePath: 'assets/3d/test.glb' });
  await call('stage_update', { actors: [] }, true);
  const clip = await save('clip.mp4', VALID_MP4_BUFFER);
  const audio = await save('voice.wav', VALID_WAV_BUFFER);
  await call('stitch_video', { aspectRatio: '16:9' });
  await call('stitch_video', { audioPaths: [audio.relativePath], aspectRatio: '16:9' });
  for (const { arguments: [opts] } of stitch.mock.calls) {
    assert.deepEqual([opts.width, opts.height], [1280, 720]);
    assert.deepEqual(opts.clips.map(c => path.basename(c.path)), [path.basename(clip.relativePath)]);
    assert.equal(opts.audioTracks?.[0].role, 'voiceover');
  }
  const exported = await call('export_project');
  assert.match(exported.relativePath, /^exports\/test-[a-f0-9-]+\.opendesign-tv\.zip$/);
  const project = await projectStore.getProject(ctx.projectId);
  const zip = await readFile(path.join(project.rootDir, exported.relativePath));
  assert.equal(zip.subarray(0, 2).toString(), 'PK');
  const story = (await call('interactive_create', { mode: 'blank' })).story;
  assert.ok((await call('interactive_list')).templates.length > 0);
  const fetched = (await call('interactive_get', { storyId: story.id })).story;
  await call('interactive_validate', { storyId: story.id, strictMedia: true });
  await call('interactive_simulate', { storyId: story.id, enumerateAll: true });
  fetched.title = 'Saved interactive';
  fetched.nodes[0] = {
    ...fetched.nodes[0], role: 'ending',
    ending: { id: 'ending-1', title: 'Ending', kind: 'neutral' },
    media: { kind: 'image', assetPath: image.relativePath, durationMs: 4000 },
  };
  assert.equal((await call('interactive_save', { story: fetched })).story.title, 'Saved interactive');
  assert.ok((await call('interactive_import_canvas', {})).importedNodes >= 1);
  const interactiveExport = await call('interactive_export', { storyId: story.id, format: 'zip' });
  assert.match(interactiveExport.relativePath, /^exports\/[\w.-]+\.zip$/);
  assert.deepEqual(deps.state, {});
  assert.equal(passed.size, 37);
  assert.deepEqual(passed, new Set(tools.map(tool => tool.name)));
});

test('doctor retains boolean provider readiness without returning credentials', async t => {
  const { deps, ctx, tool } = await fixture(t);
  t.mock.method(deps.providers, 'listProviders', async () => [
    { id: 'ready', kind: 'atlascloud', enabled: true, hasApiKey: true },
    { id: 'empty', kind: 'openai-compatible', enabled: true, hasApiKey: false },
  ]);
  t.mock.method(deps.providers, 'getAccountStatus', async () => null);
  t.mock.method(ffmpegMedia, 'getMediaToolStatus', async () => ({}));
  const doctor = JSON.parse(text(await tool('doctor').execute({}, ctx)));
  assert.deepEqual(doctor.providers, [
    { id: 'ready', kind: 'atlascloud', enabled: true, hasApiKey: true },
    { id: 'empty', kind: 'openai-compatible', enabled: true, hasApiKey: false },
  ]);
  assert.equal(doctor.readyProviderCount, 1);
});

test('schemas hide session IDs, retain native capabilities and leave MCP frozen', async t => {
  const { tools, tool } = await fixture(t);
  assert.equal(NATIVE_AGENT_TOOLS.length, 25);
  assert.ok(NATIVE_AGENT_TOOLS.some(spec => spec.function.name === 'list_models'));
  const hostTools = ['update_plan', 'get_project_snapshot', 'create_canvas_node', 'update_canvas_node',
    'create_story_entity', 'read_canvas_file', 'write_canvas_file', 'list_project_files'];
  for (const { function: spec } of NATIVE_AGENT_TOOLS) {
    if (!hostTools.includes(spec.name)) tool(spec.name === 'stitch_video_clips' ? 'stitch_video' : spec.name);
  }
  for (const name of ['opentv_create_project', 'opentv_list_projects', 'opentv_open_project', 'opentv_open_preview',
    'opentv_account_login', 'opentv_account_status',
    'opentv_analyze_reference', 'opentv_adapt_analyze', 'opentv_adapt_list_sources',
    'opentv_adapt_get_source', 'opentv_adapt_draft_script', 'opentv_adapt_build_workflow',
  ]) {
    assert.ok(OPENTV_MCP_TOOL_MAP.has(name));
    assert.ok(!tools.some(t => t.name === name));
  }
  for (const { parameters } of tools) {
    for (const id of ['projectId', 'outputPath', 'filePath', 'sourcePath']) {
      assert.ok(!Object.hasOwn(parameters.properties as object, id));
      assert.ok(!(parameters.required as string[]).includes(id));
    }
  }
  assert.ok(Object.hasOwn(tool('get_canvas').parameters.properties as object, 'canvasId'));
  assert.ok(!Object.hasOwn(tool('import_asset').parameters.properties as object, 'filename'));
  assert.deepEqual(tool('import_asset').parameters.required, ['assetRelativePath']);
  assert.deepEqual(tool('stitch_video').parameters.required, []);
  assert.deepEqual(listMcpToolSchemas().find(t => t.name === 'opentv_stitch_video')!.inputSchema.required,
    ['projectId', 'clipPaths']);
  assert.deepEqual(tools.filter(t => t.needsConfirm).map(t => t.name.slice(7)).sort(), [
    'batch_build_workflow', 'build_3d_sculta', 'cancel_job', 'delete_node', 'disconnect_nodes', 'export_project',
    'extract_entities', 'render_3d_views', 'run_node', 'run_workflow', 'stage_update', 'stitch_video',
  ]);
});

test('modes enforce read-only and execution boundaries before invoking handlers', async t => {
  const { tools, ctx, tool } = await fixture(t);
  for (const item of tools) {
    if (!item.readOnly) {
      assert.match(text(await item.execute({}, { ...ctx, mode: 'plan' })), /disabled in plan/);
    }
  }
  for (const name of ['run_node', 'run_workflow', 'cancel_job', 'stitch_video', 'export_project',
    'build_3d_sculta', 'render_3d_views', 'extract_entities', 'interactive_export']) {
    assert.match(text(await tool(name).execute({}, { ...ctx, mode: 'canvas-only' })), /disabled in canvas-only/);
  }
  assert.equal(tool('export_project').readOnly, false);
  assert.ok(!(await tool('get_canvas').execute({}, { ...ctx, mode: 'plan' })).isError);
  assert.ok((await tool('add_node').execute({ type: 'text' }, { ...ctx, mode: 'canvas-only' })).canvasChanged);
});

test('writes serialize across factories, cancelled waiters never start, reads and other projects proceed', async t => {
  const { deps, ctx, tool } = await fixture(t);
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const seen: string[] = [];
  t.mock.method(OPENTV_MCP_TOOL_MAP.get('opentv_add_node')!, 'handler', async ({ label }: { label: string }) => {
    seen.push(label);
    if (label === 'first') {
      entered.resolve();
      await release.promise;
      throw new Error('failed write');
    }
    return {};
  });
  const other = createOpenTvAgentTools(deps).find(t => t.name === 'opentv_add_node')!;
  const write = (label: string, signal?: AbortSignal) => other.execute({ type: 'text', label }, { ...ctx, signal });
  const first = tool('add_node').execute({ type: 'text', label: 'first' }, ctx);
  await entered.promise;
  const controller = new AbortController();
  const queued = write('skipped', controller.signal);
  controller.abort();
  assert.match(text(await queued), /aborted/);
  const last = write('last');
  const { project } = await deps.projectStore.createProject({ name: 'Other' });
  await other.execute({ type: 'text', label: 'parallel' }, { ...ctx, projectId: project.id });
  assert.ok(!(await tool('get_canvas').execute({}, ctx)).isError);
  assert.deepEqual(seen, ['first', 'parallel']);
  release.resolve();
  assert.ok((await first).isError);
  assert.ok((await last).canvasChanged);
  assert.deepEqual(seen, ['first', 'parallel', 'last']);
});

test('cancel_job reaches a running node while it holds the project write lock', async t => {
  const { ctx, tool, deps } = await fixture(t);
  const { node } = await deps.projectStore.addNode(ctx.projectId, ctx.canvasId, {
    type: 'text', data: { mode: 'llm', prompt: 'test' },
  });
  const started = Promise.withResolvers<AbortSignal>();
  t.mock.method(deps.providers, 'generateText', async ({ signal }: { signal: AbortSignal }) => {
    started.resolve(signal);
    await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
    throw new Error('cancelled');
  });
  const controller = new AbortController();
  const run = tool('run_node').execute({ nodeId: node.id }, { ...ctx, signal: controller.signal });
  try {
    const signal = await started.promise;
    const jobId = deps.executor.listJobs(ctx.projectId)[0].id;
    const result = await tool('cancel_job').execute({ jobId }, { ...ctx, signal: AbortSignal.timeout(3000) });
    assert.ok(!result.isError, text(result));
    assert.equal(JSON.parse(text(result)).cancelled, true);
    assert.ok(signal.aborted);
    await run;
    assert.equal(deps.executor.getJob(jobId)?.status, 'cancelled');
  } finally {
    controller.abort();
    await run;
  }
});

test('abort propagates to the active node and workflow, and never starts a pre-aborted call', async t => {
  const { ctx, tool, deps } = await fixture(t);
  const { node } = await deps.projectStore.addNode(ctx.projectId, ctx.canvasId, {
    type: 'text', data: { mode: 'llm', prompt: 'test' },
  });
  const before = eventBus.subscriberCount;
  for (const name of ['run_node', 'run_workflow']) {
    const started = Promise.withResolvers<AbortSignal>();
    const generation = t.mock.method(deps.providers, 'generateText', async ({ signal }: { signal: AbortSignal }) => {
      started.resolve(signal);
      await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
      throw new Error('cancelled');
    });
    const controller = new AbortController();
    const args = name === 'run_workflow' ? { nodeIds: [node.id] } : { nodeId: node.id };
    const run = () => tool(name).execute(args, { ...ctx, signal: controller.signal });
    const result = run();
    const signal = await started.promise;
    controller.abort();
    assert.match(text(await result), /aborted/);
    assert.ok(signal.aborted);
    assert.match(text(await run()), /aborted/);
    await tool('create_canvas').execute({ activate: false }, ctx);
    assert.equal(generation.mock.callCount(), 1);
    generation.mock.restore();
    assert.equal(eventBus.subscriberCount, before);
  }
});

test('bounded text, revision guidance, secret and absolute path redaction', async t => {
  const { ctx, tool, deps } = await fixture(t);
  const add = tool('add_node');
  const conflict = await add.execute({ type: 'text', expectedRevision: '0'.repeat(64) }, ctx);
  assert.ok(conflict.isError && !conflict.canvasChanged);
  assert.match(text(conflict), /CANVAS_REVISION_CONFLICT/);
  assert.match(text(conflict), /opentv_get_canvas/);
  const huge = await add.execute({ type: 'text', prompt: 'x'.repeat(100_000) }, ctx);
  assert.match(text(huge), /truncated/);
  assert.ok(text(huge).length < 25_000);
  t.mock.method(deps.projectStore, 'getCanvas', async () => {
    throw new Error('Bearer privateToken, sk-amr-privateKey, /home/user/privateFile, C:\\Users\\privateDir\\a');
  });
  const error = await tool('get_canvas').execute({}, ctx);
  assert.ok(error.isError);
  assert.doesNotMatch(text(error), /private|home|Users/);
});

test('session boundaries also apply to jobs, indirect scene builds and large image previews', async t => {
  const { ctx, deps, tool } = await fixture(t);
  t.mock.method(deps.executor, 'getJob', () => ({ projectId: 'another-project' }));
  const cancel = t.mock.method(deps.executor, 'cancelJob', () => true);
  for (const name of ['get_job', 'cancel_job']) {
    const result = await tool(name).execute({ jobId: 'foreign' }, ctx);
    assert.ok(result.isError);
    assert.doesNotMatch(text(result), /another-project/);
  }
  assert.equal(cancel.mock.callCount(), 0);
  const stage = await tool('stage_update').execute({ presetId: 'cyber-street-lamp' }, { ...ctx, mode: 'canvas-only' });
  assert.match(text(stage), /disabled in canvas-only/);
  const asset = await deps.projectStore.saveAssetBuffer(ctx.projectId, {
    filename: 'large.png', buffer: Buffer.alloc(2 * 1024 * 1024 + 1),
  });
  const preview = await tool('import_asset').execute({ assetRelativePath: asset.relativePath }, ctx);
  assert.ok(!preview.isError);
  assert.equal(preview.content[1].type, 'text');
  assert.match(preview.content[1].text, /omitted/);
});

test('serialized chat tools use single-schema array items and preserve XYZ validation', async t => {
  const { tools, tool, ctx } = await fixture(t);
  const serialized = JSON.stringify(tools.map(({ name, description, parameters }) => ({
    type: 'function', function: { name, description, parameters },
  })));
  let tuples = 0;
  let unions = 0;
  function visit(schema: Record<string, unknown>) {
    assert.ok(!Object.hasOwn(schema, '$schema'));
    assert.ok(!Array.isArray(schema.type));
    assert.notDeepEqual(schema.additionalProperties, {});
    if (schema.type === 'array') {
      assert.ok(schema.items && typeof schema.items === 'object' && !Array.isArray(schema.items));
      if (schema.maxItems === 3) {
        assert.equal(schema.minItems, 3);
        assert.deepEqual(schema.items, { type: 'number' });
        tuples++;
      }
      visit(schema.items as Record<string, unknown>);
    }
    if (schema.anyOf) {
      assert.ok(Array.isArray(schema.anyOf) && schema.anyOf.length > 1);
      for (const option of schema.anyOf) {
        assert.ok(option.type);
        visit(option);
      }
      unions++;
    }
    for (const property of Object.values(schema.properties ?? {})) visit(property);
  }
  for (const entry of JSON.parse(serialized)) visit(entry.function.parameters);
  assert.equal(tuples, 3);
  assert.ok(unions > 0);
  const invalid = await tool('stage_update').execute({
    actors: [{ id: 'a', label: 'Actor', color: 'red', position: [1, 2] }],
  }, ctx);
  assert.ok(invalid.isError && !invalid.canvasChanged);
});

test('a newly created tab can be targeted but a foreign canvas cannot', async t => {
  const { tool, ctx, deps } = await fixture(t);
  const created = await tool('create_canvas').execute({ activate: false }, ctx);
  const canvasId = JSON.parse(text(created)).canvas.id;
  assert.notEqual(canvasId, ctx.canvasId);
  assert.ok((await tool('add_node').execute({ canvasId, type: 'text' }, ctx)).canvasChanged);
  assert.equal(JSON.parse(text(await tool('get_canvas').execute({ canvasId }, ctx))).canvas.nodes.length, 1);
  assert.equal(JSON.parse(text(await tool('get_canvas').execute({}, ctx))).canvas.nodes.length, 0);
  const { project } = await deps.projectStore.createProject({ name: 'Second' });
  const foreign = await deps.projectStore.createCanvas(project.id, { id: 'foreign-tab' });
  const result = await tool('add_node').execute({ projectId: project.id, canvasId: foreign.id, type: 'text' }, ctx);
  assert.ok(result.isError);
  assert.equal((await deps.projectStore.getCanvas(project.id, foreign.id)).nodes.length, 0);
});

test('export ignores user paths, creates unique archives and refuses a linked export directory', async t => {
  const { deps, ctx, root, tool } = await fixture(t);
  const { rootDir } = await deps.projectStore.getProject(ctx.projectId);
  await deps.projectStore.updateProject(ctx.projectId, { name: '../a:b?c' });
  await writeFile(path.join(rootDir, 'sessions', 'private.json'), JSON.stringify({
    id: 'private', projectId: ctx.projectId, messages: [{ role: 'user', content: 'Do not publish' }],
  }));
  const target = path.join(root, 'outside.zip');
  await writeFile(target, 'unchanged');
  for (const outputPath of [target, '../../outside.zip']) {
    const result = await tool('export_project').execute({ outputPath }, ctx);
    assert.ok(!result.isError, text(result));
    const { relativePath } = JSON.parse(text(result));
    assert.match(relativePath, /^exports\/[\w-]+\.opendesign-tv\.zip$/);
    const zip = await JSZip.loadAsync(await readFile(path.join(rootDir, relativePath)));
    assert.equal(zip.file(/\/sessions\//).length, 0);
  }
  assert.equal(await readFile(target, 'utf8'), 'unchanged');
  const dir = path.join(rootDir, 'exports');
  assert.equal((await readdir(dir)).length, 2);
  await rm(dir, { recursive: true });
  const outside = path.join(root, 'external');
  await mkdir(outside);
  await symlink(outside, dir, 'junction');
  assert.ok((await tool('export_project').execute({}, ctx)).isError);
  assert.deepEqual(await readdir(outside), []);
});

test('media paths cannot select other projects, traverse directories or follow symlinks', async t => {
  const { deps, ctx, tool } = await fixture(t);
  const store = deps.projectStore;
  const { project } = await store.createProject({ name: 'Other' });
  const asset = await store.saveAssetBuffer(project.id, { filename: 'outside.png', buffer: Buffer.from('other') });
  const outside = await store.resolveAssetAbsolutePath(project.id, asset.relativePath);
  const { rootDir } = await store.getProject(ctx.projectId);
  const probe = t.mock.method(ffmpegMedia, 'probeMedia', async () => ({}));
  assert.ok((await tool('inspect_media').execute({ filePath: outside }, ctx)).isError);
  assert.ok((await tool('import_asset').execute({ sourcePath: outside }, ctx)).isError);
  await symlink(path.dirname(outside), path.join(rootDir, 'assets', 'linked'), 'junction');
  for (const rel of [outside, 'assets/../../other.png', 'assets/linked/' + path.basename(outside)]) {
    assert.ok((await tool('inspect_media').execute({ relativePath: rel }, ctx)).isError);
    assert.ok((await tool('import_asset').execute({ assetRelativePath: rel }, ctx)).isError);
  }
  assert.equal(probe.mock.callCount(), 0);
  assert.ok((await tool('stitch_video').execute({ outputFilename: '../outside.mp4' }, ctx)).isError);
});

test('successful results redact secrets and local paths without truncating prose or URLs', async t => {
  const { deps, ctx, tool } = await fixture(t);
  const { rootDir } = await deps.projectStore.getProject(ctx.projectId);
  const api = '/api/projects/p/assets/images/1.png';
  const url = 'https://example.org/path?next=/home/test';
  const long = 'start' + 'x'.repeat(2000) + 'end';
  t.mock.method(OPENTV_MCP_TOOL_MAP.get('opentv_get_canvas')!, 'handler', async () => ({
    accessToken: 'sensitiveA', clientSecret: 'sensitiveB', 'x-api-key': 'sensitiveC',
    ATLASCLOUD_API_KEY: 'sensitiveD', note: 'accessToken=sensitiveE clientSecret: sensitiveF',
    description: '路径/home/alice/private.mp4，保留这句话。目录' + rootDir + '。' + api + ' ' + url,
    apiUrl: api, url, long,
  }));
  const result = await tool('get_canvas').execute({}, ctx);
  assert.doesNotMatch(text(result), /sensitive|alice|private|pi-tools-/);
  const data = JSON.parse(text(result));
  assert.ok(data.description.includes('，保留这句话。'));
  assert.ok(data.description.endsWith(api + ' ' + url));
  assert.deepEqual([data.apiUrl, data.url, data.long], [api, url, long]);
});

test('aborted extraction never falls back, creates presets or writes project or canvas data', { timeout: 5000 }, async t => {
  const { deps, ctx, tool } = await fixture(t);
  const started = Promise.withResolvers<void>();
  const controller = new AbortController();
  t.mock.method(deps.providers, 'generateText', async ({ signal }: { signal: AbortSignal }) => {
    started.resolve();
    await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
    throw new Error('cancelled');
  });
  const project = t.mock.method(deps.projectStore, 'updateProject');
  const canvas = t.mock.method(deps.projectStore, 'updateCanvas');
  const preset = t.mock.method(deps.projectStore, 'createUserMaterial');
  const result = tool('extract_entities').execute({
    text: '主角名叫小明', createCharacterNodes: true, createMaterialPresets: true,
  }, { ...ctx, signal: controller.signal });
  await started.promise;
  controller.abort();
  assert.match(text(await result), /aborted/);
  assert.ok((await tool('add_node').execute({ type: 'text' }, ctx)).canvasChanged);
  assert.deepEqual([project, canvas, preset].map(m => m.mock.callCount()), [0, 0, 0]);
});

test('an export never holds the canvas write lock and a cancelled stitch releases it', { timeout: 5000 }, async t => {
  const { deps, ctx, tool } = await fixture(t);
  const clip = await deps.projectStore.saveAssetBuffer(ctx.projectId, {
    filename: 'clip.mp4', buffer: VALID_MP4_BUFFER,
  });
  const add = () => tool('add_node').execute({ type: 'text' }, ctx);
  const entered = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  t.mock.method(OPENTV_MCP_TOOL_MAP.get('opentv_export_project')!, 'handler', async () => {
    entered.resolve();
    await finish.promise;
    return {};
  });
  const exporting = tool('export_project').execute({}, ctx);
  await entered.promise;
  assert.ok((await add()).canvasChanged);
  finish.resolve();
  await exporting;
  const started = Promise.withResolvers<AbortSignal>();
  t.mock.method(ffmpegMedia, 'stitchClips', async ({ signal }: StitchOptions) => {
    started.resolve(signal!);
    await new Promise(resolve => signal!.addEventListener('abort', resolve, { once: true }));
    throw new Error('aborted');
  });
  const controller = new AbortController();
  const stitching = tool('stitch_video').execute({ clipPaths: [clip.relativePath], audioPaths: [] },
    { ...ctx, signal: controller.signal });
  assert.equal(await started.promise, controller.signal);
  controller.abort();
  assert.match(text(await stitching), /aborted/);
  assert.ok((await add()).canvasChanged);
});

test('pi filters unavailable MCP models before limiting the catalog', async t => {
  const { deps, ctx, tool } = await fixture(t);
  const models = [
    { id: 'unavailable', available: false, modality: 'text', categories: [] },
    { id: 'available', available: true, modality: 'text', categories: [] },
  ];
  t.mock.method(deps.providers, 'listModels', async () => models);
  const catalog = JSON.parse(text(await tool('list_models').execute({ limit: 1 }, ctx)));
  assert.equal(catalog.totalCount, 1);
  assert.equal(catalog.models[0].id, 'available');
});

test('director sees all 11 image choices and the saved default before paging into contracts', async t => {
  const { deps, ctx, tool } = await fixture(t);
  const canvas = await deps.projectStore.getCanvas(ctx.projectId);
  const turn = new TurnGuard({
    projectId: ctx.projectId, canvasId: canvas.id, revision: canvas.revision!, mode: 'auto',
    selectedNodeIds: [], initialNodeIds: [], requiredProviderIds: {},
  }, 'Create a storyboard');
  const list = createOpenTvAgentTools({ ...deps, turn }).find(tool => tool.name === 'opentv_list_models')!;
  const preferred = 'opendesign:gpt-image-2.6-sunburst';
  const alternate = 'opendesign:nano-banana-3';
  const ids = ['opendesign:gpt-image-2', alternate, ...Array.from({ length: 8 }, (_, i) => 'opendesign:image-' + i), preferred];
  const models = ids.map(id => ({
    id, name: id, modality: 'image', providerId: 'opendesign-account', available: true,
    supportedModes: ['text-to-image', 'image-to-image'], supportsReferenceImages: true,
    capabilities: { imageProfiles: Array(80).fill({ aspectRatio: '9:16', resolution: '2K' }) },
  }));
  t.mock.method(deps.providers, 'listModels', async () => models);
  await deps.providers.updateUserSettings({ defaultModels: { image: preferred } });
  const raw = text(await list.execute({ modality: 'image' }, ctx));
  const catalog = JSON.parse(raw);
  assert.equal(catalog.totalCount, 11);
  assert.equal(catalog.models.length, 11);
  assert.ok(raw.length < 4096);
  assert.equal(catalog.models[0].id, preferred);
  assert.equal(catalog.models[0].isUserDefault, true);
  assert.equal(catalog.models[0].supportsReferenceImages, true);
  assert.deepEqual(catalog.models.map((m: { id: string }) => m.id), [preferred, ...ids.slice(0, -1)]);
  assert.deepEqual(models.map(m => m.id), ids);
  const unbound = JSON.parse(text(await tool('list_models').execute({ modality: 'image' }, ctx)));
  assert.equal(unbound.truncated, true);
  assert.deepEqual(unbound.models, catalog.models);
  assert.equal(unbound.readMore, undefined);
  const page = turn.progress.readPage(catalog.readMore);
  assert.match(String(page.text), /imageProfiles/);
  assert.equal(JSON.parse(text(await list.execute({ limit: 1 }, ctx))).models[0].id, preferred);
  // A different settings file can use the same cached catalog without inheriting this default.
  const other = await fixture(t);
  t.mock.method(other.deps.providers, 'listModels', async () => models);
  await other.deps.providers.updateUserSettings({ defaultModels: { image: alternate } });
  const otherList = JSON.parse(text(await other.tool('list_models').execute({ modality: 'image' }, other.ctx)));
  assert.equal(otherList.models[0].id, alternate);
  assert.equal(otherList.models[0].isUserDefault, true);
  assert.equal(otherList.models.filter((m: { isUserDefault?: boolean }) => m.isUserDefault).length, 1);
  assert.equal(JSON.parse(text(await list.execute({ limit: 1 }, ctx))).models[0].id, preferred);
  models.at(-1)!.available = false;
  const filtered = JSON.parse(text(await list.execute({ limit: 1 }, ctx)));
  assert.equal(filtered.models[0].id, ids[0]);
  assert.ok(!filtered.models[0].isUserDefault);
});

test('director distinguishes automatic AtlasCloud presets from a deliberate choice in a mixed catalog', async t => {
  const { deps, ctx, tool } = await fixture(t);
  const { providers } = deps;
  const preset = (await providers.getUserSettings()).defaultModels!.image!;
  const cloud = 'opendesign:nano-banana-3';
  const models = [cloud, preset].map((id, index) => ({
    id, name: id, modality: 'image', providerId: index ? 'atlascloud' : 'opendesign-account', available: true,
  }));
  t.mock.method(providers, 'listModels', async () => models);
  const list = async () => JSON.parse(text(await tool('list_models').execute({ modality: 'image' }, ctx))).models;
  await providers.updateUserSettings({ defaultResolution: '1080p' });
  assert.equal((await list())[0].id, cloud);
  const legacy = (await providers.getUserSettings()).defaultModels!;
  await providers.updateUserSettings({ defaultModels: { ...legacy, video: 'opendesign:custom' } });
  assert.equal((await list()).some((m: { isUserDefault?: boolean }) => m.isUserDefault), false);
  await providers.updateUserSettings({ defaultModels: { image: preset } });
  const selected = (await list())[0];
  assert.equal(selected.id, preset);
  assert.equal(selected.isUserDefault, true);
  assert.equal((await providers.getConfiguredModelDefaults()).video, 'opendesign:custom');
  await providers.updateUserSettings({ defaultModels: { image: cloud } });
  assert.equal((await list())[0].id, cloud);
});
