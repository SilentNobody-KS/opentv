import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { checkLoopbackConnections, packagedChecks, sampleMemory } from './startup.mjs';
import { mediaEnv } from './lifecycle.mjs';
import { seedProject, verifyProject } from './install.mjs';
import { test, expect, candidate, missing, version } from './fixture.mjs';

async function checkExport(origin, project, health, home, apiToken) {
  const clip = path.join(home, 'sample.mp4');
  const audio = path.join(home, 'sample.wav');
  const options = { env: mediaEnv(home), encoding: 'utf8', timeout: 30000 };
  const generate = (...args) => execFileSync(health.ffmpegPath,
    ['-loglevel', 'error', '-y', '-f', 'lavfi', '-i', ...args], options);
  generate('color=s=320x180:d=0.5:r=24', '-c:v', 'mpeg4', clip);
  generate('sine=duration=1', audio);
  const response = await fetch(`${origin}/api/projects/${project.id}/canvases/${project.activeCanvasId}/stitch?wait=1`, {
    method: 'POST', headers: { 'X-OpenTV-Token': apiToken, Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      clipPaths: [clip, clip], audioPaths: [audio, audio],
      subtitles: [{ startSec: 0, endSec: 0.8, text: 'Smoke' }],
    }),
    signal: AbortSignal.timeout(60000),
  });
  const result = await response.json();
  assert.equal(result.job?.status, 'completed', result.error);
  const output = path.join(project.rootDir, result.asset.relativePath);
  const probe = execFileSync(health.ffprobePath, [
    '-v', 'error', '-show_entries', 'stream=codec_name', '-of', 'json', output,
  ], options);
  assert.deepEqual(JSON.parse(probe).streams.map(s => s.codec_name), ['h264', 'aac', 'mov_text']);
}

test('installed sidecar, MCP, media, saved project and clean restart', async ({ desktop }) => {
  const first = await desktop.start({ measure: 'create' });
  const { origin, page, health, ui, runtime, stop } = first;
  const { streams, layout } = packagedChecks(version, desktop.env.OPENTV_E2E_PUBLIC_VERSION);
  await checkLoopbackConnections(page, streams);
  if (layout) {
    const isolated = candidate || process.env.OPENTV_UPDATE_CHANNEL === 'test';
    // Packaged clients expose only Chromium CDP. Check the manifest written by
    // this launch. OS folder APIs can resolve the disposable user's native home.
    const roots = process.platform === 'win32' ? [desktop.env.APPDATA, process.env.APPDATA]
      : process.platform === 'darwin' ? [desktop.home, homedir()].map(home => path.join(home, 'Library/Application Support'))
      : [desktop.env.XDG_CONFIG_HOME];
    const profile = roots.filter(Boolean).map(root => path.join(root, isolated ? 'OpenTV Test' : 'OpenTV'))
      .find(dir => existsSync(path.join(dir, 'layout.json')));
    assert.ok(profile, 'Missing storage manifest in the expected profile');
    const manifest = JSON.parse(readFileSync(path.join(profile, 'layout.json'), 'utf8'));
    expect(manifest).toMatchObject({ formatVersion: 1, profile, runtime: desktop.env.OPENTV_RUNTIME_PATH });
  }
  await sampleMemory(first, 'create-home');
  if (process.platform === 'linux') {
    const proc = '/proc/' + runtime.pid;
    const [exe, script] = readFileSync(proc + '/cmdline', 'utf8').split('\0');
    expect(exe).toBe(desktop.executable);
    expect(script).toMatch(/\/app-server\/server\/index.mjs$/);
    expect(readFileSync(proc + '/environ', 'utf8').split('\0')).toContain('PATH=');
  }
  if (!missing) {
    const resources = process.platform === 'darwin' ? '../Resources' : 'resources';
    for (const key of ['ffmpeg', 'ffprobe']) {
      expect(health[key + 'Path']).toBe(desktop.env[key.toUpperCase() + '_PATH'] ??
        path.join(path.dirname(desktop.executable), resources, 'app-server', 'media', key + (process.platform === 'win32' ? '.exe' : '')));
    }
  }
  await expect(ui('api-environment-badge')).toHaveCount(candidate ? 1 : 0);
  expect(await page.evaluate(() => typeof window.__OPENTV_DESKTOP__.switchApiEnvironment === 'function')).toBe(candidate);
  const check = await page.request.post(origin + '/api/mcp/check', { headers: { 'X-OpenTV-Token': runtime.apiToken, Origin: origin }, data: { mode: 'both' } });
  expect(await check.json()).toMatchObject({ http: { ok: true }, stdio: { ok: true } });
  await ui('home-import-menu').click();
  await ui('link-folder-btn').click();
  await expect(ui('link-folder-modal').locator('.otv-modal-body button').first()).toBeVisible();
  await page.goto(origin + '/settings/general');
  await expect(ui('settings-modal')).toBeVisible();
  await expect(ui('settings-api-environment')).toHaveCount(candidate ? 1 : 0);
  await page.goto(origin + '/settings/privacy');
  await expect(page.locator('body')).toContainText(missing ? /FFmpeg missing|缺少 FFmpeg/ : /FFmpeg Ready|FFmpeg 已就绪/);
  const seed = await seedProject(origin, runtime.apiToken);
  const { project } = seed;
  if (!missing) await checkExport(origin, project, health, desktop.home, runtime.apiToken);
  await stop();
  const next = await desktop.start({ measure: 'reopen' });
  await sampleMemory(next, 'reopen-home');
  await verifyProject(seed, desktop.config, next.origin, next.runtime.apiToken);
  const opened = await next.page.request.get(next.origin + '/api/projects/' + project.id, { headers: { 'X-OpenTV-Token': next.runtime.apiToken } });
  expect(await opened.json()).toMatchObject({ project: { name: project.name }, activeCanvas: { id: project.activeCanvasId } });
  await next.page.goto(next.origin + '/projects/' + project.id + '/canvas/' + project.activeCanvasId);
  await expect(next.ui('canvas-sub-bar')).toBeVisible();
  await expect(next.page.locator('.react-flow')).toBeVisible();
  await sampleMemory(next, 'reopen-canvas');
  await next.stop();
  await verifyProject(seed, desktop.config);
});

test('home drafts follow the renderer across sidecar ports', async ({ desktop }) => {
  const first = await desktop.start();
  const draft = 'A draft </script> with spaces';
  await first.ui('home-composer-input').fill(draft);
  await first.stop();
  desktop.env.OPENTV_PORT = '0';
  const next = await desktop.start();
  expect(next.origin).not.toBe(first.origin);
  await expect(next.ui('home-composer-input')).toHaveValue(draft);
  await next.stop();
});

for (const [state, savedDraft] of [['missing', null], ['cleared', ''], ['edited', 'Keep this draft']]) {
  test(`upgrade after a downgrade handles the ${state} draft behind a v2 marker`, async ({ desktop }) => {
    test.skip(process.platform !== 'linux' || candidate, 'Models the stable profile under isolated XDG directories');
    if (desktop.env.OPENTV_PORT === '41730') desktop.env.OPENTV_PORT = '41731';
    const current = await desktop.start();
    if (savedDraft !== null) {
      await current.ui('home-composer-input').fill('Original draft');
      await current.ui('home-composer-input').fill(savedDraft);
    }
    await current.stop();
    const root = desktop.env.XDG_CONFIG_HOME;
    const file = readdirSync(root, { recursive: true }).find(name => path.basename(name) === 'renderer-port');
    const marker = path.join(root, file);
    expect(readFileSync(marker, 'utf8')).toBe('v2:' + new URL(current.origin).port);

    // A 0.1.3 launch uses the conventional port without reading or writing the journal.
    // Bypass migration for that launch, then restore the original marker and its time.
    const saved = marker + '.saved';
    renameSync(marker, saved);
    writeFileSync(marker, 'v2:41730');
    desktop.env.OPENTV_PORT = '41730';
    const previous = await desktop.start();
    expect(new URL(previous.origin).port).toBe('41730');
    await previous.ui('home-composer-input').fill('Edited after downgrade');
    await previous.stop();
    renameSync(saved, marker);
    const cache = path.join(path.dirname(marker), 'compile-cache', '0.1.3');
    mkdirSync(cache, { recursive: true });
    utimesSync(cache, new Date(), new Date());

    desktop.env.OPENTV_PORT = '0';
    const upgraded = await desktop.start();
    const recovered = await upgraded.ui('home-composer-input').inputValue();
    await upgraded.ui('home-composer-input').fill('');
    await upgraded.stop();
    const next = await desktop.start();
    await expect(next.ui('home-composer-input')).toHaveValue('');
    await next.stop();
    expect(recovered).toBe(savedDraft ?? 'Edited after downgrade');
  });
}

for (const port of ['49201', '41730']) {
  test(`unmarked renderer storage survives ${port} → random → ${port}`, async ({ desktop }) => {
    test.skip(process.platform !== 'linux', 'Uses the isolated XDG profile to simulate an older install');
    desktop.env.OPENTV_PORT = port;
    const first = await desktop.start();
    expect(new URL(first.origin).port).toBe(port);
    await first.ui('home-composer-input').fill('Before upgrade');
    const cdp = await first.page.context().newCDPSession(first.page);
    await cdp.send('DOMStorage.setDOMStorageItem', {
      storageId: { securityOrigin: first.origin, isLocalStorage: true }, key: 'test.preference', value: 'original',
    });
    await first.stop();
    const root = desktop.env.XDG_CONFIG_HOME;
    const markers = readdirSync(root, { recursive: true }).filter(file => path.basename(file) === 'renderer-port');
    expect(markers).toHaveLength(1);
    unlinkSync(path.join(root, markers[0]));

    desktop.env.OPENTV_PORT = '0';
    const next = await desktop.start();
    expect(next.origin).not.toBe(first.origin);
    const read = async session => {
      const client = await session.page.context().newCDPSession(session.page);
      const { entries } = await client.send('DOMStorage.getDOMStorageItems', {
        storageId: { securityOrigin: session.origin, isLocalStorage: true },
      });
      return [await session.ui('home-composer-input').inputValue(), new Map(entries).get('test.preference')];
    };
    const migrated = await read(next);
    await next.stop();

    desktop.env.OPENTV_PORT = port;
    const back = await desktop.start();
    expect(back.origin).toBe(first.origin);
    const returned = await read(back);
    await back.stop();
    expect([migrated, returned]).toEqual([['Before upgrade', 'original'], ['Before upgrade', 'original']]);
  });
}

test('manual HTTP setup explains session lifetime and the persistent transport', async ({ desktop }) => {
  const { page, origin, ui, stop, runtime } = await desktop.start();
  await page.goto(origin + '/mcp-hub');
  await ui('mcp-advanced-toggle').click();
  await page.getByRole('tab', { name: /^HTTP/ }).click();
  await expect(ui('mcp-session-note')).toContainText(/restart.*Stdio/);
  // Hold the new session's response to check that the old bearer can't be copied.
  const gate = Promise.withResolvers();
  let requested = false;
  await page.route('**/api/mcp/config', async route => {
    requested = true;
    await gate.promise;
    await route.continue();
  });
  try {
    process.kill(runtime.pid, 'SIGKILL');
    await expect.poll(() => requested).toBe(true);
    await expect(ui('mcp-setup-wizard')).toHaveCount(0);
  } finally {
    gate.resolve();
  }
  await expect(ui('mcp-session-note')).toContainText(/restart.*Stdio/);
  await stop();
});

test('startup MCP failures identify the host and allow a sync retry with no connected clients', async ({ desktop }) => {
  const home = desktop.env.OPENTV_HOME;
  const configFile = path.join(desktop.home, 'cursor.json');
  const desktopEndpoint = candidate ? 'candidate-test' : desktop.env.OPENTV_UPDATE_CHANNEL === 'test' ? 'candidate-prod' : 'stable';
  desktop.env.OPENTV_AUTO_CONNECT_MCP = '0';
  mkdirSync(home, { recursive: true });
  writeFileSync(configFile, '{');
  writeFileSync(path.join(home, 'install-state.json'), JSON.stringify({
    managedBy: '@opentv/installer', hosts: { cursor: { transport: 'http', configFile, desktopEndpoint } },
  }));
  const { page, origin, ui, stop, runtime } = await desktop.start();
  await page.goto(origin + '/mcp-hub');
  await expect(ui('mcp-sync-failures')).toContainText('Cursor');
  await page.route(/\/mcp\/sync$/, route => route.fulfill({ status: 500, json: { error: 'Retry unavailable' } }), { times: 1 });
  await ui('mcp-sync-all-btn').click();
  await expect(ui('mcp-sync-failures')).toContainText('Retry unavailable');
  writeFileSync(configFile, JSON.stringify({ mcpServers: { opentv: { url: 'http://127.0.0.1:41730/mcp' } } }));
  await ui('mcp-sync-all-btn').click();
  await expect(ui('mcp-sync-failures')).toHaveCount(0);
  const entry = JSON.parse(readFileSync(configFile, 'utf8')).mcpServers.opentv;
  expect(entry.url).toBe(origin + '/mcp');
  expect(entry.headers?.Authorization === 'Bearer ' + runtime.mcpToken).toBe(true);
  await stop();
});

test('MCP settings copy authenticated HTTP configuration without rendering credentials', async ({ desktop }) => {
  const { page, origin, stop } = await desktop.start();
  await page.goto(origin + '/settings/mcp');
  const row = page.locator('.otv-sc-row').filter({ hasText: 'Streamable HTTP Endpoint' });
  await page.evaluate(() => {
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: async value => { window.copiedConfig = value; } } });
  });
  await row.locator('button').click();
  expect(await page.evaluate(() => {
    if (!window.copiedConfig?.startsWith('{')) return false;
    const entry = JSON.parse(window.copiedConfig).mcpServers.opentv;
    return entry.url === location.origin + '/mcp' && /^Bearer [\w-]+$/.test(entry.headers?.Authorization);
  })).toBe(true);
  await page.getByRole('tab', { name: /ChatGPT/ }).click();
  expect(await page.evaluate(() => !document.body.innerText.includes(
    JSON.parse(window.copiedConfig).mcpServers.opentv.headers.Authorization.slice(7)))).toBe(true);
  await stop();
});
