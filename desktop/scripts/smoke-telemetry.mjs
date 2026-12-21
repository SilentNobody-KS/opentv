import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';

// External agent probes strip OPENTV_* but retain DO_NOT_TRACK. ShipIt and
// Explorer can lose the entire environment, so also seed the disposable profile.
export const telemetryEnv = { OPENTV_TELEMETRY: '0', DO_NOT_TRACK: '1' };
export const telemetryOff = { telemetryEnabled: false, diagnosticsEnabled: false };

export function verifyConsent(settings) {
  assert.equal(settings.telemetryEnabled, false, 'Usage statistics enabled');
  // Before 0.1.4 a single switch controlled both reporters.
  if (settings.diagnosticsEnabled !== undefined) assert.equal(settings.diagnosticsEnabled, false, 'Diagnostics enabled');
}

export async function verifyTelemetry({ origin, apiToken }, config, { nativeRestart = false } = {}) {
  assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/);
  async function read(path) {
    const response = await fetch(origin + '/api/' + path, {
      headers: apiToken ? { 'X-OpenTV-Token': apiToken } : {},
      redirect: 'error', signal: AbortSignal.timeout(5000),
    });
    assert.equal(response.status, 200, path);
    return response.json();
  }
  const { settings } = await read('settings');
  verifyConsent(settings);
  const tracking = await read('tracking/config');
  if (!nativeRestart) {
    assert.equal(tracking.locked, true, 'Missing telemetry environment lock');
    assert.equal(tracking.enabled, false);
    assert.equal(tracking.tracert, null);
  }
  assert.ok(!tracking.deviceId, 'Unexpected tracking device ID');
  assert.ok(!existsSync(join(dirname(config), 'tracking-identity.json')), 'Unexpected tracking identity');
  console.log('Telemetry check: Tracert and Sentry consent off, no tracking identity, environment lock=' + tracking.locked);
}
