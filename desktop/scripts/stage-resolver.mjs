import { createHash, randomUUID } from 'node:crypto';
import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import baseline from '../../shared/yt-dlp.json' with { type: 'json' };

export async function resolverFile(cache, url, { sha256, size }, download = fetch) {
  const file = path.join(cache, sha256);
  const valid = data => data.length === size && createHash('sha256').update(data).digest('hex') === sha256;
  const cached = await readFile(file).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (cached && valid(cached)) return cached;

  for (let attempt = 0; ; attempt++) {
    const data = Buffer.alloc(size);
    let offset = 0;
    try {
      const res = await download(url, { signal: AbortSignal.timeout(180_000) });
      if (!res.ok) {
        await res.body?.cancel();
        throw Object.assign(new Error('Resolver download failed: HTTP ' + res.status), { status: res.status });
      }
      for await (const chunk of res.body) {
        if (chunk.length > size - offset) throw new Error('Oversized resolver asset');
        data.set(chunk, offset);
        offset += chunk.length;
      }
    } catch (error) {
      const transient = error instanceof TypeError || error.name === 'TimeoutError' ||
        [408, 429].includes(error.status) || error.status >= 500;
      if (!transient || attempt >= 2) throw error;
      await sleep(500 * 2 ** attempt);
      continue;
    }
    if (offset !== size || !valid(data)) throw new Error('Resolver asset digest mismatch');
    const tmp = file + '.' + randomUUID() + '.tmp';
    try {
      await writeFile(tmp, data, { flag: 'wx' });
      await rename(tmp, file);
    } finally {
      await rm(tmp, { force: true });
    }
    return data;
  }
}

export async function stageResolver(platform, arch, desktop = path.resolve(import.meta.dirname, '..')) {
  if (!['win32', 'darwin', 'linux'].includes(platform) ||
      !(arch === 'x64' || (platform === 'darwin' && arch === 'arm64'))) {
    throw new Error('Unsupported video resolver target');
  }
  const asset = platform === 'darwin' ? baseline.darwinDesktop : baseline[platform];
  const release = 'https://github.com/yt-dlp/yt-dlp/releases/download/' + baseline.version;
  const cache = path.join(desktop, '.media-src');
  const dir = path.join(desktop, '.stage', 'resolver');
  await mkdir(cache, { recursive: true });
  // Remove artifacts from earlier targets, including obsolete Python extensions.
  await rm(dir, { recursive: true, force: true });
  await mkdir(dir, { recursive: true });
  const data = await resolverFile(cache, release + '/' + asset.name, asset);
  const notices = await resolverFile(cache,
    'https://raw.githubusercontent.com/yt-dlp/yt-dlp/' + baseline.version + '/THIRD_PARTY_LICENSES.txt', baseline.notices);
  const pyinstaller = await resolverFile(cache,
    'https://raw.githubusercontent.com/pyinstaller/pyinstaller/v' + baseline.pyinstaller.version + '/COPYING.txt', baseline.pyinstaller);
  await writeFile(path.join(dir, 'PyInstaller-COPYING.txt'), pyinstaller);
  if (platform === 'darwin') {
    const { stageMacResolver } = await import('./mac-resolver.mjs');
    await stageMacResolver(dir, arch, data);
  } else {
    const binary = path.join(dir, asset.name);
    await writeFile(binary, data);
    await chmod(binary, 0o755);
  }
  const license = await readFile(new URL('../licenses/yt-dlp-GPL-3.0.txt', import.meta.url));
  await writeFile(path.join(dir, 'COPYING.txt'), license);
  await writeFile(path.join(dir, 'THIRD_PARTY_LICENSES.txt'), notices);
  await writeFile(path.join(dir, 'NOTICE.txt'), [
    'yt-dlp ' + baseline.version + ' (' + asset.name + ')',
    'Standalone PyInstaller distribution, GPL-3.0-or-later. See COPYING.txt, PyInstaller-COPYING.txt and THIRD_PARTY_LICENSES.txt.',
    'Source and build scripts: download resolver-sources.tar from the same OpenTV release as this installer.',
    'https://github.com/nexu-io/opentv/releases',
    'Upstream: https://github.com/yt-dlp/yt-dlp/tree/' + baseline.version,
    '',
  ].join('\n'));
}
