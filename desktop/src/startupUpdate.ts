import electronUpdater from 'electron-updater';
import type { DownloadExecutorTask } from 'electron-updater/out/AppUpdater.js';
import { execFile } from 'node:child_process';
import { existsSync, writeFileSync } from 'node:fs';
import { lstat, readFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import type { RuntimeConfig } from '../../shared/runtime-config.ts';
import { compareVersions } from '../../shared/desktop-version.ts';
import { desktopVersion, releaseVersion } from './desktopTracking.ts';
import { configureFeed, restrictDownloads } from './updateDownloads.ts';
import { requiresUpdate, type UpdateChannel } from './updateFeed.ts';
import type { UpdateEvent } from './updateTracking.ts';
import { splashUrl } from './startup.ts';
import { updateReadiness } from './updateActivation.ts';
import type { DesktopSidecarManager } from './sidecar.ts';
import { updateErrorCategory, type createShutdown } from './shutdown.ts';

// Isolate a timed-out check from the regular updater. Reuse the NSIS cache
// reader (including its full SHA-512 pass), never its network fallback.
export class CachedNsisUpdater extends electronUpdater.NsisUpdater {
  protected override executeDownload(options: DownloadExecutorTask) {
    return super.executeDownload({ ...options, task: async () => { throw new Error('Update cache miss'); } });
  }

  // NsisUpdater retries access errors with elevate.exe. Never allow that
  // fallback or a shell-open retry on this unattended path.
  protected override async spawnLog(file: string, args: string[]) {
    if (file !== this.installerPath) throw new Error('Unexpected installer');
    try {
      return await super.spawnLog(file, args);
    } catch {
      throw new Error('Cannot launch cached installer');
    }
  }
}

export async function perUserInstallation(executable: string, env: NodeJS.ProcessEnv, test: boolean) {
  const dir = path.win32.dirname(executable);
  for (const root of [env.ProgramFiles, env['ProgramFiles(x86)'], env.ProgramW6432]) {
    if (!root) continue;
    const relative = path.win32.relative(root, dir);
    if (!path.win32.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..\\')) return false;
  }
  // Match the NSIS app IDs in e2e/windows.ps1, including custom per-user
  // directories. Unknown or ambiguous ownership cannot authorize a launch.
  const key = test ? '2ab22c32-2d01-5c91-b44c-95da1bdf6c17' : '3d1622a2-7a0f-5bac-b20c-f582dcad5040';
  const shell = path.win32.join(env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  try {
    const { stdout } = await promisify(execFile)(shell, ['-NoProfile', '-NonInteractive', '-Command',
      `[Console]::OutputEncoding = [Text.Encoding]::UTF8;
       $key = 'Software\\${key}';
       if (![Microsoft.Win32.Registry]::GetValue("HKEY_LOCAL_MACHINE\\$key", 'InstallLocation', '')) {
         [Microsoft.Win32.Registry]::GetValue("HKEY_CURRENT_USER\\$key", 'InstallLocation', '')
       }`], { windowsHide: true, timeout: 3000, maxBuffer: 8192 });
    return stdout.trim().toLowerCase() === dir.toLowerCase();
  } catch {
    // fail-open: an unreadable registry allows ordinary startup only.
    return false;
  }
}

type Policy = Pick<RuntimeConfig, 'minAppVersion' | 'killSwitches'>;
type Skip = Extract<UpdateEvent, { type: 'install_skipped' }>['reason'];
interface StartupOptions {
  failedStartup?: ReadonlySet<string>;
  current: string;
  cache: string;
  profile: string;
  args: string[];
  channel: UpdateChannel;
  arch: NodeJS.Architecture;
  appUpdateConfigPath: string;
  interrupted: () => boolean;
  perUser: () => Promise<boolean>;
  show: () => Promise<void>;
  policy: () => Promise<Policy | undefined>;
  livePolicy: () => Policy | undefined;
  report: (event: UpdateEvent) => void;
  idle: () => Promise<boolean>;
  commit: ReturnType<typeof createShutdown>['installOnStartup'];
  create?: () => CachedNsisUpdater;
  timeout?: number;
}

export async function startupInstall(options: StartupOptions) {
  const { current, cache, profile, args, channel, arch, interrupted, report } = options;
  const pending = path.join(cache, 'pending');
  const validate = channel === 'stable' ? releaseVersion : desktopVersion;
  let target: string | undefined;
  function skip(reason: Skip) {
    report({ type: 'install_skipped', mode: 'startup', target, reason });
    return false;
  }
  let timer: NodeJS.Timeout | undefined;
  try {
    // A forced power-off leaves update-info.json but no quit telemetry.
    // An unapplied quit leaves the same cache. Never require consent to
    // detect either, or rely on a receipt that can be drained and removed.
    const marker = path.join(pending, 'update-info.json');
    const stat = await lstat(marker);
    if (!stat.isFile() || stat.size > 4096) return skip('verification');
    const info = JSON.parse(await readFile(marker, 'utf8'));
    const match = typeof info.fileName === 'string' &&
      /^.+-(\d+\.\d+\.\d+(?:-test\.\d+)?)-win-[a-z0-9]+-setup\.exe$/.exec(info.fileName);
    target = match && validate(match[1]) || undefined;
    if (!target || !validate(current) || channel === 'none') return skip('verification');
    if (compareVersions(target, current) <= 0) return skip('not_newer');
    if (args.some(arg => !arg.startsWith('-') || /^--open-(project|canvas|view)(=|$)/.test(arg)) || interrupted()) return skip('launch_args');
    const attempt = path.join(profile, 'startup-install-' + target);
    if (options.failedStartup?.has(target) || existsSync(attempt)) return skip('already_attempted');
    if (info.isAdminRightsRequired || !await options.perUser()) return skip('elevation');
    if (interrupted()) return skip('launch_args');
    const { verifyUpdatePublisher } = await import('./updatePublisher.ts');
    const names = verifyUpdatePublisher(await readFile(options.appUpdateConfigPath, 'utf8'));
    const client = options.create?.() ?? new CachedNsisUpdater();
    client.logger = null;
    client.autoDownload = client.autoInstallOnAppQuit = client.allowDowngrade = false;
    client.allowPrerelease = channel === 'test';
    restrictDownloads(client, 'win32', arch, value => typeof value === 'string' ? validate(value) : undefined);
    configureFeed(client, channel);
    await options.show();
    const result = await Promise.race([
      Promise.all([client.checkForUpdates(), options.policy()]),
      new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), options.timeout ?? 3000); }),
    ]);
    if (!result || !result[0]) return skip('offline');
    const [check, policy] = result;
    const { version, files, minVersion } = check.updateInfo as typeof check.updateInfo & { minVersion?: string };
    if (!check.isUpdateAvailable || version !== target || files.length !== 1 ||
        files[0].url !== target + '/' + info.fileName || files[0].sha512 !== info.sha512) return skip('withdrawn');
    const allowed = (config?: Policy) => config && config.killSwitches?.autoUpdateDownload !== false &&
      !requiresUpdate(target!, config.minAppVersion ?? '', config.minAppVersion);
    if (!allowed(policy) || !allowed({ minAppVersion: minVersion })) return skip('policy');
    const file = path.join(pending, info.fileName);
    if (!(await lstat(file)).isFile()) return skip('verification');
    const [cached] = await client.downloadUpdate();
    if (cached !== file || await client.verifyUpdateCodeSignature(names, file) !== null) return skip('verification');
    if (!await options.idle()) return skip('busy');
    return await options.commit({ updater: client, target }, () => {
      if (interrupted()) return skip('launch_args');
      if (!allowed(options.livePolicy())) return skip('policy');
      try {
        writeFileSync(attempt, '', { flag: 'wx', mode: 0o600 });
        return true;
      } catch (error) {
        return skip((error as NodeJS.ErrnoException).code === 'EEXIST' ? 'already_attempted' : 'storage');
      }
    });
  } catch (error) {
    return skip(updateErrorCategory(error) === 'network' ? 'offline' : 'verification');
  } finally {
    clearTimeout(timer);
  }
}

export async function finishUpdate(host: Pick<StartupOptions, 'profile' | 'cache' | 'channel' | 'current' | 'args' | 'commit' | 'interrupted' | 'report' | 'failedStartup'> & {
  env: NodeJS.ProcessEnv;
  isolated: boolean;
  locale: Parameters<typeof splashUrl>[1];
  sidecar: Pick<DesktopSidecarManager, 'origin' | 'apiToken' | 'runtimeConfig'>;
  start: () => Promise<unknown>;
}) {
  const { sidecar } = host;
  const { BrowserWindow, nativeTheme } = await import('electron');
  let transition: Electron.BrowserWindow | undefined;
  const result = await startupInstall({
    ...host, arch: process.arch, appUpdateConfigPath: path.join(process.resourcesPath!, 'app-update.yml'),
    perUser: () => perUserInstallation(process.execPath, host.env, host.isolated),
    async policy() {
      if (!await host.start()) return;
      return (await import('./updatePolicy.ts')).startupPolicy(sidecar.origin, sidecar.apiToken);
    },
    livePolicy: () => sidecar.apiToken ? sidecar.runtimeConfig : undefined,
    idle: async () => await updateReadiness(sidecar) === 'idle',
    async show() {
      transition = new BrowserWindow({
        width: 320, height: 160, frame: false, resizable: false, show: false,
        webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false },
      });
      transition.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
      await transition.loadURL(splashUrl(!nativeTheme.shouldUseDarkColors, host.locale, true));
      transition.show();
    },
  });
  if (!result && transition && !transition.isDestroyed()) transition.destroy();
  return result;
}
