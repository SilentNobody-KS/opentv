import { compareVersions } from '../../shared/desktop-version.ts';
import type { Release } from './github.ts';
import { platforms, releaseArtifactPrefix, sums, type Manifest } from './manifest.ts';

export const marker = '<!-- opentv-upgrade ';

export function installerOnlyRelease({ channel, version }: Pick<Manifest, 'channel' | 'version'>) {
  return channel === 'stable' && compareVersions(version, '0.1.4') >= 0;
}

export function installerNames(manifest: Manifest) {
  const prefix = releaseArtifactPrefix(manifest.files) + '-' + manifest.version;
  return new Set(platforms.filter(p => !p.optional).map(p => prefix + p.suffix));
}

// Promotions also authenticate this record against the tag workflow. Repairs
// and rollbacks can use the immutable R2 checksum list after artifacts expire.
export function checkPublishedAssets(manifest: Manifest, release: Release) {
  if (!installerOnlyRelease(manifest)) return;
  const names = new Set(release.assets.map(asset => asset.name));
  if (release.tag_name !== manifest.tag || release.draft || release.prerelease ||
      names.size !== release.assets.length || [...installerNames(manifest)].some(name => !names.has(name)) ||
      release.assets.some(asset => !manifest.files.some(file => file.name === asset.name &&
        asset.size === file.size && asset.digest === 'sha256:' + file.sha256))) {
    throw new Error('Published GitHub assets no longer match the verified release manifest');
  }
  const parts = release.body?.split(marker);
  const match = parts?.length === 2 &&
    /^candidate=([1-9]\d*) attempt=([1-9]\d*) baseline=([1-9]\d*) sha=([a-f0-9]{40}) sums=([a-f0-9]{64}) draft=([1-9]\d*) -->/.exec(parts[1]);
  if (!match || manifest.files.find(file => file.name === sums)?.sha256 !== match[5]) {
    throw new Error('Missing or mismatched stable upgrade evidence in release notes');
  }
  return match;
}
