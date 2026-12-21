import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { parse } from 'yaml';
import { compatPayloadPairs } from '../scripts/release/channel.ts';
import { completeRelease, updateNotes } from '../scripts/release/github.ts';
import { sums } from '../scripts/release/manifest.ts';
import { updatePointers } from '../scripts/release/pointers.ts';
import { checkPublishedAssets } from '../scripts/release/published-assets.ts';
import { publish } from '../scripts/release/r2.ts';
import { existingChannel, githubRelease, temp } from './helpers/release-archive.ts';

function stableArchive(linux = false) {
  const state = existingChannel('OpenTV', 'stable', '0.1.4', linux, true);
  const { manifest, objects } = state;
  const release = githubRelease(manifest);
  const digest = manifest.files.find(f => f.name === sums)!.sha256;
  release.body = `<!-- opentv-upgrade candidate=1 attempt=1 baseline=2 sha=${'a'.repeat(40)} sums=${digest} draft=3 -->`;
  for (const pair of compatPayloadPairs(manifest)) objects.set(pair.compatKey, objects.get(pair.sourceKey)!);
  const retained = release.assets.filter(a => /\.(dmg|exe)$/.test(a.name));
  assert.equal(release.assets.length, linux ? 15 : 14);
  assert.equal(retained.length, 3);
  return { ...state, release, retained };
}

test('three GitHub installers support backfill, staged expansion, full promotion and rollback from R2', async t => {
  const { manifest, release, retained, root, store, objects, prefix } = stableArchive();
  release.assets = retained;
  const dir = temp(t);
  const files = join(dir, 'files');
  mkdirSync(files);
  for (const asset of retained) store.get(prefix + asset.name, join(files, asset.name));
  const recovered = await completeRelease(release, files, undefined, async (url, path) => {
    assert.ok(store.get(url.pathname.slice(1), path));
  });
  assert.equal(recovered.files.length, 14);
  assert.equal((await publish(recovered, dir, store, false)).pointersUpdated, false);
  objects.set(root + 'latest.json', JSON.stringify(existingChannel('OpenDesign-TV', 'stable', '0.1.3').manifest));
  objects.set(root + 'rollout.json', JSON.stringify(manifest));
  const preflight = (candidate: typeof manifest) => checkPublishedAssets(candidate, release);
  for (const percentage of [50, 100]) {
    await updatePointers(temp(t), { channel: 'stable', tag: manifest.tag, feedsOnly: true, percentage, preflight }, store);
    assert.equal(parse(objects.get(root + 'latest.yml')!).stagingPercentage, percentage === 100 ? undefined : percentage);
    assert.equal(JSON.parse(objects.get(root + 'latest.json')!).version, percentage === 100 ? '0.1.4' : '0.1.3');
  }
  objects.set(root + 'latest.json', JSON.stringify(existingChannel('OpenTV', 'stable', '0.1.5').manifest));
  const rollback = { channel: 'stable', rollbackTo: '0.1.4', fromVersion: '0.1.5', feedsOnly: false, preflight };
  release.assets = retained.slice(1);
  await assert.rejects(updatePointers(temp(t), rollback, store), /assets/);
  release.assets = retained;
  const body = release.body!;
  release.body = body.replace(/sums=[a-f0-9]{64}/, 'sums=' + '0'.repeat(64));
  await assert.rejects(updatePointers(temp(t), rollback, store), /evidence/);
  release.body = body;
  await updatePointers(temp(t), rollback, store);
  assert.equal(JSON.parse(objects.get(root + 'latest.json')!).version, '0.1.4');
});

test('feeds_only rejects altered R2 bytes and archive metadata before writing pointers', async t => {
  const { manifest, root, events, objects, store, prefix } = stableArchive();
  const options = { channel: 'stable', tag: manifest.tag, feedsOnly: true };
  for (const key of [...objects.keys()].filter(key => key.startsWith(prefix))) {
    const bytes = objects.get(key)!;
    objects.set(key, 'x'.repeat(bytes.length));
    await assert.rejects(updatePointers(temp(t), options, store), /checksum mismatch|SHA256SUMS/);
    objects.set(key, bytes);
  }
  for (const edit of [{ sha256: 'a'.repeat(64) }, { url: manifest.files[1].url }, { platform: 'win-x64' }]) {
    const changed = structuredClone(manifest);
    Object.assign(changed.files[0], edit);
    objects.set(root + 'latest.json', JSON.stringify(changed));
    await assert.rejects(updatePointers(temp(t), options, store), /versioned archive/);
  }
  assert.ok(!events.some(event => /^(put|copy) /.test(event)));
});

test('new R2 uploads are read back by hash before pointer writes', async t => {
  const { manifest, prefix, events, store, objects } = stableArchive();
  const dir = temp(t);
  const files = join(dir, 'files');
  mkdirSync(files);
  const key = prefix + sums;
  store.get(key, join(files, sums));
  objects.delete(key);
  const corrupt = { ...store, put(key: string, path: string) {
    assert.ok(key.startsWith(prefix));
    objects.set(key, 'x'.repeat(readFileSync(path).length));
  } };
  await assert.rejects(publish(manifest, dir, corrupt), /R2 readback checksum mismatch/);
  assert.ok(!events.some(event => /^(put|copy) /.test(event)));
});

test('cleanup updates notes before deleting verified IDs and resumes after a failed delete', () => {
  const { manifest, release, retained } = stableArchive();
  const current = structuredClone(release);
  const writes: string[] = [];
  let fail = true;
  const request = (path: string, method = 'GET', input?: string) => {
    if (method === 'GET') return JSON.stringify(current);
    writes.push(method + ' ' + path);
    if (method === 'PATCH') current.body = JSON.parse(input!).body;
    else {
      assert.equal(method, 'DELETE');
      if (fail && writes.length === 3) throw new Error('interrupted');
      current.assets = current.assets.filter(asset => 'assets/' + asset.id !== path);
    }
    return '';
  };
  current.assets[0].id++;
  assert.throws(() => updateNotes(release, manifest, request), /Release changed/);
  current.assets[0].id--;
  current.body = current.body!.replace('attempt=1', 'attempt=2');
  assert.throws(() => updateNotes(release, manifest, request), /evidence changed/);
  current.body = release.body;
  assert.throws(() => updateNotes(release, manifest, (path, method) => {
    if (method === 'PATCH') throw new Error('notes failed');
    return request(path, method);
  }), /notes failed/);
  assert.deepEqual(writes, []);
  assert.throws(() => updateNotes(release, manifest, request), /interrupted/);
  assert.equal(writes[0], 'PATCH 42');
  assert.equal(current.assets.length, 13);
  for (const asset of retained) assert.ok(current.body!.includes(asset.digest.slice(7) + '  ' + asset.name));
  fail = false;
  updateNotes(structuredClone(current), manifest, request);
  assert.deepEqual(current.assets, retained);
  writes.length = 0;
  updateNotes(current, manifest, request);
  assert.deepEqual(writes, []);
});

test('dry runs, rollbacks, incomplete syncs and failed public checks never reach GitHub cleanup', t => {
  for (const env of [{ DRY_RUN: 'true' }, { ROLLBACK_TO: '0.1.4' }, { SYNCED: 'false' }, { VERIFIED: 'failure' }, { VERIFIED: '' }]) {
    const result = spawnSync(process.execPath, ['scripts/release/sync.ts', 'notes'], {
      encoding: 'utf8', env: { RUNNER_TEMP: temp(t), DRY_RUN: 'false', SYNCED: 'true', VERIFIED: 'success', ...env },
    });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /require a verified R2 sync/);
  }
});

test('installer checksums follow the assets retained when GitHub locks cleanup or omits mutability', () => {
  for (const immutable of [true, undefined, false]) {
    const { manifest, release, retained } = stableArchive(true);
    const linux = release.assets.find(a => a.name.endsWith('.AppImage'))!;
    const current = { ...release, immutable };
    const deleted: string[] = [];
    updateNotes(release, manifest, (path, method, input) => {
      if (method === 'PATCH') current.body = JSON.parse(input!).body;
      if (method === 'DELETE') deleted.push(path);
      return JSON.stringify(current);
    });
    const checksum = (a: typeof linux) => current.body!.includes(a.digest.slice(7) + '  ' + a.name);
    assert.ok(retained.every(checksum));
    assert.equal(checksum(linux), immutable !== false);
    if (immutable === false) assert.ok(deleted.includes('assets/' + linux.id));
    else assert.deepEqual(deleted, []);
  }
});
