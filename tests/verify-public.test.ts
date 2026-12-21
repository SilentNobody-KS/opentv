import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { parse, stringify } from 'yaml';
import { latestAliasPrefixes } from '../scripts/release/channel.ts';
import { plan, sums } from '../scripts/release/manifest.ts';
import { checkMirror } from '../scripts/release/verify-mirror.ts';
import { verifyPublic } from '../scripts/release/verify-public.ts';

const aliasPrefixes = latestAliasPrefixes();
const aliasCount = 3 * aliasPrefixes.length;
const fullCount = 4 + aliasCount;
const version = '1.2.3';
const prefix = 'OpenDesign-TV-' + version + '-';
const dmg = [prefix + 'mac-x64.dmg', prefix + 'mac-arm64.dmg'];
const zips = dmg.map(name => name.replace('.dmg', '.zip'));
const win = prefix + 'win-x64-setup.exe';
const digest = 'a'.repeat(64);
const mirrorBase = 'https://mirror.example.invalid/f/opentv';

function fixture(prerelease = false, installersOnly = false) {
  const names = [...dmg, win, sums, ...(installersOnly ? [] : [...zips, 'latest-mac.yml', 'latest.yml'])];
  const manifest = plan({
    tag_name: 'v' + version, draft: false, prerelease, published_at: '2026-12-01T00:00:00Z',
    assets: names.map(name => ({ name, size: 107, digest: 'sha256:' + digest })),
  }, 'https://releases.example.org');
  const root = 'https://releases.example.org/opentv/desktop/' + (prerelease ? 'test' : 'stable') + '/';
  const mirror = mirrorBase + '/' + (prerelease ? 'prerelease' : 'stable') + '/' + version + '/';
  function readFeed(name: string) {
    const files = (name === 'latest.yml' ? [win] : zips).map(file => ({ url: version + '/' + file }));
    return stringify({ version, files, path: files[0].url });
  }
  const calls: string[] = [];
  const responses = new Map<string, () => Response>();
  for (const name of ['latest-mac.yml', 'latest.yml']) {
    responses.set(root + name, () => new Response(readFeed(name), { headers: { 'Cache-Control': 'public, No-Cache' } }));
  }
  for (const name of [...dmg, win]) {
    for (const alias of aliasPrefixes) {
      responses.set(root + 'latest/' + name.replace(prefix, alias + '-'), () => new Response(null, {
        headers: { 'Content-Disposition': `attachment; filename="${name}"`, 'Content-Length': '107' },
      }));
    }
    responses.set(mirror + name, () => new Response(null, {
      headers: { 'Content-Length': '107', 'X-Mirror-Sha256': digest },
    }));
  }
  for (const name of zips) {
    responses.set(root + version + '/' + name, () => new Response('x', {
      status: 206, headers: { 'Content-Range': 'bytes 0-0/107' },
    }));
  }
  const request: typeof fetch = async (input, init) => {
    const url = String(input);
    calls.push(url);
    assert.equal(init?.redirect, 'error');
    assert.ok(init?.signal);
    if (url.endsWith('.zip')) assert.equal(new Headers(init.headers).get('Range'), 'bytes=0-0');
    if (!/\.(zip|yml)$/.test(url)) assert.equal(init.method, 'HEAD');
    return responses.get(url)!();
  };
  return { root, mirror, manifest, calls, responses, options: { request, pointersUpdated: true, full: true, readFeed, backoff: [] as number[] } };
}

test('the hosted gate checks only the expected public endpoints on both channels', async () => {
  for (const prerelease of [false, true]) {
    const { manifest, options, calls, responses, mirror } = fixture(prerelease);
    assert.equal(await verifyPublic(manifest, options), fullCount);
    assert.deepEqual(calls.sort(), [...responses.keys()].filter(url => !url.startsWith(mirror)).sort());
  }
});

test('the optional internal check uses the configured base, mirror channel and case-insensitive hashes', async () => {
  for (const prerelease of [false, true]) {
    const { manifest, calls, mirror, options, responses } = fixture(prerelease);
    assert.match((await checkMirror(manifest, undefined, options.request))[0], /skipped/);
    assert.match((await checkMirror(manifest, 'http://mirror.example.invalid', options.request))[0], /Invalid/);
    assert.equal(calls.length, 0);
    responses.set(mirror + win, () => new Response(null, {
      headers: { 'Content-Length': '107', 'X-Mirror-Sha256': digest.toUpperCase() },
    }));
    assert.deepEqual(await checkMirror(manifest, mirrorBase + '/', options.request), []);
    assert.deepEqual(calls.sort(), [...dmg, win].map(name => mirror + name).sort());
  }
});

test('DNS failures, delayed replication and stale mirror bytes never block or leak into public verification', async () => {
  const { manifest, calls, mirror, responses, options } = fixture();
  responses.set(mirror + dmg[0], () => { throw new Error('ENOTFOUND ' + mirror); });
  responses.set(mirror + dmg[1], () => new Response(null, { status: 404 }));
  responses.set(mirror + win, () => new Response(null, {
    headers: { 'Content-Length': '107', 'X-Mirror-Sha256': 'b'.repeat(64) },
  }));
  assert.equal(await verifyPublic(manifest, options), fullCount);
  assert.ok(calls.every(url => !url.startsWith(mirror)));
  const warnings = await checkMirror(manifest, mirrorBase, options.request);
  assert.equal(warnings.length, 3);
  assert.match(warnings[0], /DNS/);
  assert.match(warnings[1], /HTTP 404/);
  assert.match(warnings[2], /SHA-256/);
  assert.ok(warnings.every(message => !message.includes('example.invalid')));
  assert.equal(calls.length, fullCount + 3);
});

test('staged uploads and percentage changes verify feeds and ZIPs while aliases still serve the prior release', async () => {
  const { manifest, options, calls, responses, root } = fixture();
  const readFeed = (name: string) => 'stagingPercentage: ' + (name === 'latest.yml' ? 0 : 10) + '\n' + options.readFeed(name);
  const staged = { ...options, full: false, readFeed };
  for (const name of ['latest.yml', 'latest-mac.yml']) {
    responses.set(root + name, () => new Response(readFeed(name), { headers: { 'Cache-Control': 'no-cache' } }));
  }
  assert.equal(await verifyPublic(manifest, staged), 4);
  assert.ok(calls.every(url => !url.includes('/latest/')));
  responses.set(root + 'latest.yml', () => new Response(options.readFeed('latest.yml'), { headers: { 'Cache-Control': 'no-cache' } }));
  await assert.rejects(verifyPublic(manifest, staged), /differs/);
});

test('backfills check versioned URLs only and historical test installers need no ZIPs or feeds', async () => {
  const { manifest, options, calls } = fixture();
  assert.equal(await verifyPublic(manifest, { ...options, pointersUpdated: false, full: false }), 2);
  assert.ok(calls.every(url => url.includes('/' + version + '/')));
  const legacy = fixture(true, true);
  assert.equal(await verifyPublic(legacy.manifest, legacy.options), aliasCount);
  await assert.rejects(verifyPublic(fixture(false, true).manifest, options), /Missing updater ZIP/);
});

test('historical v0.1.0-test.2 uses OpenTV-0.1.0 installers but still requires exact filenames and sizes', async () => {
  const { options, root, responses } = fixture(true, true);
  const names = [...dmg, win].map(name => name.replace(prefix, 'OpenTV-0.1.0-'));
  const manifest = plan({
    tag_name: 'v0.1.0-test.2', draft: false, prerelease: true, published_at: '2026-12-01T00:00:00Z',
    assets: [...names, sums].map(name => ({ name, size: 107, digest: 'sha256:' + digest })),
  }, 'https://releases.example.org');
  const alias = (name: string, prefix = aliasPrefixes[0]) => root + 'latest/' + name.replace('OpenTV-0.1.0-', prefix + '-');
  const head = (name: string, size = 107) => new Response(null, {
    headers: { 'Content-Disposition': `attachment; filename="${name}"`, 'Content-Length': String(size) },
  });
  for (const name of names) {
    for (const prefix of aliasPrefixes) responses.set(alias(name, prefix), () => head(name));
  }
  assert.equal(await verifyPublic(manifest, options), aliasCount);
  responses.set(alias(names[0]), () => head(names[0], 106));
  await assert.rejects(verifyPublic(manifest, options), /Content-Disposition/);
  responses.set(alias(names[0]), () => head(names[1]));
  await assert.rejects(verifyPublic(manifest, options), /Content-Disposition/);
});

test('reports all failing public endpoints together', async () => {
  const { manifest, options, responses, root } = fixture();
  for (const name of ['latest.yml', 'latest-mac.yml']) {
    responses.set(root + name, () => new Response(null, { status: 404 }));
  }
  await assert.rejects(verifyPublic(manifest, options), error =>
    error instanceof Error && error.message.includes('latest.yml') && error.message.includes('latest-mac.yml'));
});

test('rejects incorrect version, path and architecture order even when uploaded YAML matches the CDN', async () => {
  const { manifest, options } = fixture();
  for (const patch of [{ version: '1.2.2' }, { path: zips[0] }, { files: zips.toReversed().map(url => ({ url: version + '/' + url })) }]) {
    const readFeed = (name: string) => stringify({ ...parse(options.readFeed(name)), ...patch });
    await assert.rejects(verifyPublic(manifest, { ...options, readFeed }), /version, path or URL order/);
  }
});

test('rejects cached feeds, stale aliases, and invalid ranges', async () => {
  const { manifest, options, responses, root } = fixture();
  const zip = root + version + '/' + zips[0];
  const cases: [string, () => Response, RegExp][] = [
    [root + 'latest.yml', () => new Response('wrong', { headers: { 'Cache-Control': 'no-cache-foo' } }), /Cache-Control/],
    [root + 'latest-mac.yml', () => new Response('stale', { headers: { 'Cache-Control': 'no-cache' } }), /differs/],
    [root + 'latest/OpenDesign-TV-win-x64-setup.exe', () => new Response(null, {
      headers: { 'Content-Disposition': 'attachment; filename="OpenDesign-TV-1.2.30-win-x64-setup.exe"', 'Content-Length': '107' },
    }), /Content-Disposition/],
    [zip, () => new Response('ignored range'), /HTTP 200/],
    [zip, () => new Response('x', { status: 206, headers: { 'Content-Range': 'bytes 0-0/108' } }), /Content-Range/],
    [zip, () => new Response('xx', { status: 206, headers: { 'Content-Range': 'bytes 0-0/107' } }), /oversized/],
  ];
  for (const [url, response, error] of cases) {
    const original = responses.get(url)!;
    responses.set(url, response);
    await assert.rejects(verifyPublic(manifest, options), error);
    responses.set(url, original);
  }
});

test('retries only lagging endpoints and stops after the retry budget', async () => {
  const { manifest, options, responses, calls, root } = fixture();
  const url = root + 'latest.yml';
  const good = responses.get(url)!;
  let attempts = 0;
  responses.set(url, () => ++attempts === 1 ? new Response(null, { status: 404 }) : good());
  options.backoff = [1];
  await verifyPublic(manifest, options);
  assert.equal(calls.length, fullCount + 1);
  calls.length = 0;
  responses.set(url, () => { throw new Error('timeout'); });
  await assert.rejects(verifyPublic(manifest, options), /timeout/);
  assert.equal(calls.filter(call => call === url).length, 2);
});

test('verification covers promotion and rollback before notes or delivery and runs without credentials', () => {
  const workflow = parse(readFileSync(new URL('../.github/workflows/release-sync.yml', import.meta.url), 'utf8'));
  const steps = workflow.jobs.sync.steps;
  assert.doesNotMatch(JSON.stringify(steps), /verify-mirror\.ts/);
  const verify = steps.findIndex((step: { id?: string }) => step.id === 'verify');
  const upload = steps.findIndex((step: { id?: string }) => step.id === 'upload');
  assert.ok(upload >= 0 && verify > upload);
  assert.equal(steps[upload].env.APPLE_TEAM_ID, '${{ secrets.APPLE_TEAM_ID }}');
  assert.deepEqual(steps.filter((step: { env?: object }) => step.env && 'OPENTV_MIRROR_URL' in step.env)
    .map((step: { run: string }) => step.run), ['node scripts/release/sync.ts notify']);
  assert.equal(steps[verify].run, 'node scripts/release/verify-public.ts');
  assert.equal(steps[verify].if, "env.DRY_RUN == 'false' && steps.upload.outputs.synced == 'true'");
  assert.deepEqual(steps[verify].env, {
    POINTERS_UPDATED: '${{ steps.upload.outputs.pointers_updated }}', FULL: '${{ steps.upload.outputs.full }}',
  });
  for (const action of ['notes', 'notify']) {
    const index = steps.findIndex((step: { run?: string }) => step.run?.endsWith('sync.ts ' + action));
    assert.ok(index > verify);
    assert.match(steps[index].if, /steps.verify.outcome == 'success'/);
    if (action === 'notify') assert.match(steps[index].if, /inputs.rollback_to != ''.*steps.upload.outputs.pointers_updated == 'true'/);
    else {
      assert.equal(steps[index].if, "env.DRY_RUN == 'false' && env.ROLLBACK_TO == '' && steps.upload.outputs.synced == 'true' && steps.verify.outcome == 'success'");
      assert.equal(steps[index].env.VERIFIED, '${{ steps.verify.outcome }}');
    }
  }
});

test('renamed 0.1.4 verifies both aliases, both ZIP names, compat NSIS ranges and blockmaps even at 10%', async () => {
  const version = '0.1.4';
  const aliases = new Set(['OpenTV', 'OpenDesign-TV', ...aliasPrefixes]);
  const root = 'https://releases.example.org/opentv/desktop/stable/';
  const downloads = ['mac-x64.dmg', 'mac-arm64.dmg', 'win-x64-setup.exe', 'linux-x86_64.AppImage'];
  const payloads = ['mac-x64.zip', 'mac-arm64.zip', downloads[2]];
  const assets = [...downloads, ...payloads.slice(0, 2), ...payloads.map(name => name + '.blockmap')];
  const manifest = plan({
    tag_name: 'v' + version, draft: false, prerelease: false, published_at: '2026-12-01T00:00:00Z',
    assets: [...assets.map(name => 'OpenTV-0.1.4-' + name), sums, 'latest-mac.yml', 'latest.yml']
      .map(name => ({ name, size: 107, digest: 'sha256:' + digest })),
  }, 'https://releases.example.org');
  for (const full of [false, true]) {
    const responses = new Map<string, () => Response>();
    const calls: string[] = [];
    const readFeed = (name: string) => {
      const files = (name === 'latest.yml' ? payloads.slice(2) : payloads.slice(0, 2))
        .map(suffix => ({ url: '0.1.4/OpenDesign-TV-0.1.4-' + suffix }));
      return stringify({ version, files, path: files[0].url, stagingPercentage: full ? undefined : 10 });
    };
    for (const name of ['latest.yml', 'latest-mac.yml']) {
      responses.set(root + name, () => new Response(readFeed(name), { headers: { 'Cache-Control': 'no-cache' } }));
    }
    if (full) {
      for (const suffix of downloads) {
        for (const prefix of aliases) {
          responses.set(root + 'latest/' + prefix + '-' + suffix, () => new Response(null, {
            headers: { 'Content-Disposition': `attachment; filename="OpenTV-0.1.4-${suffix}"`, 'Content-Length': '107' },
          }));
        }
      }
    }
    const range = () => new Response('x', { status: 206, headers: { 'Content-Range': 'bytes 0-0/107' } });
    const compat = root + '0.1.4/OpenDesign-TV-0.1.4-';
    for (const suffix of payloads) {
      if (suffix.endsWith('.zip')) responses.set(root + '0.1.4/OpenTV-0.1.4-' + suffix, range);
      responses.set(compat + suffix, range);
      responses.set(compat + suffix + '.blockmap', () => new Response(null, { headers: { 'Content-Length': '107' } }));
    }
    const request: typeof fetch = async (input, init) => {
      const url = String(input);
      calls.push(url);
      if (url.includes('/latest/') || url.endsWith('.blockmap')) assert.equal(init?.method, 'HEAD');
      else if (!url.endsWith('.yml')) assert.equal(new Headers(init?.headers).get('Range'), 'bytes=0-0');
      return responses.get(url)!();
    };
    const options = { pointersUpdated: true, full, request, readFeed, backoff: [] };
    assert.equal(await verifyPublic(manifest, options), full ? 10 + 4 * aliases.size : 10);
    assert.deepEqual(calls.sort(), [...responses.keys()].sort());
    responses.set(compat + payloads[2], () => new Response('ignored range'));
    responses.set(compat + payloads[0] + '.blockmap', () => new Response(null, { status: 404 }));
    responses.set(compat + payloads[1] + '.blockmap', () => new Response(null, { headers: { 'Content-Length': '106' } }));
    await assert.rejects(verifyPublic(manifest, options), error =>
      error instanceof Error && ['HTTP 200', 'HTTP 404', 'expected 107 bytes'].every(text => error.message.includes(text)));
  }
});
