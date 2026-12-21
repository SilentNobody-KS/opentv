import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { registerHooks } from 'node:module';
import { runInNewContext } from 'node:vm';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { guardCanvasLeave } from '../src/canvasLeave.ts';
import { showRecoveryPage } from '../src/recoveryPage.ts';
import { desktopRecovery } from '../src/desktopRecovery.ts';
import { guardRenderer, RendererCrashLoopBreaker } from '../src/rendererGuard.ts';
import { superviseSidecar } from '../src/sidecarSupervisor.ts';
import { DesktopSidecarManager } from '../src/sidecar.ts';

for (const mode of ['fallback', 'ephemeral']) test(`a managed exit notifies once, reuses its ${mode} port and ignores a requested stop`, async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'opentv-supervisor-'));
  const busy = createServer((_, res) => res.writeHead(503).end());
  busy.listen(0, '127.0.0.1');
  await once(busy, 'listening');
  const manager = new DesktopSidecarManager({
    appRoot: root, projectsDir: root, packaged: true, preferredPort: mode === 'fallback' ? busy.address().port : 0,
  });
  t.after(async () => {
    await manager.stop();
    busy.close();
    await rm(root, { recursive: true, force: true });
  });
  await mkdir(path.join(root, 'server'));
  await writeFile(path.join(root, 'server/index.mjs'), `
    import { createServer } from 'node:http';
    process.on('message', () => process.exit(0));
    const server = createServer((req, res) => res.end(JSON.stringify({ok: req.url === '/api/health?media=0', pid: process.pid})))
      .listen(+process.env.PORT, '127.0.0.1', () => {
        process.send({type: 'opentv:ready', url: 'http://127.0.0.1:' + server.address().port});
      });
  `);
  const exits = [];
  manager.onUnexpectedExit = () => exits.push('exit');
  const { appUrl } = await manager.start();
  assert.equal(await manager.healthy(), true);
  const child = manager.child;
  const exited = once(child, 'exit');
  child.kill('SIGKILL');
  await exited;
  assert.deepEqual(exits, ['exit']);
  assert.equal((await manager.start()).appUrl, appUrl);
  await Promise.all([manager.stop(), manager.stop()]);
  assert.deepEqual(exits, ['exit']);
});

test('shutdown aborts an IPC wait and reaps the unready managed child', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'opentv-abort-'));
  const spawned = Promise.withResolvers();
  const manager = new DesktopSidecarManager({
    appRoot: root, projectsDir: root, packaged: true, onSpawn: () => spawned.resolve(manager.child),
  });
  t.after(async () => {
    await manager.stop();
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  });
  await mkdir(path.join(root, 'server'));
  await writeFile(path.join(root, 'server/index.mjs'), `
    process.on('message', message => { if (message === 'opentv:shutdown') process.exit(0); });
  `);
  const controller = new AbortController();
  const starting = manager.start(controller.signal);
  const child = await spawned.promise;
  controller.abort();
  await Promise.all([assert.rejects(starting, /cancelled/), manager.stop()]);
  assert.equal(manager.isRunning(), false);
  assert.equal(child.exitCode, 0);
});

test('shutdown during async port allocation cancels the pending spawn', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'opentv-stop-'));
  const manager = new DesktopSidecarManager({ appRoot: root, projectsDir: root, packaged: true });
  t.after(async () => {
    await manager.stop();
    await rm(root, { recursive: true, force: true });
  });
  await mkdir(path.join(root, 'server'));
  await writeFile(path.join(root, 'server/index.mjs'), 'process.exit(1)');
  const starting = manager.start();
  await manager.stop();
  await assert.rejects(starting, /cancelled/);
  assert.equal(manager.isRunning(), false);
});

const settle = () => new Promise(resolve => setImmediate(resolve));

function supervise(t, overrides = {}) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const trace = [];
  const manager = {
    async start() { trace.push('start'); return { managed: true, appUrl: 'http://localhost' }; },
    async stop() { trace.push('stop'); },
    async healthy() { return false; },
    isRunning: () => true,
    ...overrides,
  };
  const service = superviseSidecar(manager, {
    recovered: url => trace.push(url),
    offline: reason => trace.push(reason),
    exhausted: () => trace.push('paused'),
  });
  const tick = async ms => {
    await settle();
    t.mock.timers.tick(ms);
    await settle();
  };
  return { manager, service, trace, tick };
}

test('three consecutive missed probes restart once and ignore stale exit/probe races', async t => {
  const pending = Promise.withResolvers();
  const results = [false, false, true, false, false, false, pending.promise];
  const { manager, service, trace, tick } = supervise(t, { async healthy() { return results.shift(); } });
  await service.start();
  for (let n = 0; n < 5; n++) await tick(15_000);
  assert.deepEqual(trace, ['start']);
  await tick(15_000);
  manager.onUnexpectedExit();
  await tick(999);
  assert.deepEqual(trace, ['start', 'health', 'stop']);
  await tick(1);
  assert.deepEqual(trace.slice(-2), ['start', 'http://localhost']);
  await tick(15_000);
  manager.onUnexpectedExit();
  await tick(2_000);
  pending.resolve(false);
  await tick(15_000);
  assert.deepEqual(trace.slice(5), ['exit', 'stop', 'start', 'http://localhost']);
  await service.stop();
});

test('backoff uses a rolling restart budget and explicit retry rearms supervision', async t => {
  const { service, trace, tick, manager } = supervise(t);
  await service.start();
  for (const ms of [1_000, 2_000, 4_000]) {
    manager.onUnexpectedExit();
    await tick(ms - 1);
    assert.equal(trace.at(-1), 'stop');
    await tick(1);
    assert.equal(trace.at(-1), 'http://localhost');
  }
  manager.onUnexpectedExit();
  await tick(70_000);
  assert.equal(trace.at(-1), 'paused');
  assert.equal(service.url, undefined);
  await Promise.all([service.retry(), service.retry()]);
  assert.equal(trace.filter(item => item === 'start').length, 5);
  manager.onUnexpectedExit();
  await service.stop();
  await tick(120_000);
  assert.equal(trace.filter(item => item === 'start').length, 5);
});

test('replacement failures exhaust the budget and shutdown cancels a pending backoff', async t => {
  const { manager, service, trace, tick } = supervise(t);
  await service.start();
  const start = manager.start;
  manager.start = async () => { trace.push('failed'); throw new Error('boot'); };
  manager.onUnexpectedExit();
  for (const ms of [1_000, 2_000, 4_000]) await tick(ms);
  assert.deepEqual(trace, ['start', 'exit', 'stop', 'failed', 'failed', 'failed', 'paused']);
  manager.start = start;
  await service.retry();
  manager.onUnexpectedExit();
  await tick(500);
  await service.stop();
  await tick(60_000);
  assert.equal(trace.filter(item => item === 'start').length, 2);
});

test('no respawn while stop is pending, after shutdown or with an external dev server', async t => {
  const stopped = Promise.withResolvers();
  const { manager, service, tick, trace } = supervise(t, { stop: () => stopped.promise });
  await service.start();
  manager.onUnexpectedExit();
  await tick(120_000);
  assert.deepEqual(trace, ['start', 'exit']);
  const closing = service.stop();
  stopped.resolve();
  await closing;
  await tick(120_000);
  assert.deepEqual(trace, ['start', 'exit']);
  manager.start = async () => ({ managed: false, appUrl: 'dev' });
  manager.healthy = assert.fail;
  const dev = superviseSidecar(manager, { offline: assert.fail, recovered: assert.fail, exhausted: assert.fail });
  await dev.start();
  manager.onUnexpectedExit();
  await tick(120_000);
  assert.equal(dev.url, 'dev');
  await dev.stop();
});

test('the renderer breaker only counts recent crashes and suppresses repeats until cooldown', () => {
  const breaker = new RendererCrashLoopBreaker();
  assert.deepEqual([0, 1, 60_000, 60_001, 60_002, 99_000, 399_000].map(t => breaker.record(t)),
    ['reload', 'reload', 'reload', 'reload', 'pause', 'suppress', 'reload']);
});

test('responsive cancels timers and stale dialogs, a hung reload goes through the save guard', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const trace = [];
  const webContents = Object.assign(new EventEmitter(), {
    reload: () => trace.push('reload'), forcefullyCrashRenderer: () => trace.push('force'),
  });
  const win = Object.assign(new EventEmitter(), { webContents });
  const prompt = Promise.withResolvers();
  guardRenderer(win, {
    active: () => true, locale: () => 'en-US', hung: () => trace.push('hung'), reload: webContents.reload,
    dialogs: { showMessageBox: () => prompt.promise },
    afterCanvasSave: async (action, next) => { trace.push('guard ' + action); next(); },
    crashed: (reason, code, paused) => trace.push({ reason, code, paused }),
  });
  win.emit('unresponsive');
  t.mock.timers.tick(9_999);
  win.emit('responsive');
  t.mock.timers.tick(10_000);
  assert.deepEqual(trace, []);
  win.emit('unresponsive');
  t.mock.timers.tick(10_000);
  win.emit('responsive');
  prompt.resolve({ response: 1 });
  await settle();
  assert.deepEqual(trace, ['hung']);
  win.emit('unresponsive');
  t.mock.timers.tick(10_000);
  await settle();
  webContents.emit('render-process-gone', {}, { reason: 'killed', exitCode: 1 });
  assert.deepEqual(trace.slice(1), ['hung', 'guard reload', 'force', 'reload']);
  trace.length = 0;
  for (const reason of ['clean-exit', 'killed', 'crashed', 'launch-failed', 'crashed']) {
    webContents.emit('render-process-gone', {}, { reason, exitCode: 1 });
  }
  assert.deepEqual(trace, [
    { reason: 'killed', code: 1, paused: false }, { reason: 'crashed', code: 1, paused: false },
    { reason: 'launch-failed', code: 1, paused: true },
  ]);
});

test('early supervised boot shares one child and follows a restart during splash', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const splash = Promise.withResolvers();
  const loads = [];
  let starts = 0;
  let stops = 0;
  const manager = {
    async start() { return { managed: true, appUrl: 'http://127.0.0.1:' + (41000 + ++starts) }; },
    isRunning: () => true,
    async stop() { stops++; },
  };
  const recovery = desktopRecovery({
    diagnostics: { serviceUnhealthy: assert.fail }, manager, dialogs: {}, Window: class {}, locale: () => 'en-US',
    shuttingDown: () => false, publish() {}, ready() {},
  });
  const win = Object.assign(new EventEmitter(), {
    webContents: new EventEmitter(), isDestroyed: () => false,
    async loadURL(url) { loads.push(url); if (url === 'splash') await splash.promise; },
  });
  await recovery.start();
  const opening = recovery.open(win, assert.fail, { splash: 'splash' });
  assert.equal(recovery.canFlush(), false);
  assert.deepEqual([starts, stops], [1, 0]);
  assert.deepEqual(loads, ['splash']);
  manager.onUnexpectedExit();
  await settle();
  splash.resolve();
  await settle();
  assert.deepEqual(loads, ['splash']);
  t.mock.timers.tick(1000);
  await opening;
  assert.deepEqual(loads, ['splash', 'http://127.0.0.1:41002/']);
  assert.deepEqual([starts, stops], [2, 1]);
  assert.equal(recovery.canFlush(), true);
  await recovery.stop();
  assert.equal(stops, 2);
});

test('same-port recovery preserves the canvas, a moved origin uses the save guard and retains the route', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const trace = [];
  let url = 'http://127.0.0.1:41730';
  const manager = {
    async start() { return { managed: true, appUrl: url }; },
    async stop() {}, isRunning: () => true,
  };
  const recovery = desktopRecovery({
    diagnostics: { serviceUnhealthy: assert.fail }, manager, dialogs: {}, Window: class {}, locale: () => 'en-US',
    shuttingDown: () => false, publish() {}, ready() {},
  });
  const webContents = Object.assign(new EventEmitter(), {
    getURL: () => 'http://127.0.0.1:41730/projects/abc/canvas/def?panel=1',
    send: channel => trace.push(channel),
  });
  const win = Object.assign(new EventEmitter(), {
    webContents, isDestroyed: () => false, async loadURL(destination) { trace.push(destination); },
  });
  let saved = false;
  await recovery.open(win, async (action, next) => {
    trace.push('guard ' + action);
    if (saved) next();
  });
  const crash = async ms => {
    manager.onUnexpectedExit();
    await settle();
    t.mock.timers.tick(ms);
    await settle();
  };
  await crash(1_000);
  assert.deepEqual(trace, [url + '/', 'opentv:service-recovered']);
  url = 'http://127.0.0.1:50000';
  await crash(2_000);
  assert.equal(trace.at(-1), 'guard reload');
  saved = true;
  recovery.reload();
  await settle();
  assert.deepEqual(trace.slice(-3), ['guard reload', url + '/projects/abc/canvas/def?panel=1', 'opentv:service-recovered']);
  for (const event of ['will-navigate', 'will-redirect']) {
    for (const target of ['http://127.0.0.1:41730', url, 'invalid']) {
      let blocked = false;
      webContents.emit(event, { url: target, preventDefault() { blocked = true; } });
      assert.equal(blocked, target !== url);
    }
  }
  await recovery.stop();
});

async function recoveryFixture(t, prepareStorage, initialUrl) {
  const captured = [];
  const diagnostics = {
    incidentId: 'ABCD-EFGH',
    rendererGone(reason, code) { captured.push([reason, code]); },
    serviceUnhealthy() { captured.push(['health']); },
    async exportArchive(client, parent) { captured.push(['export', client, parent]); },
    async openLogs() { captured.push(['logs']); },
  };
  const windows = [];
  const trace = [];
  const appUrl = 'http://127.0.0.1:41730';
  class Window extends EventEmitter {
    destroyed = false;
    constructor(options) { super(); this.options = options; windows.push(this); }
    webContents = Object.assign(new EventEmitter(), {
      getURL: () => this.url,
      send: channel => trace.push(channel),
      setWindowOpenHandler: handler => { this.openWindow = handler; },
      async executeJavaScript() { trace.push('save'); return false; },
    });
    isDestroyed() { return this.destroyed; }
    isVisible() { return true; }
    show() {}
    async loadURL(url) { this.url = url; }
    close() {
      let blocked = false;
      this.emit('close', { preventDefault() { blocked = true; } });
      if (!blocked) this.destroy();
    }
    destroy() { if (!this.destroyed) { this.destroyed = true; this.emit('closed'); } }
    click(action) {
      let blocked = false;
      this.webContents.emit('will-navigate', {
        url: 'https://recovery.invalid/' + action, preventDefault() { blocked = true; },
      });
      assert.ok(blocked);
    }
  }
  const win = new Window();
  const dialogs = {
    async showMessageBox() { return { response: 0 }; },
    showErrorBox() { trace.push('error'); },
  };
  const started = { appUrl, managed: true };
  const manager = {
    async start() { return started; }, async stop() {}, isRunning: () => true, async healthy() { return true; },
  };
  const recovery = desktopRecovery({
    diagnostics, Window, dialogs, manager, locale: () => 'en-US', prepareStorage,
    shuttingDown: () => false, publish() {}, ready() {},
  });
  t.after(async () => {
    await recovery.stop();
  });
  const save = guardCanvasLeave(win, () => false, async () => { trace.push('discard'); return false; }, { canFlush: recovery.canFlush });
  await recovery.open(win, save, { initialUrl });
  async function fail(service = false) {
    if (service) {
      manager.start = async () => { throw new Error('offline'); };
      // Let the exit handler cancel the real probe scheduled by open().
      // Only the subsequent asynchronous restart backoff uses fake time.
      manager.onUnexpectedExit();
      t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
      for (const ms of [1000, 2000, 4000]) {
        await settle();
        t.mock.timers.tick(ms);
      }
    } else {
      for (let i = 0; i < 3; i++) {
        win.webContents.emit('render-process-gone', {}, { reason: 'oom', exitCode: 7 });
        await settle();
      }
    }
    await settle();
    assert.equal(windows.length, 2);
    return windows[1];
  }
  return { Window, win, diagnostics, captured, fail, save, trace, dialogs, manager, started, recovery };
}

for (const fallback of [false, true]) {
  const action = fallback ? 'cancelling native fallback' : 'closing the recovery page';
  test(action + ' never uncovers a dead renderer or asks it to save', async t => {
    const f = await recoveryFixture(t);
    const page = await f.fail();
    assert.deepEqual(page.options.webPreferences, { sandbox: true, contextIsolation: true, nodeIntegration: false });
    assert.deepEqual(page.openWindow(), { action: 'deny' });
    assert.match(decodeURIComponent(page.url), /Memory ran low/);
    if (fallback) page.webContents.emit('render-process-gone');
    else page.close();
    await settle();
    assert.equal(f.win.isDestroyed(), true);
    assert.deepEqual(f.trace, []);
  });

  test(action + ' keeps live edits guarded and offers an offline retry', async t => {
    const f = await recoveryFixture(t);
    const page = await f.fail(true);
    if (fallback) page.webContents.emit('render-process-gone');
    else page.close();
    await settle();
    assert.deepEqual(f.trace, ['opentv:service-offline']);
    f.win.close();
    await settle();
    assert.equal(f.win.isDestroyed(), false);
    assert.deepEqual(f.trace.slice(1), ['save', 'discard']);
    f.manager.start = async () => f.started;
    f.recovery.reload();
    await settle();
    assert.equal(f.trace.at(-1), 'opentv:service-recovered');
  });
}

test('a renderer-initiated dismissal can emit closed without close and must not leave a dead workspace', async t => {
  const f = await recoveryFixture(t);
  const page = await f.fail();
  page.destroy(); // Simulate the event sequence from window.close() in the recovery renderer.
  assert.ok(f.win.isDestroyed());
  assert.deepEqual(f.trace, []);
});

test('quit skips a dead renderer without waiting for a save timeout', async t => {
  const f = await recoveryFixture(t);
  await f.fail();
  await f.save('quit', () => f.trace.push('quit'));
  assert.deepEqual(f.trace, ['quit']);
});

test('the restart button and menu share one attempt and keep the page until ready', async t => {
  const f = await recoveryFixture(t);
  const page = await f.fail(true);
  const start = Promise.withResolvers();
  let launches = 0;
  f.manager.start = () => { launches++; return start.promise; };
  page.click('retry');
  f.recovery.reload();
  await settle();
  assert.equal(launches, 1);
  assert.ok(!page.isDestroyed());
  start.resolve(f.started);
  await settle();
  assert.ok(page.isDestroyed());
  assert.deepEqual(f.trace, ['opentv:service-recovered']);
});

test('a cancelled export after the page closes cannot display a late error', async t => {
  const f = await recoveryFixture(t);
  const page = await f.fail(true);
  const save = Promise.withResolvers();
  f.diagnostics.exportArchive = () => save.promise;
  page.click('export');
  page.close();
  save.reject(new Error('window closed'));
  await settle();
  assert.ok(!f.trace.includes('error'));
});

test('only a clean exit skips recovery for a live workspace', async t => {
  for (const reason of ['clean-exit', 'abnormal-exit', 'killed', 'crashed', 'oom', 'launch-failed', 'integrity-failure', 'memory-eviction']) {
    const f = await recoveryFixture(t);
    const load = t.mock.method(f.win, 'loadURL');
    f.win.webContents.emit('render-process-gone', {}, { reason, exitCode: 0 });
    await settle();
    assert.equal(load.mock.callCount(), reason === 'clean-exit' ? 0 : 1, reason);
    assert.deepEqual(f.captured, reason === 'clean-exit' ? [] : [[reason, 0]]);
  }
});

test('late kills from destroyed or replaced web contents cannot restart the workspace', async t => {
  for (const replaced of [false, true]) {
    const f = await recoveryFixture(t);
    const old = f.win.webContents;
    if (replaced) f.win.webContents = { ...old };
    else old.emit('destroyed');
    old.emit('render-process-gone', {}, { reason: 'killed', exitCode: 9 });
    assert.deepEqual(f.captured, []);
  }
});

test('recoverable renderer failures go to the shared reporter once per crash', async t => {
  const f = await recoveryFixture(t);
  const page = await f.fail();
  assert.deepEqual(f.captured, Array(3).fill(['oom', 7]));
  assert.match(decodeURIComponent(page.url), /oom · ABCD-EFGH/);
  page.click('export');
  await settle();
  page.click('logs');
  assert.deepEqual(f.captured.slice(3), [['export', undefined, page], ['logs']]);
});

test('three missed probes record one unhealthy service before restarting it', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const f = await recoveryFixture(t);
  f.manager.healthy = async () => false;
  for (let i = 0; i < 3; i++) {
    t.mock.timers.tick(15_000);
    await settle();
  }
  assert.deepEqual(f.captured, [['health']]);
  t.mock.timers.tick(1_000);
  await settle();
  assert.deepEqual(f.trace, ['opentv:service-recovered']);
});

test('failed sidecar retries and the native fallback keep the original incident', async t => {
  const f = await recoveryFixture(t);
  const page = await f.fail(true);
  assert.deepEqual(f.captured, []);
  assert.match(decodeURIComponent(page.url), /unavailable · ABCD-EFGH/);
  f.dialogs.showMessageBox = async (parent, options) => {
    assert.equal(parent, f.win);
    assert.match(options.detail, /ABCD-EFGH/);
    return { response: 2 };
  };
  page.webContents.emit('render-process-gone');
  await settle();
  assert.deepEqual(f.captured, [['export', undefined, f.win]]);
});

test('the offline page escapes details and only dispatches fixed actions', async t => {
  const f = await recoveryFixture(t);
  const entry = { type: 'Sidecar', reason: 'bad <tag> & example' };
  const page = showRecoveryPage(f.Window, f.dialogs, f.win, f.diagnostics, entry, 'ja-JP', assert.fail, assert.fail);
  assert.match(decodeURIComponent(page.url), /lang="ja-JP".*診断情報をエクスポート.*ログフォルダを開く/s);
  assert.match(decodeURIComponent(page.url), /bad &lt;tag&gt; &amp; example/);
  assert.match(decodeURIComponent(page.url), /default-src 'none'/);
  assert.deepEqual(page.openWindow(), { action: 'deny' });
  for (const event of ['will-redirect', 'will-attach-webview']) {
    const block = t.mock.fn();
    page.webContents.emit(event, { url: 'https://recovery.invalid/export', preventDefault: block });
    assert.equal(block.mock.callCount(), 1);
  }
  page.click('other');
  page.click('export?path=other');
  assert.deepEqual(f.captured, []);
  page.click('export');
  assert.deepEqual(f.captured, [['export', undefined, page]]);
});

test('a fresh hang while the old prompt is open gets another prompt', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const win = Object.assign(new EventEmitter(), { webContents: new EventEmitter() });
  const answer = Promise.withResolvers();
  let requests = 0;
  guardRenderer(win, {
    active: () => true, locale: () => 'ko-KR', hung() {}, reload: assert.fail, crashed: assert.fail,
    dialogs: { showMessageBox(_win, options) {
      assert.equal(options.message, '작업 공간이 응답하지 않습니다');
      requests++;
      return answer.promise;
    } }, afterCanvasSave: assert.fail,
  });
  win.emit('unresponsive');
  t.mock.timers.tick(10_000);
  win.emit('responsive');
  win.emit('unresponsive');
  t.mock.timers.tick(10_000);
  assert.equal(requests, 1);
  answer.resolve({ response: 0 });
  await settle();
  t.mock.timers.tick(10_000);
  assert.equal(requests, 2);
  win.emit('closed');
});

test('shutdown recognizes signal exits and allows a delayed exit after SIGKILL', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const manager = new DesktopSidecarManager({ appRoot: '/', projectsDir: '/' });
  const kills = [];
  const child = Object.assign(new EventEmitter(), {
    exitCode: null, signalCode: 'SIGTERM', kill(signal) { kills.push(signal); },
  });
  manager.child = child;
  const stopped = manager.stop();
  await settle();
  assert.equal(manager.child, null);
  await stopped;
  assert.deepEqual(kills, []);
  child.signalCode = null;
  manager.child = child;
  const delayed = manager.stop(100);
  t.mock.timers.tick(100);
  t.mock.timers.tick(1_000);
  child.emit('exit');
  await delayed;
  assert.deepEqual(kills, ['SIGTERM', 'SIGKILL']);
  assert.equal(manager.child, null);
});

test('a failed storage migration offers retry before the new origin can accept edits', async t => {
  let attempts = 0;
  const f = await recoveryFixture(t, async () => {
    if (++attempts === 1) throw new Error('Temporary profile lock');
  });
  assert.equal(f.win.url, undefined);
  f.recovery.reload();
  await settle();
  assert.equal(attempts, 2);
  assert.equal(f.win.url, f.started.appUrl + '/');
});

test('a storage retry still consumes the initial project target exactly once', async t => {
  let attempts = 0, consumed = 0;
  const f = await recoveryFixture(t, async () => {
    if (++attempts === 1) throw new Error('Temporary profile lock');
  }, origin => consumed++ ? origin : origin + '/projects/test-project/canvas');
  f.recovery.reload();
  await settle();
  assert.equal(f.win.url, f.started.appUrl + '/projects/test-project/canvas');
  assert.equal(consumed, 1);
});

test('legacy renderer discovery degrades safely when storage hints are unavailable', async t => {
  const view = 'export class WebContentsView { constructor({webPreferences}) { this.webContents = webPreferences.session.page; } }';
  const hooks = registerHooks({
    resolve(name, context, next) {
      return name === 'electron' ? { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(view) } : next(name, context);
    },
  });
  t.after(() => hooks.deregister());
  const { migrateRendererStorage } = await import('../src/renderer-storage.ts');
  const root = await mkdtemp(path.join(os.tmpdir(), 'opentv-renderer-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));

  for (const scenario of ['directory unavailable', 'one unreadable file', 'compacted', 'preferred hidden', 'dated third port']) {
    await t.test(scenario, async () => {
      const profile = path.join(root, scenario);
      const dir = path.join(profile, 'Local Storage', 'leveldb');
      await mkdir(path.dirname(dir), { recursive: true });
      if (scenario === 'directory unavailable') {
        await writeFile(dir, 'not a directory');
      } else {
        await mkdir(dir);
        if (scenario === 'one unreadable file') await mkdir(path.join(dir, '000001.log'));
        const ports = scenario === 'preferred hidden' ? [41730] : [41730, 49201, 49202];
        // Only origin keys survive in the synthetic table, without WAL timestamps.
        await writeFile(path.join(dir, '000002.ldb'), ports.map(p => '_http://127.0.0.1:' + p + '\0').join(''));
        if (scenario === 'dated third port') {
          await writeFile(path.join(dir, '000003.log'), 'META:http://127.0.0.1:49202\x0b\x08\x80\x80\x80\x80\x80\x80\x80\x17', 'latin1');
        }
      }

      const stores = {
        41730: { draft: 'old default', setting: 'default only' },
        49201: { draft: 'new preferred' },
        49202: { extra: 'other readable file' },
        36881: {},
      };
      if (scenario === 'dated third port') stores[49202].draft = 'dated';
      let origin;
      const page = {
        loadURL(_url, options) { origin = new URL(options.baseURLForDataURL); },
        executeJavaScript(code) {
          const store = stores[origin.port];
          const storage = Object.assign(Object.create({
            getItem(key) { return this[key] ?? null; },
            setItem(key, value) { this[key] = value; },
          }), store);
          const result = runInNewContext(code, { origin: origin.origin, localStorage: storage });
          Object.assign(store, storage);
          return result;
        },
        close() {},
      };
      const session = {
        page, storagePath: profile, flushStorageData() {},
        clearStorageData({ origin }) { stores[new URL(origin).port] = {}; },
      };
      await migrateRendererStorage(session, 'http://127.0.0.1:36881', true, 49201);
      if (scenario === 'dated third port') {
        assert.equal(stores[36881].draft, 'dated');
        assert.equal(stores[49201].draft, 'new preferred', 'an undated alternative remains available');
      } else {
        assert.equal(stores[36881].draft, 'new preferred');
      }
      assert.equal(stores[36881].setting, 'default only');
      assert.equal(stores[41730].draft, 'old default', 'do not retire an unresolved conflict');
      if (scenario === 'one unreadable file') assert.equal(stores[36881].extra, 'other readable file');
    });
  }
});
