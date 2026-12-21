import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createServer } from '../server/index.ts';
import { parseTrackingUuid } from '../shared/tracking-config.ts';
import { launchBrowser, resolveChromeBinary } from './helpers/browser.ts';
import { startMockCollector, waitForCondition } from './helpers/tracking-collector.ts';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WEB_DIST_DIR = path.join(ROOT_DIR, 'web', 'dist');

describe('HomeSeedanceBanner browser tracking E2E', () => {
  it('aligns view, motion toggle, launch click, and work_created on one entry_id and strips attribution on opt-out', async (t) => {
    const chromePath = resolveChromeBinary();
    if (!existsSync(path.join(WEB_DIST_DIR, 'index.html')) || !chromePath) {
      t.skip('Requires built web/dist and local Chrome binary');
      return;
    }

    const collector = await startMockCollector();
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'opentv-sd26-browser-'));
    const projectsDir = path.join(tmpDir, 'projects');
    const configPath = path.join(tmpDir, 'config.json');
    const templatesPath = path.join(tmpDir, 'templates.json');

    const handle = await createServer({
      port: 0,
      host: '127.0.0.1',
      projectsDir,
      configPath,
      templatesPath,
      webDistDir: WEB_DIST_DIR,
      enableWatcher: false,
      writeRuntimeState: false,
      tracking: {
        spmA: 99,
        endpoint: collector.url,
        environment: 'test',
        flushIntervalMs: 50,
        batchSize: 1,
        forceAllowInTests: true,
        configDir: tmpDir,
        configFilePath: configPath,
      },
    });

    t.mock.method(handle.providers, 'getAccountStatus', async () => ({ signedIn: false, mode: 'byok' }));
    t.mock.method(handle.providers, 'listProviders', async () => []);
    t.mock.method(handle.providers, 'listModelsWithWarnings', async () => ({ models: [], warnings: [] }));

    let browser: Awaited<ReturnType<typeof launchBrowser>> | null = null;
    let page: Awaited<ReturnType<Awaited<ReturnType<typeof launchBrowser>>['newPage']>> | null = null;
    try {
      const { url } = await handle.listen(0, '127.0.0.1');
      browser = await launchBrowser(t, {
        executablePath: chromePath,
        headless: true,
        args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-gpu'],
      });
      page = await browser.newPage();
      await page.setViewport({ width: 1440, height: 900 });
      await page.emulateMediaFeatures([{ name: 'prefers-reduced-motion', value: 'no-preference' }]);

      const pageErrors: string[] = [];
      page.on('pageerror', (err) => {
        pageErrors.push(err instanceof Error ? err.message : String(err));
      });

      const projectCreateBodies: Record<string, unknown>[] = [];
      await page.setRequestInterception(true);
      page.on('request', async (request) => {
        const asset = new URL(request.url()).pathname;
        if (request.method() === 'POST' && asset === '/api/projects') {
          try {
            projectCreateBodies.push(JSON.parse(request.postData() || '{}') as Record<string, unknown>);
          } catch {
            projectCreateBodies.push({});
          }
        }
        await request.continue();
      });

      // 1. Opt-in flow: banner exposure -> preview toggle -> banner CTA launch -> work_created joined on one entry_id
      await page.goto(`${url}/`, { waitUntil: 'domcontentloaded', timeout: 20_000 });
      await page.waitForSelector('[data-testid="home-seedance-banner"]', { timeout: 10_000 });
      await page.$eval('[data-testid="home-seedance-banner"]', (el) => {
        el.scrollIntoView({ block: 'center' });
      });

      await waitForCondition(
        () =>
          collector.events.some(
            (e) =>
              e.event === 'element_viewed' &&
              e.properties?.area === 'home_banner' &&
              e.properties?.element === 'seedance_banner' &&
              e.properties?.option_value === 'seedance_26_launch',
          ),
        10_000,
      );
      const bannerView = collector.events.find(
        (e) =>
          e.event === 'element_viewed' &&
          e.properties?.area === 'home_banner' &&
          e.properties?.element === 'seedance_banner',
      );
      const bannerEntryId = bannerView?.properties?.entry_id;
      assert.equal(typeof bannerEntryId, 'string');
      assert.ok(parseTrackingUuid(String(bannerEntryId)), `Expected UUID entry_id, got ${String(bannerEntryId)}`);

      await page.click('[data-testid="home-seedance-banner-motion-toggle"]');
      await page.click('[data-testid="home-seedance-banner-motion-toggle"]');
      await waitForCondition(
        () =>
          collector.events.filter(
            (e) =>
              e.event === 'element_clicked' &&
              e.properties?.area === 'home_banner' &&
              e.properties?.element === 'toggle_seedance_preview',
          ).length >= 2,
        10_000,
      );
      const motionToggles = collector.events.filter(
        (e) =>
          e.event === 'element_clicked' &&
          e.properties?.area === 'home_banner' &&
          e.properties?.element === 'toggle_seedance_preview',
      );
      assert.deepEqual(
        motionToggles.map((e) => e.properties?.option_value),
        ['pause', 'play'],
      );
      assert.equal(motionToggles[0]?.properties?.ui_tier, 'utility');

      await page.click('[data-testid="home-seedance-banner-cta"]');
      await page.waitForFunction(() => window.location.pathname.startsWith('/projects/'), { timeout: 10_000 });
      await handle.tracker.flush(3000);
      await waitForCondition(
        () =>
          collector.events.some(
            (e) =>
              e.event === 'element_clicked' &&
              e.properties?.area === 'home_banner' &&
              e.properties?.element === 'launch_seedance_banner',
          ) &&
          collector.events.some(
            (e) => e.event === 'work_created' && e.properties?.source === 'seedance_banner',
          ),
        10_000,
      );

      const bannerClick = collector.events.find(
        (e) =>
          e.event === 'element_clicked' &&
          e.properties?.area === 'home_banner' &&
          e.properties?.element === 'launch_seedance_banner',
      );
      const bannerWork = collector.events.find(
        (e) => e.event === 'work_created' && e.properties?.source === 'seedance_banner',
      );
      assert.equal(bannerClick?.properties?.option_value, 'seedance_26_launch');
      assert.equal(bannerClick?.properties?.nav_target, 'canvas');
      assert.equal(bannerClick?.properties?.entry_id, bannerEntryId);
      assert.equal(bannerWork?.properties?.entry_id, bannerEntryId);
      assert.equal(bannerWork?.properties?.template_id, undefined);
      assert.equal(projectCreateBodies.at(-1)?.source, 'seedance_banner');
      assert.equal(projectCreateBodies.at(-1)?.entryId, bannerEntryId);

      // 2. Opt-out flow: toggle telemetry off -> banner omits source & entryId from POST /api/projects and sends 0 events
      await page.goto(`${url}/settings/privacy`, { waitUntil: 'domcontentloaded', timeout: 20_000 });
      const usageSwitch = '[data-testid="telemetry-toggle"]';
      await page.waitForSelector(usageSwitch, { timeout: 10_000 });
      await page.click(usageSwitch);
      await waitForCondition(() => !handle.tracker.isActive(), 5_000);

      collector.reset();
      projectCreateBodies.length = 0;

      await page.goto(`${url}/`, { waitUntil: 'domcontentloaded', timeout: 20_000 });
      await page.waitForSelector('[data-testid="home-seedance-banner-cta"]', { timeout: 10_000 });
      await page.$eval('[data-testid="home-seedance-banner"]', (el) => {
        el.scrollIntoView({ block: 'center' });
      });
      await page.click('[data-testid="home-seedance-banner-motion-toggle"]');
      await page.click('[data-testid="home-seedance-banner-cta"]');
      await page.waitForFunction(() => window.location.pathname.startsWith('/projects/'), { timeout: 10_000 });
      // Trigger browser pagehide/unload flush alongside server flush before asserting zero events.
      await page.goto('about:blank', { waitUntil: 'domcontentloaded', timeout: 10_000 });
      await handle.tracker.flush(3000);
      await new Promise((resolve) => setTimeout(resolve, 400));

      assert.equal(projectCreateBodies.length, 1);
      assert.equal(projectCreateBodies[0]?.source, undefined);
      assert.equal(projectCreateBodies[0]?.entryId, undefined);
      assert.equal(projectCreateBodies[0]?.draftId, undefined);
      assert.equal(collector.events.length, 0);
      assert.deepEqual(pageErrors, []);
    } finally {
      await page?.close().catch(() => undefined);
      await browser?.close().catch(() => undefined);
      if ('closeAllConnections' in handle.server) {
        handle.server.closeAllConnections();
      }
      await handle.close();
      await collector.close();
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});
