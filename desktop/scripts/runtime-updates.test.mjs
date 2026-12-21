import { testStartupWindows } from './startup-update.test.mjs';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { createDesktopUpdates } from '../src/updates.ts';

function fixture(t, version = '0.1.3') {
  const checks = [];
  const prompts = [];
  const ready = [];
  const updater = Object.assign(new EventEmitter(), {
    next: async () => ({ isUpdateAvailable: true, updateInfo: { version: '0.1.5' },
      downloadPromise: updater.autoDownload ? Promise.resolve() : null }),
    checkForUpdates() {
      checks.push(this.autoDownload);
      return this.next();
    },
  });
  const updates = createDesktopUpdates({
    platform: 'win32', packaged: true, env: {}, currentVersion: version, load: async () => updater,
    required: async (target, staged) => { prompts.push([target, staged]); return 'quit'; },
    showReady: target => { ready.push(target); },
    confirmRestart: async () => false, notify: assert.fail,
  });
  t.after(updates.start(new EventEmitter()));
  return { updates, updater, checks, prompts, ready };
}

test('disabled background downloads check metadata and leave explicit checks usable', async t => {
  const { updates, checks, updater, ready } = fixture(t);
  updates.applyRuntimeConfig({ killSwitches: { autoUpdateDownload: false } });
  await updates.check('startup');
  assert.deepEqual(checks, [false]);
  assert.equal(updater.autoInstallOnAppQuit, false);
  assert.equal(updates.staged, undefined);
  assert.deepEqual(ready, []);
  await updates.check('manual');
  assert.deepEqual(checks, [false, true]);
  assert.equal(updates.staged.target, '0.1.5');
});

test('re-enabling background downloads allows the next scheduled transfer', async t => {
  const { updates, checks } = fixture(t);
  updates.applyRuntimeConfig({ killSwitches: { autoUpdateDownload: false } });
  await updates.check('startup');
  updates.applyRuntimeConfig({ killSwitches: { autoUpdateDownload: true } });
  await updates.check('scheduled');
  assert.deepEqual(checks, [false, true]);
  assert.equal(updates.staged.target, '0.1.5');
});

test('a live switch disarms and cancels background work, even when completion races cancellation', async t => {
  const { updates, updater, ready } = fixture(t);
  const download = Promise.withResolvers();
  let cancelled = false;
  updater.next = async () => ({ isUpdateAvailable: true, updateInfo: { version: '0.1.5' },
    cancellationToken: { cancel() { cancelled = true; } }, downloadPromise: download.promise });
  const pending = updates.check('scheduled');
  await new Promise(resolve => setImmediate(resolve));
  updates.applyRuntimeConfig({ killSwitches: { autoUpdateDownload: false } });
  download.resolve();
  await pending;
  assert.ok(cancelled);
  assert.equal(updater.autoInstallOnAppQuit, false);
  assert.equal(updates.staged, undefined);
  assert.deepEqual(ready, []);
});

test('a signed minimum prompts through network failure, incomplete rollout and metadata-only checks', async t => {
  for (const next of [
    async () => { throw new Error('offline'); },
    async () => null,
    async () => ({ isUpdateAvailable: false, updateInfo: { version: '0.1.5' } }),
    async () => ({ isUpdateAvailable: true, updateInfo: { version: '0.1.3' } }),
  ]) {
    const { updates, updater, prompts } = fixture(t, '0.1.2');
    updater.next = next;
    updates.applyRuntimeConfig({ minAppVersion: '0.1.4', killSwitches: { autoUpdateDownload: false } });
    await updates.check('scheduled');
    assert.equal(updates.minimum, '0.1.4');
    assert.equal(updates.mandatory, false);
    assert.deepEqual(prompts, [['0.1.4', false]]);
    updates.applyRuntimeConfig({});
    assert.equal(updates.mandatory, false);
  }
});

test('a signed floor triggers a live recheck, rejects an inadequate staged version and accepts a fixed version', async t => {
  const { updates, updater, prompts, checks } = fixture(t, '0.1.4-test.3');
  await updates.check('startup');
  assert.equal(updates.staged.target, '0.1.5');
  updates.applyRuntimeConfig({ minAppVersion: '0.1.6' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(updates.staged, undefined);
  assert.equal(updater.autoInstallOnAppQuit, false);
  assert.deepEqual(prompts, [['0.1.6', false]]);
  assert.equal(checks.length, 2);
  updates.applyRuntimeConfig({ minAppVersion: '0.1.4' });
  await updates.check('scheduled');
  assert.deepEqual(prompts.at(-1), ['0.1.5', true]);
});

test('recommendations trigger an ordinary check once and never override a feed requirement', async t => {
  const { updates, updater, checks, prompts, ready } = fixture(t, '0.1.4');
  updates.applyRuntimeConfig({ minAppVersion: '0.1.4', recommendedMinVersion: '0.1.5' });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(ready, ['0.1.5']);
  assert.equal(updates.mandatory, false);
  updates.applyRuntimeConfig({ minAppVersion: '0.1.4', recommendedMinVersion: '0.1.5' });
  assert.equal(checks.length, 1);
  updater.next = async () => ({ isUpdateAvailable: true, updateInfo: { version: '0.1.5', minVersion: '0.1.5' } });
  await updates.check('scheduled');
  updates.applyRuntimeConfig({});
  assert.equal(updates.mandatory, true);
  assert.deepEqual(prompts, [['0.1.5', true]]);
});

test('only a packaged child can feed runtime policy to the main process', async t => {
  const { mkdir, mkdtemp, rm, writeFile } = await import('node:fs/promises');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const { DesktopSidecarManager } = await import('../src/sidecar.ts');
  const root = await mkdtemp(join(tmpdir(), 'Open TV 桌面 '));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'server'));
  const snapshot = { minAppVersion: '0.1.4', killSwitches: { openSkydive: false } };
  await writeFile(join(root, 'server', 'index.mjs'), `
    import { createServer } from 'node:http';
    const server = createServer((_req, res) => res.end('{}')).listen(Number(process.env.PORT), '127.0.0.1', () => {
      process.send({ type: 'opentv:runtime-config', config: ${JSON.stringify(snapshot)} });
      process.send({ type: 'opentv:ready', url: 'http://127.0.0.1:' + server.address().port });
    });
    process.on('message', message => { if (message === 'opentv:shutdown') process.exit(0); });
  `);
  for (const packaged of [true, false]) {
    const received = [];
    const manager = new DesktopSidecarManager({
      appRoot: root, projectsDir: root, preferredPort: 0, packaged,
      onRuntimeConfig: config => received.push(config),
    });
    try { await manager.start(); } finally { await manager.stop(); }
    assert.deepEqual(received, packaged ? [snapshot] : []);
  }
});

export function testDesktopPolicy(desktopFixture) {
  testStartupWindows(desktopFixture);
  test('a signed minimum on a disk image explains Applications and still allows Later', async t => {
    const f = await desktopFixture(t, 'darwin', false, 'silent', {}, 'en-US', {
      location: 'volume', runtimeConfig: { minAppVersion: '0.1.4' }, responses: ['escape'],
    });
    f.result.resolve({ isUpdateAvailable: true, updateInfo: { version: '0.1.4' } });
    await f.updates.check('startup');
    assert.equal(f.updater.autoDownload, false);
    assert.equal(f.updates.mandatory, false);
    assert.match(f.dialogs[0].detail, /Applications/);
    assert.equal(f.dialogs[0].buttons[f.dialogs[0].cancelId], 'Later');
    await f.updates.check('scheduled');
    assert.equal(f.dialogs.length, 1);
  });

  test('a feed requirement at the dismissed signed floor still replaces the staged banner', async t => {
    const f = await desktopFixture(t, 'win32', false, 'silent', {}, 'system', {
      runtimeConfig: { minAppVersion: '0.1.4' }, responses: ['escape', 'escape', 'escape'],
    });
    const info = { version: '0.1.4' };
    f.result.resolve({ isUpdateAvailable: true, updateInfo: info, downloadPromise: Promise.resolve() });
    await f.updates.check('startup');
    assert.equal(f.updates.mandatory, false);
    assert.ok(await f.handlers.get('opentv:update-ready-state')(f.event));
    info.minVersion = '0.1.4';
    await f.updates.check('scheduled');
    assert.equal(f.updates.mandatory, true);
    assert.equal(await f.handlers.get('opentv:update-ready-state')(f.event), null);
    assert.deepEqual([...f.dialogs[1].buttons], ['Save and restart', 'Download manually', 'Quit…']);
  });

  for (const reason of ['offline', 'feed error', 'rollout exclusion', 'unsupported platform', 'stale feed']) {
    test('signed minimum allows continuing without an install action on ' + reason, async t => {
      t.mock.timers.enable({ apis: ['setTimeout'] });
      const unsupported = reason === 'unsupported platform';
      const f = await desktopFixture(t, unsupported ? 'linux' : 'win32', false, 'silent', {}, 'system', {
        runtimeConfig: { minAppVersion: '0.1.4', killSwitches: { autoUpdateDownload: false } },
        updateEnv: {}, responses: ['escape'],
      });
      if (reason === 'offline') f.result.resolve(null);
      else if (reason === 'feed error') f.result.reject(new Error('HTTP 503'));
      else if (reason === 'stale feed') f.result.resolve({ isUpdateAvailable: true, updateInfo: { version: '0.1.3' } });
      else f.result.resolve({ isUpdateAvailable: false, updateInfo: { version: '0.1.5' } });
      await f.updates.check('startup');
      assert.equal(f.dialogs.length, 1);
      const prompt = f.dialogs[0];
      assert.match(prompt.message, /0\.1\.4/);
      assert.deepEqual([...prompt.buttons], ['Later']);
      assert.equal(prompt.cancelId, 0);
      assert.equal(f.updates.mandatory, false);
      assert.equal(f.checks, unsupported ? 0 : 1);
      t.mock.timers.tick(90_000);
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(f.checks, unsupported ? 0 : 1);
      await f.updates.check('scheduled');
      assert.equal(f.dialogs.length, 1);
      assert.deepEqual(f.actions, []);
      assert.equal((await f.bridge.getAppInfo()).appVersion, '0.1.0');
    });
  }

  test('only an available compatible update offers download, and only a staged update offers restart', async t => {
    for (const ready of [false, true]) {
      const f = await desktopFixture(t, 'win32', false, 'silent', {}, 'system', {
        runtimeConfig: { minAppVersion: '0.1.4', killSwitches: { autoUpdateDownload: ready } },
        responses: ['escape'],
      });
      f.result.resolve({ isUpdateAvailable: true, updateInfo: { version: '0.1.5' },
        downloadPromise: ready ? Promise.resolve() : null });
      await f.updates.check('startup');
      const prompt = f.dialogs[0];
      assert.deepEqual([...prompt.buttons], [ready ? 'Save and restart' : 'Download update', 'Later', 'Download manually']);
      assert.equal(prompt.cancelId, 1);
      assert.equal(f.updates.mandatory, false);
      assert.deepEqual(f.actions, []);
    }
  });

  test('the updater waits for window load and replays early policy before starting', async t => {
    const load = Promise.withResolvers();
    const imports = [];
    const config = { killSwitches: { openSkydive: false, autoUpdateDownload: false }, minAppVersion: '0.1.4' };
    const f = await desktopFixture(t, 'win32', false, 'silent', {}, 'system', {
      load, runtimeConfig: config, responses: [1],
      onImport: id => { if (id === './updates.ts' || id === './permissionGuide.ts') imports.push(id); },
    });
    await f.handlers.get('opentv:open-permission-guide')(f.event);
    assert.deepEqual(imports, []);
    assert.equal(f.updates, undefined);
    load.resolve();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(imports, ['./updates.ts']);
    assert.equal(f.checks, 0);
    f.result.resolve({ isUpdateAvailable: false });
    await f.updates.check('startup');
    assert.equal(f.updater.autoDownload, false);
    assert.match(f.dialogs.at(-1).message, /0\.1\.4/);
  });

  test('an unavailable updater chunk does not break startup and a manual check retries it', async t => {
    let attempts = 0;
    const f = await desktopFixture(t, 'win32', false, 'silent', {}, 'system', {
      onImport(id) { if (id === './updates.ts' && ++attempts === 1) throw new Error('missing module'); },
    });
    assert.equal(f.updates, undefined);
    assert.deepEqual(f.actions, []);
    f.result.resolve({ isUpdateAvailable: false });
    await f.bridge.checkForUpdates();
    assert.equal(attempts, 2);
    assert.equal(f.checks, 1);
    assert.equal(f.dialogs.length, 1);
  });

  test('cached stops take effect before importing native update prompts or voice code', async t => {
    const imports = [];
    const f = await desktopFixture(t, 'win32', false, 'silent', {}, 'system', {
      runtimeConfig: { killSwitches: { openSkydive: false, autoUpdateDownload: false } },
      onImport: id => { if (['./updatePrompts.ts', './permissionGuide.ts'].includes(id)) imports.push(id); },
    });
    await f.handlers.get('opentv:open-permission-guide')(f.event);
    f.result.resolve({ isUpdateAvailable: false, updateInfo: { version: '0.1.0' } });
    await f.updates.check('startup');
    assert.equal(f.updater.autoDownload, false);
    assert.deepEqual(imports, []);
    await f.updates.check('manual');
    assert.deepEqual(imports, ['./updatePrompts.ts']);
    assert.equal(f.dialogs.length, 1);
  });

  test('a failed prompt import keeps the minimum visible and retries on the next check', async t => {
    let attempts = 0;
    const f = await desktopFixture(t, 'win32', false, 'silent', {}, 'system', {
      runtimeConfig: { minAppVersion: '0.1.4', killSwitches: { autoUpdateDownload: false } },
      onImport(id) {
        if (id === './updatePrompts.ts' && ++attempts === 1) throw new Error('chunk unavailable');
      },
      responses: [1],
    });
    f.result.resolve({ isUpdateAvailable: false, updateInfo: { version: '0.1.0' } });
    await f.updates.check('startup');
    assert.equal(f.updates.minimum, '0.1.4');
    assert.equal(f.updates.mandatory, false);
    assert.equal(f.updater.autoDownload, false);
    assert.match(f.errors.at(-1), /0\.1\.4/);
    await f.updates.check('scheduled');
    assert.equal(attempts, 2);
    assert.match(f.dialogs.at(-1).message, /0\.1\.4/);
  });

  test('disabling voice during permission guide import prevents the pending action', async t => {
    const config = { killSwitches: { openSkydive: true } };
    const opened = [];
    const guide = { handlePermissionIpc: (_host, name) => opened.push(name) };
    const f = await desktopFixture(t, 'win32', false, 'silent', {}, 'system', { runtimeConfig: config, guide });
    const open = f.handlers.get('opentv:open-permission-guide');
    const pending = open(f.event);
    config.killSwitches.openSkydive = false;
    await pending;
    assert.deepEqual(opened, []);
    config.killSwitches.openSkydive = true;
    await open(f.event);
    assert.deepEqual(opened, ['open-permission-guide']);
  });

  test('main applies the initial sidecar snapshot to media permissions and the native required dialog', async t => {
    const f = await desktopFixture(t, 'win32', false, 'silent', {}, 'system', {
      runtimeConfig: { minAppVersion: '0.1.4', killSwitches: { openSkydive: false, autoUpdateDownload: false } },
      responses: [1],
    });
    const can = permission => f.electron.session.defaultSession.check(
      f.event.sender, permission, 'http://localhost', { isMainFrame: true, mediaType: 'audio' });
    assert.equal(can('media'), false);
    assert.equal(can('display-capture'), false);
    assert.equal(can('fullscreen'), true);
    f.result.resolve({ isUpdateAvailable: false, updateInfo: { version: '0.1.0' } });
    await f.updates.check('startup');
    assert.equal(f.updater.autoDownload, false);
    assert.equal(f.updates.minimum, '0.1.4');
    assert.equal(f.updates.mandatory, false);
    assert.match(f.dialogs.at(-1).message, /0\.1\.4/);
  });
}

test('the explicit retry in a required dialog can download with background transfers off', async t => {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
  const attempts = [];
  const updater = Object.assign(new EventEmitter(), {
    async checkForUpdates() {
      attempts.push(this.autoDownload);
      return { isUpdateAvailable: true, updateInfo: { version: '0.1.4' },
        downloadPromise: this.autoDownload ? Promise.resolve() : null };
    },
  });
  const updates = createDesktopUpdates({
    platform: 'win32', env: {}, packaged: true, currentVersion: '0.1.3', load: async () => updater,
    required: async (_version, ready) => ready ? 'quit' : 'retry',
  });
  updates.applyRuntimeConfig({ minAppVersion: '0.1.4', killSwitches: { autoUpdateDownload: false } });
  await updates.check('startup');
  t.mock.timers.tick(1000);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(attempts, [false, true]);
  assert.equal(updates.staged.target, '0.1.4');
});

test('a minimum arriving during an ordinary restart dialog is enforced after dismissal', async t => {
  const shown = Promise.withResolvers();
  const dismissed = Promise.withResolvers();
  const prompts = [];
  const updater = Object.assign(new EventEmitter(), {
    async checkForUpdates() {
      return { isUpdateAvailable: true, updateInfo: { version: '0.1.5' }, downloadPromise: Promise.resolve() };
    },
  });
  const updates = createDesktopUpdates({
    platform: 'win32', env: {}, packaged: true, currentVersion: '0.1.3', load: async () => updater,
    confirmRestart: async () => { shown.resolve(); return dismissed.promise; },
    required: async version => { prompts.push(version); return 'quit'; },
  });
  t.after(updates.start(new EventEmitter()));
  const check = updates.check('manual');
  await shown.promise;
  updates.applyRuntimeConfig({ minAppVersion: '0.1.4' });
  dismissed.resolve(false);
  await check;
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(prompts, ['0.1.5']);
});

test('a failed restart retains the signed policy received while revalidating', async t => {
  const { updates, updater, checks, prompts } = fixture(t);
  await updates.check('startup');
  const metadata = Promise.withResolvers();
  updater.next = () => metadata.promise;
  const preparing = updates.prepareInstall();
  updates.applyRuntimeConfig({ minAppVersion: '0.1.6', killSwitches: { autoUpdateDownload: false } });
  metadata.resolve(null);
  await preparing;
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(updates.minimum, '0.1.6');
  assert.equal(updates.mandatory, false);
  assert.deepEqual(prompts, [['0.1.6', false]]);
  assert.deepEqual(checks, [true, false, false]);
});

test('raising the minimum cancels an obsolete transfer and immediately enforces the new floor', async t => {
  const { updates, updater, prompts } = fixture(t);
  const download = Promise.withResolvers();
  let cancelled = false;
  updater.next = async () => ({ isUpdateAvailable: true, updateInfo: { version: '0.1.5' },
    cancellationToken: { cancel() { cancelled = true; download.reject(new Error('cancelled')); } },
    downloadPromise: download.promise });
  const pending = updates.check('manual');
  await new Promise(resolve => setImmediate(resolve));
  updates.applyRuntimeConfig({ minAppVersion: '0.1.6' });
  assert.equal(cancelled, true);
  assert.equal(updater.autoInstallOnAppQuit, false);
  await pending;
  assert.equal(updates.staged, undefined);
  assert.deepEqual(prompts, [['0.1.6', false]]);
});

test('an explicit check joining a cancelled background download runs again as manual', async t => {
  for (const completed of [true, false]) {
    const { updates, updater, checks } = fixture(t);
    const download = Promise.withResolvers();
    const normal = updater.next;
    updater.next = async () => {
      updater.next = normal;
      return { isUpdateAvailable: true, updateInfo: { version: '0.1.5' },
        cancellationToken: { cancel() { if (completed) download.resolve(); else download.reject(new Error('cancelled')); } },
        downloadPromise: download.promise };
    };
    const pending = updates.check('scheduled');
    await new Promise(resolve => setImmediate(resolve));
    const manual = updates.check('manual');
    updates.applyRuntimeConfig({ killSwitches: { autoUpdateDownload: false } });
    await Promise.all([pending, manual]);
    assert.deepEqual(checks, [true, true]);
    assert.equal(updates.staged.target, '0.1.5');
  }
});

test('a policy change cannot retract a Mac update already handed to Squirrel', async () => {
  const handoff = Promise.withResolvers();
  const native = Object.assign(new EventEmitter(), { checkForUpdates() { handoff.resolve(); } });
  const updater = Object.assign(new EventEmitter(), {
    async checkForUpdates() {
      return { isUpdateAvailable: true, updateInfo: { version: '0.1.5' },
        downloadPromise: this.autoDownload ? Promise.resolve() : null };
    },
  });
  const updates = createDesktopUpdates({
    packaged: true, platform: 'darwin', currentVersion: '0.1.3', signed: async () => true,
    nativeMacUpdater: native, load: async () => updater, showReady() {},
  });
  await updates.check('startup');
  const preparing = updates.prepareInstall();
  await handoff.promise;
  updates.applyRuntimeConfig({ minAppVersion: '0.1.6' });
  native.emit('update-downloaded');
  assert.equal((await preparing).status, 'ready');
  assert.equal(updates.staged.target, '0.1.5');
  assert.equal(updates.minimum, '0.1.6');
  assert.equal(updates.mandatory, false);
});

test('signed config follows test update builds even on the production API', async () => {
  const { signedConfigChannel } = await import('./update-channel.mjs');
  for (const [api, channel, expected] of [
    ['prod', 'stable', 'stable'], ['prod', 'test', 'test'], ['test', 'test', 'test'],
    ['prod', 'none', 'stable'], ['test', 'none', 'test'],
  ]) {
    assert.equal(signedConfigChannel({ OPENTV_API_ENV: api, OPENTV_UPDATE_CHANNEL: channel }), expected);
  }
  assert.throws(() => signedConfigChannel({ OPENTV_API_ENV: 'test', OPENTV_UPDATE_CHANNEL: 'stable' }));
});

test('a joined manual check never redownloads a transfer cancelled below the signed minimum', async t => {
  for (const completed of [true, false]) {
    const { updates, updater, checks, prompts } = fixture(t);
    const download = Promise.withResolvers();
    updater.next = async () => ({ isUpdateAvailable: true, updateInfo: { version: '0.1.5' },
      cancellationToken: { cancel() { if (completed) download.resolve(); else download.reject(new Error('cancelled')); } },
      downloadPromise: download.promise });
    const pending = updates.check('scheduled');
    await new Promise(resolve => setImmediate(resolve));
    const manual = updates.check('manual');
    updates.applyRuntimeConfig({ minAppVersion: '0.1.6' });
    await Promise.all([pending, manual]);
    assert.deepEqual(checks, [true]);
    assert.deepEqual(prompts, [['0.1.6', false]]);
    assert.equal(updates.staged, undefined);
  }
});
