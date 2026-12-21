const { execFileSync } = require('node:child_process');
const { cpSync, existsSync, mkdtempSync, realpathSync, renameSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { isAbsolute, join, relative, resolve, sep } = require('node:path');
const { pathToFileURL } = require('node:url');

const { checkBudgets, limits } = require('./budgets.cjs');

// Serialized below to run inside the packaged Electron, including on Windows.
async function checkServer(check, limits, expectedVersion) {
  const { strictEqual } = await import('node:assert');
  const { execFileSync } = await import('node:child_process');
  const { writeFile } = await import('node:fs/promises');
  const { join } = await import('node:path');
  if (process.platform === 'win32') {
    // Exercise the packaged OpenTV.exe Node-API host with no build tools on PATH.
    const binding = { exports: {} };
    process.dlopen(binding, join(process.cwd(), 'app-server', 'desktop-tools.dll'));
    strictEqual(binding.exports.jobBound, true);
    strictEqual(typeof binding.exports.restrictDirectory, 'function');
    strictEqual(typeof binding.exports.registryPath(), 'string');
  }
  const { startServer } = await import(process.argv[1]);
  const server = await startServer({
    host: '127.0.0.1', port: 0, writeRuntimeState: false, projectsDir: join(process.cwd(), 'projects'),
  });
  const headers = { 'X-OpenTV-Token': server.apiToken };
  try {
    check(process.platform + '-packaged', {
      sidecarMs: Math.ceil(performance.now()), sidecarMiB: Math.ceil(process.memoryUsage.rss() / 2 ** 20),
    }, limits);
    const response = await fetch(server.url + '/api/health', { headers, signal: AbortSignal.timeout(5000) });
    const health = await response.json();
    if (!response.ok || health.ok !== true) throw new Error('Sidecar health check failed');
    const tracking = await fetch(server.url + '/api/tracking/config', { headers, signal: AbortSignal.timeout(5000) });
    strictEqual(tracking.status, 200);
    const config = await tracking.json();
    strictEqual(config.locked, true);
    strictEqual(config.enabled, false);
    strictEqual(config.tracert, null);
    console.log('Packaged sidecar telemetry locked off');
    const media = join(process.cwd(), 'app-server', 'media');
    const ext = process.platform === 'win32' ? '.exe' : '';
    strictEqual(health.ffmpegPath, join(media, 'ffmpeg' + ext));
    strictEqual(health.ffprobePath, join(media, 'ffprobe' + ext));

    const resolver = process.platform === 'darwin' ? 'yt-dlp_macos' : process.platform === 'win32' ? 'yt-dlp.exe' : 'yt-dlp_linux';
    const version = execFileSync(join(process.cwd(), 'app-server', 'resolver', resolver),
      ['--ignore-config', '--no-plugin-dirs', '--version'], { encoding: 'utf8', timeout: 30_000 }).trim();
    strictEqual(version, expectedVersion);
    // Unlike health, capabilities also waits for the provider catalogs on cold start.
    const tools = await fetch(server.url + '/api/remake/capabilities', { headers, signal: AbortSignal.timeout(20_000) });
    strictEqual(tools.status, 200);
    const { capabilities } = await tools.json();
    strictEqual(capabilities.ytDlpAvailable, true);
    strictEqual(capabilities.ytDlpAutoSetup, false);

    const { samples } = await (await fetch(server.url + '/api/remake/samples', { headers })).json();
    if (!samples.length) throw new Error('No built-in remake samples');
    for (const sample of samples) {
      const cover = await fetch(server.url + sample.coverUrl, { headers });
      strictEqual(cover.status, 200, sample.coverUrl);
      strictEqual(cover.headers.get('content-type'), 'image/webp', sample.coverUrl);
      const bytes = Buffer.from(await cover.arrayBuffer());
      strictEqual(bytes.toString('ascii', 0, 4), 'RIFF', sample.coverUrl);
      strictEqual(bytes.toString('ascii', 8, 12), 'WEBP', sample.coverUrl);
      const video = await fetch(server.url + sample.videoUrl, { headers });
      strictEqual(video.status, 200, sample.videoUrl);
      const file = join(process.cwd(), 'remake-sample.mp4');
      await writeFile(file, new Uint8Array(await video.arrayBuffer()));
      execFileSync(health.ffmpegPath, [
        '-v', 'error', '-xerror', '-abort_on', 'empty_output', '-f', 'mov', '-i', file,
        '-map', '0:v:0', '-frames:v', '1', '-f', 'null', '-',
      ]);
    }
    console.log('Packaged remake covers and first video frames OK');

    // A valid H.264 stream can still have horizontal bands after vertical scaling.
    // Exercise stitchClips through the real API, then inspect all three planes.
    const post = async (route, body) => {
      const res = await fetch(server.url + route, {
        method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      });
      if (!res.ok) throw new Error(`Smoke POST ${route} failed (${res.status}): ${await res.text()}`);
      return res.json();
    };
    const { project } = await post('/api/projects', { name: 'Scale smoke', aspectRatio: '9:16' });
    const clip = join(project.rootDir, 'black.mkv');
    execFileSync(health.ffmpegPath, [
      '-v', 'error', '-f', 'lavfi', '-i', 'color=c=black:s=320x180:r=24:d=0.5', '-c:v', 'ffv1', clip,
    ]);
    const { asset } = await post(`/api/projects/${project.id}/canvases/${project.activeCanvasId}/stitch?wait=1`, {
      clipPaths: [clip],
    });
    const pixels = 1080 * 1920;
    const frame = execFileSync(health.ffmpegPath, [
      '-v', 'error', '-i', join(project.rootDir, asset.relativePath),
      '-frames:v', '1', '-pix_fmt', 'yuv420p', '-f', 'rawvideo', 'pipe:1',
    ], { maxBuffer: pixels * 2 });
    if (frame.length !== pixels * 3 / 2) throw new Error(`Unexpected frame length: ${frame.length}`);
    for (let i = 0; i < frame.length; i++) {
      const expected = i < pixels ? 16 : 128;
      if (Math.abs(frame[i] - expected) > 4) {
        throw new Error(`Corrupt scaled black frame at byte ${i}: expected ${expected} ±4, got ${frame[i]}`);
      }
    }
    console.log('Packaged black-frame composition OK');

    // The bundle decodes VP8 but has no VP8 encoder. Mux three black VP8 frames
    // (397x219 at 24 fps, libvpx IVF) into WebM with the packaged binary.
    const ivf = Buffer.from(
      'REtJRgAAIABWUDgwjQHbABgAAAABAAAA/////wAAAAC1AAAAAAAAAAAAAADQFACdASqNAdsAAEcIhYWIhYSIAgIABhYE9waB' +
      'ZJ9r25snOHsnOHsnOHsnOHsnOHsnOHsnOHsnOHsnOHsnOHsnOHsnOHsnOHsnOHsnOHsnOHsnOHsnOHsnOHsnOHsnOHsnOHsn' +
      'OHsnOHsnOHsnOHsnOHsnOHsnOHsnOHsnOHsnOHsnOHsnOHsnOHsnOHsnOHsnOHsnOHsnOHsnOHsnOHsnOHsnOHsnOHsnOHsn' +
      'OHsigP7/q1CAHAAAAAEAAAAAAAAAEQMABRCsABgAGFgv9AAIgAQCB8b0TYTj/jgAABwAAAACAAAAAAAAABEDAAUQrAAYABhY' +
      'L/QACIAEAgfG9E2E4/44AAA=',
      'base64',
    );
    const webm = execFileSync(health.ffmpegPath, [
      '-v', 'error', '-f', 'ivf', '-i', 'pipe:0', '-c:v', 'copy', '-f', 'webm', 'pipe:1',
    ], { input: ivf });
    const form = new FormData();
    form.append('file', new Blob([webm], { type: 'video/webm' }), 'move.webm');
    form.append('transcodeToMp4', '1');
    const upload = await fetch(server.url + `/api/projects/${project.id}/assets?wait=1`, {
      method: 'POST', headers, body: form,
    });
    strictEqual(upload.status, 201);
    const { asset: recording } = await upload.json();
    strictEqual(recording.mimeType, 'video/mp4');
    strictEqual(recording.relativePath.endsWith('.mp4'), true);
    const mp4 = join(project.rootDir, recording.relativePath);
    execFileSync(health.ffmpegPath, [
      '-v', 'error', '-xerror', '-abort_on', 'empty_output', '-f', 'mov', '-i', mp4,
      '-map', '0:v:0', '-f', 'null', '-',
    ]);
    const probe = execFileSync(health.ffprobePath, [
      '-v', 'error', '-show_entries', 'stream=codec_name,width,height,pix_fmt,r_frame_rate', '-of', 'json', mp4,
    ]);
    const [video] = JSON.parse(probe).streams;
    strictEqual(video.codec_name, 'h264');
    strictEqual(video.width, 1280);
    strictEqual(video.height, 706);
    strictEqual(video.pix_fmt, 'yuv420p');
    strictEqual(video.r_frame_rate, '24/1');
    console.log('Packaged WebM upload and MP4 decode OK (397x219 VP8 -> 1280x706 H.264, 24 fps)');
  } finally {
    await server.close();
  }
}

function smoke(executable, resources) {
  const home = mkdtempSync(join(tmpdir(), 'opentv sidecar-'));
  try {
    // Keep module resolution away from the checkout's node_modules, even with a custom TMPDIR.
    const location = relative(realpathSync.native(join(__dirname, '../..')), realpathSync.native(home));
    if (!isAbsolute(location) && location.split(sep)[0] !== '..') {
      throw new Error('Packaged smoke tests need a temporary directory outside the checkout');
    }
    const sidecar = join(home, 'app-server');
    cpSync(join(resources, 'app-server'), sidecar, { recursive: true });
    const checks = [
      ['server/index.mjs', `await (${checkServer})(${checkBudgets}, ${JSON.stringify(limits)}, ${JSON.stringify(require('../../shared/yt-dlp.json').version)});`],
      ['mcp/index.mjs', 'await import(process.argv[1])'],
    ];
    for (const [entry, script] of checks) {
      const url = pathToFileURL(join(sidecar, entry)).href;
      execFileSync(executable, ['--input-type=module', '--eval', script, url], {
        cwd: home,
        env: {
          PATH: '', HOME: home, USERPROFILE: home, TMPDIR: home, TEMP: home, TMP: home,
          LD_LIBRARY_PATH: process.env.LD_LIBRARY_PATH, SystemRoot: process.env.SystemRoot,
          ELECTRON_RUN_AS_NODE: '1', OPENTV_TELEMETRY: '0', DO_NOT_TRACK: '1', OPENTV_DESKTOP_APP: '1',
        },
        // The MCP stdio transport should see EOF immediately.
        stdio: ['ignore', 'inherit', 'inherit'],
        timeout: 60000,
      });
      console.log(`Packaged ${entry} OK`);
    }
  } finally {
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

function smokeMac(app) {
  const root = join(app, 'Contents');
  // Also run the full sidecar and MCP smoke through the pre-upgrade command.
  const { LEGACY_MAC_HELPERS } = require('../../shared/brand.ts');
  for (const helper of LEGACY_MAC_HELPERS) {
    const binary = join(root, 'Frameworks', helper + '.app', 'Contents', 'MacOS', helper);
    smoke(binary, join(root, 'Resources'));
  }
}

// electron-builder afterPack, before signing.
module.exports = async ({ appOutDir, electronPlatformName, packager }) => {
  const product = packager.appInfo.productFilename;
  const executable = electronPlatformName === 'darwin' ? product + '.app'
    : electronPlatformName === 'win32' ? product + '.exe' : packager.executableName;
  await require('./security.cjs').harden(join(appOutDir, executable), electronPlatformName);
  require('./smoke-pi.cjs')({ appOutDir, electronPlatformName, packager });
  if (electronPlatformName === 'darwin') {
    const app = join(appOutDir, product + '.app');
    await require('./mac-helpers.cjs')(app, packager.appInfo.productName);
    // Apple scans nested archives. Drop only the two prebuilt iOS test tools,
    // keeping all OpenH264 build sources and notices for offline rebuilds.
    const archive = join(app, 'Contents/Resources/app-server/media/sources/openh264-source.tar.gz');
    if (existsSync(archive)) {
      const filtered = archive + '.filtered';
      const ios = 'openh264-*/autotest/performanceTest/ios';
      // macOS bsdtar reads @archive directly without extracting to disk.
      execFileSync('tar', ['-czf', filtered, '--exclude', ios + '/fruitstrap',
        '--exclude', ios + '/iFileTransfer', '@' + archive]);
      renameSync(filtered, archive);
    }
    return smokeMac(app);
  }
  smoke(join(appOutDir, executable), join(appOutDir, 'resources'));
};

// Recheck the signed macOS bundle in the candidate workflow.
if (require.main === module) smokeMac(resolve(process.argv[2]));
