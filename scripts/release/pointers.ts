import { BRAND } from '../../shared/brand.ts';
import { createHash } from 'node:crypto';
import { createReadStream, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import { channelObjects, compareVersions, compatPayloadPairs, partial, setFloor, type Rollout } from './channel.ts';
import { plan, readChecksums, sha256, sums, versionOf, type Manifest } from './manifest.ts';
import { installerOnlyRelease } from './published-assets.ts';
import { downloadPublic, writePointers, type Store } from './r2.ts';

type Options = {
  channel: string;
  tag?: string;
  rollbackTo?: string;
  rollbackTag?: (version: string) => string;
  feedsOnly: boolean;
  percentage?: Rollout;
  fromVersion?: string;
  minVersion?: string;
  preflight?: (manifest: Manifest, promoting: boolean, sameVersion: boolean) => void;
  origin?: string;
  brandPrefix?: string;
};

export async function updatePointers(dir: string, options: Options, store?: Store) {
  const { channel, tag, rollbackTo, feedsOnly, percentage, origin = BRAND.internal.updateFeedOrigin } = options;
  if (channel !== 'stable' && channel !== 'test') throw new Error('Invalid pointer channel');
  if (feedsOnly ? !tag || rollbackTo : !rollbackTo || tag || percentage !== undefined) {
    throw new Error('Use feeds_only with tag, or rollback_to alone');
  }
  const version = versionOf((feedsOnly ? tag : rollbackTo)!);
  const root = `${BRAND.internal.updateFeedPrefix}/${channel}`;
  const files = join(dir, 'files');
  mkdirSync(files, { recursive: true });

  // A preview uses public reads only. The publish job reads directly from R2
  // and requires the ETag of the channel manifest before changing pointers.
  async function download(key: string, path: string) {
    if (store) {
      const etag = store.get(key, path);
      if (!etag) throw new Error(`Missing R2 object: ${key}`);
      return etag;
    }
    await downloadPublic(new URL('/' + key, origin), path);
  }

  const currentPath = join(dir, 'current.json');
  const etag = await download(root + '/latest.json', currentPath);
  const current: Manifest = JSON.parse(readFileSync(currentPath, 'utf8'));
  if (current.channel !== channel || typeof current.version !== 'string') throw new Error('Invalid channel manifest');
  const prefix = `${root}/${version}/`;
  const feedNames = ['latest-mac.yml', 'latest.yml'];
  const verifyArchive = installerOnlyRelease({ channel, version });
  const promoting = feedsOnly && compareVersions(version, current.version) > 0;
  if (current.revokedVersions?.includes(version)) throw new Error('Cannot promote a revoked version');
  if (!feedsOnly && options.fromVersion !== current.version) throw new Error('from_version must match latest.json');
  if (options.minVersion && (!feedsOnly || partial(percentage))) throw new Error('Set min_version only at full rollout');
  let previous = current.version;
  let manifest = current;
  if (feedsOnly) {
    if (promoting) {
      const staged = join(dir, 'rollout.json');
      await download(root + '/rollout.json', staged);
      manifest = JSON.parse(readFileSync(staged, 'utf8'));
      if (manifest.channel !== channel || manifest.version !== version || manifest.tag !== tag) throw new Error('Rollout candidate mismatch');
      if (current.revokedVersions) manifest.revokedVersions = current.revokedVersions;
      manifest.minVersion = current.minVersion;
    } else if (current.version !== version || current.tag !== tag) {
      throw new Error('Expected current R2 version or active rollout');
    }
    setFloor(manifest, options.minVersion);
  } else if (compareVersions(version, current.version) > 0) {
    throw new Error('Rollback cannot promote a newer version');
  }

  const sumsPath = join(files, sums);
  await download(prefix + sums, sumsPath);
  const checksum = await sha256(sumsPath);
  if (feedsOnly && checksum !== manifest.files.find(file => file.name === sums)?.sha256) {
    throw new Error('Current manifest does not match SHA256SUMS.txt');
  }
  const digests = readChecksums(files);
  if (feedsOnly && !verifyArchive) {
    for (const name of feedNames) {
      const path = join(files, name);
      await download(prefix + name, path);
      if (await sha256(path) !== digests.get(name) || digests.get(name) !== manifest.files.find(file => file.name === name)?.sha256) {
        throw new Error(`Current manifest does not match ${name}`);
      }
    }
    if (store && !partial(percentage)) {
      for (const file of manifest.files) await store.check(file.url, file.size);
    }
  } else {
    if (!feedNames.every(name => digests.has(name))) throw new Error('Expected both updater feeds in the archive');
    const assets = [{ name: sums, size: statSync(sumsPath).size, digest: 'sha256:' + checksum }];
    for (const [name, digest] of digests) {
      const path = join(files, name);
      await download(prefix + name, path);
      if (await sha256(path) !== digest) throw new Error(`${feedsOnly ? 'Rollout' : 'Rollback'} checksum mismatch: ${name}`);
      assets.push({ name, size: statSync(path).size, digest: 'sha256:' + digest });
    }
    if (feedsOnly) {
      // Neither rollout.json nor latest.json can substitute a different file,
      // digest or source URL for a checksummed object in the version directory.
      const archive = plan({ tag_name: tag!, prerelease: false, draft: false, assets, published_at: manifest.publishedAt }, origin);
      if (archive.files.length !== manifest.files.length || !archive.files.every(file => manifest.files.some(item =>
        item.name === file.name && item.sha256 === file.sha256 && item.size === file.size &&
        item.platform === file.platform && item.url === file.url))) {
        throw new Error('Current manifest does not match the versioned archive');
      }
    } else {
      // Historical directories have no latest.json snapshot. Use the builder's
      // release date when the original channel manifest is no longer current.
      const mac = parse(readFileSync(join(files, 'latest-mac.yml'), 'utf8'), { maxAliasCount: 0 });
      manifest = plan({
        tag_name: options.rollbackTag?.(version) ?? (current.version === version ? current.tag : 'v' + version),
        prerelease: channel === 'test', draft: false, assets,
        published_at: current.version === version ? current.publishedAt : mac.releaseDate,
      }, origin);
      if (manifest.channel !== channel || manifest.version !== version) throw new Error('Rollback channel or version mismatch');
      if (current.minVersion && compareVersions(current.minVersion, version) <= 0) setFloor(manifest, current.minVersion);
      const revoked = new Set(current.revokedVersions);
      if (current.version !== version) revoked.add(current.version);
      const key = root + '/rollout.json';
      const path = join(dir, 'rollout.json');
      const found = store ? store.get(key, path) : await downloadPublic(new URL('/' + key, origin), path, true) !== false;
      if (found) {
        const staged = JSON.parse(readFileSync(path, 'utf8'));
        if (staged.active !== false && staged.channel !== channel) throw new Error('Rollout channel mismatch');
        if (staged.active !== false && compareVersions(staged.version, current.version) > 0 && !revoked.has(staged.version)) {
          revoked.add(staged.version);
          previous = staged.version;
        }
      }
      manifest.revokedVersions = [...revoked];
    }
    for (const file of manifest.files) {
      if (file.name.endsWith('.dmg') || file.name.endsWith('.exe')) {
        const payload = file.name.replace(/\.dmg$/, '.zip');
        if (!digests.has(payload) || !digests.has(payload + '.blockmap')) throw new Error(`Incomplete updater payload: ${payload}`);
      }
      if (store) await store.check(file.url, file.size);
    }
  }

  for (const pair of compatPayloadPairs(manifest, options.brandPrefix)) {
    if (store) await store.check(pair.compatUrl, pair.size);
    if (!feedsOnly || verifyArchive) {
      // Updater feeds point at these bytes. Check them against the canonical
      // checksum even when the public object has the expected length.
      const path = join(dir, 'rollback-copy');
      await download(pair.compatKey, path);
      if (await sha256(path) !== pair.sha256) throw new Error(`${feedsOnly ? 'Rollout' : 'Rollback'} checksum mismatch: ${pair.compatKey}`);
    }
  }
  const objects = channelObjects(manifest, files, percentage, options.brandPrefix);
  if (objects.feeds.length !== 2) throw new Error('Expected both updater feeds');
  for (const feed of objects.feeds) {
    const yaml = parse(readFileSync(join(files, feed.name), 'utf8'), { maxAliasCount: 0 });
    if (yaml.version !== version) throw new Error(`Version mismatch in ${feed.name}`);
    if (feedsOnly && !verifyArchive) continue;
    const payloads = manifest.files.filter(file => feed.name === 'latest.yml'
      ? file.platform === 'win-x64' : file.name.endsWith('.zip'));
    for (const payload of payloads) {
      const entry = yaml.files.find((item: { url: string }) => item.url === payload.name);
      const hash = createHash('sha512');
      for await (const chunk of createReadStream(join(files, payload.name))) hash.update(chunk);
      if (entry?.size !== payload.size || entry.sha512 !== hash.digest('base64')) {
        throw new Error(`Updater payload mismatch: ${payload.name}`);
      }
    }
    if (!payloads.some(file => file.name === yaml.path) ||
        yaml.files.find((item: { url: string }) => item.url === yaml.path)?.sha512 !== yaml.sha512) {
      throw new Error(`Invalid primary payload in ${feed.name}`);
    }
  }
  // A prior attempt may have committed latest.json and then failed mid-copy.
  // Replaying a full promotion must repair every alias before moving GitHub.
  const promote = !partial(percentage);
  options.preflight?.(manifest, promoting, version === current.version);
  writeFileSync(join(dir, 'latest.json'), JSON.stringify(manifest, null, 2) + '\n');
  if (store) writePointers(manifest, objects, dir, store, etag, !feedsOnly ? 'rollback' : promote ? 'publish' : 'feeds');
  return { manifest, objects, previous };
}
