import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ensureLocalLlmReady,
  isGuardStatusFresh,
  isLocalLlmRoute,
  queueHasWork,
  torchVramUsedGb,
  type GuardStatusSnapshot,
  type LocalLlmAutostartDeps,
} from '../../server/agents/local-llm-autostart.ts';

const BASE_URL = 'http://127.0.0.1:8080/v1';
const FRESH_GUARD: GuardStatusSnapshot = { updatedAtUnixMs: 1_000_000, engineBusy: false, llmOnline: false };

interface Harness {
  deps: LocalLlmAutostartDeps;
  state: { online: boolean; busy: boolean; demandWrites: number; directStarts: number; guard: GuardStatusSnapshot | null; clock: number; onlineAtTick?: number };
}

function makeHarness(overrides: Partial<Harness['state']> = {}): Harness {
  const state = {
    online: false, busy: false, demandWrites: 0, directStarts: 0, guard: FRESH_GUARD as GuardStatusSnapshot | null, clock: 1_000_000,
    ...overrides,
  };
  let tick = 0;
  const deps: LocalLlmAutostartDeps = {
    isOnline: async () => state.online || (state.onlineAtTick !== undefined && tick >= state.onlineAtTick),
    isEngineBusy: async () => state.busy,
    writeDemand: async () => { state.demandWrites += 1; },
    readGuardStatus: async () => state.guard,
    directStart: async () => { state.directStarts += 1; },
    sleep: async (ms) => { tick += 1; state.clock += ms; },
    now: () => state.clock,
  };
  return { deps, state };
}

test('isLocalLlmRoute matches local llama provider and loopback port 8080 only', () => {
  assert.equal(isLocalLlmRoute('local-locmodel', 'http://127.0.0.1:8080/v1'), true);
  assert.equal(isLocalLlmRoute(undefined, 'http://localhost:8080/v1'), true);
  assert.equal(isLocalLlmRoute('openai-compatible', 'http://127.0.0.1:8082/v1'), false);
  assert.equal(isLocalLlmRoute(undefined, 'https://api.deepseek.com/v1'), false);
  assert.equal(isLocalLlmRoute(undefined, 'not a url'), false);
});

test('queue and torch VRAM helpers parse engine telemetry safely', () => {
  assert.equal(queueHasWork({ queue_running: [1], queue_pending: [] }), true);
  assert.equal(queueHasWork({ queue_running: [], queue_pending: [2] }), true);
  assert.equal(queueHasWork({ queue_running: [], queue_pending: [] }), false);
  assert.equal(queueHasWork(null), false);
  assert.equal(torchVramUsedGb({ devices: [{ torch_vram_total: 3 * 1024 ** 3 }] }) , 3);
  assert.equal(torchVramUsedGb({}), 0);
  assert.equal(torchVramUsedGb(undefined), 0);
});

test('guard freshness window rejects stale or missing heartbeats', () => {
  assert.equal(isGuardStatusFresh(FRESH_GUARD, 1_000_000 + 10_000), true);
  assert.equal(isGuardStatusFresh(FRESH_GUARD, 1_000_000 + 50_000), false);
  assert.equal(isGuardStatusFresh(null, 1_000_000), false);
});

test('already online is a no-op without demand writes or direct start', async () => {
  const h = makeHarness({ online: true });
  const res = await ensureLocalLlmReady({ baseUrl: BASE_URL, deps: h.deps });
  assert.equal(res.ok, true);
  assert.equal(h.state.demandWrites, 0);
  assert.equal(h.state.directStarts, 0);
});

test('engine idle and guard alive: writes demand to guard and never spawns directly', async () => {
  const h = makeHarness({ onlineAtTick: 2 });
  let notified = 0;
  const res = await ensureLocalLlmReady({
    baseUrl: BASE_URL, deps: h.deps, onWaiting: () => { notified += 1; },
  });
  assert.equal(res.ok, true);
  assert.ok(h.state.demandWrites >= 1);
  assert.equal(h.state.directStarts, 0);
  assert.equal(notified, 1);
});

test('engine busy at call time: refuses to grab VRAM and returns engine-busy', async () => {
  const h = makeHarness({ busy: true });
  const res = await ensureLocalLlmReady({ baseUrl: BASE_URL, deps: h.deps });
  assert.deepEqual(res.ok ? null : res.reason, 'engine-busy');
  assert.equal(h.state.demandWrites, 0);
  assert.equal(h.state.directStarts, 0);
});

test('engine starts busy mid-wait: aborts wait promptly instead of blocking', async () => {
  const h = makeHarness();
  let waits = 0;
  const origSleep = h.deps.sleep;
  h.deps.sleep = async (ms) => {
    waits += 1;
    if (waits === 1) h.state.busy = true;
    return origSleep(ms);
  };
  const res = await ensureLocalLlmReady({ baseUrl: BASE_URL, deps: h.deps, timeoutMs: 60_000 });
  assert.deepEqual(res.ok ? null : res.reason, 'engine-busy');
  assert.equal(h.state.clock - 1_000_000 < 10_000, true);
});

test('guard heartbeat missing: falls back to direct start once, with cooldown', async () => {
  const h = makeHarness({ guard: null, onlineAtTick: 5 });
  const res = await ensureLocalLlmReady({ baseUrl: BASE_URL, deps: h.deps, timeoutMs: 60_000 });
  assert.equal(res.ok, true);
  assert.equal(h.state.directStarts, 1);
});

test('never comes online within budget: returns timeout reason', async () => {
  const h = makeHarness({ online: false });
  const res = await ensureLocalLlmReady({ baseUrl: BASE_URL, deps: h.deps, timeoutMs: 10_000 });
  assert.deepEqual(res.ok ? null : res.reason, 'timeout');
});
