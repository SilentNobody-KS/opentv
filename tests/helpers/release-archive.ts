import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import type { Release } from '../../scripts/release/github.ts';
import { plan, sums } from '../../scripts/release/manifest.ts';
import type { Store } from '../../scripts/release/r2.ts';

export const installers = [
  'OpenDesign-TV-0.1.0-mac-arm64.dmg', 'OpenDesign-TV-0.1.0-mac-x64.dmg',
  'OpenDesign-TV-0.1.0-win-x64-setup.exe', 'OpenDesign-TV-0.1.0-linux-x86_64.AppImage',
];
export function fixture(names = installers, checksumCount = names.length, contents: Record<string, string> = {}) {
  const asset = (name: string, bytes: string) => ({
    name, size: bytes.length, digest: 'sha256:' + createHash('sha256').update(bytes).digest('hex'),
  });
  const assets = names.map(name => asset(name, contents[name] ?? name));
  const checksums = assets.slice(0, checksumCount).map(f => f.digest.slice(7) + '  ' + f.name).join('\n');
  const release = {
    tag_name: 'v0.1.0-test.1', draft: false, prerelease: true, published_at: '2026-12-16T01:48:02Z',
    assets: [...assets, asset(sums, checksums)],
  };
  return { release, checksums };
}

export function temp(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'opentv-sync-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

export function existingChannel(product = 'OpenDesign-TV', channel = 'stable', version = '0.1.0', linux = false, sboms = false) {
  const root = 'opentv/desktop/' + channel + '/';
  const prefix = root + version + '/';
  const arm = product + '-' + version + '-mac-arm64.zip';
  const intel = product + '-' + version + '-mac-x64.zip';
  const downloads = installers.slice(0, linux ? 4 : 3).map(name => name.replace('OpenDesign-TV-0.1.0', product + '-' + version));
  const win = downloads[2];
  const binaries = [...downloads, arm, intel, ...[arm, intel, win].map(name => name + '.blockmap')];
  const hash = (name: string) => createHash('sha512').update(name).digest('base64');
  const feed = (...names: string[]) => `version: ${version}
files:
${names.map(name => `- url: ${name}\n  size: ${name.length}\n  sha512: ${hash(name)}`).join('\n')}
path: ${names[0]}
sha512: ${hash(names[0])}
releaseDate: '2026-12-16T09:15:10.697Z'
`;
  const contents = {
    ...Object.fromEntries(binaries.map(name => [name, name])),
    ...sboms && Object.fromEntries(
      ['mac-arm64', 'mac-x64', 'win-x64'].map(id => [product + '-' + version + '-' + id + '.cdx.json', '{}'])),
    'latest-mac.yml': feed(arm, intel), 'latest.yml': feed(win),
  };
  const names = Object.keys(contents);
  const { release, checksums } = fixture(names, names.length, contents);
  const manifest = plan({ ...release, tag_name: 'v' + version, prerelease: channel === 'test' });
  const objects = new Map(Object.entries({ ...contents, [sums]: checksums }).map(([name, body]) => [prefix + name, body]));
  objects.set(root + 'latest.json', JSON.stringify(manifest));
  const events: string[] = [];
  const store: Store = {
    get(key, path) {
      events.push('get ' + key);
      if (!objects.has(key)) return;
      writeFileSync(path, objects.get(key)!);
      return key + '-etag';
    },
    put(key, path, etag, headers) {
      assert.equal(etag, objects.has(key) ? key + '-etag' : undefined);
      if (!key.startsWith(prefix)) assert.equal(headers?.cacheControl, 'no-cache');
      events.push('put ' + key);
      objects.set(key, readFileSync(path, 'utf8'));
    },
    async check(url, size) {
      const key = new URL(url).pathname.slice(1);
      events.push('check ' + key);
      assert.equal(objects.get(key)?.length, size, 'Public size check failed for ' + key);
    },
    copy(source, key, headers) {
      if (key.startsWith(prefix)) {
        assert.deepEqual(headers, { contentType: 'application/octet-stream', contentDisposition: 'attachment' });
      } else {
        assert.equal(headers.contentDisposition, 'attachment; filename="' + source.slice(prefix.length) + '"');
      }
      events.push('copy ' + key);
      assert.ok(source.startsWith(prefix));
      objects.set(key, objects.get(source)!);
    },
  };
  return { root, prefix, objects, events, manifest, store };
}

export function githubRelease(manifest: ReturnType<typeof plan>): Release {
  return {
    id: 42, tag_name: manifest.tag, prerelease: manifest.channel === 'test', published_at: manifest.publishedAt,
    draft: false, immutable: false, body: 'Release notes',
    assets: manifest.files.map(({ name, sha256, size }, i) => ({ id: i + 1, name, size, digest: 'sha256:' + sha256 })),
  };
}
