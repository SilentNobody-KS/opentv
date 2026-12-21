import { telemetryEnv, telemetryOff, verifyTelemetry } from '../scripts/smoke-telemetry.mjs';
import { test as base, expect, _electron } from '@playwright/test';
import { launchPackaged, shellRuntime } from './launch.mjs';
import { existsSync } from 'node:fs';
import { mkdir, realpath, rm, writeFile } from 'node:fs/promises';
import { checkBudgets } from '../scripts/budgets.cjs';
import { profilePaths, readRuntime, tempDirectory } from './lifecycle.mjs';
import { dirname, join } from 'node:path';
import { randomInt } from 'node:crypto';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { promisify } from 'node:util';
import pkg from '../package.json' with { type: 'json' };

export { expect };
export const candidate = process.env.OPENTV_API_ENV === 'test';
export const missing = process.env.OPENTV_E2E_MEDIA === 'missing';
export const version = process.env.OPENTV_E2E_VERSION || pkg.version;
export const platform = { win32: 'windows', darwin: process.arch === 'x64' ? 'macos-x64' : 'macos' }[process.platform] ?? process.platform;

export function alive(pid) {
  try { process.kill(pid, 0); return true; }
  catch (error) { if (error.code !== 'ESRCH') throw error; return false; }
}

export async function checkStopped(runtime, file) {
  await expect.poll(() => alive(runtime.pid)).toBe(false);
  expect(existsSync(file)).toBe(false);
  await expect(fetch(runtime.origin + '/api/health', { signal: AbortSignal.timeout(3000) })).rejects.toThrow();
}

export function launchOptions(executablePath, home) {
  const linux = process.platform === 'linux';
  const env = {
    ...process.env, HOME: home, USERPROFILE: home, AMR_HOME: join(home, 'vela'),
    XDG_CONFIG_HOME: join(home, '.config'), XDG_CACHE_HOME: join(home, '.cache'),
    APPDATA: join(home, 'AppData', 'Roaming'), LOCALAPPDATA: join(home, 'AppData', 'Local'),
    OPENTV_HOME: join(home, '.opentv'), OPENTV_CONFIG_PATH: join(home, 'config.json'),
    OPENTV_PROJECTS_DIR: join(home, 'projects'),
    ...telemetryEnv, OPENTV_PRISM_ENV: 'off', OPENTV_SKILLS_SOURCE: 'repository',
    OPENTV_PORT: String(randomInt(20000, 45000)),
    ...(linux ? { PATH: '', LANG: 'C.UTF-8' } : {}),
  };
  const apiEnv = env.OPENTV_API_ENV;
  const { config, runtime } = profilePaths(home, apiEnv, env.OPENTV_UPDATE_CHANNEL);
  env.OPENTV_RUNTIME_PATH = runtime;
  env.OPENTV_API_ENV = apiEnv === 'test' ? 'prod' : 'test'; // Runtime input cannot change the build.
  if (process.env.OPENTV_E2E_MEDIA !== 'override') {
    delete env.FFMPEG_PATH;
    delete env.FFPROBE_PATH;
  }
  return {
    config, executablePath, env, timeout: 45_000,
    chromiumSandbox: process.env.OPENTV_E2E_NO_SANDBOX !== '1',
    args: ['--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', '--disable-gpu', '--noerrdialogs',
      ...(linux ? ['--ozone-platform=headless'] : [])],
  };
}

export const test = base.extend({
  nativeShell: [false, { scope: 'worker', option: true }],
  runtimeFiles: [async ({ nativeShell }, use) => {
    const installed = await realpath(process.env.OPENTV_E2E_EXE);
    if (!nativeShell) return use({ executable: installed });
    const dir = await tempDirectory('opentv-shell-');
    try {
      await use(await shellRuntime(installed, dir));
    } finally {
      await rm(dir, { recursive: true, force: true, maxRetries: 5 });
    }
  }, { scope: 'worker' }],
  desktop: async ({ runtimeFiles }, use, testInfo) => {
    const { executable, asar } = runtimeFiles;
    const home = await tempDirectory('opentv-ui-');
    const { config, ...options } = launchOptions(executable, home);
    let activeConfig = config;
    if (asar) options.args.unshift(asar);
    const { env } = options;
    const errors = [];
    let current;
    async function start({ locale = 'en-US', settings, providers, activation, measure } = {}) {
      expect(current).toBeUndefined();
      if (!existsSync(activeConfig)) {
        for (const dir of [dirname(activeConfig), env.APPDATA, env.LOCALAPPDATA]) await mkdir(dir, { recursive: true });
        await writeFile(activeConfig, JSON.stringify({ settings: { locale, ...settings, ...telemetryOff }, providers }));
      }
      const started = performance.now();
      const launch = { ...options, args: activation ? [...options.args, activation] : options.args };
      const app = asar ? await _electron.launch(launch) : undefined;
      current = app ? { child: app.process(), context: app.context(), close: () => app.close() }
        : await launchPackaged(launch);
      const { child, context } = current;
      context.on('weberror', e => errors.push(e.error().message));
      if (app) {
        await app.evaluate(() => {
          process.on('uncaughtExceptionMonitor', error => console.error('Uncaught exception:', error.message));
        });
        app.on('console', message => {
          if (message.text().startsWith('Uncaught exception:')) errors.push(message.text());
        });
      }
      const page = app ? await app.firstWindow({ timeout: 60_000 }) : current.page;
      page.setDefaultTimeout(30_000);
      const ui = id => page.getByTestId(id);
      let healthyMs;
      if (measure) {
        // The first window may still be displaying the local startup page.
        await page.waitForURL(/^http:\/\/127\.0\.0\.1:\d+\//, { waitUntil: 'commit' });
        const probe = await page.request.get(new URL('/api/health', page.url()).href);
        expect((await probe.json()).ok).toBe(true);
        healthyMs = Math.ceil(performance.now() - started);
      }
      await (activation ? page.locator('.react-flow') : ui('home-view')).waitFor();
      if (measure) checkBudgets(measure, { healthyMs, homeMs: Math.ceil(performance.now() - started) });
      const origin = new URL(page.url()).origin;
      expect(new URL(origin).hostname).toBe('127.0.0.1');
      const info = await page.evaluate(() => window.__OPENTV_DESKTOP__.getAppInfo());
      expect(info).toMatchObject({ appVersion: version, isPackaged: !asar, projectsDir: env.OPENTV_PROJECTS_DIR });
      const runtime = await readRuntime(env.OPENTV_RUNTIME_PATH, origin);
      expect(alive(runtime.pid)).toBe(true);
      await verifyTelemetry(runtime, activeConfig);
      const health = await (await page.request.get(origin + '/api/health', { headers: { 'X-OpenTV-Token': runtime.apiToken } })).json();
      expect(health).toMatchObject({ ok: true, version, projectsDir: info.projectsDir, ffmpegAvailable: !missing });
      if (app) await expect.poll(() => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].isVisible())).toBe(true);
      else await expect.poll(() => page.evaluate(() => document.visibilityState)).toBe('visible');
      const second = async (...args) => {
        const flags = [...options.args, ...args];
        if (!options.chromiumSandbox) flags.unshift('--no-sandbox');
        await promisify(execFile)(executable, flags, { env, timeout: 20_000 });
      };
      async function stop() {
        let lastRuntime = runtime;
        if (app && process.platform === 'darwin') {
          const closed = page.waitForEvent('close');
          await page.evaluate(() => { void window.__OPENTV_DESKTOP__.windowClose(); });
          await closed;
          await expect.poll(() => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)).toBe(0);
          const opened = app.waitForEvent('window');
          await app.evaluate(({ app }) => { app.emit('activate'); });
          const restored = await opened;
          await restored.getByTestId('home-view').waitFor();
          lastRuntime = await readRuntime(env.OPENTV_RUNTIME_PATH, new URL(restored.url()).origin);
          if (lastRuntime.pid !== runtime.pid) expect(alive(runtime.pid)).toBe(false);
          await app.close();
        } else if (app) {
          const closed = app.waitForEvent('close', { timeout: 20_000 });
          await page.evaluate(() => { void window.__OPENTV_DESKTOP__.windowClose(); });
          await closed;
        } else {
          await current.close();
        }
        current = undefined;
        await expect.poll(() => child.exitCode).toBe(0);
        await checkStopped(lastRuntime, env.OPENTV_RUNTIME_PATH);
        expect(errors).toEqual([]);
      }
      async function switchEnvironment(next) {
        // Keep the persisted selection and actual shutdown. The runner must
        // launch the next process so it can attach its own inspector.
        await app.evaluate(({ dialog, app }) => {
          dialog.showMessageBox = async () => ({ response: 1 });
          app.relaunch = () => {};
        });
        await Promise.all([
          app.waitForEvent('close', { timeout: 20_000 }),
          page.evaluate(value => { void window.__OPENTV_DESKTOP__.switchApiEnvironment(value); }, next),
        ]);
        current = undefined;
        await checkStopped(runtime, env.OPENTV_RUNTIME_PATH);
        env.OPENTV_RUNTIME_PATH = join(env.OPENTV_HOME, 'desktop-candidate', next, 'runtime.json');
        activeConfig = join(dirname(env.OPENTV_RUNTIME_PATH), 'config.json');
      }
      async function crash() {
        const exited = once(child, 'exit');
        expect(child.kill('SIGKILL')).toBe(true);
        expect(await exited).toEqual([null, 'SIGKILL']);
        current = undefined;
      }
      return { app, page, origin, health, ui, stop, crash, second, runtime, switchEnvironment };
    }
    try {
      await use({ home, start, executable, env, config });
      expect(errors).toEqual([]);
    } finally {
      if (current) {
        const page = current.context.pages()[0];
        if (page && testInfo.status !== testInfo.expectedStatus) {
          await testInfo.attach('last-window', {
            body: await page.screenshot({ timeout: 5000 }).catch(() => Buffer.alloc(0)), contentType: 'image/png',
          });
        }
        await current.close().catch(() => current.child.kill());
      }
      await rm(home, { recursive: true, force: true, maxRetries: 5 });
    }
  },
});
