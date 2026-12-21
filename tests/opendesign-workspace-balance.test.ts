import { BRAND } from '../shared/brand.ts';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { discoverLocalAgents, inspectLocalAgent } from '../server/agents/discovery.ts';
import { createServer as createStudio } from '../server/index.ts';
import { manageOpenDesignFixture } from './opendesign-fixture.ts';
import { fetchAtlasCloudModels } from '../server/providers/atlascloud.ts';
import {
  clearOpenDesignCaches,
  extractUpstreamCostUsd,
  generateOpenDesignAudio,
  generateOpenDesignText,
  getAccountStatus,
  getAgentLinkProfile,
  getOpenDesignBearer,
  getOpenDesignCacheEpoch,
  normalizeOpenDesignRow,
  parseOpenDesignBillingSnapshot,
  parseOpenDesignBillingSummary,
  parseOpenDesignDescriptionPrice,
  parseOpenDesignWorkspacesPayload,
} from '../server/providers/opendesign.ts';
import { loadLocalEnvOnce, ProviderService } from '../server/providers/store.ts';
import {
  computeEstimatedCostUsd, findCuratedModel,
  estimateModelGenerationCostUsd,
  quoteModelGenerationCostUsd,
  resolveModelAlias,
} from '../shared/model-presets.ts';
import { audioGenerationPrompt } from '../shared/node-validation.ts';
import type { CanvasDocument, CanvasNode } from '../shared/types.ts';
import { checkBrowserLoginOnce, pollBrowserLogin } from '../web/src/store/login-poll.ts';

interface WorkspaceMockRecord {
  workspaceId: string;
  workspaceName: string;
  workspaceType: 'personal' | 'team';
  role: string;
  isDefault?: boolean;
  memberCount: number;
  balanceUsd: string;
  planTier: string;
  planStatus: string;
  billingInterval: string | null;
  subscriptionCreditsUsd?: string;
  rechargeCreditsUsd?: string;
  snapshotStatus?: number;
  snapshotWorkspaceId?: string;
}

async function createWorkspaceFixture(t: TestContext) {
  const home = await mkdtemp(path.join(os.tmpdir(), 'opentv-od-ws-'));
  const runtime = manageOpenDesignFixture(t, home);
  const amr = path.join(home, '.amr');
  await mkdir(amr, { recursive: true });
  loadLocalEnvOnce(home);

  const originalEnv = process.env;
  runtime.setEnvironment({
    HOME: home,
    USERPROFILE: home,
    AMR_HOME: amr,
    LOCALAPPDATA: home,
    XDG_DATA_HOME: home,
    TEMP: home,
    TMP: home,
    TMPDIR: home,
    OPENTV_VELA_BIN: path.join(home, 'nonexistent-vela'),
    OPENTV_TELEMETRY: '0',
    NO_PROXY: '127.0.0.1,localhost',
    SystemRoot: originalEnv.SystemRoot,
    NODE_TEST_CONTEXT: originalEnv.NODE_TEST_CONTEXT,
  });
  clearOpenDesignCaches();

  const controlKey = randomUUID();
  const runtimeKey = randomUUID();
  const user2ControlKey = randomUUID();
  const user2RuntimeKey = randomUUID();

  const state: {
    workspacesByToken: Record<string, WorkspaceMockRecord[]>;
    recordedHeaders: Array<{ url: string; workspaceHeader: string | undefined }>;
    summaryStatus: number;
    summaryTier?: string;
    billingSummaryRequests: number;
    workspacesStatus: number;
    beforeWorkspaces?: () => Promise<void>;
    imageActualCostUsd?: number;
    videoActualCostUsd?: number;
    audioActualCostUsd?: number;
    speechVoices: string[];
    linkStatus?: number;
    mediaStatus?: number;
    mediaModels?: unknown[];
    textUsageCostUsd?: number;
  } = {
    workspacesByToken: {
      [`Bearer ${controlKey}`]: [
        {
          workspaceId: 'ws_nexu_team',
          workspaceName: 'nexu',
          workspaceType: 'team',
          role: 'member',
          memberCount: 12,
          balanceUsd: '42.8000',
          planTier: 'team',
          planStatus: 'active',
          billingInterval: 'monthly',
          subscriptionCreditsUsd: '30.0000',
          rechargeCreditsUsd: '12.8000',
        },
        {
          workspaceId: 'ws_personal_amy',
          workspaceName: "Amy Shang's workspace",
          workspaceType: 'personal',
          role: 'owner',
          isDefault: true,
          memberCount: 1,
          balanceUsd: '0.4345',
          planTier: 'go',
          planStatus: 'active',
          billingInterval: 'monthly',
          subscriptionCreditsUsd: '0.0000',
          rechargeCreditsUsd: '0.4345',
        },
      ],
      [`Bearer ${user2ControlKey}`]: [
        {
          workspaceId: 'ws_personal_bob',
          workspaceName: "Bob's workspace",
          workspaceType: 'personal',
          role: 'owner',
          isDefault: true,
          memberCount: 1,
          balanceUsd: '9.5000',
          planTier: 'pro',
          planStatus: 'active',
          billingInterval: 'monthly',
          subscriptionCreditsUsd: '9.5000',
          rechargeCreditsUsd: '0.0000',
        },
      ],
    },
    recordedHeaders: [],
    speechVoices: [],
    summaryStatus: 200,
    billingSummaryRequests: 0,
    workspacesStatus: 200,
  };

  const tinyPng = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=',
    'base64',
  );
  const tinyMp4 = Buffer.from('00000018667479706d703432', 'hex');
  const tinyMp3 = Buffer.from('49443303000000000000', 'hex');

  const upstream = createServer(async (req, res) => {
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

    if (url === '/atlas/api/v1/models') {
      return json({ data: [
        { type: 'audio', model: 'elevenlabs/v4-turbo/text-to-speech', price: { actual: { base_price: 0.0001, unit: 'character' } } },
        { type: 'audio', model: 'custom-tts', price: { actual: { base_price: 0.01, unit: 'credit' } } },
        { type: 'audio', model: 'google/gemini-2.5-flash-tts', price: null },
        { type: 'audio', model: 'range-tts', price: { actual: { base_price: '0.12-1.50', unit: 'character' } } },
      ] });
    }

    if (url.startsWith('/mock-asset/')) {
      const isAudio = url.endsWith('.mp3');
      res.writeHead(200, { 'Content-Type': isAudio ? 'audio/mpeg' : 'image/png' });
      res.end(isAudio ? tinyMp3 : tinyPng);
      return;
    }

    if (url === '/api/v1/workspaces') {
      if (!auth || !state.workspacesByToken[auth]) return json({ error: 'unauthorized' }, 401);
      await state.beforeWorkspaces?.();
      if (state.workspacesStatus !== 200) return json({ error: 'ws_failed' }, state.workspacesStatus);
      const items = state.workspacesByToken[auth].map((w) => ({
        workspaceId: w.workspaceId,
        workspaceName: w.workspaceName,
        workspaceType: w.workspaceType,
        role: w.role,
        ...(w.isDefault ? { isDefault: true } : {}),
        memberCount: w.memberCount,
        memberStatus: 'active',
        lifecycleState: 'active',
      }));
      return json({ items });
    }

    const snapMatch = /^\/api\/v1\/workspaces\/([^/]+)\/billing\/snapshot$/.exec(url);
    if (snapMatch) {
      if (!auth || !state.workspacesByToken[auth]) return json({ error: 'unauthorized' }, 401);
      const wsId = decodeURIComponent(snapMatch[1]);
      const ws = state.workspacesByToken[auth].find((w) => w.workspaceId === wsId);
      if (!ws) return json({ error: 'not_found' }, 404);
      if (ws.snapshotStatus && ws.snapshotStatus !== 200) {
        return json({ error: 'snapshot_error' }, ws.snapshotStatus);
      }
      const breakdown: Array<{ kind: string; amountUsd: string }> = [];
      if (ws.subscriptionCreditsUsd !== undefined) {
        breakdown.push({ kind: 'plan_grant', amountUsd: ws.subscriptionCreditsUsd });
      }
      if (ws.rechargeCreditsUsd !== undefined) {
        breakdown.push({ kind: 'recharge', amountUsd: ws.rechargeCreditsUsd });
      }
      return json({
        schemaVersion: 1,
        billingMode: 'shared',
        workspaceId: ws.snapshotWorkspaceId ?? ws.workspaceId,
        billing: { billingState: ws.planStatus, planId: ws.planTier },
        plan: {
          tier: ws.planTier,
          interval: ws.billingInterval,
          status: ws.planStatus,
          currentPeriodEnd: '2026-12-24T00:00:00.000Z',
        },
        wallet: {
          balanceUsd: ws.balanceUsd,
          expiresAt: '2026-12-24T00:00:00.000Z',
          updatedAt: '2026-12-15T13:15:00.000Z',
        },
        walletBreakdown: breakdown,
      });
    }

    if (url === '/api/v1/billing/summary') {
      state.billingSummaryRequests += 1;
      if (!auth || !state.workspacesByToken[auth]) return json({ error: 'unauthorized' }, 401);
      if (state.summaryStatus !== 200) return json({ error: 'summary_error' }, state.summaryStatus);
      const personal = state.workspacesByToken[auth].find((w) => w.workspaceType === 'personal');
      if (!personal) return json({ error: 'not_found' }, 404);
      return json({
        balanceUsd: personal.balanceUsd,
        subscriptionCreditsUsd: personal.subscriptionCreditsUsd ?? '0.0000',
        rechargeCreditsUsd: personal.rechargeCreditsUsd ?? personal.balanceUsd,
        totalAvailableCreditsUsd: personal.balanceUsd,
        membershipTier: state.summaryTier ?? personal.planTier,
        billingInterval: personal.billingInterval,
        subscriptionStatus: personal.planStatus,
        subscriptionEntitlementStatus: personal.planStatus,
        subscriptionCurrentPeriodEnd: '2026-12-24T00:00:00.000Z',
        totalConsumedUsd: '1.2500',
        todayConsumedUsd: '0.1200',
        updatedAt: '2026-12-15T13:15:00.000Z',
      });
    }

    if (url === '/api/v1/media/models/byteplus-tts-2/schema') {
      return json({ properties: { voice: { enum: [`${wsHeader}-fallback`] } } });
    }

    if (url === '/api/v1/media/models?include_audio=true&expand=schema') {
      state.recordedHeaders.push({ url, workspaceHeader: wsHeader });
      if (state.mediaStatus) return json({ error: 'media_error' }, state.mediaStatus);
      if (state.mediaModels) return json({ models: state.mediaModels });
      const baseModels = [
        {
          model: 'nano-banana-3',
          kind: 'image',
          display_name: 'Nano Banana 3',
          description: 'Crisp image generation ($0.017/image).',
          enabled: true,
        },
        {
          model: 'happywan',
          kind: 'video',
          display_name: 'HappyWan',
          description: 'Fast video generation ($0.045/s).',
          enabled: true,
          capabilities: {
            durations: { values: [5, 10], default: 5 },
            resolutions: { values: ['720p', '1080p'], default: '720p' },
          },
        },
        {
          model: 'byteplus-tts-2',
          kind: 'audio_speech',
          display_name: 'BytePlus Seed Speech',
          description: 'Fast multilingual TTS ($0.03/1K characters).',
          input_schema: { properties: { voice: { enum: [`${wsHeader}-voice`] } } },
          enabled: true,
        },
      ];
      if (wsHeader === 'ws_nexu_team') {
        baseModels.push({
          model: 'magi-2',
          kind: 'video',
          display_name: 'MAGI-2 Team',
          description: 'Team flagship video ($0.05/s).',
          enabled: true,
          capabilities: {
            durations: { values: [5], default: 5 },
            resolutions: { values: ['1080p'], default: '1080p' },
          },
        });
      }
      return json({ models: baseModels });
    }

    if (url === '/link/v1/models') {
      if (state.linkStatus) return json({ error: 'link_error' }, state.linkStatus);
      state.recordedHeaders.push({ url, workspaceHeader: wsHeader });
      const data = [
        {
          id: 'deepseek-v4.1-flash',
          name: 'DeepSeek V4.1 Flash',
          default: true,
          enabled: true,
          architecture: { input_modalities: ['text'], output_modalities: ['text'] },
        },
        ...(wsHeader === 'ws_nexu_team'
          ? [
              {
                id: 'claude-sonnet-5.5',
                name: 'Claude Sonnet 5.5 Team',
                enabled: true,
                architecture: { input_modalities: ['text'], output_modalities: ['text'] },
              },
            ]
          : []),
      ];
      return json({ data });
    }

    if (url === '/link/v1/chat/completions') {
      state.recordedHeaders.push({ url, workspaceHeader: wsHeader });
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const body = JSON.parse(raw) as { model?: string };
      return json({
        choices: [{ message: { content: `ok:${body.model ?? ''}:${wsHeader ?? 'none'}` } }],
        usage: {
          prompt_tokens: 1200,
          completion_tokens: 800,
          total_tokens: 2000,
          ...(state.textUsageCostUsd !== undefined ? { cost_usd: state.textUsageCostUsd } : {}),
        },
      });
    }

    if (url === '/api/v1/media/images/generations') {
      state.recordedHeaders.push({ url, workspaceHeader: wsHeader });
      return json({ task_id: 'img-task-1' });
    }
    if (url === '/api/v1/media/images/tasks/img-task-1') {
      state.recordedHeaders.push({ url, workspaceHeader: wsHeader });
      return json({
        status: 'succeeded',
        assets: [{ url: `${apiUrl}/mock-asset/out.png` }],
        ...(state.imageActualCostUsd !== undefined
          ? { actual_cost_usd: state.imageActualCostUsd }
          : {}),
      });
    }

    if (url === '/api/v1/media/videos/tasks') {
      state.recordedHeaders.push({ url, workspaceHeader: wsHeader });
      return json({ task_id: 'vid-task-1' });
    }
    if (url === '/api/v1/media/videos/tasks/vid-task-1') {
      state.recordedHeaders.push({ url, workspaceHeader: wsHeader });
      return json({
        status: 'succeeded',
        ...(state.videoActualCostUsd !== undefined
          ? { usage: { cost_usd: state.videoActualCostUsd } }
          : {}),
      });
    }
    if (url === '/api/v1/media/videos/tasks/vid-task-1/content') {
      state.recordedHeaders.push({ url, workspaceHeader: wsHeader });
      res.writeHead(200, { 'Content-Type': 'video/mp4' });
      res.end(tinyMp4);
      return;
    }

    if (url === '/api/v1/media/audio/sound-effects') {
      state.recordedHeaders.push({ url, workspaceHeader: wsHeader });
      return json({ error: 'unexpected_submission' }, 400);
    }
    if (url === '/api/v1/media/audio/speech') {
      state.recordedHeaders.push({ url, workspaceHeader: wsHeader });
      let raw = '';
      for await (const chunk of req) raw += chunk;
      state.speechVoices.push(JSON.parse(raw).voice);
      return json({ task_id: 'aud-task-1' });
    }
    if (url === '/api/v1/media/audio/tasks/aud-task-1') {
      state.recordedHeaders.push({ url, workspaceHeader: wsHeader });
      return json({
        status: 'succeeded',
        assets: [{ url: `${apiUrl}/mock-asset/out.mp3` }],
        ...(state.audioActualCostUsd !== undefined
          ? { cost_usd: state.audioActualCostUsd }
          : {}),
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

  const signInAs = async (which: 'amy' | 'bob', clearCache = true) => {
    const prod =
      which === 'amy'
        ? {
            apiUrl,
            linkUrl: `${apiUrl}/link`,
            controlKey,
            runtimeKey,
            user: {
              id: 'nw6rji66f3lckec7iugxjkhp',
              email: 'shangxinyu@refly.ai',
              name: 'Amy Shang',
            },
          }
        : {
            apiUrl,
            linkUrl: `${apiUrl}/link`,
            controlKey: user2ControlKey,
            runtimeKey: user2RuntimeKey,
            user: {
              id: 'bob-user-2',
              email: 'bob@example.com',
              name: 'Bob',
            },
          };
    await writeFile(path.join(amr, 'config.json'), JSON.stringify({ profiles: { prod } }));
    if (clearCache) clearOpenDesignCaches();
  };

  const signOut = async () => {
    await rm(path.join(amr, 'config.json'), { force: true });
    clearOpenDesignCaches();
  };

  const providers = new ProviderService(path.join(home, 'config.json'));
  await providers.upsertProvider({
    id: 'atlascloud',
    kind: 'atlascloud',
    enabled: true,
    baseUrl: `${apiUrl}/atlas`,
    apiKey: '',
  });

  return { home, amr, runtime, apiUrl, state, providers, signInAs, signOut };
}

test('parsers normalize workspaces, billing snapshots/summaries, pricing descriptions, and cost estimates', () => {
  const workspaces = parseOpenDesignWorkspacesPayload({
    items: [
      {
        workspaceId: 'ws_z',
        workspaceName: 'Zeta Team',
        workspaceType: 'team',
        role: 'member',
        memberStatus: 'active',
        lifecycleState: 'active',
      },
      {
        workspaceId: 'ws_deleted',
        workspaceName: 'Deleted Team',
        workspaceType: 'team',
        lifecycleState: 'deleted',
      },
      {
        workspaceId: 'ws_nexu',
        workspaceName: 'nexu',
        workspaceType: 'team',
        role: 'owner',
        memberCount: 8,
        memberStatus: 'active',
        lifecycleState: 'active',
      },
      {
        workspaceId: 'ws_personal',
        workspaceName: 'Personal',
        workspaceType: 'personal',
        isDefault: true,
        role: 'owner',
        memberStatus: 'active',
        lifecycleState: 'active',
      },
    ],
  });
  assert.deepEqual(
    workspaces.map((w) => w.workspaceId),
    ['ws_personal', 'ws_nexu', 'ws_z'],
  );

  const snapshot = parseOpenDesignBillingSnapshot({
    billingMode: 'shared',
    billing: { billingState: 'active', planId: 'pro' },
    plan: { tier: 'pro', interval: 'month', status: 'active' },
    wallet: { balanceUsd: '115.9782', updatedAt: '2026-12-15T13:12:38.997Z' },
    walletBreakdown: [
      { kind: 'plan_grant', amountUsd: '100.0000' },
      { kind: 'recharge', amountUsd: '15.9782' },
    ],
  });
  assert.ok(snapshot);
  assert.equal(snapshot.balanceUsd, 115.9782);
  assert.equal(snapshot.subscriptionCreditsUsd, 100);
  assert.equal(snapshot.rechargeCreditsUsd, 15.9782);
  assert.equal(snapshot.planTier, 'pro');

  const summary = parseOpenDesignBillingSummary({
    balanceUsd: '0.4345',
    subscriptionCreditsUsd: '0.0000',
    rechargeCreditsUsd: '0.4345',
    totalAvailableCreditsUsd: '0.4345',
    membershipTier: 'go',
    billingInterval: 'monthly',
    subscriptionEntitlementStatus: 'active',
    totalConsumedUsd: '4.0218',
    todayConsumedUsd: '1.8877',
  });
  assert.ok(summary);
  assert.equal(summary.balanceUsd, 0.4345);
  assert.equal(summary.planTier, 'go');
  assert.equal(summary.rechargeCreditsUsd, 0.4345);
  assert.equal(summary.totalConsumedUsd, 4.0218);

  assert.deepEqual(parseOpenDesignDescriptionPrice('Fast TTS ($0.03/1K characters).', 'audio'), {
    priceUsd: 0.03,
    priceUnit: '1k-chars',
  });
  assert.deepEqual(parseOpenDesignDescriptionPrice('Video ($0.048–$0.052/s).', 'video'), {});
  assert.deepEqual(parseOpenDesignDescriptionPrice('Image ($0.018/image).', 'image'), {
    priceUsd: 0.018,
    priceUnit: 'image',
  });
  assert.equal(extractUpstreamCostUsd({ usage: { credits_used: 2250, credits_per_usd: 10_000 } }), 0.225);

  // resolveModelAlias MUST keep opendesign: prefix and bare OpenDesign model IDs intact for routing.
  assert.equal(resolveModelAlias('opendesign:nano-banana-3'), 'opendesign:nano-banana-3');
  assert.equal(resolveModelAlias('seedream-5.5'), 'seedream-5.5');
  assert.equal(resolveModelAlias('happywan-lite'), 'happywan-lite');
  assert.equal(resolveModelAlias('kling-4.5-preview'), 'kling-4.5-preview');

  const happywan = normalizeOpenDesignRow({
    model: 'happywan',
    kind: 'video',
    display_name: 'HappyWan',
  });
  assert.ok(happywan);
  assert.equal(happywan.priceUsd, undefined);
  assert.equal(estimateModelGenerationCostUsd(happywan, { durationSec: 5 }), 0.225);
  assert.equal(
    estimateModelGenerationCostUsd(happywan, { durationSec: Number.NaN, count: Number.NaN }),
    0.225,
  );
  assert.equal(
    estimateModelGenerationCostUsd(happywan, { durationSec: 5, actualCostUsd: 0.19 }),
    0.19,
  );
  assert.ok(
    estimateModelGenerationCostUsd({
      id: 'opendesign:seedream-5.5',
      modality: 'image',
      providerKind: 'opendesign-account',
    }) > 0,
  );
  assert.ok(
    estimateModelGenerationCostUsd({
      id: 'opendesign:custom-unlisted-model',
      modality: 'image',
      providerKind: 'opendesign-account',
    }) > 0,
  );
});

test('OPEND-7222: range endpoints and curated rates cannot stand in for workspace quotes', () => {
  for (const [kind, model, description] of [
    ['video', 'magi-2', 'Native 1080p video generation'],
    ['video', 'magi-2', 'Cinematic video generation ($0.05/s).'],
    ['image', 'gpt-image-2', ''],
    ['video', 'magi-2', 'Video ($0.048–$0.052/s).'],
    ['video', 'happywan', '$0.048 - 0.052/second'],
    ['video', 'happywan', '$3 — $6/minute'],
    ['image', 'nano-banana-2', '$0.08–$0.12/image'],
    ['image', 'gpt-image-2', '$0.0091-$0.222/task'],
  ]) {
    const row = normalizeOpenDesignRow({ kind, model, description })!;
    assert.equal(row.priceUsd, undefined, description);
    assert.equal(quoteModelGenerationCostUsd(row, { durationSec: 4, resolution: '1080p' }), undefined);
  }
});

test('OPEND-7217: Lite models never use standard, generic or ambiguous prices', () => {
  for (const model of ['happywan-lite', 'nano-banana-3-lite', 'nano-banana-2-lite']) {
    const kind = model === 'happywan-lite' ? 'video' : 'image';
    const unknown = normalizeOpenDesignRow({ model, kind, description: '' })!;
    assert.equal(unknown.priceUsd, undefined, model);
    assert.equal(computeEstimatedCostUsd(model), 0);
    assert.equal(computeEstimatedCostUsd(unknown.id), 0);
    assert.equal(estimateModelGenerationCostUsd(unknown), 0);
    assert.equal(estimateModelGenerationCostUsd(unknown, { actualCostUsd: 0.013 }), 0.013);
  }
  const image = { model: 'nano-banana-2-lite', kind: 'image', description: '$0.042/image' };
  assert.equal(normalizeOpenDesignRow(image)!.priceUsd, 0.042);
  for (const pricing of [
    { unit: 'per_second', display: '$0.002 / second' },
    { unit: 'per_image', display: '$0.001–$0.012 / image' },
    { unit: 'per_image', display: '$0.001 / image', tiers: [{ label: 'high / 1K', rate_usd: 0.001 }] },
  ]) assert.equal(normalizeOpenDesignRow({ ...image, pricing })!.priceUsd, undefined);
});

test('OPEND-7217: catalog price precedes description and follows the selected resolution', () => {
  const image = normalizeOpenDesignRow({
    model: 'nano-banana-3-lite', kind: 'image', description: '$0.017/image',
    pricing: { unit: 'per_image', display: '$0.001 / image', tiers: [] },
  })!;
  assert.deepEqual([image.priceUsd, image.priceUnit], [0.001, 'image']);
  const video = normalizeOpenDesignRow({
    model: 'happywan-lite', kind: 'video', description: '$0.045/s',
    capabilities: { resolutions: { values: ['480p'], default: '480p' } },
    pricing: { unit: 'per_second', display: '$0.002 / second', tiers: [{ label: '480p', rate_usd: 0.002 }] },
  })!;
  assert.deepEqual([video.priceUsd, video.priceUnit], [0.002, 'second']);
  assert.equal(quoteModelGenerationCostUsd(video, { durationSec: 5 }), 0.01);
  assert.equal(estimateModelGenerationCostUsd(video, { durationSec: 10, resolution: '480p' }), 0.02);
  assert.equal(estimateModelGenerationCostUsd(video, { durationSec: 5, resolution: '720p' }), 0);
  const tiered = normalizeOpenDesignRow({
    model: 'nano-banana-2', kind: 'image', description: '$0.08–$0.12/image',
    capabilities: { sizes: { values: ['1K', '2K'] } },
    pricing: { unit: 'per_image', tiers: [
      { label: '1K', rate_usd: 0.08 }, { label: '2K', rate_usd: 0.12 }, { label: '4K', rate_usd: 0.18 },
    ] },
  })!;
  assert.equal(tiered.priceUsd, undefined);
  assert.equal(quoteModelGenerationCostUsd(tiered), 0.08);
  assert.equal(quoteModelGenerationCostUsd(tiered, { resolution: '2K' }), 0.12);
  assert.equal(quoteModelGenerationCostUsd(tiered, { resolution: '4K' }), undefined);
  const flat = normalizeOpenDesignRow({
    model: 'happywan-lite', kind: 'video', description: 'Video ($0.045/s).',
    capabilities: { resolutions: { values: ['480p'] }, durations: { values: [5] } },
    pricing: { unit: 'per_second', display: '$0.002 / second', tiers: [] },
  })!;
  assert.doesNotMatch(flat.description ?? '', /\$/);
  assert.equal(quoteModelGenerationCostUsd(flat, { durationSec: 5, resolution: '480p' }), 0.01);
  assert.equal(quoteModelGenerationCostUsd(flat, { durationSec: 10, resolution: '480p' }), undefined);
  assert.equal(quoteModelGenerationCostUsd(flat, { durationSec: 5, resolution: '720p' }), undefined);
});

test('OPEND-7217: estimated usage follows the corrected outbound image and video specs', async t => {
  const { providers, state, signInAs } = await createWorkspaceFixture(t);
  state.mediaModels = [
    { model: 'happywan-lite', kind: 'video',
      capabilities: { resolutions: { values: ['480p'] }, durations: { values: [5] } },
      pricing: { unit: 'per_second', tiers: [{ label: '480p', rate_usd: 0.002 }] } },
    { model: 'nano-banana-3-lite', kind: 'image',
      capabilities: { sizes: { values: ['1K'] } },
      pricing: { unit: 'per_image', tiers: [{ label: '1K', rate_usd: 0.001 }] } },
  ];
  await signInAs('amy');
  const video = await providers.generateVideo({ model: 'opendesign:happywan-lite', prompt: 'test', resolution: '720p', duration: 10 });
  const image = await providers.generateImage({ model: 'opendesign:nano-banana-3-lite', prompt: 'test', resolution: '2K' });
  assert.deepEqual([video.estimatedCostUsd, image.estimatedCostUsd], [0.01, 0.001]);
});

test('OPEND-7213: Atlas audio uses the live unit before a conflicting curated price', async t => {
  const { apiUrl } = await createWorkspaceFixture(t);
  const models = await fetchAtlasCloudModels({ baseUrl: `${apiUrl}/atlas` });
  const speech = models.find(model => model.id === 'elevenlabs/v4-turbo/text-to-speech')!;
  assert.equal(speech.priceLabel, '$0.0001/char');
  assert.equal(quoteModelGenerationCostUsd(speech, { charCount: 1200 }), 0.12);
  for (const id of ['custom-tts', 'range-tts', 'google/gemini-2.5-flash-tts']) {
    assert.equal(models.find(model => model.id === id)!.priceUnit, undefined, id);
  }
});

test('OPEND-7213: speech estimates use the catalog rate and exact character count', () => {
  for (const [model, rate, expected] of [
    ['byteplus-tts-2', 0.03, [0.00018, 0.018, 0.036]],
    ['elevenlabs-v3', 0.10, [0.0006, 0.060, 0.120]],
  ] as const) {
    const speech = normalizeOpenDesignRow({
      model, kind: 'audio_speech', llm_description: `Speech ($${rate}/1K characters).`,
    })!;
    assert.deepEqual([6, 600, 1200].map(charCount => estimateModelGenerationCostUsd(speech, { charCount })), expected);
    assert.equal(estimateModelGenerationCostUsd(speech, { charCount: 1_000_000 }), rate * 1000);
    assert.equal(estimateModelGenerationCostUsd(speech, { charCount: 6, actualCostUsd: 0.02 }), 0.02);
    for (const charCount of [0, undefined, -1, Infinity, NaN]) {
      assert.equal(quoteModelGenerationCostUsd(speech, { charCount }), undefined);
      assert.equal(estimateModelGenerationCostUsd(speech, { charCount }), 0);
    }
    assert.equal(computeEstimatedCostUsd(speech.id), 0);
    const unknown = normalizeOpenDesignRow({ model, kind: 'audio_speech' })!;
    assert.equal(unknown.priceUsd, undefined);
    assert.equal(quoteModelGenerationCostUsd(unknown, { charCount: 1200 }), undefined);
    assert.equal(estimateModelGenerationCostUsd(unknown, { charCount: 1200 }), 0);
  }
});

test('OPEND-7213: audio quotes use only the dialogue actually sent, including upstream fallback', () => {
  const node = (id: string, type: CanvasNode['type'], prompt: string): CanvasNode => ({
    id, type, position: { x: 0, y: 0 }, data: { label: id, nodeType: type, status: 'idle', prompt },
  });
  const audio = node('audio', 'audio', ' 前缀 ');
  const script = node('script', 'script', 'unused');
  script.data.outputText = '  你好🌍 ';
  const canvas: CanvasDocument = {
    id: 'canvas', projectId: 'project', name: 'test', createdAt: '', updatedAt: '',
    nodes: [audio, script, node('text', 'text', '下一站'), node('image', 'image', 'ignored')],
    edges: ['script', 'text', 'script', 'image'].map((source, index) => ({ id: String(index), source, target: audio.id })),
  };
  assert.equal(audioGenerationPrompt(audio, canvas), '前缀\n\n你好🌍\n\n下一站');
  audio.data.dialogueText = ' 明确台词 ';
  assert.equal(audioGenerationPrompt(audio, canvas), '明确台词');
  audio.data.dialogueText = audio.data.prompt = '  ';
  assert.equal(audioGenerationPrompt(audio, canvas), '你好🌍\n\n下一站');
  assert.equal(audioGenerationPrompt(audio), '');
});

test('OPEND-7213: pricing units override descriptions without guessing ambiguous rates', () => {
  const estimate = (pricing: unknown, durationSec?: number) => estimateModelGenerationCostUsd(
    normalizeOpenDesignRow({
      model: 'byteplus-tts-2', kind: 'audio_speech', description: '$0.003/request', pricing,
    })!, { charCount: 1200, durationSec },
  );
  assert.equal(estimate({ unit: 'per_1000_characters', display: '$0.08 / 1K characters', tiers: [] }), 0.096);
  assert.equal(estimate({ unit: 'per_character', display: '$0.00004 / character' }), 0.048);
  assert.equal(estimate({ unit: 'per_second', display: '$0.04 / second' }, 10), 0.4);
  assert.equal(estimate({ unit: 'per_second', display: '$0.04 / second' }), 0);
  assert.equal(estimate({ unit: 'per_run', display: '$0.02 / run' }), 0.02);
  for (const pricing of [
    { unit: 'per_credit', display: '$1 / credit' }, { unit: 'per_character' },
    { unit: 'per_run', display: '$0.04 / character' },
    { unit: 'per_1000_characters', display: '$0.02–$0.05 / 1K characters' },
  ]) assert.equal(estimate(pricing), 0);
});

test('fails closed without querying personal billing summary when /api/v1/workspaces fails and no workspace preference exists', async (t) => {
  const { providers, state, signInAs } = await createWorkspaceFixture(t);
  await signInAs('amy');
  state.workspacesStatus = 500;
  state.summaryStatus = 200;
  state.billingSummaryRequests = 0;

  const status = await providers.getAccountStatus(true);
  assert.equal(status.billing, undefined);
  assert.ok(status.billingSyncWarning);
  assert.equal(status.workspaceId, undefined);
  assert.equal(state.billingSummaryRequests, 0);

  // Legacy/mock servers that omit /api/v1/workspaces (404) skip summary lookup without a warning.
  clearOpenDesignCaches();
  state.workspacesStatus = 404;
  state.billingSummaryRequests = 0;
  const legacy = await providers.getAccountStatus(true);
  assert.equal(legacy.billing, undefined);
  assert.equal(legacy.billingSyncWarning, undefined);
  assert.equal(state.billingSummaryRequests, 0);
  state.workspacesStatus = 200;
});

test('OPEND-7211: concurrent cold runs leave the foreground workspace and scope intact', { timeout: 10000 }, async t => {
  const { providers, state, signInAs } = await createWorkspaceFixture(t);
  await signInAs('amy');
  const both = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let calls = 0;
  state.beforeWorkspaces = async () => {
    if (++calls === 2) both.resolve();
    await release.promise;
  };
  const run = () => providers.withWorkflowAccount(undefined, async () => (await providers.getAccountStatus()).workspaceId);
  const runs = Promise.all([run(), run()]);
  await both.promise;
  state.beforeWorkspaces = undefined;
  const foreground = await providers.setActiveOpenDesignWorkspace('ws_nexu_team');
  const epoch = getOpenDesignCacheEpoch();
  release.resolve();
  assert.deepEqual(await runs, ['ws_personal_amy', 'ws_personal_amy']);
  const current = await providers.getAccountStatus();
  assert.equal(current.workspaceId, 'ws_nexu_team');
  assert.equal(current.accountScope, foreground.accountScope);
  assert.equal(getOpenDesignCacheEpoch(), epoch);

  await providers.withWorkflowAccount(current.accountScope, async () => {
    state.workspacesStatus = 503;
    assert.equal((await providers.getAccountStatus(true)).activeWorkspace, undefined);
    assert.equal((await providers.getAccountStatus()).activeWorkspace?.workspaceId, 'ws_nexu_team');
  });
});

test('OPEND-7211: direct text rechecks membership and rejects a workspace switch before dispatch', async t => {
  const { providers, state, signInAs } = await createWorkspaceFixture(t);
  await signInAs('amy');
  await providers.setActiveOpenDesignWorkspace('ws_nexu_team');
  const generate = (beforeDispatch?: () => Promise<void>) => providers.generateText({
    model: 'opendesign:deepseek-v4.1-flash',
    messages: [{ role: 'user', content: 'hello' }], beforeDispatch,
  });
  const memberships = Object.values(state.workspacesByToken)[0]!;
  const removed = memberships.shift()!;
  assert.equal(removed.workspaceId, 'ws_nexu_team');
  await assert.rejects(generate(), { name: 'WorkspaceUnavailableError' });
  await assert.rejects(providers.getAgentLinkProfile('dispatch'), { name: 'WorkspaceUnavailableError' });
  memberships.unshift(removed);
  await assert.rejects(generate(async () => {
    await providers.setActiveOpenDesignWorkspace('ws_personal_amy');
  }), { name: 'WorkspaceUnavailableError' });
  state.workspacesStatus = 503;
  await assert.rejects(generate(), { name: 'WorkspaceUnavailableError' });
  assert.equal(state.recordedHeaders.filter(r => r.url.endsWith('/chat/completions')).length, 0);
  state.workspacesStatus = 200;
  assert.match((await generate()).content, /ws_personal_amy/);
});

test('OPEND-7211: workflow submission and later retrieval use the same account identity', async t => {
  const { providers, signInAs } = await createWorkspaceFixture(t);
  await signInAs('bob');
  const { accountScope } = await providers.getAccountStatus(true);
  const submitted = await providers.withWorkflowAccount(accountScope, () =>
    getOpenDesignBearer(undefined, accountScope, true));
  const retrieved = await getOpenDesignBearer(undefined, accountScope);
  assert.ok(submitted && retrieved);
  assert.equal(submitted.userId, 'bob-user-2');
  assert.equal(submitted.email, 'bob@example.com');
  assert.equal(submitted.userId, retrieved.userId);
  assert.equal(submitted.email, retrieved.email);
  assert.equal(submitted.workspaceId, retrieved.workspaceId);
});

test('getAgentLinkProfile requires confirmation before using a fallback for a revoked preference', async (t) => {
  const { providers, state, signInAs } = await createWorkspaceFixture(t);
  await signInAs('amy');
  await writeFile(
    providers.configPath,
    JSON.stringify({
      openDesignWorkspaceByUser: {
        nw6rji66f3lckec7iugxjkhp: 'ws_revoked_removed',
      },
    }),
  );
  clearOpenDesignCaches();

  const reconciled = await providers.getAgentLinkProfile();
  assert.equal(reconciled, null);
  assert.equal((await providers.getAccountStatus()).workspaceConfirmationRequired, true);

  clearOpenDesignCaches();
  state.workspacesStatus = 500;
  const failed = await providers.getAgentLinkProfile();
  assert.equal(failed, null);
  assert.equal((await providers.getAccountStatus()).workspaceConfirmationRequired, undefined);
  state.workspacesStatus = 200;
});

test('POST /api/account/workspace rejects with 400 when the profile has no user identity to persist', async (t) => {
  const { home, runtime, amr, providers, signInAs } = await createWorkspaceFixture(t);
  await signInAs('amy');
  const amrConfigPath = path.join(amr, 'config.json');
  const amrConfig = JSON.parse(await readFile(amrConfigPath, 'utf8')) as {
    profiles: { prod: Record<string, unknown> };
  };
  delete amrConfig.profiles.prod.user;
  await writeFile(amrConfigPath, JSON.stringify(amrConfig));
  clearOpenDesignCaches();

  const studio = await createStudio({
    projectsDir: path.join(home, 'projects'),
    configPath: providers.configPath,
    templatesPath: path.join(home, 'templates.json'),
    enableWatcher: false,
    writeRuntimeState: false,
  });
  runtime.trackStudio(studio);
  const { url } = await studio.listen(0, '127.0.0.1');

  const res = await fetch(`${url}/api/account/workspace`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ workspaceId: 'ws_personal_amy' }),
  });
  assert.equal(res.status, 400);
  const body = (await res.json()) as { error: string };
  assert.match(body.error, /unable to determine OpenDesign user identity/);
  const persisted = JSON.parse(await readFile(providers.configPath, 'utf8')) as {
    openDesignWorkspaceByUser?: unknown;
  };
  assert.equal(persisted.openDesignWorkspaceByUser, undefined);
});

test('OPEND-7348: a completion notice during a focus check queues one verified account read', async () => {
  const win = Object.assign(new EventTarget(), { setTimeout: () => 1, clearTimeout: () => {} });
  const doc = Object.assign(new EventTarget(), { visibilityState: 'visible' });
  const refreshes: boolean[] = [];
  const stop = pollBrowserLogin(async refresh => {
    refreshes.push(refresh);
    return !refresh;
  }, win as unknown as Window & typeof globalThis, doc as unknown as Document);

  win.dispatchEvent(new Event('focus'));
  stop.onAccountUpdated();
  doc.dispatchEvent(new Event('visibilitychange'));
  assert.deepEqual(refreshes, [true]);
  await Promise.resolve();
  assert.deepEqual(refreshes, [true, false]);
  await Promise.resolve();
  assert.equal(stop.isActive(), false);
  stop.onAccountUpdated();
  assert.deepEqual(refreshes, [true, false]);
});

test('browser login poll keeps polling when a concurrent account refresh supersedes a stale status response', async () => {
  let loginAttempt = 1;
  let accountRequest = 5;
  let signedIn = false;
  const applied: Array<{ signedIn?: boolean }> = [];

  const keepPolling = await checkBrowserLoginOnce({
    attempt: 1,
    getLoginAttempt: () => loginAttempt,
    nextAccountRequest: () => ++accountRequest,
    getAccountRequest: () => accountRequest,
    isSignedIn: () => signedIn,
    fetchStatus: async () => {
      // Simulate a concurrent refreshAccount bumping accountRequest while the poll request is in flight.
      accountRequest += 1;
      return { signedIn: true };
    },
    onSignedIn: (status) => {
      applied.push(status);
    },
  });
  assert.equal(keepPolling, false);
  assert.equal(applied.length, 0);

  const stopPolling = await checkBrowserLoginOnce({
    attempt: 1,
    getLoginAttempt: () => loginAttempt,
    nextAccountRequest: () => ++accountRequest,
    getAccountRequest: () => accountRequest,
    isSignedIn: () => signedIn,
    fetchStatus: async () => ({ signedIn: true }),
    onSignedIn: (status) => {
      applied.push(status);
      signedIn = true;
    },
  });
  assert.equal(stopPolling, true);
  assert.equal(applied.length, 1);

  let fetched = false;
  const stopped = await checkBrowserLoginOnce({
    attempt: 1,
    getLoginAttempt: () => 2,
    nextAccountRequest: () => {
      throw new Error('should not request');
    },
    getAccountRequest: () => accountRequest,
    isSignedIn: () => false,
    fetchStatus: async () => {
      fetched = true;
      return { signedIn: true };
    },
    onSignedIn: () => {},
  });
  assert.equal(stopped, true);
  assert.equal(fetched, false);
});

test('OPEND-7130: speech catalog and schema fallback both use the selected workspace', async t => {
  const { state, signInAs } = await createWorkspaceFixture(t);
  await signInAs('amy');
  const request = { model: 'opendesign:byteplus-tts-2', prompt: '你好', workspaceId: 'ws_nexu_team', voice: 'Puck' };
  await assert.rejects(generateOpenDesignAudio(request), /no supported voice/);
  await generateOpenDesignAudio({ ...request, voice: 'ws_nexu_team-voice' });
  clearOpenDesignCaches();
  state.mediaStatus = 503;
  await assert.rejects(generateOpenDesignAudio(request), /no supported voice/);
  await generateOpenDesignAudio({ ...request, voice: 'ws_nexu_team-fallback' });
  assert.deepEqual(state.speechVoices, ['ws_nexu_team-voice', 'ws_nexu_team-fallback']);
});

test('OPEND-7139: personal summary supplies Plus only when the workspace snapshot lacks a tier', async t => {
  const { state, providers, signInAs } = await createWorkspaceFixture(t);
  await signInAs('amy');
  state.summaryTier = 'plus';
  assert.equal((await providers.getAccountStatus(true)).plan, 'go');

  const personal = Object.values(state.workspacesByToken).flat().find(w => w.workspaceId === 'ws_personal_amy')!;
  personal.planTier = ' ';
  const account = await providers.getAccountStatus(true);
  assert.equal(account.plan, 'plus');
  assert.equal(account.billing?.planTier, 'plus');
  assert.equal(account.billing?.source, 'workspace_snapshot');
});

function addPersonalMemberWorkspace(state: Awaited<ReturnType<typeof createWorkspaceFixture>>['state']) {
  const spaces = Object.values(state.workspacesByToken)[0];
  const owner = spaces.find(workspace => workspace.isDefault)!;
  owner.planTier = 'pro';
  owner.balanceUsd = '90';
  const member: WorkspaceMockRecord = {
    workspaceId: 'ws_member',
    workspaceName: 'Member space',
    workspaceType: 'personal',
    role: 'member',
    memberCount: 2,
    planTier: 'go',
    planStatus: 'active',
    balanceUsd: '12',
    billingInterval: null,
  };
  spaces.push(member);
  return { owner, member };
}

test('OPEND-7354: a personal member snapshot fails closed and recovers without the default summary', async t => {
  const { state, providers, signInAs } = await createWorkspaceFixture(t);
  await signInAs('amy');
  const { owner, member } = addPersonalMemberWorkspace(state);
  const initial = await providers.setActiveOpenDesignWorkspace(member.workspaceId);
  assert.equal(initial.plan, 'go');
  assert.equal(initial.billing?.balanceUsd, 12);
  state.billingSummaryRequests = 0;

  member.snapshotStatus = 503;
  const failed = await providers.getAccountStatus(true);
  assert.equal(failed.workspaceId, member.workspaceId);
  assert.equal(failed.plan, undefined);
  assert.equal(failed.billing, undefined);
  assert.ok(failed.billingSyncWarning);
  assert.equal(await providers.getAccountBalanceUsd(failed.accountScope), null);

  member.snapshotStatus = 200;
  const recovered = await providers.getAccountStatus(true);
  assert.equal(recovered.workspaceId, member.workspaceId);
  assert.equal(recovered.plan, 'go');
  assert.equal(recovered.billing?.balanceUsd, 12);
  assert.equal(recovered.billing?.source, 'workspace_snapshot');
  assert.equal(recovered.billingSyncWarning, undefined);
  assert.equal(state.billingSummaryRequests, 0);

  owner.snapshotStatus = 503;
  const fallback = await providers.setActiveOpenDesignWorkspace(owner.workspaceId);
  assert.equal(fallback.plan, 'pro');
  assert.equal(fallback.billing?.balanceUsd, 90);
  assert.equal(fallback.billing?.source, 'personal_summary');
  assert.equal(fallback.billingSyncWarning, undefined);
});

test('OPEND-7354: incomplete personal snapshots never borrow fields from another workspace', async t => {
  const { state, providers, signInAs } = await createWorkspaceFixture(t);
  await signInAs('amy');
  const { member } = addPersonalMemberWorkspace(state);
  member.planTier = '';
  const selected = await providers.setActiveOpenDesignWorkspace(member.workspaceId);
  assert.equal(selected.billing?.balanceUsd, 12);
  assert.equal(selected.plan, undefined);
  assert.equal(selected.billing?.subscriptionCreditsUsd, undefined);
  assert.equal(selected.billing?.rechargeCreditsUsd, undefined);
  assert.equal(selected.billing?.billingInterval, undefined);
  assert.equal(selected.billing?.totalConsumedUsd, undefined);
  assert.equal(selected.billing?.todayConsumedUsd, undefined);

  member.balanceUsd = 'invalid';
  const invalid = await providers.getAccountStatus(true);
  assert.equal(invalid.billing, undefined);
  assert.ok(invalid.billingSyncWarning);

  member.balanceUsd = '90';
  member.snapshotWorkspaceId = 'ws_personal_amy';
  const mismatched = await providers.getAccountStatus(true);
  assert.equal(mismatched.billing, undefined);
  assert.ok(mismatched.billingSyncWarning);
});

async function createCliWorkspaceFixture(context: TestContext) {
  const fixture = await createWorkspaceFixture(context);
  const { home, amr, state, signInAs } = fixture;
  await signInAs('amy');
  const configPath = path.join(amr, 'config.json');
  const config = JSON.parse(await readFile(configPath, 'utf8'));
  const bin = path.join(home, 'vela');
  await writeFile(bin, `#!/bin/sh
[ "$1" = whoami ] && echo "$TEST_IDENTITY" && exit 0
[ "$*" = "billing summary --format json" ] || exit 1
echo called >> "$HOME/cli-calls"
echo "$TEST_SUMMARY"
`, { mode: 0o700 });
  process.env.OPENTV_VELA_BIN = bin;
  process.env.TEST_IDENTITY = `ID: ${config.profiles.prod.user.id}`;
  process.env.TEST_SUMMARY = '{"totalAvailableCreditsUsd":90}';
  return { ...fixture, ...addPersonalMemberWorkspace(state), config, configPath };
}

test('OPEND-7354: only a default personal workspace can use the unscoped CLI balance', async t => {
  if (process.platform === 'win32') return t.skip('Uses a POSIX test executable');
  const { home, state, providers, owner, member, configPath } = await createCliWorkspaceFixture(t);
  state.summaryStatus = 503;
  for (const workspace of Object.values(state.workspacesByToken)[0]) workspace.snapshotStatus = 503;
  for (const workspaceId of [member.workspaceId, 'ws_nexu_team']) {
    const account = await providers.setActiveOpenDesignWorkspace(workspaceId);
    assert.ok(account.connectorInstalled);
    assert.equal(await providers.getAccountBalanceUsd(account.accountScope), null);
  }
  assert.equal(existsSync(path.join(home, 'cli-calls')), false);
  const account = await providers.setActiveOpenDesignWorkspace(owner.workspaceId);
  assert.equal(await providers.getAccountBalanceUsd(account.accountScope), 90);
  assert.equal(await readFile(path.join(home, 'cli-calls'), 'utf8'), 'called\n');
  process.env.TEST_SUMMARY = '{"workspaceId":"ws_member","totalAvailableCreditsUsd":12}';
  assert.equal(await providers.getAccountBalanceUsd(account.accountScope), null);

  await providers.setActiveOpenDesignWorkspace(member.workspaceId);
  await rm(configPath);
  const cliOnly = await providers.getAccountStatus(true);
  assert.equal(cliOnly.signedIn, true);
  assert.equal(cliOnly.workspaceId, member.workspaceId);
  process.env.TEST_SUMMARY = '{"totalAvailableCreditsUsd":90}';
  assert.equal(await providers.getAccountBalanceUsd(cliOnly.accountScope), null);

  process.env.TEST_IDENTITY = 'fixture@example.test';
  const emailOnly = await providers.getAccountStatus(true);
  assert.equal(emailOnly.userId, undefined);
  assert.equal(emailOnly.billingWorkspaceUnresolved, true);
  assert.equal(await providers.getAccountBalanceUsd(emailOnly.accountScope), null);
  assert.ok(emailOnly.billingSyncWarning);
  assert.equal(await readFile(path.join(home, 'cli-calls'), 'utf8'), 'called\ncalled\n');
});

async function createUnresolvedWorkspaceFixture(context: TestContext) {
  const fixture = await createCliWorkspaceFixture(context);
  const { providers, owner, member, config, configPath } = fixture;
  await providers.setActiveOpenDesignWorkspace(member.workspaceId);
  const user = config.profiles.prod.user;
  const workspaceByUser = { [user.id]: member.workspaceId };
  delete user.id;
  await writeFile(configPath, JSON.stringify(config));
  process.env.TEST_IDENTITY = user.email;
  process.env.VELA_WORKSPACE_ID = owner.workspaceId;
  fixture.state.billingSummaryRequests = 0;
  clearOpenDesignCaches();
  return { ...fixture, workspaceByUser };
}

test('OPEND-7354: a missing user ID cannot replace a saved selection with an environment default', async t => {
  if (process.platform === 'win32') return t.skip('Uses a POSIX test executable');
  const { home, state, providers, member, workspaceByUser } = await createUnresolvedWorkspaceFixture(t);
  const account = await providers.getAccountStatus(true);
  assert.equal(account.userId, undefined);
  assert.equal(account.workspaceId, undefined);
  assert.equal(account.plan, undefined);
  assert.equal(account.billing, undefined);
  assert.equal(account.billingWorkspaceUnresolved, true);
  assert.ok(account.billingSyncWarning);
  assert.equal(await providers.getAccountBalanceUsd(account.accountScope), null);
  assert.equal(state.billingSummaryRequests, 0);
  assert.equal(existsSync(path.join(home, 'cli-calls')), false);

  const explicit = await getAccountStatus(true, { workspaceId: member.workspaceId, workspaceByUser });
  assert.equal(explicit.workspaceId, member.workspaceId);
  assert.equal(explicit.billing?.balanceUsd, 12);
  assert.equal(explicit.billingSyncWarning, undefined);
});

test('OPEND-7354: unresolved selections block direct and cold workflow charges before dispatch', async t => {
  if (process.platform === 'win32') return t.skip('Uses a POSIX test executable');
  const { state, providers, owner, workspaceByUser } = await createUnresolvedWorkspaceFixture(t);
  const generate = () => generateOpenDesignAudio({ model: 'elevenlabs-sound-v3', prompt: 'rain', workspaceByUser });
  await assert.rejects(providers.withWorkflowAccount(undefined, generate), { name: 'WorkspaceUnavailableError' });
  const spaces = Object.values(state.workspacesByToken)[0];
  spaces.splice(spaces.indexOf(owner), 1);
  await assert.rejects(generate(), { name: 'WorkspaceUnavailableError' });
  assert.deepEqual(state.recordedHeaders.filter(row => row.url.endsWith('/sound-effects')), []);
  assert.equal(await providers.getAgentLinkProfile(), null);
  clearOpenDesignCaches();
  delete process.env.VELA_WORKSPACE_ID;
  assert.equal(await providers.getAgentLinkProfile(), null);
});

test('OPEND-7354: a CLI-recovered user ID cannot authorize Link until membership is verified', async t => {
  if (process.platform === 'win32') return t.skip('Uses a POSIX test executable');
  const { state, member, workspaceByUser } = await createUnresolvedWorkspaceFixture(t);
  process.env.TEST_IDENTITY = `ID: ${Object.keys(workspaceByUser)[0]}`;
  const generate = () => generateOpenDesignText({
    model: 'deepseek-v4.1-flash', messages: [{ role: 'user', content: 'hello' }], workspaceByUser,
  });
  state.workspacesStatus = 503;
  const submissions = () => state.recordedHeaders.filter(row => row.url.endsWith('/chat/completions'));
  await assert.rejects(generate());
  await assert.rejects(generate());
  assert.deepEqual(submissions(), []);
  state.workspacesStatus = 200;
  clearOpenDesignCaches();
  await generate();
  assert.deepEqual(submissions().map(row => row.workspaceHeader), [member.workspaceId]);
});

test('OPEND-7354: a cached default read invalidated mid-flight cannot overwrite a new workspace', async t => {
  const { state, signInAs } = await createWorkspaceFixture(t);
  await signInAs('amy');
  const { member } = addPersonalMemberWorkspace(state);
  assert.equal((await getAccountStatus(true)).billing?.balanceUsd, 90);
  const pending = getAccountStatus();
  clearOpenDesignCaches();
  const selected = { workspaceId: member.workspaceId };
  const [old, current] = await Promise.allSettled([pending, getAccountStatus(true, selected)]);
  assert.equal(old.status, 'rejected');
  assert.match(old.reason.message, /account changed/i);
  assert.equal(current.status, 'fulfilled');
  assert.equal(current.value.workspaceId, member.workspaceId);
  assert.equal((await getAccountStatus(false, selected)).billing?.balanceUsd, 12);
});

test('account status syncs workspaces and balances, switches to team workspace, propagates x-vela-workspace-id, and computes non-zero OpenDesign costs', async (t) => {
  const { home, runtime, providers, state, signInAs, signOut } = await createWorkspaceFixture(t);
  await signInAs('amy');

  const studio = await createStudio({
    projectsDir: path.join(home, 'projects'),
    configPath: providers.configPath,
    templatesPath: path.join(home, 'templates.json'),
    enableWatcher: false,
    writeRuntimeState: false,
  });
  runtime.trackStudio(studio);
  const { url } = await studio.listen(0, '127.0.0.1');

  // 1. Default personal Go account status includes workspace list + real personal balance ($0.4345).
  const initialRes = await fetch(`${url}/api/account/status?refresh=true`);
  assert.equal(initialRes.status, 200);
  const initialBody = (await initialRes.json()) as { account: any };
  assert.equal(initialBody.account.signedIn, true);
  assert.equal(initialBody.account.email, 'shangxinyu@refly.ai');
  assert.equal(initialBody.account.plan, 'go');
  assert.equal(initialBody.account.workspaceId, 'ws_personal_amy');
  assert.equal(initialBody.account.workspaceType, 'personal');
  assert.equal(initialBody.account.billing.balanceUsd, 0.4345);
  assert.equal(initialBody.account.billing.rechargeCreditsUsd, 0.4345);
  assert.equal(initialBody.account.workspaces.length, 2);

  // 2. Switching to team workspace `nexu` persists selection, syncs team balance ($42.8000), and propagates x-vela-workspace-id.
  const switchRes = await fetch(`${url}/api/account/workspace`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ workspaceId: 'ws_nexu_team' }),
  });
  assert.equal(switchRes.status, 200);
  const switchedBody = (await switchRes.json()) as { account: any };
  assert.equal(switchedBody.account.workspaceId, 'ws_nexu_team');
  assert.equal(switchedBody.account.workspaceName, 'nexu');
  assert.equal(switchedBody.account.workspaceType, 'team');
  assert.equal(switchedBody.account.plan, 'team');
  assert.equal(switchedBody.account.billing.balanceUsd, 42.8);
  assert.equal(switchedBody.account.billing.subscriptionCreditsUsd, 30);
  assert.equal(switchedBody.account.billing.rechargeCreditsUsd, 12.8);

  // 2b. Settings endpoint does NOT expose internal workspace mapping, and /api/account/balance reflects active team workspace.
  const settingsRes = await fetch(`${url}/api/settings`);
  assert.equal(settingsRes.status, 200);
  const settingsBody = (await settingsRes.json()) as { settings: Record<string, unknown> };
  assert.equal('openDesignWorkspaceByUser' in settingsBody.settings, false);

  const teamBalanceRes = await fetch(`${url}/api/account/balance`);
  assert.equal(teamBalanceRes.status, 200);
  const teamBalanceBody = (await teamBalanceRes.json()) as { availableUsd: number | null };
  assert.equal(teamBalanceBody.availableUsd, 42.8);

  state.recordedHeaders.length = 0;
  const modelsRes = await fetch(`${url}/api/models?providerId=opendesign-account&refresh=true`);
  assert.equal(modelsRes.status, 200);
  const modelsBody = (await modelsRes.json()) as { models: Array<{ id: string }> };
  assert.ok(modelsBody.models.some((m) => m.id === 'opendesign:magi-2'));
  assert.ok(modelsBody.models.some((m) => m.id === 'opendesign:claude-sonnet-5.5'));
  assert.ok(
    state.recordedHeaders.some(
      (h) => h.url.includes('/api/v1/media/models') && h.workspaceHeader === 'ws_nexu_team',
    ),
  );
  assert.ok(
    state.recordedHeaders.some(
      (h) => h.url === '/link/v1/models' && h.workspaceHeader === 'ws_nexu_team',
    ),
  );

  // 3. Generations propagate x-vela-workspace-id and compute non-zero cost (actual or estimated).
  state.recordedHeaders.length = 0;
  state.imageActualCostUsd = 0.025;
  const textOut = await providers.generateText({
    model: 'opendesign:deepseek-v4.1-flash',
    messages: [{ role: 'user', content: 'hello' }],
  });
  assert.ok(textOut.content.includes('ws_nexu_team'));
  assert.ok(textOut.estimatedCostUsd > 0);

  const imgOut = await providers.generateImage({
    model: 'opendesign:nano-banana-3',
    prompt: 'cyberpunk street',
  });
  assert.equal(imgOut.estimatedCostUsd, 0.025);
  assert.ok(
    state.recordedHeaders.some(
      (h) => h.url === '/api/v1/media/images/generations' && h.workspaceHeader === 'ws_nexu_team',
    ),
  );

  const vidOut = await providers.generateVideo({
    model: 'opendesign:happywan',
    prompt: 'camera push in',
    duration: 5,
  });
  assert.equal(vidOut.estimatedCostUsd, 0.225);
  assert.ok(
    state.recordedHeaders.some(
      (h) => h.url === '/api/v1/media/videos/tasks' && h.workspaceHeader === 'ws_nexu_team',
    ),
  );

  const audOut = await providers.generateAudio({
    model: 'opendesign:byteplus-tts-2',
    voice: 'ws_nexu_team-voice',
    prompt: '  你好🌍  ',
  });
  assert.equal(audOut.estimatedCostUsd, 0.00009);
  assert.ok(
    state.recordedHeaders.some(
      (h) => h.url === '/api/v1/media/audio/speech' && h.workspaceHeader === 'ws_nexu_team',
    ),
  );

  // 4. Reject unknown/foreign workspace IDs cleanly without overwriting selection.
  const badSwitch = await fetch(`${url}/api/account/workspace`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ workspaceId: 'ws_unknown_foreign' }),
  });
  assert.equal(badSwitch.status, 404);

  // 5. Team workspace snapshot failure never leaks personal balance into team view or /api/account/balance.
  const amyTeam = Object.values(state.workspacesByToken)[0].find(
    (w) => w.workspaceId === 'ws_nexu_team',
  )!;
  amyTeam.snapshotStatus = 500;
  const failedTeamRes = await fetch(`${url}/api/account/status?refresh=true`);
  const failedTeamBody = (await failedTeamRes.json()) as { account: any };
  assert.equal(failedTeamBody.account.workspaceId, 'ws_nexu_team');
  assert.equal(failedTeamBody.account.billing, undefined);
  assert.ok(failedTeamBody.account.billingSyncWarning);
  const failedTeamBalanceRes = await fetch(`${url}/api/account/balance`);
  assert.equal(((await failedTeamBalanceRes.json()) as { availableUsd: number | null }).availableUsd, null);

  // 5b. P0 fail-closed: when /api/v1/workspaces fails while a team workspace is persisted,
  // personal /api/v1/billing/summary MUST NOT be queried or returned, and workspace switching must reject.
  state.workspacesStatus = 500;
  const failedWsAndSnapRes = await fetch(`${url}/api/account/status?refresh=true`);
  const failedWsAndSnapBody = (await failedWsAndSnapRes.json()) as { account: any };
  assert.equal(failedWsAndSnapBody.account.workspaceId, 'ws_nexu_team');
  assert.equal(failedWsAndSnapBody.account.billing, undefined);
  assert.ok(failedWsAndSnapBody.account.billingSyncWarning);
  const failedWsBalanceRes = await fetch(`${url}/api/account/balance`);
  assert.equal(((await failedWsBalanceRes.json()) as { availableUsd: number | null }).availableUsd, null);

  const switchWhileUnavailable = await fetch(`${url}/api/account/workspace`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ workspaceId: 'ws_personal_amy' }),
  });
  assert.equal(switchWhileUnavailable.status, 400);

  state.workspacesStatus = 200;
  amyTeam.snapshotStatus = 200;

  // 6. Switching OpenDesign user never leaks Amy's team workspace into Bob's session.
  await signInAs('bob');
  const bobRes = await fetch(`${url}/api/account/status?refresh=true`);
  const bobBody = (await bobRes.json()) as { account: any };
  assert.equal(bobBody.account.email, 'bob@example.com');
  assert.equal(bobBody.account.workspaceId, 'ws_personal_bob');
  assert.equal(bobBody.account.workspaceType, 'personal');
  assert.equal(bobBody.account.billing.balanceUsd, 9.5);
  for (const prefix of ['/api', '/api/opentv']) {
    for (const action of ['run', 'nodes/stale/run']) {
      const stale = await fetch(`${url}${prefix}/projects/stale/canvases/stale/${action}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'X-OpenTV-Account-Scope': switchedBody.account.accountScope },
      });
      assert.equal(stale.status, 409);
      assert.equal((await stale.json()).code, 'account_changed');
    }
  }

  // 7. Signed-out degrades cleanly with no errors.
  await signOut();
  const signedOutRes = await fetch(`${url}/api/account/status?refresh=true`);
  const signedOutBody = (await signedOutRes.json()) as { account: any };
  assert.equal(signedOutBody.account.signedIn, false);
  assert.equal(signedOutBody.account.billing, undefined);
  assert.equal(signedOutBody.account.workspaceId, undefined);
});

test('offline or unreachable AMR API degrades gracefully without throwing 500', async (t) => {
  const { home, amr, providers } = await createWorkspaceFixture(t);
  // Point apiUrl at an unreachable loopback port to simulate offline mode.
  await writeFile(
    path.join(amr, 'config.json'),
    JSON.stringify({
      profiles: {
        prod: {
          apiUrl: 'http://127.0.0.1:1',
          linkUrl: 'http://127.0.0.1:1',
          controlKey: 'offline-key',
          user: { id: 'offline-u1', email: 'offline@example.com', name: 'Offline User' },
        },
      },
    }),
  );
  clearOpenDesignCaches();

  const status = await providers.getAccountStatus(true);
  assert.equal(status.signedIn, true);
  assert.equal(status.email, 'offline@example.com');
  assert.equal(typeof status.connectorInstalled, 'boolean');
  assert.equal(status.billing, undefined);
  assert.ok(status.billingSyncWarning);
  assert.ok(home);
});

test('getAgentLinkProfile isolates accounts without user.id, reconciles revoked workspaces, and tolerates malformed config', async (t) => {
  const { amr, apiUrl, providers, signInAs } = await createWorkspaceFixture(t);
  await signInAs('amy');
  await providers.setActiveOpenDesignWorkspace('ws_nexu_team');
  const amyProfile = await providers.getAgentLinkProfile();
  assert.equal(amyProfile?.workspaceId, 'ws_nexu_team');

  // Switch credentials in ~/.amr/config.json to a different token WITHOUT user.id (and without clearing caches manually):
  // getAgentLinkProfile MUST NOT leak Amy's cached team workspaceId via tokenHash mismatch.
  await writeFile(
    path.join(amr, 'config.json'),
    JSON.stringify({
      profiles: {
        prod: {
          apiUrl,
          linkUrl: `${apiUrl}/link`,
          controlKey: 'other-account-control-key',
          runtimeKey: 'other-account-runtime-key',
        },
      },
    }),
  );
  const otherProfile = await getAgentLinkProfile();
  assert.equal(otherProfile?.workspaceId, undefined);

  // Persisted revoked workspace + malformed non-string entries in config.json must reconcile cleanly.
  await signInAs('amy');
  await writeFile(
    providers.configPath,
    JSON.stringify({
      openDesignWorkspaceByUser: {
        nw6rji66f3lckec7iugxjkhp: 'ws_revoked_removed',
        malformedUser: 12345,
      },
      settings: {
        openDesignWorkspaceByUser: ['not-an-object'],
      },
    }),
  );
  clearOpenDesignCaches();
  const reconciled = await providers.getAccountStatus(true);
  assert.equal(reconciled.workspaceId, 'ws_personal_amy');
  const reconciledLink = await providers.getAgentLinkProfile();
  assert.equal(reconciledLink, null);
  assert.equal(reconciled.workspaceConfirmationRequired, true);
});

test('OPEND-7175: a delayed status response cannot restore a previous account or its balance', async (t) => {
  const { providers, state, signInAs } = await createWorkspaceFixture(t);
  await signInAs('amy');
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  state.beforeWorkspaces = async () => {
    state.beforeWorkspaces = undefined;
    started.resolve();
    await release.promise;
  };
  const delayed = providers.getAccountStatus(true);
  await started.promise;
  await signInAs('bob', false);
  const current = await providers.getAccountStatus(true);
  release.resolve();
  await assert.rejects(delayed, /account changed/i);
  assert.equal(current.userId, 'bob-user-2');
  assert.equal((await providers.getAccountStatus()).userId, current.userId);
  assert.equal(await providers.getAccountBalanceUsd(), 9.5);
});

test('OPEND-7175: a rotated profile cannot use the previous cached Link workspace', async (t) => {
  const { providers, signInAs } = await createWorkspaceFixture(t);
  await signInAs('bob');
  await providers.setActiveOpenDesignWorkspace('ws_personal_bob');
  await signInAs('amy');
  await providers.setActiveOpenDesignWorkspace('ws_nexu_team');
  await signInAs('bob', false);
  assert.equal((await providers.getAgentLinkProfile())?.workspaceId, 'ws_personal_bob');
});

test('OPEND-7175: CLI fallback is bound to the signed-in account even when workspaces fail', async (t) => {
  if (process.platform === 'win32') return t.skip('Uses a POSIX test executable');
  const { home, providers, state, signInAs } = await createWorkspaceFixture(t);
  state.workspacesStatus = 503;
  const bin = path.join(home, 'vela');
  await writeFile(bin, `#!/bin/sh
[ "$1" = whoami ] && [ -n "$TEST_USER" ] && echo "ID: $TEST_USER" && exit 0
[ "$*" = "billing summary --format json" ] || exit 1
printf '%s' "$TEST_SUMMARY"
`, { mode: 0o700 });
  process.env.OPENTV_VELA_BIN = bin;
  await signInAs('amy');
  const first = await providers.getAccountStatus(true);
  assert.ok(first.accountScope);
  process.env.TEST_SUMMARY = '{"totalAvailableCreditsUsd":"7.00"}';
  assert.equal(await providers.getAccountBalanceUsd(first.accountScope), 7);
  await signInAs('bob', false);
  process.env.TEST_SUMMARY = '{"totalAvailableCreditsUsd":"0.50"}';
  const second = await providers.getAccountStatus(true);
  assert.ok(second.accountScope);
  assert.equal(await providers.getAccountBalanceUsd(first.accountScope), null);
  assert.equal(await providers.getAccountBalanceUsd(second.accountScope), 0.5);
  process.env.TEST_USER = 'different-user';
  await assert.rejects(providers.getAccountStatus(true), /account changed/i);
  await rm(path.join(home, '.amr', 'config.json'));
  const cliOnly = await providers.getAccountStatus(true);
  assert.equal(cliOnly.userId, 'different-user');
  process.env.TEST_USER = 'rotated-user';
  assert.equal(await providers.getAccountBalanceUsd(cliOnly.accountScope), null);
  assert.equal((await providers.getAccountStatus()).userId, 'rotated-user');
});

test('OPEND-7175: account scope guards return account_changed when credentials rotate during status refresh', async (t) => {
  const { home, runtime, providers, state, signInAs } = await createWorkspaceFixture(t);
  const studio = await createStudio({
    projectsDir: path.join(home, 'projects'), configPath: providers.configPath,
    templatesPath: path.join(home, 'templates.json'), enableWatcher: false, writeRuntimeState: false,
  });
  runtime.trackStudio(studio);
  const { url } = await studio.listen(0, '127.0.0.1');

  for (const action of ['run', 'nodes/stale/run']) {
    await signInAs('amy');
    const status = await providers.getAccountStatus(true);
    assert.ok(status.accountScope);
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    state.beforeWorkspaces = async () => {
      state.beforeWorkspaces = undefined;
      started.resolve();
      await release.promise;
    };
    // Run requests no longer start a status refresh. Race a foreground one instead.
    const refreshing = providers.getAccountStatus(true);
    await started.promise;
    await signInAs('bob', false);
    const response = await fetch(`${url}/api/projects/stale/canvases/stale/${action}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-OpenTV-Account-Scope': status.accountScope! },
    });
    release.resolve();
    await assert.rejects(refreshing, /account changed/);
    assert.equal(response.status, 409, action);
    assert.deepEqual(await response.json(), {
      code: 'account_changed',
      error: 'OpenDesign account changed. Check the account before running again.',
    });
  }
});

test('OPEND-7247: fixture waits for CLI discovery and its children before removing HOME', { skip: process.platform === 'win32' }, async t => {
  const originalHome = process.env.HOME;
  const evidence = await mkdtemp(path.join(os.tmpdir(), 'opentv-discovery-'));
  t.after(() => rm(evidence, { recursive: true, force: true }));
  const marker = path.join(evidence, 'finished');
  let fixtureHome = '';
  await t.test('start discovery', async context => {
    const { home } = await createWorkspaceFixture(context);
    fixtureHome = home;
    assert.equal(os.homedir(), home);
    const bin = path.join(home, 'agy');
    await writeFile(bin, `#!${process.execPath}
const fs = require('node:fs');
const childPid = ${JSON.stringify(path.join(evidence, 'child'))};
if (process.argv[2] === '--version' && !fs.existsSync(childPid)) {
  process.on('SIGTERM', () => {});
  const child = require('node:child_process').spawn(process.execPath,
    ['-e', 'process.on("SIGTERM", () => {}); setTimeout(() => {}, 10000)'], { stdio: 'inherit' });
  fs.writeFileSync(childPid, String(child.pid));
}
if (process.argv[2] === '--help') {
  setTimeout(() => {
    fs.mkdirSync(process.env.HOME + '/.gemini/antigravity-cli', { recursive: true });
    fs.writeFileSync(${JSON.stringify(marker)}, process.env.HOME);
  }, 100);
}
`, { mode: 0o700 });
    process.env.AGY_BIN = bin;
    await discoverLocalAgents();
    assert.equal(existsSync(marker), false, 'passive discovery must not spawn agy');
    void inspectLocalAgent('agy');
  });
  assert.equal(process.env.HOME, originalHome);
  assert.equal(await readFile(marker, 'utf8'), fixtureHome);
  const childPid = Number(await readFile(path.join(evidence, 'child'), 'utf8'));
  assert.throws(() => process.kill(childPid, 0), { code: 'ESRCH' });
  assert.equal(existsSync(fixtureHome), false);
});

test('OPEND-7175: returning to home synchronizes the account, plan and balance without reloading', async (t) => {
  const executablePath = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
  if (!existsSync(executablePath) || !existsSync('web/dist/index.html')) return t.skip('Requires build and Chrome');
  const captureDir = process.env.OPENTV_CAPTURE_DIR;
  const { home, runtime, providers, signInAs, signOut } = await createWorkspaceFixture(t);
  await signInAs('amy');
  const studio = await createStudio({
    projectsDir: path.join(home, 'projects'), configPath: providers.configPath,
    templatesPath: path.join(home, 'templates.json'), enableWatcher: false, writeRuntimeState: false,
  });
  runtime.trackStudio(studio);
  const { url } = await studio.listen(0, '127.0.0.1');
  const browser = await runtime.launchBrowser({ executablePath, args: ['--no-sandbox', '--disable-gpu'] });
  const page = await browser.newPage();
  page.setDefaultTimeout(6_000);
  if (captureDir) await mkdir(captureDir, { recursive: true });
  const capture = (name: string) => captureDir && page.screenshot({ path: path.join(captureDir, `home-${name}.png`) });
  const expectSidebar = (...values: string[]) => page.waitForFunction((expected) => {
    const text = document.querySelector('.otv-sidebar-footer')?.textContent;
    return expected.every(value => text?.includes(value));
  }, {}, values);
  await page.goto(url, { waitUntil: 'domcontentloaded' });
  await expectSidebar('Amy Shang', 'Go 套餐', '$0.4345');
  const identity = await page.$eval('[data-testid="sidebar-user-btn"]', button => {
    const name = button.querySelector('.otv-sidebar-name')!.getBoundingClientRect();
    const plan = button.querySelector('.otv-sidebar-plan')!.getBoundingClientRect();
    const usage = document.querySelector('[data-testid="account-usage"]')!.getBoundingClientRect();
    return {
      afterName: plan.left > name.right && plan.top < name.bottom && plan.bottom > name.top,
      aboveUsage: plan.bottom <= usage.top,
      inside: plan.right <= button.getBoundingClientRect().right,
    };
  });
  assert.deepEqual(identity, { afterName: true, aboveUsage: true, inside: true });
  await capture('01-amy');
  const other = await browser.newPage();
  await other.bringToFront();
  await signInAs('bob');
  await page.bringToFront();
  await expectSidebar('Bob', 'Pro 套餐', '$9.50');
  await capture('02-bob');
  await other.bringToFront();
  await signOut();
  await page.bringToFront();
  await page.waitForSelector('[data-testid="sidebar-quick-signin-btn"]');
  assert.doesNotMatch(await page.$eval('[data-testid="account-usage"]', el => el.textContent ?? ''), /\$/);
  assert.equal(await page.$('.otv-sidebar-plan'), null);
  await capture('03-signed-out');
  await other.bringToFront();
  await signInAs('amy');
  await page.bringToFront();
  await expectSidebar('Amy Shang', 'Go 套餐', '$0.4345');
  await capture('04-amy');
});

test('headless browser verifies Account workspace switch, Usage cloud balance separation, and Canvas header billing popover', async (t) => {
  const executablePath =
    process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
  const captureDir = process.env.OPENTV_CAPTURE_DIR;
  if (!existsSync(executablePath) || !existsSync('web/dist/index.html')) {
    return t.skip('Requires npm run build and local Chrome');
  }

  const { home, runtime, providers, signInAs, state } = await createWorkspaceFixture(t);
  await signInAs('amy');

  const studio = await createStudio({
    projectsDir: path.join(home, 'projects'),
    configPath: providers.configPath,
    templatesPath: path.join(home, 'templates.json'),
    enableWatcher: false,
    writeRuntimeState: false,
  });
  runtime.trackStudio(studio);

  // Seed a project with realistic OpenDesign estimated cost so Canvas & Usage show distinct cloud vs local numbers.
  const created = await studio.store.createProject({
    name: 'Project 9',
    kind: 'short-drama',
    aspectRatio: '9:16',
  });
  await studio.store.addProjectCost(created.project.id, 0.225);
  const canvas = await studio.store.getCanvas(created.project.id, created.project.activeCanvasId);
  if (canvas) {
    canvas.nodes.push({
      id: 'node-video-1',
      type: 'video',
      position: { x: 180, y: 120 },
      data: {
        label: 'Shot 1 · HappyWan',
        nodeType: 'video',
        status: 'completed',
        model: 'opendesign:happywan',
        providerId: 'opendesign-account',
        durationSec: 5,
        lastCostUsd: 0.225,
        takeHistory: [
          {
            id: 'take-1',
            createdAt: new Date().toISOString(),
            modelId: 'opendesign:happywan',
            providerId: 'opendesign-account',
            prompt: 'Cinematic rain shot',
            costUsd: 0.225,
          },
        ],
      },
    });
    await studio.store.updateCanvas(created.project.id, canvas.id, {
      nodes: canvas.nodes,
    });
  }

  const browser = await runtime.launchBrowser({
    executablePath,
    args: ['--no-sandbox', '--disable-gpu'],
  });

  const { url } = await studio.listen(0, '127.0.0.1');
  const page = await browser.newPage();
  await page.setViewport({ width: 1440, height: 900 });
  page.setDefaultTimeout(12_000);
  await page.evaluateOnNewDocument(() => {
    localStorage.setItem('opentv:locale', 'zh-CN');
    localStorage.setItem('opentv:theme', 'dark');
  });

  const capture = async (name: string) => {
    if (!captureDir) return;
    await mkdir(captureDir, { recursive: true });
    await page.evaluate(() => document.fonts.ready.then(() => true));
    await new Promise((r) => setTimeout(r, 250));
    await page.screenshot({ path: path.join(captureDir, `${name}.png`) });
  };

  // 1. Settings -> Account: initially shows personal Go workspace ($0.4345).
  await page.goto(`${url}/settings/account`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('[data-testid="account-cloud-balance"]');
  await page.waitForFunction(
    () => document.querySelector('[data-testid="account-cloud-balance"]')?.textContent?.trim() === '$0.4345',
  );
  const personalWorkspaceText = await page.$eval(
    '[data-testid="account-workspace-badge"]',
    (el) => el.textContent?.trim(),
  );
  assert.ok(personalWorkspaceText?.includes('个人空间'));

  // Switch workspace to team `nexu` in Account page.
  await page.click('[data-testid="account-workspace-select"]');
  await page.waitForSelector('[data-testid="account-workspace-select-option-ws_nexu_team"]', {
    visible: true,
  });
  await page.click('[data-testid="account-workspace-select-option-ws_nexu_team"]');
  await page.waitForFunction(
    () => document.querySelector('[data-testid="account-cloud-balance"]')?.textContent?.trim() === '$42.8000',
  );
  const teamBadgeText = await page.$eval(
    '[data-testid="account-workspace-badge"]',
    (el) => el.textContent?.trim(),
  );
  assert.ok(teamBadgeText?.includes('nexu'));
  await capture('after-01-settings-account-nexu');

  // 2. Simulate cloud balance deduction after a run and verify live Refresh in Account settings updates balance without reload.
  const nexuRecord = Object.values(state.workspacesByToken)[0].find(
    (w) => w.workspaceId === 'ws_nexu_team',
  )!;
  nexuRecord.balanceUsd = '42.5750';
  nexuRecord.rechargeCreditsUsd = '12.5750';
  await page.evaluate(() => {
    document.querySelectorAll<HTMLButtonElement>('.otv-toast button').forEach((b) => b.click());
  });
  // The workspace balance renders before the account's model and voice refresh finishes.
  // Wait for an actionable button so a click during the disabled state cannot be lost.
  await page.locator('[data-testid="account-refresh-btn"]:enabled').click();
  await page.waitForFunction(
    () => document.querySelector('[data-testid="account-cloud-balance"]')?.textContent?.trim() === '$42.5750',
  );
  await capture('after-02-settings-account-nexu-updated');

  await page.goto(url, { waitUntil: 'domcontentloaded' });
  const accountUsage = '[data-testid="account-usage"]';
  await page.waitForFunction(selector => document.querySelector(selector)?.textContent?.includes('$42.575'), {}, accountUsage);
  assert.equal(await page.$eval(accountUsage, el => el.textContent?.trim()), '云端余额 $42.575');
  assert.equal(await page.$eval(accountUsage, el => el.tagName), 'SPAN');
  await page.click(accountUsage);
  await page.waitForSelector('.otv-user-popover', { visible: true });
  await page.keyboard.press('Escape');
  await page.waitForSelector('.otv-user-popover', { hidden: true });
  assert.equal(await page.$('[data-testid="nav-usage"]'), null);
  await page.goto(`${url}/usage`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('[data-testid="usage-view"]');
  // 3. Canvas Header: Row 1 account pill shows `$42.58` (NOT unlabeled `$0.0000`) and Popover shows workspace `nexu`, cloud balance & local project spend.
  await page.goto(`${url}/projects/${created.project.id}/canvas/${created.project.activeCanvasId}`, {
    waitUntil: 'domcontentloaded',
  });
  // The global account can load before the active project and its local spend.
  await page.waitForSelector('[data-testid="canvas-sub-bar"]', { visible: true });
  await page.waitForSelector('[data-testid="canvas-cost-pill"]');
  await page.waitForFunction(() => {
    const text = document.querySelector('[data-testid="canvas-cost-pill"]')?.textContent ?? '';
    return text.includes('$42.58');
  });
  // The account balance can render before the active project and its spend load.
  await page.waitForSelector('[data-testid="canvas-sub-bar"]', { visible: true });
  await capture('after-03-canvas-header-nexu');

  // Open Billing & Spend popover and verify clear distinction between cloud balance ($42.5750) and local project spend ($0.2250).
  await page.click('[data-testid="canvas-cost-pill"]');
  await page.waitForSelector('[data-testid="canvas-billing-popover"]', { visible: true });
  // Project cost loads asynchronously alongside account balance after navigating to the canvas.
  await page.waitForFunction(
    () => document.querySelector('[data-testid="canvas-popover-project-spend"]')?.textContent?.trim() === '$0.2250',
  );
  const popWorkspace = await page.$eval(
    '[data-testid="canvas-popover-workspace-badge"]',
    (el) => el.textContent?.trim() ?? '',
  );
  assert.ok(popWorkspace.includes('nexu'), `Expected popover workspace badge to include nexu, got: ${popWorkspace}`);
  const popCloud = await page.$eval(
    '[data-testid="canvas-popover-cloud-balance"]',
    (el) => el.textContent?.trim(),
  );
  const popProject = await page.$eval(
    '[data-testid="canvas-popover-project-spend"]',
    (el) => el.textContent?.trim(),
  );
  assert.equal(popCloud, '$42.5750');
  assert.equal(popProject, '$0.2250');
  await capture('after-04-canvas-billing-popover');

  // 4. Switch back to personal workspace directly from Canvas Popover and verify persistence across reload.
  await page.click('[data-testid="canvas-workspace-select"]');
  await page.waitForSelector('[data-testid="canvas-workspace-select-option-ws_personal_amy"]', {
    visible: true,
  });
  await page.click('[data-testid="canvas-workspace-select-option-ws_personal_amy"]');
  await page.waitForFunction(
    () => document.querySelector('[data-testid="canvas-popover-cloud-balance"]')?.textContent?.trim() === '$0.4345',
  );

  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForSelector('[data-testid="canvas-cost-pill"]');
  await page.waitForFunction(() => {
    const text = document.querySelector('[data-testid="canvas-cost-pill"]')?.textContent ?? '';
    return text.includes('$0.4345');
  });
});

test('OPEND-7176/7229/7243/7238: pricing, saved tier failures and delayed checkout follow the active workspace', async t => {
  const executablePath = process.env.CHROME_PATH;
  if (!executablePath || !existsSync('web/dist/index.html')) return t.skip('Requires build and Chrome');
  const { home, runtime, providers, signInAs, state } = await createWorkspaceFixture(t);
  const workspaces = Object.values(state.workspacesByToken).flat();
  const amy = workspaces.find(w => w.workspaceId === 'ws_personal_amy')!;
  const bob = workspaces.find(w => w.workspaceId === 'ws_personal_bob')!;
  bob.planTier = 'plus';
  await signInAs('amy');
  const studio = await createStudio({
    projectsDir: path.join(home, 'projects'), configPath: providers.configPath,
    templatesPath: path.join(home, 'templates.json'), enableWatcher: false, writeRuntimeState: false,
  });
  runtime.trackStudio(studio);
  const { project, canvas } = await studio.store.createProject({ name: 'Tier history', kind: 'short-drama', aspectRatio: '9:16' });
  await studio.store.updateCanvas(project.id, canvas.id, { nodes: [{
    id: 'saved-video', type: 'video', position: { x: 100, y: 100 },
    data: { nodeType: 'video', label: 'Shot', status: 'error', errorCode: 'tier_limit_exceeded',
      model: 'opendesign:happywan', providerId: 'opendesign-account' },
  }] });
  const { url } = await studio.listen(0, '127.0.0.1');
  const browser = await runtime.launchBrowser({ executablePath, args: ['--no-sandbox', '--disable-gpu'] });
  const page = await browser.newPage();
  page.setDefaultTimeout(12_000);
  await page.setViewport({ width: 1440, height: 900 });
  const tag = '.otv-plan-tag--member';
  const pill = '.otv-member-status-pill';
  const cta = '[data-testid="node-error-cta-tier_limit_exceeded"]';
  const text = (selector: string) => page.$eval(selector, el => el.textContent?.trim() ?? '');
  const canvasUrl = `${url}/projects/${project.id}/canvas/${canvas.id}`;
  const label = '[data-testid="settings-usage-plan-label"]';
  const openPlans = async () => {
    await page.waitForSelector('[data-testid="settings-nav-usage"]');
    await page.click('[data-testid="settings-nav-usage"]');
    await page.waitForSelector(label);
    await page.click('.otv-sc-row:has([data-testid="settings-usage-plan-label"]) button');
    await page.waitForSelector(tag);
  };
  const openCanvas = async () => {
    await page.goto(canvasUrl);
    await page.waitForSelector('.otv-node-error-strip');
  };
  await page.evaluateOnNewDocument(() => {
    if (!localStorage.getItem('od.opentv.v1.locale')) localStorage.setItem('od.opentv.v1.locale', 'en-US');
  });
  const openCanvasSettings = async () => {
    await page.click('[data-testid="canvas-cost-pill"]');
    await page.waitForSelector('[data-testid="canvas-billing-popover"] .otv-row1-billing-action-btn', { visible: true });
    await page.click('[data-testid="canvas-billing-popover"] .otv-row1-billing-action-btn');
  };
  await openCanvas();
  await openCanvasSettings();
  await openPlans();
  assert.equal(await text(pill), 'Current · Go');
  assert.equal(await text(tag), 'Multimodal');
  assert.equal(await text('[data-testid="pricing-modal-upgrade-link"]'), 'Upgrade to Plus');
  const shot = quoteModelGenerationCostUsd(findCuratedModel('h3-developer-t2v')!, { durationSec: 5, resolution: '720p' });
  assert.equal(shot, 0.075);
  const estimate = await text('.otv-member-pass-metrics');
  assert.ok(estimate?.includes(`~$${(shot * 12).toFixed(2)}`));
  assert.match(estimate, /H3 Developer T2V · 720p · Video only, 12 shots × 5s = 60s at \$0.015\/s/);

  amy.planTier = 'free';
  amy.balanceUsd = '0';
  amy.rechargeCreditsUsd = '0';
  await signInAs('amy');
  await page.evaluate(() => localStorage.setItem('od.opentv.v1.locale', 'zh-CN'));
  await openCanvas();
  assert.match(await text(cta), /升级 Plus/);
  await openCanvasSettings();
  await openPlans();
  assert.match(await text('.otv-member-pass-metrics'), /仅视频，12 镜 × 5 秒 = 60 秒，按 \$0.015\/秒估算/);
  await signInAs('bob');
  await openCanvas();
  assert.match(await text('.otv-node-error-strip'), /上次生成/);
  assert.equal(await page.$(cta), null);
  assert.equal((await studio.store.getCanvas(project.id, canvas.id))?.nodes[0].data.errorCode, 'tier_limit_exceeded');
  await openCanvasSettings();
  await openPlans();
  assert.equal(await text(pill), '当前 · Plus');
  assert.equal(await text(tag), '当前权益');

  await signInAs('amy');
  await page.goto(`${url}/settings/account`);
  await openPlans();
  assert.match(await text(label), /Free/);
  assert.equal(await text(pill), '当前 · Free 免费版');
  assert.equal(await text(tag), '推荐 · 含多模态');
  assert.equal(await text('[data-testid="pricing-modal-upgrade-link"]'), '升级 Plus');
  await page.evaluate(() => document.addEventListener('click', e => e.preventDefault(), { once: true }));
  await page.click('[data-testid="pricing-modal-upgrade-link"]');
  const other = await browser.newPage();
  await other.bringToFront();
  const returned = page.waitForResponse(res => res.url().endsWith('/account/status?refresh=true'));
  await page.bringToFront();
  await returned;
  assert.equal(await text('[data-testid="usage-cloud-balance"]'), '$0.0000');
  amy.planTier = 'plus';
  amy.balanceUsd = amy.subscriptionCreditsUsd = '10';
  await page.waitForFunction(() => document.querySelector('[data-testid="usage-cloud-balance"]')?.textContent?.includes('$10.0000'));
  assert.match(await text(label), /Plus/);
  assert.equal(await text(tag), '当前权益');
});

async function loginBrowser(t: TestContext) {
  const executablePath = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
  if (process.platform === 'win32' || !existsSync(executablePath) || !existsSync('web/dist/index.html')) {
    t.skip('Requires POSIX, build and Chrome');
    return;
  }
  const fixture = await createWorkspaceFixture(t);
  const { home, runtime, providers } = fixture;
  const bin = path.join(home, 'vela');
  await writeFile(bin, `#!/bin/sh
if [ "$1" = whoami ]; then
  [ -f "$AMR_HOME/timeout" ] && exec sleep 10
  [ -f "$AMR_HOME/verified" ] && echo "ID: bob-user-2" && exit 0
fi
[ "$1" = login ] || exit 1
echo 'Open this URL to continue: https://open-design.ai/mock'
while [ ! -f "$AMR_HOME/success" ]; do
  [ -f "$AMR_HOME/expired" ] && echo "device authorization expired" >&2 && exit 1
  [ -f "$AMR_HOME/cancel" ] && exit 1
  sleep 0.1
done
`, { mode: 0o700 });
  process.env.OPENTV_VELA_BIN = bin;
  const studio = await createStudio({
    projectsDir: path.join(home, 'projects'), configPath: providers.configPath,
    templatesPath: path.join(home, 'templates.json'), enableWatcher: false, writeRuntimeState: false,
  });
  runtime.trackStudio(studio);
  const { url } = await studio.listen(0, '127.0.0.1');
  const browser = await runtime.launchBrowser({ executablePath, args: ['--no-sandbox', '--disable-gpu'] });
  const page = await browser.newPage();
  page.setDefaultTimeout(15_000);
  // Never navigate to an actual approval page from a test, including on retry.
  await page.evaluateOnNewDocument(() => {
    window.open = (url) => {
      document.documentElement?.setAttribute('data-login-open', String(url));
      return null;
    };
  });
  const finish = (code: 0 | 1) => writeFile(path.join(fixture.amr, code ? 'cancel' : 'success'), '');
  return { ...fixture, browser, page, url, finish, studio };
}

test('invalid cancellation requests return 400 and sign-out clears the pending login reason', async t => {
  const fixture = await loginBrowser(t);
  if (!fixture) return;
  const { url } = fixture;
  const post = (action: string, body: string) => fetch(`${url}/api/account/${action}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body,
  });
  assert.equal((await (await post('login', '{}')).json()).account.loginPending, true);
  for (const body of ['', '{', 'null', '{}', '{"loginId":1}', '{"loginId":" "}']) {
    assert.equal((await post('login/cancel', body)).status, 400);
  }
  const account = (await (await post('logout', '{}')).json()).account;
  assert.equal(account.loginPending, undefined);
  assert.equal(account.loginError, undefined);
  assert.equal((await (await fetch(`${url}/api/account/status?refresh=true`)).json()).account.loginError, undefined);
});

test('all standalone sign-in entry points share manual authorization, restart, cancellation and timeout recovery', async t => {
  const fixture = await loginBrowser(t);
  if (!fixture) return;
  const { page, url, amr, studio } = fixture;
  await page.setViewport({ width: 1440, height: 900 });
  const selector = (id: string) => `[data-testid="${id}"]`;
  const click = async (id: string) => {
    await page.waitForSelector(selector(id), { visible: true });
    await page.click(selector(id));
  };
  const pending = async () => {
    const link = await page.waitForSelector('a[data-testid="login-manual"]', { visible: true });
    assert.equal(await link!.evaluate(el => (el as HTMLAnchorElement).href), 'https://open-design.ai/mock');
    assert.equal(await page.evaluate(() => document.documentElement.dataset.loginOpen), undefined);
    assert.ok(await page.$('[data-state="pending"]'));
    assert.ok(await page.$('[data-testid="login-cancel"]:enabled'));
    assert.ok(await page.$('[data-testid="login-retry"]:enabled'));
  };
  const start = async (id: string) => {
    const response = page.waitForResponse(r => r.url().endsWith('/api/account/login'));
    await click(id);
    const { account } = await (await response).json();
    await pending();
    return account.loginId;
  };
  const cancel = async () => {
    await click('login-cancel');
    await page.waitForSelector('[data-state="cancelled"]');
    assert.equal(await page.$(selector('login-manual')), null);
  };
  await page.goto(url);
  const first = await start('sidebar-quick-signin-btn');
  assert.ok(first);
  assert.equal(await start('sidebar-quick-signin-btn'), first);
  assert.notEqual(await start('login-retry'), first);
  await cancel();
  await click('sidebar-user-btn');
  await start('sidebar-menu-signin-btn');
  await cancel();
  await page.goto(`${url}/settings/account`);
  await start('opendesign-login');
  await writeFile(path.join(amr, 'expired'), '');
  await page.waitForSelector('[data-state="timeout"]');
  assert.equal(await page.$(selector('login-manual')), null);
  await rm(path.join(amr, 'expired'));
  await start('login-retry');
  await cancel();
  await click('settings-nav-usage');
  await page.locator('.otv-sc-row:has([data-testid="settings-usage-plan-label"]) button').click();
  await start('pricing-modal-signin-btn');
  await cancel();
  await page.goto(url);
  await page.waitForSelector(selector('home-composer-input'));
  await page.type(selector('home-composer-input'), 'Test project');
  await page.keyboard.press('Enter');
  await start('provider-setup-signin-btn');
  await cancel();
  const { project, canvas } = await studio.store.createProject({ name: 'Sign-in test', aspectRatio: '9:16' });
  await page.goto(`${url}/projects/${project.id}/canvas/${canvas.id}`);
  await start('canvas-header-signin-btn');
  await cancel();
  await click('canvas-cost-pill');
  await start('canvas-menu-signin-btn');
  await cancel();
});

test('OPEND-7139: usage keeps both labels pending until sign-out is confirmed', async t => {
  const fixture = await loginBrowser(t);
  if (!fixture) return;
  const { page, url } = fixture;
  let unavailable = true;
  await page.setRequestInterception(true);
  page.on('request', request => {
    if (unavailable && new URL(request.url()).pathname === '/api/account/status') {
      void request.respond({ status: 503, contentType: 'application/json', body: '{}' });
    } else {
      void request.continue();
    }
  });
  const headline = '[data-testid="settings-usage-plan-label"]';
  const tier = '.otv-savings-pass-foot > span';
  const failed = page.waitForResponse(r => r.url().includes('/api/account/status') && r.status() === 503);
  await page.goto(`${url}/settings/usage`, { waitUntil: 'domcontentloaded' });
  await failed;
  await page.waitForSelector(tier);
  const pending = await page.$eval(headline, el => el.textContent);
  assert.match(pending ?? '', /套餐待获取|Plan pending/);
  assert.equal(await page.$eval(tier, el => el.textContent), pending);

  unavailable = false;
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForFunction((sel, name) => ['开源社区版', 'Open Source'].some(label =>
    document.querySelector(sel)?.textContent?.includes(`${name} ${label}`)), {}, headline, BRAND.displayName);
  assert.match(await page.$eval(tier, el => el.textContent ?? ''), /开源本地版|Local Studio/);
});

test('OPEND-7139: signed-in usage shows a pending plan with a billing link, then Plus on reload', async t => {
  const fixture = await loginBrowser(t);
  if (!fixture) return;
  const { state, signInAs, page, url } = fixture;
  const personal = Object.values(state.workspacesByToken).flat().find(w => w.workspaceId === 'ws_personal_bob')!;
  personal.planTier = '';
  await signInAs('bob');
  const label = async () => {
    const selector = '[data-testid="settings-usage-plan-label"]';
    await page.waitForFunction((sel, name) => document.querySelector(sel)?.textContent?.includes(name),
      {}, selector, personal.workspaceName);
    return page.$eval(selector, el => el.textContent ?? '');
  };
  await page.goto(`${url}/settings/usage`, { waitUntil: 'domcontentloaded' });
  assert.match(await label(), /套餐待获取|Plan pending/);
  const breakdown = await page.$eval('[data-testid="usage-cloud-billing-card"]', el => el.textContent ?? '');
  assert.match(breakdown, /套餐待获取|Plan pending/);
  assert.doesNotMatch(breakdown, /按量计费|Pay-as-you-go/);
  const link = await page.$eval('[data-testid="settings-subscription-plans-link"]', el => el.getAttribute('href'));
  assert.equal(new URL(link!).searchParams.get('billing'), 'plan');

  personal.planTier = 'plus';
  const { account } = await (await fetch(`${url}/api/account/status?refresh=true`)).json();
  assert.equal(account.plan, 'plus');
  await page.reload({ waitUntil: 'domcontentloaded' });
  assert.match(await label(), /OpenDesign Plus/);
});

test('OPEND-7348: browser authorization updates the account without focus or a timer refresh', async t => {
  const fixture = await loginBrowser(t);
  if (!fixture) return;
  const { page, url, signInAs, finish } = fixture;
  const connected = page.waitForResponse(response => response.url().endsWith('/api/events'));
  await page.goto(`${url}/settings/account`, { waitUntil: 'domcontentloaded' });
  await connected;
  const login = '[data-testid="opendesign-login"]';
  await page.waitForSelector(login);
  await page.click(login);
  await page.waitForFunction(() => /Checking sign-in status|正在同步登录状态/.test(document.body.innerText));

  // Stay in the same window. The timer forces a refresh, while the completion
  // event can read the account that the connector has just verified.
  const nextStatus = page.waitForRequest(r => new URL(r.url()).pathname === '/api/account/status');
  await signInAs('bob', false);
  const start = performance.now();
  await finish(0);
  await page.waitForSelector('[data-testid="account-workspace-row"]');
  t.diagnostic(`Mock authorization to signed-in UI: ${Math.round(performance.now() - start)} ms`);
  assert.equal((await nextStatus).url(), `${url}/api/account/status`);
  assert.equal(await page.$(login), null);
  assert.match(await page.evaluate(() => document.body.innerText), /Bob/);
});

test('OPEND-7057: browser login survives reload and credentials arriving after focus', async (t) => {
  const fixture = await loginBrowser(t);
  if (!fixture) return;
  const { browser, page, url, signInAs, finish } = fixture;
  await page.goto(`${url}/settings/account`, { waitUntil: 'domcontentloaded' });
  const login = '[data-testid="opendesign-login"]';
  await page.waitForSelector(login);
  const started = page.waitForResponse(r => r.url().endsWith('/api/account/login'));
  await page.click(login);
  assert.equal((await (await started).json()).account.signedIn, false);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => /Checking sign-in status|正在同步登录状态/.test(document.body.innerText));

  // The first check on return must still see a signed-out account.
  const other = await browser.newPage();
  await other.bringToFront();
  const returned = page.waitForResponse(r => r.url().endsWith('/api/account/status?refresh=true'));
  await page.bringToFront();
  assert.equal((await (await returned).json()).account.signedIn, false);
  await new Promise(resolve => setTimeout(resolve, 1750));
  await signInAs('amy');
  await finish(0);
  await page.waitForSelector('[data-testid="account-workspace-row"]');
  assert.equal(await page.$(login), null);
  const text = await page.evaluate(() => document.body.innerText);
  assert.match(text, /Connected|已连接/);
  assert.match(text, /Sign out|退出登录/);
  assert.match(text, /Amy Shang/);
});

for (const reload of [false, true]) {
  test(`OPEND-7266: cancelled browser login stops polling and allows retry (reload=${reload})`, async t => {
    const fixture = await loginBrowser(t);
    if (!fixture) return;
    const { page, url, finish } = fixture;
    let requests = 0;
    page.on('request', r => { if (r.url().includes('/api/account/status')) requests++; });
    await page.goto(`${url}/settings/account`, { waitUntil: 'domcontentloaded' });
    const login = '[data-testid="opendesign-login"]:enabled';
    await page.waitForSelector(login);
    await page.click(login);
    const checking = () => page.waitForFunction(() => /Checking sign-in status|正在同步登录状态/.test(document.body.innerText));
    await checking();
    if (reload) {
      await page.reload({ waitUntil: 'domcontentloaded' });
      await checking();
    }
    await finish(1);
    await page.waitForFunction(() => /Sign-in incomplete|登录未完成/.test(document.body.innerText), { timeout: 12_500 });
    const after = requests;
    await new Promise(resolve => setTimeout(resolve, 3000));
    assert.equal(requests, after);
    await page.waitForSelector(login);
    assert.doesNotMatch(await page.evaluate(() => document.body.innerText), /Checking sign-in status|正在同步登录状态/);
    await rm(path.join(fixture.amr, 'cancel'));
    await page.click(login);
    await checking();
    await fixture.signInAs('amy', false);
    await finish(0);
    await page.waitForSelector('[data-testid="account-workspace-row"]');
  });
}

test('OPEND-7138: only confirmed catalog rejection overrides local sign-in and allows reauthorization', async t => {
  const fixture = await loginBrowser(t);
  if (!fixture) return;
  const { page, url, providers, signInAs, state, finish } = fixture;
  await signInAs('amy');
  const refresh = async () => {
    await providers.listModelsWithWarnings({ providerId: 'opendesign-account', refresh: true });
    return providers.getAccountStatus(true);
  };
  state.mediaStatus = state.linkStatus = 503;
  assert.equal((await refresh()).signedIn, true);
  state.mediaStatus = 401;
  assert.equal((await refresh()).signedIn, true);
  const active = await providers.getAccountStatus();
  state.linkStatus = 401;
  await providers.listModelsWithWarnings({ providerId: 'opendesign-account', refresh: true });
  const expired = await providers.withWorkflowAccount(active.accountScope, async () => {
    const status = await providers.getAccountStatus(true);
    assert.equal(await providers.getAgentLinkProfile(), null);
    await assert.rejects(getOpenDesignBearer(undefined, active.accountScope, true), /original workspace/);
    return status;
  });
  assert.equal(expired.signedIn, false);
  assert.equal(expired.accountScope, undefined);
  assert.equal(expired.billing, undefined);
  assert.equal(await providers.getAgentLinkProfile(), null);

  await page.goto(`${url}/settings/account`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => /Authorization expired|授权已失效/.test(document.body.innerText));
  const started = page.waitForResponse(r => r.url().endsWith('/api/account/login'));
  await page.click('[data-testid="opendesign-login"]');
  const { account } = await (await started).json();
  assert.equal(account.signedIn, false);
  assert.ok(account.authUrl);
  assert.equal((await providers.getAccountStatus(true)).loginPending, true);
  state.mediaStatus = state.linkStatus = undefined;
  await signInAs('bob', false);
  await finish(0);
  await page.waitForSelector('[data-testid="account-workspace-row"]');
  assert.match(await page.evaluate(() => document.body.innerText), /Bob/);
  assert.equal((await providers.getAccountStatus(true)).signedIn, true);
});

test('OPEND-7138: identity timeout and successful whoami do not expire a session, one refresh handles confirmed expiry', async t => {
  const fixture = await loginBrowser(t);
  if (!fixture) return;
  const { amr, providers, state, signInAs, page, url } = fixture;
  await signInAs('bob');
  await providers.getAccountStatus(true);
  state.mediaStatus = state.linkStatus = 401;
  await providers.listModelsWithWarnings({ providerId: 'opendesign-account', refresh: true });
  await writeFile(path.join(amr, 'timeout'), '');
  assert.equal((await providers.getAccountStatus(true)).signedIn, true);
  await rm(path.join(amr, 'timeout'));
  await writeFile(path.join(amr, 'verified'), '');
  assert.equal((await providers.getAccountStatus(true)).signedIn, true);
  state.mediaStatus = state.linkStatus = undefined;

  await page.goto(`${url}/settings/account`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('[data-testid="account-workspace-row"]');
  await rm(path.join(amr, 'verified'));
  state.mediaStatus = state.linkStatus = 401;
  await page.click('[data-testid="account-refresh-btn"]');
  await page.waitForFunction(() => /Authorization expired|授权已失效/.test(document.body.innerText));
  await page.waitForSelector('[data-testid="opendesign-login"]:enabled');
  assert.equal(await page.$('[data-testid="account-workspace-row"]'), null);
});
