import { createHash } from 'node:crypto';
import { copyFileSync, createReadStream, lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse, stringify } from 'yaml';
import { checkInstalledClients } from './compatibility.ts';
import { plan, releaseArtifactPrefix, sha256, sums, versionOf } from './manifest.ts';

type UpdateFile = { url: string; sha512: string; size: number };
type Update = { version: string; files: UpdateFile[]; path: string; sha512: string; releaseDate: string };

async function checkUpdate(dir: string, name: string, version: string, payload: string, dmg?: string) {
  const update: Update = parse(readFileSync(join(dir, name), 'utf8'), { maxAliasCount: 0 });
  if (update.version !== version || !Array.isArray(update.files) || !Number.isFinite(Date.parse(update.releaseDate))) {
    throw new Error(`Invalid ${name} or version mismatch (expected ${version})`);
  }
  const seen = new Set<string>();
  for (const { url, sha512, size } of update.files) {
    if (typeof url !== 'string' || (url !== payload && url !== dmg) || seen.has(url)) {
      throw new Error(`Unexpected or duplicate file in ${name}: ${url}`);
    }
    seen.add(url);
    const path = join(dir, url);
    const hash = createHash('sha512');
    for await (const chunk of createReadStream(path)) hash.update(chunk);
    if (lstatSync(path).size !== size || hash.digest('base64') !== sha512) {
      throw new Error(`Size or SHA-512 mismatch: ${url}`);
    }
  }
  const primary = update.files.find(file => file.url === payload);
  if (!primary || update.path !== primary.url || update.sha512 !== primary.sha512) {
    throw new Error(`Invalid path or SHA-512 for ${payload} in ${name}`);
  }
  return { primary, releaseDate: update.releaseDate };
}

type Options = { tag: string; prerelease: boolean; dryRun: boolean; resolverSources?: () => string };

export async function assemble(source: string, output: string, { tag, prerelease, dryRun, resolverSources }: Options) {
  const version = versionOf(tag);
  if (!prerelease && version.includes('-')) throw new Error('Prerelease versions require the test channel');
  let candidatePrefix: string | undefined;
  // Keep the two latest-mac.yml files in their respective artifact directories until verified.
  const mac = new Map<string, Awaited<ReturnType<typeof checkUpdate>>>();
  const assets = new Map<string, string>();
  for (const artifact of readdirSync(source)) {
    if (artifact.startsWith('test-')) throw new Error('Cannot publish a test profile artifact');
    // Candidate runs also upload screenshots, private symbols and Playwright diagnostics.
    if (artifact.startsWith('ui-smoke-screenshots-') || artifact.startsWith('desktop-symbols-')) continue;
    if (/^desktop-e2e-(?:macOS-(?:arm64|x64)|Windows-x64|Linux-x64)$/.test(artifact)) continue;
    const dir = join(source, artifact);
    const files = new Set(readdirSync(dir));
    for (const name of files) {
      const stat = lstatSync(join(dir, name));
      if (!stat.isFile() || !stat.size) throw new Error(`Invalid or empty file: ${name}`);
    }
    const marker = 'candidate-api-env.txt';
    const apiEnv = files.delete(marker) ? readFileSync(join(dir, marker), 'utf8').trim() : undefined;
    if (apiEnv !== undefined) {
      if (!['test', 'prod'].includes(apiEnv) || (!prerelease && apiEnv !== 'prod')) throw new Error(`API environment mismatch: ${artifact}`);
    } else if (!dryRun) {
      throw new Error(`Missing ${marker} in ${artifact}. Rebuild the candidate before drafting.`);
    } else {
      console.warn(`Legacy candidate ${artifact}: API environment unavailable in dry run`);
    }

    const updateMarker = 'candidate-update-channel.txt';
    if (files.delete(updateMarker)) {
      if (readFileSync(join(dir, updateMarker), 'utf8').trim() !== (prerelease ? 'test' : 'stable')) {
        throw new Error('Update channel mismatch: ' + artifact);
      }
    } else if (!prerelease && apiEnv === 'prod' && /^0\.1\.[012]$/.test(version)) {
      console.warn(`Legacy production candidate ${artifact}: assuming stable update channel for ${version}`);
    } else if (!dryRun) {
      throw new Error('Missing candidate-update-channel.txt in ' + artifact);
    }

    // The candidate may have been built before the workflow checkout changed
    // brand. Require a single known name across all platforms and SBOMs.
    const product = releaseArtifactPrefix([...files].map(name => ({ name })));
    candidatePrefix ??= product;
    if (candidatePrefix !== product) throw new Error('Expected a single known artifact prefix per candidate');
    const prefix = `${product}-${version}-`;

    function add(name: string) {
      if (!files.delete(name)) throw new Error(`Missing ${name} in ${artifact}`);
      if (assets.has(name)) throw new Error(`Duplicate asset: ${name}`);
      assets.set(name, join(dir, name));
    }

    function addSbom(platform: string) {
      const name = prefix + platform + '.cdx.json';
      if (dryRun && !files.has(name)) return; // Historical dry runs predate SBOMs.
      add(name);
      const bom = JSON.parse(readFileSync(join(dir, name), 'utf8'));
      if (bom.bomFormat !== 'CycloneDX' || bom.metadata?.component?.version !== version || !bom.components?.length) {
        throw new Error(`Invalid SBOM: ${name}`);
      }
      // Historical candidates did not ship the resolver. Never publish a new
      // candidate that declares it without the matching source download.
      if (!assets.has('resolver-sources.tar') && bom.components.some((item: { name: string }) => item.name === 'yt-dlp')) {
        const archive = resolverSources?.();
        const stat = archive && lstatSync(archive);
        if (!archive || !stat || !stat.isFile() || !stat.size) throw new Error('Missing resolver-sources.tar');
        assets.set('resolver-sources.tar', archive);
      }
    }

    if (files.delete('latest-mac.yml')) {
      const arch = artifact.split('-').at(-1);
      if (arch !== 'x64' && arch !== 'arm64') throw new Error(`Unknown Mac architecture: ${artifact}`);
      const dmg = prefix + `mac-${arch}.dmg`;
      const zip = prefix + `mac-${arch}.zip`;
      addSbom('mac-' + arch);
      add(dmg);
      add(zip);
      add(zip + '.blockmap');
      if (files.has(dmg + '.blockmap')) add(dmg + '.blockmap');
      mac.set(arch, await checkUpdate(dir, 'latest-mac.yml', version, zip, dmg));
    } else {
      const linux = files.has('latest-linux.yml');
      const name = linux ? 'latest-linux.yml' : 'latest.yml';
      const payload = prefix + (linux ? 'linux-x86_64.AppImage' : 'win-x64-setup.exe');
      add(name);
      addSbom(linux ? 'linux-x64' : 'win-x64');
      add(payload);
      if (!linux || files.has(payload + '.blockmap')) add(payload + '.blockmap');
      await checkUpdate(dir, name, version, payload);
    }
    if (files.size) throw new Error(`Unexpected files in ${artifact}: ${[...files].join(', ')}`);
  }

  const x64 = mac.get('x64');
  const arm64 = mac.get('arm64');
  if (!x64 || !arm64 || !assets.has('latest.yml')) {
    throw new Error('Expected mac-x64, mac-arm64 and Windows candidates. Enable include_mac_x64.');
  }
  const merged = {
    version,
    files: [x64.primary, arm64.primary],
    path: x64.primary.url,
    sha512: x64.primary.sha512,
    releaseDate: x64.releaseDate,
  };
  mkdirSync(output);
  for (const [name, path] of assets) copyFileSync(path, join(output, name));
  writeFileSync(join(output, 'latest-mac.yml'), stringify(merged, {
    indentSeq: false, lineWidth: 0, compat: 'yaml-1.1', singleQuote: true,
  }));

  const verified = [];
  const lines = [];
  for (const name of readdirSync(output).sort()) {
    const digest = await sha256(join(output, name));
    lines.push(digest + '  ' + name + '\n');
    verified.push({ name, size: lstatSync(join(output, name)).size, digest: 'sha256:' + digest });
  }
  writeFileSync(join(output, sums), lines.join(''));
  if (!prerelease) {
    const assets = [...verified, {
      name: sums, size: lstatSync(join(output, sums)).size, digest: 'sha256:' + await sha256(join(output, sums)),
    }];
    checkInstalledClients(plan({ tag_name: tag, prerelease, draft: false, published_at: merged.releaseDate, assets }), output);
  }
}
