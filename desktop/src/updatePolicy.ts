import { standaloneApiPrefix } from '../../shared/api-prefix.ts';
export type { UpdateChannel } from './updateFeed.ts';

export async function updateReadiness(origin: string, token?: string) {
  try {
    const request = token ? (await import('../../server/loopback-fetch.ts')).loopbackFetch : fetch;
    const response = await request(origin + '/api/update-readiness', {
      headers: token ? { 'X-OpenTV-Token': token } : {},
      signal: AbortSignal.timeout(3000), redirect: 'error', cache: 'no-store',
    });
    if (!response.ok) return 'unavailable';
    const { idle } = await response.json() as { idle?: unknown };
    return idle === true ? 'idle' : idle === false ? 'busy' : 'unavailable';
  } catch {
    return 'unavailable';
  }
}

// Join the packaged sidecar's signed configuration refresh, including its
// verified offline snapshot, before allowing an unattended installation.
export async function startupPolicy(origin: string, token?: string) {
  if (!token) return;
  const { loopbackFetch } = await import('../../server/loopback-fetch.ts');
  const response = await loopbackFetch(origin + standaloneApiPrefix + '/runtime-config?wake=1', {
    headers: { 'X-OpenTV-Token': token }, signal: AbortSignal.timeout(3000),
  });
  if (!response.ok) return;
  return await response.json() as import('../../shared/runtime-config.ts').RuntimeConfig;
}
