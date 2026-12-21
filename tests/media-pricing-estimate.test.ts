import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { promisify } from 'node:util';
import { createServer } from '../server/index.ts';
import { resolveMediaBinaries, videoEncoderArgs } from '../server/media/ffmpeg.ts';
import { manageOpenDesignFixture } from './opendesign-fixture.ts';

const execFileAsync = promisify(execFile);
const WEB_DIST_DIR = path.resolve(import.meta.dirname, '../web/dist');

async function createPricingEstimateFixture(t: TestContext) {
  const home = await mkdtemp(path.join(os.tmpdir(), 'opentv-pricing-estimate-'));
  const fixture = manageOpenDesignFixture(t, home);
  fixture.setEnvironment({
    HOME: home,
    USERPROFILE: home,
    AMR_HOME: home,
    LOCALAPPDATA: home,
    XDG_DATA_HOME: home,
    PATH: '/usr/bin:/bin',
    OPENTV_VELA_BIN: path.join(home, 'no-vela'),
    OPENTV_TELEMETRY: '0',
  });
  await writeFile(
    path.join(home, 'config.json'),
    JSON.stringify({ profiles: { prod: { controlKey: 'mock-key', user: { id: 'owner', name: 'Test User' } } } }),
  );
  const workspace = {
    workspaceId: 'ws_plus',
    activeWorkspaceId: 'ws_plus',
    workspaceName: 'Plus Studio',
    lifecycleState: 'active',
    workspaceMemberId: 'owner',
    role: 'owner',
    workspaceType: 'personal',
    isDefault: true,
    permissions: { canManageBilling: true },
  };
  const models = [
    {
      model: 'seedance-2.6',
      kind: 'video',
      display_name: 'Seedance 2.6',
      description: 'First-release video model ($0.25/s).',
      pricing: { unit: 'per_second', display: '$0.25/s' },
      capabilities: {
        resolutions: { values: ['720p', '1080p'], default: '1080p' },
        durations: { values: [4, 5], default: 5 },
        aspect_ratios: ['9:16', '16:9'],
        max_input_images: 2,
        max_input_videos: 1,
      },
    },
    {
      model: 'happywan-lite',
      kind: 'video',
      description: '',
      capabilities: { resolutions: { values: ['480p'] }, durations: { values: [5] } },
    },
  ];
  const estimates: Array<Record<string, unknown>> = [];
  let estimateHandler: (body: Record<string, unknown>) => Record<string, unknown> = () => ({
    credits: 2000,
    exact: false,
    is_estimate: true,
    waiver_applied: false,
    model: 'seedance-2.6',
    workspace_id: 'ws_plus',
    quote_expires_at: new Date(Date.now() + 600_000).toISOString(),
  });

  const nativeFetch = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', async (input: string | Request, init?: RequestInit) => {
    const req = new Request(input, init);
    const url = new URL(req.url);
    if (url.hostname === '127.0.0.1') return nativeFetch(req);
    if (url.hostname !== 'amr-api.open-design.ai') return new Response(null, { status: 404 });
    if (url.pathname === '/api/v1/workspaces') return Response.json({ items: [workspace] });
    if (url.pathname.endsWith('/current')) return Response.json(workspace);
    if (url.pathname.endsWith('/billing/snapshot')) {
      return Response.json({
        ...workspace,
        wallet: { balanceUsd: '50.0000', expiresAt: '2035-01-01T00:00:00Z' },
        plan: { tier: 'plus', interval: 'monthly', status: 'active' },
      });
    }
    if (url.pathname === '/api/v1/media/models') return Response.json({ models });
    if (req.method === 'POST' && url.pathname === '/api/v1/media/pricing/estimate') {
      const body = (await req.json()) as Record<string, unknown>;
      estimates.push(body);
      return Response.json(estimateHandler(body));
    }
    return new Response(null, { status: 404 });
  });

  const studio = await createServer({
    port: 0,
    host: '127.0.0.1',
    projectsDir: path.join(home, 'projects'),
    configPath: path.join(home, 'tv.json'),
    templatesPath: path.join(home, 'templates.json'),
    webDistDir: WEB_DIST_DIR,
    enableWatcher: false,
    writeRuntimeState: false,
  });
  fixture.trackStudio(studio);
  const { url } = await studio.listen(0, '127.0.0.1');
  return {
    home,
    fixture,
    studio,
    url,
    estimates,
    setEstimateHandler(fn: (body: Record<string, unknown>) => Record<string, unknown>) {
      estimateHandler = fn;
    },
  };
}

test('OPEND-7745: adopt exact=false discounted quotes, concurrency-free waivers, and forward input_video_seconds', async t => {
  const { studio, url, estimates, setEstimateHandler } = await createPricingEstimateFixture(t);
  const { accountScope } = await studio.providers.getAccountStatus();
  const futureExpiry = new Date(Date.now() + 600_000).toISOString();

  // Lite catalog fill still requires exact=true, ignores exact=false, and accepts exact=true with quote_expires_at.
  setEstimateHandler(body => ({
    credits: body.model === 'happywan-lite' ? 100 : 2000,
    exact: false,
    is_estimate: true,
    waiver_applied: false,
    model: String(body.model),
    workspace_id: 'ws_plus',
    quote_expires_at: futureExpiry,
  }));
  const catalog = await studio.providers.listModels({ providerId: 'opendesign-account', refresh: true });
  assert.equal(catalog.find(m => m.id === 'opendesign:happywan-lite')?.priceUsd, undefined);
  setEstimateHandler(body => ({
    credits: body.model === 'happywan-lite' ? 100 : 2000,
    exact: body.model === 'happywan-lite',
    is_estimate: true,
    waiver_applied: false,
    model: String(body.model),
    workspace_id: 'ws_plus',
    quote_expires_at: futureExpiry,
  }));
  const pricedCatalog = await studio.providers.listModels({ providerId: 'opendesign-account', refresh: true });
  assert.equal(pricedCatalog.find(m => m.id === 'opendesign:happywan-lite')?.priceUsd, 0.002);

  const postEstimate = async (payload: Record<string, unknown>) => {
    const response = await fetch(`${url}/api/models/estimate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-OpenTV-Account-Scope': accountScope! },
      body: JSON.stringify(payload),
    });
    assert.equal(response.status, 200);
    return response.json();
  };

  // 1. Non-range exact=false discounted first-release quote is adopted with expiresAt and forwards input_video_seconds.
  assert.deepEqual(
    await postEstimate({
      model: 'opendesign:seedance-2.6',
      duration: 5,
      resolution: '1080p',
      aspectRatio: '16:9',
      generateAudio: true,
      inputImages: 1,
      inputVideoSeconds: 4,
    }),
    { costUsd: 0.2, expiresAt: futureExpiry },
  );
  assert.deepEqual(estimates.at(-1), {
    mode: 'exact',
    model: 'seedance-2.6',
    operation: 'generations',
    input_images: 1,
    has_video_input: true,
    input_video_seconds: 4,
    resolution: '1080p',
    duration: 5,
    ratio: '16:9',
  });

  // 2. Range quotes remain rejected.
  setEstimateHandler(() => ({
    credits: 2000,
    exact: false,
    range: true,
    is_estimate: true,
    waiver_applied: false,
    model: 'seedance-2.6',
    workspace_id: 'ws_plus',
    quote_expires_at: futureExpiry,
  }));
  assert.deepEqual(
    await postEstimate({ model: 'opendesign:seedance-2.6', duration: 5, resolution: '1080p', aspectRatio: '16:9' }),
    { costUsd: null },
  );

  // 3. Confirmed $0 Waiver with max_concurrent_tasks omitted is accepted.
  setEstimateHandler(() => ({
    credits: 0,
    exact: true,
    is_estimate: true,
    waiver_applied: true,
    model: 'seedance-2.6',
    workspace_id: 'ws_plus',
    quote_expires_at: futureExpiry,
  }));
  assert.deepEqual(
    await postEstimate({ model: 'opendesign:seedance-2.6', duration: 5, resolution: '1080p', aspectRatio: '16:9' }),
    { costUsd: 0, expiresAt: futureExpiry },
  );

  // 4. Confirmed $0 Waiver with explicit max_concurrent_tasks preserves concurrency.
  setEstimateHandler(() => ({
    credits: 0,
    exact: true,
    is_estimate: true,
    waiver_applied: true,
    model: 'seedance-2.6',
    workspace_id: 'ws_plus',
    max_concurrent_tasks: 3,
    quote_expires_at: futureExpiry,
  }));
  assert.deepEqual(
    await postEstimate({ model: 'opendesign:seedance-2.6', duration: 5, resolution: '1080p', aspectRatio: '16:9' }),
    { costUsd: 0, concurrency: 3, expiresAt: futureExpiry },
  );

  // 5. $0 without quote_expires_at is rejected.
  setEstimateHandler(() => ({
    credits: 0,
    exact: true,
    is_estimate: true,
    waiver_applied: true,
    model: 'seedance-2.6',
    workspace_id: 'ws_plus',
  }));
  assert.deepEqual(
    await postEstimate({ model: 'opendesign:seedance-2.6', duration: 5, resolution: '1080p', aspectRatio: '16:9' }),
    { costUsd: null },
  );

  // 5b. Expired or wrong-workspace paid quotes are rejected.
  setEstimateHandler(() => ({
    credits: 2000,
    exact: false,
    is_estimate: true,
    waiver_applied: false,
    model: 'seedance-2.6',
    workspace_id: 'ws_plus',
    quote_expires_at: new Date(Date.now() - 1000).toISOString(),
  }));
  assert.deepEqual(
    await postEstimate({ model: 'opendesign:seedance-2.6', duration: 5, resolution: '1080p', aspectRatio: '16:9' }),
    { costUsd: null },
  );
  setEstimateHandler(() => ({
    credits: 2000,
    exact: false,
    is_estimate: true,
    waiver_applied: false,
    model: 'seedance-2.6',
    workspace_id: 'ws_other',
    quote_expires_at: futureExpiry,
  }));
  assert.deepEqual(
    await postEstimate({ model: 'opendesign:seedance-2.6', duration: 5, resolution: '1080p', aspectRatio: '16:9' }),
    { costUsd: null },
  );

  // 6. Invalid inputVideoSeconds (negative or float) is rejected before calling upstream.
  const beforeInvalid = estimates.length;
  for (const badSeconds of [-1, 1.5]) {
    assert.deepEqual(
      await postEstimate({
        model: 'opendesign:seedance-2.6',
        duration: 5,
        resolution: '1080p',
        inputVideoSeconds: badSeconds,
      }),
      { costUsd: null },
    );
  }
  assert.equal(estimates.length, beforeInvalid);
});

test('OPEND-7745: dock renders concurrency-free waivers, discounted exact=false quotes, and reference-video estimates', async t => {
  const executablePath = [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ].find(file => existsSync(file));
  if (!executablePath || !existsSync(path.join(WEB_DIST_DIR, 'index.html'))) {
    return t.skip('Requires Chrome and npm run build');
  }

  const { fixture, studio, url, estimates, setEstimateHandler, home } = await createPricingEstimateFixture(t);
  const futureExpiry = new Date(Date.now() + 600_000).toISOString();
  setEstimateHandler(() => ({
    credits: 0,
    exact: true,
    is_estimate: true,
    waiver_applied: true,
    model: 'seedance-2.6',
    workspace_id: 'ws_plus',
    quote_expires_at: futureExpiry,
  }));

  const { project, canvas } = await studio.store.createProject({ name: 'Pricing Align Dock' });
  const { ffmpeg } = await resolveMediaBinaries();
  assert.ok(ffmpeg, 'ffmpeg binary must be available for video dock estimate test');
  const refMp4Path = path.join(home, 'ref.mp4');
  await execFileAsync(ffmpeg, [
    '-y', '-f', 'lavfi', '-i', 'color=c=#224466:s=64x64:d=4.2:r=10',
    ...(await videoEncoderArgs(ffmpeg, 64, 64, 10)),
    '-pix_fmt', 'yuv420p', '-movflags', '+faststart', refMp4Path,
  ]);
  const savedVideo = await studio.store.saveAssetBuffer(project.id, {
    buffer: await readFile(refMp4Path),
    filename: 'ref.mp4',
    kind: 'video',
    category: 'video',
    mimeType: 'video/mp4',
    source: 'uploaded',
    durationSec: 4.2,
  });
  await studio.store.addNode(project.id, canvas.id, {
    id: 'video',
    type: 'video',
    position: { x: 240, y: 180 },
    data: {
      label: '视频',
      nodeType: 'video',
      status: 'idle',
      model: 'opendesign:seedance-2.6',
      providerId: 'opendesign-account',
      mode: 'video-to-video',
      prompt: 'cinematic pan',
      aspectRatio: '16:9',
      resolution: '1080p',
      durationSec: 4,
      inputAssets: [
        {
          id: savedVideo.id,
          kind: 'video',
          name: savedVideo.name,
          relativePath: savedVideo.relativePath,
          durationSec: 4.2,
          createdAt: savedVideo.createdAt,
        },
      ],
    },
  });

  const browser = await fixture.launchBrowser({ executablePath, headless: true, args: ['--no-sandbox', '--disable-gpu'] });
  const page = await browser.newPage();
  await page.setRequestInterception(true);
  page.on('request', req => {
    if (new URL(req.url()).pathname === '/api/agents') {
      void req.respond({ contentType: 'application/json', body: '{"agents":[]}' });
    } else if (req.url().startsWith(url) || req.url().startsWith('data:')) {
      void req.continue();
    } else {
      void req.abort();
    }
  });
  await page.goto(`${url}/projects/${project.id}/canvas/${canvas.id}`);
  await page.waitForSelector('.react-flow__node[data-id="video"]');
  await page.$eval('.react-flow__node[data-id="video"]', el => (el as HTMLElement).click());

  const expectCost = (cost: string | null) =>
    page.waitForFunction(
      text => (document.querySelector('.otv-dock-cost')?.textContent ?? null) === text,
      {},
      cost,
    );

  // Concurrency-free $0 waiver on a video-to-video node forwards rounded input_video_seconds=5.
  await expectCost('预计扣费 $0');
  assert.equal(estimates.at(-1)?.has_video_input, true);
  assert.equal(estimates.at(-1)?.input_video_seconds, 5);

  // Multi-batch concurrency-free waivers show the per-task $0 label without appending concurrency.
  await page.locator('[data-testid="dock-params-btn"]').click();
  await page.locator('button.otv-seg-btn::-p-text(2个)').click();
  await expectCost('单次预计扣费 $0');
  await page.locator('button.otv-seg-btn::-p-text(1个)').click();
  await expectCost('预计扣费 $0');

  // Concurrency-capped $0 waiver renders concurrency alongside $0.
  setEstimateHandler(() => ({
    credits: 0,
    exact: true,
    is_estimate: true,
    waiver_applied: true,
    model: 'seedance-2.6',
    workspace_id: 'ws_plus',
    max_concurrent_tasks: 3,
    quote_expires_at: futureExpiry,
  }));
  await page.locator('button.otv-chip::-p-text(5s)').click();
  await expectCost('预计扣费 $0 · 并发 3');

  // Non-range exact=false discounted first-release quote renders the discounted USD estimate.
  setEstimateHandler(() => ({
    credits: 2000,
    exact: false,
    is_estimate: true,
    waiver_applied: false,
    model: 'seedance-2.6',
    workspace_id: 'ws_plus',
    quote_expires_at: futureExpiry,
  }));
  await page.locator('button.otv-chip::-p-text(4s)').click();
  await expectCost('~$0.200');

  // When a video-conditioned live quote is rejected (e.g. range=true), never fall back to catalog per-output-second rate.
  setEstimateHandler(() => ({
    credits: 2000,
    exact: false,
    range: true,
    is_estimate: true,
    waiver_applied: false,
    model: 'seedance-2.6',
    workspace_id: 'ws_plus',
    quote_expires_at: futureExpiry,
  }));
  await page.locator('button.otv-chip::-p-text(5s)').click();
  await expectCost(null);
});
