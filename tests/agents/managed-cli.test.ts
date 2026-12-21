import { installManagedCliShim, shouldSyncCliShimOnStartup, uninstallManagedCliShim } from '../../server/mcp/cli-shim.ts';
import { cleanupLocalIntegrations } from '../../server/mcp/cleanup.ts';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import fs, { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';

async function fixture(t: TestContext) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'local integrations-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = path.join(root, '.opentv');
  const env = { HERMES_HOME: path.join(root, '.hermes'), HOME: root, USERPROFILE: root, PATH: '', OPENTV_HOME: home };
  return { root, home, env, platform: process.platform };
}

for (const platform of ['linux', 'win32'] as const) {
  test(`cleanup removes only managed CLI shims and state on ${platform}, including previous versions`, async t => {
    const opts = await fixture(t);
    const repoRoot = path.join(opts.root, '应用 with spaces');
    const shim = await installManagedCliShim({
      ...opts, platform, repoRoot, projectsDir: path.join(repoRoot, '作品'),
      appVersion: '0.1.3', nodeBinary: platform === 'win32' ? 'C:\\Program Files\\OpenTV.exe' : '/usr/bin/node',
    });
    const other = path.join(shim.binDir, 'other');
    await writeFile(other, 'keep');
    assert.deepEqual(await cleanupLocalIntegrations(opts.env), { ok: true, failedHosts: [] });
    assert.ok(!existsSync(shim.shimPath));
    assert.ok(!existsSync(path.join(shim.binDir, 'opentv')));
    assert.ok(!existsSync(path.join(opts.home, 'cli-state.json')));
    assert.equal(await readFile(other, 'utf8'), 'keep');
    assert.equal(shouldSyncCliShimOnStartup(opts), false);
    assert.equal((await cleanupLocalIntegrations(opts.env)).ok, true);
    await installManagedCliShim(opts);
    assert.equal(shouldSyncCliShimOnStartup(opts), true);
  });
}

test('CLI cleanup reports edits and untrusted state without following redirected paths or symlinks', async t => {
  const opts = await fixture(t);
  const shim = await installManagedCliShim(opts);
  const state = path.join(opts.home, 'cli-state.json');
  const before = JSON.parse(await readFile(state, 'utf8'));
  const original = await readFile(shim.shimPath);
  const other = path.join(opts.root, 'user-file');
  await writeFile(other, original);
  const conflict = async () => {
    assert.deepEqual((await cleanupLocalIntegrations(opts.env)).failedHosts, ['cli']);
    assert.ok(existsSync(state));
    assert.deepEqual(await readFile(other), original);
  };
  await writeFile(state, JSON.stringify({ ...before, shimPath: other }));
  await conflict();
  await writeFile(state, JSON.stringify(before));
  await writeFile(shim.shimPath, 'edited');
  await conflict();
  assert.equal(await readFile(shim.shimPath, 'utf8'), 'edited');
  await rm(shim.shimPath);
  if (process.platform !== 'win32') {
    await fs.symlink(other, shim.shimPath);
    await conflict();
    assert.ok((await fs.lstat(shim.shimPath)).isSymbolicLink());
    await rm(shim.shimPath);
  }
  assert.equal((await cleanupLocalIntegrations(opts.env)).ok, true);
  assert.ok(!existsSync(state));
});

test('cleanup disables startup sync even if CLI state was lost and leaves unknown files alone', async t => {
  const opts = await fixture(t);
  const shim = await installManagedCliShim(opts);
  await rm(path.join(opts.home, 'cli-state.json'));
  await writeFile(shim.shimPath, 'mine');
  assert.equal((await cleanupLocalIntegrations(opts.env)).ok, true);
  assert.equal(shouldSyncCliShimOnStartup(opts), false);
  await assert.rejects(installManagedCliShim({ ...opts, startup: true }), /disabled by cleanup/);
  assert.equal(await readFile(shim.shimPath, 'utf8'), 'mine');
});

test('source checkout cleanup also recognizes packaged launchers for both shells', async t => {
  const opts = await fixture(t);
  const shim = await installManagedCliShim({ ...opts, platform: 'win32' });
  for (const file of [path.join(shim.binDir, 'opentv'), shim.shimPath]) {
    const source = await readFile(file, 'utf8');
    const packaged = source.replace(/['"]--experimental-strip-types['"] /, '').replace('index.ts', 'index.mjs');
    assert.notEqual(source, packaged);
    await writeFile(file, packaged);
  }
  assert.deepEqual(await cleanupLocalIntegrations(opts.env), { ok: true, failedHosts: [] });
  assert.ok(!existsSync(shim.shimPath));
});

test('cleanup unlinks only installer-created PATH links that still target the managed launcher', {
  skip: process.platform === 'win32',
}, async t => {
  const opts = await fixture(t);
  const install = (dir: string) => installManagedCliShim({ ...opts, linkToBinDir: path.join(opts.root, dir) });
  const { shimPath, linkedPath } = await install('.local/bin');
  const extra = await install('命令 bin');
  const changed = await install('changed');
  const replacement = await install('file');
  await rm(changed.linkedPath!);
  await fs.symlink('other', changed.linkedPath!);
  await rm(replacement.linkedPath!);
  await writeFile(replacement.linkedPath!, 'mine');
  const ownLink = path.join(opts.root, 'mine', 'opentv');
  await fs.mkdir(path.dirname(ownLink));
  await fs.symlink(shimPath, ownLink);
  await install('mine');
  await installManagedCliShim({ ...opts, startup: true });
  assert.equal((await cleanupLocalIntegrations(opts.env)).ok, true);
  for (const link of [linkedPath!, extra.linkedPath!]) await assert.rejects(fs.lstat(link), { code: 'ENOENT' });
  assert.equal(await fs.readlink(changed.linkedPath!), 'other');
  assert.equal(await readFile(replacement.linkedPath!, 'utf8'), 'mine');
  assert.equal(await fs.readlink(ownLink), shimPath);
});

test('a former PATH directory replaced by a regular file does not block CLI cleanup', {
  skip: process.platform === 'win32',
}, async t => {
  const opts = await fixture(t);
  const dir = path.join(opts.root, 'former bin');
  const shim = await installManagedCliShim({ ...opts, linkToBinDir: dir });
  await rm(shim.linkedPath!);
  await fs.rmdir(dir);
  await writeFile(dir, 'mine');
  assert.deepEqual(await cleanupLocalIntegrations(opts.env), { ok: true, failedHosts: [] });
  assert.equal(await readFile(dir, 'utf8'), 'mine');
  assert.ok(!existsSync(shim.shimPath));
  assert.ok(!existsSync(path.join(opts.home, 'cli-state.json')));
});

test('candidate and test-channel cleanup leave the shared stable CLI and startup refresh intact', async t => {
  const opts = await fixture(t);
  const shim = await installManagedCliShim(opts);
  const state = path.join(opts.home, 'cli-state.json');
  const before = await readFile(state);
  const candidate = { home: opts.root, velaHome: opts.root, saveSelection: () => {} };
  await uninstallManagedCliShim(opts.env, { environment: 'test', candidate });
  await uninstallManagedCliShim(opts.env, { environment: 'prod', testChannel: true });
  assert.ok(existsSync(shim.shimPath));
  assert.deepEqual(await readFile(state), before);
  assert.equal(shouldSyncCliShimOnStartup(opts), true);
  assert.deepEqual(await cleanupLocalIntegrations(opts.env), { ok: true, failedHosts: [] });
  assert.ok(!existsSync(shim.shimPath));
});

test('cleanup leaves same-target user links behind redirected directories or at reused paths', {
  skip: process.platform === 'win32',
}, async t => {
  const opts = await fixture(t);
  const dir = path.join(opts.root, 'bin');
  const other = path.join(opts.root, 'user bin');
  const shim = await installManagedCliShim({ ...opts, linkToBinDir: dir });
  const reused = await installManagedCliShim({ ...opts, linkToBinDir: path.join(opts.root, 'extra') });
  await fs.rename(dir, path.join(opts.root, 'old bin'));
  await fs.mkdir(other);
  await fs.symlink(other, dir);
  await fs.symlink(shim.shimPath, shim.linkedPath!);
  await fs.rename(reused.linkedPath!, reused.linkedPath! + '.old');
  await fs.symlink(shim.shimPath, reused.linkedPath!);
  await installManagedCliShim({ ...opts, startup: true });
  assert.deepEqual(await cleanupLocalIntegrations(opts.env), { ok: true, failedHosts: [] });
  assert.equal(await fs.readlink(shim.linkedPath!), shim.shimPath);
  assert.equal(await fs.readlink(reused.linkedPath!), shim.shimPath);
  assert.ok(!existsSync(shim.shimPath));
});

for (const platform of ['linux', 'win32'] as const) {
  test('cleanup recognizes the original 0.1.3 POSIX shim before startup refresh on ' + platform, async t => {
    const opts = await fixture(t);
    const shim = await installManagedCliShim({ ...opts, platform, appVersion: '0.1.3', nodeBinary: process.execPath });
    const file = path.join(shim.binDir, 'opentv');
    const old = (await readFile(file, 'utf8')).replace(/^# Managed by .* —/m, '# Managed by OpenDesign TV —');
    await writeFile(file, old + 'echo custom\n');
    assert.deepEqual((await cleanupLocalIntegrations(opts.env)).failedHosts, ['cli']);
    assert.equal(await readFile(file, 'utf8'), old + 'echo custom\n');
    await writeFile(file, old);
    assert.deepEqual(await cleanupLocalIntegrations(opts.env), { ok: true, failedHosts: [] });
    assert.ok(!existsSync(file) && !existsSync(shim.shimPath));
  });
}
