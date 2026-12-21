const { execFileSync } = require('node:child_process');
const { cpSync, mkdtempSync, realpathSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { isAbsolute, join, relative, resolve, sep } = require('node:path');
const { pathToFileURL } = require('node:url');

function smokeMac(app) {
  const root = join(app, 'Contents');
  const helper = require('../package.json').productName + ' Helper';
  const binary = join(root, 'Frameworks', helper + '.app', 'Contents', 'MacOS', helper);
  smoke(binary, join(root, 'Resources'));
}

function smoke(executable, resources) {
  const home = mkdtempSync(join(tmpdir(), 'opentv pi-'));
  try {
    // A checkout-local TMPDIR would let missing dependencies resolve from the repo.
    const location = relative(realpathSync(join(__dirname, '../..')), realpathSync(home));
    if (!isAbsolute(location) && location.split(sep)[0] !== '..') {
      throw new Error('Packaged smoke tests need a temporary directory outside the checkout');
    }
    const sidecar = join(home, 'app-server');
    cpSync(join(resources, 'app-server'), sidecar, { recursive: true });
    const options = {
      cwd: home,
      env: {
        PATH: '', HOME: home, USERPROFILE: home, TMPDIR: home, TEMP: home, TMP: home,
        LD_LIBRARY_PATH: process.env.LD_LIBRARY_PATH,
        SystemRoot: process.env.SystemRoot, ELECTRON_RUN_AS_NODE: '1', OPENTV_TELEMETRY: '0', DO_NOT_TRACK: '1',
      },
      // MCP starts its stdio transport on import. Give it EOF immediately.
      stdio: ['ignore', 'inherit', 'inherit'],
      timeout: 30000,
    };
    for (const entry of ['server/index.mjs', 'mcp/index.mjs', 'server/agents/pi-smoke.mjs']) {
      // Import by URL so server/index does not treat itself as the CLI and listen.
      const url = pathToFileURL(join(sidecar, entry)).href;
      const script = entry === 'server/agents/pi-smoke.mjs'
        ? 'await (await import(process.argv[1])).runPiSmoke()'
        : 'await import(process.argv[1])';
      execFileSync(executable, ['--input-type=module', '--eval', script, url], options);
      console.log(`Packaged ${entry} OK`);
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

// electron-builder afterPack, before signing.
module.exports = ({ appOutDir, electronPlatformName, packager }) => {
  const product = packager.appInfo.productFilename;
  if (electronPlatformName === 'darwin') return smokeMac(join(appOutDir, product + '.app'));
  const binary = electronPlatformName === 'win32' ? product + '.exe' : packager.executableName;
  smoke(join(appOutDir, binary), join(appOutDir, 'resources'));
};

// Recheck the signed macOS bundle in the candidate workflow.
if (require.main === module) smokeMac(resolve(process.argv[2]));
