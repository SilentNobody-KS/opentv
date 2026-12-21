import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { parse } from 'yaml';
import { BRAND } from '../shared/brand.ts';
import {
  channelFeed, channelObjects, compareVersions, compatFeedAssetName, compatPayloadPairs,
  isLatestRelease, latestAliasNames, rollout, stagingPercentage,
} from '../scripts/release/channel.ts';
import { checkInstalledClients } from '../scripts/release/compatibility.ts';
import { buildCard, send } from '../scripts/release/feishu-release-card.ts';
import { completeRelease, installerNotes, moveLatest, promotionTarget, rollbackTag, updateNotes } from '../scripts/release/github.ts';
import { inspectRelease, plan, platforms, sums, verify } from '../scripts/release/manifest.ts';
import { existingChannel, fixture, githubRelease, installers, temp } from './helpers/release-archive.ts';
import { updatePointers } from '../scripts/release/pointers.ts';
import { installScriptKey, latestKey, publish, type Store } from '../scripts/release/r2.ts';

const mirror = 'https://mirror.example.invalid/downloads';
const stableDownloads = platforms.filter(p => !p.optional).flatMap(({ id, suffix }) =>
  latestAliasNames('stable', id, suffix).map(name => 'latest/' + name));

test('desktop candidates default to signed and notarized Mac builds with Intel and Linux opt-in', () => {
  const workflow = new URL('../.github/workflows/desktop-candidate.yml', import.meta.url);
  const { inputs } = parse(readFileSync(workflow, 'utf8')).on.workflow_dispatch;
  assert.equal(inputs.sign.default, true);
  assert.equal(inputs.notarize.default, true);
  assert.equal(inputs.mac_arm64_runner.default, 'macos-15');
  assert.deepEqual(inputs.mac_arm64_runner.options, ['opentv-macos-arm64', 'blacksmith-6vcpu-macos-15', 'macos-15', 'macos-26']);
  assert.equal(inputs.include_mac_x64.default, false);
  assert.equal(inputs.include_linux.default, false);
});

test('uses the tag for paths and the original filenames for every verified asset', async t => {
  const dir = temp(t);
  const names = [...installers, 'latest-mac.yml', 'OpenDesign-TV-0.1.0-mac-arm64.zip.blockmap'];
  const { release, checksums } = fixture(names);
  const manifest = plan(release);
  assert.equal(latestKey(manifest), 'opentv/desktop/test/latest.json');
  assert.equal(manifest.files[0].url, 'https://releases.open-design.ai/opentv/desktop/test/0.1.0-test.1/' + names[0]);
  for (const name of names) writeFileSync(join(dir, name), name);
  writeFileSync(join(dir, sums), checksums);
  await verify(manifest, dir);
  const incomplete = fixture(names, 3);
  writeFileSync(join(dir, sums), incomplete.checksums);
  await assert.rejects(verify(plan(incomplete.release), dir), /Missing checksum/);
  writeFileSync(join(dir, names[0]), names[0].toUpperCase());
  await assert.rejects(verify(manifest, dir), /GitHub asset mismatch/);
});

test('verifies a release without Linux and only shows available downloads', async t => {
  const dir = temp(t);
  const names = installers.filter(name => !name.endsWith('.AppImage'));
  const { release, checksums } = fixture(names);
  const manifest = plan(release);
  for (const name of names) writeFileSync(join(dir, name), name);
  writeFileSync(join(dir, sums), checksums);
  await verify(manifest, dir);

  for (const synced of [true, false]) {
    const { card } = buildCard(manifest, synced, null, undefined, mirror);
    const buttons = card.body.elements.filter(e => 'behaviors' in e);
    assert.deepEqual(buttons.map(b => b.behaviors[0].default_url.split('/').at(-1)), names);
    const text = JSON.stringify(card);
    for (const name of names) assert.ok(text.includes(`${mirror}/prerelease/${manifest.version}/${name}`));
    assert.doesNotMatch(text, /install\.sh|curl/);
    assert.doesNotMatch(text, /linux|AppImage|chmod/i);
  }
});

test('allows test channel to omit mac-x64 while keeping it required for stable', async t => {
  const dir = temp(t);
  const armAndWin = installers.filter(name => !name.includes('mac-x64') && !name.endsWith('.AppImage'));
  const { release, checksums } = fixture(armAndWin);
  const testManifest = plan(release);
  for (const name of armAndWin) writeFileSync(join(dir, name), name);
  writeFileSync(join(dir, sums), checksums);
  await verify(testManifest, dir);
  for (const synced of [true, false]) {
    const { card } = buildCard(testManifest, synced, null, undefined, mirror);
    const text = JSON.stringify(card);
    for (const name of armAndWin) assert.ok(text.includes(`${mirror}/prerelease/${testManifest.version}/${name}`));
    assert.doesNotMatch(text, /Intel|mac-x64/i);
  }
  assert.throws(() => plan({ ...release, tag_name: 'v0.1.0', prerelease: false }), /mac-x64/);
});

test('includes signed Mac ZIPs in checksum verification without adding download buttons', async t => {
  const dir = temp(t);
  const zips = ['OpenDesign-TV-0.1.0-mac-arm64.zip', 'OpenDesign-TV-0.1.0-mac-x64.zip'];
  const names = [...installers, ...zips];
  const { release, checksums } = fixture(names);
  const manifest = plan(release);
  for (const name of names) writeFileSync(join(dir, name), name);
  writeFileSync(join(dir, sums), checksums);
  await verify(manifest, dir);
  assert.deepEqual(manifest.files.filter(f => f.name.endsWith('.zip')).map(f => f.name), zips);
  assert.equal(buildCard(manifest, false).card.body.elements.filter(e => e.tag === 'button').length, 4);
  assert.equal(buildCard(manifest, true).card.body.elements.filter(e => e.tag === 'button').length, 4);
  const missingZip = fixture(names, names.length - 1);
  writeFileSync(join(dir, sums), missingZip.checksums);
  await assert.rejects(verify(plan(missingZip.release), dir), /Missing checksum: OpenDesign-TV-0.1.0-mac-x64.zip/);
});

test('rejects incomplete, ambiguous and unsafe releases', () => {
  const { release } = fixture();
  assert.throws(() => plan({ ...release, draft: true }));
  assert.throws(() => plan({ ...release, tag_name: 'v1.0.0/../../' }));
  for (const id of ['mac-arm64', 'win-x64']) {
    const missing = installers.filter(name => !name.includes(id));
    assert.throws(() => plan(fixture(missing).release), new RegExp(id));
  }
  const missingMacIntel = installers.filter(name => !name.includes('mac-x64'));
  assert.throws(() => plan({ ...fixture(missingMacIntel).release, tag_name: 'v0.1.0', prerelease: false }), /mac-x64/);
  assert.throws(() => plan(fixture([...installers, 'OpenDesign-TV-other-mac-x64.dmg']).release), /mac-x64/);
  assert.throws(() => plan(fixture([...installers, 'OpenDesign-TV-other-linux-x86_64.AppImage']).release), /linux-x64/);
  assert.throws(() => plan(fixture([...installers, '../latest.yml']).release), /Invalid/);
  assert.throws(() => plan(fixture([...installers, installers[0]]).release), /Duplicate/);
  release.assets[0].digest = '';
  assert.throws(() => plan(release), /digest/);
});

// Published release after GitHub cleanup. The checked-in draft has different upgrade instructions.
const snapshot = readFileSync(new URL('./fixtures/release-v0.1.1.json', import.meta.url), 'utf8');
const published: Parameters<typeof inspectRelease>[0] & { body: string } = JSON.parse(snapshot);
const releaseBody = published.body;
const stableManifest = inspectRelease(published);
const testEnv = process.env;
const cardEnv = { GITHUB_REPOSITORY: 'nexu-io/renamed' };
const releasesUrl = `https://github.com/${cardEnv.GITHUB_REPOSITORY}/releases`;
const releaseUrl = releasesUrl + '/tag/v0.1.1';

test('Feishu release and installer links follow valid repository names and reject malformed paths', () => {
  for (const GITHUB_REPOSITORY of ['example.io/desktop-test_2', undefined, '', 'org/repo/extra', 'org/repo?x', './repo', '../repo', 'org/.', 'org/..']) {
    const expected = GITHUB_REPOSITORY === 'example.io/desktop-test_2' ? GITHUB_REPOSITORY : BRAND.repositorySlug;
    const releases = `https://github.com/${expected}/releases`;
    const { card } = buildCard(stableManifest, false, null, undefined, undefined, { GITHUB_REPOSITORY });
    const buttons = card.body.elements.filter(element => 'behaviors' in element);
    assert.ok(buttons.length);
    for (const button of buttons) {
      assert.ok(button.behaviors[0].default_url.startsWith(`${releases}/download/${stableManifest.tag}/`));
    }
    const footer = card.body.elements.at(-1);
    assert.ok(footer && 'content' in footer && footer.content.endsWith(`(${releases}/tag/${stableManifest.tag})`));
  }
});

function highlights(body: string | null) {
  const [first] = buildCard(stableManifest, true, body, undefined, undefined, cardEnv).card.body.elements;
  assert.ok('content' in first);
  return first.content;
}

test('unsigned card preview reads the published v0.1.1 body and uses its first six Chinese leads', t => {
  const root = temp(t);
  const dir = join(root, 'opentv-release');
  mkdirSync(dir);
  writeFileSync(join(dir, 'latest.json'), JSON.stringify(stableManifest));
  writeFileSync(join(dir, 'github.json'), snapshot);
  const result = spawnSync(process.execPath, ['scripts/release/sync.ts', 'card'], {
    encoding: 'utf8', env: { RUNNER_TEMP: root, SYNCED: 'true', ...cardEnv },
  });
  assert.equal(result.status, 0, result.stderr);
  const preview = readFileSync(join(dir, 'card.json'), 'utf8');
  assert.deepEqual(JSON.parse(preview), buildCard(stableManifest, true, releaseBody, undefined, undefined, cardEnv));
  assert.equal(highlights(releaseBody), [
    '**本次更新**', '- 下载提速。', '- 随时检查更新。', '- 名称与语言。', '- 画布生成。', '- 短剧改编。', '- 导演分镜。',
    `[查看完整说明](${releaseUrl})`,
  ].join('\n'));
  assert.doesNotMatch(preview, /UTC|curl|安装提示|SHA-256|Linux|项目分享|Faster downloads/);
  for (const file of stableManifest.files) {
    assert.ok(preview.includes(file.url));
    assert.doesNotMatch(preview, /内网镜像|mirror/);
  }
  const english = releaseBody.split('## 中文说明')[0];
  assert.match(highlights(english), /^\*\*本次更新\*\*\n- Faster downloads\.\n- Check for updates anytime\./);
});

const previousRepository = BRAND.legacy.repositorySlugs.find(slug => slug !== BRAND.repositorySlug);
assert.ok(previousRepository);

test('a curated list overrides v0.1.1 notes and drops engineering references before counting items', () => {
  const items = [
    '- **后台更新**，退出时自动安装。 (#123)',
    `- [#432](https://github.com/${previousRepository}/pull/432)`,
    '- `abcdef0`',
    `- https://github.com/${previousRepository}/actions/runs/12345/job/9876`,
    '- 画布支持批量生成。',
    `- 构建记录 [构建](https://github.com/${previousRepository}/actions/runs/432)`,
    '- 修复导出画幅。 （OPENTV-321） ' + 'aB12'.repeat(10),
    '- run 12345',
  ].join('\r\n');
  const expected = '**本次更新**\n- **后台更新**，退出时自动安装。\n- 画布支持批量生成。\n- 修复导出画幅。';
  for (const list of [items, `<!--\n${items}\n-->`]) {
    assert.equal(highlights(`${releaseBody}\n<!-- feishu-summary -->\n${list}\n<!-- /feishu-summary -->`), expected);
  }
});

test('only bold list leads from update and fix sections survive in the fallback', () => {
  const body = [
    "## What's new", '- **Faster downloads. (#123)** Details', '- **765432a**', '- no **lead**',
    '### Fixes', '- **Fixed UTF-8 subtitles.** Details https://github.com/org/repo/pull/42',
    '- **Better audio. ABCDEF7** https://github.com/org/repo/actions/runs/135',
    '## Installation', '- **Ignore this.**',
  ].join('\n');
  assert.equal(highlights(body), '**本次更新**\n- Faster downloads.\n- Fixed UTF-8 subtitles.\n- Better audio.');
});

function curated(...items: string[]) {
  return highlights(['<!-- feishu-summary -->', ...items.map(item => '- ' + item), '<!-- /feishu-summary -->'].join('\n'));
}

for (const item of [
  'OpenDesign-TV-0.1.1-mac-arm64.dmg',
  '请参阅 https://open-design.ai/abcdef1',
  '转场从 1 < 2 变为 3 > 2',
  '支持背景色 #000000、#111827、#63fe13、#ff0000、#aabbccdd、#123456',
  '修复轨道 #1 与镜头 #2 同步问题，支持 C#12',
  '支持最高 1000000 像素与 20261216 格式命名',
  '支持 1920x1080 与 1080p 导出，码率 8000000 bps',
  '支持版本 v0.1.1 和 0.1.1234567',
  'Fixed defaced and acceded facade decade feedback effaced',
  '支持 UTF-8、UTF-16、UTF-32 字幕导出',
  '提供 SHA-256 与 SHA-512 校验，支持 BT-709、BT-2020 色域',
  '修复 RTX-4090 与 AES-256 兼容性，修复 HTTP-502 重试',
  '保留 #12345678、#a123bcde、abcdef1234567 和 123abc',
]) {
  test('preserves user-facing text: ' + item, () => {
    assert.equal(curated(item), '**本次更新**\n- ' + item);
  });
}

for (const reference of [
  '[OPEND-1234](https://plane.example.invalid/tracker/browse/OPEND-1234/)',
  'https://plane.example.invalid/tracker/projects/1a2b3c4d-5e6f-7890-abcd-ef1234567890/issues/9a8b7c6d',
  'https://code.example.invalid/org/project',
  'https://sentry.example.invalid/issues/4',
  'https://other.example.invalid/path',
  'tracker.example.invalid/issues/5',
  'https://example.net/internal',
  '[tracker](https://example.space/issues/5)',
  'linear.app/team/issue/TV-5',
  'https://team.linear.app/issue/TV-5',
  ...['pull/432', 'issues/380', 'compare/v0.1.0...v0.1.1', 'runs/123456789', 'actions/runs/123/job/4',
    'actions/workflows/desktop-release.yml', 'commit/abcdef0', 'commits/main']
    .map(path => `https://github.com/${previousRepository}/` + path),
]) {
  test('omits the entire item before shortening an engineering link: ' + reference, () => {
    assert.equal(curated('修复崩溃 ' + reference, '下载提速。'), '**本次更新**\n- 下载提速。');
    assert.equal(highlights(`## Fixes\n- **修复崩溃 ${reference}**\n- **下载提速。**`), '**本次更新**\n- 下载提速。');
  });
}

for (const id of ['opend-1234', 'TV-5', 'BUG-9', 'OPENTV-321', '#123', 'PR #123456', 'a1b2c3d', '12345678abcd', 'aB12'.repeat(10)]) {
  test('filters standalone engineering references: ' + id, () => {
    assert.equal(curated('修复导出。 ' + id), '**本次更新**\n- 修复导出。');
  });
}

test('does not leave partial URLs or empty formatting after removing references', () => {
  const url = 'https://open-design.ai/docs/' + 'x'.repeat(70);
  assert.equal(curated('查看 ' + url), `**本次更新**\n- 查看…\n[查看完整说明](${releaseUrl})`);
  assert.equal(curated('打开 [指南](https://open-design.ai/docs_(Mac))'), '**本次更新**\n- 打开 指南');
  assert.equal(curated('修复 **OPEND-123** 导出'), '**本次更新**\n- 修复 导出');
});

test('strips Feishu markup and keeps public link labels without their destinations', () => {
  const item = '<at id=all></at><font color="red">更新</font> [帮助](https://open-design.ai/docs)';
  assert.equal(curated(item), '**本次更新**\n- 更新 帮助');
  assert.equal(curated('[发布页](https://github.com/org/repo/releases/tag/v1)'), '**本次更新**\n- 发布页');
});

for (const [name, markup] of [
  ['bold', '**' + '字'.repeat(80) + '**'],
  ['code', '`' + '字'.repeat(80) + '`'],
  ['link', '[' + '字'.repeat(80) + '](https://open-design.ai/docs)'],
]) {
  test('shortens ' + name + ' without splitting markup or swallowing the next line', () => {
    assert.equal(curated(markup, '下一条'), `**本次更新**\n- ${'字'.repeat(59)}…\n- 下一条\n[查看完整说明](${releaseUrl})`);
  });
}

test('counts complete emoji as single characters when shortening a line', () => {
  const family = '👨‍👩‍👧‍👦';
  assert.equal(curated(family.repeat(15)), '**本次更新**\n- ' + family.repeat(15));
  assert.equal(curated(family.repeat(61)), `**本次更新**\n- ${family.repeat(59)}…\n[查看完整说明](${releaseUrl})`);
});

test('falls back when the summary is empty, malformed or has no safe bullets', () => {
  for (const summary of ['<!--\n-->', '漏写列表符', '- #123']) {
    const body = `<!-- feishu-summary -->\n${summary}\n<!-- /feishu-summary -->\n## Fixes\n- **Fixed.**`;
    assert.equal(highlights(body), '**本次更新**\n- Fixed.');
  }
});

test('skips fenced examples, including fake summary markers, headings and bullets', () => {
  const body = [
    "## What's new ##", '- **First.**',
    '```sh', '# shell comment', '- **Hidden.**', '```', '- **Second.**',
    '~~~markdown', '<!-- feishu-summary -->', '- Fake', '<!-- /feishu-summary -->', '~~~',
    '### Fixes ###', '- **Third.**',
  ].join('\n');
  assert.equal(highlights(body), '**本次更新**\n- First.\n- Second.\n- Third.');
});

test('overlong or missing updates point to the full release without empty bullets', () => {
  const link = `[查看完整说明](${releaseUrl})`;
  assert.equal(highlights(null), '**本次更新**\n' + link);
  assert.equal(highlights('## Fixes\n- **#123**'), '**本次更新**\n' + link);
  const long = '<!-- feishu-summary -->\n- ' + '🎬'.repeat(100) + '画布\n<!-- /feishu-summary -->';
  assert.equal(highlights(long), '**本次更新**\n- ' + '🎬'.repeat(59) + '…\n' + link);
});

test('notification mirrors accept surrounding whitespace and warn without revealing invalid values', t => {
  const warn = t.mock.method(console, 'warn', () => {});
  const card = (base?: string) => buildCard(stableManifest, true, null, undefined, base);
  assert.deepEqual(card('  ' + mirror + '/\n'), card(mirror));
  assert.deepEqual(card('  '), card());
  assert.equal(warn.mock.callCount(), 0);
  assert.deepEqual(card('http://private.example.invalid'), card());
  assert.equal(warn.mock.callCount(), 1);
  assert.match(JSON.stringify(warn.mock.calls[0].arguments), /OPENTV_MIRROR_URL/);
  assert.doesNotMatch(JSON.stringify(warn.mock.calls[0].arguments), /private.example.invalid/);
});

test('Card 2.0 uses GitHub until synced and maps mirror channels independently', () => {
  const { release } = fixture();
  for (const prerelease of [true, false]) {
    const tag = prerelease ? release.tag_name : 'v0.1.0';
    const manifest = plan({ ...release, tag_name: tag, prerelease }, 'https://cdn.example.org/');
    const channel = prerelease ? 'test' : 'stable';
    for (const synced of [true, false]) {
      const { card } = buildCard(manifest, synced, releaseBody, undefined, mirror, cardEnv);
      assert.equal(card.schema, '2.0');
      assert.equal(card.header.title.content, `${BRAND.displayName} ${tag}${prerelease ? ' 测试版' : ''} 已发布`);
      assert.equal(card.header.template, prerelease ? 'blue' : 'green');
      assert.equal(card.config.summary.content, card.header.title.content);
      const buttons = card.body.elements.filter(b => 'behaviors' in b);
      const text = JSON.stringify(card);
      assert.equal(text.includes('仅接收测试渠道更新'), prerelease);
      assert.doesNotMatch(text, /UTC|curl|install\.sh|安装提示|xattr|chmod|历史版本/);
      const base = synced ? `https://cdn.example.org/opentv/desktop/${channel}/${tag.slice(1)}`
        : `${releasesUrl}/download/${tag}`;
      assert.deepEqual(buttons.map(b => b.text.content), ['macOS Apple 芯片', 'macOS Intel', 'Windows 安装版', 'Linux AppImage']);
      const footer = card.body.elements.at(-1);
      assert.ok(footer && 'text_size' in footer && footer.text_size === 'notation');
      assert.doesNotMatch(footer.content, /<\/?font/);
      assert.match(footer.content, /^内网镜像下载 .* · \[GitHub 发布页\]/);
      assert.ok(footer.content.endsWith(`(${releasesUrl}/tag/${tag})`));
      buttons.forEach((button, i) => {
        assert.equal(button.behaviors[0].default_url, base + '/' + installers[i]);
        assert.equal(button.type, i ? 'default' : 'primary_filled');
        assert.ok(footer.content.includes(`${mirror}/${prerelease ? 'prerelease' : 'stable'}/${tag.slice(1)}/${installers[i]}`));
      });
    }
  }
});

test('Feishu delivery validates its destination and signs the preview payload offline', async t => {
  const card = buildCard(stableManifest, true, releaseBody);
  const request = t.mock.method(globalThis, 'fetch', async () => Response.json({ code: 0 }));
  const destination = new URL('/open-apis/bot/v2/hook/test-only', 'https://open.feishu.cn');
  await assert.rejects(send(card, destination.href + '?redirect=true'), /Invalid Feishu webhook/);
  await assert.rejects(send(card, destination.href.replace('open.feishu.cn', 'example.org')), /Invalid Feishu webhook/);
  assert.equal(request.mock.callCount(), 0);

  const key = 'test-only';
  await send(card, destination.href, key);
  const [, init] = request.mock.calls[0].arguments;
  assert.equal(init?.method, 'POST');
  assert.equal(init?.redirect, 'error');
  const { timestamp, sign, ...payload } = JSON.parse(String(init?.body));
  assert.match(timestamp, /^\d+$/);
  assert.equal(sign, createHmac('sha256', timestamp + '\n' + key).digest('base64'));
  assert.deepEqual(payload, card);

  request.mock.mockImplementationOnce(async () => Response.json({ StatusCode: 0 }));
  await send(card, destination.href);
  assert.deepEqual(JSON.parse(String(request.mock.calls[1].arguments[1]?.body)), card);
  for (const response of [Response.json({ code: 1 }), Response.json({ code: 0 }, { status: 503 }), new Response('invalid')]) {
    request.mock.mockImplementationOnce(async () => response);
    await assert.rejects(send(card, destination.href), /Feishu rejected card/);
  }
  request.mock.mockImplementationOnce(async () => { throw new Error('offline'); });
  await assert.rejects(send(card, destination.href), { message: 'Feishu request failed' });
});

test('R2 protects other versions from conflicts and checks public sizes before committing latest', async t => {
  const dir = temp(t);
  const manifest = plan(fixture().release);
  const latest = latestKey(manifest);
  const installScript = installScriptKey(manifest);
  const previousTeam = process.env.APPLE_TEAM_ID;
  t.after(() => {
    if (previousTeam === undefined) delete process.env.APPLE_TEAM_ID;
    else process.env.APPLE_TEAM_ID = previousTeam;
  });
  delete process.env.APPLE_TEAM_ID;
  const writes: string[] = [];
  const store: Store = {
    get(key, path) {
      writeFileSync(path, key === latest ? JSON.stringify({ ...manifest, version: '0.1.0-test.2' }) : 'different');
      return 'etag';
    },
    put(key) { writes.push(key); },
    copy(_source, key) { writes.push(key); },
    async check() {},
  };
  await assert.rejects(publish(manifest, dir, store), /APPLE_TEAM_ID/);
  assert.equal(writes.length, 0);
  process.env.APPLE_TEAM_ID = 'ABCD123456';
  await assert.rejects(publish(manifest, dir, store), /Refusing to overwrite/);
  await assert.rejects(publish(manifest, dir, store, false), /Refusing to overwrite/);
  assert.equal(writes.length, 0);
  store.get = () => undefined;
  store.check = async url => { if (url.endsWith(sums)) throw new Error('wrong size'); };
  await assert.rejects(publish(manifest, dir, store), /wrong size/);
  assert.equal(writes.length, manifest.files.length);
  assert.ok(!writes.includes(latest));
  assert.ok(!writes.includes(installScript));
  store.check = async () => {};
  store.get = (key, path) => {
    if (key === latest || key === installScript || key.endsWith('/rollout.json')) return;
    const name = key.split('/').at(-1)!;
    writeFileSync(path, name === sums ? fixture().checksums : name);
    return 'etag';
  };
  writes.length = 0;
  const result = await publish(manifest, dir, store);
  assert.equal(result.pointersUpdated, true);
  assert.match(result.status, /^Updated /);
  const rendered = readFileSync(join(dir, 'install.sh'), 'utf8');
  assert.match(rendered, /PINNED_TEAM_ID="ABCD123456"/);
  assert.doesNotMatch(rendered, /__APPLE_TEAM_ID__|mirror\.example/);
  const downloads = platforms.flatMap(({ id, suffix }) => latestAliasNames('test', id, suffix));
  assert.deepEqual(writes, [latest, installScript, ...downloads.map(name => 'opentv/desktop/test/latest/' + name)]);
  writes.length = 0;
  store.get = (key, path) => {
    if (key !== latest) return;
    writeFileSync(path, JSON.stringify({ ...manifest, version: '0.1.0-test.10', publishedAt: '2026-01-01T00:00:00Z' }));
    return 'etag';
  };
  assert.equal((await publish(manifest, dir, store)).pointersUpdated, false);
  assert.ok(!writes.includes(latest));
  assert.ok(!writes.includes(installScript));

  assert.equal(writes.length, manifest.files.length);
  writes.length = 0;
  assert.equal((await publish(manifest, dir, store, false)).pointersUpdated, false);
  assert.equal(writes.length, manifest.files.length);
});

test('only the highest published version in this channel may update pointers', () => {
  const { release } = fixture();
  const stable = { ...release, tag_name: 'v0.1.0', prerelease: false };
  const next = { ...stable, tag_name: 'v0.2.0' };
  const nextTest = { ...stable, tag_name: 'v0.2.0-test.1' };
  assert.equal(isLatestRelease(plan(stable), [stable, nextTest, { ...next, draft: true }]), true);
  assert.equal(isLatestRelease(plan(stable), [next]), false);
  assert.equal(isLatestRelease(plan(release), [next]), true);
  assert.equal(isLatestRelease(plan(release), [nextTest]), false);
  assert.equal(compareVersions('0.1.0-test.10', 'v0.1.0-test.9'), 1);
  assert.equal(compareVersions('0.1.0-test.9', '0.1.0'), -1);
  assert.equal(compareVersions('0.10.0', '0.9.99'), 1);
});

test('R2 verifies all versioned assets before copying downloads and publishing both feeds last', async t => {
  const dir = temp(t);
  const files = join(dir, 'files');
  mkdirSync(files);
  const arm = 'OpenDesign-TV-0.1.0-mac-arm64.zip';
  const intel = 'OpenDesign-TV-0.1.0-mac-x64.zip';
  const win = installers[2];
  const macYaml = `version: 0.1.0
files:
- url: '${intel}'
  sha512: abc==
- url: ${arm}
  size: 123
path: "${intel}"
releaseNotes: |
  url: unchanged
releaseDate: '2026-12-16T09:15:10.697Z'
`;
  const winYaml = `version: 0.1.0
files:
  - url: ${win}
    sha512: def==
path: ${win}
sha512: def==
`;
  const names = [...installers, arm, intel, arm + '.blockmap', 'latest-mac.yml', 'latest.yml'];
  const { release } = fixture(names);
  const manifest = plan({ ...release, tag_name: 'v0.1.0', prerelease: false });
  const root = 'opentv/desktop/stable/';
  writeFileSync(join(files, 'latest-mac.yml'), macYaml);
  writeFileSync(join(files, 'latest.yml'), winYaml);
  const events: string[] = [];
  const feeds = new Map<string, string>();
  const store: Store = {
    get(key, path) {
      if (key === latestKey(manifest)) {
        writeFileSync(path, JSON.stringify(manifest));
        return 'current';
      }
      if (feeds.has(key)) {
        writeFileSync(path, feeds.get(key)!);
        return 'old-feed';
      }
    },
    put(key, path, etag, headers) {
      events.push(key);
      if (key.startsWith(root + '0.1.0/')) return;
      assert.equal(headers?.cacheControl, 'no-cache');
      if (key === latestKey(manifest)) {
        assert.equal(etag, 'current');
      } else {
        assert.equal(etag, feeds.has(key) ? 'old-feed' : undefined);
        feeds.set(key, readFileSync(path, 'utf8'));
      }
    },
    copy(source, key, headers) {
      events.push(key);
      const name = 'OpenDesign-TV-0.1.0' + platforms.find(p => key.endsWith(p.suffix))!.suffix;
      assert.equal(source, root + '0.1.0/' + name);
      assert.deepEqual(headers, {
        contentType: 'application/octet-stream', cacheControl: 'max-age=300',
        contentDisposition: `attachment; filename="${name}"`,
      });
    },
    async check(url) { events.push('HEAD ' + url); },
  };
  await publish(manifest, dir, store);
  assert.deepEqual(events, [
    ...manifest.files.flatMap(f => [root + '0.1.0/' + f.name, 'HEAD ' + f.url]),
    root + 'latest.json', ...stableDownloads.map(key => root + key),
    ...latestAliasNames('stable', 'linux-x64', '-linux-x86_64.AppImage').map(name => root + 'latest/' + name),
    root + 'latest-mac.yml', root + 'latest.yml',
  ]);
  assert.equal(feeds.get(root + 'latest-mac.yml'), macYaml.replaceAll('OpenDesign-TV-', '0.1.0/OpenDesign-TV-'));
  assert.equal(feeds.get(root + 'latest.yml'), winYaml.replaceAll('OpenDesign-TV-', '0.1.0/OpenDesign-TV-'));
  assert.equal(readFileSync(join(files, 'latest-mac.yml'), 'utf8'), macYaml);
  assert.throws(() => channelFeed(winYaml.replace(win, '../other.exe'), manifest), /verified release asset/);
  assert.throws(() => channelFeed(winYaml.replace(win, 'https://example.org'), manifest), /verified release asset/);
  await publish(manifest, dir, store);
  events.length = 0;
  store.copy = () => { throw new Error('copy failed'); };
  await assert.rejects(publish(manifest, dir, store), /copy failed/);
  assert.equal(events.at(-1), latestKey(manifest));
});

test('manual backfills are silent by default and previews use the requested commit', () => {
  const workflow = parse(readFileSync(new URL('../.github/workflows/release-sync.yml', import.meta.url), 'utf8'));
  const inputs = workflow.on.workflow_dispatch.inputs;
  assert.equal(inputs.notify.default, false);
  assert.equal(inputs.prune_github, undefined);
  assert.equal(workflow.jobs.sync.env.PRUNE_GITHUB, undefined);
  assert.equal(inputs.from_version.type, 'string');
  assert.equal(inputs.feeds_only.default, false);
  assert.equal(inputs.staging_percentage.type, 'string');
  assert.equal(inputs.rollback_to.type, 'string');
  assert.match(workflow.jobs.sync.steps.at(-1).if, /steps.upload.outputs.pointers_updated == 'true'/);
  assert.equal(inputs.dry_run.default, true);
  assert.equal(workflow.concurrency.queue, 'max');
  const steps = workflow.jobs.sync.steps;
  assert.match(steps[0].with.ref, /inputs.dry_run .*github.ref_type == 'tag'.* && github.sha \|\| 'main'/);
  assert.match(steps.at(-1).if, /env.DRY_RUN == 'false' && \(github.event_name == 'release' \|\| inputs.notify/);
});

test('a rebuilt v0.1.0 cannot replace immutable bytes even with equal file sizes', async t => {
  const dir = temp(t);
  const files = join(dir, 'files');
  mkdirSync(files);
  const root = 'opentv/desktop/stable/';
  const zip = 'OpenDesign-TV-0.1.0-mac-arm64.zip';
  const intel = 'OpenDesign-TV-0.1.0-mac-x64.zip';
  const win = installers[2];
  const objects = new Map<string, string>();
  const writes: string[] = [];
  const checks: string[] = [];
  const store: Store = {
    get(key, path) {
      if (!objects.has(key)) return;
      writeFileSync(path, objects.get(key)!);
      return 'etag-' + key;
    },
    put(key, path, etag) {
      assert.equal(etag, objects.has(key) ? 'etag-' + key : undefined);
      objects.set(key, readFileSync(path, 'utf8'));
      writes.push(key);
    },
    copy(source, key) {
      objects.set(key, objects.get(source)!);
      writes.push(key);
    },
    async check(url, size) {
      const key = new URL(url).pathname.slice(1);
      assert.equal(objects.get(key)?.length, size);
      checks.push(key);
    },
  };
  async function sync(build: string, tag = 'v0.1.0') {
    const feed = (name: string) => `version: 0.1.0\nfiles:\n- url: ${name}\n  sha512: ${build}\npath: ${name}\n`;
    const binaries = [...installers.slice(0, 3), zip, intel, ...[zip, intel, win].map(name => name + '.blockmap')];
    const contents = {
      ...Object.fromEntries(binaries.map(name => [name, build + name])),
      'latest-mac.yml': feed(zip).replace('files:', `files:\n- url: ${intel}\n  sha512: ${build}`),
      'latest.yml': feed(win),
    };
    const names = Object.keys(contents);
    const { release, checksums } = fixture(names, names.length, contents);
    const manifest = plan({ ...release, tag_name: tag, prerelease: false });
    for (const [name, body] of Object.entries(contents)) writeFileSync(join(files, name), body);
    writeFileSync(join(files, sums), checksums);
    await verify(manifest, files);
    writeFileSync(join(dir, 'latest.json'), JSON.stringify(manifest));
    writes.length = checks.length = 0;
    assert.equal((await publish(manifest, dir, store)).pointersUpdated, true);
    return manifest;
  }

  await sync('old');
  // Even identical files must not change the tag stored in the channel manifest.
  await assert.rejects(sync('old', '0.1.0'), /Refusing to overwrite/);
  assert.deepEqual(writes, []);
  for (const tag of ['0.1.0', 'v0.1.0']) {
    await assert.rejects(sync('new', tag), /Refusing to overwrite/);
    assert.deepEqual(writes, []);
  }
  assert.equal(objects.get(root + '0.1.0/' + win), 'old' + win);
});

test('rollout percentage accepts whole percentages and distinguishes an omitted value from zero', () => {
  assert.equal(stagingPercentage(''), undefined);
  for (const valid of ['1', '25', '100']) assert.equal(stagingPercentage(valid), Number(valid));
  for (const invalid of ['0', '-1', '101', '1.2', ' 4', '10%', '1e1']) assert.throws(() => stagingPercentage(invalid));
});

test('CLI installer URLs resolve to the corresponding published stable channel objects', async t => {
  const { getDesktopDownloadUrl } = await import('../cli/update-check.ts');
  const { objects, store } = existingChannel();
  await updatePointers(temp(t), { tag: 'v0.1.0', channel: 'stable', feedsOnly: true }, store);
  for (const [platform, arch, suffix] of [
    ['darwin', 'arm64', 'mac-arm64.dmg'],
    ['darwin', 'x64', 'mac-x64.dmg'],
    ['win32', 'x64', 'win-x64-setup.exe'],
  ] as const) {
    const url = new URL(getDesktopDownloadUrl(platform, arch));
    assert.equal(url.origin, BRAND.internal.updateFeedOrigin);
    assert.equal(objects.get(url.pathname.slice(1)), 'OpenDesign-TV-0.1.0-' + suffix, url.href);
  }
});

test('full test-channel promotion requires a pinned installer before writing pointers', async t => {
  const { root, objects, events, store } = existingChannel('OpenDesign-TV', 'test');
  const options = { tag: 'v0.1.0', channel: 'test', feedsOnly: true, percentage: 100 };
  const previous = process.env.APPLE_TEAM_ID;
  t.after(() => {
    if (previous === undefined) delete process.env.APPLE_TEAM_ID;
    else process.env.APPLE_TEAM_ID = previous;
  });
  delete process.env.APPLE_TEAM_ID;
  await assert.rejects(updatePointers(temp(t), options, store), /APPLE_TEAM_ID/);
  assert.ok(!events.some(event => /^(put|copy) /.test(event)));
  process.env.APPLE_TEAM_ID = 'ABCD123456';
  await updatePointers(temp(t), options, store);
  assert.match(objects.get(root + 'install.sh')!, /PINNED_TEAM_ID="ABCD123456"/);
});

test('feeds_only stages and refreshes all aliases on full promotion without downloading installers', async t => {
  const { root, prefix, objects, events, store } = existingChannel();
  for (const key of stableDownloads) objects.set(root + key, 'unchanged ' + key);
  const options = { tag: 'v0.1.0', channel: 'stable', feedsOnly: true };
  for (const percentage of [5, 100, undefined]) {
    events.length = 0;
    await updatePointers(temp(t), { ...options, percentage }, store);
    if (percentage === 5) {
      for (const key of stableDownloads) assert.equal(objects.get(root + key), 'unchanged ' + key);
      assert.ok(!events.some(e => e.startsWith('copy ')));
    } else {
      assert.ok(stableDownloads.every(key => events.includes('copy ' + root + key)));
    }
    assert.ok(!events.some(e => e.startsWith('get ' + prefix) && /\.(dmg|zip|exe)$/.test(e)));
    for (const name of ['latest-mac.yml', 'latest.yml']) {
      const feed = parse(objects.get(root + name)!);
      assert.equal(feed.stagingPercentage, percentage === 100 ? undefined : percentage);
      assert.ok(feed.files.every((f: { url: string }) => f.url.startsWith('0.1.0/OpenDesign-TV-')));
      assert.equal(parse(objects.get(prefix + name)!).stagingPercentage, undefined);
    }
  }
  events.length = 0;
  await assert.rejects(updatePointers(temp(t), { ...options, tag: 'v0.0.9' }, store), /current R2 version/);
  objects.set(prefix + 'latest.yml', 'changed');
  await assert.rejects(updatePointers(temp(t), options, store), /does not match/);
  assert.ok(!events.some(event => /^(put|copy) /.test(event)));
});

test('rollback verifies the entire R2 directory before restoring manifest, copies, then unstaged feeds', async t => {
  const { root, prefix, objects, events, manifest, store } = existingChannel();
  const latest = root + 'latest.json';
  objects.set(latest, JSON.stringify({ ...manifest, version: '0.2.0', tag: 'v0.2.0' }));
  const before = new Map(objects);
  const options = { rollbackTo: '0.1.0', fromVersion: '0.2.0', channel: 'stable', feedsOnly: false };
  await updatePointers(temp(t), options, store);
  assert.equal(events.filter(e => e.startsWith('check ')).length, manifest.files.length);
  assert.deepEqual(events.slice(events.indexOf('put ' + latest)), [
    'put ' + latest, ...stableDownloads.map(key => 'copy ' + root + key), 'get ' + root + 'latest-mac.yml',
    'put ' + root + 'latest-mac.yml', 'get ' + root + 'latest.yml', 'put ' + root + 'latest.yml', 'get ' + root + 'rollout.json',
  ]);
  const restored = JSON.parse(objects.get(latest)!);
  assert.equal(restored.version, '0.1.0');
  assert.equal(restored.files.length, manifest.files.length);
  for (const file of manifest.files) {
    assert.deepEqual(restored.files.find((item: { name: string }) => item.name === file.name), JSON.parse(JSON.stringify(file)));
  }
  for (const [key, value] of before) if (key.startsWith(prefix)) assert.equal(objects.get(key), value);
  for (const name of ['latest.yml', 'latest-mac.yml']) {
    assert.equal(objects.get(root + name), objects.get(prefix + name)!.replaceAll('OpenDesign-TV-', '0.1.0/OpenDesign-TV-'));
  }
});

test('rollback to the original 0.1.0 restores both sets of stable downloads from historical assets', async t => {
  const { root, objects, manifest, store } = existingChannel('OpenTV');
  objects.set(root + 'latest.json', JSON.stringify({ ...manifest, version: '0.1.1', tag: 'v0.1.1' }));
  await updatePointers(temp(t), { rollbackTo: '0.1.0', fromVersion: '0.1.1', channel: 'stable', feedsOnly: false }, store);
  for (const suffix of ['mac-arm64.dmg', 'mac-x64.dmg', 'win-x64-setup.exe']) {
    const source = 'OpenTV-0.1.0-' + suffix;
    assert.equal(objects.get(root + 'latest/OpenDesign-TV-' + suffix), source);
    assert.equal(objects.get(root + 'latest/OpenTV-' + suffix), source);
  }
  for (const name of ['latest.yml', 'latest-mac.yml']) {
    const feed = parse(objects.get(root + name)!);
    assert.ok(feed.files.every((f: { url: string }) => f.url.startsWith('0.1.0/OpenTV-0.1.0-')));
  }
});

test('rollback refuses incomplete, corrupted, mixed-mode and forward targets without any writes', async t => {
  const { prefix, objects, events, store } = existingChannel();
  const options = { rollbackTo: '0.1.0', fromVersion: '0.1.0', channel: 'stable', feedsOnly: false };
  for (const extra of [{ tag: 'v0.1.0' }, { percentage: 5 }, { feedsOnly: true }, { rollbackTo: '0.2.0' }]) {
    await assert.rejects(updatePointers(temp(t), { ...options, ...extra }, store));
  }
  const blockmap = installers[2] + '.blockmap';
  objects.set(prefix + blockmap, 'corrupt');
  await assert.rejects(updatePointers(temp(t), options, store), /checksum mismatch/);
  objects.delete(prefix + blockmap);
  await assert.rejects(updatePointers(temp(t), options, store), /Missing R2 object/);
  objects.set(prefix + sums, objects.get(prefix + sums)!.split('\n').filter(line => !line.endsWith(blockmap)).join('\n'));
  await assert.rejects(updatePointers(temp(t), options, store), /Incomplete updater payload/);
  assert.ok(events.every(event => !/^(put|copy) /.test(event)));
});

test('full, partial and installer-only GitHub releases recover just missing R2 files for sync, rollout and backfill', async t => {
  for (const keep of ['all', 'partial', 'installers']) {
    const { store, manifest, events, prefix, objects } = existingChannel();
    const release = githubRelease(manifest);
    const dir = temp(t);
    const files = join(dir, 'files');
    mkdirSync(files);
    release.assets = release.assets.filter(a => keep === 'all' || installers.includes(a.name) ||
      (keep === 'partial' && [sums, 'latest.yml'].includes(a.name)));
    for (const { name } of release.assets) writeFileSync(join(files, name), objects.get(prefix + name)!);
    const recovered = await completeRelease(release, files, undefined, async (url, path) => {
      assert.equal(url.origin, 'https://releases.open-design.ai');
      assert.ok(store.get(url.pathname.slice(1), path));
    });
    assert.equal(events.length, 11 - release.assets.length);
    assert.equal(recovered.files.length, 11);
    for (const file of recovered.files) assert.deepEqual(file, manifest.files.find(f => f.name === file.name));
    writeFileSync(join(dir, 'latest.json'), JSON.stringify(recovered));
    await publish(recovered, dir, store, true, 20);
    assert.equal(parse(objects.get('opentv/desktop/stable/latest.yml')!).stagingPercentage, 20);
    events.length = 0;
    await publish(recovered, dir, store, false);
    assert.equal(events.filter(e => e.startsWith('check ')).length, 11);
    assert.ok(!events.some(e => /^(put|copy) /.test(e)));
    objects.set(prefix + 'latest.yml', 'newer in R2');
    await assert.rejects(publish(recovered, dir, store, true, undefined), /Refusing to overwrite/);
  }
});

test('recovery rejects corrupt R2 files and checks retained GitHub digests against the versioned checksums', async t => {
  const { manifest, prefix, objects } = existingChannel();
  const release = githubRelease(manifest);
  release.assets = release.assets.filter(a => installers.includes(a.name));
  const files = temp(t);
  for (const { name } of release.assets) writeFileSync(join(files, name), objects.get(prefix + name)!);
  for (const corrupt of [sums, 'latest.yml', installers[2] + '.blockmap']) {
    await assert.rejects(completeRelease(release, files, undefined, async (url, path) => {
      writeFileSync(path, url.pathname.endsWith(corrupt) ? 'bad' : objects.get(url.pathname.slice(1))!);
    }), /SHA256SUMS|asset mismatch/);
  }
  await assert.rejects(completeRelease(release, files, undefined, async (url, path) => {
    const content = objects.get(url.pathname.slice(1))!;
    writeFileSync(path, url.pathname.endsWith(sums) ? content.replace(/^[a-f0-9]{64}/, '0'.repeat(64)) : content);
  }), /inconsistent/);
});

test('GitHub notes preserve both channels and every updater asset', () => {
  const { release } = fixture([...installers, 'latest.yml', installers[2] + '.blockmap']);
  for (const prerelease of [true, false]) {
    const manifest = plan({ ...release, prerelease, tag_name: prerelease ? release.tag_name : 'v0.1.0' });
    const before = githubRelease(manifest);
    const current = structuredClone(before);
    current.body = 'Edited during sync';
    const writes: string[] = [];
    const request = (path: string, method = 'GET', input?: string) => {
      if (method === 'GET') return JSON.stringify(current);
      writes.push(method + ' ' + path);
      if (method === 'PATCH') current.body = JSON.parse(input!).body;
      else current.assets = current.assets.filter(a => 'assets/' + a.id !== path);
      return '';
    };
    updateNotes(before, manifest, request);
    assert.deepEqual(writes, ['PATCH 42']);
    assert.deepEqual(current.assets, before.assets);
    assert.match(current.body, /^Edited during sync\n\n## SHA-256/);
    assert.doesNotMatch(current.body, /latest.yml|blockmap|SHA256SUMS/);
    for (const asset of current.assets.filter(a => installers.includes(a.name))) assert.ok(current.body.includes(asset.digest.slice(7) + '  ' + asset.name));
    const stale = current.body.replace(/[a-f0-9]{64}/, '0'.repeat(64)).replaceAll('\n', '\r\n');
    assert.equal(installerNotes(stale, manifest), current.body);
    writes.length = 0;
    updateNotes(current, manifest, request);
    assert.deepEqual(writes, []);
    current.assets.pop();
    assert.throws(() => updateNotes(before, manifest, request), /Release changed/);
    assert.deepEqual(writes, []);
  }
});

test('automatic sync requires R2 configuration while a manual backfill can still skip it', t => {
  const upload = (required: boolean) => spawnSync(process.execPath, ['scripts/release/sync.ts', 'upload'], {
    encoding: 'utf8', env: { RUNNER_TEMP: temp(t), DRY_RUN: 'false', REQUIRE_SYNC: String(required) },
  });
  const required = upload(true);
  assert.notEqual(required.status, 0);
  assert.match(required.stderr, /Missing R2 configuration/);
  const manual = upload(false);
  assert.equal(manual.status, 0);
  assert.match(manual.stdout, /R2 skipped/);
});

test('sync has no replacement mode and checks the upload result before cleanup or delivery', () => {
  const workflow = parse(readFileSync(new URL('../.github/workflows/release-sync.yml', import.meta.url), 'utf8'));
  for (const event of ['workflow_call', 'workflow_dispatch']) {
    assert.equal(workflow.on[event].inputs.replace_existing, undefined);
  }
  const { env, steps } = workflow.jobs.sync;
  assert.equal(env.REPLACE_EXISTING, undefined);
  assert.match(env.REQUIRE_SYNC, /inputs.require_sync/);
  const upload = steps.findIndex((step: { id?: string }) => step.id === 'upload');
  assert.match(steps[upload + 1].if, /REQUIRE_SYNC == 'true'.*steps.upload.outputs.synced != 'true'/);
  assert.match(steps[upload + 1].run, /exit 1/);
});

test('repository gates use the immutable repository ID so a rename cannot skip release sync', () => {
  const gate = `github.repository_id == '${BRAND.repositoryId}'`;
  const workflow = parse(readFileSync(new URL('../.github/workflows/release-sync.yml', import.meta.url), 'utf8'));
  assert.ok(workflow.jobs.sync.if.startsWith(gate + ' &&'));
  const dir = new URL('../.github/workflows/', import.meta.url);
  for (const name of readdirSync(dir).filter(file => /\.ya?ml$/.test(file))) {
    const text = readFileSync(new URL(name, dir), 'utf8');
    assert.doesNotMatch(text, /github\.repository\s*[!=]=\s*['"]|['"][^'"\n]+['"]\s*[!=]=\s*github\.repository\b/i, name);
    for (const match of text.matchAll(/github\.repository_id\s*[!=]=\s*([^\s)&|}]+)|([^\s(&|{]+)\s*[!=]=\s*github\.repository_id\b/gi)) {
      assert.equal(match[1] ?? match[2], `'${BRAND.repositoryId}'`, name);
    }
  }
});

test('release and preview scripts get repository names and IDs from shared brand configuration', () => {
  for (const dir of ['.github/scripts', 'scripts/release']) {
    const base = new URL('../' + dir + '/', import.meta.url);
    for (const entry of readdirSync(base, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile() || entry.name.includes('.test.')) continue;
      const file = join(entry.parentPath, entry.name);
      const source = readFileSync(file, 'utf8');
      for (const value of [BRAND.repositoryId, BRAND.repositorySlug, ...BRAND.legacy.repositorySlugs]) {
        assert.ok(!source.includes(value), `${file} hardcodes ${value}`);
      }
      assert.doesNotMatch(source, /\b(?:process\.env|env)\.GITHUB_REPOSITORY\b/, file);
    }
  }
});

test('active code and documentation contain no retired repository slugs', () => {
  for (const slug of BRAND.legacy.repositorySlugs) {
    if (slug === BRAND.repositorySlug) continue;
    const result = spawnSync('git', [
      'grep', '-nIFi', '-e', slug, '--', '.', ':!shared/brand.json', ':!docs/release-notes/**',
    ], { cwd: join(import.meta.dirname, '..'), encoding: 'utf8' });
    assert.ok(result.status === 0 || result.status === 1, result.stderr || result.error?.message);
    const violations = result.stdout.split('\n').filter(Boolean).filter(line => {
      // Preserve the original attestation identity.
      if (line.startsWith('docs/releasing-desktop.md:')) {
        line = line.replace(`仓库改名前签发的证明（0.1.3 之前的版本）记录的是旧名 \`${slug}\``, '');
      }
      return line.toLowerCase().includes(slug.toLowerCase());
    });
    assert.deepEqual(violations, [], `Replace retired repository slug ${slug} in active files`);
  }
});

test('release API calls follow the current repository name from Actions', () => {
  const read = (env: NodeJS.ProcessEnv) => spawnSync(process.execPath, [
    '--experimental-strip-types', '--no-warnings', '--input-type=module', '-e',
    "const { repo } = await import('./scripts/release/github.ts'); process.stdout.write(repo);",
  ], { encoding: 'utf8', env: { PATH: testEnv.PATH, ...env } }).stdout;
  assert.equal(read({ GITHUB_REPOSITORY: 'nexu-io/renamed' }), 'nexu-io/renamed');
  assert.equal(read({}), BRAND.repositorySlug);
  assert.equal(read({ GITHUB_REPOSITORY: 'invalid' }), BRAND.repositorySlug);
  for (const file of ['github.ts', 'sync.ts']) {
    const source = readFileSync(new URL('../scripts/release/' + file, import.meta.url), 'utf8');
    assert.doesNotMatch(source, /opendesign-tv/, file);
  }
});

test('a historical backfill needs build evidence before seeding an empty version directory', async t => {
  const { manifest, store, root, objects, prefix } = existingChannel();
  const dir = temp(t);
  const files = join(dir, 'files');
  mkdirSync(files);
  for (const file of manifest.files) {
    writeFileSync(join(files, file.name), objects.get(prefix + file.name)!);
    objects.delete(prefix + file.name);
  }
  objects.set(root + 'latest.json', JSON.stringify({ ...manifest, tag: 'v0.1.1', version: '0.1.1' }));
  const writes: string[] = [];
  const writable = { ...store, put(key: string, path: string) {
    writes.push(key);
    objects.set(key, readFileSync(path, 'utf8'));
  } };
  for (const latest of [false, true]) {
    await assert.rejects(publish(manifest, dir, writable, latest, undefined, undefined, promoting => {
      assert.equal(promoting, false);
      throw new Error('missing historical evidence');
    }), /missing historical evidence/);
    assert.deepEqual(writes, []);
  }
  // A previously trusted checksum list permits later repair after Actions artifacts expire.
  objects.set(prefix + sums, readFileSync(join(files, sums), 'utf8'));
  const result = await publish(manifest, dir, writable, false, undefined, undefined, () => assert.fail());
  assert.equal(result.pointersUpdated, false);
  assert.ok(writes.length && writes.every(key => key.startsWith(prefix)));
});

test('an empty version directory cannot be poisoned before checking the candidate evidence', async t => {
  const { manifest, store, root, objects, events, prefix } = existingChannel();
  const dir = temp(t);
  const files = join(dir, 'files');
  mkdirSync(files);
  for (const file of manifest.files) {
    writeFileSync(join(files, file.name), objects.get(prefix + file.name)!);
    objects.delete(prefix + file.name);
  }
  objects.set(root + 'latest.json', JSON.stringify({ ...manifest, tag: 'v0.0.9', version: '0.0.9' }));
  await assert.rejects(publish(manifest, dir, store, true, undefined, undefined, () => {
    throw new Error('wrong candidate');
  }), /wrong candidate/);
  assert.ok(!events.some(e => /^(put|copy) /.test(e)));
  let checked = false;
  const writable = { ...store, put(key: string, path: string) {
    assert.ok(checked && key.startsWith(prefix));
    objects.set(key, readFileSync(path, 'utf8'));
  } };
  await assert.rejects(publish(manifest, dir, writable, true, undefined, undefined, () => {
    if (checked) throw new Error('Latest changed during upload');
    checked = true;
  }), /Latest changed during upload/);
  assert.equal(objects.has(prefix + sums), true);
  assert.equal(JSON.parse(objects.get(root + 'latest.json')!).version, '0.0.9');
});

test('new releases and staged promotion recheck the baseline before changing any channel pointer', async t => {
  const { manifest, store, root, objects, events, prefix } = existingChannel();
  const dir = temp(t);
  const files = join(dir, 'files');
  mkdirSync(files);
  for (const file of manifest.files) writeFileSync(join(files, file.name), objects.get(prefix + file.name)!);
  objects.set(root + 'latest.json', JSON.stringify({ ...manifest, tag: 'v0.0.9', version: '0.0.9' }));
  const stale = () => { throw new Error('stale baseline'); };
  for (const percentage of [10, 100]) {
    await assert.rejects(publish(manifest, dir, store, true, percentage, undefined, stale), /stale baseline/);
  }
  assert.ok(!events.some(e => /^(put|copy) /.test(e)));
  await publish(manifest, dir, store, true, 10);
  events.length = 0;
  const options = { channel: 'stable', feedsOnly: true, tag: manifest.tag };
  await assert.rejects(updatePointers(dir, { ...options, preflight(_, promoting) {
    if (promoting) stale();
  } }, store), /stale baseline/);
  assert.ok(!events.some(e => /^(put|copy) /.test(e)));
  await updatePointers(dir, options, store);
  // latest.json can be written before a failed alias copy or GitHub Latest update.
  events.length = 0;
  await assert.rejects(publish(manifest, dir, store, true, undefined, undefined, stale, () => true), /stale baseline/);
  assert.ok(!events.some(e => /^(put|copy) /.test(e)));
  // A completed promotion can still be repaired.
  await publish(manifest, dir, store, true, undefined, undefined, stale);
  await updatePointers(dir, { ...options, preflight(_, promoting) { assert.equal(promoting, false); } }, store);
});

test('independent OS staging preserves both public download pointers until full promotion', async t => {
  const { manifest, store, root, objects, events, prefix } = existingChannel();
  const dir = temp(t);
  const files = join(dir, 'files');
  mkdirSync(files);
  for (const file of manifest.files) writeFileSync(join(files, file.name), objects.get(prefix + file.name)!);
  const previous = JSON.stringify({ ...manifest, tag: 'v0.0.9', version: '0.0.9' });
  objects.set(root + 'latest.json', previous);
  const tag = manifest.tag;
  const options = { channel: 'stable', feedsOnly: true, tag };
  assert.equal((await publish(manifest, dir, store, true, rollout('', '10', '0'))).pointersUpdated, true);
  assert.equal(parse(objects.get(root + 'latest-mac.yml')!).stagingPercentage, 10);
  assert.equal(parse(objects.get(root + 'latest.yml')!).stagingPercentage, 0);
  await updatePointers(dir, { ...options, percentage: rollout('', '100', '50') }, store);
  assert.equal(parse(objects.get(root + 'latest-mac.yml')!).stagingPercentage, undefined);
  assert.equal(objects.get(root + 'latest.json'), previous);
  assert.ok(!events.some(e => e.startsWith('copy ')));
  assert.throws(() => rollout('10', '10', '50'));
  assert.throws(() => rollout('', '100', ''));
  assert.throws(() => rollout('', '100', '101'));
  events.length = 0;
  await assert.rejects(updatePointers(dir, { ...options, minVersion: '0.1.1' }, store), /min_version/);
  await assert.rejects(updatePointers(dir, { ...options, percentage: 50, minVersion: '0.1.0' }, store), /full rollout/);
  await assert.rejects(updatePointers(dir, { ...options, preflight() { throw new Error('draft'); } }, store), /draft/);
  assert.ok(!events.some(e => /^(put|copy) /.test(e)));
  const full = { ...options, percentage: 100, minVersion: '0.1.0' };
  await assert.rejects(updatePointers(dir, full, { ...store, copy() { throw new Error('copy interrupted'); } }), /copy interrupted/);
  assert.equal(JSON.parse(objects.get(root + 'latest.json')!).version, '0.1.0');
  await updatePointers(dir, { ...options, percentage: 100 }, store);
  assert.deepEqual(JSON.parse(objects.get(root + 'rollout.json')!), { active: false });
  for (const key of ['latest-mac.yml', 'latest.yml', 'latest.json']) {
    const data = parse(objects.get(root + key)!);
    assert.equal(data.minVersion, '0.1.0');
    assert.equal(data.version, '0.1.0');
  }
  assert.ok(stableDownloads.every(key => objects.has(root + key)));
  await updatePointers(dir, { ...options, minVersion: 'clear' }, store);
  assert.equal(JSON.parse(objects.get(root + 'latest.json')!).minVersion, undefined);
});

test('public withdrawal preview and rollback agree, clear the rollout and ignore inactive history', async t => {
  const { manifest, store, root, objects, events } = existingChannel();
  const options = { channel: 'stable', feedsOnly: false, rollbackTo: '0.1.0', fromVersion: '0.1.0' };
  const rolloutKey = root + 'rollout.json';
  let missingStatus = 404;
  t.mock.method(globalThis, 'fetch', async (url: URL) => {
    const content = objects.get(url.pathname.slice(1));
    return new Response(content, { status: content ? 200 : missingStatus });
  });
  assert.equal((await updatePointers(temp(t), options)).previous, '0.1.0');
  missingStatus = 503;
  await assert.rejects(updatePointers(temp(t), options), /HTTP 503/);
  objects.set(rolloutKey, JSON.stringify({ ...manifest, version: '0.1.3', tag: 'v0.1.3' }));
  const preview = await updatePointers(temp(t), options);
  assert.equal(preview.previous, '0.1.3');
  assert.deepEqual(preview.manifest.revokedVersions, ['0.1.3']);
  assert.deepEqual(events, []);
  // A same-version withdrawal can follow a failure between latest.json and GitHub Latest.
  await assert.rejects(updatePointers(temp(t), { ...options, preflight(_, promoting, sameVersion) {
    if (promoting || sameVersion) throw new Error('pending GitHub promotion');
  } }, store), /pending GitHub promotion/);
  assert.ok(!events.some(e => /^(put|copy) /.test(e)));
  const withdrawn = await updatePointers(temp(t), options, store);
  assert.equal(withdrawn.previous, preview.previous);
  assert.deepEqual(JSON.parse(objects.get(rolloutKey)!), { active: false });
  objects.set(root + 'latest.json', JSON.stringify({ ...manifest, version: '0.1.2' }));
  const second = await updatePointers(temp(t), { ...options, fromVersion: '0.1.2',
    preflight(_, promoting, sameVersion) { assert.equal(promoting || sameVersion, false); },
  }, store);
  assert.deepEqual(second.manifest.revokedVersions, ['0.1.2']);
  assert.equal(second.previous, '0.1.2');
});

test('a rollback retry preserves the revoked version after the manifest write but before the alias copy', async t => {
  const { manifest, store, root, objects } = existingChannel();
  const options = { channel: 'stable', feedsOnly: false, rollbackTo: manifest.tag };
  objects.set(root + 'latest.json', JSON.stringify({ ...manifest, version: '0.1.5', tag: 'v0.1.5' }));
  await assert.rejects(updatePointers(temp(t), { ...options, fromVersion: '0.1.5' },
    { ...store, copy() { throw new Error('interrupted alias copy'); } }), /interrupted alias copy/);
  const retry = await updatePointers(temp(t), { ...options, fromVersion: manifest.version,
    preflight(target, promoting, sameVersion) {
      assert.equal(sameVersion, true);
      assert.equal(promoting, false);
      assert.deepEqual(target.revokedVersions, ['0.1.5']);
    },
  }, store);
  assert.deepEqual(retry.manifest.revokedVersions, ['0.1.5']);
});

test('rollback verifies and restores the published tag even without a v prefix', async t => {
  const { store, root, manifest, objects } = existingChannel();
  const release = { ...githubRelease(manifest), tag_name: '0.1.0' };
  const releases = [release, { tag_name: 'v0.1.0', draft: true }];
  assert.throws(() => rollbackTag('0.1.1', releases), /one published/);
  assert.throws(() => rollbackTag('0.1.0', [...releases, githubRelease(manifest)]), /one published/);
  objects.set(root + 'latest.json', JSON.stringify({ ...manifest, version: '0.2.0', tag: 'v0.2.0' }));
  const calls: string[] = [];
  const outcome = await updatePointers(temp(t), {
    channel: 'stable', feedsOnly: false, rollbackTo: '0.1.0', fromVersion: '0.2.0',
    rollbackTag: version => rollbackTag(version, releases),
    preflight(candidate) {
      promotionTarget(candidate.tag, candidate.channel, false, path => {
        calls.push(path);
        return JSON.stringify(release);
      });
    },
  }, store);
  assert.deepEqual(calls, ['tags/0.1.0']);
  assert.equal(outcome.manifest.tag, release.tag_name);
  assert.equal(JSON.parse(objects.get(root + 'latest.json')!).tag, release.tag_name);
});

test('rollback requires exact confirmation, revokes the bad tag and checks GitHub Latest', async t => {
  const { manifest, store, root, objects, events } = existingChannel();
  objects.set(root + 'latest.json', JSON.stringify({ ...manifest, version: '0.2.0', minVersion: '0.2.0' }));
  const options = { channel: 'stable', feedsOnly: false, rollbackTo: '0.1.0' };
  for (const fromVersion of [undefined, '0.1.0', 'v0.2.0']) {
    await assert.rejects(updatePointers(temp(t), { ...options, fromVersion }, store), /from_version/);
  }
  assert.ok(!events.some(e => /^(put|copy) /.test(e)));
  const outcome = await updatePointers(temp(t), { ...options, fromVersion: '0.2.0' }, store);
  assert.equal(outcome.manifest.minVersion, undefined);
  assert.deepEqual(outcome.manifest.revokedVersions, ['0.2.0']);
  await assert.rejects(publish({ ...manifest, version: '0.2.0' }, temp(t), store), /revoked/);
  const release = githubRelease(manifest);
  const get = () => JSON.stringify(release);
  assert.throws(() => promotionTarget(release.tag_name, 'stable', true, get), /Latest/);
  assert.throws(() => promotionTarget(release.tag_name, 'test', false, get), /published/);
  const target = promotionTarget(release.tag_name, 'stable', false, get);
  const writes: string[] = [];
  moveLatest(target, (path, method, input) => {
    if (method === 'PATCH') writes.push(path + ' ' + input);
    return get();
  });
  assert.deepEqual(writes, ['42 {"make_latest":"true"}']);
  assert.throws(() => moveLatest(target, () => '{}'), /verification/);
  const rollback = buildCard(manifest, true, null, '0.2.0', mirror).card;
  assert.equal(rollback.header.template, 'red');
  assert.match(rollback.header.title.content, /0\.2\.0 → 0\.1\.0/);
  assert.ok(JSON.stringify(rollback.body).includes(mirror + '/stable/0.1.0/'));
});

test('compatibility follows release names and never renames historical or unrelated assets', () => {
  for (const channel of ['stable', 'test']) {
    const { manifest } = existingChannel('OpenDesign-TV', channel, '0.1.3');
    assert.deepEqual(compatPayloadPairs(manifest, 'OpenDesign-TV'), []);
    assert.deepEqual(compatPayloadPairs(manifest, 'OpenTV'), []);
    assert.deepEqual(latestAliasNames(channel, 'linux-x64', '-linux-x86_64.AppImage', 'OpenDesign-TV'),
      ['OpenDesign-TV-linux-x86_64.AppImage']);
    assert.deepEqual(latestAliasNames(channel, 'win-x64', '-win-x64-setup.exe', 'OpenDesign-TV'),
      channel === 'stable' ? ['OpenDesign-TV-win-x64-setup.exe', 'OpenTV-win-x64-setup.exe'] : ['OpenDesign-TV-win-x64-setup.exe']);
  }
  const name = 'OpenTV-0.1.4-win-x64-setup.exe';
  assert.equal(compatFeedAssetName(name, '0.1.4'), 'OpenDesign-TV-0.1.4-win-x64-setup.exe');
  assert.equal(compatFeedAssetName(name, '0.1.4', 'OpenTV', ''), name);
  assert.equal(compatFeedAssetName(name, '0.1.5', 'OpenTV'), name);
  const { manifest } = existingChannel('OpenTV', 'stable', '0.1.4');
  const source = `version: 0.1.4\nfiles: [{url: '${name}'}] # ${name}\npath: "${name}"\nreleaseNotes: ${name}\n`;
  const target = '0.1.4/OpenDesign-TV-0.1.4-win-x64-setup.exe';
  assert.equal(channelFeed(source, manifest, undefined, 'OpenTV'),
    source.replace(`'${name}'`, `'${target}'`).replace(`"${name}"`, `"${target}"`));
});

test('a test release without Intel has only four compatibility objects and refuses incomplete updater metadata', () => {
  const { manifest } = existingChannel('OpenTV', 'test', '0.1.4-test.1');
  manifest.files = manifest.files.filter(f => !f.name.includes('mac-x64'));
  const pairs = compatPayloadPairs(manifest, 'OpenTV');
  assert.equal(pairs.length, 4);
  assert.ok(pairs.every(pair => /mac-arm64\.zip|win-x64-setup\.exe/.test(pair.compatKey)));
  const dmg = 'OpenTV-0.1.4-test.1-mac-arm64.dmg';
  assert.throws(() => channelFeed(`version: 0.1.4-test.1\npath: ${dmg}\nfiles: [{url: ${dmg}}]`, manifest, undefined, 'OpenTV'),
    /No compatibility copy/);
  manifest.files = manifest.files.filter(f => !f.name.endsWith('.zip.blockmap'));
  assert.throws(() => compatPayloadPairs(manifest, 'OpenTV'), /Missing updater blockmap/);
});

function renamedRelease(t: TestContext, channel = 'stable') {
  const version = channel === 'test' ? '0.1.4-test.1' : '0.1.4';
  const state = existingChannel('OpenTV', channel, version, true);
  const { prefix, root, objects, manifest, store } = state;
  const dir = temp(t);
  const files = join(dir, 'files');
  mkdirSync(files);
  for (const { name } of manifest.files) {
    writeFileSync(join(files, name), objects.get(prefix + name)!);
    objects.delete(prefix + name);
  }
  objects.delete(root + 'latest.json');
  const upload = (percentage?: number, latest = true) => publish(manifest, dir, store, latest, percentage, undefined, undefined, undefined, 'OpenTV');
  const mirrors = ['mac-arm64.zip', 'mac-x64.zip', 'win-x64-setup.exe'].flatMap(suffix => {
    const key = prefix + 'OpenDesign-TV-' + version + '-' + suffix;
    return [key, key + '.blockmap'];
  });
  return { ...state, dir, files, upload, mirrors, version };
}

for (const channel of ['stable', 'test']) {
  test(channel + ' first full publish keeps canonical assets, checks six mirrors and serves both installer names', async t => {
    const { upload, root, prefix, objects, manifest, files, events, mirrors, version } = renamedRelease(t, channel);
    if (channel === 'test') {
      t.mock.property(process, 'env', { ...testEnv, APPLE_TEAM_ID: 'ABCD123456' });
    }
    checkInstalledClients(manifest, files, 'OpenTV');
    assert.equal((await upload()).pointersUpdated, true);
    const claim = events.indexOf('put ' + root + 'latest.json');
    for (const key of mirrors) {
      const copy = events.indexOf('copy ' + key);
      const check = events.indexOf('check ' + key);
      assert.ok(copy > events.indexOf('check ' + prefix + sums) && check > copy && check < claim);
      assert.equal(objects.get(key), objects.get(key.replace('OpenDesign-TV-', 'OpenTV-')));
    }
    for (const feed of ['latest.yml', 'latest-mac.yml']) {
      const canonical = objects.get(prefix + feed)!;
      assert.equal(objects.get(root + feed), canonical.replaceAll('OpenTV-', version + '/OpenDesign-TV-'));
      assert.equal(readFileSync(join(files, feed), 'utf8'), canonical);
    }
    assert.equal(events.filter(e => e.startsWith('copy ' + root + 'latest/')).length, 8);
    for (const suffix of ['mac-arm64.dmg', 'mac-x64.dmg', 'win-x64-setup.exe', 'linux-x86_64.AppImage']) {
      for (const product of ['OpenDesign-TV', 'OpenTV']) {
        assert.equal(objects.get(root + 'latest/' + product + '-' + suffix), 'OpenTV-' + version + '-' + suffix);
      }
    }
    events.length = 0;
    await upload();
    assert.ok(!events.some(e => e.startsWith('copy ' + prefix)));
    objects.set(mirrors[0], 'x'.repeat(objects.get(mirrors[0])!.length));
    events.length = 0;
    await assert.rejects(upload(), /Refusing to overwrite/);
    assert.ok(events.every(e => !/^(put|copy) /.test(e)));
  });
}

test('10% rollout checks every mirror before staging and rechecks them before increasing coverage', async t => {
  const { root, objects, mirrors, store, events, upload } = renamedRelease(t);
  const current = JSON.stringify(existingChannel('OpenDesign-TV', 'stable', '0.1.3').manifest);
  objects.set(root + 'latest.json', current);
  await upload(10);
  const staged = events.indexOf('put ' + root + 'rollout.json');
  for (const key of mirrors) {
    const copy = events.indexOf('copy ' + key);
    const check = events.indexOf('check ' + key);
    assert.ok(copy >= 0 && check > copy && check < staged);
  }
  assert.equal(objects.get(root + 'latest.json'), current);
  assert.ok(!events.some(e => e.startsWith('copy ' + root + 'latest/')));
  for (const feed of ['latest.yml', 'latest-mac.yml']) {
    const info = parse(objects.get(root + feed)!);
    assert.equal(info.stagingPercentage, 10);
    assert.match(info.path, /^0\.1\.4\/OpenDesign-TV-0\.1\.4-/);
  }
  const options = { tag: 'v0.1.4', channel: 'stable', feedsOnly: true, brandPrefix: 'OpenTV' };
  const missing = mirrors[5];
  const original = objects.get(missing)!;
  objects.delete(missing);
  events.length = 0;
  for (const percentage of [50, 100]) await assert.rejects(updatePointers(temp(t), { ...options, percentage }, store), /Public size check failed/);
  assert.ok(events.every(e => !/^(put|copy) /.test(e)));
  objects.set(missing, original);
  await updatePointers(temp(t), options, store);
  assert.equal(JSON.parse(objects.get(root + 'latest.json')!).version, '0.1.4');
});

test('both backfill paths prepare immutable mirrors without touching channel pointers', async t => {
  for (const latest of [true, false]) {
    const { root, objects, events, mirrors, upload } = renamedRelease(t);
    objects.set(root + 'latest.json', JSON.stringify(existingChannel('OpenTV', 'stable', '0.1.5').manifest));
    assert.equal((await upload(undefined, latest)).pointersUpdated, false);
    assert.deepEqual(events.filter(e => e.startsWith('copy ')).sort(), mirrors.map(key => 'copy ' + key).sort());
    assert.ok(mirrors.every(key => events.includes('check ' + key)));
    assert.ok(!events.includes('put ' + root + 'latest.json'));
  }
});

test('renamed releases can roll back across all three naming eras using canonical checksums', async t => {
  for (const version of ['0.1.0', '0.1.2', '0.1.4']) {
    const product = version === '0.1.2' ? 'OpenDesign-TV' : 'OpenTV';
    const { manifest, root, objects, events, store } = existingChannel(product, 'stable', version);
    objects.set(root + 'latest.json', JSON.stringify(existingChannel('OpenTV', 'stable', '0.1.5').manifest));
    const options = { channel: 'stable', fromVersion: '0.1.5', rollbackTo: version, feedsOnly: false, brandPrefix: 'OpenTV' };
    const pairs = compatPayloadPairs(manifest, 'OpenTV');
    assert.equal(pairs.length, version === '0.1.4' ? 6 : 0);
    if (pairs.length) {
      await assert.rejects(updatePointers(temp(t), options, store), /Public size check failed/);
      assert.ok(events.every(e => !/^(put|copy) /.test(e)));
      for (const pair of pairs) objects.set(pair.compatKey, objects.get(pair.sourceKey)!);
      events.length = 0;
    }
    await updatePointers(temp(t), options, store);
    assert.equal(events.filter(e => e.startsWith('check ')).length, manifest.files.length + pairs.length);
    const feedPrefix = version === '0.1.0' ? 'OpenTV' : 'OpenDesign-TV';
    assert.equal(parse(objects.get(root + 'latest.yml')!).path, version + '/' + feedPrefix + '-' + version + '-win-x64-setup.exe');
    assert.equal(objects.get(root + 'latest/OpenTV-win-x64-setup.exe'), product + '-' + version + '-win-x64-setup.exe');
  }
});

test('test publication derives compatibility paths from verified assets without a brand override', async t => {
  const { manifest, store, root, dir, objects, files, mirrors, events } = renamedRelease(t, 'test');
  t.mock.property(process, 'env', { ...testEnv, APPLE_TEAM_ID: 'ABCD123456' });
  await publish(manifest, dir, store);
  assert.equal(compatPayloadPairs(manifest).length, 6);
  const claim = events.indexOf('put ' + root + 'latest.json');
  for (const key of mirrors) {
    const check = events.indexOf('check ' + key);
    assert.ok(check >= 0 && check < claim, key);
    assert.equal(objects.get(key), objects.get(key.replace('OpenDesign-TV-', 'OpenTV-')));
  }
  checkInstalledClients(manifest, files);
  for (const feed of ['latest.yml', 'latest-mac.yml']) {
    const info = parse(objects.get(root + feed)!);
    for (const { url } of info.files) {
      assert.ok(url.startsWith('0.1.4-test.1/OpenDesign-TV-0.1.4-test.1-'));
      assert.ok(objects.has(root + url) && objects.has(root + url + '.blockmap'));
    }
  }
  for (const prefix of ['OpenTV', 'OpenDesign-TV']) {
    assert.equal(objects.get(root + 'latest/' + prefix + '-win-x64-setup.exe'), 'OpenTV-0.1.4-test.1-win-x64-setup.exe');
  }
});

test('rollback refuses same-size corruption in any compatibility payload or blockmap before writing pointers', async t => {
  const { manifest, root, objects, events, store } = existingChannel('OpenTV', 'stable', '0.1.4');
  const options = { channel: 'stable', fromVersion: '0.1.5', rollbackTo: '0.1.4', feedsOnly: false, brandPrefix: 'OpenTV' };
  const current = JSON.stringify(existingChannel('OpenTV', 'stable', '0.1.5').manifest);
  objects.set(root + 'latest.json', current);
  const pairs = compatPayloadPairs(manifest, 'OpenTV');
  assert.equal(pairs.length, 6);
  for (const { compatKey, sourceKey } of pairs) objects.set(compatKey, objects.get(sourceKey)!);
  for (const { compatKey, sourceKey, size } of pairs) {
    events.length = 0;
    objects.set(compatKey, 'x'.repeat(size));
    await assert.rejects(updatePointers(temp(t), options, store), /Rollback checksum mismatch/);
    assert.ok(events.every(event => !/^(put|copy) /.test(event)));
    assert.equal(objects.get(root + 'latest.json'), current);
    objects.set(compatKey, objects.get(sourceKey)!);
  }
});

test('renamed test assets cannot bypass compatibility mapping with the wrong version', () => {
  const { manifest } = existingChannel('OpenTV', 'test', '0.1.4-test.1');
  const release = githubRelease(manifest);
  const zip = release.assets.find(asset => asset.name.endsWith('.zip'))!;
  zip.name = zip.name.replace('0.1.4-test.1', '0.1.4');
  assert.throws(() => plan(release), /Unexpected release asset/);
});

test('manual downloads keep both brand names on stable and test when pointing at an older release', t => {
  for (const channel of ['test', 'stable']) {
    const { manifest, objects, root, prefix } = existingChannel('OpenDesign-TV', channel, '0.1.3', true);
    const files = temp(t);
    for (const name of ['latest-mac.yml', 'latest.yml']) writeFileSync(join(files, name), objects.get(prefix + name)!);
    const { copies } = channelObjects(manifest, files, undefined, 'OpenTV');
    assert.equal(copies.length, 8);
    for (const { suffix } of platforms) {
      for (const name of ['OpenTV', 'OpenDesign-TV']) {
        const alias = copies.find(copy => copy.key === root + 'latest/' + name + suffix);
        assert.equal(alias?.source, prefix + 'OpenDesign-TV-0.1.3' + suffix);
      }
    }
  }
});

test('a configured artifact prefix outside the history works across release, channel and legacy feeds', t => {
  const previous = BRAND.artifactPrefix;
  t.after(() => { Object.assign(BRAND, { artifactPrefix: previous }); });
  for (const product of ['Example-Studio', 'OpenTV-Studio']) {
    Object.assign(BRAND, { artifactPrefix: product });
    const version = '0.1.4-test.1';
    const { manifest, objects, root, prefix } = existingChannel(product, 'test', version, true);
    const files = temp(t);
    for (const name of ['latest-mac.yml', 'latest.yml']) writeFileSync(join(files, name), objects.get(prefix + name)!);
    const { copies } = channelObjects(manifest, files);
    assert.equal(copies.length, 8);
    for (const { suffix } of platforms) {
      for (const name of [product, 'OpenDesign-TV']) {
        assert.equal(copies.find(copy => copy.key === root + 'latest/' + name + suffix)?.source,
          prefix + product + '-' + version + suffix);
      }
    }
    assert.equal(compatFeedAssetName(product + '-' + version + '-mac-arm64.zip', version),
      'OpenDesign-TV-' + version + '-mac-arm64.zip');
    assert.equal(compatPayloadPairs(manifest).length, 6);
    checkInstalledClients(manifest, files);
    const old = existingChannel('OpenTV', 'test', '0.1.4', true);
    for (const name of ['latest-mac.yml', 'latest.yml']) writeFileSync(join(files, name), old.objects.get(old.prefix + name)!);
    const rollback = channelObjects(old.manifest, files);
    assert.equal(compatPayloadPairs(old.manifest).length, 6);
    for (const alias of [product, 'OpenTV', 'OpenDesign-TV']) {
      assert.ok(rollback.copies.some(copy => copy.key === old.root + 'latest/' + alias + '-linux-x86_64.AppImage'));
    }
  }
});

test('only sync downstream of the approved desktop release skips a second production approval', () => {
  const { sync } = parse(readFileSync(new URL('../.github/workflows/release-sync.yml', import.meta.url), 'utf8')).jobs;
  const { release, sync: caller } = parse(readFileSync(new URL('../.github/workflows/desktop-release.yml', import.meta.url), 'utf8')).jobs;
  assert.equal(release.environment, "${{ !inputs.dry_run && 'desktop-production-release' || '' }}");
  assert.equal(caller.needs, 'release');
  assert.equal(caller.if, '!inputs.dry_run');
  assert.equal(caller.uses, './.github/workflows/release-sync.yml');
  assert.equal(caller.with.dry_run, false);
  assert.equal(caller.with.tag, '${{ github.ref_name }}');

  const evaluate = new Function('github', 'inputs', 'format', 'return ' + sync.environment.slice(3, -2));
  const format = (pattern: string, ...values: string[]) => pattern.replace(/\{(\d+)\}/g, (_, i) => values[i]);
  const repository = 'nexu-io/opentv';
  const tag = 'v0.1.5';
  const ref = 'refs/tags/' + tag;
  const environment = (workflow: string, event: string, inputs: object, source = ref) =>
    evaluate({ repository, event_name: event, workflow_ref: repository + '/.github/workflows/' + workflow + '.yml@' + source }, inputs, format);
  const approved = { ...caller.with, tag };
  const production = 'desktop-production-release';
  for (const event of ['push', 'workflow_dispatch']) {
    assert.equal(environment('desktop-release', event, approved), '');
    assert.equal(environment('desktop-release', event, approved, 'refs/tags/v0.1.4'), production);
    assert.equal(environment('other', event, approved), production);
  }
  assert.equal(environment('release-sync', 'release', {}), production);
  for (const source of ['refs/heads/main', ref]) {
    for (const inputs of [approved, { tag, feeds_only: true }, { rollback_to: '0.1.4' }]) {
      assert.equal(environment('release-sync', 'workflow_dispatch', { ...inputs, dry_run: false }, source), production);
      assert.equal(environment('release-sync', 'workflow_dispatch', { ...inputs, dry_run: true }, source), '');
    }
  }
});
