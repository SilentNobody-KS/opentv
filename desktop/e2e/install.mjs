import { telemetryOff, verifyTelemetry } from '../scripts/smoke-telemetry.mjs';
import { installedTests } from '../scripts/installed-tests.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { detach, installMacBundle, json, readRuntime, installationDirectory, until, verifyInstalledWindow } from './lifecycle.mjs';
import { fileURLToPath } from 'node:url';
import { launchPackaged } from './launch.mjs';
import security from '../scripts/security.cjs';
import { alive, launchOptions, version } from './fixture.mjs';
import { windowTool } from './window.mjs';

export const desktop = fileURLToPath(new URL('../', import.meta.url));
export const win = process.platform === 'win32';
export const reports = resolve(process.env.OPENTV_E2E_REPORTS || join(desktop, '../.e2e-artifacts/desktop'));
export async function installation(installer, legacy = false) {
  assert.ok(win || process.platform === 'darwin');
  assert.equal(process.env.OPENTV_DISPOSABLE_USER, '1', 'Use an empty, disposable OS account');
  await mkdir(reports, { recursive: true });
  const work = await installationDirectory();
  const parent = join(work, '安装 测试');
  let root = win ? join(parent, 'OpenTV') : undefined;
  const executable = () => root && join(root, win ? 'OpenTV.exe' : 'Contents/MacOS/OpenTV');
  function windows(action, pid, packagePath = installer) {
    execFileSync('pwsh', ['-NoProfile', '-File', join(desktop, 'e2e/windows.ps1'), action,
      '-Root', root, '-Report', reports, '-Installer', packagePath, ...(pid ? ['-Sidecar', String(pid)] : [])],
    { stdio: action === 'VerifyUpdate' ? 'pipe' : 'inherit', timeout: 180_000 });
  }
  async function install(overwrite = false) {
    await mkdir(parent, { recursive: true });
    if (win) {
      if (!overwrite) windows('Preflight');
      windows(overwrite ? 'Overwrite' : 'Install');
    } else {
      const mount = join(work, 'mount');
      execFileSync('hdiutil', ['attach', '-readonly', '-nobrowse', '-mountpoint', mount, installer]);
      try {
        root = await installMacBundle(mount, parent, { legacy, root, overwrite });
      } finally {
        await detach(mount);
      }
    }
    assert.ok(existsSync(executable()));
  }
  async function remove() {
    if (win) windows('Uninstall');
    else await rm(root, { recursive: true });
    assert.ok(!existsSync(root));
  }
  return { work, get root() { return root; }, get executable() { return executable(); }, windows, install, remove };
}

export async function seedProject(origin, apiToken) {
  async function save(path, method, data) {
    const result = await fetch(origin + '/api/projects' + path, {
      method, headers: { ...(apiToken && { 'X-OpenTV-Token': apiToken }), Origin: origin, 'Content-Type': 'application/json' },
      body: JSON.stringify(data), signal: AbortSignal.timeout(15_000),
    });
    assert.ok(result.ok, method + ' returned ' + result.status);
    return result.json();
  }
  const { project } = await save('', 'POST', { name: 'Install lifecycle' });
  const { canvas } = await save('/' + project.id + '/canvases/' + project.activeCanvasId, 'PUT',
    { name: '编辑 last save', viewport: { x: 10, y: 20, zoom: 1.2 } });
  assert.equal(canvas.name, '编辑 last save');
  return { project, canvas };
}

export async function verifyProject({ project, canvas }, config, origin, apiToken) {
  const saved = origin
    ? (await (await fetch(origin + '/api/projects/' + project.id, { headers: apiToken ? { 'X-OpenTV-Token': apiToken } : {}, signal: AbortSignal.timeout(5000) })).json()).activeCanvas
    : await json(join(project.rootDir, 'canvases', canvas.id + '.canvas.json'));
  assert.equal(saved.id, canvas.id);
  assert.equal(saved.name, canvas.name);
  assert.deepEqual(saved.viewport, canvas.viewport);
  assert.equal((await json(config)).settings.locale, 'en-US');
}

async function smoke(installer) {
  const isPublic = process.argv.includes('--public');
  const target = await installation(installer);
  const { work, install, remove } = target;
  const { config, ...options } = launchOptions(target.executable, join(work, 'profile'));
  const { env } = options;
  for (const dir of [dirname(config), env.APPDATA, env.LOCALAPPDATA]) await mkdir(dir, { recursive: true });
  await writeFile(config, JSON.stringify({ settings: { locale: 'en-US', ...telemetryOff } }));
  let seed;
  async function launch(overwriteRunning = false) {
    const { child, page, close } = await launchPackaged(options);
    try {
      await verifyInstalledWindow(page, {
        version, projectsDir: env.OPENTV_PROJECTS_DIR,
        windows: win ? target.windows : undefined, isPublic,
      });
      const origin = new URL(page.url()).origin;
      const runtime = await readRuntime(env.OPENTV_RUNTIME_PATH, origin);
      await verifyTelemetry(runtime, config);
      const { apiToken } = runtime;
      seed ??= await seedProject(origin, apiToken);
      await verifyProject(seed, config, origin, apiToken);
      if (overwriteRunning) {
        const { pid } = await readRuntime(env.OPENTV_RUNTIME_PATH, origin);
        await install(true);
        await until(() => assert.ok(!alive(pid) && child.exitCode !== null));
      }
    } finally {
      await close();
    }
  }
  try {
    // Compile the macOS window helper once and share it with the Playwright run.
    if (!win) {
      const started = Date.now();
      await windowTool();
      console.log('Window helper ready in ' + (Date.now() - started) + ' ms');
    }
    await install();
    const { executable } = target;
    options.executablePath = executable;
    if (!isPublic) {
      await security.verify(win ? executable : target.root);
      if (win) target.windows('Rollback');
    }
    await launch();
    await install(true);
    await launch(win);
    if (win) await launch();
    // The public baseline can predate current menu and dialog labels.
    const filter = isPublic ? ['packaged.spec.mjs'] : [];
    execFileSync(process.execPath, installedTests(filter), {
      cwd: desktop, stdio: 'inherit',
      env: {
        ...process.env, OPENTV_E2E_EXE: executable, OPENTV_E2E_REPORTS: reports,
        OPENTV_E2E_PUBLIC_VERSION: isPublic ? version : '',
      },
    });
  } finally {
    if (target.executable && existsSync(target.executable)) await remove();
    if (seed) await verifyProject(seed, config);
    if (!target.root || !existsSync(target.root)) await rm(work, { recursive: true, force: true });
  }
}

if (import.meta.main) await smoke(resolve(process.argv[2]));
