import { BRAND } from '../../shared/brand.ts';
import { versionOf } from '../../shared/desktop-version.ts';
import { createHash } from 'node:crypto';
import { createReadStream, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

export const platforms = [
  { id: 'mac-arm64', suffix: '-mac-arm64.dmg', label: 'macOS Apple 芯片' },
  { id: 'mac-x64', suffix: '-mac-x64.dmg', label: 'macOS Intel' },
  { id: 'win-x64', suffix: '-win-x64-setup.exe', label: 'Windows 安装版' },
  { id: 'linux-x64', suffix: '-linux-x86_64.AppImage', label: 'Linux AppImage', optional: true },
];

type Release = {
  tag_name: string;
  draft: boolean;
  prerelease: boolean;
  published_at: string;
  assets: { name: string; size: number; digest: string }[];
};

export const sums = 'SHA256SUMS.txt';

export { releaseTag, versionOf } from '../../shared/desktop-version.ts';

export function channelOf(release: Pick<Release, 'tag_name' | 'prerelease'>) {
  return release.prerelease || release.tag_name.includes('-') ? 'test' : 'stable';
}

export function artifactPrefixes() {
  const prefixes = [...new Set([BRAND.artifactPrefix, ...BRAND.legacy.artifactPrefixes])];
  // Also inserted as literal alternatives in the upgrade and macOS installer regexes.
  if (!prefixes.every(prefix => /^[A-Za-z0-9-]+$/.test(prefix))) throw new Error('Invalid artifact prefix');
  return prefixes;
}

export function releaseArtifactPrefix(assets: { name: string }[]) {
  // Rollback reconstructs the original manifest from the published checksums.
  // Keep one naming scheme per release, including the original 0.1.0 builds.
  // A new name such as OpenTV-Studio can start with an older name.
  const known = artifactPrefixes().sort((a, b) => b.length - a.length);
  const names = new Set<string>();
  for (const asset of assets) {
    const prefix = known.find(name => asset.name.startsWith(name + '-'));
    if (prefix) names.add(prefix);
  }
  if (names.size !== 1) throw new Error('Expected a single known artifact prefix per release');
  return [...names][0];
}

export function needsCompatCopies(prefix: string, version: string, compatPrefix = BRAND.internal.updateFeedCompatArtifactPrefix) {
  // The original OpenTV builds predate the legacy feed contract.
  return !!compatPrefix && prefix !== compatPrefix && !/^0\.1\.0(?:-|$)/.test(version);
}

export function inspectRelease(release: Release, origin = BRAND.internal.updateFeedOrigin) {
  const version = versionOf(release.tag_name);
  if (release.draft || !Number.isFinite(Date.parse(release.published_at))) throw new Error('Unpublished release');
  const base = new URL(origin);
  if (base.protocol !== 'https:' || base.origin !== origin.replace(/\/$/, '')) throw new Error('Invalid public origin');
  const channel = channelOf(release);
  const prefix = `${BRAND.internal.updateFeedPrefix}/${channel}`;
  const artifactPrefix = releaseArtifactPrefix(release.assets);
  // Renamed assets must match the version used to derive compatibility keys.
  // Early 0.1.0 test archives omitted the prerelease suffix.
  const assetPrefix = needsCompatCopies(artifactPrefix, version) ? `${artifactPrefix}-${version}-` : artifactPrefix + '-';
  const files = release.assets.map(({ name, size, digest }) => {
    if (!/^[\w.-]+$/.test(name) || !Number.isSafeInteger(size) || size <= 0 || !/^sha256:[a-f0-9]{64}$/.test(digest)) {
      throw new Error('Invalid release asset or missing GitHub SHA-256 digest');
    }
    const platform = platforms.find(p => name.startsWith(assetPrefix) && name.endsWith(p.suffix))?.id;
    // Signed Mac ZIPs are updater inputs, separate from the DMG download buttons.
    const updater = /^latest.*\.yml$/.test(name) ||
      (name.startsWith(assetPrefix) && /(?:\.blockmap|-mac-(arm64|x64)\.zip)$/.test(name));
    const sbom = platforms.some(p => name === `${artifactPrefix}-${version}-${p.id}.cdx.json`);
    if (!platform && name !== sums && !updater && !sbom && name !== 'resolver-sources.tar') {
      throw new Error(`Unexpected release asset: ${name}`);
    }
    return { platform, name, size, sha256: digest.slice(7), url: `${base.origin}/${prefix}/${version}/${name}` };
  });
  if (new Set(files.map(f => f.name)).size !== files.length) throw new Error('Duplicate asset');
  for (const { id, optional } of platforms) {
    const count = files.filter(f => f.platform === id).length;
    if ((optional || (channel === 'test' && id === 'mac-x64')) && count === 0) continue;
    if (count !== 1) throw new Error(`Expected one installer for ${id}`);
  }
  return { tag: release.tag_name, version, channel, publishedAt: release.published_at, files };
}

export function plan(release: Release, origin?: string) {
  const manifest = inspectRelease(release, origin);
  if (!manifest.files.some(f => f.name === sums)) throw new Error('Missing SHA256SUMS.txt');
  return manifest;
}

export type Manifest = ReturnType<typeof plan> & { minVersion?: string; revokedVersions?: string[] };

export async function sha256(path: string) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

export function readChecksums(dir: string) {
  const digests = new Map<string, string>();
  for (const line of readFileSync(join(dir, sums), 'utf8').trimEnd().split(/\r?\n/)) {
    const match = /^([a-fA-F0-9]{64}) [ *]([\w.-]+)$/.exec(line);
    if (!match || ['.', '..', sums].includes(match[2]) || digests.has(match[2])) {
      throw new Error('Invalid or inconsistent SHA256SUMS.txt');
    }
    digests.set(match[2], match[1].toLowerCase());
  }
  return digests;
}

export async function verify(manifest: Manifest, dir: string) {
  for (const file of manifest.files) {
    const path = join(dir, file.name);
    if (statSync(path).size !== file.size || await sha256(path) !== file.sha256) {
      throw new Error(`GitHub asset mismatch: ${file.name}`);
    }
  }
  const digests = readChecksums(dir);
  for (const [name, digest] of digests) {
    if (manifest.files.find(file => file.name === name)?.sha256 !== digest) {
      throw new Error('Invalid or inconsistent SHA256SUMS.txt');
    }
  }
  for (const file of manifest.files) {
    if (file.name !== sums && !digests.has(file.name)) throw new Error(`Missing checksum: ${file.name}`);
  }
}
