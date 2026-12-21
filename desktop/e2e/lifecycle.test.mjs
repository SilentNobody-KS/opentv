import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { spawn, spawnSync } from 'node:child_process';
import { mkdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { resolveIsolatedDesktopHome } from '../../server/config-path.ts';
import { readPersistedDesktopPreferences } from '../src/preferences.ts';
import { checkMacUser, detach, installMacBundle, mediaEnv, profilePaths, readRuntime, tempDirectory, verifyInstalledWindow } from './lifecycle.mjs';

async function workspace(t) {
  const dir = await tempDirectory('desktop-lifecycle-');
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

for (const [apiEnv, channel, isolated] of [
  ['prod', 'stable', undefined],
  ['prod', 'none', undefined],
  ['prod', 'test', 'prod'],
  ['test', 'none', 'test'],
  ['test', 'test', 'test'],
]) {
  test(`installed ${apiEnv} API / ${channel} channel seeds the profile read at startup`, async t => {
    const home = await workspace(t);
    const { config, runtime } = profilePaths(home, apiEnv, channel);
    const root = join(home, '.opentv');
    const profile = isolated && join(root, 'desktop-candidate', isolated);
    assert.equal(runtime, join(profile ?? root, 'runtime.json'));
    assert.equal(config, join(profile ?? home, 'config.json'));
    const generic = join(home, 'config.json');
    if (isolated) await writeFile(generic, JSON.stringify({ settings: { locale: 'zh-CN' } }));
    await mkdir(dirname(config), { recursive: true });
    await writeFile(config, JSON.stringify({ settings: { locale: 'en-US', theme: 'light' } }));
    const build = apiEnv === 'test' ? { candidate: { home: profile } } : { testChannel: channel === 'test' };
    const prefs = readPersistedDesktopPreferences({
      candidateHome: resolveIsolatedDesktopHome(build, home),
      env: { OPENTV_CONFIG_PATH: generic },
    });
    assert.deepEqual(prefs, { locale: 'en-US', theme: 'light' });
  });
}

test('temporary installs under a symlink use the sidecar’s canonical paths', async t => {
  const dir = await workspace(t);
  const target = join(dir, 'private', 'var');
  const alias = join(dir, 'var');
  await mkdir(target, { recursive: true });
  await symlink(target, alias, 'junction');
  const install = await tempDirectory('安装 测试', alias);
  assert.equal(install, await realpath(install));
  assert.ok(install.startsWith(target));
});

test('media programs get the Windows system and temp directories but no PATH lookup', () => {
  const system = { SystemRoot: 'C:\\Windows', WINDIR: 'C:\\Windows', TEMP: 'C:\\临时 files', TMP: 'D:\\tmp' };
  const env = { ...system, Path: 'system tools', OTHER: 'irrelevant' };
  assert.deepEqual(mediaEnv('home', 'win32', env), { ...system, HOME: 'home', PATH: '' });
  assert.deepEqual(mediaEnv('home', 'linux', env), { HOME: 'home', PATH: '' });
});

test('detach retries a busy mount and forces only as a last resort, surfacing failure', async () => {
  for (const failures of [0, 1, 2, 3, 4]) {
    const calls = [];
    const attempt = detach('mount', (command, args) => {
      calls.push([command, ...args]);
      if (calls.length <= failures) throw Error('busy');
    }, async () => {});
    if (failures === 4) await assert.rejects(attempt, /busy/);
    else await attempt;
    assert.deepEqual(calls, [
      ...Array(Math.min(failures + 1, 3)).fill(['hdiutil', 'detach', 'mount']),
      ...(failures >= 3 ? [['hdiutil', 'detach', '-force', 'mount']] : []),
    ]);
  }
});

test('Mac upgrade rejects an existing profile, running app or failed process lookup', async t => {
  const dir = await workspace(t);
  checkMacUser(dir, () => ({ status: 1 }));
  for (const status of [0, 2]) assert.throws(() => checkMacUser(dir, () => ({ status })));
  await mkdir(join(dir, 'Library/Application Support/OpenTV'), { recursive: true });
  assert.throws(() => checkMacUser(dir, () => ({ status: 1 })), /Existing OpenTV/);
});

test('runtime waits for a complete record from the expected sidecar', async t => {
  const dir = await workspace(t);
  const origin = 'http://127.0.0.1:34567';
  const valid = { origin, managedBy: 'desktop-sidecar', pid: 1234 };
  await Promise.all(['', '{', JSON.stringify({ ...valid, origin: 'stale' })].map(async (initial, i) => {
    const file = join(dir, i + '.json');
    if (initial) await writeFile(file, initial);
    const reading = readRuntime(file, origin);
    await writeFile(file, JSON.stringify(valid));
    assert.deepEqual(await reading, valid);
  }));
});

test('installed Windows smoke checks the protocol with only a Chromium page', async () => {
  const calls = [];
  const page = {
    getByTestId(id) { return { waitFor: async () => calls.push(id) }; },
    evaluate: async () => ({ appVersion: '1.0.0', projectsDir: 'projects' }),
  };
  const options = { version: '1.0.0', projectsDir: 'projects', windows: action => calls.push(action) };
  await verifyInstalledWindow(page, options);
  assert.deepEqual(calls, ['home-view', 'VerifyProtocol']);
  await verifyInstalledWindow(page, { ...options, isPublic: true });
  assert.deepEqual(calls, ['home-view', 'VerifyProtocol', 'home-view']);
  await assert.rejects(verifyInstalledWindow(page, {
    ...options, windows() { throw new Error('Wrong update protocol command'); },
  }), /Wrong update protocol command/);
});

test('Windows driver handles empty hives, synchronous NSIS results and staged installers', async t => {
  const file = fileURLToPath(new URL('./windows.test.ps1', import.meta.url));
  const result = spawnSync('pwsh', ['-NoProfile', '-File', file, await workspace(t)], { encoding: 'utf8', timeout: 30_000 });
  if (process.platform !== 'win32' && result.error?.code === 'ENOENT') return t.skip('PowerShell 7 unavailable');
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stdout + result.stderr);
});

test('Windows upgrade distinguishes the installed baseline, candidate and prerelease', async () => {
  const { windowsInstalledVersion } = await import('./upgrade-driver.mjs');
  const read = (ProductVersion, FileVersion) => windowsInstalledVersion({ ProductVersion, FileVersion });
  assert.equal(read('0.1.3.0', '0.1.3'), '0.1.3');
  assert.equal(read('0.1.4.0', '0.1.4'), '0.1.4');
  assert.equal(read('0.1.4.0', '0.1.4-test.2'), '0.1.4-test.2');
  assert.equal(read('1.2.0', '1.2.0.0'), '1.2.0');
  assert.equal(read('1.2.0.0', '1.2.0-test.0'), '1.2.0-test.0');
  assert.throws(() => read('0.1.3.0', '0.1.4'));
  assert.throws(() => read('0.1.4.1', '0.1.4'));
  assert.throws(() => read('0.1.4.0.0', '0.1.4'));
  assert.throws(() => read('0.1.4-test.2', '0.1.4'));
});

test('installed upgrade uses Chromium for both launches and never needs a main-process debugger', async () => {
  const source = await readFile(new URL('./upgrade.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /_electron|app\.evaluate|firstWindow|--inspect/);
  assert.match(source, /app = await launchPackaged\([\s\S]*?feed\.args[\s\S]*?app = await launchPackaged\(options\)/);
});

test('normal quit allows the native updater to finish before CDP cleanup', async () => {
  const source = await readFile(new URL('./upgrade.mjs', import.meta.url), 'utf8');
  // Squirrel verification alone can take 120 seconds on quit. The generic
  // launcher's 20-second close deadline would kill a healthy installation.
  assert.match(source, /windowAction\('Close', before\.pid\)[\s\S]*waitForUpgradeExit\(child, 180_000\)[\s\S]*await app\.close\(\)/);
});

test('native exit rejects crashes and signals immediately, including an already dead child', async () => {
  const { waitForUpgradeExit } = await import('./upgrade-driver.mjs');
  const child = Object.assign(new EventEmitter(), { exitCode: null, signalCode: null });
  const pending = waitForUpgradeExit(child, 500);
  child.emit('exit', 7, null);
  await assert.rejects(pending, /exit code 7/);
  child.signalCode = 'SIGTERM';
  await assert.rejects(waitForUpgradeExit(child, 500), /SIGTERM/);
  child.signalCode = null;
  await assert.rejects(waitForUpgradeExit(child, 5), /timed out/i);
  assert.equal(child.listenerCount('exit'), 0);
  child.exitCode = 0;
  await waitForUpgradeExit(child, 500);
});

for (const [previous, prefix, name, version] of [
  ['0.1.0', 'OpenTV', 'OpenTV', '0.1.4'],
  ['0.1.2', 'OpenDesign-TV', 'OpenDesign TV', '0.1.4'],
  ['0.1.3', 'OpenDesign-TV', 'OpenDesign TV', '0.1.4'],
  ['0.1.4', 'OpenTV', 'OpenTV', '0.1.5'],
  ['0.1.10', 'OpenTV', 'OpenTV', '0.1.11'],
]) {
  test(previous + ' stages via the renderer, chooses Later and uses the available restart UI', async () => {
    const { baselineInfo, stageUpdate } = await import('./upgrade-driver.mjs');
    const baseline = baselineInfo(prefix + '-' + previous + '-win-x64-setup.exe');
    assert.deepEqual(baseline, { version: previous, displayName: name });
    const actions = [];
    const page = {
      async evaluate(fn) {
        assert.match(String(fn), /window\.__OPENTV_DESKTOP__\.checkForUpdates/);
        actions.push('check');
      },
      getByTestId(id) {
        assert.equal(id, 'update-ready-restart');
        return { async click() { actions.push(id); } };
      },
    };
    const feed = {
      version, offlineChecks: 1, stats: { manifests: 1, full: 1, ranges: 0 },
      setOffline(value) { assert.equal(value, false); actions.push('online'); },
    };
    const confirm = 'Restart to install ' + name + ' ' + version + '?';
    const dialog = async (message, button) => actions.push([message, button]);
    const restart = await stageUpdate(page, baseline, feed, dialog);
    assert.deepEqual(actions.splice(0), [
      'check', [name + ' could not check for updates', 'OK'], 'online', 'check', [confirm, 'Later'],
    ]);
    await restart();
    assert.deepEqual(actions, ['0.1.0', '0.1.2'].includes(previous) ? ['check', [confirm, 'Restart now']] : ['update-ready-restart']);
    feed.offlineChecks = 0;
    await assert.rejects(stageUpdate(page, baseline, feed, dialog), /offline/i);
    feed.offlineChecks = 1;
    feed.requireRanges = true;
    await assert.rejects(stageUpdate(page, baseline, feed, dialog), /differential/);
    feed.stats.ranges = 1;
    await assert.rejects(stageUpdate(page, baseline, feed, dialog), /differential/);
    feed.stats.ranges = 0;
    feed.stats.full = 0;
    await assert.rejects(stageUpdate(page, baseline, feed, dialog), /payload transfer/);
  });
}

test('quit verifies the staged NSIS payload against the candidate, including paths with spaces', async t => {
  const { stagedInstaller } = await import('./upgrade-driver.mjs');
  const { digest } = await import('./feed.mjs');
  const root = await workspace(t);
  const local = join(root, '安装 测试');
  const pending = join(local, '@opentvdesktop-updater', 'pending');
  const name = 'OpenDesign-TV-0.1.4-win-x64-setup.exe';
  const path = join(pending, name);
  await mkdir(pending, { recursive: true });
  await mkdir(join(root, 'resources'));
  await writeFile(join(root, 'resources', 'app-update.yml'), "updaterCacheDirName: '@opentvdesktop-updater'");
  await writeFile(path, 'candidate');
  const sha512 = await digest(path, 'sha512', 'base64');
  const info = join(pending, 'update-info.json');
  await writeFile(info, JSON.stringify({ fileName: name, sha512 }));
  assert.equal(await stagedInstaller(root, local, { name, sha512 }), path);
  await writeFile(path, 'wrong');
  await assert.rejects(stagedInstaller(root, local, { name, sha512 }));
  await writeFile(info, JSON.stringify({ fileName: '../' + name, sha512 }));
  await assert.rejects(stagedInstaller(root, local, { name, sha512 }));
});

test('Windows upgrade dialogs cannot select a renderer Later button or stale UIA controls', async () => {
  const script = await readFile(new URL('./upgrade-dialog.ps1', import.meta.url), 'utf8');
  const owner = script.slice(0, script.indexOf('$label ='));
  const action = script.slice(script.indexOf('$action ='), script.indexOf('while ('));
  assert.match(owner, /EnumWindows\([\s\S]*GetWindowThreadProcessId\([\s\S]*IsWindowVisible\([\s\S]*GetClassName\([\s\S]*"#32770"/);
  assert.match(action, /AndCondition[\s\S]*NameProperty, \$Button[\s\S]*ControlTypeProperty, .*::Button/);
  assert.match(script, /Dialogs\(\$AppPid\)[\s\S]*FromHandle\(\$handle\)[\s\S]*\$window.FindFirst\(\$scope::Descendants, \$label\)[\s\S]*\$window.FindFirst\(\$scope::Descendants, \$action\)/);
  assert.match(script, /while \(!\$app\.HasExited\)[\s\S]*catch \[System.Windows.Automation.ElementNotAvailableException\]/);
  assert.match(script, /throw 'Upgrade process exited/);
});

test('only the pinned baseline gets the Chromium user-data-dir switch for SPKI', async () => {
  const source = await readFile(new URL('./upgrade.mjs', import.meta.url), 'utf8');
  assert.match(source, /launchPackaged\(\{ \.\.\.options, args: \[[^\]]*'--user-data-dir=' \+ join\(work, 'chromium'\)[^\]]*\.\.\.feed.args/);
  assert.equal(source.match(/--user-data-dir/g)?.length, 1);
});

test('Mac probes Accessibility before opening dialogs and keeps native automation on trusted hosts', async () => {
  const { canUseMacDialogs, macUpgradeMode } = await import('./upgrade-driver.mjs');
  assert.equal(await canUseMacDialogs('helper', async () => {}), true);
  const denied = async () => { throw Object.assign(new Error('untrusted'), { code: 3 }); };
  assert.equal(await canUseMacDialogs('helper', denied), false);
  await assert.rejects(canUseMacDialogs('helper', async () => { throw new Error('bad helper'); }), /bad helper/);
  assert.equal(macUpgradeMode('0.1.3', 'restart', false, true), 'restart');
  assert.equal(macUpgradeMode('0.1.2', 'restart', true, true), 'restart');
  assert.equal(macUpgradeMode('0.1.2', 'quit', false, false), 'quit');
  assert.throws(() => macUpgradeMode('0.1.2', 'restart', false, false), /Accessibility/);
  assert.equal(macUpgradeMode('0.1.2', 'restart', false, true), 'quit');
  const source = await readFile(new URL('./window.swift', import.meta.url), 'utf8');
  assert.match(source, /"Accessibility"[\s\S]*AXIsProcessTrusted\(\)/);
  assert.match(source, /kAXGroupRole[\s\S]*controls\(child,/);
  assert.match(source, /RunLoop\.current\.run/);
  assert.doesNotMatch(source, /Thread\.sleep/);
});

test('Mac without Accessibility checks a real startup 503, then stages via the in-app notice', async () => {
  const { backgroundCheck, baselineInfo, stageMacUpdate } = await import('./upgrade-driver.mjs');
  const baseline = baselineInfo('OpenDesign-TV-0.1.3-mac-x64.dmg');
  let title = 'OpenDesign TV 0.1.4 is ready';
  const events = [];
  const feed = {
    version: '0.1.4', offlineChecks: 1, stats: { manifests: 0, ranges: 0, full: 0 },
    setOffline(value) { events.push(['offline', value]); },
  };
  await backgroundCheck(feed, async () => events.push('close'));
  assert.deepEqual(events.splice(0), ['close', ['offline', false]]);
  const page = {
    getByTestId(id) {
      return {
        async waitFor({ state }) { events.push([id, state]); },
        locator(selector) {
          assert.equal(selector, 'strong');
          return { async textContent() { return title; } };
        },
        async click() { events.push(id); },
      };
    },
  };
  await assert.rejects(stageMacUpdate(page, baseline, feed, 'restart'), /payload transfer/);
  feed.stats = { manifests: 1, ranges: 0, full: 1 };
  await assert.rejects(stageMacUpdate(page, baseline, { ...feed, version: '0.1.5' }, 'restart'), /0.1.5/);
  events.length = 0;
  const restart = await stageMacUpdate(page, baseline, feed, 'restart');
  assert.deepEqual(events.splice(0), [['update-ready-notice', 'visible']]);
  await restart();
  assert.deepEqual(events.splice(0), ['update-ready-restart']);
  await stageMacUpdate(page, baseline, feed, 'quit');
  assert.deepEqual(events.splice(0), [['update-ready-notice', 'visible'], 'update-ready-later', ['update-ready-notice', 'hidden']]);
  await stageMacUpdate(page, baselineInfo('OpenDesign-TV-0.1.2-mac-x64.dmg'), feed, 'quit', async () => events.push('ShipIt'));
  assert.deepEqual(events.splice(0), ['ShipIt']);
  const renamed = baselineInfo('OpenTV-0.1.4-mac-arm64.dmg');
  feed.version = '0.1.5';
  title = 'OpenDesign TV 0.1.5 is ready';
  await assert.rejects(stageMacUpdate(page, renamed, feed, 'restart'), /0.1.5/);
  title = 'OpenTV 0.1.5 is ready';
  const restartRenamed = await stageMacUpdate(page, renamed, feed, 'restart');
  await restartRenamed();
  assert.equal(events.at(-1), 'update-ready-restart');
  await assert.rejects(stageMacUpdate(page, baselineInfo('OpenDesign-TV-0.1.2-mac-x64.dmg'), feed, 'restart'), /quit/);
});

test('Mac background upgrade is explicitly enabled for hosted legacy installs and recorded', async () => {
  const source = await readFile(new URL('./upgrade.mjs', import.meta.url), 'utf8');
  const workflow = await readFile(new URL('../../.github/workflows/desktop-install-check.yml', import.meta.url), 'utf8');
  assert.match(workflow, /RUNNER_OS.*macOS.*--allow-legacy-quit/);
  assert.match(source, /--allow-legacy-quit/);
  assert.match(source, /backgroundCheck\(feed,[\s\S]*app\.close\(\)[\s\S]*launchBaseline\(\)/);
  assert.match(source, /requestedMode, mode,.*dialogs/);
  assert.match(source, /GITHUB_STEP_SUMMARY/);
});

test('legacy background quit requires ShipIt to target this installation and candidate version', async t => {
  const { verifyShipIt } = await import('./upgrade-driver.mjs');
  const { pathToFileURL } = await import('node:url');
  const root = await workspace(t);
  const target = join(root, 'OpenDesign TV.app');
  const update = join(root, 'new candidate.app');
  const request = {
    targetBundleURL: pathToFileURL(target).href + '/', updateBundleURL: pathToFileURL(update).href,
    launchAfterInstallation: false, bundleIdentifier: 'io.opentv.desktop',
  };
  const version = path => { assert.equal(path, update); return '0.1.4'; };
  verifyShipIt(request, target, '0.1.4', version);
  assert.throws(() => verifyShipIt(request, root, '0.1.4', version));
  assert.throws(() => verifyShipIt(request, target, '0.1.5', version));
  assert.throws(() => verifyShipIt({ ...request, launchAfterInstallation: true }, target, '0.1.4', version));
});

test('only the public 0.1.2 installer uses the pre-layout, default connection pool checks', async () => {
  const { packagedChecks } = await import('./startup.mjs');
  const current = { streams: 8, layout: true };
  assert.deepEqual(packagedChecks('0.1.2', '0.1.2'), { streams: 1, layout: false });
  assert.deepEqual(packagedChecks('0.1.2', ''), current);
  assert.deepEqual(packagedChecks('0.1.3', '0.1.3'), current);
  assert.deepEqual(packagedChecks('0.1.3', '0.1.2'), current);
  assert.deepEqual(packagedChecks('0.1.3-test.3'), current);
  const install = await readFile(new URL('./install.mjs', import.meta.url), 'utf8');
  assert.match(install, /OPENTV_E2E_PUBLIC_VERSION: isPublic \? version : ''/);
  const spec = await readFile(new URL('./packaged.spec.mjs', import.meta.url), 'utf8');
  assert.match(spec, /packagedChecks\(version, desktop.env.OPENTV_E2E_PUBLIC_VERSION\)/);
  assert.match(spec, /checkLoopbackConnections\(page, streams\)[\s\S]*if \(layout\) [\s\S]*layout\.json/);
});

test('Windows upgrade preflight rejects the actual roaming OpenTV profile before installing', async t => {
  const { checkWindowsUser } = await import('./lifecycle.mjs');
  const roaming = join(await workspace(t), '测试 用户', 'Roaming');
  const lookup = (file, args) => {
    assert.equal(file, 'pwsh');
    assert.ok(args.at(-1).includes("[Environment]::GetFolderPath('ApplicationData')"));
    return roaming + '\r\n';
  };
  await mkdir(join(roaming, 'OpenTV Test'), { recursive: true });
  checkWindowsUser(lookup);
  await mkdir(join(roaming, 'OpenTV'));
  await writeFile(join(roaming, 'OpenTV', 'Preferences'), '{}');
  assert.throws(() => checkWindowsUser(lookup), /Existing OpenTV user data/);
  assert.throws(() => checkWindowsUser(() => ''), /ApplicationData/);
  assert.throws(() => checkWindowsUser(() => { throw new Error('lookup failed'); }), /lookup failed/);
  const source = await readFile(new URL('./upgrade.mjs', import.meta.url), 'utf8');
  assert.match(source, /if \(win\) checkWindowsUser\(\);[\s\S]+checkMacUser\(homedir\(\)\)[\s\S]+await target.install\(\)/);
});

test('Windows standard OK uses the language-independent Win32 IDOK instead of the localized label', async () => {
  const script = await readFile(new URL('./upgrade-dialog.ps1', import.meta.url), 'utf8');
  const action = script.slice(script.indexOf('$action ='), script.indexOf('while ('));
  assert.match(action, /if \(\$Button -eq 'OK'\) \{\s*\$property::new\(\$element::AutomationIdProperty, '1'\)\s*\} else \{\s*\$property::new\(\$element::NameProperty, \$Button\)/);
  assert.match(action, /AutomationIdProperty, 'CommandButton_1'[\s\S]*ClassNameProperty, 'CCPushButton'[\s\S]*IsEnabledProperty, \$true/);
  assert.match(action, /ControlTypeProperty, .*::Button[\s\S]+IsEnabledProperty, \$true/);
  assert.equal(action.match(/::NameProperty/g)?.length, 1);
});

test('Mac notice must name the exact target in the title, even if the body mentions it', async () => {
  const { baselineInfo, stageMacUpdate } = await import('./upgrade-driver.mjs');
  const baseline = baselineInfo('OpenDesign-TV-0.1.3-mac-x64.dmg');
  const feed = { version: '0.1.4', stats: { manifests: 1, ranges: 0, full: 1 } };
  for (const wrong of ['0.1.40', '10.1.4', '0.1.4-test.1']) {
    const title = 'OpenDesign TV ' + wrong + ' is ready';
    const notice = {
      async waitFor() {},
      async textContent() { return title + ' Update from 0.1.4'; },
      locator(selector) {
        assert.equal(selector, 'strong');
        return { async textContent() { return title; } };
      },
    };
    const page = { getByTestId: () => notice };
    await assert.rejects(stageMacUpdate(page, baseline, feed, 'restart'), /0\.1\.4/);
  }
});

for (const [button, caption] of [['Later', 'Later'], ['OK', '确定'], ['OK', 'TaskDialog']]) {
  test('Windows invokes the owned native dialog button for ' + caption, {
    skip: process.platform !== 'win32' && 'Win32 dialog required',
  }, async t => {
    const { chooseDialog } = await import('./upgrade-driver.mjs');
    const fixture = fileURLToPath(new URL('./upgrade-dialog.test.ps1', import.meta.url));
    const message = 'OpenDesign TV dialog test';
    const child = spawn('pwsh', ['-NoProfile', '-STA', '-File', fixture, message, caption], {
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    t.after(() => { if (child.exitCode === null) child.kill(); });
    const exit = once(child, 'exit');
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    async function within(promise, ms) {
      const timer = setTimeout(() => child.kill(), ms);
      try {
        return await promise;
      } finally {
        clearTimeout(timer);
      }
    }
    // Cold pwsh, WinForms and Add-Type compilation precede the native dialog.
    // Give setup the same budget as the separate pwsh driver in chooseDialog.
    const ready = await within(lines.next(), 180_000);
    assert.equal(ready.value, 'fixture-ready', 'Windows dialog fixture failed to initialize');
    const { value: executable } = await within(lines.next(), 45_000);
    assert.ok(executable, 'No owned dialog was displayed');
    await chooseDialog(child.pid, executable, message, button);
    assert.deepEqual(await within(exit, 45_000), [0, null]);
  });
}

test('a missing UIA button provider still requires a visible enabled native button in the matching dialog', async () => {
  const source = await readFile(new URL('./upgrade-dialog.ps1', import.meta.url), 'utf8');
  assert.match(source, /EnumChildWindows\(dialog,[\s\S]*IsWindowVisible\(child\)[\s\S]*IsWindowEnabled\(child\)[\s\S]*"Button"/);
  assert.match(source, /button == "OK" \? GetDlgCtrlID\(child\) == 1 :[\s\S]*== button/);
  assert.match(source, /if \(!\$text\) \{ continue \}[\s\S]*if \(!\$target\)[\s\S]*ClickNativeButton\(\$handle, \$AppPid, \$Button\)/);
});

test('the Windows fixture distinguishes localized IDOK from a misleading English OK control', async () => {
  const fixture = await readFile(new URL('./upgrade-dialog.test.ps1', import.meta.url), 'utf8');
  assert.match(fixture, /DialogBoxIndirectParam/);
  assert.match(fixture, /GetWindow\(dialog, GW_OWNER\) != owner/);
  assert.match(fixture, /"Button", "OK", 2/);
  assert.match(fixture, /GetWindowText\(target,[\s\S]*caption/);
  assert.match(fixture, /lParam == target/);
});

test('DMG installs copy the mounted app and retain the installed path across a rename', async t => {
  const dir = await workspace(t);
  const mount = join(dir, 'mount');
  const parent = join(dir, 'Applications');
  await mkdir(mount);
  await mkdir(parent);
  const old = 'OpenDesign TV.app';
  const current = 'OpenTV.app';
  const copies = [];
  const copy = (command, args) => copies.push([command, ...args]);
  for (const name of [old, current]) {
    await mkdir(join(mount, name));
    for (const legacy of [true, false]) {
      const target = join(parent, legacy ? current : name);
      assert.equal(await installMacBundle(mount, parent, { legacy }, copy), target);
      assert.deepEqual(copies.pop(), ['ditto', join(mount, name), target]);
    }
    await rm(join(mount, name), { recursive: true });
  }
  await mkdir(join(mount, current));
  const root = join(parent, old);
  await mkdir(root);
  assert.equal(await installMacBundle(mount, parent, { root, overwrite: true }, copy), root);
  assert.deepEqual(copies.pop(), ['ditto', join(mount, current), root]);
  await mkdir(join(mount, old));
  await assert.rejects(installMacBundle(mount, parent, {}, copy), /Expected one app bundle/);
  await rm(join(mount, old), { recursive: true });
  await rm(join(mount, current), { recursive: true });
  await mkdir(join(mount, 'Other.app'));
  await assert.rejects(installMacBundle(mount, parent, {}, copy), /Unexpected app bundle/);
  await rm(join(mount, 'Other.app'), { recursive: true });
  await symlink(parent, join(mount, current), 'junction');
  await assert.rejects(installMacBundle(mount, parent, {}, copy), /Expected one app bundle/);
  assert.deepEqual(copies, []);
});

test('packaged RSS uses native units and fails on invalid or absent samples', async () => {
  const { rssKiB } = await import('./startup.mjs');
  assert.ok(rssKiB(process.pid) > 0);
  assert.equal(rssKiB(42, 'darwin', (exe, args) => {
    assert.equal(exe, 'ps');
    assert.deepEqual(args, ['-o', 'rss=', '-p', '42']);
    return '  8192\n';
  }), 8192);
  assert.equal(rssKiB(42, 'win32', (exe, args) => {
    assert.equal(exe, 'pwsh');
    assert.match(args.at(-1), /Get-Process -Id 42.*WorkingSet64/);
    return '8388608\r\n';
  }), 8192);
  for (const sample of ['', '0', 'NaN', '123 456', '-2']) {
    assert.throws(() => rssKiB(42, 'darwin', () => sample));
  }
  assert.throws(() => rssKiB('42; exit', 'win32', () => '1024'));
});

test('packaged memory budgets sum only renderers, distinguish canvas and detach on failure', async () => {
  const { sampleMemory } = await import('./startup.mjs');
  let detached = 0;
  const session = {
    send: async () => ({ processInfo: [{ type: 'browser', id: 1 }, { type: 'renderer', id: 2 }, { type: 'renderer', id: 3 }] }),
    detach: async () => { detached++; },
  };
  const page = { context: () => ({ browser: () => ({ newBrowserCDPSession: () => session }) }) };
  const app = { page, runtime: { pid: 4 } };
  const read = id => [0, 999, 200, 312, 251][id] * 1024;
  await sampleMemory(app, 'reopen-canvas', read);
  await assert.rejects(sampleMemory(app, 'create-home', read), /sidecarMiB/);
  await assert.rejects(sampleMemory(app, 'reopen-canvas', id => read(id) + 1), /rendererMiB/);
  assert.equal(detached, 3);
});

test('shuffle is opt-in and never consumes the public smoke filter as a seed', async () => {
  const { installedTests } = await import('../scripts/installed-tests.mjs');
  const filter = ['packaged.spec.mjs'];
  assert.equal(installedTests(filter, {}).includes('--shuffle'), false);
  assert.deepEqual(installedTests(filter, { OPENTV_E2E_SHUFFLE: 'true' }).slice(-2), [...filter, '--shuffle']);
});

test('Mac lifecycle installs use unique directories in the disposable user Applications folder', async t => {
  const { installationDirectory } = await import('./lifecycle.mjs');
  const home = await workspace(t);
  const first = await installationDirectory('darwin', home);
  const second = await installationDirectory('darwin', home);
  assert.notEqual(first, second);
  assert.ok(first.startsWith(join(home, 'Applications', 'otv-')));
  assert.ok(second.startsWith(join(home, 'Applications', 'otv-')));
});

test('native upgrade handoff requires persisted opt-out, including legacy single-switch profiles', async () => {
  const { verifyConsent } = await import('../scripts/smoke-telemetry.mjs');
  verifyConsent({ telemetryEnabled: false });
  for (const settings of [{}, { telemetryEnabled: true }, { telemetryEnabled: false, diagnosticsEnabled: true }]) {
    assert.throws(() => verifyConsent(settings));
  }
});

test('desktop smoke launches suppress both reporters across subprocess and native restarts', async t => {
  const { telemetryEnv, telemetryOff } = await import('../scripts/smoke-telemetry.mjs');
  const { buildExternalAgentEnv } = await import('../../server/agents/environment.ts');
  const { OpenTvTrackingClient } = await import('../../server/tracking.ts');
  const { createReporter } = await import('../src/sentry.ts');
  const { startMockCollector } = await import('../../tests/helpers/tracking-collector.ts');
  const collector = await startMockCollector();
  t.after(() => collector.close());
  for (const [label, env, settings, expected] of [
    ['positive control', {}, {}, 1],
    ['direct launch', telemetryEnv, {}, 0],
    ['filtered MCP environment', buildExternalAgentEnv(telemetryEnv), {}, 0],
    ['native restart', {}, telemetryOff, 0],
    ['legacy profile', {}, { telemetryEnabled: false }, 0],
  ]) {
    const dir = await workspace(t);
    const configFilePath = join(dir, 'config.json');
    await writeFile(configFilePath, JSON.stringify({ settings }));
    const tracker = new OpenTvTrackingClient({
      env, configFilePath, endpoint: collector.url, environment: 'test', forceAllowInTests: true,
      readMachineId: () => null,
    });
    const sessions = [];
    const reporter = createReporter({
      dir, ids: {}, version: '0.1.3', channel: 'stable', dsn: 'https://test@localhost/1',
      allowed: () => tracker.isDiagnosticsActive(), hasDump: () => false,
      transport: async (_, init) => {
        sessions.push(JSON.parse(init.body.split('\n')[1]).type);
        return new Response('ok');
      },
    });
    reporter.sync();
    tracker.capture('desktop_launch_finished', { surface: 'desktop' });
    await reporter.flush();
    await tracker.shutdown();
    assert.equal(collector.events.length, expected, label);
    assert.deepEqual(sessions, expected ? ['session'] : [], label);
    collector.reset();
  }
});
