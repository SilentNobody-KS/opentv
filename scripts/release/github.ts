import { execFileSync } from 'node:child_process';
import { statSync } from 'node:fs';
import { join } from 'node:path';
import { resolveGitHubRepository } from '../../shared/brand.ts';
import { channelOf, inspectRelease, plan, readChecksums, sha256, sums, verify, type Manifest } from './manifest.ts';
import { checkPublishedAssets, installerNames, installerOnlyRelease } from './published-assets.ts';
import { downloadPublic } from './r2.ts';

// Actions sets GITHUB_REPOSITORY to the current name, so a repository rename cannot strand API calls.
export const repo = resolveGitHubRepository(process.env);

type Published = Parameters<typeof plan>[0];
export type Release = Omit<Published, 'assets'> & {
  id: number;
  immutable: boolean;
  body: string | null;
  assets: (Published['assets'][number] & { id: number })[];
};

// After cleanup the complete updater archive lives in the versioned R2 directory.
export async function completeRelease(release: Release, files: string, origin?: string, download = downloadPublic) {
  const github = inspectRelease(release, origin);
  const assets: Published['assets'] = [...release.assets];
  const names = new Set(assets.map(asset => asset.name));
  async function recover(name: string, digest?: string) {
    const path = join(files, name);
    await download(new URL(name, github.files[0].url), path);
    assets.push({ name, size: statSync(path).size, digest: 'sha256:' + (digest ?? await sha256(path)) });
  }

  if (!names.has(sums)) await recover(sums);
  else if ('sha256:' + await sha256(join(files, sums)) !== assets.find(asset => asset.name === sums)!.digest) {
    throw new Error('GitHub asset mismatch: SHA256SUMS.txt');
  }
  for (const [name, digest] of readChecksums(files)) {
    if (!names.has(name)) await recover(name, digest);
  }
  const manifest = plan({ ...release, assets }, origin);
  checkPublishedAssets(manifest, release);
  if (!installerOnlyRelease(manifest) && manifest.files.some(file => file.platform && !names.has(file.name))) {
    throw new Error('Missing installer on GitHub');
  }
  await verify(manifest, files);
  return manifest;
}

export function installerNotes(body: string | null, manifest: Manifest, retained?: ReadonlySet<string>) {
  const checksums = manifest.files.filter(f => f.platform && (!retained || retained.has(f.name)))
    .sort((a, b) => a.name.localeCompare(b.name))
    .map(f => f.sha256 + '  ' + f.name).join('\n');
  // Also update the hand-written checksum blocks in older bilingual notes.
  const section = /^(#{1,6} SHA-256)[ \t]*\n+```(?:text)?\n(?:[a-f0-9]{64} [ *][\w.-]+\n)+```[ \t]*$/gim;
  const notes = (body ?? '').replaceAll('\r\n', '\n');
  const block = '```text\n' + checksums + '\n```';
  if (notes.match(section)) return notes.replace(section, (_, heading) => heading + '\n\n' + block);
  return [notes.trimEnd(), '## SHA-256\n\n' + block].filter(Boolean).join('\n\n');
}

function api(path: string, method = 'GET', body?: string) {
  const args = ['api', `repos/${repo}/releases/` + path, '-X', method];
  if (body !== undefined) args.push('--input', '-');
  return execFileSync('gh', args, { encoding: 'utf8', input: body });
}

export function updateNotes(before: Release, manifest: Manifest, request = api) {
  const path = String(before.id);
  const current: Release = JSON.parse(request(path));
  if (current.id !== before.id || current.draft || current.tag_name !== manifest.tag ||
      channelOf(current) !== manifest.channel || current.assets.length !== before.assets.length ||
      current.assets.some(a => !before.assets.some(b => a.id === b.id && a.name === b.name &&
        a.digest === b.digest && a.size === b.size))) {
    throw new Error('Release changed after sync, refusing to edit notes');
  }
  const evidence = checkPublishedAssets(manifest, current);
  if (evidence && evidence[0] !== checkPublishedAssets(manifest, before)?.[0]) {
    throw new Error('Upgrade evidence changed after sync');
  }
  const keep = evidence && installerNames(manifest);
  const remove = keep ? current.assets.filter(asset => !keep.has(asset.name)) : [];
  if (remove.length && (current.assets.some(a => !Number.isSafeInteger(a.id) || a.id < 1) ||
      new Set(current.assets.map(a => a.id)).size !== current.assets.length)) {
    throw new Error('Cannot clean up invalid asset IDs');
  }
  const locked = before.immutable !== false || current.immutable !== false;
  // Locked assets can include optional installers. Keep their checksums in the notes too.
  const retained = locked ? new Set(current.assets.map(asset => asset.name)) : keep;
  const body = installerNotes(current.body, manifest, retained);
  if (body !== (current.body ?? '').replaceAll('\r\n', '\n')) {
    request(path, 'PATCH', JSON.stringify({ body }));
  }
  if (remove.length && locked) {
    console.warn('::warning::GitHub release assets are locked or mutability is unknown. Skipping cleanup.');
    return;
  }
  // Delete only the verified asset IDs. A partial failure leaves a valid subset for a retry.
  for (const asset of remove) request('assets/' + asset.id, 'DELETE');
}

// GitHub Latest is global. Test releases must never move it.
export function promotionTarget(tag: string, channel: string, staged: boolean, request = api) {
  const release: Release = JSON.parse(request('tags/' + tag));
  if (release.tag_name !== tag || release.draft || release.prerelease !== (channel === 'test')) {
    throw new Error('Expected a published release in the selected channel');
  }
  if (channel === 'stable' && staged && JSON.parse(request('latest')).id === release.id) {
    throw new Error('Cannot stage a release already served as GitHub Latest');
  }
  return release;
}

// R2 directories carry the version only. Do not guess a tag when both
// spellings exist, or when there is no published release to restore.
export function rollbackTag(version: string, releases: { tag_name: string; draft: boolean }[]) {
  const matching = releases.filter(r => !r.draft && (r.tag_name === version || r.tag_name === 'v' + version));
  if (matching.length !== 1) throw new Error('Expected one published rollback tag for ' + version);
  return matching[0].tag_name;
}

export function moveLatest(release: Release, request = api) {
  if (release.draft || release.prerelease) throw new Error('Expected a published stable release');
  request(String(release.id), 'PATCH', JSON.stringify({ make_latest: 'true' }));
  if (JSON.parse(request('latest')).id !== release.id) throw new Error('GitHub Latest verification failed');
}
