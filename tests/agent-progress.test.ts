import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { AgentRuntime } from '../server/agents/runtime.ts';
import { TurnProgress } from '../server/agents/turn-progress.ts';
import { ProjectStore } from '../server/projects/store.ts';
import type { ChatMessage, ChatToolCall } from '../server/providers/atlascloud.ts';
import { loadLocalEnvOnce, ProviderService, type TextGenerationRequest } from '../server/providers/store.ts';

// Exercise the fallback loop directly. Pi is covered with a loopback provider in pi-embedded.
process.env.OPENTV_PI_AGENT = '0';

function approveSimulatedActions(runtime: AgentRuntime, projectId: string, sessionId: string) {
  runtime.subscribeSession(projectId, sessionId, current => {
    for (const approval of current.approvals ?? []) {
      void runtime.approveAction(projectId, sessionId, approval.id, 'approve');
    }
  });
}

function call(id: string, name: string, args = '{}'): ChatToolCall {
  return { id, type: 'function', function: { name, arguments: args } };
}

test('native requests keep complete tool groups, expose errors and retrieve long results without re-running tools', async t => {
  const home = await mkdtemp(path.join(tmpdir(), 'opentv-progress-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  loadLocalEnvOnce(home);
  const projectStore = new ProjectStore(home);
  const providers = new ProviderService(path.join(home, 'config.json'));
  const runtime = new AgentRuntime({ projectStore, providers });
  const { project } = await projectStore.createProject({ name: 'Review', kind: 'comic-drama', aspectRatio: '16:9' });
  const session = await runtime.createSession(project.id, { agentId: 'opentv-native', modelId: 'test' });
  approveSimulatedActions(runtime, project.id, session.id);
  const batches = [
    [call('a', 'run_workflow', '{"nodeIds":'), call('b', 'run_node', '{"nodeId":"one"}')],
    [call('c', 'get_node', '{"nodeId":"two"}')],
    [call('d', 'read_tool_result', '{"callId":"c","offset":5000}')],
  ];
  const requests: ChatMessage[][] = [];
  t.mock.method(providers, 'listModels', async () => []);
  t.mock.method(providers, 'generateText', async (request: TextGenerationRequest) => {
    requests.push(structuredClone(request.messages));
    return { modelId: 'test', content: '', toolCalls: batches.shift() ?? [] };
  });
  const exec = t.mock.method(runtime, 'executeNativeTool', async (_session: unknown, name: string) => {
    if (name !== 'get_node') return { error: 'target unknown' };
    return { node: { id: 'two', data: { prompt: 'x'.repeat(5000) + 'original ending' } }, canvasRevision: 'rev' };
  });
  const saved = await runtime.sendMessage(project.id, session.id, { content: 'Verify the second shot.' });
  assert.deepEqual(exec.mock.calls.map(c => c.arguments[1]), ['run_node', 'get_node']);
  assert.deepEqual(saved.messages.at(-1)?.toolCalls?.map(c => c.status), ['error', 'error', 'completed', 'completed']);
  assert.equal(requests.length, 4);
  assert.deepEqual(requests[1].slice(-3).map(m => m.role), ['assistant', 'tool', 'tool']);
  assert.match(requests[1].at(-2)!.content!, /invalid/i);
  assert.match(requests[1].at(-1)!.content!, /target unknown/);
  const result = JSON.parse(requests[2].at(-1)!.content!);
  assert.equal(result.partial, true);
  assert.equal(result.node.id, 'two');
  assert.equal(result.canvasRevision, 'rev');
  assert.equal(result.readMore.callId, 'c');
  assert.match(requests[3].at(-1)!.content!, /original ending/);
  assert.doesNotMatch(JSON.stringify(requests), /task_reminder/);
});

const turn = [
  '<opentv_turn><project_context><confirmed_decision>[{"key":"preserve:voiceover","value":"voiceover"}]</confirmed_decision></project_context>',
  '<user_focus>{"selectedNodeIds":["shot-b"]}</user_focus>',
  '<user_request><explicit_settings>{"requiredProviderId":"atlascloud"}</explicit_settings>',
  '<user_query>Keep the first shot. Add rain to shot B, then assemble.</user_query></user_request></opentv_turn>',
].join('\n');
const generated = {
  job: { id: 'job1', status: 'completed' },
  node: { id: 'shot-b', type: 'video', data: { outputAssets: [{ id: 'new-video' }] } },
};

test('early stage transitions trigger once at the third step for native and bound MCP turns', () => {
  for (const native of [false, true]) {
    const progress = new TurnProgress(turn);
    const step = (id: string, name: string) => {
      const result = { node: { id: 'shot-b' } };
      if (!native) return progress.onToolResult('opentv_' + name, result).task_reminder;
      const messages = progress.appendNativeBatch(null, [call(id, name)], [result]);
      return JSON.parse(messages.at(-1)!.content!).task_reminder;
    };
    assert.equal(step('a', native ? 'update_canvas_node' : 'update_node'), undefined);
    assert.equal(step('b', 'get_node'), undefined);
    assert.match(step('c', 'get_node'), /shot-b/);
    assert.equal(step('d', 'get_node'), undefined);
  }
});

test('bound MCP pages and stage reminders stay within one task and never claim missing results', () => {
  const progress = new TurnProgress(turn);
  const other = new TurnProgress();
  const result = { canvas: { id: 'c', nodes: [{ id: 'shot-b', data: { prompt: 'z'.repeat(8000) } }] }, canvasRevision: 'rev' };
  const preview = progress.onToolResult('opentv_get_canvas', result, 'ref');
  assert.equal(preview.canvasRevision, 'rev');
  assert.equal(preview.partial, true);
  assert.ok(JSON.stringify(preview).length < 4096);
  assert.deepEqual(preview.readMore, { tool: 'opentv_read_tool_result', callId: 'ref', offset: 0 });
  assert.ok(other.readPage({ callId: 'ref' }).error);
  assert.ok(progress.readPage({ callId: 'ref', offset: -1 }).error);
  let offset: unknown = 0;
  let text = '';
  while (offset !== null) {
    const page = progress.readPage({ callId: 'ref', offset });
    assert.ok(!page.error);
    text += page.text;
    offset = page.nextOffset;
  }
  assert.deepEqual(JSON.parse(text), result);
  assert.ok(!progress.onToolResult('opentv_update_node', { node: { id: 'shot-b' } }).task_reminder);
  const reminder = progress.onToolResult('opentv_run_node', generated).task_reminder;
  for (const fact of ['new-video', 'job1', 'voiceover', 'shot-b', 'atlascloud', 'Add rain']) {
    assert.ok(String(reminder).includes(fact), fact);
  }
  assert.ok(!progress.onToolResult('opentv_run_node', generated).task_reminder);
  const failed = progress.onToolResult('opentv_stitch_video', { error: 'missing clip' });
  assert.deepEqual(failed, { error: 'missing clip' });
  const done = progress.onToolResult('opentv_stitch_video', { asset: { id: 'final' } });
  assert.match(String(done.task_reminder), /missing clip/);
  assert.match(String(done.task_reminder), /final/);
  for (let i = 0; i < 8; i++) progress.onToolResult('opentv_get_canvas', result, 'next-' + i);
  assert.ok(progress.readPage({ callId: 'ref' }).error);
});

test('native tool history prunes only complete groups and recovers prior effects through later reads', () => {
  const progress = new TurnProgress(turn);
  progress.appendNativeBatch(null, [call('first', 'run_node')], [generated]);
  let reminders = 0;
  let history: ChatMessage[] = [];
  for (let i = 0; i < 5; i++) {
    history = progress.appendNativeBatch(null,
      [call('r' + i, 'get_node'), call('s' + i, 'list_assets')],
      [{ prompt: 'x'.repeat(3800) }, [{ name: 'y'.repeat(3700) }]],
    );
    for (let j = 0; j < history.length;) {
      const assistant = history[j++];
      assert.equal(assistant.role, 'assistant');
      for (const tc of assistant.tool_calls!) {
        assert.equal(history[j].role, 'tool');
        assert.equal(history[j++].tool_call_id, tc.id);
      }
    }
    if (history.at(-1)!.content!.includes('task_reminder')) reminders++;
    assert.match(JSON.stringify(history), /new-video/);
  }
  assert.equal(reminders, 1);
  assert.equal(history.some(m => m.tool_call_id === 'first'), false);
  const next = progress.appendNativeBatch(null, [call('check', 'get_canvas')], [{ revision: 'last' }]);
  assert.match(next.at(-1)!.content!, /job1/);
  assert.doesNotMatch(next.at(-1)!.content!, /task_reminder/);
});

test('native step limit keeps the user turn and completed work visible without declaring success', async t => {
  const home = await mkdtemp(path.join(tmpdir(), 'opentv-progress-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  loadLocalEnvOnce(home);
  const projectStore = new ProjectStore(home);
  const providers = new ProviderService(path.join(home, 'config.json'));
  const runtime = new AgentRuntime({ projectStore, providers });
  const { project } = await projectStore.createProject({ name: 'Review', kind: 'short-drama', aspectRatio: '9:16' });
  const session = await runtime.createSession(project.id, { agentId: 'opentv-native', modelId: 'test' });
  t.mock.method(providers, 'listModels', async () => []);
  let step = 0;
  let afterReduction: ChatMessage[] = [];
  t.mock.method(providers, 'generateText', async (request: TextGenerationRequest) => {
    const toolCalls = step === 0
      ? [call('gen', 'run_node', '{"nodeId":"shot-b"}')]
      : [call('inspect-' + step, 'get_node', '{"nodeId":"shot-b"}')];
    afterReduction = request.messages;
    step++;
    return { modelId: 'test', content: '', toolCalls };
  });
  t.mock.method(runtime, 'executeNativeTool', async (_session: unknown, name: string) =>
    name === 'run_node' ? generated : { node: { id: 'shot-b', data: { prompt: 'x'.repeat(3600) } } });
  const content = '保留旁白。请给第二镜加雨，其他不变。';
  approveSimulatedActions(runtime, project.id, session.id);
  const saved = await runtime.sendMessage(project.id, session.id, { content });
  assert.equal(step, 10);
  assert.equal(afterReduction[0].role, 'system');
  assert.equal(afterReduction[1].role, 'user');
  assert.match(afterReduction[1].content!, /<confirmed_decision>.*旁白/);
  assert.ok(afterReduction[1].content!.includes('<user_query>' + content + '</user_query>'));
  assert.ok(!afterReduction.some(m => m.tool_call_id === 'gen'));
  assert.match(afterReduction.at(-1)!.content!, /new-video/);
  assert.equal(saved.messages.at(-1)?.toolCalls?.length, 10);
  assert.match(saved.messages.at(-1)!.content, /未确认|未核验/);
});

test('native model previews preserve IDs and default markers under a large catalog budget', () => {
  const progress = new TurnProgress();
  const models = Array.from({ length: 60 }, (_, i) => ({
    id: 'opendesign:video-' + i, providerId: 'opendesign-account', modality: 'video',
    available: true, isUserDefault: i === 0, supportedModes: ['text-to-video'],
    capabilities: { description: 'x'.repeat(1000) },
  }));
  const messages = progress.appendNativeBatch(null, [call('models', 'list_models')], [models]);
  const raw = messages.at(-1)!.content!;
  assert.ok(raw.length < 4096);
  const result = JSON.parse(raw);
  assert.equal(result.totalCount, 60);
  assert.equal(result.items[0].isUserDefault, true);
  assert.ok(result.items.length > 1);
  assert.deepEqual(result.items.map((m: { id: string }) => m.id), models.slice(0, result.items.length).map(m => m.id));
  assert.equal(result.readMore.tool, 'read_tool_result');
  assert.match(String(progress.readPage(result.readMore).text), /capabilities/);
});
