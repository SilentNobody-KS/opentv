import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import os from 'node:os';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { membershipConfig } from '../shared/tv-membership.ts';
import config from './fixtures/tv-membership.json' with { type: 'json' };
import { createServer } from '../server/index.ts';
import { manageOpenDesignFixture } from './opendesign-fixture.ts';


test('Membership compares effective unit prices separately from regular output and wallet top-ups', async t => {
  const executablePath = ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser'].find(file => file && existsSync(file));
  const webDistDir = path.resolve(import.meta.dirname, '../web/dist');
  if (!executablePath || !existsSync(path.join(webDistDir, 'index.html'))) {
    return t.skip('Requires Chrome and npm run build');
  }
  const home = await mkdtemp(path.join(os.tmpdir(), 'tv-pricing-'));
  const fixture = manageOpenDesignFixture(t, home);
  fixture.setEnvironment({
    HOME: home, USERPROFILE: home, AMR_HOME: home, LOCALAPPDATA: home, XDG_DATA_HOME: home,
    PATH: '/usr/bin:/bin', OPENTV_VELA_BIN: path.join(home, 'no-vela'), OPENTV_TELEMETRY: '0',
  });
  const profile = { controlKey: 'mock-key', user: { id: 'owner', name: 'Test User' } };
  await writeFile(path.join(home, 'config.json'), JSON.stringify({ profiles: { prod: profile } }));
  const workspace = { workspaceId: 'A', activeWorkspaceId: 'A', workspaceName: 'Studio A', lifecycleState: 'active', permissions: { canManageBilling: true },
    workspaceMemberId: 'owner', role: 'owner', workspaceType: 'personal', isDefault: true };
  let member = false;
  let hasConfig = true;
  let failConfig = false;
  let hasGrant = true;
  let estimateCalls = 0;
  const grant = { campaignId: config.campaign.id, model: config.models[0].id, startsAt: new Date(Date.now() - 1000).toISOString() };
  const balanceUsd = '0';
  const nativeFetch = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', async (input: string | Request, init?: RequestInit) => {
    const req = new Request(input, init);
    const url = new URL(req.url);
    if (url.hostname === '127.0.0.1') return nativeFetch(req);
    if (url.hostname !== 'amr-api.open-design.ai') return new Response(null, { status: 404 });
    if (url.pathname === '/api/v1/workspaces') return Response.json({ items: [workspace] });
    if (url.pathname.endsWith('/current')) return Response.json(workspace);
    if (url.pathname.endsWith('/billing/snapshot')) return Response.json({
      ...workspace, firstRechargeMaxUsd: 3000, wallet: { balanceUsd: '90', expiresAt: '2035-01-01T00:00:00Z' },
      apiWallet: { enabled: true, balanceUsd }, plan: member
        ? { tier: 'ultra_400', interval: 'yearly', status: 'active', currentPeriodEnd: '2029-05-05T12:00:00Z' }
        : { tier: 'free' },
      mediaQuotes: member ? [] : [
        { resolution: '720p', officialPerSecondUsd: 0.24408, referenceSeconds: undefined },
        { resolution: '1080p', officialPerSecondUsd: 0.60264, referenceSeconds: 0 },
        { resolution: '1080p', officialPerSecondUsd: 0.71928, referenceSeconds: 5 },
        { resolution: '4K', officialPerSecondUsd: 1.084752 },
        { resolution: '480p', officialPerSecondUsd: 0.1 },
        { resolution: '1080p', officialPerSecondUsd: 0.647352 },
        { resolution: '720p', officialPerSecondUsd: 0.123456, verified: false },
        { resolution: '720p', officialPerSecondUsd: 0.264384 },
        { resolution: '720p', officialPerSecondUsd: 0.264384 },
      ].map(q => ({
        referenceSeconds: 4, ...q, model: grant.model, campaignId: grant.campaignId, verified: q.verified ?? true,
        expiresAt: new Date(Date.now() + 600000).toISOString(), memberPerSecondUsd: q.officialPerSecondUsd / 2,
        specification: 'referenceSeconds' in q && !q.referenceSeconds
          ? '16:9 · 24 fps' : '参考视频 4 秒 · 生成 5 秒 · 16:9 · 24 fps', durationSeconds: 5,
      })),
      mediaBenefits: member && hasGrant ? [
        { ...grant, kind: 'unknown', endsBefore: new Date(Date.now() + 600000).toISOString() },
        { ...grant, model: grant.model + '-other', kind: 'unlimited', concurrency: 1,
          endsBefore: new Date(Date.now() + 180 * 86400000).toISOString() },
        { ...grant, model: grant.model + '-other', kind: 'discount', discountPercent: 50,
          endsBefore: new Date(Date.now() + 604800000).toISOString() },
        { ...grant, kind: 'discount', discountPercent: 50, endsBefore: new Date(Date.now() + 604800000).toISOString() },
      ] : [], permissions: { canRecharge: true },
    });
    if (url.pathname.endsWith('/billing/commerce/catalog')) return Response.json({
      currency: 'usd', current: { tier: member ? 'ultra_400' : 'free', interval: member ? 'year' : null },
      plans: config.plans.map(({ tier }, i) => ({
        tier, monthlyPaygCredits: String([120, 300, 700][i] * 10000),
        prices: {
          month: { amountUsd: String([100, 200, 300][i]), offer: { finalPriceUsd: String([80, 160, 300][i]) } },
          year: { amountUsd: String([1200, 2400, 3600][i]), offer: { finalPriceUsd: String([720, 1200, 2400][i]) } },
        },
        actions: { month: { kind: member ? 'disabled' : 'purchase' }, year: { kind: member ? 'disabled' : 'purchase' } },
      })),
    });
    if (url.pathname === '/api/v1/media/models') return Response.json({ models: [{
      model: 'happywan', kind: 'video', display_name: 'HappyWan', description: 'Fast video generation ($0.045/s).',
      enabled: true, capabilities: { durations: { values: [4, 5, 8, 10], default: 5 },
        resolutions: { values: ['480p', '720p', '1080p'], default: '720p' }, aspect_ratios: ['9:16', '16:9', '1:1'] },
    }] });
    if (url.pathname === '/api/v1/media/pricing/estimate') {
      estimateCalls++;
      await new Promise(resolve => setTimeout(resolve, 60));
      return Response.json({
        exact: true, credits: 0, waiver_applied: true, max_concurrent_tasks: 1,
        workspace_id: 'A', model: 'happywan', quote_expires_at: new Date(Date.now() + 600000).toISOString(),
      });
    }
    return new Response(null, { status: 404 });
  });
  const handle = await createServer({
    membershipConfig: async () => {
      if (failConfig) throw new Error('prism_down');
      if (!hasConfig) return null;
      return membershipConfig.parse({ ...config, campaign: { ...config.campaign,
        startsAt: new Date(Date.now() - 3600000).toISOString(), endsBefore: new Date(Date.now() + 604800000).toISOString() } });
    },
    port: 0, host: '127.0.0.1', projectsDir: path.join(home, 'projects'), configPath: path.join(home, 'tv.json'),
    templatesPath: path.join(home, 'templates.json'), webDistDir, enableWatcher: false, writeRuntimeState: false,
  });
  fixture.trackStudio(handle);
  const { url } = await handle.listen(0, '127.0.0.1');
  const browser = await fixture.launchBrowser({ executablePath, headless: true, args: ['--no-sandbox', '--disable-gpu'] });
  const page = await browser.newPage();
  page.setDefaultTimeout(8000);
  await page.setRequestInterception(true);
  let workspaceConflict = false;
  page.on('request', req => {
    if (workspaceConflict && new URL(req.url()).pathname === '/api/billing/membership') {
      return void req.respond({ status: 409, contentType: 'application/json', body: '{"error":"workspace_changed"}' });
    }
    if (req.url().startsWith(url) || req.url().startsWith('data:')) void req.continue();
    else void req.abort();
  });
  await page.setViewport({ width: 1480, height: 940 });
  await page.goto(url + '/pricing?lang=zh', { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.tm-grid');
  assert.equal(await page.$eval('.tm-switch [role="tab"]:last-of-type', el => el.textContent), '按量充值');
  assert.equal(await page.$eval('.tm-banner strong', el => el.textContent), 'Seedance 2.6 上线');
  assert.deepEqual(await page.$$eval('.tm-copy > span', els => els.map(el => el.textContent)), ['Pro / Max / Ultra 享 7 天五折，适用全部参数']);
  assert.match(await page.$eval('.tm-copy p', el => el.textContent ?? ''), /按量充值不参与/);
  assert.equal(await page.$('.otv-announcement-copy'), null);
  assert.deepEqual(await page.$$eval('.tm-grid article > a', els => els.map(e => e.textContent?.trim())), ['订阅', '订阅', '订阅']);
  assert.equal((await page.$$('.tm-benefit')).length, 0);
  assert.equal(await page.$('.tm-heading, .tm-features, .tm-rate small, .tm-output p'), null);
  assert.doesNotMatch(await page.$eval('.tv-membership', el => el.textContent ?? ''), /Studio A|各行不可相加/);
  const rates = () => page.$$eval('.tm-rate b', els => els.map(el => el.textContent));
  assert.deepEqual(await rates(), ['$0.0610/秒', '$0.1507/秒', '$0.0407/秒', '$0.1004/秒', '$0.0349/秒', '$0.0861/秒']);
  const headline = () => page.$eval('.tm-best', el => el.textContent ?? '');
  assert.equal(await headline(), '低至 $0.035/秒 · 最高省 85.7%');
  assert.match(await page.$eval('.tm-best .tv-info', e => e.getAttribute('data-icon-tooltip') ?? ''),
    /Ultra.*年付首年.*720p.*无视频输入.*0\.24408/);
  assert.deepEqual(await page.$$eval('.tm-rate span:not(button span)', els => els.map(el => el.textContent)),
    ['较官价省 75%', '较官价省 83.3%', '较官价省 85.7%']);
  const prices = () => page.$$eval('.tm-prices tr[data-promo] td', els => els.map(el => el.textContent));
  assert.deepEqual(await prices(), [
    '$0.0661/秒', '$0.0441/秒', '$0.0378/秒',
    '$0.1618/秒', '$0.1079/秒', '$0.0925/秒',
    '$0.2712/秒', '$0.1808/秒', '$0.1550/秒',
  ]);
  assert.deepEqual(await page.$$eval('.tm-prices tr[data-promo] small', els => els.map(el => el.textContent)),
    ['720p', '1080p', '4K']);
  const details = await page.$$eval('.tm-prices tr[data-promo] .tv-info', els =>
    els.map(e => e.getAttribute('data-icon-tooltip') ?? ''));
  for (const detail of details) assert.match(detail, /参考视频 4 秒 · 生成 5 秒/);
  assert.doesNotMatch(await page.$eval('.tm-grid', el => el.textContent ?? ''), /按量约|Seedance 2\.5/);
  assert.match(await page.$eval('.tm-prices', el => el.textContent ?? ''), /Seedance 2\.5.*\$0\.0691\/秒/);
  assert.match(await page.$eval('.tm-prices', el => el.textContent ?? ''), /Nano Banana 3.*\$0\.0168\/张/);
  assert.equal(await page.$('.tv-packs'), null);
  assert.equal(await page.$('.tm-banner table'), null);
  const salesHref = () => page.$eval('.tv-sales a', a => a.getAttribute('href'));
  const membershipContact = await salesHref();
  assert.match(membershipContact ?? '', /^mailto:.+\?subject=OpenTV%20team%20purchase$/);
  assert.match(await page.$eval('.tm-grid + .tv-sales', el => el.textContent ?? ''), /需要更高用量？.*联系我们/);
  const output = () => page.$$eval('.tm-output td', cells => cells.map(c => c.textContent));
  const normal = await output();
  const magi = '.tm-prices tr:has(th[scope="row"])';
  const magiPrices = () => page.$$eval(magi, rows => {
    const row = rows.find(r => r.querySelector('th')?.textContent?.startsWith('MAGI-2'));
    return Array.from(row?.querySelectorAll('td') ?? [], cell => cell.textContent);
  });
  assert.deepEqual(await magiPrices(), ['$0.0240/秒', '$0.0160/秒', '$0.0137/秒']);
  const outputHeader = () => page.$eval('.tm-output thead th', el => el.textContent);
  assert.equal(await outputHeader(), '年付 · 每月多模态额度 · 常规价');
  assert.equal(await page.$eval('.tm-output th[scope=rowgroup]', el => el.textContent), '视频 · 每条 5 秒');
  assert.deepEqual(normal.slice(0, 15), [
    '90 条', '226 条', '529 条',
    '173 条', '434 条', '1,012 条',
    '500 条', '1,250 条', '2,916 条',
    '290 条', '727 条', '1,696 条',
    '431 条', '1,079 条', '2,517 条',
  ]);
  assert.match(await page.$eval('.tm-output th[scope=row]', el => el.textContent ?? ''), /Seedance 2\.6 720p/);
  assert.match(await page.$eval('.tm-output .tv-info', el => el.getAttribute('data-icon-tooltip') ?? ''), /参考视频 4 秒 · 生成 5 秒/);
  assert.doesNotMatch(await page.$eval('.tv-membership', e => e.textContent ?? ''), /有参|无视频输入|中等质量 · 生图/);
  const specs = (table: string) => page.$$eval(table + ' th[scope=row]', cells =>
    cells.map(cell => cell.querySelector('small')?.textContent));
  const common = ['720p', '1080p', '720p', '480p', '1K', '1K', '1K', '2K'];
  assert.deepEqual(await specs('.tm-output'), ['720p', ...common]);
  assert.deepEqual((await specs('.tm-prices')).slice(3), common);
  assert.deepEqual(normal.slice(-3), ['3,428 张', '8,571 张', '20,000 张']);
  assert.equal(normal[18], '8,255 张');
  await page.click('.tm-prices header button');
  assert.match(await page.$eval('.tm-prices', el => el.textContent ?? ''), /HappyWan.*1080p.*\$0\.0825\/秒/);
  assert.deepEqual((await specs('.tm-prices')).slice(-4), ['1K', '2K', '1K', '2K']);
  const imageRows = await page.$$eval('.tm-prices tbody:last-child tr:has(td)', rows =>
    rows.map(row => [row.querySelector('button')?.getAttribute('data-icon-tooltip'),
      ...Array.from(row.querySelectorAll('td'), td => td.textContent)]));
  assert.deepEqual(imageRows.slice(-4, -2).map(row => row[0]), ['画幅 1:1', '画幅 1:1']);
  assert.deepEqual(imageRows.at(-2), imageRows.at(-1));
  assert.deepEqual(await output(), normal);
  await page.click('.tm-prices header button');
  assert.equal(normal[15], '3,571 张');
  assert.doesNotMatch(await page.$eval('.tm-grid', el => el.textContent ?? ''), /常规|优惠期内|免配密钥/);
  const checkBanner = async () => {
    await page.waitForSelector('.tm-banner time');
    assert.equal(await page.$('.tm-banner :is(a, button, [role=button])'), null);
  };
  await checkBanner();
  assert.equal((await page.$$('.tm-grid a')).length, 3);
  await page.evaluate(() => document.fonts.ready);
  await page.locator('.tm-period [role="tab"]:first-of-type').click();
  await page.waitForFunction(() => document.querySelector('.tm-rate b')?.textContent === '$0.0814/秒');
  assert.deepEqual(await rates(), ['$0.0814/秒', '$0.2009/秒', '$0.0651/秒', '$0.1607/秒', '$0.0523/秒', '$0.1291/秒']);
  assert.deepEqual(await prices(), [
    '$0.0881/秒', '$0.0705/秒', '$0.0567/秒',
    '$0.2158/秒', '$0.1726/秒', '$0.1387/秒',
    '$0.3616/秒', '$0.2893/秒', '$0.2324/秒',
  ]);
  assert.equal(await headline(), '低至 $0.035/秒 · 最高省 85.7%');
  assert.equal(await salesHref(), membershipContact);
  assert.deepEqual(await magiPrices(), ['$0.0320/秒', '$0.0256/秒', '$0.0206/秒']);
  assert.equal(await outputHeader(), '月付 · 每月多模态额度 · 常规价');
  assert.deepEqual(await output(), normal);
  await page.locator('.tm-switch [role="tab"]:last-of-type').click();
  await page.waitForSelector('.tv-packs');
  assert.equal(await salesHref(), membershipContact);
  assert.equal(await page.$$('.tv-sales').then(links => links.length), 1);
  await page.waitForSelector('.otv-announcement-copy');
  assert.equal(await page.$('.tm-grid'), null);
  assert.equal(await page.$('.tm-banner'), null);
  assert.equal(await page.$eval('.tv-wallet strong', el => el.textContent), 'API 钱包 · $0.00');
  assert.equal(await page.$('.tv-estimates [data-unit="request"]'), null);
  assert.doesNotMatch(await page.$eval('.tv-pricing', el => el.textContent ?? ''), /LLM|GPT-6.3 Astra/);
  const firstClip = '.tv-estimates [data-unit="clip"]:first-child';
  assert.deepEqual(await page.$$eval(firstClip + ' b', els => els.map(el => el.textContent)),
    ['4 条', '9 条', '24 条', '49 条', '99 条']);
  assert.match(await page.$eval(firstClip + ' .tv-info', el => el.getAttribute('aria-label') ?? ''),
    /Seedance 2\.6.*1080p.*10秒.*无视频输入.*\$0\.60264.*\$6\.0264/);
  assert.match(await page.$eval('.tv-examples', el => el.textContent ?? ''), /Seedance 2\.6/);
  const reference = await page.$$eval('.tv-rates tbody tr', rows => rows.map(row => row.textContent ?? ''));
  assert.match(reference[0], /Seedance 2\.6.*\$6\.0264/);
  assert.equal(reference.filter(row => row.startsWith('Seedance 2.6')).length, 1);
  assert.match(reference.find(row => row.startsWith('MAGI-2')) ?? '', /\$0\.24/);
  const magiCard = '.tv-estimates [data-unit="clip"]:has([aria-label^="MAGI-2"])';
  assert.deepEqual(await page.$$eval(magiCard + ' b', els => els.map(el => el.textContent)),
    ['125 条', '250 条', '625 条', '1,250 条', '2,500 条']);
  assert.match(await page.$eval(magiCard + ' .tv-info', el => el.getAttribute('aria-label') ?? ''),
    /1080p.*5秒.*含原生音频.*无视频输入.*\$0\.048.*\$0\.24/);
  await page.locator('#tv-amount').fill('24');
  await page.waitForFunction(() => Array.from(document.querySelectorAll('.tv-examples span'))
    .some(el => el.textContent?.includes('MAGI-2') && el.querySelector('b')?.textContent?.includes('150')));
  member = true;
  await handle.providers.getAccountStatus(true);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.tm-active');
  assert.equal(await page.$('.tm-rate, .tm-best, .tm-prices [data-promo]'), null);
  assert.doesNotMatch(await page.$eval('.tm-prices', e => e.textContent ?? ''), /Seedance 2\.6/);
  await checkBanner();
  assert.match(await page.$eval('.tm-copy p:last-child', el => el.textContent ?? ''), /5 折/);
  assert.equal(await page.$$eval('details.tm-active div', els => els.length), 1);
  const checkSubscription = async () => {
    await page.waitForSelector('div.tm-active');
    assert.match(await page.$eval('div.tm-active', el => el.textContent ?? ''), /Ultra 400.*年付.*生效中.*2029/);
    assert.equal(await page.$('.tm-grid a'), null);
    assert.equal(await salesHref(), membershipContact);
  };
  await checkSubscription();
  hasGrant = false;
  await page.reload({ waitUntil: 'domcontentloaded' });
  await checkSubscription();
  assert.equal(await page.$('details.tm-active'), null);
  hasConfig = false;
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.locator('.tm-switch [role="tab"]:first-of-type').click();
  await checkSubscription();
  assert.equal(await page.$('.tm-grid, .tm-banner, .tm-period'), null);

  member = false;
  hasConfig = true;
  failConfig = true;
  await handle.providers.getAccountStatus(true);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.tm-error');
  assert.ok(await page.$('.tm-switch'));
  assert.ok(await page.$('.tv-packs'));
  assert.match(await page.$eval('.tm-error', el => el.textContent ?? ''), /暂时无法获取套餐信息.*刷新/);
  failConfig = false;
  await page.click('.tm-error button');
  await page.waitForSelector('.tm-grid');
  assert.equal(await page.$('.tm-error'), null);

  workspaceConflict = true;
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.tm-error');
  assert.ok(await page.$('.tv-packs'));
  assert.equal(await page.$('.tm-grid, .tm-active'), null);
  workspaceConflict = false;
  await page.click('.tm-error button');
  await page.waitForSelector('.tm-grid');
  assert.equal(await page.$('.tm-error'), null);

  const { project, canvas } = await handle.store.createProject({ name: 'Waiver Dock' });
  await handle.store.addNode(project.id, canvas.id, {
    id: 'vid-waiver', type: 'video', position: { x: 240, y: 180 },
    data: { label: '视频', nodeType: 'video', status: 'idle', model: 'opendesign:happywan',
      providerId: 'opendesign-account', mode: 'text-to-video', prompt: 'sunrise',
      aspectRatio: '16:9', resolution: '720p', durationSec: 5, batchCount: 2 },
  });
  const dock = await browser.newPage();
  dock.setDefaultTimeout(8000);
  await dock.evaluateOnNewDocument(() => {
    const rawSetTimeout = window.setTimeout.bind(window);
    window.setTimeout = ((fn: TimerHandler, ms?: number, ...rest: unknown[]) =>
      rawSetTimeout(fn, ms === 60000 ? 250 : ms, ...rest)) as typeof window.setTimeout;
  });
  await dock.setRequestInterception(true);
  dock.on('request', req => {
    const u = new URL(req.url());
    if (u.pathname === '/api/agents') return void req.respond({ contentType: 'application/json', body: '{"agents":[]}' });
    if (req.url().startsWith(url) || req.url().startsWith('data:')) void req.continue();
    else void req.abort();
  });
  await dock.goto(`${url}/projects/${project.id}/canvas/${canvas.id}?lang=zh`, { waitUntil: 'domcontentloaded' });
  await dock.waitForSelector('.react-flow__node[data-id="vid-waiver"]');
  await dock.$eval('.react-flow__node[data-id="vid-waiver"]', el => (el as HTMLElement).click());
  await dock.waitForFunction(() => document.querySelector('.otv-dock-cost')?.textContent === '单次预计扣费 $0 · 并发 1');
  await dock.evaluate(() => {
    const seen: string[] = [];
    (window as unknown as { __dockCosts: string[] }).__dockCosts = seen;
    const record = () => seen.push(document.querySelector('.otv-dock-cost')?.textContent ?? '');
    record();
    new MutationObserver(record).observe(document.body, { subtree: true, childList: true, characterData: true });
  });
  const startCalls = estimateCalls;
  await new Promise(resolve => setTimeout(resolve, 800));
  assert.ok(estimateCalls >= startCalls + 1);
  const seen = await dock.evaluate(() => (window as unknown as { __dockCosts: string[] }).__dockCosts);
  assert.deepEqual([...new Set(seen)], ['单次预计扣费 $0 · 并发 1']);
});
