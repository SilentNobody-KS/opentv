import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { Arch, Packager, WinPackager } from 'electron-builder';
import { getAppUpdatePublishConfiguration } from 'app-builder-lib/out/publish/PublishManager.js';
import { serializeToYaml } from 'builder-util';
import { verifyWindowsPublisher } from './verify-windows-publisher.mjs';
import { replaceWith, timestampServers, windowsSigning } from './sign-windows.mjs';

const signingDir = resolve(import.meta.dirname, '../../scripts/windows-signing');
const signingConfig = JSON.parse(readFileSync(join(signingDir, 'signing.json'), 'utf8'));
const tsa = signingConfig.timestamp.map(server => server.url);

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'opentv-sign-'));
  const cwd = process.cwd();
  t.after(() => { process.chdir(cwd); rmSync(dir, { recursive: true, force: true }); });
  process.chdir(dir);
  return dir;
}

function unsigned(file) {
  const path = resolve('release', file);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `unsigned ${basename(file)}`);
  return path;
}

// Fake ssign: write a signed copy into --output-dir, leaving the input untouched.
function signCopy(args) {
  const out = args[args.indexOf('--output-dir') + 1];
  const input = args.at(-1);
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, basename(input)), `signed ${basename(input)} via ${args[1]}`);
  return { status: 0, stderr: '' };
}

// ssign v0.1.12 returns run(...).context("signing failed") from main(). Rust prints
// it with anyhow 1.0.105's Debug format: numbered causes when there are several.
function ssignError(...causes) {
  const lines = causes.length > 1 ? causes.map((cause, n) => `    ${n}: ${cause}`) : causes.map(cause => `    ${cause}`);
  return `Error: signing failed\n\nCaused by:\n${lines.join('\n')}\n`;
}

function thrown(fn) {
  try { fn(); } catch (error) { return String(error); }
  return assert.fail('expected an error');
}

function settings() {
  return {
    CERTUM_EMAIL: 'mock-account', CERTUM_OTP: 'mock-credential',
    SSIGN_PATH: resolve('mock-ssign'), SIGNTOOL_PATH: resolve('mock-verifier'),
    RUNNER_ENVIRONMENT: 'github-hosted', RUNNER_OS: 'Windows', RUNNER_TEMP: tmpdir(),
    SSIGN_SESSION: 'opentv-signing-' + 'a'.repeat(32),
  };
}

test('signed packaging requires credentials, a dedicated cache and both tools', () => {
  for (const key of Object.keys(settings())) {
    assert.throws(() => windowsSigning({ ...settings(), [key]: '' }), /windows-signing|signing tools|GitHub-hosted/);
  }
  assert.throws(() => windowsSigning({ ...settings(), CERTUM_TOKEN: 'conflict' }), /CERTUM_TOKEN/);
  assert.throws(() => windowsSigning({ ...settings(), RUNNER_ENVIRONMENT: 'self-hosted' }), /GitHub-hosted/);
  assert.throws(() => windowsSigning({ ...settings(), SSIGN_SESSION: '../release' }), /private session/);
});

test('the signed config extends the desktop config and passes credentials only to ssign', async t => {
  const env = settings();
  const session = join(env.RUNNER_TEMP, env.SSIGN_SESSION);
  const calls = [];
  const { config } = windowsSigning(env, (tool, args, options) => {
    calls.push({ tool, args, options });
    return tool === env.SSIGN_PATH ? signCopy(args) : { status: 0 };
  }, () => assert.fail('no retry expected'));
  assert.ok(!env.CERTUM_EMAIL && !env.CERTUM_OTP && !env.SSIGN_SESSION && !env.XDG_RUNTIME_DIR);
  const packager = new Packager({ projectDir: resolve(import.meta.dirname, '..'), config });
  await packager.validateConfig();
  assert.equal(packager.config.afterPack, 'scripts/smoke-sidecar.cjs');
  assert.equal(packager.config.forceCodeSigning, true);
  assert.ok(packager.config.win.signExts.includes('.dll'));
  const win = new WinPackager(packager);
  const update = await getAppUpdatePublishConfiguration(win, null, Arch.x64, false);
  assert.deepEqual(update.publisherName, ['上海智启心源人工智能科技有限公司']);
  verifyWindowsPublisher(serializeToYaml(update), win.appInfo.companyName);
  const { sign, signingHashAlgorithms } = packager.config.win.signtoolOptions;
  assert.deepEqual(signingHashAlgorithms, ['sha256']);
  tempDir(t);
  const files = ['win-unpacked/OpenTV.exe', 'win-unpacked/OpenTV_wer.dll', 'win-unpacked/resources/app-server/media/ffmpeg.exe',
    'win-unpacked/resources/app-server/media/ffprobe.exe', 'win-unpacked/resources/app-server/connector/vela.exe',
    'win-unpacked/resources/app-server/resolver/yt-dlp.exe',
    'OpenTV-setup.__uninstaller.exe', 'OpenTV-setup.exe'];
  for (const file of files) {
    const path = unsigned(file);
    sign({ path, hash: 'sha256' });
    const ssign = calls.filter(call => call.tool === env.SSIGN_PATH).at(-1);
    const { tool, args, options } = ssign;
    assert.equal(tool, env.SSIGN_PATH);
    const out = args[5];
    assert.deepEqual(args, ['--timestamp-url', 'http://time.certum.pl', '--name', win.appInfo.productName,
      '--output-dir', out, path]);
    assert.equal(dirname(out), env.RUNNER_TEMP);
    assert.ok(options.env.CERTUM_EMAIL && options.env.CERTUM_OTP);
    assert.equal(options.env.XDG_RUNTIME_DIR, session);
    assert.deepEqual(options.stdio, ['ignore', 'ignore', 'pipe']);
    // The signed copy is verified with a required timestamp before it replaces the original.
    assert.deepEqual(calls.at(-1).args, ['verify', '/pa', '/all', '/tw', join(out, basename(path))]);
    assert.equal(calls.at(-1).tool, env.SIGNTOOL_PATH);
    assert.equal(readFileSync(path, 'utf8'), `signed ${basename(path)} via http://time.certum.pl`);
    assert.ok(!existsSync(out), 'the temporary output directory is removed');
    assert.deepEqual(readdirSync(dirname(path)).filter(name => name.includes('.opentv-signed')), []);
  }
  assert.equal(calls.filter(call => call.tool === env.SSIGN_PATH).length, files.length);
});

test('timestamp servers come from the shared signing config with Certum first', () => {
  assert.deepEqual(timestampServers(), tsa);
  assert.equal(tsa[0], 'http://time.certum.pl');
  assert.ok(tsa.length >= 3 && new Set(tsa).size === tsa.length);
  for (const server of signingConfig.timestamp) {
    assert.match(server.url, /^https?:\/\/[a-z0-9.-]+(\/|$)/);
    assert.ok(server.issuerOrganizations.length > 0 && server.issuerOrganizations.every(name => name.trim() === name && name));
  }
  assert.throws(() => timestampServers({ timestamp: [] }), /timestamp/);
  assert.throws(() => timestampServers({ timestamp: [{ url: 'ftp://tsa.example', issuerOrganizations: ['X'] }] }), /timestamp/);
});

test('timestamp failures retry with backoff on fallback servers and keep the original intact', t => {
  tempDir(t);
  const env = settings();
  const urls = [];
  const sleeps = [];
  const { config } = windowsSigning(env, (tool, args) => {
    if (tool === env.SIGNTOOL_PATH) return { status: 0 };
    urls.push(args[1]);
    if (urls.length === 1) {
      assert.equal(readFileSync(args.at(-1), 'utf8'), 'unsigned OpenTV.exe');
      return { status: 1, stderr: ssignError('timestamping C:\\x\\OpenTV.exe', 'timestamp HTTP 503') };
    }
    return signCopy(args);
  }, ms => sleeps.push(ms));
  const path = unsigned('win-unpacked/OpenTV.exe');
  config.win.signtoolOptions.sign({ path, hash: 'sha256' });
  assert.deepEqual(urls, tsa.slice(0, 2));
  assert.deepEqual(sleeps, [5_000]);
  assert.equal(readFileSync(path, 'utf8'), `signed OpenTV.exe via ${tsa[1]}`);
});

test('later files start on the timestamp server that last worked in this run', t => {
  tempDir(t);
  const env = settings();
  const urls = [];
  const { config } = windowsSigning(env, (tool, args) => {
    if (tool === env.SIGNTOOL_PATH) return { status: 0 };
    urls.push(args[1]);
    return args[1] === tsa[0] ? { status: 1, stderr: ssignError('timestamping x', 'timestamp request') } : signCopy(args);
  }, () => {});
  for (const file of ['win-unpacked/OpenTV.exe', 'win-unpacked/resources/app-server/media/ffmpeg.exe'])
    config.win.signtoolOptions.sign({ path: unsigned(file), hash: 'sha256' });
  assert.deepEqual(urls, [tsa[0], tsa[1], tsa[1]]);
});

test('exhausted timestamp retries fail without exposing ssign output or touching the original', t => {
  tempDir(t);
  const env = settings();
  const urls = [];
  const sleeps = [];
  const { config } = windowsSigning(env, (tool, args) => {
    assert.equal(tool, env.SSIGN_PATH);
    urls.push(args[1]);
    return { status: 1, stderr: ssignError('timestamping D:\\a\\OpenTV.exe', 'timestamp request', 'private response') };
  }, ms => sleeps.push(ms));
  const path = unsigned('win-unpacked/OpenTV.exe');
  const error = thrown(() => config.win.signtoolOptions.sign({ path, hash: 'sha256' }));
  assert.match(error, /Timestamping or signature verification failed for OpenTV\.exe after 4 attempts/);
  assert.doesNotMatch(error, /private response/);
  assert.deepEqual(urls, [...tsa, tsa[0]]);
  assert.deepEqual(sleeps, [5_000, 15_000, 30_000]);
  assert.equal(readFileSync(path, 'utf8'), 'unsigned OpenTV.exe');
  assert.deepEqual(readdirSync(env.RUNNER_TEMP).filter(name => name.startsWith('opentv-signed-') &&
    existsSync(join(env.RUNNER_TEMP, name, 'OpenTV.exe'))), []);
});

test('login and remote signing failures are not retried, even when a nested cause mentions timestamping', t => {
  tempDir(t);
  for (const stderr of [
    ssignError('login', 'HTTP 401 private response'),
    ssignError('remote signing D:\\a\\OpenTV.exe', 'server said timestamping is unavailable (private response)'),
    ssignError('preparing D:\\a\\OpenTV.exe', 'not a PE file'),
    'Error: invalid TOTP seed / otpauth URI in --otp / CERTUM_OTP\n\nCaused by:\n    timestamping private response\n',
    'Error: timestamping private response\n',
  ]) {
    const env = settings();
    const calls = [];
    const { config } = windowsSigning(env, (tool, args) => {
      calls.push(args[1]);
      return { status: 1, stderr };
    }, () => assert.fail('no retry expected'));
    const path = unsigned('win-unpacked/OpenTV.exe');
    const error = thrown(() => config.win.signtoolOptions.sign({ path, hash: 'sha256' }));
    assert.match(error, /ssign exit 1/);
    assert.doesNotMatch(error, /private response/);
    assert.equal(calls.length, 1);
    assert.equal(readFileSync(path, 'utf8'), 'unsigned OpenTV.exe');
  }
});

test('a single-cause timestamp failure and Windows line endings are recognized', t => {
  tempDir(t);
  for (const stderr of [ssignError('timestamping OpenTV.exe'),
    ssignError('timestamping OpenTV.exe', 'timestamp HTTP 503').replaceAll('\n', '\r\n')]) {
    const env = settings();
    const urls = [];
    const { config } = windowsSigning(env, (tool, args) => {
      if (tool === env.SIGNTOOL_PATH) return { status: 0 };
      urls.push(args[1]);
      return urls.length === 1 ? { status: 1, stderr } : signCopy(args);
    }, () => {});
    config.win.signtoolOptions.sign({ path: unsigned('win-unpacked/OpenTV.exe'), hash: 'sha256' });
    assert.deepEqual(urls, tsa.slice(0, 2));
  }
});

test('a signed copy without a valid timestamped signature is retried and never replaces the original', t => {
  tempDir(t);
  const env = settings();
  const verified = [];
  const { config } = windowsSigning(env, (tool, args) => {
    if (tool === env.SSIGN_PATH) return signCopy(args);
    verified.push(args);
    return { status: 2 };
  }, () => {});
  const path = unsigned('win-unpacked/OpenTV.exe');
  assert.throws(() => config.win.signtoolOptions.sign({ path, hash: 'sha256' }), /after 4 attempts/);
  assert.equal(verified.length, 4);
  assert.ok(verified.every(args => args.includes('/tw')));
  assert.equal(readFileSync(path, 'utf8'), 'unsigned OpenTV.exe');
});

test('a file Windows holds open is overwritten in place and other replace errors keep the original', t => {
  const dir = tempDir(t);
  const signed = join(dir, 'signed.exe');
  writeFileSync(signed, 'signed');
  const busy = (code) => () => { throw Object.assign(new Error(code), { code }); };
  for (const code of ['EPERM', 'EACCES', 'EBUSY']) {
    const path = unsigned('win-unpacked/OpenTV.exe');
    replaceWith(signed, path, busy(code));
    assert.equal(readFileSync(path, 'utf8'), 'signed');
    assert.ok(!existsSync(`${path}.opentv-signed`));
  }
  const path = unsigned('win-unpacked/OpenTV.exe');
  assert.throws(() => replaceWith(signed, path, busy('EXDEV')), { code: 'EXDEV' });
  assert.equal(readFileSync(path, 'utf8'), 'unsigned OpenTV.exe');
  assert.ok(!existsSync(`${path}.opentv-signed`));
  replaceWith(signed, path);
  assert.equal(readFileSync(path, 'utf8'), 'signed');
  assert.deepEqual(readdirSync(dirname(path)), ['OpenTV.exe']);
});

test('ssign success without a signed copy is an error', t => {
  tempDir(t);
  const env = settings();
  const { config } = windowsSigning(env, () => ({ status: 0, stderr: '' }), () => {});
  const path = unsigned('win-unpacked/OpenTV.exe');
  assert.throws(() => config.win.signtoolOptions.sign({ path, hash: 'sha256' }), /no signed copy/);
  assert.equal(readFileSync(path, 'utf8'), 'unsigned OpenTV.exe');
});

test('trusted vendor files are preserved, unsigned DLLs are signed and failures are sanitized', t => {
  const dir = mkdtempSync(join(tmpdir(), 'opentv-sign-'));
  const cwd = process.cwd();
  t.after(() => { process.chdir(cwd); rmSync(dir, { recursive: true, force: true }); });
  process.chdir(dir);
  const env = settings();
  const calls = [];
  const { config, vendors } = windowsSigning(env, (tool, args) => {
    calls.push(tool);
    if (tool === env.SIGNTOOL_PATH) return { status: args.at(-1).endsWith('dxil.dll') ? 0 : 1 };
    return { status: 1, stderr: 'private response' };
  });
  const { sign } = config.win.signtoolOptions;
  const path = resolve('release/win-unpacked/dxil.dll');
  mkdirSync(resolve('release/win-unpacked'), { recursive: true });
  writeFileSync(path, 'vendor');
  sign({ path, hash: 'sha256' });
  assert.equal(vendors['dxil.dll'], createHash('sha256').update('vendor').digest('hex'));
  assert.deepEqual(calls, [env.SIGNTOOL_PATH]);
  assert.throws(() => sign({ path: resolve('release/win-unpacked/ffmpeg.dll'), hash: 'sha256' }),
    e => e.message.includes('ssign exit 1') && !e.message.includes('private response'));
  assert.deepEqual(calls, [env.SIGNTOOL_PATH, env.SIGNTOOL_PATH, env.SSIGN_PATH]);
});

test('installer verification rejects missing, empty, different or extra update publishers', () => {
  const signer = '上海智启心源人工智能科技有限公司';
  for (const publisherName of [undefined, null, '', [], [''], ['Other'], [signer, 'Other']]) {
    assert.throws(() => verifyWindowsPublisher(serializeToYaml({ publisherName }), signer), /publisherName/);
  }
  assert.throws(() => verifyWindowsPublisher(serializeToYaml({ publisherName: [''] }), ''), /signer name/);
});

const pwsh = process.env.OPENTV_PWSH || 'pwsh';
const run = promisify(execFile);
async function havePwsh() {
  try { await run(pwsh, ['-NoProfile', '-Command', 'exit 0']); return true; } catch { return false; }
}
async function powershell(script, env = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'opentv-pwsh-'));
  try {
    const file = join(dir, 'test.ps1');
    writeFileSync(file, `$ErrorActionPreference = 'Stop'\nImport-Module '${join(signingDir, 'Signing.psm1').replaceAll("'", "''")}' -Force\n${script}`);
    const { stdout } = await run(pwsh, ['-NoProfile', '-NonInteractive', '-File', file], { maxBuffer: 1 << 20, env: { ...process.env, ...env } });
    return JSON.parse(stdout.trim().split('\n').at(-1));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('installer verification reads timestamp authorities from config instead of one hard-coded CA', async t => {
  const verify = readFileSync(join(signingDir, 'Verify-Installer.ps1'), 'utf8');
  assert.doesNotMatch(verify, /Timestamping 20\d\d CA|time\.certum\.pl/);
  assert.match(verify, /Test-TimestampIssuer/);
  assert.match(verify, /verify \/pa \/all @timestamp/);
  if (!await havePwsh()) return t.skip('PowerShell 7 is not installed');
  const result = await powershell(`
    $orgs = Get-TimestampOrganizations (Get-SigningConfig)
    function Cert([string]$dn) {
      $req = [Security.Cryptography.X509Certificates.CertificateRequest]::new($dn,
        [Security.Cryptography.RSA]::Create(2048), 'SHA256', [Security.Cryptography.RSASignaturePadding]::Pkcs1)
      $req.CreateSelfSigned([DateTimeOffset]::Now, [DateTimeOffset]::Now.AddDays(1))
    }
    @{
      orgs = @($orgs)
      certum = Test-TimestampIssuer (Cert 'C=PL, O=Asseco Data Systems S.A., CN=Certum Timestamping 2031 CA') $orgs
      digicert = Test-TimestampIssuer (Cert 'C=US, O="DigiCert, Inc.", CN=DigiCert Trusted G4 TimeStamping RSA4096 SHA256 2025 CA1') $orgs
      sectigo = Test-TimestampIssuer (Cert 'C=GB, O=Sectigo Limited, CN=Sectigo Public Time Stamping CA R41') $orgs
      other = Test-TimestampIssuer (Cert 'C=US, O=Example Timestamps, CN=Certum Timestamping 2021 CA') $orgs
      lookalike = Test-TimestampIssuer (Cert 'C=US, O=sectigo limited, CN=Sectigo Public Time Stamping CA R41') $orgs
      none = Test-TimestampIssuer (Cert 'C=PL, CN=Certum Timestamping 2021 CA') $orgs
      missing = Test-TimestampIssuer $null $orgs
    } | ConvertTo-Json -Compress`);
  assert.deepEqual(result.orgs, signingConfig.timestamp.flatMap(server => server.issuerOrganizations));
  assert.deepEqual({ ...result, orgs: undefined }, {
    orgs: undefined, certum: true, digicert: true, sectigo: true, other: false, lookalike: false, none: false, missing: false,
  });
});

test('ssign is pinned by commit and SHA-256 with a cache, a mirror and a verified crates.io fallback', async t => {
  assert.match(signingConfig.ssign.commit, /^[0-9a-f]{40}$/);
  assert.match(signingConfig.ssign.release.sha256, /^[0-9a-f]{64}$/);
  assert.match(signingConfig.ssign.crate.sha256, /^[0-9a-f]{64}$/);
  assert.equal(signingConfig.ssign.crate.url, `https://static.crates.io/crates/ssign/ssign-${signingConfig.ssign.version}.crate`);
  assert.ok(signingConfig.ssign.release.url.endsWith(`/v${signingConfig.ssign.version}/ssign-windows-x86_64.zip`));
  const setup = readFileSync(join(signingDir, 'Setup-Tools.ps1'), 'utf8');
  assert.match(setup, /Install-Ssign -Ssign \$pin -Tools \$tools -Archive \$env:SSIGN_ARCHIVE -Mirror \$env:SSIGN_MIRROR_URL/);
  assert.match(setup, /"cache=\$\(\$install\.CacheUpdated/);
  assert.doesNotMatch(setup, /github\.com|[0-9a-f]{64}/, 'pins live only in signing.json');
  assert.match(readFileSync(join(signingDir, 'Signing.psm1'), 'utf8'), /Invoke-WebRequest [^\n]*-TimeoutSec 30/);
  if (!await havePwsh()) return t.skip('PowerShell 7 is not installed');

  const root = mkdtempSync(join(tmpdir(), 'opentv-ssign-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const hits = {};
  const server = createServer((req, res) => {
    hits[req.url] = (hits[req.url] ?? 0) + 1;
    const file = join(root, 'www', basename(req.url));
    if (!req.url.startsWith('/missing') && existsSync(file)) res.end(readFileSync(file));
    else { res.statusCode = 404; res.end(); }
  });
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const result = await powershell(`
    $Root = $env:OPENTV_TEST_ROOT
    $Base = $env:OPENTV_TEST_BASE
    $www = New-Item -ItemType Directory -Force (Join-Path $Root 'www')
    $stage = New-Item -ItemType Directory -Force (Join-Path $Root 'stage')
    Set-Content -LiteralPath (Join-Path $stage 'ssign.exe') 'release ssign'
    Compress-Archive -Path (Join-Path $stage 'ssign.exe') -DestinationPath (Join-Path $www 'ssign.zip')
    Set-Content -LiteralPath (Join-Path $www 'bad.zip') 'tampered'
    $crate = New-Item -ItemType Directory -Force (Join-Path $stage 'crate/ssign-0.1.12')
    Set-Content -LiteralPath (Join-Path $crate 'Cargo.toml') '[package]'
    function Crate([string]$name, [string]$commit) {
      Set-Content -LiteralPath (Join-Path $crate '.cargo_vcs_info.json') (@{ git = @{ sha1 = $commit }; path_in_vcs = '' } | ConvertTo-Json)
      tar -czf (Join-Path $www $name) -C (Join-Path $stage 'crate') 'ssign-0.1.12'
      if ($LASTEXITCODE) { throw 'tar failed' }
      (Get-FileHash -LiteralPath (Join-Path $www $name) -Algorithm SHA256).Hash.ToLowerInvariant()
    }
    $commit = 'a' * 40
    $crateHash = Crate 'ssign.crate' $commit
    $wrongCommitHash = Crate 'wrong.crate' ('b' * 40)
    $cargo = Join-Path $Root 'cargo.ps1'
    Set-Content -LiteralPath $cargo @'
      $target = $args[$args.IndexOf('--target-dir') + 1]
      if ($args[0] -ne 'build' -or $args -notcontains '--locked' -or $args -notcontains '--release') { exit 3 }
      $bin = Join-Path $target 'release'
      New-Item -ItemType Directory -Force $bin | Out-Null
      Set-Content -LiteralPath (Join-Path $bin ($IsWindows ? 'ssign.exe' : 'ssign')) 'source ssign'
      Set-Content -LiteralPath (Join-Path $target 'cargo-args.txt') ($args -join ' ')
'@
    $zipHash = (Get-FileHash -LiteralPath (Join-Path $www 'ssign.zip') -Algorithm SHA256).Hash.ToLowerInvariant()
    function Config([string]$release, [string]$crateUrl = "$Base/ssign.crate", [string]$sha = $crateHash) {
      @{ version = '0.1.12'; commit = $commit
         release = @{ url = "$Base/$release"; sha256 = $zipHash }
         crate = @{ url = $crateUrl; sha256 = $sha } }
    }
    $n = 0
    function Attempt([hashtable]$ssign, [string]$archive, [string]$mirror = '') {
      $script:n++
      $tools = Join-Path $Root "tools$script:n"
      try {
        $r = Install-Ssign -Ssign $ssign -Tools $tools -Archive $archive -Mirror $mirror -Cargo $cargo -RetryCount 0
        @{ source = $r.Source; cache = $r.CacheUpdated; content = (Get-Content -Raw -LiteralPath $r.Path).Trim()
           name = Split-Path -Leaf $r.Path; dir = (Split-Path -Parent $r.Path) -eq $tools }
      } catch { @{ error = "$_" } }
    }
    $cache = Join-Path $Root 'cache/ssign.zip'
    $out = [ordered]@{}
    $out.download = Attempt (Config 'ssign.zip') $cache
    $out.cached = Attempt (Config 'missing-cached.zip') $cache
    Set-Content -LiteralPath $cache 'poisoned'
    $out.poisoned = Attempt (Config 'ssign.zip') $cache
    $out.mirror = Attempt (Config 'missing.zip') (Join-Path $Root 'cache2/ssign.zip') "$Base/ssign.zip"
    $out.badMirror = Attempt (Config 'missing.zip') (Join-Path $Root 'cache3/ssign.zip') "$Base/bad.zip"
    $out.downMirror = Attempt (Config 'missing.zip') (Join-Path $Root 'cache4/ssign.zip') 'http://127.0.0.1:1/ssign.zip'
    $out.malformedMirror = Attempt (Config 'missing.zip') (Join-Path $Root 'cache8/ssign.zip') 'releases.example/ssign.zip'
    $out.blankMirror = Attempt (Config 'missing.zip') (Join-Path $Root 'cache9/ssign.zip') '   '
    $out.erroraction = & (Get-Module Signing) { $ErrorActionPreference }
    $out.crate = Attempt (Config 'bad.zip') (Join-Path $Root 'cache5/ssign.zip')
    $out.crateCache = Test-Path (Join-Path $Root 'cache5/ssign.zip')
    $out.cargoArgs = (Get-Content -Raw -LiteralPath (Get-ChildItem -Recurse -Filter cargo-args.txt -LiteralPath (Join-Path $Root "tools$n")).FullName).Trim()
    $out.wrongCommit = Attempt (Config 'missing.zip' "$Base/wrong.crate" $wrongCommitHash) (Join-Path $Root 'cache6/ssign.zip')
    $out.tamperedCrate = Attempt (Config 'missing.zip' "$Base/ssign.crate" ('0' * 64)) (Join-Path $Root 'cache7/ssign.zip')
    $out | ConvertTo-Json -Compress -Depth 4`, { OPENTV_TEST_ROOT: root, OPENTV_TEST_BASE: base });

  const exe = { name: 'ssign.exe', dir: true };
  assert.deepEqual(result.download, { source: 'release', cache: true, content: 'release ssign', ...exe });
  assert.deepEqual(result.cached, { source: 'cache', cache: false, content: 'release ssign', ...exe });
  assert.equal(hits['/missing-cached.zip'], undefined, 'a verified cache hit makes no network request');
  assert.deepEqual(result.poisoned, { source: 'release', cache: true, content: 'release ssign', ...exe });
  assert.deepEqual(result.mirror, { source: 'mirror', cache: true, content: 'release ssign', ...exe });
  // A mirror with the wrong bytes is rejected and the verified crates.io source is built instead.
  assert.equal(result.badMirror.source, 'crate');
  assert.equal(result.downMirror.source, 'crate');
  assert.equal(hits['/bad.zip'] >= 1, true);
  // A misconfigured SSIGN_MIRROR_URL must not block the crates.io fallback.
  assert.equal(result.malformedMirror.source, 'crate', JSON.stringify(result.malformedMirror));
  assert.equal(result.blankMirror.source, 'crate', JSON.stringify(result.blankMirror));
  assert.equal(result.erroraction, 'Stop', 'the module stops on non-terminating errors regardless of the caller');
  assert.deepEqual(result.crate, { source: 'crate', cache: false, content: 'source ssign', ...exe });
  assert.equal(result.crateCache, false, 'source builds are never cached as the release ZIP');
  assert.match(result.cargoArgs, /^build --release --locked --manifest-path \S*ssign-0\.1\.12.Cargo\.toml --target-dir \S+$/);
  assert.match(result.wrongCommit.error, /commit/);
  assert.match(result.tamperedCrate.error, /SHA-256/);
});
