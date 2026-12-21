import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { configureProduction, readProduction } from '../shared/adapt-production.ts';
import { planShotTiming, shootingDurations, speechSeconds, timingNote } from '../shared/adapt-timing.ts';
import type { ModelDescriptor } from '../shared/types.ts';
import { AdaptService } from '../server/remake/adapt.ts';
import { ProjectStore } from '../server/projects/store.ts';
import type { ProviderService } from '../server/providers/store.ts';
import type { RemakeService } from '../server/remake/service.ts';
import { OPENTV_MCP_RESOURCES, type McpDeps } from '../server/mcp/tools.ts';
import { loadCreativeSopBundle } from '../server/remake/creative-sop.ts';
import { AgentRuntime, NATIVE_AGENT_ID } from '../server/agents/runtime.ts';

const short = { id: 'short', capabilities: { durations: [5, 2, 4, 3] } } as ModelDescriptor;
const long = { id: 'long', capabilities: { durations: [5, 10, 15, 30, 45] } } as ModelDescriptor;
const dialogue = '你听见了吗？刚刚站在门口叫我名字的那个人，到底是谁？';

test('pacing distinguishes estimated speech from allowed durations and leaves unknown models alone', () => {
  assert.deepEqual(shootingDurations(), []);
  assert.equal(speechSeconds('……'), 0);
  assert.equal(speechSeconds('Alex, wait!'), 1);
  const shot = { dialogue, durationSec: 5 };
  assert.equal(planShotTiming(shot).durationSec, 5);
  assert.match(timingNote(planShotTiming(shot, short)), /精简台词/);
  assert.equal(planShotTiming(shot, long).durationSec, 10);
  assert.equal(planShotTiming({ dialogue: '', durationSec: 6 }, long).durationSec, 5);
  assert.equal(planShotTiming({ dialogue: '', durationSec: 45 }, long).durationSec, 45);
});

test('draft, shoot and change model without losing the intended timing or rewriting a completed shot', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'opentv-timing-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new ProjectStore(root);
  const providers = { listModels: async () => [short, long] } as unknown as ProviderService;
  const remake = { capabilities: async () => ({}) } as unknown as RemakeService;
  let prompt = '';
  const service = new AdaptService(store, providers, remake, {
    async generate(messages) {
      prompt = String(messages[0].content);
      return { modelUsed: 'mock', data: {
        characters: [{ id: 'c1', name: '小林' }], scenes: [{ id: 's1', name: '门厅' }],
        shots: [5, 15].map(durationSec => ({ title: '回头', sceneId: 's1', characterIds: ['c1'], durationSec, dialogue })),
      } };
    },
  });
  const { analysis } = await service.analyzeReference({ storyText: '小林走到楼下，听到门外有人喊他。' });
  const draft = await service.draftScript({ analysisId: analysis.id, videoModel: long.id });
  assert.match(prompt, /5、10、15、30、45/);
  assert.equal(draft.shots[1].durationSec, 15);
  const wf = await service.buildWorkflow({ analysisId: analysis.id, draft, videoModel: short.id });
  assert.deepEqual(wf.shots.map(s => s.durationSec), [5, 5]);
  assert.equal(wf.shots[1].requestedDurationSec, 15);
  const canvas = await store.getCanvas(wf.projectId, wf.canvasId);
  const data = (id: string) => canvas.nodes.find(n => n.id === id)!.data;
  const durations = () => data('adapt-script').scriptShots!.map(s => s.durationSec);
  assert.deepEqual(durations(), [5, 5]);
  assert.equal(data('adapt-shot-2-vid').durationSec, 5);
  data('adapt-shot-1-vid').status = 'completed';
  configureProduction(canvas, wf, { ...readProduction(canvas.nodes), videoModel: long.id }, long);
  assert.deepEqual(durations(), [5, 15]);
  assert.equal(data('adapt-shot-2-vid').durationSec, 15);
  assert.equal(data('adapt-shot-1-vid').model, short.id);
  assert.equal((await service.getSession(analysis.id, wf.runId)).draft?.shots[1].durationSec, 15);
});

test('MCP clients receive the actual production guidance without needing local file access', async () => {
  const skill = OPENTV_MCP_RESOURCES.find(r => r.uri === 'opentv://skills/drama-adaptation')!;
  const body = await skill.read({} as McpDeps);
  const sop = loadCreativeSopBundle();
  for (const section of [sop.breakdownSop, sop.screenwritingSop, sop.directorSop]) {
    assert.ok(section && body.includes(section));
  }
});

test('the native agent receives directing guidance only for adaptations and can check live video limits', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'opentv-director-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const projectStore = new ProjectStore(root);
  const previousPi = process.env.OPENTV_PI_AGENT;
  process.env.OPENTV_PI_AGENT = '0';
  t.after(() => {
    if (previousPi === undefined) delete process.env.OPENTV_PI_AGENT;
    else process.env.OPENTV_PI_AGENT = previousPi;
  });
  const prompts: string[] = [];
  let capabilityReply = '';
  const providers = {
    async getAgentSessionIdentity() { return undefined; },
    async getAccountStatus() { return { signedIn: false, mode: "byok" }; },
    async getUserSettings() { return { permissionMode: 'auto' }; },
    async getConfiguredModelDefaults() { return { video: short.id }; },
    async listModels() { return [{ ...short, modality: 'video', available: true, supportsAudioOutput: true }]; },
    async generateText(input: { messages: { role: string; content: string }[] }) {
      const last = input.messages.at(-1)!;
      if (last.role === 'tool') capabilityReply = last.content;
      else prompts.push(input.messages[0].content);
      return { modelId: 'fixture', content: '', toolCalls: last.role === 'tool' ? [] : [
        { id: 'lookup', type: 'function', function: { name: 'list_models', arguments: '{"modality":"video"}' } },
      ] };
    },
  } as unknown as ProviderService;
  const runtime = new AgentRuntime({ projectStore, providers });
  for (const adaptationMeta of [{ sourceAnalysisId: 'source', runId: 'run-1', sourceTitle: 'story' }, undefined]) {
    const { project } = await projectStore.createProject({ name: 'test', adaptationMeta });
    const session = await runtime.createSession(project.id, { agentId: NATIVE_AGENT_ID, modelId: 'fixture' });
    await runtime.sendMessage(project.id, session.id, { content: '看看可以拍几秒' });
  }
  const sop = loadCreativeSopBundle();
  assert.ok(prompts[0].includes(sop.screenwritingSop) && prompts[0].includes(sop.directorSop));
  assert.ok(!prompts[1].includes(sop.screenwritingSop));
  const [model] = JSON.parse(capabilityReply);
  assert.equal(model.isUserDefault, true);
  assert.deepEqual(model.durations, [5, 2, 4, 3]);
  assert.equal(model.supportsAudioOutput, true);
});
