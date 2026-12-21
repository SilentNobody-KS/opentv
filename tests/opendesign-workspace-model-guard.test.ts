import { answerAppConfirmation } from './helpers/app-confirmation.ts';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer as createHttpServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { AgentTurnNotSavedError } from '../server/agents/runtime.ts';
import { requestedVideoVersions } from '../server/agents/turn-policy.ts';
import { mediaLimitMessage } from '../shared/media-limit.ts';
import { classifyNodeError } from '../web/src/utils/monetization.ts';
import { ApiError, pollJob } from '../web/src/api/job-poll.ts';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { VALID_MP4_BUFFER, VALID_PNG_BUFFER } from './fixtures/media.ts';
import { manageOpenDesignFixture } from './opendesign-fixture.ts';
import { ProjectStore } from '../server/projects/store.ts';
import { ExecutionReceipt } from '../server/workflows/execution-guard.ts';
import { createServer as createStudio } from './fixtures/server.ts';
import { callOpenTvMcpTool, createDefaultMcpDeps } from '../server/mcp/tools.ts';
import { clearOpenDesignCaches, extractUpstreamCostUsd, invalidateOpenDesignStatusCache } from '../server/providers/opendesign.ts';
import { estimateModelGenerationCostUsd, quoteModelGenerationCostUsd } from '../shared/model-presets.ts';
import {
  loadLocalEnvOnce,
  MissingProviderCredentialsError,
  ModelUnavailableError,
  NoAccountModelError,
} from '../server/providers/store.ts';
import type { CanvasDocument, CanvasNode, ModelDescriptor } from '../shared/types.ts';
import type { RunReview } from '../shared/run-review.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const WEB_DIST_DIR = path.join(REPO_ROOT, 'web', 'dist');

function resolveChromePath(): string | null {
  const candidates = [
    process.env.CHROME_PATH,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ].filter((p): p is string => Boolean(p));
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

interface MockWorkspace {
  workspaceId: string;
  workspaceName: string;
  workspaceType: 'personal' | 'team';
  role: string;
  isDefault?: boolean;
  memberCount: number;
  memberStatus?: string;
  balanceUsd: string;
  planTier: string;
  planStatus: string;
}

const PLUS_MEDIA_MODELS = [
  {
    model: 'happywan',
    kind: 'video',
    display_name: 'HappyWan',
    description: 'Fast video generation ($0.045/s).',
    enabled: true,
    capabilities: {
      durations: { values: [4, 5, 8, 10], default: 4 },
      resolutions: { values: ['480p', '720p', '1080p'], default: '480p' },
      aspect_ratios: ['9:16', '16:9', '1:1'],
      max_input_images: 1,
    },
  },
  {
    model: 'happywan-lite',
    kind: 'video',
    display_name: 'HappyWan Lite',
    description: 'Lightweight video generation ($0.02/s).',
    pricing: { unit: 'per_second', display: '$0.02/s' },
    enabled: true,
    capabilities: {
      durations: { values: [4, 5], default: 4 },
      resolutions: { values: ['480p', '720p'], default: '480p' },
      aspect_ratios: ['9:16', '16:9', '1:1'],
    },
  },
  {
    model: 'magi-2',
    kind: 'video',
    display_name: 'Magi-2',
    description: 'Cinematic video generation ($0.05/s).',
    enabled: true,
    capabilities: {
      durations: { values: [4, 5, 10], default: 5 },
      resolutions: { values: ['720p', '1080p'], default: '720p' },
      max_input_images: 2,
    },
  },
  { model: 'gpt-image-2', kind: 'image', capabilities: { sizes: { values: ['1K', '2K'] } } },
  {
    model: 'nano-banana-3',
    kind: 'image',
    display_name: 'Nano Banana 3',
    description: 'High quality image generation ($0.017/image).',
    enabled: true,
  },
  {
    model: 'byteplus-tts-2',
    kind: 'audio_speech',
    display_name: 'BytePlus TTS 2',
    description: 'Fast TTS ($0.03/1K chars).',
    enabled: true,
    capabilities: { voices: ['zh_female_1'], default_voice: 'zh_female_1' },
  },
];

// Mirrors TV-104 real Free workspace catalog: only Lite video & Lite image, no standard happywan, no audio.
const FREE_MEDIA_MODELS = [
  {
    model: 'happywan-lite',
    kind: 'video',
    display_name: 'HappyWan Lite',
    description: 'Lightweight video generation ($0.02/s).',
    enabled: true,
    capabilities: {
      durations: { values: [4, 5], default: 4 },
      resolutions: { values: ['480p', '720p'], default: '480p' },
      aspect_ratios: ['9:16', '16:9', '1:1'],
    },
  },
  {
    model: 'nano-banana-3-lite',
    kind: 'image',
    display_name: 'Nano Banana 3 Lite',
    description: 'Lightweight image generation ($0.008/image).',
    enabled: true,
  },
];

const LINK_TEXT_MODELS = [
  {
    id: 'deepseek-v4.1-flash',
    name: 'DeepSeek V4.1 Flash',
    default: true,
    enabled: true,
    architecture: { input_modalities: ['text'], output_modalities: ['text'] },
  },
];

async function createTv104Fixture(t: TestContext) {
  const home = await mkdtemp(path.join(os.tmpdir(), 'opentv-7191-'));
  const runtime = manageOpenDesignFixture(t, home);
  const amr = path.join(home, '.amr');
  await mkdir(amr, { recursive: true });
  loadLocalEnvOnce(home);

  const originalEnv = { ...process.env };
  runtime.setEnvironment({
    HOME: home,
    USERPROFILE: home,
    AMR_HOME: amr,
    OPENTV_HOME: path.join(home, '.opentv'),
    LOCALAPPDATA: home,
    XDG_DATA_HOME: home,
    XDG_CONFIG_HOME: home,
    TEMP: home,
    TMP: home,
    TMPDIR: home,
    OPENTV_VELA_BIN: path.join(home, 'nonexistent-vela'),
    OPENTV_TELEMETRY: '0',
    DO_NOT_TRACK: '1',
    NO_PROXY: '127.0.0.1,localhost',
    SystemRoot: originalEnv.SystemRoot,
    NODE_TEST_CONTEXT: originalEnv.NODE_TEST_CONTEXT,
  });
  clearOpenDesignCaches();

  let controlKey = randomUUID();
  let runtimeKey = randomUUID();
  const tinyMp4 = Buffer.from('00000018667479706d703432', 'hex');

  const workspaces: MockWorkspace[] = [
    {
      workspaceId: 'ws_plus',
      workspaceName: 'Plus Studio',
      workspaceType: 'personal',
      role: 'owner',
      isDefault: true,
      memberCount: 1,
      balanceUsd: '25.0000',
      planTier: 'plus',
      planStatus: 'active',
    },
    {
      workspaceId: 'ws_free',
      workspaceName: 'Free Team',
      workspaceType: 'team',
      role: 'member',
      memberCount: 2,
      balanceUsd: '0.0000',
      planTier: 'free',
      planStatus: 'active',
    },
  ];

  workspaces.push({ ...workspaces[0], isDefault: false, workspaceId: 'ws_go', workspaceName: 'Go', planTier: 'go' });

  const state: {
    videoFault?: string;
    chatAttempts: number;
    taskKeys: Set<string>;
    switchAccount: () => Promise<void>;
    workspaceStatus?: number;
    workspaceProbes: number;
    atlasImages: number;
    atlasSubmissions: number;
    compatibleImages: number;
    rejectMedia?: string[];
    beforeChatResponse?: () => Promise<void>;
    mediaStatus: number;
    running?: boolean;
    onVideoPoll?: () => 'queued' | 'running' | undefined;
    terminalStatus?: 'failed' | 'expired' | 'cancelled';
    videoCost?: number | string | null;
    rejectSubmit?: boolean;
    holdSubmit?: Promise<void>;
    submitStarted?: boolean;
    submitClosed?: boolean;
    contentStatus?: number;
    videoContent?: Buffer;
    videoReads: string[];
    freeModels?: unknown[];
    estimates: Array<Record<string, unknown>>;
    estimateStatus: number;
    estimateRange?: boolean;
    mediaStatusByWorkspace: Record<string, number | undefined>;
    videoSubmissions: Array<{ model: string; workspaceId?: string; body: Record<string, unknown> }>;
    imageSubmissions: Array<{ model: string; workspaceId?: string; body: Record<string, unknown> }>;
    chatRequests: Array<{ workspaceId?: string; body: Record<string, unknown> }>;
    scriptedToolCall?: (reqBody: Record<string, unknown>) =>
      | { kind: 'tool'; toolName: string; args: Record<string, unknown>; id?: string }
      | { kind: 'text'; text: string };
  } = {
    chatAttempts: 0,
    taskKeys: new Set(),
    async switchAccount() {
      controlKey = randomUUID();
      runtimeKey = randomUUID();
      await writeFile(path.join(amr, 'config.json'), JSON.stringify({
        profiles: { prod: { apiUrl, linkUrl: apiUrl + '/link', controlKey, runtimeKey, user: { id: 'user-b' } } },
      }));
      clearOpenDesignCaches();
    },
    workspaceProbes: 0,
    atlasImages: 0,
    atlasSubmissions: 0,
    compatibleImages: 0,
    mediaStatus: 200,
    estimates: [],
    estimateStatus: 200,
    mediaStatusByWorkspace: {},
    videoSubmissions: [],
    videoReads: [],
    imageSubmissions: [],
    chatRequests: [],
  };

  const upstream = createHttpServer(async (req, res) => {
    const url = req.url || '/';
    const auth = req.headers.authorization;
    const wsHeader =
      typeof req.headers['x-vela-workspace-id'] === 'string'
        ? req.headers['x-vela-workspace-id']
        : undefined;

    const json = (body: unknown, status = 200) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(body));
    };

    if (url === '/atlas/api/v1/model/generateImage') {
      state.atlasImages++;
      return json({ data: { status: 'completed', outputs: ['data:image/png;base64,' + VALID_PNG_BUFFER.toString('base64')] } });
    }
    if (url === '/atlas/api/v1/models') {
      return json({ data: [] });
    }

    if (url === '/byok/v1/models') return json({ data: [{ id: 'byok-text' }, { id: 'gpt-image-1' }] });
    if (url === '/byok/v1/images/generations') {
      state.compatibleImages++;
      return json({ data: [{ b64_json: VALID_PNG_BUFFER.toString('base64') }] });
    }
    if (url === '/byok/v1/chat/completions') {
      return json({ choices: [{ message: { role: 'assistant', content: 'BYOK result' }, finish_reason: 'stop' }] });
    }
    if (url === '/atlas/api/v1/model/generateVideo') {
      state.atlasSubmissions++;
      return json({ id: 'byok-video' });
    }
    if (url === '/atlas/api/v1/model/prediction/byok-video') {
      return json({ status: 'completed', outputs: ['data:video/mp4;base64,' + tinyMp4.toString('base64')] });
    }

    if (url === '/api/v1/workspaces') {
      state.workspaceProbes++;
      if (state.workspaceStatus) return json({}, state.workspaceStatus);
      if (auth !== `Bearer ${controlKey}`) return json({ error: 'unauthorized' }, 401);
      return json({
        items: workspaces.map((w) => ({
          workspaceId: w.workspaceId,
          workspaceName: w.workspaceName,
          workspaceType: w.workspaceType,
          role: w.role,
          ...(w.isDefault ? { isDefault: true } : {}),
          memberCount: w.memberCount,
          memberStatus: w.memberStatus ?? 'active',
          lifecycleState: 'active',
        })),
      });
    }

    const snapMatch = /^\/api\/v1\/workspaces\/([^/]+)\/billing\/snapshot$/.exec(url);
    if (snapMatch) {
      if (auth !== `Bearer ${controlKey}`) return json({ error: 'unauthorized' }, 401);
      const wsId = decodeURIComponent(snapMatch[1]);
      const ws = workspaces.find((w) => w.workspaceId === wsId);
      if (!ws) return json({ error: 'not_found' }, 404);
      return json({
        schemaVersion: 1,
        billingMode: 'shared',
        workspaceId: ws.workspaceId,
        billing: { billingState: ws.planStatus, planId: ws.planTier },
        plan: {
          tier: ws.planTier,
          interval: ws.planTier === 'free' ? null : 'monthly',
          status: ws.planStatus,
          currentPeriodEnd: '2026-12-31T00:00:00.000Z',
        },
        wallet: {
          balanceUsd: ws.balanceUsd,
          expiresAt: '2026-12-31T00:00:00.000Z',
          updatedAt: '2026-12-16T02:00:00.000Z',
        },
        walletBreakdown: [{ kind: 'plan_grant', amountUsd: ws.balanceUsd }],
      });
    }

    if (url === '/api/v1/billing/summary') {
      if (auth !== `Bearer ${controlKey}`) return json({ error: 'unauthorized' }, 401);
      return json({
        balanceUsd: '25.0000',
        subscriptionCreditsUsd: '25.0000',
        rechargeCreditsUsd: '0.0000',
        totalAvailableCreditsUsd: '25.0000',
        membershipTier: 'plus',
        billingInterval: 'monthly',
        subscriptionStatus: 'active',
      });
    }

    if (req.method === 'POST' && url === '/api/v1/media/pricing/estimate') {
      if (auth !== `Bearer ${controlKey}`) return json({}, 403);
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const body = JSON.parse(raw);
      state.estimates.push(body);
      if (wsHeader === 'ws_plus') {
        if (body.model === 'gpt-image-2') return json({ error: 'model_unpriced' }, 500);
        if (body.model !== 'magi-2') return json({}, 400);
        return json({
          credits: body.duration * (body.resolution === '1080p' ? 800 : 500),
          exact: !state.estimateRange, is_estimate: true, range: state.estimateRange,
        }, state.estimateStatus);
      }
      if (wsHeader !== 'ws_free') return json({}, 403);
      return json({
        credits: body.model === 'happywan-lite' ? 100 : 10, exact: !state.estimateRange, range: state.estimateRange,
      }, state.estimateStatus);
    }

    if (url === '/api/v1/media/models?include_audio=true&expand=schema') {
      if (auth !== `Bearer ${controlKey}`) return json({ error: 'unauthorized' }, 401);
      const effectiveStatus = (wsHeader ? state.mediaStatusByWorkspace[wsHeader] : undefined) ?? state.mediaStatus;
      if (effectiveStatus !== 200) {
        return json({ error: 'media_catalog_unavailable' }, effectiveStatus);
      }
      const models = wsHeader === 'ws_free' ? state.freeModels ?? FREE_MEDIA_MODELS : PLUS_MEDIA_MODELS;
      return json({ models });
    }

    if (url === '/link/v1/models') {
      if (auth !== `Bearer ${runtimeKey}`) return json({ error: 'unauthorized' }, 401);
      return json({ data: LINK_TEXT_MODELS });
    }

    if (state.rejectMedia && req.method === 'POST' && url.startsWith('/api/v1/media/')) {
      state.rejectMedia.push(url + ':' + wsHeader);
      return json({ error: 'access_denied' }, 403);
    }

    if (req.method === 'POST' && url === '/api/v1/media/uploads') {
      return json({ asset_id: 'first-frame', upload_url: apiUrl + '/first-frame' });
    }
    if (req.method === 'PUT' && url === '/first-frame') return json({});
    if (req.method === 'POST' && url === '/api/v1/media/uploads/first-frame/commit') return json({});

    if (req.method === 'POST' && url === '/api/v1/media/videos/tasks') {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const body = JSON.parse(raw) as Record<string, unknown>;
      res.once('close', () => { state.submitClosed = true; });
      state.submitStarted = true;
      await state.holdSubmit;
      if (res.destroyed) return;
      if (state.rejectSubmit) return json({}, 503);
      state.taskKeys.add(String(req.headers['idempotency-key']));
      state.videoSubmissions.push({
        model: String(body.model ?? ''),
        workspaceId: wsHeader,
        body,
      });
      if (state.videoFault?.endsWith('_exceeded')) return json({ error: state.videoFault }, 429);
      if (state.videoSubmissions.length === 1) {
        if (state.videoFault === 'disconnect') return res.destroy();
        if (state.videoFault === 'reject') return json({ error: 'invalid_request' }, 400);
      }
      return json({ task_id: `vid-task-${state.videoSubmissions.length}` });
    }

    if (req.method === 'GET' && /^\/api\/v1\/media\/videos\/tasks\/[^/]+$/.test(url)) {
      if (state.videoCost !== undefined && wsHeader !== 'ws_plus') return json({}, 403);
      state.videoReads.push(url);
      if (state.terminalStatus) return json({ status: state.terminalStatus });
      const status = state.onVideoPoll?.();
      if (status || state.running) return json({ status: status ?? 'running' });
      return json({ status: 'succeeded', actual_cost_usd: state.videoCost === null ? undefined : state.videoCost ?? 0.18 });
    }

    if (req.method === 'GET' && /^\/api\/v1\/media\/videos\/tasks\/[^/]+\/content$/.test(url)) {
      if (state.videoCost !== undefined && wsHeader !== 'ws_plus') return json({}, 403);
      state.videoReads.push(url);
      if (state.contentStatus) return json({}, state.contentStatus);
      if (state.videoFault === 'download') {
        state.videoFault = undefined;
        return json({}, 503);
      }
      res.writeHead(200, { 'Content-Type': 'video/mp4' });
      res.end(state.videoContent ?? tinyMp4);
      return;
    }

    if (req.method === 'POST' && url === '/api/v1/media/images/generations') {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const body = JSON.parse(raw) as Record<string, unknown>;
      state.imageSubmissions.push({
        model: String(body.model ?? ''),
        workspaceId: wsHeader,
        body,
      });
      return json({ task_id: `img-task-${state.imageSubmissions.length}` });
    }

    if (req.method === 'POST' && url === '/link/v1/chat/completions') {
      state.chatAttempts++;
      if (auth !== `Bearer ${runtimeKey}`) return json({ error: 'unauthorized' }, 401);
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const body = JSON.parse(raw) as Record<string, unknown>;
      state.chatRequests.push({ workspaceId: wsHeader, body });
      await state.beforeChatResponse?.();
      const decision = state.scriptedToolCall
        ? state.scriptedToolCall(body)
        : { kind: 'text' as const, text: 'QA completed' };

      if (body.stream) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        const send = (delta: Record<string, unknown>, finish_reason: string | null) => {
          res.write(
            `data: ${JSON.stringify({
              id: `chat-${state.chatRequests.length}`,
              model: String(body.model ?? 'deepseek-v4.1-flash'),
              choices: [{ index: 0, delta, finish_reason }],
            })}\n\n`,
          );
        };
        if (decision.kind === 'tool') {
          send(
            {
              role: 'assistant',
              tool_calls: [
                {
                  id: decision.id ?? `call-${state.chatRequests.length}`,
                  index: 0,
                  type: 'function',
                  function: {
                    name: decision.toolName,
                    arguments: JSON.stringify(decision.args),
                  },
                },
              ],
            },
            null,
          );
          send({}, 'tool_calls');
        } else {
          send({ role: 'assistant', content: decision.text }, 'stop');
        }
        res.end('data: [DONE]\n\n');
        return;
      }

      if (decision.kind === 'tool') {
        return json({
          id: `chat-${state.chatRequests.length}`,
          choices: [
            {
              index: 0,
              finish_reason: 'tool_calls',
              message: {
                role: 'assistant',
                content: null,
                tool_calls: [
                  {
                    id: decision.id ?? `call-${state.chatRequests.length}`,
                    type: 'function',
                    function: {
                      name: decision.toolName,
                      arguments: JSON.stringify(decision.args),
                    },
                  },
                ],
              },
            },
          ],
          usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 },
        });
      }
      return json({
        id: `chat-${state.chatRequests.length}`,
        choices: [
          {
            index: 0,
            finish_reason: 'stop',
            message: { role: 'assistant', content: decision.text },
          },
        ],
        usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 },
      });
    }

    return json({ error: 'not_found' }, 404);
  });

  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  runtime.trackUpstream(upstream);
  const address = upstream.address();
  assert.ok(address && typeof address === 'object');
  const apiUrl = `http://127.0.0.1:${address.port}`;

  await writeFile(
    path.join(amr, 'config.json'),
    JSON.stringify({
      profiles: {
        prod: {
          apiUrl,
          linkUrl: `${apiUrl}/link`,
          controlKey,
          runtimeKey,
          user: { id: 'user-7191', email: 'qa-7191@example.com', name: 'TV-104 Tester' },
        },
      },
    }),
  );
  clearOpenDesignCaches();

  const studio = await createStudio({
    projectsDir: path.join(home, 'projects'),
    configPath: path.join(home, 'config.json'),
    templatesPath: path.join(home, 'templates.json'),
    enableWatcher: false,
    writeRuntimeState: false,
    webDistDir: existsSync(path.join(WEB_DIST_DIR, 'index.html')) ? WEB_DIST_DIR : undefined,
  });
  runtime.trackStudio(studio);
  await studio.providers.upsertProvider({
    id: 'atlascloud',
    kind: 'atlascloud',
    enabled: true,
    baseUrl: `${apiUrl}/atlas`,
    apiKey: '',
  });
  const { url } = await studio.listen(0, '127.0.0.1');

  return { home, runtime, apiUrl, url, studio, state, workspaces };
}

async function chargeFixture(t: TestContext) {
  const { studio, state, url, workspaces } = await createTv104Fixture(t);
  Object.assign(workspaces[1], { planTier: 'plus', workspaceName: 'Team B', balanceUsd: '9' });
  state.freeModels = PLUS_MEDIA_MODELS;
  const { project, canvas } = await studio.store.createProject({ name: 'Charge confirmation' });
  const openSession = () => studio.agentRuntime.createSession(project.id, {
    canvasId: canvas.id, permissionMode: 'auto', modelId: 'opendesign:deepseek-v4.1-flash',
  });
  let session = await openSession();
  const newSession = async () => { session = await openSession(); };
  await studio.store.addNode(project.id, canvas.id, {
    id: 'clip', type: 'video', data: {
      label: 'Clip', model: 'opendesign:happywan', providerId: 'opendesign-account',
      prompt: 'red ball', mode: 'text-to-video', durationSec: 4, resolution: '480p',
    },
  });
  state.scriptedToolCall = body => (body.messages as { role: string }[]).at(-1)?.role === 'tool'
    ? { kind: 'text', text: 'done' }
    : { kind: 'tool', toolName: 'opentv_run_node', args: { nodeId: 'clip' } };
  const run = (content = '请先确认再运行所选视频节点') =>
    studio.agentRuntime.sendMessage(project.id, session.id, { content, mode: 'auto', selectedNodeIds: ['clip'] });
  const approve = (id: string, decision: 'approve' | 'session' | 'deny') =>
    studio.agentRuntime.approveAction(project.id, session.id, id, decision);
  const pending = async (turn: ReturnType<typeof run>) => {
    for (let i = 0; i < 500; i++) {
      const card = (await studio.agentRuntime.getSession(project.id, session.id))?.approvals?.[0];
      if (card) return card;
      if (await Promise.race([turn.then(() => true), new Promise(resolve => setTimeout(resolve, 20, false))])) break;
    }
    assert.fail('Expected confirmation, submissions: ' + JSON.stringify(state.videoSubmissions));
  };
  const currentSession = () => studio.agentRuntime.getSession(project.id, session.id);
  return { studio, project, canvas, state, workspaces, url, run, approve, pending, newSession, currentSession };
}

for (const change of ['workspace', 'session', 'duration', 'audio'] as const) {
  test('OPEND-7235/7236: re-confirm after changing ' + change, async t => {
    const { studio, project, canvas, state, run, approve, pending, newSession } = await chargeFixture(t);
    let turn = run();
    const first = await pending(turn);
    if (change === 'session') {
      await approve(first.id, 'session');
      await turn;
      assert.equal(state.videoSubmissions[0]?.workspaceId, 'ws_plus');
      await run();
      assert.equal(state.videoSubmissions.length, 2);
    }
    const edited = change === 'duration' || change === 'audio';
    if (edited) {
      const data = change === 'duration' ? { durationSec: 8 } : { generateAudio: true };
      await studio.store.updateNode(project.id, canvas.id, 'clip', { data });
    } else {
      await studio.providers.setActiveOpenDesignWorkspace('ws_free');
    }
    if (!edited) {
      if (change === 'workspace') {
        const stopped = assert.rejects(turn, { code: 'workspace_unavailable' });
        assert.equal(await approve(first.id, 'approve'), null);
        await stopped;
        assert.deepEqual(state.chatRequests.map(req => req.workspaceId), ['ws_plus']);
      }
      const attempts = state.chatAttempts;
      await assert.rejects(run(), AgentTurnNotSavedError);
      assert.equal(state.chatAttempts, attempts);
      await newSession();
      turn = run();
    } else await approve(first.id, 'approve');
    const second = await pending(turn);
    assert.notEqual(second.id, first.id);
    assert.equal(await approve(first.id, 'approve'), null);
    assert.equal(state.videoSubmissions.length, change === 'session' ? 2 : 0);
    assert.match(first.charge?.workspace ?? '', /Plus Studio/);
    assert.match(first.detail, /happywan.*4s.*480p.*×1.*0\.18/);
    if (change === 'duration') assert.match(second.detail, /8s.*0\.36/);
    if (edited) assert.equal(second.charge?.changed, true);
    if (!edited) assert.match(second.charge?.workspace ?? '', /Team B/);
    if (change === 'audio') {
      assert.deepEqual(first.charge?.videoAudio, [{ id: 'clip', enabled: false }]);
      assert.deepEqual(second.charge?.videoAudio, [{ id: 'clip', enabled: true }]);
    }
    await approve(second.id, change === 'session' ? 'deny' : 'approve');
    await turn;
    if (change === 'session') assert.equal(state.videoSubmissions.length, 2);
    else {
      assert.equal(state.videoSubmissions.length, 1);
      assert.equal(state.videoSubmissions[0].workspaceId, edited ? 'ws_plus' : 'ws_free');
      assert.equal(state.videoSubmissions[0].body.duration, change === 'duration' ? 8 : 4);
      if (change === 'audio') assert.equal(state.videoSubmissions[0].body.generate_audio, true);
    }
  });
}

for (const change of ['expired scope', 'another user']) {
  test('OPEND-7235: require fresh confirmation in the same workspace for ' + change, async t => {
    const { studio, run, pending, approve, state } = await chargeFixture(t);
    const turn = run();
    const first = await pending(turn);
    const account = await studio.providers.getAccountStatus();
    if (change === 'expired scope') clearOpenDesignCaches();
    else t.mock.method(studio.providers, 'getAccountStatus', async () => ({ ...account, userId: 'another-user' }));
    await approve(first.id, 'session');
    const second = await pending(turn);
    assert.equal(second.charge?.changed, true);
    await approve(second.id, 'deny');
    await turn;
    assert.equal(state.videoSubmissions.length, 0);
  });
}

test('OPEND-7235: a local editor card cannot cross workspaces and its grant cannot authorize BYOK', async t => {
  const { studio, project, canvas, state, run, pending, approve } = await chargeFixture(t);
  await studio.store.addNode(project.id, canvas.id, { id: 'local', type: 'editor', data: { label: 'Local' } });
  await studio.store.updateNode(project.id, canvas.id, 'clip', {
    data: { providerId: 'atlascloud', model: 'alibaba/happywan/text-to-video' },
  });
  let nodeId = 'local';
  state.scriptedToolCall = body => (body.messages as { role: string }[]).at(-1)?.role === 'tool'
    ? { kind: 'text', text: 'done' }
    : { kind: 'tool', toolName: 'opentv_run_node', args: { nodeId } };
  const job = t.mock.method(studio.executor, 'runNode');
  const turn = run('Please confirm before running the editor');
  const card = await pending(turn);
  assert.equal(card.charge?.workspace, undefined);
  assert.equal(card.charge?.localOnly, true);
  await studio.providers.setActiveOpenDesignWorkspace('ws_free');
  const stopped = assert.rejects(turn, { code: 'workspace_unavailable' });
  assert.equal(await approve(card.id, 'session'), null);
  await stopped;
  assert.equal(job.mock.callCount(), 0);
  await assert.rejects(run(), AgentTurnNotSavedError);
  await studio.providers.setActiveOpenDesignWorkspace('ws_plus');
  const local = run('Please confirm before running the editor');
  const fresh = await pending(local);
  assert.notEqual(fresh.id, card.id);
  assert.equal(fresh.charge?.localOnly, true);
  await approve(fresh.id, 'session');
  await local;
  assert.equal(job.mock.callCount(), 1);
  nodeId = 'clip';
  const next = run();
  const byok = await pending(next);
  assert.equal(byok.charge?.localOnly, false);
  await approve(byok.id, 'deny');
  await next;
  assert.equal(job.mock.callCount(), 1);
});

test('OPEND-7235: losing workspace validation invalidates approval even with the same preferred ID', async t => {
  const { studio, state, run, pending, approve } = await chargeFixture(t);
  await studio.providers.setActiveOpenDesignWorkspace('ws_plus');
  const turn = run();
  const first = await pending(turn);
  assert.match(first.charge?.workspace ?? '', /Plus Studio/);
  state.workspaceStatus = 404;
  const stopped = assert.rejects(turn, { code: 'workspace_unavailable' });
  await approve(first.id, 'approve');
  await stopped;
  assert.equal((await studio.providers.getAccountStatus()).workspaceId, 'ws_plus');
  assert.equal(state.videoSubmissions.length, 0);
});

for (const availability of ['404', 'empty'] as const) {
  test('OPEND-7235: personal account can approve without a workspace list (' + availability + ')', async t => {
    const { studio, project, canvas, state, workspaces, run, pending, approve, newSession } = await chargeFixture(t);
    if (availability === '404') state.workspaceStatus = 404;
    else workspaces.splice(0);
    clearOpenDesignCaches();
    await newSession();
    const turn = run();
    const card = await pending(turn);
    assert.equal(card.charge?.workspace, undefined);
    await approve(card.id, 'approve');
    await turn;
    assert.deepEqual(state.videoSubmissions.map(s => s.workspaceId), [undefined]);
    assert.equal((await studio.store.getCanvas(project.id, canvas.id)).nodes[0].data.status, 'completed');
  });
}

for (const pinned of [false, true]) {
  test('OPEND-7235: mixed BYOK video survives ' + (pinned ? 'a workspace switch' : 'a workspace 404'), async t => {
    const { studio, project, canvas, state, run, pending, approve, newSession } = await chargeFixture(t);
    if (!pinned) state.workspaceStatus = 404;
    clearOpenDesignCaches();
    if (!pinned) await newSession();
    await studio.providers.upsertProvider({ id: 'atlascloud', apiKey: randomUUID(), enabled: true });
    await studio.store.updateNode(project.id, canvas.id, 'clip', {
      data: { providerId: pinned ? 'atlascloud' : undefined, model: 'alibaba/happywan/text-to-video' },
    });
    let turn = run();
    let card = await pending(turn);
    assert.equal(card.charge?.workspace, undefined);
    if (pinned) {
      await studio.providers.setActiveOpenDesignWorkspace('ws_free');
      const stopped = assert.rejects(turn, { code: 'workspace_unavailable' });
      assert.equal(await approve(card.id, 'approve'), null);
      await stopped;
      assert.equal(state.atlasSubmissions, 0);
      await newSession();
      turn = run();
      const fresh = await pending(turn);
      assert.notEqual(fresh.id, card.id);
      assert.equal(fresh.charge?.workspace, undefined);
      card = fresh;
    }
    await approve(card.id, 'approve');
    await turn;
    assert.equal(state.atlasSubmissions, 1);
    assert.equal(state.videoSubmissions.length, 0);
    assert.equal((await studio.store.getCanvas(project.id, canvas.id)).nodes[0].data.status, 'completed');
  });
}

test('OPEND-7241: missing or invalid actual costs retain the catalog estimate', () => {
  const model = { id: 'opendesign:happywan', providerKind: 'opendesign-account', modality: 'video',
    priceUsd: 0.045, priceUnit: 'second' } as const;
  for (const actual of [undefined, null, '', 'invalid', -1, Infinity, NaN]) {
    const actualCostUsd = extractUpstreamCostUsd({ actual_cost_usd: actual });
    assert.equal(actualCostUsd, undefined);
    assert.equal(estimateModelGenerationCostUsd(model, { durationSec: 4, actualCostUsd }), 0.18);
  }
});

for (const switchWorkspace of [false, true]) {
  test('OPEND-7235: confirmed text node ' + (switchWorkspace ? 'blocks a switch before binding' : 'uses the approved workspace'), async t => {
    const { studio, project, canvas, state, run, approve, pending } = await chargeFixture(t);
    const prompt = 'Shorten this scene description';
    await studio.store.addNode(project.id, canvas.id, {
      id: 'writing', type: 'text', data: {
        label: 'Writing', model: 'opendesign:deepseek-v4.1-flash', providerId: 'opendesign-account', mode: 'llm', prompt,
      },
    });
    state.scriptedToolCall = () => state.chatRequests.length === 1
      ? { kind: 'tool', toolName: 'opentv_run_node', args: { nodeId: 'writing' } }
      : { kind: 'text', text: 'done' };
    const execute = studio.executor.runNode.bind(studio.executor);
    const job = t.mock.method(studio.executor, 'runNode', async (...args: Parameters<typeof execute>) => {
      if (switchWorkspace) await studio.providers.setActiveOpenDesignWorkspace('ws_free');
      return execute(...args);
    });
    const turn = run('Please confirm before running the writing node');
    const card = await pending(turn);
    assert.match(card.charge?.workspace ?? '', /Plus Studio/);
    await approve(card.id, 'approve');
    if (switchWorkspace) await assert.rejects(turn, { code: 'workspace_unavailable' });
    else await turn;
    assert.equal(job.mock.callCount(), 1);
    const generations = state.chatRequests.filter(({ body }) => !body.tools && JSON.stringify(body.messages).includes(prompt));
    assert.deepEqual(generations.map(req => req.workspaceId), switchWorkspace ? [] : ['ws_plus']);
  });
}

test('OPEND-7235: switching after executor validation cannot redirect a video submission', async t => {
  const { studio, run, pending, approve, state } = await chargeFixture(t);
  const generate = studio.providers.generateVideo.bind(studio.providers);
  const submit = t.mock.method(studio.providers, 'generateVideo', async (req: Parameters<typeof generate>[0]) => {
    await studio.providers.setActiveOpenDesignWorkspace('ws_free');
    return generate(req);
  });
  const turn = run();
  await approve((await pending(turn)).id, 'approve');
  await assert.rejects(turn, { code: 'workspace_unavailable' });
  assert.equal(submit.mock.callCount(), 1);
  assert.equal(state.videoSubmissions.length, 0);
});

test('OPEND-7236: the executor rejects a resolution edit after confirmation', async t => {
  const { studio, project, canvas, run, pending, approve, state } = await chargeFixture(t);
  const execute = studio.executor.runNode.bind(studio.executor);
  const job = t.mock.method(studio.executor, 'runNode', async (...args: Parameters<typeof execute>) => {
    await studio.store.updateNode(project.id, canvas.id, 'clip', { data: { resolution: '720p' } });
    return execute(...args);
  });
  const turn = run();
  await approve((await pending(turn)).id, 'approve');
  await turn;
  assert.equal(job.mock.callCount(), 1);
  assert.equal(state.videoSubmissions.length, 0);
});

test('OPEND-7236: confirming new settings cannot authorize concurrent prompt edits', async t => {
  const { studio, project, canvas, run, pending, approve, state } = await chargeFixture(t);
  const turn = run();
  const first = await pending(turn);
  await studio.store.updateNode(project.id, canvas.id, 'clip', { data: { durationSec: 8, prompt: 'different' } });
  await approve(first.id, 'approve');
  const second = await pending(turn);
  await approve(second.id, 'approve');
  await turn;
  assert.equal(state.videoSubmissions.length, 0);
});

test('OPEND-7241: settled zero and fractional costs survive generation, take history and usage', async t => {
  const { studio, project, canvas, state, url, run } = await chargeFixture(t);
  const costs = [0, 0.0001, 0.0375, 0.015, 0.045, '0.0600'];
  for (const cost of costs) {
    state.videoCost = cost;
    await run('运行这个节点');
  }
  const { nodes } = await studio.store.getCanvas(project.id, canvas.id);
  assert.equal(state.videoSubmissions.length, 6);
  assert.deepEqual(nodes[0].data.takeHistory?.map(take => take.costUsd), costs.map(Number));
  assert.equal((await studio.store.getProject(project.id)).totalCostUsd, 0.1576);
  const { summary } = await (await fetch(url + '/api/analytics/usage')).json();
  assert.equal(summary.totalCostUsd, 0.1576);
  assert.equal(summary.settledCostUsd, 0.1576);
});

test('OPEND-7249: only an explicit count on one selected target allows extra takes', () => {
  assert.equal(requestedVideoVersions('Generate two versions', ['clip']), 2);
  assert.equal(requestedVideoVersions('请生成3个版本', ['clip']), 3);
  assert.equal(requestedVideoVersions('生成两版', ['clip', 'other']), 1);
  for (const text of ['不要生成两版', '只生成一版，不要重复下单', 'Generate two versions?', '“生成两版”', 'generate several variants']) {
    assert.equal(requestedVideoVersions(text, ['clip']), 1);
  }
});

test('OPEND-7249: a single approval still allows the user to decline the second call', async t => {
  const { state, run, approve, pending } = await chargeFixture(t);
  state.scriptedToolCall = () => ({ kind: 'tool', toolName: 'opentv_run_node', args: { nodeId: 'clip' } });
  const turn = run();
  await approve((await pending(turn)).id, 'approve');
  await approve((await pending(turn)).id, 'deny');
  await turn;
  assert.equal(state.videoSubmissions.length, 1);
});

for (const scenario of ['success', 'disconnect', 'download', 'reject', 'versions'] as const) {
  test('OPEND-7249: repeated video call after ' + scenario, async t => {
    const { studio, project, canvas, state, run, approve, pending } = await chargeFixture(t);
    state.videoFault = scenario;
    state.scriptedToolCall = () => state.chatRequests.length <= (scenario === 'versions' ? 3 : 2)
      ? { kind: 'tool', toolName: 'opentv_run_node', args: { nodeId: 'clip' } }
      : { kind: 'text', text: 'done' };
    const turn = run(scenario === 'versions' ? '请先确认再运行所选视频节点，生成两版' : '请先确认再运行所选视频节点，只生成一版，不要重复下单');
    await approve((await pending(turn)).id, 'session');
    await turn;
    const node = (await studio.store.getCanvas(project.id, canvas.id)).nodes[0];
    assert.equal(state.videoSubmissions.length, ['reject', 'versions'].includes(scenario) ? 2 : 1);
    const expected = scenario === 'disconnect' ? 0 : scenario === 'versions' ? 2 : 1;
    const saved = await studio.store.getProject(project.id);
    assert.equal(node.data.takeHistory?.length ?? 0, expected);
    assert.equal(saved.videoOrders?.length ?? 0, expected);
    assert.ok(saved.videoOrders?.every(order => order.status === 'saved') ?? !expected);
    assert.equal(saved.totalCostUsd ?? 0, 0.18 * expected);
    if (scenario === 'download') {
      assert.deepEqual(state.videoReads.filter(url => url.endsWith('/content')),
        Array(2).fill('/api/v1/media/videos/tasks/vid-task-1/content'));
    }
    if (scenario === 'versions') assert.equal(state.taskKeys.size, 2);
    if (scenario === 'disconnect') {
      assert.match(node.data.errorMessage ?? '', /Check workspace orders/);
      await assert.rejects(studio.executor.runNode(project.id, canvas.id, 'clip', { guarded: true }), /unknown/);
      assert.equal(state.videoSubmissions.length, 1);
    }
    if (scenario === 'success') {
      const last = state.chatRequests.at(-1)!.body.messages as { role: string; content: string }[];
      const replies = last.filter(message => message.role === 'tool');
      assert.equal(replies.length, 2);
      assert.ok(replies.every(message => JSON.stringify(message.content).includes(node.data.lastJobId!)));
    }
  });
}

test('OPEND-7249: a settled agent order survives repeated download failures and recovers once', async t => {
  const { studio, project, canvas, state, run, approve, pending } = await chargeFixture(t);
  state.contentStatus = 503;
  state.scriptedToolCall = () => state.chatRequests.length <= 2
    ? { kind: 'tool', toolName: 'opentv_run_node', args: { nodeId: 'clip' } }
    : { kind: 'text', text: 'done' };
  const turn = run();
  await approve((await pending(turn)).id, 'session');
  await turn;
  const read = () => studio.store.getProject(project.id);
  const settled = await read();
  assert.equal(settled.videoOrders?.length, 1);
  const order = settled.videoOrders![0];
  assert.equal(order.status, 'succeeded');
  assert.equal(settled.totalCostUsd, 0.18);
  assert.equal(state.videoSubmissions.length, 1);
  assert.equal(state.videoReads.filter(url => url.endsWith('/content')).length, 2);
  state.contentStatus = undefined;
  const reads = state.videoReads.length;
  await studio.executor.recoverVideoOrder(project.id, order.id);
  await studio.executor.recoverVideoOrder(project.id, order.id);
  assert.deepEqual(state.videoReads.slice(reads), ['/api/v1/media/videos/tasks/vid-task-1/content']);
  assert.equal(state.videoSubmissions.length, 1);
  assert.equal((await read()).totalCostUsd, 0.18);
  assert.equal((await read()).videoOrders?.[0].status, 'saved');
  const node = (await studio.store.getCanvas(project.id, canvas.id)).nodes[0];
  assert.deepEqual(node.data.takeHistory?.map(take => take.id), [order.take.id]);
});

for (const action of ['logout', 'logout then switch', 'switch without logout', 'deny', 'legacy logout'] as const) {
  test('OPEND-7254: invalidate pending card on ' + action, async t => {
    const { studio, state, url, run, approve, pending, newSession, currentSession } = await chargeFixture(t);
    if (action === 'legacy logout') {
      process.env.OPENTV_PI_AGENT = '0';
      state.scriptedToolCall = () => ({ kind: 'tool', toolName: 'run_node', args: { nodeId: 'clip' } });
    }
    const turn = run();
    const card = await pending(turn);
    const stopped = assert.rejects(turn);
    if (action !== 'switch without logout') {
      await rm(path.join(process.env.AMR_HOME!, 'config.json'));
      const { account } = await (await fetch(url + '/api/account/logout', { method: 'POST' })).json();
      assert.equal(account.signedIn, false);
    }
    if (action.includes('switch')) {
      await state.switchAccount();
      await studio.providers.setActiveOpenDesignWorkspace('ws_free');
    }
    assert.equal(await approve(card.id, action === 'deny' ? 'deny' : 'session'), null);
    await stopped;
    assert.equal(state.videoSubmissions.length, 0);
    assert.equal(state.chatAttempts, 1);
    if (action === 'logout then switch') {
      assert.equal(await currentSession(), null);
      await assert.rejects(run(), AgentTurnNotSavedError);
      assert.equal(state.chatAttempts, 1);
      await newSession();
      const next = run();
      const fresh = await pending(next);
      assert.notEqual(fresh.id, card.id);
      assert.equal(state.chatRequests.at(-1)?.workspaceId, 'ws_free');
      await approve(fresh.id, 'deny');
      await next;
    }
  });
}

test('OPEND-7254: a CLI account switch revokes session grants even in the same workspace', { timeout: 30_000 }, async t => {
  const { state, run, approve, pending, newSession, currentSession } = await chargeFixture(t);
  const first = run();
  const card = await pending(first);
  await approve(card.id, 'session');
  await first;
  // A second turn with the original login should still honor the grant.
  await run();
  assert.equal(state.videoSubmissions.length, 2);
  const attempts = state.chatAttempts;
  await state.switchAccount();
  assert.equal(await currentSession(), null);
  await assert.rejects(run(), AgentTurnNotSavedError);
  assert.equal(state.chatAttempts, attempts);
  await newSession();
  const next = run();
  const fresh = await pending(next);
  assert.notEqual(fresh.id, card.id);
  assert.equal(state.chatRequests.at(-1)?.workspaceId, state.chatRequests[0].workspaceId);
  await approve(fresh.id, 'deny');
  await next;
  assert.equal(state.videoSubmissions.length, 2);
});

test('OPEND-7254: a second click cannot approve a card while its denial checks the active login', async t => {
  const { studio, state, run, approve, pending } = await chargeFixture(t);
  const turn = run();
  const card = await pending(turn);
  const firstCheck = Promise.withResolvers<void>();
  const identity = studio.providers.getAgentSessionIdentity.bind(studio.providers);
  t.mock.method(studio.providers, 'getAgentSessionIdentity', async () => {
    await firstCheck.promise;
    return identity();
  }, { times: 1 });
  const deny = approve(card.id, 'deny');
  let duplicate;
  try {
    duplicate = await approve(card.id, 'approve');
  } finally {
    firstCheck.resolve();
  }
  await deny;
  await turn;
  assert.equal(duplicate, null);
  assert.equal(state.videoSubmissions.length, 0);
});

test('OPEND-7254: a pending card is invalid while account logout is still in progress', async t => {
  const { studio, state, url, run, approve, pending } = await chargeFixture(t);
  const entered = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const logout = studio.providers.logoutAccount.bind(studio.providers);
  t.mock.method(studio.providers, 'logoutAccount', async () => {
    entered.resolve();
    await resume.promise;
    await rm(path.join(process.env.AMR_HOME!, 'config.json'));
    return logout();
  });
  const turn = run();
  const card = await pending(turn);
  const stopped = assert.rejects(turn);
  const response = fetch(url + '/api/account/logout', { method: 'POST' });
  await entered.promise;
  try {
    assert.equal(await approve(card.id, 'approve'), null);
  } finally {
    resume.resolve();
    assert.equal((await response).status, 200);
  }
  await stopped;
  assert.equal(state.videoSubmissions.length, 0);
  assert.equal(state.chatAttempts, 1);
});

test('OPEND-7254: a login change just before video dispatch cannot charge either account', async t => {
  const { studio, state, run, approve, pending } = await chargeFixture(t);
  const generate = studio.providers.generateVideo.bind(studio.providers);
  t.mock.method(studio.providers, 'generateVideo', async (req: Parameters<typeof generate>[0]) => {
    await state.switchAccount();
    return generate(req);
  });
  const turn = run();
  await approve((await pending(turn)).id, 'session');
  await assert.rejects(turn);
  assert.equal(state.videoSubmissions.length, 0);
  assert.equal(state.chatAttempts, 1);
});

test('OPEND-7254: changing login after tool execution prevents the next model POST', async t => {
  const { studio, state, run, approve, pending } = await chargeFixture(t);
  const execute = studio.executor.runNode.bind(studio.executor);
  t.mock.method(studio.executor, 'runNode', async (...args: Parameters<typeof execute>) => {
    const result = await execute(...args);
    await state.switchAccount();
    return result;
  });
  const turn = run();
  await approve((await pending(turn)).id, 'approve');
  await assert.rejects(turn);
  assert.equal(state.videoSubmissions.length, 1);
  assert.equal(state.chatAttempts, 1);
});

for (const code of ['video_concurrency_limit_exceeded', 'tier_limit_exceeded'] as const) {
  test('OPEND-7245: classify video 429 ' + code + ' and allow retry', async t => {
    const { studio, project, canvas, state, run, approve, pending } = await chargeFixture(t);
    state.videoFault = code;
    const turn = run();
    await approve((await pending(turn)).id, 'session');
    await turn;
    const node = async () => (await studio.store.getCanvas(project.id, canvas.id)).nodes[0];
    assert.doesNotMatch((await node()).data.errorMessage ?? '', /HTTP|\{/);
    assert.equal((await node()).data.errorCode, code);
    await assert.rejects(pollJob(
      async (route, init) => (await studio.app.request('/api' + route, init)).json(),
      `/projects/${project.id}/canvases/${canvas.id}/run`,
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ all: true }) },
    ), (error: unknown) => {
      assert.ok(error instanceof ApiError);
      assert.equal(error.status, 429);
      assert.equal(classifyNodeError(error), code);
      assert.doesNotMatch(error.message, /HTTP|\{/);
      return true;
    });
    const concurrency = code === 'video_concurrency_limit_exceeded';
    assert.match(mediaLimitMessage(code, true)!, concurrency ? /并发已满.*未扣费.*完成后重试/ : /套餐.*未扣费/);
    assert.match(mediaLimitMessage(code, false)!, concurrency ? /Wait.*retry.*No charge/ : /plan.*No charge/);
    assert.equal((await node()).data.errorCode, code);
    state.videoFault = undefined;
    await run();
    assert.equal((await node()).data.takeHistory?.length, 1);
    assert.equal(state.videoSubmissions.length, 3);
  });
}

test('OPEND-7358: billing follows the selected role, including shared personal workspaces', async t => {
  const executablePath = resolveChromePath();
  if (!executablePath || !existsSync(path.join(WEB_DIST_DIR, 'index.html'))) return t.skip('Requires build and Chrome');
  const { runtime, studio, url, workspaces } = await createTv104Fixture(t);
  const shared = workspaces.find(w => w.workspaceId === 'ws_go')!;
  shared.role = 'member';
  shared.workspaceName = 'Shared Studio';
  await studio.providers.setActiveOpenDesignWorkspace(shared.workspaceId);
  const browser = await runtime.launchBrowser({ executablePath, headless: true, args: ['--no-sandbox', '--disable-gpu'] });
  const page = await browser.newPage();
  page.setDefaultTimeout(15_000);
  await page.setViewport({ width: 1440, height: 900 });
  await page.evaluateOnNewDocument(() => localStorage.setItem('od.opentv.v1.locale', 'zh-CN'));
  await page.goto(url + '/settings/usage');
  const select = '[data-testid="usage-workspace-select"]';
  const notice = '[data-testid="billing-owner-notice"]';
  const balance = '[data-testid="usage-cloud-balance"]';
  const text = (selector: string) => page.$eval(selector, el => el.textContent?.trim());
  await page.waitForSelector(balance);
  assert.equal(await text(balance), '$25.0000');
  assert.match(await text('[data-testid="settings-usage-plan-label"]') ?? '', /Go/);
  assert.equal(await page.$('a[data-testid^="settings-subscription-"]'), null);
  assert.equal(await text(select), '个人 · 成员 · Shared Studio');
  await page.click(notice);
  await page.waitForFunction(() => document.body.innerText.includes('如需充值或管理订阅，请联系工作区所有者'));
  await page.click('.otv-sc-row:has([data-testid="settings-usage-plan-label"]) button');
  await page.waitForSelector('[data-testid="pricing-modal"]');
  assert.match(await text('.otv-member-status-pill') ?? '', /Go/);
  assert.equal(await page.$('a[data-testid^="pricing-modal-"]'), null);
  assert.match(await text('[data-testid="pricing-modal"] ' + notice) ?? '', /请联系工作区所有者/);
  await page.click('.otv-modal-header button');

  await page.click(select);
  const owner = '[data-testid="usage-workspace-select-option-ws_plus"]';
  await page.waitForSelector(owner, { visible: true });
  assert.match(await text(owner) ?? '', /所有者/);
  assert.match(await text('[data-testid="usage-workspace-select-option-ws_free"]') ?? '', /团队.*成员/);
  await page.click(owner);
  for (const action of ['plans', 'recharge']) {
    await page.waitForSelector(`a[data-testid="settings-subscription-${action}-link"][href*="workspaceId=ws_plus"]`);
  }
  assert.equal(await page.$(notice), null);
  await page.locator(select).click();
  await page.locator('[data-testid="usage-workspace-select-option-ws_go"]').click();
  await page.waitForSelector(notice);
  assert.equal(await page.$('a[data-testid^="settings-subscription-"]'), null);
  await page.click('[data-testid="settings-nav-account"]');
  await page.waitForSelector('[data-testid="account-workspace-select"]');
  assert.equal(await page.$('a[data-testid="settings-opendesign-go-link"]'), null);
  assert.match(await text(notice) ?? '', /请联系工作区所有者/);
});

test('OPEND-7210: pricing links follow the verified workspace from canvas and settings', async t => {
  const executablePath = resolveChromePath();
  if (!executablePath || !existsSync(path.join(WEB_DIST_DIR, 'index.html'))) return t.skip('Requires build and Chrome');
  const { runtime, studio, url, workspaces } = await createTv104Fixture(t);
  // Exercise the destinations for users who can manage all three plans.
  workspaces.find(w => w.workspaceId === 'ws_free')!.role = 'owner';
  const { project, canvas } = await studio.store.createProject({ name: 'Billing' });
  const browser = await runtime.launchBrowser({ executablePath, headless: true, args: ['--no-sandbox', '--disable-gpu'] });
  const page = await browser.newPage();
  page.setDefaultTimeout(15_000);
  for (const workspaceId of ['ws_plus', 'ws_free', 'ws_go']) {
    await studio.providers.setActiveOpenDesignWorkspace(workspaceId);
    await page.goto(url + '/projects/' + project.id + '/canvas/' + canvas.id);
    await page.locator('[data-testid="canvas-cost-pill"]').click();
    await page.locator('[data-testid="canvas-billing-popover"] .otv-row1-billing-action-btn:nth-child(2)').click();
    const check = async (id: string, billing: string) => {
      const link = await page.waitForSelector('a[data-testid="' + id + '"]');
      const href = new URL(await link!.evaluate(el => (el as HTMLAnchorElement).href));
      assert.deepEqual(Object.fromEntries(href.searchParams), { billing, workspaceId });
    };
    await check('settings-opendesign-go-link', 'plan');
    await page.locator('[data-testid="settings-nav-usage"]').click();
    await check('settings-subscription-plans-link', 'plan');
    await check('settings-subscription-recharge-link', 'recharge');
    await page.locator('.otv-sc-row:has([data-testid="settings-usage-plan-label"]) button').click();
    await check('pricing-modal-upgrade-link', 'plan');
    await check('pricing-modal-recharge-link', 'recharge');
  }
  for (const workspace of workspaces) workspace.memberStatus = 'expired';
  await studio.providers.getAccountStatus(true);
  await page.reload();
  await page.waitForSelector('[data-testid="settings-subscription-plans-link"][disabled]');
  assert.equal(await page.$('a[data-testid="settings-subscription-plans-link"]'), null);
});

for (const scenario of ['control', 'switch', 'revoked', 'expired'] as const) {
  test('OPEND-7211: chained and queued workflow requests, ' + scenario, async t => {
    const { studio, state, workspaces } = await createTv104Fixture(t);
    await studio.providers.setActiveOpenDesignWorkspace('ws_go');
    const { project, canvas } = await studio.store.createProject({ name: 'Bound workflow' });
    for (const id of ['first', 'second', 'queued']) {
      await studio.store.addNode(project.id, canvas.id, {
        id, type: 'text',
        data: { label: id, nodeType: 'text', status: 'idle', model: 'opendesign:deepseek-v4.1-flash',
          providerId: 'opendesign-account', mode: 'llm', prompt: 'write a motion prompt' },
      });
    }
    await studio.store.connectNodes(project.id, canvas.id, { source: 'first', target: 'second' });
    state.beforeChatResponse = async () => {
      if (state.chatRequests.length !== 1) return;
      if (scenario === 'switch') await studio.providers.setActiveOpenDesignWorkspace('ws_free');
      if (scenario === 'revoked') workspaces.pop();
      if (scenario === 'expired') workspaces.at(-1)!.memberStatus = 'expired';
    };
    const run = studio.executor.runWorkflow(project.id, canvas.id, { all: true, concurrency: 1 });
    const blocked = scenario === 'revoked' || scenario === 'expired';
    if (blocked) await assert.rejects(run, /original workspace/);
    else assert.equal((await run).job.status, 'completed');
    assert.deepEqual(state.chatRequests.map(r => r.workspaceId),
      blocked ? ['ws_go'] : ['ws_go', 'ws_go', 'ws_go']);
    if (scenario === 'switch') assert.equal((await studio.providers.getAccountStatus()).workspaceId, 'ws_free');
  });
}

test('OPEND-7211: BYOK nodes and workflows ignore unavailable and expired workspaces with or without UI scope', async t => {
  const { studio, apiUrl, url, workspaces, state } = await createTv104Fixture(t);
  await studio.providers.upsertProvider({ id: 'opendesign-account', kind: 'opendesign-account', enabled: false });
  await studio.providers.upsertProvider({
    id: 'byok', kind: 'openai-compatible', enabled: true, baseUrl: apiUrl + '/byok/v1', apiKey: randomUUID(),
  });
  const { project, canvas } = await studio.store.createProject({ name: 'Local billing' });
  await studio.store.addNode(project.id, canvas.id, {
    id: 'text', type: 'text',
    data: { label: 'BYOK', nodeType: 'text', status: 'idle', model: 'byok-text',
      providerId: 'byok', mode: 'llm', prompt: 'a test' },
  });
  const selected = await studio.providers.setActiveOpenDesignWorkspace('ws_go');
  const base = url + '/api/projects/' + project.id + '/canvases/' + canvas.id;
  const run = async (scope?: string) => {
    const before = state.workspaceProbes;
    for (const action of ['/nodes/text/run', '/run']) {
      const response = await fetch(base + action + '?wait=1', {
        method: 'POST', headers: { 'Content-Type': 'application/json', ...(scope ? { 'X-OpenTV-Account-Scope': scope } : {}) },
        body: JSON.stringify(action === '/run' ? { all: true } : {}),
      });
      assert.equal(response.status, 200);
      assert.equal((await response.json()).job.status, 'completed');
    }
    assert.equal(state.workspaceProbes, before);
  };
  state.workspaceStatus = 503;
  invalidateOpenDesignStatusCache();
  await run();
  await run(selected.accountScope);
  clearOpenDesignCaches();
  await run(selected.accountScope);
  await run((await studio.providers.getAccountStatus(true)).accountScope);
  state.workspaceStatus = undefined;
  workspaces.at(-1)!.memberStatus = 'expired';
  await run((await studio.providers.getAccountStatus(true)).accountScope);
});

for (const channel of ['AtlasCloud', 'OpenAI-compatible'] as const) {
  test(`OPEND-7211: unpinned ${channel} images run in hybrid mode when OpenDesign is unavailable or revoked`, async t => {
    const { studio, apiUrl, url, state, workspaces } = await createTv104Fixture(t);
    const atlas = channel === 'AtlasCloud';
    const model = atlas ? 'google/nano-banana-3/text-to-image' : 'gpt-image-1';
    await studio.providers.upsertProvider(atlas ? {
      id: 'atlascloud', kind: 'atlascloud', enabled: true, baseUrl: apiUrl + '/atlas', apiKey: randomUUID(),
    } : {
      id: 'byok', kind: 'openai-compatible', enabled: true, baseUrl: apiUrl + '/byok/v1', apiKey: randomUUID(),
      defaultImageModel: model,
    });
    await studio.providers.setActiveOpenDesignWorkspace('ws_free');
    for (const outage of [true, false]) {
      state.workspaceStatus = outage ? 503 : undefined;
      if (!outage) workspaces.splice(1);
      const status = await studio.providers.getAccountStatus(true);
      assert.equal(status.mode, 'hybrid');
      for (const action of ['/nodes/image/run', '/run']) {
        const { project, canvas } = await studio.store.createProject({ name: 'Hybrid' });
        await studio.store.addNode(project.id, canvas.id, {
          id: 'image', type: 'image', data: { label: 'Image', nodeType: 'image', status: 'idle',
            mode: 'text-to-image', model, prompt: 'waves' },
        });
        const response = await fetch(url + '/api/projects/' + project.id + '/canvases/' + canvas.id + action + '?wait=1', {
          method: 'POST', headers: { 'Content-Type': 'application/json', 'X-OpenTV-Account-Scope': status.accountScope! },
          body: JSON.stringify(action === '/run' ? { all: true } : {}),
        });
        assert.equal(response.status, 200);
        assert.equal((await response.json()).job.status, 'completed');
      }
    }
    assert.equal(atlas ? state.atlasImages : state.compatibleImages, 4);
    assert.equal(state.imageSubmissions.length, 0);
  });
}

async function cloudTextRun(t: TestContext) {
  const fixture = await createTv104Fixture(t);
  const { studio, url } = fixture;
  const { project, canvas } = await studio.store.createProject({ name: 'Cloud text' });
  await studio.store.addNode(project.id, canvas.id, {
    id: 'text', type: 'text', data: { label: 'Text', nodeType: 'text', status: 'idle',
      model: 'opendesign:deepseek-v4.1-flash', providerId: 'opendesign-account', mode: 'llm', prompt: 'a test' },
  });
  const run = async () => fetch(url + '/api/projects/' + project.id + '/canvases/' + canvas.id + '/run?wait=1', {
    method: 'POST', headers: { 'Content-Type': 'application/json',
      'X-OpenTV-Account-Scope': (await studio.providers.getAccountStatus()).accountScope! },
    body: JSON.stringify({ all: true }),
  });
  return { ...fixture, run };
}

test('OPEND-7211: personal accounts without workspaces bind to no header, never to a new workspace', async t => {
  const { studio, state, workspaces, run } = await cloudTextRun(t);
  await studio.providers.getAccountStatus(true);
  const removed = workspaces.splice(0);
  assert.equal((await run()).status, 409, 'a previously bound workspace cannot turn into a personal run');
  for (const code of [404, undefined]) {
    state.workspaceStatus = code;
    assert.equal((await studio.providers.getAccountStatus(true)).personalWithoutWorkspace, true);
    assert.equal((await run()).status, 200);
  }
  state.workspaceStatus = 503;
  assert.equal((await run()).status, 409);
  state.workspaceStatus = undefined;
  workspaces.push(...removed);
  assert.equal((await run()).status, 409);
  for (const workspace of workspaces) workspace.memberStatus = 'expired';
  const expired = await studio.providers.getAccountStatus(true);
  assert.equal(expired.personalWithoutWorkspace, undefined);
  assert.equal((await run()).status, 409);
  assert.deepEqual(state.chatRequests.map(r => r.workspaceId), [undefined, undefined]);
});

test('OPEND-7210/7211: after team revocation confirm the only remaining workspace in Settings before checkout and generation', async t => {
  const executablePath = resolveChromePath();
  if (!executablePath || !existsSync(path.join(WEB_DIST_DIR, 'index.html'))) return t.skip('Requires build and Chrome');
  const { studio, state, workspaces, run, runtime, url } = await cloudTextRun(t);
  await studio.providers.setActiveOpenDesignWorkspace('ws_free');
  state.workspaceStatus = 503;
  assert.equal((await studio.providers.getAccountStatus(true)).workspaceConfirmationRequired, undefined);
  state.workspaceStatus = undefined;
  workspaces.splice(1);
  await studio.providers.getAccountStatus(true);
  assert.equal((await run()).status, 409);
  assert.equal(state.chatRequests.length, 0);
  const browser = await runtime.launchBrowser({ executablePath, headless: true, args: ['--no-sandbox', '--disable-gpu'] });
  const page = await browser.newPage();
  page.setDefaultTimeout(12000);
  await page.goto(url + '/settings/account');
  await page.waitForSelector('[data-testid="settings-opendesign-go-link"][disabled]');
  const confirm = page.locator('[data-testid="confirm-billing-workspace"]');
  await confirm.click();
  await page.waitForSelector('a[data-testid="settings-opendesign-go-link"][href*="workspaceId=ws_plus"]');
  assert.equal((await run()).status, 200);
  assert.deepEqual(state.chatRequests.map(r => r.workspaceId), ['ws_plus']);
});

test('OPEND-7211: loss of membership returns workspace_unavailable instead of provider setup', async t => {
  const { studio, url, workspaces, state } = await createTv104Fixture(t);
  const { project, canvas } = await studio.store.createProject({ name: 'Revocation' });
  await studio.store.addNode(project.id, canvas.id, {
    id: 'text', type: 'text', data: { label: 'Text', nodeType: 'text', status: 'idle',
      model: 'opendesign:deepseek-v4.1-flash', providerId: 'opendesign-account', mode: 'llm', prompt: 'a test' },
  });
  const { accountScope } = await studio.providers.setActiveOpenDesignWorkspace('ws_go');
  workspaces.pop();
  const expectBlocked = async (scope?: string) => {
    for (const action of ['/nodes/text/run', '/run']) {
      const response = await fetch(url + '/api/projects/' + project.id + '/canvases/' + canvas.id + action + '?wait=1', {
        method: 'POST', headers: { 'Content-Type': 'application/json', ...(scope ? { 'X-OpenTV-Account-Scope': scope } : {}) },
        body: JSON.stringify(action === '/run' ? { all: true } : {}),
      });
      assert.equal(response.status, 409);
      assert.equal((await response.json()).code, 'workspace_unavailable');
    }
  };
  await expectBlocked(accountScope);
  clearOpenDesignCaches();
  await expectBlocked(accountScope);
  // Account refresh may display a default. It does not replace the persisted selection for a run.
  const fallback = await studio.providers.getAccountStatus(true);
  assert.equal(fallback.activeWorkspace?.workspaceId, 'ws_plus');
  assert.ok(fallback.accountScope);
  await expectBlocked(fallback.accountScope);
  await expectBlocked();
  assert.equal(state.chatRequests.length, 0);
});

test('OPEND-7211: an unconfirmed fallback cannot submit a pinned OpenDesign image', async t => {
  const { studio, workspaces, state, url } = await createTv104Fixture(t);
  const { project, canvas } = await studio.store.createProject({ name: 'Pending workspace' });
  await studio.store.addNode(project.id, canvas.id, {
    id: 'image', type: 'image', data: { label: 'Image', nodeType: 'image', status: 'idle', mode: 'text-to-image',
      providerId: 'opendesign-account', model: 'opendesign:nano-banana-3', prompt: 'waves' },
  });
  await studio.providers.setActiveOpenDesignWorkspace('ws_free');
  workspaces.splice(1);
  const pending = await studio.providers.getAccountStatus(true);
  assert.equal(pending.workspaceConfirmationRequired, true);
  state.rejectMedia = [];
  const response = await fetch(url + '/api/projects/' + project.id + '/canvases/' + canvas.id + '/nodes/image/run?wait=1', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-OpenTV-Account-Scope': pending.accountScope! }, body: '{}',
  });
  assert.deepEqual(state.rejectMedia, []);
  assert.equal((await response.json()).code, 'workspace_unavailable');
});

test('OPEND-7211: queued HTTP workflow keeps image, video and audio on the submitting workspace', async t => {
  const { studio, url, state } = await createTv104Fixture(t);
  const { project, canvas } = await studio.store.createProject({ name: 'Queued media' });
  for (const [type, model, mode] of [
    ['image', 'nano-banana-3', 'text-to-image'],
    ['video', 'happywan', 'text-to-video'],
    ['audio', 'byteplus-tts-2', 'text-to-speech'],
  ] as const) {
    await studio.store.addNode(project.id, canvas.id, {
      id: type, type,
      data: { label: type, nodeType: type, status: 'idle', model: 'opendesign:' + model,
        providerId: 'opendesign-account', mode, prompt: 'a test', durationSec: 4, voiceId: 'zh_female_1' },
    });
  }
  const start = Promise.withResolvers<void>();
  const done = Promise.withResolvers<void>();
  const execute = studio.executor.runWorkflow.bind(studio.executor);
  t.mock.method(studio.executor, 'runWorkflow', async (...args: Parameters<typeof execute>) => {
    await start.promise;
    try {
      return await execute(...args);
    } finally {
      done.resolve();
    }
  });
  // Record only the submission boundary. Reject each request so no media needs to be produced.
  state.rejectMedia = [];
  const response = await fetch(url + '/api/projects/' + project.id + '/canvases/' + canvas.id + '/run', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ all: true, stopOnError: false }),
  });
  assert.equal(response.status, 202);
  const foreground = await studio.providers.setActiveOpenDesignWorkspace('ws_free');
  start.resolve();
  await done.promise;
  const after = await studio.providers.getAccountStatus();
  assert.equal(after.workspaceId, 'ws_free');
  assert.equal(after.accountScope, foreground.accountScope);
  assert.deepEqual(state.rejectMedia.sort(), [
    '/api/v1/media/audio/speech:ws_plus',
    '/api/v1/media/images/generations:ws_plus',
    '/api/v1/media/videos/tasks:ws_plus',
  ]);
});

test('OPEND-7222: quote the active workspace and submitted spec without generating or reusing stale prices', async t => {
  const { studio, url, state } = await createTv104Fixture(t);
  const { accountScope } = await studio.providers.getAccountStatus();
  const quote = async (duration: number, resolution = '1080p', scope = accountScope) => {
    const response = await fetch(`${url}/api/models/estimate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-OpenTV-Account-Scope': scope! },
      body: JSON.stringify({ model: 'opendesign:magi-2', duration, resolution, aspectRatio: '9:16', generateAudio: false }),
    });
    assert.equal(response.status, 200);
    return (await response.json()).costUsd;
  };
  assert.equal(await quote(4, ' 1080P '), 0.32);
  assert.equal(await quote(5), 0.4);
  assert.equal(await quote(4, '720p'), 0.2);
  assert.equal(await quote(4, '2160p'), null);
  assert.deepEqual(state.estimates[0], {
    mode: 'exact', model: 'magi-2', operation: 'generations', input_images: 0, has_video_input: false,
    resolution: '1080p', duration: 4, ratio: '9:16',
  });
  state.estimateRange = true;
  assert.equal(await quote(5), null);
  state.estimateRange = false;
  for (const status of [201, 403, 500]) {
    state.estimateStatus = status;
    assert.equal(await quote(4), null);
  }
  state.estimateStatus = 200;
  assert.equal(await studio.providers.estimateMediaCostUsd({
    model: 'opendesign:gpt-image-2', resolution: ' 2k ', aspectRatio: '1:1',
  }, accountScope), undefined);
  const image = state.estimates.at(-1)!;
  assert.deepEqual([image.model, image.resolution, image.size], ['gpt-image-2', '2K', '2K']);
  assert.equal(await quote(4, '1080p', 'stale'), null);
  await studio.providers.setActiveOpenDesignWorkspace('ws_free');
  assert.equal(await quote(5), null);
  assert.equal(state.estimates.length, 8);
  assert.equal(state.videoSubmissions.length + state.imageSubmissions.length, 0);
});

test('OPEND-7222: Magi-2 dock follows duration changes and clears the last quote on failure', async t => {
  const executablePath = resolveChromePath();
  if (!executablePath || !existsSync(path.join(WEB_DIST_DIR, 'index.html'))) return t.skip('Requires build and Chrome');
  const { runtime, studio, url, state } = await createTv104Fixture(t);
  const browser = await runtime.launchBrowser({ executablePath, headless: true, args: ['--no-sandbox', '--disable-gpu'] });
  const openDock = async (model: string, providerId: string) => {
    const { project, canvas } = await studio.store.createProject({ name: `Magi-2 ${providerId}` });
    await studio.store.addNode(project.id, canvas.id, {
      id: 'video', type: 'video', position: { x: 240, y: 180 },
      data: { label: '视频', nodeType: 'video', status: 'idle', model, providerId,
        mode: 'text-to-video', prompt: 'waves', aspectRatio: '9:16', resolution: '1080p', durationSec: 4 },
    });
    const page = await browser.newPage();
    await page.setRequestInterception(true);
    page.on('request', request => new URL(request.url()).pathname === '/api/agents'
      ? request.respond({ contentType: 'application/json', body: '{"agents":[]}' })
      : request.continue());
    await page.goto(`${url}/projects/${project.id}/canvas/${canvas.id}`);
    await page.waitForSelector('.react-flow__node[data-id="video"]');
    await page.$eval('.react-flow__node[data-id="video"]', element => (element as HTMLElement).click());
    return page;
  };
  const page = await openDock('opendesign:magi-2', 'opendesign-account');
  const expectCost = (cost: string | null) => page.waitForFunction(
    text => document.querySelector('[data-testid="dock-run-btn"]')?.textContent?.trim() === '生成' &&
      (document.querySelector('.otv-dock-cost')?.textContent ?? null) === text, {}, cost);
  await expectCost('~$0.320');
  await page.locator('[data-testid="dock-params-btn"]').click();
  await page.locator('button.otv-chip::-p-text(5s)').click();
  await expectCost('~$0.400');
  state.estimateStatus = 500;
  const failed = page.waitForResponse(response => response.url().endsWith('/api/models/estimate'));
  await page.locator('button.otv-chip::-p-text(4s)').click();
  assert.deepEqual(await (await failed).json(), { costUsd: null });
  await expectCost(null);
  await page.close();
  state.mediaStatus = 403;
  clearOpenDesignCaches();
  const reopened = await openDock('sand-ai/magi-2/text-to-video', 'atlascloud');
  await reopened.waitForSelector('[data-testid="dock-catalog-error-notice"]');
  assert.equal(await reopened.$eval('[data-testid="dock-run-btn"]', button => button.textContent?.trim()), '目录加载失败');
  assert.equal(await reopened.$('.otv-dock-cost'), null);
  assert.equal(state.videoSubmissions.length, 0);
});

test('OPEND-7217: Free MCP and canvas use exact workspace quotes only for missing fixed-spec Lite rates', async t => {
  const { studio, home, state, url } = await createTv104Fixture(t);
  state.freeModels = [
    { model: 'happywan-lite', kind: 'video', description: '', capabilities: {
      resolutions: { values: ['480p'] }, durations: { values: [5] },
    } },
    { model: 'nano-banana-3-lite', kind: 'image', description: '', capabilities: { sizes: { values: ['1K'] } } },
  ];
  await studio.providers.setActiveOpenDesignWorkspace('ws_free');
  const deps = createDefaultMcpDeps({ projectsRoot: path.join(home, 'projects'), configPath: studio.providers.configPath });
  const list = async () => {
    const result = await callOpenTvMcpTool('opentv_list_models', { providerId: 'opendesign-account', refresh: true }, deps);
    const models = result.structuredContent!.models as ModelDescriptor[];
    return models.filter(model => model.modality !== 'text');
  };
  const models = await list();
  assert.deepEqual(models.map(model => model.id).sort(), ['opendesign:happywan-lite', 'opendesign:nano-banana-3-lite']);
  const video = models.find(model => model.modality === 'video')!;
  const image = models.find(model => model.modality === 'image')!;
  assert.deepEqual([video.priceUsd, video.priceUnit], [0.002, 'second']);
  assert.equal(quoteModelGenerationCostUsd(image), 0.001);
  assert.equal(quoteModelGenerationCostUsd(video, { resolution: '480P', durationSec: 5 }), 0.01);
  assert.equal(quoteModelGenerationCostUsd(video, { resolution: '720p', durationSec: 5 }), undefined);
  assert.equal(quoteModelGenerationCostUsd(video, { durationSec: 10 }), undefined);
  const api = await (await fetch(`${url}/api/models?providerId=opendesign-account`)).json();
  for (const model of models) {
    const row = api.models.find((item: ModelDescriptor) => item.id === model.id);
    assert.equal(row.priceUsd, model.priceUsd);
    assert.deepEqual(row.priceUsdByResolution, model.priceUsdByResolution);
  }
  assert.deepEqual(state.estimates.sort((left, right) => String(left.model).localeCompare(String(right.model))), [
    { model: 'happywan-lite', mode: 'exact', resolution: '480p', duration: 5 },
    { model: 'nano-banana-3-lite', mode: 'exact', resolution: '1K', size: '1K' },
  ]);
  state.mediaStatus = 503;
  const stale = await list();
  assert.equal(stale.length, 2);
  for (const model of stale) {
    assert.equal(model.priceUnit, undefined);
    assert.equal(model.priceUsdByResolution, undefined);
    assert.equal(model.priceUsd, undefined);
    assert.equal(model.priceLabel, 'TBD');
  }
  state.mediaStatus = 200;
  state.estimateStatus = 503;
  for (const model of await list()) {
    assert.equal(model.priceUsd, undefined);
    assert.equal(model.priceLabel, 'TBD');
    assert.equal(quoteModelGenerationCostUsd(model), undefined);
    assert.equal(model.available, true);
  }
  await studio.providers.setActiveOpenDesignWorkspace('ws_plus');
  assert.equal((await list()).find(model => model.id === 'opendesign:happywan')!.priceUsd, 0.045);
  assert.equal(state.estimates.length, 4);
  assert.deepEqual([...state.imageSubmissions, ...state.videoSubmissions], []);
});

test('OPEND-7217: a fixed Lite workspace quote overrides conflicting description text', async t => {
  const { studio, state } = await createTv104Fixture(t);
  state.freeModels = [
    { ...FREE_MEDIA_MODELS[0], capabilities: { resolutions: { values: ['480p'] }, durations: { values: [5] } } },
    { ...FREE_MEDIA_MODELS[1], capabilities: { sizes: { values: ['1K'] } } },
  ];
  await studio.providers.setActiveOpenDesignWorkspace('ws_free');
  const list = () => studio.providers.listModels({ providerId: 'opendesign-account', refresh: true });
  const models = await list();
  assert.equal(models.find(model => model.modality === 'image')!.priceUsd, 0.001);
  assert.equal(models.find(model => model.modality === 'video')!.priceUsd, 0.002);
  assert.doesNotMatch(JSON.stringify(models), /\$0\.02\/s|\$0\.008\/image/);
  state.mediaStatus = 503;
  assert.doesNotMatch(JSON.stringify(await list()), /\$0\.02\/s|\$0\.008\/image/);
  state.mediaStatus = 200;
  state.estimateRange = true;
  assert.ok((await list()).every(model => model.priceUsd === undefined));
  state.estimateRange = false;
  state.estimateStatus = 403;
  assert.ok((await list()).every(model => model.priceUsd === undefined));
  assert.equal(state.estimates.length, 6);
});

test('OPEND-7191: Plus -> Free blocks workspace-absent opendesign:happywan while Lite exists, preserves draft, recovers on Plus, and isolates media_catalog_failed', async (t) => {
  const { studio, url, state } = await createTv104Fixture(t);
  const { project, canvas } = await studio.store.createProject({ name: 'TV-104 Server Guard' });

  // 1. In Plus workspace, opendesign:happywan resolves and node draft is created.
  const plusResolved = await studio.providers.resolveModel('opendesign:happywan', 'video', 'opendesign-account', undefined, {
    mode: 'text-to-video',
  });
  assert.equal(plusResolved.model.id, 'opendesign:happywan');
  assert.equal(plusResolved.provider.kind, 'opendesign-account');

  const { node: draftNode } = await studio.store.addNode(project.id, canvas.id, {
    id: 'vid-happywan',
    type: 'video',
    data: {
      label: 'HappyWan 标准版',
      nodeType: 'video',
      status: 'idle',
      model: 'opendesign:happywan',
      providerId: 'opendesign-account',
      mode: 'text-to-video',
      prompt: 'red ball rolls to the right, no text',
      aspectRatio: '9:16',
      resolution: '480p',
      durationSec: 4,
    },
  });

  const { node: textUpstream } = await studio.store.addNode(project.id, canvas.id, {
    id: 'txt-seed',
    type: 'text',
    data: {
      label: 'Script Prompt',
      nodeType: 'text',
      status: 'idle',
      model: 'opendesign:deepseek-v4.1-flash',
      providerId: 'opendesign-account',
      mode: 'llm',
      prompt: 'write a motion prompt',
    },
  });
  await studio.store.connectNodes(project.id, canvas.id, { source: textUpstream.id, target: draftNode.id });

  // 2. Switch workspace to Free (only opendesign:happywan-lite & opendesign:nano-banana-3-lite; 0 audio).
  const switched = await studio.providers.setActiveOpenDesignWorkspace('ws_free');
  assert.equal(switched.workspaceId, 'ws_free');

  // Specific unavailable video model throws ModelUnavailableError naming HappyWan Lite & workspace switch.
  await assert.rejects(
    () =>
      studio.providers.resolveModel('opendesign:happywan', 'video', 'opendesign-account', undefined, {
        mode: 'text-to-video',
      }),
    (err: unknown) => {
      assert.ok(err instanceof ModelUnavailableError);
      assert.equal(err.modelId, 'opendesign:happywan');
      assert.match(err.message, /opendesign:happywan-lite/);
      assert.match(err.message, /HappyWan Lite/);
      assert.match(err.message, /工作区|workspace/i);
      return true;
    },
  );

  // Same for standard image model when Free only has Lite image.
  await assert.rejects(
    () => studio.providers.resolveModel('opendesign:nano-banana-3', 'image'),
    (err: unknown) => {
      assert.ok(err instanceof ModelUnavailableError);
      assert.equal(err.modelId, 'opendesign:nano-banana-3');
      assert.match(err.message, /opendesign:nano-banana-3-lite/);
      return true;
    },
  );

  // Entirely missing modality (audio in Free) still reports NoAccountModelError.
  await assert.rejects(
    () => studio.providers.resolveModel('opendesign:byteplus-tts-2', 'audio'),
    (err: unknown) => err instanceof NoAccountModelError && err.modality === 'audio',
  );

  // Direct generateVideo rejects before hitting /api/v1/media/videos/tasks.
  await assert.rejects(
    () =>
      studio.providers.generateVideo({
        model: 'opendesign:happywan',
        providerId: 'opendesign-account',
        mode: 'text-to-video',
        prompt: 'red ball rolls to the right, no text',
      }),
    ModelUnavailableError,
  );
  assert.equal(state.videoSubmissions.length, 0);

  // WorkflowExecutor.runNode rejects BEFORE mutating node status or submitting outbound video task.
  await assert.rejects(
    () => studio.executor.runNode(project.id, canvas.id, draftNode.id),
    ModelUnavailableError,
  );
  assert.equal(state.videoSubmissions.length, 0);
  const afterRunNode = (await studio.store.getCanvas(project.id, canvas.id)).nodes.find((n) => n.id === draftNode.id)!;
  assert.equal(afterRunNode.data.status, 'idle');
  assert.equal(afterRunNode.data.model, 'opendesign:happywan');
  assert.equal(afterRunNode.data.prompt, 'red ball rolls to the right, no text');
  assert.equal(afterRunNode.data.errorMessage, undefined);

  // HTTP /run?wait=1 returns 400 model_unavailable with 0 outbound submissions and preserves draft.
  const httpRun = await fetch(
    `${url}/api/projects/${project.id}/canvases/${canvas.id}/nodes/${draftNode.id}/run?wait=1`,
    { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' },
  );
  assert.equal(httpRun.status, 400);
  const httpBody = (await httpRun.json()) as { code?: string; modelId?: string; error?: string };
  assert.equal(httpBody.code, 'model_unavailable');
  assert.equal(httpBody.modelId, 'opendesign:happywan');
  assert.match(httpBody.error ?? '', /opendesign:happywan-lite/);
  assert.equal(state.videoSubmissions.length, 0);

  // WorkflowExecutor.runWorkflow fails fast BEFORE running upstream Text node (0 chat & 0 video calls).
  await assert.rejects(
    () => studio.executor.runWorkflow(project.id, canvas.id, { all: true }),
    ModelUnavailableError,
  );
  assert.equal(state.chatRequests.length, 0);
  assert.equal(state.videoSubmissions.length, 0);

  // 3. media_catalog_failed (HTTP 503) is NOT misclassified as ModelUnavailableError or NoAccountModelError.
  clearOpenDesignCaches();
  state.mediaStatusByWorkspace.ws_free = 503;
  const degraded = await studio.providers.resolveModel('opendesign:happywan', 'video', 'opendesign-account');
  assert.equal(degraded.model.id, 'opendesign:happywan');
  assert.equal(degraded.provider.kind, 'opendesign-account');
  state.mediaStatusByWorkspace.ws_free = undefined;
  clearOpenDesignCaches();

  // 4. Switching back to Plus restores execution immediately without changing node model.
  const backToPlus = await studio.providers.setActiveOpenDesignWorkspace('ws_plus');
  assert.equal(backToPlus.workspaceId, 'ws_plus');
  const ranOnPlus = await studio.executor.runNode(project.id, canvas.id, draftNode.id);
  assert.equal(ranOnPlus.node.data.status, 'completed');
  assert.equal(ranOnPlus.node.data.model, 'opendesign:happywan');
  assert.equal(state.videoSubmissions.length, 1);
  assert.equal(state.videoSubmissions[0]!.model, 'happywan');
  assert.equal(state.videoSubmissions[0]!.workspaceId, 'ws_plus');

  // 5. Returning to Free with a COMPLETED node also preserves its completed state and take history when run is blocked.
  await studio.providers.setActiveOpenDesignWorkspace('ws_free');
  await assert.rejects(
    () => studio.executor.runNode(project.id, canvas.id, draftNode.id),
    ModelUnavailableError,
  );
  assert.equal(state.videoSubmissions.length, 1);
  const completedPreserved = (await studio.store.getCanvas(project.id, canvas.id)).nodes.find(
    (n) => n.id === draftNode.id,
  )!;
  assert.equal(completedPreserved.data.status, 'completed');
  assert.equal(completedPreserved.data.model, 'opendesign:happywan');
  assert.equal(completedPreserved.data.takeHistory?.length, 1);

  // 6. P1 regressions:
  // (a) Non-prefixed account-routed node (e.g. audio with 0 Free audio models) fails fast in runWorkflow BEFORE upstream Text runs.
  const wfCanvas = await studio.store.createCanvas(project.id, { name: 'Free Preflight DAG' });
  const { node: dagText } = await studio.store.addNode(project.id, wfCanvas.id, {
    id: 'dag-txt',
    type: 'text',
    data: { label: 'Dialogue Script', nodeType: 'text', status: 'idle', mode: 'llm', prompt: 'write one line' },
  });
  const { node: dagAudio } = await studio.store.addNode(project.id, wfCanvas.id, {
    id: 'dag-aud',
    type: 'audio',
    data: { label: 'VO', nodeType: 'audio', status: 'idle', dialogueText: 'hello', prompt: 'hello' },
  });
  await studio.store.connectNodes(project.id, wfCanvas.id, { source: dagText.id, target: dagAudio.id });
  await assert.rejects(
    () => studio.executor.runWorkflow(project.id, wfCanvas.id, { all: true }),
    (err: unknown) => err instanceof NoAccountModelError && err.modality === 'audio',
  );
  assert.equal(state.chatRequests.length, 0);
  const dagAudioAfter = (await studio.store.getCanvas(project.id, wfCanvas.id)).nodes.find((n) => n.id === dagAudio.id)!;
  assert.equal(dagAudioAfter.data.status, 'idle');

  // (b) Expired stale cache + media_catalog_failed (HTTP 503) must NOT falsely throw ModelUnavailableError on mode mismatch.
  await studio.providers.setActiveOpenDesignWorkspace('ws_plus');
  await studio.providers.listModels({ providerId: 'opendesign-account', modality: 'video', refresh: true });
  const realNow = Date.now;
  t.mock.method(Date, 'now', () => realNow() + 20 * 60_000);
  state.mediaStatusByWorkspace.ws_plus = 503;
  const staleDegraded = await studio.providers.resolveModel('opendesign:happywan', 'video', 'opendesign-account', undefined, {
    mode: 'first-last-frame',
  });
  assert.equal(staleDegraded.model.id, 'opendesign:happywan');
  state.mediaStatusByWorkspace.ws_plus = undefined;
  t.mock.restoreAll();
  clearOpenDesignCaches();

  // (c) Signed-out explicit opendesign:* text node rejects in preflight with MissingProviderCredentialsError and preserves idle draft.
  await rm(path.join(process.env.AMR_HOME!, 'config.json'), { force: true });
  clearOpenDesignCaches();
  const { node: signedOutText } = await studio.store.addNode(project.id, wfCanvas.id, {
    id: 'signed-out-txt',
    type: 'text',
    data: {
      label: 'Signed-out OD Text',
      nodeType: 'text',
      status: 'idle',
      model: 'opendesign:deepseek-v4.1-flash',
      providerId: 'opendesign-account',
      mode: 'llm',
      prompt: 'hello',
    },
  });
  await assert.rejects(
    () => studio.executor.runNode(project.id, wfCanvas.id, signedOutText.id),
    MissingProviderCredentialsError,
  );
  const signedOutAfter = (await studio.store.getCanvas(project.id, wfCanvas.id)).nodes.find(
    (n) => n.id === signedOutText.id,
  )!;
  assert.equal(signedOutAfter.data.status, 'idle');
  assert.equal(state.chatRequests.length, 0);
});

test('OPEND-7191: built-in agent (embedded pi & native runtime) and MCP block run_node for unavailable opendesign:happywan in Free workspace while preserving draft', async (t) => {
  const { studio, state, home } = await createTv104Fixture(t);
  await studio.providers.setActiveOpenDesignWorkspace('ws_free');

  const promptText = 'red ball rolls to the right, no text';

  // --- Path A: Embedded Pi Agent (default) ---
  delete process.env.OPENTV_PI_AGENT;
  const { project: piProj, canvas: piCanvas } = await studio.store.createProject({ name: 'TV-104 Pi Agent' });
  const piSession = await studio.agentRuntime.createSession(piProj.id, {
    canvasId: piCanvas.id,
    permissionMode: 'auto',
  });

  state.scriptedToolCall = (body) => {
    const messages = (body.messages ?? []) as Array<{ role?: string; content?: unknown }>;
    const last = messages.at(-1);
    if (last?.role === 'tool') {
      return { kind: 'text', text: 'QA pi turn done' };
    }
    const text =
      typeof last?.content === 'string'
        ? last.content
        : Array.isArray(last?.content)
          ? (last.content as Array<{ text?: string }>).map((p) => p.text ?? '').join('')
          : '';
    if (/<user_query>运行/.test(text)) {
      return {
        kind: 'tool',
        toolName: 'opentv_run_node',
        args: { nodeId: 'one' },
      };
    }
    return {
      kind: 'tool',
      toolName: 'opentv_batch_build_workflow',
      args: {
        nodes: [
          {
            id: 'one',
            type: 'video',
            label: '仅标准版',
            model: 'opendesign:happywan',
            mode: 'text-to-video',
            prompt: promptText,
          },
        ],
      },
    };
  };

  await studio.agentRuntime.sendMessage(piProj.id, piSession.id, {
    content: '只创建 HappyWan 标准版视频节点，保留提示词，不要运行，不允许改用 Lite。',
  });
  const piAfterBuild = await studio.store.getCanvas(piProj.id, piCanvas.id);
  const piNodeBuilt = piAfterBuild.nodes.find((n) => n.id === 'one');
  assert.ok(piNodeBuilt);
  assert.equal(piNodeBuilt.data.model, 'opendesign:happywan');
  assert.equal(piNodeBuilt.data.providerId, 'opendesign-account');
  assert.equal(piNodeBuilt.data.prompt, promptText);
  assert.equal(piNodeBuilt.data.status, 'idle');
  assert.equal(state.videoSubmissions.length, 0);

  // Confirm build receipt flagged blockedNodes for opendesign:happywan.
  const piBuildToolMsg = (
    (state.chatRequests.at(-1)?.body.messages as Array<{ role?: string; content?: unknown }>) ?? []
  ).find((m) => m.role === 'tool');
  assert.match(JSON.stringify(piBuildToolMsg?.content ?? ''), /blockedNodes/);
  assert.match(JSON.stringify(piBuildToolMsg?.content ?? ''), /opendesign:happywan-lite/);

  // Turn 2: run_node must be blocked before outbound video submission and keep draft idle.
  await studio.agentRuntime.sendMessage(piProj.id, piSession.id, {
    content: '运行 one',
  });
  assert.equal(state.videoSubmissions.length, 0);
  const piAfterRun = await studio.store.getCanvas(piProj.id, piCanvas.id);
  const piNodeAfterRun = piAfterRun.nodes.find((n) => n.id === 'one')!;
  assert.equal(piNodeAfterRun.data.status, 'idle');
  assert.equal(piNodeAfterRun.data.model, 'opendesign:happywan');
  assert.equal(piNodeAfterRun.data.prompt, promptText);
  const piRunToolMsg = (
    (state.chatRequests.at(-1)?.body.messages as Array<{ role?: string; content?: unknown }>) ?? []
  ).find((m) => m.role === 'tool');
  assert.match(JSON.stringify(piRunToolMsg?.content ?? ''), /opendesign:happywan/);
  assert.match(JSON.stringify(piRunToolMsg?.content ?? ''), /HappyWan Lite|opendesign:happywan-lite/);

  // --- Path B: Legacy Native AgentRuntime (OPENTV_PI_AGENT=0) ---
  process.env.OPENTV_PI_AGENT = '0';
  const { project: nativeProj, canvas: nativeCanvas } = await studio.store.createProject({ name: 'TV-104 Native Agent' });
  const nativeSession = await studio.agentRuntime.createSession(nativeProj.id, {
    canvasId: nativeCanvas.id,
    permissionMode: 'auto',
  });

  state.scriptedToolCall = (body) => {
    const messages = (body.messages ?? []) as Array<{ role?: string; content?: string }>;
    const last = messages.at(-1);
    if (last?.role === 'tool') {
      return { kind: 'text', text: 'QA native turn done' };
    }
    if (/<user_query>运行/.test(last?.content ?? '')) {
      return { kind: 'tool', toolName: 'run_node', args: { nodeId: 'one' } };
    }
    return {
      kind: 'tool',
      toolName: 'batch_build_workflow',
      args: {
        nodes: [
          {
            id: 'one',
            type: 'video',
            label: '仅标准版',
            model: 'opendesign:happywan',
            mode: 'text-to-video',
            prompt: promptText,
          },
        ],
      },
    };
  };

  await studio.agentRuntime.sendMessage(nativeProj.id, nativeSession.id, {
    content: '只创建 HappyWan 标准版视频节点，保留提示词，不要运行，不允许改用 Lite。',
  });
  await studio.agentRuntime.sendMessage(nativeProj.id, nativeSession.id, {
    content: '运行 one',
  });
  assert.equal(state.videoSubmissions.length, 0);
  const nativeNode = (await studio.store.getCanvas(nativeProj.id, nativeCanvas.id)).nodes.find((n) => n.id === 'one')!;
  assert.equal(nativeNode.data.status, 'idle');
  assert.equal(nativeNode.data.model, 'opendesign:happywan');
  assert.equal(nativeNode.data.prompt, promptText);
  const nativeToolMsg = (
    (state.chatRequests.at(-1)?.body.messages as Array<{ role?: string; content?: string }>) ?? []
  ).find((m) => m.role === 'tool');
  assert.match(nativeToolMsg?.content ?? '', /opendesign:happywan-lite/);

  // --- Path C: Direct MCP opentv_batch_build_workflow + opentv_run_node ---
  const deps = createDefaultMcpDeps({
    projectsRoot: path.join(home, 'projects'),
    configPath: studio.providers.configPath,
  });
  const { project: mcpProj, canvas: mcpCanvas } = await deps.projectStore.createProject({ name: 'TV-104 MCP' });
  const mcpBuild = await callOpenTvMcpTool(
    'opentv_batch_build_workflow',
    {
      projectId: mcpProj.id,
      canvasId: mcpCanvas.id,
      nodes: [
        {
          id: 'one',
          type: 'video',
          label: '仅标准版',
          model: 'opendesign:happywan',
          mode: 'text-to-video',
          prompt: promptText,
        },
      ],
    },
    deps,
  );
  assert.notEqual(mcpBuild.isError, true);
  const blocked = mcpBuild.structuredContent?.blockedNodes as Array<{ nodeId: string; reason: string }> | undefined;
  assert.ok(blocked && blocked.length === 1);
  assert.equal(blocked[0]!.nodeId, 'one');
  assert.match(blocked[0]!.reason, /opendesign:happywan-lite/);

  const mcpRun = await callOpenTvMcpTool(
    'opentv_run_node',
    { projectId: mcpProj.id, canvasId: mcpCanvas.id, nodeId: 'one' },
    deps,
  );
  assert.equal(mcpRun.isError, true);
  assert.match(mcpRun.content.map((c) => c.text).join('\n'), /opendesign:happywan-lite/);
  assert.equal(state.videoSubmissions.length, 0);
  const mcpNode = (await deps.projectStore.getCanvas(mcpProj.id, mcpCanvas.id)).nodes.find((n) => n.id === 'one')!;
  assert.equal(mcpNode.data.status, 'idle');
  assert.equal(mcpNode.data.model, 'opendesign:happywan');
  assert.equal(mcpNode.data.prompt, promptText);
});

test('OPEND-7191 browser E2E: Plus -> Free -> Reload -> Plus, Free agent reopen, and media_catalog_failed separation', { timeout: 60_000 }, async (t) => {
  const chromePath = resolveChromePath();
  const captureDir = process.env.OPENTV_CAPTURE_DIR;
  if (!chromePath || !existsSync(path.join(WEB_DIST_DIR, 'index.html'))) {
    return t.skip('Requires npm run build and local Chrome');
  }

  const { runtime, studio, url, state } = await createTv104Fixture(t);
  delete process.env.OPENTV_PI_AGENT;

  const { project, canvas } = await studio.store.createProject({ name: 'TV-104 Browser E2E' });
  const promptText = 'red ball rolls to the right, no text';
  await studio.store.addNode(project.id, canvas.id, {
    id: 'vid-standard',
    type: 'video',
    position: { x: 240, y: 180 },
    data: {
      label: '视频节点',
      nodeType: 'video',
      status: 'idle',
      model: 'opendesign:happywan',
      providerId: 'opendesign-account',
      mode: 'text-to-video',
      prompt: promptText,
      aspectRatio: '9:16',
      resolution: '480p',
      durationSec: 4,
    },
  });

  const browser = await runtime.launchBrowser({
    executablePath: chromePath,
    headless: true,
    args: ['--no-sandbox', '--disable-gpu'],
  });

  const page = await browser.newPage();
  await page.setViewport({ width: 1440, height: 900 });
  page.setDefaultTimeout(12_000);

  const clientRunRequests: string[] = [];
  page.on('request', (req) => {
    if (req.method() === 'POST' && /\/canvases\/[^/]+(?:\/nodes\/[^/]+)?\/run/.test(req.url())) {
      clientRunRequests.push(req.url());
    }
  });

  await page.evaluateOnNewDocument(() => {
    localStorage.setItem('opentv.locale', 'zh-CN');
  });

  const capture = async (filename: string) => {
    if (!captureDir) return;
    await mkdir(captureDir, { recursive: true });
    await page.evaluate(() => document.fonts.ready.then(() => true));
    await page.screenshot({ path: path.join(captureDir, filename) });
  };

  const openCanvasAndSelect = async (projectId: string, canvasId: string, nodeId: string) => {
    await page.goto(`${url}/projects/${projectId}/canvas/${canvasId}`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector(`.react-flow__node[data-id="${nodeId}"]`, { visible: true });
    await page.$eval(`.react-flow__node[data-id="${nodeId}"]`, (el) => (el as HTMLElement).click());
    await page.waitForSelector('[data-testid="dock-run-btn"]', { visible: true });
  };

  const switchWorkspaceViaTopBar = async (targetWorkspaceId: string) => {
    await page.waitForSelector('[data-testid="canvas-cost-pill"]', { visible: true });
    await page.click('[data-testid="canvas-cost-pill"]');
    await page.waitForSelector('[data-testid="canvas-workspace-select"]', { visible: true });
    await page.click('[data-testid="canvas-workspace-select"]');
    const optionSel = `[data-testid="canvas-workspace-select-option-${targetWorkspaceId}"]`;
    await page.waitForSelector(optionSel, { visible: true });
    const switchResp = page.waitForResponse(
      (res) => res.url().includes('/api/account/workspace') && res.request().method() === 'POST',
    );
    const modelsResp = page.waitForResponse(
      (res) => res.url().includes('/api/models') && res.url().includes('refresh=true'),
    );
    await page.click(optionSel);
    assert.equal((await switchResp).status(), 200);
    assert.equal((await modelsResp).status(), 200);
    // Close billing popover by pressing Escape so the dock is unobstructed.
    await page.keyboard.press('Escape');
  };

  // 1. Plus workspace: node is ready, dock shows pricing and enabled run button.
  await openCanvasAndSelect(project.id, canvas.id, 'vid-standard');
  await page.waitForFunction(() => {
    const dock = document.querySelector<HTMLElement>('.otv-param-dock');
    const btn = document.querySelector<HTMLButtonElement>('[data-testid="dock-run-btn"]');
    return Boolean(dock?.dataset.catalogState === 'ready' && btn);
  });
  const plusDockState = await page.evaluate(() => {
    const btn = document.querySelector<HTMLButtonElement>('[data-testid="dock-run-btn"]');
    const banner = document.querySelector<HTMLElement>('[data-testid="dock-model-unavailable-banner"]');
    const notice = document.querySelector<HTMLElement>('[data-testid="dock-catalog-error-notice"]');
    const pill = document.querySelector<HTMLElement>('[data-testid="canvas-cost-pill"]');
    return {
      disabled: Boolean(btn?.disabled),
      btnText: btn?.textContent?.trim() ?? '',
      cost: btn?.parentElement?.querySelector('.otv-dock-cost')?.textContent ?? '',
      bannerText: banner?.textContent?.trim() ?? null,
      noticeText: notice?.textContent?.trim() ?? null,
      pillText: pill?.textContent?.trim() ?? null,
    };
  });
  assert.equal(plusDockState.disabled, false, `Expected enabled run button on Plus, got: ${JSON.stringify(plusDockState)}`);
  assert.equal(plusDockState.btnText, '生成');
  assert.match(plusDockState.cost, /\$/, `Expected price estimate on Plus, got: ${JSON.stringify(plusDockState)}`);
  assert.equal(plusDockState.bannerText, null);
  await capture('01-plus-before-switch.png');

  // 2. Switch from canvas top bar Plus -> Free (Free only has HappyWan Lite).
  await switchWorkspaceViaTopBar('ws_free');
  await page.waitForSelector('[data-testid="dock-model-unavailable-banner"]', { visible: true });
  const freeDockState = await page.evaluate(() => {
    const btn = document.querySelector<HTMLButtonElement>('[data-testid="dock-run-btn"]');
    const banner = document.querySelector<HTMLElement>('[data-testid="dock-model-unavailable-banner"]');
    const switchWsBtn = document.querySelector<HTMLButtonElement>('[data-testid="dock-switch-workspace-btn"]');
    return {
      disabled: Boolean(btn?.disabled),
      btnText: btn?.textContent?.trim() ?? '',
      cost: btn?.parentElement?.querySelector('.otv-dock-cost')?.textContent ?? '',
      bannerText: banner?.textContent?.trim() ?? '',
      hasSwitchWsBtn: Boolean(switchWsBtn),
    };
  });
  assert.equal(freeDockState.disabled, true);
  assert.equal(freeDockState.cost, '');
  assert.match(freeDockState.btnText, /当前不可用/);
  assert.match(freeDockState.bannerText, /opendesign:happywan/);
  assert.match(freeDockState.bannerText, /HappyWan Lite/);
  assert.equal(freeDockState.hasSwitchWsBtn, true);

  // Attempt clicking disabled run button & pressing Cmd+Enter -> 0 /run and 0 outbound video submits.
  await page.click('[data-testid="dock-run-btn"]').catch(() => undefined);
  await page.keyboard.down('Meta');
  await page.keyboard.press('Enter');
  await page.keyboard.up('Meta');
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(clientRunRequests.length, 0);
  assert.equal(state.videoSubmissions.length, 0);
  const persistedAfterFree = (await studio.store.getCanvas(project.id, canvas.id)).nodes.find(
    (n) => n.id === 'vid-standard',
  )!;
  assert.equal(persistedAfterFree.data.model, 'opendesign:happywan');
  assert.equal(persistedAfterFree.data.prompt, promptText);
  assert.equal(persistedAfterFree.data.status, 'idle');
  await capture('02-free-after-switch-blocked.png');

  // 3. Reopen / reload canvas in Free workspace -> still blocked, draft & prompt intact, 0 submissions.
  await openCanvasAndSelect(project.id, canvas.id, 'vid-standard');
  await page.waitForSelector('[data-testid="dock-model-unavailable-banner"]', { visible: true });
  const freeReloadState = await page.evaluate(() => {
    const btn = document.querySelector<HTMLButtonElement>('[data-testid="dock-run-btn"]');
    return { disabled: Boolean(btn?.disabled), cost: btn?.parentElement?.querySelector('.otv-dock-cost')?.textContent ?? '' };
  });
  assert.equal(freeReloadState.disabled, true);
  assert.equal(freeReloadState.cost, '');
  await capture('03-free-reopen-blocked.png');

  // 4. Switch BACK to Plus -> banner disappears immediately, button unlocks, clicking Run succeeds on Plus!
  await switchWorkspaceViaTopBar('ws_plus');
  await page.waitForFunction(() => {
    const btn = document.querySelector<HTMLButtonElement>('[data-testid="dock-run-btn"]');
    const banner = document.querySelector('[data-testid="dock-model-unavailable-banner"]');
    const cost = btn?.parentElement?.querySelector('.otv-dock-cost');
    return Boolean(btn && !btn.disabled && !banner && /\$/.test(cost?.textContent ?? ''));
  });
  const plusRunRes = page.waitForResponse(
    (res) => res.url().includes('/nodes/vid-standard/run') && res.request().method() === 'POST',
  );
  await page.click('[data-testid="dock-run-btn"]');
  assert.equal((await plusRunRes).status(), 202);
  await page.waitForFunction(
    async ({ projectId, canvasId }) => {
      const res = await fetch(`/api/projects/${projectId}/canvases/${canvasId}`);
      const payload = (await res.json()) as { canvas?: CanvasDocument; nodes?: CanvasNode[] };
      const nodes = payload.canvas?.nodes ?? payload.nodes ?? [];
      return nodes.find((n: CanvasNode) => n.id === 'vid-standard')?.data.status === 'completed';
    },
    {},
    { projectId: project.id, canvasId: canvas.id },
  );
  assert.equal(state.videoSubmissions.length, 1);
  assert.equal(state.videoSubmissions[0]!.model, 'happywan');
  assert.equal(state.videoSubmissions[0]!.workspaceId, 'ws_plus');
  await capture('04-plus-recovered-and-run.png');

  // 5. Free workspace: built-in agent builds opendesign:happywan and attempts run_node -> 0 Free submissions, reopen shows clean idle draft + dock block.
  await studio.providers.setActiveOpenDesignWorkspace('ws_free');
  const { project: agentProj, canvas: agentCanvas } = await studio.store.createProject({
    name: 'TV-104 Agent Reopen',
  });
  const session = await studio.agentRuntime.createSession(agentProj.id, {
    canvasId: agentCanvas.id,
    permissionMode: 'auto',
  });
  state.scriptedToolCall = (body) => {
    const messages = (body.messages ?? []) as Array<{ role?: string; content?: unknown }>;
    const last = messages.at(-1);
    if (last?.role === 'tool') return { kind: 'text', text: 'QA tool call finished' };
    const text =
      typeof last?.content === 'string'
        ? last.content
        : Array.isArray(last?.content)
          ? (last.content as Array<{ text?: string }>).map((p) => p.text ?? '').join('')
          : '';
    if (/<user_query>运行/.test(text)) {
      return { kind: 'tool', toolName: 'opentv_run_node', args: { nodeId: 'one' } };
    }
    return {
      kind: 'tool',
      toolName: 'opentv_batch_build_workflow',
      args: {
        nodes: [
          {
            id: 'one',
            type: 'video',
            label: '仅标准版',
            model: 'opendesign:happywan',
            mode: 'text-to-video',
            prompt: promptText,
            aspectRatio: '9:16',
            resolution: '480p',
            durationSec: 4,
          },
        ],
      },
    };
  };
  await studio.agentRuntime.sendMessage(agentProj.id, session.id, {
    content: '只创建 HappyWan 标准版视频节点，保留提示词，不要运行，不允许改用 Lite。',
  });
  await studio.agentRuntime.sendMessage(agentProj.id, session.id, {
    content: '运行 one',
  });
  // Still only 1 video submission total (the earlier Plus run); 0 in Free!
  assert.equal(state.videoSubmissions.length, 1);
  const agentNodePersisted = (await studio.store.getCanvas(agentProj.id, agentCanvas.id)).nodes.find(
    (n) => n.id === 'one',
  )!;
  assert.equal(agentNodePersisted.data.status, 'idle');
  assert.equal(agentNodePersisted.data.model, 'opendesign:happywan');
  assert.equal(agentNodePersisted.data.prompt, promptText);

  await openCanvasAndSelect(agentProj.id, agentCanvas.id, 'one');
  await page.waitForSelector('[data-testid="dock-model-unavailable-banner"]', { visible: true });
  const agentReopenState = await page.evaluate(() => {
    const btn = document.querySelector<HTMLButtonElement>('[data-testid="dock-run-btn"]');
    const banner = document.querySelector<HTMLElement>('[data-testid="dock-model-unavailable-banner"]');
    const nodeEl = document.querySelector<HTMLElement>('.react-flow__node[data-id="one"]');
    return {
      disabled: Boolean(btn?.disabled),
      btnText: btn?.textContent?.trim() ?? '',
      cost: btn?.parentElement?.querySelector('.otv-dock-cost')?.textContent ?? '',
      bannerText: banner?.textContent?.trim() ?? '',
      nodeText: nodeEl?.textContent ?? '',
    };
  });
  assert.equal(agentReopenState.disabled, true);
  assert.equal(agentReopenState.cost, '');
  assert.match(agentReopenState.bannerText, /HappyWan Lite/);
  assert.doesNotMatch(agentReopenState.nodeText, /当前套餐不含该多模态权益/);
  await capture('05-free-agent-reopen-blocked.png');

  // 6. Catalog outage (media_catalog_failed HTTP 503): pause dispatch with a retry notice, separate from model unavailability.
  state.mediaStatusByWorkspace.ws_free = 503;
  clearOpenDesignCaches();
  await openCanvasAndSelect(agentProj.id, agentCanvas.id, 'one');
  await page.waitForSelector('[data-testid="dock-catalog-error-notice"]', { visible: true });
  const outageState = await page.evaluate(() => {
    const btn = document.querySelector<HTMLButtonElement>('[data-testid="dock-run-btn"]');
    const unavailableBanner = document.querySelector('[data-testid="dock-model-unavailable-banner"]');
    const retryBtn = document.querySelector('[data-testid="dock-catalog-retry-btn"]');
    return {
      disabled: Boolean(btn?.disabled),
      hasUnavailableBanner: Boolean(unavailableBanner),
      hasRetryBtn: Boolean(retryBtn),
    };
  });
  assert.equal(outageState.disabled, true);
  assert.equal(outageState.hasUnavailableBanner, false);
  assert.equal(outageState.hasRetryBtn, true);
  await capture('06-catalog-error-separate.png');
});

async function videoOrderFixture(t: TestContext) {
  const { studio, runtime, url, state } = await createTv104Fixture(t);
  state.videoCost = 1;
  await studio.providers.setActiveOpenDesignWorkspace('ws_plus');
  const { project, canvas } = await studio.store.createProject({ name: 'Video orders' });
  await studio.store.addNode(project.id, canvas.id, {
    id: 'video', type: 'video',
    data: { label: 'HappyWan', nodeType: 'video', status: 'idle', model: 'opendesign:happywan',
      providerId: 'opendesign-account', mode: 'text-to-video', prompt: 'waves',
      aspectRatio: '16:9', resolution: '480p', durationSec: 4 },
  });
  const base = `${url}/api/projects/${project.id}`;
  const post = (path: string, body = '{}') => fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body });
  const run = (wait = true, confirmedVideoOrderId?: string) => post(
    `${base}/canvases/${canvas.id}/nodes/video/run${wait ? '?wait=1' : ''}`, JSON.stringify({ confirmedVideoOrderId }));
  const runWorkflow = async () => fetch(`${base}/canvases/${canvas.id}/run?wait=1`, {
    method: 'POST', headers: { 'Content-Type': 'application/json',
      'X-OpenTV-Account-Scope': (await studio.providers.getAccountStatus()).accountScope! },
    body: JSON.stringify({ all: true }),
  });
  const read = () => studio.store.getProject(project.id);
  const takes = async () => (await studio.store.getCanvas(project.id, canvas.id)).nodes[0].data.takeHistory ?? [];
  const usage = async () => (await (await fetch(url + '/api/analytics/usage')).json()).summary;
  const recover = async () => post(base + '/video-orders/' + (await read()).videoOrders?.[0].id + '/recover');
  const cancel = (id: string) => post(`${url}/api/jobs/${id}/cancel?projectId=${project.id}`);
  const pageUrl = `${url}/projects/${project.id}/canvas/${canvas.id}`;
  return { studio, runtime, run, runWorkflow, read, takes, usage, recover, cancel, state, pageUrl };
}

// Advance only after the mock gateway received a poll. The real provider still
// submits, persists, reads the response and reaches its normal deadline check.
function timeoutNextVideo(
  t: TestContext, state: { onVideoPoll?: () => 'queued' | 'running' | undefined }, task = 1, status: 'queued' | 'running' = 'running',
) {
  const now = Date.now;
  let count = 0;
  state.onVideoPoll = () => {
    if (++count !== task) return;
    state.onVideoPoll = undefined;
    t.mock.method(Date, 'now', () => now() + (status === 'queued' ? 10 : 30) * 60_000);
    return status;
  };
}

test('OPEND-7403: accepted video survives a local timeout, restart, workspace switch and recovery', async t => {
  const { studio, state, run, read, takes, usage } = await videoOrderFixture(t);
  const { id, activeCanvasId } = await read();
  const frame = await studio.store.saveAssetBuffer(id, { filename: 'frame.png', buffer: VALID_PNG_BUFFER });
  await studio.store.addNode(id, activeCanvasId, {
    id: 'frame', type: 'image', data: { label: 'Frame', status: 'completed', outputAssets: [frame] },
  });
  await studio.store.connectNodes(id, activeCanvasId, { source: 'frame', target: 'video', targetHandle: 'first_frame' });
  await studio.store.updateNode(id, activeCanvasId, 'video', { data: {
    model: 'opendesign:magi-2', mode: 'image-to-video', resolution: '1080p', durationSec: 5,
  } });
  timeoutNextVideo(t, state, 1, 'queued');
  const { jobId } = await (await run(false)).json();
  await t.waitFor(async () => assert.ok((await read()).videoOrders?.length), { timeout: 10000 });
  const accepted = (await read()).videoOrders![0];
  assert.equal(accepted.taskId, 'vid-task-1');
  assert.deepEqual([accepted.take.modelId, accepted.take.resolution, accepted.take.durationSec], ['opendesign:magi-2', '1080p', 5]);
  assert.match(accepted.taskUrl!, /\/api\/v1\/media\/videos\/tasks\/vid-task-1$/);
  assert.equal(accepted.status, 'pending');
  assert.equal(accepted.waitTimedOut, undefined);
  await t.waitFor(() => assert.ok(studio.executor.getJob(jobId)?.finishedAt), { timeout: 10000 });
  const job = studio.executor.getJob(jobId)!;
  assert.equal(job.status, 'waiting');
  assert.equal(job.error, undefined);
  assert.equal(job.videoTask?.taskId, accepted.taskId);
  const deps = createDefaultMcpDeps({ projectsRoot: studio.store.projectsRoot, configPath: studio.providers.configPath });
  const listed = await callOpenTvMcpTool('opentv_list_jobs', { projectId: id, status: 'waiting' }, { ...deps, executor: studio.executor });
  assert.equal(listed.structuredContent!.totalCount, 1);
  assert.match(job.message!, /timed out.*vid-task-1.*charges.*等待超时/);
  assert.equal(studio.executor.cancelJob(jobId), false);
  const store = new ProjectStore(studio.store.projectsRoot);
  const persisted = (await store.getProject(id)).videoOrders![0];
  assert.deepEqual(persisted, { ...accepted, waitTimedOut: true });
  assert.equal((await store.getCanvas(id, activeCanvasId)).nodes[0].data.status, 'waiting');
  assert.equal((await usage()).totalGenerations, 0);
  await studio.providers.setActiveOpenDesignWorkspace('ws_free');
  assert.equal((await run()).ok, false);
  assert.equal(state.videoSubmissions.length, 1);
  await studio.providers.setActiveOpenDesignWorkspace('ws_plus');
  state.running = true;
  const pending = await run();
  assert.equal((await pending.json()).code, 'video_pending');
  assert.equal((await takes()).length, 0);
  state.running = false;
  state.contentStatus = 503;
  assert.equal((await run()).ok, false);
  assert.equal((await read()).videoOrders![0].status, 'succeeded');
  state.contentStatus = undefined;
  assert.equal((await run()).ok, true);
  assert.equal((await read()).videoOrders![0].status, 'saved');
  assert.deepEqual((await takes()).map(take => take.id), [accepted.take.id]);
  assert.match(await (await run()).text(), /Confirm a new order/);
  assert.equal((await usage()).settledCostUsd, 1);
  assert.equal((await read()).totalCostUsd, 1);
  assert.equal(state.videoSubmissions.length, 1);
});

test('OPEND-7403: built-in Agent retries read the same cloud task until it succeeds', async t => {
  const { studio, project, canvas, state, run, pending, approve } = await chargeFixture(t);
  const capture = t.mock.method(studio.tracker, 'capture');
  timeoutNextVideo(t, state);
  state.scriptedToolCall = () => {
    state.running = state.chatRequests.length === 2;
    if (state.chatRequests.length > 4) return { kind: 'text', text: 'done' };
    return { kind: 'tool', toolName: 'opentv_run_node', args: { nodeId: 'clip' } };
  };
  const turn = run();
  await approve((await pending(turn)).id, 'session');
  await turn;
  assert.equal(state.videoSubmissions.length, 1);
  const url = '/api/v1/media/videos/tasks/vid-task-1';
  assert.deepEqual(state.videoReads, [url, url, url, url + '/content']);
  assert.deepEqual(capture.mock.calls.map(c => c.arguments[0]).filter(e => e.startsWith('generation_')), ['generation_started', 'generation_finished']);
  assert.equal((await studio.store.getProject(project.id)).videoOrders![0].status, 'saved');
  assert.equal((await studio.store.getCanvas(project.id, canvas.id)).nodes[0].data.takeHistory?.length, 1);
});

test('OPEND-7403: terminal failure on recheck requires explicit confirmation for a new order', async t => {
  const { studio, state, read, run, takes } = await videoOrderFixture(t);
  timeoutNextVideo(t, state);
  const { id, activeCanvasId } = await read();
  const guarded = () => studio.executor.runWorkflow(id, activeCanvasId, {
    guarded: true, nodeIds: ['video'], idempotencyKey: 'guarded-workflow',
  });
  await assert.rejects(guarded(), /timed out.*vid-task-1/);
  // Workflow preflight must not require valid inputs to check a paid order.
  await studio.store.updateNode(id, activeCanvasId, 'video', { data: { prompt: '' } });
  state.terminalStatus = 'failed';
  await assert.rejects(guarded(), /vid-task-1 failed/);
  const order = (await read()).videoOrders![0];
  assert.equal(order.status, 'failed');
  assert.equal((await studio.store.getCanvas(id, activeCanvasId)).nodes[0].data.status, 'error');
  assert.equal((await read()).totalCostUsd, 0);
  assert.equal((await takes()).length, 0);
  state.terminalStatus = undefined;
  await studio.store.updateNode(id, activeCanvasId, 'video', { data: { prompt: 'waves' } });
  await assert.rejects(guarded(), /Confirm a new order/);
  assert.match(await (await run()).text(), /Confirm a new order/);
  assert.equal(state.videoSubmissions.length, 1);
  assert.equal((await run(true, order.id)).ok, true);
  assert.equal(state.videoSubmissions.length, 2);
  assert.equal((await takes()).length, 1);
});

test('OPEND-7403: batch retries recover the interrupted item without buying the rest', async t => {
  const { studio, read, state, takes, usage } = await videoOrderFixture(t);
  const { id, activeCanvasId } = await read();
  await studio.store.updateNode(id, activeCanvasId, 'video', { data: { batchCount: 3 } });
  const guarded = (idempotencyKey: string) => studio.executor.runNode(id, activeCanvasId, 'video', { guarded: true, idempotencyKey });
  timeoutNextVideo(t, state, 2);
  await assert.rejects(guarded('original'), /timed out.*vid-task-2/);
  const orders = (await read()).videoOrders!;
  assert.deepEqual(orders.map(o => o.status), ['saved', 'pending']);
  assert.equal((await takes()).length, 1);
  await studio.store.updateNode(id, activeCanvasId, 'video', {
    data: { prompt: '', model: 'opendesign:missing-from-catalog' },
  });
  await guarded('retry');
  assert.equal((await takes())[1].prompt, 'waves');
  assert.equal((await takes())[1].modelId, 'opendesign:happywan');
  await studio.store.updateNode(id, activeCanvasId, 'video', { data: { prompt: 'waves', model: 'opendesign:happywan' } });
  await assert.rejects(guarded('original'), /already completed/);
  await assert.rejects(guarded('retry'), /already completed/);
  assert.deepEqual((await takes()).map(take => take.id), orders.map(o => o.take.id));
  assert.equal(state.videoSubmissions.length, 2);
  assert.equal((await usage()).totalGenerations, 2);
  assert.equal((await usage()).settledCostUsd, 2);
});

test('OPEND-7403: reopen the canvas and recover the timed out video on its node', async t => {
  const executablePath = resolveChromePath();
  if (!executablePath || !existsSync(path.join(WEB_DIST_DIR, 'index.html'))) return t.skip('Requires build and Chrome');
  const { runtime, run, state, pageUrl, takes } = await videoOrderFixture(t);
  const browser = await runtime.launchBrowser({ executablePath, headless: true, args: ['--no-sandbox', '--disable-gpu'] });
  timeoutNextVideo(t, state);
  assert.equal((await run()).status, 409);
  const page = await browser.newPage();
  await page.goto(pageUrl);
  const selector = '[data-testid="check-video-task"]';
  await page.waitForSelector(selector, { visible: true });
  assert.match(await page.evaluate(() => document.body.innerText), /(?:等待超时|timed out)[\s\S]*vid-task-1/);
  await page.click(selector);
  await page.waitForSelector(selector, { hidden: true });
  assert.equal((await takes()).length, 1);
  assert.equal(state.videoSubmissions.length, 1);
});

test('OPEND-7143: distinguish settled, estimated and zero-cost videos through the gateway', async t => {
  const { run, usage, state } = await videoOrderFixture(t);
  state.videoCost = null;
  assert.equal((await run()).status, 200);
  const estimated = await usage();
  assert.equal(estimated.totalCostUsd, 0.18);
  assert.equal(estimated.settledCostUsd, undefined);

  state.videoCost = 0;
  assert.equal((await run()).status, 200);
  const free = await usage();
  assert.equal(free.settledCostUsd, 0);
  assert.equal(free.unknownCostCount, undefined);

  state.videoCost = 1;
  assert.equal((await run()).status, 200);
  const mixed = await usage();
  assert.equal(mixed.totalGenerations, 3);
  assert.equal(mixed.totalCostUsd, 1.18);
  assert.equal(mixed.settledCostUsd, 1);
  assert.equal(mixed.byProject[0].settledCostUsd, 1);
  assert.equal(mixed.byModel[0].settledCostUsd, 1);
  assert.deepEqual(mixed.byModality.video, { count: 3, costUsd: 1.18, settledCostUsd: 1 });
});

test('OPEND-7211: recover a video order from a bound workflow only in the submitting account and workspace', async t => {
  const { studio, runWorkflow, read, recover, takes, state } = await videoOrderFixture(t);
  state.contentStatus = 503;
  assert.match(await (await runWorkflow()).text(), /download HTTP 503/);
  assert.equal((await read()).videoOrders?.[0].workspaceId, 'ws_plus');
  state.contentStatus = undefined;
  await studio.providers.setActiveOpenDesignWorkspace('ws_free');
  assert.equal((await recover()).status, 403);
  await studio.providers.setActiveOpenDesignWorkspace('ws_plus');
  assert.equal((await recover()).status, 200);
  assert.equal((await takes()).length, 1);
  assert.equal((await read()).totalCostUsd, 1);
  assert.equal(state.videoSubmissions.length, 1);
});

test('OPEND-7232: settle before download and recover the original video once', async t => {
  const { studio, run, read, takes, usage, recover, state } = await videoOrderFixture(t);
  state.contentStatus = 503;
  assert.match(await (await run()).text(), /download HTTP 503/);
  const project = await read();
  assert.equal(project.totalCostUsd, 1);
  assert.equal((await usage()).settledCostUsd, 1);
  assert.equal((await usage()).totalGenerations, 1);
  assert.equal((await takes()).length, 0);
  const order = project.videoOrders![0];
  assert.equal(order.taskId, 'vid-task-1');
  assert.equal(order.workspaceId, 'ws_plus');
  assert.equal(order.status, 'succeeded');
  assert.equal(order.actualCostUsd, 1);

  await studio.providers.setActiveOpenDesignWorkspace('ws_free');
  const reads = state.videoReads.length;
  assert.equal((await recover()).status, 403);
  assert.equal(state.videoReads.length, reads);
  await studio.providers.setActiveOpenDesignWorkspace('ws_plus');
  state.contentStatus = 403;
  assert.match(await (await recover()).text(), /HTTP 403/);
  assert.equal((await read()).videoOrders![0].status, 'succeeded');
  state.contentStatus = undefined;
  assert.equal((await recover()).status, 200);
  assert.equal(state.videoReads.at(-1), '/api/v1/media/videos/tasks/vid-task-1/content');
  assert.equal((await recover()).status, 200);
  assert.equal((await takes()).length, 1);
  assert.equal((await usage()).totalGenerations, 1);
  assert.equal((await read()).totalCostUsd, 1);
  assert.equal(state.videoSubmissions.length, 1);

  assert.equal((await run()).status, 200);
  assert.equal((await takes()).length, 2);
  assert.equal((await read()).totalCostUsd, 2);
  assert.deepEqual((await read()).videoOrders?.map(o => o.taskId), ['vid-task-1', 'vid-task-2']);
  const saved = await usage();
  assert.deepEqual(saved.byModality.video, { count: 2, costUsd: 2, settledCostUsd: 2 });
  const copy = await studio.store.duplicateCanvas(project.id, order.canvasId);
  assert.deepEqual(await usage(), saved);
  await studio.store.deleteCanvas(project.id, copy.id);
  await studio.store.deleteNode(project.id, order.canvasId, order.nodeId);
  assert.equal((await read()).archivedTakeUsage?.length, 2);
  assert.deepEqual(await usage(), saved);
});

test('OPEND-7233: stopping before acceptance leaves no receipt or charge', async t => {
  const { studio, run, cancel, read, state } = await videoOrderFixture(t);
  const hold = Promise.withResolvers<void>();
  state.holdSubmit = hold.promise;
  const { jobId } = await (await run(false)).json();
  await t.waitFor(() => assert.ok(state.submitStarted), { timeout: 10000 });
  assert.deepEqual(studio.executor.getJob(jobId)?.videoDispatch, { status: 'submitting', workspaceId: 'ws_plus' });
  const { job } = await (await cancel(jobId)).json();
  assert.equal(job.videoTask, undefined);
  assert.deepEqual(job.videoDispatch, { status: 'stopped', workspaceId: 'ws_plus' });
  assert.match(job.message, /Stopped locally.*Charges may still apply/);
  await t.waitFor(() => assert.ok(state.submitClosed), { timeout: 10000 });
  hold.resolve();
  await t.waitFor(() => assert.ok(!studio.executor.isNodeRunning(job.projectId, job.canvasId, 'video')));
  assert.equal(state.videoSubmissions.length, 0);
  assert.equal((await read()).videoOrders, undefined);
  assert.equal((await read()).totalCostUsd, 0);
});

test('OPEND-7233: workflow cancellation warns while a child video is submitting', async t => {
  const { studio, state, read, cancel } = await videoOrderFixture(t);
  const { id, activeCanvasId } = await read();
  const hold = Promise.withResolvers<void>();
  state.holdSubmit = hold.promise;
  let workflow = '';
  const stopped = assert.rejects(studio.executor.runWorkflow(id, activeCanvasId, {
    all: true, onWorkflowStarted: jobId => { workflow = jobId; },
  }), /cancel/i);
  await t.waitFor(() => assert.ok(state.submitStarted), { timeout: 10000 });
  const { job } = await (await cancel(workflow)).json();
  await stopped;
  hold.resolve();
  assert.deepEqual(job.videoDispatch, { status: 'stopped', workspaceId: 'ws_plus' });
  assert.match(job.message, /Stopped locally/);
  assert.equal((await read()).videoOrders, undefined);
});

test('OPEND-7233: a rejected submission clears the in-flight warning', async t => {
  const { studio, state, run, read } = await videoOrderFixture(t);
  state.rejectSubmit = true;
  const { jobId } = await (await run(false)).json();
  await t.waitFor(() => assert.equal(studio.executor.getJob(jobId)?.status, 'error'), { timeout: 10000 });
  assert.ok(state.submitStarted);
  assert.equal(studio.executor.getJob(jobId)?.videoDispatch, undefined);
  assert.equal((await read()).videoOrders, undefined);
});

test('OPEND-7233: cancellation after acceptance retains a queryable order', async t => {
  const { run, cancel, read, takes, usage, recover, state } = await videoOrderFixture(t);
  state.running = true;
  const { jobId } = await (await run(false)).json();
  await t.waitFor(() => assert.ok(state.videoReads.length > 0), { timeout: 10000 });
  const { ok, job } = await (await cancel(jobId)).json();
  assert.equal(ok, true);
  assert.equal(job.videoDispatch, undefined);
  assert.equal(job.videoTask.taskId, 'vid-task-1');
  assert.equal(job.videoTask.workspaceId, 'ws_plus');
  assert.match(job.message, /locally/);
  assert.equal((await read()).totalCostUsd, 0);
  await t.waitFor(async () => assert.equal((await (await recover()).json()).status, 'pending'));
  state.running = false;
  assert.equal((await (await recover()).json()).status, 'saved');
  assert.equal((await read()).totalCostUsd, 1);
  assert.equal((await usage()).totalGenerations, 1);
  assert.equal((await takes()).length, 1);
  assert.equal(state.videoSubmissions.length, 1);
});

test('OPEND-7234: only one concurrent video run submits an order', async t => {
  const { run, takes, state } = await videoOrderFixture(t);
  const first = run();
  await t.waitFor(() => assert.ok(state.videoSubmissions.length > 0), { timeout: 10000 });
  const second = await run();
  assert.equal((await first).status, 200);
  assert.equal(second.status, 400);
  assert.match(await second.text(), /No new order/);
  assert.equal(state.videoSubmissions.length, 1);
  assert.equal((await takes()).length, 1);
});

test('OPEND-7232: Jobs can recover a settled order after reopening the canvas', async t => {
  const executablePath = resolveChromePath();
  if (!executablePath || !existsSync(path.join(WEB_DIST_DIR, 'index.html'))) return t.skip('Requires build and Chrome');
  const { runtime, run, state, pageUrl, takes } = await videoOrderFixture(t);
  const browser = await runtime.launchBrowser({ executablePath, headless: true, args: ['--no-sandbox', '--disable-gpu'] });
  state.contentStatus = 503;
  assert.equal((await run()).ok, false);
  state.contentStatus = undefined;

  const page = await browser.newPage();
  await page.goto(pageUrl);
  await page.waitForSelector('.otv-subbar-jobs-pill');
  await page.click('.otv-subbar-jobs-pill');
  await page.waitForSelector('[data-testid="recover-video-order"]');
  assert.match(await page.evaluate(() => document.body.innerText), /ws_plus.*vid-task-1/);
  await page.click('[data-testid="recover-video-order"]');
  await t.waitFor(async () => assert.equal((await takes()).length, 1), { timeout: 10000 });
  assert.equal(state.videoSubmissions.length, 1);
});

test('OPEND-7232: recovering a guarded run completes only its matching execution receipt', async t => {
  const { studio, state, read, recover, takes } = await videoOrderFixture(t);
  const { id, rootDir, activeCanvasId } = await read();
  const run = (idempotencyKey: string) => studio.executor.runNode(id, activeCanvasId, 'video', {
    guarded: true, requiredProviderId: 'opendesign-account', idempotencyKey,
  });
  state.contentStatus = 503;
  await assert.rejects(run('first-operation'), /download HTTP 503/);
  await assert.rejects(run('next-operation'), /result is unknown/);
  state.contentStatus = undefined;
  assert.equal((await recover()).status, 200);
  await assert.rejects(run('first-operation'), /already completed/);
  assert.equal(state.videoSubmissions.length, 1);
  await run('next-operation');
  assert.equal((await takes()).length, 2);

  const newer = new ExecutionReceipt(rootDir, activeCanvasId, 'video', 'newer-operation');
  await newer.claim('job-newer');
  const original = (await read()).videoOrders![0];
  assert.equal((await (await recover()).json()).status, 'saved');
  await newer.finishRecovered(original.id, original.completionDigest);
  assert.equal(await newer.pendingJob(), 'job-newer');
});

for (const terminalStatus of ['failed', 'expired', 'cancelled'] as const) {
  test(`OPEND-7233: direct polling releases the guarded receipt on ${terminalStatus}`, async t => {
    const { studio, state, read, recover } = await videoOrderFixture(t);
    const { id, rootDir, activeCanvasId } = await read();
    const receipt = new ExecutionReceipt(rootDir, activeCanvasId, 'video', 'guarded');
    state.terminalStatus = terminalStatus;
    await assert.rejects(studio.executor.runNode(id, activeCanvasId, 'video', {
      guarded: true, idempotencyKey: 'guarded', requiredProviderId: 'opendesign-account',
    }), new RegExp('OpenDesign task ' + terminalStatus));
    const order = (await read()).videoOrders![0];
    assert.equal(order.status, 'failed');
    await receipt.check();
    // Simulate interruption between persistence of terminal status and marker cleanup.
    await receipt.claim(order.id);
    assert.equal((await (await recover()).json()).status, 'failed');
    await receipt.check();
    await receipt.claim('job-newer');
    assert.equal((await (await recover()).json()).status, 'failed');
    assert.equal(await receipt.pendingJob(), 'job-newer');
    assert.equal(state.videoSubmissions.length, 1);
    assert.equal(state.videoReads.length, 1);
  });

  test(`OPEND-7233: release interrupted guarded orders only after confirming ${terminalStatus}`, async t => {
    const { studio, state, read, recover, takes } = await videoOrderFixture(t);
    const { id, rootDir, activeCanvasId } = await read();
    const receipt = new ExecutionReceipt(rootDir, activeCanvasId, 'video', 'guarded');
    const controller = new AbortController();
    const interrupted = assert.rejects(studio.executor.runNode(id, activeCanvasId, 'video', {
      guarded: true, idempotencyKey: 'guarded', requiredProviderId: 'opendesign-account', signal: controller.signal,
    }), /abort/i);
    await t.waitFor(async () => assert.equal((await read()).videoOrders?.[0]?.status, 'pending'), { timeout: 10000 });
    controller.abort();
    await interrupted;

    const order = (await read()).videoOrders![0];
    assert.equal(await receipt.pendingJob(), order.id);
    state.running = true;
    assert.equal((await (await recover()).json()).status, 'pending');
    assert.equal(await receipt.pendingJob(), order.id);
    state.terminalStatus = terminalStatus;
    assert.equal((await (await recover()).json()).status, 'failed');
    assert.equal(await receipt.pendingJob(), undefined);
    await receipt.check();
    assert.equal((await read()).totalCostUsd, 0);
    assert.equal((await takes()).length, 0);
    assert.equal(state.videoSubmissions.length, 1);
  });
}

test('OPEND-7232: signed-out recovery returns 401 without contacting the task endpoint', async t => {
  const { state, run, recover } = await videoOrderFixture(t);
  state.contentStatus = 503;
  assert.equal((await run()).ok, false);
  const reads = state.videoReads.length;
  await writeFile(path.join(process.env.AMR_HOME!, 'config.json'), '{}');
  clearOpenDesignCaches();
  assert.equal((await recover()).status, 401);
  assert.equal(state.videoReads.length, reads);
});

async function legacyVideoFixture(t: TestContext) {
  const fixture = await createTv104Fixture(t);
  const { store } = fixture.studio;
  const { project, canvas } = await store.createProject({ name: 'TV-41' });
  const { node } = await store.addNode(project.id, canvas.id, {
    id: 'legacy', type: 'video', position: { x: 240, y: 180 },
    data: {
      label: 'Old clip', nodeType: 'video', status: 'idle', mode: 'text-to-video', prompt: 'waves',
      model: 'opendesign:happywan-lite', providerId: 'opendesign-account',
      durationSec: 8, resolution: '1080p', aspectRatio: '9:16',
    },
  });
  const reopen = async () => (await store.getCanvas(project.id, canvas.id)).nodes.find(n => n.id === node.id)!.data;
  return { ...fixture, project, canvas, node, reopen };
}

test('OPEND-7140: persist submitted video settings per take and on the reopened node', async t => {
  const { studio, state, project, canvas, node, reopen } = await legacyVideoFixture(t);
  state.videoCost = null;
  await studio.executor.runNode(project.id, canvas.id, node.id);
  const request = state.videoSubmissions[0].body;
  assert.deepEqual([request.duration, request.resolution], [4, '480p']);
  const data = await reopen();
  assert.deepEqual([data.durationSec, data.resolution], [4, '480p']);
  assert.equal(data.outputAssets?.[0].durationSec, 4);
  assert.equal(data.takeHistory?.[0].costUsd, 0.08);
  assert.equal((await studio.store.getProject(project.id)).videoOrders?.[0].take.costUsd, 0.08);
  await studio.store.updateNode(project.id, canvas.id, node.id, { data: { durationSec: 5, resolution: '720p' } });
  await studio.executor.runNode(project.id, canvas.id, node.id);
  assert.deepEqual((await reopen()).takeHistory?.map(take => [take.durationSec, take.resolution]),
    [[4, '480p'], [5, '720p']]);
});

test('OPEND-7140: run-review reuses the saved gateway settings until the video request changes', async t => {
  const { studio, state, project, canvas, node, reopen } = await legacyVideoFixture(t);
  state.videoContent = VALID_MP4_BUFFER;
  const post = async (route: string, body: object) => {
    const { revision } = await studio.store.getCanvas(project.id, canvas.id);
    const res = await studio.app.request(`/api/projects/${project.id}/canvases/${canvas.id}/${route}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...body, expectedRevision: revision }),
    });
    assert.equal(res.status, 200, res.ok ? undefined : await res.text());
    return res;
  };
  const review = async () => {
    const res = await post('run-review', { all: true });
    return (await res.json() as RunReview).rows[0].state;
  };
  const spec = { durationSec: 4, resolution: '480p' };
  await post(`nodes/${node.id}/run?wait=1`, { expectedVideoSpecs: { [node.id]: spec } });
  const saved = await reopen();
  assert.deepEqual([saved.durationSec, saved.resolution], [4, '480p']);
  assert.ok(saved.takeHistory?.[0]?.inputFingerprint);
  assert.equal(await review(), 'reuse');
  await studio.store.updateNode(project.id, canvas.id, node.id, { data: { durationSec: 5 } });
  assert.equal(await review(), 'run');
  assert.equal(state.videoSubmissions.length, 1);

  // A one-off 4s override must not turn the saved 5s request into a cache hit.
  await post(`nodes/${node.id}/run?wait=1`, { ...spec, expectedVideoSpecs: { [node.id]: spec } });
  assert.equal((await reopen()).durationSec, 5);
  assert.equal(await review(), 'run');
  assert.equal(state.videoSubmissions.length, 2);
});

test('OPEND-7140: node list and Run All ask before adjusting a legacy video', async t => {
  const executablePath = resolveChromePath();
  if (!executablePath || !existsSync(path.join(WEB_DIST_DIR, 'index.html'))) return t.skip('Requires build and Chrome');
  const { runtime, studio, url, state, project, canvas, reopen } = await legacyVideoFixture(t);
  // The preview needs decodable media. Its one-second duration must not replace the submitted 4s.
  state.videoContent = VALID_MP4_BUFFER;
  const browser = await runtime.launchBrowser({ executablePath, headless: true, args: ['--no-sandbox', '--disable-gpu'] });
  const page = await browser.newPage();
  await page.setViewport({ width: 1440, height: 900 });
  await page.setRequestInterception(true);
  page.on('request', request => new URL(request.url()).pathname === '/api/agents'
    ? request.respond({ contentType: 'application/json', body: '{"agents":[]}' })
    : request.continue());
  await page.goto(`${url}/projects/${project.id}/canvas/${canvas.id}`);
  await page.waitForSelector('.react-flow__node[data-id="legacy"]');
  await page.locator('.otv-rail-btn[title="节点列表"], .otv-rail-btn[title="Nodes"]').click();
  await page.locator('.otv-list-row-actions button:first-child').click();
  assert.match(await answerAppConfirmation(page, 'cancel'), /Old clip.*8s.*1080p.*4s.*480p/i);
  assert.equal(state.videoSubmissions.length, 0);
  assert.equal((await reopen()).durationSec, 8);
  await page.$eval('.react-flow__node[data-id="legacy"]', element => (element as HTMLElement).click());
  await page.locator('[data-testid="dock-params-btn"]').click();
  await page.locator('button.otv-chip::-p-text(16:9)').click();
  await page.locator('[data-testid="dock-models-btn"]').click();
  await page.locator('.otv-mention-item::-p-text(HappyWan Lite)').click();
  const settings = await page.$eval('[data-testid="dock-params-btn"]', el => el.textContent ?? '');
  assert.match(settings, /16:9.*1080P.*8s/);
  await page.$eval('.otv-bar-run-btn', button => (button as HTMLElement).click());
  const message = await answerAppConfirmation(page, 'confirm');
  await page.waitForSelector('.otv-video-stage img');
  assert.match(message, /Old clip.*8s.*1080p.*4s.*480p/i);
  assert.equal(state.videoSubmissions.length, 1);
  assert.equal((await reopen()).takeHistory?.[0].resolution, '480p');

  // Editing the next request must not relabel the video already on the canvas.
  await page.close();
  await studio.store.updateNode(project.id, canvas.id, 'legacy', { data: { durationSec: 5, resolution: '720p' } });
  const reopened = await browser.newPage();
  await reopened.goto(`${url}/projects/${project.id}/canvas/${canvas.id}`);
  await reopened.waitForSelector('.otv-video-stage img', { visible: true });
  await reopened.click('.otv-video-stage img');
  await reopened.waitForFunction(() => (document.querySelector<HTMLVideoElement>('.otv-video-stage video')?.readyState ?? 0) >= 1);
  await reopened.$eval('.otv-video-stage', stage => stage.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })));
  await reopened.waitForSelector('.otv-lightbox-bar .otv-subtle');
  assert.match(await reopened.$eval('.otv-lightbox-bar .otv-subtle', el => el.textContent ?? ''), /480P · 4s/);
});

test('OPEND-7140: reject a changed spec before dispatch if the catalog changed after confirmation', async t => {
  const { studio, state, project, canvas, node, reopen } = await legacyVideoFixture(t);
  await assert.rejects(studio.executor.runNode(project.id, canvas.id, node.id, {
    expectedVideoSpecs: { [node.id]: { durationSec: 5, resolution: '720p' } },
  }), /Video settings changed/);
  assert.equal(state.videoSubmissions.length, 0);
  const data = await reopen();
  assert.deepEqual([data.durationSec, data.resolution, data.takeHistory?.length ?? 0], [8, '1080p', 0]);
});

test('OPEND-7140: a recovered video keeps the original submission settings', async t => {
  const { studio, state, project, canvas, node, reopen } = await legacyVideoFixture(t);
  state.contentStatus = 503;
  await assert.rejects(studio.executor.runNode(project.id, canvas.id, node.id), /download HTTP 503/);
  assert.equal((await reopen()).durationSec, 8);
  const order = (await studio.store.getProject(project.id)).videoOrders![0];
  state.contentStatus = undefined;
  await studio.executor.recoverVideoOrder(project.id, order.id);
  const data = await reopen();
  assert.deepEqual([data.durationSec, data.resolution], [4, '480p']);
  assert.deepEqual(data.takeHistory?.map(take => [take.durationSec, take.resolution]), [[4, '480p']]);
  assert.equal(state.videoSubmissions.length, 1);
});

test('OPEND-7199: canvas defaults to the current director branch and only runs all after an explicit choice', async t => {
  const executablePath = resolveChromePath();
  if (!executablePath || !existsSync(path.join(WEB_DIST_DIR, 'index.html'))) return t.skip('Requires build and Chrome');
  const { studio, url, runtime } = await createTv104Fixture(t);
  const { project, canvas } = await studio.store.createProject({ name: 'Director versions' });
  const providerId = 'opendesign-account';
  await studio.store.addNode(project.id, canvas.id, {
    id: 'director', type: 'director', data: {
      label: 'Director', model: 'opendesign:deepseek-v4.1-flash', providerId, prompt: 'Story',
      scriptShots: [{ id: 'shot', index: 1, title: 'Shot', scene: 'Rain', durationSec: 5,
        visualPrompt: 'Rain', imageNodeId: 'new-image', videoNodeId: 'new-video' }],
    },
  });
  for (const version of ['old', 'new']) {
    const y = version === 'old' ? 80 : 900;
    await studio.store.addNode(project.id, canvas.id, {
      id: version + '-image', type: 'image', position: { x: 640, y },
      data: { label: 'Image', mode: 'text-to-image', model: 'opendesign:nano-banana-3', providerId, prompt: version },
    });
    await studio.store.addNode(project.id, canvas.id, {
      id: version + '-video', type: 'video', position: { x: 1200, y },
      data: { label: 'Video', mode: 'image-to-video', model: 'opendesign:happywan', providerId,
        prompt: version, durationSec: 5, resolution: '720p' },
    });
    await studio.store.connectNodes(project.id, canvas.id, { source: 'director', target: version + '-image' });
    await studio.store.connectNodes(project.id, canvas.id, { source: version + '-image', target: version + '-video' });
  }
  const browser = await runtime.launchBrowser({ executablePath, headless: true, args: ['--no-sandbox', '--disable-gpu'] });
  const page = await browser.newPage();
  page.setDefaultTimeout(10_000);
  await page.setViewport({ width: 1440, height: 900 });
  const submitted: { all?: boolean; nodeIds?: string[]; expectedVideoSpecs: Record<string, unknown> }[] = [];
  await page.setRequestInterception(true);
  page.on('request', request => {
    if (request.method() === 'POST' && request.url().endsWith('/canvases/' + canvas.id + '/run')) {
      submitted.push(JSON.parse(request.postData()!));
      return request.respond({ status: 400, contentType: 'application/json', body: '{"error":"Intercepted in test"}' });
    }
    return request.continue();
  });
  await page.goto(url + '/projects/' + project.id + '/canvas/' + canvas.id);
  await page.locator('.otv-bar-run-btn').click();
  await t.waitFor(() => assert.equal(submitted.length, 1));
  assert.deepEqual(submitted[0].nodeIds, ['new-image', 'new-video']);
  assert.equal(submitted[0].all, undefined);
  assert.deepEqual(Object.keys(submitted[0].expectedVideoSpecs), ['new-video']);
  await page.locator('[data-testid="director-run-options"]').click();
  await page.locator('[data-testid="director-run-all"]').click();
  await t.waitFor(() => assert.equal(submitted.length, 2));
  assert.equal(submitted[1].all, true);
  assert.equal(submitted[1].nodeIds, undefined);
  assert.deepEqual(Object.keys(submitted[1].expectedVideoSpecs).sort(), ['new-video', 'old-video']);

  // Deleting old shots must not switch the default back to rerunning the director.
  await studio.store.deleteNode(project.id, canvas.id, 'old-video');
  await studio.store.deleteNode(project.id, canvas.id, 'old-image');
  await page.reload();
  await page.locator('.otv-bar-run-btn').click();
  await t.waitFor(() => assert.equal(submitted.length, 3));
  assert.deepEqual(submitted[2].nodeIds, ['new-image', 'new-video']);
  assert.equal(submitted[2].all, undefined);
  assert.equal(await page.$('[data-testid="director-run-options"]'), null);
  // The branch starts below the fold until the initial fit brings it into view.
  const title = await page.locator('[data-id="new-image"] .otv-node-eyebrow-title').map(el => el.textContent).wait();
  assert.doesNotMatch(title ?? '', /当前|Current/);
});
