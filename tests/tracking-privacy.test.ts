import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { createServer } from '../server/index.ts';
import { OpenTvTracker } from '../server/tracking.ts';
import { toTrackingWorkId } from '../shared/tracking-config.ts';
import { launchBrowser, resolveChromeBinary } from './helpers/browser.ts';
import { startMockCollector, waitForCondition } from './helpers/tracking-collector.ts';

async function fixture(t: TestContext) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'tracking-privacy-'));
  const configFilePath = path.join(dir, 'config.json');
  const consent = (telemetryEnabled: boolean) =>
    writeFile(configFilePath, JSON.stringify({ settings: { telemetryEnabled, diagnosticsEnabled: true } }));
  await consent(true);
  const collector = await startMockCollector();
  t.after(async () => {
    await collector.close();
    await rm(dir, { recursive: true, force: true });
  });
  const tracking = {
    configFilePath, spmA: 99, endpoint: collector.url, environment: 'test', forceAllowInTests: true,
  };
  return { dir, consent, collector, tracking };
}

for (const action of ['shutdown', 'flush', 'timer']) {
  test(`stdio discards pending events on disk opt-out before ${action}`, async t => {
    const { consent, collector, tracking } = await fixture(t);
    const tracker = new OpenTvTracker({
      ...tracking, sdkName: 'tracert-mcp-stdio', batchSize: 100, flushIntervalMs: action === 'timer' ? 100 : 60_000,
    });
    t.after(() => tracker.shutdown());
    tracker.capture('tool_call_finished', { action: 'before' });
    await consent(false);
    if (action === 'timer') await new Promise(resolve => setTimeout(resolve, 350));
    if (action === 'flush') await tracker.flush();
    if (action === 'shutdown') await tracker.shutdown();
    assert.equal(collector.events.length, 0);
    if (action !== 'shutdown') {
      await consent(true);
      tracker.capture('tool_call_finished', { action: 'after' });
      await tracker.shutdown();
      assert.deepEqual(collector.events.map(e => e.properties?.action), ['after']);
    }
  });
}

test('stdio drops the old queue even when usage is re-enabled before the next call', async t => {
  const { collector, tracking } = await fixture(t);
  const { ProviderService } = await import('../server/providers/store.ts');
  const settings = new ProviderService(tracking.configFilePath);
  const tracker = new OpenTvTracker({ ...tracking, sdkName: 'tracert-mcp-stdio', flushIntervalMs: 60_000 });
  tracker.capture('tool_call_finished', { action: 'before' });
  await settings.updateUserSettings({ telemetryEnabled: false, usageOnly: true });
  await settings.updateUserSettings({ telemetryEnabled: true, usageOnly: true });
  tracker.capture('tool_call_finished', { action: 'after' });
  await tracker.shutdown();
  assert.deepEqual(collector.events.map(e => e.properties?.action), ['after']);
});

test('Node capture strips project and location fields at the shared boundary', async t => {
  const { collector, tracking } = await fixture(t);
  const tracker = new OpenTvTracker(tracking);
  tracker.capture('work_created', {
    work_id: 'client-canary', projectName: 'ProjectCanary', project_id: 'client-canary',
    nested: [{ fileName: 'FileCanary.png', url: 'file:///Users/Canary', path: 'C:\\Canary' }],
    referrer: 'https://example.invalid/Canary', title: 'TitleCanary', lcp_url: '/assets/Canary',
  });
  await tracker.shutdown();
  assert.equal(collector.events.length, 1);
  assert.doesNotMatch(JSON.stringify(collector.batches), /canary/i);
  assert.equal(collector.events[0].properties?.work_id, toTrackingWorkId('client-canary'));
});

test('renderer redacts page snapshots and performance paths across history navigation', async t => {
  const executablePath = resolveChromeBinary();
  const webDistDir = path.resolve('web/dist');
  if (!executablePath || !existsSync(path.join(webDistDir, 'index.html'))) {
    return t.skip('Requires built web/dist and Chrome');
  }
  const { dir, collector, tracking } = await fixture(t);
  const handle = await createServer({
    projectsDir: path.join(dir, 'projects'), configPath: tracking.configFilePath,
    templatesPath: path.join(dir, 'templates.json'), webDistDir, enableWatcher: false, tracking,
  });
  try {
    const { url } = await handle.listen(0, '127.0.0.1');
    const browser = await launchBrowser(t, { executablePath, headless: true, args: ['--no-sandbox', '--disable-gpu'] });
    const page = await browser.newPage();
    const join = {
      install_id: 'aaaaaaaa-1111-4000-8000-aaaaaaaaaaaa', tracert_session_id: 'bbbbbbbb-1111-4000-8000-aaaaaaaaaaaa',
    };
    await page.evaluateOnNewDocument(ids => {
      Object.assign(window, { __OPENTV_DESKTOP__: { platform: 'linux', getTrackingContext: async () => ids } });
    }, join);
    await page.setRequestInterception(true);
    page.on('request', req => new URL(req.url()).hostname === '127.0.0.1' ? req.continue() : req.abort());
    const { project, canvas } = await handle.store.createProject({ id: 'client-canary', name: 'ProjectCanary' });
    await page.goto(`${url}/projects/${project.id}/canvas/${canvas.id}?fileName=FileCanary.png#FragmentCanary`, {
      referer: url + '/projects/ReferrerCanary', waitUntil: 'domcontentloaded',
    });
    await waitForCondition(() => collector.events.some(e => e.event === 'page_view'), 15_000);
    await page.evaluate(() => {
      document.title = 'TitleCanary';
      history.pushState({}, '', '/projects/OtherCanary/storyboard/CanvasCanary?project=QueryCanary');
      document.body.append(document.createElement('div'));
    });
    await waitForCondition(() => collector.events.some(e =>
      e.event === 'page_performance' && e.properties?.from_path), 15_000);
    await page.close();
    const views = collector.events.filter(e => e.event === 'page_view');
    assert.ok(collector.events.some(e => e.event === 'page_leave'));
    assert.ok(collector.events.some(e => e.event === 'page_engagement'));
    assert.doesNotMatch(JSON.stringify(collector.batches), /canary/i);
    for (const [view, id] of [['canvas', project.id], ['storyboard', 'OtherCanary']]) {
      const event = views.find(e => e.properties?.page === view);
      const route = `/projects/:id/${view}/:cid`;
      assert.equal(event?.properties?.work_id, toTrackingWorkId(id));
      assert.equal(event?.properties?.spm_b, route);
      assert.equal(event?.properties?.spm, '99.' + route);
      assert.partialDeepStrictEqual(event?.context, {
        page: { id: route, name: route, path: route, canonical_path: route, url: route }, custom: join,
      });
    }
    assert.ok(collector.events.some(e => e.properties?.from_path === '/projects/:id/canvas/:cid'));
  } finally {
    handle.server.closeAllConnections();
    await handle.close();
  }
});

test('stdio rechecks consent on SDK retry during shutdown', async t => {
  const { consent, tracking } = await fixture(t);
  let attempts = 0;
  const tracker = new OpenTvTracker({
    ...tracking, sdkName: 'tracert-mcp-stdio',
    fetch: async () => {
      attempts++;
      await consent(false);
      return new Response(null, { status: 503 });
    },
  });
  tracker.capture('tool_call_finished');
  await tracker.shutdown(2500);
  assert.equal(attempts, 1);
});

test('same-origin collector receives no private Referer and cannot replay pre-upgrade page URLs', async t => {
  const executablePath = resolveChromeBinary();
  const webDistDir = path.resolve('web/dist');
  if (!executablePath || !existsSync(path.join(webDistDir, 'index.html'))) return t.skip('Needs built web/dist and Chrome');
  const { dir, tracking } = await fixture(t);
  const handle = await createServer({
    projectsDir: path.join(dir, 'projects'), configPath: tracking.configFilePath,
    templatesPath: path.join(dir, 'templates.json'), webDistDir, enableWatcher: false,
    tracking: { ...tracking, endpoint: '/t/events' },
  });
  try {
    const { url } = await handle.listen(0, '127.0.0.1');
    const browser = await launchBrowser(t, { executablePath, headless: true, args: ['--no-sandbox', '--disable-gpu'] });
    const page = await browser.newPage();
    const bodies: string[] = [];
    const referers: string[] = [];
    await page.setRequestInterception(true);
    page.on('request', async req => {
      if (req.url() !== url + '/t/events') {
        return new URL(req.url()).hostname === '127.0.0.1' ? req.continue() : req.abort();
      }
      bodies.push(req.postData() ?? '');
      referers.push(req.headers().referer ?? '');
      // Leave a real wire envelope in sessionStorage for the next load.
      await req.respond({ status: 503 });
    });
    await page.goto(url + '/projects?fileName=HeaderCanary.png');
    await waitForCondition(() => bodies.some(body => body.includes('page_view')), 15_000);
    // Clone an actual SDK record under a fresh ID so pagehide cannot overwrite the old-format fixture.
    const cdp = await page.createCDPSession();
    const storageId = { securityOrigin: new URL(url).origin, isLocalStorage: false };
    const entries = async () => (await cdp.send('DOMStorage.getDOMStorageItems', { storageId })).entries;
    const saved = (await entries()).find(([key]) => key.startsWith('tracert:outbox:v1:'));
    assert.ok(saved);
    const record = JSON.parse(saved[1]);
    const id = randomUUID();
    const key = saved[0].replace(record.event.id, id);
    record.event.id = id;
    record.event.context.page.url = url + '/projects/LegacyCanary';
    record.attempts = record.nextAt = 0;
    await cdp.send('DOMStorage.setDOMStorageItem', { storageId, key, value: JSON.stringify(record) });
    await page.goto(url + '/plugins');
    await waitForCondition(() => bodies.some(body => body.includes('"/plugins"')), 15_000);
    assert.ok(!(await entries()).some(([stored]) => stored === key));
    assert.doesNotMatch(bodies.join(''), /LegacyCanary/);
    assert.doesNotMatch(referers.join(''), /HeaderCanary/);
    await page.close();
  } finally {
    handle.server.closeAllConnections();
    await handle.close();
  }
});
