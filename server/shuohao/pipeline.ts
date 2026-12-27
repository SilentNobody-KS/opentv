import ZH from './zh-copy.json' with { type: 'json' };
import { appendFile, copyFile, mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { ProjectStore } from '../projects/store.ts';
import type { ProviderService } from '../providers/store.ts';
import {
  type StoryboardBuildResult,
  type StoryboardChannel,
  type StoryboardInputOptions,
} from '../film/storyboard.ts';
import { runShuohaoCli, resolveShuohaoScripts, seedOfficial, writeJsonFile, type ShuohaoScripts } from './cli.ts';
import {
  asStr,
  buildOutlineFromFragment,
  mergeArtFromSeedAndFragment,
  mergeCastFromSeedAndFragment,
  type Dict,
} from './builders.ts';
import { buildScriptFromSeedAndFlow, buildStoryboardFromCuts, planStoryboardCuts, type VisualFragment } from './script-board.ts';

const DEFAULT_STYLE = 'The target video uses a cinematic neo-noir sci-fi thriller look, photorealistic live-action texture with heavy realistic rain and wet reflective surfaces, moody cyan neon rim light contrasted with crimson red accent glow, shallow anamorphic lens highlights, high detail.';

export class ShuohaoGateError extends Error {
  readonly stage: string;
  readonly attempts: number;
  constructor(stage: string, attempts: number, detail: string) {
    super(`${ZH["p100"]}${stage}${ZH["p101"]}${attempts}${ZH["p102"]}${detail.slice(-1800)}`);
    this.name = 'ShuohaoGateError';
    this.stage = stage;
    this.attempts = attempts;
  }
}

export interface ShuohaoPipelineOptions {
  novelText?: string;
  novelPath?: string;
  title?: string;
  targetSeconds?: number;
  workDir?: string;
  imagesDir?: string;
  /** Subject key (C01 / 角色名 / S01 / 场景名 / P01 / 道具名) -> project asset fragment (e.g. ref1) or local image path. */
  assets?: Record<string, string>;
  style?: string;
  channel?: StoryboardChannel;
  resolution?: string;
  retries?: number;
  start?: boolean;
  maxGateAttempts?: number;
  generateMissingSheets?: boolean;
  skillsRoot?: string;
  signal?: AbortSignal;
  textModel?: string;
  textProviderId?: string;
  imageModel?: string;
}

export interface PipelineRuntime {
  store: ProjectStore;
  providers: Pick<ProviderService, 'generateText'> & Partial<Pick<ProviderService, 'generateImage'>>;
  projectId: string;
  imageModel?: string;
  buildCanvas?: (opts: StoryboardInputOptions & {
    localImages?: Record<string, string>;
    imagesDir?: string;
    allowMissingRefs?: boolean;
  }) => Promise<StoryboardBuildResult>;
  startRun?: (canvasId: string, retries: number) => Promise<Record<string, unknown>>;
  onStage?: (stage: string, info: string) => void;
  scriptsOverride?: ShuohaoScripts;
}

export interface GateRecord {
  layer: string;
  ok: boolean;
  attempts: number;
  summary: string;
}

export interface ShuohaoPipelineResult {
  ok: boolean;
  workDir: string;
  projectId: string;
  novelChars: number;
  gateSummary: GateRecord[];
  sheetSources: Record<string, string>;
  outline: Dict;
  cast: Dict;
  art: Dict;
  script: Dict;
  storyboard: Dict;
  storyboardSummary: {
    segmentCount: number;
    cutCount: number;
    segmentIds: string[];
    segmentDurations: number[];
    totalDurationSec: number;
    estimatedScriptSec: number;
    targetSeconds: number;
  };
  reports: string[];
  h3PackDir: string;
  film?: {
    canvasId: string;
    name: string;
    shotCount: number;
    totalDurationSec: number;
    assetMap: Record<string, string>;
    missingSubjects: Array<{ key: string; label: string }>;
    fallbackSegments: string[];
    runStarted: boolean;
    runId?: string;
  };
}

function parseJsonLoose(text: string): Dict | null {
  const raw = String(text || '').trim();
  if (!raw) return null;
  const tries = [raw, raw.replace(/^```(?:json)?/i, '').replace(/```$/i, '').trim()];
  const first = raw.indexOf('{');
  const last = raw.lastIndexOf('}');
  if (first >= 0 && last > first) tries.push(raw.slice(first, last + 1));
  for (const t of tries) {
    try {
      const parsed = JSON.parse(t);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Dict;
    } catch (err) {
      void (err instanceof SyntaxError);
      continue;
    }
  }
  return null;
}

function lastLines(s: string, n = 8): string {
  const lines = s.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  return lines.slice(-n).join('；').slice(0, 900);
}

async function existsFile(p: string): Promise<boolean> {
  try {
    return (await stat(p)).isFile();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') return false;
    return false;
  }
}

/** Match a project image asset fragment the same way storyboard.ts fuzzy-matches. */
function fuzzyAssetMatch(assets: Array<{ relativePath: string; name?: string }>, wanted: string) {
  const norm = (s: string) => s.replace(/\\/g, '/').toLowerCase();
  const byPath = assets.find((a) => norm(a.relativePath) === norm(wanted));
  if (byPath) return byPath;
  const w = norm(wanted);
  const inc = assets.filter((a) => norm(a.relativePath).includes(w) || norm(path.basename(a.relativePath)).includes(w));
  if (inc.length === 1) return inc[0];
  if (inc.length > 1) return inc[0];
  return undefined;
}

function lcsLen(a: string, b: string): number {
  const s1 = (a || '').toLowerCase();
  const s2 = (b || '').toLowerCase();
  if (!s1 || !s2) return 0;
  const dp = Array.from({ length: s2.length + 1 }, () => 0);
  let best = 0;
  for (let i = 1; i <= s1.length; i++) {
    let prev = 0;
    for (let j = 1; j <= s2.length; j++) {
      const tmp = dp[j];
      dp[j] = s1[i - 1] === s2[j - 1] ? prev + 1 : dp[j];
      if (dp[j] > best) best = dp[j];
      prev = tmp;
    }
  }
  return best;
}

async function findSheetInDir(rootDir: string, names: string[]): Promise<string | null> {
  const out: string[] = [];
  const walk = async (dir: string, depth: number) => {
    let entries;
    try { entries = await readdir(dir, { withFileTypes: true }); } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      return;
    }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory() && depth < 2) await walk(full, depth + 1);
      else if (e.isFile() && /\.(png|jpg|jpeg|webp)$/i.test(e.name)) out.push(full);
    }
  };
  await walk(rootDir, 0);
  for (const n of names) {
    if (!n) continue;
    const target = `${n}-sheet`.toLowerCase();
    const exact = out.find((f) => path.basename(f, path.extname(f)).toLowerCase() === target);
    if (exact) return exact;
  }
  for (const n of names) {
    if (!n) continue;
    const inc = out.find((f) => path.basename(f).toLowerCase().includes(n.toLowerCase()) && f.toLowerCase().includes('sheet'));
    if (inc) return inc;
  }
  // Fuzzy LCS >= 2 chars (prefer sheet files with highest LCS overlap, e.g. 暴雨天台 vs 雨夜天台).
  let bestFile: string | null = null;
  let bestScore = 1;
  for (const f of out) {
    const stem = path.basename(f, path.extname(f)).replace(/-sheet$/i, '');
    for (const n of names) {
      if (!n) continue;
      const score = lcsLen(n, stem);
      const bonus = f.toLowerCase().includes('sheet') ? 0.5 : 0;
      const total = score + bonus;
      if (score >= 2 && total > bestScore) {
        bestScore = total;
        bestFile = f;
      }
    }
  }
  return bestFile;
}

export async function runShuohaoPipeline(opts: ShuohaoPipelineOptions, rt: PipelineRuntime): Promise<ShuohaoPipelineResult> {
  const scripts = rt.scriptsOverride || await resolveShuohaoScripts(opts.skillsRoot);

  let novelText = (opts.novelText || '').trim();
  if (!novelText && opts.novelPath?.trim()) {
    const p = opts.novelPath.trim();
    if (!(await existsFile(p))) throw new Error(`${ZH["p99"]}${p}`);
    novelText = (await readFile(p, 'utf8')).trim();
  }
  if (novelText.length < 40) throw new Error(ZH["p98"]);

  const proj = await rt.store.getProject(rt.projectId) as unknown as { rootDir?: string };
  const stamp = new Date().toISOString().replace(/[-:TZ.]/g, '').slice(0, 14);
  const workDir = path.resolve(opts.workDir?.trim() || path.join(proj.rootDir || '.', 'assets', 'shuohao', `run-${stamp}`));
  await mkdir(workDir, { recursive: true });
  const novelFile = path.join(workDir, 'novel-source.txt');
  let prevNovelText = '';
  let prevNovelErr: unknown;
  if (await existsFile(novelFile)) {
    try { prevNovelText = (await readFile(novelFile, 'utf8')).trim(); } catch (err) { prevNovelText = ''; prevNovelErr = err; }
  }
  await writeFile(novelFile, novelText, 'utf8');

  const sourceTitle = (opts.title || '').trim()
    || (opts.novelPath ? path.basename(opts.novelPath, path.extname(opts.novelPath)) : '')
    || ZH["p97"];
  const targetSeconds = Math.max(15, Math.min(90, Math.round(opts.targetSeconds || 30)));
  const maxAttempts = Math.max(1, Math.min(4, opts.maxGateAttempts || 3));
  const gateSummary: GateRecord[] = [];
  const logPath = path.join(workDir, 'pipeline-log.jsonl');
  const stageLog = (stage: string, info: string) => {
    void appendFile(logPath, JSON.stringify({ at: new Date().toISOString(), stage, info }) + '\n', 'utf8').catch((err: unknown) => { rt.onStage?.('log-write-failed', String(err)); });
    rt.onStage?.(stage, info);
  };
  if (prevNovelErr) stageLog('cache-read', String(prevNovelErr));
  let upstreamCached = prevNovelText === novelText.trim();
  if (upstreamCached) stageLog('cache', ZH["p110"]);
  const tryCachedLayer = async (filePath: string, cliScript: string, validateArgs: string[], layerName: string): Promise<Dict | null> => {
    if (!upstreamCached || !(await existsFile(filePath))) return null;
    try {
      const cached = JSON.parse(await readFile(filePath, 'utf8')) as Dict;
      const res = await runShuohaoCli(cliScript, ['validate', filePath, ...validateArgs], workDir, { timeoutMs: 90_000, ...(opts.signal ? { signal: opts.signal } : {}) });
      if (res.ok) {
        gateSummary.push({ layer: layerName, ok: true, attempts: 0, summary: `${ZH["p109"]}${lastLines(res.detail, 2)}` });
        stageLog(layerName, `${ZH["p107"]}${filePath}${ZH["p108"]}`);
        return cached;
      }
      stageLog(layerName, `${ZH["p106"]}${lastLines(res.detail, 3)}`);
    } catch (err) {
      stageLog(layerName, `${ZH["p105"]}${(err as Error).message}`);
    }
    upstreamCached = false;
    return null;
  };

  async function askJson(system: string, user: string, maxTokens: number, repair?: string): Promise<Dict | null> {
    const fullUser = repair ? `${user}${ZH["p96"]}${repair}` : user;
    try {
      const res = await rt.providers.generateText({
        ...(opts.textProviderId ? { providerId: opts.textProviderId } : {}),
        ...(opts.textModel ? { model: opts.textModel } : {}),
        temperature: 0.35,
        maxTokens,
        disableThinking: true,
        responseFormat: { type: 'json_object' },
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: fullUser },
        ],
        ...(opts.signal ? { signal: opts.signal } : {}),
      });
      return parseJsonLoose(res.content);
    } catch (err) {
      stageLog('llm', `${ZH["p95"]}${(err as Error).message.slice(0, 120)}`);
      return null;
    }
  }

  /* ---------------- Stage 1: Outline ---------------- */
  stageLog('outline', ZH["p94"]);
  const olSystem = ZH["p93"];
  const olUser = [
    `${ZH["p91"]}${targetSeconds}${ZH["p92"]}`,
    ZH["p90"],
    ZH["p89"],
    ZH["p88"],
    ZH["p87"],
    ZH["p86"],
    ZH["p85"],
    ZH["p84"],
    '',
    ZH["p83"],
    novelText.slice(0, 8000),
  ].join('\n');

  const outlinePath = path.join(workDir, 'outline.json');
  const cachedOutline = await tryCachedLayer(outlinePath, scripts.outline, ['--no-log'], ZH["p82"]);
  let outline: Dict = cachedOutline || {};
  let lastOutlineErr = '';
  let olPassed = Boolean(cachedOutline);
  for (let attempt = 1; !cachedOutline && attempt <= maxAttempts; attempt++) {
    const frag = (await askJson(olSystem, olUser, 1300, lastOutlineErr || undefined)) || {};
    outline = buildOutlineFromFragment(frag, { novelText, targetSeconds, sourceTitle });
    await writeJsonFile(outlinePath, outline);
    const res = await runShuohaoCli(scripts.outline, ['validate', outlinePath, '--no-log'], workDir, { timeoutMs: 90_000, ...(opts.signal ? { signal: opts.signal } : {}) });
    if (res.ok) {
      gateSummary.push({ layer: ZH["p82"], ok: true, attempts: attempt, summary: lastLines(res.detail, 2) });
      olPassed = true;
      break;
    }
    lastOutlineErr = lastLines(res.detail, 8);
    stageLog('outline', `${ZH["p80"]}${attempt}${ZH["p81"]}${lastOutlineErr.slice(0, 140)}`);
  }
  if (!cachedOutline && !olPassed) throw new ShuohaoGateError(ZH["p79"], maxAttempts, lastOutlineErr);

  /* ---------------- Stage 2: Cast ---------------- */
  stageLog('characters', ZH["p78"]);
  const castSeed = await seedOfficial(scripts.characters, ['seed', outlinePath], workDir, ZH["p77"], opts.signal);
  const seedCharList = Array.isArray(castSeed.characters) ? castSeed.characters as Dict[] : [];
  const castPromptIds = seedCharList.map((c) => `${asStr(c.id)}(${asStr(c.name)})`).join('、');
  const csSystem = ZH["p76"];
  const csUser = [
    `${ZH["p75"]}${castPromptIds}）。`,
    ZH["p74"],
    ZH["p73"],
    ZH["p72"],
    ZH["p71"],
    ZH["p70"],
    ZH["p69"],
    '',
    ZH["p68"], novelText.slice(0, 7000),
  ].join('\n');

  const castPath = path.join(workDir, 'cast.json');
  const cachedCast = await tryCachedLayer(castPath, scripts.characters, [novelFile, '--no-log'], 'novel-characters');
  let cast: Dict = cachedCast || {};
  let lastCastErr = '';
  let csPassed = Boolean(cachedCast);
  for (let attempt = 1; !cachedCast && attempt <= maxAttempts; attempt++) {
    const frag = (await askJson(csSystem, csUser, 1500, lastCastErr || undefined)) || {};
    cast = mergeCastFromSeedAndFragment(castSeed, frag, { novelText, outline });
    await writeJsonFile(castPath, cast);
    const res = await runShuohaoCli(scripts.characters, ['validate', castPath, novelFile, '--no-log'], workDir, { timeoutMs: 90_000, ...(opts.signal ? { signal: opts.signal } : {}) });
    if (res.ok) {
      gateSummary.push({ layer: 'novel-characters', ok: true, attempts: attempt, summary: lastLines(res.detail, 2) });
      csPassed = true;
      break;
    }
    lastCastErr = lastLines(res.detail, 10);
    stageLog('characters', `${ZH["p66"]}${attempt}${ZH["p67"]}${lastCastErr.slice(0, 140)}`);
  }
  if (!cachedCast && !csPassed) throw new ShuohaoGateError(ZH["p65"], maxAttempts, lastCastErr);

  /* ---------------- Stage 3: Art ---------------- */
  stageLog('art', ZH["p64"]);
  const artSeed = await seedOfficial(scripts.art, ['seed', outlinePath], workDir, ZH["p63"], opts.signal);
  const arSystem = ZH["p62"];
  const arUser = [
    ZH["p61"],
    ZH["p60"],
    ZH["p59"],
    '',
    ZH["p58"], novelText.slice(0, 6000),
    ZH["p57"], JSON.stringify(outline.episodes),
  ].join('\n');

  const artPath = path.join(workDir, 'art.json');
  const cachedArt = await tryCachedLayer(artPath, scripts.art, ['--outline', outlinePath, '--cast', castPath, '--no-log'], 'novel-art');
  let art: Dict = cachedArt || {};
  let lastArtErr = '';
  let arPassed = Boolean(cachedArt);
  for (let attempt = 1; !cachedArt && attempt <= maxAttempts; attempt++) {
    const frag = (await askJson(arSystem, arUser, 1500, lastArtErr || undefined)) || {};
    art = mergeArtFromSeedAndFragment(artSeed, frag, { outline, cast });
    await writeJsonFile(artPath, art);
    const res = await runShuohaoCli(scripts.art, ['validate', artPath, '--outline', outlinePath, '--cast', castPath, '--no-log'], workDir, { timeoutMs: 90_000, ...(opts.signal ? { signal: opts.signal } : {}) });
    if (res.ok) {
      gateSummary.push({ layer: 'novel-art', ok: true, attempts: attempt, summary: lastLines(res.detail, 2) });
      arPassed = true;
      break;
    }
    lastArtErr = lastLines(res.detail, 10);
    stageLog('art', `${ZH["p55"]}${attempt}${ZH["p56"]}${lastArtErr.slice(0, 140)}`);
  }
  if (!cachedArt && !arPassed) throw new ShuohaoGateError(ZH["p54"], maxAttempts, lastArtErr);

  /* ---------------- Reference sheets (reuse or OpenTV image channel) ---------------- */
  stageLog('sheets', ZH["p53"]);
  const sheetsDir = path.join(workDir, 'images');
  await mkdir(sheetsDir, { recursive: true });
  const projectImages = (await rt.store.listAssets(rt.projectId)).filter((a) => a.kind === 'image');
  const localImages: Record<string, string> = {};
  const sheetSources: Record<string, string> = {};
  const explicitMap = opts.assets || {};

  interface SheetEntity { key: string; name: string; label?: string; prompt: string; negativePrompt: string }
  const entities: SheetEntity[] = [];
  for (const cc of (cast.characters as Dict[])) {
    entities.push({
      key: asStr(cc.id), name: asStr(cc.name), label: asStr(cc.labelZh),
      prompt: asStr((cc.image as Dict).prompt), negativePrompt: asStr((cc.image as Dict).negativePrompt),
    });
  }
  for (const sc of (art.scenes as Dict[])) {
    entities.push({
      key: asStr(sc.id), name: asStr(sc.name),
      prompt: asStr((sc.image as Dict).prompt), negativePrompt: asStr((sc.image as Dict).negativePrompt),
    });
  }
  for (const pr of (art.props as Dict[])) {
    entities.push({
      key: asStr(pr.id), name: asStr(pr.name),
      prompt: asStr((pr.image as Dict).prompt), negativePrompt: asStr((pr.image as Dict).negativePrompt),
    });
  }

  for (const ent of entities) {
    const keys = [ent.key, ent.name, ent.label || ''].filter(Boolean);
    const dest = path.join(sheetsDir, `${ent.name}-sheet.png`);
    let copiedFrom = '';
    let sourceTag = '';

    for (const k of keys) {
      const v = explicitMap[k]?.trim();
      if (!v) continue;
      const directFile = await existsFile(v) ? path.resolve(v) : '';
      const projectMatch = directFile ? null : fuzzyAssetMatch(projectImages, v);
      if (directFile) {
        await copyFile(directFile, dest);
        copiedFrom = directFile;
        sourceTag = ZH["p52"];
      } else if (projectMatch) {
        const abs = await rt.store.resolveAssetAbsolutePath(rt.projectId, projectMatch.relativePath);
        await copyFile(abs, dest);
        copiedFrom = abs;
        sourceTag = `${ZH["p51"]}${projectMatch.relativePath})`;
      }
      if (copiedFrom) break;
    }

    if (!copiedFrom && opts.imagesDir?.trim()) {
      const found = await findSheetInDir(opts.imagesDir.trim(), [ent.name, ent.label || ''].filter(Boolean));
      if (found) {
        await copyFile(found, dest);
        copiedFrom = found;
        sourceTag = ZH["p50"];
      }
    }

    if (!copiedFrom) {
      let bestAsset: (typeof projectImages)[number] | null = null;
      let bestScore = 2.4;
      for (const a of projectImages) {
        const an = (a.name || path.basename(a.relativePath)).replace(/\.[^.]+$/, '').replace(/-sheet$/i, '');
        for (const n of keys) {
          const score = lcsLen(n, an);
          if (score >= 2) {
            const total = score + (a.relativePath.toLowerCase().includes('sheet') ? 0.5 : 0);
            if (total > bestScore) { bestScore = total; bestAsset = a; }
          }
        }
      }
      if (bestAsset) {
        const abs = await rt.store.resolveAssetAbsolutePath(rt.projectId, bestAsset.relativePath);
        await copyFile(abs, dest);
        copiedFrom = abs;
        sourceTag = `${ZH["p51"]}${bestAsset.relativePath})`;
        stageLog('sheets', `${ent.name}${ZH["p104"]}${bestAsset.name}`);
      }
    }

    if (!copiedFrom && opts.generateMissingSheets !== false && rt.providers.generateImage) {
      const imgErrors: string[] = [];
      const preferred = opts.imageModel || rt.imageModel || 'local/minimax-h3-image';
      const candidates = [...new Set([preferred, 'local/minimax-h3-image'].filter(Boolean))];
      for (const m of candidates) {
        try {
          const imgRes = await rt.providers.generateImage({
            model: m,
            prompt: ent.prompt,
            negativePrompt: ent.negativePrompt,
            aspectRatio: '16:9',
            ...(opts.signal ? { signal: opts.signal } : {}),
          });
          const out = imgRes.outputs?.[0];
          if (out?.buffer && out.buffer.length > 64) {
            await writeFile(dest, out.buffer);
            copiedFrom = dest;
            sourceTag = `${ZH["p49"]}${imgRes.modelId})`;
            break;
          }
          if (out?.savedPath && (await existsFile(out.savedPath))) {
            await copyFile(out.savedPath, dest);
            copiedFrom = out.savedPath;
            sourceTag = `${ZH["p48"]}${imgRes.modelId})`;
            break;
          }
          imgErrors.push(`${m}: empty output`);
        } catch (err) {
          const msg = `${m}: ${(err as Error).message.slice(0, 180)}`;
          imgErrors.push(msg);
          stageLog('sheets', `${ent.name}${ZH["p47"]}${msg}`);
        }
      }
      if (!copiedFrom) {
        throw new Error(`${ZH["p45"]}${ent.name}${ZH["p46"]} [generateImage errors: ${imgErrors.join(' | ')}]`);
      }
    }

    if (!copiedFrom) {
      throw new Error(`${ZH["p45"]}${ent.name}${ZH["p46"]}`);
    }
    localImages[ent.key] = dest;
    sheetSources[ent.name] = sourceTag;
    stageLog('sheets', `${ent.name}：${sourceTag}`);
  }

  /* ---------------- Stage 4: Script ---------------- */
  stageLog('script', ZH["p44"]);
  const scriptSeed = await seedOfficial(scripts.script, ['seed', outlinePath], workDir, ZH["p43"], opts.signal);
  const seedEp = (Array.isArray(scriptSeed.episodes) && scriptSeed.episodes[0] ? scriptSeed.episodes[0] : {}) as Dict;
  const olChars = (outline.characters as Dict[]).map((c) => `${asStr(c.id)}=${asStr(c.name)}`).join('，');
  const scSystem = ZH["p42"];
  const scUser = [
    `${ZH["p39"]}${targetSeconds}${ZH["p40"]}${targetSeconds}${ZH["p41"]}`,
    `${ZH["p36"]}${olChars}${ZH["p37"]}${olChars}${ZH["p38"]}`,
    ZH["p35"],
    ZH["p34"],
    `${ZH["p32"]}${asStr(seedEp.hook)}${ZH["p33"]}${asStr(seedEp.cliff)}`,
    ZH["p31"], asStr((outline.episodes as Dict[])[0]?.synopsis),
    ZH["p30"], novelText.slice(0, 7000),
  ].join('\n');

  const scriptPath = path.join(workDir, 'script.json');
  const cachedScript = await tryCachedLayer(scriptPath, scripts.script, ['--outline', outlinePath, '--art', artPath, '--no-log'], ZH["p29"]);
  let script: Dict = cachedScript || {};
  let lastScriptErr = '';
  let scPassed = Boolean(cachedScript);
  for (let attempt = 1; !cachedScript && attempt <= maxAttempts; attempt++) {
    const frag = (await askJson(scSystem, scUser, 1300, lastScriptErr || undefined)) || {};
    script = buildScriptFromSeedAndFlow(scriptSeed, frag, { outline, art });
    await writeJsonFile(scriptPath, script);
    const res = await runShuohaoCli(scripts.script, ['validate', scriptPath, '--outline', outlinePath, '--art', artPath, '--no-log'], workDir, { timeoutMs: 90_000, ...(opts.signal ? { signal: opts.signal } : {}) });
    if (res.ok) {
      gateSummary.push({ layer: ZH["p29"], ok: true, attempts: attempt, summary: lastLines(res.detail, 2) });
      scPassed = true;
      break;
    }
    lastScriptErr = lastLines(res.detail, 10);
    stageLog('script', `${ZH["p27"]}${attempt}${ZH["p28"]}${lastScriptErr.slice(0, 140)}`);
  }
  if (!cachedScript && !scPassed) throw new ShuohaoGateError(ZH["p26"], maxAttempts, lastScriptErr);

  /* ---------------- Stage 5: Storyboard ---------------- */
  stageLog('storyboard', ZH["p25"]);
  const sbSystem = ZH["p24"];
  const visuals = new Map<string, VisualFragment>();
  const summaryEnBySegment: Record<string, string> = {};
  const planned = planStoryboardCuts(script, outline);
  const castChars = cast.characters as Dict[];
  const labelFor = (cid: string) => asStr(castChars.find((c) => asStr(c.id) === cid)?.labelZh, cid);
  const nameFor = (cid: string) => asStr(castChars.find((c) => asStr(c.id) === cid)?.name, cid);

  const buildVisualsForSegment = async (pseg: typeof planned[number], repair?: string): Promise<Dict> => {
    const cutDesc = pseg.cuts.map((c, i) => {
      const people = c.characters.map((cid) => `${nameFor(cid)}(${labelFor(cid)})`).join('、');
      const beatSummary = c.beats.map((b) => b.line ? `${ZH["p23"]}${b.line}` : `${ZH["p22"]}${b.action}`).join(' / ').slice(0, 90);
      return `${ZH["p18"]}${i + 1}${ZH["p19"]}${c.size}${ZH["p20"]}${c.seconds}${ZH["p21"]}${people || ZH["p103"]}]：${beatSummary}`;
    }).join('\n');
    const user = [
      `${ZH["p15"]}${pseg.segmentId}${ZH["p16"]}${pseg.cuts.length}${ZH["p17"]}${pseg.cuts.length}）。`,
      ZH["p14"],
      ZH["p13"],
      ZH["p12"],
      ZH["p11"],
      '"actionEn":"25-40 English words pure visual action and camera description in English only, NO Chinese, NO character names, NO angle brackets"}]}',
      '',
      `${ZH["p10"]}${cutDesc}`,
      repair ? `${ZH["p9"]}${repair}` : '',
    ].join('\n');
    return (await askJson(sbSystem, user, 1700, repair)) || { cuts: [] };
  };

  const ingestVisuals = (pseg: typeof planned[number], frag: Dict) => {
    summaryEnBySegment[pseg.segmentId] = asStr(frag.summaryEn, '');
    const arr = Array.isArray(frag.cuts) ? frag.cuts as Dict[] : [];
    pseg.cuts.forEach((_, i) => {
      const f = (arr[i] || {}) as Dict;
      visuals.set(`${pseg.segmentId}#${i}`, {
        size: asStr(f.size), frameZh: asStr(f.frameZh), shotZh: asStr(f.shotZh), actionEn: asStr(f.actionEn), eyeline: asStr(f.eyeline),
      });
    });
  };

  const storyboardPath = path.join(workDir, 'storyboard.json');
  const cachedSb = await tryCachedLayer(storyboardPath, scripts.storyboard, [
    '--script', scriptPath, '--outline', outlinePath, '--cast', castPath, '--art', artPath, '--no-log',
  ], ZH["p8"]);
  if (!cachedSb) {
    for (const pseg of planned) {
      ingestVisuals(pseg, await buildVisualsForSegment(pseg));
    }
  }

  let storyboard: Dict = cachedSb || {};
  let lastSbErr = '';
  let sbPassed = Boolean(cachedSb);
  for (let attempt = 1; !cachedSb && attempt <= maxAttempts; attempt++) {
    storyboard = buildStoryboardFromCuts(script, outline, cast, art, planned, visuals, { summaryEnBySegment });
    await writeJsonFile(storyboardPath, storyboard);
    const res = await runShuohaoCli(scripts.storyboard, [
      'validate', storyboardPath,
      '--script', scriptPath, '--outline', outlinePath, '--cast', castPath, '--art', artPath, '--no-log',
    ], workDir, { timeoutMs: 90_000, ...(opts.signal ? { signal: opts.signal } : {}) });
    if (res.ok) {
      gateSummary.push({ layer: ZH["p8"], ok: true, attempts: attempt, summary: lastLines(res.detail, 2) });
      sbPassed = true;
      break;
    }
    lastSbErr = lastLines(res.detail, 10);
    stageLog('storyboard', `${ZH["p6"]}${attempt}${ZH["p7"]}${lastSbErr.slice(0, 160)}`);
    // Re-ask visual fragments with the official validator messages for failed segments.
    const mentionedIds = new Set(planned.filter((p) => lastSbErr.includes(p.segmentId)).map((p) => p.segmentId));
    const targets = mentionedIds.size ? planned.filter((p) => mentionedIds.has(p.segmentId)) : planned.slice(0, 1);
    for (const pseg of targets) ingestVisuals(pseg, await buildVisualsForSegment(pseg, lastSbErr));
  }
  if (!cachedSb && !sbPassed) throw new ShuohaoGateError(ZH["p5"], maxAttempts, lastSbErr);

  /* ---------------- Official HTML reports + H3 pack (post-gate) ---------------- */
  stageLog('render', ZH["p4"]);
  const reports: string[] = [];
  const renderTasks: Array<{ script: string; args: string[]; file: string }> = [
    { script: scripts.outline, args: ['render', outlinePath, '--html'], file: path.join(workDir, 'outline-report.html') },
    { script: scripts.characters, args: ['render', castPath, '--html'], file: path.join(workDir, 'cast-report.html') },
    { script: scripts.art, args: ['render', artPath, '--html'], file: path.join(workDir, 'art-report.html') },
    { script: scripts.script, args: ['render', scriptPath, '--html', '--outline', outlinePath], file: path.join(workDir, 'script-report.html') },
    { script: scripts.storyboard, args: ['render', storyboardPath, '--html', '--script', scriptPath], file: path.join(workDir, 'storyboard-report.html') },
  ];
  for (const t of renderTasks) {
    const r = await runShuohaoCli(t.script, t.args, workDir, { timeoutMs: 60_000 });
    if (r.ok && r.stdout.trim().startsWith('<')) {
      await writeFile(t.file, r.stdout, 'utf8');
      reports.push(t.file);
    } else {
      stageLog('render', `${ZH["p3"]}${path.basename(t.file)}）：${r.detail.slice(0, 100)}`);
    }
  }

  const styleFile = path.join(workDir, 'style.txt');
  const styleText = (opts.style || '').trim() || DEFAULT_STYLE;
  await writeFile(styleFile, styleText, 'utf8');
  const h3PackDir = path.join(workDir, 'h3-pack');
  const exp = await runShuohaoCli(scripts.storyboard, [
    'export', storyboardPath, '--script', scriptPath,
    '--out', h3PackDir, '--images', sheetsDir,
    '--outline', outlinePath, '--art', artPath, '--style', styleFile,
  ], workDir, { timeoutMs: 60_000 });
  if (!exp.ok) stageLog('render', `${ZH["p2"]}${exp.detail.slice(-160)}`);

  // Compute summary stats.
  const sbEpisodes = (storyboard.episodes as Dict[]) || [];
  const sbSegments = sbEpisodes.flatMap((e) => (e.segments as Dict[]) || []);
  const scriptEpisodes = (script.episodes as Dict[]) || [];
  const scriptFlow = scriptEpisodes.flatMap((e) => ((e.scenes as Dict[]) || []).flatMap((s) => (s.flow as Array<{ line?: string }>) || []));
  const estScriptSec = Math.round(scriptFlow.reduce((acc, b) => acc + (typeof b.line === 'string' ? (Math.round((([...b.line.replace(/\s+/g, '')].length) / 4.5) * 10) / 10) : 2.5), 0) * 10) / 10;
  const segmentDurations = sbSegments.map((s) => ((s.cuts as Dict[]) || []).reduce((a, c) => a + Number(c.seconds || 0), 0));
  const totalDurationSec = segmentDurations.reduce((a, b) => a + b, 0);
  const summaryInfo: ShuohaoPipelineResult['storyboardSummary'] = {
    segmentCount: sbSegments.length,
    cutCount: sbSegments.reduce((a, s) => a + ((s.cuts as unknown[])?.length || 0), 0),
    segmentIds: sbSegments.map((s) => asStr(s.id)),
    segmentDurations,
    totalDurationSec,
    estimatedScriptSec: estScriptSec,
    targetSeconds,
  };

  const result: ShuohaoPipelineResult = {
    ok: true,
    workDir,
    projectId: rt.projectId,
    novelChars: novelText.length,
    gateSummary,
    sheetSources,
    outline,
    cast,
    art,
    script,
    storyboard,
    storyboardSummary: summaryInfo,
    reports,
    h3PackDir,
  };

  if (!rt.buildCanvas) return result;

  /* ---------------- Bridge into film canvas & optional run ---------------- */
  stageLog('film', ZH["p1"]);
  const filmRes = await rt.buildCanvas({
    storyboard,
    script,
    outline,
    art,
    imagesDir: sheetsDir,
    localImages,
    ...(opts.style || styleText ? { style: styleText } : {}),
    channel: opts.channel || 'v3',
    ...(opts.resolution ? { resolution: opts.resolution } : {}),
    validatorScriptPath: scripts.storyboard,
    name: `${asStr(outline.source, sourceTitle)}${ZH["p0"]}${summaryInfo.segmentCount} segments · ${summaryInfo.totalDurationSec}s)`,
    allowMissingRefs: false,
  });

  result.film = {
    canvasId: filmRes.canvas.id,
    name: filmRes.canvas.name,
    shotCount: filmRes.shotCount,
    totalDurationSec: filmRes.totalDurationSec,
    assetMap: filmRes.assetMap,
    missingSubjects: filmRes.missingSubjects,
    fallbackSegments: filmRes.fallbackSegments,
    runStarted: false,
  };

  if (opts.start !== false && rt.startRun) {
    const run = await rt.startRun(filmRes.canvas.id, opts.retries ?? 1);
    result.film.runStarted = true;
    result.film.runId = asStr(run.id);
  }
  return result;
}
