// macOS must sign the Python runtime and extensions before they are loaded.
// The one-file launcher hides them in its payload until runtime.
import { execFileSync } from 'node:child_process';
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import pins from '../../shared/yt-dlp.json' with { type: 'json' };

const { pythonVersion, libraryCount } = pins.darwinDesktop;

function aliases(root) {
  const framework = join(root, 'Python.framework');
  return [
    [join(framework, 'Versions/Current'), pythonVersion],
    [join(framework, 'Resources'), 'Versions/Current/Resources'],
    [join(root, 'Python'), 'Python.framework/Python'],
    [join(framework, 'Python'), 'Versions/Current/Python'],
  ];
}

// The upstream zip follows symlinks. Only replace known byte-identical copies.
// Compare the full directory contents so an upstream layout change fails closed.
async function checkCopy(file, original) {
  const a = await lstat(file);
  const b = await lstat(original);
  if (a.isFile() && b.isFile() && a.size === b.size && (await readFile(file)).equals(await readFile(original))) return;
  if (a.isDirectory() && b.isDirectory()) {
    const names = await readdir(original);
    if (names.length === (await readdir(file)).length) {
      for (const name of names) await checkCopy(join(file, name), join(original, name));
      return;
    }
  }
  throw new Error('Unexpected Python framework copy: ' + file);
}

export async function restoreFramework(root) {
  const links = aliases(root);
  for (const [file, target] of links) await checkCopy(file, resolve(dirname(file), target));
  for (const [file, target] of links) {
    await rm(file, { recursive: true });
    await symlink(target, file);
  }
}

async function libraries(root) {
  const files = [];
  async function visit(dir) {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const file = join(dir, entry.name);
      if (entry.isDirectory()) await visit(file);
      else if (entry.isFile() && /(?:^Python$|\.(?:dylib|so)$)/.test(entry.name)) files.push(file);
    }
  }
  await visit(root);
  if (files.length !== libraryCount || !files.includes(join(root, 'Python.framework/Versions', pythonVersion, 'Python'))) {
    throw new Error('Unexpected macOS resolver library set');
  }
  return files;
}

export async function stageMacResolver(dir, arch, verifiedZip) {
  // Extract only the exact bytes already verified by resolverFile, never reopen the shared cache.
  const work = await mkdtemp(join(dirname(dir), '.resolver-'));
  try {
    const zip = join(work, 'resolver.zip');
    await writeFile(zip, verifiedZip, { flag: 'wx' });
    const unpacked = join(work, 'unpacked');
    await mkdir(unpacked);
    execFileSync('/usr/bin/ditto', ['-x', '-k', zip, unpacked]);
    const root = join(unpacked, '_internal');
    await restoreFramework(root);
    const cpu = arch === 'x64' ? 'x86_64' : 'arm64';
    // Keep the universal bootloader intact. Its appended Python archive lives
    // in the final slice. Only thin the separately signed shared libraries.
    const binary = join(unpacked, pins.darwin.name);
    execFileSync('/usr/bin/lipo', [binary, '-verify_arch', cpu]);
    for (const file of await libraries(root)) {
      const thin = join(work, 'thin');
      execFileSync('/usr/bin/lipo', [file, '-thin', cpu, '-output', thin]);
      await rename(thin, file);
    }
    await chmod(binary, 0o755);
    await rename(binary, join(dir, pins.darwin.name));
    await rename(root, join(dir, '_internal'));
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

export async function verifyMacResolver(dir, requirement, run = execFileSync) {
  const root = join(dir, '_internal');
  const files = [join(dir, pins.darwin.name), ...await libraries(root)];
  for (const file of files) {
    run('/usr/bin/lipo', [file, '-verify_arch', process.arch === 'arm64' ? 'arm64' : 'x86_64']);
    run('/usr/bin/codesign', ['--verify', '--strict', '-R=' + requirement, file]);
  }
}
