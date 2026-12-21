import { chromium } from 'playwright';
import { spawn } from 'node:child_process';
import { cp } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { until } from './lifecycle.mjs';
import { closePackagedApp } from './close.mjs';

// Only the native shell specs mock Electron menus and dialogs. Load the same
// ASAR in the pinned development runtime, leaving the installed bundle intact.
export async function shellRuntime(executable, dir) {
  const resources = join(dirname(executable), process.platform === 'darwin' ? '../Resources' : 'resources');
  // In development the main bundle resolves the sidecar two levels above dist/main.mjs.
  await cp(join(resources, 'app-server'), dir, { recursive: true });
  const asar = join(dir, 'app.asar');
  await cp(join(resources, 'app.asar'), asar);
  return { executable: (await import('electron')).default, asar };
}

// Installed clients disable the Node inspector. Attach only to Chromium.
export async function launchPackaged({ executablePath, args, env, timeout, chromiumSandbox = true, updateSplash = false }) {
  const child = spawn(executablePath, [
    ...(process.platform === 'win32' ? ['--enable-logging=stderr'] : []),
    ...(chromiumSandbox ? [] : ['--no-sandbox']),
    '--remote-debugging-port=0', '--remote-debugging-address=127.0.0.1', ...args,
  ], { stdio: ['ignore', 'ignore', 'pipe'], env });
  let browser;
  async function close() {
    try {
      await closePackagedApp(child, browser?.contexts()[0]?.pages()[0], 20_000, executablePath,
        { logs: env?.HOME && join(env.HOME, 'Library', 'Logs') });
    } finally {
      await browser?.close();
    }
  }
  try {
    const endpoint = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Timed out waiting for Chromium')), timeout);
      let log = '';
      child.once('error', error => { clearTimeout(timer); reject(error); });
      child.once('exit', code => {
        clearTimeout(timer);
        reject(new Error('Early Electron exit ' + code));
      });
      child.stderr.on('data', chunk => {
        log = (log + chunk).slice(-4096);
        const ws = /DevTools listening on (ws:\/\/127\.0\.0\.1:\d+\/devtools\/browser\/[\da-f-]+)\s/.exec(log);
        if (ws) {
          clearTimeout(timer);
          resolve(ws[1]);
        }
      });
    });
    // Recovery creates the window before the sidecar is ready. A CDP session
    // attached to that empty target can miss the first persistent-partition page.
    const targets = new URL('/json/list', endpoint);
    targets.protocol = 'http:';
    await until(async () => {
      const response = await fetch(targets, { redirect: 'error', signal: AbortSignal.timeout(3000) });
      const pages = await response.json();
      const prefix = updateSplash ? 'data:text/html' : 'http://127.0.0.1:';
      if (!pages.some(p => p.type === 'page' && p.url.startsWith(prefix))) {
        throw new Error('Waiting for the local workspace target');
      }
    }, updateSplash ? 10_000 : 60_000);
    browser = await chromium.connectOverCDP(endpoint, { isLocal: true, timeout: 30_000 });
    const context = browser.contexts()[0];
    const page = context.pages()[0] ?? await context.waitForEvent('page', { timeout: 60_000 });
    return { child, context, page, close };
  } catch (error) {
    await close().catch(() => child.kill());
    throw error;
  }
}
