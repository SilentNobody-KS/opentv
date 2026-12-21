import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, open, readdir, readFile, rm } from 'node:fs/promises';
import { createServer as createHttpServer, get } from 'node:http';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { httpShutdown } from '../server/http-shutdown.ts';
import { hostedApiPrefix, standaloneApiPrefix } from '../shared/api-prefix.ts';
import { pollJob } from '../web/src/api/job-poll.ts';
import { eventBus } from '../server/events.ts';
import { createServer } from './fixtures/server.ts';

describe('HTTP shutdown', () => {
  let dir: string;
  beforeEach(async () => { dir = await mkdtemp(path.join(tmpdir(), 'opentv-http-shutdown-')); });
  afterEach(() => rm(dir, { recursive: true, force: true }));

  async function eventServer(initialProxy?: Promise<void>) {
    return createServer({
      port: 0, host: '127.0.0.1', projectsDir: path.join(dir, 'projects'),
      initialProxy, configPath: path.join(dir, 'config.json'), templatesPath: path.join(dir, 'templates.json'),
      jobLimits: { tempRoot: dir }, enableWatcher: false, writeRuntimeState: false,
    });
  }

  it('immediately releases an event subscription if the client already aborted', async () => {
    const handle = await eventServer();
    const initial = eventBus.subscriberCount;
    const response = await handle.app.request(`${standaloneApiPrefix}/events`, { signal: AbortSignal.abort() });
    try {
      assert.equal(response.status, 200);
      assert.equal(eventBus.subscriberCount, initial);
      assert.match(await response.text(), /event: connected/);
    } finally {
      if (!response.bodyUsed) await response.body?.cancel();
      await handle.close();
    }
  });

  it('drains preconnects and partial headers and resets shutdown on the next listen', { timeout: 5000 }, async t => {
    const handle = await eventServer();
    const { port } = await handle.listen();
    const clients = [];
    for (const prefix of ['', 'GET /api/health HTTP/1.1\r\nHost: ']) {
      const accepted = once(handle.server, 'connection');
      const socket = connect(port, '127.0.0.1');
      clients.push(socket);
      t.after(() => { socket.destroy(); });
      const [peer] = await accepted;
      if (prefix) {
        socket.write(prefix);
        await once(peer, 'data');
      }
    }
    await Promise.all([handle.close(), handle.close(), ...clients.map(socket => once(socket, 'close'))]);
    const { url } = await handle.listen();
    t.after(() => handle.close());
    assert.equal((await fetch(url + '/api/health?media=0')).status, 200);
    const stream = await fetch(url + '/api/events');
    assert.equal(stream.status, 200);
    await handle.close();
    assert.match(await stream.text(), /event: connected/);
  });

  const archives = async () => (await readdir(dir)).filter(name => name.startsWith('opentv-export-'));

  async function exportZip(url: string, projectId: string, signal: AbortSignal) {
    const { downloadUrl } = await pollJob<{ downloadUrl: string }>(
      async (path, init) => (await fetch(url + '/api' + path, init)).json(),
      `/projects/${projectId}/export`, { method: 'POST', signal },
    );
    assert.equal((await archives()).length, 1);
    return downloadUrl;
  }

  it('keeps a completed ZIP available to a download accepted just before shutdown', { timeout: 10_000 }, async t => {
    const handle = await eventServer();
    t.after(() => handle.close());
    const { project } = await handle.store.createProject({ name: 'Accepted ZIP' });
    const { url } = await handle.listen();
    const endpoint = await exportZip(url, project.id, t.signal);
    // Close after the HTTP guard admitted the GET, before the route looks up the archive.
    const getJob = handle.executor.getJob.bind(handle.executor);
    t.mock.method(handle.executor, 'getJob', (id: string) => {
      void handle.close();
      return getJob(id);
    });
    const response = await fetch(url + endpoint);
    assert.equal(response.status, 200);
    assert.equal((await response.arrayBuffer()).byteLength, Number(response.headers.get('content-length')));
    await handle.close();
    assert.deepEqual(await archives(), []);
  });

  for (const kind of ['media Range', 'completed ZIP export']) {
    it(`finishes a progressing ${kind} download during shutdown`, { timeout: 20_000 }, async t => {
      const handle = await eventServer();
      t.after(() => handle.close());
      const { project } = await handle.store.createProject({ name: 'Download' });
      const asset = 'assets/videos/final.mp4';
      const size = 32 * 1024 * 1024;
      const file = await open(path.join(project.rootDir, asset), 'w');
      const range = kind === 'media Range';
      try {
        // Keep the ZIP large enough to exert backpressure on the loopback socket.
        if (range) await file.truncate(size);
        else await file.writeFile(randomBytes(size));
      } finally { await file.close(); }
      const { url } = await handle.listen();
      const endpoint = range ? `/api/projects/${project.id}/assets/file?path=${asset}`
        : await exportZip(url, project.id, t.signal);
      if (!range) {
        const head = await fetch(url + endpoint, { method: 'HEAD' });
        assert.equal(head.status, 200);
        assert.equal(head.body, null);
        // Hold another reader open until the stalled socket is cancelled.
        const stalled = get(url + endpoint);
        t.after(() => { stalled.destroy(); });
        const [paused] = await once(stalled, 'response');
        assert.equal(paused.statusCode, 200);
        paused.pause();
      }
      const request = get(url + endpoint, { headers: range ? { Range: 'bytes=0-' } : {} });
      t.after(() => { request.destroy(); });
      const [response] = await once(request, 'response');
      assert.equal(response.statusCode, range ? 206 : 200);
      const expected = Number(response.headers['content-length']);
      if (range) assert.equal(expected, size);
      else assert.ok(expected >= size);
      let bytes = 0;
      let nextPause = 0;
      const closed = once(response, 'close');
      response.on('data', (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes >= nextPause) {
          nextPause += 2 * 1024 * 1024;
          response.pause();
          setTimeout(() => response.resume(), 50);
        }
      });
      await once(response, 'data');
      await Promise.all([handle.close(), closed]);
      assert.equal(bytes, expected);
      assert.equal(response.complete, true);
      assert.deepEqual(await archives(), []);
    });
  }

  it('caps the shutdown wait even when a download keeps making progress', { timeout: 5000 }, async t => {
    const server = createHttpServer((_, response) => {
      response.writeHead(200, { 'Content-Length': '1000000' });
      response.write('x');
      const timer = setInterval(() => response.write('x'), 50);
      response.once('close', () => clearInterval(timer));
    });
    const http = httpShutdown(server);
    server.listen(0, '127.0.0.1');
    t.after(() => { server.closeAllConnections(); server.close(); });
    await once(server, 'listening');
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    const request = get('http://127.0.0.1:' + address.port);
    t.after(() => { request.destroy(); });
    const [response] = await once(request, 'response');
    await once(response, 'data');
    const start = performance.now();
    await http.close();
    const elapsed = performance.now() - start;
    assert.ok(elapsed >= 2900 && elapsed < 3500, `shutdown took ${elapsed} ms`);
    assert.equal(response.complete, false);
  });

  it('does not credit bytes from the previous GET to a pipelined download', { timeout: 5000 }, async t => {
    const server = createHttpServer();
    const http = httpShutdown(server);
    server.listen(0, '127.0.0.1');
    t.after(() => { server.closeAllConnections(); server.close(); });
    await once(server, 'listening');
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    const client = connect(address.port, '127.0.0.1');
    t.after(() => { client.destroy(); });
    client.resume();
    const first = once(server, 'request');
    const request = 'GET / HTTP/1.1\r\nHost: localhost\r\n\r\n';
    client.write(request);
    const [incoming, head] = await first;
    const second = once(server, 'request');
    client.write(request);
    const [, next] = await second;
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const closing = http.close();
    const flushed = once(head, 'finish');
    head.end('first');
    await flushed;
    next.write('second');
    t.mock.timers.tick(300);
    assert.equal(incoming.socket.destroyed, true);
    await closing;
  });

  it('drains a paused media Range response', { timeout: 2500 }, async t => {
    const handle = await eventServer();
    const { project } = await handle.store.createProject({ name: 'Range' });
    const asset = 'assets/videos/test.mp4';
    const file = await open(path.join(project.rootDir, asset), 'w');
    try { await file.truncate(32 * 1024 * 1024); } finally { await file.close(); }
    const { url } = await handle.listen();
    const request = get(url + '/api/projects/' + project.id + '/assets/file?path=' + asset, {
      headers: { Range: 'bytes=0-' },
    });
    t.after(() => { request.destroy(); });
    const [response] = await once(request, 'response');
    assert.equal(response.statusCode, 206);
    response.pause();
    await handle.close();
  });

  it('drains reads waiting for PAC without losing a local save', { timeout: 2500 }, async t => {
    const gate = Promise.withResolvers<void>();
    t.after(() => gate.resolve());
    const handle = await eventServer(gate.promise);
    const { url } = await handle.listen();
    const read = once(handle.server, 'request');
    const pending = fetch(url + '/api/account/status');
    await read;
    const write = once(handle.server, 'request');
    const save = fetch(url + '/api/settings', {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: '{"theme":"light"}',
    });
    await write;
    const catalog = t.mock.method(handle.providers, 'listModels', async () => []);
    const network = once(handle.server, 'request');
    const change = fetch(url + '/api/settings', {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: '{"defaultModels":{"text":"test"}}',
    });
    await network;
    await handle.close();
    assert.equal((await change).status, 503);
    assert.equal(catalog.mock.callCount(), 0);
    assert.equal((await pending).status, 503);
    assert.equal((await save).status, 200);
    assert.equal((await handle.providers.getUserSettings()).theme, 'light');
  });

  it('drains accepted saves after the client disconnects', { timeout: 3000 }, async t => {
    const handle = await eventServer();
    const { url } = await handle.listen();
    const accepted = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const update = handle.providers.updateUserSettings.bind(handle.providers);
    t.mock.method(handle.providers, 'updateUserSettings', async () => {
      accepted.resolve();
      await resume.promise;
      return update({ theme: 'light' });
    });
    const client = new AbortController();
    const closed = once(handle.server, 'request').then(([, res]) => once(res, 'close'));
    const pending = fetch(url + '/api/settings', {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: '{}', signal: client.signal,
    });
    await accepted.promise;
    client.abort();
    await assert.rejects(pending, { name: 'AbortError' });
    await closed;
    const closing = handle.close();
    setImmediate(resume.resolve);
    await closing;
    assert.equal(JSON.parse(await readFile(handle.providers.configPath, 'utf8')).settings.theme, 'light');
  });

  it('drains pipelined saves and refuses a later write on that socket', { timeout: 3000 }, async t => {
    const handle = await eventServer();
    const { port } = await handle.listen();
    const client = connect(port, '127.0.0.1');
    t.after(() => { client.destroy(); });
    let wire = '';
    client.on('data', data => { wire += data; });
    const closed = once(client, 'close');
    const resume = Promise.withResolvers<void>();
    const accepted = Promise.withResolvers<void>();
    const update = handle.providers.updateUserSettings.bind(handle.providers);
    let saves = 0;
    t.mock.method(handle.providers, 'updateUserSettings', async () => {
      if (++saves === 2) accepted.resolve();
      await resume.promise;
      return update({ theme: 'light' });
    });
    const patch = 'PATCH /api/settings HTTP/1.1\r\nHost: 127.0.0.1:' + port
      + '\r\nContent-Type: application/json\r\nContent-Length: 2\r\n\r\n{}';
    client.write(patch + patch);
    await accepted.promise;
    const closing = handle.close();
    const next = once(handle.server, 'request');
    client.write(patch);
    await next;
    resume.resolve();
    await Promise.all([closing, closed]);
    assert.equal(saves, 2);
    assert.deepEqual(wire.match(/HTTP\/1.1 \d+/g), ['HTTP/1.1 200', 'HTTP/1.1 200', 'HTTP/1.1 503']);
    assert.match(wire, /503 [^]*connection: close/i);
  });

  async function assertShutdownWithStreams(
    handle: Awaited<ReturnType<typeof eventServer>>, endpoints: string[],
  ) {
    const clients = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const { url } = await handle.listen();
      const readers = await Promise.all(endpoints.map(async endpoint => {
        const response = await fetch(url + endpoint, { signal: clients.signal });
        assert.equal(response.status, 200);
        const reader = response.body!.getReader();
        assert.ok(!(await reader.read()).done);
        return reader;
      }));
      // A hidden Electron window keeps its HTTP streams open until after
      // shutdown. They must finish before the 3.5 s forced-stop deadline.
      await Promise.race([
        Promise.all([handle.close(), ...readers.map(async reader => {
          while (!(await reader.read()).done) { /* drain queued events */ }
        })]),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('SSE delayed shutdown')), 2500);
        }),
      ]);
      assert.equal(handle.server.listening, false);
      for (const endpoint of endpoints) {
        const reconnect = await handle.app.request(endpoint);
        assert.equal(reconnect.status, 204);
        assert.equal(reconnect.headers.get('connection'), 'close');
      }
    } finally {
      clearTimeout(timer);
      clients.abort();
      if (handle.server.listening) await handle.close();
    }
  }

  it('stops the sidecar with project and session event streams still open', async () => {
    const handle = await eventServer();
    const { project, canvas } = await handle.store.createProject({ name: 'Shutdown' });
    const session = await handle.agentRuntime.createSession(project.id, { canvasId: canvas.id });
    await assertShutdownWithStreams(handle, [standaloneApiPrefix, hostedApiPrefix].flatMap(prefix => [
      `${prefix}/events`, `${prefix}/projects/${project.id}/agent/sessions/${session.id}/events`,
    ]).concat('/mcp'));
  });

  it('stops the sidecar with an external MCP event stream still open', async () => {
    await assertShutdownWithStreams(await eventServer(), ['/mcp']);
  });
});
