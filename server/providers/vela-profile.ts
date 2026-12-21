import path from 'node:path';
import { desktopEnvironment } from '../../shared/api-environment.ts';
import type { AmrProfileEndpoints } from '../../shared/link-billing.ts';
import { MissingProviderCredentialsError } from './errors.ts';
import { readConfigBytes } from './private-config.ts';

export interface VelaProfile {
  linkUrl?: string;
  linkBaseUrl?: string;
  apiUrl?: string;
  controlKey?: string;
  controlKeyId?: string;
  runtimeKey?: string;
  pendingLogin?: unknown;
  user?: {
    id?: string;
    email?: string;
    name?: string;
  };
}

interface VelaConfigFile {
  profiles?: Record<string, VelaProfile>;
}

// Keep the normal login fallback, but distinguish an unreadable profile from
// an absent one when deciding whether a draft belongs to the local user.
export async function readVelaProfile(dir: string, endpoints: AmrProfileEndpoints, strict: boolean): Promise<VelaProfile | null> {
  const { profileName, apiUrl, linkUrl } = endpoints;
  function matchesEndpoint(value: unknown, expected: string) {
    const url = typeof value === 'string' ? value.trim().replace(/\/$/, '') : '';
    if (!url || url === expected) return true;
    // Source tests use local mock upstreams. Packaged clients never honor URL overrides.
    return !desktopEnvironment && profileName === 'prod' && URL.canParse(url) &&
      /^(127\.0\.0\.1|localhost|.*\.invalid)$/.test(new URL(url).hostname);
  }
  try {
    const raw = await readConfigBytes(path.join(dir, 'config.json'));
    if (!raw) return null;
    const parsed: VelaConfigFile = JSON.parse(raw.toString('utf8'));
    const profiles = parsed?.profiles;
    if (!profiles || typeof profiles !== 'object' || Array.isArray(profiles)) throw new Error('Invalid Vela profiles.');
    const active = profiles[profileName];
    if (active === undefined) return null;
    if (!active || typeof active !== 'object' || Array.isArray(active)) throw new Error('Invalid Vela profile.');
    if (!matchesEndpoint(active.apiUrl, apiUrl) ||
        !matchesEndpoint(active.linkUrl, linkUrl) ||
        !matchesEndpoint(active.linkBaseUrl, linkUrl)) {
      throw new MissingProviderCredentialsError('Vela profile endpoints do not match the API environment.');
    }
    return active;
  } catch (error) {
    if (strict || error instanceof MissingProviderCredentialsError) throw error;
    return null;
  }
}
