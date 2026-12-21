import { telemetryOff } from '../scripts/smoke-telemetry.mjs';
import { BRAND } from '../../shared/brand.ts';
import { findFreePort } from '../src/sidecar-ports.ts';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { test, expect, candidate } from './fixture.mjs';

test.use({ nativeShell: true });

async function clickMenu(app, label) {
  await app.evaluate(({ Menu, BrowserWindow }, label) => {
    const item = Menu.getApplicationMenu().items.flatMap(menu => menu.submenu.items)
      .find(item => item.label === label && item.visible && item.enabled);
    if (!item) throw new Error('Missing menu command ' + label);
    item.click(item, BrowserWindow.getAllWindows()[0], {});
  }, label);
}

async function checkLocale({ app, page }, zh) {
  await expect.poll(() => app.evaluate(({ Menu }) => Menu.getApplicationMenu().items
    .filter(menu => menu.visible).map(menu => menu.label))).toEqual(
    expect.arrayContaining(zh ? ['文件', '编辑', '显示'] : ['File', 'Edit', 'View']));
  if (process.platform === 'darwin') {
    const labels = await app.evaluate(({ Menu }) => Menu.getApplicationMenu().items
      .filter(item => item.visible).map(item => [item.label, item.submenu.items.filter(i => i.visible).map(i => i.label)]));
    expect(labels[0][1]).toContain(zh ? '检查更新…' : 'Check for Updates…');
    expect(labels.map(([name]) => name)).toContain(zh ? '窗口' : 'Window');
  }
  const dialogs = await app.evaluateHandle(({ dialog }) => {
    const calls = [];
    dialog.showOpenDialog = async (...args) => {
      calls.push(args.at(-1));
      return { canceled: true, filePaths: [] };
    };
    dialog.showMessageBox = async (...args) => {
      calls.push(args.at(-1));
      return { response: 0 };
    };
    return calls;
  });
  await page.evaluate(async () => {
    await window.opentvDesktop.selectFolder();
    window.flushCanvasSaves = async () => false;
    window.stayed = true;
  });
  await clickMenu(app, zh ? '重新加载' : 'Reload');
  await expect.poll(() => dialogs.evaluate(calls => calls.length)).toBe(2);
  expect(await dialogs.jsonValue()).toMatchObject([
    { title: zh ? `连接本地 ${BRAND.displayName} 文件夹` : `Connect Local ${BRAND.displayName} Folder`,
      buttonLabel: zh ? '选择文件夹' : 'Select Folder' },
    { buttons: zh ? ['留下', '放弃并离开'] : ['Stay', 'Discard and leave'], defaultId: 0, cancelId: 0 },
  ]);
  await dialogs.dispose();
  expect(await page.evaluate(() => { window.flushCanvasSaves = async () => true; return window.stayed; })).toBe(true);
  await Promise.all([page.waitForEvent('load'), clickMenu(app, zh ? '重新加载' : 'Reload')]);
  await expect(page.getByTestId('home-view')).toBeVisible();
}

for (const locale of ['en-US', 'zh-CN', 'system']) {
  test('native menus, save veto and persisted locale from ' + locale, async ({ desktop }) => {
    const session = await desktop.start({ locale, settings: { theme: 'light' } });
    const { app, page, ui } = session;
    const zh = locale === 'system' ? await app.evaluate(({ app }) => app.getLocale().startsWith('zh')) : locale === 'zh-CN';
    await checkLocale(session, zh);
    await ui('sidebar-user-btn').click();
    await ui(zh ? 'locale-en-btn' : 'locale-zh-btn').click();
    const target = zh ? 'en-US' : 'zh-CN';
    await expect.poll(async () => JSON.parse(await readFile(desktop.config, 'utf8')).settings.locale).toBe(target);
    await checkLocale(session, !zh);
    if (process.platform === 'darwin') {
      await clickMenu(app, zh ? 'Settings…' : '设置…');
      await expect(ui('settings-modal')).toBeVisible();
      await ui('settings-go-back').click();
    }
    await expect(ui('new-canvas-card')).toBeEnabled();
    await clickMenu(app, zh ? 'New Project' : '新建项目');
    await expect(page.locator('.react-flow')).toBeVisible();
    await session.stop();
    const next = await desktop.start();
    await checkLocale(next, !zh);
    expect(await next.app.evaluate(({ nativeTheme }) => nativeTheme.themeSource)).toBe('light');
    await next.stop();
  });
}

test('Windows resolves both installed protocols to the installed executable', async ({ desktop }) => {
  test.skip(process.platform !== 'win32' || process.env.OPENTV_DISPOSABLE_USER !== '1');
  // Only the native shell fixture exposes Electron's main process.
  const { app, stop } = await desktop.start();
  const suffix = candidate || process.env.OPENTV_UPDATE_CHANNEL === 'test' ? '-candidate' : '';
  for (const url of [`opendesign-tv${suffix}://open?project=test`, `opentv-update${suffix}://restart/`]) {
    const handler = await app.evaluate(async ({ app }, uri) => (await app.getApplicationInfoForProtocol(uri)).path, url);
    expect(handler.toLowerCase(), url).toBe(process.env.OPENTV_E2E_EXE.toLowerCase());
  }
  await stop();
});

test('a cold launch with a project protocol URL opens the requested canvas', async ({ desktop }) => {
  const { page, origin, runtime, stop } = await desktop.start();
  const created = await page.request.post(origin + '/api/projects', { headers: { 'X-OpenTV-Token': runtime.apiToken, Origin: origin }, data: { name: 'Cold launch' } });
  const { project } = await created.json();
  await stop();

  const isolated = candidate || process.env.OPENTV_UPDATE_CHANNEL === 'test';
  const scheme = isolated ? 'opendesign-tv-candidate' : 'opendesign-tv';
  const next = await desktop.start({ activation: scheme + '://open?project=' + project.id });
  expect(new URL(next.page.url()).pathname.split('/').slice(0, 4)).toEqual(['', 'projects', project.id, 'canvas']);
  await next.stop();
});

test('second launch restores the original window, imports bundles and rejects unsafe URLs', async ({ desktop }) => {
  const { app, page, second, origin, runtime, stop } = await desktop.start();
  const calls = await app.evaluateHandle(({ app, BrowserWindow, shell, dialog }) => {
    const calls = { id: BrowserWindow.getAllWindows()[0].id, instances: 0, errors: [], urls: [] };
    app.on('second-instance', () => calls.instances++);
    dialog.showErrorBox = (_, message) => calls.errors.push(message);
    shell.openExternal = async url => { calls.urls.push(url); };
    BrowserWindow.getAllWindows()[0].hide();
    return calls;
  });
  const originalId = await calls.evaluate(c => c.id);
  await second();
  await expect.poll(() => calls.evaluate(c => c.instances)).toBe(1);
  await expect.poll(() => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().map(
    w => ({ id: w.id, restored: w.isVisible() && !w.isMinimized() })))).toEqual([{ id: originalId, restored: true }]);
  const url = 'https://example.invalid/';
  const config = { url: origin + '/mcp' };
  const cursor = 'cursor://anysphere.cursor-deeplink/mcp/install?name=opentv&config=' +
    encodeURIComponent(Buffer.from(JSON.stringify(config)).toString('base64'));
  const vscode = 'vscode:mcp/install?' + encodeURIComponent(JSON.stringify({ name: 'opentv', ...config }));
  const urls = [url, cursor, vscode, 'https://open-design.ai/', 'file:///', 'javascript:void(0)', 'vscode://invalid'];
  const results = await page.evaluate(async urls => {
    const results = [];
    for (const url of urls) results.push((await window.__OPENTV_DESKTOP__.openExternal(url)).ok);
    return results;
  }, urls);
  expect(results).toEqual([true, true, true, !candidate, false, false, false]);
  expect(await calls.evaluate(c => c.urls)).toEqual(urls.slice(0, candidate ? 3 : 4));
  const bundle = join(desktop.home, '测试 bundle.opentv.zip');
  await writeFile(bundle, 'corrupt');
  await second(bundle);
  await expect.poll(() => calls.evaluate(c => c.errors)).toEqual([expect.stringContaining('Failed to import bundle')]);
  const created = await page.request.post(origin + '/api/projects', { headers: { 'X-OpenTV-Token': runtime.apiToken, Origin: origin }, data: { name: 'Import' } });
  const { project } = await created.json();
  const archive = await page.request.get(origin + '/api/projects/' + project.id + '/export?wait=1', { headers: { 'X-OpenTV-Token': runtime.apiToken } });
  expect(archive.ok()).toBe(true);
  await writeFile(bundle, await archive.body());
  await second(bundle);
  await expect(page.locator('.react-flow')).toBeVisible();
  const count = async session => (await (await session.page.request.get(session.origin + '/api/projects', { headers: { 'X-OpenTV-Token': session.runtime.apiToken } })).json()).projects.length;
  expect(await count({ page, origin, runtime })).toBe(2);
  await stop();
  const next = await desktop.start({ activation: bundle });
  expect(await count(next)).toBe(3);
  await next.stop();
});

test('login fails offline, local canvas still saves and retry recovers without live auth', async ({ desktop }) => {
  const { app, origin, runtime, page, ui, stop } = await desktop.start();
  const { account } = await (await page.request.get(origin + '/api/account/status?refresh=true', { headers: { 'X-OpenTV-Token': runtime.apiToken } })).json();
  expect(account).toMatchObject({ signedIn: false, connectorInstalled: true, connectorVersion: '0.1.14' });
  if (candidate) {
    const prompt = await app.evaluateHandle(({ dialog }) => {
      const calls = [];
      dialog.showMessageBox = async (...args) => { calls.push(args.at(-1)); return { response: 0 }; };
      return calls;
    });
    await page.evaluate(() => window.__OPENTV_DESKTOP__.switchApiEnvironment('prod'));
    expect(await prompt.jsonValue()).toMatchObject([{ message: 'Restart in PROD?', cancelId: 0 }]);
    await expect(ui('api-environment-badge')).toBeVisible();
  }
  const login = origin + '/api/account/login';
  const button = ui('opendesign-login');
  const requests = [];
  let offline = true;
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  await page.route(login, async route => {
    requests.push(route.request().method());
    if (offline) return route.abort('internetdisconnected');
    await gate;
    await route.fulfill({ json: { account } });
  });
  await page.goto(origin + '/settings/account');
  await button.click();
  await expect(ui('login-notice')).toHaveAttribute('data-state', 'network_error');
  await expect(ui('login-notice').getByRole('status')).toBeVisible();
  await expect(ui('login-retry')).toBeEnabled();
  await expect(button).toBeEnabled();
  await page.goto(origin);
  await ui('new-canvas-card').click();
  await expect(page.locator('.react-flow')).toBeVisible();
  const saved = page.waitForResponse(r => r.request().method() === 'PUT' && r.url().includes('/canvases/'));
  await page.locator('.otv-rail').getByRole('button', { name: 'Add', exact: true }).click();
  await page.locator('.otv-menu-node-item').getByText('Video', { exact: true }).click();
  expect((await (await saved).json()).canvas.nodes.length).toBe(1);
  offline = false;
  await page.goto(origin + '/settings/account');
  const recovered = page.waitForResponse(login);
  await button.click();
  await expect(button).toBeDisabled();
  release();
  expect((await recovered).ok()).toBe(true);
  await expect(button).toBeEnabled();
  expect(requests).toEqual(['POST', 'POST']);
  await stop();
});

if (candidate) test('candidate restarts with isolated preferences in both directions', async ({ desktop }) => {
  const first = await desktop.start();
  const prod = join(desktop.env.OPENTV_HOME, 'desktop-candidate/prod/config.json');
  await first.switchEnvironment('prod');
  await mkdir(dirname(prod), { recursive: true });
  await writeFile(prod, JSON.stringify({ settings: { locale: 'zh-CN', ...telemetryOff } }));
  const switched = await desktop.start();
  await expect(switched.ui('api-environment-badge')).toHaveCount(0);
  await checkLocale(switched, true);
  await switched.switchEnvironment('test');
  const back = await desktop.start();
  await expect(back.ui('api-environment-badge')).toBeVisible();
  await checkLocale(back, false);
  await back.stop();
});

test('failed save vetoes window close and retry persists the edit', async ({ desktop }) => {
  const { app, page, ui, stop } = await desktop.start();
  await ui('new-canvas-card').click();
  await expect(page.locator('.react-flow')).toBeVisible();
  const prompt = await app.evaluateHandle(({ dialog }) => {
    const messages = [];
    dialog.showMessageBox = async (...args) => {
      messages.push(args.at(-1).message);
      return { response: 0 };
    };
    return messages;
  });
  const endpoint = '**/api/projects/*/canvases/*';
  await page.route(endpoint, route => route.request().method() === 'PUT'
    ? route.fulfill({ status: 503, json: {} }) : route.continue());
  try {
    await page.locator('.otv-rail').getByRole('button', { name: 'Add', exact: true }).click();
    await page.locator('.otv-menu-node-item').getByText('Video', { exact: true }).click();
    await expect(ui('retry-canvas-save')).toBeVisible();
    await page.evaluate(() => { void window.__OPENTV_DESKTOP__.windowClose(); });
    await expect.poll(() => prompt.jsonValue()).toEqual(['Could not verify canvas saves']);
    await expect(page.locator('.react-flow__node')).toHaveCount(1);
  } finally {
    await page.unroute(endpoint);
  }
  await ui('retry-canvas-save').click();
  await expect(ui('retry-canvas-save')).toBeHidden();
  await page.reload();
  await expect(page.locator('.react-flow__node')).toHaveCount(1);
  await stop();
});

test('API popups download authenticated content in the Studio window', async ({ desktop }) => {
  const { app, page, origin, stop } = await desktop.start();
  const file = join(desktop.home, 'projects.json');
  await app.evaluate(({ BrowserWindow, shell }, file) => {
    shell.openExternal = async () => { throw new Error('Unexpected API popup in browser'); };
    const contents = BrowserWindow.getAllWindows()[0].webContents;
    contents.session.once('will-download', (_event, item) => item.setSavePath(file));
  }, file);
  await page.evaluate(url => { window.open(url, '_blank'); }, origin + '/api/projects');
  await expect.poll(() => readFile(file, 'utf8').catch(error => error.code)).toContain('"projects"');
  await stop();
});

test('managed development sidecars retain the draft when the port changes', async ({ desktop }) => {
  const first = await desktop.start();
  await first.ui('home-composer-input').fill('A development draft');
  await first.stop();
  desktop.env.OPENTV_PORT = '0';
  const next = await desktop.start();
  expect(next.origin).not.toBe(first.origin);
  await expect(next.ui('home-composer-input')).toHaveValue('A development draft');
  await next.stop();
});

async function rendererEntries(session) {
  const client = await session.page.context().newCDPSession(session.page);
  const { entries } = await client.send('DOMStorage.getDOMStorageItems', {
    storageId: { securityOrigin: session.origin, isLocalStorage: true },
  });
  return entries;
}

async function seedLegacyStorage(first, port, draft) {
  const [key] = (await rendererEntries(first)).find(([, value]) => value === 'new custom');
  return first.app.evaluate(async ({ BrowserWindow, WebContentsView }, { key, port, draft }) => {
    const { session } = BrowserWindow.getAllWindows()[0].webContents;
    const view = new WebContentsView({ webPreferences: { session, sandbox: true } });
    try {
      await view.webContents.loadURL('data:text/html,<html></html>', { baseURLForDataURL: 'http://127.0.0.1:' + port + '/' });
      await view.webContents.executeJavaScript(`localStorage.setItem(${JSON.stringify(key)}, ${JSON.stringify(draft)});
        localStorage.setItem('legacy.preference', 'keep')`);
      session.flushStorageData();
      return session.storagePath;
    } finally {
      view.webContents.close();
    }
  }, { key, port, draft });
}

test('first upgrade keeps existing storage on an explicit custom port', async ({ desktop }) => {
  if (desktop.env.OPENTV_PORT === '41730') desktop.env.OPENTV_PORT = '41731';
  const first = await desktop.start();
  await first.ui('home-composer-input').fill('new custom');
  const profile = await seedLegacyStorage(first, '41730', 'old default');
  await first.stop();
  // Simulate the unmarked profile of a pre-upgrade release.
  await rm(join(profile, 'renderer-port'));
  desktop.env.OPENTV_PORT = new URL(first.origin).port;
  const next = await desktop.start();
  expect(next.origin).toBe(first.origin);
  await expect(next.ui('home-composer-input')).toHaveValue('new custom');
  await next.stop();
});

test('returning to a previously used port does not restore a deleted draft', async ({ desktop }) => {
  const first = await desktop.start();
  await first.ui('home-composer-input').fill('obsolete draft');
  const profile = await first.app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0].webContents.session.storagePath);
  await first.stop();
  // The most recent session had empty storage. Reuse the older port.
  await writeFile(join(profile, 'renderer-port'), '12345');
  desktop.env.OPENTV_PORT = new URL(first.origin).port;
  const next = await desktop.start();
  expect(next.origin).toBe(first.origin);
  await expect(next.ui('home-composer-input')).toHaveValue('');
  await next.stop();
});

test('a newly encountered legacy port contributes missing keys without rolling back newer edits', async ({ desktop }) => {
  const current = await desktop.start();
  await current.ui('home-composer-input').fill('new custom');
  const port = new URL(current.origin).port === '41730' ? '41731' : '41730';
  // Stand in for an origin that was not discoverable during the first upgrade.
  await seedLegacyStorage(current, port, 'stale');
  await current.stop();
  desktop.env.OPENTV_PORT = port;
  const next = await desktop.start();
  await expect(next.ui('home-composer-input')).toHaveValue('new custom');
  expect(await rendererEntries(next)).toContainEqual(['legacy.preference', 'keep']);
  await next.ui('home-composer-input').fill('');
  await next.stop();
  desktop.env.OPENTV_PORT = new URL(current.origin).port;
  const back = await desktop.start();
  await expect(back.ui('home-composer-input')).toHaveValue('');
  await back.stop();
});

test('same-port retry retires a committed source before accepting a deletion', async ({ desktop }) => {
  const first = await desktop.start();
  const active = new URL(first.origin).port;
  const previous = active === '41730' ? '41731' : '41730';
  await first.ui('home-composer-input').fill('new custom');
  // Native appData can survive across tests. Model the committed copy on
  // both origins explicitly instead of assuming the active one lacks this key.
  const storageId = { securityOrigin: first.origin, isLocalStorage: true };
  const key = 'legacy.preference';
  const client = await first.page.context().newCDPSession(first.page);
  await client.send('DOMStorage.setDOMStorageItem', { storageId, key, value: 'keep' });
  const profile = await seedLegacyStorage(first, previous, 'old draft');
  await first.stop();
  // Simulate interruption after the target write and before source cleanup.
  await writeFile(join(profile, 'renderer-port'), `v2:${active}:${previous}`);
  desktop.env.OPENTV_PORT = active;
  const retry = await desktop.start();
  expect(retry.origin).toBe(first.origin);
  await expect(retry.ui('home-composer-input')).toHaveValue('new custom');
  expect(await rendererEntries(retry)).toContainEqual([key, 'keep']);
  const retryClient = await retry.page.context().newCDPSession(retry.page);
  await retryClient.send('DOMStorage.removeDOMStorageItem', { storageId, key });
  expect(new Map(await rendererEntries(retry)).has(key)).toBe(false);
  await retry.ui('home-composer-input').fill('');
  await retry.stop();
  desktop.env.OPENTV_PORT = previous;
  const back = await desktop.start();
  expect(new URL(back.origin).port).toBe(previous);
  await expect(back.ui('home-composer-input')).toHaveValue('');
  expect(new Map(await rendererEntries(back)).has(key)).toBe(false);
  await back.stop();
});

test('first upgrade to a third port takes the latest write across unmarked origins', async ({ desktop }) => {
  const first = await desktop.start();
  await first.ui('home-composer-input').fill('new custom');
  const profile = await first.app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0].webContents.session.storagePath);
  await first.stop();
  // Simulate a second pre-upgrade session on a different custom port.
  // A matching marker bypasses migration so both origins remain populated.
  const other = String(await findFreePort());
  await writeFile(join(profile, 'renderer-port'), other);
  desktop.env.OPENTV_PORT = other;
  const second = await desktop.start();
  expect(new URL(second.origin).port).toBe(other);
  await second.ui('home-composer-input').fill('second edit');
  await second.stop();

  await rm(join(profile, 'renderer-port'));
  desktop.env.OPENTV_PORT = '0';
  const next = await desktop.start();
  expect(next.origin).not.toBe(first.origin);
  expect(next.origin).not.toBe(second.origin);
  await expect(next.ui('home-composer-input')).toHaveValue('second edit');
  await next.stop();
});
