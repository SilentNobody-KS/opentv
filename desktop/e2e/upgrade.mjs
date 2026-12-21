import { telemetryEnv, telemetryOff, verifyConsent, verifyTelemetry } from '../scripts/smoke-telemetry.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { appendFile, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { launchPackaged } from './launch.mjs';
import {
  backgroundCheck, baselineInfo, canUseMacDialogs, chooseDialog, macUpgradeMode, stageMacUpdate,
  stageUpdate, stagedInstaller, verifyShipIt, waitForUpgradeExit, windowsInstalledVersion,
} from './upgrade-driver.mjs';
import { serveUpdate, versionParts } from './feed.mjs';
import { alive } from './fixture.mjs';
import { checkMacUser, checkWindowsUser, json, readRuntime, until } from './lifecycle.mjs';
import { windowAction as macWindowAction, windowTool } from './window.mjs';
import { installation, reports, seedProject, verifyProject, win } from './install.mjs';

const [baseline, candidateDir, requestedMode = 'restart'] = process.argv.slice(2);
assert.ok(['restart', 'quit'].includes(requestedMode) || (win && requestedMode === 'startup'));
// Startup needs a baseline built with the recovery code and a newer signed candidate.
const installed = baselineInfo(basename(baseline));
const previous = installed.version;
versionParts(previous);
assert.equal((await readFile(join(candidateDir, 'candidate-update-channel.txt'), 'utf8')).trim(), 'stable');
assert.equal((await readFile(join(candidateDir, 'candidate-api-env.txt'), 'utf8')).trim(), 'prod');
if (win) checkWindowsUser();
else if (process.platform === 'darwin') checkMacUser(homedir());
const dialogs = win || await canUseMacDialogs(await windowTool());
const mode = macUpgradeMode(previous, requestedMode, dialogs, process.argv.includes('--allow-legacy-quit'));
const target = await installation(resolve(baseline), process.argv.includes('--legacy'));
const { work, windows } = target;
const state = join(homedir(), '.opentv');
const config = join(state, 'config.json');
const runtime = join(state, 'runtime.json');
const projects = join(homedir(), 'OpenTVProjects');
for (const path of [state, projects]) assert.ok(!existsSync(path), 'Restore the clean OS user snapshot first');
const feed = await serveUpdate(candidateDir, previous, { oldDirectory: dirname(baseline), work, packaged: true, stableOnly: true });
const env = { ...process.env, ...telemetryEnv, OPENTV_PRISM_ENV: 'off', OPENTV_SKILLS_SOURCE: 'repository' };
for (const key of ['OPENTV_HOME', 'OPENTV_CONFIG_PATH', 'OPENTV_RUNTIME_PATH', 'OPENTV_PROJECTS_DIR']) delete env[key];
const options = {
  env, timeout: 60_000,
  args: ['--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', '--noerrdialogs'],
};

async function windowAction(action, pid) {
  if (win) return windows(action, pid);
  const parent = execFileSync('ps', ['-p', String(pid), '-o', 'ppid='], { encoding: 'utf8' }).trim();
  await macWindowAction(parent, target.executable, action, 30_000);
}

function installedVersion(bundle = target.root) {
  if (win) {
    const info = execFileSync('pwsh', ['-NoProfile', '-Command',
      '(Get-Item -LiteralPath $env:CHECK_EXE -ErrorAction Stop).VersionInfo | Select-Object ProductVersion, FileVersion | ConvertTo-Json -Compress'],
    { env: { ...env, CHECK_EXE: target.executable }, encoding: 'utf8' });
    return windowsInstalledVersion(JSON.parse(info));
  }
  return execFileSync('plutil', ['-extract', 'CFBundleShortVersionString', 'raw', join(bundle, 'Contents/Info.plist')],
    { encoding: 'utf8' }).trim();
}

let app, seed, updated;
try {
  if (mode !== requestedMode) {
    const warning = 'No Mac Accessibility permission. Testing legacy quit installation only. Restart is untested.';
    console.warn(warning);
    if (env.GITHUB_STEP_SUMMARY) await appendFile(env.GITHUB_STEP_SUMMARY, warning + '\n');
  }
  await mkdir(state, { recursive: true });
  await writeFile(config, JSON.stringify({ settings: { ...telemetryOff, locale: 'en-US' } }), { flag: 'wx' });
  await target.install();
  options.executablePath = target.executable;
  assert.equal(installedVersion(), previous);
  async function launchBaseline(updateSplash = false) {
    app = await launchPackaged({ ...options, args: [
      // Enable Chromium's SPKI exception. Electron still uses the OS profile checked above.
      '--user-data-dir=' + join(work, 'chromium'), '--no-proxy-server', ...feed.args, '--noerrdialogs',
    ], updateSplash });
    if (updateSplash) return;
    const { page } = app;
    await page.getByTestId('home-view').waitFor();
    const current = await readRuntime(runtime, new URL(page.url()).origin);
    await verifyTelemetry(current, config);
    assert.equal(current.projectsDir, projects);
    assert.equal(await page.evaluate(async () => (await window.__OPENTV_DESKTOP__.getAppInfo()).appVersion), previous);
    return current;
  }
  let before = await launchBaseline();
  if (mode === 'startup') await app.page.screenshot({ path: join(reports, 'before.png') });
  seed = await seedProject(before.origin, before.apiToken);
  if (!dialogs) {
    await backgroundCheck(feed, async () => {
      await app.close();
      assert.equal(app.child.exitCode, 0);
      await until(() => assert.ok(!alive(before.pid) && !existsSync(runtime)));
      app = undefined;
    });
    assert.equal(installedVersion(), previous);
    before = await launchBaseline();
  }
  const { page, child } = app;
  const restart = dialogs
    ? await stageUpdate(page, installed, feed, (message, button) => chooseDialog(child.pid, target.executable, message, button))
    : await stageMacUpdate(page, installed, feed, mode, () => until(async () => {
      // Squirrel writes this JSON request after validating the staged bundle.
      const request = await json(join(homedir(), 'Library/Caches/io.opentv.desktop.ShipIt/ShipItState.plist'));
      verifyShipIt(request, target.root, feed.version, installedVersion);
    }, 180_000));
  assert.equal(installedVersion(), previous);
  await verifyProject(seed, config, before.origin, before.apiToken);
  const staged = win && mode !== 'restart' ? await stagedInstaller(target.root, env.LOCALAPPDATA, feed) : undefined;
  // The updater may launch the candidate without any of the driver's environment.
  verifyConsent((await json(config)).settings);
  let unexpectedWindow = false;
  if (mode === 'startup') {
    // Terminate the whole tree without before-quit or NSIS's quit hook.
    execFileSync('taskkill.exe', ['/F', '/T', '/PID', String(child.pid)]);
    await until(() => assert.ok(child.exitCode !== null && !alive(before.pid)));
    await app.close();
    app = undefined;
    assert.equal(installedVersion(), previous);
    const { manifests, ranges, full } = feed.stats;
    await launchBaseline(true);
    app.context.on('page', () => { unexpectedWindow = true; });
    app.page.on('framenavigated', () => { unexpectedWindow = true; });
    assert.equal(app.context.pages().length, 1);
    assert.equal(await app.page.locator('span').textContent(), 'Finishing update…');
    await app.page.screenshot({ path: join(reports, 'startup.png') });
    await waitForUpgradeExit(app.child, 60_000);
    assert.equal(unexpectedWindow, false, 'Old workspace opened before installation');
    assert.ok(feed.stats.manifests > manifests, 'Missing cold-start feed recheck');
    assert.deepEqual([feed.stats.ranges, feed.stats.full], [ranges, full], 'Unexpected payload transfer');
  } else if (mode === 'restart') await restart();
  else await windowAction('Close', before.pid);
  // Squirrel can spend 120s verifying on quit. Only release the CDP
  // connection after the native exit, outside the launcher's kill deadline.
  if (mode !== 'startup') await waitForUpgradeExit(child, 180_000);
  await app.close();
  app = undefined;
  await until(() => assert.equal(installedVersion(), feed.version), 180_000);
  if (staged) await until(() => windows('VerifyUpdate', undefined, staged), 180_000);
  await until(() => assert.ok(!alive(before.pid)));
  if (mode === 'quit') {
    assert.ok(!existsSync(runtime), 'Unexpected relaunch after quit');
    app = await launchPackaged(options);
    const next = app.page;
    await next.getByTestId('home-view').waitFor();
    assert.equal(await next.evaluate(async () => (await window.__OPENTV_DESKTOP__.getAppInfo()).appVersion), feed.version);
  }
  // In restart and startup modes there is deliberately no launch fallback. ShipIt and
  // Explorer do not preserve DevTools arguments or the parent environment.
  updated = await until(async () => {
    const current = await json(runtime);
    assert.equal(current.managedBy, 'desktop-sidecar');
    assert.equal(current.version, feed.version);
    assert.equal(current.origin, 'http://127.0.0.1:' + current.port);
    assert.equal(current.projectsDir, projects);
    assert.notEqual(current.pid, before.pid);
    await windowAction('Window', current.pid);
    return current;
  });
  await verifyTelemetry(updated, config, { nativeRestart: mode !== 'quit' });
  await verifyProject(seed, config, updated.origin, updated.apiToken);
  if (win) windows('Verify');
  const summary = {
    previous, version: feed.version, requestedMode, mode, dialogs, offlineChecks: feed.offlineChecks,
    ...feed.stats, rangeBytes: feed.rangeBytes, size: feed.size,
  };
  await writeFile(join(reports, 'upgrade.json'), JSON.stringify(summary));
  console.log(summary);
} finally {
  feed.close();
  if (app) await app.close();
  else if (updated) await windowAction('Close', updated.pid);
  if (updated) await until(() => assert.ok(!alive(updated.pid) && !existsSync(runtime)));
  if (target.executable && existsSync(target.executable) && !existsSync(runtime)) {
    await target.remove();
    if (seed) await verifyProject(seed, config);
    await rm(work, { recursive: true, force: true });
  }
}
