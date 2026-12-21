import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import { stagingPercentage, type Rollout } from './channel.ts';

/** A new stable release reaches all updater clients unless explicitly staged. */
export const stableStartPercentage = 100;

// The prepare step decides the start rollout once. Upload, card and notify run
// as separate processes in the same job and read the decision from here.
const file = 'start-rollout.json';

/**
 * The rollout the updater feeds serve for `version`: 100 when full,
 * a percentage or per-OS percentages while staged, and null when neither feed
 * serves the version yet.
 */
export function liveRollout(version: string, feeds: { mac?: string; windows?: string }): Rollout | null {
  const read = (name: string, source?: string) => {
    if (source === undefined) return undefined;
    const doc = parse(source, { maxAliasCount: 0 }) as { version?: unknown; stagingPercentage?: unknown } | null;
    if (typeof doc?.version !== 'string') throw new Error(`${name} has no version`);
    if (doc.version !== version) return undefined;
    if (!doc || !('stagingPercentage' in doc)) return 100;
    // Only a real number counts. null, empty strings and booleans must never become 0% or 1%.
    const value = doc.stagingPercentage;
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 100) {
      throw new Error(`${name} has an invalid stagingPercentage: ${JSON.stringify(value) ?? String(value)}`);
    }
    return value;
  };
  let mac: number | undefined;
  let windows: number | undefined;
  try {
    mac = read('latest-mac.yml', feeds.mac);
    windows = read('latest.yml', feeds.windows);
  } catch (error) {
    throw new Error(`Cannot read the live rollout from the updater feeds (${error instanceof Error ? error.message : String(error)}). ` +
      'Pass staging_percentage explicitly.', { cause: error });
  }
  if (mac === undefined && windows === undefined) return null;
  if (mac === undefined || windows === undefined) {
    throw new Error(`The updater feeds disagree about ${version}. Pass staging_percentage explicitly.`);
  }
  // Scalars are 1-100 only. A paused 0% rollout stays per-OS, as rollout() parses it.
  return mac === windows && mac > 0 ? mac : { mac, windows };
}

function isFull(value: Rollout) {
  return typeof value === 'object' ? value.mac === 100 && value.windows === 100 : value === 100;
}

/**
 * The rollout for a publication run. Explicit percentages win, including 100
 * for a full rollout. For the newest stable release, a version the feeds
 * already serve keeps its live rollout, so retries and card previews never
 * reset it. A version not served yet starts at 100%. Test builds and backfills
 * keep their behavior.
 */
export function startRollout(options: {
  requested: Rollout | undefined; channel: string; latestRelease: boolean; minVersion?: string; dir: string;
  /** From liveRollout(). Undefined when unknown, which starts at 100% like null. */
  live?: Rollout | null;
}): Rollout | undefined {
  const { requested, channel, latestRelease, minVersion, dir, live } = options;
  // Never let a decision from an earlier run in a reused directory leak into this one.
  rmSync(join(dir, file), { force: true });
  if (requested !== undefined || channel !== 'stable' || !latestRelease) return requested;
  if (live != null && isFull(live)) return undefined;
  const start = live ?? stableStartPercentage;
  if (minVersion) {
    throw new Error('Set an explicit full rollout for min_version on new or staged releases. ' +
      'Run release-sync.yml with feeds_only=true, the tag, staging_percentage=100 and min_version.');
  }
  writeFileSync(join(dir, file), JSON.stringify(start) + '\n');
  return start;
}

export function loadStartRollout(dir: string): Rollout | undefined {
  const path = join(dir, file);
  if (!existsSync(path)) return undefined;
  const value: unknown = JSON.parse(readFileSync(path, 'utf8'));
  if (typeof value === 'number') return stagingPercentage(String(value));
  const { mac, windows } = (value ?? {}) as { mac?: unknown; windows?: unknown };
  const percent = (p: unknown) => {
    if (!Number.isInteger(p) || (p as number) < 0 || (p as number) > 100) throw new Error('Invalid stored start rollout');
    return p as number;
  };
  return { mac: percent(mac), windows: percent(windows) };
}
