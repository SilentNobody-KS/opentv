import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { parse } from 'yaml';
import { liveRollout, loadStartRollout, stableStartPercentage, startRollout } from '../scripts/release/default-rollout.ts';
import { inspectRelease } from '../scripts/release/manifest.ts';
import { updatePointers } from '../scripts/release/pointers.ts';
import { publish } from '../scripts/release/r2.ts';
import { existingChannel } from './helpers/release-archive.ts';

function temp(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'opentv-default-rollout-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('new stable publications start at 100% unless a percentage is given', t => {
  assert.equal(stableStartPercentage, 100);
  const dir = temp(t);
  const start = (requested: Parameters<typeof startRollout>[0]['requested'], channel = 'stable', latestRelease = true, minVersion?: string) =>
    startRollout({ requested, channel, latestRelease, minVersion, dir });
  assert.equal(start(undefined), 100);
  assert.equal(loadStartRollout(dir), 100);
  // Explicit choices, including an explicit staged rollout, are kept as before.
  for (const requested of [100, 20, { mac: 10, windows: 0 }, { mac: 100, windows: 100 }]) {
    const other = temp(t);
    assert.deepEqual(startRollout({ requested, channel: 'stable', latestRelease: true, dir: other }), requested);
    assert.equal(loadStartRollout(other), undefined);
  }
  // Test builds and backfills of older releases are unaffected.
  for (const [channel, latestRelease] of [['test', true], ['stable', false]] as const) {
    const other = temp(t);
    assert.equal(startRollout({ requested: undefined, channel, latestRelease, dir: other }), undefined);
    assert.equal(loadStartRollout(other), undefined);
  }
});

test('an emergency min_version needs an explicit full rollout even with the 100% default', t => {
  const dir = temp(t);
  assert.throws(() => startRollout({ requested: undefined, channel: 'stable', latestRelease: true, minVersion: '0.1.3', dir }),
    /staging_percentage=100.*min_version/);
  assert.equal(loadStartRollout(dir), undefined);
  assert.equal(startRollout({ requested: 100, channel: 'stable', latestRelease: true, minVersion: '0.1.3', dir }), 100);
});

function runSync(t: TestContext, step: string, env: Record<string, string>, start?: number) {
  const root = temp(t);
  const dir = join(root, 'opentv-release');
  mkdirSync(dir);
  const snapshot = readFileSync(new URL('./fixtures/release-v0.1.1.json', import.meta.url), 'utf8');
  writeFileSync(join(dir, 'latest.json'), JSON.stringify(inspectRelease(JSON.parse(snapshot))));
  writeFileSync(join(dir, 'github.json'), snapshot);
  if (start !== undefined) writeFileSync(join(dir, 'start-rollout.json'), JSON.stringify(start));
  return spawnSync(process.execPath, ['scripts/release/sync.ts', step], {
    encoding: 'utf8', env: { RUNNER_TEMP: root, ...env },
  });
}

test('later sync steps use the start rollout chosen by the prepare step', t => {
  // The stored 10% makes this run staged, so min_version is rejected in every later step.
  const staged = runSync(t, 'card', { MIN_VERSION: '0.1.0' }, 10);
  assert.notEqual(staged.status, 0);
  assert.match(staged.stderr, /min_version only at full rollout/);
  assert.equal(runSync(t, 'card', { MIN_VERSION: '0.1.0' }).status, 0, 'no stored start keeps the full rollout');
});

test('an explicitly staged first stable publication at 10% still sends the Feishu card', t => {
  const notify = { DRY_RUN: 'false', SYNCED: 'true', POINTERS_UPDATED: 'true', FULL: 'false', NOTIFY_ENABLED: 'true', WEBHOOK: 'https://example.org/hook' };
  // Delivery is attempted (and the test webhook rejected) instead of being skipped for the staged run.
  const staged = runSync(t, 'notify', notify, 10);
  assert.notEqual(staged.status, 0);
  assert.match(staged.stderr, /Invalid Feishu webhook/);
  // Backfills that leave the channel pointers unchanged stay silent.
  const backfill = runSync(t, 'notify', { ...notify, POINTERS_UPDATED: 'false' });
  assert.equal(backfill.status, 0, backfill.stderr);
  assert.match(backfill.stdout, /Feishu delivery skipped/);

  const workflow = parse(readFileSync(new URL('../.github/workflows/release-sync.yml', import.meta.url), 'utf8'));
  const step = workflow.jobs.sync.steps.find((s: { name?: string }) => s.name === 'Notify Feishu if configured');
  assert.match(step.if, /steps\.upload\.outputs\.pointers_updated == 'true'/);
  assert.doesNotMatch(step.if, /outputs\.full/);
  assert.equal(step.env.POINTERS_UPDATED, '${{ steps.upload.outputs.pointers_updated }}');
});

test('workflow inputs and the runbook describe the 100% stable default', () => {
  for (const name of ['desktop-release.yml', 'release-sync.yml']) {
    const workflow = parse(readFileSync(new URL(`../.github/workflows/${name}`, import.meta.url), 'utf8'));
    const inputs = (workflow.on.workflow_dispatch ?? workflow.on.workflow_call).inputs;
    assert.match(inputs.staging_percentage.description, /stable.*100%/i, name);
    if (name === 'release-sync.yml') {
      assert.match(inputs.staging_percentage.description, /blank keeps confirmed.*ordinary retries/i);
      assert.match(inputs.staging_percentage.description, /feeds_only.*blank promotes to 100%/i);
      assert.match(inputs.feeds_only.description, /blank percentages promote to 100%.*enter percentages to stay staged/i);
    }
  }
  const runbook = readFileSync(new URL('../docs/releasing-desktop.md', import.meta.url), 'utf8');
  assert.match(runbook, /正式版默认全量（100%）/);
  assert.match(runbook, /普通补同步留空比例时，沿用可确认的线上比例/);
  assert.match(runbook, /`feeds_only` 留空比例即全量，保留灰度请明确传入比例/);
  assert.match(runbook, /staging_percentage=100.*min_version/);
  assert.doesNotMatch(runbook, /默认从 10% 开始/);
});

const feed = (version: string, percentage?: number) =>
  (percentage === undefined ? '' : `stagingPercentage: ${percentage}\n`) + `version: ${version}\nfiles:\n  - url: a.zip\npath: a.zip\n`;

test('the live rollout is read from the public updater feeds', () => {
  assert.equal(liveRollout('0.1.4', { mac: feed('0.1.3'), windows: feed('0.1.3') }), null);
  assert.equal(liveRollout('0.1.4', { mac: undefined, windows: undefined }), null);
  assert.equal(liveRollout('0.1.4', { mac: feed('0.1.4'), windows: feed('0.1.4') }), 100);
  assert.equal(liveRollout('0.1.4', { mac: feed('0.1.4', 25), windows: feed('0.1.4', 25) }), 25);
  assert.deepEqual(liveRollout('0.1.4', { mac: feed('0.1.4', 10), windows: feed('0.1.4', 0) }), { mac: 10, windows: 0 });
  // One feed on the new version and the other not cannot be resumed safely.
  assert.throws(() => liveRollout('0.1.4', { mac: feed('0.1.4', 10), windows: feed('0.1.3') }), /staging_percentage/);
  assert.throws(() => liveRollout('0.1.4', { mac: 'version: [', windows: feed('0.1.4') }), /staging_percentage/);
});

test('re-running the newest stable release without a percentage keeps the rollout it already has', t => {
  const run = (live: Parameters<typeof startRollout>[0]['live'], minVersion?: string) => {
    const dir = temp(t);
    return { value: startRollout({ requested: undefined, channel: 'stable', latestRelease: true, minVersion, dir, live }), stored: loadStartRollout(dir) };
  };
  // Already full and GitHub Latest: card previews and retries stay full.
  assert.deepEqual(run(100), { value: undefined, stored: undefined });
  assert.deepEqual(run(100, '0.1.3'), { value: undefined, stored: undefined });
  // An active rollout continues at its current percentage instead of promoting to 100%.
  assert.deepEqual(run(50), { value: 50, stored: 50 });
  assert.deepEqual(run({ mac: 25, windows: 0 }), { value: { mac: 25, windows: 0 }, stored: { mac: 25, windows: 0 } });
  assert.deepEqual(run({ mac: 100, windows: 100 }), { value: undefined, stored: undefined });
  assert.throws(() => run(50, '0.1.3').value, /min_version/);
  // A version that no feed serves yet starts at 100%.
  assert.deepEqual(run(null), { value: 100, stored: 100 });
  // A stale decision in a reused directory is cleared when this run keeps the full rollout.
  const reused = temp(t);
  startRollout({ requested: undefined, channel: 'stable', latestRelease: true, dir: reused, live: null });
  assert.equal(loadStartRollout(reused), 100);
  startRollout({ requested: 100, channel: 'stable', latestRelease: true, dir: reused });
  assert.equal(loadStartRollout(reused), undefined);
});

test('every documented emergency and recovery command uses inputs the workflow really has', () => {
  const runbook = readFileSync(new URL('../docs/releasing-desktop.md', import.meta.url), 'utf8');
  const section = runbook.slice(runbook.indexOf('### 紧急强升'), runbook.indexOf('### 灰度观察和回滚红线'));
  const recovery = runbook.slice(runbook.indexOf('## 8. '), runbook.indexOf('### 紧急强升'));
  const commands = [...(section + recovery).matchAll(/gh workflow run ([\w.-]+)[^`]*?(?=\n\s*```)/g)];
  assert.ok(commands.length >= 2);
  for (const [command, name] of commands) {
    const workflow = parse(readFileSync(new URL(`../.github/workflows/${name}`, import.meta.url), 'utf8'));
    const inputs = workflow.on.workflow_dispatch.inputs;
    for (const [, input] of command.matchAll(/-f (\w+)=/g)) assert.ok(input in inputs, `${name} has no ${input} input`);
  }
  assert.match(section, /-f feeds_only=true[^`]*-f staging_percentage=100 -f min_version=/);
  // The recovery from a mistakenly checked "Set as the latest release" is spelled out.
  assert.match(recovery, /gh release edit v[\d.]+ [^\n]*--latest/);
});

test('paused and mixed live rollouts round-trip through the stored start', t => {
  const roundTrip = (mac: number, windows: number) => {
    const dir = temp(t);
    const live = liveRollout('0.1.4', { mac: feed('0.1.4', mac), windows: feed('0.1.4', windows) });
    const value = startRollout({ requested: undefined, channel: 'stable', latestRelease: true, dir, live });
    return { live, value, stored: loadStartRollout(dir) };
  };
  // 0% on both systems pauses the rollout. It must stay per-OS, never a scalar 0.
  assert.deepEqual(roundTrip(0, 0), { live: { mac: 0, windows: 0 }, value: { mac: 0, windows: 0 }, stored: { mac: 0, windows: 0 } });
  assert.deepEqual(roundTrip(0, 30), { live: { mac: 0, windows: 30 }, value: { mac: 0, windows: 30 }, stored: { mac: 0, windows: 30 } });
  assert.deepEqual(roundTrip(20, 50), { live: { mac: 20, windows: 50 }, value: { mac: 20, windows: 50 }, stored: { mac: 20, windows: 50 } });
  assert.deepEqual(roundTrip(40, 40), { live: 40, value: 40, stored: 40 });
  assert.deepEqual(roundTrip(100, 100), { live: 100, value: undefined, stored: undefined });
});

test('only numeric stagingPercentage values from 0 to 100 are accepted from the public feeds', () => {
  const raw = (value: string) => `stagingPercentage: ${value}\nversion: 0.1.4\nfiles:\n  - url: a.zip\npath: a.zip\n`;
  for (const value of ['', 'null', '~', 'false', 'true', '""', "'10'", '10.5', '-1', '101', '[10]']) {
    assert.throws(() => liveRollout('0.1.4', { mac: raw(value), windows: feed('0.1.4') }),
      /latest-mac\.yml has an invalid stagingPercentage.*Pass staging_percentage explicitly/, value);
    assert.throws(() => liveRollout('0.1.4', { mac: feed('0.1.4'), windows: raw(value) }),
      /latest\.yml has an invalid stagingPercentage.*Pass staging_percentage explicitly/, value);
  }
  assert.equal(liveRollout('0.1.4', { mac: raw('0'), windows: raw('100') }) !== null, true);
});

function stableRetry(t: TestContext) {
  const state = existingChannel('OpenTV', 'stable', '0.1.5', false, true);
  const { root, objects, manifest, prefix } = state;
  const dir = temp(t);
  mkdirSync(join(dir, 'files'));
  for (const { name } of manifest.files) writeFileSync(join(dir, 'files', name), objects.get(prefix + name)!);
  const previous = existingChannel('OpenTV', 'stable', '0.1.4').manifest;
  objects.set(root + 'latest.json', JSON.stringify(previous));
  objects.set(root + 'latest-mac.yml', feed(previous.version));
  objects.set(root + 'latest.yml', feed(previous.version));
  const prepare = (mac?: string, windows?: string) => startRollout({
    dir, channel: 'stable', latestRelease: true, requested: undefined, live: liveRollout(manifest.version, { mac, windows }),
  });
  return { ...state, dir, prepare };
}

const split = { mac: 25, windows: 0 };

for (const scenario of ['missing', 'old', 'interrupted', 'stale split', 'stale full']) {
  test('blank stable retry blocks promotion with ' + scenario + ' public feeds and an active R2 rollout', async t => {
    const { root, objects, manifest, store, events, dir, prepare } = stableRetry(t);
    const mac = root + 'latest-mac.yml';
    const win = root + 'latest.yml';
    const old = [objects.get(mac), objects.get(win)] as const;
    if (scenario === 'interrupted') {
      const interrupted = { ...store, put(...args: Parameters<typeof store.put>) {
        if (args[0] === mac) throw new Error('first feed write interrupted');
        store.put(...args);
      } };
      await assert.rejects(publish(manifest, dir, interrupted, true, split), /first feed write interrupted/);
    } else {
      await publish(manifest, dir, store, true, split);
    }
    assert.equal(JSON.parse(objects.get(root + 'rollout.json')!).tag, manifest.tag);
    if (scenario === 'missing') prepare();
    else if (scenario === 'stale split') prepare(feed(manifest.version, 50), feed(manifest.version, 10));
    else if (scenario === 'stale full') prepare(feed(manifest.version), feed(manifest.version));
    else prepare(...old);
    const before = new Map(objects);
    events.length = 0;
    await assert.rejects(publish(manifest, dir, store), /staging_percentage/);
    assert.deepEqual(objects, before);
    assert.equal(JSON.parse(objects.get(root + 'latest.json')!).version, '0.1.4');
    assert.ok(!events.some(e => /^(put|copy) /.test(e)));
    // A deliberate full sync remains available after resolving the discrepancy.
    assert.equal((await publish(manifest, dir, store, true, 100)).pointersUpdated, true);
    assert.equal(JSON.parse(objects.get(root + 'latest.json')!).version, manifest.version);
  });
}

test('ordinary stable sync starts full and preserves confirmed per-OS percentages on retry', async t => {
  const { root, objects, manifest, store, dir, prepare } = stableRetry(t);
  const mac = root + 'latest-mac.yml';
  const win = root + 'latest.yml';
  objects.set(root + 'rollout.json', JSON.stringify({ active: false }));
  assert.equal(prepare(objects.get(mac), objects.get(win)), 100);
  assert.equal((await publish(manifest, dir, store)).pointersUpdated, true);
  assert.equal(JSON.parse(objects.get(root + 'latest.json')!).version, manifest.version);
  const retry = stableRetry(t);
  await publish(retry.manifest, retry.dir, retry.store, true, split);
  assert.deepEqual(retry.prepare(retry.objects.get(mac), retry.objects.get(win)), split);
  await publish(retry.manifest, retry.dir, retry.store);
  assert.equal(JSON.parse(retry.objects.get(root + 'latest.json')!).version, '0.1.4');
  assert.equal(parse(retry.objects.get(mac)!).stagingPercentage, 25);
  assert.equal(parse(retry.objects.get(win)!).stagingPercentage, 0);
});

test('feeds_only with blank percentages promotes both systems and accepts a minimum version', async t => {
  for (const minVersion of [undefined, '0.1.3']) {
    const { root, objects, manifest, store, dir } = stableRetry(t);
    await publish(manifest, dir, store, true, split);
    await updatePointers(dir, { channel: 'stable', tag: manifest.tag, feedsOnly: true, minVersion }, store);
    assert.equal(JSON.parse(objects.get(root + 'latest.json')!).version, manifest.version);
    for (const file of ['latest-mac.yml', 'latest.yml']) {
      const doc = parse(objects.get(root + file)!);
      assert.equal(doc.stagingPercentage, undefined);
      assert.equal(doc.minVersion, minVersion);
    }
  }
});

test('the upload command never requests GitHub Latest when the default 100% conflicts with R2 staging', t => {
  // Use a pre-attestation archive so the only expected GitHub operation would be moving Latest.
  const { manifest, prefix, objects, root } = existingChannel('OpenDesign-TV', 'stable', '0.1.3');
  objects.set(root + 'latest.json', JSON.stringify(existingChannel('OpenDesign-TV', 'stable', '0.1.2').manifest));
  objects.set(root + 'rollout.json', JSON.stringify(manifest));
  const runner = temp(t);
  const dir = join(runner, 'opentv-release');
  mkdirSync(join(dir, 'files'), { recursive: true });
  for (const { name } of manifest.files) writeFileSync(join(dir, 'files', name), objects.get(prefix + name)!);
  writeFileSync(join(dir, 'latest.json'), JSON.stringify(manifest));
  writeFileSync(join(dir, 'github.json'), JSON.stringify({ id: 42, prerelease: false, draft: false }));
  writeFileSync(join(dir, 'start-rollout.json'), '100');
  writeFileSync(join(runner, 'objects.json'), JSON.stringify(Object.fromEntries(objects)));
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import child from 'node:child_process';
    import { readFileSync, writeFileSync } from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    const objects = JSON.parse(readFileSync(process.env.RUNNER_TEMP + '/objects.json'));
    child.execFileSync = () => { throw new Error('Unexpected GitHub request'); };
    child.spawnSync = (cmd, args) => {
      if (cmd !== 'aws' || args[1] !== 'get-object') throw new Error('Unexpected R2 write');
      const body = objects[args[args.indexOf('--key') + 1]];
      if (!body) return { status: 1, stderr: '(NoSuchKey)' };
      writeFileSync(args.at(-1), body);
      return { status: 0, stdout: '{"ETag":"fixture"}' };
    };
    syncBuiltinESMExports();
    globalThis.fetch = async url => new Response(null, {
      headers: { 'content-length': String(objects[new URL(url).pathname.slice(1)].length) },
    });
    process.argv[2] = 'upload';
    await import('./scripts/release/sync.ts');
  `], { encoding: 'utf8', env: {
    RUNNER_TEMP: runner, DRY_RUN: 'false', LATEST_RELEASE: 'true', BUCKET: 'fixture', ENDPOINT: 'https://example.invalid',
    AWS_ACCESS_KEY_ID: 'fixture', AWS_SECRET_ACCESS_KEY: 'fixture',
  } });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Cannot confirm the active rollout.*staging_percentage/);
  assert.doesNotMatch(result.stderr, /Unexpected GitHub request|Unexpected R2 write/);
});
