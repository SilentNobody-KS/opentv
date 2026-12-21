import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, truncate, writeFile } from 'node:fs/promises';
import os from 'node:os';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import { after, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const profile = await mkdtemp(path.join(os.tmpdir(), 'opentv 语音 models-'));
const home = path.join(profile, '.opentv', 'openskydive');
after(() => rm(profile, { recursive: true, force: true }));

// Module constants are resolved on import, so isolate the data directory first.
const testEnv = process.env;
testEnv.HOME = testEnv.USERPROFILE = profile;
testEnv.OPENTV_OPENSKYDIVE_HOME = home;
for (const key of ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'HF_ENDPOINT']) delete testEnv[key];
delete process.env.OPENTV_VOICE_AMR_ENDPOINT;
delete process.env.OPENDESIGN_AMR_API_KEY;

const realFetch = globalThis.fetch;
const requests: Array<{ url: string; authorization?: string | null }> = [];
let upstream: ((url: URL, init?: RequestInit) => Response | undefined) | undefined;
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  requests.push({ url: url.href, authorization: new Headers(init?.headers).get('authorization') });
  const response = upstream?.(url, init);
  if (response) return response;
  throw new TypeError('fetch failed');
}) as typeof fetch;
const mockFetch = globalThis.fetch;
after(() => { globalThis.fetch = realFetch; });

const { resolveVoiceAmrConfig, voiceCompanionRoutes } = await import('../server/voice-companion.ts');
const { deleteLocalModel, listLocalModels, cancelLocalModelDownload, startLocalModelDownload, startLocalVlmServer, stopLocalModelProcesses } =
  await import('../server/local-models.ts');
const { ChildProcessRegistry } = await import('../server/child-processes.ts');
const { resolveOpenSkydiveHome } = await import('../server/openskydive-home.ts');

const isLoopback = (href: string) => ['127.0.0.1', 'localhost', '[::1]'].includes(new URL(href).hostname);

test('OpenSkydive ships no internal endpoint, key file or personal directory', async () => {
  const files = [
    'server/voice-companion.ts', 'server/freefall-engine.ts', 'server/local-models.ts', 'server/openskydive-home.ts',
    'server/scripts/mlx_vlm_server.py', 'web/src/components/voice/VoiceCompanion.tsx',
    'web/src/components/settings/OpenSkydiveSettingsSection.tsx', 'desktop/src/permissionGuide.ts',
  ];
  for (const file of files) {
    const source = await readFile(path.join(root, file), 'utf8');
    for (const banned of [/powerformer\.net/i, /vela-link/i, /deskdive/i, /\.config['/]/]) {
      assert.doesNotMatch(source, banned, `${file} contains ${banned}`);
    }
  }
  assert.equal(resolveOpenSkydiveHome({}, '/home/user'), path.join('/home/user', '.opentv', 'openskydive'));
  assert.equal(resolveOpenSkydiveHome({ OPENTV_OPENSKYDIVE_HOME: ' /data/skydive ' }, '/home/user'),
    path.resolve('/data/skydive'));
});

test('the direct planner endpoint needs both an explicit endpoint and key', () => {
  const endpoint = 'https://planner.example.invalid/v1/chat/completions';
  assert.equal(resolveVoiceAmrConfig({}), null);
  assert.equal(resolveVoiceAmrConfig({ OPENDESIGN_AMR_API_KEY: 'key' }), null);
  assert.equal(resolveVoiceAmrConfig({ OPENTV_VOICE_AMR_ENDPOINT: endpoint }), null);
  assert.equal(resolveVoiceAmrConfig({ OPENTV_VOICE_AMR_ENDPOINT: ' ', OPENDESIGN_AMR_API_KEY: 'key' }), null);
  for (const bad of ['not a url', 'file:///etc/passwd', 'https://user:pass@planner.example.invalid/v1']) {
    assert.equal(resolveVoiceAmrConfig({ OPENTV_VOICE_AMR_ENDPOINT: bad, OPENDESIGN_AMR_API_KEY: 'key' }), null);
  }
  assert.deepEqual(resolveVoiceAmrConfig({ OPENTV_VOICE_AMR_ENDPOINT: ` ${endpoint} `, OPENDESIGN_AMR_API_KEY: ' key ' }),
    { endpoint, apiKey: 'key' });
});

test('without configuration voice routes only touch loopback services', async () => {
  const routes = voiceCompanionRoutes();
  requests.length = 0;
  const status = await (await routes.request('/status?locale=zh-CN')).json() as { amrReady: boolean };
  assert.equal(status.amrReady, false);
  const post = (route: string, body: unknown) => routes.request(route, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const turn = await (await post('/turn', {
    transcript: '帮我把第三个节点的提示词改成一只在雪地里奔跑的柴犬并且重新生成', context: {}, history: [],
  })).json() as { reply: string };
  assert.match(turn.reply, /未配置云端规划服务/);
  const recover = await (await post('/recover', { goal: 'x', errorMessage: 'unexpected failure', context: {} })).json() as {
    canAutoHeal: boolean;
  };
  assert.equal(recover.canAutoHeal, false);
  const plan = await (await post('/vision-plan', { transcript: '点击按钮', jpegBase64: 'AAAA' })).json() as {
    observation?: string;
  };
  assert.match(plan.observation ?? '', /未配置云端规划服务/);
  assert.ok(requests.length > 0);
  for (const { url } of requests) assert.ok(isLoopback(url), url);
});

test('an explicit endpoint override is still honoured', async t => {
  const endpoint = 'https://planner.example.invalid/v1/chat/completions';
  process.env.OPENTV_VOICE_AMR_ENDPOINT = endpoint;
  process.env.OPENDESIGN_AMR_API_KEY = 'fixture-key';
  t.after(() => {
    delete process.env.OPENTV_VOICE_AMR_ENDPOINT;
    delete process.env.OPENDESIGN_AMR_API_KEY;
    upstream = undefined;
  });
  upstream = url => url.href === endpoint ? Response.json({
    choices: [{ message: { content: JSON.stringify({ canAutoHeal: false, reply: '已处理', actions: [] }) } }],
  }) : undefined;
  requests.length = 0;
  const res = await voiceCompanionRoutes().request('/recover', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ goal: 'x', errorMessage: 'unexpected failure', context: {} }),
  });
  assert.equal(((await res.json()) as { reply: string }).reply, '已处理');
  const external = requests.filter(r => !isLoopback(r.url));
  assert.deepEqual(external, [{ url: endpoint, authorization: 'Bearer fixture-key' }]);
});

test('/turn and /recover reuse signed-in OpenDesign account and BYOK providers without AMR env vars', async () => {
  const calls: Array<{ providerId?: string; model?: string; requireExactProvider?: boolean }> = [];
  const fakeProviders = {
    listProviders: async () => [
      { id: 'opendesign-account', kind: 'opendesign-account', enabled: true, hasApiKey: false, name: 'OpenDesign' },
      { id: 'byok-custom', kind: 'openai-compatible', enabled: true, hasApiKey: true, defaultTextModel: 'gpt-4o-mini', name: 'BYOK' },
    ],
    getAccountStatus: async () => ({ signedIn: true }),
    listModels: async () => [
      { id: 'opendesign:deepseek-v4.1-flash', providerId: 'opendesign-account', name: 'DeepSeek V4.1 Flash' },
    ],
    generateText: async (req: { providerId?: string; model?: string; requireExactProvider?: boolean; messages: unknown[] }) => {
      calls.push({ providerId: req.providerId, model: req.model, requireExactProvider: req.requireExactProvider });
      const sys = JSON.stringify(req.messages[0] ?? '');
      if (sys.includes('错误自愈')) {
        return { content: JSON.stringify({ canAutoHeal: true, reply: '已交由 Agent 自愈', actions: [] }) };
      }
      return {
        content: JSON.stringify({
          reply: '好的，正在打开 Chrome',
          actions: [{ type: 'system.open', target: 'Google Chrome', label: '打开 Chrome' }],
        }),
      };
    },
  };
  const routes = voiceCompanionRoutes(fakeProviders as never);
  const turnRes = await routes.request('/turn', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      transcript: '帮我打开我的 chrome 浏览器',
      modelSpec: 'provider:opendesign-account:opendesign:deepseek-v4-flash-vision-exp',
      context: {},
      history: [],
    }),
  });
  const turnBody = (await turnRes.json()) as { source: string; reply: string; actions: Array<{ type: string; target?: string }> };
  assert.equal(turnBody.source, 'llm');
  assert.equal(turnBody.reply, '好的，正在打开 Chrome');
  assert.equal(turnBody.actions[0]?.type, 'system.open');
  assert.deepEqual(calls[0], {
    providerId: 'opendesign-account',
    model: 'opendesign:deepseek-v4-flash-vision-exp',
    requireExactProvider: true,
  });

  const recoverRes = await routes.request('/recover', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ goal: 'open chrome', errorMessage: 'unexpected runtime error', context: {} }),
  });
  const recoverBody = (await recoverRes.json()) as { canAutoHeal: boolean; reply: string };
  assert.equal(recoverBody.canAutoHeal, true);
  assert.equal(recoverBody.reply, '已交由 Agent 自愈');
  assert.deepEqual(calls[1], {
    providerId: 'opendesign-account',
    model: 'opendesign:deepseek-v4.1-flash',
    requireExactProvider: true,
  });
});

function alive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitFor<T>(read: () => Promise<T | undefined>, label: string): Promise<T> {
  for (let i = 0; i < 200; i++) {
    const value = await read();
    if (value !== undefined) return value;
    await delay(25);
  }
  throw new Error('Timed out waiting for ' + label);
}

// A wrapper that leaves a grandchild in its process group, like a Python
// server that forks workers. Records "<wrapper pid> <grandchild pid>".
async function fakePython(file: string, pidFile: string) {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, `#!/bin/sh\nsleep 300 &\necho "$$ $!" > '${pidFile}'\nwait\n`);
  await chmod(file, 0o755);
}

async function readPids(pidFile: string) {
  return waitFor(async () => {
    const text = (await readFile(pidFile, 'utf8').catch(() => '')).trim();
    const pids = text.split(/\s+/).map(Number);
    return pids.length === 2 && pids.every(pid => pid > 1) ? pids : undefined;
  }, pidFile);
}

async function assertReaped(pids: number[]) {
  await waitFor(async () => (pids.some(alive) ? undefined : true), 'process tree exit');
}


test('all six repositories pin commits and SHA-256 for every runtime file', async () => {
  const pins = JSON.parse(await readFile(path.join(root, 'shared/local-models.json'), 'utf8'));
  assert.equal(Object.keys(pins).length, 6);
  for (const model of Object.values(pins) as Array<{ revision: string; files: Array<{ path: string; size: number; sha256: string }> }>) {
    assert.match(model.revision, /^[a-f0-9]{40}$/);
    assert.ok(model.files.length);
    for (const file of model.files) {
      assert.match(file.sha256, /^[a-f0-9]{64}$/);
      assert.ok(file.size > 0 && Number.isSafeInteger(file.size));
      assert.match(file.path, /^(?:[\w-]+\/)*[\w-]+(?:\.[\w-]+)*$/);
      assert.doesNotMatch(file.path, /\.(py|sh|pt|pth)$/);
    }
  }
});

test('cold voice and inventory status never read model contents and explicit verification exposes corrupt files', async t => {
  const { default: amphion } = await import('../server/amphion-live-files.json', { with: { type: 'json' } });
  const { default: pins } = await import('../shared/local-models.json', { with: { type: 'json' } });
  const { AMPHION_LIVE_MODEL_SPEC: spec } = await import('../server/amphion-live.ts');
  const { stopModelVerification } = await import('../server/local-model-weights.ts');
  stopModelVerification();
  const sample = [{ path: 'test.bin', size: 4, sha256: createHash('sha256').update('good').digest('hex') }];
  const local = pins['whisper-base-global'];
  t.mock.property(amphion, 'files', sample);
  t.mock.property(local, 'files', sample);
  const dirs = [spec.localPath, path.join(home, local.folder)];
  for (const dir of dirs) {
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, 'test.bin'), 'evil');
  }
  t.after(async () => {
    stopModelVerification();
    for (const dir of dirs) await rm(dir, { recursive: true, force: true });
  });
  const routes = voiceCompanionRoutes();
  const reader = t.mock.method(fs, 'createReadStream');
  syncBuiltinESMExports();
  try {
    const started = performance.now();
    const [status, inventory] = await Promise.all([routes.request('/status'), routes.request('/local-models')]);
    assert.equal((await status.json() as { amphionLiveCached: boolean }).amphionLiveCached, true);
    const { models } = await inventory.json() as Awaited<ReturnType<typeof listLocalModels>>;
    assert.equal(models.find(m => m.id === 'whisper-base-global')?.installed, true);
    assert.equal(reader.mock.callCount(), 0);
    assert.ok(performance.now() - started < 2000, 'metadata checks must not wait for hashing');
    await delay(1100);
    assert.equal(reader.mock.callCount(), 0, 'no deferred background read');
    const { verifiedModel } = await import('../server/local-model-weights.ts');
    assert.equal(await verifiedModel(spec), false);
    assert.equal(await verifiedModel({ id: 'whisper-base-global', localPath: dirs[1] }), false);
    await waitFor(async () => {
      const { models } = await listLocalModels();
      return [spec.id, 'whisper-base-global'].every(id => models.some(m => m.id === id && !m.installed && m.partial))
        ? true : undefined;
    }, 'repair state');
    const after = await routes.request('/status');
    assert.equal((await after.json() as { amphionLiveCached: boolean }).amphionLiveCached, false);
    assert.equal(reader.mock.callCount(), 2);
  } finally {
    reader.mock.restore();
    syncBuiltinESMExports();
  }
});

test('AmphionLive verifies the complete pinned legacy cache and repairs only corrupt files', async t => {
  const { default: pin } = await import('../server/amphion-live-files.json', { with: { type: 'json' } });
  const { AMPHION_LIVE_MODEL_SPEC: spec, hasCachedAmphionLiveWeights } = await import('../server/amphion-live.ts');
  const { downloadModel, expectedBytes, verifiedModel } = await import('../server/local-model-weights.ts');
  assert.equal(spec.localPath, path.join(profile, '.cache', 'amphionlive-mlx', 'mlx-v4.3-9b'));
  assert.equal(pin.revision, '594bd47df9722fd6fc21a2b69cfcace885d8dbc2');
  assert.equal(new Set(pin.files.map(file => file.path)).size, 59);
  assert.equal(expectedBytes(spec), 10_710_934_883);
  assert.equal((await listLocalModels()).models.find(m => m.id === spec.id)?.expectedMb,
    Math.ceil(expectedBytes(spec) / 1024 ** 2));
  for (const file of pin.files) {
    assert.match(file.sha256, /^[a-f0-9]{64}$/);
    assert.ok(Number.isSafeInteger(file.size) && file.size > 0);
    assert.ok(file.path === '.gitattributes' || /^(?:[\w-]+\/)*[\w-]+(?:\.[\w-]+)*$/.test(file.path));
  }
  const names = ['duplex_heads.safetensors', 'encoder/config.json'];
  for (const name of names) assert.ok(pin.files.some(file => file.path === name));
  const fixture = names.map(name => ({ path: name, size: 4, sha256: createHash('sha256').update('good').digest('hex') }));
  t.mock.property(pin, 'files', fixture);
  await mkdir(path.join(spec.localPath, 'encoder'), { recursive: true });
  t.after(() => rm(spec.localPath, { recursive: true, force: true }));
  await writeFile(path.join(spec.localPath, names[0]), 'good');
  assert.equal(await hasCachedAmphionLiveWeights(), false);
  await writeFile(path.join(spec.localPath, names[1]), 'good');
  assert.equal(await hasCachedAmphionLiveWeights(), true);
  assert.equal(await verifiedModel(spec), true);
  const calls: string[] = [];
  const repair = () => downloadModel(spec, 'https://huggingface.co', new AbortController().signal, async input => {
    calls.push(String(input));
    return new Response('good');
  });
  await repair();
  assert.deepEqual(calls, []);
  await writeFile(path.join(spec.localPath, names[1]), 'evil');
  assert.equal(await hasCachedAmphionLiveWeights(), false);
  assert.equal(await verifiedModel(spec), false);
  await repair();
  assert.deepEqual(calls, [`https://huggingface.co/${pin.repo}/resolve/${pin.revision}/encoder/config.json`]);
  const { modelState, removeModelFiles } = await import('../server/local-model-weights.ts');
  assert.equal(await modelState(spec), 'verified');
  assert.equal(await verifiedModel(spec), true);
  await removeModelFiles(spec);
  assert.equal(await modelState(spec), 'missing');
  for (const name of names) await writeFile(path.join(spec.localPath, name), 'good');
  assert.equal(await modelState(spec), 'downloaded', 'deletion evicts fingerprints');
  await removeModelFiles(spec);
  await repair();
  assert.equal(calls.length, 3);
  assert.equal(await modelState(spec), 'verified');
  assert.equal((await listLocalModels()).models.find(m => m.id === spec.id)?.downloadPercent, 100);
});

test('in-process downloads abort on registry close, pause and explicit shutdown without starting Python', async t => {
  const pidFile = path.join(home, 'download.pids');
  await fakePython(path.join(home, 'mlx-router', '.venv', 'bin', 'python'), pidFile);
  const signals: AbortSignal[] = [];
  const registry = new ChildProcessRegistry();
  t.after(async () => { await registry.close(); await stopLocalModelProcesses(); globalThis.fetch = mockFetch; });
  globalThis.fetch = async (input, init) => {
    if (init?.method === 'HEAD') return new Response(null);
    assert.match(String(input), /\/resolve\/[0-9a-f]{40}\/ggml-base.bin$/);
    const signal = init!.signal!;
    signals.push(signal);
    return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
  };
  for (const [i, stop] of [() => registry.close(), () => cancelLocalModelDownload('whisper-base-global'), stopLocalModelProcesses].entries()) {
    assert.equal((await (i ? new ChildProcessRegistry() : registry).run(() => startLocalModelDownload('whisper-base-global'))).ok, true);
    const signal = await waitFor(async () => signals[i], 'transfer');
    await stop();
    assert.equal(signal.aborted, true);
    await assert.rejects(readFile(pidFile), { code: 'ENOENT' });
  }
});

test('legacy files are rehashed, resumed with Range and promoted only on SHA-256 match', async t => {
  const { default: pins } = await import('../shared/local-models.json', { with: { type: 'json' } });
  const item = pins['whisper-base-global'].files[0];
  const previous = { ...item };
  const file = path.join(home, 'models/whisper-base-global/ggml-base.bin');
  const id = 'whisper-base-global';
  const status = async () => (await listLocalModels()).models.find(m => m.id === id)!;
  t.after(async () => {
    await stopLocalModelProcesses();
    globalThis.fetch = mockFetch;
    Object.assign(item, previous);
    await rm(path.dirname(file), { recursive: true, force: true });
  });
  Object.assign(item, { size: 4, sha256: createHash('sha256').update('good').digest('hex') });
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, 'fake');
  const marker = path.join(path.dirname(file), '.opendive-manifest.json');
  await writeFile(marker, '{"totalBytes":4}');
  const { verifiedModel, modelState } = await import('../server/local-model-weights.ts');
  const model = { id, localPath: path.dirname(file) } as const;
  assert.equal(await modelState(model), 'downloaded');
  assert.equal(await verifiedModel(model), false);
  assert.equal((await status()).installed, false);
  let range: string | null = null;
  globalThis.fetch = async (_input, init) => {
    if (init?.method === 'HEAD') return new Response(null);
    if (isLoopback(String(_input))) return new Response(null, { status: 503 });
    range = new Headers(init?.headers).get('Range');
    return range ? new Response('od', { status: 206, headers: { 'Content-Range': 'bytes 2-3/4' } }) : new Response('evil');
  };
  await startLocalModelDownload(id);
  const error = await waitFor(async () => (await status()).downloadError, 'digest mismatch');
  assert.match(error, /SHA-256/);
  assert.equal(await readFile(file, 'utf8'), 'fake');
  await writeFile(file + '.part', 'go');
  await startLocalModelDownload(id);
  await waitFor(async () => (await status()).installed || undefined, 'verified model');
  assert.equal(range, 'bytes=2-');
  assert.equal(await modelState(model), 'verified');
  assert.equal((await status()).downloadPercent, 100);
  await assert.rejects(readFile(marker), { code: 'ENOENT' });
  assert.equal(await readFile(file, 'utf8'), 'good');
  await writeFile(file, 'evil');
  assert.equal((await status()).installed, false);
});

test('downloads and deletion refuse redirected parents and preserve unrelated runtime files', async t => {
  const { downloadModel } = await import('../server/local-model-weights.ts');
  const outside = path.join(home, 'outside');
  const link = path.join(home, 'turn-detector');
  await mkdir(outside, { recursive: true });
  await writeFile(path.join(outside, 'tokenizer.json'), 'keep');
  await symlink(outside, link, 'junction');
  t.after(() => rm(link, { force: true, recursive: true }));
  await assert.rejects(downloadModel({ id: 'livekit-eou', localPath: link }, 'https://huggingface.co',
    new AbortController().signal), /Unsafe/);
  assert.equal((await deleteLocalModel('livekit-eou')).ok, false);
  assert.equal(await readFile(path.join(outside, 'tokenizer.json'), 'utf8'), 'keep');
  const folder = path.join(home, 'models/whisper-base-global');
  await mkdir(folder, { recursive: true });
  await writeFile(path.join(folder, 'server.py'), 'keep');
  await writeFile(path.join(folder, 'ggml-base.bin.part'), 'partial');
  assert.equal((await deleteLocalModel('whisper-base-global')).ok, true);
  await assert.rejects(readFile(path.join(folder, 'ggml-base.bin.part')), { code: 'ENOENT' });
  assert.equal(await readFile(path.join(folder, 'server.py'), 'utf8'), 'keep');
});

test('MLX downloads and VLM startup require native Apple Silicon and 16 GiB', async t => {
  const release = t.mock.method(os, 'release', () => '24.0');
  const platform = t.mock.method(os, 'platform', () => 'darwin');
  const arch = t.mock.method(os, 'arch', () => 'x64');
  const ram = t.mock.method(os, 'totalmem', () => 32 * 1024 ** 3);
  const models = async () => (await listLocalModels()).models;
  for (const [system, cpu, memory] of [['darwin', 'x64', 32], ['darwin', 'arm64', 8], ['linux', 'arm64', 32]] as const) {
    platform.mock.mockImplementation(() => system);
    arch.mock.mockImplementation(() => cpu);
    ram.mock.mockImplementation(() => memory * 1024 ** 3);
    const list = await models();
    for (const id of ['qwen2.5-vl-7b', 'dexter-0.8b', 'amphionlive-9b']) {
      assert.equal(list.find(m => m.id === id)?.canDownload, false);
      const result = await startLocalModelDownload(id);
      assert.equal(result.ok, false);
      assert.match(result.error!, /Apple Silicon.*16/);
    }
    assert.equal(list.find(m => m.id === 'qwen2.5-vl-7b')?.canStart, false);
    assert.equal(list.find(m => m.id === 'sensevoice')?.canDownload, true);
    assert.match((await startLocalVlmServer()).error!, /Apple Silicon.*16/);
  }
  platform.mock.mockImplementation(() => 'darwin');
  ram.mock.mockImplementation(() => 16 * 1024 ** 3);
  assert.equal((await models()).find(m => m.id === 'qwen2.5-vl-7b')?.canStart, true);
  assert.equal((await models()).find(m => m.id === 'amphionlive-9b')?.canDownload, true);
  release.mock.mockImplementation(() => '23.6');
  assert.equal((await models()).find(m => m.id === 'qwen2.5-vl-7b')?.canDownload, false);
  assert.match((await startLocalVlmServer()).error!, /macOS 15/);
});

test('uv and pip use only locked wheels and external Python processes preserve proxy and CA settings', async () => {
  const { mlxInstallArgs, mlxChildOptions } = await import('../server/local-models.ts');
  for (const uv of [true, false]) {
    const args = mlxInstallArgs(uv);
    assert.ok(args.includes('--require-hashes'));
    assert.ok(args.includes('--only-binary=:all:'));
    assert.equal(args.at(-2), '-r');
    const lock = await readFile(args.at(-1)!, 'utf8');
    assert.match(lock, /^mlx-vlm==/m);
    assert.match(lock, /^pillow==/m);
    const requirements = lock.replaceAll('\\\n', '').split('\n').filter(line => line && !line.startsWith('#'));
    assert.ok(requirements.length > 50);
    for (const req of requirements) assert.match(req, /^[\w-]+==[\d.]+(?:\s+--hash=sha256:[a-f0-9]{64})+$/);
  }
  const proxy = 'http://proxy.example:8000';
  const ca = String.raw`C:\certificates\Company Root.pem`;
  const options = mlxChildOptions({ ELECTRON_RUN_AS_NODE: '1', OPENTV_DESKTOP_APP: '1', HTTPS_PROXY: proxy,
    SSL_CERT_FILE: ca, NODE_USE_SYSTEM_CA: '1' });
  assert.equal(options.windowsHide, true);
  assert.deepEqual(options.env, { HTTPS_PROXY: proxy, SSL_CERT_FILE: ca, NODE_USE_SYSTEM_CA: '1' });
});

test('the built-in local vision server is reaped with its process group', {
  skip: process.platform === 'win32' && 'POSIX process groups', timeout: 30000,
}, async t => {
  t.mock.method(os, 'platform', () => 'darwin');
  t.mock.method(os, 'arch', () => 'arm64');
  t.mock.method(os, 'totalmem', () => 16 * 1024 ** 3);
  const pidFile = path.join(home, 'vlm.pids');
  await fakePython(path.join(home, 'mlx-vlm', '.venv', 'bin', 'python'), pidFile);
  const weights = path.join(home, 'mlx-vlm', 'qwen2.5-vl-7b-4bit');
  await mkdir(weights, { recursive: true });
  const { default: pins } = await import('../shared/local-models.json', { with: { type: 'json' } });
  t.mock.property(pins['qwen2.5-vl-7b'], 'files', [{
    path: 'model.safetensors', size: 4, sha256: createHash('sha256').update('good').digest('hex'),
  }]);
  await writeFile(path.join(weights, 'model.safetensors'), 'good');

  const registry = new ChildProcessRegistry();
  t.after(() => registry.close());
  const started = await registry.run(() => startLocalVlmServer());
  assert.equal(started.ok, true, started.error);
  let pids = await readPids(pidFile);
  const { removeModelFiles } = await import('../server/local-model-weights.ts');
  await assert.rejects(removeModelFiles({ id: 'qwen2.5-vl-7b', localPath: weights }), { code: 'ELOCKED' });
  await registry.close();
  await assertReaped(pids);

  await rm(pidFile, { force: true });
  assert.equal((await startLocalVlmServer()).ok, true);
  pids = await readPids(pidFile);
  await stopLocalModelProcesses();
  await assertReaped(pids);
  assert.equal((await deleteLocalModel('qwen2.5-vl-7b')).ok, true);
});

test('deletion respects a different downloader owning the model lock', async t => {
  const { default: lockfile } = await import('proper-lockfile');
  const dir = path.join(home, 'models/whisper-base-global');
  await mkdir(dir, { recursive: true });
  const file = path.join(dir, 'ggml-base.bin.part');
  await writeFile(file, 'active');
  const release = await lockfile.lock(dir);
  t.after(async () => { await release(); await rm(file, { force: true }); });
  assert.equal((await deleteLocalModel('whisper-base-global')).ok, false);
  assert.equal(await readFile(file, 'utf8'), 'active');
});

test('a malformed model directory does not hide other inventory entries', async t => {
  const dir = path.join(home, 'turn-detector');
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, 'onnx'), 'not a directory');
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { models } = await listLocalModels();
  assert.equal(models.length, 7);
  assert.equal(models.find(model => model.id === 'livekit-eou')?.installed, false);
});

test('fallback Python selection skips incompatible interpreters before creating a venv', async () => {
  const { selectMlxPython } = await import('../server/local-models.ts');
  const seen: string[] = [];
  const python = await selectMlxPython(['old', 'supported'], async (binary, args) => {
    seen.push(binary);
    assert.equal(args[0], '-c');
    assert.match(args[1], /\(3, 11\).*version_info.*\(3, 15\)/);
    return { ok: binary === 'supported', stderr: '' };
  });
  assert.deepEqual(seen, ['old', 'supported']);
  assert.equal(python, 'supported');
});

test('concurrent requests share a single VLM startup until it settles', async t => {
  t.mock.method(os, 'platform', () => 'linux');
  const first = startLocalVlmServer();
  const second = startLocalVlmServer();
  assert.equal(first, second);
  await first;
  assert.notEqual(startLocalVlmServer(), first);
});

test('VLM startup reserves storage before reading weights and releases it on early return', async t => {
  const { reserveH3 } = await import('../server/storage-maintenance.ts');
  t.mock.method(os, 'homedir', () => profile);
  t.mock.method(os, 'platform', () => 'darwin');
  t.mock.method(os, 'arch', () => 'arm64');
  t.mock.method(os, 'release', () => '24.0');
  t.mock.method(os, 'totalmem', () => 16 * 1024 ** 3);
  const release = await reserveH3('clean', profile);
  try {
    assert.match((await startLocalVlmServer()).error!, /busy/);
  } finally {
    await release();
  }
  assert.equal((await startLocalVlmServer()).ok, false);
  await (await reserveH3('clean', profile))();
});

test('a resume cannot replace a transfer while its files are being deleted', async () => {
  const id = 'whisper-base-global';
  const removal = deleteLocalModel(id);
  const retry = await startLocalModelDownload(id);
  assert.equal((await removal).ok, true);
  assert.equal(retry.ok, false);
});

test('a transient I/O error does not poison the verification cache', async t => {
  const { verifiedModel } = await import('../server/local-model-weights.ts');
  const { default: pins } = await import('../shared/local-models.json', { with: { type: 'json' } });
  const model = { id: 'whisper-base-global', localPath: path.join(home, 'retry') } as const;
  t.mock.property(pins[model.id], 'files', [{
    path: 'ggml-base.bin', size: 4, sha256: createHash('sha256').update('good').digest('hex'),
  }]);
  await mkdir(model.localPath, { recursive: true });
  await writeFile(path.join(model.localPath, 'ggml-base.bin'), 'good');
  const failure = t.mock.method(fs, 'createReadStream', () => { throw new Error('transient read failure'); });
  syncBuiltinESMExports();
  try {
    assert.equal(await verifiedModel(model), false);
  } finally {
    failure.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(await verifiedModel(model), true);
});

test('one parent link loop cannot block unrelated inventory entries', {
  skip: process.platform === 'win32' && 'POSIX link loop',
}, async t => {
  const dir = path.join(home, 'turn-detector');
  await symlink(dir, dir);
  t.after(() => rm(dir));
  assert.equal((await listLocalModels()).models.length, 7);
});

test('VLM status and inventory agree when a verified shard has stale partial bytes', async t => {
  const { default: pins } = await import('../shared/local-models.json', { with: { type: 'json' } });
  const { BUILTIN_LOCAL_VLM_DIR, getLocalVlmStatus } = await import('../server/local-models.ts');
  const id = 'qwen2.5-vl-7b';
  t.mock.property(pins[id], 'files', [{
    path: 'model.safetensors', size: 4, sha256: createHash('sha256').update('good').digest('hex'),
  }]);
  await mkdir(BUILTIN_LOCAL_VLM_DIR, { recursive: true });
  const file = path.join(BUILTIN_LOCAL_VLM_DIR, 'model.safetensors');
  await writeFile(file, 'good');
  await writeFile(file + '.part', 'go');
  assert.equal((await getLocalVlmStatus()).installed, true);
  assert.equal((await listLocalModels()).models.find(m => m.id === id)?.installed, true);
});

test('repair progress counts only the replacement and storage counts both copies', async () => {
  const { modelProgress } = await import('../server/local-model-weights.ts');
  const model = { id: 'whisper-base-global', localPath: path.join(home, 'repair') } as const;
  await mkdir(model.localPath);
  const file = path.join(model.localPath, 'ggml-base.bin');
  await writeFile(file, 'corrupt');
  await writeFile(file + '.part', 'go');
  const progress = await modelProgress(model);
  assert.equal(progress.bytes, 2);
  assert.equal(progress.diskBytes, 9);
});

test('a legacy VLM starts verification under the cleanup lease and rejects a corrupt shard before inference', async t => {
  t.mock.method(os, 'platform', () => 'darwin');
  t.mock.method(os, 'arch', () => 'arm64');
  t.mock.method(os, 'totalmem', () => 16 * 1024 ** 3);
  t.mock.method(os, 'release', () => '24.0');
  t.mock.method(os, 'homedir', () => profile);
  const { PassThrough } = await import('node:stream');
  const { reserveH3 } = await import('../server/storage-maintenance.ts');
  const { default: pins } = await import('../shared/local-models.json', { with: { type: 'json' } });
  const { BUILTIN_LOCAL_VLM_DIR, ensureLocalVlmReady } = await import('../server/local-models.ts');
  const { stopModelVerification } = await import('../server/local-model-weights.ts');
  const id = 'qwen2.5-vl-7b';
  stopModelVerification();
  t.mock.property(pins[id], 'files', [{
    path: 'model.safetensors', size: 4, sha256: createHash('sha256').update('good').digest('hex'),
  }]);
  await mkdir(BUILTIN_LOCAL_VLM_DIR, { recursive: true });
  await writeFile(path.join(BUILTIN_LOCAL_VLM_DIR, 'model.safetensors'), 'evil');
  const marker = path.join(BUILTIN_LOCAL_VLM_DIR, '.opendive-manifest.json');
  await writeFile(marker, '{"totalBytes":4}');
  const status = async () => (await listLocalModels()).models.find(m => m.id === id)!;
  assert.equal((await status()).installed, true);
  const shard = new PassThrough();
  const reader = t.mock.method(fs, 'createReadStream', () => shard);
  syncBuiltinESMExports();
  try {
    const start = ensureLocalVlmReady();
    await waitFor(async () => reader.mock.callCount() || undefined, 'pre-launch verification');
    assert.equal((await status()).verifying, true);
    await assert.rejects(reserveH3('clean', profile), /busy/);
    shard.end('evil');
    assert.equal((await start).ok, false);
    const row = await status();
    assert.equal(row.needsRepair, true);
    assert.equal(row.installed, false);
    assert.equal(row.verifying, false);
    await (await reserveH3('clean', profile))();
  } finally {
    shard.end();
    reader.mock.restore();
    syncBuiltinESMExports();
    await stopLocalModelProcesses();
    await rm(marker, { force: true });
  }
});

test('uv requests native CPython and retries a failed locked install even after creating Python', {
  skip: process.platform === 'win32' && 'POSIX uv fixture',
}, async t => {
  t.mock.method(os, 'platform', () => 'darwin');
  t.mock.method(os, 'arch', () => 'arm64');
  t.mock.method(os, 'totalmem', () => 16 * 1024 ** 3);
  t.mock.method(os, 'release', () => '24.0');
  t.mock.method(os, 'homedir', () => profile);
  const { default: pins } = await import('../shared/local-models.json', { with: { type: 'json' } });
  const { BUILTIN_LOCAL_VLM_DIR, getLocalVlmStatus } = await import('../server/local-models.ts');
  t.mock.property(pins['qwen2.5-vl-7b'], 'files', [{
    path: 'model.safetensors', size: 4, sha256: createHash('sha256').update('good').digest('hex'),
  }]);
  await mkdir(BUILTIN_LOCAL_VLM_DIR, { recursive: true });
  await writeFile(path.join(BUILTIN_LOCAL_VLM_DIR, 'model.safetensors'), 'good');
  const marker = path.join(BUILTIN_LOCAL_VLM_DIR, '.opendive-manifest.json');
  await writeFile(marker, '{"totalBytes":4}');
  t.after(() => rm(marker, { force: true }));
  assert.equal((await getLocalVlmStatus()).installed, true);
  const venv = path.join(home, 'mlx-vlm/.venv');
  await rm(venv, { recursive: true, force: true });
  const uv = path.join(profile, '.local/bin/uv');
  const log = path.join(profile, 'uv.log');
  await mkdir(path.dirname(uv), { recursive: true });
  await writeFile(uv, `#!/bin/sh
echo "$*" >> '${log}'
case "$1" in
  venv) mkdir -p "$4/bin"; printf '#!/bin/sh\\n[ "$1" = "-c" ]\\n' > "$4/bin/python"; chmod +x "$4/bin/python" ;;
  pip) echo 'offline fixture' >&2; exit 1 ;;
esac
`, { mode: 0o700 });
  const { default: lockfile } = await import('proper-lockfile');
  const release = await lockfile.lock(BUILTIN_LOCAL_VLM_DIR);
  try {
    assert.match((await startLocalVlmServer()).error!, /busy|locked/i);
    await assert.rejects(readFile(log), { code: 'ENOENT' });
  } finally {
    await release();
  }
  for (let i = 0; i < 2; i++) {
    assert.equal((await startLocalVlmServer()).ok, false);
    assert.equal((await getLocalVlmStatus()).runtimeReady, false);
  }
  const calls = await readFile(log, 'utf8');
  assert.match(calls, /venv --python cpython->=3.11,<3.15-macos-aarch64-none /);
  assert.equal(calls.match(/^pip install .*--require-hashes/gm)?.length, 2);
  await writeFile(path.join(venv, 'bin/python'), '#!/bin/sh\nexit 1\n');
  assert.match((await startLocalVlmServer()).error!, /move .*mlx-vlm.*\.venv.*retry/i);
});

test('shutdown cancels a reserved VLM start before a process can launch', {
  skip: process.platform === 'win32' && 'POSIX fake server',
}, async t => {
  t.mock.method(os, 'platform', () => 'darwin');
  t.mock.method(os, 'arch', () => 'arm64');
  t.mock.method(os, 'totalmem', () => 16 * 1024 ** 3);
  t.mock.method(os, 'release', () => '24.0');
  const { default: pins } = await import('../shared/local-models.json', { with: { type: 'json' } });
  const { BUILTIN_LOCAL_VLM_DIR } = await import('../server/local-models.ts');
  t.mock.property(pins['qwen2.5-vl-7b'], 'files', [{
    path: 'model.safetensors', size: 4, sha256: createHash('sha256').update('good').digest('hex'),
  }]);
  await mkdir(BUILTIN_LOCAL_VLM_DIR, { recursive: true });
  await writeFile(path.join(BUILTIN_LOCAL_VLM_DIR, 'model.safetensors'), 'good');
  await rm(path.join(home, 'mlx-vlm/.install-pending'), { recursive: true, force: true });
  const python = path.join(home, 'mlx-vlm/.venv/bin/python');
  const launched = path.join(home, 'launched');
  await mkdir(path.dirname(python), { recursive: true });
  await writeFile(python, `#!/bin/sh\necho launched > '${launched}'\n`, { mode: 0o700 });
  const pending = startLocalVlmServer();
  await stopLocalModelProcesses();
  assert.equal((await pending).ok, false);
  await assert.rejects(readFile(launched), { code: 'ENOENT' });
});

test('the managed OpenSkydive root cannot redirect model deletion or downloads', async t => {
  const { downloadModel, removeModelFiles } = await import('../server/local-model-weights.ts');
  const user = path.join(profile, 'junction');
  const managed = path.join(user, '.opentv/openskydive');
  const external = path.join(profile, 'external');
  t.mock.method(os, 'homedir', () => user);
  t.mock.property(process, 'env', { ...testEnv, OPENTV_OPENSKYDIVE_HOME: '' });
  const subdir = 'models/whisper-base-global';
  await mkdir(path.dirname(managed), { recursive: true });
  await mkdir(path.join(external, subdir), { recursive: true });
  await symlink(external, managed, 'junction');
  const file = path.join(external, subdir, 'ggml-base.bin');
  await writeFile(file, 'keep');
  const model = { id: 'whisper-base-global', localPath: path.join(managed, subdir) } as const;
  await assert.rejects(removeModelFiles(model), /Unsafe/);
  await assert.rejects(downloadModel(model, 'https://huggingface.co', new AbortController().signal), /Unsafe/);
  assert.equal(await readFile(file, 'utf8'), 'keep');
});

test('standalone model transfers honor HTTPS_PROXY without changing other HTTP clients', async t => {
  const proxy = createServer();
  const tunnels: string[] = [];
  proxy.on('connect', (req, socket) => {
    tunnels.push(req.url!);
    socket.end('HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n');
  });
  await new Promise<void>(resolve => proxy.listen(0, '127.0.0.1', resolve));
  const port = (proxy.address() as { port: number }).port;
  const mirror = 'https://127.0.0.1:18437';
  t.mock.property(process, 'env', { ...testEnv, HF_ENDPOINT: mirror, HTTPS_PROXY: 'http://127.0.0.1:' + port,
    https_proxy: 'http://127.0.0.1:' + port, NO_PROXY: '', no_proxy: '', NODE_USE_ENV_PROXY: '' });
  globalThis.fetch = (input, init) => String(input).startsWith(mirror + '/') ? realFetch(input, init) : mockFetch(input, init);
  t.after(async () => {
    await stopLocalModelProcesses();
    globalThis.fetch = mockFetch;
    proxy.close();
  });
  const id = 'whisper-base-global';
  assert.equal((await startLocalModelDownload(id)).ok, true);
  await waitFor(async () => (await listLocalModels()).models.find(m => m.id === id)?.downloadError, 'proxy rejection');
  assert.deepEqual(tunnels, ['127.0.0.1:18437']);
});

test('a legacy venv is unavailable for automatic vision selection on a low-memory Mac', async t => {
  const { getLocalVlmStatus } = await import('../server/local-models.ts');
  const python = path.join(home, 'mlx-vlm/.venv/bin/python');
  await mkdir(path.dirname(python), { recursive: true });
  await writeFile(python, 'legacy');
  await rm(path.join(home, 'mlx-vlm/.install-pending'), { recursive: true, force: true });
  t.mock.method(os, 'platform', () => 'darwin');
  t.mock.method(os, 'arch', () => 'arm64');
  const ram = t.mock.method(os, 'totalmem', () => 8 * 1024 ** 3);
  assert.equal((await getLocalVlmStatus()).runtimeReady, false);
  ram.mock.mockImplementation(() => 16 * 1024 ** 3);
  assert.equal((await getLocalVlmStatus()).runtimeReady, true);
});

test('shutdown cancels a cold shared hash read and a new session can verify again', async t => {
  const { PassThrough } = await import('node:stream');
  const { verifiedModel } = await import('../server/local-model-weights.ts');
  const { default: pins } = await import('../shared/local-models.json', { with: { type: 'json' } });
  const model = { id: 'whisper-base-global', localPath: path.join(home, 'cold') } as const;
  t.mock.property(pins[model.id], 'files', [{
    path: 'ggml-base.bin', size: 4, sha256: createHash('sha256').update('good').digest('hex'),
  }]);
  await mkdir(model.localPath, { recursive: true });
  await writeFile(path.join(model.localPath, 'ggml-base.bin'), 'good');
  const streams: InstanceType<typeof PassThrough>[] = [];
  const reader = t.mock.method(fs, 'createReadStream', (_path: string, options: { signal: AbortSignal }) => {
    const stream = new PassThrough({ signal: options.signal });
    streams.push(stream);
    return stream;
  });
  syncBuiltinESMExports();
  const checks = Promise.all([verifiedModel(model), verifiedModel(model)]);
  try {
    const stream = await waitFor(async () => streams[0], 'cold verification');
    await stopLocalModelProcesses();
    assert.equal(stream.destroyed, true);
    assert.deepEqual(await checks, [false, false]);
    assert.equal(streams.length, 1);
  } finally {
    reader.mock.restore();
    syncBuiltinESMExports();
    for (const stream of streams) stream.end();
  }
  assert.equal(await verifiedModel(model), true);
});

test('shutdown cancels mirror probes and waits for their cleanup before returning', async t => {
  const id = 'whisper-base-global';
  const probes: AbortSignal[] = [];
  let cleaned = 0;
  globalThis.fetch = async (_url, init) => {
    if (init?.method !== 'HEAD') throw new Error('unexpected download');
    const signal = init.signal!;
    probes.push(signal);
    await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
    await delay(10);
    cleaned++;
    throw signal.reason;
  };
  const start = startLocalModelDownload(id);
  t.after(async () => {
    globalThis.fetch = mockFetch;
    await start;
  });
  await waitFor(async () => probes.length === 2 ? true : undefined, 'mirror probes');
  await stopLocalModelProcesses();
  assert.ok(probes.every(signal => signal.aborted));
  assert.equal(cleaned, 2);
});

test('a timed out Python probe returns only after its process exits', {
  skip: process.platform === 'win32' && 'POSIX probe', timeout: 15000,
}, async () => {
  const { selectMlxPython } = await import('../server/local-models.ts');
  const command = path.join(profile, 'slow probe');
  const pid = path.join(profile, 'slow.pid');
  await writeFile(command, `#!/bin/sh
trap '' TERM
echo $$ > '${pid}'
exec sleep 30
`, { mode: 0o700 });
  assert.equal(await selectMlxPython([command]), null);
  assert.equal(alive(Number(await readFile(pid, 'utf8'))), false);
});

test('cancellation during VLM status checks cannot trigger automatic startup', async t => {
  const { default: pins } = await import('../shared/local-models.json', { with: { type: 'json' } });
  const { BUILTIN_LOCAL_VLM_DIR, ensureLocalVlmReady } = await import('../server/local-models.ts');
  t.mock.property(pins['qwen2.5-vl-7b'], 'files', [{
    path: 'model.safetensors', size: 4, sha256: createHash('sha256').update('good').digest('hex'),
  }]);
  await mkdir(BUILTIN_LOCAL_VLM_DIR, { recursive: true });
  await writeFile(path.join(BUILTIN_LOCAL_VLM_DIR, 'model.safetensors'), 'good');
  const controller = new AbortController();
  const platform = t.mock.method(os, 'platform', () => 'linux');
  // Private vision status has no fetch before a child owns a session.
  queueMicrotask(() => controller.abort());
  assert.equal((await ensureLocalVlmReady(1000, controller.signal)).ok, false);
  assert.equal(platform.mock.callCount(), 1, 'only the runtime readiness check should inspect hardware');
});

test('an interrupted uv environment recovers offline when user uv becomes unavailable and never removes it', {
  skip: process.platform === 'win32' && 'POSIX uv fixture',
}, async t => {
  t.mock.method(os, 'platform', () => 'darwin');
  t.mock.method(os, 'arch', () => 'arm64');
  t.mock.method(os, 'release', () => '24.0');
  t.mock.method(os, 'totalmem', () => 16 * 1024 ** 3);
  const user = path.join(profile, 'user tools');
  t.mock.method(os, 'homedir', () => user);
  const { default: pins } = await import('../shared/local-models.json', { with: { type: 'json' } });
  const { BUILTIN_LOCAL_VLM_DIR, getLocalVlmStatus } = await import('../server/local-models.ts');
  t.mock.property(pins['qwen2.5-vl-7b'], 'files', [{
    path: 'model.safetensors', size: 4, sha256: createHash('sha256').update('good').digest('hex'),
  }]);
  await mkdir(BUILTIN_LOCAL_VLM_DIR, { recursive: true });
  await writeFile(path.join(BUILTIN_LOCAL_VLM_DIR, 'model.safetensors'), 'good');
  const venv = path.join(home, 'mlx-vlm/.venv');
  await rm(venv, { recursive: true, force: true });
  const bin = path.join(user, '.local/bin');
  await mkdir(bin, { recursive: true });
  const uv = path.join(bin, 'uv');
  const unavailable = path.join(user, 'unavailable');
  const log = path.join(user, 'retry.log');
  const userUv = `#!/bin/sh
[ ! -e '${unavailable}' ] || exit 1
case "$1" in
  venv) /bin/mkdir -p "$4/bin"; /bin/cp '${bin}/python3' "$4/bin/python" ;;
  pip) echo interrupted >&2; exit 1 ;;
esac
`;
  await writeFile(uv, userUv, { mode: 0o700 });
  await writeFile(path.join(bin, 'python3'), `#!/bin/sh
echo "$*" >> '${log}'
case "$*" in
  "-c "*) exit 0 ;;
  *ensurepip*) echo ready > '${user}/pip'; exit 0 ;;
  *"pip install"*) [ -e '${user}/pip' ] || exit 1; echo locked-retry >&2; exit 1 ;;
  *) exit 1 ;;
esac
`, { mode: 0o700 });
  t.mock.property(process, 'env', { ...testEnv, PATH: bin });
  const exists = fs.existsSync;
  const mock = t.mock.method(fs, 'existsSync', (file: fs.PathLike) => !['/opt/homebrew/bin/uv', '/usr/local/bin/uv'].includes(String(file)) && exists(file));
  syncBuiltinESMExports();
  t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
  assert.match((await startLocalVlmServer()).error!, /interrupted/);
  assert.equal(await readFile(uv, 'utf8'), userUv);
  await writeFile(unavailable, '');
  assert.match((await startLocalVlmServer()).error!, /locked-retry/);
  const calls = await readFile(log, 'utf8');
  assert.match(calls, /ensurepip/);
  assert.match(calls, /pip install .*--require-hashes.*requirements.lock/);
  assert.equal(await readFile(uv, 'utf8'), userUv);
  assert.equal((await getLocalVlmStatus()).runtimeReady, false);
});

test('unreadable artifacts preserve independent final, partial and later file sizes and flag unknown usage', async t => {
  const { default: pins } = await import('../shared/local-models.json', { with: { type: 'json' } });
  const { modelProgress } = await import('../server/local-model-weights.ts');
  const id = 'streaming-asr';
  const folder = path.join(home, pins[id].folder);
  const model = { id, localPath: folder } as const;
  await mkdir(folder, { recursive: true });
  const first = path.join(folder, 'bpe.model');
  const second = path.join(folder, 'bpe.vocab');
  // A directory in place of a regular file is never counted or followed.
  await mkdir(first);
  t.after(() => rm(folder, { recursive: true, force: true }));
  const unavailable = (await listLocalModels()).models.find(m => m.id === id)!;
  assert.equal(unavailable.storageIncomplete, true);
  assert.equal(unavailable.installedMb, null);
  await writeFile(first + '.part', Buffer.alloc(1024 ** 2));
  await writeFile(second, Buffer.alloc(2 * 1024 ** 2));
  await mkdir(second + '.part');
  const progress = await modelProgress(model);
  assert.equal(progress.diskBytes, 3 * 1024 ** 2);
  assert.equal(progress.bytes, progress.diskBytes);
  const result = await listLocalModels();
  const row = result.models.find(m => m.id === id)!;
  assert.equal(row.storageIncomplete, true);
  assert.equal(row.installedMb, 3);
  assert.equal(row.partial, true);
  assert.equal(row.installed, false);
  assert.ok(result.totalInstalledMb && result.totalInstalledMb >= 3);
  assert.equal(result.storageIncomplete, true);
});

const posix = { skip: process.platform === 'win32' && 'POSIX process groups' };
async function prepareVisionWeights(t: import('node:test').TestContext, size: number) {
  await stopLocalModelProcesses();
  t.mock.method(os, 'platform', () => 'darwin');
  t.mock.method(os, 'arch', () => 'arm64');
  t.mock.method(os, 'totalmem', () => 16 * 1024 ** 3);
  t.mock.method(os, 'release', () => '24.0');
  const { default: pins } = await import('../shared/local-models.json', { with: { type: 'json' } });
  t.mock.property(pins['qwen2.5-vl-7b'], 'files', [{
    path: 'model.safetensors', size, sha256: createHash('sha256').update(Buffer.alloc(size)).digest('hex'),
  }]);
  await rm(path.join(home, 'mlx-vlm/.install-pending'), { recursive: true, force: true });
}

test('concurrent MLX starts share a single listener after first-use provisioning', posix, async t => {
  const dir = path.join(home, 'mlx-vlm');
  const python = path.join(dir, '.venv', 'bin', 'python');
  const uv = path.join(home, '.local', 'bin', 'uv');
  const weights = path.join(dir, 'qwen2.5-vl-7b-4bit');
  const launches = path.join(home, 'launches');
  await rm(python, { force: true });
  await mkdir(path.dirname(uv), { recursive: true });
  await mkdir(weights, { recursive: true });
  const size = 21 * 1024 * 1024;
  await prepareVisionWeights(t, size);
  await writeFile(path.join(weights, '.opendive-manifest.json'), JSON.stringify({ totalBytes: size }));
  await writeFile(path.join(weights, 'model.safetensors'), '');
  await truncate(path.join(weights, 'model.safetensors'), size);
  await writeFile(uv, `#!/bin/sh
if [ "$1" = venv ]; then
  sleep 0.25
  mkdir -p "$4/bin"
  cat > "$4/bin/python" <<'SCRIPT'
#!/bin/sh
[ "$1" = "-c" ] && exit 0
echo started >> '${launches}'
sleep 0.2
SCRIPT
  chmod +x "$4/bin/python"
fi
`, { mode: 0o700 });
  t.mock.method(os, 'homedir', () => home);
  t.mock.property(process, 'platform', 'darwin');
  const starts = await Promise.all([startLocalVlmServer(), startLocalVlmServer()]);
  assert.deepEqual(starts[0], starts[1]);
  assert.equal(await readFile(launches, 'utf8'), 'started\n');
});

test('built-in vision health and screenshot requests bypass the ambient fetch proxy', posix, async t => {
  const dir = path.join(home, 'mlx-vlm');
  const weights = path.join(dir, 'qwen2.5-vl-7b-4bit');
  const python = path.join(dir, '.venv', 'bin', 'python');
  await mkdir(path.dirname(python), { recursive: true });
  await mkdir(weights, { recursive: true });
  const size = 21 * 1024 * 1024;
  await prepareVisionWeights(t, size);
  await writeFile(path.join(weights, '.opendive-manifest.json'), JSON.stringify({ totalBytes: size }));
  await writeFile(path.join(weights, 'model.safetensors'), '');
  await truncate(path.join(weights, 'model.safetensors'), size);
  const paths: string[] = [];
  const fixture = 'x'.repeat(43);
  const listener = createServer((req, res) => {
    if (req.headers.authorization === 'Bearer ' + fixture) paths.push(req.url ?? '');
    req.resume();
    res.end(req.method === 'POST' ? 'data: [DONE]\n\n' : '{}');
  });
  listener.listen(0, '127.0.0.1');
  t.after(async () => { await stopLocalModelProcesses(); listener.close(); });
  await once(listener, 'listening');
  const address = listener.address();
  assert.ok(address && typeof address === 'object');
  await writeFile(python, `#!/bin/sh
printf '%s' '${address.port} ${fixture}' >&3
exec 3>&-
sleep 20
`, { mode: 0o700 });
  t.mock.property(process, 'platform', 'darwin');
  const before = requests.length;
  const started = await startLocalVlmServer();
  assert.equal(started.running, true, started.error);
  const result = await voiceCompanionRoutes().request('/freefall-stream', {
    method: 'POST', body: JSON.stringify({
      transcript: 'fixture', jpegBase64: 'fixture', round: 2, modelSpec: 'builtin-local:qwen2.5-vl-7b',
    }),
  });
  await result.text();
  assert.equal(requests.length, before);
  assert.ok(paths.includes('/v1/models') && paths.includes('/v1/chat/completions'));
});

test('an unconfigured speech start never probes a local listener or sends synthetic audio', async () => {
  const before = requests.length;
  const result = await voiceCompanionRoutes().request('/status?speech=1', { method: 'POST' });
  assert.equal(result.status, 200);
  assert.deepEqual(await result.json(), { streamingAsrReady: false, sensevoiceReady: false, whisperReady: false });
  assert.equal(requests.length, before);
});

function configureSpeech(t: import('node:test').TestContext) {
  for (const [key, path] of Object.entries({
    OPENTV_VOICE_WHISPER_URL: '8080/v1/audio/transcriptions',
    OPENTV_VOICE_SENSEVOICE_URL: '8081/transcribe',
    OPENTV_VOICE_STREAMING_ASR_URL: '8082',
  })) {
    const old = testEnv[key];
    testEnv[key] = 'http://127.0.0.1:' + path;
    t.after(() => { if (old === undefined) delete testEnv[key]; else testEnv[key] = old; });
  }
}

test('voice status recognizes upgrade-only ASR and transcription routes without a root page', async t => {
  configureSpeech(t);
  t.after(() => { upstream = undefined; });
  upstream = url => {
    if (url.port === '8082') return new Response(null, { status: 426 });
    if (url.port !== '8080' && url.port !== '8081') return undefined;
    if (url.port === '8080' && url.pathname === '/v1/audio/transcriptions') {
      return new Response(null, { status: 405, headers: { Allow: 'POST' } });
    }
    return new Response(null, { status: 404 });
  };
  const status = await (await voiceCompanionRoutes().request('/status')).json() as {
    streamingAsrReady: boolean; whisperReady: boolean; sensevoiceReady: boolean;
  };
  assert.deepEqual([status.streamingAsrReady, status.whisperReady, status.sensevoiceReady], [true, true, false]);
});

test('a Whisper 503 reaches local voice clients as unavailability', async t => {
  configureSpeech(t);
  t.after(() => { upstream = undefined; });
  upstream = url => url.port === '8080' ? new Response(null, { status: 503 }) : undefined;
  const response = await voiceCompanionRoutes().request('/transcribe', {
    method: 'POST', headers: { 'Content-Type': 'audio/wav' }, body: new Uint8Array(128),
  });
  assert.equal(response.status, 503);
});

test('an unrelated landing page does not provide local speech recognition', async t => {
  configureSpeech(t);
  t.after(() => { upstream = undefined; });
  upstream = url => url.port === '8080' && url.pathname === '/'
    ? new Response('Welcome') : new Response(null, { status: 404 });
  const status = await (await voiceCompanionRoutes().request('/status')).json() as { localSttName: string };
  assert.equal(status.localSttName, 'none');
});

test('an explicit start detects POST-only speech using only synthetic silence and skips probing on drawer refresh', async t => {
  configureSpeech(t);
  t.after(() => { upstream = undefined; });
  const posts: [string, FormDataEntryValue][][] = [];
  upstream = (url, init) => {
    if (url.port !== '8080' || url.pathname !== '/v1/audio/transcriptions') return undefined;
    if (init?.method !== 'POST') return new Response(null, { status: 404 });
    assert.ok(init.body instanceof FormData);
    posts.push([...init.body.entries()]);
    return init.body.has('file') ? Response.json({ text: 'hello' }) : Response.json({ error: 'missing file' }, { status: 422 });
  };
  const routes = voiceCompanionRoutes();
  await routes.request('/status');
  assert.deepEqual([...posts], []);
  const check = await routes.request('/status', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  assert.equal(check.status, 200);
  assert.equal((await check.json() as { whisperReady: boolean }).whisperReady, true);
  assert.equal(posts.length, 1);
  assert.deepEqual(posts[0].map(([key]) => key), ['model', 'file']);
  assert.equal(posts[0][0][1], 'whisper-1');
  const audio = posts[0][1][1];
  assert.ok(audio instanceof File);
  assert.equal(audio.type, 'audio/wav');
  const wav = Buffer.from(await audio.arrayBuffer());
  assert.equal(wav.toString('ascii', 0, 4), 'RIFF');
  assert.ok(wav.length > 44 && wav.subarray(44).every(sample => sample === 0));
  const result = await routes.request('/transcribe', {
    method: 'POST', headers: { 'Content-Type': 'audio/wav' }, body: new Uint8Array(128),
  });
  assert.equal((await result.json() as { text: string }).text, 'hello');
});

test('a catch-all HTML shell is not an ASR endpoint', async t => {
  configureSpeech(t);
  t.after(() => { upstream = undefined; });
  upstream = () => new Response('<html>Other app</html>', { headers: { 'Content-Type': 'text/html' } });
  const routes = voiceCompanionRoutes();
  for (const method of ['GET', 'POST']) {
    const status = await (await routes.request('/status', { method })).json() as { whisperReady: boolean; sensevoiceReady: boolean };
    assert.deepEqual([status.whisperReady, status.sensevoiceReady], [false, false]);
  }
});

test('a catch-all JSON response does not authorize microphone capture on explicit start', async t => {
  configureSpeech(t);
  t.after(() => { upstream = undefined; });
  upstream = () => Response.json({});
  const response = await voiceCompanionRoutes().request('/status', { method: 'POST' });
  const status = await response.json() as { whisperReady: boolean; sensevoiceReady: boolean };
  assert.deepEqual([status.whisperReady, status.sensevoiceReady], [false, false]);
});

test('explicit speech checks use POST availability even behind a 405 or HTML landing page', async t => {
  configureSpeech(t);
  t.after(() => { upstream = undefined; });
  upstream = (url, init) => {
    if (url.port === '8081') return init?.method === 'POST'
      ? new Response(null, { status: 503 }) : new Response(null, { status: 405, headers: { Allow: 'POST' } });
    if (url.port === '8080') return init?.method === 'POST'
      ? Response.json({ text: '' })
      : new Response('<html>Welcome</html>', { headers: { 'Content-Type': 'text/html' } });
    return undefined;
  };
  const response = await voiceCompanionRoutes().request('/status', { method: 'POST' });
  const status = await response.json() as { whisperReady: boolean; sensevoiceReady: boolean };
  assert.deepEqual([status.sensevoiceReady, status.whisperReady], [false, true]);
});

test('neither generic nor missing audio validation errors establish that weights are loaded', async t => {
  configureSpeech(t);
  t.after(() => { upstream = undefined; });
  const routes = voiceCompanionRoutes();
  for (const code of [400, 415, 422]) {
    upstream = url => url.port === '8081'
      ? Response.json({ detail: [{ type: 'missing', loc: ['body', 'audio'] }] }, { status: 422 })
      : Response.json({ error: 'bad request' }, { status: code });
    const status = await (await routes.request('/status', { method: 'POST' })).json() as {
      sensevoiceReady: boolean; whisperReady: boolean;
    };
    assert.deepEqual([status.sensevoiceReady, status.whisperReady], [false, false]);
  }
});

test('plain text missing-file responses cannot authorize capture', async t => {
  configureSpeech(t);
  t.after(() => { upstream = undefined; });
  upstream = (url, init) => {
    if (url.port === '8081' && new Headers(init?.headers).get('content-type') === 'audio/wav') {
      return new Response('Missing audio', { status: 400 });
    }
    if (url.port === '8080' && init?.body instanceof FormData && init.body.get('model') === 'whisper-1') {
      return new Response('file is required', { status: 422 });
    }
    return new Response('Unsupported Media Type', { status: 415 });
  };
  const status = await (await voiceCompanionRoutes().request('/status', { method: 'POST' })).json() as {
    sensevoiceReady: boolean; whisperReady: boolean;
  };
  assert.deepEqual([status.sensevoiceReady, status.whisperReady], [false, false]);
});

test('missing model files never count as missing request audio', async t => {
  configureSpeech(t);
  t.after(() => { upstream = undefined; });
  upstream = url => Response.json({ error: url.port === '8080' ? 'model file not found' : 'missing model file' }, { status: 400 });
  const status = await (await voiceCompanionRoutes().request('/status', { method: 'POST' })).json() as {
    sensevoiceReady: boolean; whisperReady: boolean;
  };
  assert.deepEqual([status.sensevoiceReady, status.whisperReady], [false, false]);
});

test('SenseVoice checks send a valid silent WAV even if the server rejects empty input', async t => {
  configureSpeech(t);
  t.after(() => { upstream = undefined; });
  upstream = (url, init) => {
    if (url.port !== '8081') return undefined;
    const data = init?.body;
    if (!(data instanceof Uint8Array) || data.length <= 44) return new Response('Invalid WAV', { status: 400 });
    const wav = Buffer.from(data);
    assert.equal(wav.toString('ascii', 0, 4), 'RIFF');
    assert.equal(wav.toString('ascii', 8, 12), 'WAVE');
    assert.equal(wav.readUInt32LE(24), 16000);
    assert.equal(wav.readUInt32LE(40), wav.length - 44);
    assert.ok(wav.subarray(44).every(sample => sample === 0));
    return Response.json({ text: '' });
  };
  const status = await (await voiceCompanionRoutes().request('/status', { method: 'POST' })).json() as { sensevoiceReady: boolean };
  assert.equal(status.sensevoiceReady, true);
});

test('SenseVoice readiness accepts services that require at least 500 ms of audio', async () => {
  const { probeVoiceService } = await import('../server/voice-readiness.ts');
  const result = await probeVoiceService('http://127.0.0.1:8081/transcribe', 'sensevoice', async (_url, init) => {
    assert.equal(init?.method, 'POST');
    assert.equal(new Headers(init?.headers).get('content-type'), 'audio/wav');
    assert.ok(init?.body instanceof Uint8Array);
    const durationMs = (init.body.byteLength - 44) / (2 * 16_000) * 1000;
    if (durationMs < 500) return Response.json({ error: 'minimum 500 ms' }, { status: 422 });
    return Response.json({ text: '' });
  });
  assert.equal(result, true);
});

test('Whisper can validate required inputs before discovering absent model weights', async t => {
  configureSpeech(t);
  t.after(() => { upstream = undefined; });
  upstream = (url, init) => {
    if (url.port !== '8080') return undefined;
    return init?.body instanceof FormData && init.body.has('file')
      ? Response.json({ error: 'No model loaded' }, { status: 503 })
      : Response.json({ detail: [{ type: 'missing', loc: ['body', 'file'] }] }, { status: 422 });
  };
  const response = await voiceCompanionRoutes().request('/status', { method: 'POST' });
  assert.equal((await response.json() as { whisperReady: boolean }).whisperReady, false);
});

test('startup allows a valid cold inference longer than the health check budget', async () => {
  const { probeVoiceService } = await import('../server/voice-readiness.ts');
  const slow: typeof fetch = async (_input, init) => {
    await delay(950, undefined, { signal: init?.signal ?? undefined });
    return Response.json({ text: '' });
  };
  const results = await Promise.all(['sensevoice', 'whisper'].map(kind =>
    probeVoiceService('http://localhost', kind as 'sensevoice' | 'whisper', slow)));
  assert.deepEqual(results, [true, true]);
});

test('an ASR service can redirect a POST to its trailing-slash route without losing the WAV', async t => {
  const { createServer } = await import('node:http');
  const { probeVoiceService } = await import('../server/voice-readiness.ts');
  const calls: string[] = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    calls.push(`${req.method} ${req.url} ${Buffer.concat(chunks).toString('ascii', 0, 4)}`);
    if (req.url === '/asr') res.writeHead(307, { location: '/asr/' }).end();
    else res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ text: '' }));
  });
  server.listen(0, '127.0.0.1');
  t.after(() => { server.close(); });
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const url = `http://127.0.0.1:${address.port}/asr`;
  assert.equal(await probeVoiceService(url, 'sensevoice', realFetch), true);
  assert.deepEqual(calls, ['POST /asr RIFF', 'POST /asr/ RIFF']);
});

test('speech redirects cannot move an audio upload to an unconfigured endpoint', async () => {
  const { postSpeech } = await import('../server/voice-readiness.ts');
  for (const location of ['http://127.0.0.1:9998/asr/', '/other/', '/asr/?new', 'http://example.com/asr/']) {
    const calls: string[] = [];
    const reply = await postSpeech('http://127.0.0.1:9999/asr', { method: 'POST', body: 'fixture' }, async (url, init) => {
      calls.push(String(url));
      assert.equal(init?.redirect, 'manual');
      return new Response(null, { status: 307, headers: { location } });
    });
    assert.equal(reply.ok, false);
    assert.deepEqual(calls, ['http://127.0.0.1:9999/asr']);
  }
});
