import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { BRAND } from '../../shared/brand.ts';
import { artifactPrefixes } from '../../scripts/release/manifest.ts';
import { compareVersions } from '../../shared/desktop-version.ts';
import { digest } from './feed.mjs';
import { json, until } from './lifecycle.mjs';
import { run, windowTool } from './window.mjs';

// The installed app owns all upgrade UI, even when the candidate has a different name.
export function baselineInfo(filename) {
  const prefixes = artifactPrefixes().join('|');
  const installer = new RegExp(String.raw`^(${prefixes})-(\d+\.\d+\.\d+)-(?:mac-(?:arm64|x64)\.dmg|win-x64-setup\.exe)$`);
  const match = installer.exec(filename);
  assert.ok(match, 'Expected a stable baseline installer');
  const [, prefix, version] = match;
  const displayName = prefix === BRAND.artifactPrefix ? BRAND.displayName
    : BRAND.legacy.displayNames.find(name => name.replaceAll(' ', '-') === prefix);
  assert.ok(displayName, 'Unknown installer display name');
  return { version, displayName };
}

export function windowsInstalledVersion({ ProductVersion, FileVersion }) {
  // electron-builder pads ProductVersion with a zero revision. Only FileVersion
  // distinguishes 0.1.4-test.2 from 0.1.4, so require both resources to agree.
  const normalize = value => value.replace(/^(\d+\.\d+\.\d+)\.0$/, '$1');
  const product = normalize(ProductVersion);
  const file = normalize(FileVersion);
  if (product !== file) assert.equal(product, file.split('-')[0]);
  return file;
}

export const hasRestartNotice = previous => compareVersions(previous, '0.1.3') >= 0;

export async function waitForUpgradeExit(child, timeout) {
  const [code, signal] = child.exitCode !== null || child.signalCode
    ? [child.exitCode, child.signalCode]
    : await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        child.off('exit', exited);
        reject(new Error('Timed out waiting for native upgrade exit'));
      }, timeout);
      function exited(code, signal) {
        clearTimeout(timer);
        resolve([code, signal]);
      }
      child.once('exit', exited);
    });
  assert.equal(code, 0, 'Unexpected native upgrade exit: ' + (signal || 'exit code ' + code));
}

export async function canUseMacDialogs(binary, exec = run) {
  try {
    await exec(binary, ['Accessibility'], 10_000);
    return true;
  } catch (error) {
    if (error.code === 3) return false;
    throw error;
  }
}

export function macUpgradeMode(previous, mode, dialogs, allowLegacyQuit) {
  if (dialogs || hasRestartNotice(previous) || mode === 'quit') return mode;
  assert.ok(allowLegacyQuit, 'Legacy Mac restart requires Accessibility permission. Run quit on this host.');
  return 'quit';
}

// Without Accessibility, a manual check would block on an undismissable
// NSAlert. Exercise the real startup check twice, once offline and once online.
export async function backgroundCheck(feed, close) {
  await until(() => assert.ok(feed.offlineChecks, 'Missing offline startup check'));
  assert.equal(feed.stats.manifests, 0);
  await close();
  feed.setOffline(false);
}

export function verifyShipIt(request, root, version, readVersion) {
  assert.equal(request.bundleIdentifier, 'io.opentv.desktop');
  assert.equal(resolve(fileURLToPath(request.targetBundleURL)), resolve(root));
  assert.equal(request.launchAfterInstallation, false);
  assert.equal(readVersion(resolve(fileURLToPath(request.updateBundleURL))), version);
}

function verifyTransfer(feed) {
  assert.ok(feed.stats.manifests && (feed.stats.ranges || feed.stats.full), 'Expected a real payload transfer');
  if (feed.requireRanges) {
    assert.ok(feed.stats.ranges > 0 && feed.stats.full === 0, 'Expected differential download without full fallback');
    // A plan with no matching blocks can transfer the entire file in a single 206.
    assert.ok(feed.rangeBytes > 0 && feed.rangeBytes < feed.size, 'Expected differential reuse of baseline bytes');
  }
}

export async function stageMacUpdate(page, { version: previous, displayName }, feed, mode, waitForShipIt) {
  if (!hasRestartNotice(previous)) {
    assert.equal(mode, 'quit');
    await waitForShipIt();
    verifyTransfer(feed);
    return;
  }
  const notice = page.getByTestId('update-ready-notice');
  await notice.waitFor({ state: 'visible', timeout: 180_000 });
  const title = await notice.locator('strong').textContent();
  assert.ok(title?.startsWith(displayName + ' ' + feed.version + ' '), 'Expected update notice for ' + feed.version);
  verifyTransfer(feed);
  if (mode === 'restart') return () => page.getByTestId('update-ready-restart').click({ timeout: 30_000 });
  await page.getByTestId('update-ready-later').click({ timeout: 30_000 });
  await notice.waitFor({ state: 'hidden', timeout: 30_000 });
}

export async function chooseDialog(pid, executable, message, button) {
  const args = [String(pid), executable, message, button];
  if (process.platform === 'win32') {
    const script = fileURLToPath(new URL('./upgrade-dialog.ps1', import.meta.url));
    return run('pwsh', ['-NoProfile', '-File', script, ...args], 180_000);
  }
  return run(await windowTool(), [String(pid), executable, 'Dialog', message, button], 180_000);
}

export async function stageUpdate(page, { version: previous, displayName }, feed, dialog) {
  const confirm = 'Restart to install ' + displayName + ' ' + feed.version + '?';
  async function check(message, button, restarting = false) {
    await Promise.all([
      page.evaluate(restart => {
        const pending = window.__OPENTV_DESKTOP__.checkForUpdates();
        if (!restart) return pending;
      }, restarting),
      dialog(message, button),
    ]);
  }

  // An automatic check may already be in flight. Keep the feed offline
  // through the first manual check and require both HTTP and UI evidence.
  await check(displayName + ' could not check for updates', 'OK');
  assert.ok(feed.offlineChecks, 'Expected an offline request to the local feed');
  feed.setOffline(false);
  await check(confirm, 'Later');
  verifyTransfer(feed);

  // 0.1.2 predates the in-app notice. Rechecking opens its restart dialog.
  return hasRestartNotice(previous)
    ? () => page.getByTestId('update-ready-restart').click({ timeout: 30_000 })
    : () => check(confirm, 'Restart now', true);
}

// Read the same pending file electron-updater uses, without a main-process handle.
export async function stagedInstaller(root, local, { name, sha512 }) {
  const config = parse(await readFile(join(root, 'resources', 'app-update.yml'), 'utf8'));
  const pending = join(local, config.updaterCacheDirName, 'pending');
  const info = await json(join(pending, 'update-info.json'));
  assert.equal(info.fileName, name);
  assert.equal(info.sha512, sha512);
  const path = join(pending, name);
  assert.equal(await digest(path, 'sha512', 'base64'), sha512);
  return path;
}
