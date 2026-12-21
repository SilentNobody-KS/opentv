const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { lstat, readFile, writeFile } = require('node:fs/promises');
const { join, dirname } = require('node:path');
const { execFileSync } = require('node:child_process');
const { flipFuses, getCurrentFuseWire, FuseVersion, FuseV1Options: option } = require('@electron/fuses');
const { parsePlistFile, savePlistFile } = require('app-builder-lib/out/util/plist.js');
const { readAsarHeader } = require('app-builder-lib/out/asar/asar.js');

const transport = { NSAllowsArbitraryLoads: false, NSAllowsLocalNetworking: true };
// OpenSkydive (#428) records voice commands and captures the screen, so the app
// holds the audio-input entitlement and needs those two descriptions; macOS
// terminates an app that requests either without one. It sends no Apple Events.
const usage = name => 'NS' + name + 'UsageDescription';
const unusedPermissions = ['BluetoothAlways', 'BluetoothPeripheral', 'Camera', 'AppleEvents'].map(usage);
const requiredPermissions = ['Microphone', 'ScreenCapture'].map(usage);

const policy = {
  [option.EnableNodeOptionsEnvironmentVariable]: false,
  [option.EnableNodeCliInspectArguments]: false,
  [option.EnableEmbeddedAsarIntegrityValidation]: true,
  [option.OnlyLoadAppFromAsar]: true,
  [option.GrantFileProtocolExtraPrivileges]: false,
};

const longPaths = '<longPathAware xmlns="http://schemas.microsoft.com/SMI/2016/WindowsSettings">true</longPathAware>';

function appManifest(resources) {
  const entry = resources.entries.find(item => item.type === 24 && item.id === 1);
  assert.ok(entry, 'Missing Windows application manifest');
  return entry;
}

// Electron 43 has separate asmv3:windowsSettings blocks for DPI and window
// filtering. Preserve the rest of the manifest and refuse unexpected drift.
async function enableLongPaths(binary) {
  const { NtExecutable, NtExecutableResource } = require('resedit');
  const exe = NtExecutable.from(await readFile(binary));
  const resources = NtExecutableResource.from(exe);
  const entry = appManifest(resources);
  const xml = Buffer.from(entry.bin).toString('utf8');
  if (xml.includes(longPaths)) return;
  assert.doesNotMatch(xml, /longPathAware/);
  const end = '</asmv3:windowsSettings>';
  assert.ok(xml.includes(end), 'Missing Windows settings');
  entry.bin = Buffer.from(xml.replace(end, longPaths + end));
  resources.outputResource(exe);
  await writeFile(binary, Buffer.from(exe.generate()));
}

async function checkIntegrity(binary, mac) {
  const resources = mac ? join(binary, 'Contents/Resources') : join(dirname(binary), 'resources');
  const { header } = await readAsarHeader(join(resources, 'app.asar'));
  const digest = createHash('sha256').update(header).digest('hex');
  if (mac) {
    const plist = await parsePlistFile(join(binary, 'Contents/Info.plist'));
    assert.deepEqual(plist.NSAppTransportSecurity, transport);
    for (const key of unusedPermissions) assert.ok(!(key in plist), key);
    for (const key of requiredPermissions) assert.ok(typeof plist[key] === 'string' && plist[key].trim(), key);
    assert.deepEqual(plist.ElectronAsarIntegrity?.['Resources/app.asar'], { algorithm: 'SHA256', hash: digest });
  } else {
    const { NtExecutable, NtExecutableResource } = require('resedit');
    // Only parse resources here. SignTool independently verifies the installed signature.
    const executable = NtExecutable.from(await readFile(binary), { ignoreCert: true });
    const table = NtExecutableResource.from(executable);
    assert.ok(Buffer.from(appManifest(table).bin).toString('utf8').includes(longPaths), 'Missing longPathAware');
    const resource = table.entries.find(
      entry => entry.type === 'INTEGRITY' && entry.id === 'ELECTRONASAR');
    assert.ok(resource, 'Missing embedded Windows ASAR integrity');
    const entries = JSON.parse(Buffer.from(resource.bin).toString('utf8'));
    assert.deepEqual(entries.find(entry => entry.file === 'resources\\app.asar'),
      { file: 'resources\\app.asar', alg: 'SHA256', value: digest });
  }
}

// Electron first ships electron_wer.dll in 45. Builder renames it alongside
// the executable. Verify the pair both before signing and after NSIS install.
async function checkWindowsWer(binary, version = require('electron/package.json').version) {
  if (parseInt(version, 10) < 45) return;
  assert.match(binary, /\.exe$/i);
  const helper = binary.replace(/\.exe$/i, '_wer.dll');
  const info = await lstat(helper);
  assert.ok(info.isFile() && info.size > 0, 'Invalid Windows crash helper ' + helper);
}

async function verify(binary, platform = process.platform) {
  if (platform === 'win32') await checkWindowsWer(binary);
  const wire = await getCurrentFuseWire(binary);
  assert.equal(wire.version, FuseVersion.V1);
  for (const [id, enabled] of Object.entries({ ...policy, [option.RunAsNode]: true })) {
    assert.equal(wire[id], (enabled ? '1' : '0').charCodeAt(0), option[id]);
  }
  if (platform === 'darwin' || platform === 'win32') await checkIntegrity(binary, platform === 'darwin');
}

// Official x64 Electron ships unsigned while arm64 ships ad-hoc signed. Re-signing an
// unsigned framework fails on its unsigned nested helpers, so keep it unsigned.
function isSigned(path, run = execFileSync) {
  try {
    run('codesign', ['--display', path], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

async function harden(binary, platform, run = execFileSync) {
  const framework = join(binary, 'Contents/Frameworks/Electron Framework.framework');
  const adHoc = platform === 'darwin' && isSigned(framework, run);
  if (platform === 'darwin') {
    const file = join(binary, 'Contents/Info.plist');
    const plist = await parsePlistFile(file);
    plist.NSAppTransportSecurity = transport;
    for (const key of unusedPermissions) delete plist[key];
    await savePlistFile(file, plist);
  }
  if (platform === 'win32') await enableLongPaths(binary);
  await flipFuses(binary, { version: FuseVersion.V1, ...policy });
  if (adHoc) {
    // The pre-sign smoke launches the Helper on Apple Silicon. Repair the modified
    // framework's ad-hoc signature only. Builder signs the full bundle afterwards.
    run('codesign', ['--force', '--sign', '-', framework]);
  }
  await verify(binary, platform);
}

module.exports = { harden, verify, checkIntegrity, checkWindowsWer };
// The candidate job runs this CLI after signing. The before-sign hook calls
// verify() directly and must not require a Developer ID.
async function verifyInstalled(binary) {
  await verify(binary);
  if (process.platform !== 'darwin' || !process.env.APPLE_TEAM_ID) return;
  const team = process.env.APPLE_TEAM_ID;
  assert.match(team, /^[A-Z0-9]{10}$/);
  const { verifyMacResolver } = await import('./mac-resolver.mjs');
  const requirement = 'anchor apple generic and certificate leaf[field.1.2.840.113635.100.6.1.13] exists' +
    ' and certificate leaf[subject.OU] = "' + team + '"';
  await verifyMacResolver(join(binary, 'Contents/Resources/app-server/resolver'), requirement);
}
if (require.main === module) verifyInstalled(process.argv[2]).catch(error => { console.error(error); process.exitCode = 1; });
