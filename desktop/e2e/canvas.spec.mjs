import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join, resolve } from 'node:path';
import { checkPricing } from './pricing.mjs';
import { test, missing, platform, version } from './fixture.mjs';

const model = 'local/minimax-h3-fl2va';
const prompt = 'A slow camera pan over the sea';

test('pricing, help, canvas save, local generation and MP4 export', async ({ desktop }) => {
  test.skip(missing, 'Generation requires FFmpeg');
  const { home } = desktop;
  const screenshots = resolve(process.env.OPENTV_E2E_SCREENSHOTS || test.info().outputDir);
  await mkdir(screenshots, { recursive: true });
  let page, video, step;
  let generated = false;
  // Same SGLang protocol as tests/local-h3.test.ts. Only the upstream model is simulated.
  const provider = createServer((req, res) => {
    if (req.method === 'POST' && req.url === '/v1/videos' && video) {
      generated = true;
      req.resume();
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ data: [{ b64_json: video }] }));
    } else {
      res.writeHead(404).end();
    }
  });
  const start = name => {
    step = name;
  };
  const capture = async () => {
    await page.screenshot({ path: join(screenshots, `${platform}-${step}.png`), animations: 'disabled' });
  };
  try {
    start('launch');
    await new Promise((resolve, reject) => provider.once('error', reject).listen(0, '127.0.0.1', resolve));
    const session = await desktop.start({
      settings: { defaultModels: { video: model } },
      providers: [{
        id: 'local-minimax-h3', kind: 'local-video', name: 'Local MiniMax H3', enabled: true,
        baseUrl: `http://127.0.0.1:${provider.address().port}`, notes: 'engine=sglang', defaultVideoModel: model,
      }],
    });
    page = session.page;
    const { ui, health } = session;
    await capture();

    start('pricing');
    await checkPricing(page, capture);

    start('help');
    // The native menu checks run in shell.spec.mjs.
    // Windows uses a hidden title bar. Exercise the actual in-window Help and update entries.
    await ui('sidebar-user-btn').click();
    await ui('locale-zh-btn').click();
    await ui('sidebar-settings-btn').click();
    await ui('settings-nav-help').getByText('帮助', { exact: true }).click();
    await page.getByRole('heading', { name: '帮助', exact: true }).waitFor();
    await capture();

    start('about');
    await ui('settings-nav-about').click();
    const hero = page.locator('.otv-sc-about-hero');
    await hero.getByRole('button', { name: /检查更新|Check for Updates/ }).waitFor();
    assert.equal(await hero.locator('.otv-sc-pill').innerText(), 'v' + version);
    await capture();
    await ui('settings-go-back').click();

    start('create');
    await ui('new-canvas-card').click();
    const rail = page.locator('.otv-rail');
    await rail.waitFor();
    await capture();

    start('save');
    await rail.getByRole('button', { name: /^(Add|添加节点)$/ }).click();
    await page.locator('.otv-menu-node-item').getByText(/^(Video|视频)$/).click();
    await page.locator('.react-flow__node').click();
    await ui('dock-modes-btn').click();
    await ui('dock-modes-popover').getByText(/Text to Video|文生视频/).click();
    // The initial catalog can still be loading when the mode changes.
    await ui('dock-models-btn').click();
    await page.locator('.otv-model-row').filter({ has: page.getByText(model, { exact: true }) }).click();
    const input = page.locator('.otv-dock-prompt-input');
    await input.click();
    const [response] = await Promise.all([
      page.waitForResponse(r => r.request().method() === 'PUT' && r.url().includes('/canvases/') &&
        r.request().postData()?.includes(prompt)),
      page.keyboard.insertText(prompt),
    ]);
    assert.ok(response.ok());
    const { canvas } = await response.json();
    assert.equal(canvas.nodes[0].data.prompt, prompt);
    assert.equal(canvas.nodes[0].data.model, model);
    await capture();

    start('reopen');
    await ui('tab-home-btn').click();
    await ui('nav-projects').click();
    await ui('projects-view').waitFor();
    await page.reload();
    await ui('project-card-' + canvas.projectId).click();
    await page.locator('.react-flow__node').click();
    await input.getByText(prompt, { exact: true }).waitFor();
    await capture();

    start('generate');
    const clip = join(home, 'sample.mp4');
    execFileSync(health.ffmpegPath, [
      '-v', 'error', '-f', 'lavfi', '-i', 'color=c=teal:s=320x180:r=24:d=1',
      '-c:v', 'libopenh264', '-pix_fmt', 'yuv420p', clip,
    ]);
    video = await readFile(clip, 'base64');
    await ui('dock-run-btn').click();
    // The canvas shows a poster until the user requests playback.
    const stage = page.locator('.react-flow__node .otv-video-stage');
    await stage.hover();
    await stage.getByRole('button', { name: /^(播放|Play)$/ }).click();
    await page.waitForFunction(() => document.querySelector('.react-flow__node video')?.readyState >= 2);
    assert.ok(generated, 'Expected a request to the local SGLang fixture');
    await capture();

    start('export');
    await ui('export-settings-btn').click();
    // A candidate uses its own persistent partition. Playwright only sets the
    // download policy for the default browser context when attaching via CDP.
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Page.setDownloadBehavior', { behavior: 'allow', downloadPath: home });
    const [download] = await Promise.all([
      page.waitForEvent('download', { timeout: 90000 }),
      ui('export-confirm').click(),
    ]);
    await ui('export-download').waitFor({ timeout: 60000 });
    assert.equal(await download.failure(), null);
    const file = join(home, download.suggestedFilename());
    const probe = execFileSync(health.ffprobePath, [
      '-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=codec_name', '-of', 'json', file,
    ]);
    assert.equal(JSON.parse(probe).streams[0].codec_name, 'h264');
    await page.waitForFunction(() => document.querySelector('.otv-export-preview video')?.readyState >= 2);
    await capture();
    await session.stop();
  } finally {
    provider.close();
  }
});
