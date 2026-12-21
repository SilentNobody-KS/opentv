import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import config from './fixtures/tv-membership.json' with { type: 'json' };
import { test, type TestContext } from 'node:test';
import { membershipAction, membershipContext, pricingAmount, pricingContext } from '../web/src/tracking/pricing.ts';
import { createServer } from '../server/index.ts';
import { launchBrowser, resolveChromeBinary } from './helpers/browser.ts';
import { startMockCollector, waitForCondition } from './helpers/tracking-collector.ts';

const CHROME_PATH = resolveChromeBinary();

test('keeps Pricing segments bounded and omits wallet identity and raw custom values', () => {
  const wallet = { firstTopUp: false, balanceCents: 3456, workspaceName: 'private', workspaceId: 'internal' };
  assert.deepEqual(pricingContext(true, wallet), { signed_in: true, recharge_kind: 'repeat', balance_band: '10_to_99' });
  assert.deepEqual(pricingContext(false), { signed_in: false, recharge_kind: 'unknown', balance_band: 'unknown' });
  assert.equal(pricingContext(true, { balanceCents: 0 }).recharge_kind, 'unknown');
  assert.deepEqual(pricingAmount('custom', 1000, 50000), { amount_kind: 'custom', amount_band: '1000_plus' });
  assert.deepEqual(pricingAmount('custom', Number.NaN), {});
  assert.deepEqual(pricingAmount('preset', 20, 1000), { amount_kind: 'preset', amount_usd: 20, estimated_bonus_cents: 1000 });
});

test('keeps membership intent bounded and separate from payment facts', () => {
  const context = membershipContext(true, { tier: 'pro', interval: 'month' }, 'year', 'example-launch');
  assert.deepEqual(membershipAction(context, { tier: 'ultra_200', action: 'upgrade' }), {
    signed_in: true, current_plan: 'pro', current_interval: 'month', billing_interval: 'year',
    target_plan: 'ultra_200', plan_action: 'upgrade', campaign_id: 'example-launch',
  });
  assert.equal(membershipAction(context, { tier: 'pro', action: 'switch_to_yearly' }).plan_action, 'switch_to_yearly');
  assert.deepEqual(membershipAction(context), { ...context, plan_action: 'manage' });
  assert.equal(membershipContext(false, undefined, 'year').current_plan, 'guest');
  assert.equal(membershipContext(true, undefined, 'year').current_plan, 'unknown');
  const invalid = membershipContext(true, { tier: 'private', interval: null }, 'year', 'private@example.com');
  assert.doesNotMatch(JSON.stringify(membershipAction(invalid, { tier: 'private', action: 'private' })), /private/);
});

async function pricingFixture(t: TestContext) {
  if (!CHROME_PATH) { t.skip('Requires local Chrome'); return; }
  const webDistDir = path.resolve(import.meta.dirname, '../web/dist');
  if (!existsSync(path.join(webDistDir, 'index.html'))) { t.skip('Requires npm run build'); return; }
  const root = await mkdtemp(path.join(os.tmpdir(), 'opentv-pricing-tracking-'));
  const collector = await startMockCollector();
  t.after(() => collector.close());
  const handle = await createServer({
    host: '127.0.0.1', port: 0, projectsDir: path.join(root, 'projects'), configPath: path.join(root, 'config.json'),
    templatesPath: path.join(root, 'templates.json'), webDistDir, enableWatcher: false, writeRuntimeState: false,
    tracking: { spmA: 99, endpoint: collector.url, environment: 'test', flushIntervalMs: 50, batchSize: 1, forceAllowInTests: true },
  });
  t.after(async () => {
    await handle.close();
    await rm(root, { recursive: true, force: true });
  });
  const { url } = await handle.listen(0, '127.0.0.1');
  const browser = await launchBrowser(t, { executablePath: CHROME_PATH, args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-gpu'] });
  const page = await browser.newPage();
  page.setDefaultTimeout(8000);
  await page.setRequestInterception(true);
  return { page, collector, url };
}

test('correlates Pricing actions with AMR dispatch without reporting payment or private data', async t => {
  const fixture = await pricingFixture(t);
  if (!fixture) return;
  const { page, collector, url } = fixture;
  let signedIn = true;
  let repeat = false;
  let rechargeStatus = 200;
  let balanceReads = 0;
  const loginIds: string[] = [];
  const pendingAccount = { signedIn: false, connectorInstalled: true, loginPending: true };
  const firstLogin = Promise.withResolvers<void>();
  page.on('request', req => {
    const target = new URL(req.url());
    const respond = (data: unknown) => req.respond({ contentType: 'application/json', body: JSON.stringify(data) });
    if (target.origin === new URL(collector.url).origin) return void req.continue();
    if (target.origin !== url && target.protocol !== 'data:') return void req.abort();
    if (target.pathname === '/api/account/status') return void respond({ account: signedIn
      ? { signedIn, workspaceId: 'private-id', accountScope: 'private-scope' }
      : loginIds.length >= 2 ? pendingAccount : { signedIn } });
    if (target.pathname === '/api/account/login') {
      loginIds.push(JSON.parse(req.postData()!).entryId);
      if (loginIds.length === 1) return void firstLogin.promise.then(() => req.respond({ status: 403 }));
      return void respond({ account: pendingAccount });
    }
    if (target.pathname === '/api/billing/balance') {
      balanceReads++;
      return void respond({
        workspaceId: 'private-id', workspaceName: 'private-name', balanceCents: 1200, canRecharge: true,
        ...(repeat ? { repeatCampaign: { startsAt: '2000-01-01T00:00:00Z', endsBefore: '2100-01-01T00:00:00Z' } }
          : { firstTopUp: true, firstRechargeMaxUsd: 3000 }),
      });
    }
    if (target.pathname === '/api/billing/recharge') {
      if (rechargeStatus === 200) return void respond({ intentId: 'private-intent' });
      return void req.respond({ status: rechargeStatus, contentType: 'application/json',
        body: JSON.stringify({ error: rechargeStatus === 409 ? 'workspace_changed' : 'private-failure', detail: 'private-data' }) });
    }
    if (target.pathname.startsWith('/api/pricing/')) return void req.respond({ status: 503 });
    void req.continue();
  });
  const events = (element: string) => collector.events.filter(e => e.properties?.area === 'pricing'
    && e.properties.element === element).map(e => e.properties!);
  const results = () => collector.events.filter(e => e.event === 'external_navigation_result').map(e => e.properties!);
  await page.goto(url + '/pricing?lang=en');
  await page.waitForSelector('.tv-title .tv-refresh');
  await page.waitForSelector('.tv-packs .tv-pay:not(:disabled)');
  await page.focus('.tv-packs .tv-info');
  await waitForCondition(() => events('model_info').length === 1);
  const videoTab = (await page.$$('.tv-categories [role="tab"]'))[1];
  await videoTab.click();
  await videoTab.click();
  await page.$eval('#tv-amount', input => (input as HTMLInputElement).select());
  await page.type('#tv-amount', '123');
  await page.evaluate(() => { window.open = () => null; });
  await page.keyboard.press('Enter');
  await waitForCondition(() => results().length === 1);
  assert.equal(results()[0].stage, 'popup');
  assert.equal(results()[0].request_sent, false);
  assert.equal(results()[0].entry_id, events('top_up')[0].entry_id);
  assert.equal(events('top_up')[0].amount_kind, 'custom');
  assert.equal(events('top_up')[0].recharge_kind, 'first');
  await page.evaluate(() => {
    window.open = () => ({
      close() {}, document: document.implementation.createHTMLDocument(),
      location: { href: 'about:blank', replace() {} },
    } as unknown as Window);
    const button = document.querySelector<HTMLButtonElement>('.tv-packs .tv-pay')!;
    button.click();
    button.click();
  });
  await waitForCondition(() => results().length === 2);
  assert.equal(results()[1].result, 'dispatched');
  assert.equal(results()[1].entry_id, events('top_up')[1].entry_id);
  assert.equal(events('top_up')[1].amount_kind, 'preset');
  assert.equal(events('top_up').length, 2);
  assert.deepEqual(events('custom_amount').map(e => e.amount_usd), [123]);
  assert.deepEqual(events('model_category').map(e => e.option_value), ['video']);
  assert.doesNotMatch(JSON.stringify([...results(), ...events('top_up')]), /private-|https?:|payment_success/);

  repeat = true;
  await page.click('.tv-refresh');
  await page.waitForSelector('.tv-tiers');
  const preset = '.tv-packs article:last-child .tv-pay';
  rechargeStatus = 409;
  const before = balanceReads;
  await page.click(preset);
  await waitForCondition(() => results().length === 3 && balanceReads > before && events('top_up').length === 3);
  assert.equal(events('top_up')[2].recharge_kind, 'repeat');
  assert.equal(events('top_up')[2].estimated_bonus_cents, 4000);
  assert.equal(results()[2].entry_id, events('top_up')[2].entry_id);
  assert.equal(results()[2].result, 'aborted');
  assert.equal(results()[2].stage, 'scope_changed');
  const cardError = '.tv-packs article:last-child [role="alert"]';
  await page.waitForSelector(cardError);
  assert.match(await page.$eval(cardError, el => el.textContent), /Workspace changed/);
  assert.equal(await page.$('.tv-warning, .otv-toast'), null);
  rechargeStatus = 503;
  await page.waitForSelector(preset + ':enabled');
  await page.click(preset);
  // The inline warning expires independently of the analytics batch.
  await page.waitForFunction(selector => document.querySelector(selector)?.textContent?.includes('Top-up is temporarily unavailable'), {}, cardError);
  assert.equal(await page.$('.tv-warning, .otv-toast'), null);
  await waitForCondition(() => results().length === 4 && events('top_up').length === 4);
  assert.equal(results()[3].result, 'failed');
  assert.equal(results()[3].stage, 'request');
  assert.equal(results()[3].entry_id, events('top_up')[3].entry_id);
  assert.doesNotMatch(JSON.stringify(results()), /private-|workspace_changed/);

  signedIn = false;
  await page.reload();
  await page.waitForSelector('.tv-packs .tv-pay:not(:disabled)');
  const logins = () => collector.events.filter(e => e.properties?.element === 'signin_click');
  const doubleClick = () => page.$eval('.tv-packs .tv-pay', button => {
    (button as HTMLButtonElement).click();
    (button as HTMLButtonElement).click();
  });
  await doubleClick();
  await waitForCondition(() => loginIds.length === 1 && logins().length === 1 && events('top_up').length === 5);
  assert.equal(events('top_up')[4].next_step, 'login');
  assert.equal(events('top_up')[4].entry_id, loginIds[0]);
  assert.equal(logins()[0].properties?.entry_id, loginIds[0]);
  firstLogin.resolve();
  await page.waitForSelector('.tv-packs article:first-child [role="alert"]');
  assert.equal(await page.$('.otv-toast, [data-testid="login-notice"]'), null);
  await doubleClick();
  await page.waitForSelector('[data-testid="login-notice"][data-state="pending"]');
  await doubleClick();
  await waitForCondition(() => logins().length === 2 && events('top_up').length === 6);
  assert.equal(await page.$('.tv-pay:enabled'), null);
  assert.equal(loginIds.length, 2);
  assert.notEqual(loginIds[0], loginIds[1]);
  assert.equal(events('top_up')[5].entry_id, loginIds[1]);
  assert.equal(logins()[1].properties?.entry_id, loginIds[1]);
  assert.equal(results().length, 4);
});

test('tracks the settled Pricing surface, campaign, switches and one attributed click per action', async t => {
  const fixture = await pricingFixture(t);
  if (!fixture) return;
  const { page, collector, url } = fixture;
  const ready = Promise.withResolvers<void>();
  let paid = false;
  page.on('request', req => {
    const target = new URL(req.url());
    if (target.origin === new URL(collector.url).origin) return void req.continue();
    if (target.origin !== url && target.protocol !== 'data:') return void req.abort();
    const respond = (data: unknown) => req.respond({ contentType: 'application/json', body: JSON.stringify(data) });
    const workspaceId = 'private-workspace';
    if (target.pathname === '/api/account/status') return void respond({
      account: { signedIn: true, workspaceId, activeWorkspace: { workspaceId }, accountScope: 'private-scope' },
    });
    if (target.pathname === '/api/billing/balance') return void respond({
      workspaceId, balanceCents: 0, canRecharge: false, firstTopUp: false,
    });
    if (target.pathname === '/api/billing/membership') return void ready.promise.then(() => respond({
      workspaceId, config: { ...config, campaign: { ...config.campaign,
        startsAt: new Date(Date.now() - 60000).toISOString(), endsBefore: new Date(Date.now() + 600000).toISOString(),
      } },
      current: paid ? { tier: 'pro', interval: 'month' } : { tier: 'free', interval: null },
      grants: [], quotes: [], discounts: [],
      offers: ['month', 'year'].map(interval => ({
        tier: 'max', interval, action: paid ? 'upgrade' : 'purchase', dueUsd: 100, renewalUsd: 100, mediaUsd: 300,
      })),
    }));
    if (target.pathname.startsWith('/api/pricing/')) return void req.respond({ status: 503 });
    void req.continue();
  });
  const rows = (element: string) => collector.events.filter(e => e.properties?.element === element).map(e => e.properties!);
  const clickLink = (selector: string) => page.$eval(selector, el => {
    const link = el as HTMLAnchorElement;
    link.addEventListener('click', e => e.preventDefault(), { once: true });
    link.click();
    return link.href;
  });
  await page.goto(url + '/pricing', { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.tv-warning');
  ready.resolve();
  await page.waitForSelector('.tm-banner');
  await page.click('.tm-period [role="tab"]:first-of-type');
  await page.click('.tm-period [role="tab"]:first-of-type');
  const link = new URL(await clickLink('.tm-grid article > a'));
  await waitForCondition(() => rows('membership_campaign').length === 1 && rows('subscribe').length === 1);
  assert.equal(rows('membership').length, 1);
  assert.equal(rows('membership_campaign')[0].campaign_id, config.campaign.id);
  for (const name of ['wallet', 'recharge_blocked', 'promo_banner', 'switch_tab', 'open_upgrade']) {
    assert.equal(rows(name).length, 0, name);
  }
  assert.deepEqual(rows('switch_period').map(p => p.option_value), ['month']);
  const click = rows('subscribe')[0];
  assert.equal(click.current_plan, 'free');
  assert.equal(click.target_plan, 'max');
  assert.equal(click.billing_interval, 'month');
  assert.equal(click.plan_action, 'purchase');
  assert.ok(click.entry_id);
  assert.equal(click.entry_id, link.searchParams.get('od_entry_id'));
  assert.equal(click.campaign_id, link.searchParams.get('utm_campaign'));
  assert.equal(link.searchParams.get('od_placement_id'), 'tv_membership_subscribe');
  await page.click('.tm-switch [role="tab"]:last-of-type');
  await page.waitForSelector('.tv-warning');
  await waitForCondition(() => rows('recharge_blocked').length === 1);
  assert.equal(rows('wallet').length, 1);
  assert.equal(rows('promo_banner').length, 1);
  await page.click('.tm-switch [role="tab"]:first-of-type');
  await page.waitForSelector('.tm-grid article > a');
  await waitForCondition(() => rows('membership_campaign').length === 2);
  paid = true;
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.tv-membership > a');
  const manage = new URL(await clickLink('.tv-membership > a'));
  await waitForCondition(() => rows('manage_subscription').length === 1);
  assert.equal(rows('manage_subscription')[0].entry_id, manage.searchParams.get('od_entry_id'));
  assert.equal(rows('manage_subscription')[0].plan_action, 'manage');
  assert.equal(rows('manage_subscription')[0].current_plan, 'pro');
  assert.equal(rows('subscribe').length, 1);
  assert.deepEqual(rows('switch_tab').map(p => p.option_value), ['wallet', 'plans']);
  assert.doesNotMatch(JSON.stringify([...rows('subscribe'), ...rows('membership')]), /private-/);
});
