import assert from 'node:assert/strict';
import fs, { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { hostedApiPrefix } from '../shared/api-prefix.ts';
import { createServer } from './fixtures/server.ts';
import { BUILTIN_WORKFLOW_TEMPLATES } from '../server/projects/templates.ts';
import { exportProjectZip } from '../server/projects/archive.ts';
import { AdaptService } from '../server/remake/adapt.ts';
import { RemakeService } from '../server/remake/service.ts';
import { callOpenTvMcpTool } from '../server/mcp/tools.ts';
import { makeValidPng } from './fixtures/media.ts';

const users = new Map([
  ['owner', { accountId: 'alice', workspaceId: 'studio' }],
  ['other-account', { accountId: 'bob', workspaceId: 'studio' }],
  ['other-workspace', { accountId: 'alice', workspaceId: 'home' }],
]);
const outsiders = ['other-account', 'other-workspace', 'anonymous'];

async function fixture(t: TestContext, provideIdentity = true) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'hosted-isolation-'));
  const allowed = new Set<string>();
  const server = await createServer({
    projectsDir: path.join(root, 'projects'), configPath: path.join(root, 'config.json'),
    enableWatcher: false, writeRuntimeState: false,
    canAccessProject: (_req, id) => allowed.has(id),
    getUserDataScope: provideIdentity ? req => users.get(req.headers.get('x-test-session') ?? '') : undefined,
  });
  t.after(async () => {
    await server.close();
    await rm(root, { recursive: true, force: true });
  });
  const request = (url: string, session = 'owner', body?: object) => server.app.request(url, {
    headers: { host: 'localhost', 'x-test-session': session, 'content-type': 'application/json' },
    ...(body && { method: 'POST', body: JSON.stringify(body) }),
  });
  const mcp = async (session: string, name: string, args = {}) => (await (await request('/mcp', session, {
    jsonrpc: '2.0', method: 'tools/call', id: 1, params: { name: 'opentv_adapt_' + name, arguments: args },
  })).json()).result;
  return { ...server, root, allowed, request, mcp };
}

test('hosted project creation and reads ignore local draft identity requests', async t => {
  const { app, allowed, providers } = await fixture(t);
  const scope = t.mock.method(providers, 'getCanvasDraftScope', async () => 'host-identity');
  const headers = { host: 'localhost', 'x-test-session': 'owner', 'X-OpenTV-Draft-Scope': '1', 'content-type': 'application/json' };
  const created = await app.request('/api/projects', { headers, method: 'POST', body: JSON.stringify({ name: 'Hosted' }) });
  assert.equal(created.status, 201);
  const data = await created.json();
  assert.equal('draftScope' in data, false);
  allowed.add(data.project.id);
  const read = await app.request('/api/projects/' + data.project.id, { headers });
  assert.equal(read.status, 200);
  assert.equal('draftScope' in await read.json(), false);
  assert.equal(scope.mock.callCount(), 0);
});

test('hosted blank and prompted projects finish before registration and never grant later access', async t => {
  const { request, allowed } = await fixture(t);
  for (const initialPrompt of ['', 'Opening scene']) {
    const res = await request('/api/projects', 'owner', { name: 'New', initialPrompt });
    assert.equal(res.status, 201);
    const { project, canvas } = await res.json();
    assert.equal(canvas.nodes.length, initialPrompt ? 1 : 0);
    const url = '/api/projects/' + project.id;
    assert.equal((await request(url)).status, 404);
    allowed.add(project.id);
    const saved = await (await request(url)).json();
    assert.equal(saved.canvases[0].nodes[0]?.data.prompt ?? '', initialPrompt);
  }
});

test('a failed hosted prompt initialization removes only the new project', async t => {
  const { store, request } = await fixture(t);
  await store.createProject({ id: 'hidden', name: 'Keep' });
  const before = await readdir(store.projectsRoot);
  t.mock.method(store, 'addNode', async () => { throw Error('initialization failed'); });
  assert.equal((await request('/api/projects', 'owner', { initialPrompt: 'Test' })).ok, false);
  assert.deepEqual(await readdir(store.projectsRoot), before);
});

test('hosted creation never probes a client-selected project ID', async t => {
  const { store, request } = await fixture(t);
  await store.createProject({ id: 'hidden', name: 'Keep' });
  for (const id of ['hidden', 'unused']) {
    const res = await request('/api/projects', 'owner', { id, name: 'Copy' });
    assert.equal(res.status, 201);
    assert.notEqual((await res.json()).project.id, id);
  }
  assert.equal((await store.getProject('hidden')).name, 'Keep');
});

test('hosted ZIP imports always allocate a fresh ID, even without a collision', async t => {
  const { store, app, allowed } = await fixture(t);
  allowed.add('import');
  await store.createProject({ id: 'original', name: 'Copy' });
  const { buffer } = await exportProjectZip(store, 'original');
  for (const present of [true, false]) {
    if (!present) await store.deleteProject('original');
    const res = await app.request('/api/projects/import?wait=1', { method: 'POST', headers: { 'Content-Type': 'application/zip' }, body: new Uint8Array(buffer) });
    assert.equal(res.status, 201);
    const { project, canvas } = await res.json();
    assert.notEqual(project.id, 'original');
    assert.equal(canvas.projectId, project.id);
  }
});

test('hosted import and template creation do not require registration of route names as projects', async t => {
  const { store, app, request, templateStore } = await fixture(t);
  await store.createProject({ id: 'original', name: 'Copy' });
  const { buffer } = await exportProjectZip(store, 'original');
  const res = await app.request('/api/projects/import?wait=1', { method: 'POST', headers: { 'Content-Type': 'application/zip' }, body: new Uint8Array(buffer) });
  assert.equal(res.status, 201);
  const template = BUILTIN_WORKFLOW_TEMPLATES[0];
  t.mock.method(templateStore, 'getTemplate', async () => template);
  const created = await request('/api/projects/from-template?wait=1', 'owner', { templateId: template.id });
  assert.equal(created.status, 201);
  assert.equal((await created.json()).project.sourceTemplateId, template.id);
  assert.equal((await request('/api/projects/import')).status, 404);
});

test('failed hosted archive extraction leaves no partial project directory', async t => {
  const { store, app, allowed } = await fixture(t);
  allowed.add('import');
  await store.createProject({ id: 'original', name: 'Copy' });
  const { buffer } = await exportProjectZip(store, 'original');
  const before = await readdir(store.projectsRoot);
  t.mock.method(store, 'ensureProjectLayout', async () => { throw Error('disk error'); });
  const res = await app.request('/api/projects/import?wait=1', { method: 'POST', headers: { 'Content-Type': 'application/zip' }, body: new Uint8Array(buffer) });
  assert.equal(res.ok, false);
  assert.deepEqual(await readdir(store.projectsRoot), before);
});

for (const queued of [false, true]) {
  test('hosted native turns refuse server files before import ' + (queued ? 'when queued' : 'on send'), async t => {
    const { root, store, allowed, providers, agentRuntime } = await fixture(t);
    const { project } = await store.createProject({ name: 'Edit' });
    allowed.add(project.id);
    const session = await agentRuntime.createSession(project.id, { agentId: 'opentv-native', mode: 'auto', modelId: 'test' });
    const file = path.join(root, 'scene.txt');
    await writeFile(file, 'Private text');
    const open = t.mock.method(fs, 'open');
    syncBuiltinESMExports();
    t.after(() => { open.mock.restore(); syncBuiltinESMExports(); });
    const importer = t.mock.method(store, 'importAssetFile', async () => { throw Error('file already opened'); });
    t.mock.method(providers, 'listModels', async () => []);
    const input = { content: 'import "' + file + '"' };
    const send = async () => {
      if (!queued) return agentRuntime.sendMessage(project.id, session.id, input);
      const pending = await agentRuntime.enqueueMessage(project.id, session.id, input);
      return agentRuntime.sendQueuedMessageNow(project.id, session.id, pending.queuedMessages![0].id);
    };
    const error = await send().catch((reason: Error) => reason);
    assert.equal(open.mock.calls.some(call => call.arguments[0] === file), false);
    assert.equal(importer.mock.callCount(), 0);
    assert.ok(error instanceof Error);
    assert.match(error.message, /请上传文件.*Upload the file/);
    assert.deepEqual(await store.listAssets(project.id), []);
  });
}

const storyText = 'A private script';
const cast = 'cast-12345678-1234-1234-1234-123456789012';

async function privateLibrary(t: TestContext) {
  const server = await fixture(t);
  const { request, store, providers } = server;
  t.mock.method(providers, 'generateAdaptationText', async () => ({ content: '{}' }));
  const res = await request('/api/remake/adapt/analyze', 'owner', { storyText, title: 'Owner analysis' });
  assert.equal(res.status, 201);
  const { analysis } = await res.json();
  const entries = await readdir(store.projectsRoot, { recursive: true });
  const folder = path.join(store.projectsRoot, entries.find(entry => path.basename(entry) === analysis.id)!);
  const run = path.join(folder, 'runs', 'run-1');
  await mkdir(run, { recursive: true });
  await writeFile(path.join(run, 'draft.json'), JSON.stringify({ adaptedTitle: 'Private draft', shots: [] }));
  await writeFile(path.join(run, 'workflow.json'), JSON.stringify({ projectId: 'blocked' }));
  const image = makeValidPng(3, 4, 1);
  await writeFile(path.join(folder, 'cover.png'), image);
  const library = path.join(folder, '..', '..', '.remake-library');
  await mkdir(library, { recursive: true });
  await writeFile(path.join(library, cast + '.png'), image);
  await writeFile(path.join(library, cast + '.json'), JSON.stringify({ name: 'Actor', prompt: 'Private portrait' }));
  assert.equal((await request('/api/materials', 'owner', {
    name: 'Actor', category: 'character', promptSnippet: 'Private material',
  })).status, 201);
  return { ...server, id: analysis.id as string, image };
}

test('hosted drafts, analysis media and fingerprint reuse are isolated even without a live workflow', async t => {
  const { request, id, image } = await privateLibrary(t);
  const url = '/api/remake/adapt/' + id;
  await Promise.all(['owner', ...outsiders].map(async session => {
    const owner = session === 'owner';
    const list = await (await request('/api/remake/adapt/sessions', session)).json();
    assert.equal(list.sessions.length, owner ? 1 : 0);
    const detail = await request(url, session);
    assert.equal(detail.status, owner ? 200 : 404);
    if (owner) assert.equal((await detail.json()).draft.adaptedTitle, 'Private draft');
    const media = await request(url + '/media/cover.png', session);
    assert.equal(media.status, owner ? 200 : 404);
    if (owner) assert.deepEqual(Buffer.from(await media.arrayBuffer()), image);
    const lookup = await (await request('/api/remake/adapt/lookup', session, { storyText })).json();
    assert.equal(lookup.match?.analysisId ?? null, owner ? id : null);
  }));
});

test('hosted MCP list and detail use the same authenticated scope as HTTP', async t => {
  const { mcp, id } = await privateLibrary(t);
  for (const session of ['owner', ...outsiders]) {
    const owner = session === 'owner';
    const list = await mcp(session, 'list_sources');
    assert.equal(list.structuredContent.totalCount, owner ? 1 : 0);
    const detail = await mcp(session, 'get_source', { analysisId: id });
    if (owner) assert.equal(detail.structuredContent.draft.adaptedTitle, 'Private draft');
    else assert.equal(detail.isError, true);
  }
});

test('hosted portraits, image bytes and material prompts are private while official items remain visible', async t => {
  const { request, image } = await privateLibrary(t);
  for (const session of ['owner', ...outsiders]) {
    const owner = session === 'owner';
    const library = await (await request('/api/remake/library', session)).text();
    assert.equal(library.includes('Private portrait'), owner);
    assert.equal(library.includes('Private material'), owner);
    const photo = await request('/api/remake/library/' + cast + '/image', session);
    assert.equal(photo.status, owner ? 200 : 404);
    if (owner) assert.deepEqual(Buffer.from(await photo.arrayBuffer()), image);
    const materials = await (await request('/api/materials', session)).text();
    assert.equal(materials.includes('Private material'), owner);
    assert.match(materials, /"official"/);
    assert.equal((await request('/api/remake/samples', session)).status, 200);
  }
});

test('hosted callers cannot claim unowned standalone data, including through direct MCP calls', async t => {
  const { store, providers, executor, request } = await fixture(t);
  const folder = path.join(store.projectsRoot, '.adaptations', 'adapt-old');
  await mkdir(folder, { recursive: true });
  await writeFile(path.join(folder, 'analysis.json'), JSON.stringify({ id: 'adapt-old', createdAt: '2025-03-01' }));
  await writeFile(path.join(folder, 'cover.png'), makeValidPng(2, 2, 1));
  for (const session of ['owner', 'anonymous']) {
    assert.equal((await request('/api/remake/adapt/adapt-old', session)).status, 404);
    assert.equal((await request('/api/remake/adapt/adapt-old/media/cover.png', session)).status, 404);
  }
  const list = await callOpenTvMcpTool('opentv_adapt_list_sources', {}, {
    projectStore: store, providers, executor, canAccessProject: () => true,
  });
  assert.equal(list.structuredContent?.totalCount, 0);
});

test('hosted adaptation never migrates or falls back to legacy media', async t => {
  const { root, store, providers } = await fixture(t);
  const legacyRoot = path.join(root, 'legacy');
  const folder = path.join(legacyRoot, 'adapt-old');
  await mkdir(folder, { recursive: true });
  await writeFile(path.join(folder, 'analysis.json'), JSON.stringify({ id: 'adapt-old', createdAt: '2025-03-01' }));
  await writeFile(path.join(folder, 'cover.png'), makeValidPng(2, 2, 1));
  const service = new AdaptService(store, providers, new RemakeService(store, providers), { legacyRoot });
  assert.deepEqual(await service.listSessions(), []);
  await assert.rejects(service.resolveMediaFile('adapt-old', 'cover.png'), { status: 404 });
});

test('a missing host identity blocks private writes before calling providers', async t => {
  const { providers, request } = await fixture(t);
  const image = t.mock.method(providers, 'generateImage', async () => { throw Error('unexpected generation'); });
  const text = t.mock.method(providers, 'generateAdaptationText', async () => ({ content: '{}' }));
  const portrait = await request('/api/remake/cast/generate', 'anonymous', { description: 'Actor', imageModel: 'mock' });
  const analysis = await request('/api/remake/adapt/analyze', 'anonymous', { storyText });
  assert.equal(image.mock.callCount() + text.mock.callCount(), 0);
  assert.equal(portrait.status, 404);
  assert.equal(analysis.status, 404);
  assert.equal((await request('/api/materials', 'anonymous', { name: 'Private' })).status, 404);
});

test('single-project MCP cannot leave a new unregistered project through creation or templates', async t => {
  const { store, providers, executor, templateStore } = await fixture(t);
  const { project } = await store.createProject({ name: 'Existing' });
  const deps = {
    projectStore: store, providers, executor, templateStore, canAccessProject: () => false,
    projectScope: { id: project.id, writeArchive: async () => '' },
  };
  const template = BUILTIN_WORKFLOW_TEMPLATES[0];
  t.mock.method(templateStore, 'getTemplate', async () => template);
  for (const [name, args] of [
    ['opentv_instantiate_template', { templateId: template.id }],
    ['opentv_create_project', { name: 'New' }],
  ] as const) {
    const result = await callOpenTvMcpTool(name, args, deps);
    assert.equal(result.isError, true);
    assert.deepEqual(await readdir(store.projectsRoot), [project.id]);
    const { projectScope, ...hosted } = deps;
    const success = await callOpenTvMcpTool(name, args, hosted);
    assert.ok(success.structuredContent?.project);
    await store.deleteProject((success.structuredContent.project as { id: string }).id);
  }
});

async function extractionFixture(t: TestContext, provideIdentity = false) {
  const { store, request, allowed, providers } = await fixture(t, provideIdentity);
  const { project, canvas } = await store.createProject({ name: 'Rain' });
  allowed.add(project.id);
  const generate = t.mock.method(providers, 'generateText', async () => ({
    content: JSON.stringify({ entities: [{ name: 'Mira', kind: 'character' }] }),
    modelId: 'test', providerId: 'mock', estimatedCostUsd: 0,
  }));
  t.mock.method(providers, 'resolveNodeModelBinding', async () => ({}));
  const preset = t.mock.method(store, 'createUserMaterial');
  const url = hostedApiPrefix + '/projects/' + project.id + '/extract-entities';
  const input = { canvasId: canvas.id, text: 'Mira enters.', createCharacterNodes: true };
  return { store, request, project, canvas, generate, preset, url, input };
}

test('hosted UI extraction without personal storage saves the character and node together', async t => {
  const { store, request, project, generate, preset, url, input } = await extractionFixture(t);
  const submitted = await request(url, 'owner', input);
  assert.equal(submitted.status, 202);
  const { jobId } = await submitted.json();
  const deadline = AbortSignal.timeout(5000);
  for (;;) {
    const { job, result } = await (await request(hostedApiPrefix + '/jobs/' + jobId + '?projectId=' + project.id)).json();
    if (!['queued', 'running'].includes(job.status)) {
      assert.equal(job.status, 'completed', job.error);
      assert.equal(result.createdNodes.length, 1);
      break;
    }
    await delay(10, undefined, { signal: deadline });
  }
  const { entities } = await store.getProject(project.id);
  const { nodes } = await store.getCanvas(project.id);
  assert.equal(entities?.length, 1);
  assert.equal(entities[0].name, 'Mira');
  assert.equal(nodes.length, 1);
  assert.equal(entities[0].refNodeId, nodes[0].id);
  assert.equal(generate.mock.callCount(), 1);
  assert.equal(preset.mock.callCount(), 0);
});

test('retrying an unchanged project-only extraction reuses the saved result until the script changes', async t => {
  const { store, request, project, generate, url, input } = await extractionFixture(t);
  const extract = (body = input) => request(url + '?wait=1', 'owner', body);
  const first = await extract();
  const retry = await extract();
  assert.equal(generate.mock.callCount(), 1);
  assert.equal(first.status, 200);
  assert.equal(retry.status, 200);
  const result = await retry.json();
  assert.deepEqual(result.createdNodes, []);
  assert.deepEqual(result.entities, (await first.json()).entities);
  assert.equal((await store.getCanvas(project.id)).nodes.length, 1);
  assert.equal((await store.getProject(project.id)).entities?.length, 1);
  const changed = { ...input, text: 'Mira leaves.' };
  assert.equal((await extract(changed)).status, 200);
  assert.equal(generate.mock.callCount(), 2);
  assert.equal((await store.getCanvas(project.id)).nodes.length, 1);
  await store.updateCanvas(project.id, input.canvasId, { nodes: [] });
  const rebuilt = await (await extract(changed)).json();
  assert.equal(rebuilt.createdNodes.length, 1);
  assert.equal(rebuilt.entities[0].refNodeId, rebuilt.createdNodes[0].id);
});

for (const via of ['HTTP', 'MCP']) {
  test(via + ' refuses explicit private presets before extraction or canvas writes without an identity', async t => {
    const { store, request, project, canvas, generate, preset, url, input } = await extractionFixture(t);
    const before = await store.getProject(project.id);
    const body = { ...input, createMaterialPresets: true };
    if (via === 'HTTP') {
      const res = await request(url + '?wait=1', 'owner', body);
      assert.equal(res.status, 404);
      assert.equal((await res.json()).error, 'Material library not found');
    } else {
      const response = await request('/mcp', 'owner', {
        jsonrpc: '2.0', method: 'tools/call', id: 1,
        params: { name: 'opentv_extract_entities', arguments: { projectId: project.id, ...body } },
      });
      assert.equal((await response.json()).result.isError, true);
    }
    assert.equal(generate.mock.callCount(), 0);
    assert.equal(preset.mock.callCount(), 0);
    assert.deepEqual(await store.getCanvas(project.id), canvas);
    assert.deepEqual(await store.getProject(project.id), before);
  });
}

test('authorized hosted extraction still saves default presets only in the private library', async t => {
  const { request, preset, url, input } = await extractionFixture(t, true);
  const response = await request(url + '?wait=1', 'owner', input);
  assert.equal(response.status, 200);
  assert.equal(preset.mock.callCount(), 1);
  const saved = await preset.mock.calls[0].result;
  assert.ok(saved);
  for (const session of ['owner', ...outsiders]) {
    const library = await (await request('/api/materials', session)).text();
    assert.equal(library.includes(saved.id), session === 'owner');
  }
});

test('restricted MCP rejects caller-selected export paths and still supports managed archives', async t => {
  const { root, store, providers, executor, allowed, request } = await fixture(t);
  const { project } = await store.createProject({ name: 'Export' });
  allowed.add(project.id);
  const outputPath = path.join(root, 'outside.zip');
  const args = { projectId: project.id };
  const name = 'opentv_export_project';
  const response = await request('/mcp', 'owner', {
    jsonrpc: '2.0', method: 'tools/call', id: 1, params: { name, arguments: { ...args, outputPath } },
  });
  assert.equal((await response.json()).result.isError, true);
  await assert.rejects(fs.stat(outputPath), { code: 'ENOENT' });
  const deps = { projectStore: store, providers, executor, canAccessProject: (id: string) => allowed.has(id) };
  const managed = await callOpenTvMcpTool(name, args, deps);
  assert.equal(path.dirname(String(managed.structuredContent?.outputPath)), project.rootDir);
  const scoped = await callOpenTvMcpTool(name, args, {
    ...deps, projectScope: { id: project.id, writeArchive: async () => 'exports/host.zip' },
  });
  assert.equal(scoped.structuredContent?.relativePath, 'exports/host.zip');
});

test('MCP doctor only uses remembered IDs belonging to an accessible project and canvas', async t => {
  const { store, providers, executor, allowed } = await fixture(t);
  const { project, canvas } = await store.createProject({ name: 'Available' });
  const tab = await store.createCanvas(project.id, { name: 'Second', activate: false });
  t.mock.method(providers, 'getAccountStatus', async () => null);
  const state = { currentProjectId: 'revoked', currentCanvasId: 'private-tab' };
  const doctor = async () => {
    const result = await callOpenTvMcpTool('opentv_doctor', {}, {
      projectStore: store, providers, executor, canAccessProject: id => allowed.has(id), state,
    });
    const workspace = result.structuredContent?.workspace as { activeProjectId: string | null; activeCanvasId: string | null };
    return [workspace.activeProjectId, workspace.activeCanvasId];
  };
  assert.deepEqual(await doctor(), [null, null]);
  allowed.add(project.id);
  assert.deepEqual(await doctor(), [project.id, canvas.id]);
  state.currentProjectId = project.id;
  assert.deepEqual(await doctor(), [project.id, canvas.id]);
  state.currentCanvasId = tab.id;
  assert.deepEqual(await doctor(), [project.id, tab.id]);
  allowed.clear();
  assert.deepEqual(await doctor(), [null, null]);
});

test('sessionless hosted MCP requests do not inherit another caller’s active tab', async t => {
  const { store, providers, allowed, request } = await fixture(t);
  const { project, canvas } = await store.createProject({ name: 'Shared' });
  const tab = await store.createCanvas(project.id, { name: 'Second', activate: false });
  allowed.add(project.id);
  t.mock.method(providers, 'getAccountStatus', async () => null);
  const call = async (user: string, name: string, args = {}) => (await (await request('/mcp', user, {
    jsonrpc: '2.0', method: 'tools/call', id: 1, params: { name, arguments: args },
  })).json()).result.structuredContent;
  const current = await call('owner', 'opentv_get_canvas', { projectId: project.id, canvasId: tab.id });
  assert.equal(current.canvas.id, tab.id);
  const next = await call('other-account', 'opentv_doctor');
  assert.equal(next.workspace.activeCanvasId, canvas.id);
});
