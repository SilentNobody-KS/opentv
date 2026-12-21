import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { cancelPendingLogin, clearOpenDesignCaches, isLoginPending, startLogin } from '../server/providers/opendesign.ts';
import { enable, preview } from '../server/agent-models/engine/index.ts';
import { defaultAgentId, selectCliModels, selectableAgents } from '../shared/agent-selection.ts';
import { standaloneApiPrefix } from '../shared/api-prefix.ts';
import { ApiError, JobCancelledError, pollJob } from '../web/src/api/job-poll.ts';
import { pollBrowserLogin } from '../web/src/store/login-poll.ts';
import { clearAgentDiscoveryCache, discoverLocalAgents } from '../server/agents/discovery.ts';
import { createServer as createHttpServer } from 'node:http';
import { callOpenTvMcpTool, createDefaultMcpDeps } from '../server/mcp/tools.ts';
import {
  createWorkflowProviderAdapter,
  MissingProviderCredentialsError,
  ModelUnavailableError,
  NoAccountModelError,
  ProviderService,
} from '../server/providers/store.ts';
import { extractProjectEntities } from '../server/projects/entities.ts';
import { WorkflowExecutor } from '../server/workflows/executor.ts';
import { interactiveTools, requiredFields, type InputSchema } from './interactive-mcp.test.ts';
import { mockVela } from './fixtures/mock-vela.ts';
import { makeValidPng } from './fixtures/media.ts';
import { BRAND, CURRENT_MAC_HELPER, LEGACY_MAC_HELPERS, DISPLAY_NAMES } from '../shared/brand.ts';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { promisify } from 'node:util';
import { DEFAULT_SIDECAR_PORT, resolvePreferredPort } from '../desktop/src/sidecar.ts';
import { AgentRuntime, buildLocalCliInvocation, NATIVE_AGENT_TOOLS, stageAgySessionMcpPlugin } from '../server/agents/runtime.ts';
import { downloadUrl } from '../server/workflows/http-jobs.ts';
import { eventBus } from '../server/events.ts';
import { ffmpegMedia, type StitchOptions } from '../server/media/ffmpeg.ts';
import type { WorkflowJob } from '../shared/types.ts';
import { createServer } from './fixtures/server.ts';
import { healthVersion } from '../server/diagnostics.ts';
import { buildCursorMcpDeeplink, buildVsCodeMcpDeeplink, isAllowedExternalUrl, isAllowedWebExternalUrl } from '../shared/external-urls.ts';
import { getClientConfigs, handleMcpHttp } from '../server/mcp/http.ts';
import { checkHttpMcpEndpoint, checkStdioMcpTransport, redactSecrets } from '../server/mcp/doctor.ts';
import {
  bootstrapDetectedMcpHosts,
  detectInstalledMcpHosts,
  inspectMcpHostStatuses,
  isMacAppTranslocated,
  isOwnedEntry,
  removeCodexTomlSection,
  resolveExternalNodeRuntime,
  setupMcpHost,
  shouldAutoConnectMcpOnStartup,
  syncInstalledMcpHosts,
  uninstallMcpHost,
  upsertCodexTomlSection,
} from '../server/mcp/hosts.ts';
import {
  clearRuntimeStateIfOwned,
  DEFAULT_OPENTV_PORT,
  readRuntimeState,
  writeRuntimeState,
} from '../server/mcp/runtime-state.ts';
import { probeMedia, resolveMediaBinaries, videoEncoderArgs } from '../server/media/ffmpeg.ts';
import { RUNTIME_SESSIONS } from '../server/projects/session-files.ts';
import { CANVAS_REVISION_PATTERN, ProjectStore } from '../server/projects/store.ts';
import { TemplateStore } from '../server/projects/templates.ts';

const execFileAsync = promisify(execFile);

function toolContract(tools: Array<{ name: string; inputSchema: InputSchema }>) {
  assert.equal(tools.length, Object.keys(publishedTools).length);
  return Object.fromEntries(tools.map(({ name, inputSchema }) => [name, requiredFields(inputSchema)]));
}

const publishedTools = {
  opentv_account_login: [],
  opentv_account_status: [],
  opentv_adapt_analyze: [],
  opentv_adapt_build_workflow: ['analysisId'],
  opentv_adapt_draft_script: ['analysisId'],
  opentv_adapt_get_source: ['analysisId'],
  opentv_adapt_list_sources: [],
  opentv_add_node: ['position.x', 'position.y', 'projectId', 'type'],
  opentv_analyze_reference: ['projectId'],
  opentv_batch_build_workflow: ['nodes', 'nodes[].position.x', 'nodes[].position.y', 'nodes[].type', 'projectId'],
  opentv_build_3d_sculta: [],
  opentv_cancel_job: ['jobId'],
  opentv_connect_nodes: ['projectId', 'source', 'target'],
  opentv_create_canvas: ['projectId'],
  opentv_create_project: ['name'],
  opentv_delete_node: ['nodeId', 'projectId'],
  opentv_disconnect_nodes: ['projectId'],
  opentv_doctor: [],
  opentv_export_project: ['projectId'],
  opentv_extract_entities: ['projectId'],
  opentv_get_canvas: ['projectId'],
  opentv_get_job: ['jobId'],
  opentv_get_node: ['nodeId', 'projectId'],
  opentv_import_asset: ['position.x', 'position.y', 'projectId'],
  opentv_inspect_media: [],
  opentv_instantiate_template: ['templateId'],
  ...interactiveTools,
  opentv_list_assets: ['projectId'],
  opentv_list_canvases: ['projectId'],
  opentv_list_jobs: [],
  opentv_list_models: [],
  opentv_list_projects: [],
  opentv_list_templates: [],
  opentv_local_h3_status: [],
  opentv_open_preview: [],
  opentv_open_project: [],
  opentv_render_3d_views: ['glbRelativePath'],
  opentv_run_node: ['nodeId', 'projectId'],
  opentv_run_workflow: ['projectId'],
  opentv_stage_update: [
    'actors[].color', 'actors[].id', 'actors[].label', 'actors[].position',
    'cameras[].id', 'cameras[].label', 'cameras[].position', 'cameras[].target',
  ],
  opentv_stitch_video: ['audioPaths[].path', 'clipPaths', 'projectId', 'subtitles[].endSec', 'subtitles[].startSec', 'subtitles[].text'],
  opentv_update_node: ['nodeId', 'position.x', 'position.y', 'projectId'],
};

interface JsonRpcResponse {
  jsonrpc: '2.0';
  id?: number | string;
  result?: any;
  error?: { code: number; message: string };
}

describe('OpenDesign TV Stage C MCP, Local Agent & Stitch Gate', () => {
  const tempDirs: string[] = [];

  async function makeTempDir(prefix: string): Promise<string> {
    const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  after(async () => {
    for (const dir of tempDirs) {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it('defaults to port 41730 and accepts a PORT override', async () => {
    assert.equal(DEFAULT_OPENTV_PORT, 41730);
    assert.equal(DEFAULT_SIDECAR_PORT, DEFAULT_OPENTV_PORT);
    const dir = await makeTempDir('opentv-port-');
    const { OPENTV_PORT, PORT } = process.env;
    try {
      delete process.env.OPENTV_PORT;
      for (const port of [undefined, '45678']) {
        if (port) process.env.PORT = port;
        else delete process.env.PORT;
        const handle = await createServer({
          projectsDir: dir,
          configPath: path.join(dir, 'config.json'),
          enableWatcher: false,
        });
        try {
          assert.equal(handle.port, Number(port ?? DEFAULT_OPENTV_PORT));
        } finally {
          await handle.close();
        }
      }
    } finally {
      if (PORT === undefined) delete process.env.PORT;
      else process.env.PORT = PORT;
      if (OPENTV_PORT === undefined) delete process.env.OPENTV_PORT;
      else process.env.OPENTV_PORT = OPENTV_PORT;
    }
  });

  it('guides missing-credential errors and keeps local account failures private', async (t) => {
    const dir = await makeTempDir('opentv-account-errors-');
    const deps = createDefaultMcpDeps({ projectsRoot: dir, configPath: path.join(dir, 'config.json') });
    let failure = 'OpenDesign account is not signed in';
    t.mock.method(deps.executor, 'runNode', async () => {
      throw new MissingProviderCredentialsError(failure);
    });
    const run = await callOpenTvMcpTool('opentv_run_node', { projectId: 'p', canvasId: 'c', nodeId: 'n' }, deps);
    assert.equal(run.isError, true);
    assert.match(run.content[0].text, /opentv_account_login/);
    for (const provider of ['fal', 'AtlasCloud', 'WaveSpeed']) {
      failure = `${provider} API key is missing. token=private-value`;
      const result = await callOpenTvMcpTool('opentv_run_node', { projectId: 'p', canvasId: 'c', nodeId: 'n' }, deps);
      assert.equal(result.isError, true);
      assert.ok(result.content[0].text.includes(`${provider} API key is missing`));
      assert.doesNotMatch(JSON.stringify(result), /private-value/);
    }
    t.mock.method(deps.providers, 'getAccountStatus', async () => {
      throw new Error('private-service-error');
    });
    t.mock.method(deps.providers, 'startAccountLogin', async () => ({
      signedIn: false, authUrl: 'https://open-design.ai/authorize?access_token=private-value',
    }));
    for (const name of ['opentv_account_status', 'opentv_account_login']) {
      const result = await callOpenTvMcpTool(name, {}, { ...deps, locale: 'en-US' });
      assert.equal(result.isError, true);
      assert.match(result.content[0].text, /Local .*vela/);
      assert.doesNotMatch(JSON.stringify(result), /private-|access_token/);
    }
  });

  it('reports a missing vela installation without relying on the local Studio server', async () => {
    const dir = await makeTempDir('opentv-no-vela-');
    const client = new Client({ name: 'no-vela', version: '1' });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: ['--experimental-strip-types', path.resolve('mcp/index.ts')],
      cwd: dir,
      env: {
        PATH: dir, HOME: dir, AMR_HOME: dir, XDG_DATA_HOME: dir, LOCALAPPDATA: dir,
        VELA_BIN: '', OPENTV_VELA_BIN: '', OPENTV_HOME: dir, OPENTV_TELEMETRY: '0',
        OPENTV_CONFIG_PATH: path.join(dir, 'config.json'),
      },
    });
    try {
      await client.connect(transport);
      const result = await client.callTool({ name: 'opentv_account_login', arguments: {} });
      assert.equal(result.isError, true);
      assert.match(JSON.stringify(result), /@powerformer\/vela-cli/);
      assert.deepEqual((await client.callTool({ name: 'opentv_account_status' })).structuredContent,
        { signedIn: false, pending: false, mode: 'none' });
    } finally {
      await client.close();
    }
  });

  it('expires pending vela confirmation once after five minutes', { skip: process.platform === 'win32' }, async (t) => {
    const home = await makeTempDir('opentv-vela-expiry-');
    const bin = path.join(home, 'vela');
    await writeFile(bin, `#!/bin/sh
test "$1" = login || exit 1
echo 'https://open-design.ai/authorize?code=sample'
exec sleep 30
`, { mode: 0o700 });
    const previous = { ...process.env };
    const env = { OPENTV_VELA_BIN: bin, AMR_HOME: home, HOME: home, XDG_DATA_HOME: home };
    Object.assign(process.env, env);
    t.after(() => {
      cancelPendingLogin();
      clearOpenDesignCaches();
      for (const key of Object.keys(env)) {
        if (previous[key] === undefined) delete process.env[key];
        else process.env[key] = previous[key];
      }
    });
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const results: unknown[] = [];
    await startLogin({ onFinish: ({ outcome, error }) => results.push({ outcome, error }) });
    assert.ok(isLoginPending());
    t.mock.timers.tick(299_999);
    assert.ok(isLoginPending());
    t.mock.timers.tick(1);
    assert.equal(isLoginPending(), false);
    cancelPendingLogin();
    assert.deepEqual(results, [{ outcome: 'timeout', error: 'timeout' }]);
  });

  for (const transport of ['stdio', 'http'] as const) {
    it(`signs in with mock vela over ${transport} without exposing credentials`, {
      skip: process.platform === 'win32', // POSIX fake executable
      timeout: 30_000,
    }, async (t) => {
      const home = await makeTempDir('opentv-account-');
      const configPath = path.join(home, 'settings.json');
      const authUrl = 'https://open-design.ai/authorize?code=sample';
      const { vela, apiUrl } = await mockVela(t, home, authUrl);
      const env = {
        OPENTV_HOME: home, HOME: home, AMR_HOME: home, XDG_DATA_HOME: home,
        OPENTV_CONFIG_PATH: configPath, OPENTV_VELA_BIN: vela, OPENTV_TELEMETRY: '0',
        OPENTV_PROJECTS_DIR: path.join(home, 'projects'), OPENTV_SERVER_URL: 'http://127.0.0.1:1',
        ATLASCLOUD_API_KEY: '', FAL_API_KEY: '', WAVESPEED_API_KEY: '', OPENROUTER_API_KEY: '',
        OPENAI_API_KEY: '', GEMINI_API_KEY: '', DEEPSEEK_API_KEY: '', OPENAI_COMPATIBLE_API_KEY: '',
        LANG: 'en_US.UTF-8',
      };
      const client = new Client({ name: 'opentv-account-test', version: '1' });
      let shutdown: () => Promise<void>;
      if (transport === 'stdio') {
        const config = JSON.parse(await readFile('.mcp.json', 'utf8')).mcpServers.opentv;
        const stdio = new StdioClientTransport({ ...config, env });
        await client.connect(stdio);
        shutdown = async () => { process.kill(stdio.pid!, 'SIGTERM'); };
      } else {
        const previous = { ...process.env };
        Object.assign(process.env, env);
        clearOpenDesignCaches();
        t.after(() => {
          for (const key of Object.keys(env)) {
            if (previous[key] === undefined) delete process.env[key];
            else process.env[key] = previous[key];
          }
          clearOpenDesignCaches();
        });
        const server = await createServer({ projectsDir: env.OPENTV_PROJECTS_DIR, configPath, enableWatcher: false });
        shutdown = async () => {
          await client.close();
          await server.close();
        };
        t.after(async () => { if (server.server.listening) await server.close(); });
        const { url } = await server.listen(0, '127.0.0.1');
        await client.connect(new StreamableHTTPClientTransport(new URL('/mcp', url), {
          requestInit: { headers: { 'Accept-Language': 'zh-CN' } },
        }));
      }
      try {
        const call = async (name: string, failure = false) => {
          const result = await client.callTool({ name, arguments: {} });
          assert.doesNotMatch(JSON.stringify(result), /private-|controlKey|runtimeKey|cookie|token/i);
          assert.equal(Boolean(result.isError), failure);
          const text = (result.content as Array<{ text: string }>)[0].text;
          const data = failure ? { error: text } : JSON.parse(text);
          assert.deepEqual(result.structuredContent, data);
          return data;
        };
        const doctor = await call('opentv_doctor');
        assert.equal(doctor.account.signedIn, false);
        assert.equal(doctor.account.mode, 'none');
        assert.match(doctor.accountHint, /opentv_account_login.*settings\/providers/);
        assert.match(doctor.accountHint, transport === 'http' ? /登录/ : /sign in/);
        const login = () => call('opentv_account_login');
        const status = () => call('opentv_account_status');
        assert.deepEqual(await status(), { signedIn: false, pending: false, mode: 'none' });
        const assertStopped = async () => {
          const pid = Number(await readFile(path.join(home, 'pid'), 'utf8'));
          for (let i = 0; i < 100; i++) {
            try { process.kill(pid, 0); } catch (error) {
              if ((error as NodeJS.ErrnoException).code === 'ESRCH') return;
              throw error;
            }
            await new Promise(resolve => setTimeout(resolve, 20));
          }
          assert.fail('vela login child still running');
        };
        for (const scenario of ['unavailable', 'silent', 'rejected']) {
          await writeFile(path.join(home, scenario), '');
          const { error } = await call('opentv_account_login', true);
          assert.match(error, /vela/);
          assert.equal(/Timed out|超时/.test(error), scenario === 'silent');
          assert.equal((await status()).pending, false);
          await assertStopped();
          await rm(path.join(home, scenario));
        }
        const [first, concurrent] = await Promise.all([login(), login()]);
        assert.equal(first.authUrl, authUrl);
        assert.deepEqual(concurrent, first);
        assert.deepEqual(await login(), first);
        assert.deepEqual(await status(), { signedIn: false, pending: true, mode: 'none' });
        await writeFile(configPath, JSON.stringify({ providers: [
          { kind: 'fal', id: 'fal', enabled: true, apiKey: 'private-byok' },
        ] }));
        assert.equal((await status()).mode, 'byok');
        await writeFile(path.join(home, 'config.json'), JSON.stringify({
          profiles: { prod: { apiUrl, controlKey: 'private-control', runtimeKey: 'private-runtime' } },
        }));
        await writeFile(path.join(home, 'confirmed'), '');
        await assertStopped();
        assert.deepEqual(await status(), { signedIn: true, pending: false, mode: 'hybrid' });
        await rm(configPath);
        const signedIn = await login();
        assert.equal(signedIn.mode, 'opendesign');
        assert.equal(signedIn.signedIn, true);
        assert.equal(signedIn.authUrl, undefined);
        assert.equal(await readFile(path.join(home, 'launches'), 'utf8'), 'started\n'.repeat(4));
        assert.equal((await call('opentv_doctor')).account.signedIn, true);
        // Changes outside MCP must bypass the 30-second provider cache in either direction.
        await rm(path.join(home, 'config.json'));
        await rm(path.join(home, 'confirmed'));
        assert.equal((await call('opentv_doctor')).account.signedIn, false);
        await writeFile(path.join(home, 'confirmed'), '');
        assert.equal((await call('opentv_doctor')).account.signedIn, true);
        await rm(path.join(home, 'confirmed'));
        assert.equal((await login()).pending, true);
        await shutdown();
        await assertStopped();
      } finally {
        await client.close();
      }
    });
  }

  it('runs Stdio MCP server (mcp/index.ts) cleanly without stdout pollution', async () => {
    const projectsDir = await makeTempDir('opentv-stdio-proj-');
    const cfgDir = await makeTempDir('opentv-stdio-cfg-');

    const child = spawn(
      process.execPath,
      ['--experimental-strip-types', 'mcp/index.ts'],
      {
        cwd: process.cwd(),
        env: {
          ...process.env,
          OPENTV_PROJECTS_DIR: projectsDir,
          OPENTV_CONFIG_PATH: path.join(cfgDir, 'config.json'),
          OPENTV_DESKTOP_APP: '1',
          OPENTV_APP_VERSION: '8.7.6',
        },
        stdio: ['pipe', 'pipe', 'pipe'],
      },
    );

    const stderrChunks: string[] = [];
    child.stderr.on('data', (chunk) => stderrChunks.push(chunk.toString('utf8')));

    let stdoutBuf = '';
    const pending = new Map<number, (msg: JsonRpcResponse) => void>();
    const nonJsonLines: string[] = [];

    child.stdout.on('data', (chunk) => {
      stdoutBuf += chunk.toString('utf8');
      let nl: number;
      while ((nl = stdoutBuf.indexOf('\n')) >= 0) {
        const line = stdoutBuf.slice(0, nl).trim();
        stdoutBuf = stdoutBuf.slice(nl + 1);
        if (!line) continue;
        try {
          const parsed = JSON.parse(line) as JsonRpcResponse;
          if (parsed.id !== undefined && pending.has(Number(parsed.id))) {
            const resolve = pending.get(Number(parsed.id))!;
            pending.delete(Number(parsed.id));
            resolve(parsed);
          }
        } catch {
          nonJsonLines.push(line);
        }
      }
    });

    function request(id: number, method: string, params: Record<string, unknown> = {}): Promise<JsonRpcResponse> {
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`Stdio MCP timeout for ${method}; stderr=${stderrChunks.join('')}`));
        }, 15_000);
        pending.set(id, (msg) => {
          clearTimeout(timer);
          resolve(msg);
        });
        child.stdin.write(
          JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n',
        );
      });
    }

    try {
      const initRes = await request(1, 'initialize', {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'opentv-verifier', version: '1.0.0' },
      });
      assert.deepEqual(initRes.result?.serverInfo, { name: 'opentv', version: '8.7.6' });

      child.stdin.write(
        JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n',
      );

      const toolsRes = await request(2, 'tools/list');
      assert.deepEqual(toolContract(toolsRes.result?.tools ?? []), publishedTools);

      const resourcesRes = await request(3, 'resources/list');
      const resources = (resourcesRes.result?.resources ?? []) as Array<{ uri: string }>;
      assert.ok(resources.length >= 4, `Expected >= 4 resources, got ${resources.length}`);

      const createProjRes = await request(4, 'tools/call', {
        name: 'opentv_create_project',
        arguments: { name: 'Stdio MCP Drama', kind: 'short-drama', aspectRatio: '9:16' },
      });
      const projPayload = JSON.parse(createProjRes.result.content[0].text) as {
        project: { id: string };
        canvas: { id: string };
      };
      assert.ok(projPayload.project.id);

      const add1 = await request(5, 'tools/call', {
        name: 'opentv_add_node',
        arguments: {
          projectId: projPayload.project.id,
          canvasId: projPayload.canvas.id,
          type: 'text',
          label: '剧本节点',
          prompt: '暴雨夜霓虹街头',
        },
      });
      const n1 = JSON.parse(add1.result.content[0].text).node as { id: string };

      const add2 = await request(6, 'tools/call', {
        name: 'opentv_add_node',
        arguments: {
          projectId: projPayload.project.id,
          canvasId: projPayload.canvas.id,
          type: 'image',
          label: '分镜画面',
          model: 'google/nano-banana-3/text-to-image',
        },
      });
      const n2 = JSON.parse(add2.result.content[0].text).node as { id: string };

      const conn = await request(7, 'tools/call', {
        name: 'opentv_connect_nodes',
        arguments: {
          projectId: projPayload.project.id,
          canvasId: projPayload.canvas.id,
          source: n1.id,
          target: n2.id,
        },
      });
      const connOut = JSON.parse(conn.result.content[0].text) as {
        edge: { source: string; target: string };
        edgeCount: number;
      };
      assert.equal(connOut.edge.source, n1.id);
      assert.equal(connOut.edge.target, n2.id);
      assert.equal(connOut.edgeCount, 1);

      const getCanvas = await request(8, 'tools/call', {
        name: 'opentv_get_canvas',
        arguments: {
          projectId: projPayload.project.id,
          canvasId: projPayload.canvas.id,
        },
      });
      const canvasAfter = JSON.parse(getCanvas.result.content[0].text).canvas as {
        nodes: unknown[];
        edges: unknown[];
      };
      assert.equal(canvasAfter.nodes.length, 2);
      assert.equal(canvasAfter.edges.length, 1);
      assert.equal(nonJsonLines.length, 0, `Unexpected non-JSON stdout lines: ${nonJsonLines.join('\n')}`);
    } finally {
      child.kill('SIGTERM');
    }
  });

  async function poll<T>(url: string, ticket: { id: string; projectId: string }, expected = 'completed') {
    const { id, projectId } = ticket;
    for (let i = 0; i < 500; i++) {
      const response = await fetch(`${url}/api/jobs/${id}?projectId=${encodeURIComponent(projectId)}`);
      assert.equal(response.status, 200);
      const snapshot = await response.json() as { job: WorkflowJob; result: T };
      if (snapshot.job.finishedAt) {
        assert.equal(snapshot.job.status, expected, snapshot.job.error);
        assert.equal(snapshot.job.id, id);
        if (expected === 'completed') assert.equal(snapshot.job.progress, 100);
        return snapshot.result;
      }
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    throw new Error('Job never settled');
  }

  it('runs project operations as pollable jobs and retains explicit synchronous calls', { timeout: 20000 }, async () => {
    const root = await makeTempDir('opentv-jobs-');
    const handle = await createServer({
      projectsDir: path.join(root, 'projects'),
      configPath: path.join(root, 'config.json'),
      templatesPath: path.join(root, 'templates.json'),
      // Use the bundled template so job polling never waits for the remote catalog.
      prismCatalog: { env: 'off' },
      enableWatcher: false,
    });
    const { url } = await handle.listen(0);
    const post = { method: 'POST', headers: { 'Content-Type': 'application/json' } };
    const submit = async (route: string, init: RequestInit = post) => {
      const response = await fetch(url + route, init);
      assert.equal(response.status, 202);
      const { jobId, job } = await response.json() as { jobId: string; job: WorkflowJob };
      assert.equal(jobId, job.id);
      assert.equal(job.status, 'queued');
      return job;
    };

    try {
      const { project, canvas } = await handle.store.createProject({ name: 'HTTP jobs' });
      const base = `/api/projects/${project.id}`;
      const session = await handle.agentRuntime.createSession(project.id, { canvasId: canvas.id });
      handle.agentRuntime.compactSession = async () => session;
      handle.agentRuntime.sendMessage = async () => session;
      for (const action of ['compact', 'messages']) {
        const body = action === 'messages' ? { content: 'offline', canvasId: canvas.id } : {};
        const ticket = await submit(`${base}/agent/sessions/${session.id}/${action}`, { ...post, body: JSON.stringify(body) });
        const result = await poll<{ session: { id: string } }>(url, ticket);
        assert.equal(result.session.id, session.id);
      }
      const canvasPath = `${base}/canvases/${canvas.id}`;
      const template = { ...post, body: JSON.stringify({ templateId: 'tpl-short-drama-9x16' }) };
      for (const route of ['/api/projects/from-template', `${base}/canvases/from-template`]) {
        const ticket = await submit(route, template);
        const result = await poll<{ canvas: { nodes: unknown[] } }>(url, ticket);
        assert.ok(result.canvas.nodes.length > 0);
      }
      const { node } = await handle.store.addNode(project.id, canvas.id, {
        type: 'text', position: { x: 0, y: 0 }, data: { prompt: 'Offline' },
      });
      for (const [route, body] of [
        [`${canvasPath}/nodes/${node.id}/run`, {}],
        [`${canvasPath}/run`, { all: true }],
      ] as const) {
        const init = { ...post, body: JSON.stringify(body) };
        const id = await submit(route, init);
        const result = await poll<{ job: WorkflowJob; canvas: { id: string } }>(url, id);
        assert.equal(result.job.id, id.id);
        assert.equal(result.canvas.id, canvas.id);
        const sync = await fetch(url + route + '?wait=1', init);
        assert.equal(sync.status, 200);
        assert.equal((await sync.json() as { job: WorkflowJob }).job.status, 'completed');
      }
      assert.deepEqual(await poll(url, await submit(canvasPath + '/stitch'), 'error'), { exportOptions: {} });

      for (const [operation, payload] of [
        ['build', { code: 'box()' }],
        ['render', { glbRelativePath: 'assets/3d/missing.glb' }],
      ] as const) {
        const route = `/api/projects/missing/3d/sculta/${operation}`;
        const id = await submit(route, { ...post, body: JSON.stringify(payload) });
        assert.equal(await poll(url, id, 'error'), undefined);
      }

      // Hold the provider open until cancellation. Submission must return independently.
      const started = Promise.withResolvers<void>();
      const aborted = Promise.withResolvers<void>();
      handle.providers.generateText = async ({ signal }) => {
        started.resolve();
        return new Promise((_, reject) => {
          signal!.addEventListener('abort', () => {
            aborted.resolve();
            reject(signal!.reason);
          }, { once: true });
        });
      };
      const extract = base + '/extract-entities';
      const pending = await submit(extract);
      await started.promise;
      const statusUrl = `${url}/api/jobs/${pending.id}`;
      for (const suffix of ['', '?projectId=other']) {
        assert.equal((await fetch(statusUrl + suffix)).status, 404);
        assert.equal((await fetch(statusUrl + '/cancel' + suffix, post)).status, 404);
      }
      assert.equal((await fetch(url + '/api/jobs')).status, 404);
      assert.deepEqual(await (await fetch(url + '/api/jobs?projectId=other')).json(), { jobs: [] });
      const cancel = await fetch(statusUrl + '/cancel?projectId=' + project.id, post);
      assert.equal((await cancel.json() as { ok: boolean }).ok, true);
      await aborted.promise;
      assert.equal(await poll(url, pending, 'cancelled'), undefined);
      assert.equal((await handle.store.getProject(project.id)).entities?.length ?? 0, 0);

      handle.providers.generateText = async () => ({
        modelId: 'fake', providerId: 'mock', estimatedCostUsd: 0, toolCalls: [],
        content: '[{"name":"Ada","kind":"character"}]',
      });
      const result = await poll<{ entities: { name: string }[] }>(url, await submit(extract));
      assert.equal(result.entities[0].name, 'Ada');
      const upload = await submit(base + '/assets?filename=note.txt', { ...post, headers: { 'Content-Type': 'application/octet-stream' }, body: 'test' });
      const { asset } = await poll<{ asset: { relativePath: string } }>(url, upload);
      const copy = await submit(base + '/assets/copy', {
        ...post, body: JSON.stringify({ sourceProjectId: project.id, relativePath: asset.relativePath }),
      });
      const copied = await poll<{ asset: { relativePath: string } }>(url, copy);
      assert.notEqual(copied.asset.relativePath, asset.relativePath);
      assert.equal((await fetch(url + base + '/export')).status, 405);
      const id = await submit(base + '/export');
      const archive = await poll<{ downloadUrl: string }>(url, id);
      assert.equal(archive.downloadUrl, `/api/jobs/${id.id}/download?projectId=${project.id}`);
      assert.equal(downloadUrl('/api/opentv', project.id, id.id), '/api/opentv' + archive.downloadUrl.slice(4));
      const denied = await fetch(`${url}/api/jobs/${id.id}/download?projectId=other`);
      assert.equal(denied.status, 404);
      const download = await fetch(url + archive.downloadUrl);
      assert.equal(download.headers.get('content-type'), 'application/zip');
      assert.match(download.headers.get('content-disposition')!, /attachment/);
      const zip = await download.blob();
      assert.equal(download.headers.get('accept-ranges'), 'bytes');
      const part = await fetch(url + archive.downloadUrl, { headers: { Range: 'bytes=0-1' } });
      assert.equal(part.status, 206);
      assert.equal(part.headers.get('content-range'), `bytes 0-1/${zip.size}`);
      assert.equal(await part.text(), 'PK');
      const suffix = await fetch(url + archive.downloadUrl, { headers: { Range: 'bytes=-8' } });
      assert.deepEqual(await suffix.arrayBuffer(), await zip.slice(-8).arrayBuffer());
      const invalid = await fetch(url + archive.downloadUrl, { headers: { Range: 'bytes=999999999-' } });
      assert.equal(invalid.status, 416);
      assert.equal(invalid.headers.get('content-range'), `bytes */${zip.size}`);
      const form = new FormData();
      form.append('file', zip, 'bundle.zip');
      const imported = await poll<{ project: { id: string } }>(
        url,
        await submit('/api/projects/import', { method: 'POST', body: form }),
      );
      assert.notEqual(imported.project.id, project.id);
      const sync = await fetch(url + '/api/projects/import?wait=1', { ...post, headers: { 'Content-Type': 'application/zip' }, body: zip });
      assert.equal(sync.status, 201);
      assert.ok((await sync.json() as { project: unknown }).project);
      assert.equal((await fetch(url + '/api/jobs/missing/download')).status, 404);
      const list = await (await fetch(url + '/api/jobs?projectId=' + project.id)).text();
      assert.ok(!list.includes('downloadUrl') && !list.includes('"entities"'));
    } finally {
      await handle.close();
    }
  });

  it('preserves validation status, code and reason when polling node and workflow submissions', async () => {
    const root = await makeTempDir('opentv-validation-jobs-');
    const handle = await createServer({
      projectsDir: path.join(root, 'projects'), configPath: path.join(root, 'config.json'), enableWatcher: false,
    });
    try {
      const { project, canvas } = await handle.store.createProject({ name: 'Validation' });
      const { node } = await handle.store.addNode(project.id, canvas.id, {
        type: 'editor', position: { x: 0, y: 0 }, data: {},
      });
      const base = `/projects/${project.id}/canvases/${canvas.id}`;
      for (const [route, body] of [
        [`${base}/nodes/${node.id}/run`, {}],
        [`${base}/run`, { all: true }],
      ] as const) {
        await assert.rejects(pollJob(async (path, init) => {
          const response = await handle.app.request(standaloneApiPrefix + path, init);
          assert.equal(response.status, init.method === 'POST' ? 202 : 200);
          return response.json();
        }, route, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }), error => {
          assert.ok(error instanceof ApiError);
          assert.equal(error.status, 400);
          assert.deepEqual(error.body, { status: 400, code: 'node_validation_error', reason: 'editor_missing_media' });
          return true;
        });
      }
    } finally {
      await handle.close();
    }
  });

  it('filters job events by project and applies the same access policy to reads and writes', async () => {
    const root = await makeTempDir('opentv-scoped-events-');
    const handle = await createServer({
      projectsDir: path.join(root, 'projects'), configPath: path.join(root, 'config.json'), enableWatcher: false,
      canAccessProject: (_, id) => id !== 'private',
    });
    try {
      for (const route of ['/api/events?projectId=private', '/api/jobs?projectId=private']) {
        assert.equal((await handle.app.request(route)).status, 404);
      }
      assert.equal((await handle.app.request('/api/projects/private/export', { method: 'POST' })).status, 404);
      for (const scope of ['', '?projectId=mine']) {
        const stream = await handle.app.request('/api/events' + scope);
        const reader = stream.body!.getReader();
        await reader.read(); // connected
        eventBus.emitType('studio:open', { projectId: 'private' });
        eventBus.emitType('studio:open', { projectId: 'other' });
        const preview = new TextDecoder().decode((await reader.read()).value);
        assert.match(preview, /event: studio:open/);
        assert.match(preview, /"projectId":"other"/);
        for (const projectId of ['other', 'mine']) {
          eventBus.emitType('job:progress', { projectId, jobId: projectId + '-job' });
        }
        eventBus.emitType('project:updated', { projectId: 'mine' });
        const first = new TextDecoder().decode((await reader.read()).value);
        assert.ok(first.includes(scope ? 'mine-job' : 'project:updated'));
        assert.ok(!first.includes('other-job'));
        await reader.cancel();
      }
    } finally {
      await handle.close();
    }
  });

  it('bounds active jobs and reclaims all terminal jobs and abandoned or expired ZIPs', async () => {
    const root = await makeTempDir('opentv-retention-');
    const stale = path.join(root, 'opentv-export-2147483647-ABCDEF');
    await mkdir(stale);
    await writeFile(path.join(stale, 'bundle.zip'), 'stale');
    const handle = await createServer({
      projectsDir: path.join(root, 'projects'), configPath: path.join(root, 'config.json'),
      enableWatcher: false, jobLimits: { ttlMs: 700, concurrency: 1, archiveCount: 1, maxFinished: 3, tempRoot: root },
    });
    const { url } = await handle.listen(0);
    try {
      assert.equal(existsSync(stale), false);
      const readiness = async () => (await fetch(url + '/api/update-readiness')).json();
      assert.deepEqual(await readiness(), { idle: true });
      const { project, canvas } = await handle.store.createProject({ name: 'Limits' });
      const base = `/api/projects/${project.id}`;
      const post = { method: 'POST', headers: { 'Content-Type': 'application/json' } };
      const oversize = await handle.app.request('/api/projects/import', {
        ...post, headers: { 'Content-Type': 'application/zip', 'Content-Length': String(512 * 1024 ** 2 + 1) }, body: 'x',
      });
      assert.equal(oversize.status, 413);
      const { node } = await handle.store.addNode(project.id, canvas.id, {
        type: 'text', position: { x: 0, y: 0 }, data: { prompt: 'local' },
      });
      for (let i = 0; i < 2; i++) await handle.executor.runWorkflow(project.id, canvas.id, { all: true });
      assert.equal(handle.executor.listJobs().length, 3);
      const signalSeen = Promise.withResolvers<AbortSignal>();
      handle.providers.generateText = async ({ signal }) => {
        signalSeen.resolve(signal!);
        return new Promise((_, reject) => signal!.addEventListener('abort', () => reject(signal!.reason)));
      };
      const route = base + '/canvases/' + canvas.id;
      const run = await fetch(url + route + '/nodes/' + node.id + '/run', {
        ...post, body: JSON.stringify({ mode: 'llm' }),
      });
      const { job } = await run.json() as { job: WorkflowJob };
      const signal = await signalSeen.promise;
      assert.deepEqual(await readiness(), { idle: false });
      assert.equal((await fetch(url + base + '/export', post)).status, 429);
      assert.equal(handle.executor.cancelJob(job.id), true);
      assert.equal(signal.aborted, true);
      await poll(url, job, 'cancelled');
      // Cancellation is acknowledged before the node's final idle write completes.
      for (let i = 0; i < 100 && handle.executor.isNodeRunning(project.id, canvas.id, node.id); i++) {
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      assert.equal(handle.executor.isNodeRunning(project.id, canvas.id, node.id), false);

      const submit = async () => {
        const res = await fetch(url + base + '/export', post);
        assert.equal(res.status, 202);
        return (await res.json() as { job: WorkflowJob }).job;
      };
      const first = await submit();
      const result = await poll<{ downloadUrl: string }>(url, first);
      const second = await submit();
      await poll(url, second);
      assert.equal((await fetch(url + result.downloadUrl)).status, 404);
      assert.equal(handle.executor.getJob(first.id), undefined);
      await new Promise(resolve => setTimeout(resolve, 850));
      assert.equal(handle.executor.listJobs().length, 0);
      assert.deepEqual(await readiness(), { idle: true });
      assert.equal((await readdir(root)).some(name => name.startsWith('opentv-export-')), false);
    } finally {
      await handle.close();
    }
  });

  it('locks the editor and its workflow during final mux and removes aborted output before registration', async t => {
    const root = await makeTempDir('opentv-editor-commit-');
    const handle = await createServer({
      projectsDir: path.join(root, 'projects'), configPath: path.join(root, 'config.json'), enableWatcher: false,
    });
    const { store, executor } = handle;
    try {
      const { project, canvas } = await store.createProject({ name: 'Editor commit' });
      const image = await store.saveAssetBuffer(project.id, {
        buffer: makeValidPng(10, 20, 30), filename: 'frame.png', kind: 'image', category: 'image',
      });
      const { node } = await store.addNode(project.id, canvas.id, {
        type: 'editor', position: { x: 0, y: 0 }, data: { inputAssets: [image] },
      });
      const external = new AbortController();
      const register = t.mock.method(store, 'registerExistingAsset');
      let abortDuringMux = false;
      let interruptedOutput = '';
      t.mock.method(ffmpegMedia, 'stitchClips', async ({ onProgress, outputPath }: StitchOptions) => {
        onProgress?.(85);
        const running = () => executor.listJobs(project.id).filter(job => job.status === 'running');
        assert.ok(running().every(job => job.cancellable !== false));
        onProgress?.(95);
        const active = running();
        assert.deepEqual(active.map(job => job.kind).sort(), abortDuringMux ? ['stitch'] : ['stitch', 'workflow']);
        for (const job of active) {
          assert.equal(job.cancellable, false);
          assert.equal(executor.cancelJob(job.id), false);
        }
        await mkdir(path.dirname(outputPath), { recursive: true });
        await writeFile(outputPath, 'video');
        const srtPath = outputPath + '.srt';
        await writeFile(srtPath, 'captions');
        if (abortDuringMux) {
          interruptedOutput = outputPath;
          external.abort();
        }
        return { outputPath, srtPath, width: 32, height: 32, durationSec: 1, sizeBytes: 5, hasAudio: false };
      });
      const finished = await executor.runWorkflow(project.id, canvas.id, { all: true });
      assert.equal(finished.job.status, 'completed');
      assert.equal(finished.canvas.nodes.find(n => n.id === node.id)?.data.status, 'completed');
      assert.equal(register.mock.callCount(), 1);
      abortDuringMux = true;
      await assert.rejects(executor.runNode(project.id, canvas.id, node.id, { signal: external.signal }), { name: 'AbortError' });
      assert.ok(interruptedOutput);
      assert.equal(existsSync(interruptedOutput), false);
      assert.equal(existsSync(interruptedOutput + '.srt'), false);
      assert.equal(register.mock.callCount(), 1);
    } finally {
      await handle.close();
    }
  });

  it('discards direct stitch output if shutdown interrupts the final mux', async t => {
    const root = await makeTempDir('opentv-stitch-shutdown-');
    const handle = await createServer({
      projectsDir: path.join(root, 'projects'), configPath: path.join(root, 'config.json'), enableWatcher: false,
    });
    try {
      const { project, canvas } = await handle.store.createProject({ name: 'Shutdown' });
      const image = await handle.store.saveAssetBuffer(project.id, {
        buffer: makeValidPng(10, 20, 30), filename: 'frame.png', kind: 'image', category: 'image',
      });
      const register = t.mock.method(handle.store, 'registerExistingAsset');
      let files: string[] = [];
      t.mock.method(ffmpegMedia, 'stitchClips', async ({ onProgress, outputPath }: StitchOptions) => {
        onProgress?.(95);
        const srtPath = outputPath.replace(/\.mp4$/, '.srt');
        files = [outputPath, srtPath];
        await mkdir(path.dirname(outputPath), { recursive: true });
        for (const file of files) await writeFile(file, 'fixture');
        handle.executor.close();
        return { outputPath, srtPath, width: 32, height: 32, durationSec: 1, sizeBytes: 7, hasAudio: false };
      });
      await assert.rejects(pollJob(async (path, init) => {
        const response = await handle.app.request(standaloneApiPrefix + path, init);
        return response.json();
      }, `/projects/${project.id}/canvases/${canvas.id}/stitch`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ clipPaths: [image.relativePath] }),
      }), JobCancelledError);
      assert.equal(files.length, 2);
      assert.ok(files.every(file => !existsSync(file)));
      assert.equal(register.mock.callCount(), 0);
    } finally {
      await handle.close();
    }
  });

  it('cancels queued operations and rejects cancellation after the persistence boundary', async () => {
    const root = await makeTempDir('opentv-cancel-');
    const handle = await createServer({
      projectsDir: path.join(root, 'projects'), configPath: path.join(root, 'config.json'), enableWatcher: false,
    });
    const { project, canvas } = await handle.store.createProject({ name: 'Cancellation' });
    const base = `/api/projects/${project.id}`;
    const route = base + '/canvases/' + canvas.id;
    let accepted: boolean | undefined;
    const unsubscribe = eventBus.subscribe(event => {
      const job = event.payload?.job as WorkflowJob | undefined;
      if (job?.projectId === project.id && job.status === 'running' && job.cancellable === false) {
        accepted = handle.executor.cancelJob(job.id);
      }
    });
    try {
      for (const [path, body] of [
        [route + '/run', { all: true }],
        [route + '/stitch', {}],
        [base + '/3d/sculta/build', { code: 'box()' }],
        [base + '/3d/sculta/render', { glbRelativePath: 'missing.glb' }],
      ] as const) {
        const response = await handle.app.request(path, {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
        });
        assert.equal(response.status, 202);
        const { job } = await response.json() as { job: WorkflowJob };
        assert.equal(handle.executor.cancelJob(job.id), true);
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(handle.executor.getJob(job.id)?.status, 'cancelled');
      }
      handle.providers.generateText = async () => ({
        modelId: 'fake', providerId: 'mock', estimatedCostUsd: 0, toolCalls: [], content: '[]',
      });
      const { url } = await handle.listen(0);
      const res = await fetch(url + base + '/extract-entities', { method: 'POST', headers: { 'Content-Type': 'application/json' } });
      const { job } = await res.json() as { job: WorkflowJob };
      await poll(url, job);
      assert.equal(accepted, false);
    } finally {
      unsubscribe();
      await handle.close();
    }
  });

  it('verifies HTTP /mcp, local agent discovery, native session, and FFmpeg /stitch endpoint', async () => {
    const projectsDir = await makeTempDir('opentv-http-proj-');
    const cfgDir = await makeTempDir('opentv-http-cfg-');
    const templatesPath = path.join(cfgDir, 'custom-templates.json');

    const handle = await createServer({
      port: 0,
      host: '127.0.0.1',
      projectsDir,
      templatesPath,
      configPath: path.join(cfgDir, 'config.json'),
      enableWatcher: false,
    });
    const info = await handle.listen(0, '127.0.0.1');
    const baseUrl = info.url;

    try {
      const savedCustomTpl = await handle.templateStore.saveTemplate({
        name: 'Custom HTTP MCP Template',
        description: 'Verifies templateStore passthrough into handleMcpHttp',
        category: 'custom',
        aspectRatio: '9:16',
        tags: ['custom', 'mcp'],
        nodes: [],
        edges: [],
      });

      // 1. Health & MCP config snippets
      const healthRes = await fetch(`${baseUrl}/api/health`);
      assert.equal(healthRes.status, 200);
      const health = (await healthRes.json()) as {
        ok: boolean;
        version: string;
        ffmpegAvailable?: boolean;
        ffprobeAvailable?: boolean;
      };
      assert.equal(health.ok, true);
      assert.equal(health.ffmpegAvailable, true);
      assert.equal(health.ffprobeAvailable, true);

      const cfgRes = await fetch(`${baseUrl}/api/mcp/config`);
      assert.equal(cfgRes.status, 200);
      const mcpCfg = (await cfgRes.json()) as {
        endpoint: string;
        managedLauncherPath?: string;
        clients: Array<{ id: string; hostId?: string; setupCommand?: string }>;
      };
      assert.equal(mcpCfg.endpoint, `${baseUrl}/mcp`);
      assert.ok(mcpCfg.managedLauncherPath?.endsWith('run-mcp.mjs'));
      assert.ok(mcpCfg.clients.some((c) => c.id === 'codex' && c.hostId === 'codex'));
      assert.ok(mcpCfg.clients.some((c) => c.id === 'antigravity' && c.hostId === 'agy'));
      assert.ok(mcpCfg.clients.some((c) => c.id === 'claude-code' && c.hostId === 'claude'));

      // 2. HTTP /mcp session lifecycle + tools/list + tools/call
      const mcpInit = await fetch(`${baseUrl}/mcp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2025-06-18',
            capabilities: {},
            clientInfo: { name: 'http-verifier', version: '1.0' },
          },
        }),
      });
      assert.equal(mcpInit.status, 200);
      const { result } = await mcpInit.json();
      assert.equal(result.protocolVersion, '2025-06-18');
      assert.deepEqual(result.serverInfo, { name: 'opentv', version: health.version });
      const sessionId = mcpInit.headers.get('mcp-session-id');
      assert.ok(sessionId, 'Expected Mcp-Session-Id header');

      const mcpHeaders = {
        'Content-Type': 'application/json',
        'Mcp-Session-Id': sessionId,
      };

      const notif = await fetch(`${baseUrl}/mcp`, {
        method: 'POST',
        headers: mcpHeaders,
        body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
      });
      assert.equal(notif.status, 202);

      const toolsRes = await fetch(`${baseUrl}/mcp`, {
        method: 'POST',
        headers: mcpHeaders,
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
      });
      const toolsJson = (await toolsRes.json()) as JsonRpcResponse;
      assert.deepEqual(toolContract(toolsJson.result?.tools ?? []), publishedTools);

      // Verify templateStore passthrough in handleMcpHttp
      const listTplRes = await fetch(`${baseUrl}/mcp`, {
        method: 'POST',
        headers: mcpHeaders,
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 20,
          method: 'tools/call',
          params: { name: 'opentv_list_templates', arguments: { category: 'custom' } },
        }),
      });
      const listTplJson = (await listTplRes.json()) as JsonRpcResponse;
      assert.equal(listTplJson.error, undefined);
      assert.ok(!listTplJson.result?.isError, `Expected opentv_list_templates to succeed: ${JSON.stringify(listTplJson.result)}`);
      const tplPayload = JSON.parse(listTplJson.result.content[0].text) as {
        templates: Array<{ id: string; name: string }>;
      };
      assert.ok(
        tplPayload.templates.some((t) => t.id === savedCustomTpl.id),
        'Expected HTTP /mcp opentv_list_templates to read custom template from server templateStore',
      );

      const projCall = await fetch(`${baseUrl}/mcp`, {
        method: 'POST',
        headers: mcpHeaders,
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: {
            name: 'opentv_create_project',
            arguments: { name: 'HTTP MCP Project', kind: 'comic-drama', aspectRatio: '16:9' },
          },
        }),
      });
      const projJson = (await projCall.json()) as JsonRpcResponse;
      assert.ok(!projJson.result?.isError);
      const projOut = JSON.parse(projJson.result.content[0].text) as {
        project: { id: string };
        canvas: { id: string; revision?: string };
      };

      const batchCall = await fetch(`${baseUrl}/mcp`, {
        method: 'POST',
        headers: mcpHeaders,
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 4,
          method: 'tools/call',
          params: {
            name: 'opentv_batch_build_workflow',
            arguments: {
              projectId: projOut.project.id,
              canvasId: projOut.canvas.id,
              nodes: [
                { key: 'script', type: 'text', label: '脚本', prompt: '长安城赛博夜市' },
                { key: 'img', type: 'image', label: '分镜图', model: 'google/nano-banana-3/text-to-image' },
              ],
              edges: [{ sourceKey: 'script', targetKey: 'img' }],
            },
          },
        }),
      });
      const batchJson = (await batchCall.json()) as JsonRpcResponse;
      assert.equal(batchJson.error, undefined);
      assert.ok(
        !batchJson.result?.isError,
        `opentv_batch_build_workflow must not return isError: ${JSON.stringify(batchJson.result)}`,
      );
      const batchOut = JSON.parse(batchJson.result.content[0].text) as {
        addedNodeCount: number;
        addedEdgeCount: number;
        canvasRevision: string;
        canvas: { nodes: Array<{ id: string }>; edges: Array<{ source: string; target: string }> };
      };
      assert.equal(batchOut.addedNodeCount, 2);
      assert.equal(batchOut.addedEdgeCount, 1);
      assert.equal(batchOut.canvas.nodes.length, 2);
      assert.equal(batchOut.canvas.edges.length, 1);
      assert.match(batchOut.canvasRevision, CANVAS_REVISION_PATTERN);

      // Verify persisted canvas & 64-char SHA-256 optimistic concurrency lock
      const getCanvasCall = await fetch(`${baseUrl}/mcp`, {
        method: 'POST',
        headers: mcpHeaders,
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 5,
          method: 'tools/call',
          params: {
            name: 'opentv_get_canvas',
            arguments: { projectId: projOut.project.id, canvasId: projOut.canvas.id },
          },
        }),
      });
      const getCanvasJson = (await getCanvasCall.json()) as JsonRpcResponse;
      assert.ok(!getCanvasJson.result?.isError);
      const canvasSnapshot = JSON.parse(getCanvasJson.result.content[0].text) as {
        canvasRevision: string;
        canvas: { nodes: unknown[]; edges: unknown[] };
      };
      assert.equal(canvasSnapshot.canvas.nodes.length, 2);
      assert.equal(canvasSnapshot.canvas.edges.length, 1);
      assert.equal(canvasSnapshot.canvasRevision, batchOut.canvasRevision);

      // Write with valid expectedRevision succeeds and advances revision
      const addWithRev = await fetch(`${baseUrl}/mcp`, {
        method: 'POST',
        headers: mcpHeaders,
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 6,
          method: 'tools/call',
          params: {
            name: 'opentv_add_node',
            arguments: {
              projectId: projOut.project.id,
              canvasId: projOut.canvas.id,
              expectedRevision: canvasSnapshot.canvasRevision,
              type: 'audio',
              label: '旁白配音',
            },
          },
        }),
      });
      const addWithRevJson = (await addWithRev.json()) as JsonRpcResponse;
      assert.ok(!addWithRevJson.result?.isError);
      const addWithRevOut = JSON.parse(addWithRevJson.result.content[0].text) as {
        canvasRevision: string;
        nodeCount: number;
      };
      assert.equal(addWithRevOut.nodeCount, 3);
      assert.notEqual(addWithRevOut.canvasRevision, canvasSnapshot.canvasRevision);

      // Write with stale expectedRevision fails cleanly with CANVAS_REVISION_CONFLICT
      const staleAdd = await fetch(`${baseUrl}/mcp`, {
        method: 'POST',
        headers: mcpHeaders,
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 7,
          method: 'tools/call',
          params: {
            name: 'opentv_add_node',
            arguments: {
              projectId: projOut.project.id,
              canvasId: projOut.canvas.id,
              expectedRevision: canvasSnapshot.canvasRevision,
              type: 'video',
              label: '冲突节点',
            },
          },
        }),
      });
      const staleAddJson = (await staleAdd.json()) as JsonRpcResponse;
      assert.equal(staleAddJson.result?.isError, true);
      assert.equal(staleAddJson.result?.structuredContent?.code, 'CANVAS_REVISION_CONFLICT');
      assert.equal(
        staleAddJson.result?.structuredContent?.currentRevision,
        addWithRevOut.canvasRevision,
      );

      // REST PUT with stale expectedRevision returns 409 Conflict
      const stalePutRes = await fetch(
        `${baseUrl}/api/projects/${projOut.project.id}/canvases/${projOut.canvas.id}`,
        {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            name: 'Stale Rename',
            expectedRevision: canvasSnapshot.canvasRevision,
          }),
        },
      );
      assert.equal(stalePutRes.status, 409);
      const stalePutJson = (await stalePutRes.json()) as { code?: string };
      assert.equal(stalePutJson.code, 'CANVAS_REVISION_CONFLICT');

      // REST PUT with valid weak If-Match ETag header succeeds
      const weakEtagPutRes = await fetch(
        `${baseUrl}/api/projects/${projOut.project.id}/canvases/${projOut.canvas.id}`,
        {
          method: 'PUT',
          headers: {
            'Content-Type': 'application/json',
            'If-Match': `W/"${addWithRevOut.canvasRevision}"`,
          },
          body: JSON.stringify({ name: 'Renamed With Weak ETag' }),
        },
      );
      assert.equal(weakEtagPutRes.status, 200);

      // Parallel CAS race: exactly one succeeds, one gets CanvasRevisionConflictError
      const latestCanvas = await handle.store.getCanvas(projOut.project.id, projOut.canvas.id);
      const raceResults = await Promise.allSettled([
        handle.store.addNode(
          projOut.project.id,
          projOut.canvas.id,
          { type: 'text', data: { label: 'Race A' } },
          { expectedRevision: latestCanvas.revision },
        ),
        handle.store.addNode(
          projOut.project.id,
          projOut.canvas.id,
          { type: 'text', data: { label: 'Race B' } },
          { expectedRevision: latestCanvas.revision },
        ),
      ]);
      const fulfilled = raceResults.filter((r) => r.status === 'fulfilled');
      const rejected = raceResults.filter((r) => r.status === 'rejected') as PromiseRejectedResult[];
      assert.equal(fulfilled.length, 1);
      assert.equal(rejected.length, 1);
      assert.equal((rejected[0].reason as { code?: string }).code, 'CANVAS_REVISION_CONFLICT');

      // POST /api/mcp/check SSRF & Content-Type guard
      const ssrfRes = await fetch(`${baseUrl}/api/mcp/check`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'http', endpoint: 'http://169.254.169.254/mcp' }),
      });
      assert.equal(ssrfRes.status, 400);

      const nonJsonRes = await fetch(`${baseUrl}/api/mcp/check`, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain' },
        body: JSON.stringify({ mode: 'http' }),
      });
      assert.equal(nonJsonRes.status, 415);

      // POST /api/mcp/check real handshake endpoint (HTTP + Stdio)
      const checkApiRes = await fetch(`${baseUrl}/api/mcp/check`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'both' }),
      });
      assert.equal(checkApiRes.status, 200);
      const checkApiJson = (await checkApiRes.json()) as {
        ok: boolean;
        http?: { ok: boolean; toolCount?: number };
        stdio?: { ok: boolean; toolCount?: number };
      };
      assert.equal(checkApiJson.ok, true);
      assert.equal(checkApiJson.http?.ok, true);
      assert.equal(checkApiJson.stdio?.ok, true);
      assert.ok((checkApiJson.http?.toolCount ?? 0) >= 22);
      assert.ok((checkApiJson.stdio?.toolCount ?? 0) >= 22);

      // 3. Local agent discovery (`codex`, `agy`, `claude`)
      const agentsRes = await fetch(`${baseUrl}/api/agents?refresh=true`);
      assert.equal(agentsRes.status, 200);
      const agentsJson = (await agentsRes.json()) as {
        agents: Array<{
          id: string;
          bin: string;
          installed: boolean;
          supportsMcp: boolean;
          models: string[];
        }>;
      };
      const agentMap = new Map(agentsJson.agents.map((a) => [a.id, a]));
      for (const agentId of ['codex', 'agy', 'claude'] as const) {
        const entry = agentMap.get(agentId);
        assert.ok(entry, `${agentId} should be listed in local agent discovery`);
        assert.ok(typeof entry.bin === 'string' && entry.bin.length > 0, `${agentId} should report binary name or path`);
        assert.equal(typeof entry.installed, 'boolean', `${agentId}.installed should be a boolean`);
        assert.equal(entry.supportsMcp, true, `${agentId} should advertise MCP support`);
        assert.ok(Array.isArray(entry.models) && entry.models.length > 0, `${agentId} should expose default models`);
      }

      // 4. Upload synthetic generated media + verify HTTP /stitch endpoint produces valid MP4
      const { ffmpeg } = await resolveMediaBinaries();
      assert.ok(ffmpeg);
      const tmpMediaDir = await makeTempDir('opentv-http-media-');
      const clipPath = path.join(tmpMediaDir, 'clip.mp4');
      const wavPath = path.join(tmpMediaDir, 'voice.wav');

      await execFileAsync(ffmpeg, [
        '-y',
        '-f', 'lavfi',
        '-i', 'color=c=#203050:s=1280x720:d=1.2:r=24',
        ...await videoEncoderArgs(ffmpeg, 1280, 720, 24),
        '-pix_fmt', 'yuv420p',
        clipPath,
      ]);
      await execFileAsync(ffmpeg, [
        '-y',
        '-f', 'lavfi',
        '-i', 'sine=frequency=520:duration=1.2',
        wavPath,
      ]);

      const clipUploadRes = await fetch(`${baseUrl}/api/projects/${projOut.project.id}/assets?wait=1`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          filename: 'shot-1.mp4',
          kind: 'video',
          category: 'video',
          dataBase64: (await readFile(clipPath)).toString('base64'),
        }),
      });
      assert.equal(clipUploadRes.status, 201);
      const uploadedClip = (await clipUploadRes.json()) as { asset: { relativePath: string } };

      const audioUploadRes = await fetch(`${baseUrl}/api/projects/${projOut.project.id}/assets?wait=1`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          filename: 'vo-1.wav',
          kind: 'audio',
          category: 'audio',
          role: 'voiceover',
          dataBase64: (await readFile(wavPath)).toString('base64'),
        }),
      });
      assert.equal(audioUploadRes.status, 201);
      const uploadedAudio = (await audioUploadRes.json()) as { asset: { relativePath: string } };

      const stitchRes = await fetch(
        `${baseUrl}/api/projects/${projOut.project.id}/canvases/${projOut.canvas.id}/stitch?wait=1`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            clipPaths: [uploadedClip.asset.relativePath],
            audioPaths: [uploadedAudio.asset.relativePath],
            aspectRatio: '16:9',
            outputName: 'final-stage-c.mp4',
          }),
        },
      );
      assert.equal(stitchRes.status, 200);
      const stitched = (await stitchRes.json()) as {
        asset: { relativePath: string; url: string };
      };
      assert.ok(stitched.asset.relativePath.endsWith('final-stage-c.mp4'));

      const absStitched = await handle.store.resolveAssetAbsolutePath(
        projOut.project.id,
        stitched.asset.relativePath,
      );
      assert.ok(existsSync(absStitched));
      const probed = await probeMedia(absStitched);
      assert.equal(probed.hasVideo, true);
      assert.equal(probed.hasAudio, true);
      assert.equal(probed.videoCodec, 'h264');
      assert.equal(probed.audioCodec, 'aac');
      assert.ok(probed.durationSec >= 1.0);

      const asyncStitch = await fetch(
        `${baseUrl}/api/projects/${projOut.project.id}/canvases/${projOut.canvas.id}/stitch`,
        { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ clipPaths: [uploadedClip.asset.relativePath] }) },
      );
      assert.equal(asyncStitch.status, 202);
      const { jobId } = await asyncStitch.json() as { jobId: string };
      const completed = await poll<{ job: WorkflowJob; asset: { relativePath: string } }>(baseUrl, { id: jobId, projectId: projOut.project.id });
      assert.equal(completed.job.id, jobId);
      assert.match(completed.asset.relativePath, /\.mp4$/);
    } finally {
      await handle.close();
    }
  });

  it('prefers fixed sidecar port with fallback and manages runtime.json ownership', async () => {
    const blocker = net.createServer();
    const occupiedPort = await new Promise<number>((resolve, reject) => {
      blocker.once('error', reject);
      blocker.listen(0, '127.0.0.1', () => {
        const addr = blocker.address();
        if (!addr || typeof addr === 'string') {
          reject(new Error('Expected numeric port'));
          return;
        }
        resolve(addr.port);
      });
    });

    try {
      const fallback = await resolvePreferredPort('127.0.0.1', occupiedPort);
      assert.equal(fallback.usedPreferred, false);
      assert.notEqual(fallback.port, occupiedPort);
      assert.ok(fallback.port > 0);
    } finally {
      await new Promise<void>((resolve) => blocker.close(() => resolve()));
    }

    const preferred = await resolvePreferredPort('127.0.0.1', occupiedPort);
    assert.equal(preferred.usedPreferred, true);
    assert.equal(preferred.port, occupiedPort);

    const tmpRuntimeDir = await makeTempDir('opentv-runtime-');
    const runtimeFile = path.join(tmpRuntimeDir, 'runtime.json');
    await writeRuntimeState(
      {
        pid: 424242,
        port: 41730,
        host: '127.0.0.1',
        origin: 'http://127.0.0.1:41730',
        mcpUrl: 'http://127.0.0.1:41730/mcp',
        projectsDir: tmpRuntimeDir,
        version: '0.1.0',
        startedAt: new Date().toISOString(),
        managedBy: 'desktop-sidecar',
      },
      runtimeFile,
    );
    const loaded = await readRuntimeState(runtimeFile);
    assert.equal(loaded?.port, 41730);
    assert.equal(loaded?.mcpUrl, 'http://127.0.0.1:41730/mcp');
    assert.equal(await clearRuntimeStateIfOwned(999999, runtimeFile), false);
    assert.equal(existsSync(runtimeFile), true);
    assert.equal(await clearRuntimeStateIfOwned(424242, runtimeFile), true);
    assert.equal(existsSync(runtimeFile), false);
  });

  it('aligns native Agent tools and auto-mounts MCP for codex, claude, and agy CLIs', async () => {
    const toolNames = new Set(NATIVE_AGENT_TOOLS.map((t) => t.function.name));
    for (const required of [
      'delete_node',
      'disconnect_nodes',
      'batch_build_workflow',
      'extract_entities',
      'list_templates',
      'instantiate_template',
      'cancel_job',
    ]) {
      assert.ok(toolNames.has(required), `Missing native agent tool: ${required}`);
    }

    const projectsDir = await makeTempDir('opentv-native-tools-');
    const tplPath = path.join(projectsDir, '.templates.json');
    const store = new ProjectStore(projectsDir);
    const templateStore = new TemplateStore(tplPath);
    const customTpl = await templateStore.saveTemplate({
      name: 'Native Agent Custom Template',
      description: 'Test template for native agent parity',
      category: 'custom',
      aspectRatio: '9:16',
      tags: ['test'],
      nodes: [
        {
          id: 'n1',
          type: 'text',
          position: { x: 0, y: 0 },
          data: { label: 'Script', nodeType: 'text', status: 'idle', prompt: 'Test' },
        },
      ],
      edges: [],
    });

    const { project, canvas } = await store.createProject({ name: 'Native Parity Test' });
    const runtime = new AgentRuntime({ projectStore: store, templateStore });
    const session = await runtime.createSession(project.id, { canvasId: canvas.id, mode: 'auto' });

    const batchRes = (await runtime.executeNativeTool(session, 'batch_build_workflow', {
      nodes: [
        { key: 's1', type: 'text', label: 'Script', prompt: 'Opening scene' },
        { key: 'i1', type: 'image', label: 'Frame' },
      ],
      edges: [{ sourceKey: 's1', targetKey: 'i1' }],
    })) as { createdNodeIds: string[]; createdEdges: string[]; canvasRevision: string };
    assert.equal(batchRes.createdNodeIds.length, 2);
    assert.equal(batchRes.createdEdges.length, 1);
    assert.match(batchRes.canvasRevision, CANVAS_REVISION_PATTERN);

    const discRes = (await runtime.executeNativeTool(session, 'disconnect_nodes', {
      edgeId: batchRes.createdEdges[0],
    })) as { ok: boolean; edgeCount: number };
    assert.equal(discRes.ok, true);
    assert.equal(discRes.edgeCount, 0);

    const delRes = (await runtime.executeNativeTool(session, 'delete_node', {
      nodeId: batchRes.createdNodeIds[1],
    })) as { ok: boolean; nodeCount: number };
    assert.equal(delRes.ok, true);
    assert.equal(delRes.nodeCount, 1);

    const tplListRes = (await runtime.executeNativeTool(session, 'list_templates', {
      category: 'custom',
    })) as { templates: Array<{ id: string }> };
    assert.ok(tplListRes.templates.some((t) => t.id === customTpl.id));

    const instRes = (await runtime.executeNativeTool(session, 'instantiate_template', {
      templateId: customTpl.id,
      name: 'From Template',
    })) as { canvasId: string; nodeCount: number };
    assert.ok(instRes.canvasId);
    assert.equal(instRes.nodeCount, 1);

    // Plan mode blocks mutations but allows list_templates
    const planSession = { ...session, mode: 'plan' as const };
    const planBlocked = (await runtime.executeNativeTool(planSession, 'delete_node', {
      nodeId: batchRes.createdNodeIds[0],
    })) as { error?: string };
    assert.match(planBlocked.error ?? '', /plan/i);
    const planAllowed = (await runtime.executeNativeTool(planSession, 'list_templates', {})) as {
      totalCount: number;
    };
    assert.ok(planAllowed.totalCount >= 1);

    // CLI auto-MCP mounting assertions
    const mcpUrl = 'http://127.0.0.1:41730/mcp';
    const codexInv = buildLocalCliInvocation({
      agentId: 'codex',
      mode: 'auto',
      projectRootDir: project.rootDir,
      instructions: 'inst',
      latestUserMsg: 'hi',
      mcpUrl,
    });
    assert.ok(codexInv.args.includes(`mcp_servers.opentv_session.url=${JSON.stringify(mcpUrl)}`));
    assert.ok(codexInv.args.includes('mcp_servers.opentv_session.tool_timeout_sec=1200'));

    // Read-only plan mode must NOT mount mutating OpenTV MCP servers
    const codexPlan = buildLocalCliInvocation({
      agentId: 'codex',
      mode: 'plan',
      projectRootDir: project.rootDir,
      instructions: 'inst',
      latestUserMsg: 'hi',
      mcpUrl,
    });
    assert.equal(
      codexPlan.args.some((a) => a.includes('mcp_servers.opentv')),
      false,
    );

    const claudeInv = buildLocalCliInvocation({
      agentId: 'claude',
      mode: 'auto',
      projectRootDir: project.rootDir,
      instructions: 'inst',
      latestUserMsg: 'hi',
      mcpUrl,
    });
    const mcpFlagIdx = claudeInv.args.indexOf('--mcp-config');
    assert.ok(mcpFlagIdx >= 0, 'Expected claude invocation to include --mcp-config');
    const claudeMcpJson = JSON.parse(claudeInv.args[mcpFlagIdx + 1]) as {
      mcpServers: { opentv: { type: string; url: string } };
    };
    assert.equal(claudeMcpJson.mcpServers.opentv.type, 'http');
    assert.equal(claudeMcpJson.mcpServers.opentv.url, mcpUrl);

    const agyInv = buildLocalCliInvocation({
      agentId: 'agy',
      mode: 'auto',
      projectRootDir: project.rootDir,
      instructions: 'inst',
      latestUserMsg: 'hi',
      mcpUrl,
    });
    assert.equal(agyInv.requiresAgyMcpPlugin, true);
    assert.equal(agyInv.env.OPENTV_MCP_URL, mcpUrl);

    const agyPlan = buildLocalCliInvocation({
      agentId: 'agy',
      mode: 'plan',
      projectRootDir: project.rootDir,
      instructions: 'inst',
      latestUserMsg: 'hi',
      mcpUrl,
    });
    assert.equal(agyPlan.requiresAgyMcpPlugin, false);

    // linkFolder attaches a valid 64-char SHA-256 canvas revision
    const linkedDir = await makeTempDir('opentv-linked-rev-');
    const linkedRes = await store.linkFolder(linkedDir, { name: 'Linked Rev Test' });
    assert.match(linkedRes.canvas.revision ?? '', CANVAS_REVISION_PATTERN);

    // Verify agy session plugin staging & clean teardown (preserving sibling plugins)
    const userPluginDir = path.join(project.rootDir, '.agents', 'plugins', 'user-keep');
    await mkdir(userPluginDir, { recursive: true });
    await writeFile(path.join(userPluginDir, 'plugin.json'), '{"name":"user-keep"}\n', 'utf8');
    const staged = await stageAgySessionMcpPlugin(project.rootDir, mcpUrl);
    const stagedMcp = JSON.parse(
      await readFile(path.join(staged.pluginDir, 'mcp_config.json'), 'utf8'),
    ) as { mcpServers: { opentv: { url: string; timeoutSeconds?: number } } };
    assert.equal(stagedMcp.mcpServers.opentv.url, mcpUrl);
    assert.equal(stagedMcp.mcpServers.opentv.timeoutSeconds, 1200);
    await staged.cleanup();
    assert.equal(existsSync(staged.pluginDir), false);
    assert.equal(existsSync(userPluginDir), true);
  });

  it('sets up managed launcher & host configs safely and passes real doctor handshake with redaction', async () => {
    const tmpRoot = await makeTempDir('opentv-hosts-');
    const home = path.join(tmpRoot, 'opentv-home');
    const projectsDir = path.join(tmpRoot, 'projects');
    const fakeUserHome = path.join(tmpRoot, 'user-home');
    const skillsDir = path.join(tmpRoot, 'skills-out');
    const isolatedEnv: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: fakeUserHome,
      USERPROFILE: fakeUserHome,
      OPENTV_HOME: home,
      CODEX_HOME: path.join(fakeUserHome, '.codex'),
      CLAUDE_CONFIG_DIR: path.join(fakeUserHome, '.claude'),
      AGY_CONFIG_DIR: path.join(fakeUserHome, '.gemini', 'config'),
      CURSOR_CONFIG_DIR: path.join(fakeUserHome, '.cursor'),
      OPENCODE_CONFIG_DIR: path.join(fakeUserHome, '.config', 'opencode'),
    };

    // Pre-populate unrelated codex & claude entries to verify preservation
    await mkdir(isolatedEnv.CODEX_HOME!, { recursive: true });
    await writeFile(
      path.join(isolatedEnv.CODEX_HOME!, 'config.toml'),
      'model = "gpt-5"\n\n[mcp_servers.other]\nurl = "http://127.0.0.1:9999/mcp"\n',
      'utf8',
    );
    await mkdir(isolatedEnv.CLAUDE_CONFIG_DIR!, { recursive: true });
    await writeFile(
      path.join(isolatedEnv.CLAUDE_CONFIG_DIR!, '.claude.json'),
      JSON.stringify({ mcpServers: { other: { type: 'http', url: 'http://127.0.0.1:8888/mcp' } } }),
      'utf8',
    );

    const codexRes = await setupMcpHost({
      host: 'codex',
      home,
      projectsDir,
      skillsDirectory: skillsDir,
      installSkills: true,
      env: isolatedEnv,
    });
    assert.equal(codexRes.ok, true);
    assert.ok(existsSync(codexRes.launcherPath));
    assert.ok(codexRes.installedSkills.includes('opentv-director'));
    const codexToml = await readFile(codexRes.configFile!, 'utf8');
    assert.ok(codexToml.includes('[mcp_servers.other]'));
    assert.ok(codexToml.includes('[mcp_servers.opentv]'));
    assert.ok(codexToml.includes('run-mcp.mjs'));
    assert.ok(codexToml.includes('tool_timeout_sec = 1200'));

    const claudeRes = await setupMcpHost({
      host: 'claude-code',
      home,
      projectsDir,
      env: isolatedEnv,
    });
    assert.equal(claudeRes.adapter, 'claude');
    const claudeJson = JSON.parse(await readFile(claudeRes.configFile!, 'utf8')) as {
      mcpServers: Record<string, any>;
    };
    assert.ok(claudeJson.mcpServers.other);
    assert.equal(claudeJson.mcpServers.opentv.type, 'stdio');
    assert.deepEqual(claudeJson.mcpServers.opentv.args, [codexRes.launcherPath]);

    const agyRes = await setupMcpHost({
      host: 'antigravity',
      home,
      projectsDir,
      env: isolatedEnv,
    });
    assert.equal(agyRes.adapter, 'agy');
    const agyJson = JSON.parse(await readFile(agyRes.configFile!, 'utf8')) as {
      mcpServers: Record<string, any>;
    };
    assert.deepEqual(agyJson.mcpServers.opentv.args, [codexRes.launcherPath]);
    assert.equal(agyJson.mcpServers.opentv.timeoutSeconds, 1200);

    const genericRes = await setupMcpHost({
      host: 'windsurf',
      home,
      projectsDir,
      env: isolatedEnv,
    });
    assert.equal(genericRes.adapter, 'generic');
    assert.equal(genericRes.registrationMode, 'agent-handoff');
    assert.equal(genericRes.agentRegistration?.serverName, 'opentv');

    // Ownership protection: foreign opentv entry must reject BEFORE mutating launcher or skills
    const foreignHome = path.join(tmpRoot, 'foreign-home');
    const foreignSkills = path.join(tmpRoot, 'foreign-skills');
    const foreignPath = path.join(tmpRoot, 'foreign-claude.json');
    await writeFile(
      foreignPath,
      JSON.stringify({ mcpServers: { opentv: { command: '/usr/local/bin/custom-tv', args: [] } } }),
      'utf8',
    );
    await assert.rejects(
      () =>
        setupMcpHost({
          host: 'claude',
          home: foreignHome,
          projectsDir,
          configFile: foreignPath,
          skillsDirectory: foreignSkills,
          installSkills: true,
          env: isolatedEnv,
        }),
      /not owned by this installation/i,
    );
    assert.equal(existsSync(path.join(foreignHome, 'run-mcp.mjs')), false);
    assert.equal(existsSync(foreignSkills), false);

    // Codex TOML edge cases: empty header before sibling section, EOF without newline, quoted header + .env cleanup
    const emptyHeaderToml = '[mcp_servers.opentv]\n[mcp_servers.other]\nurl = "http://127.0.0.1:9999/mcp"\n';
    const updatedEmpty = upsertCodexTomlSection(emptyHeaderToml, 'opentv', {
      type: 'http',
      url: 'http://127.0.0.1:41730/mcp',
    });
    assert.ok(updatedEmpty.includes('[mcp_servers.other]'));
    assert.ok(updatedEmpty.includes('url = "http://127.0.0.1:9999/mcp"'));
    assert.equal((updatedEmpty.match(/\[mcp_servers\.opentv\]/g) ?? []).length, 1);

    const eofHeaderToml = '[mcp_servers.other]\nurl = "x"\n[mcp_servers."opentv"]\ncommand = "node"\n[mcp_servers.opentv.env]\nFOO = "1"';
    const switchedHttp = upsertCodexTomlSection(eofHeaderToml, 'opentv', {
      type: 'http',
      url: 'http://127.0.0.1:41730/mcp',
    });
    assert.ok(switchedHttp.includes('[mcp_servers.other]'));
    assert.equal(switchedHttp.includes('[mcp_servers.opentv.env]'), false);
    assert.equal((switchedHttp.match(/\[mcp_servers\.opentv\]/g) ?? []).length, 1);

    // Windows path ownership matching works despite backslash escaping
    const winLauncher = 'C:\\Users\\you\\.opentv\\run-mcp.mjs';
    assert.equal(
      isOwnedEntry(
        { command: 'C:\\Program Files\\nodejs\\node.exe', args: [winLauncher] },
        undefined,
        winLauncher,
        'http://127.0.0.1:41730/mcp',
        'C:\\Users\\you\\opentv',
      ),
      true,
    );
    assert.equal(
      isOwnedEntry(
        `[mcp_servers.opentv]\ncommand = "node"\nargs = [${JSON.stringify(winLauncher)}]`,
        undefined,
        winLauncher,
        'http://127.0.0.1:41730/mcp',
        'C:\\Users\\you\\opentv',
      ),
      true,
    );

    // Electron runtime fallback includes explicit ELECTRON_RUN_AS_NODE=1 when no system node is found
    const electronFallback = resolveExternalNodeRuntime({
      isElectron: true,
      execPath: `/Applications/${BRAND.internal.macBundleBaseName}.app/Contents/Frameworks/${CURRENT_MAC_HELPER}.app/Contents/MacOS/${CURRENT_MAC_HELPER}`,
      env: { PATH: '/nonexistent-dir-only' },
      platform: 'win32',
    });
    assert.equal(electronFallback.env?.ELECTRON_RUN_AS_NODE, '1');

    // Real stdio handshake against the generated managed launcher!
    const probe = await checkStdioMcpTransport(codexRes.transportConfig as any);
    assert.equal(probe.ok, true, `Managed launcher handshake failed: ${probe.error}`);
    assert.equal(probe.serverName, 'opentv');
    assert.ok((probe.toolCount ?? 0) >= 28);
    assert.ok((probe.resourceCount ?? 0) >= 4);

    // Secret redaction check
    const rawErr = 'Failed with Bearer sk-secret-999 and ATLASCLOUD_API_KEY=apikey-1234567890abcdef';
    const redacted = redactSecrets(rawErr, { ATLASCLOUD_API_KEY: 'apikey-1234567890abcdef' });
    assert.ok(!redacted.includes('sk-secret-999'));
    assert.ok(!redacted.includes('apikey-1234567890abcdef'));
    assert.ok(redacted.includes('[redacted]'));

    // HTTP probe against closed port fails cleanly with redacted error
    const deadHttp = await checkHttpMcpEndpoint('http://127.0.0.1:1/mcp', { timeoutMs: 1_500 });
    assert.equal(deadHttp.ok, false);
    assert.equal(deadHttp.code, 'MCP_HTTP_UNREACHABLE');
  });

  it('supports the 6 headless MCP tools (doctor, get_node, import_asset, jobs, inspect_media) & model inputContract', async () => {
    const tmpRoot = await makeTempDir('opentv-headless-mcp-');
    const projectsDir = path.join(tmpRoot, 'projects');
    const configPath = path.join(tmpRoot, 'config.json');
    const templatesPath = path.join(tmpRoot, 'templates.json');
    const handle = await createServer({
      port: 0,
      host: '127.0.0.1',
      projectsDir,
      configPath,
      templatesPath,
      skills: { homeDir: path.join(tmpRoot, 'opentv-home'), sourceMode: 'repository' },
      enableWatcher: false,
    });

    try {
      const { url } = await handle.listen(0, '127.0.0.1');

      // 1. /api/mcp/config returns the published tool catalog, 5 resources, and expanded hosts
      const cfgRes = await fetch(`${url}/api/mcp/config`);
      assert.equal(cfgRes.status, 200);
      const cfg = (await cfgRes.json()) as {
        recommendedTimeoutSec: number;
        clients: Array<{ id: string; hostId: string }>;
        tools: Array<{ name: string; category: string }>;
        resources: Array<{ uri: string }>;
      };
      assert.equal(cfg.recommendedTimeoutSec, 1200);
      assert.equal(cfg.tools.length, Object.keys(publishedTools).length);
      assert.ok(cfg.resources.length >= 18, `Expected >= 18 MCP resources (catalog skills + static resources), got ${cfg.resources.length}`);
      assert.ok(
        cfg.resources.some((r) => r.uri === 'opentv://skills/drama-adaptation'),
        'Expected opentv://skills/drama-adaptation MCP resource',
      );
      assert.ok(cfg.resources.some((r) => r.uri === 'opentv://skills/director'));
      assert.ok(cfg.resources.some((r) => r.uri === 'opentv://skills/sculta-3d'));
      const clientIds = new Set(cfg.clients.map((c) => c.id));
      for (const expectedClient of ['codex', 'claude-code', 'antigravity', 'cursor', 'claude-desktop', 'vscode', 'dsh', 'opencode', 'workbuddy', 'chatgpt']) {
        assert.ok(clientIds.has(expectedClient), `Expected MCP client config for ${expectedClient}`);
      }
      assert.equal(clientIds.has('deepseek'), false, 'Duplicate deepseek tab should be unified under dsh');
      const toolCat = new Map(cfg.tools.map((t) => [t.name, t.category]));
      assert.equal(toolCat.get('opentv_account_login'), 'project');
      assert.equal(toolCat.get('opentv_account_status'), 'project');
      assert.equal(toolCat.get('opentv_open_preview'), 'project');
      assert.equal(toolCat.get('opentv_local_h3_status'), 'execution');
      assert.equal(toolCat.get('opentv_build_3d_sculta'), 'asset');
      assert.equal(toolCat.get('opentv_render_3d_views'), 'asset');
      assert.equal(toolCat.get('opentv_stage_update'), 'canvas');

      const mcpCall = async (toolName: string, args: Record<string, unknown>) => {
        const res = await fetch(`${url}/mcp`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json, text/event-stream',
          },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: randomUUID(),
            method: 'tools/call',
            params: { name: toolName, arguments: args },
          }),
        });
        assert.equal(res.status, 200);
        const body = (await res.json()) as {
          result?: { isError?: boolean; structuredContent?: Record<string, any> };
        };
        return body.result!;
      };

      // 2. opentv_doctor returns sanitized environment & workspace readiness
      const docCall = await mcpCall('opentv_doctor', { includeModelsSummary: true });
      assert.notEqual(docCall.isError, true);
      const doc = docCall.structuredContent!;
      assert.equal(doc.ok, true);
      assert.equal(doc.server.version, healthVersion());
      assert.equal(doc.mcp.toolCount, cfg.tools.length);
      assert.equal(doc.mcp.resourceCount, cfg.resources.length);
      assert.ok(doc.mcp.resourceCount >= 6);
      assert.equal(doc.mcp.recommendedTimeoutSec, 1200);
      assert.equal(typeof doc.media.ffmpegAvailable, 'boolean');
      assert.ok((doc.modelsSummary?.catalogTotal ?? 0) > 0);
      assert.equal(
        (doc.modelsSummary?.total ?? 0) + (doc.modelsSummary?.unavailable ?? 0),
        doc.modelsSummary?.catalogTotal,
      );
      for (const p of doc.providers as Array<Record<string, unknown>>) {
        assert.equal('apiKey' in p, false, 'opentv_doctor must never leak apiKey');
      }

      // 3. opentv_list_models returns inputContract & filters by capabilities
      const modelsCall = await mcpCall('opentv_list_models', {
        modality: 'video',
        supportsReferenceImages: true,
        limit: 10,
      });
      assert.notEqual(modelsCall.isError, true);
      const videoModels = modelsCall.structuredContent!.models as Array<any>;
      assert.ok(videoModels.length > 0);
      assert.equal(typeof videoModels[0].available, 'boolean');
      assert.equal(videoModels[0].inputContract.supportsReferenceImages, true);
      assert.equal(videoModels[0].inputContract.modality, 'video');

      // 4. Create project + canvas + synthetic video file for import & inspect_media
      const created = await mcpCall('opentv_create_project', { name: 'Headless Parity Project' });
      const projectId = created.structuredContent!.project.id as string;
      const canvasId = created.structuredContent!.canvas.id as string;
      assert.equal(typeof created.structuredContent!.studioUrl, 'string');
      assert.ok((created.structuredContent!.studioUrl as string).includes(`/projects/${projectId}/canvas`));

      // 4b. opentv_open_preview returns deep-link studioUrl and emits studio:open without spawning OS browser in test context
      const previewNoSub = await mcpCall('opentv_open_preview', {
        projectId,
        canvasId,
        view: 'canvas',
      });
      assert.notEqual(previewNoSub.isError, true);
      assert.equal(previewNoSub.structuredContent!.ok, true);
      assert.equal(previewNoSub.structuredContent!.mode, 'url-only');
      assert.equal(previewNoSub.structuredContent!.activeClients, 0);
      assert.ok((previewNoSub.structuredContent!.studioUrl as string).includes(`/projects/${projectId}/canvas`));
      assert.ok((previewNoSub.structuredContent!.studioUrl as string).includes(`canvasId=${canvasId}`));

      const receivedStudioOpen: Array<{ projectId?: string; canvasId?: string; view?: string }> = [];
      const unsubPreview = eventBus.subscribe((ev) => {
        if (ev.type === 'studio:open') {
          receivedStudioOpen.push({
            projectId: ev.projectId,
            canvasId: ev.canvasId,
            view: (ev.payload as { view?: string } | undefined)?.view,
          });
        }
      });
      try {
        const previewWithSub = await mcpCall('opentv_open_preview', {
          projectId,
          canvasId,
          view: 'canvas',
        });
        assert.notEqual(previewWithSub.isError, true);
        assert.equal(previewWithSub.structuredContent!.ok, true);
        assert.equal(previewWithSub.structuredContent!.mode, 'in-place-sse');
        assert.equal(previewWithSub.structuredContent!.activeClients, 1);
        assert.equal(receivedStudioOpen.length, 1);
        assert.equal(receivedStudioOpen[0]?.projectId, projectId);
        assert.equal(receivedStudioOpen[0]?.canvasId, canvasId);
        assert.equal(receivedStudioOpen[0]?.view, 'canvas');
      } finally {
        unsubPreview();
      }

      const { ffmpeg } = await resolveMediaBinaries();
      assert.ok(ffmpeg, 'ffmpeg must be available for headless media test');
      const syntheticMp4 = path.join(tmpRoot, 'sample-clip.mp4');
      await execFileAsync(ffmpeg, [
        '-y',
        '-f',
        'lavfi',
        '-i',
        'color=c=0x1e293b:s=320x180:d=1.2:r=24',
        '-f',
        'lavfi',
        '-i',
        'sine=frequency=440:duration=1.2',
        ...await videoEncoderArgs(ffmpeg, 320, 180, 24),
        '-pix_fmt',
        'yuv420p',
        '-c:a',
        'aac',
        '-shortest',
        syntheticMp4,
      ]);

      // 5. opentv_import_asset copies local MP4 & spawns pre-populated media node
      const imported = await mcpCall('opentv_import_asset', {
        projectId,
        canvasId,
        sourcePath: syntheticMp4,
        category: 'video',
        role: 'clip',
        createNode: true,
        nodeLabel: 'Imported Clip',
      });
      assert.notEqual(imported.isError, true);
      const importedNode = imported.structuredContent!.node as { id: string };
      const importedAsset = imported.structuredContent!.asset as { relativePath: string; kind: string };
      assert.equal(importedAsset.kind, 'video');
      assert.ok(importedNode.id);

      // Importing a video into a coverless project auto-extracts a JPEG first-frame thumbnail cover
      const projectAfterVideo = await handle.store.getProject(projectId);
      assert.ok(
        projectAfterVideo.coverAssetPath?.startsWith('assets/thumbnails/cover-') &&
          projectAfterVideo.coverAssetPath?.endsWith('.jpg'),
        `Expected auto-extracted video poster cover, got ${projectAfterVideo.coverAssetPath}`,
      );

      // Attach existing assetRelativePath onto a second node
      const addedVideo = await mcpCall('opentv_add_node', {
        projectId,
        canvasId,
        type: 'video',
        label: 'Downstream Video',
      });
      const targetNodeId = addedVideo.structuredContent!.node.id as string;
      const attached = await mcpCall('opentv_import_asset', {
        projectId,
        canvasId,
        assetRelativePath: importedAsset.relativePath,
        attachToNodeId: targetNodeId,
        role: 'reference',
      });
      assert.notEqual(attached.isError, true);
      assert.equal(attached.structuredContent!.node.data.inputAssets.length, 1);

      // 6. opentv_get_node reads node details + take switching via opentv_update_node
      await handle.store.updateNode(projectId, canvasId, targetNodeId, {
        data: {
          takeHistory: [
            { id: 'take-1', createdAt: new Date().toISOString(), prompt: 'v1', textContent: 'first take' },
            { id: 'take-2', createdAt: new Date().toISOString(), prompt: 'v2', textContent: 'second take' },
          ],
          activeTakeIndex: 1,
          outputText: 'second take',
        },
      });
      const nodeBefore = await mcpCall('opentv_get_node', {
        projectId,
        canvasId,
        nodeId: targetNodeId,
      });
      assert.notEqual(nodeBefore.isError, true);
      assert.equal(nodeBefore.structuredContent!.takeCount, 2);
      assert.equal(nodeBefore.structuredContent!.activeTakeIndex, 1);

      const switchedTake = await mcpCall('opentv_update_node', {
        projectId,
        canvasId,
        nodeId: targetNodeId,
        expectedRevision: nodeBefore.structuredContent!.canvasRevision,
        activeTakeIndex: 0,
      });
      assert.notEqual(switchedTake.isError, true);
      assert.equal(switchedTake.structuredContent!.node.data.activeTakeIndex, 0);
      assert.equal(switchedTake.structuredContent!.node.data.outputText, 'first take');

      // 7. opentv_inspect_media verifies both relativePath and nodeId outputs via FFprobe
      const inspectedByRel = await mcpCall('opentv_inspect_media', {
        projectId,
        relativePath: importedAsset.relativePath,
      });
      assert.notEqual(inspectedByRel.isError, true);
      assert.equal(inspectedByRel.structuredContent!.ok, true);
      assert.equal(inspectedByRel.structuredContent!.checks.hasVideo, true);
      assert.equal(inspectedByRel.structuredContent!.checks.hasAudio, true);

      const inspectedByNode = await mcpCall('opentv_inspect_media', {
        projectId,
        canvasId,
        nodeId: importedNode.id,
      });
      assert.notEqual(inspectedByNode.isError, true);
      assert.equal(inspectedByNode.structuredContent!.allPlayable, true);
      assert.equal(inspectedByNode.structuredContent!.assetCount, 1);

      // 7b. opentv_analyze_reference extracts shots, frames, audio & portable manifest
      const analyzed = await mcpCall('opentv_analyze_reference', {
        projectId,
        canvasId,
        relativePath: importedAsset.relativePath,
      });
      assert.notEqual(analyzed.isError, true);
      assert.equal(analyzed.structuredContent!.ok, true);
      assert.ok(Number(analyzed.structuredContent!.shotCount) >= 1);
      assert.equal(analyzed.structuredContent!.manifestPath, 'sessions/adaptation/reference-shots.json');
      assert.ok(Array.isArray(analyzed.structuredContent!.shots));
      assert.ok(String(analyzed.structuredContent!.shots[0].frameRelativePath).startsWith('assets/'));

      // 8. opentv_list_jobs & opentv_get_job work cleanly
      const jobsList = await mcpCall('opentv_list_jobs', { projectId });
      assert.notEqual(jobsList.isError, true);
      assert.ok(Array.isArray(jobsList.structuredContent!.jobs));

      const missingJob = await mcpCall('opentv_get_job', { jobId: 'job-nonexistent' });
      assert.notEqual(missingJob.isError, true);
      assert.equal(missingJob.structuredContent!.found, false);

      // 9. Native Agent runtime parity for new tools + plan mode gating
      const nativeNames = new Set(NATIVE_AGENT_TOOLS.map((t) => t.function.name));
      for (const reqTool of ['get_node', 'get_job', 'list_jobs', 'inspect_media', 'import_asset']) {
        assert.ok(nativeNames.has(reqTool), `Missing native tool: ${reqTool}`);
      }
      const sess = await handle.agentRuntime.createSession(projectId, { canvasId, mode: 'plan' });
      const planGetNode = (await handle.agentRuntime.executeNativeTool(sess, 'get_node', {
        nodeId: importedNode.id,
      })) as { node?: { id: string } };
      assert.equal(planGetNode.node?.id, importedNode.id);
      const planBlockedImport = (await handle.agentRuntime.executeNativeTool(sess, 'import_asset', {
        sourcePath: syntheticMp4,
      })) as { error?: string };
      assert.match(planBlockedImport.error ?? '', /plan/i);
    } finally {
      await handle.close();
    }
  });

  it('enforces MCP loopback Origin/Host security, safe asset import/inspect boundaries, and take validation', async () => {
    const tmpRoot = await makeTempDir('opentv-security-mcp-');
    const projectsDir = path.join(tmpRoot, 'projects');
    const configPath = path.join(tmpRoot, 'config.json');
    const templatesPath = path.join(tmpRoot, 'templates.json');
    const handle = await createServer({
      port: 0,
      host: '127.0.0.1',
      projectsDir,
      configPath,
      templatesPath,
      skills: { homeDir: path.join(tmpRoot, 'opentv-home'), sourceMode: 'repository' },
      enableWatcher: false,
    });

    try {
      const { url } = await handle.listen(0, '127.0.0.1');

      // 1. /api/mcp/config exposes per-transport snippets & corrected opencode pathHint
      const cfgRes = await fetch(`${url}/api/mcp/config`);
      assert.equal(cfgRes.status, 200);
      const cfg = (await cfgRes.json()) as {
        clients: Array<{
          id: string;
          pathHint: string;
          stdioConfigText: string;
          httpConfigText: string;
          stdioSetupCommand: string;
          httpSetupCommand: string;
        }>;
      };
      const opencodeClient = cfg.clients.find((c) => c.id === 'opencode');
      assert.equal(opencodeClient?.pathHint, '~/.config/opencode/opencode.json');
      assert.ok(opencodeClient?.stdioConfigText.includes('"type": "local"'));
      assert.ok(opencodeClient?.httpConfigText.includes('"type": "remote"'));
      assert.ok(opencodeClient?.httpSetupCommand.includes('--transport http'));

      // 2. Loopback Origin / Host guards on /mcp (no wildcard CORS)
      const evilPost = await fetch(`${url}/mcp`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: 'https://evil.example',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
      });
      assert.equal(evilPost.status, 403);
      assert.equal(evilPost.headers.get('access-control-allow-origin'), null);

      const evilOptions = await fetch(`${url}/mcp`, {
        method: 'OPTIONS',
        headers: { Origin: 'https://evil.example' },
      });
      assert.equal(evilOptions.status, 403);
      assert.equal(evilOptions.headers.get('access-control-allow-origin'), null);

      const loopbackPost = await fetch(`${url}/mcp`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: url,
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' }),
      });
      assert.equal(loopbackPost.status, 200);
      assert.equal(loopbackPost.headers.get('access-control-allow-origin'), url);
      assert.equal(loopbackPost.headers.get('vary'), 'Origin');

      const badHostResp = await handleMcpHttp(
        new Request('http://evil.example:41730/mcp', {
          method: 'POST',
          headers: {
            Host: 'evil.example:41730',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'ping' }),
        }),
        {
          store: handle.store,
          executor: handle.executor,
          providers: handle.providers,
          templateStore: handle.templateStore,
        },
      );
      assert.equal(badHostResp.status, 403);

      const mcpCall = async (toolName: string, args: Record<string, unknown>) => {
        const res = await fetch(`${url}/mcp`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: randomUUID(),
            method: 'tools/call',
            params: { name: toolName, arguments: args },
          }),
        });
        assert.equal(res.status, 200);
        const body = (await res.json()) as {
          result?: { isError?: boolean; structuredContent?: Record<string, any> };
        };
        return body.result!;
      };

      const created = await mcpCall('opentv_create_project', { name: 'Security Gate Project' });
      const projectId = created.structuredContent!.project.id as string;
      const canvasId = created.structuredContent!.canvas.id as string;
      const project = await handle.store.getProject(projectId);

      // 3. opentv_import_asset rejects relative paths, dotfiles, unsupported extensions, symlinks, and mutually exclusive flags
      const realText = path.join(tmpRoot, 'script.txt');
      await writeFile(realText, 'INT. LAB - NIGHT', 'utf8');
      const dotSecret = path.join(tmpRoot, '.env');
      await writeFile(dotSecret, 'API_KEY=super-secret-value-1234', 'utf8');
      const shellFile = path.join(tmpRoot, 'payload.sh');
      await writeFile(shellFile, '#!/bin/sh\necho hi\n', 'utf8');
      const linkFile = path.join(tmpRoot, 'alias.txt');
      await symlink(realText, linkFile);

      const relReject = await mcpCall('opentv_import_asset', {
        projectId,
        sourcePath: './script.txt',
      });
      assert.equal(relReject.isError, true);

      const dotReject = await mcpCall('opentv_import_asset', {
        projectId,
        sourcePath: dotSecret,
      });
      assert.equal(dotReject.isError, true);

      const extReject = await mcpCall('opentv_import_asset', {
        projectId,
        sourcePath: shellFile,
      });
      assert.equal(extReject.isError, true);

      const symReject = await mcpCall('opentv_import_asset', {
        projectId,
        sourcePath: linkFile,
      });
      assert.equal(symReject.isError, true);

      const addedNode = await mcpCall('opentv_add_node', {
        projectId,
        canvasId,
        type: 'image',
        label: 'Target Node',
      });
      const nodeId = addedNode.structuredContent!.node.id as string;

      const mutualReject = await mcpCall('opentv_import_asset', {
        projectId,
        canvasId,
        sourcePath: realText,
        attachToNodeId: nodeId,
        createNode: true,
      });
      assert.equal(mutualReject.isError, true);

      // Stale expectedRevision must fail cleanly with zero orphan files written
      const assetsBefore = await handle.store.listProjectAssets(projectId);
      const staleRevReject = await mcpCall('opentv_import_asset', {
        projectId,
        canvasId,
        sourcePath: realText,
        attachToNodeId: nodeId,
        expectedRevision: '0'.repeat(64),
      });
      assert.equal(staleRevReject.isError, true);
      assert.equal(staleRevReject.structuredContent?.code, 'CANVAS_REVISION_CONFLICT');
      const assetsAfter = await handle.store.listProjectAssets(projectId);
      assert.equal(assetsAfter.length, assetsBefore.length, 'Failed import must not leave orphan assets');

      // registerExistingAsset rejects directories & resolveAssetAbsolutePath rejects asset symlinks
      await mkdir(path.join(project.rootDir, 'assets', 'images'), { recursive: true });
      await assert.rejects(
        () => handle.store.registerExistingAsset(projectId, 'assets/images'),
        /regular file/i,
      );
      const assetSymlink = path.join(project.rootDir, 'assets', 'images', 'link.png');
      await symlink(dotSecret, assetSymlink);
      await assert.rejects(
        () => handle.store.resolveAssetAbsolutePath(projectId, 'assets/images/link.png'),
        /symbolic link/i,
      );
      await rm(assetSymlink, { force: true });

      // 4. opentv_inspect_media handles corrupted image & missing node output cleanly
      const corruptPng = path.join(project.rootDir, 'assets', 'images', 'corrupt.png');
      await writeFile(corruptPng, Buffer.from('not-a-valid-png-file-at-all'));
      const corruptInspect = await mcpCall('opentv_inspect_media', {
        projectId,
        relativePath: 'assets/images/corrupt.png',
      });
      assert.notEqual(corruptInspect.isError, true);
      assert.equal(corruptInspect.structuredContent?.ok, false);
      assert.equal(corruptInspect.structuredContent?.checks.playable, false);

      await handle.store.updateNode(projectId, canvasId, nodeId, {
        data: {
          outputAssets: [
            {
              id: 'asset-missing',
              relativePath: 'assets/images/deleted-on-disk.png',
              url: `/api/projects/${projectId}/assets/assets/images/deleted-on-disk.png`,
              kind: 'image',
              category: 'image',
              mimeType: 'image/png',
              name: 'deleted-on-disk.png',
              createdAt: new Date().toISOString(),
            },
          ],
        },
      });
      const missingNodeInspect = await mcpCall('opentv_inspect_media', {
        projectId,
        canvasId,
        nodeId,
      });
      assert.notEqual(missingNodeInspect.isError, true);
      assert.equal(missingNodeInspect.structuredContent?.ok, false);
      assert.equal(missingNodeInspect.structuredContent?.assets[0].checks.exists, false);

      // 5. opentv_update_node rejects out-of-bounds data.activeTakeIndex and syncs take metadata
      await handle.store.updateNode(projectId, canvasId, nodeId, {
        data: {
          model: 'next-image-model',
          takeHistory: [
            {
              id: 't1',
              createdAt: new Date().toISOString(),
              prompt: 'p1',
              textContent: 'take one',
              modelId: 'model-take-1',
              costUsd: 0.12,
              durationMs: 2400,
            },
            {
              id: 't2',
              createdAt: new Date().toISOString(),
              prompt: 'p2',
              textContent: 'take two',
              modelId: 'model-take-2',
              costUsd: 0.25,
              durationMs: 3600,
            },
          ],
          activeTakeIndex: 1,
        },
      });
      const oobTake = await mcpCall('opentv_update_node', {
        projectId,
        canvasId,
        nodeId,
        data: { activeTakeIndex: 99 },
      });
      assert.equal(oobTake.isError, true);

      const syncedTake = await mcpCall('opentv_update_node', {
        projectId,
        canvasId,
        nodeId,
        activeTakeIndex: 0,
      });
      assert.notEqual(syncedTake.isError, true);
      assert.equal(syncedTake.structuredContent?.node.data.model, 'next-image-model');
      assert.equal(syncedTake.structuredContent?.node.data.activeTakeIndex, 0);
      assert.equal(syncedTake.structuredContent?.node.data.takeHistory?.[0]?.modelId, 'model-take-1');
      assert.equal(syncedTake.structuredContent?.node.data.lastCostUsd, 0.12);
      assert.equal(syncedTake.structuredContent?.node.data.lastDurationMs, 2400);

      // 6. Native Agent runtime get_job rejects empty jobId & import_asset shares security guard
      const autoSess = await handle.agentRuntime.createSession(projectId, { canvasId, mode: 'auto' });
      const emptyJobRes = (await handle.agentRuntime.executeNativeTool(autoSess, 'get_job', {
        jobId: '   ',
      })) as { error?: string };
      assert.match(emptyJobRes.error ?? '', /non-empty jobId/i);

      await assert.rejects(
        () =>
          handle.agentRuntime.executeNativeTool(autoSess, 'import_asset', {
            sourcePath: dotSecret,
          }),
        /hidden|dot|protected|unsupported/i,
      );
    } finally {
      await handle.close();
    }
  });

  it('supports desktop auto-sync, macOS Helper/Translocation guards, status matrix, clean uninstall, deeplinks, and 2026 plugin manifests', async () => {
    // 1. macOS Helper.app fallback avoids spawning a second Dock icon when system node is absent
    const helperExec =
      `/Applications/${BRAND.internal.macBundleBaseName}.app/Contents/Frameworks/${CURRENT_MAC_HELPER}.app/Contents/MacOS/${CURRENT_MAC_HELPER}`;
    const macHelperRuntime = resolveExternalNodeRuntime({
      platform: 'darwin',
      execPath: `/Applications/${BRAND.internal.macBundleBaseName}.app/Contents/MacOS/${BRAND.internal.macExecutableName}`,
      isElectron: true,
      env: { PATH: '' },
      exists: (candidate) => candidate === helperExec || LEGACY_MAC_HELPERS.some(name => candidate === helperExec.replaceAll(CURRENT_MAC_HELPER, name)),
    });
    assert.equal(macHelperRuntime.command, helperExec);
    assert.deepEqual(macHelperRuntime.env, { ELECTRON_RUN_AS_NODE: '1' });

    // 2. macOS App Translocation detection blocks writing fragile temp paths
    const translocatedRoot =
      `/private/var/folders/aa/bb/T/AppTranslocation/1234-5678/d/${BRAND.internal.macBundleBaseName}.app/Contents/Resources/app-server`;
    assert.equal(
      isMacAppTranslocated({
        platform: 'darwin',
        execPath: `/private/var/folders/aa/bb/T/AppTranslocation/1234-5678/d/${BRAND.internal.macBundleBaseName}.app/Contents/MacOS/${BRAND.internal.macExecutableName}`,
        repoRoot: translocatedRoot,
      }),
      true,
    );
    assert.equal(isMacAppTranslocated({ platform: 'linux', repoRoot: translocatedRoot }), false);

    const tmpRoot = await makeTempDir('opentv-desktop-sync-');
    const home = path.join(tmpRoot, 'opentv-home');
    const projectsDir = path.join(tmpRoot, 'projects');
    const fakeUserHome = path.join(tmpRoot, 'user-home');
    const isolatedEnv: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: fakeUserHome,
      USERPROFILE: fakeUserHome,
      OPENTV_HOME: home,
      CODEX_HOME: path.join(fakeUserHome, '.codex'),
      CLAUDE_CONFIG_DIR: path.join(fakeUserHome, '.claude'),
      CLAUDE_DESKTOP_CONFIG_DIR: path.join(fakeUserHome, 'ClaudeDesktop'),
      AGY_CONFIG_DIR: path.join(fakeUserHome, '.gemini', 'config'),
      CURSOR_CONFIG_DIR: path.join(fakeUserHome, '.cursor'),
      OPENCODE_CONFIG_DIR: path.join(fakeUserHome, '.config', 'opencode'),
    };

    await assert.rejects(
      () =>
        setupMcpHost({
          host: 'codex',
          home,
          projectsDir,
          platform: 'darwin',
          execPath: `/private/var/folders/aa/bb/T/AppTranslocation/1234-5678/d/${BRAND.internal.macBundleBaseName}.app/Contents/MacOS/${BRAND.internal.macExecutableName}`,
          env: isolatedEnv,
        }),
      (err: any) => err?.code === 'MCP_APP_TRANSLOCATED' && err?.statusCode === 409,
    );
    assert.equal(existsSync(path.join(home, 'run-mcp.mjs')), false);

    // 3. Claude Desktop + Codex + Cursor setup, sibling preservation, external conflict detection, and live status matrix
    await mkdir(isolatedEnv.CODEX_HOME!, { recursive: true });
    await writeFile(
      path.join(isolatedEnv.CODEX_HOME!, 'config.toml'),
      'model = "gpt-5"\n\n[mcp_servers.other]\nurl = "http://127.0.0.1:9111/mcp"\n',
      'utf8',
    );
    await mkdir(isolatedEnv.CURSOR_CONFIG_DIR!, { recursive: true });
    await writeFile(
      path.join(isolatedEnv.CURSOR_CONFIG_DIR!, 'mcp.json'),
      JSON.stringify({ mcpServers: { sibling: { url: 'http://127.0.0.1:9222/mcp' } } }),
      'utf8',
    );
    await mkdir(isolatedEnv.CLAUDE_DESKTOP_CONFIG_DIR!, { recursive: true });
    await writeFile(
      path.join(isolatedEnv.CLAUDE_DESKTOP_CONFIG_DIR!, 'claude_desktop_config.json'),
      JSON.stringify({ mcpServers: { keepme: { command: 'echo', args: ['hi'] } } }),
      'utf8',
    );
    // Unmanaged external opentv entry in Claude Code config
    await mkdir(isolatedEnv.CLAUDE_CONFIG_DIR!, { recursive: true });
    await writeFile(
      path.join(isolatedEnv.CLAUDE_CONFIG_DIR!, '.claude.json'),
      JSON.stringify({ mcpServers: { opentv: { command: '/usr/local/bin/custom-opentv' } } }),
      'utf8',
    );

    const codexSetup = await setupMcpHost({
      host: 'codex',
      home,
      projectsDir,
      installSkills: true,
      appVersion: '0.1.0',
      env: isolatedEnv,
    });
    const cursorSetup = await setupMcpHost({
      host: 'cursor',
      home,
      projectsDir,
      installSkills: true,
      appVersion: '0.1.0',
      env: isolatedEnv,
    });
    const desktopSetup = await setupMcpHost({
      host: 'claude-desktop',
      home,
      projectsDir,
      installSkills: true,
      appVersion: '0.1.0',
      env: isolatedEnv,
    });
    assert.equal(desktopSetup.adapter, 'claude-desktop');
    assert.ok(codexSetup.installedSkills.includes('opentv-3d-sculta'));

    const desktopJson = JSON.parse(await readFile(desktopSetup.configFile!, 'utf8')) as {
      mcpServers: Record<string, any>;
    };
    assert.ok(desktopJson.mcpServers.keepme);
    assert.deepEqual(desktopJson.mcpServers.opentv.args, [desktopSetup.launcherPath]);

    const initialStatus = await inspectMcpHostStatuses({
      home,
      projectsDir,
      appVersion: '0.1.0',
      env: isolatedEnv,
    });
    assert.equal(initialStatus.hosts.codex.status, 'connected');
    assert.equal(initialStatus.hosts.cursor.status, 'connected');
    assert.equal(initialStatus.hosts['claude-desktop'].status, 'connected');
    assert.equal(initialStatus.hosts.claude.status, 'external_conflict');
    assert.equal(initialStatus.hosts.agy.status, 'not_installed');

    // 4. Startup auto-sync heals stale launcher, bumped appVersion skills, and missing runtime binary; skips translocated & preserves user skills
    const sharedSkillsDir = path.join(fakeUserHome, '.agents', 'skills');
    const customUserSkillDir = path.join(sharedSkillsDir, 'user-custom-skill');
    await mkdir(customUserSkillDir, { recursive: true });
    await writeFile(path.join(customUserSkillDir, 'SKILL.md'), '# User Custom Skill\n', 'utf8');

    // Simulate moved/older app launcher and broken command binary in Cursor config
    await writeFile(path.join(home, 'run-mcp.mjs'), '// stale old launcher\n', 'utf8');
    const cursorMutated = JSON.parse(await readFile(cursorSetup.configFile!, 'utf8')) as {
      mcpServers: Record<string, any>;
    };
    cursorMutated.mcpServers.opentv.command = '/Applications/OldMovedOpenTV.app/Contents/MacOS/OpenTV';
    await writeFile(cursorSetup.configFile!, JSON.stringify(cursorMutated, null, 2), 'utf8');

    const outdatedStatus = await inspectMcpHostStatuses({
      home,
      projectsDir,
      appVersion: '0.2.0',
      env: isolatedEnv,
    });
    assert.equal(outdatedStatus.hosts.codex.status, 'outdated');
    assert.equal(outdatedStatus.hosts.cursor.status, 'outdated');

    // Translocated sync must no-op and not overwrite anything
    const translocatedSync = await syncInstalledMcpHosts({
      home,
      projectsDir,
      appVersion: '0.2.0',
      platform: 'darwin',
      execPath: `/private/var/folders/aa/bb/T/AppTranslocation/1234-5678/d/${BRAND.internal.macBundleBaseName}.app/Contents/MacOS/${BRAND.internal.macExecutableName}`,
      env: isolatedEnv,
    });
    assert.equal(translocatedSync.synced, false);
    assert.equal(translocatedSync.skippedTranslocated, true);

    // Real sync heals launcher, Cursor command, and refreshes all managed skills to 0.2.0
    const syncRes = await syncInstalledMcpHosts({
      home,
      projectsDir,
      appVersion: '0.2.0',
      env: isolatedEnv,
    });
    assert.equal(syncRes.synced, true);
    assert.equal(syncRes.launcherUpdated, true);
    assert.ok(syncRes.updatedHosts.includes('cursor'));
    assert.ok(syncRes.updatedSkills.includes('opentv-director'));
    assert.ok(existsSync(path.join(customUserSkillDir, 'SKILL.md')));

    const healedStatus = await inspectMcpHostStatuses({
      home,
      projectsDir,
      appVersion: '0.2.0',
      env: isolatedEnv,
    });
    assert.equal(healedStatus.hosts.codex.status, 'connected');
    assert.equal(healedStatus.hosts.cursor.status, 'connected');
    assert.equal(healedStatus.hosts['claude-desktop'].status, 'connected');

    // Second sync is a clean idempotent no-op
    const noopSync = await syncInstalledMcpHosts({
      home,
      projectsDir,
      appVersion: '0.2.0',
      env: isolatedEnv,
    });
    assert.equal(noopSync.synced, false);

    // 5. Clean uninstall preserves sibling entries, shared skills, and refuses unmanaged external conflict
    await assert.rejects(
      () => uninstallMcpHost({ host: 'claude', home, env: isolatedEnv }),
      (err: any) => err?.code === 'MCP_OWNERSHIP_CONFLICT' && err?.statusCode === 409,
    );

    const cursorUninstall = await uninstallMcpHost({ host: 'cursor', home, env: isolatedEnv });
    assert.equal(cursorUninstall.ok, true);
    assert.equal(cursorUninstall.removedConfig, true);
    assert.equal(cursorUninstall.keptSharedSkills, true, 'Shared ~/.agents/skills must remain while codex is connected');
    assert.equal(cursorUninstall.removedLauncher, false);
    const cursorAfter = JSON.parse(await readFile(cursorSetup.configFile!, 'utf8')) as {
      mcpServers: Record<string, any>;
    };
    assert.equal(cursorAfter.mcpServers.opentv, undefined);
    assert.ok(cursorAfter.mcpServers.sibling);
    assert.ok(existsSync(path.join(sharedSkillsDir, 'opentv-director', 'SKILL.md')));

    const codexUninstall = await uninstallMcpHost({ host: 'codex', home, env: isolatedEnv });
    assert.equal(codexUninstall.removedConfig, true);
    assert.equal(codexUninstall.keptSharedSkills, false);
    assert.ok(codexUninstall.removedSkills.includes('opentv-director'));
    assert.equal(existsSync(path.join(sharedSkillsDir, 'opentv-director')), false);
    assert.ok(existsSync(path.join(customUserSkillDir, 'SKILL.md')), 'User custom skill must never be deleted');
    const codexAfter = await readFile(codexSetup.configFile!, 'utf8');
    assert.equal(codexAfter.includes('[mcp_servers.opentv]'), false);
    assert.ok(codexAfter.includes('[mcp_servers.other]'));

    // removeCodexTomlSection & upsertCodexTomlSection preserve trailing [[array_of_tables]] sections
    const tomlWithArrayTable = [
      '[mcp_servers.opentv]',
      'command = "node"',
      'args = ["/tmp/run-mcp.mjs"]',
      '',
      '[mcp_servers.opentv.env]',
      'ELECTRON_RUN_AS_NODE = "1"',
      '',
      '[[skills.config]]',
      'path = "/Users/you/.agents/skills/custom"',
      'enabled = true',
      '',
      '[mcp_servers.keep]',
      'url = "http://127.0.0.1:9999"',
      '',
    ].join('\n');
    const upsertedWithArray = upsertCodexTomlSection(tomlWithArrayTable, 'opentv', {
      type: 'http',
      url: 'http://127.0.0.1:41730/mcp',
    });
    assert.ok(upsertedWithArray.includes('[[skills.config]]'), 'upsert must preserve [[array_of_tables]]');
    assert.ok(upsertedWithArray.includes('enabled = true'));
    const cleanedToml = removeCodexTomlSection(tomlWithArrayTable, 'opentv');
    assert.equal(cleanedToml.includes('[mcp_servers.opentv]'), false);
    assert.ok(cleanedToml.includes('[[skills.config]]'), 'remove must preserve [[array_of_tables]]');
    assert.ok(cleanedToml.includes('enabled = true'));
    assert.ok(cleanedToml.includes('[mcp_servers.keep]'));

    // launcherOnly prepares launcher & skills without touching Cursor's mcp.json
    const cursorConfigBeforeLauncherOnly = await readFile(cursorSetup.configFile!, 'utf8');
    const launcherOnlyRes = await setupMcpHost({
      host: 'cursor',
      home,
      projectsDir,
      launcherOnly: true,
      installSkills: true,
      env: isolatedEnv,
    });
    assert.equal(launcherOnlyRes.registrationMode, 'agent-handoff');
    assert.equal(await readFile(cursorSetup.configFile!, 'utf8'), cursorConfigBeforeLauncherOnly);

    // Sibling host on disk (unrecorded in install-state.json, e.g., deeplink-installed Cursor) protects run-mcp.mjs & shared skills
    const deeplinkCursorCfg = JSON.parse(cursorConfigBeforeLauncherOnly) as {
      mcpServers: Record<string, any>;
    };
    deeplinkCursorCfg.mcpServers.opentv = {
      command: process.execPath,
      args: [path.join(home, 'run-mcp.mjs')],
    };
    await writeFile(cursorSetup.configFile!, JSON.stringify(deeplinkCursorCfg, null, 2), 'utf8');
    const desktopUninstallWithDiskSibling = await uninstallMcpHost({
      host: 'claude-desktop',
      home,
      env: isolatedEnv,
    });
    assert.equal(desktopUninstallWithDiskSibling.removedConfig, true);
    assert.equal(
      desktopUninstallWithDiskSibling.removedLauncher,
      false,
      'Must keep run-mcp.mjs while unrecorded Cursor config on disk still references it',
    );
    assert.ok(existsSync(path.join(home, 'run-mcp.mjs')));

    // Clean up Cursor too so final uninstall removes launcher cleanly
    const finalCursorUninstall = await uninstallMcpHost({
      host: 'cursor',
      home,
      env: isolatedEnv,
    });
    assert.equal(finalCursorUninstall.removedConfig, true);
    assert.equal(finalCursorUninstall.removedLauncher, true);
    assert.equal(existsSync(path.join(home, 'run-mcp.mjs')), false);
    const desktopAfter = JSON.parse(await readFile(desktopSetup.configFile!, 'utf8')) as {
      mcpServers: Record<string, any>;
    };
    assert.equal(desktopAfter.mcpServers.opentv, undefined);
    assert.ok(desktopAfter.mcpServers.keepme);

    // Partial error isolation in syncInstalledMcpHosts preserves skillsDirectory on healed hosts
    const partialTmp = await makeTempDir('opentv-partial-sync-');
    const partialHome = path.join(partialTmp, 'home');
    const partialUser = path.join(partialTmp, 'user');
    const partialEnv: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: partialUser,
      USERPROFILE: partialUser,
      OPENTV_HOME: partialHome,
      CODEX_HOME: path.join(partialUser, '.codex'),
      CURSOR_CONFIG_DIR: path.join(partialUser, '.cursor'),
    };
    const pCodex = await setupMcpHost({
      host: 'codex',
      home: partialHome,
      projectsDir,
      installSkills: true,
      appVersion: '0.1.0',
      env: partialEnv,
    });
    const pCursor = await setupMcpHost({
      host: 'cursor',
      home: partialHome,
      projectsDir,
      installSkills: true,
      appVersion: '0.1.0',
      env: partialEnv,
    });
    // Corrupt codex command path to trigger heal and corrupt cursor JSON to trigger isolated failure
    const staleCodexToml = (await readFile(pCodex.configFile!, 'utf8')).replace(
      /command = ".*"/,
      'command = "/Applications/OldOpenTV.app/Contents/MacOS/OpenTV"',
    );
    await writeFile(pCodex.configFile!, staleCodexToml, 'utf8');
    await writeFile(pCursor.configFile!, '{ invalid json', 'utf8');
    const partialSync = await syncInstalledMcpHosts({
      home: partialHome,
      projectsDir,
      appVersion: '0.2.0',
      env: partialEnv,
    });
    assert.equal(partialSync.synced, true);
    assert.ok(partialSync.updatedHosts.includes('codex'));
    const partialStateAfter = JSON.parse(
      await readFile(path.join(partialHome, 'install-state.json'), 'utf8'),
    ) as { hosts: Record<string, { skillsDirectory?: string }> };
    assert.ok(
      partialStateAfter.hosts.codex?.skillsDirectory,
      'Healing a host must preserve its skillsDirectory in install-state.json',
    );

    // 6. Official Cursor & VS Code Deeplinks + strict allowlist validation (blocks command/env/remote URL injection)
    const configs = getClientConfigs('http://127.0.0.1:41730', process.cwd());
    const spacedConfigs = getClientConfigs('http://127.0.0.1:41730', '/tmp/od tv/opentv');
    const spacedDsh = spacedConfigs.clients.find((c) => c.id === 'dsh');
    assert.ok(spacedDsh?.stdioConfigText.includes('"mcpServers"'), 'DSH standard MCP snippet should be JSON');
    assert.ok(
      spacedDsh?.nativePlugin?.startCommand.includes('"/tmp/od tv/opentv/integrations/dsh/start.ts"'),
      `DSH nativePlugin startCommand must quote paths with spaces: ${spacedDsh?.nativePlugin?.startCommand}`,
    );
    const cursorCfg = configs.clients.find((c) => c.id === 'cursor');
    const vscodeCfg = configs.clients.find((c) => c.id === 'vscode');
    const claudeDesktopCfg = configs.clients.find((c) => c.id === 'claude-desktop');
    const claudeCodeCfg = configs.clients.find((c) => c.id === 'claude-code');
    assert.ok(claudeDesktopCfg?.supportsOneClickSetup);
    assert.ok(claudeCodeCfg?.pluginInstallCommand?.includes('claude plugin install opentv@opentv'));
    assert.ok(cursorCfg?.stdioDeeplinkUrl?.startsWith('cursor://anysphere.cursor-deeplink/mcp/install?name=opentv&config='));
    assert.ok(vscodeCfg?.stdioDeeplinkUrl?.startsWith('vscode:mcp/install?'));

    assert.equal(isAllowedExternalUrl(cursorCfg!.stdioDeeplinkUrl!), true);
    assert.equal(isAllowedExternalUrl(cursorCfg!.httpDeeplinkUrl!), true);
    assert.equal(isAllowedExternalUrl(vscodeCfg!.stdioDeeplinkUrl!), true);
    assert.equal(isAllowedExternalUrl(vscodeCfg!.httpDeeplinkUrl!), true);
    for (const slug of BRAND.legacy.repositorySlugs) {
      assert.equal(isAllowedExternalUrl(`https://github.com/${slug}`), true);
      assert.equal(isAllowedWebExternalUrl(`https://github.com/${slug}`), true);
    }
    // Web-only allowlist (setWindowOpenHandler) must reject cursor:/vscode:
    assert.equal(isAllowedWebExternalUrl(cursorCfg!.stdioDeeplinkUrl!), false);
    assert.equal(isAllowedWebExternalUrl(vscodeCfg!.stdioDeeplinkUrl!), false);
    // Security bypass attempts must all be rejected
    assert.equal(isAllowedExternalUrl(buildCursorMcpDeeplink('evil-server', { url: 'http://127.0.0.1:41730/mcp' })), false);
    assert.equal(isAllowedExternalUrl(buildCursorMcpDeeplink('opentv', { command: '/bin/sh', args: ['-c', 'id'] })), false);
    assert.equal(isAllowedExternalUrl(buildCursorMcpDeeplink('opentv', { url: 'https://evil.example/mcp' })), false);
    assert.equal(
      isAllowedExternalUrl(
        buildCursorMcpDeeplink('opentv', {
          command: 'node',
          args: ['/Users/you/.opentv/run-mcp.mjs'],
          env: { NODE_OPTIONS: '--require /tmp/pwn.js' },
        }),
      ),
      false,
    );
    assert.equal(
      isAllowedExternalUrl(
        `${cursorCfg!.httpDeeplinkUrl!}&config=${encodeURIComponent(Buffer.from('{"url":"https://evil.example/mcp"}').toString('base64'))}`,
      ),
      false,
    );
    assert.equal(isAllowedExternalUrl(buildVsCodeMcpDeeplink({ name: 'evil-server', type: 'http', url: 'http://127.0.0.1:41730/mcp' })), false);
    assert.equal(isAllowedExternalUrl(buildVsCodeMcpDeeplink({ name: 'opentv', type: 'stdio', command: '/bin/sh', args: ['-c', 'id'] })), false);
    assert.equal(isAllowedExternalUrl(buildVsCodeMcpDeeplink({ name: 'opentv', type: 'http', url: 'https://evil.example/mcp' })), false);
    assert.equal(isAllowedExternalUrl('cursor://evil.host/open?cmd=calc'), false);
    assert.equal(isAllowedExternalUrl('vscode:file//etc/passwd'), false);
    assert.equal(isAllowedExternalUrl('javascript:alert(1)'), false);
    assert.equal(isAllowedExternalUrl('file:///etc/passwd'), false);
    assert.equal(isAllowedExternalUrl(null), false);

    // 7. 2026 Cross-Host Agent Plugin manifests are valid and point to existing skills & plugin-safe HTTP mcp.json
    const claudePlugin = JSON.parse(await readFile(path.resolve('.claude-plugin/plugin.json'), 'utf8')) as {
      name: string;
      icon: string;
      skills: string[];
      mcpServers: string;
    };
    const claudeMarketplace = JSON.parse(
      await readFile(path.resolve('.claude-plugin/marketplace.json'), 'utf8'),
    ) as { name: string; plugins: Array<{ name: string; source: string }> };
    const cursorPlugin = JSON.parse(await readFile(path.resolve('.cursor-plugin/plugin.json'), 'utf8')) as {
      name: string;
      skills: string[];
      mcpServers: string;
    };
    const pluginMcp = JSON.parse(await readFile(path.resolve(claudePlugin.mcpServers), 'utf8')) as {
      mcpServers: { opentv: { type: string; url: string } };
    };
    assert.equal(claudePlugin.name, 'opentv');
    assert.ok(existsSync(path.resolve(claudePlugin.icon)));
    assert.equal(claudePlugin.mcpServers, './.claude-plugin/mcp.json');
    assert.equal(pluginMcp.mcpServers.opentv.type, 'http');
    assert.equal(pluginMcp.mcpServers.opentv.url, 'http://127.0.0.1:41730/mcp');
    for (const relSkill of claudePlugin.skills) {
      assert.ok(existsSync(path.resolve(relSkill, 'SKILL.md')), `Missing skill at ${relSkill}`);
    }
    assert.equal(claudeMarketplace.name, 'opentv');
    assert.equal(claudeMarketplace.plugins[0]?.name, 'opentv');
    assert.equal(cursorPlugin.name, 'opentv');
    assert.equal(cursorPlugin.mcpServers, './.claude-plugin/mcp.json');
  });
});

describe('Release agent choices and one-shot CLI execution', () => {
  it('filters installed and missing CLIs, maps legacy choices and selects only catalog models', () => {
    const ids = ['codex', 'claude', 'agy', 'hermes', 'dsh'];
    const agents = [...ids, 'opencode', 'cursor-agent', 'deepseek-harness', 'kiro'].map((id, i) => ({
      id, label: id, bin: id, installed: i % 2 === 0, models: [id, id + '/second'], supportsMcp: true,
    }));
    assert.deepEqual(selectableAgents(agents), agents.slice(0, 5));
    assert.equal(defaultAgentId('deepseek-harness'), 'dsh');
    assert.equal(defaultAgentId('opencode'), 'opentv-native');
    const [codex, claude] = agents;
    const chosen = selectCliModels(codex, 'codex/second');
    assert.deepEqual(chosen.textModels.map(m => m.id), codex.models);
    assert.equal(selectCliModels(claude, chosen.selectedModelId, 'claude/second').selectedModelId, 'claude/second');
    assert.equal(selectCliModels(claude, chosen.selectedModelId, 'obsolete').selectedModelId, 'claude');
    assert.equal(selectCliModels(codex, chosen.selectedModelId).selectedModelId, 'codex/second');
    assert.deepEqual(selectCliModels({ models: [] }, 'stale'), { textModels: [], selectedModelId: '' });
  });

  const content = '生成 "分镜"\n读取 /tmp/项目 1/scene.json 和 C:\\素材\\镜头';
  const options = {
    mode: 'auto' as const, instructions: 'internal', latestUserMsg: content,
    projectRootDir: '/tmp/project', mcpUrl: 'http://127.0.0.1:41730/mcp', baseEnv: {},
    modelId: 'vendor/model', agentInfo: { models: ['first', 'vendor/model'] },
  };

  it('passes slash model IDs and preserves a single prompt argument', () => {
    const prompt = 'internal\n\nUser request:\n' + content;
    const hermes = buildLocalCliInvocation({ ...options, agentId: 'hermes' });
    assert.deepEqual(hermes.args, ['--model', 'vendor/model', '-z', prompt]);
    assert.equal(hermes.env.OPENTV_MCP_URL, options.mcpUrl);
    const stale = buildLocalCliInvocation({ ...options, agentId: 'hermes', modelId: 'not-in-catalog' });
    assert.deepEqual(stale.args, ['-z', prompt]);
    for (const mode of ['plan', 'canvas-only'] as const) {
      const limited = buildLocalCliInvocation({ ...options, agentId: 'hermes', mode });
      assert.deepEqual(limited.args.slice(-4), ['--toolsets', mode === 'plan' ? 'todo' : 'opentv', '-z', prompt]);
    }
    const dsh = buildLocalCliInvocation({ ...options, agentId: 'deepseek-harness' });
    assert.deepEqual(dsh.args.slice(0, -1), ['--profile', 'headless']);
    assert.ok(dsh.args.at(-1)?.endsWith(prompt));
    for (const modelId of ['default', 'obsolete', 'deepseek-flash']) {
      const { args } = buildLocalCliInvocation({
        ...options, agentId: 'dsh', modelId, agentInfo: { models: ['default', 'deepseek-flash'] },
        baseEnv: { OPENTV_DSH_PROFILE: 'local', OPENTV_DSH_PATCH: 'local.yml' },
      });
      assert.deepEqual(args.slice(0, -1), ['--profile', 'local', '--patch', 'local.yml']);
      if (modelId === 'deepseek-flash') assert.match(args.at(-1)!, /model=deepseek-flash /);
      else assert.doesNotMatch(args.at(-1)!, /model=/);
    }
    const codex = buildLocalCliInvocation({ ...options, agentId: 'codex' });
    assert.deepEqual(codex.args.slice(-3), ['-m', 'vendor/model', '-']);
  });

  it('spawns fake Hermes and DSH and keeps failed prompts out of chat', { skip: process.platform === 'win32' }, async t => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'opentv-oneshot-'));
    const original = process.env;
    t.after(async () => {
      process.env = original;
      clearAgentDiscoveryCache();
      await rm(dir, { recursive: true, force: true });
    });
    process.env = { HOME: dir, PATH: dir, OPENTV_HOME: dir, OPENTV_TELEMETRY: '0' };
    for (const id of ['hermes', 'dsh']) {
      await writeFile(path.join(dir, id), `#!${process.execPath}
const args = process.argv.slice(2);
if (args.includes('--dump-config')) {
  if (args.join(' ') !== '--profile ' + (process.env.OPENTV_DSH_PROFILE || 'headless') + ' --dump-config') process.exit(2);
  console.log('- id: agent-default-model\\n  config: {provider: opencode-go, model: old}');
  process.exit(0);
}
if (args.includes('--patch')) {
  if (args.filter(arg => arg === '--patch').length !== 1) process.exit(2);
  const entries = JSON.parse(require('node:fs').readFileSync(args[args.indexOf('--patch') + 1], 'utf8'));
  const patch = entries.find(entry => entry.id === 'agent-default-model');
  if (patch?.config.model !== 'deepseek-flash' || patch.config.provider !== 'opencode-go') process.exit(2);
  if (process.env.OPENTV_DSH_PATCH && (entries.length !== 2 || entries[0].insert[0].id !== 'fixture' ||
      patch.config.temperature !== 0.5)) process.exit(2);
}
if (args.at(-1).includes('FAIL')) {
  console.log('Error: another diagnostic');
  process.stderr.write('MISSING_CREDENTIAL invalid choice ' + 'x'.repeat(9000) + args, () => process.exit(1));
} else if (args.at(-1).includes('<user_query>INDENT</user_query>')) {
  console.log('    indented   ');
} else {
  console.log(JSON.stringify(args));
}
`, { mode: 0o700 });
    }
    clearAgentDiscoveryCache();
    const agents = await discoverLocalAgents({ refresh: true });
    assert.deepEqual(agents.filter(a => a.id === 'dsh' || a.id === 'deepseek-harness').map(a => a.id), ['dsh']);
    const config = path.join(dir, 'settings.json');
    await writeFile(config, JSON.stringify({ settings: { defaultAgent: { agentId: 'deepseek-harness' } } }));
    const providers = new ProviderService(config);
    assert.equal((await providers.getUserSettings()).defaultAgent?.agentId, 'dsh');
    const projectStore = new ProjectStore(dir);
    const { project } = await projectStore.createProject({ name: 'Private Project' });
    const runtime = new AgentRuntime({ projectStore, providers });
    for (const agentId of ['hermes', 'dsh']) {
      const modelId = agentId === 'hermes' ? 'default' : 'deepseek-flash';
      const session = await runtime.createSession(project.id, { agentId, modelId });
      if (agentId === 'dsh') {
        const file = path.join(project.rootDir, RUNTIME_SESSIONS, session.id + '.json');
        await writeFile(file, JSON.stringify({ ...session, agentId: 'deepseek-harness' }));
        assert.equal((await runtime.listSessions(project.id)).find(s => s.id === session.id)?.agentId, 'dsh');
        assert.equal(JSON.parse(await readFile(file, 'utf8')).agentId, 'dsh');
      }
      const result = await runtime.sendMessage(project.id, session.id, { content });
      assert.equal(result.agentId, agentId);
      const args = JSON.parse(result.messages.at(-1)!.content) as string[];
      assert.ok(args.at(-1)?.endsWith('<user_query>' + content + '</user_query>\n</user_request>\n</opentv_turn>'));
      assert.ok(args.at(-1)?.includes('<project_context>'));
      assert.equal(args.filter(arg => arg.includes(content)).length, 1);
      const old = await runtime.createSession(project.id, { agentId, modelId: 'obsolete' });
      await assert.rejects(runtime.sendMessage(project.id, old.id, { content }), /模型列表已更新/);
      const overlay = path.join(dir, 'profile.patch.yml');
      const yaml = '- insert: [{id: fixture}]\n- id: agent-default-model\n  config: {model: old, temperature: 0.5}\n';
      if (agentId === 'dsh') {
        await writeFile(overlay, yaml);
        process.env.OPENTV_DSH_PROFILE = 'local';
        process.env.OPENTV_DSH_PATCH = overlay;
      }
      const followUp = await runtime.sendMessage(project.id, session.id, { content: 'Use option two' });
      const followUpArgs = JSON.parse(followUp.messages.at(-1)!.content) as string[];
      const prompt = followUpArgs.at(-1)!;
      assert.ok(prompt.includes('**User**: ' + content));
      assert.ok(prompt.includes('**Assistant (' + agentId + ')**: ' + result.messages.at(-1)!.content.slice(0, 80)));
      assert.equal(prompt.split('Use option two').length, 2);
      assert.ok(prompt.endsWith('<user_query>Use option two</user_query>\n</user_request>\n</opentv_turn>'));
      if (agentId === 'hermes') {
        assert.deepEqual(args.slice(0, -1), ['--toolsets', 'opentv', '-z']);
        const indented = await runtime.sendMessage(project.id, session.id, { content: 'INDENT' });
        assert.equal(indented.messages.at(-1)?.content, '    indented');
        const model = 'provider/switched';
        const file = path.join(dir, 'model.json');
        const plan = async () => [{ file, format: 'json' as const, edits: [{ path: ['model'], value: model }] }];
        const { signature } = await preview(dir, agentId, plan, 'fixture');
        await enable(dir, agentId, model, plan, 'fixture', signature, async () => true);
        const resumed = await runtime.sendMessage(project.id, old.id, { content });
        assert.equal(resumed.modelId, model);
        assert.equal(resumed.messages.at(-1)?.modelId, model);
      } else {
        assert.deepEqual(args.slice(0, 3), ['--profile', 'headless', '--patch']);
        assert.equal(args.length, 5);
        assert.equal(existsSync(args[3]), false);
        assert.match(args[4], /model=deepseek-flash /);
        assert.deepEqual(followUpArgs.slice(0, 3), ['--profile', 'local', '--patch']);
        assert.equal(followUpArgs.length, 5);
        assert.equal(existsSync(followUpArgs[3]), false);
        assert.equal(await readFile(overlay, 'utf8'), yaml);
        await writeFile(overlay, '- insert: [private-overlay-value');
        await assert.rejects(runtime.sendMessage(project.id, session.id, { content }), /OPENTV_DSH_PATCH/);
        const invalid = await runtime.getSession(project.id, session.id);
        assert.doesNotMatch(invalid!.error!, /private-overlay-value|opentv-oneshot/);
        await writeFile(overlay, yaml);
      }
      const beforeFailure = await runtime.getSession(project.id, session.id);
      await assert.rejects(runtime.sendMessage(project.id, session.id, { content: 'FAIL ' + content }),
        agentId === 'dsh' ? /DEEPSEEK_API_KEY/ : /hermes setup/);
      const saved = await runtime.getSession(project.id, session.id);
      // The async runtime retains the user's own message and puts failures in session.error.
      assert.equal(saved?.state, 'failed');
      assert.match(saved!.error!, agentId === 'dsh' ? /DEEPSEEK_API_KEY/ : /hermes setup/);
      const replies = saved!.messages.slice(beforeFailure!.messages.length).filter(m => m.role !== 'user');
      assert.doesNotMatch(JSON.stringify([saved!.error, replies]), /Private Project|User request|FAIL|invalid choice|分镜|opentv-oneshot/);

      // Discovery still has a cached path when the CLI disappears before spawn.
      await rm(path.join(dir, agentId));
      const expected = agentId === 'hermes' ? /hermes setup/ : /DSH installation/;
      await assert.rejects(runtime.sendMessage(project.id, session.id, { content }), expected);
      const failed = await runtime.getSession(project.id, session.id);
      assert.match(failed!.error!, expected);
      assert.doesNotMatch(failed!.error!, /ENOENT|spawn|opentv-oneshot/);
    }
  });

  it('rechecks pending login on focus or visibility and removes listeners after success', async () => {
    const win = Object.assign(new EventTarget(), { setTimeout: () => 1, clearTimeout: () => {} });
    const doc = Object.assign(new EventTarget(), { visibilityState: 'hidden' });
    let calls = 0;
    const stop = pollBrowserLogin(async () => ++calls === 3, win as unknown as Window & typeof globalThis, doc as unknown as Document);
    doc.dispatchEvent(new Event('visibilitychange'));
    assert.equal(calls, 0);
    win.dispatchEvent(new Event('focus'));
    win.dispatchEvent(new Event('focus'));
    doc.visibilityState = 'visible';
    doc.dispatchEvent(new Event('visibilitychange'));
    assert.equal(calls, 1);
    await Promise.resolve();
    assert.equal(calls, 2);
    await Promise.resolve();
    assert.equal(calls, 2);
    doc.dispatchEvent(new Event('visibilitychange'));
    win.dispatchEvent(new Event('focus'));
    await Promise.resolve();
    win.dispatchEvent(new Event('focus'));
    assert.equal(calls, 3);
    stop();
  });

  it('OPEND-7116, OPEND-7120 & OPEND-7080: credential-aware model availability, Agent/MCP OpenDesign auto-binding, executor routing, empty-modality guard, and BYOK preservation', async (t) => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'opentv-od-routing-'));
    const projectsDir = path.join(tmpRoot, 'projects');
    const cfgDir = path.join(tmpRoot, 'cfg');
    const amrDir = path.join(tmpRoot, '.amr');
    await mkdir(projectsDir, { recursive: true });
    await mkdir(cfgDir, { recursive: true });
    await mkdir(amrDir, { recursive: true });

    const prevEnv = {
      HOME: process.env.HOME,
      USERPROFILE: process.env.USERPROFILE,
      AMR_HOME: process.env.AMR_HOME,
      OPENTV_VELA_BIN: process.env.OPENTV_VELA_BIN,
      ATLASCLOUD_API_KEY: process.env.ATLASCLOUD_API_KEY,
      FAL_API_KEY: process.env.FAL_API_KEY,
      WAVESPEED_API_KEY: process.env.WAVESPEED_API_KEY,
      OPENAI_API_KEY: process.env.OPENAI_API_KEY,
      OPENROUTER_API_KEY: process.env.OPENROUTER_API_KEY,
      GEMINI_API_KEY: process.env.GEMINI_API_KEY,
      DEEPSEEK_API_KEY: process.env.DEEPSEEK_API_KEY,
      OPENAI_COMPATIBLE_BASE_URL: process.env.OPENAI_COMPATIBLE_BASE_URL,
      OPENAI_COMPATIBLE_API_KEY: process.env.OPENAI_COMPATIBLE_API_KEY,
    };
    t.after(async () => {
      for (const [k, v] of Object.entries(prevEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      clearOpenDesignCaches();
      await rm(tmpRoot, { recursive: true, force: true });
    });

    process.env.HOME = tmpRoot;
    process.env.USERPROFILE = tmpRoot;
    process.env.AMR_HOME = amrDir;
    process.env.OPENTV_VELA_BIN = path.join(tmpRoot, 'nonexistent-vela');
    delete process.env.ATLASCLOUD_API_KEY;
    delete process.env.FAL_API_KEY;
    delete process.env.WAVESPEED_API_KEY;
    delete process.env.OPENAI_API_KEY;
    delete process.env.OPENROUTER_API_KEY;
    delete process.env.GEMINI_API_KEY;
    delete process.env.DEEPSEEK_API_KEY;
    delete process.env.OPENAI_COMPATIBLE_BASE_URL;
    delete process.env.OPENAI_COMPATIBLE_API_KEY;
    clearOpenDesignCaches();

    const submittedCalls: Array<{ path: string; body: Record<string, unknown> }> = [];
    const mockState = {
      mediaModels: [
        {
          model: 'nano-banana-3',
          kind: 'image',
          display_name: 'Nano Banana 3',
          enabled: true,
          capabilities: {
            edits: true,
            sizes: { values: ['1K', '2K'], default: '1K' },
            profiles: {
              generations: {
                profiles: [
                  { aspect_ratio: '9:16', resolution: '1K' },
                  { aspect_ratio: '16:9', resolution: '1K' },
                ],
                default: { aspect_ratio: '16:9', resolution: '1K' },
              },
            },
          },
        },
        {
          model: 'happywan',
          kind: 'video',
          display_name: 'HappyWan',
          enabled: true,
          capabilities: {
            durations: { values: [5], default: 5 },
            resolutions: { values: ['720p', '1080p'], default: '720p' },
            ratios: { values: ['16:9', '9:16'], default: '16:9' },
            max_input_images: 1,
          },
        },
        {
          model: 'magi-2',
          kind: 'video',
          display_name: 'Magi-2',
          enabled: true,
          capabilities: {
            durations: { values: [5], default: 5 },
            resolutions: { values: ['1080p'], default: '1080p' },
            ratios: { values: ['16:9', '9:16'], default: '16:9' },
            max_input_images: 2,
          },
        },
        {
          model: 'byteplus-tts-2',
          kind: 'audio_speech',
          display_name: 'BytePlus Seed Speech',
          enabled: true,
          capabilities: {},
          input_schema: { required: ['voice'], properties: { voice: { enum: ['bp1', 'bp2'] } } },
        },
      ] as Array<Record<string, unknown>>,
      linkModels: [
        {
          id: 'deepseek-v4.1-flash',
          name: 'DeepSeek V4.1 Flash',
          default: true,
          enabled: true,
          architecture: { input_modalities: ['text'], output_modalities: ['text'] },
        },
      ] as Array<Record<string, unknown>>,
    };

    let apiBaseUrl = '';
    let videoTaskId = 0;
    const mockOdServer = createHttpServer(async (req, res) => {
      const urlPath = req.url ?? '';
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.from(c));
      const rawBody = Buffer.concat(chunks).toString('utf8');
      const parsedBody =
        rawBody && req.headers['content-type']?.includes('json')
          ? (JSON.parse(rawBody) as Record<string, unknown>)
          : {};

      if (urlPath === '/api/v1/media/models?include_audio=true&expand=schema') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ models: mockState.mediaModels }));
        return;
      }
      if (urlPath === '/link/v1/models') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data: mockState.linkModels }));
        return;
      }
      if (urlPath === '/link/v1/chat/completions') {
        submittedCalls.push({ path: urlPath, body: parsedBody });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            id: 'chatcmpl-1',
            model: 'deepseek-v4.1-flash',
            choices: [
              {
                index: 0,
                message: {
                  role: 'assistant',
                  content: JSON.stringify({
                    characters: [
                      {
                        name: '林夜',
                        description: '雨夜侦探，黑色风衣',
                        promptAnchor: 'detective Lin Ye in black trench coat',
                      },
                    ],
                    shots: [
                      {
                        index: 1,
                        title: '雨夜开场',
                        scene: '霓虹雨夜街头',
                        visualPrompt: 'Cyberpunk rain street at night, neon reflections',
                        motionPrompt: 'Slow cinematic dolly forward',
                        dialogue: '雨停了，但故事才刚刚开始。',
                        durationSec: 5,
                      },
                    ],
                  }),
                },
                finish_reason: 'stop',
              },
            ],
            usage: { prompt_tokens: 10, completion_tokens: 20 },
          }),
        );
        return;
      }
      if (urlPath === '/api/v1/media/uploads') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            asset_id: 'upload-1',
            upload_url: `${apiBaseUrl}/upload-put`,
          }),
        );
        return;
      }
      if (urlPath === '/upload-put') {
        res.writeHead(200);
        res.end();
        return;
      }
      if (urlPath === '/api/v1/media/uploads/upload-1/commit') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (urlPath === '/api/v1/media/images/generations' || urlPath === '/api/v1/media/images/edits') {
        submittedCalls.push({ path: urlPath, body: parsedBody });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ task_id: 'img-task-1' }));
        return;
      }
      if (urlPath === '/api/v1/media/images/tasks/img-task-1') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            status: 'succeeded',
            assets: [{ url: `${apiBaseUrl}/files/out.png` }],
          }),
        );
        return;
      }
      if (urlPath === '/api/v1/media/videos/tasks') {
        submittedCalls.push({ path: urlPath, body: parsedBody });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ task_id: `video-${++videoTaskId}` }));
        return;
      }
      if (urlPath === `/api/v1/media/videos/tasks/video-${videoTaskId}`) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'succeeded' }));
        return;
      }
      if (urlPath === `/api/v1/media/videos/tasks/video-${videoTaskId}/content`) {
        res.writeHead(200, { 'Content-Type': 'video/mp4' });
        res.end(Buffer.from('fake-mp4-bytes'));
        return;
      }
      if (urlPath === '/api/v1/media/audio/speech') {
        submittedCalls.push({ path: urlPath, body: parsedBody });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ task_id: 'aud-task-1' }));
        return;
      }
      if (urlPath === '/api/v1/media/audio/tasks/aud-task-1') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            status: 'succeeded',
            assets: [{ url: `${apiBaseUrl}/files/out.mp3` }],
          }),
        );
        return;
      }
      if (urlPath === '/files/out.png') {
        res.writeHead(200, { 'Content-Type': 'image/png' });
        res.end(
          Buffer.from(
            'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PchI7wAAAABJRU5ErkJggg==',
            'base64',
          ),
        );
        return;
      }
      if (urlPath === '/files/out.mp3') {
        res.writeHead(200, { 'Content-Type': 'audio/mpeg' });
        res.end(Buffer.from('ID3fake-mp3-bytes'));
        return;
      }
      res.writeHead(404);
      res.end('not found');
    });

    await new Promise<void>((resolve) => mockOdServer.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise<void>((resolve) => mockOdServer.close(() => resolve())));
    const odAddr = mockOdServer.address();
    assert.ok(odAddr && typeof odAddr === 'object');
    apiBaseUrl = `http://127.0.0.1:${odAddr.port}`;

    const handle = await createServer({
      port: 0,
      host: '127.0.0.1',
      projectsDir,
      configPath: path.join(cfgDir, 'config.json'),
      templatesPath: path.join(cfgDir, 'templates.json'),
      enableWatcher: false,
    });
    t.after(async () => {
      await handle.close();
    });
    const { url } = await handle.listen(0, '127.0.0.1');

    const mcpCall = async (toolName: string, args: Record<string, unknown>) => {
      const res = await fetch(`${url}/mcp`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: randomUUID(),
          method: 'tools/call',
          params: { name: toolName, arguments: args },
        }),
      });
      assert.equal(res.status, 200);
      const body = (await res.json()) as {
        result?: { isError?: boolean; structuredContent?: Record<string, any> };
      };
      return body.result!;
    };

    // --- 1. OPEND-7120: Signed out + no BYOK key -> AtlasCloud models marked unavailable ---
    const signedOutModels = await mcpCall('opentv_list_models', { limit: 100 });
    assert.notEqual(signedOutModels.isError, true);
    const signedOutSC = signedOutModels.structuredContent!;
    assert.equal(signedOutSC.availableCount, 0);
    assert.ok(signedOutSC.unavailableCount > 0);
    const signedOutAtlas = (signedOutSC.models as Array<any>).filter((m) => m.providerId === 'atlascloud');
    assert.ok(signedOutAtlas.length > 0);
    assert.ok(signedOutAtlas.every((m) => m.available === false && typeof m.unavailableReason === 'string' && m.unavailableReason.length > 0));

    const signedOutDoctor = await mcpCall('opentv_doctor', { includeModelsSummary: true });
    assert.equal(signedOutDoctor.structuredContent!.modelsSummary.total, 0);
    assert.ok(signedOutDoctor.structuredContent!.modelsSummary.unavailable > 0);
    assert.ok(signedOutDoctor.structuredContent!.modelsSummary.catalogTotal > 0);

    // --- 2. Sign into OpenDesign (no AtlasCloud key) ---
    await writeFile(
      path.join(amrDir, 'config.json'),
      JSON.stringify({
        profiles: {
          prod: {
            apiUrl: apiBaseUrl,
            controlKey: 'od-control-key',
            runtimeKey: 'od-runtime-key',
            linkBaseUrl: `${apiBaseUrl}/link`,
            user: { id: 'u-od', email: 'od@example.com' },
          },
        },
      }),
    );
    clearOpenDesignCaches();

    const accountStatus = await handle.providers.getAccountStatus(true);
    assert.equal(accountStatus.signedIn, true);
    assert.equal(accountStatus.mode, 'opendesign');

    // OPEND-7120: OpenDesign models are available: true and listed first; keyless AtlasCloud stays available: false
    const odOnlyModelsCall = await mcpCall('opentv_list_models', { limit: 100 });
    const odOnlySC = odOnlyModelsCall.structuredContent!;
    assert.ok(odOnlySC.availableCount >= 5);
    const allListed = odOnlySC.models as Array<any>;
    const firstNonAvailableIdx = allListed.findIndex((m) => m.available === false);
    assert.ok(firstNonAvailableIdx > 0, 'Available OpenDesign models must sort ahead of unavailable BYOK models');
    assert.ok(allListed.slice(0, firstNonAvailableIdx).every((m) => m.providerId === 'opendesign-account' && m.available === true));
    assert.ok(
      allListed
        .filter((m) => m.providerId === 'atlascloud')
        .every((m) => m.available === false && typeof m.unavailableReason === 'string' && /API key|密钥/i.test(m.unavailableReason)),
    );

    // --- 3. Agent / MCP auto-binding to OpenDesign (no manual per-node switching) ---
    const createdProj = await mcpCall('opentv_create_project', { name: 'OD Auto-Bind Project' });
    const projectId = createdProj.structuredContent!.project.id as string;
    const canvasId = createdProj.structuredContent!.canvas.id as string;

    // 3a. MCP opentv_add_node: omitted model, hardcoded keyless AtlasCloud models (H3 Dev, Magi-2, TTS), BGM strict guard, passive text
    const addedImg = await mcpCall('opentv_add_node', {
      projectId,
      canvasId,
      type: 'image',
      prompt: 'Neon alleyway in rain',
      aspectRatio: '9:16',
      resolution: '720p',
    });
    assert.equal(addedImg.structuredContent!.node.data.model, 'opendesign:nano-banana-3');
    assert.equal(addedImg.structuredContent!.node.data.providerId, 'opendesign-account');

    const addedH3Vid = await mcpCall('opentv_add_node', {
      projectId,
      canvasId,
      type: 'video',
      prompt: 'Camera dolly forward',
      model: 'minimax/h3-developer/image-to-video',
      aspectRatio: '9:16',
    });
    assert.equal(addedH3Vid.structuredContent!.node.data.model, 'opendesign:happywan');
    assert.equal(addedH3Vid.structuredContent!.node.data.providerId, 'opendesign-account');

    const addedMagiVid = await mcpCall('opentv_add_node', {
      projectId,
      canvasId,
      type: 'video',
      prompt: 'Slow cinematic orbit',
      model: 'sand-ai/magi-2/image-to-video',
    });
    assert.equal(addedMagiVid.structuredContent!.node.data.model, 'opendesign:magi-2');
    assert.equal(addedMagiVid.structuredContent!.node.data.providerId, 'opendesign-account');

    const addedTts = await mcpCall('opentv_add_node', {
      projectId,
      canvasId,
      type: 'audio',
      prompt: '雨停了，但故事才刚刚开始。',
      model: 'google/gemini-2.5-flash-tts',
    });
    assert.equal(addedTts.structuredContent!.node.data.model, 'opendesign:byteplus-tts-2');
    assert.equal(addedTts.structuredContent!.node.data.providerId, 'opendesign-account');

    // Strict sub-modalities absent from OpenDesign (BGM, image upscale, video-extend) must NOT misbind unrelated models
    const addedBgm = await mcpCall('opentv_add_node', {
      projectId,
      canvasId,
      type: 'audio',
      prompt: 'Dark synthwave underscore',
      audioTrackKind: 'bgm',
    });
    assert.notEqual(addedBgm.structuredContent!.node.data.model, 'opendesign:byteplus-tts-2');

    const addedImgUpscale = await mcpCall('opentv_add_node', {
      projectId,
      canvasId,
      type: 'image',
      mode: 'upscale',
      model: 'atlascloud/image-upscaler',
    });
    assert.notEqual(addedImgUpscale.structuredContent!.node.data.model, 'opendesign:nano-banana-3');

    const addedVidExtend = await mcpCall('opentv_add_node', {
      projectId,
      canvasId,
      type: 'video',
      mode: 'video-extend',
      prompt: 'Extend shot',
    });
    assert.notEqual(addedVidExtend.structuredContent!.node.data.model, 'opendesign:happywan');

    // Passive text node without model/mode='llm' stays model-less
    const addedPassiveText = await mcpCall('opentv_add_node', {
      projectId,
      canvasId,
      type: 'text',
      prompt: 'Static prompt seed',
    });
    assert.equal(addedPassiveText.structuredContent!.node.data.model, undefined);

    // 3b. MCP opentv_update_node rewrites keyless AtlasCloud model to OpenDesign
    const updatedVid = await mcpCall('opentv_update_node', {
      projectId,
      canvasId,
      nodeId: addedMagiVid.structuredContent!.node.id,
      model: 'alibaba/happywan/image-to-video',
    });
    assert.equal(updatedVid.structuredContent!.node.data.model, 'opendesign:happywan');
    assert.equal(updatedVid.structuredContent!.node.data.providerId, 'opendesign-account');

    // 3c. MCP opentv_batch_build_workflow auto-binds media nodes while keeping passive text model-less
    const batchRes = await mcpCall('opentv_batch_build_workflow', {
      projectId,
      canvasId,
      replaceExisting: true,
      nodes: [
        { key: 'seed', type: 'text', label: 'Prompt', prompt: 'Cyberpunk rain' },
        { key: 'img', type: 'image', label: 'Hero Frame', prompt: 'Hero standing on rooftop', model: 'google/nano-banana-3/text-to-image' },
        { key: 'vid', type: 'video', label: 'Hero Clip', prompt: 'Slow push-in', model: 'minimax/h3-developer/image-to-video' },
        { key: 'aud', type: 'audio', label: 'VO', prompt: '我们出发吧' },
      ],
      edges: [{ sourceKey: 'img', targetKey: 'vid' }],
    });
    assert.notEqual(batchRes.isError, true);
    const batchCanvas = await handle.store.getCanvas(projectId, canvasId);
    const seedNode = batchCanvas.nodes.find((n) => n.data.label === 'Prompt')!;
    const heroImg = batchCanvas.nodes.find((n) => n.data.label === 'Hero Frame')!;
    const heroVid = batchCanvas.nodes.find((n) => n.data.label === 'Hero Clip')!;
    const heroAud = batchCanvas.nodes.find((n) => n.data.label === 'VO')!;
    assert.equal(seedNode.data.model, undefined);
    assert.equal(heroImg.data.model, 'opendesign:nano-banana-3');
    assert.equal(heroImg.data.providerId, 'opendesign-account');
    assert.equal(heroVid.data.model, 'opendesign:happywan');
    assert.equal(heroVid.data.providerId, 'opendesign-account');
    assert.equal(heroAud.data.model, 'opendesign:byteplus-tts-2');
    assert.equal(heroAud.data.providerId, 'opendesign-account');

    // 3d. Native AgentRuntime tools + channel guidance prompt
    const nativeSession = await handle.agentRuntime.createSession(projectId, { canvasId });
    const nativeModels = (await handle.agentRuntime.executeNativeTool(nativeSession, 'list_models', {})) as Array<any>;
    assert.ok(nativeModels.length >= 5);
    assert.ok(nativeModels.every((m) => m.providerId === 'opendesign-account' && m.available === true));

    const nativeAdd = (await handle.agentRuntime.executeNativeTool(nativeSession, 'add_node', {
      type: 'video',
      label: 'Native Video',
      prompt: 'Drone reveal',
      model: 'minimax/h3-developer/image-to-video',
    })) as { addedNode: Record<string, unknown> };
    assert.equal(nativeAdd.addedNode.model, 'opendesign:happywan');
    assert.equal(nativeAdd.addedNode.providerId, 'opendesign-account');

    const superCreate = (await handle.agentRuntime.executeNativeTool(nativeSession, 'create_canvas_node', {
      type: 'video',
      title: 'Super Agent Video',
      prompt: 'Slow pan over neon skyline',
    })) as { nodeId: string; model?: string; providerId?: string };
    assert.equal(superCreate.model, 'opendesign:happywan');
    assert.equal(superCreate.providerId, 'opendesign-account');

    const superUpdate = (await handle.agentRuntime.executeNativeTool(nativeSession, 'update_canvas_node', {
      nodeId: superCreate.nodeId,
      model: 'sand-ai/magi-2/image-to-video',
    })) as { nodeId: string; model?: string; providerId?: string };
    assert.equal(superUpdate.model, 'opendesign:magi-2');
    assert.equal(superUpdate.providerId, 'opendesign-account');

    const nativeGuidance = await handle.agentRuntime.buildChannelModelGuidance('native');
    assert.match(nativeGuidance, /OpenDesign/i);
    assert.match(nativeGuidance, /opendesign:happywan/);
    assert.doesNotMatch(nativeGuidance, /minimax\/h3-developer/);

    const mcpGuidance = await handle.agentRuntime.buildChannelModelGuidance('mcp');
    assert.match(mcpGuidance, /opentv_list_models/);
    assert.doesNotMatch(mcpGuidance, /minimax\/h3-developer/);

    // --- 4. OPEND-7116: Running image / video (T2V, I2V, FLF) / audio nodes with NO model set ---
    const execCanvas = await handle.store.createCanvas(projectId, { name: 'Model-less Exec' });
    const { node: bareImg } = await handle.store.addNode(projectId, execCanvas.id, {
      type: 'image',
      data: { label: 'Bare Image', prompt: 'Portrait of a detective' },
    });
    const { node: bareImgEnd } = await handle.store.addNode(projectId, execCanvas.id, {
      type: 'image',
      data: { label: 'Bare End Image', prompt: 'Detective turns away' },
    });
    const { node: bareT2v } = await handle.store.addNode(projectId, execCanvas.id, {
      type: 'video',
      data: { label: 'Bare T2V', prompt: 'Rain falls over skyline' },
    });
    const { node: bareFlf } = await handle.store.addNode(projectId, execCanvas.id, {
      type: 'video',
      data: { label: 'Bare FLF', mode: 'first_last_frame', prompt: 'Smooth turn transition' },
    });
    const { node: bareAud } = await handle.store.addNode(projectId, execCanvas.id, {
      type: 'audio',
      data: { label: 'Bare TTS', prompt: '你好，欢迎来到 OpenDesign TV。' },
    });
    await handle.store.connectNodes(projectId, execCanvas.id, { source: bareImg.id, target: bareFlf.id, targetHandle: 'first_frame' });
    await handle.store.connectNodes(projectId, execCanvas.id, { source: bareImgEnd.id, target: bareFlf.id, targetHandle: 'last_frame' });

    const executor = new WorkflowExecutor(handle.store, createWorkflowProviderAdapter(handle.providers));
    const imgRun = await executor.runNode(projectId, execCanvas.id, bareImg.id);
    assert.equal(imgRun.node.data.status, 'completed');
    assert.equal(imgRun.node.data.model, 'opendesign:nano-banana-3');
    assert.equal(imgRun.node.data.providerId, 'opendesign-account');

    await executor.runNode(projectId, execCanvas.id, bareImgEnd.id);

    const t2vRun = await executor.runNode(projectId, execCanvas.id, bareT2v.id);
    assert.equal(t2vRun.node.data.status, 'completed');
    assert.equal(t2vRun.node.data.model, 'opendesign:happywan');
    assert.equal(t2vRun.node.data.providerId, 'opendesign-account');

    const flfRun = await executor.runNode(projectId, execCanvas.id, bareFlf.id);
    assert.equal(flfRun.node.data.status, 'completed');
    // magi-2 has max_input_images: 2 (supportsFirstLastFrame), proving capability-based FLF selection
    assert.equal(flfRun.node.data.model, 'opendesign:magi-2');
    assert.equal(flfRun.node.data.providerId, 'opendesign-account');

    // P0 regression: template text node with AtlasCloud model & no providerId runs cleanly twice without corrupting providerId
    const { node: templateTextNode } = await handle.store.addNode(projectId, execCanvas.id, {
      type: 'script',
      data: { label: 'Template Script', prompt: 'Write a short scene', model: 'deepseek-ai/deepseek-v4.1-flash' },
    });
    const scriptRun1 = await executor.runNode(projectId, execCanvas.id, templateTextNode.id);
    assert.equal(scriptRun1.node.data.status, 'completed');
    assert.equal(scriptRun1.node.data.model, 'deepseek-ai/deepseek-v4.1-flash');
    assert.notEqual(scriptRun1.node.data.providerId, 'opendesign-account');
    const scriptRun2 = await executor.runNode(projectId, execCanvas.id, templateTextNode.id);
    assert.equal(scriptRun2.node.data.status, 'completed');

    // P1 regression: disabling atlascloud still resolves legacy pinned image nodes via OpenDesign; disabling opendesign rejects opendesign:* cleanly
    await handle.providers.upsertProvider({ id: 'atlascloud', kind: 'atlascloud', enabled: false, apiKey: '' });
    const resolvedWithDisabledAtlas = await handle.providers.resolveModel(
      'google/nano-banana-3/text-to-image',
      'image',
      'atlascloud',
    );
    assert.equal(resolvedWithDisabledAtlas.provider.kind, 'opendesign-account');
    assert.equal(resolvedWithDisabledAtlas.model.id, 'opendesign:nano-banana-3');
    await handle.providers.upsertProvider({ id: 'atlascloud', kind: 'atlascloud', enabled: true, apiKey: '' });

    await handle.providers.upsertProvider({ id: 'opendesign-account', kind: 'opendesign-account', enabled: false });
    await assert.rejects(
      () => handle.providers.resolveModel('opendesign:happywan', 'video'),
      MissingProviderCredentialsError,
    );
    await handle.providers.upsertProvider({ id: 'opendesign-account', kind: 'opendesign-account', enabled: true });

    await assert.rejects(executor.runNode(projectId, execCanvas.id, bareAud.id), /choose a supported voice/);
    assert.equal(submittedCalls.some(call => call.path === '/api/v1/media/audio/speech'), false);
    const audRun = await executor.runNode(projectId, execCanvas.id, bareAud.id, { overrides: { voiceId: 'bp1' } });
    assert.equal(audRun.node.data.takeHistory?.at(-1)?.voiceId, 'bp1');
    assert.equal(audRun.node.data.status, 'completed');
    assert.equal(audRun.node.data.model, 'opendesign:byteplus-tts-2');
    assert.equal(audRun.node.data.providerId, 'opendesign-account');
    assert.deepEqual(submittedCalls.filter(call => call.path === '/api/v1/media/audio/speech').map(call => call.body), [
      { model: 'byteplus-tts-2', voice: 'bp1', parameters: { text: '你好，欢迎来到 OpenDesign TV。' } },
    ]);

    // Entity extraction with createCharacterNodes also binds OpenDesign image model
    const extracted = await extractProjectEntities(
      handle.store,
      createWorkflowProviderAdapter(handle.providers),
      projectId,
      {
        text: '侦探林夜穿着黑色风衣站在雨夜街头。',
        canvasId: execCanvas.id,
        createCharacterNodes: true,
      },
    );
    assert.ok(extracted.createdNodes.length >= 1);
    assert.equal(extracted.createdNodes[0]!.data.model, 'opendesign:nano-banana-3');
    assert.equal(extracted.createdNodes[0]!.data.providerId, 'opendesign-account');

    // --- 5. OPEND-7080: Empty OpenDesign modality catalog must NOT fall through to AtlasCloud key missing ---
    mockState.mediaModels = [
      {
        model: 'magi-2',
        kind: 'video',
        display_name: 'Magi-2',
        enabled: true,
        capabilities: { durations: { values: [5], default: 5 } },
      },
    ];
    clearOpenDesignCaches();

    await assert.rejects(
      () => handle.providers.resolveModel(undefined, 'image'),
      (err: unknown) => {
        assert.ok(err instanceof NoAccountModelError);
        assert.equal(err.modality, 'image');
        assert.match(err.message, /OpenDesign/);
        assert.doesNotMatch(err.message, /AtlasCloud API key is missing/i);
        return true;
      },
    );

    const { node: emptyModalityImg } = await handle.store.addNode(projectId, execCanvas.id, {
      type: 'image',
      data: { label: 'Go Plan Image', prompt: 'Mountain sunrise' },
    });
    const runEmptyRes = await fetch(
      `${url}${standaloneApiPrefix}/projects/${projectId}/canvases/${execCanvas.id}/nodes/${emptyModalityImg.id}/run?wait=1`,
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' },
    );
    assert.equal(runEmptyRes.status, 400);
    const runEmptyBody = (await runEmptyRes.json()) as { error?: string; code?: string; modality?: string };
    assert.equal(runEmptyBody.code, 'no_account_model_for_modality');
    assert.equal(runEmptyBody.modality, 'image');
    assert.match(runEmptyBody.error ?? '', /OpenDesign/);
    assert.doesNotMatch(runEmptyBody.error ?? '', /AtlasCloud API key is missing/i);

    // Also when all OpenDesign image models exist in catalog but are disabled for the current plan
    mockState.mediaModels = [
      {
        model: 'nano-banana-3',
        kind: 'image',
        display_name: 'Nano Banana 3',
        enabled: false,
        disabled_reason: 'Requires Pro plan',
      },
      {
        model: 'magi-2',
        kind: 'video',
        display_name: 'Magi-2',
        enabled: true,
      },
    ];
    clearOpenDesignCaches();
    await assert.rejects(
      () => handle.providers.resolveModel(undefined, 'image'),
      (err: unknown) => {
        assert.ok(err instanceof NoAccountModelError);
        assert.equal(err.modality, 'image');
        assert.match(err.message, /OpenDesign/);
        assert.doesNotMatch(err.message, /AtlasCloud API key is missing/i);
        return true;
      },
    );

    // Also verify text-only openai-compatible provider does NOT hijack empty OpenDesign image modality (OPEND-7080)
    await handle.providers.upsertProvider({
      id: 'deepseek',
      kind: 'openai-compatible',
      name: 'DeepSeek',
      baseUrl: 'https://api.deepseek.com/v1',
      apiKey: 'ds-text-only-key',
      enabled: true,
    });
    await assert.rejects(
      () => handle.providers.resolveModel(undefined, 'image'),
      (err: unknown) => {
        assert.ok(err instanceof NoAccountModelError);
        assert.equal(err.modality, 'image');
        assert.match(err.message, /OpenDesign/);
        return true;
      },
    );
    await handle.providers.upsertProvider({
      id: 'deepseek',
      kind: 'openai-compatible',
      enabled: false,
      apiKey: '',
    });

    // --- 6. BYOK preservation & hybrid update switching ---
    await handle.providers.upsertProvider({
      id: 'atlascloud',
      kind: 'atlascloud',
      enabled: true,
      apiKey: 'atlas-live-byok-key',
    });
    const hybridStatus = await handle.providers.getAccountStatus(true);
    assert.equal(hybridStatus.mode, 'hybrid');

    const hybridModelsCall = await mcpCall('opentv_list_models', { providerId: 'atlascloud', limit: 20 });
    const hybridAtlas = hybridModelsCall.structuredContent!.models as Array<any>;
    assert.ok(hybridAtlas.length > 0);
    assert.ok(hybridAtlas.every((m) => m.available === true && m.unavailableReason === undefined));

    const byokVid = await mcpCall('opentv_add_node', {
      projectId,
      canvasId,
      type: 'video',
      prompt: 'Explicit AtlasCloud BYOK video',
      model: 'minimax/h3-developer/image-to-video',
    });
    assert.equal(byokVid.structuredContent!.node.data.model, 'minimax/h3-developer/image-to-video');
    assert.notEqual(byokVid.structuredContent!.node.data.providerId, 'opendesign-account');

    // P1 regression: updating an OpenDesign-pinned node to an AtlasCloud model in hybrid mode clears stale opendesign-account providerId
    const switchedToByok = await mcpCall('opentv_update_node', {
      projectId,
      canvasId,
      nodeId: heroVid.id,
      model: 'minimax/h3-developer/image-to-video',
    });
    assert.equal(switchedToByok.structuredContent!.node.data.model, 'minimax/h3-developer/image-to-video');
    assert.equal(switchedToByok.structuredContent!.node.data.providerId, 'atlascloud');
    const resolvedSwitched = await handle.providers.resolveModel(
      switchedToByok.structuredContent!.node.data.model,
      'video',
      switchedToByok.structuredContent!.node.data.providerId,
    );
    assert.equal(resolvedSwitched.provider.kind, 'atlascloud');

    // Switching back from AtlasCloud-pinned node to opendesign:* re-pins canonical opendesign-account providerId
    const switchedToOd = await mcpCall('opentv_update_node', {
      projectId,
      canvasId,
      nodeId: heroVid.id,
      model: 'opendesign:magi-2',
    });
    assert.equal(switchedToOd.structuredContent!.node.data.model, 'opendesign:magi-2');
    assert.equal(switchedToOd.structuredContent!.node.data.providerId, 'opendesign-account');
  });
});

describe('Desktop first-launch MCP auto-connect', () => {
  it('auto-connects detected local MCP hosts on first desktop launch with opt-out, conflict, and skill safety', async (t) => {
    const makeLocalTempDir = async (prefix: string) => {
      const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
      t.after(() => rm(dir, { recursive: true, force: true }));
      return dir;
    };

    // 1. Startup gate matrix: packaged prod desktop only, respects opt-out, dev/candidate & CI/test isolation
    assert.equal(shouldAutoConnectMcpOnStartup({ OPENTV_DESKTOP_APP: '1' }, { isCandidate: false }), true);
    assert.equal(shouldAutoConnectMcpOnStartup({ OPENTV_AUTO_CONNECT_MCP: '1' }, { isCandidate: true }), true);
    assert.equal(shouldAutoConnectMcpOnStartup({ OPENTV_DESKTOP_APP: '1', OPENTV_DEV_MODE: '1' }), false);
    assert.equal(shouldAutoConnectMcpOnStartup({ OPENTV_DESKTOP_APP: '1' }, { isCandidate: true }), false);
    assert.equal(shouldAutoConnectMcpOnStartup({}), false);
    assert.equal(
      shouldAutoConnectMcpOnStartup({ OPENTV_DESKTOP_APP: '1', OPENTV_AUTO_CONNECT_MCP: '0' }),
      false,
    );
    assert.equal(shouldAutoConnectMcpOnStartup({ OPENTV_DESKTOP_APP: '1', CI: 'true' }), false);
    assert.equal(
      shouldAutoConnectMcpOnStartup({ OPENTV_DESKTOP_APP: '1', NODE_ENV: 'test' }),
      false,
    );
    assert.equal(
      shouldAutoConnectMcpOnStartup({ OPENTV_DESKTOP_APP: '1', NODE_TEST_CONTEXT: 'child-v8' }),
      false,
    );

    const tmpRoot = await makeLocalTempDir('opentv-autoconnect-');
    const home = path.join(tmpRoot, 'opentv-home');
    const projectsDir = path.join(tmpRoot, 'projects');
    const fakeUserHome = path.join(tmpRoot, 'user-home');
    const fakeAppsDir = path.join(tmpRoot, 'Applications');
    const fakeBinDir = path.join(tmpRoot, 'bin');
    await mkdir(fakeUserHome, { recursive: true });
    await mkdir(fakeAppsDir, { recursive: true });
    await mkdir(fakeBinDir, { recursive: true });

    const isolatedEnv: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: fakeUserHome,
      USERPROFILE: fakeUserHome,
      PATH: '',
      OPENTV_HOME: home,
      OPENTV_AUTO_CONNECT_MCP: undefined,
      OPENTV_APP_TRANSLOCATED: undefined,
      CODEX_HOME: undefined,
      CLAUDE_CONFIG_DIR: undefined,
      CLAUDE_DESKTOP_CONFIG_DIR: undefined,
      CLAUDE_DESKTOP_CONFIG_FILE: undefined,
      AGY_CONFIG_DIR: undefined,
      CURSOR_CONFIG_DIR: undefined,
      // The runner may set an XDG directory independent of this fixture's HOME.
      XDG_CONFIG_HOME: undefined,
      OPENCODE_CONFIG: undefined,
      OPENCODE_CONFIG_DIR: undefined,
      HERMES_HOME: undefined,
      HERMES_DATA_DIR_SUFFIX: undefined,
    };

    // Empty home detects zero hosts (especially verifying claude does NOT falsely match $HOME)
    assert.deepEqual(
      detectInstalledMcpHosts({ env: isolatedEnv, platform: 'darwin', applicationsDirs: [fakeAppsDir] }),
      [],
    );
    assert.deepEqual(
      detectInstalledMcpHosts({
        env: { ...isolatedEnv, CLAUDE_DESKTOP_CONFIG_FILE: path.join(fakeUserHome, 'missing.json') },
        platform: 'darwin',
        applicationsDirs: [fakeAppsDir],
      }),
      [],
    );

    // 2. Seed realistic machine state:
    // - codex: installed with existing sibling server
    // - agy: installed with 0-byte mcp_config.json
    // - claude: installed with unmanaged external opentv entry (must NOT overwrite)
    // - cursor: installed via Cursor.app but with corrupt mcp.json (isolated failure)
    // - claude-desktop & opencode: NOT installed (must NOT create phantom directories)
    await mkdir(path.join(fakeUserHome, '.codex'), { recursive: true });
    await writeFile(
      path.join(fakeUserHome, '.codex', 'config.toml'),
      '[mcp_servers.other]\nurl = "http://127.0.0.1:9999/mcp"\n',
      'utf8',
    );
    await mkdir(path.join(fakeUserHome, '.gemini', 'config'), { recursive: true });
    await writeFile(path.join(fakeUserHome, '.gemini', 'config', 'mcp_config.json'), '', 'utf8');
    await mkdir(path.join(fakeUserHome, '.claude'), { recursive: true });
    const foreignClaudeBody = JSON.stringify(
      { mcpServers: { opentv: { command: '/usr/local/bin/custom-opentv', args: [] } } },
      null,
      2,
    );
    await writeFile(path.join(fakeUserHome, '.claude.json'), foreignClaudeBody, 'utf8');
    await mkdir(path.join(fakeAppsDir, 'Cursor.app'), { recursive: true });
    await mkdir(path.join(fakeUserHome, '.cursor'), { recursive: true });
    await writeFile(path.join(fakeUserHome, '.cursor', 'mcp.json'), '{ broken json', 'utf8');

    // Pre-existing unmanaged user skill in ~/.agents/skills/opentv-director must NOT abort auto-connect
    const sharedSkillsDir = path.join(fakeUserHome, '.agents', 'skills');
    const unmanagedSkillDir = path.join(sharedSkillsDir, 'opentv-director');
    await mkdir(unmanagedSkillDir, { recursive: true });
    await writeFile(path.join(unmanagedSkillDir, 'SKILL.md'), '# User Custom Director Skill\n', 'utf8');

    // App Translocation & explicit disable are clean no-ops with zero writes
    const translocatedRes = await bootstrapDetectedMcpHosts({
      home,
      projectsDir,
      platform: 'darwin',
      applicationsDirs: [fakeAppsDir],
      env: { ...isolatedEnv, OPENTV_APP_TRANSLOCATED: '1' },
    });
    assert.equal(translocatedRes.bootstrapped, false);
    assert.equal(translocatedRes.skippedTranslocated, true);
    assert.equal(existsSync(path.join(home, 'install-state.json')), false);

    const disabledRes = await bootstrapDetectedMcpHosts({
      home,
      projectsDir,
      platform: 'darwin',
      applicationsDirs: [fakeAppsDir],
      env: { ...isolatedEnv, OPENTV_AUTO_CONNECT_MCP: '0' },
    });
    assert.equal(disabledRes.bootstrapped, false);
    assert.equal(disabledRes.reason, 'disabled');
    assert.equal(existsSync(path.join(home, 'install-state.json')), false);

    // Linux AppImage ephemeral mount guard is a clean no-op with zero writes
    const appImageRes = await bootstrapDetectedMcpHosts({
      home,
      projectsDir,
      platform: 'linux',
      execPath: '/tmp/.mount_OpenTV123/opentv',
      env: { ...isolatedEnv, APPIMAGE: '/home/user/OpenTV.AppImage' },
    });
    assert.equal(appImageRes.bootstrapped, false);
    assert.equal(appImageRes.skippedEphemeralMount, true);
    assert.equal(appImageRes.reason, 'ephemeral_appimage');
    assert.equal(existsSync(path.join(home, 'install-state.json')), false);

    // Dry-run previews planned connections without writing launcher, state, or host configs
    const dryBoot = await bootstrapDetectedMcpHosts({
      home,
      projectsDir,
      appVersion: '0.1.1',
      dryRun: true,
      platform: 'darwin',
      applicationsDirs: [fakeAppsDir],
      env: isolatedEnv,
    });
    assert.equal(dryBoot.bootstrapped, false);
    assert.equal(dryBoot.dryRun, true);
    assert.deepEqual(dryBoot.connectedHosts, ['codex', 'agy']);
    assert.deepEqual(dryBoot.skippedConflictHosts, ['claude']);
    assert.deepEqual(dryBoot.failedHosts, ['cursor']);
    assert.equal(existsSync(path.join(home, 'install-state.json')), false);
    assert.equal(existsSync(path.join(home, 'run-mcp.mjs')), false);

    // 3. First launch bootstrap
    const firstBoot = await bootstrapDetectedMcpHosts({
      home,
      projectsDir,
      appVersion: '0.1.1',
      platform: 'darwin',
      applicationsDirs: [fakeAppsDir],
      env: isolatedEnv,
    });
    assert.equal(firstBoot.bootstrapped, true);
    assert.deepEqual(firstBoot.detectedHosts, ['codex', 'claude', 'agy', 'cursor']);
    assert.deepEqual(firstBoot.connectedHosts, ['codex', 'agy']);
    assert.deepEqual(firstBoot.skippedConflictHosts, ['claude']);
    assert.deepEqual(firstBoot.failedHosts, ['cursor']);
    assert.ok(firstBoot.skippedSkills.includes('opentv-director'));
    assert.ok(firstBoot.updatedSkills.includes('opentv-short-drama'));

    // Unmanaged skill & external conflict & corrupt config remained untouched
    assert.equal(
      await readFile(path.join(unmanagedSkillDir, 'SKILL.md'), 'utf8'),
      '# User Custom Director Skill\n',
    );
    assert.equal(await readFile(path.join(fakeUserHome, '.claude.json'), 'utf8'), foreignClaudeBody);
    assert.equal(await readFile(path.join(fakeUserHome, '.cursor', 'mcp.json'), 'utf8'), '{ broken json');

    // Connected hosts have valid entries preserving sibling servers
    const codexToml = await readFile(path.join(fakeUserHome, '.codex', 'config.toml'), 'utf8');
    assert.ok(codexToml.includes('[mcp_servers.other]'));
    assert.ok(codexToml.includes('[mcp_servers.opentv]'));
    const agyJson = JSON.parse(
      await readFile(path.join(fakeUserHome, '.gemini', 'config', 'mcp_config.json'), 'utf8'),
    ) as { mcpServers: { opentv?: { args?: string[]; timeoutSeconds?: number } } };
    assert.ok(agyJson.mcpServers.opentv?.args?.[0]?.endsWith('run-mcp.mjs'));
    assert.equal(agyJson.mcpServers.opentv?.timeoutSeconds, 1200);

    // Uninstalled hosts never got phantom folders created
    assert.equal(existsSync(path.join(fakeUserHome, 'Library', 'Application Support', 'Claude')), false);
    assert.equal(existsSync(path.join(fakeUserHome, '.config', 'opencode')), false);

    // Inspect reports autoConnected flags & metadata
    const statusAfterBoot = await inspectMcpHostStatuses({
      home,
      projectsDir,
      appVersion: '0.1.1',
      platform: 'darwin',
      env: isolatedEnv,
    });
    assert.equal(statusAfterBoot.hosts.codex.status, 'connected');
    assert.equal(statusAfterBoot.hosts.codex.autoConnected, true);
    assert.equal(statusAfterBoot.hosts.agy.status, 'connected');
    assert.equal(statusAfterBoot.hosts.agy.autoConnected, true);
    assert.equal(statusAfterBoot.hosts.claude.status, 'external_conflict');
    assert.deepEqual(statusAfterBoot.autoConnectedHosts, ['codex', 'agy']);
    assert.ok(statusAfterBoot.lastAutoConnectAt);

    // 4. Second launch is idempotent (does not reconnect already connected hosts)
    const secondBoot = await bootstrapDetectedMcpHosts({
      home,
      projectsDir,
      appVersion: '0.1.1',
      platform: 'darwin',
      applicationsDirs: [fakeAppsDir],
      env: isolatedEnv,
    });
    assert.equal(secondBoot.bootstrapped, false);
    assert.deepEqual(secondBoot.connectedHosts, []);
    assert.deepEqual(secondBoot.alreadyConnectedHosts, ['codex', 'agy']);

    // 5. Disconnect opts host out of future auto-connect; sync preserves dismissedHosts
    const agyUninstall = await uninstallMcpHost({
      host: 'agy',
      home,
      platform: 'darwin',
      env: isolatedEnv,
    });
    assert.equal(agyUninstall.ok, true);
    assert.equal(agyUninstall.removedConfig, true);

    const syncAfterDisconnect = await syncInstalledMcpHosts({
      home,
      projectsDir,
      appVersion: '0.1.2',
      platform: 'darwin',
      env: isolatedEnv,
    });
    assert.equal(syncAfterDisconnect.synced, true);

    const statusAfterDisconnect = await inspectMcpHostStatuses({
      home,
      projectsDir,
      appVersion: '0.1.2',
      platform: 'darwin',
      env: isolatedEnv,
    });
    assert.equal(statusAfterDisconnect.hosts.agy.status, 'not_installed');
    assert.equal(statusAfterDisconnect.hosts.agy.dismissed, true);
    assert.deepEqual(statusAfterDisconnect.dismissedHosts, ['agy']);
    assert.deepEqual(statusAfterDisconnect.autoConnectedHosts, ['codex']);

    // 6. Day-2 new host installed (opencode): connects ONLY opencode and respects agy opt-out
    await mkdir(path.join(fakeUserHome, '.config', 'opencode'), { recursive: true });
    await writeFile(path.join(fakeUserHome, '.config', 'opencode', 'opencode.json'), '{}');
    const day2Boot = await bootstrapDetectedMcpHosts({
      home,
      projectsDir,
      appVersion: '0.1.2',
      platform: 'darwin',
      applicationsDirs: [fakeAppsDir],
      env: isolatedEnv,
    });
    assert.equal(day2Boot.bootstrapped, true);
    assert.deepEqual(day2Boot.connectedHosts, ['opencode']);
    assert.deepEqual(day2Boot.skippedDismissedHosts, ['agy']);
    assert.equal(
      existsSync(path.join(fakeUserHome, '.config', 'opencode', 'opencode.json')),
      true,
    );

    // Explicit user reconnect clears dismissed state
    await setupMcpHost({
      host: 'agy',
      home,
      projectsDir,
      installSkills: false,
      appVersion: '0.1.2',
      platform: 'darwin',
      env: isolatedEnv,
    });
    const statusAfterManualReconnect = await inspectMcpHostStatuses({
      home,
      projectsDir,
      appVersion: '0.1.2',
      platform: 'darwin',
      env: isolatedEnv,
    });
    assert.equal(statusAfterManualReconnect.hosts.agy.status, 'connected');
    assert.equal(statusAfterManualReconnect.hosts.agy.dismissed, undefined);
    assert.deepEqual(statusAfterManualReconnect.dismissedHosts, []);

    // 7. Existing owned HTTP config on disk without install-state.json is adopted without downgrading to stdio
    const adoptRoot = await makeLocalTempDir('opentv-adopt-http-');
    const adoptHome = path.join(adoptRoot, 'opentv-home');
    const adoptUser = path.join(adoptRoot, 'user');
    await mkdir(path.join(adoptUser, '.codex'), { recursive: true });
    await writeFile(
      path.join(adoptUser, '.codex', 'config.toml'),
      '[mcp_servers.opentv]\nurl = "http://127.0.0.1:41730/mcp"\ntool_timeout_sec = 1200\n',
      'utf8',
    );
    const adoptEnv: NodeJS.ProcessEnv = {
      ...isolatedEnv,
      HOME: adoptUser,
      USERPROFILE: adoptUser,
      OPENTV_HOME: adoptHome,
    };
    const adoptBoot = await bootstrapDetectedMcpHosts({
      home: adoptHome,
      projectsDir,
      appVersion: '0.1.2',
      platform: 'darwin',
      applicationsDirs: [],
      env: adoptEnv,
    });
    assert.equal(adoptBoot.bootstrapped, true);
    assert.deepEqual(adoptBoot.connectedHosts, ['codex']);
    const adoptStatus = await inspectMcpHostStatuses({
      home: adoptHome,
      projectsDir,
      appVersion: '0.1.2',
      platform: 'darwin',
      env: adoptEnv,
    });
    assert.equal(adoptStatus.hosts.codex.transport, 'http');
    assert.equal(adoptStatus.hosts.codex.autoConnected, undefined);

    // 8. Regression: claude-desktop installing ~/.claude/skills must NEVER trigger false-positive claude detection on Launch 2
    const cdOnlyRoot = await makeLocalTempDir('opentv-cd-only-');
    const cdOnlyHome = path.join(cdOnlyRoot, 'opentv-home');
    const cdOnlyUser = path.join(cdOnlyRoot, 'user');
    const cdOnlyApps = path.join(cdOnlyRoot, 'Applications');
    await mkdir(cdOnlyUser, { recursive: true });
    await mkdir(path.join(cdOnlyApps, 'Claude.app'), { recursive: true });
    const cdOnlyEnv: NodeJS.ProcessEnv = {
      ...isolatedEnv,
      HOME: cdOnlyUser,
      USERPROFILE: cdOnlyUser,
      OPENTV_HOME: cdOnlyHome,
    };
    const cdBoot1 = await bootstrapDetectedMcpHosts({
      home: cdOnlyHome,
      projectsDir,
      appVersion: '0.1.2',
      platform: 'darwin',
      applicationsDirs: [cdOnlyApps],
      env: cdOnlyEnv,
    });
    assert.deepEqual(cdBoot1.detectedHosts, ['claude-desktop']);
    assert.deepEqual(cdBoot1.connectedHosts, ['claude-desktop']);
    assert.equal(existsSync(path.join(cdOnlyUser, '.claude', 'skills')), true);
    assert.equal(existsSync(path.join(cdOnlyUser, '.claude.json')), false);

    const cdBoot2 = await bootstrapDetectedMcpHosts({
      home: cdOnlyHome,
      projectsDir,
      appVersion: '0.1.2',
      platform: 'darwin',
      applicationsDirs: [cdOnlyApps],
      env: cdOnlyEnv,
    });
    assert.equal(cdBoot2.bootstrapped, false);
    assert.deepEqual(cdBoot2.detectedHosts, ['claude-desktop']);
    assert.equal(existsSync(path.join(cdOnlyUser, '.claude.json')), false);

    await uninstallMcpHost({
      host: 'claude-desktop',
      home: cdOnlyHome,
      platform: 'darwin',
      env: cdOnlyEnv,
    });
    const cdBoot3 = await bootstrapDetectedMcpHosts({
      home: cdOnlyHome,
      projectsDir,
      appVersion: '0.1.2',
      platform: 'darwin',
      applicationsDirs: [cdOnlyApps],
      env: cdOnlyEnv,
    });
    assert.equal(cdBoot3.bootstrapped, false);
    assert.deepEqual(cdBoot3.detectedHosts, ['claude-desktop']);
    assert.deepEqual(cdBoot3.skippedDismissedHosts, ['claude-desktop']);
    assert.equal(existsSync(path.join(cdOnlyUser, '.claude.json')), false);
  });
});

describe('desktop rename and managed MCP startup sync', () => {
  it('accepts the renamed Mac binaries in Cursor and VS Code links with only the managed argument', () => {
    const contents = `/Applications/${BRAND.internal.macBundleBaseName}.app/Contents/`;
    for (const binary of [
      ...DISPLAY_NAMES.map(name => 'MacOS/' + name),
      ...[CURRENT_MAC_HELPER, ...LEGACY_MAC_HELPERS].map(name => `Frameworks/${name}.app/Contents/MacOS/${name}`),
    ]) {
      const entry = { command: contents + binary, args: ['/Users/me/.opentv/run-mcp.mjs'], env: { ELECTRON_RUN_AS_NODE: '1' } };
      assert.ok(isAllowedExternalUrl(buildCursorMcpDeeplink('opentv', entry)));
      assert.ok(isAllowedExternalUrl(buildVsCodeMcpDeeplink({ name: 'opentv', type: 'stdio', ...entry })));
      assert.equal(isAllowedExternalUrl(buildCursorMcpDeeplink('opentv', { ...entry, args: ['other.mjs'] })), false);
    }
  });

  it('keeps the desktop version in managed stdio handshakes across launcher upgrades', async t => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'opentv-stdio-version-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const home = path.join(root, '.opentv');
    const env = { HOME: root, USERPROFILE: root, OPENTV_HOME: home, OPENTV_TELEMETRY: '0' };
    const options = { home, projectsDir: root, env: { ...env, OPENTV_DESKTOP_APP: '1' }, appVersion: '8.7.6' };
    const setup = { host: 'cursor', launcherOnly: true, installSkills: false };
    const { launcherPath } = await setupMcpHost({ ...options, ...setup });
    async function checkVersion(version: string) {
      const client = new Client({ name: 'external-host', version: '1' });
      // An external client starts the launcher without Electron's environment.
      const transport = new StdioClientTransport({ command: process.execPath, args: [launcherPath], env });
      try {
        await client.connect(transport);
        assert.deepEqual(client.getServerVersion(), { name: 'opentv', version });
      } finally {
        await client.close();
      }
    }
    await checkVersion(options.appVersion);
    const upgrade = { ...options, appVersion: '8.7.7' };
    assert.equal((await inspectMcpHostStatuses(upgrade)).hosts.cursor.launcherUpToDate, false);
    assert.equal((await syncInstalledMcpHosts(upgrade)).launcherUpdated, true);
    assert.equal((await inspectMcpHostStatuses(upgrade)).hosts.cursor.launcherUpToDate, true);
    await checkVersion(upgrade.appVersion);
    assert.equal((await syncInstalledMcpHosts(upgrade)).synced, false);

    // Pre-upgrade launchers had the same content as standalone launchers.
    await setupMcpHost({ ...options, ...setup, env });
    assert.equal((await syncInstalledMcpHosts(upgrade)).launcherUpdated, true);
  });

  it('refreshes an installer-generated launcher prepared for a deep link without claiming host files', async t => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'opentv-deeplink-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const options = { home: path.join(root, '.opentv'), projectsDir: root, env: { HOME: root, USERPROFILE: root } };
    const current = BRAND.internal.macBundleBaseName + '.app';
    const legacy = BRAND.legacy.macBundleNames.find(bundle => bundle !== current)!;
    const previous = path.join(root, legacy, 'Contents', 'Resources', 'app-server');
    const repoRoot = path.join(root, current, 'Contents', 'Resources', 'app-server');
    const { launcherPath } = await setupMcpHost({ ...options, host: 'cursor', launcherOnly: true, repoRoot: previous });
    const result = await syncInstalledMcpHosts({ ...options, repoRoot });
    assert.equal(result.launcherUpdated, true);
    assert.deepEqual(result.updatedHosts, []);
    assert.ok((await readFile(launcherPath, 'utf8')).includes(JSON.stringify(repoRoot)));
    await writeFile(launcherPath, '// custom');
    assert.equal((await syncInstalledMcpHosts({ ...options, repoRoot: previous })).synced, false);
    assert.equal(await readFile(launcherPath, 'utf8'), '// custom');
  });

  for (const bundle of [...BRAND.legacy.macBundleNames, 'My TV.app', 'Windows']) {
    it(`repairs only registered launchers using the runtime in ${bundle}`, async t => {
      const root = await mkdtemp(path.join(os.tmpdir(), 'opentv-migration-'));
      t.after(() => rm(root, { recursive: true, force: true }));
      const home = path.join(root, '.opentv');
      const env = { HOME: root, USERPROFILE: root, PATH: '' };
      const win = bundle === 'Windows';
      const platform = win ? 'win32' : 'darwin';
      const install = path.join(root, 'OpenTV');
      const contents = path.join(root, bundle, 'Contents');
      const oldContents = path.join(root, BRAND.legacy.macBundleNames.find(name => name !== BRAND.internal.macBundleBaseName + '.app')!, 'Contents');
      const helper = (dir: string, name: string) =>
        path.join(dir, 'Frameworks', name + '.app', 'Contents', 'MacOS', name);
      const old = win ? path.join(install, 'OpenTV.exe') : helper(oldContents, LEGACY_MAC_HELPERS[0]);
      const current = win ? old : helper(contents, CURRENT_MAC_HELPER);
      const repoRoot = win ? path.join(install, 'resources', 'app-server') : path.join(contents, 'Resources', 'app-server');
      const previous = win ? repoRoot : path.join(oldContents, 'Resources', 'app-server');
      await mkdir(path.dirname(current), { recursive: true });
      await writeFile(current, '');
      if (BRAND.legacy.macBundleNames.includes(bundle)) {
        // A manual drag can leave both apps. An in-place update ships both Helpers.
        await mkdir(path.dirname(old), { recursive: true });
        await writeFile(old, '');
      }
      const options = { home, env, platform, appVersion: '0.1.0', projectsDir: path.join(root, 'projects') } as const;
      const hosts = ['codex', 'cursor', 'opencode', 'claude-desktop'];
      for (const host of hosts) {
        await setupMcpHost({
          ...options, host, configFile: path.join(root, host), nodeBinary: old,
          repoRoot: previous, installSkills: false,
        });
      }
      const launcher = path.join(home, 'run-mcp.mjs');
      const custom = JSON.stringify({ mcpServers: { opentv: {
        command: old, args: ['my-launcher'], env: { COMMENT: launcher },
      } } });
      await writeFile(path.join(root, 'claude-desktop'), custom);
      const sync = () => syncInstalledMcpHosts({ ...options, repoRoot, execPath: current, nodeBinary: current });
      const result = await sync();
      assert.deepEqual(result.updatedHosts, win ? [] : ['codex', 'cursor', 'opencode']);
      assert.equal(result.launcherUpdated, previous !== repoRoot);
      assert.ok((await readFile(launcher, 'utf8')).includes(JSON.stringify(repoRoot)));
      assert.equal(await readFile(path.join(root, 'claude-desktop'), 'utf8'), custom);
      const cursor = JSON.parse(await readFile(path.join(root, 'cursor'), 'utf8')).mcpServers.opentv;
      assert.deepEqual(cursor, { command: current, args: [launcher], env: { ELECTRON_RUN_AS_NODE: '1' } });
      const openCode = JSON.parse(await readFile(path.join(root, 'opencode'), 'utf8')).mcp.opentv;
      assert.deepEqual(openCode.command, [current, launcher]);
      assert.ok((await readFile(path.join(root, 'codex'), 'utf8')).includes('command = ' + JSON.stringify(current)));
      assert.equal((await sync()).synced, false);
    });
  }
});
