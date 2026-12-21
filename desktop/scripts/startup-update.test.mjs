import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createShutdown } from '../src/shutdown.ts';
import { createUpdateTracking } from '../src/updateTracking.ts';
import { splashUrl } from '../src/startup.ts';

async function setup(t) {
  const { startupInstall, CachedNsisUpdater } = await import('../src/startupUpdate.ts');
  const profile = await mkdtemp(join(tmpdir(), 'startup nsis '));
  t.after(() => rm(profile, { recursive: true, force: true }));
  const cache = join(profile, 'cache');
  const pending = join(cache, 'pending');
  await mkdir(pending, { recursive: true });
  const target = '1.2.3';
  const current = '1.2.2';
  const fileName = 'OpenDesign-TV-1.2.3-win-x64-setup.exe';
  const bytes = Buffer.from('signed fixture');
  const sha512 = createHash('sha512').update(bytes).digest('base64');
  const installer = join(pending, fileName);
  const marker = join(pending, 'update-info.json');
  await writeFile(installer, bytes);
  await writeFile(marker, JSON.stringify({ fileName, sha512, isAdminRightsRequired: false }));
  const appUpdateConfigPath = join(profile, 'app-update.yml');
  await writeFile(appUpdateConfigPath, 'publisherName: [Fixture]\nupdaterCacheDirName: cache');
  const events = [], calls = [];
  const fixture = {
    current, profile, cache, channel: 'stable', arch: 'x64', args: [], appUpdateConfigPath,
    feed: { version: target, files: [{ url: target + '/' + fileName, sha512 }] },
    idle: async () => true, perUser: async () => true, policy: async () => ({}), livePolicy: () => ({}),
    interrupted: () => false, show: async () => { calls.push('transition'); },
    report: event => events.push(event),
    create() {
      const client = new CachedNsisUpdater(null, {
        isPackaged: true, version: current, appUpdateConfigPath, userDataPath: profile, baseCachePath: profile,
        whenReady: async () => {}, onQuit: assert.fail,
      });
      client.logger = null;
      Object.defineProperty(client, 'netSession', { value: { webRequest: { onBeforeRequest() {} } } });
      client.httpExecutor = { request: async () => { calls.push('feed'); return JSON.stringify(fixture.feed); } };
      client.verifyUpdateCodeSignature = async (names, path) => {
        assert.deepEqual(names, ['Fixture']);
        assert.equal(path, installer);
        calls.push('signature');
        return null;
      };
      return client;
    },
    async commit(staged, guard) {
      const shutdown = createShutdown(async () => { calls.push('stop'); }, stage => {
        assert.equal(stage, staged);
        calls.push('install');
      }, assert.fail, { report: fixture.report, flush: async () => { calls.push('flush'); }, staged: () => undefined });
      return shutdown.installOnStartup(staged, guard);
    },
  };
  return { fixture, events, calls, installer, marker, run: () => startupInstall(fixture) };
}

test('startup verifies the previous pending cache without downloading or arming quit and commits once', async t => {
  const { fixture, calls, events, run } = await setup(t);
  assert.equal(await run(), true);
  assert.deepEqual(calls, ['transition', 'feed', 'signature', 'flush', 'stop', 'install']);
  assert.deepEqual(events, [{ type: 'install_started', target: '1.2.3', mode: 'startup' }]);
  assert.equal(await run(), false);
  assert.equal(events.at(-1).reason, 'already_attempted');
  assert.equal(calls.filter(x => x === 'install').length, 1);
  assert.ok(JSON.parse(await readFile(join(fixture.cache, 'pending', 'update-info.json'), 'utf8')).sha512);
});

for (const [name, mutate, reason] of [
  ['same version', f => { f.current = '1.2.3'; }, 'not_newer'],
  ['downgrade', f => { f.current = '2.0.0'; }, 'not_newer'],
  ['withdrawn', f => { f.feed.version = '1.2.4'; f.feed.files[0].url = f.feed.files[0].url.replaceAll('1.2.3', '1.2.4'); }, 'withdrawn'],
  ['replaced', f => { f.feed.files[0].sha512 = Buffer.alloc(64).toString('base64'); }, 'withdrawn'],
  ['rollout', f => { f.feed.stagingPercentage = 0; }, 'withdrawn'],
  ['admin feed', f => { f.feed.files[0].isAdminRightsRequired = true; }, 'verification'],
  ['busy sidecar', f => { f.idle = async () => false; }, 'busy'],
  ['missing policy', f => { f.policy = async () => undefined; }, 'policy'],
  ['late policy', f => { f.livePolicy = () => ({ killSwitches: { autoUpdateDownload: false } }); }, 'policy'],
  ['machine install', f => { f.perUser = async () => false; }, 'elevation'],
  ['deep link', f => { f.args = ['--', 'opendesign-tv://open?project=x']; }, 'launch_args'],
  ['file', f => { f.args = ['C:\\work.odtv']; }, 'launch_args'],
  ['project', f => { f.args = ['--open-project=x']; }, 'launch_args'],
  ['late activation', f => { f.interrupted = () => true; }, 'launch_args'],
  ['kill switch', f => { f.policy = async () => ({ killSwitches: { autoUpdateDownload: false } }); }, 'policy'],
  ['signed minimum', f => { f.policy = async () => ({ minAppVersion: '1.2.4' }); }, 'policy'],
  ['live minimum', f => { f.livePolicy = () => ({ minAppVersion: '1.2.4' }); }, 'policy'],
  ['feed minimum', f => { f.feed.minVersion = '1.2.4'; }, 'policy'],
  ['offline', f => { const create = f.create; f.create = () => { const updater = create(); updater.checkForUpdates = async () => { throw Error('offline'); }; return updater; }; }, 'offline'],
  ['corrupt payload', (_, path) => writeFile(path, 'tampered'), 'verification'],
  ['publisher mismatch', f => { const create = f.create; f.create = () => {
    const updater = create(); updater.verifyUpdateCodeSignature = async () => 'wrong'; return updater;
  }; }, 'verification'],
]) test('startup skips ' + name, async t => {
  const { fixture, events, calls, installer, run } = await setup(t);
  await mutate(fixture, installer);
  assert.equal(await run(), false);
  assert.equal(events.at(-1)?.reason, reason);
  assert.ok(!calls.includes('install'));
});

test('startup feed timeout cannot install when the check eventually finishes', async t => {
  const { fixture, calls, events, run } = await setup(t);
  const pending = Promise.withResolvers();
  const client = fixture.create();
  client.checkForUpdates = () => pending.promise;
  fixture.create = () => client;
  fixture.timeout = 10;
  assert.equal(await run(), false);
  pending.resolve({ isUpdateAvailable: true, updateInfo: fixture.feed });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(events.at(-1).reason, 'offline');
  assert.ok(!calls.includes('install'));
});

test('startup replay observes a failed handoff as not_applied, even on a later successful upgrade', async t => {
  const { fixture, run } = await setup(t);
  const events = [];
  const tracker = {
    isActive: () => true, capture: (name, data) => events.push({ name, ...data }),
    flush: async () => ({ status: 'confirmed' }),
  };
  const launch = version => createUpdateTracking('', fixture.profile, version, tracker);
  fixture.report = launch(fixture.current).report;
  assert.equal(await run(), true);
  const failed = launch(fixture.current);
  await failed.flush();
  fixture.failedStartup = failed.failedStartup;
  assert.ok(fixture.failedStartup.has('1.2.3'));
  await launch('1.2.3').flush();
  assert.deepEqual(events.map(e => [e.name, e.install_mode, e.error_category]), [
    ['desktop_update_install_started', 'startup', undefined],
    ['desktop_update_install_finished', 'startup', 'not_applied'],
  ]);
  assert.equal(await run(), false);
});

test('update splash has a distinct message in each supported locale', () => {
  for (const locale of ['en-US', 'zh-CN', 'ja-JP', 'ko-KR']) {
    const text = decodeURIComponent(splashUrl(false, locale, true)).match(/<span>(.+?)<\/span>/)[1];
    assert.ok(text && text !== 'undefined');
    assert.ok(!decodeURIComponent(splashUrl(false, locale)).includes(text));
  }
});

test('startup keeps a failed attempt out of the normal updater and rejects concurrent claims', async t => {
  const { fixture, events, calls, run } = await setup(t);
  let competing;
  const commit = fixture.commit;
  fixture.commit = (staged, claim) => {
    assert.equal(staged.updater.autoDownload, false);
    assert.equal(staged.updater.autoInstallOnAppQuit, false);
    competing = claim;
    return commit(staged, claim);
  };
  assert.equal(await run(), true);
  assert.equal(competing(), false);
  assert.equal(events.at(-1).reason, 'already_attempted');
  assert.equal(calls.filter(x => x === 'install').length, 1);
});

test('a late activation during the drain cancels the attempt without consuming it', async t => {
  const { fixture, events, calls, run } = await setup(t);
  let interrupted = false;
  fixture.interrupted = () => interrupted;
  const commit = fixture.commit;
  fixture.commit = (staged, claim) => {
    interrupted = true;
    return commit(staged, claim);
  };
  assert.equal(await run(), false);
  assert.ok(!calls.includes('stop'));
  assert.equal(events.at(-1).reason, 'launch_args');
  interrupted = false;
  fixture.commit = commit;
  assert.equal(await run(), true);
});

test('Program Files cannot be authorized by HKCU, even for an elevated process', async () => {
  const { perUserInstallation } = await import('../src/startupUpdate.ts');
  for (const variable of ['ProgramFiles', 'ProgramFiles(x86)', 'ProgramW6432']) {
    assert.equal(await perUserInstallation('C:\\PROGRAM FILES\\OpenTV\\OpenTV.exe', { [variable]: 'C:\\Program Files' }, false), false);
  }
});

export function testStartupWindows(desktopFixture) {
  function launch(t, finishUpdate, options = {}, env = {}, platform = 'win32') {
    return desktopFixture(t, platform, false, 'silent', { LOCALAPPDATA: 'C:\\Local', ...env }, 'en-US', {
      mocks: {
        'node:fs': { ...fs, existsSync: file => file.endsWith('update-info.json') || fs.existsSync(file) },
        './startupUpdate.ts': { finishUpdate },
      }, ...options,
    });
  }

  test('a second instance cannot claim the cache or open a window before the owner decides', async t => {
    const forwarded = await launch(t, assert.fail, { lock: false });
    assert.deepEqual(forwarded, { forwarded: undefined });
    let probes = 0;
    let electron;
    const owner = await launch(t, async probe => {
      probes++;
      assert.equal(probe.interrupted(), false);
      electron.app.emit('second-instance', {}, ['OpenTV.exe', '--open-project=restore'], '');
      assert.ok(probe.interrupted());
      return false;
    }, { onImport(id) { if (id === './nativeWindow.ts') assert.equal(probes, 1); },
      loadModule(id, value) { if (id === 'electron') electron = value; } });
    assert.equal(probes, 1);
    assert.equal(owner.starts, 1);
    assert.ok(owner.navigations.some(url => url.endsWith('/projects/restore/canvas')));
  });

  test('a packaged cold start skips the probe on Mac, portable Windows and disabled channels', async t => {
    for (const [platform, channel, env] of [
      ['darwin', 'stable', {}], ['win32', 'none', {}],
      ['win32', 'stable', { PORTABLE_EXECUTABLE_FILE: 'OpenTV.exe' }],
      ['win32', 'stable', { PORTABLE_EXECUTABLE_DIR: 'C:\\temp' }],
    ]) {
      let probes = 0;
      const app = await launch(t, () => { probes++; }, { channel }, env, platform);
      assert.equal(probes, 0);
      assert.ok(app.window);
    }
  });
}

test('an unapplied quit receipt permits one startup retry and successful startup confirmation', async t => {
  const { fixture, run } = await setup(t);
  const events = [];
  const tracker = {
    isActive: () => true, capture: (name, data) => events.push({ name, ...data }),
    flush: async () => ({ status: 'confirmed' }),
  };
  await writeFile(join(fixture.profile, 'pending-update.json'), JSON.stringify({ target: '1.2.3', mode: 'quit' }));
  const tracking = createUpdateTracking('', fixture.profile, fixture.current, tracker);
  await tracking.flush();
  assert.equal(events[0].error_category, 'not_applied');
  fixture.failedStartup = tracking.failedStartup;
  fixture.report = tracking.report;
  assert.equal(await run(), true);
  await createUpdateTracking('', fixture.profile, '1.2.3', tracker).flush();
  assert.equal(events.at(-1).install_mode, 'startup');
  assert.equal(events.at(-1).outcome, 'success');
});

test('an unwritable attempt marker prevents the handoff', async t => {
  const { fixture, events, calls, run } = await setup(t);
  fixture.profile = join(fixture.profile, 'missing');
  assert.equal(await run(), false);
  assert.equal(events.at(-1).reason, 'storage');
  assert.ok(!calls.includes('stop'));
});

test('startup uses silent NSIS and forced relaunch and recovers a synchronous rejection', async t => {
  const { afterCommit } = await import('../src/updateRelaunch.ts');
  const { fixture, run } = await setup(t);
  const calls = [];
  fixture.commit = async (staged, claim) => {
    assert.ok(claim());
    staged.updater.quitAndInstall = (...args) => { calls.push(args); throw new Error('rejected'); };
    afterCommit(fixture.profile, { relaunch() { calls.push('relaunch'); }, quit() { calls.push('quit'); } }, staged, []);
    return true;
  };
  assert.equal(await run(), true);
  assert.deepEqual(calls, [[true, true], 'relaunch', 'quit']);
  assert.equal(await run(), false);
});

test('startup drains a stop failure before reopening, even when the last flush rejects', async t => {
  for (const reject of [false, true]) {
    const { fixture, calls, run } = await setup(t);
    const shutdown = createShutdown(async () => {
      calls.push('stop');
      throw new Error('stop failed');
    }, stage => {
      assert.equal(stage, null);
      calls.push('reopen');
    }, assert.fail, {
      staged: () => undefined,
      report(event) {
        assert.equal(event.mode, 'startup');
        assert.equal(event.outcome, 'failure');
        calls.push(event.type);
      },
      async flush() {
        calls.push('flush');
        if (reject && calls.includes('stop')) throw new Error('offline');
      },
    });
    fixture.commit = shutdown.installOnStartup;
    assert.equal(await run(), true);
    assert.deepEqual(calls.slice(3), ['flush', 'stop', 'install_finished', 'flush', 'reopen']);
    assert.equal(await run(), false);
  }
});
