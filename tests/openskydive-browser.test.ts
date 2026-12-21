import assert from 'node:assert/strict';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { build } from 'vite';
import { launchBrowser, resolveChromeBinary } from './helpers/browser.ts';

declare global {
  interface Window {
    stops: string[][];
    hostVoice(): void;
    unmountVoice(): void;
    releaseVoice(): void;
    statusRequests: AbortSignal[];
    render(settings: boolean): void;
    setPlatform(platform: string): void;
    readOpenSkydivePrefs(): { collapsed: boolean };
    writeOpenSkydivePrefs(prefs: { hidden?: boolean; collapsed?: boolean; sttEngine?: 'stream' | 'local' }): void;
    settingsPatches: { patch: { openSkydivePosition?: unknown }; migrated: boolean }[];
    finishStatus(): void;
    speech: {
      sensevoiceReady: boolean; whisperReady: boolean; streamingAsrReady: boolean;
      checkMethod?: string; status: number; transcribe: number; microphones: number; stopped: number;
      pendingHandshake?: boolean; disconnect?: () => void; socketClosed?: boolean; socketAvailable?: boolean; response: number; speak(): void; partial(text: string): void; turns: string[];
    };
  }
}

const chrome = process.env.CHROME_PATH;
// How the fixture's /api/settings behaves for one launch.
interface Server { down?: boolean; delay?: number; patch?: 'ok' | 'down' | 'ignored' }

async function openCompanion(t: TestContext, delayEngine?: () => Promise<void | 'fail'>, failLauncher = false) {
  const result = await build({
    configFile: false, logLevel: 'error',
    resolve: { alias: { '@': path.resolve('web/src'), '@shared': path.resolve('shared') } },
    esbuild: { jsx: 'automatic' },
    build: {
      write: false, cssCodeSplit: false,
      rollupOptions: { input: 'tests/fixtures/openskydive.tsx', output: { entryFileNames: 'entry.js' } },
    },
  });
  assert.ok('output' in result);
  const engine = result.output.find(asset => asset.type === 'chunk' &&
    Object.keys(asset.modules).some(file => file.endsWith('/voice/VoiceCompanion.tsx')));
  assert.ok(engine);
  const engineRequests: string[] = [];
  const files = new Map(result.output.map(asset => [
    '/' + asset.fileName, asset.type === 'chunk' ? asset.code : asset.source,
  ]));
  const browser = await launchBrowser(t, {
    executablePath: resolveChromeBinary() ?? undefined, args: ['--no-sandbox', '--disable-gpu'],
  });
  const page = await browser.newPage();
  page.setDefaultTimeout(6000);
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(String(error)));
  await page.setRequestInterception(true);
  page.on('request', async request => {
    const name = new URL(request.url()).pathname;
    if (failLauncher && name.includes('/VoiceLauncher-')) return request.respond({ status: 503, body: 'offline' });
    if (name === '/' + engine.fileName) {
      engineRequests.push(name);
      if (await delayEngine?.() === 'fail') return request.respond({ status: 503, body: 'offline' });
    }
    if (name === '/') return request.respond({
      contentType: 'text/html', body: '<main></main><script type="module" src="/entry.js"></script>',
    });
    const body = files.get(name);
    return body ? request.respond({ contentType: 'text/javascript', body }) : request.abort();
  });
  // Every port is a separate origin with its own localStorage, as for desktop test builds.
  async function launch(port = 80, profile: object = {}, server: Server = {}) {
    await page.evaluateOnNewDocument((profile, server) => {
      Object.assign(window, {
        __profile: profile, __settingsDown: server.down, __settingsDelay: server.delay ?? 0, __patch: server.patch ?? 'ok',
      });
    }, profile, server);
    await page.goto(`http://127.0.0.1:${port}/`);
    if (failLauncher) {
      await page.waitForSelector('[data-testid="voice-retry"]');
      const retry = await page.$eval('[data-testid="voice-retry"]', button => button.getBoundingClientRect().bottom);
      assert.ok(retry <= page.viewport()!.height - 54, 'keep the home help button accessible');
      failLauncher = false;
      await page.click('[data-testid="voice-retry"]');
    }
    assert.deepEqual(errors, []);
    await page.waitForSelector('.otv-sk-mini-orb');
  }
  await launch();
  assert.deepEqual(engineRequests, [], 'idle orb must not fetch the voice engine');
  return { page, errors, engineRequests, launch };
}

const browserOptions = { skip: !process.env.CHROME_PATH, timeout: 60_000 };

test('a failed voice launcher can retry without navigating away', browserOptions, async t => {
  const { page, errors } = await openCompanion(t, undefined, true);
  assert.equal(await page.evaluate(() => performance.getEntriesByType('navigation').length), 1);
  assert.deepEqual(errors, []);
});

test('voice chunk failure keeps the workspace, restores the orb and allows retry', browserOptions, async t => {
  const requested = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let offline = true;
  const { page, errors } = await openCompanion(t, async () => {
    requested.resolve();
    await release.promise;
    if (offline) return 'fail';
  });
  await page.evaluate(() => document.querySelector('main')!.dataset.unsaved = 'draft');
  await page.evaluate(() => document.querySelector<HTMLElement>('.otv-sk-mini-orb')!.click());
  await requested.promise;
  const visible = await page.evaluate(() => Boolean(document.querySelector('.otv-sk-mini-orb')));
  release.resolve();
  assert.ok(visible, 'keep the orb visible during the pending import');
  await page.waitForFunction(() => window.readOpenSkydivePrefs().collapsed);
  assert.equal(await page.evaluate(() => document.querySelector('main')?.dataset.unsaved), 'draft');
  assert.deepEqual(errors, []);
  offline = false;
  await page.evaluate(() => document.querySelector<HTMLElement>('.otv-sk-mini-orb')!.click());
  await page.waitForSelector('.otv-sk-pill-main');
  assert.equal(await page.evaluate(() => document.querySelector('main')?.dataset.unsaved), 'draft');
  assert.deepEqual(errors, []);
});

test('opening the voice engine preserves the dragged position with read-only storage', browserOptions, async t => {
  const { page, errors } = await openCompanion(t);
  await page.evaluate(() => {
    window.setPlatform('MacIntel');
    Storage.prototype.setItem = () => { throw new DOMException('Read-only', 'QuotaExceededError'); };
  });
  await page.$eval('.otv-sk-mini-orb', orb => {
    orb.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, clientX: 20, clientY: 30 }));
    orb.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, clientX: 260, clientY: 170 }));
    orb.dispatchEvent(new PointerEvent('pointerup', { bubbles: true }));
  });
  await page.waitForSelector('.otv-vc-root.is-custom-pos');
  const position = () => page.$eval('.otv-vc-root', el => el.getAttribute('style'));
  const dragged = await position();
  assert.ok(dragged);
  await page.keyboard.down('Alt');
  await page.keyboard.press('Space');
  await page.keyboard.up('Alt');
  await page.waitForSelector('.otv-sk-pill-main');
  assert.equal(await position(), dragged);
  assert.deepEqual(errors, []);
});

test('the first microphone shortcut still works with read-only preferences', browserOptions, async t => {
  const { page, errors } = await openCompanion(t);
  await page.evaluate(() => {
    window.setPlatform('MacIntel');
    Storage.prototype.setItem = () => { throw new DOMException('Read-only', 'QuotaExceededError'); };
  });
  await page.keyboard.down('Alt');
  await page.keyboard.press('Space');
  await page.keyboard.up('Alt');
  await page.waitForSelector('.otv-sk-circle-btn.is-stop');
  await page.click('.otv-sk-circle-btn.is-stop');
  await page.click('.otv-sk-circle-btn.is-open');
  await page.waitForSelector('.otv-sk-pill-main');
  assert.deepEqual(errors, []);
});

for (const cancel of ['shortcut', 'hide', 'escape']) {
  test('cancel a pending microphone activation via ' + cancel, browserOptions, async t => {
    const requested = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const { page, errors } = await openCompanion(t, () => {
      requested.resolve();
      return release.promise;
    });
    await page.evaluate(() => window.setPlatform('MacIntel'));
    const toggle = async () => {
      await page.keyboard.down('Alt');
      await page.keyboard.press('Space');
      await page.keyboard.up('Alt');
    };
    await toggle();
    await requested.promise;
    if (cancel === 'hide') await page.evaluate(() => window.writeOpenSkydivePrefs({ hidden: true }));
    else if (cancel === 'escape') {
      await page.keyboard.press('Escape');
      await page.keyboard.press('Escape');
    } else await toggle();
    release.resolve();
    await page.waitForNetworkIdle();
    if (cancel === 'hide') {
      assert.equal(await page.$('.otv-vc-root'), null);
      await page.evaluate(() => window.writeOpenSkydivePrefs({ hidden: false }));
    }
    await page.waitForSelector('.otv-sk-pill-main');
    assert.equal(await page.$('.otv-sk-circle-btn.is-stop'), null);
    assert.equal(await page.evaluate(() => window.statusRequests.length), 0);
    assert.deepEqual(errors, []);
  });
}

test('OpenSkydive honors a second setting change while the voice chunk loads', browserOptions, async t => {
  const { page, errors, engineRequests } = await openCompanion(t);
  const original = await page.$('.otv-sk-mini-orb');
  assert.ok(original);
  await page.evaluate(() => {
    window.writeOpenSkydivePrefs({ hidden: false, collapsed: false });
    window.writeOpenSkydivePrefs({ hidden: false, collapsed: true });
  });
  await page.waitForFunction(element => !element.isConnected, {}, original);
  await page.waitForSelector('.otv-sk-mini-orb');
  assert.equal(engineRequests.length, 1);
  assert.deepEqual(errors, []);
});

test('voice only requests microphone access when a transcription service is available', {
  ...browserOptions,
}, async t => {
  const { page } = await openCompanion(t);
  await page.evaluate(() => {
    window.writeOpenSkydivePrefs({ sttEngine: 'stream' });
    navigator.mediaDevices.getUserMedia = async () => {
      document.body.dataset.capture = 'requested';
      throw new Error('No microphone in this fixture');
    };
  });
  await page.evaluate(() => document.querySelector<HTMLElement>('.otv-sk-mini-orb')!.click());
  await page.waitForSelector('.otv-sk-circle-btn.is-mic');
  const start = () => page.click('.otv-sk-circle-btn.is-mic');
  await start();
  await page.waitForFunction(() => document.body.dataset.capture || document.body.innerText.includes('OPENTV_VOICE_WHISPER_URL'));
  assert.equal(await page.evaluate(() => document.body.dataset.capture), undefined);
  await page.evaluate(() => {
    window.fetch = async () => Response.json({ whisperReady: true });
  });
  await start();
  await page.waitForFunction(() => document.body.dataset.capture === 'requested');
  await page.click('.otv-sk-pill-main');
  await page.waitForSelector('.otv-sk-toggle');
  assert.match(await page.evaluate(() => document.body.innerText), /Local|本地语音/);
});

for (const hosted of [true, false]) {
  test(hosted ? 'voice checks transcription with the hosted transport' : 'pending microphone startup is single and cancellable', {
    ...browserOptions,
  }, async t => {
    const { page } = await openCompanion(t);
    await page.evaluate(hosted => {
      window.writeOpenSkydivePrefs({ sttEngine: 'stream' });
      navigator.mediaDevices.getUserMedia = async () => {
        document.body.dataset.capture = 'requested';
        throw new Error('No microphone in this fixture');
      };
      if (hosted) window.hostVoice();
      else window.fetch = async (_url, init) => new Promise(resolve => {
        init?.signal?.addEventListener('abort', () => { document.body.dataset.cancelled = 'yes'; });
        document.body.dataset.attempts = (document.body.dataset.attempts ?? '') + '1';
        window.releaseVoice = () => resolve(Response.json({ whisperReady: true }));
      });
      document.querySelector<HTMLElement>('.otv-sk-mini-orb')!.click();
    }, hosted);
    await page.waitForSelector('.otv-sk-circle-btn.is-mic');
    await page.click('.otv-sk-circle-btn.is-mic');
    if (hosted) {
      await page.waitForFunction(() => document.body.dataset.capture || document.body.innerText.includes('OPENTV_VOICE_WHISPER_URL'));
      assert.match(await page.evaluate(() => document.body.dataset.route ?? ''), /^\/api\/opentv\/voice-companion\/status\?.*speech=1/);
    } else {
      await page.click('.otv-sk-circle-btn.is-stop');
      const state = await page.evaluate(async () => {
        const cancelledBeforeUnmount = document.body.dataset.cancelled;
        window.unmountVoice();
        window.releaseVoice();
        await new Promise(resolve => setTimeout(resolve, 50));
        const { capture, attempts } = document.body.dataset;
        return { capture, attempts, cancelledBeforeUnmount };
      });
      assert.equal(state.capture, undefined);
      assert.equal(state.attempts, '1');
      assert.equal(state.cancelledBeforeUnmount, 'yes');
    }
  });
}

test('OpenSkydive leaves idle sessions, editing shortcuts and background pages alone', browserOptions, async t => {
  const { page, errors, engineRequests } = await openCompanion(t);
  const doubleEscape = () => page.evaluate(() => {
    const handled = new KeyboardEvent('keydown', { key: 'Escape', cancelable: true });
    handled.preventDefault();
    window.dispatchEvent(handled);
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', repeat: true }));
    const afterFirst = window.stops.length;
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    return { afterFirst, stops: window.stops };
  });
  assert.deepEqual(await doubleEscape(), { afterFirst: 0, stops: [] });
  const altSpace = (tag = 'body', platform = 'MacIntel') => page.evaluate((tag, platform) => {
    window.setPlatform(platform);
    const target = tag === 'body' ? document.body : document.body.appendChild(document.createElement(tag));
    if (tag === 'div') target.contentEditable = 'true';
    target.focus();
    const event = new KeyboardEvent('keydown', { code: 'Space', altKey: true, bubbles: true, cancelable: true });
    target.dispatchEvent(event);
    if (target !== document.body) target.remove();
    return event.defaultPrevented;
  }, tag, platform);
  for (const tag of ['input', 'textarea', 'select', 'div']) assert.equal(await altSpace(tag), false, tag);
  assert.equal(await altSpace('body', 'Win32'), false);
  await page.evaluate(() => window.writeOpenSkydivePrefs({ hidden: true }));
  await page.waitForSelector('.otv-sk-mini-orb', { hidden: true });
  assert.equal(await altSpace(), false);
  await page.reload();
  await page.waitForFunction(() => typeof window.render === 'function');
  assert.equal(await page.$('.otv-sk-mini-orb'), null);
  assert.equal(engineRequests.length, 0);
  assert.equal(await page.evaluate(() => window.statusRequests.length), 0);
  assert.equal(await page.evaluate(() => localStorage.getItem('otv_freefall_model')), null);

  await page.evaluate(() => window.writeOpenSkydivePrefs({ hidden: false }));
  await page.waitForSelector('.otv-sk-mini-orb');
  assert.equal(await altSpace(), true);
  await page.waitForSelector('.otv-sk-circle-btn.is-stop');
  assert.equal(engineRequests.length, 1);
  await page.waitForFunction(() => localStorage.getItem('otv_freefall_model') === 'fixture-model');
  assert.deepEqual(await doubleEscape(), { afterFirst: 0, stops: [['project', 'session']] });

  const visibility = (hidden: boolean) => page.evaluate(hidden => {
    Object.defineProperty(document, 'hidden', { configurable: true, value: hidden });
    document.dispatchEvent(new Event('visibilitychange'));
    return window.statusRequests.map(signal => signal.aborted);
  }, hidden);
  assert.deepEqual(await visibility(true), [true]);
  assert.deepEqual(await visibility(false), [true, false]);
  await page.click('.otv-sk-circle-btn.is-open');
  await page.waitForFunction(() => window.statusRequests[1].aborted);
  assert.deepEqual(await visibility(true), [true, true]);
  await page.evaluate(() => window.render(true));
  assert.equal(await page.evaluate(() => window.statusRequests.length), 2);
  assert.deepEqual(await visibility(false), [true, true, false]);
  await page.evaluate(() => window.render(false));
  assert.deepEqual(await visibility(true), [true, true, true]);
  assert.deepEqual(await visibility(false), [true, true, true]);
  assert.deepEqual(errors, []);
});

test('double Escape still stops the Agent after the first press cancels a mic-off drive', {
  ...browserOptions,
}, async t => {
  const { page, errors } = await openCompanion(t);
  await page.evaluate(() => {
    navigator.mediaDevices.getDisplayMedia = async () => {
      const canvas = document.createElement('canvas');
      const stream = canvas.captureStream();
      canvas.getContext('2d')!.fillRect(0, 0, 10, 10);
      return stream;
    };
    const fetch = window.fetch;
    window.fetch = (input, init) => String(input).endsWith('/freefall-stream')
      ? Promise.resolve(Response.json({ type: 'cmd', cmd: { verb: 'click', risk: 'confirm', raw: 'test' } }))
      : fetch(input, init);
    document.querySelector<HTMLElement>('.otv-sk-mini-orb')!.click();
  });
  await page.waitForSelector('.otv-sk-pill-main');
  await page.click('.otv-sk-pill-main');
  await page.waitForSelector('.otv-sk-toggle');
  await page.click('.otv-sk-toggle');
  await page.waitForSelector('.otv-sk-sensor.is-screen');

  // Let React commit the idle state between presses without depending on CI scheduling.
  const escapeAt = (ms: number) => page.evaluate(ms => {
    const now = performance.now;
    performance.now = () => ms;
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    performance.now = now;
    return window.stops;
  }, ms);
  const cancelDrive = async (ms: number) => {
    if (!(await page.$('.otv-vc-input'))) {
      await page.click('.otv-sk-pill-main');
      await page.waitForSelector('.otv-vc-input');
    }
    await page.type('.otv-vc-input', 'test');
    await page.keyboard.press('Enter');
    await page.waitForSelector('.otv-ff-action-pill.is-warn');
    assert.equal(await page.$('.otv-sk-sensor.is-mic'), null);
    assert.deepEqual(await escapeAt(ms), []);
    await page.waitForFunction(() => !document.querySelector('.otv-ff-action-pill.is-warn') &&
      document.querySelector('.otv-sk-phase')?.textContent === 'OpenSkydive');
  };
  await cancelDrive(1000);
  assert.deepEqual(await escapeAt(1450), []);
  await cancelDrive(2000);
  assert.deepEqual(await escapeAt(2449), [['project', 'session']]);
  assert.deepEqual(await escapeAt(2500), [['project', 'session']]);
  assert.deepEqual(await escapeAt(2550), [['project', 'session']]);
  assert.deepEqual(errors, []);
});

test('settings disable unsupported MLX actions and keep other downloads available', browserOptions, async t => {
  const { page, errors } = await openCompanion(t);
  await page.evaluate(() => {
    const fetch = window.fetch;
    window.fetch = (input, init) => String(input).startsWith('/api/voice-companion/local-models')
      ? Promise.resolve(Response.json({ totalInstalledMb: 0, models: [
          { id: 'qwen2.5-vl-7b', name: 'Qwen2.5-VL-7B-Instruct', format: 'MLX 4-bit', expectedMb: 5392, canDownload: false },
          { id: 'amphionlive-9b', name: 'AmphionLive-1.0-9B', format: 'MLX 4-bit', expectedMb: 10215, canDownload: false },
          { id: 'dexter-0.8b', name: 'Dexter-1-0.8B', format: 'MLX fp16', expectedMb: 4250, canDownload: false },
          { id: 'sensevoice', name: 'SenseVoiceSmall', format: 'ONNX int8', expectedMb: 230, canDownload: true },
        ] }))
      : fetch(input, init);
    window.render(true);
  });
  await page.waitForSelector('.otv-sk-set-model-row');
  const reason = await page.$$eval('.otv-sc-row', rows =>
    rows.find(row => row.textContent?.includes('AmphionLive-1.0-9B'))?.textContent);
  assert.match(reason ?? '', /Apple Silicon · ≥ 16 GiB/);
  const buttons = await page.evaluate(() => {
    const rows = Array.from(document.querySelectorAll('.otv-sc-row')).filter(row =>
      /Qwen2.5-VL|Dexter-1-0.8B|SenseVoiceSmall|AmphionLive-1.0-9B/.test(row.textContent ?? ''));
    return rows.map(row => [
      row.textContent?.match(/Qwen2.5-VL|Dexter-1-0.8B|SenseVoiceSmall|AmphionLive-1.0-9B/)?.[0],
      row.querySelector('button')?.disabled,
    ]);
  });
  assert.deepEqual(buttons, [
    ['Qwen2.5-VL', true], ['SenseVoiceSmall', false], ['AmphionLive-1.0-9B', true], ['Qwen2.5-VL', true], ['Dexter-1-0.8B', true],
  ]);
  assert.deepEqual(errors, []);
});

test('unknown usage never appears as zero in the OpenSkydive library', browserOptions, async t => {
  const { page, errors } = await openCompanion(t);
  await page.evaluate(() => {
    const fetch = window.fetch;
    window.fetch = (input, init) => String(input).startsWith('/api/voice-companion/local-models')
      ? Promise.resolve(Response.json({ totalInstalledMb: null, storageIncomplete: true, models: [
          { id: 'streaming-asr', name: 'Zipformer', role: 'ASR', expectedMb: 590, installedMb: null, storageIncomplete: true },
        ] }))
      : fetch(input, init);
    window.render(true);
  });
  await page.waitForSelector('.otv-sk-set-model-row');
  const text = await page.$eval('.otv-sk-set-model-row', row => row.closest('section')!.textContent!);
  assert.match(text, /protected or unreadable|无法读取|読み込めない|읽을 수 없/);
  assert.match(text, /—/);
  assert.doesNotMatch(text, /\b0 MB/);
  assert.deepEqual(errors, []);
});

test('OpenSkydive distinguishes downloaded, verifying and damaged weights', browserOptions, async t => {
  const { page, errors } = await openCompanion(t);
  await page.evaluate(() => {
    const fetch = window.fetch;
    window.fetch = (input, init) => String(input).startsWith('/api/voice-companion/local-models')
      ? Promise.resolve(Response.json({ totalInstalledMb: 0, models: [
          { id: 'qwen2.5-vl-7b', name: 'Qwen2.5-VL-7B', installed: true, verifying: true, canStart: true },
          { id: 'amphionlive-9b', name: 'AmphionLive-1.0-9B', installed: true },
          { id: 'whisper-base-global', name: 'Whisper', installed: false, partial: true, needsRepair: true },
        ].map(model => ({ ...model, expectedMb: 9, installedMb: 9, canDownload: true })) }))
      : fetch(input, init);
    window.render(true);
  });
  await page.waitForSelector('.otv-sk-set-model-row');
  const rows = await page.$$eval('.otv-sk-set-model-row', rows => rows.map(row => row.textContent));
  assert.match(rows.find(row => row?.includes('Qwen2.5-VL-7B')) ?? '', /Verifying|校验中|検証中|검증 중/);
  assert.match(rows.find(row => row?.includes('AmphionLive-1.0-9B')) ?? '', /Downloaded|已下载|ダウンロード済み|다운로드됨/);
  assert.match(rows.find(row => row?.includes('Whisper')) ?? '', /Repair required|需要修复|修復が必要です|복구 필요/);
  assert.deepEqual(errors, []);
});

test('a dragged OpenSkydive orb keeps its place when the app relaunches on another port', {
  skip: !chrome, timeout: 60_000,
}, async t => {
  const { page, errors, launch } = await openCompanion(t);
  // The fixture ships no stylesheet; mirror the layout rules the drag math relies on.
  const style = () => page.addStyleTag({ content: `
    .otv-vc-root { position: fixed; bottom: 16px; right: 16px; display: flex; flex-direction: column; align-items: flex-end; }
    .otv-vc-root.is-custom-pos { bottom: auto; right: auto; align-items: center; transform: translateX(-50%); }
    .otv-sk-mini-orb { display: inline-flex; width: 48px; height: 48px; }` });
  const position = () => page.$eval('.otv-vc-root', el => {
    const { left, top } = (el as HTMLElement).style;
    return left && top ? { x: parseFloat(left), y: parseFloat(top) } : null;
  });
  const patches = () => page.evaluate(() => window.settingsPatches);
  // A short settings delay lets the test stylesheet apply before the restore, like the real chunk CSS.
  const relaunch = async (port: number, profile: object, server: Server = {}) => {
    await launch(port, profile, { delay: 150, ...server });
    await style();
    // The mount reads /api/settings once; let it settle.
    await new Promise(resolve => setTimeout(resolve, 450));
  };
  // Let the PATCH response land (and clear the retry marker) before navigating away.
  const saved = async (count: number) => {
    await page.waitForFunction(count => window.settingsPatches.length === count, {}, count);
    await new Promise(resolve => setTimeout(resolve, 200));
  };
  const placed = () => page.waitForFunction(() => (document.querySelector('.otv-vc-root') as HTMLElement).style.left !== '');
  await page.setViewport({ width: 1280, height: 800 });
  await relaunch(80, {});
  assert.equal(await position(), null);

  // Dragging saves to the profile settings, not only to this origin's storage.
  const box = (await (await page.$('.otv-sk-mini-orb'))!.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x - 200, box.y - 300, { steps: 6 });
  await placed();
  await page.mouse.up();
  await saved(1);
  const [{ patch, migrated }] = await patches();
  const dragged = patch.openSkydivePosition as { x: number; y: number };
  assert.equal(migrated, false);
  assert.deepEqual(dragged, await position());

  // Relaunch on another port: this origin has no storage, the profile restores the spot.
  await relaunch(4173, { openSkydivePosition: dragged });
  await placed();
  assert.deepEqual(await position(), dragged);
  assert.deepEqual(await patches(), []);

  // A spot saved in a larger window stays reachable after relaunching in a smaller one.
  await page.setViewport({ width: 800, height: 600 });
  await relaunch(4174, { openSkydivePosition: { x: 1200, y: 900 } });
  await placed();
  const width = await page.$eval('.otv-vc-root', el => (el as HTMLElement).offsetWidth);
  assert.deepEqual(await position(), { x: 800 - width / 2 - 12, y: 538 });
  await page.setViewport({ width: 1280, height: 800 });

  // Double-click snaps back and records the reset.
  await page.click('.otv-sk-mini-orb', { count: 2 });
  await saved(1);
  assert.deepEqual(await patches(), [{ patch: { openSkydivePosition: null }, migrated: false }]);
  assert.equal(await position(), null);

  // Back on the first origin, its stale cache must not undo that reset.
  await relaunch(80, { openSkydivePosition: null });
  await page.waitForFunction(() => (document.querySelector('.otv-vc-root') as HTMLElement).style.left === '');
  assert.deepEqual(await patches(), []);

  // Upgrading from 0.1.2/0.1.3 (no profile value yet): the cached spot is backfilled once.
  await relaunch(80, {});
  await page.waitForFunction(() => window.settingsPatches.length === 1);
  assert.deepEqual(await patches(), [{ patch: { openSkydivePosition: dragged }, migrated: true }]);
  assert.deepEqual(await position(), dragged);

  // A settings response that arrives mid-drag never yanks the orb or replaces the drop.
  await launch(4175, { openSkydivePosition: { x: 900, y: 300 } }, { delay: 700 });
  await style();
  const start = (await (await page.$('.otv-sk-mini-orb'))!.boundingBox())!;
  await page.mouse.move(start.x + start.width / 2, start.y + start.height / 2);
  await page.mouse.down();
  await page.mouse.move(start.x - 300, start.y - 200, { steps: 6 });
  await placed();
  await new Promise(resolve => setTimeout(resolve, 900));
  const midDrag = await position();
  assert.notDeepEqual(midDrag, { x: 900, y: 300 });
  await page.mouse.up();
  await saved(1);
  assert.deepEqual(await patches(), [{ patch: { openSkydivePosition: midDrag }, migrated: false }]);
  assert.deepEqual(await position(), midDrag);

  // Pressing the orb, before any drag threshold, also wins over a slow response.
  await launch(4176, { openSkydivePosition: { x: 900, y: 300 } }, { delay: 700 });
  await style();
  const held = (await (await page.$('.otv-sk-mini-orb'))!.boundingBox())!;
  await page.mouse.move(held.x + held.width / 2, held.y + held.height / 2);
  await page.mouse.down();
  await new Promise(resolve => setTimeout(resolve, 900));
  assert.equal(await position(), null);
  await page.mouse.up();
  assert.deepEqual(await patches(), []);

  // A first backfill in a smaller window is clamped into view before it is saved.
  await relaunch(4177, {});
  const corner = (await (await page.$('.otv-sk-mini-orb'))!.boundingBox())!;
  await page.mouse.move(corner.x + corner.width / 2, corner.y + corner.height / 2);
  await page.mouse.down();
  await page.mouse.move(1180, 700, { steps: 6 });
  await placed();
  await page.mouse.up();
  await saved(1);
  const wide = await position();
  await page.setViewport({ width: 800, height: 600 });
  await relaunch(4177, {});
  await page.waitForFunction(() => window.settingsPatches.length === 1);
  const narrow = await page.$eval('.otv-vc-root', el => (el as HTMLElement).offsetWidth);
  const clamped = { x: 800 - narrow / 2 - 12, y: 538 };
  assert.ok(wide!.x > clamped.x && wide!.y > clamped.y);
  assert.deepEqual(await patches(), [{ patch: { openSkydivePosition: clamped }, migrated: true }]);
  assert.deepEqual(await position(), clamped);
  await page.setViewport({ width: 1280, height: 800 });

  // A drag the server did not confirm is retried on the next launch of this origin.
  await relaunch(4178, { openSkydivePosition: { x: 300, y: 200 } }, { patch: 'down' });
  const before = (await (await page.$('.otv-sk-mini-orb'))!.boundingBox())!;
  await page.mouse.move(before.x + before.width / 2, before.y + before.height / 2);
  await page.mouse.down();
  await page.mouse.move(before.x + 260, before.y + 180, { steps: 6 });
  await page.waitForFunction(() => (document.querySelector('.otv-vc-root') as HTMLElement).style.left !== '300px');
  await page.mouse.up();
  await page.waitForFunction(() => window.settingsPatches.length === 1);
  const unsaved = (await patches())[0].patch.openSkydivePosition;
  await relaunch(4178, { openSkydivePosition: { x: 300, y: 200 } });
  await saved(1);
  assert.deepEqual(await patches(), [{ patch: { openSkydivePosition: unsaved }, migrated: false }]);
  assert.deepEqual(await position(), unsaved);
  await relaunch(4178, { openSkydivePosition: unsaved });
  assert.deepEqual(await patches(), []);

  // A 200 that did not store the move (unreadable config) keeps it for a retry.
  const drag = async (dx: number, dy: number) => {
    const from = (await (await page.$('.otv-sk-mini-orb'))!.boundingBox())!;
    await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
    await page.mouse.down();
    await page.mouse.move(from.x + dx, from.y + dy, { steps: 6 });
    await new Promise(resolve => setTimeout(resolve, 100));
    await page.mouse.up();
    await saved(1);
    return (await patches())[0].patch.openSkydivePosition;
  };
  await relaunch(4179, { openSkydivePosition: { x: 300, y: 200 } }, { patch: 'ignored' });
  const ignored = await drag(200, 150);
  await relaunch(4179, { openSkydivePosition: { x: 300, y: 200 } });
  await saved(1);
  assert.deepEqual(await patches(), [{ patch: { openSkydivePosition: ignored }, migrated: false }]);

  // An unconfirmed move never undoes a newer one made on another port.
  await relaunch(4180, { openSkydivePosition: { x: 300, y: 200 } }, { patch: 'down' });
  await drag(220, 120);
  await relaunch(4180, { openSkydivePosition: { x: 640, y: 320 } });
  await placed();
  assert.deepEqual(await position(), { x: 640, y: 320 });
  assert.deepEqual(await patches(), []);
  await relaunch(4180, { openSkydivePosition: { x: 300, y: 200 } });
  assert.deepEqual(await patches(), []);

  // Unreadable settings never trigger a backfill.
  await relaunch(80, {}, { down: true });
  assert.deepEqual(await patches(), []);
  assert.deepEqual(await position(), dragged);
  assert.deepEqual(errors, []);
});

test('opening settings keeps duplex disabled and leaving duplex cancels a pending microphone and status poll', {
  ...browserOptions,
}, async t => {
  const { page, errors } = await openCompanion(t);
  await page.evaluate(() => {
    const original = window.fetch;
    window.fetch = async (url, init) => {
      if (!String(url).includes('duplex=1')) return original(url, init);
      document.body.dataset.enabled = 'yes';
      if (!String(url).includes('speech=1')) {
        init?.signal?.addEventListener('abort', () => { document.body.dataset.cancelled = 'yes'; });
      }
      return Response.json({ amphionLiveReady: true, amphionLiveWsUrl: 'ws://127.0.0.1:8769/ws/amphionlive' });
    };
    navigator.mediaDevices.getUserMedia = () => new Promise(resolve => {
      document.body.dataset.mic = 'pending';
      window.releaseVoice = () => resolve({
        getTracks: () => [{ stop: () => { document.body.dataset.mic = 'stopped'; } }],
      } as unknown as MediaStream);
    });
    window.render(true);
  });
  const button = await page.waitForFunction(() => Array.from(document.querySelectorAll('button'))
    .find(el => el.textContent?.includes('AmphionLive · '))!);
  assert.match(await button.evaluate(el => el!.textContent!), /未启用|Not enabled|未有効|활성화 안 됨/);
  assert.equal(await page.evaluate(() => document.body.dataset.enabled), undefined);
  await button.evaluate(el => el!.click());
  await page.waitForFunction(() => document.body.dataset.enabled === 'yes');
  await page.evaluate(() => document.querySelector<HTMLElement>('.otv-sk-mini-orb')!.click());
  await page.waitForSelector('.otv-sk-circle-btn.is-mic');
  await page.click('.otv-sk-circle-btn.is-mic');
  await page.waitForFunction(() => document.body.dataset.mic === 'pending');
  await page.evaluate(() => {
    window.writeOpenSkydivePrefs({ sttEngine: 'stream' });
    window.releaseVoice();
  });
  await page.waitForFunction(() => document.body.dataset.mic === 'stopped' && document.body.dataset.cancelled === 'yes');
  assert.deepEqual(errors, []);
});

async function openLocalMic(t: TestContext, engine: 'stream' | 'local', configured = true) {
  const { page, errors } = await openCompanion(t);
  await page.evaluate(({ engine, configured }) => {
    window.writeOpenSkydivePrefs({ sttEngine: engine });
    document.querySelector<HTMLElement>('.otv-sk-mini-orb')!.click();
    let processAudio: (() => void) | undefined;
    let partial: (text: string) => void;
    let clock = 1000;
    const speech = window.speech = {
      sensevoiceReady: false, whisperReady: false, streamingAsrReady: false,
      status: 0, transcribe: 0, microphones: 0, stopped: 0, response: 200,
      partial(text: string) { partial(text); },
      turns: [] as string[],
      speak() {
        // Cross the VAD gate and the 450 ms interim interval without wall-clock sleeps.
        const now = performance.now;
        performance.now = () => clock;
        try {
          for (let i = 0; i < 5; i++) { clock += 128; processAudio?.(); }
        } finally { performance.now = now; }
      },
    };
    const fetch = window.fetch;
    window.fetch = async (input, init) => {
      if (String(input).startsWith('/api/voice-companion/status')) {
        speech.status++;
        window.speech.checkMethod = init?.method;
        return Response.json({ ...speech, streamingAsrWsUrl: configured && engine === 'stream' ? 'ws://127.0.0.1:8082' : undefined,
          transcriptionConfigured: speech.sensevoiceReady || speech.whisperReady, localSttName: speech.whisperReady ? 'Whisper' :
          speech.sensevoiceReady ? 'SenseVoice' : speech.streamingAsrReady ? 'Zipformer' : 'none' });
      }
      if (String(input).endsWith('/turn')) {
        speech.turns.push(JSON.parse(String(init?.body)).transcript);
        return Response.json({ actions: [], turnComplete: false });
      }
      if (String(input).endsWith('/transcribe')) {
        speech.transcribe++;
        return Response.json({ text: 'hello', ms: 12 }, { status: speech.response });
      }
      return fetch(input, init);
    };
    navigator.mediaDevices.getUserMedia = async () => {
      speech.microphones++;
      return { getTracks: () => [{ stop() { speech.stopped++; } }] } as unknown as MediaStream;
    };
    Object.assign(window, {
      AudioContext: class {
        sampleRate = 16000;
        createMediaStreamSource() { return { connect() {} }; }
        createScriptProcessor() {
          const processor = { connect() {}, onaudioprocess: (_event: unknown) => {} };
          processAudio = () => processor.onaudioprocess({ inputBuffer: { getChannelData: () => new Float32Array(2048).fill(0.1) } });
          return processor;
        }
        async close() { processAudio = undefined; }
      },
      WebSocket: class {
        onclose?: () => void;
        onopen?: () => void;
        onerror?: () => void;
        onmessage?: (event: { data: string }) => void;
        static OPEN = 1;
        readyState = 1;
        send() {}
        constructor() {
          window.speech.disconnect = () => { this.readyState = 3; this.onclose?.(); };
          partial = text => this.onmessage?.({ data: JSON.stringify({ type: 'partial', text }) });
          if (window.speech.pendingHandshake) return;
          queueMicrotask(() => (window.speech.socketAvailable ?? speech.streamingAsrReady) ? this.onopen?.() : this.onerror?.());
        }
        close() { window.speech.socketClosed = true; }
      },
    });
  }, { engine, configured });
  await page.waitForSelector('.otv-sk-circle-btn.is-mic');
  return { page, errors };
}

const micTest = { skip: !resolveChromeBinary(), timeout: 60_000 };

test('no local recognizer prevents listening and transcription and offers model settings', micTest, async t => {
  const { page, errors } = await openLocalMic(t, 'stream', false);
  await page.click('.otv-sk-circle-btn.is-mic');
  await page.waitForSelector('.otv-sk-pill.is-listening, .otv-sk-meta[role="status"]');
  await page.evaluate(() => window.speech.speak());
  assert.deepEqual(await page.evaluate(() => {
    const { status, microphones, transcribe } = window.speech;
    return { status, microphones, transcribe, listening: !!document.querySelector('.otv-sk-pill.is-listening') };
  }), { status: 1, microphones: 0, transcribe: 0, listening: false });
  assert.equal(await page.evaluate(() => window.speech.checkMethod), 'POST');
  assert.match(await page.$eval('.otv-sk-meta', el => el.textContent), /speech model/i);
  await page.click('.otv-sk-pill-main');
  assert.equal(await page.evaluate(() => document.body.dataset.settings), 'openskydive');
  assert.deepEqual(errors, []);
});

test('a 503 stops active transcription, clears listening and allows retry with Whisper', micTest, async t => {
  const { page, errors } = await openLocalMic(t, 'local');
  await page.evaluate(() => { window.speech.sensevoiceReady = true; });
  await page.click('.otv-sk-circle-btn.is-mic');
  await page.waitForSelector('.otv-sk-pill.is-listening');
  await page.evaluate(() => window.speech.speak());
  await page.waitForFunction(() => document.querySelector('.otv-sk-sub')?.textContent === 'hello');
  await page.evaluate(() => { window.speech.response = 503; window.speech.speak(); });
  await page.evaluate(() => window.speech.speak());
  assert.deepEqual(await page.evaluate(() => [window.speech.transcribe, window.speech.stopped]), [2, 1]);
  await page.waitForSelector('.otv-sk-circle-btn.is-mic');
  assert.equal(await page.$('.otv-sk-pill.is-listening'), null);
  assert.match(await page.$eval('.otv-sk-meta', el => el.textContent), /speech service unreachable/i);

  await page.evaluate(() => Object.assign(window.speech, { sensevoiceReady: false, whisperReady: true, response: 200 }));
  await page.click('.otv-sk-circle-btn.is-mic');
  await page.waitForSelector('.otv-sk-pill.is-listening');
  await page.evaluate(() => window.speech.speak());
  assert.deepEqual(await page.evaluate(() => [window.speech.status, window.speech.transcribe]), [2, 3]);
  assert.deepEqual(errors, []);
});

test('streaming alone can listen and a local-only model still transcribes in stream mode', micTest, async t => {
  const { page, errors } = await openLocalMic(t, 'stream');
  await page.evaluate(() => { window.speech.streamingAsrReady = true; });
  await page.click('.otv-sk-circle-btn.is-mic');
  await page.waitForSelector('.otv-sk-pill.is-listening');
  assert.match(await page.$eval('.otv-sk-sub', el => el.textContent), /Zipformer/);
  await page.click('.otv-sk-circle-btn.is-stop');
  await page.evaluate(() => Object.assign(window.speech, { streamingAsrReady: false, sensevoiceReady: true }));
  await page.click('.otv-sk-circle-btn.is-mic');
  await page.waitForSelector('.otv-sk-pill.is-listening');
  await page.evaluate(() => window.speech.speak());
  await page.waitForFunction(() => document.querySelector('.otv-sk-sub')?.textContent === 'hello');
  assert.equal(await page.evaluate(() => window.speech.transcribe), 1);
  assert.deepEqual(errors, []);
});

test('a 503 during optional polishing keeps streaming speech and stops polishing', micTest, async t => {
  const { page, errors } = await openLocalMic(t, 'stream');
  await page.evaluate(() => Object.assign(window.speech, { streamingAsrReady: true, sensevoiceReady: true, response: 503 }));
  await page.click('.otv-sk-circle-btn.is-mic');
  await page.waitForSelector('.otv-sk-pill.is-listening');
  await page.evaluate(() => { window.speech.speak(); window.speech.partial('hello'); });
  await page.waitForFunction(() => window.speech.turns.length || window.speech.stopped);
  assert.deepEqual(await page.evaluate(() => window.speech.turns), ['hello']);
  await page.evaluate(() => window.speech.partial('hello all'));
  await page.waitForFunction(() => window.speech.turns.includes('hello all'));
  assert.deepEqual(await page.evaluate(() => [window.speech.transcribe, window.speech.stopped]), [1, 0]);
  assert.deepEqual(errors, []);
});

test('a denied streaming microphone does not direct the user to download models', micTest, async t => {
  const { page, errors } = await openLocalMic(t, 'stream');
  await page.evaluate(() => {
    window.speech.streamingAsrReady = true;
    navigator.mediaDevices.getUserMedia = async () => { throw new DOMException('Denied', 'NotAllowedError'); };
  });
  await page.click('.otv-sk-circle-btn.is-mic');
  await page.waitForFunction(() => /microphone|speech model/i.test(document.querySelector('.otv-sk-meta')!.textContent));
  assert.match(await page.$eval('.otv-sk-sub', el => el.textContent), /microphone/i);
  assert.equal(await page.$('.otv-sk-pill.is-listening'), null);
  assert.deepEqual(errors, []);
});

test('a second mic click cancels a pending recognition check before capture', micTest, async t => {
  const { page, errors } = await openLocalMic(t, 'local');
  await page.evaluate(() => {
    window.fetch = (_input, init) => new Promise(resolve => {
      window.statusRequests.push(init!.signal!);
      window.finishStatus = () => resolve(Response.json({ whisperReady: true }));
    });
  });
  await page.click('.otv-sk-circle-btn.is-mic');
  await page.click('.otv-sk-circle-btn');
  assert.equal(await page.evaluate(() => {
    window.finishStatus();
    return window.statusRequests[0]?.aborted;
  }), true);
  assert.equal(await page.evaluate(() => window.speech.microphones), 0);
  assert.deepEqual(errors, []);
});

test('a working ASR WebSocket can upgrade even when the HTTP status probe failed', micTest, async t => {
  const { page, errors } = await openLocalMic(t, 'stream');
  await page.evaluate(() => { window.speech.socketAvailable = true; });
  await page.click('.otv-sk-circle-btn.is-mic');
  await page.waitForSelector('.otv-sk-pill.is-listening, .otv-sk-meta[role="status"]');
  assert.match(await page.$eval('.otv-sk-sub', el => el.textContent), /Zipformer/);
  assert.deepEqual(errors, []);
});

test('cancelling a pending microphone permission request closes the ASR socket immediately', micTest, async t => {
  const { page, errors } = await openLocalMic(t, 'stream');
  await page.evaluate(() => {
    window.speech.streamingAsrReady = true;
    navigator.mediaDevices.getUserMedia = () => new Promise(() => { window.speech.microphones++; });
  });
  await page.click('.otv-sk-circle-btn.is-mic');
  await page.waitForFunction(() => window.speech.microphones === 1);
  await page.click('.otv-sk-circle-btn.is-stop');
  assert.equal(await page.evaluate(() => window.speech.socketClosed), true);
  assert.deepEqual(errors, []);
});

test('a stream that disconnects during microphone setup falls back to a ready local model', micTest, async t => {
  const { page, errors } = await openLocalMic(t, 'stream');
  await page.evaluate(() => {
    window.speech.streamingAsrReady = true;
    window.speech.sensevoiceReady = true;
    const capture = navigator.mediaDevices.getUserMedia;
    navigator.mediaDevices.getUserMedia = async () => {
      window.speech.disconnect?.();
      return capture();
    };
  });
  await page.click('.otv-sk-circle-btn.is-mic');
  await page.waitForFunction(() => /microphone|SenseVoice/i.test(document.querySelector('.otv-sk-sub')!.textContent));
  assert.match(await page.$eval('.otv-sk-sub', el => el.textContent), /SenseVoice/);
  await page.evaluate(() => window.speech.speak());
  assert.equal(await page.evaluate(() => window.speech.transcribe), 1);
  assert.deepEqual(errors, []);
});

test('a pending ASR handshake is closed as soon as startup is cancelled', micTest, async t => {
  const { page, errors } = await openLocalMic(t, 'stream');
  await page.evaluate(() => { window.speech.pendingHandshake = true; });
  await page.click('.otv-sk-circle-btn.is-mic');
  await page.waitForFunction(() => !!window.speech.disconnect);
  await page.click('.otv-sk-circle-btn.is-stop');
  assert.equal(await page.evaluate(() => window.speech.socketClosed), true);
  assert.deepEqual(errors, []);
});

test('loss of the only active streaming recognizer releases capture', micTest, async t => {
  const { page, errors } = await openLocalMic(t, 'stream');
  await page.evaluate(() => { window.speech.streamingAsrReady = true; });
  await page.click('.otv-sk-circle-btn.is-mic');
  await page.waitForSelector('.otv-sk-pill.is-listening');
  await page.evaluate(() => window.speech.disconnect?.());
  assert.equal(await page.evaluate(() => window.speech.stopped), 1);
  await page.waitForSelector('.otv-sk-meta[role="status"]');
  assert.match(await page.$eval('.otv-sk-meta', el => el.textContent), /speech service unreachable/i);
  assert.equal(await page.$('.otv-sk-pill.is-listening'), null);
  assert.deepEqual(errors, []);
});

test('an unconfigured streaming service never opens a socket or a microphone', micTest, async t => {
  const { page, errors } = await openLocalMic(t, 'stream', false);
  await page.evaluate(() => { window.speech.streamingAsrReady = true; });
  await page.click('.otv-sk-circle-btn.is-mic');
  await page.waitForSelector('.otv-sk-meta[role="status"]');
  assert.deepEqual(await page.evaluate(() => [!!window.speech.disconnect, window.speech.microphones]), [false, 0]);
  assert.deepEqual(errors, []);
});

test('an offline streaming endpoint reports service failure before requesting microphone access', micTest, async t => {
  const { page, errors } = await openLocalMic(t, 'stream');
  await page.click('.otv-sk-circle-btn.is-mic');
  await page.waitForFunction(() => window.speech.socketClosed && document.querySelector('.otv-sk-meta[role="status"]'));
  assert.match(await page.$eval('.otv-sk-meta', el => el.textContent), /speech service unreachable/i);
  assert.equal(await page.evaluate(() => window.speech.microphones), 0);
  assert.deepEqual(errors, []);
});

test('stopping the microphone releases a browser grant that resolves after stop', {
  skip: !resolveChromeBinary(), timeout: 60_000,
}, async t => {
  const { page } = await openCompanion(t);
  await page.evaluate(() => {
    const pending = Promise.withResolvers<MediaStream>();
    const stream = document.createElement('canvas').captureStream();
    navigator.mediaDevices.getUserMedia = () => pending.promise;
    Object.assign(window, { grantMic: () => pending.resolve(stream), micTrack: stream.getTracks()[0] });
    window.setPlatform('MacIntel');
    document.body.dispatchEvent(new KeyboardEvent('keydown', { code: 'Space', altKey: true, bubbles: true }));
  });
  await page.waitForSelector('.otv-sk-circle-btn.is-stop');
  await page.click('.otv-sk-circle-btn.is-stop');
  await page.waitForSelector('.otv-sk-circle-btn.is-stop', { hidden: true });
  assert.equal(await page.evaluate(async () => {
    Reflect.get(window, 'grantMic')();
    await new Promise(resolve => requestAnimationFrame(resolve));
    return Reflect.get(window, 'micTrack').readyState;
  }), 'ended');
});
