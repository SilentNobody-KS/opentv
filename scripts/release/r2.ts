import { BRAND } from '../../shared/brand.ts';
import { spawnSync } from 'node:child_process';
import { createWriteStream, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { channelObjects, compareVersions, compatPayloadPairs, partial, setFloor, type Rollout } from './channel.ts';
import { liveRollout, loadStartRollout } from './default-rollout.ts';
import { artifactPrefixes, sha256, sums, versionOf, type Manifest } from './manifest.ts';
import { installerOnlyRelease } from './published-assets.ts';
import { retryPublic } from './verify-public.ts';

const testInstallScriptPath = fileURLToPath(new URL('./install-test-mac.sh', import.meta.url));

export function renderTestInstaller(teamId: string | undefined) {
  if (!teamId || !/^[A-Z0-9]{10}$/.test(teamId)) throw new Error('Missing or invalid APPLE_TEAM_ID');
  return readFileSync(testInstallScriptPath, 'utf8')
    .replace('__APPLE_TEAM_ID__', teamId)
    .replaceAll('__ARTIFACT_PREFIXES__', artifactPrefixes().join('|'))
    .replaceAll('__DISPLAY_NAME__', BRAND.displayName);
}

type Headers = { contentType: string; cacheControl?: string; contentDisposition?: string };

export interface Store {
  get(key: string, path: string): string | undefined;
  put(key: string, path: string, etag?: string, headers?: Headers): void;
  copy(source: string, key: string, headers: Headers): void;
  check(url: string, size: number): Promise<void>;
}

export async function downloadPublic(url: URL, path: string, optional = false): Promise<void | false> {
  const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(180_000) });
  if (optional && response.status === 404) return false;
  if (!response.ok || !response.body) throw new Error(`Cannot read ${url.pathname} (HTTP ${response.status})`);
  await pipeline(response.body, createWriteStream(path));
}

export function r2Store(bucket: string, endpoint: string): Store {
  function aws(operation: string, key: string, ...args: string[]) {
    const result = spawnSync('aws', [
      's3api', operation, '--bucket', bucket, '--key', key, '--endpoint-url', endpoint,
      '--region', 'auto', '--output', 'json', ...args,
    ], { encoding: 'utf8' });
    if (result.error) throw result.error;
    if (result.status === 0) return JSON.parse(result.stdout);
    if (operation === 'get-object' && /\(NoSuchKey\)/.test(result.stderr)) return;
    throw new Error(`R2 ${operation} failed for ${key} (${result.stderr.match(/\(\w+\)/)?.[0] ?? result.status})`);
  }
  function metadata(headers: Headers) {
    const args = ['--content-type', headers.contentType];
    if (headers.cacheControl) args.push('--cache-control', headers.cacheControl);
    if (headers.contentDisposition) args.push('--content-disposition', headers.contentDisposition);
    return args;
  }
  return {
    get(key, path) {
      const result = aws('get-object', key, path);
      if (result && !result.ETag) throw new Error(`Missing ETag for ${key}`);
      return result?.ETag;
    },
    put(key, path, etag, headers = { contentType: 'application/octet-stream', contentDisposition: 'attachment' }) {
      aws('put-object', key, '--body', path, ...metadata(headers), ...(etag ? ['--if-match', etag] : ['--if-none-match', '*']));
    },
    copy(source, key, headers) {
      aws('copy-object', key, '--copy-source', `${bucket}/${source}`, '--metadata-directive', 'REPLACE', ...metadata(headers));
    },
    check(url, size) {
      return retryPublic(url, [2_000, 5_000], async () => {
        const response = await fetch(url, { method: 'HEAD', redirect: 'error', signal: AbortSignal.timeout(30_000) });
        if (response.status !== 200 || Number(response.headers.get('content-length')) !== size) {
          throw new Error(`Public size check failed (HTTP ${response.status})`);
        }
      });
    },
  };
}

export function latestKey(manifest: Manifest) {
  return `${BRAND.internal.updateFeedPrefix}/${manifest.channel}/latest.json`;
}

export function installScriptKey(manifest: Manifest) {
  return `${BRAND.internal.updateFeedPrefix}/${manifest.channel}/install.sh`;
}

// Public feeds can lag R2. In particular, staging writes rollout.json before
// either feed, so two old feeds do not prove that this is a first publication.
function confirmImplicitRollout(manifest: Manifest, dir: string, store: Store, planned?: Rollout) {
  const root = `${BRAND.internal.updateFeedPrefix}/${manifest.channel}/`;
  const path = join(dir, 'previous');
  const read = (name: string) => store.get(root + name, path) ? readFileSync(path, 'utf8') : undefined;
  const record = read('rollout.json');
  const staged = record === undefined ? { active: false } : JSON.parse(record);
  if (staged?.active !== false && (staged?.channel !== manifest.channel || versionOf(staged.tag) !== staged.version)) {
    throw new Error('Invalid R2 rollout.json. Verify the channel and pass staging_percentage explicitly.');
  }
  const active = staged.active !== false && staged.version === manifest.version;
  const origin = liveRollout(manifest.version, { mac: read('latest-mac.yml'), windows: read('latest.yml') });
  if (!active && !partial(planned) && (origin === null || !partial(origin))) return;
  if (active && staged.tag === manifest.tag && partial(planned) && isDeepStrictEqual(planned, origin)) return;
  throw new Error(`Cannot confirm the active rollout for ${manifest.tag} against R2. ` +
    'Pass staging_percentage or both mac_percentage and windows_percentage explicitly.');
}

export async function publish(manifest: Manifest, dir: string, store: Store, latestRelease = true, requested?: Rollout,
  minVersion?: string, verifyEvidence?: (promoting: boolean) => void, pendingPromotion?: () => boolean, brandPrefix?: string) {
  const implicit = latestRelease && manifest.channel === 'stable' && requested === undefined;
  const percentage = implicit ? loadStartRollout(dir) : requested;
  // Check the pin before writing even the first versioned object.
  const installer = latestRelease && manifest.channel === 'test' ? renderTestInstaller(process.env.APPLE_TEAM_ID) : undefined;
  const previous = join(dir, 'previous');
  async function verifyUpload(key: string, digest: string) {
    if (installerOnlyRelease(manifest) && (!store.get(key, previous) || await sha256(previous) !== digest)) {
      throw new Error('R2 readback checksum mismatch: ' + key);
    }
  }
  const key = latestKey(manifest);
  const etag = latestRelease ? store.get(key, previous) : undefined;
  let currentVersion: string | undefined;
  if (etag) {
    const current = JSON.parse(readFileSync(previous, 'utf8'));
    if (typeof current.version !== 'string' || current.channel !== manifest.channel ||
        !Number.isFinite(Date.parse(current.publishedAt))) throw new Error('Invalid existing latest.json');
    currentVersion = current.version;
    if (latestRelease && current.revokedVersions?.includes(manifest.version)) throw new Error('Cannot republish a revoked version');
    if (current.revokedVersions) manifest.revokedVersions = current.revokedVersions;
    if (current.minVersion && compareVersions(current.version, manifest.version) <= 0) setFloor(manifest, current.minVersion);
    // An alias can change latest.json even when all versioned files are byte-identical.
    if (currentVersion === manifest.version && current.tag !== manifest.tag) {
      throw new Error(`Refusing to overwrite ${key} with another tag for ${currentVersion}`);
    }
  }
  const newerVersion = currentVersion !== undefined && compareVersions(currentVersion, manifest.version) > 0;
  if (minVersion && partial(percentage)) throw new Error('Set min_version only at full rollout');
  setFloor(manifest, minVersion);
  // Versioned files cannot be overwritten. Reject invalid candidates before
  // their first write and recheck Latest after the potentially long upload.
  const promoting = latestRelease && !newerVersion && (currentVersion !== manifest.version || !!pendingPromotion?.());
  if (promoting) verifyEvidence?.(true);
  let checkBackfill = !promoting && manifest.channel === 'stable' && !!verifyEvidence;
  for (const file of manifest.files) {
    const fileKey = new URL(file.url).pathname.slice(1);
    const fileEtag = store.get(fileKey, previous);
    // Multipart ETags guard against concurrent writes but do not identify the bytes.
    if (!fileEtag || await sha256(previous) !== file.sha256) {
      if (fileEtag) throw new Error(`Refusing to overwrite ${fileKey}`);
      if (checkBackfill) {
        // A previously published immutable checksum list anchors a repair even
        // after the Actions record expires. An empty directory has no such pin.
        const pin = manifest.files.find(item => item.name === sums);
        if (!pin || !store.get(new URL(pin.url).pathname.slice(1), previous)) verifyEvidence?.(false);
        else if (await sha256(previous) !== pin.sha256) throw new Error('Refusing to overwrite ' + sums);
        checkBackfill = false;
      }
      store.put(fileKey, join(dir, 'files', file.name), fileEtag);
      await verifyUpload(fileKey, file.sha256);
    }
    await store.check(file.url, file.size);
  }
  // These are immutable versioned objects, even for backfills and feeds-only
  // rollouts. The release-sync concurrency group serializes all R2 writers.
  for (const { sourceKey, compatKey, compatUrl, size, sha256: digest } of compatPayloadPairs(manifest, brandPrefix)) {
    if (store.get(compatKey, previous)) {
      if (await sha256(previous) !== digest) throw new Error(`Refusing to overwrite ${compatKey}`);
    } else {
      store.copy(sourceKey, compatKey, { contentType: 'application/octet-stream', contentDisposition: 'attachment' });
      await verifyUpload(compatKey, digest);
    }
    await store.check(compatUrl, size);
  }
  if (!latestRelease) return { pointersUpdated: false, status: 'Kept newer GitHub release pointers' };
  if (newerVersion) return { pointersUpdated: false, status: 'Kept newer latest.json' };
  if (implicit) confirmImplicitRollout(manifest, dir, store, percentage);
  const objects = channelObjects(manifest, join(dir, 'files'), percentage, brandPrefix);
  if (promoting) verifyEvidence?.(true);
  if (partial(percentage)) {
    if (!etag) throw new Error('Staging requires an existing full release');
    const staged = BRAND.internal.updateFeedPrefix + '/' + manifest.channel + '/rollout.json';
    const path = join(dir, 'rollout.json');
    writeFileSync(path, JSON.stringify(manifest));
    store.put(staged, path, store.get(staged, previous), { contentType: 'application/json', cacheControl: 'no-cache' });
    writePointers(manifest, objects, dir, store, etag, 'feeds');
    return { pointersUpdated: true, status: 'Staged updater feeds only' };
  }
  writePointers(manifest, objects, dir, store, etag, 'publish', installer);
  return {
    pointersUpdated: true,
    status: `Updated ${key}, ${objects.copies.length} downloads and ${objects.feeds.length} updater feeds`,
  };
}

export function writePointers(manifest: Manifest, { copies, feeds }: ReturnType<typeof channelObjects>,
  dir: string, store: Store, etag: string | undefined, mode: 'publish' | 'rollback' | 'feeds', installer?: string) {
  // Full promotion through feeds_only also publishes the test installer.
  if (mode === 'publish' && manifest.channel === 'test') installer ??= renderTestInstaller(process.env.APPLE_TEAM_ID);
  const previous = join(dir, 'previous');
  // Claim the version conditionally before changing any aliases. A partial
  // failure can be repaired by replaying this tag, never by an older tag.
  if (mode !== 'feeds') {
    writeFileSync(join(dir, 'latest.json'), JSON.stringify(manifest, null, 2) + '\n');
    store.put(latestKey(manifest), join(dir, 'latest.json'), etag, { contentType: 'application/json', cacheControl: 'no-cache' });
  }
  if (installer && mode === 'publish' && manifest.channel === 'test') {
    const scriptKey = installScriptKey(manifest);
    const scriptEtag = store.get(scriptKey, previous);
    const path = join(dir, 'install.sh');
    writeFileSync(path, installer);
    store.put(scriptKey, path, scriptEtag, {
      contentType: 'text/x-shellscript; charset=utf-8', cacheControl: 'no-cache',
    });
  }
  if (mode !== 'feeds') {
    for (const copy of copies) store.copy(copy.source, copy.key, copy.headers);
  }
  for (const feed of feeds) {
    const path = join(dir, feed.name);
    writeFileSync(path, feed.body);
    store.put(feed.key, path, store.get(feed.key, previous), feed.headers);
  }
  // Retire the candidate only once both public feeds have been restored.
  if (mode !== 'feeds') {
    const key = `${BRAND.internal.updateFeedPrefix}/${manifest.channel}/rollout.json`;
    const rolloutEtag = store.get(key, previous);
    if (rolloutEtag) {
      const path = join(dir, 'rollout.json');
      writeFileSync(path, JSON.stringify({ active: false }));
      store.put(key, path, rolloutEtag, { contentType: 'application/json', cacheControl: 'no-cache' });
    }
  }
}
