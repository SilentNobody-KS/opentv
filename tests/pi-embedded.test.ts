import { BRAND } from '../shared/brand.ts';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer as httpServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { agentProviderModelId } from '../shared/agent-model-id.ts';
import type { AppEvent } from '../shared/types.ts';

test('embedded OpenDesign TV agent with loopback Link', { timeout: 45000 }, async (t) => {
  const home = await mkdtemp(path.join(tmpdir(), 'opentv-pi-'));
  const env = { ...process.env };
  const amr = path.join(home, '.amr');
  Object.assign(process.env, {
    HOME: home, USERPROFILE: home, AMR_HOME: amr, LOCALAPPDATA: home, XDG_CONFIG_HOME: home,
    OPENTV_TELEMETRY: '0', OPENTV_HOME: path.join(home, '.opentv'),
  });
  for (const key of ['OPENTV_PI_AGENT', 'ATLASCLOUD_API_KEY', 'OPENAI_API_KEY', 'OPENROUTER_API_KEY', 'GEMINI_API_KEY',
    'DEEPSEEK_API_KEY', 'OPENAI_COMPATIBLE_BASE_URL', 'PI_CODING_AGENT_DIR']) delete process.env[key];
  t.after(async () => {
    process.env = env;
    await rm(home, { recursive: true, force: true });
  });
  const { createServer } = await import('./fixtures/server.ts');
  const { eventBus } = await import('../server/events.ts');
  const { createVelaModelSource } = await import('../server/agents/pi-models.ts');
  const requests: Array<{
    model: string; stream: boolean; tools: { function: { name: string } }[];
    messages: { role: string; content: string }[];
  }> = [];
  let pending = Promise.withResolvers<void>();
  const workspaceRequests: Array<[string, string | undefined]> = [];
  let emptyCatalog = false;
  let hostId = '';
  let workflowMistake: object | undefined;
  let authorized = true;
  let recharge = 'https://go.open-design.ai/recharge';
  const link = httpServer(async (req, res) => {
    if (req.url === '/api/v1/media/models?include_audio=true&expand=schema') {
      authorized &&= req.headers.authorization === 'Bearer fixture-only';
      res.setHeader('Content-Type', 'application/json');
      return res.end(JSON.stringify({ models: [] }));
    }
    if (!['/v1/models', '/v1/chat/completions'].includes(req.url!)) return res.writeHead(404).end();
    workspaceRequests.push([req.url!, req.headers['x-vela-workspace-id'] as string | undefined]);
    authorized &&= req.headers.authorization === 'Bearer fixture-runtime';
    if (req.url === '/v1/models') {
      res.setHeader('Content-Type', 'application/json');
      return res.end(JSON.stringify({ data: emptyCatalog ? [] : [
        { id: 'disabled', enabled: false }, { id: 'unavailable', available: false },
        { id: 'locked', status: 'plan_required', default: true }, { id: 'restricted', status: 'not_entitled' },
        { id: 'video', architecture: { output_modalities: ['video'] } },
        { id: 'gpt-4o', architecture: { output_modalities: [] } },
        { id: 'director', default: true, context_length: 64000, max_completion_tokens: 8000,
          supports_reasoning: true, architecture: { input_modalities: ['image', 'text'] } },
      ] }));
    }
    if (req.url !== '/v1/chat/completions') return res.writeHead(404).end();
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    requests.push(body);
    const last = body.messages.at(-1);
    const prompt = last.role === 'user' ? last.content[0]?.text ?? last.content : '';
    const input = /<user_query>([\s\S]*?)<\/user_query>/.exec(prompt)?.[1] ?? prompt;
    if (input === 'pay') {
      res.writeHead(402, { 'Content-Type': 'application/json', 'x-should-retry': 'false' });
      return res.end(JSON.stringify({ error: {
        code: 'insufficient_balance', message: 'private response',
        details: { reset_at: 1800000000, recharge_url: recharge },
      } }));
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const send = (delta: unknown, finish_reason: string | null = null) => res.write(
      'data: ' + JSON.stringify({ id: 'test', model: body.model, object: 'chat.completion.chunk',
        choices: [{ index: 0, delta, finish_reason }] }) + '\n\n',
    );
    send({ role: 'assistant', reasoning_content: 'thinking' });
    if (input === 'hang') {
      pending.resolve();
      return;
    }
    if (input === 'stream disconnect') {
      send({ content: 'interrupted' });
      setTimeout(() => res.destroy(), 100);
      return;
    }
    if (workflowMistake && input === '运行选中节点') {
      send({ tool_calls: [{ id: 'mistake', index: 0, type: 'function', function: {
        name: 'opentv_run_workflow', arguments: JSON.stringify(workflowMistake),
      } }] }, 'tool_calls');
    } else if (last.role === 'tool' && last.tool_call_id === 'mistake' && /nodeIds.*scene/.test(last.content)) {
      send({ tool_calls: [{ id: 'corrected', index: 0, type: 'function', function: {
        name: 'opentv_run_workflow', arguments: JSON.stringify({ nodeIds: ['scene'] }),
      } }] }, 'tool_calls');
    } else if (['基于新的剧情，重新运行工作流', '运行全部节点', '运行选中节点', 'missing scope'].includes(input)) {
      const args = input === '运行选中节点' ? { nodeIds: ['scene'] } : input === 'missing scope' ? {} : { all: true };
      send({ tool_calls: [{ id: 'workflow', index: 0, type: 'function', function: {
        name: 'opentv_run_workflow', arguments: JSON.stringify(args),
      } }] }, 'tool_calls');
    } else if (input === 'script' || input === 'two scripts') {
      const names = input === 'script' ? ['one'] : ['one', 'two'];
      send({ tool_calls: names.map((id, index) => ({
        id, index, type: 'function', function: {
          name: 'opentv_write_canvas_file',
          arguments: JSON.stringify({ relativePath: 'assets/scripts/' + id + '.md', content: 'replacement' }),
        },
      })) }, 'tool_calls');
    } else if (input === 'direct build') {
      send({ tool_calls: [{ id: 'build', index: 0, type: 'function', function: {
        name: 'opentv_build_3d_sculta', arguments: JSON.stringify({ presetId: 'cyber-street-lamp' }),
      } }] }, 'tool_calls');
    } else if (input === 'host graph' || input === '生成 Host' || input === 'propose') {
      const create = input === 'host graph';
      send({ tool_calls: [{ id: 'host', index: 0, type: 'function', function: {
        name: create ? 'opentv_create_canvas_node' : 'opentv_run_node',
        arguments: JSON.stringify(create ? { title: 'Host', type: 'text', prompt: 'mock' } : { nodeId: hostId }),
      } }] }, 'tool_calls');
    } else if (input === 'scene preset' || input === 'show preview') {
      const stage = input === 'scene preset';
      send({ tool_calls: [{ id: 'scene', index: 0, type: 'function', function: {
        name: stage ? 'opentv_stage_update' : 'opentv_get_node',
        arguments: JSON.stringify(stage ? { presetId: 'cyber-street-lamp' } : { nodeId: 'one' }),
      } }] }, 'tool_calls');
    } else if (input === 'blocked') {
      send({ tool_calls: [{ id: 'blocked', index: 0, type: 'function', function: {
        name: 'opentv_run_node', arguments: JSON.stringify({ nodeId: 'one' }),
      } }] }, 'tool_calls');
    } else if (input === 'deny then write') {
      send({ tool_calls: [
        { id: 'deny', index: 0, type: 'function', function: { name: 'opentv_delete_node', arguments: '{"nodeId":"scene"}' } },
        { id: 'write', index: 1, type: 'function', function: { name: 'opentv_add_node', arguments: '{"type":"text"}' } },
      ] }, 'tool_calls');
    } else if (input === 'multiple') {
      send({ tool_calls: ['one', 'two'].map((id, index) => ({
        id, index, type: 'function', function: {
          name: 'opentv_add_node', arguments: JSON.stringify({ id, type: 'text', label: id }),
        },
      })) });
      send({}, 'tool_calls');
    } else if (input === 'create' || input === 'delete' || input === '删掉这个节点') {
      send({ content: 'starting ' });
      const create = input === 'create';
      send({ tool_calls: [{ id: 'tool1', index: 0, type: 'function', function: {
        name: create ? 'opentv_add_node' : 'opentv_delete_node',
        arguments: JSON.stringify(create ? { id: 'scene', type: 'text', label: 'Scene' } : { nodeId: 'scene' }),
      } }] });
      send({}, 'tool_calls');
    } else {
      send({ content: 'finished' });
      send({}, 'stop');
    }
    res.end('data: [DONE]\n\n');
  });
  link.listen(0, '127.0.0.1');
  await once(link, 'listening');
  t.after(() => { link.closeAllConnections(); link.close(); });
  const address = link.address();
  assert.ok(address && typeof address !== 'string');
  const url = 'http://127.0.0.1:' + address.port + '/v1';
  await mkdir(amr);
  const login = (signedIn: boolean, linkUrl = url) => writeFile(path.join(amr, 'config.json'), JSON.stringify({
    profiles: { prod: { controlKey: 'fixture-only', runtimeKey: signedIn ? 'fixture-runtime' : undefined, linkUrl, apiUrl: url.slice(0, -3) } },
  }));
  await login(true);
  const handle = await createServer({
    projectsDir: path.join(home, 'projects'), configPath: path.join(home, 'config.json'),
    templatesPath: path.join(home, 'templates.json'), enableWatcher: false,
  });
  t.after(() => handle.close());
  const { project, canvas } = await handle.store.createProject({ name: 'pi' });
  const session = await handle.agentRuntime.createSession(project.id);
  const { url: origin } = await handle.listen(0, '127.0.0.1');
  const base = origin + '/api/projects/' + project.id + '/agent/sessions/' + session.id + '/';
  const post = (route: string, body: object = {}, signal?: AbortSignal, sid = session.id) =>
    fetch(base.replace(session.id, sid) + route, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal,
  });
  const selectModel = async (modelId: string, sid = session.id) => {
    const response = await fetch(base.replace(session.id, sid).slice(0, -1), {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ modelId }),
    });
    assert.equal(response.status, 200);
  };
  const events: AppEvent[] = [];
  t.after(eventBus.subscribe((event) => events.push(event)));
  const next = (type: string, projectId = project.id, timeoutMs = 8000) => new Promise<AppEvent>((resolve, reject) => {
    const timer = setTimeout(() => {
      unsubscribe();
      reject(new Error('Expected ' + type + ', got ' + events.map((e) => e.type).join(', ')));
    }, timeoutMs);
    const unsubscribe = eventBus.subscribe((event) => {
      if (event.projectId !== projectId) return;
      if (event.type !== type && event.type !== 'agent:error') return;
      clearTimeout(timer);
      unsubscribe();
      if (event.type === type) resolve(event);
      else reject(new Error(String(event.payload?.error)));
    });
  });

  await t.test('baseUrl validates Link before any request', async () => {
    for (const bad of ['http://example.org', 'https://user@example.org', url + '?query', url + '#frag']) {
      await login(true, bad);
      await assert.rejects(createVelaModelSource().baseUrl(), { code: 'link_failed' });
    }
    await login(true);
  });

  await t.test('metadata, streaming, tool write, terminal event and history', async () => {
    const source = createVelaModelSource();
    assert.equal(await source.baseUrl(), url);
    const models = await source.listModels();
    assert.equal(models.length, 2);
    assert.ok(models[0].contextWindow! > 32768);
    assert.deepEqual(models[1], {
      id: 'director', name: 'director', contextWindow: 64000, maxTokens: 8000,
      reasoning: true, input: ['text', 'image'], isDefault: true,
    });
    await writeFile(path.join(project.rootDir, 'AGENTS.md'), 'UNTRUSTED_PROJECT_INSTRUCTION');
    const before = await readdir(project.rootDir);
    // The first turn dynamically loads the pi SDK. Keep steady-state event
    // deadlines independent of the cold import on slower Windows runners.
    const done = next('agent:done', project.id, 25_000);
    const response = await post('messages?wait=0', { content: 'create' });
    assert.equal(response.status, 202);
    const receipt = await response.json();
    assert.equal(receipt.sessionId, session.id);
    assert.equal((await done).payload?.messageId, receipt.messageId);
    assert.deepEqual(await readdir(project.rootDir), before);
    assert.ok(!existsSync(path.join(home, '.pi')));
    assert.ok(authorized);
    assert.equal(requests[0].model, 'director');
    assert.equal(requests[0].stream, true);
    assert.ok(requests[0].tools.every((tool) => tool.function.name.startsWith('opentv_')));
    assert.ok(JSON.stringify(requests[0].messages).includes(`${BRAND.displayName} Director Skill`));
    const system = requests[0].messages.filter(message => message.role === 'system');
    assert.match(JSON.stringify(system), /isUserDefault: true/);
    assert.doesNotMatch(JSON.stringify(requests[0].messages), /UNTRUSTED_PROJECT_INSTRUCTION/);
    assert.ok(events.some((e) => e.type === 'agent:thinking'));
    assert.ok(events.some((e) => e.type === 'agent:delta'));
    assert.ok(events.some((e) => e.type === 'agent:tool'));
    assert.ok(events.some((e) => e.type === 'canvas:updated'));
    const saved = await handle.agentRuntime.getSession(project.id, session.id);
    assert.equal(saved?.messages.at(-1)?.modelId, 'opendesign:director');
    assert.equal(saved?.messages.at(-1)?.content, 'starting finished');
    assert.equal(saved?.messages.at(-1)?.toolCalls?.[0].status, 'completed');
    assert.equal((await handle.store.getCanvas(project.id, canvas.id)).nodes.length, 1);
  });

  await t.test('Pi receives one scoped request and enforces the selected target on tool calls', async () => {
    const extra = await handle.agentRuntime.createSession(project.id, { canvasId: canvas.id });
    const send = (content: string, settings = {}) => handle.agentRuntime.sendMessage(project.id, extra.id, {
      content, canvasId: canvas.id, ...settings,
    });
    await send('视频只用 AtlasCloud。保留旁白。');
    const before = await handle.store.getCanvas(project.id, canvas.id);
    const turn = await send('multiple', {
      expectedRevision: before.revision, selectedNodeIds: ['scene'],
      explicitSettings: { executionScope: 'selected' },
    });
    const request = requests.at(-2)!;
    const current = JSON.stringify(request.messages.at(-1));
    assert.match(current, /<recent_history>.*Assistant.*finished/);
    assert.match(current, /<confirmed_decision>.*atlascloud.*旁白/);
    assert.match(current, /<workspace_context>.*scene.*<user_focus>.*scene.*<explicit_settings>.*selected.*<user_query>multiple<\/user_query>/);
    assert.doesNotMatch(JSON.stringify(request.messages.filter(m => m.role === 'system')), /<user_focus>|<confirmed_decision>|旁白。<\/user_query>/);
    assert.ok(request.tools.some(tool => tool.function.name === 'opentv_read_tool_result'));
    assert.deepEqual(turn.messages.at(-1)?.toolCalls?.map(call => call.status), ['error', 'error']);
    assert.equal(turn.messages.filter(m => m.role === 'user').at(-1)?.content, 'multiple');
    assert.equal((await handle.store.getCanvas(project.id, canvas.id)).revision, before.revision);
  });

  await t.test('pi uses the same validated workspace for discovery and generation', async (t) => {
    const profile = await handle.providers.getAgentLinkProfile();
    assert.ok(profile);
    t.mock.method(handle.providers, 'getAgentLinkProfile', async () => ({ ...profile, workspaceId: 'workspace-test' }));
    const before = workspaceRequests.length;
    assert.equal((await post('messages?wait=1', { content: 'blocked' })).status, 409);
    const fresh = await handle.agentRuntime.createSession(project.id);
    assert.equal((await post('messages?wait=1', { content: 'hello' }, undefined, fresh.id)).status, 200);
    assert.deepEqual(workspaceRequests.slice(before), [
      ['/v1/models', 'workspace-test'], ['/v1/chat/completions', 'workspace-test'],
    ]);
  });

  await t.test('OPEND-7211: pi stops if the workspace changes between discovery and generation', async t => {
    const profile = await handle.providers.getAgentLinkProfile();
    assert.ok(profile);
    t.mock.method(handle.providers, 'getAgentLinkProfile', async (usage?: string) => ({
      ...profile, workspaceId: usage === 'dispatch' ? 'other' : 'original',
    }));
    // A pre-bound chat would reject the new workspace before discovery. Use a
    // fresh chat so the dispatch check actually observes the mid-turn switch.
    const fresh = await handle.agentRuntime.createSession(project.id);
    const before = workspaceRequests.length;
    const error = next('agent:error');
    await post('messages?wait=1', { content: 'hello' }, undefined, fresh.id);
    assert.deepEqual(workspaceRequests.slice(before), [['/v1/models', 'original']]);
    assert.equal((await error).payload?.code, 'workspace_unavailable');
  });

  await t.test('a preferred account model overrides the Link default and keeps its prefix locally', async () => {
    const settings = await handle.providers.getUserSettings();
    try {
      await handle.providers.updateUserSettings({ defaultModels: { text: 'opendesign:gpt-4o' } });
      const preferred = await handle.agentRuntime.createSession(project.id, { agentId: 'builtin' });
      const result = await handle.agentRuntime.sendMessage(project.id, preferred.id, { content: 'hello' });
      assert.equal(requests.at(-1)?.model, 'gpt-4o');
      assert.equal(result.modelId, 'opendesign:gpt-4o');
      assert.equal(result.messages.at(-1)?.modelId, result.modelId);
    } finally {
      await handle.providers.updateUserSettings({ defaultModels: settings.defaultModels });
    }
  });

  await t.test('ignore existing pi settings, instructions and extensions', async () => {
    const pi = path.join(home, '.pi', 'agent');
    await mkdir(path.join(pi, 'extensions'), { recursive: true });
    const files = {
      'settings.json': JSON.stringify({ defaultModel: 'wrong', defaultTools: ['bash'] }),
      'AGENTS.md': 'UNTRUSTED_HOME_INSTRUCTION',
      'extensions/test.js': "process.env.OPENTV_PI_EXTENSION_LOADED = '1'; export default function() {}",
    };
    for (const [name, data] of Object.entries(files)) await writeFile(path.join(pi, name), data);
    const before = await readdir(pi, { recursive: true });
    const response = await post('messages?wait=1', { content: 'hello' });
    assert.equal(response.status, 200);
    const request = requests.at(-1)!;
    assert.equal(request.model, 'director');
    assert.ok(request.tools.every((tool) => tool.function.name.startsWith('opentv_')));
    assert.doesNotMatch(JSON.stringify(request.messages), /UNTRUSTED_HOME/);
    assert.equal(process.env.OPENTV_PI_EXTENSION_LOADED, undefined);
    assert.deepEqual(await readdir(pi, { recursive: true }), before);
    for (const [name, data] of Object.entries(files)) assert.equal(await readFile(path.join(pi, name), 'utf8'), data);
    await rm(path.join(home, '.pi'), { recursive: true });
  });

  await t.test('workflow scope precedes approval and only a valid request reaches the executor', async t => {
    const rt = handle.agentRuntime;
    const current = await handle.store.getCanvas(project.id, canvas.id);
    const run = t.mock.method(handle.executor, 'runWorkflow', async () => ({
      canvas: current, job: { id: 'mock-workflow', status: 'completed' },
    }));
    const original = globalThis.setTimeout;
    let expire: (() => void) | undefined;
    t.mock.method(globalThis, 'setTimeout', (callback: () => void, ms: number, ...args: unknown[]) => {
      if (ms === 120_000) expire = callback;
      return original(callback, ms, ...args);
    });
    const rerun = '基于新的剧情，重新运行工作流';
    const selected = '运行选中节点';
    for (const permissionMode of ['auto', 'on-request'] as const) {
      for (const selectedNodeIds of [[], ['scene']]) {
        for (const content of [rerun, '运行全部节点', selected, 'missing scope']) {
          const allowed = content === selected && selectedNodeIds.length > 0;
          const extra = await rt.createSession(project.id, { permissionMode });
          const before = run.mock.callCount();
          let cards = 0;
          const off = eventBus.subscribe(e => {
            if (e.type !== 'agent:confirm' || e.sessionId !== extra.id) return;
            cards++;
            void rt.approveAction(project.id, extra.id, String(e.payload?.requestId), 'approve');
          });
          const result = await rt.sendMessage(project.id, extra.id, { content, selectedNodeIds });
          off();
          assert.equal(cards, Number(allowed && permissionMode === 'on-request'));
          assert.equal(run.mock.callCount() - before, Number(allowed));
          const last = result.messages.at(-1)!;
          if (content === 'missing scope') {
            assert.match(last.toolCalls?.[0].error ?? '', /nodeIds/);
            assert.equal(last.content, 'finished');
          }
          assert.equal(last.actionBlockReason, allowed || content === 'missing scope' ? undefined : content === selected ? 'selection' : 'scope');
          assert.ok(!last.approvalDeclined);
        }
      }
      for (const mistake of [{}, { all: true }, { all: true, nodeIds: ['scene'] }]) {
        const extra = await rt.createSession(project.id, { permissionMode });
        const before = run.mock.callCount();
        const cards: unknown[] = [];
        const off = eventBus.subscribe(e => {
          if (e.type !== 'agent:confirm' || e.sessionId !== extra.id) return;
          cards.push(e.payload?.detail);
          void rt.approveAction(project.id, extra.id, String(e.payload?.requestId), 'approve');
        });
        workflowMistake = mistake;
        try {
          const result = await rt.sendMessage(project.id, extra.id, {
            content: selected, selectedNodeIds: ['scene'], explicitSettings: { executionScope: 'selected' },
          });
          const last = result.messages.at(-1)!;
          assert.deepEqual(last.toolCalls?.map(call => call.status), ['error', 'completed']);
          assert.match(last.toolCalls?.[0].error ?? '', /nodeIds.*scene/);
          assert.equal(last.content, 'finished');
          assert.equal(last.actionBlockReason, undefined);
          assert.deepEqual(cards, permissionMode === 'auto' ? [] : ['{"nodeIds":["scene"]}']);
          assert.equal(run.mock.callCount() - before, 1);
          assert.deepEqual(run.mock.calls[before].arguments[2]?.nodeIds, ['scene']);
        } finally {
          off();
          workflowMistake = undefined;
        }
      }
      for (const decision of permissionMode === 'auto' ? ['approve'] as const : ['approve', 'deny', 'expired'] as const) {
        const extra = await rt.createSession(project.id, { permissionMode });
        const before = run.mock.callCount();
        const offset = events.length;
        const confirmation = permissionMode === 'on-request' && next('agent:confirm');
        const pendingTurn = rt.sendMessage(project.id, extra.id, {
          content: rerun, explicitSettings: { executionScope: 'all' }, selectedNodeIds: ['scene'],
        });
        if (confirmation) {
          const id = String((await confirmation).payload?.requestId);
          assert.equal(run.mock.callCount(), before);
          assert.ok((await rt.getSession(project.id, extra.id))?.approvals?.[0].expiresAt);
          if (decision === 'expired') expire!();
          else await rt.approveAction(project.id, extra.id, id, decision);
          assert.equal(await rt.approveAction(project.id, extra.id, id, 'approve'), null);
        }
        const last = (await pendingTurn).messages.at(-1)!;
        assert.equal(events.slice(offset).filter(e => e.type === 'agent:confirm').length, Number(!!confirmation));
        assert.equal(run.mock.callCount() - before, Number(decision === 'approve'));
        assert.equal(last.actionBlockReason, decision === 'deny' ? 'chargeDenied' : decision === 'expired' ? 'expired' : undefined);
        assert.equal(Boolean(last.approvalDeclined), decision === 'deny');
        if (decision === 'expired') assert.match(last.toolCalls?.[0].error ?? '', /timed out after 2 minutes/);
      }
    }
  });

  await t.test('declined confirmation is single use', async () => {
    const confirmation = next('agent:confirm');
    const done = next('agent:done');
    await post('messages?wait=0', { content: 'delete', modelId: 'opendesign:gpt-4o' });
    const requestId = (await confirmation).payload?.requestId;
    assert.equal(requests.at(-1)?.model, 'gpt-4o');
    assert.match(JSON.stringify(requests.at(-1)?.messages), /starting finished/);
    assert.equal((await post('confirm', { requestId, approved: false })).status, 200);
    assert.equal((await post('confirm', { requestId, approved: true })).status, 404);
    await done;
    const last = (await handle.agentRuntime.getSession(project.id, session.id))?.messages.at(-1);
    assert.ok(last?.approvalDeclined);
    assert.match(last.content, /did not run/);
    assert.equal((await handle.store.getCanvas(project.id, canvas.id)).nodes.length, 1);
  });

  await t.test('OPEND-7192 denial ends the tool batch before a subsequent write', async () => {
    const before = requests.length;
    const confirmation = next('agent:confirm');
    const turn = post('messages?wait=1', { content: 'deny then write' });
    await post('confirm', { requestId: (await confirmation).payload?.requestId, approved: false });
    assert.ok((await (await turn).json()).session.messages.at(-1).approvalDeclined);
    assert.equal(requests.length, before + 1);
    assert.equal((await handle.store.getCanvas(project.id, canvas.id)).nodes.length, 1);
  });

  await t.test('timeout denies and an explicit approval executes once with an account model', async (t) => {
    const original = globalThis.setTimeout;
    let expire: (() => void) | undefined;
    const timer = t.mock.method(globalThis, 'setTimeout', (callback: () => void, ms: number, ...args: unknown[]) => {
      if (ms === 120_000) expire = callback;
      return original(callback, ms, ...args);
    });
    const confirmation = next('agent:confirm');
    const done = next('agent:done');
    await selectModel('opendesign:gpt-4o');
    await post('messages?wait=0', { content: 'delete', modelId: 'opendesign:gpt-4o' });
    const requestId = (await confirmation).payload?.requestId;
    assert.equal(requests.at(-1)?.model, 'gpt-4o');
    assert.ok(expire);
    expire();
    timer.mock.restore();
    await done;
    assert.equal((await post('confirm', { requestId, approved: true })).status, 404);
    assert.equal((await handle.store.getCanvas(project.id, canvas.id)).nodes.length, 1);
    const confirmAgain = next('agent:confirm');
    const approved = next('agent:done');
    await post('messages?wait=0', { content: 'delete' });
    const secondId = (await confirmAgain).payload?.requestId;
    assert.notEqual(requestId, secondId);
    assert.equal((await post('confirm', { requestId: secondId, approved: true })).status, 200);
    await approved;
    assert.equal((await handle.store.getCanvas(project.id, canvas.id)).nodes.length, 0);
  });

  await t.test('explicit delete is reversible and a single session grant covers later deletes', async () => {
    const scoped = await handle.agentRuntime.createSession(project.id, { canvasId: canvas.id });
    const url = base.replace(session.id, scoped.id);
    const send = (route: string, body: object = {}) => fetch(url + route, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    const add = async () => handle.store.addNode(project.id, canvas.id, { id: 'scene', type: 'text', data: { label: 'Scene' } });
    const exists = async () => (await handle.store.getCanvas(project.id, canvas.id)).nodes.some(n => n.id === 'scene');
    await add();
    const offset = events.length;
    const sync = await send('messages?wait=1', { content: '删掉这个节点', selectedNodeIds: ['scene'] });
    assert.equal(sync.status, 200);
    const deleted = (await sync.json()).session;
    assert.equal(deleted.canUndoDeletion, true);
    assert.equal(await exists(), false);
    const [first, second] = await Promise.all([send('undo-deletion'), send('undo-deletion')]);
    assert.deepEqual([first.status, second.status].sort(), [200, 409]);
    const restored = (await (first.ok ? first : second).json()).session;
    assert.ok(restored.updatedAt > deleted.updatedAt);
    assert.equal(restored.canUndoDeletion, false);
    assert.equal(await exists(), true);
    const confirm = next('agent:confirm');
    const pending = send('messages?wait=1', { content: 'delete' });
    const approvalId = (await confirm).payload?.requestId;
    assert.equal((await send('approve', { approvalId, decision: 'session' })).status, 200);
    assert.equal((await pending).status, 200);
    assert.equal(await exists(), false);
    await add();
    assert.equal((await send('messages?wait=1', { content: 'delete' })).status, 200);
    assert.equal(await exists(), false);
    assert.equal(events.slice(offset).filter(e => e.type === 'agent:confirm').length, 1);
    const other = next('agent:confirm');
    const isolated = post('messages?wait=1', { content: 'delete' });
    const { payload } = await other;
    await post('confirm', { requestId: payload?.requestId, approved: false });
    assert.equal((await isolated).status, 200);
  });

  await t.test('an import rejection is a client error and slash commands continue normally', async () => {
    for (const route of ['messages?wait=1', 'messages?async=1', 'turn']) {
      const response = await post(route, { content: 'import "' + path.join(home, '.pi', 'notes.md') + '"' });
      assert.equal(response.status, 400);
      const body = await response.json();
      assert.equal(body.code, 'invalid_agent_import');
      assert.doesNotMatch(JSON.stringify(body), /notes.md/);
    }
    assert.equal((await post('messages?wait=1', { content: '用 /imagine 风格生成分镜' })).status, 200);
  });

  await t.test('direct Sculta and preset builds wait for approval in auto mode', async t => {
    const { OPENTV_MCP_TOOL_MAP } = await import('../server/mcp/tools.ts');
    for (const [content, name] of [['direct build', 'opentv_build_3d_sculta'], ['scene preset', 'opentv_stage_update']]) {
      const handler = t.mock.method(OPENTV_MCP_TOOL_MAP.get(name)!, 'handler', async () => ({}));
      const confirm = next('agent:confirm');
      const turn = post('messages?wait=1', { content, mode: 'auto' });
      const { payload } = await confirm;
      assert.equal(payload?.toolName, name);
      await post('confirm', { requestId: payload?.requestId, approved: false });
      assert.equal((await turn).status, 200);
      assert.equal(handler.mock.callCount(), 0);
    }
  });

  await t.test('script approvals do not hold the write queue and denial stops inference', async () => {
    const { serializeWrite } = await import('../server/agents/pi-tools.ts');
    const scripts = path.join(project.rootDir, 'assets', 'scripts');
    const one = path.join(scripts, 'one.md');
    await mkdir(scripts, { recursive: true });
    assert.equal((await post('messages?wait=1', { content: 'script' })).status, 200);
    assert.equal(await readFile(one, 'utf8'), 'replacement');
    await writeFile(one, 'original');
    const before = requests.length;
    const confirm = next('agent:confirm');
    const turn = post('messages?wait=1', { content: 'script' });
    const { payload } = await confirm;
    assert.equal(payload?.toolName, 'opentv_write_canvas_file');
    assert.equal(payload?.detail, 'assets/scripts/one.md');
    await serializeWrite(project.id, async () => ({ content: [] }));
    await post('confirm', { requestId: payload?.requestId, approved: false });
    const result = (await (await turn).json()).session;
    assert.equal(requests.length, before + 1);
    assert.equal(result.messages.at(-1).approvalDeclined, true);
    assert.equal(await readFile(one, 'utf8'), 'original');
  });

  await t.test('two overwrite calls in one step need separate decisions in order', async () => {
    const scripts = path.join(project.rootDir, 'assets', 'scripts');
    await writeFile(path.join(scripts, 'two.md'), 'original');
    const first = next('agent:confirm');
    const turn = post('messages?wait=1', { content: 'two scripts' });
    const a = (await first).payload;
    assert.equal(a?.detail, 'assets/scripts/one.md');
    const second = next('agent:confirm');
    await post('confirm', { requestId: a?.requestId, approved: true });
    const b = (await second).payload;
    assert.notEqual(a?.requestId, b?.requestId);
    assert.equal(b?.detail, 'assets/scripts/two.md');
    await post('confirm', { requestId: b?.requestId, approved: false });
    assert.equal((await turn).status, 200);
    assert.equal(await readFile(path.join(scripts, 'one.md'), 'utf8'), 'replacement');
    assert.equal(await readFile(path.join(scripts, 'two.md'), 'utf8'), 'original');
  });

  await t.test('empty signed-in catalog and broken streams fail cleanly and the following turn works', async () => {
    for (const content of ['empty catalog', 'stream disconnect']) {
      emptyCatalog = content === 'empty catalog';
      const before = requests.length;
      const error = next('agent:error');
      await post('messages?wait=0', { content, modelId: 'opendesign:director' });
      assert.equal((await error).payload?.code, 'model_unavailable');
      assert.equal(requests.length, before + (emptyCatalog ? 0 : 1));
      emptyCatalog = false;
      assert.equal((await post('messages?wait=1', { content: 'recovered' })).status, 200);
    }
  });

  await t.test('several calls in the same assistant step are persisted in order', async () => {
    const response = await post('messages?wait=1', { content: 'multiple' });
    assert.equal(response.status, 200);
    const last = (await response.json()).session.messages.at(-1);
    assert.deepEqual(last.toolCalls.map((call: { status: string }) => call.status), ['completed', 'completed']);
    assert.deepEqual((await handle.store.getCanvas(project.id, canvas.id)).nodes.map((n) => n.id), ['one', 'two']);
  });

  await t.test('plan hides writes and canvas-only hides execution tools', async () => {
    for (const mode of ['plan', 'canvas-only']) {
      const offset = events.length;
      const response = await post('messages?wait=1', { content: 'blocked', mode });
      assert.equal(events.slice(offset).some((event) => event.type === 'agent:confirm'), false);
      assert.equal((await response.clone().json()).session.messages.at(-1).toolCalls[0].status, 'error');
      assert.equal(response.status, 200);
      const names = requests.at(-1)!.tools.map((tool) => tool.function.name);
      assert.ok(names.includes('opentv_get_node'));
      assert.equal(names.includes('opentv_add_node'), mode === 'canvas-only');
      for (const tool of ['run_node', 'run_workflow', 'cancel_job', 'stitch_video', 'export_project',
        'build_3d_sculta', 'render_3d_views', 'extract_entities']) {
        assert.ok(!names.includes('opentv_' + tool));
      }
    }
  });

  await t.test('canvas-only rejects indirect scene builds before requesting confirmation', async (t) => {
    const offset = events.length;
    // Deny any unexpected request immediately so regressions fail without a two-minute wait.
    t.after(eventBus.subscribe((event) => {
      if (event.type === 'agent:confirm') {
        handle.agentRuntime.approveAction(project.id, session.id, String(event.payload?.requestId), 'deny');
      }
    }));
    const response = await post('messages?wait=1', { content: 'scene preset', mode: 'canvas-only' });
    assert.equal(response.status, 200);
    const call = (await response.json()).session.messages.at(-1).toolCalls[0];
    assert.equal(call.name, 'opentv_stage_update');
    assert.equal(call.status, 'error');
    assert.ok(requests.at(-1)!.tools.some((tool) => tool.function.name === 'opentv_stage_update'));
    assert.ok(!events.slice(offset).some((event) => event.type === 'agent:confirm'));
  });

  await t.test('tool summary only contains the text part of an image preview', async (t) => {
    const { OPENTV_MCP_TOOL_MAP } = await import('../server/mcp/tools.ts');
    const { relativePath } = await handle.store.saveAssetBuffer(project.id, {
      filename: 'preview.png',
      buffer: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64'),
    });
    const data = { previewAsset: { relativePath } };
    t.mock.method(OPENTV_MCP_TOOL_MAP.get('opentv_get_node')!, 'handler', async () => data);
    const response = await post('messages?wait=1', { content: 'show preview', modelId: 'opendesign:director' });
    assert.equal(response.status, 200);
    const call = (await response.json()).session.messages.at(-1).toolCalls[0];
    assert.equal(call.status, 'completed');
    assert.match(JSON.stringify(requests.at(-1)!.messages), /data:image\/png;base64,/);
    assert.equal(call.resultSummary, JSON.stringify(data));
  });

  await t.test('202 outlives the POST signal, abort cancels pending approval only in its project', async () => {
    const { project: other } = await handle.store.createProject({ name: 'other' });
    await handle.agentRuntime.createSession(other.id, { id: session.id });
    const otherBase = base.replace(project.id, other.id);
    const otherPost = (route: string, body: object) => fetch(otherBase + route, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    const controller = new AbortController();
    const first = next('agent:confirm');
    const accepted = await handle.app.request(base + 'messages?wait=0', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: 'delete', mode: 'auto' }), signal: controller.signal,
    });
    assert.equal(accepted.status, 202);
    controller.abort();
    const requestId = (await first).payload?.requestId;
    const second = next('agent:confirm', other.id);
    await otherPost('messages?wait=0', { content: 'delete' });
    const otherId = (await second).payload?.requestId;
    assert.equal((await otherPost('confirm', { requestId, approved: true })).status, 404);
    assert.equal((await post('confirm', { requestId: otherId, approved: true })).status, 404);
    const cancelled = next('agent:error');
    assert.equal((await post('abort')).status, 200);
    assert.equal((await cancelled).payload?.code, 'aborted');
    assert.equal((await post('confirm', { requestId, approved: true })).status, 404);
    const done = next('agent:done', other.id);
    assert.equal((await otherPost('confirm', { requestId: otherId, approved: false })).status, 200);
    await done;
  });

  await t.test('deleting a session drains pending confirmation and final writes', async () => {
    const extra = await handle.agentRuntime.createSession(project.id);
    const sessionUrl = base.replace(session.id, extra.id).slice(0, -1);
    const confirmation = next('agent:confirm');
    const turn = await handle.agentRuntime.startMessage(project.id, extra.id, { content: 'delete' });
    const rejected = assert.rejects(turn.completion);
    const requestId = (await confirmation).payload?.requestId;
    const response = await fetch(sessionUrl, { method: 'DELETE' });
    assert.deepEqual(await response.json(), { ok: true });
    await rejected;
    assert.equal(await handle.agentRuntime.approveAction(project.id, extra.id, String(requestId), 'approve'), null);
    assert.equal(await handle.agentRuntime.getSession(project.id, extra.id), null);
  });

  for (const disconnect of [false, true]) {
    await t.test(disconnect ? 'disconnect' : 'abort and busy turn', async () => {
      pending = Promise.withResolvers<void>();
      const controller = new AbortController();
      const error = next('agent:error');
      const request = post(disconnect ? 'messages?wait=1' : 'messages?wait=0', { content: 'hang' }, controller.signal);
      await pending.promise;
      if (disconnect) {
        controller.abort();
        await assert.rejects(request, { name: 'AbortError' });
      } else {
        assert.equal((await post('messages?wait=0', { content: 'busy' })).status, 409);
        assert.equal((await post('abort')).status, 200);
      }
      assert.equal((await error).payload?.code, 'aborted');
      if (!disconnect) assert.equal((await request).status, 202);
    });
  }

  await t.test('402 allows only OpenDesign recharge destinations and never retries', async () => {
    for (const [value, valid] of [
      ['https://go.open-design.ai/recharge', true], ['https://open-design.ai/', true],
      ['https://billing.open-design.ai:8443/recharge', false], ['https://go.open-design.ai/', true],
      ['https://example.org/recharge', false], ['https://open-design.ai.evil.com/', false],
      ['https://user@open-design.ai/', false], ['http://go.open-design.ai/', false], ['invalid', false],
    ] as const) {
      recharge = value;
      const before = requests.length;
      const error = next('agent:error');
      await post('messages?wait=0', { content: 'pay' });
      const payload = (await error).payload;
      assert.equal(payload?.code, 'insufficient_balance');
      assert.deepEqual(payload?.details, { resetAt: 1800000000, rechargeUrl: valid ? value : undefined });
      assert.doesNotMatch(JSON.stringify(payload), /private response/);
      assert.equal(requests.length, before + 1);
    }
  });

  await t.test('sync billing errors retain the account recovery contract', async () => {
    recharge = 'https://billing.open-design.ai/plans';
    const response = await post('messages?wait=1', { content: 'pay' });
    assert.equal(response.status, 402);
    const body = await response.json();
    assert.deepEqual(body.billing, {
      code: 'insufficient_balance', rechargeUrl: recharge, resetAt: new Date(1800000000000).toISOString(),
    });
    assert.doesNotMatch(JSON.stringify(body), /private response/);
  });

  await t.test('missing runtime credential', async () => {
    await login(false);
    assert.equal((await post('messages?wait=0', { content: 'blocked' })).status, 409);
    const fresh = await handle.agentRuntime.createSession(project.id);
    const error = next('agent:error');
    await post('messages?wait=0', { content: 'offline' }, undefined, fresh.id);
    assert.equal((await error).payload?.code, 'not_signed_in');
    assert.equal((await handle.agentRuntime.getSession(project.id, fresh.id))?.errorCode, 'AUTH_ERROR');
  });

  await t.test('AtlasCloud and compatible BYOK keep keys and model IDs bound to their own endpoints', async (t) => {
    async function provider(kind: 'atlascloud' | 'openai-compatible', ids: string[], id: string = kind, keyless = false) {
      const routes: string[] = [];
      const models: string[] = [];
      const apiKey = keyless ? undefined : 'fixture-' + id;
      let matches = true;
      const server = httpServer(async (req, res) => {
        matches &&= req.headers.authorization === (apiKey ? 'Bearer ' + apiKey : undefined);
        routes.push(req.url!);
        if (req.url === (kind === 'atlascloud' ? '/api/v1/models' : '/v1/models')) {
          res.setHeader('Content-Type', 'application/json');
          const data = ids.map((id) => ({ id, model: id, type: 'text' }));
          return res.end(JSON.stringify({ data }));
        }
        if (req.url !== '/v1/chat/completions') return res.writeHead(404).end();
        let raw = '';
        for await (const chunk of req) raw += chunk;
        const { model } = JSON.parse(raw);
        models.push(model);
        if (model === 'no-credit') return res.writeHead(402).end('private response');
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        const choices = [{ index: 0, delta: { role: 'assistant', content: kind }, finish_reason: 'stop' }];
        res.end('data: ' + JSON.stringify({ id: 'chat', model, choices }) + '\n\ndata: [DONE]\n\n');
      });
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      t.after(() => { server.closeAllConnections(); server.close(); });
      const address = server.address();
      assert.ok(address && typeof address !== 'string');
      const baseUrl = 'http://127.0.0.1:' + address.port + (kind === 'atlascloud' ? '/' : '/v1/');
      await handle.providers.upsertProvider({
        id, name: id, enabled: true, kind, apiKey, baseUrl, defaultTextModel: ids[0],
      });
      return { routes, models, authorized: () => matches };
    }

    const send = async (modelId: string, expected: string) => {
      const fresh = await handle.agentRuntime.createSession(project.id, { modelId: modelId || 'default' });
      const response = await post('messages?wait=1', { content: 'hello', modelId }, undefined, fresh.id);
      assert.equal(response.status, 200);
      assert.equal((await response.json()).session.messages.at(-1).content, expected);
      return fresh.id;
    };
    const atlas = await provider('atlascloud', ['atlas-text']);
    await send('', 'atlascloud');
    assert.deepEqual(atlas.routes, ['/api/v1/models', '/v1/chat/completions']);
    const compat = await provider('openai-compatible', ['byok', 'fal:test', 'opendesign:private']);
    await send('byok', 'openai-compatible');
    await login(true);
    await send('opendesign:gpt-4o', 'finished');
    await send('atlas-text', 'atlascloud');
    await send('fal:test', 'openai-compatible');
    await send(agentProviderModelId('openai-compatible', 'opendesign:private'), 'openai-compatible');
    assert.deepEqual(compat.models, ['byok', 'fal:test', 'opendesign:private']);
    assert.equal(compat.routes.filter((route) => route === '/v1/models').length, 4);
    assert.deepEqual(atlas.models, ['atlas-text', 'atlas-text']);
    assert.ok(authorized && compat.authorized() && atlas.authorized());
    await t.test('OPEND-7132: reselecting a disabled text provider starts a separate conversation', async t => {
      const custom = await provider('openai-compatible', ['private-text'], 'studio');
      const runtime = handle.agentRuntime;
      const modelId = 'private-text';
      const chat = await runtime.createSession(project.id, { modelId });
      const turn = (content: string) => runtime.sendMessage(project.id, chat.id, { content, modelId });
      process.env.OPENTV_PI_AGENT = '0';
      t.after(() => { delete process.env.OPENTV_PI_AGENT; });
      const first = await turn('first private turn');
      assert.deepEqual(custom.models, [modelId]);
      await handle.providers.upsertProvider({ id: 'studio', enabled: false });
      const beforeAtlas = atlas.models.length;
      const beforeLink = requests.length;
      // Sessions saved by older versions contain only the bare model ID.
      await runtime.updateSession(project.id, chat.id, { modelId });
      for (const engine of ['0', '1']) {
        process.env.OPENTV_PI_AGENT = engine;
        await assert.rejects(turn('second private turn'), /Select the new model/);
        assert.equal(atlas.models.length, beforeAtlas);
        assert.equal(requests.length, beforeLink);
      }
      await runtime.compactSession(project.id, chat.id);
      assert.equal(first.modelId, agentProviderModelId('studio', modelId));
      await runtime.updateSession(project.id, chat.id, { modelId: first.modelId });
      process.env.OPENTV_PI_AGENT = '0';
      await assert.rejects(runtime.sendMessage(project.id, chat.id, { content: 'retry' }), /Select the new model/);
      assert.equal(atlas.models.length, beforeAtlas);
      assert.equal(requests.length, beforeLink);
      const replacement = agentProviderModelId('atlascloud', 'atlas-text');
      await assert.rejects(runtime.updateSession(project.id, chat.id, { modelId: replacement }), /Select the new model/);
      const target = await (await fetch(origin + '/api/providers/atlascloud/text-target')).json();
      const blank = await runtime.createSession(project.id, { modelId: replacement, textOnlyTarget: target.target.id });
      const resumed = await runtime.sendMessage(project.id, blank.id, { content: 'continue' });
      assert.equal(resumed.messages.at(-1)?.content, 'atlascloud');
      assert.ok(!resumed.messages.some(m => m.content === 'first private turn'));
      assert.equal(atlas.models.length, beforeAtlas + 1);
      assert.equal(atlas.models.at(-1), 'atlas-text');
    });
    const local = await provider('openai-compatible', ['gpt-4o', 'no-credit'], 'local:one', true);
    const other = await provider('openai-compatible', ['gpt-4o'], 'other');
    const localModel = agentProviderModelId('local:one', 'gpt-4o');
    const localId = await send(localModel, 'openai-compatible');
    assert.equal((await handle.agentRuntime.getSession(project.id, localId))?.modelId, localModel);
    await post('messages?wait=1', { content: 'continue' }, undefined, localId);
    await t.test('a provider PATCH in progress rejects stale messages before queuing them', async t => {
      const runtime = handle.agentRuntime;
      const save = runtime.saveSession.bind(runtime);
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      t.mock.method(runtime, 'saveSession', async (value: Parameters<typeof save>[0]) => {
        entered.resolve();
        await release.promise;
        return save(value);
      });
      const patch = selectModel(agentProviderModelId('local:one', 'no-credit'), localId);
      try {
        await entered.promise;
        for (const route of ['messages', 'turn']) {
          assert.equal((await post(route, { content: 'stale', modelId: localModel }, undefined, localId)).status, 409);
        }
      } finally {
        release.resolve();
        await patch;
      }
      await selectModel(localModel, localId);
    });
    await t.test('messages require a selection before handing history to another provider', async () => {
      const modelId = agentProviderModelId('other', 'gpt-4o');
      for (const route of ['messages', 'messages?wait=1', 'messages?wait=0', 'messages?async=1']) {
        for (const body of [
          { content: 'do not send', modelId },
          { content: 'do not send @model:' + modelId },
          { content: 'do not send', mentions: [{ kind: 'model', value: modelId, modality: 'text' }] },
        ]) {
          const response = await post(route, body, undefined, localId);
          assert.equal(response.status, 409);
          assert.equal((await response.json()).code, 'session_provider_mismatch');
        }
      }
      await assert.rejects(handle.agentRuntime.sendMessage(project.id, localId, { content: 'blocked', modelId }),
        /Select the new model/);
      await assert.rejects(handle.agentRuntime.startMessage(project.id, localId, { content: '@model:' + modelId }),
        /Select the new model/);
      assert.deepEqual(other.models, []);
      assert.equal((await handle.agentRuntime.getSession(project.id, localId))?.modelId, localModel);
      await assert.rejects(handle.agentRuntime.updateSession(project.id, localId, { modelId }), /Select the new model/);
      await send(modelId, 'openai-compatible');
    });
    await send('opendesign:gpt-4o', 'finished');
    for (const modelId of ['gpt-4o', agentProviderModelId('missing', 'gpt-4o'), agentProviderModelId('local:one', 'no-credit')]) {
      const fresh = await handle.agentRuntime.createSession(project.id, { modelId });
      const error = next('agent:error');
      await post('messages?wait=0', { content: 'hello', modelId }, undefined, fresh.id);
      const payload = (await error).payload;
      assert.equal(payload?.code, 'model_unavailable');
      assert.doesNotMatch(JSON.stringify(payload), /recharge|private response|insufficient_balance/);
    }
    assert.deepEqual(local.models, ['gpt-4o', 'gpt-4o', 'no-credit']);
    assert.deepEqual(other.models, ['gpt-4o']);
    assert.ok(local.authorized() && other.authorized());
    await t.test('native turns reject a bare ID offered by two enabled providers', async t => {
      process.env.OPENTV_PI_AGENT = '0';
      t.after(() => { delete process.env.OPENTV_PI_AGENT; });
      await selectModel('gpt-4o');
      const before = [local.models.length, other.models.length, requests.length];
      await assert.rejects(handle.agentRuntime.sendMessage(project.id, session.id, { content: 'private history' }),
        { code: 'model_unavailable' });
      assert.deepEqual([local.models.length, other.models.length, requests.length], before);
    });
    await t.test('native BYOK pins keep opendesign-prefixed local IDs on the selected provider', async t => {
      process.env.OPENTV_PI_AGENT = '0';
      t.after(() => { delete process.env.OPENTV_PI_AGENT; });
      const before = requests.length;
      const chat = await send(agentProviderModelId('openai-compatible', 'opendesign:private'), 'openai-compatible');
      assert.equal(compat.models.at(-1), 'opendesign:private');
      await selectModel(agentProviderModelId('openai-compatible', 'opendesign:gpt-4o'), chat);
      await assert.rejects(handle.agentRuntime.sendMessage(project.id, chat, { content: 'private history' }),
        { code: 'model_unavailable' });
      assert.equal(requests.length, before);
    });
    await handle.providers.upsertProvider({ id: 'local:one', enabled: false });
    await t.test('compaction stays local when only another provider offers the pinned model', async () => {
      await selectModel(localModel, localId);
      const before = other.models.length;
      const compacted = await handle.agentRuntime.compactSession(project.id, localId);
      assert.equal(compacted?.modelId, localModel);
      assert.match(compacted?.compactedSummary ?? '', /hello/);
      assert.equal(other.models.length, before);
    });
    await handle.providers.upsertProvider({ id: 'other', enabled: false });
    await t.test('Pi rejects a stale bare ID even when the account offers the same name', async () => {
      await selectModel('gpt-4o');
      const before = workspaceRequests.length;
      await assert.rejects(handle.agentRuntime.sendMessage(project.id, session.id, { content: 'private history' }),
        { code: 'model_unavailable' });
      assert.equal(workspaceRequests.length, before);
    });
    await selectModel('opendesign:director');
    const { selectAgentModel } = await import('../server/agents/pi-models.ts');
    const original = handle.providers.listModels.bind(handle.providers);
    const offline = t.mock.method(handle.providers, 'listModels', async (opts: { providerId?: string }) => {
      if (opts.providerId === 'atlascloud') throw Error('offline');
      return original(opts);
    });
    const select = (model: string) => selectAgentModel(handle.providers, model, new AbortController().signal);
    assert.equal((await select('byok')).source.providerId, 'openai-compatible');
    await assert.rejects(select('director'), { code: 'model_unavailable' });
    assert.equal((await select('opendesign:director')).source.id, 'opentv-vela');
    await assert.rejects(select(agentProviderModelId('atlascloud', 'atlas-text')), { code: 'model_unavailable' });
    offline.mock.restore();
    const controller = new AbortController();
    t.mock.method(handle.providers, 'listModels', async () => {
      controller.abort();
      throw Error('cancelled');
    });
    await assert.rejects(selectAgentModel(handle.providers, 'director', controller.signal), { name: 'AbortError' });
    const beforeChange = (await handle.providers.listProviders()).find((p) => p.id === 'atlascloud')!;
    await handle.providers.upsertProvider({ id: 'atlascloud', baseUrl: url, apiKey: 'fixture-atlascloud' });
    assert.ok(!(await handle.providers.getAgentProviderApiKey(beforeChange)));
    await handle.providers.upsertProvider({ id: 'atlascloud', enabled: false });
    await handle.providers.upsertProvider({ id: 'openai-compatible', enabled: false });
  });

  await t.test('history starts with a user and preserves tool-only replies', async () => {
    const extra = await handle.agentRuntime.createSession(project.id, { modelId: 'opendesign:director' });
    await writeFile(path.join(project.rootDir, 'agent', 'sessions', extra.id + '.json'), JSON.stringify({
      ...extra, messages: [
        { role: 'assistant', content: 'discard this' },
        { role: 'user', content: 'old user', createdAt: 'invalid' },
        { role: 'assistant', content: '', toolCalls: [{ name: 'opentv_get_canvas' }] },
      ],
    }));
    await handle.agentRuntime.sendMessage(project.id, extra.id, { content: 'new user' });
    const messages = requests.at(-1)!.messages.filter((m) => m.role !== 'system');
    assert.deepEqual(messages.map((m) => m.role), ['user', 'assistant', 'user']);
    assert.match(JSON.stringify(messages[1]), /Tool calls only/);
  });

  await t.test('host graph, explicit generation, unrequested paid call and named local file', async (t) => {
    const { OPENTV_MCP_TOOL_MAP } = await import('../server/mcp/tools.ts');
    const run = t.mock.method(OPENTV_MCP_TOOL_MAP.get('opentv_run_node')!, 'handler', async () => ({ ok: true }));
    const offset = events.length;
    const created = await post('messages?wait=1', { content: 'host graph', mode: 'auto', modelId: 'opendesign:director' });
    assert.equal(created.status, 200);
    const host = (await handle.store.getCanvas(project.id, canvas.id)).nodes.find(n => n.data.label === 'Host');
    assert.ok(host?.data.model);
    assert.equal(host.data.providerId, 'opendesign-account');
    assert.match(host.data.model, /^opendesign:/);
    hostId = host.id;
    const explicit = await post('messages?wait=1', { content: '生成 Host' }, AbortSignal.timeout(8000));
    assert.equal(explicit.status, 200);
    assert.equal(events.slice(offset).filter(e => e.type === 'agent:confirm').length, 0);
    assert.equal(run.mock.callCount(), 1);
    const confirmation = next('agent:confirm');
    const done = next('agent:done');
    assert.equal((await post('messages?async=1', { content: 'propose' })).status, 202);
    const requestId = (await confirmation).payload?.requestId;
    assert.equal((await post('confirm', { requestId, approved: false })).status, 200);
    await done;
    assert.equal(run.mock.callCount(), 1);

    const local = path.join(home, 'story one.txt');
    await writeFile(local, 'first take');
    const imported = await post('messages?wait=1', { content: '导入 "' + local + '"' });
    assert.equal(imported.status, 200);
    const ref = (await imported.json()).session.messages.findLast((msg: { role: string }) => msg.role === 'user').content.split('"')[1];
    assert.match(ref, /^assets\//);
    assert.equal(await readFile(path.join(project.rootDir, ref), 'utf8'), 'first take');
    assert.ok(!JSON.stringify(requests.at(-1)?.messages).includes(local));
  });

  await t.test('legacy flag and no pi disk state', async () => {
    process.env.OPENTV_PI_AGENT = '0';
    const generate = t.mock.method(handle.agentRuntime.providers, 'generateText', async () => ({
      content: 'legacy', toolCalls: [],
    }));
    const response = await post('messages?wait=1', { content: 'legacy' });
    assert.equal((await response.json()).session.messages.at(-1).content, 'legacy');
    delete process.env.OPENTV_PI_AGENT;
    assert.equal(generate.mock.callCount(), 1);
    assert.equal(existsSync(path.join(home, '.pi')), false);
    assert.equal(existsSync(path.join(project.rootDir, '.pi')), false);
  });

  await t.test('server shutdown aborts active turns and dismisses pending confirmations', async () => {
    const confirmation = next('agent:confirm');
    const rejected = next('agent:error');
    await post('messages?wait=0', { content: 'delete', modelId: 'opendesign:director', mode: 'auto' });
    const requestId = (await confirmation).payload?.requestId;
    await handle.close();
    assert.equal((await rejected).payload?.code, 'aborted');
    assert.equal(await handle.agentRuntime.approveAction(project.id, session.id, String(requestId), 'approve'), null);
  });
});
