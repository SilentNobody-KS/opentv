import ZH from './zh-copy.json' with { type: 'json' };
import { access, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { runCommand } from '../child-processes.ts';

export type ShuohaoStage = 'outline' | 'characters' | 'art' | 'script' | 'storyboard';

export interface ShuohaoScripts {
  rootDir: string;
  outline: string;
  characters: string;
  art: string;
  script: string;
  storyboard: string;
}

export const DEFAULT_SHUOHAO_ROOT = 'D:/AI/shuohao-skills/skills';

/** Locate the five official shuohao .mjs entry scripts (no shell interpolation). */
export async function resolveShuohaoScripts(rootDir?: string): Promise<ShuohaoScripts> {
  const root = path.resolve((rootDir || DEFAULT_SHUOHAO_ROOT).trim());
  const candidates = [root];
  if (path.basename(root) !== 'skills') candidates.push(path.join(root, 'skills'));
  for (const dir of candidates) {
    const scripts: ShuohaoScripts = {
      rootDir: dir,
      outline: path.join(dir, 'novel-outline', 'scripts', 'novel-outline.mjs'),
      characters: path.join(dir, 'novel-characters', 'scripts', 'novel-characters.mjs'),
      art: path.join(dir, 'novel-art', 'scripts', 'novel-art.mjs'),
      script: path.join(dir, 'novel-script', 'scripts', 'novel-script.mjs'),
      storyboard: path.join(dir, 'novel-storyboard', 'scripts', 'novel-storyboard.mjs'),
    };
    try {
      for (const p of [scripts.outline, scripts.characters, scripts.art, scripts.script, scripts.storyboard]) {
        await access(p);
      }
      return scripts;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        throw new Error(`${ZH["c4"]}${(err as Error).message}`);
      }
      continue;
    }
  }
  throw new Error(`${ZH["c2"]}${candidates.join('、')}${ZH["c3"]}`);
}

export interface CliRunResult {
  ok: boolean;
  stdout: string;
  stderr: string;
  detail: string;
}

/** Run an official script hidden in workDir (keeps .gates.jsonl out of the repo). */
export async function runShuohaoCli(
  scriptPath: string,
  args: string[],
  workDir: string,
  opts: { timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<CliRunResult> {
  await mkdir(workDir, { recursive: true });
  try {
    const out = await runCommand(process.execPath, [scriptPath, ...args], {
      cwd: workDir,
      timeout: opts.timeoutMs ?? 90_000,
      maxBuffer: 16 * 1024 * 1024,
      ...(opts.signal ? { signal: opts.signal } : {}),
    });
    return { ok: true, stdout: out.stdout, stderr: out.stderr, detail: (out.stdout || '').trim() };
  } catch (err) {
    const e = err as Error & { stdout?: unknown; stderr?: unknown };
    const detail = `${e.stdout ?? ''}
${e.stderr ?? ''}
${e.message ?? ''}`.trim();
    return { ok: false, stdout: String(e.stdout ?? ''), stderr: String(e.stderr ?? ''), detail };
  }
}

/** Official JSON-only seed command; throws with Chinese context if seed fails. */
export async function seedOfficial(
  scriptPath: string,
  args: string[],
  workDir: string,
  label: string,
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  const res = await runShuohaoCli(scriptPath, args, workDir, { timeoutMs: 60_000, ...(signal ? { signal } : {}) });
  if (!res.ok) throw new Error(`${label}${ZH["c1"]}${res.detail.slice(-800)}`);
  try {
    return JSON.parse(res.stdout) as Record<string, unknown>;
  } catch (err) {
    throw new Error(`${label}${ZH["c0"]}${(err as Error).message}`);
  }
}

export async function writeJsonFile(filePath: string, data: unknown): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, JSON.stringify(data, null, 2), 'utf8');
}

export async function readJsonFile<T = Record<string, unknown>>(filePath: string): Promise<T> {
  const raw = await readFile(filePath, 'utf8');
  return JSON.parse(raw) as T;
}
