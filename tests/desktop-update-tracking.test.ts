import { checkUpdateReplay } from './helpers/update-telemetry.ts';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { it } from 'node:test';
import { createUpdateTracking } from '../desktop/src/updateTracking.ts';
import { OpenTvTracker } from '../server/tracking.ts';
import { startMockCollector } from './helpers/tracking-collector.ts';

checkUpdateReplay(startMockCollector);

it('sends only bounded desktop update facts and consumes an install marker once across launches', async t => {
  const collector = await startMockCollector();
  const dir = await mkdtemp(path.join(os.tmpdir(), 'opentv-update-tracking-'));
  const configFilePath = path.join(dir, 'config.json');
  const marker = path.join(dir, 'pending-update.json');
  const tracker = new OpenTvTracker({
    configFilePath, endpoint: collector.url, environment: 'test', forceAllowInTests: true,
    env: {}, flushIntervalMs: 60_000,
  });
  t.after(async () => {
    await tracker.shutdown();
    await collector.close();
    await rm(dir, { recursive: true, force: true });
  });
  const launch = (version: string) => createUpdateTracking(dir, dir, version, tracker);
  const target = '0.2.0';
  const install = { type: 'install_started', mode: 'restart', target } as const;
  const { report, flush } = launch('0.1.0');
  await writeFile(configFilePath, '{"settings":{"telemetryEnabled":false}}');
  report(install);
  report({ type: 'check_started', trigger: 'manual', metadata_only: false });
  await writeFile(configFilePath, '{');
  report(install);
  assert.equal(existsSync(marker), false);
  assert.equal(existsSync(path.join(dir, 'tracking-identity.json')), false);
  await writeFile(configFilePath, '{"settings":{"telemetryEnabled":true}}');

  report({ type: 'check_started', trigger: 'scheduled', metadata_only: false });
  report({ type: 'check_finished', trigger: 'scheduled', metadata_only: false, target, outcome: 'available' });
  report({ type: 'download_finished', target, outcome: 'success', duration_ms: 123, differential: true, transferred_bytes: 2048, total_bytes: 4096 });
  report({ type: 'prompt_shown', target, prompt: 'restart' });
  report({ type: 'prompt_choice', target, prompt: 'restart', choice: 'restart_install' });
  report(install);
  const { startedAt, startId, finishId, ...saved } = JSON.parse(await readFile(marker, 'utf8'));
  assert.ok(Number.isSafeInteger(startedAt) && startId !== finishId && [startId, finishId].every(id => /^[0-9a-f-]{36}$/.test(id)));
  assert.deepEqual(saved, { target, mode: 'restart', from: '0.1.0' });
  report({ type: 'install_finished', mode: 'restart', target, outcome: 'failure', error_category: 'signature' });
  assert.equal(existsSync(marker), false);
  await flush();
  report(install);
  launch('0.1.0');
  launch('0.1.0');
  assert.equal(existsSync(marker), false);
  report({ ...install, mode: 'quit' });
  launch(target);
  launch(target);
  assert.equal(existsSync(marker), false);
  const unsafe = { type: 'prompt_failed', target: '0.2.0+alice', prompt: 'release', action: 'open',
    outcome: 'failure', error_category: 'other', debug: '/Users/alice https://invalid.test?private' } as const;
  report(unsafe);
  report({ type: 'check_finished', trigger: 'manual', metadata_only: false, outcome: 'failure', error_category: 'network', target: unsafe.debug });
  report({ type: 'install_skipped', mode: 'startup', reason: 'already_attempted', target });
  await flush();

  const events = collector.events;
  assert.deepEqual(events.map(e => e.event), [
    'desktop_update_check_started', 'desktop_update_check_finished', 'desktop_update_download_finished',
    'element_viewed', 'element_clicked', 'desktop_update_install_started', 'desktop_update_install_finished',
    'desktop_update_install_started', 'desktop_update_install_finished',
    'desktop_update_install_started', 'desktop_update_install_finished',
    'desktop_update_prompt_failed', 'desktop_update_check_finished', 'desktop_update_install_skipped',
  ]);
  const props = events.map(e => e.properties!);
  for (const p of props) {
    assert.equal(p.product, 'opentv');
    assert.equal(p.surface, 'desktop');
    assert.equal(p.platform, process.platform);
    assert.equal(p.arch, process.arch);
    assert.equal(p.update_source, 'stable');
    assert.equal(p.release_channel, 'stable');
  }
  assert.equal(props[0].metadata_only, false);
  assert.equal(props[0].trigger, 'scheduled');
  assert.equal(props[1].target_version, target);
  assert.equal(props[2].duration_ms, 123);
  assert.equal(props[2].differential, true);
  assert.equal(props[2].transferred_bytes, 2048);
  assert.equal(props[2].total_bytes, 4096);
  for (const p of props.slice(3, 5)) {
    assert.equal(p.area, 'desktop_update');
    assert.equal(p.element, 'prompt');
    assert.equal(p.ui_tier, 'utility');
    assert.equal(p.prompt_kind, 'restart');
  }
  assert.equal(props[4].option_value, 'restart_install');
  assert.equal(props[5].install_mode, 'restart');
  assert.equal(props[6].error_category, 'signature');
  assert.equal(props[8].outcome, 'failure');
  assert.equal(props[8].error_category, 'not_applied');
  assert.equal(props[8].current_version, '0.1.0');
  assert.equal(props[8].target_version, target);
  assert.equal(props[8].install_mode, 'restart');
  assert.equal(props[10].outcome, 'success');
  assert.equal(props[10].install_mode, 'quit');
  assert.equal(props[10].current_version, target);
  assert.equal(props[10].target_version, target);
  assert.equal(props[11].target_version, 'unknown');
  assert.equal(props[12].target_version, 'unknown');
  assert.equal(props[13].install_mode, 'startup');
  assert.equal(props[13].reason, 'already_attempted');
  assert.equal(props[13].target_version, target);
  assert.doesNotMatch(JSON.stringify(events), /alice|private|invalid\.test/);

  collector.reset();
  // Squirrel may reject the ZIP before shutdown creates an install marker.
  report({ type: 'install_finished', mode: 'restart', target, outcome: 'failure', error_category: 'signature' });
  await flush();
  assert.equal(existsSync(marker), false);
  assert.deepEqual(events.map(e => e.event), ['desktop_update_install_finished']);
  assert.equal(events[0].properties?.error_category, 'signature');

  collector.reset();
  report({ ...install, mode: 'quit' });
  report({ type: 'install_finished', mode: 'quit', target, outcome: 'failure', error_category: 'disk' });
  await flush();
  assert.deepEqual(events.map(e => e.event), ['desktop_update_install_started']);
  const nextTracker = new OpenTvTracker({
    configFilePath, endpoint: collector.url, environment: 'test', forceAllowInTests: true, env: {},
  });
  t.after(() => nextTracker.shutdown());
  const replay = () => createUpdateTracking(dir, dir, '0.1.0', nextTracker).flush();
  await replay();
  await replay();
  await writeFile(marker, JSON.stringify({ target, mode: 'quit', error_category: '/Users/alice' }));
  launch(target);
  await flush();
  assert.deepEqual(events.map(e => e.event), ['desktop_update_install_started', 'desktop_update_install_finished']);
  assert.equal(events[1].properties?.error_category, 'disk');
  assert.equal(events[1].properties?.install_mode, 'quit');
  assert.notEqual(nextTracker.processSessionId, tracker.processSessionId);
  assert.equal(events[1].identity?.session_id, tracker.processSessionId);
  assert.equal(events[1].context?.custom?.tracert_session_id, events[0].identity?.session_id);

  report(install);
  await flush();
  await writeFile(configFilePath, '{"settings":{"telemetryEnabled":false}}');
  launch(target);
  assert.equal(existsSync(marker), false);
  await writeFile(configFilePath, '{}');
  launch(target);
  await flush();
  assert.equal(events.length, 3);

  for (const sessionId of [undefined, '/Users/alice']) {
    await writeFile(marker, JSON.stringify({ target, mode: 'quit', error_category: 'disk', sessionId }));
    await replay();
    assert.equal(events.at(-1)?.properties?.error_category, 'disk');
    assert.equal(events.at(-1)?.identity?.session_id, null);
    assert.equal(events.at(-1)?.context?.custom?.tracert_session_id, undefined);
  }
  assert.equal(events.length, 5);

  // The in-app ready card and the Settings restart share the prompt events.
  collector.reset();
  await writeFile(configFilePath, '{"settings":{"telemetryEnabled":false}}');
  report({ type: 'prompt_shown', target, prompt: 'banner' });
  await writeFile(configFilePath, '{"settings":{"telemetryEnabled":true}}');
  report({ type: 'prompt_shown', target, prompt: 'banner' });
  report({ type: 'prompt_choice', target, prompt: 'banner', choice: 'later' });
  report({ type: 'prompt_choice', target, prompt: 'banner', choice: 'restart_install' });
  report({ type: 'prompt_choice', target, prompt: 'settings', choice: 'restart_install' });
  await flush();
  assert.deepEqual(events.map(e => [e.event, e.properties?.prompt_kind, e.properties?.option_value ?? null]), [
    ['element_viewed', 'banner', null],
    ['element_clicked', 'banner', 'later'],
    ['element_clicked', 'banner', 'restart_install'],
    ['element_clicked', 'settings', 'restart_install'],
  ]);
  for (const event of events) {
    assert.equal(event.properties?.area, 'desktop_update');
    assert.equal(event.properties?.element, 'prompt');
    assert.equal(event.properties?.target_version, target);
  }
  assert.ok(events.slice(1).every(e => e.properties?.nav_target === 'none'));

  // Ready notification failures carry only a bounded category.
  collector.reset();
  for (const category of ['notification_disabled', 'platform_unavailable', 'dropped', 'other'] as const) {
    report({ type: 'prompt_failed', target, prompt: 'notification', action: 'show', outcome: 'failure', error_category: category });
  }
  await flush();
  assert.deepEqual(events.map(e => [e.event, e.properties?.prompt_kind, e.properties?.error_category]), [
    ['desktop_update_prompt_failed', 'notification', 'notification_disabled'],
    ['desktop_update_prompt_failed', 'notification', 'platform_unavailable'],
    ['desktop_update_prompt_failed', 'notification', 'dropped'],
    ['desktop_update_prompt_failed', 'notification', 'other'],
  ]);
});

it('retains event IDs and the original sessions across an offline post-stop replay', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'opentv-update-sessions-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const events: unknown[] = [];
  const processTracker = (confirmed: boolean) => {
    const tracker = new OpenTvTracker({ spmA: null });
    tracker.isActive = () => true;
    tracker.capture = (event, _props, ctx) => events.push([event, ctx?.eventUuid, ctx?.sessionId]);
    tracker.flush = async () => confirmed
      ? { status: 'confirmed', accepted: 2, duplicate: 0, dropped: 0, rejected: 0, pending: 0 }
      : { status: 'pending', accepted: 0, duplicate: 0, dropped: 0, rejected: 0, pending: 2 };
    return tracker;
  };
  for (const failed of [false, true]) {
    const original = processTracker(false);
    const next = processTracker(false);
    const retry = processTracker(true);
    const source = createUpdateTracking(dir, dir, '0.1.4', original);
    const attempt = { target: '0.1.5', mode: 'restart' } as const;
    source.report({ type: 'install_started', ...attempt }, true);
    if (failed) source.report({ type: 'install_finished', ...attempt, outcome: 'failure', error_category: 'disk' });
    const marker = path.join(dir, 'pending-update.json');
    const { startId, finishId, sessionId } = JSON.parse(await readFile(marker, 'utf8'));
    assert.equal(sessionId, original.processSessionId);
    assert.deepEqual(events, []);
    const expected = [
      ['desktop_update_install_started', startId, original.processSessionId],
      ['desktop_update_install_finished', finishId, failed ? original.processSessionId : next.processSessionId],
    ];
    await createUpdateTracking(dir, dir, failed ? '0.1.4' : attempt.target, next).flush();
    assert.deepEqual(events.splice(0), expected);
    await createUpdateTracking(dir, dir, '0.1.6', retry).flush();
    assert.deepEqual(events.splice(0), expected);
    assert.equal(existsSync(marker), false);
    assert.equal(existsSync(path.join(dir, 'pending-update-results.json')), false);
    await createUpdateTracking(dir, dir, '0.1.6', processTracker(true)).flush();
    assert.deepEqual(events, []);
  }
});
