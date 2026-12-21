import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { createSessionHealth } from '../src/sessionHealth.ts';
import { observeHome } from '../src/firstFrame.ts';

export function testLaunchTracking(desktopFixture) {
  test('a splash crash and interrupted navigation share a single fatal startup path', async t => {
    const splash = Promise.withResolvers();
    const f = await desktopFixture(t, 'linux', false, 'silent', {}, 'system', { splash });
    f.window.webContents.emit('render-process-gone', {}, { reason: 'crashed', exitCode: 1 });
    splash.reject(new Error('ERR_ABORTED'));
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(f.navigations, []);
    assert.deepEqual(f.healthEvents.map(item => item.outcome), ['failure']);
    assert.deepEqual(f.actions, ['flush:1000', 'stop', 'quit']);
    assert.equal(f.dialogs.length, 1);
    assert.match(f.dialogs[0].detail, /Incident ID/);
  });

  const link = 'opendesign-tv://open?project=proj-12345678';
  const settle = () => new Promise(resolve => setImmediate(resolve));

  test('cold launch on an existing profile includes initial protocol navigation only once', async t => {
    const f = await desktopFixture(t, 'win32', false, 'silent', {}, 'system', { argv: ['app', link] });
    f.window.emit('ready-to-show');
    assert.deepEqual(f.healthEvents.map(e => [e.launch_type, e.startup_type]), [['cold', 'warm']]);
    assert.equal(f.launches.length, 1);
  });

  test('warm Mac Dock reopen waits for the new window and preserves the process session', async t => {
    const f = await desktopFixture(t, 'darwin', false, 'silent');
    f.window.emit('ready-to-show');
    const marker = await readFile(f.marker, 'utf8');
    const closed = once(f.window, 'closed');
    f.window.close();
    await closed;
    f.app.emit('activate');
    f.app.emit('activate');
    await settle();
    assert.equal(f.healthEvents.length, 1);
    f.window.emit('ready-to-show');
    f.app.emit('activate');
    assert.deepEqual(f.healthEvents.map(e => e.launch_type), ['cold', 'warm']);
    assert.equal(await readFile(f.marker, 'utf8'), marker);
    assert.equal(f.launches.length, 1);
    f.app.emit('quit');
    const next = await desktopFixture(t, 'darwin', false, 'silent', {}, 'system', { previousHome: f.home });
    assert.deepEqual(next.healthEvents.map(e => [e.event, e.status, e.launch_type]),
      [['desktop_session_ended', 'exited', undefined]]);
    assert.ok(f.healthEvents.every(e => e.sessionId === JSON.parse(marker).sessionId));
    assert.equal(next.healthEvents[0].sessionId, JSON.parse(marker).sessionId);
  });

  for (const [name, platform, activate] of [
    ['deep link', 'darwin', f => f.app.emit('open-url', { preventDefault() {} }, link)],
    ['second instance', 'win32', f => f.app.emit('second-instance', {}, ['app'], '')],
    ['forwarded link', 'win32', f => f.app.emit('second-instance', {}, ['app', link], '')],
    ['hidden window', 'linux', f => f.app.emit('activate')],
  ]) {
    test('warm activation counts one background transition for ' + name, async t => {
      const f = await desktopFixture(t, platform, false, 'silent');
      f.window.emit('ready-to-show');
      f.window.emit('blur');
      f.window.emit('focus');
      f.app.emit('browser-window-focus');
      assert.equal(f.healthEvents.length, 1);
      for (let i = 1; i <= 2; i++) {
        if (name === 'hidden window') f.window.hide();
        else f.window.emit('blur');
        activate(f);
        await settle();
        assert.equal(f.healthEvents.length, i + 1);
        f.app.emit('activate');
        await settle();
        f.app.emit('browser-window-focus');
        assert.equal(f.healthEvents.length, i + 1);
        const warm = f.healthEvents[i];
        assert.equal(warm.event, 'desktop_launch_finished');
        assert.equal(warm.launch_type, 'warm');
        assert.equal(warm.outcome, 'success');
        assert.equal(warm.sessionId, f.healthEvents[0].sessionId);
        assert.equal(warm.duration_ms, undefined);
        assert.equal(warm.home_interactive_ms, undefined);
      }
      assert.equal(f.launches.length, 1);
    });
  }

  test('warm activation during the first-frame wait sends cold first and honors opt-out', async t => {
    const startup = { frame: Promise.withResolvers(), channel: 'none' };
    const f = await desktopFixture(t, 'linux', false, 'silent', {}, 'system', startup);
    f.window.emit('ready-to-show');
    assert.deepEqual(f.healthEvents, []);
    const wake = () => {
      f.window.emit('blur');
      f.app.emit('second-instance', {}, ['app'], '');
    };
    wake();
    assert.deepEqual(f.healthEvents.map(e => e.launch_type), ['cold', 'warm']);
    startup.frame.resolve(true);
    await settle();
    startup.active = false;
    wake();
    startup.active = true;
    wake();
    assert.deepEqual(f.healthEvents.map(e => e.launch_type), ['cold', 'warm']);
    await assert.rejects(readFile(f.marker), { code: 'ENOENT' });
  });

  test('warm protocol reopen joins load after reveal and queued focus only once', async t => {
    const startup = {};
    const f = await desktopFixture(t, 'darwin', false, 'silent', {}, 'system', startup);
    f.window.emit('ready-to-show');
    const closed = once(f.window, 'closed');
    f.window.close();
    await closed;
    startup.load = Promise.withResolvers();
    const previous = f.window;
    f.app.emit('open-url', { preventDefault() {} }, link);
    // The canvas leave guard loads before the replacement window is constructed.
    await settle();
    assert.notEqual(f.window, previous);
    f.window.emit('ready-to-show');
    await settle();
    assert.equal(f.healthEvents.length, 1);
    startup.load.resolve();
    await settle();
    assert.equal(f.navigations.at(-1), 'http://localhost/projects/proj-12345678/canvas');
    assert.deepEqual(f.healthEvents.map(e => e.launch_type), ['cold', 'warm']);
  });

  test('warm restore and delayed macOS refocus report only on actual focus', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const f = await desktopFixture(t, 'darwin', false, 'silent');
    f.window.emit('ready-to-show');
    f.window.emit('blur');
    f.window.isMinimized = () => true;
    f.window.restore = () => {
      f.window.isMinimized = () => false;
      f.window.emit('restore');
    };
    f.window.focus = () => {};
    f.app.emit('activate');
    assert.equal(f.healthEvents.length, 1);
    f.window.emit('focus');
    t.mock.timers.tick(150);
    f.window.emit('focus');
    assert.deepEqual(f.healthEvents.map(e => e.launch_type), ['cold', 'warm']);
  });

  test('loads the observer only after navigation and preserves launch if the chunk fails', async t => {
    const load = Promise.withResolvers();
    let attempts = 0;
    const firstFrame = () => { attempts++; throw new Error('chunk unavailable'); };
    const f = await desktopFixture(t, 'linux', false, 'silent', {}, 'system', { firstFrame, load });
    assert.equal(attempts, 0);
    f.window.emit('ready-to-show');
    load.resolve();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(attempts, 1);
    assert.deepEqual(f.launches, []);
    assert.deepEqual(f.healthEvents.map(e => [e.event, e.outcome, e.home_interactive_ms]),
      [['desktop_launch_finished', 'success', undefined]]);
    await desktopFixture(t, 'linux', false, 'silent', {}, 'system', { firstFrame, active: false });
    assert.equal(attempts, 1);
  });

  test('includes initial chunk loading in the frame deadline', async t => {
    const observed = [];
    const clock = { now: () => performance.now() - 30_001 };
    const f = await desktopFixture(t, 'linux', false, 'silent', {}, 'system', { clock, observed });
    f.window.emit('ready-to-show');
    assert.deepEqual(observed, []);
    assert.deepEqual(f.launches, []);
    assert.equal(f.healthEvents.length, 1);
    assert.equal(f.healthEvents[0].home_interactive_ms, undefined);
  });

  test('recognizes a direct canvas first frame without visiting home', async () => {
    const visible = await observeHome({ webContents: {
      executeJavaScript: code => runInNewContext(code, {
        document: {
          body: {},
          querySelector: (selector) => selector.includes('.react-flow') ? { getClientRects: () => [1] } : null,
        },
        MutationObserver: class { observe() {} disconnect() {} },
        requestAnimationFrame: (callback) => queueMicrotask(callback),
        setTimeout: (callback) => setTimeout(callback, 100), clearTimeout,
      }),
    } });
    assert.equal(visible, true);
  });

  test('recovers a crashed candidate once with the original test version and session after upgrade', async t => {
    const dir = await mkdtemp(join(tmpdir(), 'opentv-candidate-crash-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const events = [];
    const tracker = {
      isActive: () => true, flush: async () => null,
      capture: (event, props, ctx) => events.push({ event, ...props, sessionId: ctx.sessionId }),
    };
    const start = version => createSessionHealth(tracker, dir, version, 'candidate');
    const first = start('v0.1.3-test.27');
    first.windowRevealed();
    first.loaded();
    first.rendererGone('crashed');
    const next = start('0.1.4-test.1');
    await next.recovered;
    next.end();
    await start('0.1.4-test.2').recovered;
    assert.deepEqual(events.map(e => e.event), ['desktop_launch_finished', 'desktop_session_ended']);
    assert.ok(events[0].sessionId);
    for (const event of events) {
      assert.equal(event.current_version, '0.1.3-test.27');
      assert.equal(event.release_channel, 'candidate');
      assert.equal(event.sessionId, events[0].sessionId);
    }
    assert.equal(events[1].status, 'crashed');
  });

  test('keeps official test versions across candidate launches without forwarding arbitrary labels', async t => {
    const dir = await mkdtemp(join(tmpdir(), 'opentv-candidate-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const versions = [];
    const tracker = {
      isActive: () => true, flush: async () => null,
      capture: (_event, props) => versions.push(props?.current_version),
    };
    const start = (version) => createSessionHealth(tracker, dir, version, 'candidate');
    const first = start('0.1.3-test.3');
    first.windowRevealed();
    first.loaded();
    first.end();
    const next = start('v0.1.4-test.1');
    await next.recovered;
    next.end();
    assert.deepEqual(versions, ['0.1.3-test.3', '0.1.3-test.3']);
    await start('0.1.4-test.1+private').failed(new Error());
    assert.doesNotMatch(JSON.stringify(versions), /private/);
  });

  test('the protocol launch observes the destination document after queued navigation', async t => {
    const observed = [];
    const f = await desktopFixture(t, 'linux', false, 'silent', {}, 'system', {
      observed, argv: ['app', 'opendesign-tv://open?project=proj-12345678'],
    });
    f.window.emit('ready-to-show');
    assert.deepEqual(observed, ['http://localhost/projects/proj-12345678/canvas']);
    assert.equal(f.healthEvents.length, 1);
    assert.equal(f.launches.length, 1);
    assert.equal(f.healthEvents[0].home_interactive_ms, f.launches[0].home_interactive_ms);
  });

  test('activation and first paint share the original 30-second observation deadline', async () => {
    for (const elapsed of [29_999, 30_001]) {
      let ms = 0;
      const activation = Promise.withResolvers();
      const observation = observeHome({ webContents: {
        async executeJavaScript() { return true; },
      } }, activation.promise, ms, () => ms);
      ms = elapsed;
      activation.resolve();
      assert.equal(await observation, elapsed < 30_000);
    }
  });

  test('checks again when React reveals a previously hidden canvas', async () => {
    let visible = false;
    const result = await observeHome({ webContents: {
      executeJavaScript: code => runInNewContext(code, {
        document: {
          body: {},
          querySelector: () => ({ getClientRects: () => visible ? [1] : [] }),
        },
        MutationObserver: class {
          constructor(check) { this.check = check; }
          observe(_body, options) {
            setImmediate(() => {
              visible = true;
              if (options.attributes) this.check();
            });
          }
          disconnect() {}
        },
        requestAnimationFrame: queueMicrotask,
        setTimeout: callback => setTimeout(callback, 100), clearTimeout,
      }),
    } });
    assert.equal(result, true);
  });

  test('stable direct launch joins the first frame once, even when the window appeared first', async t => {
    const frame = Promise.withResolvers();
    const f = await desktopFixture(t, 'win32', false, 'silent', {}, 'system', {
      frame, argv: ['app', '--open-project=proj-12345678', '--open-canvas=canvas-1'],
    });
    assert.deepEqual(f.navigations, ['http://localhost/projects/proj-12345678/canvas/canvas-1']);
    f.window.emit('ready-to-show');
    assert.equal(JSON.parse(await readFile(f.marker, 'utf8')).state, 'running');
    frame.resolve(true);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.healthEvents.length, 1);
    const [launch] = f.healthEvents;
    assert.equal(launch.event, 'desktop_launch_finished');
    assert.equal(launch.release_channel, 'stable');
    assert.equal(launch.current_version, '0.1.0');
    assert.equal(launch.startup_type, 'warm');
    assert.equal(typeof launch.home_interactive_ms, 'number');
    assert.equal(launch.home_interactive_ms, f.launches[0].home_interactive_ms);
  });

  test('recovers a successful launch interrupted while waiting for a frame, exactly once', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const dir = await mkdtemp(join(tmpdir(), 'opentv-interrupted-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const events = [];
    const tracker = {
      isActive: () => true, flush: async () => null,
      capture: (event, facts, ctx) => events.push({ event, ...facts, session: ctx.sessionId }),
    };
    let ms = 10;
    const start = () => createSessionHealth(tracker, dir, '0.1.4', 'stable', { elapsed: () => ms, warm: true });
    const first = start();
    first.electronReady();
    first.sidecarReady();
    first.windowRevealed();
    ms = 20;
    first.loaded(() => new Promise(() => {}));
    assert.deepEqual(events, []);
    for (let i = 0; i < 2; i++) {
      const next = start();
      await next.recovered;
      next.end();
    }
    assert.deepEqual(events.map(e => e.event), ['desktop_launch_finished', 'desktop_session_ended']);
    assert.equal(events[0].session, events[1].session);
    assert.equal(events[0].outcome, 'success');
    assert.equal(events[0].startup_type, 'warm');
    assert.equal(events[0].launch_type, 'cold');
    assert.equal(events[0].duration_ms, 20);
    assert.equal(events[0].window_revealed_ms, 10);
    assert.equal(events[0].home_interactive_ms, undefined);
  });

  test('a late frame cannot duplicate a timed-out launch across restart', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const dir = await mkdtemp(join(tmpdir(), 'opentv-timeout-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const events = [];
    const tracker = {
      isActive: () => true, flush: async () => null,
      capture: event => events.push(event),
    };
    const start = () => createSessionHealth(tracker, dir, '0.1.4', 'stable');
    const frame = Promise.withResolvers();
    const first = start();
    first.windowRevealed();
    first.loaded(() => frame.promise);
    t.mock.timers.tick(10_000);
    assert.deepEqual(events, ['desktop_launch_finished']);
    frame.resolve(20_000);
    await frame.promise;
    const next = start();
    await next.recovered;
    next.end();
    assert.deepEqual(events, ['desktop_launch_finished', 'desktop_session_ended']);
  });

  test('quitting a candidate flushes the pending launch without an updater', async t => {
    const quit = Promise.withResolvers();
    const f = await desktopFixture(t, 'linux', false, 'silent', {}, 'system', {
      channel: 'none', frame: Promise.withResolvers(), quit,
    });
    f.window.emit('ready-to-show');
    f.app.emit('before-quit', { preventDefault() {} });
    await quit.promise;
    assert.deepEqual(f.healthEvents.map(e => e.outcome), ['success']);
    assert.deepEqual(f.actions.slice(-3), ['flush:1000', 'stop', 'quit']);
    assert.equal(f.actions.filter(action => action === 'flush:1000').length, 1);
  });

  test('an unresponsive renderer cannot lose a launch or report it twice on quit', async t => {
    const frame = Promise.withResolvers();
    const f = await desktopFixture(t, 'linux', false, 'silent', {}, 'system', { frame });
    f.window.emit('ready-to-show');
    f.app.emit('quit');
    frame.resolve(true);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.healthEvents.length, 1);
    assert.equal(f.healthEvents[0].startup_type, 'cold');
    assert.equal(f.healthEvents[0].outcome, 'success');
    assert.equal(f.healthEvents[0].home_interactive_ms, undefined);
  });

  test('the first home frame is measured once even if the update module is late', async t => {
    const tracking = Promise.withResolvers();
    const f = await desktopFixture(t, 'darwin', false, 'silent', {}, 'system', { tracking });
    assert.deepEqual(f.navigations, ['http://localhost/']);
    assert.deepEqual(f.launches.map(item => item.event), ['desktop_startup']);
    assert.ok(f.launches[0].home_interactive_ms >= f.launches[0].window_shown_ms);
    tracking.resolve({ createUpdateTracking: () => ({ report() {}, flush() {} }) });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.launches.length, 1);
  });
}
