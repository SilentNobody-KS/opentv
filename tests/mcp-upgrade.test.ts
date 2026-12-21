import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { fingerprint, lookup, parseConfig } from '../server/agent-models/engine/patch.ts';
import { inspectMcpHostStatuses, setupMcpHost, syncInstalledMcpHosts } from '../server/mcp/hosts.ts';
import { InstallTransaction } from '../server/mcp/install-transaction.ts';

const endpoint = 'http://127.0.0.1:49201/mcp';
const session = { endpoint, token: 'test-session' };
const samples = { codex: 'codex.toml', claude: 'claude-code.json', cursor: 'cursor.json',
  'claude-desktop': 'claude-desktop.json', agy: 'agy.json', opencode: 'opencode.jsonc', hermes: 'hermes.yaml' };

async function legacy(t: TestContext) {
  const root = await mkdtemp(path.join(tmpdir(), 'upgrade '));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = path.join(root, '.opentv');
  const repoRoot = path.join(root, 'studio');
  const launcherPath = path.join(home, 'run-mcp.mjs');
  await mkdir(home);
  const hosts: Record<string, object> = {};
  for (const [host, name] of Object.entries(samples)) {
    const configFile = path.join(root, name);
    const text = (await readFile(new URL('./fixtures/mcp-0.1.3/' + name, import.meta.url), 'utf8'))
      .replace('/home/example/升级 模拟/.opentv/run-mcp.mjs', JSON.stringify(launcherPath).slice(1, -1))
      .replace('/usr/bin/node', JSON.stringify(process.execPath).slice(1, -1));
    await writeFile(configFile, text);
    const format = host === 'codex' ? 'toml' : host === 'hermes' ? 'yaml' : host === 'opencode' ? 'jsonc' : 'json';
    const key = format === 'json' ? 'mcpServers' : host === 'opencode' ? 'mcp' : 'mcp_servers';
    const entry = lookup(parseConfig(format, text), [key, 'opentv']);
    hosts[host] = { configFile, launcherPath, endpoint, transport: host === 'claude-desktop' ? 'stdio' : 'http',
      entryHash: fingerprint(entry), updatedAt: new Date().toISOString() };
  }
  const stateFile = path.join(home, 'install-state.json');
  await writeFile(stateFile, JSON.stringify({ managedBy: '@opentv/installer', appVersion: '0.1.3', hosts,
    repoRoot, projectsDir: root, launcherPath }));
  return { root, home, repoRoot, projectsDir: root, env: { HOME: root, USERPROFILE: root }, session, stateFile };
}

test('0.1.3 non-default HTTP entries require the current bearer and follow later port rotation', async t => {
  const opts = await legacy(t);
  const hosts = Object.keys(samples).filter(host => host !== 'claude-desktop');
  const before = await inspectMcpHostStatuses(opts);
  for (const host of hosts) assert.equal(before.hosts[host].status, 'outdated', host);
  const candidate = { ...session, profile: 'candidate-test' as const };
  assert.deepEqual((await syncInstalledMcpHosts({ ...opts, session: candidate })).updatedHosts, []);
  for (const current of [session, { endpoint: 'http://127.0.0.1:49202/mcp', token: 'rotated-session' }]) {
    const options = { ...opts, session: current };
    assert.deepEqual((await syncInstalledMcpHosts(options)).updatedHosts.sort(), hosts.sort());
    const after = await inspectMcpHostStatuses(options);
    for (const host of Object.keys(samples)) assert.equal(after.hosts[host].status, 'connected', host);
    assert.ok(!(await readFile(opts.stateFile, 'utf8')).includes(current.token));
  }
});

test('pre-fingerprint installers can adopt stock entries but preserve edited settings', async t => {
  const opts = await legacy(t);
  const state = JSON.parse(await readFile(opts.stateFile, 'utf8'));
  state.appVersion = '0.1.2';
  for (const host of Object.keys(samples)) delete state.hosts[host].entryHash;
  await writeFile(opts.stateFile, JSON.stringify(state));
  const file = path.join(opts.root, samples.cursor);
  const edited = JSON.stringify({ mcpServers: { opentv: { url: endpoint, timeout: 999 } } });
  await writeFile(file, edited);
  const result = await syncInstalledMcpHosts(opts);
  assert.ok(result.updatedHosts.includes('claude'));
  assert.equal(await readFile(file, 'utf8'), edited);
  assert.equal((await inspectMcpHostStatuses(opts)).hosts.cursor.status, 'outdated');
});

test('ambiguous legacy ports and explicit custom endpoints are preserved without claiming a connection', async t => {
  const opts = await legacy(t);
  const other = { ...opts, session: { ...session, endpoint: 'http://127.0.0.1:49100/mcp' } };
  assert.deepEqual((await syncInstalledMcpHosts(other)).updatedHosts, []);
  const file = path.join(opts.root, samples.cursor);
  await setupMcpHost({ ...other, host: 'cursor', endpoint, transport: 'http' });
  const original = await readFile(file, 'utf8');
  assert.equal((await inspectMcpHostStatuses(opts)).hosts.cursor.status, 'outdated');
  await syncInstalledMcpHosts(opts);
  assert.equal(await readFile(file, 'utf8'), original);
});

test('one read-only skill leaves other skills and HTTP migration writable and can be retried', async t => {
  const opts = await legacy(t);
  for (const name of ['blocked', 'writable']) {
    const dir = path.join(opts.repoRoot, 'skills', name);
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, 'SKILL.md'), name);
  }
  const state = JSON.parse(await readFile(opts.stateFile, 'utf8'));
  const skills = path.join(opts.root, 'skills');
  state.hosts.codex.skillsDirectory = state.hosts.claude.skillsDirectory = skills;
  await writeFile(opts.stateFile, JSON.stringify(state));
  const apply = InstallTransaction.prototype.apply;
  const mock = t.mock.method(InstallTransaction.prototype, 'apply', async function (this: InstallTransaction, changes: Parameters<typeof apply>[0]) {
    if (changes.some(c => c.file.startsWith(path.join(skills, 'blocked')))) throw Object.assign(new Error('private path'), { code: 'EACCES' });
    await apply.call(this, changes);
  });
  const result = await syncInstalledMcpHosts(opts);
  assert.ok(result.updatedHosts.includes('cursor'));
  assert.deepEqual(result.updatedSkills, ['writable']);
  assert.deepEqual(result.skippedSkills, ['blocked']);
  assert.deepEqual(result.failedHosts, ['codex', 'claude']);
  assert.ok(!JSON.stringify(result).includes('private path'));
  mock.mock.restore();
  assert.deepEqual((await syncInstalledMcpHosts(opts)).updatedSkills, ['blocked']);
});
