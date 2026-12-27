import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm, readFile, access } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { runShuohaoPipeline, ShuohaoGateError } from '../server/shuohao/pipeline.ts';
import {
  splitLongLine,
  extractEvidence,
  dialogueSec,
  buildOutlineFromFragment,
} from '../server/shuohao/builders.ts';
import type { Dict } from '../server/shuohao/builders.ts';

const NOVEL = `暴雨夜的天台上，积水倒映着远处霓虹红光。沈知微穿着一条剪裁利落的黑色晚礼服，长发被雨浇透贴在颈侧，却半步不退。她把一只手掌长的黑色金属密钥匣护在胸口，指节微微收紧。
天台边缘的雨幕被一道轮廓光撕开，赤鸢一步踏出落在积水里，水浪向四周散开，她肩后斜背着一柄黑色大剑。赤鸢的机械面罩亮起暗红色V形光纹。
沈知微说：“密码我已经改过了，谁也别想拿回去。”
赤鸢回答：“你改的是锁，不是命。”
沈知微把密钥匣推到对方面前，说：“里面装的不是坐标，是你的名字。”
密钥匣指示灯骤然急促闪烁，赤鸢低声说：“我的出厂编号……早就注销了。”
下一秒，四周黑暗里亮起一排无人机红眼，缓缓包围过来。`;

test('builder primitives: splitLongLine verbatim & extractEvidence 100% substring', () => {
  const long = '密码我已经改过了谁也别想拿回去就算你把锁换掉也没有用这句话超过二十个汉字需要切开';
  const parts = splitLongLine(long, 20);
  assert.ok(parts.length >= 2);
  for (const p of parts) assert.ok([...p].length <= 20, `part too long: ${p}`);
  assert.equal(parts.join(''), long);
  assert.ok(dialogueSec('密码我已经改过了，谁也别想拿回去。') > 0);

  const quotes = extractEvidence(NOVEL, ['沈知微', '知微'], 3);
  assert.equal(quotes.length, 3);
  for (const q of quotes) assert.ok(NOVEL.includes(q), `evidence must be exact substring: ${q}`);

  const ol = buildOutlineFromFragment({
    title: '雨夜密钥', logline: '雨夜天台接头反转',
    characters: [{ name: '沈知微', aliases: ['知微'], role: '女主', arc: '从防备到亮牌' }, { name: '赤鸢', aliases: [], role: '机甲', arc: '从取物到护人' }],
    scene: { name: '雨夜天台' }, prop: { name: '密钥匣', function: '藏名单' },
    synopsis: '暴雨夜天台两人对峙', hook: '匣子为何发烫', suspense: '红眼是谁',
    beats: [
      { type: '悬念钩', setup: 'a', payoff: 'b' },
      { type: '身份揭破', setup: 'a', payoff: 'b' },
      { type: '危机悬念', setup: 'a', payoff: 'b' },
    ],
  }, { novelText: NOVEL, targetSeconds: 30, sourceTitle: '雨夜密钥' });
  assert.equal((ol.characters as Dict[]).length, 2);
  assert.ok(JSON.stringify(ol).includes('雨戏') === true, 'warnings auto-includes 雨戏 when synopsis has 雨');
});

test('five official gates pass end-to-end offline + asset reuse + image channel + film bridge', { timeout: 180_000 }, async (t) => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'opentv-shuohao-test-'));
  t.after(async () => { await rm(tmp, { recursive: true, force: true }); });

  // Two fake project reference images on disk (real minimal PNG header bytes are fine for copy/localImages).
  const refDir = path.join(tmp, 'proj-assets');
  await mkdir(refDir, { recursive: true });
  const ref1 = path.join(refDir, 'ref1.png');
  const ref2 = path.join(refDir, 'ref2.png');
  await writeFile(ref1, Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex'));
  await writeFile(ref2, Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex'));

  const fakeStore = {
    getProject: async () => ({ id: 'p-test', rootDir: tmp }),
    listAssets: async () => [
      { kind: 'image', relativePath: 'assets/images/ref1.png' },
      { kind: 'image', relativePath: 'assets/images/ref2.png' },
    ],
    resolveAssetAbsolutePath: async (_pid: string, rel: string) => rel.includes('ref1') ? ref1 : ref2,
  } as never;

  let generatedCount = 0;
  const mockProviders = {
    generateText: async (req: { messages: Array<{ role: string; content: string }> }) => {
      const sys = req.messages[0]?.content || '';
      const user = req.messages[1]?.content || '';
      if (sys.includes('短剧改编大纲师')) {
        return { content: JSON.stringify({
          title: '雨夜密钥', logline: '雨夜接头揭开猎杀名单', genre: '近未来机甲悬疑',
          characters: [
            { name: '沈知微', aliases: ['知微'], role: '数据信使', arc: '从孤身守匣到主动亮牌' },
            { name: '赤鸢', aliases: [], role: '机甲女武神', arc: '从奉命取匣到护人觉醒' },
          ],
          scene: { name: '雨夜天台' }, prop: { name: '密钥匣', function: '装载猎杀名单与机体身世证据' },
          synopsis: '暴雨夜天台上，沈知微抱着密钥匣与踏雨而来的赤鸢对峙，拒绝交出密码后透露匣内并非坐标，而是对方的名字。密钥匣红光骤亮，四周黑暗里随即亮起无人机红眼。',
          hook: '密钥匣为何在机甲靠近时发烫发亮', suspense: '四周亮起的无人机红眼在找谁',
          keepWhy: '天台雨夜反差强且一景到底省资产', cutWhat: '地下机房追逐过程', cutWhy: '短片只留主场对手戏',
          beats: [
            { type: '悬念钩', setup: '密钥匣拒绝交出', payoff: '雨夜红光逼近匣面发烫' },
            { type: '身份揭破', setup: '机甲奉命来取密钥', payoff: '匣内写着机体自己的名字' },
            { type: '危机悬念', setup: '名单暴露将被清算', payoff: '四周亮起无人机红眼合围' },
          ],
        }) };
      }
      if (sys.includes('角色视觉设定师')) {
        return { content: JSON.stringify({
          characters: [
            { id: 'C01', aliases: ['知微'], oneLiner: '年轻黑客信使', gender: '女', ageRange: '二十四岁', identity: '数据信使',
              labelZh: '黑裙女子', appearanceZh: '黑色吊带晚礼服，长发微湿，身形修长，眼神冷静警惕',
              appearanceEn: 'A slender young Chinese woman with long damp black hair in a tailored black spaghetti-strap evening dress, calm guarded eyes, holding a small matte black titanium case',
              personality: ['冷静', '果决', '嘴硬心软'], temperament: '低声但字字清楚', motivation: '守住名单', timbreZh: '清冷女声', voiceEmotion: '戒备克制',
              voicePromptEn: 'low alto female voice, cool clear timbre, slow measured pace, restrained tension' },
            { id: 'C02', aliases: [], oneLiner: '黑红机甲女武神', gender: '机体', ageRange: '未知', identity: '战斗机体',
              labelZh: '机甲女武神', appearanceZh: '哑光黑与深红机甲外壳，V形红光面罩，背着大剑',
              appearanceEn: 'A tall sleek combat mecha with matte black and crimson armor plates, a glowing red V-shaped visor, and a massive black greatsword on its back',
              personality: ['冷峻', '守序', '迟疑'], temperament: '合成女声平静', motivation: '执行取回指令', timbreZh: '低沉合成女声', voiceEmotion: '平稳转迟疑',
              voicePromptEn: 'deep level synthetic female voice, metallic resonance, even slow tempo' },
          ],
        }) };
      }
      if (sys.includes('场景与道具美术设定师')) {
        return { content: JSON.stringify({
          scenes: [{
            id: 'S01', summary: '旧电信大厦顶部天台，女儿墙与锈钢栏杆围合，左侧方形通风机组，右侧红信标杆，积水倒映霓虹。', lightingState: '雨夜霓虹',
            lightingEn: 'heavy night rain, wet concrete reflecting cyan and red neon, red beacon glow, cool rim light',
            imagePromptEn: 'Rain-soaked rooftop of an old telecom tower at night, square metal ventilation unit on the left, tall red signal beacon pole on the right, weathered concrete parapet, deep puddles reflecting cyan and red neon skyline',
            anchors: [
              { name: '方形通风机组', desc: '左侧齐腰高深灰金属百叶通风箱' },
              { name: '积水霓虹倒影', desc: '地面深色积水拉出青红光条' },
              { name: '红色信号信标杆', desc: '远端细长金属杆顶亮红灯' },
              { name: '女儿墙与铁栏杆', desc: '斑驳水泥矮墙配锈钢管栏杆' },
            ],
          }],
          props: [{
            id: 'P01', scale: '手持级', summary: '黑钛金属密码匣，中央菱形红晶核随状态变色，是接头与反转的信物。',
            imagePromptEn: 'A compact rectangular matte black titanium data case at handheld scale with a glowing crimson diamond core encircled by machined rings and two flat metal latches',
            anchors: [
              { name: '菱形红光核心', desc: '盒盖中央凸起菱形红晶核' },
              { name: '倒角黑钛外壳', desc: '哑光黑钛倒角金属边' },
              { name: '侧面双卡扣', desc: '右侧两枚扁平金属卡扣' },
            ],
            states: [
              { state: '闭合待机', prompt: 'closed lid at handheld scale, steady soft red core glow' },
              { state: '解锁告警', prompt: 'open alert state at handheld scale, intense crimson beam' },
            ],
          }],
        }) };
      }
      if (sys.includes('短剧编剧')) {
        return { content: JSON.stringify({
          openingVisual: '雨夜天台上，沈知微半跪在积水边双手捧着密钥匣，匣面红光刺破雨幕',
          flow: [
            { speaker: 'C01', text: '密码我已经改过了，谁也别想拿回去。', delivery: '压低声音硬气' },
            { speaker: 'none', text: '赤鸢踏破积水走出雨幕，肩后大剑泛着冷光，面罩红光锁住对方' },
            { speaker: 'C02', text: '你改的是锁，不是命。', delivery: '低沉合成女声' },
            { speaker: 'none', text: '沈知微缓缓起身把密钥匣托在掌心递出半寸，红光映亮她的下颌' },
            { speaker: 'C01', text: '里面装的不是坐标，是你的名字。', delivery: '一字一顿' },
            { speaker: 'none', text: '密钥匣卡扣弹开一线，红色扫描光扫过赤鸢的面罩，机械指节僵在半空' },
            { speaker: 'C02', text: '我的出厂编号……早就注销了。', delivery: '合成声迟疑' },
            { speaker: 'none', text: '赤鸢猛地反手抽出大剑红光暴涨，横跨一步把沈知微护在身后' },
            { speaker: 'none', text: '天台四周的黑暗里一排无人机红眼同时亮起，从四面八方缓缓逼近' },
          ],
        }) };
      }
      if (sys.includes('分镜画面提示词师')) {
        // Count how many 切N entries requested.
        const matches = [...user.matchAll(/^切(\d+) \[/gm)];
        const n = matches.length || 3;
        const sizes = ['medium', 'close', 'wide', 'close'];
        const cuts = Array.from({ length: n }, (_, i) => ({
          size: sizes[i % sizes.length],
          frameZh: `雨夜霓虹映着积水，黑裙女子与机甲女武神隔三步对峙，密钥匣红光刺破雨雾`,
          shotZh: `镜头缓缓推近黑裙女子手中的发光匣子，机甲女武神在雨中稳住身形`,
          actionEn: 'rain streaks glitter in cyan neon light as she shifts her grip on the metallic case and crimson reflections ripple across the wet concrete floor',
        }));
        return { content: JSON.stringify({
          summaryEn: 'two figures confront each other over a glowing metallic case until its secret is revealed and a ring of red lights closes in through the storm',
          cuts,
        }) };
      }
      return { content: '{}' };
    },
    generateImage: async () => {
      generatedCount += 1;
      return {
        modelId: 'mock-image', providerId: 'mock', estimatedCostUsd: 0,
        outputs: [{ buffer: Buffer.concat([Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex'), Buffer.alloc(256, 1)]), mimeType: 'image/png' }],
      };
    },
  } as never;

  const builtCalls: Dict[] = [];
  let startedCanvas = '';
  const workDir = path.join(tmp, 'out-pipeline');
  const res = await runShuohaoPipeline({
    novelText: NOVEL,
    workDir,
    targetSeconds: 30,
    channel: 'v3',
    start: true,
    assets: { 沈知微: 'ref1', 赤鸢: 'ref2' },
  }, {
    store: fakeStore,
    providers: mockProviders,
    projectId: 'p-test',
    buildCanvas: async (opts) => {
      builtCalls.push(opts as unknown as Dict);
      return {
        canvas: { id: 'canvas-mock-1', name: opts.name || 'mock' },
        name: opts.name || 'mock', shotCount: 3, totalDurationSec: 32,
        assetMap: { C01: 'assets/images/ref1.png', C02: 'assets/images/ref2.png' },
        missingSubjects: [], fallbackSegments: [], warnings: [],
      } as never;
    },
    startRun: async (canvasId) => {
      startedCanvas = canvasId;
      return { id: 'film-run-mock-1', status: 'running' };
    },
  });

  assert.equal(res.gateSummary.length, 5, 'all five official gates recorded');
  for (const g of res.gateSummary) assert.equal(g.ok, true, `${g.layer} must pass official validate`);
  assert.ok(res.gateSummary.every((g) => g.attempts <= 3));
  assert.equal(generatedCount, 2, 'scene and prop sheets generated via OpenTV image channel');
  assert.ok(res.sheetSources['沈知微'].includes('项目素材映射'));
  assert.ok(res.sheetSources['雨夜天台']?.includes('OpenTV出图渠道'));
  assert.equal(builtCalls.length, 1, 'canvas bridge invoked');
  const builtOpts = builtCalls[0];
  assert.equal(startedCanvas, 'canvas-mock-1');
  assert.equal(res.film?.runStarted, true);
  // All four sheets exist on disk.
  for (const key of ['C01', 'C02', 'S01', 'P01']) {
    const p = ((builtOpts.localImages as Dict) || {})[key] as string;
    assert.ok(p && (await readFile(p)).length > 0, `local sheet exists for ${key}`);
  }
  assert.ok(res.reports.length >= 4, 'official HTML reports written');

  // Test gate failure blocking: stub outline validate to always fail -> never builds canvas.
  const stubScript = path.join(tmp, 'fail-outline.mjs');
  await writeFile(stubScript, 'console.log("模拟违规：第 1 集缺爽点重量配比，质量门拒绝"); process.exit(1);\n', 'utf8');
  let builtAfterFail = false;
  let startedAfterFail = false;
  await assert.rejects(
    runShuohaoPipeline({ novelText: NOVEL, workDir: path.join(tmp, 'fail-pipeline'), maxGateAttempts: 2 }, {
      store: fakeStore,
      providers: mockProviders,
      projectId: 'p-test',
      scriptsOverride: {
        rootDir: path.dirname(stubScript),
        outline: stubScript,
        characters: path.join(path.dirname(stubScript), 'unused.mjs'),
        art: path.join(path.dirname(stubScript), 'unused.mjs'),
        script: path.join(path.dirname(stubScript), 'unused.mjs'),
        storyboard: path.join(path.dirname(stubScript), 'unused.mjs'),
      },
      buildCanvas: async () => { builtAfterFail = true; throw new Error('must not build'); },
      startRun: async () => { startedAfterFail = true; return {}; },
    }),
    (err: unknown) => {
      assert.ok(err instanceof ShuohaoGateError, `expected ShuohaoGateError got ${err}`);
      assert.match((err as Error).message, /管线已按规则停止/);
      return true;
    },
  );
  assert.equal(builtAfterFail, false, 'canvas must NEVER be built after gate failure');
  assert.equal(startedAfterFail, false, 'film run must NEVER start after gate failure');

  // Repo root must not have gained a .gates.jsonl from validate calls.
  await assert.rejects(access(path.join('D:/项目/openTV', '.gates.jsonl')), () => true);
});
