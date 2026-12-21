import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createServer } from '../server/index.ts';
import {
  hashMachineIdToUuid,
  parseMacOsPlatformUuid,
  parseWindowsMachineGuid,
  readOsMachineIdRaw,
  resolveMachineDeviceId,
} from '../server/machine-id.ts';
import {
  OpenTvTracker,
  readTrackingIdentitySync,
  saveInstallationAttribution,
} from '../server/tracking.ts';
import {
  isAutomatedTestRuntime,
  isAutomatedUserAgent,
  isLocalDevPortHost,
  parseBrowserTrackingRuntimeConfig,
} from '../shared/tracking-config.ts';
import { launchBrowser, resolveChromeBinary } from './helpers/browser.ts';
import { startMockCollector, waitForCondition } from './helpers/tracking-collector.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const WEB_DIST_DIR = path.join(REPO_ROOT, 'web', 'dist');
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

describe('OS Machine ID Hashing & Automated/Dev Traffic Guards', () => {
  it('derives deterministic one-way RFC-4122 UUIDs from OS machine IDs and rejects placeholders', () => {
    const rawMac = '41D82EBE-7B1E-581E-9585-748E4D90FF8C';
    const hashedA = hashMachineIdToUuid(rawMac);
    const hashedB = hashMachineIdToUuid(`  ${rawMac.toLowerCase()} \n`);
    assert.ok(hashedA && UUID_RE.test(hashedA), `Expected RFC-4122 v5 UUID, got ${String(hashedA)}`);
    assert.equal(hashedA, hashedB, 'Hashing must be deterministic across casing and whitespace');
    assert.notEqual(hashedA, rawMac.toLowerCase(), 'Hashed UUID must not equal raw OS machine ID');
    assert.ok(!hashedA.includes('41d82ebe'), 'Hashed UUID must not leak raw machine ID fragments');

    const hashedOther = hashMachineIdToUuid('99A12BC3-1111-2222-3333-444455556666');
    assert.ok(hashedOther && hashedOther !== hashedA);

    for (const invalid of [
      '',
      '   ',
      'short',
      '00000000-0000-0000-0000-000000000000',
      'ffffffff-ffff-ffff-ffff-ffffffffffff',
      '00000000000000000000000000000000',
      'unknown',
      'NONE',
      'uninitialized',
      'not-specified',
      'To-Be-Filled-By-O.E.M.',
    ]) {
      assert.equal(hashMachineIdToUuid(invalid), null, `Expected placeholder "${invalid}" to be rejected`);
    }

    const sampleIoreg = `
      +-o Root  <class IORegistryEntry, id 0x100000100>
        {
          "IOPlatformSerialNumber" = "C02TEST0001"
          "IOPlatformUUID" = "41D82EBE-7B1E-581E-9585-748E4D90FF8C"
        }
    `;
    assert.equal(parseMacOsPlatformUuid(sampleIoreg), rawMac);

    const sampleReg = `
HKEY_LOCAL_MACHINE\\SOFTWARE\\Microsoft\\Cryptography
    MachineGuid    REG_SZ    a1b2c3d4-e5f6-4789-abcd-0123456789ef
`;
    assert.equal(parseWindowsMachineGuid(sampleReg), 'a1b2c3d4-e5f6-4789-abcd-0123456789ef');

    assert.equal(
      resolveMachineDeviceId({ readRaw: () => rawMac }),
      hashedA,
    );
    assert.equal(
      resolveMachineDeviceId({ readRaw: () => '00000000-0000-0000-0000-000000000000' }),
      null,
    );
    assert.equal(
      resolveMachineDeviceId({
        readRaw: () => {
          throw new Error('EACCES');
        },
      }),
      null,
    );
  });

  it('skips systemd uninitialized /etc/machine-id and falls through to valid POSIX machine-id candidates', async (t) => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'opentv-posix-mid-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const uninitPath = path.join(dir, 'machine-id-uninit');
    const validPath = path.join(dir, 'dbus-machine-id');
    await writeFile(uninitPath, 'uninitialized\n', 'utf8');
    await writeFile(validPath, '9f8e7d6c5b4a32109f8e7d6c5b4a3210\n', 'utf8');
    assert.equal(
      readOsMachineIdRaw({ platform: 'linux', posixPaths: [uninitPath, validPath] }),
      '9f8e7d6c5b4a32109f8e7d6c5b4a3210',
    );
    assert.equal(
      readOsMachineIdRaw({ platform: 'linux', posixPaths: [uninitPath] }),
      null,
    );
  });

  it('detects automated runtimes, headless user agents, and local dev ports without false positives', () => {
    assert.equal(isAutomatedTestRuntime({ OPENTV_TEST_MODE: '1' }), true);
    assert.equal(isAutomatedTestRuntime({ PLAYWRIGHT_TEST: '1' }), true);
    assert.equal(isAutomatedTestRuntime({ PLAYWRIGHT_WORKER_INDEX: '0' }), true);
    assert.equal(isAutomatedTestRuntime({ PW_TEST_SOURCE_TRANSFORM: '1' }), true);
    assert.equal(isAutomatedTestRuntime({}), false);

    for (const ua of [
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/159.0.0.0 Safari/537.36',
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/156.0.0.0 Safari/537.36 Edg/156.0.0.0',
      'Playwright/1.50.0',
      'Puppeteer/24.0',
      'Mozilla/5.0 PhantomJS/2.1.1',
      'Selenium/4.0',
      'Cypress/13.0',
    ]) {
      assert.equal(isAutomatedUserAgent(ua), true, `Expected automated UA to match: ${ua}`);
    }

    for (const ua of [
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/152.0.0.0 Safari/537.36',
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) OpenTV/0.1.3 Chrome/150.0.7871.250 Electron/43.9.2 Safari/537.36',
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:136.0) Gecko/20100101 Firefox/136.0',
      '',
      null,
    ]) {
      assert.equal(isAutomatedUserAgent(ua), false, `Expected normal UA not to match: ${String(ua)}`);
    }

    for (const devHost of [
      '127.0.0.1:5173',
      '127.0.0.1:5176',
      'localhost:5199',
      'http://127.0.0.1:5175/projects',
      'http://[::1]:4173/',
    ]) {
      assert.equal(isLocalDevPortHost(devHost), true, `Expected local dev port to match: ${devHost}`);
    }

    for (const normalHost of [
      '127.0.0.1:41730',
      'http://127.0.0.1:41730/',
      '127.0.0.1:49627',
      'https://opendesign.tv:5173',
      '192.168.1.10:5173',
      'localhost',
      '',
    ]) {
      assert.equal(isLocalDevPortHost(normalHost), false, `Expected non-dev host not to match: ${normalHost}`);
    }

    const parsed = parseBrowserTrackingRuntimeConfig({
      enabled: true,
      locked: false,
      reason: null,
      tracert: { spmA: 9, endpoint: 'https://tracert-analytics.com/t/events', environment: 'prod', appVersion: '0.1.3' },
      deviceId: 'a1b2c3d4-e5f6-5789-abcd-0123456789ef',
    });
    assert.equal(parsed?.deviceId, 'a1b2c3d4-e5f6-5789-abcd-0123456789ef');

    const invalidDevice = parseBrowserTrackingRuntimeConfig({
      enabled: true,
      locked: false,
      reason: null,
      tracert: { spmA: 9, endpoint: 'https://tracert-analytics.com/t/events', environment: 'prod', appVersion: '0.1.3' },
      deviceId: 'not-a-valid-uuid',
    });
    assert.equal(invalidDevice?.deviceId, undefined);
  });

  it('unifies identity across configDirs via hashed OS machine ID while staying strictly fail-closed when disabled', async (t) => {
    const collector = await startMockCollector();
    const dirA = await mkdtemp(path.join(os.tmpdir(), 'opentv-mid-a-'));
    const dirB = await mkdtemp(path.join(os.tmpdir(), 'opentv-mid-b-'));
    const dirLegacy = await mkdtemp(path.join(os.tmpdir(), 'opentv-mid-legacy-'));
    const dirDisabled = await mkdtemp(path.join(os.tmpdir(), 'opentv-mid-off-'));
    t.after(async () => {
      await collector.close();
      await Promise.all([dirA, dirB, dirLegacy, dirDisabled].map((d) => rm(d, { recursive: true, force: true })));
    });

    const rawMachineId = 'MOCK-OS-HW-UUID-99887766';
    const expectedDeviceId = hashMachineIdToUuid(rawMachineId)!;

    // 1. Disabled / opt-out / OPENTV_TEST_MODE trackers must NEVER probe OS machine ID or write disk.
    let disabledProbeCalls = 0;
    const countProbe = () => {
      disabledProbeCalls += 1;
      return rawMachineId;
    };
    const disabledTrackers = [
      new OpenTvTracker({ configDir: dirDisabled, env: { OPENTV_TELEMETRY: '0' }, execArgv: [], readMachineId: countProbe }),
      new OpenTvTracker({ configDir: dirDisabled, env: { OPENTV_TEST_MODE: '1' }, execArgv: [], readMachineId: countProbe }),
      new OpenTvTracker({ configDir: dirDisabled, env: { OPENTV_DEV_MODE: '1' }, execArgv: [], readMachineId: countProbe }),
      new OpenTvTracker({
        configDir: dirDisabled,
        env: {},
        execArgv: [],
        initialTelemetryEnabled: false,
        forceAllowInTests: true,
        readMachineId: countProbe,
      }),
    ];
    for (const tracker of disabledTrackers) {
      assert.equal(tracker.getDeviceIdReadOnly(), null);
      assert.equal(tracker.getBrowserRuntimeConfig({ includeDeviceId: true }).deviceId, undefined);
      tracker.trackWorkCreated({ source: 'blank' });
      await tracker.shutdown();
    }
    assert.equal(disabledProbeCalls, 0, 'Disabled trackers must never probe OS machine ID');
    assert.equal(existsSync(path.join(dirDisabled, 'tracking-identity.json')), false);

    // 2. Two independent configDirs on the same machine converge on the exact same hashed deviceId.
    const trackerA = new OpenTvTracker({
      configDir: dirA,
      spmA: 9,
      endpoint: collector.url,
      environment: 'test',
      env: {},
      execArgv: [],
      flushIntervalMs: 30,
      batchSize: 1,
      forceAllowInTests: true,
      readMachineId: () => rawMachineId,
    });
    const trackerB = new OpenTvTracker({
      configDir: dirB,
      spmA: 9,
      endpoint: collector.url,
      environment: 'test',
      env: {},
      execArgv: [],
      flushIntervalMs: 30,
      batchSize: 1,
      forceAllowInTests: true,
      readMachineId: () => rawMachineId,
    });

    // Read-only runtime config exposes hashed deviceId without writing tracking-identity.json.
    const cfgA = trackerA.getBrowserRuntimeConfig({ includeDeviceId: true });
    assert.equal(cfgA.deviceId, expectedDeviceId);
    assert.equal(existsSync(path.join(dirA, 'tracking-identity.json')), false);
    assert.equal(trackerA.getBrowserRuntimeConfig({ includeDeviceId: false }).deviceId, undefined);

    trackerA.trackWorkCreated({ source: 'blank' });
    trackerB.trackWorkCreated({ source: 'template' });
    await Promise.all([trackerA.flush(3000), trackerB.flush(3000)]);
    await waitForCondition(() => collector.events.length >= 2);
    await Promise.all([trackerA.shutdown(), trackerB.shutdown()]);

    assert.equal(trackerA.getDeviceId(), expectedDeviceId);
    assert.equal(trackerB.getDeviceId(), expectedDeviceId);
    assert.notEqual(trackerA.getInstallationId(), trackerB.getInstallationId());
    for (const evt of collector.events) {
      assert.equal(evt.identity?.anonymous_id, expectedDeviceId);
      assert.equal(evt.identity?.device_id, expectedDeviceId);
    }
    assert.ok(!JSON.stringify(collector.events).includes(rawMachineId), 'Raw OS machine ID must never appear in telemetry');
    assert.equal(readTrackingIdentitySync(dirA)?.installation_id, trackerA.getInstallationId());

    // 3. Existing legacy tracking-identity.json keeps per-profile installation_id & first-touch UTM
    //    while unifying emitted device identity onto the hashed OS machine ID.
    await writeFile(
      path.join(dirLegacy, 'tracking-identity.json'),
      JSON.stringify({
        installation_id: '11111111-2222-4333-8444-555555555555',
        utm_source: 'github',
        created_at: '2026-12-01T00:00:00.000Z',
      }),
    );
    const legacyTracker = new OpenTvTracker({
      configDir: dirLegacy,
      spmA: 9,
      endpoint: collector.url,
      environment: 'test',
      env: {},
      execArgv: [],
      flushIntervalMs: 30,
      batchSize: 1,
      forceAllowInTests: true,
      readMachineId: () => rawMachineId,
    });
    assert.equal(legacyTracker.getInstallationId(), '11111111-2222-4333-8444-555555555555');
    assert.equal(legacyTracker.getDeviceId(), expectedDeviceId);
    assert.equal(legacyTracker.getInstallUtmReadOnly()?.utm_source, 'github');
    const beforeLegacy = collector.events.length;
    legacyTracker.trackWorkCreated({ source: 'blank' });
    await legacyTracker.flush(3000);
    await waitForCondition(() => collector.events.length > beforeLegacy);
    assert.equal(collector.events.at(-1)?.identity?.anonymous_id, expectedDeviceId);
    assert.equal(collector.events.at(-1)?.identity?.device_id, expectedDeviceId);
    await legacyTracker.shutdown();

    // 4. Fallback to persisted random installation_id when OS machine ID probe returns null.
    const dirFallback = await mkdtemp(path.join(os.tmpdir(), 'opentv-mid-fb-'));
    t.after(() => rm(dirFallback, { recursive: true, force: true }));
    const saved = saveInstallationAttribution(
      dirFallback,
      { utm_source: 'discord' },
      { env: { OPENTV_TRACERT_ENV: 'test' }, execArgv: [], forceAllowInTests: true },
    );
    assert.ok(saved && saved.installation_id.length === 36);
    assert.equal(saved.utm_source, 'discord');
    const fallbackTracker = new OpenTvTracker({
      configDir: dirFallback,
      spmA: 9,
      endpoint: collector.url,
      environment: 'test',
      env: {},
      execArgv: [],
      forceAllowInTests: true,
      readMachineId: () => null,
    });
    assert.equal(fallbackTracker.getDeviceId(), saved.installation_id);
    assert.equal(fallbackTracker.getDeviceIdReadOnly(), saved.installation_id);
    await fallbackTracker.shutdown();
  });

  it('blocks headless UA and local dev ports on prod HTTP routes and isolates deviceId in hosted/public mode', async (t) => {
    const collector = await startMockCollector();
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'opentv-prod-guard-'));
    const rawMachineId = 'PROD-GUARD-MACHINE-UUID-00112233';
    const expectedDeviceId = hashMachineIdToUuid(rawMachineId)!;

    const handle = await createServer({
      port: 0,
      host: '127.0.0.1',
      projectsDir: path.join(tmpRoot, 'projects'),
      configPath: path.join(tmpRoot, 'config.json'),
      templatesPath: path.join(tmpRoot, 'templates.json'),
      enableWatcher: false,
      tracking: {
        spmA: 9,
        endpoint: collector.url,
        environment: 'prod',
        env: {},
        execArgv: [],
        argv: [],
        flushIntervalMs: 30,
        batchSize: 1,
        readMachineId: () => rawMachineId,
      },
    });
    const hostedHandle = await createServer({
      port: 0,
      host: '127.0.0.1',
      projectsDir: path.join(tmpRoot, 'hosted-projects'),
      configPath: path.join(tmpRoot, 'hosted-config.json'),
      templatesPath: path.join(tmpRoot, 'hosted-templates.json'),
      canAccessProject: () => true,
      enableWatcher: false,
      tracking: {
        spmA: 9,
        endpoint: collector.url,
        environment: 'prod',
        env: {},
        execArgv: [],
        argv: [],
        readMachineId: () => rawMachineId,
      },
    });

    t.after(async () => {
      await Promise.all([handle.close(), hostedHandle.close(), collector.close()]);
      await rm(tmpRoot, { recursive: true, force: true });
    });

    const { url } = await handle.listen(0, '127.0.0.1');
    const { url: hostedUrl } = await hostedHandle.listen(0, '127.0.0.1');

    // HeadlessChrome UA in prod -> /api/tracking/config returns disabled & work_created is dropped.
    const headlessCfgRes = await fetch(`${url}/api/tracking/config`, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/159.0.0.0 Safari/537.36',
      },
    });
    const headlessCfg = (await headlessCfgRes.json()) as Record<string, unknown>;
    assert.equal(headlessCfg.enabled, false);
    assert.equal(headlessCfg.reason, 'dev_mode');
    assert.equal(headlessCfg.deviceId, undefined);

    // Local Vite dev port Referer or X-OpenTV-Dev-Origin (through Vite proxy) in prod -> disabled.
    const viteCfgRes = await fetch(`${url}/api/tracking/config`, {
      headers: { Referer: 'http://127.0.0.1:5175/' },
    });
    const viteCfg = (await viteCfgRes.json()) as Record<string, unknown>;
    assert.equal(viteCfg.enabled, false);
    assert.equal(viteCfg.reason, 'dev_mode');

    const viteProxyCfgRes = await fetch(`${url}/api/tracking/config`, {
      headers: { 'X-OpenTV-Dev-Origin': 'http://127.0.0.1:5173' },
    });
    const viteProxyCfg = (await viteProxyCfgRes.json()) as Record<string, unknown>;
    assert.equal(viteProxyCfg.enabled, false);
    assert.equal(viteProxyCfg.reason, 'dev_mode');

    // DNT / Sec-GPC / X-OpenTV-DNT on /api/tracking/config omits deviceId & installUtm without probing.
    const dntCfgRes = await fetch(`${url}/api/tracking/config`, {
      headers: {
        DNT: '1',
        'User-Agent': 'Mozilla/5.0 Chrome/152.0.0.0 Safari/537.36',
      },
    });
    const dntCfg = (await dntCfgRes.json()) as Record<string, unknown>;
    assert.equal(dntCfg.deviceId, undefined);
    assert.equal(dntCfg.installUtm, undefined);

    // Local reverse proxy (X-Forwarded-For) must NEVER receive host machine deviceId.
    const forwardedCfgRes = await fetch(`${url}/api/tracking/config`, {
      headers: {
        'X-Forwarded-For': '203.0.113.10',
        'User-Agent': 'Mozilla/5.0 Chrome/152.0.0.0 Safari/537.36',
      },
    });
    const forwardedCfg = (await forwardedCfgRes.json()) as Record<string, unknown>;
    assert.equal(forwardedCfg.enabled, true);
    assert.equal(forwardedCfg.deviceId, undefined);

    // Headless Chrome POST /api/projects succeeds functionally but emits 0 prod telemetry events.
    const headlessProjectRes = await fetch(`${url}/api/projects`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': 'Mozilla/5.0 HeadlessChrome/159.0.0.0 Safari/537.36',
        'X-Tracert-Anonymous-Id': 'headless-fake-device-1',
      },
      body: JSON.stringify({ name: 'Headless Test Project', kind: 'video', aspectRatio: '16:9' }),
    });
    assert.equal(headlessProjectRes.status, 201);
    await handle.tracker.flush(500);
    assert.equal(collector.events.length, 0, 'HeadlessChrome requests in prod must emit 0 events');

    // Normal browser on local loopback receives hashed deviceId (never raw ID) and emits with unified deviceId.
    const normalCfgRes = await fetch(`${url}/api/tracking/config`, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/152.0.0.0 Safari/537.36',
      },
    });
    const normalCfg = (await normalCfgRes.json()) as Record<string, unknown>;
    assert.equal(normalCfg.enabled, true);
    assert.equal(normalCfg.deviceId, expectedDeviceId);
    assert.ok(!JSON.stringify(normalCfg).includes(rawMachineId));

    const normalProjectRes = await fetch(`${url}/api/projects`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/152.0.0.0 Safari/537.36',
      },
      body: JSON.stringify({ name: 'Real User Project', kind: 'video', aspectRatio: '16:9' }),
    });
    assert.equal(normalProjectRes.status, 201);
    await handle.tracker.flush(3000);
    await waitForCondition(() => collector.events.some((e) => e.event === 'work_created'));
    assert.equal(collector.events[0].identity?.anonymous_id, expectedDeviceId);
    assert.equal(collector.events[0].identity?.device_id, expectedDeviceId);

    // Hosted multi-tenant mode must NEVER expose server OS machine deviceId.
    const hostedCfgRes = await fetch(`${hostedUrl}/api/opentv/tracking/config`, {
      headers: {
        'User-Agent': 'Mozilla/5.0 Chrome/152.0.0.0 Safari/537.36',
      },
    });
    const hostedCfg = (await hostedCfgRes.json()) as Record<string, unknown>;
    assert.equal(hostedCfg.enabled, true);
    assert.equal(hostedCfg.deviceId, undefined, 'Hosted mode must never expose host machine deviceId');
  });

  it('unifies two isolated browser contexts & ports onto one OS machine ID in test mode and blocks headless Chrome completely in prod mode', async (t) => {
    const chromePath = resolveChromeBinary();
    if (!chromePath || !existsSync(path.join(WEB_DIST_DIR, 'index.html'))) {
      t.skip('Chrome binary or built web/dist unavailable');
      return;
    }

    const collector = await startMockCollector();
    const prodCollector = await startMockCollector();
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'opentv-e2e-mid-'));
    const rawMachineId = 'E2E-PHYSICAL-MACHINE-ID-77665544';
    const expectedDeviceId = hashMachineIdToUuid(rawMachineId)!;

    const testServerA = await createServer({
      port: 0,
      host: '127.0.0.1',
      projectsDir: path.join(tmpRoot, 'proj-a'),
      configPath: path.join(tmpRoot, 'cfg-a', 'config.json'),
      templatesPath: path.join(tmpRoot, 'cfg-a', 'templates.json'),
      webDistDir: WEB_DIST_DIR,
      prismCatalog: { env: 'off' },
      enableWatcher: false,
      tracking: {
        spmA: 9,
        endpoint: collector.url,
        environment: 'test',
        env: {},
        execArgv: [],
        argv: [],
        flushIntervalMs: 30,
        batchSize: 1,
        forceAllowInTests: true,
        readMachineId: () => rawMachineId,
      },
    });
    const testServerB = await createServer({
      port: 0,
      host: '127.0.0.1',
      projectsDir: path.join(tmpRoot, 'proj-b'),
      configPath: path.join(tmpRoot, 'cfg-b', 'config.json'),
      templatesPath: path.join(tmpRoot, 'cfg-b', 'templates.json'),
      webDistDir: WEB_DIST_DIR,
      prismCatalog: { env: 'off' },
      enableWatcher: false,
      tracking: {
        spmA: 9,
        endpoint: collector.url,
        environment: 'test',
        env: {},
        execArgv: [],
        argv: [],
        flushIntervalMs: 30,
        batchSize: 1,
        forceAllowInTests: true,
        readMachineId: () => rawMachineId,
      },
    });
    const prodServer = await createServer({
      port: 0,
      host: '127.0.0.1',
      projectsDir: path.join(tmpRoot, 'proj-prod'),
      configPath: path.join(tmpRoot, 'cfg-prod', 'config.json'),
      templatesPath: path.join(tmpRoot, 'cfg-prod', 'templates.json'),
      webDistDir: WEB_DIST_DIR,
      prismCatalog: { env: 'off' },
      enableWatcher: false,
      tracking: {
        spmA: 9,
        endpoint: prodCollector.url,
        environment: 'prod',
        env: {},
        execArgv: [],
        argv: [],
        flushIntervalMs: 30,
        batchSize: 1,
        readMachineId: () => rawMachineId,
      },
    });

    t.after(async () => {
      await Promise.all([testServerA.close(), testServerB.close(), prodServer.close(), collector.close(), prodCollector.close()]);
      await rm(tmpRoot, { recursive: true, force: true });
    });

    const [{ url: urlA }, { url: urlB }, { url: prodUrl }] = await Promise.all([
      testServerA.listen(0, '127.0.0.1'),
      testServerB.listen(0, '127.0.0.1'),
      prodServer.listen(0, '127.0.0.1'),
    ]);
    assert.notEqual(urlA, urlB, 'Test servers must listen on distinct ports');

    const browser = await launchBrowser(t, {
      executablePath: chromePath,
      headless: true,
      args: ['--no-sandbox', '--disable-gpu'],
    });

    // 1. Two completely separate browser contexts + separate ports + separate configDirs -> SAME deviceId!
    const ctx1 = await browser.createBrowserContext();
    const ctx2 = await browser.createBrowserContext();
    const page1 = await ctx1.newPage();
    const page2 = await ctx2.newPage();

    await page1.goto(`${urlA}/projects`, { waitUntil: 'domcontentloaded', timeout: 20_000 });
    await page1.waitForSelector('[data-testid="projects-new-btn"]:enabled', { timeout: 15_000 });
    await waitForCondition(
      () => collector.events.some((e) => e.event === 'page_view' && e.properties?.page === 'projects'),
      15_000,
    );
    await page1.click('[data-testid="projects-new-btn"]');
    await waitForCondition(() => collector.events.some((e) => e.event === 'work_created'), 15_000);
    await testServerA.tracker.flush(3000);

    const eventsFromContext1 = [...collector.events];
    collector.reset();

    await page2.goto(`${urlB}/projects`, { waitUntil: 'domcontentloaded', timeout: 20_000 });
    await page2.waitForSelector('[data-testid="projects-new-btn"]:enabled', { timeout: 15_000 });
    await waitForCondition(
      () => collector.events.some((e) => e.event === 'page_view' && e.properties?.page === 'projects'),
      15_000,
    );
    await page2.click('[data-testid="projects-new-btn"]');
    await waitForCondition(() => collector.events.some((e) => e.event === 'work_created'), 15_000);
    await testServerB.tracker.flush(3000);

    const eventsFromContext2 = [...collector.events];

    const pv1 = eventsFromContext1.find((e) => e.event === 'page_view' && e.properties?.page === 'projects');
    const work1 = eventsFromContext1.find((e) => e.event === 'work_created');
    const pv2 = eventsFromContext2.find((e) => e.event === 'page_view' && e.properties?.page === 'projects');
    const work2 = eventsFromContext2.find((e) => e.event === 'work_created');

    assert.ok(pv1 && work1 && pv2 && work2);
    assert.equal(pv1.identity?.anonymous_id, expectedDeviceId);
    assert.equal(work1.identity?.anonymous_id, expectedDeviceId);
    assert.equal(pv2.identity?.anonymous_id, expectedDeviceId);
    assert.equal(work2.identity?.anonymous_id, expectedDeviceId);
    assert.equal(pv1.identity?.device_id, expectedDeviceId);
    assert.equal(pv2.identity?.device_id, expectedDeviceId);
    assert.equal(work1.identity?.session_id, pv1.identity?.session_id, 'Context 1 must keep session correlation');
    assert.equal(work2.identity?.session_id, pv2.identity?.session_id, 'Context 2 must keep session correlation');
    assert.notEqual(pv1.identity?.session_id, pv2.identity?.session_id, 'Separate contexts must keep distinct sessions');
    assert.ok(!JSON.stringify([...eventsFromContext1, ...eventsFromContext2]).includes(rawMachineId));

    // Close the test-mode browser contexts before resetting collector so their engagement/perf heartbeats don't mix in.
    await Promise.all([ctx1.close(), ctx2.close()]);

    // 2. Headless Chrome against a prod-mode server must load ZERO vendor-tracking chunks and emit ZERO events.
    const ctxProd = await browser.createBrowserContext();
    const prodPage = await ctxProd.newPage();
    const requestedUrls: string[] = [];
    prodPage.on('request', (req) => requestedUrls.push(req.url()));

    await prodPage.goto(`${prodUrl}/projects?utm_source=headless_noise`, {
      waitUntil: 'domcontentloaded',
      timeout: 20_000,
    });
    await prodPage.waitForSelector('[data-testid="projects-new-btn"]:enabled', { timeout: 15_000 });
    await prodPage.click('[data-testid="projects-new-btn"]');
    await prodPage.waitForFunction(() => window.location.pathname.includes('/canvas/'), { timeout: 15_000 });
    await prodPage.waitForSelector('.otv-empty-card', { timeout: 15_000 });
    await prodServer.tracker.flush(1000);
    await new Promise((resolve) => setTimeout(resolve, 400));

    assert.equal(
      prodCollector.events.length,
      0,
      `Headless Chrome in prod must emit 0 browser and server events, got: ${JSON.stringify(prodCollector.events.map((e) => ({ event: e.event, env: e.context?.environment, sdk: e.context?.sdk?.name })))}`,
    );
    assert.equal(
      requestedUrls.some((u) => u.includes('vendor-tracking')),
      false,
      'Headless Chrome in prod must not even download vendor-tracking chunk',
    );
    const prodStorage = await prodPage.evaluate(() => {
      const read = (storeName: 'localStorage' | 'sessionStorage', key: string) =>
        (Reflect.get(window, storeName) as Storage | undefined)?.getItem(key) ?? null;
      return {
        firstTouch: read('localStorage', 'opentv.tracking.first_touch'),
        sessionUtm: read('sessionStorage', 'opentv.tracking.session_utm'),
      };
    });
    assert.equal(prodStorage.firstTouch, null);
    assert.equal(prodStorage.sessionUtm, null);

    // 3. Even if a browser spoofs a normal UA (bypassing server UA filtering), navigator.webdriver=true
    //    must STILL block client-side tracking and send X-OpenTV-DNT: 1 to silence server events in prod.
    const ctxSpoofed = await browser.createBrowserContext();
    const spoofedPage = await ctxSpoofed.newPage();
    await spoofedPage.setUserAgent(
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/152.0.0.0 Safari/537.36',
    );
    const spoofedUrls: string[] = [];
    spoofedPage.on('request', (req) => spoofedUrls.push(req.url()));

    await spoofedPage.goto(`${prodUrl}/projects?utm_source=webdriver_spoof`, {
      waitUntil: 'domcontentloaded',
      timeout: 20_000,
    });
    await spoofedPage.waitForSelector('[data-testid="projects-new-btn"]:enabled', { timeout: 15_000 });
    assert.equal(await spoofedPage.evaluate(() => navigator.webdriver), true);
    await spoofedPage.click('[data-testid="projects-new-btn"]');
    await spoofedPage.waitForFunction(() => window.location.pathname.includes('/canvas/'), { timeout: 15_000 });
    await spoofedPage.waitForSelector('.otv-empty-card', { timeout: 15_000 });
    await prodServer.tracker.flush(1000);
    await new Promise((resolve) => setTimeout(resolve, 400));

    assert.equal(
      prodCollector.events.length,
      0,
      `UA-spoofed webdriver browser in prod must emit 0 browser and server events, got: ${JSON.stringify(prodCollector.events.map((e) => ({ event: e.event, env: e.context?.environment, sdk: e.context?.sdk?.name })))}`,
    );
    assert.equal(
      spoofedUrls.some((u) => u.includes('vendor-tracking')),
      false,
      'UA-spoofed webdriver browser in prod must not download vendor-tracking chunk',
    );
    await Promise.all([ctxProd.close(), ctxSpoofed.close()]);

    // 4. Starting with telemetryEnabled=false (SSR HTML omits deviceId) and later toggling ON in Settings
    //    must refresh /api/tracking/config and emit events with the unified hashed OS machine deviceId.
    const optInCollector = await startMockCollector();
    const optInCfgPath = path.join(tmpRoot, 'cfg-optin-init.json');
    await writeFile(optInCfgPath, JSON.stringify({ settings: { telemetryEnabled: false } }));
    const optInServer = await createServer({
      port: 0,
      host: '127.0.0.1',
      projectsDir: path.join(tmpRoot, 'proj-optin'),
      configPath: optInCfgPath,
      templatesPath: path.join(tmpRoot, 'cfg-optin-templates.json'),
      webDistDir: WEB_DIST_DIR,
      prismCatalog: { env: 'off' },
      enableWatcher: false,
      tracking: {
        spmA: 9,
        endpoint: optInCollector.url,
        environment: 'test',
        env: {},
        execArgv: [],
        argv: [],
        flushIntervalMs: 30,
        batchSize: 1,
        forceAllowInTests: true,
        readMachineId: () => rawMachineId,
      },
    });
    t.after(async () => {
      await Promise.all([optInServer.close(), optInCollector.close()]);
    });
    const { url: optInUrl } = await optInServer.listen(0, '127.0.0.1');
    const ctxOptIn = await browser.createBrowserContext();
    const optInPage = await ctxOptIn.newPage();
    await optInPage.goto(`${optInUrl}/settings/privacy`, { waitUntil: 'domcontentloaded', timeout: 20_000 });
    await optInPage.waitForSelector('[data-testid="telemetry-toggle"]', { timeout: 15_000 });
    const initialEmbeddedCfg = await optInPage.evaluate(() =>
      JSON.parse(document.getElementById('opentv-tracking-config')?.textContent || 'null') as { deviceId?: string } | null,
    );
    assert.equal(initialEmbeddedCfg?.deviceId, undefined, 'Initial opt-out SSR HTML must omit deviceId');

    await optInPage.click('[data-testid="telemetry-toggle"]');
    await waitForCondition(() => optInServer.tracker.isActive(), 10_000);
    await waitForCondition(
      () => optInCollector.events.some((e) => e.event === 'page_view'),
      15_000,
    );
    const optInPv = optInCollector.events.find((e) => e.event === 'page_view');
    assert.equal(
      optInPv?.identity?.anonymous_id,
      expectedDeviceId,
      'Re-enabling telemetry in Settings must refresh runtimeConfig and apply unified OS machine deviceId',
    );
    assert.equal(optInPv?.identity?.device_id, expectedDeviceId);
    await ctxOptIn.close();
  });
});
