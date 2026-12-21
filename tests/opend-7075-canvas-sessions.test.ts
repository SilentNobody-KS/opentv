import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { launchBrowser } from './helpers/browser.ts';
import {
  isSessionSnapshotStale,
  resolveLegacyCanvasId,
  sessionBelongsToCanvas,
} from '../shared/agent-utils.ts';
import { CURATED_MODELS } from '../shared/model-presets.ts';
import type { AgentSession } from '../shared/types.ts';
import { DiagnosticsRecorder } from '../server/diagnostics.ts';
import { emitEvent } from '../server/events.ts';
import { createServer } from '../server/index.ts';
import { loadLocalEnvOnce } from '../server/providers/store.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const WEB_DIST_DIR = path.join(REPO_ROOT, 'web', 'dist');

function resolveChromeBinary(): string | null {
  const candidates = [
    process.env.CHROME_PATH,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ].filter((v): v is string => Boolean(v));
  return candidates.find((p) => existsSync(p)) ?? null;
}

describe('OPEND-7075: Canvas-Scoped Agent Sessions & Isolation', () => {
  const previousEnv = process.env;
  const tempDirs: string[] = [];

  async function makeTempDir(prefix: string): Promise<string> {
    const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  before(async () => {
    // Native history without an owner belongs only to the local, signed-out user.
    // Never let a developer's Vela or shared OpenDesign login claim this fixture.
    const home = await makeTempDir('opentv-7075-home-');
    loadLocalEnvOnce(home);
    process.env = {
      ...previousEnv, HOME: home, USERPROFILE: home, LOCALAPPDATA: home,
      AMR_HOME: path.join(home, '.amr'), OPENTV_HOME: home,
      OPENTV_TELEMETRY: '0', OPENTV_PI_AGENT: '0',
    };
  });

  after(async () => {
    process.env = previousEnv;
    for (const dir of tempDirs) {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  async function readFixture() {
    const root = await makeTempDir('opentv-receipt-');
    const server = await createServer({
      projectsDir: path.join(root, 'projects'), configPath: path.join(root, 'config.json'),
      templatesPath: path.join(root, 'templates.json'), enableWatcher: false, writeRuntimeState: false,
      webDistDir: WEB_DIST_DIR, tracking: { spmA: null },
    });
    const { project } = await server.store.createProject({ name: 'History' });
    const { url } = await server.listen(0, '127.0.0.1');
    const seed = async (id: string, accountOwner?: string) => {
      const session = await server.agentRuntime.createSession(project.id, { id, agentId: 'codex', title: id });
      session.accountOwner = accountOwner;
      session.messages = [{ id: id + '-reply', role: 'assistant', content: 'Done', createdAt: session.createdAt }];
      session.lastTurnId = session.messages[0].id;
      return server.agentRuntime.saveSession(session);
    };
    const endpoint = (id: string) => url + '/api/projects/' + project.id + '/agent/sessions/' + id;
    return { server, project, url, seed, endpoint };
  }

  it('OPEND-7536: reject malformed read requests without a server error or revealing inaccessible sessions', async t => {
    const { server, seed, endpoint } = await readFixture();
    t.after(() => server.close());
    const record = t.mock.method(DiagnosticsRecorder.prototype, 'record');
    await seed('public');
    await seed('private', 'another-account');
    const post = (id: string, body: string) => fetch(endpoint(id) + '/read', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body,
    });
    for (const body of ['', '{', 'null', '{}', '{"turnId":0}', '{"turnId":""}', '{"turnId":"  "}']) {
      const response = await post('public', body);
      assert.equal(response.status, 400);
      assert.deepEqual(await response.json(), { error: 'Invalid turn' });
    }
    for (const id of ['private', 'missing', 'public']) {
      const response = await post(id, JSON.stringify({ turnId: id === 'public' ? 'stale' : id + '-reply' }));
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), { ok: false });
    }
    assert.equal(record.mock.calls.some(call => call.arguments[0].scope === 'server_error'), false);
  });

  it('OPEND-7536: GET, PATCH and metadata events retain only a matching receipt outside the transcript', async t => {
    const { server, project, seed, endpoint } = await readFixture();
    t.after(() => server.close());
    const session = await seed('seen');
    const { agentRuntime } = server;
    assert.ok(await agentRuntime.markSessionRead(project.id, session.id, 'seen-reply'));
    const events: AgentSession[] = [];
    t.after(agentRuntime.subscribeSession(project.id, session.id, value => events.push(value)));
    const patch = () => fetch(endpoint(session.id), {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ pinned: true }),
    }).then(res => res.json());
    assert.equal((await patch()).session.readTurnId, 'seen-reply');
    assert.equal(events.at(-1)?.readTurnId, 'seen-reply');
    assert.equal((await (await fetch(endpoint(session.id))).json()).session.readTurnId, 'seen-reply');
    const root = await server.store.resolveProjectRoot(project.id);
    const raw = await readFile(path.join(root, 'agent/sessions/seen.json'), 'utf8');
    assert.equal(Object.hasOwn(JSON.parse(raw), 'readTurnId'), false);
    session.messages.push({ id: 'next', role: 'user', content: 'Next', createdAt: session.createdAt });
    await agentRuntime.saveSession(session);
    assert.equal((await patch()).session.readTurnId, undefined);
    assert.equal(events.at(-1)?.readTurnId, undefined);
  });

  it('OPEND-7536: migrate matching legacy reads and preserve them across metadata and other tabs', async t => {
    const chrome = resolveChromeBinary();
    if (!chrome || !existsSync(path.join(WEB_DIST_DIR, 'index.html'))) return t.skip('Requires Chrome and web/dist');
    const browser = await launchBrowser(t, { executablePath: chrome, args: ['--no-sandbox', '--disable-setuid-sandbox'] });
    const { server, seed, url, project, endpoint } = await readFixture();
    t.after(() => server.close());
    const history = await seed('legacy');
    await seed('changed');
    await seed('unknown');
    const key = 'opentv.agent.readTurnIds.v1';
    const empty = await server.store.createCanvas(project.id, { name: 'Empty' });
    const route = url + '/projects/' + project.id + '/canvas/' + empty.id;
    const old = await browser.newPage();
    // Seed the old profile before the app loads, using Chromium's storage domain.
    const storageId = { securityOrigin: new URL(url).origin, isLocalStorage: true };
    const storage = async (tab: typeof old) => {
      await tab.goto(url + '/api/agent/tasks');
      const client = await tab.createCDPSession();
      await client.send('DOMStorage.enable');
      return client;
    };
    const legacy = await storage(old);
    await legacy.send('DOMStorage.setDOMStorageItem', {
      storageId, key, value: JSON.stringify({ legacy: 'legacy-reply', changed: 'previous-reply' }),
    });
    const migrated = old.waitForResponse(res => res.url() === endpoint('legacy') + '/read');
    await old.goto(route, { waitUntil: 'domcontentloaded' });
    assert.deepEqual(await (await migrated).json(), { ok: true });
    assert.deepEqual((await server.agentRuntime.listAllTaskSummaries()).filter(task => task.readTurnId)
      .map(task => task.id), ['legacy']);
    await old.close();

    const context = await browser.createBrowserContext();
    const page = await context.newPage();
    const fresh = await storage(page);
    await fresh.send('DOMStorage.setDOMStorageItem', { storageId, key: 'opentv.locale', value: 'en-US' });
    await page.goto(route, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.otv-unread-badge');
    const { entries } = await fresh.send('DOMStorage.getDOMStorageItems', { storageId });
    assert.ok(!entries.some(([name]) => name === key));
    const count = () => page.$eval('.otv-unread-badge', el => el.textContent);
    assert.equal(await count(), '2 unread');
    await page.click('[data-testid="agent-session-trigger"]');
    await page.locator('[data-testid="session-scope-all"]').click();
    // Simulate a delayed metadata-only snapshot with no receipt, followed by a real storage event.
    emitEvent({ type: 'agent:session', projectId: project.id, canvasId: history.canvasId,
      payload: { session: { ...history, title: 'Renamed', updatedAt: new Date().toISOString() } } });
    await page.waitForFunction(() => document.querySelector('.otv-session-drawer')?.textContent?.includes('Renamed'));
    const other = await storage(await context.newPage());
    await other.send('DOMStorage.setDOMStorageItem', {
      storageId, key, value: JSON.stringify({ changed: 'changed-reply' }),
    });
    // Opening the writer tab backgrounds the reader, where animation frames can stop.
    await page.waitForFunction(() => document.querySelector('.otv-unread-badge')?.textContent === '1 unread',
      { polling: 'mutation', timeout: 5000 });
    assert.equal(await count(), '1 unread');
  });

  it('OPEND-7536: read results survive a restart without reordering sessions or hiding a newer turn', async t => {
    const root = await makeTempDir('opentv-read-');
    const start = () => createServer({
      projectsDir: path.join(root, 'projects'), configPath: path.join(root, 'config.json'),
      templatesPath: path.join(root, 'templates.json'), enableWatcher: false, writeRuntimeState: false,
    });
    let server = await start();
    t.after(() => server.close());
    const { project } = await server.store.createProject({ name: 'Read cursor' });
    const session = await server.agentRuntime.createSession(project.id, { agentId: 'codex' });
    session.messages = [
      { id: 'question', role: 'user', content: 'Hello', createdAt: session.createdAt },
      { id: 'answer', role: 'assistant', content: 'Hi', createdAt: session.createdAt },
    ];
    session.lastTurnId = 'answer';
    await server.agentRuntime.saveSession(session);
    const summary = async () => (await server.agentRuntime.listAllTaskSummaries())[0];
    assert.equal((await summary()).lastTurnId, 'answer');
    const mark = (turn: string) => server.agentRuntime.markSessionRead(project.id, session.id, turn);
    assert.equal(await mark('answer'), true);
    await server.close();
    server = await start();
    const saved = await summary();
    assert.equal(saved.readTurnId, 'answer');
    assert.equal(saved.updatedAt, session.updatedAt);
    session.messages.push({ id: 'next', role: 'user', content: 'Next', createdAt: session.createdAt });
    await server.agentRuntime.saveSession(session);
    assert.equal((await summary()).lastTurnId, 'next');
    assert.equal((await summary()).readTurnId, undefined);
    assert.equal(await mark('next'), true);
    assert.equal(await mark('answer'), false);
    assert.equal((await summary()).readTurnId, 'next');
  });

  it('shared SSOT helpers strictly isolate canvas sessions and confine legacy unbound sessions to canvas-1', () => {
    const canvasesWithC1 = [{ id: 'canvas-1' }, { id: 'canvas-2-aaaa' }];
    const canvasesWithoutC1 = [{ id: 'canvas-2-aaaa' }, { id: 'canvas-3-bbbb' }];

    assert.equal(resolveLegacyCanvasId(canvasesWithC1), 'canvas-1');
    assert.equal(resolveLegacyCanvasId(canvasesWithoutC1), undefined);
    assert.equal(resolveLegacyCanvasId([]), undefined);

    const legacy = resolveLegacyCanvasId(canvasesWithC1);
    assert.equal(sessionBelongsToCanvas({ canvasId: 'canvas-1' }, 'canvas-1', legacy), true);
    assert.equal(sessionBelongsToCanvas({ canvasId: 'canvas-1' }, 'canvas-2-aaaa', legacy), false);
    assert.equal(sessionBelongsToCanvas({ canvasId: 'canvas-2-aaaa' }, 'canvas-2-aaaa', legacy), true);
    assert.equal(sessionBelongsToCanvas({ canvasId: undefined }, 'canvas-1', legacy), true);
    assert.equal(sessionBelongsToCanvas({ canvasId: undefined }, 'canvas-2-aaaa', legacy), false);
    assert.equal(sessionBelongsToCanvas({ canvasId: undefined }, 'canvas-2-aaaa', undefined), false);
    assert.equal(sessionBelongsToCanvas({ canvasId: 'canvas-1' }, '', legacy), false);
    assert.equal(sessionBelongsToCanvas({ canvasId: 'canvas-1' }, null, legacy), false);
  });

  it('isSessionSnapshotStale rejects out-of-order snapshots without blocking same-ms running transitions', () => {
    const t0 = '2026-12-15T15:00:00.000Z';
    const t1 = '2026-12-15T15:00:01.000Z';
    const userMsg = { id: 'm-user', role: 'user' as const, content: 'hi', createdAt: t0 };
    const doneAsst = { id: 'm-asst', role: 'assistant' as const, content: 'ok', createdAt: t0, streaming: false };
    const streamingAsst = { ...doneAsst, streaming: true };

    assert.equal(
      isSessionSnapshotStale(
        { updatedAt: t1, messages: [userMsg, doneAsst], state: 'idle' },
        { updatedAt: t0, messages: [userMsg, doneAsst], state: 'idle' },
      ),
      true,
    );
    assert.equal(
      isSessionSnapshotStale(
        { updatedAt: t0, messages: [userMsg, doneAsst], state: 'idle' },
        { updatedAt: t0, messages: [userMsg], state: 'running' },
      ),
      true,
    );
    // Same-ms idle/failed -> running without turnActivity regression (e.g. initial turn or SSE replay) must be applied
    assert.equal(
      isSessionSnapshotStale(
        { updatedAt: t0, messages: [], state: 'idle' },
        { updatedAt: t0, messages: [], state: 'running' },
      ),
      false,
    );
    assert.equal(
      isSessionSnapshotStale(
        { updatedAt: t0, messages: [], state: 'failed' },
        { updatedAt: t0, messages: [], state: 'running' },
      ),
      false,
    );
    // Delayed POST /turn response (same userMsg, active turnActivity) after same-ms terminal failure must be rejected
    assert.equal(
      isSessionSnapshotStale(
        { updatedAt: t0, messages: [userMsg], state: 'failed', turnActivity: undefined },
        {
          updatedAt: t0,
          messages: [userMsg],
          state: 'running',
          turnActivity: { startedAt: 1, updatedAt: 1, phase: 'connecting', label: 'working', plan: [] },
        },
      ),
      true,
    );
    // Same assistant message regressing from completed back to streaming must be rejected
    assert.equal(
      isSessionSnapshotStale(
        { updatedAt: t0, messages: [userMsg, doneAsst], state: 'idle' },
        { updatedAt: t0, messages: [userMsg, streamingAsst], state: 'running' },
      ),
      true,
    );
  });

  it('filters GET /agent/sessions by canvasId, binds on create, isolates legacy disk files, and enforces HTTP 409 mismatch before activeRun', async () => {
    const rootDir = await makeTempDir('opentv-7075-api-');
    const projectsDir = path.join(rootDir, 'projects');
    const configPath = path.join(rootDir, 'config.json');
    const templatesPath = path.join(rootDir, 'templates.json');
    const handle = await createServer({ projectsDir, configPath, templatesPath });
    const { url: baseUrl } = await handle.listen(0);

    try {
      const { project } = await handle.store.createProject({ name: 'TV-77 API Isolation' });
      const canvas2 = await handle.store.createCanvas(project.id, { name: '画布 2' });

      // 1. Session created on canvas-1
      const c1CreateRes = await fetch(`${baseUrl}/api/projects/${project.id}/agent/sessions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ agentId: 'opentv-native', canvasId: 'canvas-1', title: 'C1 Session' }),
      });
      assert.equal(c1CreateRes.status, 201);
      const { session: c1Session } = (await c1CreateRes.json()) as { session: AgentSession };
      assert.equal(c1Session.canvasId, 'canvas-1');

      // 2. QA TV-77 check: ?canvasId=canvas2 returns [], ?canvasId=canvas-1 returns [c1Session], unfiltered returns [c1Session]
      const listC1 = (await (
        await fetch(`${baseUrl}/api/projects/${project.id}/agent/sessions?canvasId=canvas-1`)
      ).json()) as { sessions: AgentSession[] };
      const listC2 = (await (
        await fetch(
          `${baseUrl}/api/projects/${project.id}/agent/sessions?canvasId=${encodeURIComponent(canvas2.id)}`,
        )
      ).json()) as { sessions: AgentSession[] };
      const listAll = (await (
        await fetch(`${baseUrl}/api/projects/${project.id}/agent/sessions`)
      ).json()) as { sessions: AgentSession[] };

      assert.equal(listC1.sessions.length, 1);
      assert.equal(listC1.sessions[0].id, c1Session.id);
      assert.equal(listC2.sessions.length, 0);
      assert.equal(listAll.sessions.length, 1);

      // 3. Omitting canvasId on POST /agent/sessions auto-binds project.activeCanvasId (currently canvas2)
      const autoBindRes = await fetch(`${baseUrl}/api/projects/${project.id}/agent/sessions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ agentId: 'opentv-native', title: 'Auto-bound C2' }),
      });
      assert.equal(autoBindRes.status, 201);
      const { session: c2Auto } = (await autoBindRes.json()) as { session: AgentSession };
      assert.equal(c2Auto.canvasId, canvas2.id);

      // Delete auto-bound C2 session before legacy check
      await fetch(`${baseUrl}/api/projects/${project.id}/agent/sessions/${c2Auto.id}`, {
        method: 'DELETE',
      });

      // 4. Legacy session on disk with canvasId: undefined attaches ONLY to canvas-1, never canvas2
      const sessionsDir = path.join(project.rootDir, 'agent', 'sessions');
      await mkdir(sessionsDir, { recursive: true });
      const legacySession: AgentSession = {
        id: 'sess-legacy01',
        projectId: project.id,
        title: 'Legacy Unbound',
        agentId: 'opentv-native',
        modelId: 'google/gemini-2.5-flash',
        mode: 'auto',
        permissionMode: 'auto',
        state: 'idle',
        messages: [],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      await writeFile(
        path.join(sessionsDir, 'sess-legacy01.json'),
        JSON.stringify(legacySession, null, 2),
        'utf8',
      );

      const listC1WithLegacy = (await (
        await fetch(`${baseUrl}/api/projects/${project.id}/agent/sessions?canvasId=canvas-1`)
      ).json()) as { sessions: AgentSession[] };
      const listC2WithLegacy = (await (
        await fetch(
          `${baseUrl}/api/projects/${project.id}/agent/sessions?canvasId=${encodeURIComponent(canvas2.id)}`,
        )
      ).json()) as { sessions: AgentSession[] };
      assert.equal(listC1WithLegacy.sessions.length, 2);
      assert.equal(listC2WithLegacy.sessions.length, 0);

      // 4b. Legacy unbound session MUST reject targeting canvas2 via /turn, /messages, and /queue (even when activeCanvasId === canvas2.id)
      for (const endpoint of ['turn', 'messages', 'queue']) {
        const legacyMismatchRes = await fetch(
          `${baseUrl}/api/projects/${project.id}/agent/sessions/${legacySession.id}/${endpoint}`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ content: `wrong canvas ${endpoint}`, canvasId: canvas2.id }),
          },
        );
        assert.equal(legacyMismatchRes.status, 409, `Expected 409 on legacy /${endpoint} targeting canvas2`);
      }
      const stillUnbound = await handle.agentRuntime.getSession(project.id, legacySession.id);
      assert.equal(stillUnbound?.canvasId, undefined);

      // 5. Cross-canvas mismatch returns HTTP 409 on both /turn and /messages when idle
      const mismatchTurnRes = await fetch(
        `${baseUrl}/api/projects/${project.id}/agent/sessions/${c1Session.id}/turn`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ content: 'wrong canvas turn', canvasId: canvas2.id }),
        },
      );
      assert.equal(mismatchTurnRes.status, 409);
      const mismatchTurnJson = (await mismatchTurnRes.json()) as { code?: string };
      assert.equal(mismatchTurnJson.code, 'session_canvas_mismatch');

      const mismatchMsgRes = await fetch(
        `${baseUrl}/api/projects/${project.id}/agent/sessions/${c1Session.id}/messages`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ content: 'wrong canvas message', canvasId: canvas2.id }),
        },
      );
      assert.equal(mismatchMsgRes.status, 409);
      const mismatch = await mismatchMsgRes.json();
      assert.equal(mismatch.code, 'session_canvas_mismatch');
      assert.equal(mismatch.sessionId, c1Session.id);
      assert.equal(mismatch.sessionCanvasId, 'canvas-1');
      assert.equal(mismatch.requestedCanvasId, canvas2.id);
      assert.equal(handle.executor.listJobs(project.id).some(job => job.kind === 'agent-message'), false);

      // 6. Cross-canvas mismatch MUST ALSO return 409 while session is actively running (before existingRun branch!)
      let releaseTurn: (() => void) | undefined;
      const origListModels = handle.agentRuntime.providers.listModels.bind(
        handle.agentRuntime.providers,
      );
      handle.agentRuntime.providers.listModels = (async () => []) as typeof handle.agentRuntime.providers.listModels;
      const origGenerateText = handle.agentRuntime.providers.generateText.bind(
        handle.agentRuntime.providers,
      );
      handle.agentRuntime.providers.generateText = (async (opts) => {
        await new Promise<void>((resolve, reject) => {
          releaseTurn = resolve;
          opts.signal?.addEventListener('abort', () => reject(new Error('Aborted')), { once: true });
        });
        return {
          content: 'C1 completed cleanly',
          providerId: 'mock',
          modelId: opts.model || 'mock-text',
          estimatedCostUsd: 0,
          toolCalls: [],
        };
      }) as typeof handle.agentRuntime.providers.generateText;

      const startC1Res = await fetch(
        `${baseUrl}/api/projects/${project.id}/agent/sessions/${c1Session.id}/turn`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ content: 'Run on C1', canvasId: 'canvas-1' }),
        },
      );
      assert.equal(startC1Res.status, 200);

      // Attempt cross-canvas turn while C1 is actively running -> MUST be 409 and NOT queued!
      const hijackRes = await fetch(
        `${baseUrl}/api/projects/${project.id}/agent/sessions/${c1Session.id}/turn`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            content: 'Hijack attempt from C2',
            canvasId: canvas2.id,
            followUpMode: 'queue',
          }),
        },
      );
      assert.equal(hijackRes.status, 409);
      const afterHijack = await handle.agentRuntime.getSession(project.id, c1Session.id);
      assert.equal(afterHijack?.queuedMessages?.length ?? 0, 0);
      assert.equal(afterHijack?.canvasId, 'canvas-1');

      // 7. Deleting canvas-1 stops active runs on canvas-1 (including legacy unbound run) and canvas-2 never adopts legacy
      const delC1Res = await fetch(
        `${baseUrl}/api/projects/${project.id}/canvases/canvas-1`,
        { method: 'DELETE' },
      );
      assert.equal(delC1Res.status, 200);

      const stoppedC1 = await handle.agentRuntime.getSession(project.id, c1Session.id);
      assert.equal(stoppedC1?.state, 'cancelled');

      // After canvas-1 is deleted, canvas-2 MUST still NOT adopt sess-legacy01,
      // and orphaned legacy sessions MUST reject turns even if canvasId is omitted!
      const listC2AfterDeleteC1 = (await (
        await fetch(
          `${baseUrl}/api/projects/${project.id}/agent/sessions?canvasId=${encodeURIComponent(canvas2.id)}`,
        )
      ).json()) as { sessions: AgentSession[] };
      assert.equal(listC2AfterDeleteC1.sessions.length, 0);

      const orphanLegacyRes = await fetch(
        `${baseUrl}/api/projects/${project.id}/agent/sessions/${legacySession.id}/turn`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ content: 'orphan turn without canvasId' }),
        },
      );
      assert.equal(orphanLegacyRes.status, 409);

      // 8. Failed deleteCanvas (only remaining canvas -> 400) MUST NOT stop an active run on canvas-2
      const c2Sess = await handle.agentRuntime.createSession(project.id, {
        canvasId: canvas2.id,
        title: 'C2 Live Run',
      });
      const startC2Res = await fetch(
        `${baseUrl}/api/projects/${project.id}/agent/sessions/${c2Sess.id}/turn`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ content: 'Run on C2', canvasId: canvas2.id }),
        },
      );
      assert.equal(startC2Res.status, 200);

      const failDelOnly = await fetch(
        `${baseUrl}/api/projects/${project.id}/canvases/${encodeURIComponent(canvas2.id)}`,
        { method: 'DELETE' },
      );
      assert.equal(failDelOnly.status, 400);
      const stillRunningC2 = await handle.agentRuntime.getSession(project.id, c2Sess.id);
      assert.equal(stillRunningC2?.state, 'running');

      releaseTurn?.();
      await handle.agentRuntime.stopSession(project.id, c2Sess.id);
      handle.agentRuntime.providers.generateText = origGenerateText;
      handle.agentRuntime.providers.listModels = origListModels;
    } finally {
      await handle.close();
    }
  });

  it('isolates AgentPanel per canvas in headless Chrome across creation, async SSE, dual turns, reload, SessionDrawer 368px/316px & deleted canvas', async (t) => {
    const chromePath = resolveChromeBinary();
    if (!chromePath) {
      t.skip('Chrome/Chromium binary not available');
      return;
    }
    if (!existsSync(path.join(WEB_DIST_DIR, 'index.html'))) {
      t.skip('web/dist not built; run npm run build first');
      return;
    }

    const rootDir = await makeTempDir('opentv-7075-e2e-');
    const projectsDir = path.join(rootDir, 'projects');
    const configPath = path.join(rootDir, 'config.json');
    const templatesPath = path.join(rootDir, 'templates.json');
    const screenshotDir = process.env.OPENTV_CAPTURE_SCREENSHOTS_DIR?.trim() || '';
    if (screenshotDir) {
      await mkdir(screenshotDir, { recursive: true });
    }

    const handle = await createServer({
      projectsDir,
      configPath,
      templatesPath,
      webDistDir: WEB_DIST_DIR,
      skills: { sourceMode: 'repository', includeCustom: false },
    });
    const { url: baseUrl } = await handle.listen(0);

    // A bound session can load before the slower account status response.
    const accountReady = Promise.withResolvers<void>();
    const skillsReady = Promise.withResolvers<void>();
    let userId = 'A';
    t.mock.method(handle.providers, 'getAgentSessionIdentity', async () => ({
      owner: userId + '/studio', login: 'login-' + userId,
    }));
    t.mock.method(handle.providers, 'getAccountStatus', async () => {
      await accountReady.promise;
      return { signedIn: true, userId, workspaceId: 'studio', accountScope: 'login-' + userId };
    });
    // Deterministic offline mocks so native turns never wait on external model catalog fetches
    // The composer also checks configured providers before submitting the first turn.
    await handle.providers.upsertProvider({
      id: 'mock', kind: 'openai-compatible', enabled: true, baseUrl: 'http://127.0.0.1:1/v1',
    });
    // Include a non-atlascloud text model so signed-in dev environments without an AtlasCloud key also stay enabled offline.
    const offlineTextFallback = {
      ...CURATED_MODELS.find((m) => m.modality === 'text')!,
      providerId: 'mock',
      providerKind: 'openai-compatible' as const,
      available: true,
    };
    // A catalog entry alone does not configure a destination for a new canvas.
    await handle.providers.upsertProvider({
      id: 'mock', name: 'Offline', kind: 'openai-compatible', enabled: true,
      baseUrl: baseUrl + '/mock', defaultTextModel: offlineTextFallback.id,
    });
    const mockModels = [offlineTextFallback, ...CURATED_MODELS];
    handle.agentRuntime.providers.listModels = (async () =>
      mockModels) as typeof handle.agentRuntime.providers.listModels;
    handle.agentRuntime.providers.listModelsWithWarnings = (async () => ({
      models: mockModels,
      warnings: [],
    })) as typeof handle.agentRuntime.providers.listModelsWithWarnings;
    handle.agentRuntime.providers.generateText = (async (opts) => {
      const lastUser = [...opts.messages].reverse().find((m) => m.role === 'user');
      const promptText = typeof lastUser?.content === 'string' ? lastUser.content : '';
      return {
        content: `画布 2 执行完成：已根据「${promptText}」创建镜头规划，关联节点 ID \`node-c2-shot01\` 与 \`node-c2-dir02\`。`,
        providerId: 'mock',
        modelId: opts.model || 'mock-text',
        estimatedCostUsd: 0,
        toolCalls: [],
        usage: { promptTokens: 120, completionTokens: 48, totalTokens: 168 },
      };
    }) as typeof handle.agentRuntime.providers.generateText;

    const browser = await launchBrowser(t, {
      executablePath: chromePath,
      headless: true,
      args: ['--no-sandbox', '--disable-setuid-sandbox'],
    });

    t.after(async () => {
      accountReady.resolve();
      skillsReady.resolve();
      await handle.close();
    });
    {
      // Seed realistic project matching QA scenario
      const { project } = await handle.store.createProject({
        name: 'QA-41730 · 雨夜追踪',
        kind: 'short-drama',
        aspectRatio: '9:16',
        initialNodes: [
          {
            id: 'node-8dff98a1',
            type: 'text',
            position: { x: 120, y: 120 },
            data: {
              label: '雨夜追踪剧本',
              nodeType: 'text',
              status: 'completed',
              prompt: '雨夜霓虹街角，侦探林夜追寻蓝色记忆芯片。',
            },
          },
          {
            id: 'node-010c5d3b',
            type: 'director',
            position: { x: 460, y: 120 },
            data: {
              label: 'AI 导演台',
              nodeType: 'director',
              status: 'completed',
              prompt: '三镜 9:16 电影质感分镜拆解',
            },
          },
        ],
        initialEdges: [
          {
            id: 'edge-c1-1',
            source: 'node-8dff98a1',
            target: 'node-010c5d3b',
            sourceHandle: 'out_text',
            targetHandle: 'prompt',
          },
        ],
      });

      // Seed Canvas 1 Agent session with tool calls and Canvas 1 node IDs
      const c1Session = await handle.agentRuntime.createSession(project.id, {
        canvasId: 'canvas-1',
        title: '雨夜追踪分镜搭建',
        agentId: 'opentv-native',
        modelId: 'byok:mock:' + offlineTextFallback.id,
      });
      assert.equal(c1Session.textTarget?.providerId, 'mock');
      const nowIso = new Date().toISOString();
      c1Session.messages = [
        {
          id: 'msg-c1-u1',
          role: 'user',
          content: '请在画布 1 搭建雨夜追踪三镜短剧节点，仅返回节点 ID。',
          createdAt: nowIso,
          status: 'completed',
        },
        {
          id: 'tool:c1-call-1',
          role: 'tool',
          content: 'call_mcp_tool: 创建画布节点 node-8dff98a1',
          createdAt: nowIso,
          toolEvent: {
            callId: 'c1-call-1',
            tool: 'opentv_add_node',
            label: '创建文本与导演节点',
            status: 'completed',
            category: 'canvas',
            summary: 'node-8dff98a1 -> node-010c5d3b',
            startedAt: Date.now() - 1200,
            finishedAt: Date.now() - 900,
          },
        },
        {
          id: 'msg-c1-a1',
          role: 'assistant',
          content: '画布 1 节点已创建完成：\n- 文本节点 ID: `node-8dff98a1`\n- 导演节点 ID: `node-010c5d3b`',
          createdAt: nowIso,
          agentId: 'opentv-native',
          modelId: c1Session.modelId,
          status: 'completed',
          phase: 'final_answer',
        },
      ];
      c1Session.lastTurnId = 'msg-c1-a1';
      c1Session.updatedAt = nowIso;
      await handle.agentRuntime.saveSession(c1Session);

      const page = await browser.newPage();
      await page.setViewport({ width: 1440, height: 900, deviceScaleFactor: 2 });

      const sessionRequests: string[] = [];
      page.on('request', (req) => {
        if (req.url().includes(`/api/projects/${project.id}/agent/sessions`) && req.method() === 'GET') {
          sessionRequests.push(req.url());
        }
      });

      // Force zh-CN locale cleanly on first load
      await page.evaluateOnNewDocument(() => {
        try {
          localStorage.setItem('opentv.locale', 'zh-CN');
        } catch {
          // ignore
        }
      });

      // 1. Open Canvas 1 -> verify Canvas 1 Agent history is displayed
      await page.goto(`${baseUrl}/projects/${project.id}/canvas/canvas-1`, {
        waitUntil: 'domcontentloaded',
      });
      await page.waitForSelector('[data-testid="agent-panel"]', { timeout: 10_000 });
      await page.waitForFunction(
        () => {
          const panel = document.querySelector('[data-testid="agent-panel"]');
          return Boolean(panel?.textContent?.includes('node-8dff98a1') && panel?.textContent?.includes('node-010c5d3b'));
        },
        { timeout: 10_000 },
      );

      if (screenshotDir) {
        await page.screenshot({ path: path.join(screenshotDir, '01-canvas1-agent-history.png') });
      }

      // 2. Create Canvas 2 from the toolbar -> right Agent panel MUST show empty state with ZERO Canvas 1 history
      const composer = '.otv-agent-composer-box textarea';
      const readDraft = () => page.$eval(composer, el => (el as HTMLTextAreaElement).value);
      const waitForSessions = () => page.waitForResponse(
        response => response.url().includes('/agent/sessions?canvasId=canvas-1'), { timeout: 10_000 },
      );
      await page.type(composer, 'Unsent canvas 1 draft');
      assert.equal(await readDraft(), 'Unsent canvas 1 draft');
      const reloaded = waitForSessions();
      accountReady.resolve();
      await reloaded;
      await page.waitForFunction(() => document.querySelector('[data-testid="agent-panel"]')?.textContent?.includes('node-8dff98a1'));
      assert.equal(await readDraft(), 'Unsent canvas 1 draft');
      sessionRequests.length = 0;
      await page.locator('[data-testid="add-canvas-btn"]').click();
      await page.waitForFunction(
        () => /\/projects\/[^/]+\/canvas\/canvas-2-/.test(window.location.pathname),
        { timeout: 10_000 },
      );
      const canvas2Id = await page.evaluate(() => window.location.pathname.split('/').pop() || '');
      assert.ok(canvas2Id.startsWith('canvas-2-'), `Expected canvas-2-* URL, got ${canvas2Id}`);

      await page.waitForSelector('[data-testid="agent-empty-state"]', { timeout: 10_000 });
      const c2PanelText = await page.$eval('[data-testid="agent-panel"]', (el) => el.textContent || '');
      assert.equal(await readDraft(), '');
      assert.ok(!c2PanelText.includes('node-8dff98a1'), 'Canvas 2 must not display Canvas 1 node IDs');
      assert.ok(!c2PanelText.includes('雨夜追踪三镜短剧'), 'Canvas 2 must not display Canvas 1 prompt');
      assert.ok(
        sessionRequests.some((u) => u.includes(`canvasId=${encodeURIComponent(canvas2Id)}`)),
        `Expected GET /agent/sessions?canvasId=${canvas2Id}, got ${JSON.stringify(sessionRequests)}`,
      );

      if (screenshotDir) {
        await page.screenshot({ path: path.join(screenshotDir, '02-canvas2-empty-agent.png') });
      }

      // 2b. Verify empty-canvas draft mode (/plan) and settings popover mode toggle work before any session exists
      const modeValBefore = await page.$eval('.otv-agent-composer-box', (el) =>
        el.getAttribute('data-composer-mode'),
      );
      assert.equal(modeValBefore, 'auto');
      // Aim at Plan before the lazy skill list arrives, then click that same point.
      const listCatalog = handle.skillStore.listCatalog.bind(handle.skillStore);
      const catalog = t.mock.method(handle.skillStore, 'listCatalog', async (...args: Parameters<typeof listCatalog>) => {
        await skillsReady.promise;
        return listCatalog(...args);
      });
      await page.type('.otv-agent-composer-box textarea', '/');
      const plan = '.otv-slash-popover [data-slash-cmd="/plan"]';
      await page.waitForSelector(plan, { visible: true, timeout: 5_000 });
      const point = await page.$eval(plan, button => {
        const rect = button.getBoundingClientRect();
        return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
      });
      await page.mouse.move(point.x, point.y);
      skillsReady.resolve();
      await page.waitForSelector('[data-testid^="agent-slash-skill-"]', { timeout: 5_000 });
      catalog.mock.restore();
      await page.mouse.click(point.x, point.y);
      await page.waitForFunction(
        () => document.querySelector('.otv-agent-composer-box')?.getAttribute('data-composer-mode') === 'plan',
        { timeout: 5_000 },
      );
      await page.click('.otv-composer-settings-btn');
      await page.waitForSelector('.otv-composer-settings-popover [data-composer-mode="auto"]', { timeout: 5_000 });
      await page.click('.otv-composer-settings-popover [data-composer-mode="auto"]');
      await page.waitForFunction(
        () => document.querySelector('.otv-agent-composer-box')?.getAttribute('data-composer-mode') === 'auto',
        { timeout: 5_000 },
      );
      await page.click('.otv-composer-settings-btn');

      assert.equal(await page.$('.otv-unread-badge'), null);
      // 3. Emit an async SSE turn completion for Canvas 1 while viewing Canvas 2 -> MUST NOT leak into Canvas 2
      const updatedC1 = (await handle.agentRuntime.getSession(project.id, c1Session.id))!;
      const asyncMsgId = 'msg-c1-async-receipt';
      updatedC1.messages.push(
        {
          id: 'msg-c1-u2',
          role: 'user',
          content: '画布 1 后台补充镜头校验',
          createdAt: new Date().toISOString(),
          status: 'completed',
        },
        {
          id: asyncMsgId,
          role: 'assistant',
          content: 'CANVAS_1_ASYNC_RECEIPT_999',
          createdAt: new Date().toISOString(),
          agentId: 'opentv-native',
          modelId: updatedC1.modelId,
          status: 'completed',
          phase: 'final_answer',
        },
      );
      updatedC1.lastTurnId = asyncMsgId;
      updatedC1.state = 'idle';
      updatedC1.updatedAt = new Date().toISOString();
      await handle.agentRuntime.saveSession(updatedC1);
      emitEvent({
        type: 'agent:session',
        projectId: project.id,
        canvasId: 'canvas-1',
        payload: { session: updatedC1 },
      });

      // OPEND-7536: only the background result should be unread, with a labeled count.
      await page.waitForSelector('.otv-unread-badge', { timeout: 5_000 });
      assert.equal(await page.$eval('.otv-unread-badge', badge => badge.textContent), '1 条未读');
      const c2AfterSse = await page.$eval('[data-testid="agent-panel"]', (el) => el.textContent || '');
      assert.ok(
        Boolean(await page.$('[data-testid="agent-empty-state"]')),
        'Canvas 2 must remain in empty state after Canvas 1 async SSE receipt',
      );
      assert.ok(
        !c2AfterSse.includes('CANVAS_1_ASYNC_RECEIPT_999'),
        'Canvas 1 async SSE receipt must not appear in Canvas 2',
      );

      // 4. Send a message on Canvas 2 -> creates Canvas 2 session bound to canvas2Id
      await page.focus('.otv-agent-composer-box textarea');
      await page.type('.otv-agent-composer-box textarea', '为画布 2 规划赛博雨巷镜头');
      const typedVal = await page.$eval('.otv-agent-composer-box textarea', (el) => (el as HTMLTextAreaElement).value);
      assert.equal(typedVal, '为画布 2 规划赛博雨巷镜头', 'Composer textarea should hold typed prompt');
      await page.waitForSelector('[data-testid="agent-composer-send-btn"]:not([disabled])', { timeout: 5_000 });
      await page.click('[data-testid="agent-composer-send-btn"]');
      try {
        await page.waitForFunction(
          () => {
            const text = document.querySelector('[data-testid="agent-panel"]')?.textContent || '';
            return text.includes('为画布 2 规划赛博雨巷镜头') && text.includes('node-c2-shot01');
          },
          { timeout: 10_000 },
        );
      } catch (err) {
        const diag = await page.evaluate(() => ({
          panelText: document.querySelector('[data-testid="agent-panel"]')?.textContent || '',
          textareaVal: (document.querySelector('.otv-agent-composer-box textarea') as HTMLTextAreaElement | null)?.value,
          toasts: Array.from(document.querySelectorAll('.otv-toast')).map((t) => t.textContent),
        }));
        const disk = await handle.agentRuntime.listSessions(project.id);
        throw new Error(`Step 4 timeout: ${JSON.stringify({ diag, diskCount: disk.length, disk: disk.map((d) => ({ id: d.id, cid: d.canvasId, state: d.state, err: d.error, msgs: d.messages.length })) })}`, { cause: err });
      }

      // Confirm Canvas 2 session is persisted on disk with canvasId === canvas2Id
      const c2DiskSessions = await handle.agentRuntime.listSessions(project.id, { canvasId: canvas2Id });
      assert.equal(c2DiskSessions.length, 1);
      assert.equal(c2DiskSessions[0].canvasId, canvas2Id);

      // 5. Switch back to Canvas 1 -> verify Canvas 1 preserved original history + async receipt, ZERO Canvas 2 messages
      await page.locator('[data-testid="canvas-switcher-btn"]').click();
      await page.locator('[data-testid="canvas-menu-item-canvas-1"]').click();
      await page.waitForFunction(
        () => {
          const text = document.querySelector('[data-testid="agent-panel"]')?.textContent || '';
          return text.includes('node-8dff98a1') && text.includes('CANVAS_1_ASYNC_RECEIPT_999');
        },
        { timeout: 10_000 },
      );
      const c1BackText = await page.$eval('[data-testid="agent-panel"]', (el) => el.textContent || '');
      assert.equal(await readDraft(), 'Unsent canvas 1 draft');
      assert.ok(!c1BackText.includes('node-c2-shot01'), 'Canvas 1 must not show Canvas 2 reply');

      // 5b. Stale SSE snapshot for Canvas 1 MUST NOT overwrite newer Canvas 1 state
      const staleC1: AgentSession = {
        ...c1Session,
        messages: c1Session.messages.slice(0, 1),
        updatedAt: new Date(Date.now() - 60_000).toISOString(),
      };
      emitEvent({
        type: 'agent:session',
        projectId: project.id,
        canvasId: 'canvas-1',
        payload: { session: staleC1 },
      });
      await new Promise((r) => setTimeout(r, 250));
      const c1AfterStale = await page.$eval('[data-testid="agent-panel"]', (el) => el.textContent || '');
      assert.ok(
        c1AfterStale.includes('CANVAS_1_ASYNC_RECEIPT_999'),
        'Stale SSE snapshot must not overwrite newer Canvas 1 messages',
      );

      // A bound conversation and an empty canvas must both keep drafts private.
      const switchAccount = async (next: string) => {
        userId = next;
        const reload = waitForSessions();
        await page.evaluate(() => window.dispatchEvent(new StorageEvent('storage', { key: 'opentv.accountChanged' })));
        await reload;
      };
      await switchAccount('B');
      await page.waitForSelector('[data-testid="agent-empty-state"]', { timeout: 5_000 });
      assert.equal(await readDraft(), '');
      await page.type(composer, 'Private B draft');
      assert.equal(await readDraft(), 'Private B draft');
      await switchAccount('C');
      await page.waitForFunction(selector => document.querySelector<HTMLTextAreaElement>(selector)?.value === '', {}, composer);
      await switchAccount('B');
      await page.waitForFunction(selector => document.querySelector<HTMLTextAreaElement>(selector)?.value === 'Private B draft', {}, composer);
      await switchAccount('A');
      await page.waitForFunction(() => document.querySelector('[data-testid="agent-panel"]')?.textContent?.includes('CANVAS_1_ASYNC_RECEIPT_999'));
      assert.equal(await readDraft(), 'Unsent canvas 1 draft');

      // 6. Hard reload on Canvas 2 -> restores ONLY Canvas 2 session; SessionDrawer defaults to 本画布 and hydrates 本项目
      await page.goto(`${baseUrl}/projects/${project.id}/canvas/${encodeURIComponent(canvas2Id)}`, {
        waitUntil: 'domcontentloaded',
      });
      await page.waitForFunction(
        () => {
          const text = document.querySelector('[data-testid="agent-panel"]')?.textContent || '';
          return text.includes('node-c2-shot01') && !text.includes('node-8dff98a1');
        },
        { timeout: 10_000 },
      );

      // Open SessionDrawer -> verify default scope is 'canvas' (1 session: Canvas 2 only)
      await page.click('[data-testid="agent-session-trigger"]');
      await page.waitForSelector('[data-testid="agent-session-drawer"]', { timeout: 5_000 });
      const canvasTabSelected = await page.$eval(
        '[data-testid="session-scope-canvas"]',
        (el) => el.getAttribute('aria-selected'),
      );
      assert.equal(canvasTabSelected, 'true');
      const canvasScopeCount = await page.$$eval('.otv-session-row', (rows) => rows.length);
      assert.equal(canvasScopeCount, 1);

      // Switch to 'project' scope -> triggers unfiltered hydration & shows BOTH canvases with canvas name badges!
      await page.click('[data-testid="session-scope-project"]');
      await page.waitForFunction(
        () => {
          const rows = Array.from(document.querySelectorAll('.otv-session-row'));
          const combined = rows.map((r) => r.textContent || '').join('\n');
          return rows.length >= 2 && combined.includes('画布 1') && combined.includes('画布 2');
        },
        { timeout: 10_000 },
      );

      // Check 3-tab geometry at 368px Agent panel (1440px viewport)
      const layout368 = await page.evaluate(() => {
        const head = document.querySelector('.otv-session-drawer-head') as HTMLElement | null;
        const tabs = document.querySelector('.otv-session-scope-tabs') as HTMLElement | null;
        const btns = document.querySelector('.otv-session-head-btns') as HTMLElement | null;
        const panel = document.querySelector('[data-testid="agent-panel"]') as HTMLElement | null;
        if (!head || !tabs || !btns || !panel) return null;
        const tabsRect = tabs.getBoundingClientRect();
        const btnsRect = btns.getBoundingClientRect();
        return {
          panelWidth: Math.round(panel.getBoundingClientRect().width),
          tabsOverflow: tabs.scrollWidth > tabs.clientWidth + 1,
          headOverflow: head.scrollWidth > head.clientWidth + 1,
          overlap: tabsRect.right > btnsRect.left + 1,
        };
      });
      assert.ok(layout368, 'SessionDrawer layout at 368px should be measurable');
      assert.equal(layout368.tabsOverflow, false, `Tabs overflowed at ${layout368.panelWidth}px`);
      assert.equal(layout368.headOverflow, false, `Header overflowed at ${layout368.panelWidth}px`);
      assert.equal(layout368.overlap, false, `Tabs overlapped head buttons at ${layout368.panelWidth}px`);

      if (screenshotDir) {
        await page.screenshot({ path: path.join(screenshotDir, '03-session-drawer-368px.png') });
      }

      // Check 3-tab geometry at 316px Agent panel (1200px viewport -> <=1279px breakpoint)
      await page.setViewport({ width: 1200, height: 820, deviceScaleFactor: 2 });
      await new Promise((r) => setTimeout(r, 200));
      const layout316 = await page.evaluate(() => {
        const head = document.querySelector('.otv-session-drawer-head') as HTMLElement | null;
        const tabs = document.querySelector('.otv-session-scope-tabs') as HTMLElement | null;
        const btns = document.querySelector('.otv-session-head-btns') as HTMLElement | null;
        const panel = document.querySelector('[data-testid="agent-panel"]') as HTMLElement | null;
        if (!head || !tabs || !btns || !panel) return null;
        const tabsRect = tabs.getBoundingClientRect();
        const btnsRect = btns.getBoundingClientRect();
        return {
          panelWidth: Math.round(panel.getBoundingClientRect().width),
          tabsOverflow: tabs.scrollWidth > tabs.clientWidth + 1,
          headOverflow: head.scrollWidth > head.clientWidth + 1,
          overlap: tabsRect.right > btnsRect.left + 1,
        };
      });
      assert.ok(layout316, 'SessionDrawer layout at 316px should be measurable');
      assert.ok(layout316.panelWidth <= 324, `Expected <=324px narrow Agent panel, got ${layout316.panelWidth}`);
      assert.equal(layout316.tabsOverflow, false, `Tabs overflowed at ${layout316.panelWidth}px`);
      assert.equal(layout316.headOverflow, false, `Header overflowed at ${layout316.panelWidth}px`);
      assert.equal(layout316.overlap, false, `Tabs overlapped head buttons at ${layout316.panelWidth}px`);

      if (screenshotDir) {
        await page.screenshot({ path: path.join(screenshotDir, '04-session-drawer-316px.png') });
      }

      await page.setViewport({ width: 1440, height: 900, deviceScaleFactor: 2 });

      // 7. Clicking Canvas 1's session row inside SessionDrawer switches URL + canvas back to Canvas 1
      await page.evaluate(() => {
        const rows = Array.from(document.querySelectorAll('.otv-session-row'));
        const c1Row = rows.find((r) => r.textContent?.includes('雨夜追踪分镜搭建'));
        const btn = c1Row?.querySelector('.otv-session-select-btn') as HTMLButtonElement | null;
        btn?.click();
      });
      await page.waitForFunction(
        () => window.location.pathname.endsWith('/canvas/canvas-1'),
        { timeout: 10_000 },
      );
      await page.waitForFunction(
        () => {
          const text = document.querySelector('[data-testid="agent-panel"]')?.textContent || '';
          return text.includes('node-8dff98a1') && !text.includes('node-c2-shot01');
        },
        { timeout: 10_000 },
      );

      // Hard reload on Canvas 1 -> restores ONLY Canvas 1 session
      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.waitForFunction(
        () => {
          const text = document.querySelector('[data-testid="agent-panel"]')?.textContent || '';
          return text.includes('node-8dff98a1') && !text.includes('node-c2-shot01');
        },
        { timeout: 10_000 },
      );

      // 8. Deleted-canvas session click shows localized warning toast without switching to wrong canvas
      const canvas3 = await handle.store.createCanvas(project.id, { name: '临时画布 3' });
      const c3Sess = await handle.agentRuntime.createSession(project.id, {
        canvasId: canvas3.id,
        title: '已删画布历史会话',
      });
      await handle.store.deleteCanvas(project.id, canvas3.id);

      await page.click('[data-testid="agent-session-trigger"]');
      await page.waitForSelector('[data-testid="agent-session-drawer"]', { timeout: 5_000 });
      await page.click('[data-testid="session-scope-project"]');
      await page.waitForFunction(
        () => document.querySelector('[data-testid="agent-session-drawer"]')?.textContent?.includes('已删画布历史会话'),
        { timeout: 10_000 },
      );
      await page.evaluate((title) => {
        const rows = Array.from(document.querySelectorAll('.otv-session-row'));
        const target = rows.find((r) => r.textContent?.includes(title));
        const btn = target?.querySelector('.otv-session-select-btn') as HTMLButtonElement | null;
        btn?.click();
      }, c3Sess.title);

      await page.waitForFunction(
        () => document.body.textContent?.includes('该会话所属画布已删除'),
        { timeout: 8_000 },
      );
      assert.ok(
        (await page.evaluate(() => window.location.pathname)).endsWith('/canvas/canvas-1'),
        'Clicking deleted-canvas session must keep current canvas intact',
      );
    }
  });
});
