import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { parse } from 'yaml';

const { jobs } = parse(readFileSync('.github/workflows/ci.yml', 'utf8'));
const steps = jobs.core.steps;
const bash = process.platform === 'win32' ? 'C:/Program Files/Git/bin/bash.exe' : 'bash';

function fixture(t: TestContext) {
  const cwd = mkdtempSync(join(tmpdir(), 'harness test-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  git('init', '-q');
  const commit = () => git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
    'commit', '-qm', 'fixture', '--allow-empty', '--no-gpg-sign');
  writeFileSync(join(cwd, 'oxlint-suppressions.json'), '{}');
  git('add', '.');
  commit();
  const parent = git('rev-parse', 'HEAD');
  git('update-ref', 'refs/remotes/origin/trunk', parent);
  commit();
  copyFileSync('.github/scripts/check-harness.sh', join(cwd, 'check-harness.sh'));
  mkdirSync(join(cwd, 'node_modules/.bin'), { recursive: true });

  function run(command: string, ...args: string[]) {
    const result = spawnSync(bash, ['-eo', 'pipefail', '-c', `
      export RUNNER_TEMP=. GITHUB_STEP_SUMMARY=summary GITHUB_OUTPUT=output
      ${command}`, 'test', ...args], { cwd, encoding: 'utf8' });
    assert.ifError(result.error);
    return { status: result.status, log: result.stdout + result.stderr };
  }

  function verify(code: number, report: string, base = 'HEAD^1') {
    writeFileSync(join(cwd, 'node_modules/.bin/od-harness'), `#!/usr/bin/env bash
echo "$*" > invocation
echo '${report}'
exit ${code}
`, { mode: 0o755 });
    // Git Bash may resolve Windows timeout.exe, and macOS lacks GNU timeout.
    return run(`
      timeout() { shift 3; "$@"; }
      export DEFAULT_BRANCH=trunk
      source ./check-harness.sh "$1"
    `, base);
  }

  const read = (file: string) => readFileSync(join(cwd, file), 'utf8').trim();
  return { git, parent, run, verify, read };
}

const pass = '{"exitCode":0,"ok":true,"diagnostics":[]}';

test('PR verifies against the checked-out merge parent', t => {
  const { verify, read } = fixture(t);
  const result = verify(0, pass);
  assert.equal(result.status, 0, result.log);
  assert.equal(read('invocation'), 'verify --base HEAD^1 --format json');
});

test('structured findings fail with exit 1 and a diagnostic summary', t => {
  const { verify, read } = fixture(t);
  const result = verify(1, JSON.stringify({
    exitCode: 1, ok: false, diagnostics: [{ kind: 'lint', severity: 'error', file: 'broken.ts', line: 1 }],
  }));
  assert.equal(result.status, 1, result.log);
  assert.match(result.log, /::error::Harness found violations/);
  assert.match(read('summary'), /broken\.ts/);
});

test('notices alone pass, while suppression growth blocks like other findings', t => {
  const { verify, read } = fixture(t);
  const notice = { kind: 'lint', severity: 'notice' };
  const clean = verify(0, JSON.stringify({ exitCode: 0, ok: true, diagnostics: [notice] }));
  assert.equal(clean.status, 0, clean.log);
  const growth = verify(1, JSON.stringify({
    exitCode: 1, ok: false, diagnostics: [notice, { kind: 'suppression-growth', file: 'new.ts', line: 1 }],
  }));
  assert.equal(growth.status, 1, growth.log);
  assert.match(read('summary'), /1 diagnostics[\s\S]*suppression-growth/);
});

test('no usable base fails unverified even if the tool would pass an empty diff', t => {
  const { git, verify } = fixture(t);
  git('update-ref', 'refs/remotes/origin/trunk', 'HEAD');
  for (const base of ['', 'missing-survey-ref']) {
    const result = verify(0, pass, base);
    assert.equal(result.status, 2, result.log);
    assert.match(result.log, /::error::.*unverified.*base/i);
  }
});

test('dependency installation failure fails the required harness step', t => {
  const { run } = fixture(t);
  const step = steps.find((s: { name?: string }) => s.name === 'Harness unavailable');
  assert.match(step.if, /!cancelled\(\).*run_harness == 'true'.*install.outcome != 'success'/);
  const result = run(step.run);
  assert.equal(result.status, 2, result.log);
  assert.match(result.log, /::error::.*installation failed/i);
});

for (const [reason, code, report] of [
  ['tool exit 2', 2, ''],
  ['tool exit 2 despite a clean report', 2, pass],
  ['launch error', 127, ''],
  ['timeout', 124, ''],
  ['conflicting reports', 0, '{}\n' + pass],
  ['incomplete success', 0, '{}'],
  ['missing diagnostics', 0, '{"exitCode":0,"ok":true}'],
  ['clean with a finding', 0, '{"exitCode":0,"ok":true,"diagnostics":[{"kind":"lint"}]}'],
  ['findings with a clean report', 1, pass],
  ['only notices on failure', 1, '{"exitCode":1,"ok":false,"diagnostics":[{"kind":"lint","severity":"notice"}]}'],
  ['unstructured failure', 1, ''],
] as const) {
  test(`${reason} fails unverified without blaming code`, t => {
    const result = fixture(t).verify(code, report);
    assert.equal(result.status, 2, result.log);
    assert.match(result.log, /::error::.*unverified/i);
    assert.doesNotMatch(result.log, /found violations/);
  });
}

test('push scope enables harness and passes the previous tip', t => {
  const { run, parent, read } = fixture(t);
  const scope = jobs.scope.steps.find((s: { id?: string }) => s.id === 'scope');
  const result = run('EVENT_NAME=push PUSH_BEFORE_SHA="$1"\n' + scope.run, parent);
  assert.equal(result.status, 0, result.log);
  assert.match(read('output'), /^run_harness=true$/m);
  const check = steps.find((s: { name?: string }) => s.name === 'Check harness on changed files');
  assert.match(check.env.BASE, /'pull_request' && 'HEAD\^1' \|\| github.event.before/);
  assert.match(check.env.DEFAULT_BRANCH, /github.event.repository.default_branch/);
});

test('first pushes and dispatches compare with the default branch fork point', t => {
  const { parent, verify, read } = fixture(t);
  for (const base of ['0'.repeat(40), '']) {
    const result = verify(0, pass, base);
    assert.equal(result.status, 0, result.log);
    assert.equal(read('invocation'), `verify --base ${parent} --format json`);
  }
});
