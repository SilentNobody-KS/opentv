import { BRAND } from '../../shared/brand.ts';
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { copyFileSync, existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path';

const signingConfig = new URL('../../scripts/windows-signing/signing.json', import.meta.url);
// Pause before each retry. Attempts rotate through the configured timestamp servers.
const RETRY_DELAYS = [5_000, 15_000, 30_000];
// ssign v0.1.12 returns run(...).context("signing failed") from main(), and Rust
// prints the error with anyhow's Debug format. A TSA failure is the first cause:
//   Error: signing failed\n\nCaused by:\n    0: timestamping <file>\n    1: <reason>
// Only that first cause counts, so a login or remote-signing failure whose inner
// server text mentions timestamping is not retried.
const TIMESTAMP_FAILURE = /^Error: signing failed\r?\n\r?\nCaused by:\r?\n {4}(?:0: )?timestamping /m;

export function timestampServers(config = JSON.parse(readFileSync(signingConfig, 'utf8'))) {
  const urls = (config.timestamp ?? []).map(server => server?.url);
  if (!urls.length || !urls.every(url => typeof url === 'string' && /^https?:\/\/[a-z0-9.-]+(\/|$)/.test(url))) {
    throw new Error('scripts/windows-signing/signing.json needs at least one http(s) timestamp server.');
  }
  return urls;
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

// Replace the original only with a complete, verified file. Windows refuses to
// rename over a file another process holds open, so then overwrite it like ssign does.
export function replaceWith(signed, path, rename = renameSync) {
  const staged = `${path}.opentv-signed`;
  copyFileSync(signed, staged);
  try {
    rename(staged, path);
  } catch (error) {
    if (!['EPERM', 'EACCES', 'EBUSY'].includes(error.code)) throw error;
    writeFileSync(path, readFileSync(staged));
  } finally {
    rmSync(staged, { force: true });
  }
}

export function windowsSigning(env, run = spawnSync, sleep = sleepSync) {
  const { CERTUM_EMAIL, CERTUM_OTP, SSIGN_SESSION, SSIGN_PATH, SIGNTOOL_PATH } = env;
  // Read credentials before loading electron-builder. Only ssign should inherit them.
  delete env.CERTUM_EMAIL;
  delete env.CERTUM_OTP;
  delete env.SSIGN_SESSION;
  if (env.RUNNER_ENVIRONMENT !== 'github-hosted' || env.RUNNER_OS !== 'Windows') {
    throw new Error('Certum signing requires an ephemeral GitHub-hosted Windows runner.');
  }
  if (!CERTUM_EMAIL?.trim() || !CERTUM_OTP?.trim() || env.CERTUM_TOKEN) {
    throw new Error('Set CERTUM_EMAIL and CERTUM_OTP in windows-signing. Do not set CERTUM_TOKEN.');
  }
  if (![SSIGN_PATH, SIGNTOOL_PATH, env.RUNNER_TEMP].every(path => path && isAbsolute(path)) ||
      !/^opentv-signing-[a-f0-9]{32}$/.test(SSIGN_SESSION)) {
    throw new Error('Missing Windows signing tools or private session directory.');
  }

  const servers = timestampServers();
  // Start each file on the server that last worked, so one TSA outage costs
  // a retry once per run rather than once per file.
  let preferred = 0;
  const vendors = {};
  function sign({ path, hash }) {
    if (hash !== 'sha256') throw new Error('Only SHA-256 Windows signing is supported.');
    // NSIS stages its optional elevation helper outside win-unpacked.
    const file = basename(path) === 'elevate.exe' ? 'resources/elevate.exe'
      : relative(resolve('release/win-unpacked'), path).split(sep).join('/');
    const vendor = !isAbsolute(file) && !file.startsWith('../') &&
      !/^(OpenTV\.exe|OpenTV_wer\.dll|Uninstall OpenTV\.exe|resources\/app-server\/(media\/(ffmpeg|ffprobe)|connector\/vela|resolver\/yt-dlp)\.exe)$/i.test(file);
    if (vendor && run(SIGNTOOL_PATH, ['verify', '/pa', '/all', path], { stdio: 'ignore' }).status === 0) {
      console.log(`Preserving trusted vendor signature on ${file}`);
      vendors[file] = createHash('sha256').update(readFileSync(path)).digest('hex');
      return;
    }

    // ssign writes the signed copy to a private directory, so a failed attempt
    // never leaves a partly written file behind. Its diagnostics can contain
    // login URLs or server responses: only classify them, never forward them.
    for (let attempt = 0; attempt <= RETRY_DELAYS.length; attempt++) {
      if (attempt) sleep(RETRY_DELAYS[attempt - 1]);
      const out = join(env.RUNNER_TEMP, `opentv-signed-${randomUUID()}`);
      const server = (preferred + attempt) % servers.length;
      try {
        const result = run(SSIGN_PATH, ['--timestamp-url', servers[server], '--name', BRAND.displayName,
          '--output-dir', out, path], {
          env: { ...env, CERTUM_EMAIL, CERTUM_OTP, XDG_RUNTIME_DIR: join(env.RUNNER_TEMP, SSIGN_SESSION) },
          stdio: ['ignore', 'ignore', 'pipe'], encoding: 'utf8', timeout: 180_000,
        });
        if (result.status !== 0) {
          // The Certum session is cached, so a retry repeats only signing and timestamping.
          if (TIMESTAMP_FAILURE.test(String(result.stderr ?? ''))) continue;
          throw new Error(`Certum login, signing or timestamping failed for ${basename(path)} (ssign exit ${result.status}).`);
        }
        const signed = join(out, basename(path));
        if (!existsSync(signed)) throw new Error(`ssign wrote no signed copy of ${basename(path)}.`);
        if (run(SIGNTOOL_PATH, ['verify', '/pa', '/all', '/tw', signed], { stdio: 'ignore' }).status !== 0) continue;
        replaceWith(signed, path);
        preferred = server;
        return;
      } finally {
        rmSync(out, { recursive: true, force: true });
      }
    }
    throw new Error(`Timestamping or signature verification failed for ${basename(path)} after ${RETRY_DELAYS.length + 1} attempts.`);
  }
  return {
    vendors,
    config: {
      forceCodeSigning: true,
      win: {
        // electron-builder signs .exe by default, including extraResources and NSIS helpers.
        signExts: ['.dll', '.DLL', '.EXE'],
        signtoolOptions: { signingHashAlgorithms: ['sha256'], sign },
      },
    },
  };
}

if (import.meta.main) {
  const { config, vendors } = windowsSigning(process.env);
  const { build } = await import('electron-builder');
  await build({ win: ['nsis'], x64: true, publish: 'never', config });
  writeFileSync(join(process.env.RUNNER_TEMP, 'opentv-vendors.json'), JSON.stringify(vendors));
}
