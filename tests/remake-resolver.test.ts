import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { createResolver, resolverAsset } from '../server/remake/resolver.ts';
import baseline from '../shared/yt-dlp.json' with { type: 'json' };

const bytes = 'test video tool';
const asset = { name: 'test-tool', size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };

async function temp(t: TestContext) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'opentv-link-tools-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test('pinned resolver covers desktop, Linux containers and ARM64', () => {
  assert.equal(resolverAsset('darwin', 'arm64'), baseline.darwin);
  assert.equal(resolverAsset('win32', 'x64'), baseline.win32);
  assert.equal(resolverAsset('win32', 'arm64'), baseline.win32Arm64);
  assert.equal(resolverAsset('linux', 'x64'), baseline.linux);
  assert.equal(resolverAsset('linux', 'arm64'), baseline.linuxArm64);
  assert.equal(resolverAsset('linux', 'x64', true), baseline.musl);
  assert.equal(resolverAsset('linux', 'arm64', true), baseline.muslArm64);
  assert.equal(resolverAsset('linux', 'arm'), undefined);
});

test('availability is passive, concurrent requests share a verified install and a new process reuses it', async t => {
  const root = await temp(t);
  let count = 0;
  const options = { asset, roots: [root], system: () => [], download: async (url: string | URL | Request) => {
    count++;
    assert.equal(url, 'https://github.com/yt-dlp/yt-dlp/releases/download/' + baseline.version + '/' + asset.name);
    return new Response(bytes);
  }};
  const tool = createResolver(options);
  assert.equal(tool.autoSetup, true);
  assert.equal(await tool.find(), undefined);
  assert.equal(count, 0);
  const file = path.join(root, baseline.version, asset.name);
  assert.deepEqual(await Promise.all([tool.ensure(), tool.ensure()]), [file, file]);
  assert.equal(await readFile(file, 'utf8'), bytes);
  if (process.platform !== 'win32') {
    assert.equal((await stat(file)).mode & 0o077, 0);
    assert.equal((await stat(path.dirname(file))).mode & 0o077, 0);
  }
  assert.deepEqual(await readdir(path.dirname(file)), [asset.name]);
  assert.equal(await createResolver(options).ensure(), file);
  assert.equal(count, 1);
  await writeFile(file, bytes.toUpperCase());
  assert.equal(await tool.find(), undefined);
  assert.equal(await tool.ensure(), file);
  assert.equal(count, 2);
});

test('failed and corrupt downloads leave no executable and the next request can recover', async t => {
  const root = await temp(t);
  const attempts = [new Response(null, { status: 503 }), new Response(bytes.toUpperCase()), new Response(bytes + "!"), new Response(bytes)];
  const tool = createResolver({ asset, roots: [root], system: () => [], download: async () => attempts.shift()! });
  await assert.rejects(tool.ensure(), /download failed/);
  await assert.rejects(tool.ensure(), /Invalid video resolver/);
  await assert.rejects(tool.ensure(), /Invalid video resolver/);
  assert.deepEqual(await readdir(root), []);
  assert.ok(await tool.ensure());
});

test('read-only project falls back to private storage without a second download', async t => {
  const root = await temp(t);
  const block = path.join(root, 'blocked');
  await writeFile(block, '');
  let calls = 0;
  const tool = createResolver({ asset, roots: [block, root], system: () => [],
    download: async () => { calls++; return new Response(bytes); } });
  assert.equal(await tool.ensure(), path.join(root, baseline.version, asset.name));
  assert.ok(await tool.find());
  assert.equal(calls, 1);
});

test('only pinned system tools are reusable and packaged builds fail closed', async t => {
  const root = await temp(t);
  const bundled = path.join(root, 'bundled');
  const system = path.join(root, 'system');
  await writeFile(system, bytes.toUpperCase(), { mode: 0o700 });
  const options = { asset, roots: [root], system: () => [system],
    download: async (): Promise<Response> => assert.fail('unexpected download') };
  assert.equal(await createResolver(options).find(), undefined);
  await writeFile(system, bytes);
  assert.equal(await createResolver(options).ensure(), system);
  const app = createResolver({ ...options, bundled });
  assert.equal(app.autoSetup, false);
  assert.equal(await app.ensure(), undefined);
  await writeFile(bundled, 'signed', { mode: 0o755 });
  assert.equal(await createResolver({ ...options, bundled }).ensure(), bundled);
});
