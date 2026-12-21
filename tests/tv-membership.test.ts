import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildMediaEstimateRequest, confirmedPaidQuote, isVideoConditionedEstimate } from '../shared/media-estimate.ts';
import { activeGrants, activePeriod, visiblePlanPerks, campaignRate, outputCount, confirmedWaiver, equivalentRate, membershipConfig } from '../shared/tv-membership.ts';
import type { AssetRef, CanvasDocument, CanvasNode, ModelDescriptor } from '../shared/types.ts';
import fixture from './fixtures/tv-membership.json' with { type: 'json' };

test('Member campaign dates are half open and the launch grants a discount only', () => {
  const event = membershipConfig.parse(fixture).campaign!;
  assert.ok(activePeriod(event, Date.parse(event.startsAt)));
  assert.ok(!activePeriod(event, Date.parse(event.endsBefore)));
  assert.equal(event.terms.length, 3);
  for (const term of event.terms) {
    assert.equal(term.discountDays, 7);
    assert.equal(term.discountPercent, 50);
    assert.ok(!('unlimited' in term));
  }
});

test('Keep the later expiry, show both benefits, and prefer unlimited', () => {
  const base = { model: 'example', campaignId: 'launch', startsAt: new Date(0).toISOString(), endsBefore: new Date(900).toISOString() };
  const first = { ...base, kind: 'discount' as const, discountPercent: 50 };
  const second = { ...base, kind: 'unlimited' as const, concurrency: 1 };
  assert.deepEqual(activeGrants([first, second, { ...second, endsBefore: new Date(500).toISOString() }], 100), [second, first]);
  assert.deepEqual(activeGrants([first, second], 900), []);
});

test('Zero requires explicit unexpired model and workspace waiver evidence', () => {
  const q = { model: 'm', workspace_id: 'w', exact: true, credits: 0, max_concurrent_tasks: 1,
    quote_expires_at: new Date(2000).toISOString(), waiver_applied: true };
  assert.deepEqual(confirmedWaiver(q, 'w', 'm', 1000), {
    costUsd: 0, concurrency: 1, expiresAt: q.quote_expires_at,
  });
  const { max_concurrent_tasks: _omitted, ...unlimited } = q;
  assert.deepEqual(confirmedWaiver(unlimited, 'w', 'm', 1000), {
    costUsd: 0, expiresAt: q.quote_expires_at,
  });
  assert.deepEqual(confirmedWaiver({ ...unlimited, max_concurrent_tasks: null }, 'w', 'm', 1000), {
    costUsd: 0, expiresAt: q.quote_expires_at,
  });
  assert.equal(confirmedWaiver({ ...unlimited, max_concurrent_tasks: 0 }, 'w', 'm', 1000), undefined);
  assert.equal(confirmedWaiver({ ...unlimited, max_concurrent_tasks: -1 }, 'w', 'm', 1000), undefined);
  assert.equal(confirmedWaiver({ ...unlimited, max_concurrent_tasks: 1.5 }, 'w', 'm', 1000), undefined);
  assert.equal(confirmedWaiver({ ...q, exact: false }, 'w', 'm', 1000), undefined);
  assert.equal(confirmedWaiver({ ...q, range: true }, 'w', 'm', 1000), undefined);
  assert.equal(confirmedWaiver(q, 'x', 'm', 1000), undefined);
  assert.equal(confirmedWaiver(q, 'w', 'm-other', 1000), undefined);
  assert.equal(confirmedWaiver(q, 'w', 'm', 2000), undefined);
  assert.equal(confirmedWaiver({ ...q, waiver_applied: false }, 'w', 'm', 1000), undefined);
});

test('buildMediaEstimateRequest quotes video reference modes and rounds reference video seconds', () => {
  const videoModel: ModelDescriptor = {
    id: 'opendesign:seedance-2.6', name: 'Seedance 2.6', displayName: 'Seedance 2.6',
    providerId: 'opendesign-account', providerKind: 'opendesign-account', modality: 'video',
    categories: [], description: '', costTier: 'flagship', priceUsd: 0.25, priceUnit: 'second',
  };
  const makeNode = (data: Partial<CanvasNode['data']>, type: CanvasNode['type'] = 'video', id = 'vid'): CanvasNode => ({
    id, type, position: { x: 0, y: 0 },
    data: { label: id, nodeType: type, status: 'idle', resolution: '1080p', durationSec: 5, ...data },
  });
  const asset = (overrides: Partial<AssetRef>): AssetRef => ({
    id: 'a1', relativePath: 'assets/a1.mp4', kind: 'video', name: 'a1.mp4', createdAt: '', ...overrides,
  });

  // I2V with attached first frame sends inputImages and keeps has_video_input false.
  const i2v = makeNode({
    mode: 'image-to-video', aspectRatio: '16:9', generateAudio: true,
    inputAssets: [asset({ id: 'img1', kind: 'image', relativePath: 'assets/img1.png', role: 'first_frame' })],
  });
  assert.deepEqual(buildMediaEstimateRequest(i2v, videoModel), {
    model: 'opendesign:seedance-2.6', resolution: '1080p', aspectRatio: '16:9',
    duration: 5, generateAudio: true, inputImages: 1,
  });

  // V2V with attached video rounds fractional duration up and counts accompanying reference images.
  const v2v = makeNode({
    mode: 'video-to-video', aspectRatio: '16:9',
    inputAssets: [
      asset({ id: 'v1', kind: 'video', relativePath: 'assets/ref.mp4', durationSec: 4.2 }),
      asset({ id: 'img1', kind: 'image', relativePath: 'assets/style.png', role: 'reference' }),
    ],
  });
  assert.deepEqual(buildMediaEstimateRequest(v2v, videoModel), {
    model: 'opendesign:seedance-2.6', resolution: '1080p', aspectRatio: '16:9',
    duration: 5, generateAudio: false, inputImages: 1, inputVideoSeconds: 5,
  });

  // Video-extend resolves duration from project assets fallback and omits image count.
  const extend = makeNode({
    mode: 'video-extend', aspectRatio: '16:9',
    inputAssets: [
      asset({ id: 'v2', kind: 'video', relativePath: 'assets/clip.mp4', durationSec: undefined }),
      asset({ id: 'img1', kind: 'image', relativePath: 'assets/ignored.png' }),
    ],
  });
  assert.equal(buildMediaEstimateRequest(extend, videoModel), undefined);
  assert.deepEqual(
    buildMediaEstimateRequest(extend, videoModel, undefined, '9:16', [
      asset({ id: 'v2', kind: 'video', relativePath: 'assets/clip.mp4', durationSec: 0.4 }),
    ]),
    {
      model: 'opendesign:seedance-2.6', resolution: '1080p', aspectRatio: '16:9',
      duration: 5, generateAudio: false, inputVideoSeconds: 1,
    },
  );

  // Connected upstream video node uses output asset duration, never substituting editable durationSec for a concrete asset.
  const upstream = makeNode({ durationSec: 6, outputAssets: [asset({ id: 'out1', durationSec: 4 })] }, 'video', 'up');
  const downstream = makeNode({ mode: 'video-to-video', aspectRatio: '16:9' }, 'video', 'down');
  const canvas: CanvasDocument = {
    id: 'c1', projectId: 'p1', name: 'c1', nodes: [upstream, downstream],
    edges: [{ id: 'e1', source: 'up', target: 'down' }],
    viewport: { x: 0, y: 0, zoom: 1 }, createdAt: '', updatedAt: '',
  };
  assert.equal(buildMediaEstimateRequest(downstream, videoModel, canvas)?.inputVideoSeconds, 4);
  upstream.data.outputAssets = [asset({ id: 'out-unknown', durationSec: undefined })];
  assert.equal(buildMediaEstimateRequest(downstream, videoModel, canvas), undefined);
  // Empty upstream node defers to downstream's concrete uploaded video before falling back to planned duration.
  upstream.data.outputAssets = [];
  downstream.data.inputAssets = [asset({ id: 'own15', durationSec: 15 })];
  assert.equal(buildMediaEstimateRequest(downstream, videoModel, canvas)?.inputVideoSeconds, 15);
  downstream.data.inputAssets = [];
  assert.equal(buildMediaEstimateRequest(downstream, videoModel, canvas)?.inputVideoSeconds, 6);

  assert.equal(isVideoConditionedEstimate(downstream, canvas), true);
  assert.equal(isVideoConditionedEstimate(extend), true);
  assert.equal(isVideoConditionedEstimate(i2v), false);
  assert.equal(isVideoConditionedEstimate(makeNode({ mode: 'text-to-video' })), false);

  // Lipsync, upscale, and image-to-image stay skipped.
  assert.equal(buildMediaEstimateRequest(makeNode({ mode: 'lipsync' }), videoModel), undefined);
  assert.equal(buildMediaEstimateRequest(makeNode({ mode: 'upscale' }), videoModel), undefined);
  const imageModel: ModelDescriptor = {
    ...videoModel, id: 'opendesign:gpt-image-2', modality: 'image', priceUsd: undefined, priceUnit: undefined,
  };
  const i2i = makeNode({
    mode: 'image-to-image', inputAssets: [asset({ id: 'i1', kind: 'image', relativePath: 'assets/i1.png' })],
  }, 'image');
  assert.equal(buildMediaEstimateRequest(i2i, imageModel), undefined);
});

test('confirmedPaidQuote enforces scope, expiry, range, and optional requireExact', () => {
  const future = new Date(2000).toISOString();
  const base = {
    credits: 2000, exact: false, is_estimate: true, waiver_applied: false,
    model: 'seedance-2.6', workspace_id: 'w', quote_expires_at: future,
  };
  assert.deepEqual(confirmedPaidQuote(base, 'w', 'seedance-2.6', 1000, 10_000), { costUsd: 0.2, expiresAt: future });
  assert.equal(confirmedPaidQuote(base, 'w', 'seedance-2.6', 1000, 10_000, true), undefined);
  assert.equal(confirmedPaidQuote({ ...base, range: true }, 'w', 'seedance-2.6', 1000, 10_000), undefined);
  assert.equal(confirmedPaidQuote(base, 'other', 'seedance-2.6', 1000, 10_000), undefined);
  assert.equal(confirmedPaidQuote(base, 'w', 'other', 1000, 10_000), undefined);
  assert.equal(confirmedPaidQuote(base, 'w', 'seedance-2.6', 2000, 10_000), undefined);
  assert.equal(confirmedPaidQuote({ credits: 4000, exact: true }, 'w', 'magi-2', 1000, 10_000, true), 0.4);
});

test('Compute with media credits only and omit missing denominators', () => {
  const offer = { tier: 'example', action: 'purchase', interval: 'year' as const, dueUsd: 1200, renewalUsd: 2400 };
  const quote = { model: 'm', campaignId: 'launch', verified: true as const, expiresAt: new Date().toISOString(),
    resolution: '1080p', specification: '16:9', officialPerSecondUsd: 0.6, memberPerSecondUsd: 0.3, durationSeconds: 10 };
  assert.equal(equivalentRate(offer, quote), undefined);
  assert.equal(campaignRate(offer, quote, 50), undefined);
  const max = { ...offer, mediaUsd: 300 };
  assert.equal(campaignRate(max, quote, 40), undefined);
  assert.equal(campaignRate({ ...max, dueUsd: 0 }, quote, 50), undefined);
  assert.equal(campaignRate(max, quote, 50)?.savings, 83.3);
  assert.equal(campaignRate({ ...max, interval: 'month', dueUsd: 160, renewalUsd: 200 }, quote, 50)?.renewal, 0.2);
  assert.equal(equivalentRate({ ...offer, mediaUsd: 300 }, quote), 0.1);
});

test('Monthly output uses the regular unit rate, never the effective cash cost', () => {
  assert.equal(outputCount(300, 602640), 497);
  assert.equal(outputCount(300, 301320), 995);
  assert.equal(outputCount(300, 33600), 8928);
  assert.equal(outputCount(undefined, 602640), undefined);
  assert.equal(outputCount(0, 602640), undefined);
  assert.equal(outputCount(300, 0), undefined);
});

test('Shared plan perks keep exact variant durations and specs, excluding text models', async () => {
  const { readPlanPerks } = await import('../server/plan-perks.ts');
  const models = ['text', 'image', 'video'].map(kind => ({ id: kind, kind, name: kind }));
  const variants = [90, 365].map((yearlyUnlimitedDays, i) => ({
    id: 'ultra_' + (i ? 400 : 200), yearlyUnlimitedDays, monthlyUnlimitedDays: i ? 30 : 14,
    seriesDiscountPct: i ? 35 : 25, imageSpec: i ? '4K' : '2K', videoSpec: i ? '1080p·45s' : '1080p·20s',
  }));
  const campaign = { enabled: true, startsAt: fixture.campaign.startsAt, endsAt: fixture.campaign.endsBefore,
    unlimitedPerks: { highlightModelIds: ['text', 'image', 'video', 'video', 'unknown'] } };
  const access = models.map(m => ({ modelId: m.id, available: true, perk: 'unlimited',
    ultraSpecBind: m.kind === 'image' ? 'imgSpec' : m.kind === 'video' ? 'happywanSpec' : undefined }));
  const sample = { models, campaign, plans: [{ id: 'ultra', variants, campaignPerks: { eligible: true },
    modelGroups: [{ models: access }] }] };
  const perks = readPlanPerks(sample)!;
  assert.deepEqual(perks.plans[0].unlimited.map(row => row.spec), ['1080p·20s', '2K']);
  assert.deepEqual(perks.plans.map(p => [p.tier, p.unlimited[0].month, p.unlimited[0].year]),
    [['ultra_200', 14, 90], ['ultra_400', 30, 365]]);
  assert.equal(readPlanPerks({ ...sample, campaign: { ...campaign, enabled: false } }), undefined);
  const rolling = readPlanPerks({ ...sample, campaign: { ...campaign, endsAt: undefined } });
  const start = Date.parse(campaign.startsAt);
  const end = Date.parse(campaign.endsAt);
  assert.equal(visiblePlanPerks(rolling, start - 1), undefined);
  assert.deepEqual(visiblePlanPerks(rolling, start), perks.plans);
  assert.deepEqual(visiblePlanPerks(rolling, end), perks.plans);
  assert.equal(visiblePlanPerks(perks, end), undefined);
  assert.equal(readPlanPerks({ ...sample, campaign: { ...campaign, endsAt: 'broken' } }), undefined);
  assert.equal(readPlanPerks({}), undefined);
});

test('Media estimate route wraps null provider quotes as JSON objects', async t => {
  const [{ mkdtemp, rm }, { tmpdir }, { join }, { createServer }] = await Promise.all([
    import('node:fs/promises'), import('node:os'), import('node:path'), import('./fixtures/server.ts'),
  ]);
  const root = await mkdtemp(join(tmpdir(), 'tv-estimate-'));
  const server = await createServer({
    projectsDir: join(root, 'projects'), configPath: join(root, 'config.json'),
    templatesPath: join(root, 'templates.json'), enableWatcher: false, tracking: { spmA: null },
  });
  t.after(async () => {
    await server.close();
    await rm(root, { recursive: true, force: true });
  });
  t.mock.method(server.providers, 'estimateMediaCostUsd', async () => null as unknown as undefined);
  const res = await server.app.request('/api/models/estimate', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
  });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { costUsd: null });
});
