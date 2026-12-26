import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));

interface FilmIntentConfig {
  /** Any one of these marks the request as a multi-shot film. */
  patterns: string[];
  /** And one of these too, so a passing mention does not hijack the turn. */
  require: string[];
}

let cachedDirective: string | undefined;
let cachedIntent: FilmIntentConfig | undefined;

async function loadDirective(): Promise<string | undefined> {
  if (cachedDirective !== undefined) return cachedDirective || undefined;
  try {
    cachedDirective = (await readFile(path.join(here, 'agent-directive.txt'), 'utf8')).trim();
  } catch {
    cachedDirective = '';
  }
  return cachedDirective || undefined;
}

async function loadIntent(): Promise<FilmIntentConfig | undefined> {
  if (cachedIntent !== undefined) return cachedIntent;
  try {
    cachedIntent = JSON.parse(await readFile(path.join(here, 'intent.json'), 'utf8')) as FilmIntentConfig;
  } catch {
    cachedIntent = { patterns: [], require: [] };
  }
  return cachedIntent;
}

/**
 * Returns the per-turn directive that pins the film pipeline, or undefined when the
 * message is not a multi-shot film request. Copy lives in files so the wording can be
 * tuned without touching code.
 */
export async function filmDirectiveFor(text: string): Promise<string | undefined> {
  if (!text.trim()) return undefined;
  const intent = await loadIntent();
  if (!intent?.patterns?.length || !intent.require?.length) return undefined;
  if (!intent.patterns.some(token => text.includes(token))) return undefined;
  if (!intent.require.some(token => text.includes(token))) return undefined;
  return loadDirective();
}
