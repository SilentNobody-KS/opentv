import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import os from 'node:os';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { buildFallbackPricingConfig } from '../shared/prism-pricing.ts';
import { createServer } from '../server/index.ts';
import { manageOpenDesignFixture } from './opendesign-fixture.ts';

// Verify the default Pricing build opens one AMR intent through the real sidecar.
test('Pricing sends one AMR intent through the real sidecar and refreshes the wallet on return', async t => {
  const executablePath = [process.env.CHROME_PATH, '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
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
  const targets: string[] = [];
  let failIntent = false;
  let balanceUsd = '0';
  const nativeFetch = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', async (input: string | Request, init?: RequestInit) => {
    const req = new Request(input, init);
    const url = new URL(req.url);
    if (url.hostname === '127.0.0.1') return nativeFetch(req);
    if (url.hostname !== 'amr-api.open-design.ai') return new Response(null, { status: 404 });
    if (url.pathname === '/api/v1/workspaces') return Response.json({ items: [workspace] });
    if (url.pathname.endsWith('/current')) return Response.json(workspace);
    if (url.pathname.endsWith('/billing/snapshot')) return Response.json({
      ...workspace, firstRechargeMaxUsd: 3000, wallet: { balanceUsd: '90' }, apiWallet: { enabled: true, balanceUsd }, plan: { tier: 'free' }, permissions: { canRecharge: true },
    });
    if (url.pathname.endsWith('/auth/intents')) {
      targets.push((await req.json()).target);
      if (failIntent) return new Response(null, { status: 503 });
      return Response.json({ intentId: 'test-intent' });
    }
    return new Response(null, { status: 404 });
  });
  const handle = await createServer({
    port: 0, host: '127.0.0.1', projectsDir: path.join(home, 'projects'), configPath: path.join(home, 'tv.json'),
    templatesPath: path.join(home, 'templates.json'), webDistDir, enableWatcher: false, writeRuntimeState: false,
  });
  fixture.trackStudio(handle);
  const { url } = await handle.listen(0, '127.0.0.1');
  const browser = await fixture.launchBrowser({ executablePath, headless: true, args: ['--no-sandbox', '--disable-gpu'] });
  const page = await browser.newPage();
  page.setDefaultTimeout(8000);
  await page.setRequestInterception(true);
  let holdConfig = true;
  let releaseConfig!: () => void;
  const configReady = new Promise<void>(resolve => { releaseConfig = resolve; });
  page.on('request', req => {
    const target = new URL(req.url());
    if (target.origin === url && target.pathname === '/api/pricing/go') {
      return void req.respond({ contentType: 'application/json', body: '[]' });
    }
    if (holdConfig && target.origin === url && target.pathname === '/api/pricing/config') {
      if (target.searchParams.get('locale') !== 'en-US') return void req.abort();
      void configReady.then(() => req.respond({
        contentType: 'application/json',
        body: JSON.stringify({ ...buildFallbackPricingConfig(), minCustomUsd: 15, firstTopUpBonusPercent: 60, copyOverrides: { title: 'CMS English' } }),
      }));
      return;
    }
    if (req.url().startsWith(url) || req.url().startsWith('data:')) void req.continue();
    else void req.abort();
  });
  await page.evaluateOnNewDocument(() => {
    Object.assign(window, { __OPENTV_DESKTOP__: {
      platform: 'darwin',
      openExternal: async (link: string) => {
        document.documentElement.dataset.opened = link;
        return { ok: true };
      },
    } });
  });
  await page.goto(url + '/pricing?lang=en', { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.tv-packs .tv-pay:not(:disabled)');
  assert.ok(await page.$('[data-testid="nav-pricing"][aria-current="page"]'));
  assert.equal(await page.$('[data-testid="nav-usage"]'), null);
  assert.equal(await page.$('[data-testid="project-tab-bar"] .tv-balance'), null);
  assert.ok(await page.$('[data-testid="project-tab-bar"][data-sidebar-only]'));
  assert.equal(await page.$eval('.tv-wallet strong', el => el.textContent), 'API Wallet · $0.00');
  assert.equal(await page.$eval('.tv-wallet button[aria-label="Refresh balance"]', el => el.textContent), '');
  assert.equal(await page.$eval('[data-testid="account-usage"]', el => el.textContent), 'Cloud Balance $90.00');
  const fieldValue = () => page.$eval('#tv-amount', input => (input as HTMLInputElement).value);
  assert.equal(await fieldValue(), '10');
  releaseConfig();
  await page.waitForFunction(() => document.querySelector('.tv-title h1')?.textContent === 'CMS English');
  assert.equal(await fieldValue(), '15');
  assert.match(await page.$eval('.tv-pricing > p', el => el.textContent ?? ''), /Get 60% extra/);
  assert.match(await page.$eval('.tv-packs .tv-bonus', el => el.textContent ?? ''), /\+\$12 /);
  assert.ok(await page.$$eval('.tv-packs .tv-bonus', bonuses => bonuses.every(bonus => {
    const price = bonus.closest('article')!.querySelector('h2')!.getBoundingClientRect();
    const label = bonus.getBoundingClientRect();
    return label.left >= price.right && label.top >= price.top && label.bottom <= price.bottom;
  })), 'Keep each bonus to the right of its price');
  // Exercise the real tooltip before scrolling to the form or switching locale.
  // The shared popover intentionally closes on any scroll or resize.
  const expiry = '.otv-icon-tooltip:popover-open';
  await page.evaluate(() => document.fonts.ready);
  await page.locator('.tv-expiry').hover();
  await page.waitForSelector(expiry, { visible: true });
  assert.equal(await page.$eval(expiry, el => el.textContent), 'Paid funds never expire. Bonuses last 30 days.');
  await page.mouse.move(0, 0);
  await page.waitForSelector(expiry, { hidden: true });
  await page.keyboard.press('Tab');
  await page.focus('.tv-expiry');
  await page.waitForSelector(expiry, { visible: true });
  await page.keyboard.press('Escape');
  await page.waitForSelector(expiry, { hidden: true });
  for (const width of [1540, 960]) {
    await page.setViewport({ width, height: 850 });
    assert.ok(await page.$eval('.tv-custom', form => {
      const label = form.querySelector('label')!.getBoundingClientRect();
      const hint = form.querySelector('#tv-min')!.getBoundingClientRect();
      const field = form.querySelector('input')!.getBoundingClientRect();
      const action = form.querySelector('button')!.getBoundingClientRect();
      return hint.left > label.right && hint.top < label.bottom && hint.bottom < field.top &&
        label.bottom < field.top && label.bottom < action.top &&
        field.right < action.left && form.scrollWidth <= form.clientWidth;
    }), `Keep the bonus hint beside the custom amount label above the field and action at ${width}px`);
  }
  await page.focus('#tv-amount');
  await page.keyboard.press('Backspace');
  await page.type('#tv-amount', '2');
  assert.equal(await fieldValue(), '12');
  assert.match(await page.$eval('#tv-min', el => el.textContent ?? ''), /minimum \$15/);
  assert.ok(await page.$('.tv-custom .tv-pay:disabled'));
  await page.click('[data-testid="sidebar-user-btn"]');
  await page.click('[data-testid="locale-zh-btn"]');
  await page.waitForFunction(() => document.querySelector('.tv-title h1')?.textContent === '充值');
  assert.equal(await fieldValue(), '12');
  assert.equal(await page.$eval('.tv-wallet strong', el => el.textContent), 'API 钱包 · $0.00');
  await page.keyboard.press('Escape');
  assert.equal(await page.$('.tv-title .tv-workspace'), null);
  assert.doesNotMatch(await page.$eval('.tv-pricing > p', el => el.textContent ?? ''), /永久有效|30 天/);
  assert.equal(await page.$eval('.tv-expiry', el => el.getAttribute('data-icon-tooltip')),
    '充值本金永久有效，赠金到账后 30 天内有效。');
  await (await page.$$('.tv-categories [role="tab"]'))[1].click();
  const videoPrices = await page.$$eval('.tv-rates tbody tr', rows =>
    rows.map(row => row.querySelector('td:last-child')?.textContent));
  assert.equal(videoPrices.length, 8);
  assert.ok(videoPrices.every(price => price?.endsWith(' / 条')));
  assert.deepEqual(videoPrices.slice(0, 2), ['$6.0264 / 条', '$0.6912 / 条']);
  assert.match(await page.$eval('.tv-rates tbody tr:nth-child(2) .tv-info', el => el.getAttribute('data-icon-tooltip') ?? ''), /720p · 5秒 · 有参考视频/);
  holdConfig = false;
  await page.evaluate(() => {
    const button = document.querySelector<HTMLButtonElement>('.tv-packs .tv-pay')!;
    button.click();
    button.click();
  });
  await page.waitForFunction(() => document.documentElement.dataset.opened);
  assert.equal(await page.evaluate(() => document.documentElement.dataset.opened),
    'https://open-design.ai/cloud/login?intentId=test-intent');
  assert.deepEqual(targets, ['/api-keys?workspaceId=A&billing=recharge&rechargeAmount=20']);
  balanceUsd = '30';
  const otherTab = await browser.newPage();
  await otherTab.bringToFront();
  await page.bringToFront();
  await page.waitForFunction(() => document.querySelector('.tv-wallet strong')?.textContent?.includes('$30'));
  workspace.activeWorkspaceId = 'B';
  await page.click('.tv-title .tv-refresh');
  await page.waitForSelector('.tv-packs .tv-pay:disabled');
  assert.match(await page.$eval('.tv-warning', el => el.textContent), /工作区已变更/);
  assert.equal(targets.length, 1);

  workspace.activeWorkspaceId = 'A';
  const web = await browser.newPage();
  web.setDefaultTimeout(8000);
  await web.setRequestInterception(true);
  let status: number | 'offline' | 'pending' = 0;
  const pending = Promise.withResolvers<void>();
  web.on('request', req => {
    if (new URL(req.url()).pathname === '/api/billing/recharge' && status) {
      if (status === 'offline') return void req.abort();
      if (status === 'pending') {
        void pending.promise.then(() => req.respond({ status: 429 }));
        return;
      }
      return void req.respond({ status });
    }
    if (req.url().startsWith(url) || req.url().startsWith('data:')) void req.continue();
    else void req.abort();
  });
  await web.goto(url + '/usage?lang=en');
  const refreshBalance = '[data-testid="usage-refresh-cloud-btn"]';
  await web.waitForSelector(refreshBalance, { visible: true });
  assert.equal(await web.$('[data-testid="project-tab-bar"] .tv-balance'), null);
  assert.equal(await web.$('[data-testid="usage-refresh-btn"]'), null);
  assert.ok(await web.$('.otv-usage-balance button[aria-label]'));
  await Promise.all([
    web.waitForResponse(response => response.url().includes('/account/status?refresh=true')),
    web.click(refreshBalance),
  ]);
  // The account overview stays on Cloud even when the API wallet refreshes.
  const sidebarBalance = '[data-testid="sidebar-user-btn"] [data-testid="account-usage"]';
  await web.waitForFunction(selector => document.querySelector(selector)?.textContent === 'Cloud Balance $90.00', {}, sidebarBalance);
  await web.click('[data-testid="sidebar-user-btn"]');
  await web.waitForFunction(() => document.querySelector('.otv-user-balances [data-testid="account-api-balance"]')?.textContent === '$30.00');
  assert.deepEqual(await web.$$eval('.otv-user-balances > *', rows => rows.map(row => row.textContent)),
    ['Cloud Balance', '$90.0000', 'API Balance', '$30.00']);
  await web.keyboard.press('Escape');
  await web.waitForSelector('.otv-user-popover', { hidden: true });
  for (const section of ['home', 'remake', 'projects', 'assets', 'mcp', 'plugins', 'featured', 'skills', 'academy', 'challenge', 'pricing']) {
    const link = '[data-testid="nav-' + section + '"]';
    await web.click(link);
    await web.waitForSelector(link + '[aria-current="page"]');
    assert.equal(await web.$eval('.otv-row1-right', el => el.textContent?.includes('$')), false, section);
    assert.equal(await web.$eval('[data-testid="project-tab-bar"]', el => el.hasAttribute('data-sidebar-only')), section !== 'home', section);
    assert.equal(await web.$eval(sidebarBalance, el => el.textContent), 'Cloud Balance $90.00', section);
  }
  await web.setViewport({ width: 680, height: 720 });
  assert.ok(await web.evaluate(() => document.querySelector('.otv-home-main')!.getBoundingClientRect().top >=
    document.querySelector('.otv-home-sidebar')!.getBoundingClientRect().bottom));
  await web.setViewport({ width: 1007, height: 706 });
  await web.goto(url + '/pricing?lang=en');
  // Signed-out pricing also enables these buttons. Wait for the reloaded wallet
  // before checking the signed-in popup flow, including the synchronous open.
  await web.waitForFunction(() => document.querySelector('.tv-wallet strong')?.textContent === 'API Wallet · $30.00');
  const pay = '.tv-packs .tv-pay:not(:disabled)';
  async function clickWithPopup(blocked: boolean, selector = pay) {
    await web.waitForSelector(pay);
    return web.evaluate((selector, blocked) => {
      const log = document.documentElement.dataset;
      delete log.popup;
      window.open = (href, target) => {
        log.popup = String(href) + target;
        if (blocked) return null;
        return {
          document: document.implementation.createHTMLDocument(),
          location: { href, replace(link: string) { log.popup = link; } },
          close() { log.popup = 'closed'; },
        } as unknown as Window;
      };
      document.querySelector<HTMLButtonElement>(selector)!.click();
      return log.popup;
    }, selector, blocked);
  }
  const inline = '.tv-packs article:first-child .tv-checkout-error';
  const textOf = (selector: string) => web.$eval(selector, el => el.textContent);
  assert.equal(await clickWithPopup(true), 'about:blank_blank');
  await web.waitForSelector(inline);
  assert.match(await textOf(inline), /Allow pop-ups/);
  assert.equal(await web.$('.otv-toast'), null);
  await web.click(inline + ' button');
  await web.waitForSelector(inline, { hidden: true });
  assert.equal(targets.length, 1);
  failIntent = true;
  assert.equal(await clickWithPopup(false), 'about:blank_blank');
  await web.waitForFunction(() => document.documentElement.dataset.popup === 'closed');
  assert.equal(targets.length, 2);
  await web.waitForSelector(inline);
  assert.match(await textOf(inline), /Top-up is temporarily unavailable/);
  assert.equal(await web.$('.otv-toast'), null);
  failIntent = false;
  assert.equal(await clickWithPopup(false), 'about:blank_blank');
  await web.waitForFunction(() => document.documentElement.dataset.popup ===
    'https://open-design.ai/cloud/login?intentId=test-intent');
  assert.equal(targets.length, 3);

  assert.equal(await web.$('.tv-checkout-error, .otv-toast'), null);
  for (const [code, message] of [[401, /session has expired/], [403, /workspace owner/], [409, /Workspace changed/]] as const) {
    status = code;
    await clickWithPopup(false);
    await web.waitForSelector('.tv-warning');
    assert.match(await textOf('.tv-warning'), message);
    assert.match(await textOf('.tv-wallet strong'), /—/);
    assert.equal(await textOf(sidebarBalance), 'Cloud Balance $90.00');
    assert.equal(await web.$('.tv-checkout-error, .otv-toast, .tv-pay:not(:disabled)'), null);
    await web.click('.tv-refresh');
    await web.waitForSelector(pay);
    assert.equal(await web.$('.tv-warning'), null);
  }
  status = 'pending';
  await clickWithPopup(false, '.tv-custom .tv-pay');
  await web.waitForSelector('.tv-custom .tv-pay[aria-busy=true]');
  assert.equal(await web.$('.tv-pay:enabled, .tv-packs [aria-busy=true]'), null);
  await web.waitForFunction(() => document.querySelector('#tv-amount')?.hasAttribute('readonly'));
  pending.resolve();
  await web.waitForSelector('.tv-custom .tv-checkout-error');
  assert.match(await textOf('.tv-custom .tv-checkout-error'), /Too many attempts/);
  assert.ok(await web.$eval('.tv-custom .tv-checkout-error', el => {
    const pay = el.closest('form')!.querySelector('.tv-pay')!.getBoundingClientRect();
    const notice = el.getBoundingClientRect();
    return notice.top >= pay.bottom && Math.abs(notice.right - pay.right) < 2;
  }));
  assert.equal(await web.$eval('#tv-amount', el => (el as HTMLInputElement).value), '10');
  await web.type('#tv-amount', '0');
  assert.equal(await web.$('.tv-checkout-error'), null);
  status = 'offline';
  await clickWithPopup(false);
  await web.waitForSelector(inline);
  assert.match(await textOf(inline), /connection/);
  assert.equal(await web.$('.otv-toast'), null);
  status = 0;

  const { project, canvas } = await handle.store.createProject({ name: 'Host pricing' });
  const canvasPath = `/projects/${project.id}/canvas/${canvas.id}`;
  await web.setViewport({ width: 1600, height: 900 });
  await web.goto(url + canvasPath);
  await web.locator('[data-testid="global-account-menu"] [data-testid="open-pricing-btn"]').click();
  await web.waitForSelector(pay);
  assert.equal(new URL(web.url()).pathname, '/pricing');
  assert.equal(targets.length, 3);

  await web.goto(url + canvasPath + '?hostChrome=1');
  await web.waitForSelector('[data-testid="canvas-sub-bar"]', { visible: true });
  assert.equal(await web.$('[data-testid="open-pricing-btn"]'), null);
  assert.equal(await web.$('.tv-balance'), null);
  assert.equal(new URL(web.url()).pathname, canvasPath);

  await page.bringToFront();
  await page.reload();
  await page.waitForSelector(pay);
  const packs = [20, 40, 100, 200, 400];
  assert.deepEqual(await page.$$eval('.tv-packs article h2', headings => headings.map(h => h.textContent)),
    packs.map(amount => '$' + amount));
  const submissions: unknown[] = [];
  page.on('request', req => {
    if (new URL(req.url()).pathname === '/api/billing/recharge') submissions.push(JSON.parse(req.postData()!));
  });
  async function checkSelection(selector: string, amount: number) {
    assert.equal(await page.$eval(selector, el => el.textContent?.trim()), 'Top up $' + amount.toLocaleString('en-US'));
    const before = targets.length;
    await page.evaluate(() => { delete document.documentElement.dataset.opened; });
    await page.click(selector);
    await page.waitForFunction(() => document.documentElement.dataset.opened ===
      'https://open-design.ai/cloud/login?intentId=test-intent');
    assert.deepEqual(submissions.splice(0), [{ workspaceId: 'A', amountUsd: amount }]);
    assert.deepEqual(targets.slice(before), ['/api-keys?workspaceId=A&billing=recharge&rechargeAmount=' + amount]);
  }
  async function enterAmount(value: string) {
    await page.$eval('#tv-amount', input => (input as HTMLInputElement).select());
    if (value) await page.type('#tv-amount', value);
    else await page.keyboard.press('Backspace');
  }
  const beforeInvalid = targets.length;
  for (const value of ['', '9', '-10', '10.5', '1e3', '1000x', '90071992547410']) {
    await enterAmount(value);
    assert.equal(await page.$eval('#tv-amount', input => input.getAttribute('aria-invalid')), 'true', value);
    assert.ok(await page.$('.tv-custom .tv-pay:disabled'), value);
    assert.equal(await page.$eval('.tv-custom .tv-pay', el => el.textContent?.trim()), 'Top up');
    assert.ok(await page.$('.tv-sales[data-large="false"]'), value);
    await page.keyboard.press('Enter');
    await page.$eval('form.tv-custom', form => (form as HTMLFormElement).requestSubmit());
  }
  const salesBackground = () => page.$eval('.tv-sales', el => getComputedStyle(el).backgroundColor);
  await enterAmount('999');
  const normal = await salesBackground();
  await enterAmount('1000');
  assert.ok(await page.$('.tv-sales[data-large="true"]'));
  assert.notEqual(await salesBackground(), normal);
  await enterAmount('999');
  assert.ok(await page.$('.tv-sales[data-large="false"]'));
  assert.equal(await salesBackground(), normal);
  assert.ok(await page.$('.tv-custom .tv-pay:not(:disabled)'));
  assert.deepEqual(submissions, []);
  assert.equal(targets.length, beforeInvalid);
  for (const amount of [10, 123, 999, 1000, 3000]) {
    await enterAmount(String(amount));
    await checkSelection('.tv-custom .tv-pay', amount);
  }
  // Keep the custom amount populated to catch a preset accidentally submitting it.
  for (const [index, amount] of packs.entries()) {
    await checkSelection(`.tv-packs article:nth-child(${index + 1}) .tv-pay`, amount);
  }
});
