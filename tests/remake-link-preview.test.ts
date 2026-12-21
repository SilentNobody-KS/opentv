import assert from 'node:assert/strict';
import { access, copyFile, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Hono } from 'hono';
import { requiresPlatformResolver } from '../shared/remake-link.ts';
import { resolveMediaBinaries } from '../server/media/ffmpeg.ts';
import { LinkPreviews } from '../server/remake/link-preview.ts';
import { registerRemakeRoutes } from '../server/remake/routes.ts';
import { ProjectStore } from '../server/projects/store.ts';
import type { ProviderService } from '../server/providers/store.ts';

test('platform links share the server rule and file links do not need a resolver', () => {
  for (const host of ['b23.tv', 'www.bilibili.com', 'v.douyin.com', 'xhslink.com', 'youtu.be', 'www.tiktok.com']) {
    assert.ok(requiresPlatformResolver(new URL('https://' + host + '/watch')));
    assert.ok(!requiresPlatformResolver(new URL('https://' + host + '/video.MP4?ref=test')));
  }
  assert.ok(!requiresPlatformResolver(new URL('https://notbilibili.com/watch')));
});

test('hosted and non-desktop sessions cannot install tools and private URLs remain blocked', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'preview-api-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const hosted of [false, true]) {
    const app = new Hono();
    registerRemakeRoutes(app, { hosted, store: new ProjectStore(root), providers: {} as ProviderService });
    const post = (route: string, data: object) => app.request('/api/remake/adapt/' + route, {
      method: 'POST', headers: { host: '127.0.0.1', 'content-type': 'application/json' }, body: JSON.stringify(data),
    });
    assert.equal((await post('link-tool', { confirm: true })).status, 404);
    assert.equal((await post('analyze', { videoUrl: 'https://example.org/x', previewId: 'path' })).status, 400);
    if (hosted) {
      const previewId = '00000000-0000-4000-8000-000000000000';
      assert.equal((await post('analyze', { videoUrl: 'https://example.org/x', previewId })).status, 403);
      assert.equal((await app.request('/api/remake/adapt/link-preview/' + previewId, { method: 'DELETE' })).status, 403);
    }
    const tools = await resolveMediaBinaries();
    if (tools.ffmpeg && tools.ffprobe) {
      const res = await post('link-preview', { videoUrl: 'http://localhost/private.mp4' });
      assert.equal((await res.json()).code, hosted ? 'PREVIEW_UNAVAILABLE' : 'UNSAFE_URL');
    }
  }
});

test('preview obtains a local cover and duration, never re-downloads, and consumes only the matching receipt', async t => {
  const tools = await resolveMediaBinaries();
  if (!tools.ffprobe || !tools.ffmpeg) return t.skip('FFmpeg is unavailable');
  const previews = new LinkPreviews();
  const url = 'https://example.org/night.mp4';
  let count = 0;
  let file = '';
  const preview = await previews.prepare(url, new AbortController().signal, async (_, dir) => {
    count++;
    file = path.join(dir, 'source.mp4');
    await copyFile(path.resolve('examples/short-drama-neon-rain/final.mp4'), file);
    return file;
  });
  t.after(() => previews.release(preview.id));
  assert.equal(preview.title, 'night.mp4');
  assert.match(preview.cover!, /^data:image\/jpeg;base64,/);
  assert.equal(Math.floor(preview.durationSec), 10);
  await assert.rejects(previews.consume(preview.id, url + 'x', async () => {}), { code: 'PREVIEW_EXPIRED' });
  await previews.consume(preview.id, url, async path => {
    assert.equal(path, file);
    await access(path);
  });
  await assert.rejects(access(file), { code: 'ENOENT' });
  await assert.rejects(previews.consume(preview.id, url, async () => {}), { code: 'PREVIEW_EXPIRED' });
  assert.equal(count, 1);
});

test('shutdown aborts active downloads and removes ready and partial previews', async t => {
  const tools = await resolveMediaBinaries();
  if (!tools.ffprobe || !tools.ffmpeg) return t.skip('FFmpeg is unavailable');
  const previews = new LinkPreviews();
  t.after(() => previews.close());
  const url = 'https://example.org/preview.mp4';
  const signal = new AbortController().signal;
  const dirs: string[] = [];
  await previews.prepare(url, signal, async (_, dir) => {
    dirs.push(dir);
    const file = path.join(dir, 'source.mp4');
    await copyFile(path.resolve('examples/short-drama-neon-rain/final.mp4'), file);
    return file;
  });
  const started = Promise.withResolvers<void>();
  const pending = previews.prepare(url, signal, async (_, dir, options) => {
    dirs.push(dir);
    started.resolve();
    return new Promise<string>((_, reject) => options!.signal!.addEventListener('abort', () => reject(new Error('closed'))));
  });
  const failed = assert.rejects(pending, /closed/);
  await started.promise;
  await previews.close();
  await failed;
  await assert.rejects(previews.prepare(url, signal), { name: 'AbortError' });
  for (const dir of dirs) await assert.rejects(access(dir), { code: 'ENOENT' });
});

test('HTTP and tunneled transfers share one hard byte limit, including retries', async () => {
  const { upstreamBudget } = await import('../server/remake/url-ingest.ts');
  const controller = new AbortController();
  let calls = 0;
  const meter = upstreamBudget(controller, () => calls++, 5);
  meter().end('abc');
  meter().end('de');
  assert.equal(controller.signal.aborted, false);
  const retry = meter();
  retry.end('f');
  assert.equal(retry.read(), null);
  assert.equal(controller.signal.reason.status, 413);
  assert.equal(controller.signal.reason.code, 'MEDIA_TOO_LARGE');
  assert.equal(calls, 2);
});

test('resolver subprocess cannot inherit credentials, proxies or an arbitrary PATH', async () => {
  const { resolverEnvironment } = await import('../server/remake/url-ingest.ts');
  const child = resolverEnvironment({ PATH: '/fake', HOME: '/private', HTTPS_PROXY: 'private',
    ATLASCLOUD_API_KEY: 'private', NODE_OPTIONS: 'private', PYTHONPATH: 'private', LANG: 'en_US.UTF-8' }, '/work');
  assert.equal(child.HOME, '/work');
  assert.equal(child.LANG, 'en_US.UTF-8');
  assert.notEqual(child.PATH, '/fake');
  assert.ok(!JSON.stringify(child).includes('private'));
});

test('steady upstream progress refreshes the idle timer but cannot extend the ten-minute deadline', async t => {
  const { downloadTimers } = await import('../server/remake/url-ingest.ts');
  const timers = new Map<number, { fire: () => void; refresh: ReturnType<typeof t.mock.fn> }>();
  t.mock.method(globalThis, 'setTimeout', (fire: () => void, ms: number) => {
    const timer = { fire, refresh: t.mock.fn() };
    timers.set(ms, timer);
    return timer;
  });
  t.mock.method(globalThis, 'clearTimeout', () => {});
  const controller = new AbortController();
  const { progress, dispose } = downloadTimers(controller);
  progress();
  progress();
  assert.equal(timers.get(120_000)!.refresh.mock.callCount(), 2);
  assert.equal(timers.get(600_000)!.refresh.mock.callCount(), 0);
  timers.get(600_000)!.fire();
  assert.equal(controller.signal.aborted, true);
  dispose();
});
