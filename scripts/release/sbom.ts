import { BRAND } from '../../shared/brand.ts';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

interface LockedPackage {
  name?: string;
  version: string;
  integrity?: string;
  license?: string;
  dev?: boolean;
  devOptional?: boolean;
  dependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  os?: string[];
  cpu?: string[];
  optionalDependencies?: Record<string, string>;
}

type License = { expression: string } | { license: { name: string } };

function lock(path: string) {
  return JSON.parse(readFileSync(path, 'utf8')) as { version: string; packages: Record<string, LockedPackage> };
}

// SPDX expressions pass through. Free text such as "SEE LICENSE IN" stays a name.
function licenses(license?: string): License[] | undefined {
  if (!license) return undefined;
  return /^\(?[\w.+-]+(?: (?:OR|AND|WITH) \(?[\w.+-]+\)?)*\)?$/.test(license) && license !== 'UNLICENSED'
    ? [{ expression: license }] : [{ license: { name: license } }];
}

// RFC 4122 name-based UUID (SHA-1), so identical build inputs give the same serial number.
function uuidV5(name: string) {
  const namespace = Buffer.from('6ba7b8119dad11d180b400c04fd430c8', 'hex'); // URL namespace
  const bytes = createHash('sha1').update(namespace).update(name).digest().subarray(0, 16);
  bytes[6] = (bytes[6] & 0x0f) | 0x50;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
}

// Resolve a dependency the way Node does: nearest node_modules first, then each parent.
function resolveLocked(packages: Record<string, LockedPackage>, from: string, name: string) {
  let base = from;
  for (;;) {
    const candidate = (base ? base + '/' : '') + 'node_modules/' + name;
    if (packages[candidate]) return candidate;
    if (!base) return undefined;
    const index = base.lastIndexOf('/node_modules/');
    base = index < 0 ? '' : base.slice(0, index);
  }
}

// npm os/cpu lists: entries are allowed values, or "!value" exclusions.
function supports(list: string[] | undefined, value: string) {
  if (!list?.length) return true;
  if (list.includes('!' + value)) return false;
  const allowed = list.filter(entry => !entry.startsWith('!'));
  return !allowed.length || allowed.includes(value);
}

// Lockfiles omit legacy `licenses` arrays. The installed manifest matches the locked integrity.
function installedLicense(dir: string) {
  try {
    const manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as {
      license?: unknown; licenses?: { type?: unknown }[];
    };
    if (typeof manifest.license === 'string') return manifest.license;
    const types = (manifest.licenses ?? []).map(entry => entry?.type).filter(type => typeof type === 'string');
    return types.length ? types.join(' OR ') : undefined;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

const MEDIA_LICENSES: Record<string, string> = { ffmpeg: 'LGPL-2.1-or-later', openh264: 'BSD-2-Clause', zlib: 'Zlib' };
// electron-builder embeds the Electron runtime from devDependencies.
const SHIPPED_DEV_PACKAGES = new Set(['electron']);

// Build inputs, including dev tools and optional packages for other platforms.
// Keep private registry URLs and local filesystem paths out of the document.
export function desktopSbom(root: string, sources: string, platform: string) {
  const desktop = lock(join(root, 'desktop/package-lock.json'));
  const version: unknown = JSON.parse(readFileSync(join(root, 'desktop/package.json'), 'utf8')).version;
  if (typeof version !== 'string' || !version || version !== desktop.version || version !== desktop.packages['']?.version) {
    throw new Error('Desktop version mismatch between package.json and package-lock.json');
  }
  const app = 'pkg:generic/opendesign-tv@' + encodeURIComponent(version);
  type Scope = 'required' | 'optional' | 'excluded';
  const rank: Record<Scope, number> = { excluded: 0, optional: 1, required: 2 };
  const npm = new Map<string, LockedPackage & { scope: Scope }>();
  const graph = new Map<string, Set<string>>([[app, new Set()]]);
  const purlOf = (path: string, pkg: LockedPackage) => {
    const name = pkg.name ?? path.split('node_modules/').at(-1)!;
    return { name, purl: 'pkg:npm/' + name.replace(/^@/, '%40') + '@' + encodeURIComponent(pkg.version) };
  };
  const [targetOs, targetCpu] = platform.split('-');
  for (const [prefix, { packages }] of [['', lock(join(root, 'package-lock.json'))], ['desktop', desktop]] as const) {
    for (const [path, pkg] of Object.entries(packages)) {
      const ref = path ? purlOf(path, pkg).purl : app;
      const edges = graph.get(ref) ?? new Set<string>();
      graph.set(ref, edges);
      // Peers are edges too when the lockfile installed them.
      for (const dep of Object.keys({ ...pkg.dependencies, ...pkg.optionalDependencies, ...pkg.peerDependencies, ...(path ? {} : (pkg as { devDependencies?: object }).devDependencies) })) {
        const target = resolveLocked(packages, path, dep);
        if (target) edges.add(purlOf(target, packages[target]).purl);
      }
      if (!path) continue;
      const { name, purl } = purlOf(path, pkg);
      const previous = npm.get(purl);
      if (previous?.integrity && pkg.integrity && previous.integrity !== pkg.integrity) {
        throw new Error('Conflicting integrity for ' + purl);
      }
      // Packages for other operating systems or CPUs stay in the inventory but are never installed.
      const installable = supports(pkg.os, targetOs) && supports(pkg.cpu, targetCpu);
      let scope: Scope = !installable || (pkg.dev && !SHIPPED_DEV_PACKAGES.has(name)) ? 'excluded'
        : pkg.devOptional ? 'optional' : 'required';
      // The same package in both lockfiles keeps its widest scope.
      if (previous && rank[previous.scope] > rank[scope]) scope = previous.scope;
      const license = pkg.license ?? previous?.license ?? installedLicense(join(root, prefix, path));
      if (!previous || pkg.integrity) npm.set(purl, { ...pkg, name, scope, license });
      else Object.assign(previous, { scope, license });
    }
  }
  const components = [...npm].map(([purl, { name, version, integrity, license, scope }]) => ({
    type: 'library', name, version, purl, 'bom-ref': purl, scope,
    licenses: licenses(license),
    hashes: integrity?.startsWith('sha512-')
      ? [{ alg: 'SHA-512', content: Buffer.from(integrity.slice(7), 'base64').toString('hex') }] : [],
  }));

  const required = new Set(['ffmpeg', 'openh264', 'zlib']);
  const mediaScript = readFileSync(join(root, 'desktop/scripts/media.sh'), 'utf8');
  const pins = new Map(Array.from(mediaScript.matchAll(/^fetch (\S+) ([a-f\d]{64}) /gm),
    ([, archive, digest]) => [archive, digest]));
  const native: string[] = [];
  for (const line of sources.trim().split(/\r?\n/)) {
    const match = /^([a-f\d]{64})  (([\w-]+)-(\d+(?:\.\d+)+)\.tar\.(?:gz|xz))  https:\/\/\S+$/.exec(line);
    if (!match || !required.delete(match[3])) throw new Error('Unexpected media source');
    const [, content, archive, name, version] = match;
    if (pins.get(archive) !== content) throw new Error('Media source differs from build pin: ' + name);
    const purl = `pkg:generic/${name}@${version}`;
    native.push(purl);
    components.push({ type: name === 'ffmpeg' ? 'application' : 'library', name, version, purl,
      'bom-ref': purl, scope: 'required', licenses: licenses(MEDIA_LICENSES[name]), hashes: [{ alg: 'SHA-256', content }] });
  }
  if (required.size) throw new Error('Missing media source: ' + [...required].join(', '));
  // Pin the actual desktop input before architecture selection and platform signing.
  const resolver = JSON.parse(readFileSync(join(root, 'shared/yt-dlp.json'), 'utf8'));
  const asset = targetOs === 'darwin' ? resolver.darwinDesktop : resolver[targetOs];
  if (!['win32', 'darwin', 'linux'].includes(targetOs) || !/^[a-f0-9]{64}$/.test(asset?.sha256)) {
    throw new Error('Missing resolver build pin');
  }
  const resolverPurl = 'pkg:generic/yt-dlp@' + resolver.version;
  native.push(resolverPurl);
  components.push({ type: 'application', name: 'yt-dlp', version: resolver.version, purl: resolverPurl,
    'bom-ref': resolverPurl, scope: 'required', licenses: licenses('GPL-3.0-or-later'),
    hashes: [{ alg: 'SHA-256', content: asset.sha256 }] });
  // The macOS packaging hook compiles antirez/h3.c from a pinned source archive.
  if (platform.startsWith('darwin-')) {
    const pin = /^const revision = '([\da-f]{40})';\nconst sha256 = '([\da-f]{64})';$/m
      .exec(readFileSync(join(root, 'desktop/scripts/build-h3.mjs'), 'utf8'));
    if (!pin) throw new Error('Missing H3 source pin');
    const purl = 'pkg:github/antirez/h3.c@' + pin[1];
    native.push(purl);
    components.push({ type: 'application', name: 'h3', version: pin[1], purl, 'bom-ref': purl, scope: 'required',
      licenses: licenses('MIT'), hashes: [{ alg: 'SHA-256', content: pin[2] }] });
  }
  for (const purl of native) graph.get(app)!.add(purl);
  const dependencies = [...graph].map(([ref, dependsOn]) => ({ ref, dependsOn: [...dependsOn].sort() }));
  const metadata = {
    lifecycles: [{ phase: 'build' }],
    component: { type: 'application', name: BRAND.displayName, version, 'bom-ref': app,
      properties: [{ name: 'opentv:platform', value: platform }] },
  };
  const content = createHash('sha256').update(JSON.stringify({ metadata, components, dependencies })).digest('hex');
  return {
    bomFormat: 'CycloneDX', specVersion: '1.6', version: 1,
    serialNumber: 'urn:uuid:' + uuidV5('urn:opendesign-tv:sbom:' + content),
    metadata,
    components,
    dependencies,
  };
}

if (import.meta.main) {
  const platform = process.platform + '-' + process.arch;
  const sources = readFileSync('desktop/.media/SOURCES.txt', 'utf8');
  const bom = desktopSbom('.', sources, platform);
  const suffix = platform.replace(/^darwin-/, 'mac-').replace(/^win32-/, 'win-');
  const name = `${BRAND.artifactPrefix}-${bom.metadata.component.version}-${suffix}.cdx.json`;
  writeFileSync(join('desktop/release', name), JSON.stringify(bom, null, 2) + '\n');
  if (process.env.GITHUB_OUTPUT) {
    writeFileSync(process.env.GITHUB_OUTPUT, 'path=desktop/release/' + name + '\n', { flag: 'a' });
  }
}
