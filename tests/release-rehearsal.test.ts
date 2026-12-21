import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { parse } from 'yaml';
import { BRAND } from '../shared/brand.ts';
import { installerKey } from '../scripts/release/installer-key.ts';
import { checkRehearsalJobs } from '../scripts/release/rehearsal.ts';

const workflow = (name: string) => parse(readFileSync('.github/workflows/desktop-' + name + '.yml', 'utf8'));
const rehearsal = workflow('rehearsal');
const release = workflow('release').jobs.candidate;
const repo = 'owner/repo';
type Step = { name?: string; run?: string; uses?: string; id?: string };

function sparse(t: TestContext, job: typeof release, missing?: string) {
  const dir = mkdtempSync(join(tmpdir(), 'desktop-rehearsal-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const checkout = job.steps.find((s: Step) => s.uses?.startsWith('actions/checkout@'));
  assert.equal(checkout.with['fetch-depth'], 0);
  for (const path of checkout.with['sparse-checkout'].trim().split('\n')) cpSync(path, join(dir, path), { recursive: true });
  const env = { PATH: dir + ':' + dirname(process.execPath) + ':/usr/bin:/bin', HOME: dir, GITHUB_REPOSITORY: repo, GITHUB_REPOSITORY_ID: BRAND.repositoryId };
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, env, encoding: 'utf8' }).trim();
  git('init', '-q');
  const commit = () => {
    git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'Fixture', '--allow-empty');
    return git('rev-parse', 'HEAD');
  };
  git('add', '.');
  // Only the historical target lacks this file. The workflow's checkout has it.
  if (missing) git('rm', '--cached', missing);
  const sha = commit();
  if (missing) git('add', missing);
  const main = commit();
  git('update-ref', 'refs/remotes/origin/main', main);
  const other = commit();
  writeFileSync(join(dir, 'gh'), `#!/bin/sh
case "$2" in
  */actions/workflows/ci.yml/runs*event=push*head_sha=${sha}*branch=main*) echo "$RUNS" ;;
  */actions/runs/123/jobs*) echo "$JOBS" ;;
  *) exit 42 ;;
esac
`, { mode: 0o755 });
  const run = {
    id: 123, head_sha: sha, head_branch: 'main', status: 'completed', conclusion: 'success',
    head_repository: { full_name: repo }, path: '.github/workflows/ci.yml', event: 'push',
  };
  const execute = (script: string, inputs: NodeJS.ProcessEnv) =>
    spawnSync('bash', ['-eo', 'pipefail', '-c', script], { cwd: dir, encoding: 'utf8', env: { ...env, ...inputs } });
  return { dir, sha, other, execute, run };
}

test('sparse rehearsal entry requires a full SHA on main, stable version, green push job and target notes', t => {
  const { target } = rehearsal.jobs;
  const { dir, sha, other, execute, run } = sparse(t, target);
  const step = target.steps.find((s: Step) => s.id === 'validate');
  const output = join(dir, 'output');
  const check = (patch: NodeJS.ProcessEnv) => execute(step.run, {
    GITHUB_REF: 'refs/heads/main', GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_OUTPUT: output,
    TARGET_SHA: sha, TARGET_VERSION: '0.1.4', RUNS: JSON.stringify({ workflow_runs: [run] }),
    JOBS: JSON.stringify({ jobs: [{ name: 'OpenTV checks', conclusion: 'success' }] }), ...patch,
  });
  for (const patch of [
    { TARGET_SHA: '' }, { TARGET_SHA: sha.slice(0, 7) }, { TARGET_SHA: other },
    { TARGET_VERSION: '1.2' }, { TARGET_VERSION: '1.2.3-test.1' }, { TARGET_VERSION: 'v1.2.3' },
    { TARGET_VERSION: '91.2.3' }, { GITHUB_REF: 'refs/tags/main' }, { GITHUB_REPOSITORY_ID: '1' },
    { RUNS: '{"workflow_runs":[]}' }, { JOBS: '{"jobs":[{"name":"OpenTV checks","conclusion":"skipped"}]}' },
    { RUNS: JSON.stringify({ workflow_runs: [{ ...run, conclusion: 'failure' }, run] }) },
  ]) assert.notEqual(check(patch).status, 0, JSON.stringify(patch));
  const ok = check({});
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(readFileSync(output, 'utf8'), `sha=${sha}\ntag=v0.1.4\n`);
});

test('a green historical target missing a confirmation script fails before signing', t => {
  const { target } = rehearsal.jobs;
  const step = target.steps.find((s: Step) => s.id === 'validate');
  for (const file of ['rehearsal.ts', 'evidence.ts', 'assemble.ts']) {
    const missing = 'scripts/release/' + file;
    const { dir, sha, execute, run } = sparse(t, target, missing);
    const result = execute(step.run, {
      GITHUB_REF: 'refs/heads/main', GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_OUTPUT: join(dir, 'output'),
      TARGET_SHA: sha, TARGET_VERSION: '0.1.4', RUNS: JSON.stringify({ workflow_runs: [run] }),
      JOBS: JSON.stringify({ jobs: [{ name: 'OpenTV checks', conclusion: 'success' }] }),
    });
    assert.notEqual(result.status, 0);
    assert.ok(result.stderr.includes('Target commit ' + sha + ' is missing ' + missing), result.stderr);
  }
});

test('a stable tag verifies main push CI before signing without a prior rehearsal run', t => {
  const { sha, execute, run } = sparse(t, release);
  const gate = release.steps.find((s: Step) => s.run?.includes('requireMainCI'));
  assert.equal(gate.if, "steps.target.outputs.channel == 'stable' && !inputs.dry_run");
  assert.equal(gate.env.GH_TOKEN, '${{ github.token }}');
  assert.ok(release.steps.indexOf(gate) > release.steps.findIndex((s: Step) => s.id === 'target'));
  assert.ok(release.steps.indexOf(gate) < release.steps.findIndex((s: Step) => s.id === 'build'));
  assert.doesNotMatch(JSON.stringify(workflow('release')), /rehearsal/i);
  // The sparse fixture serves only main push CI and its jobs. Any other API request fails.
  const check = (runs: object[], conclusion = 'success') => execute(gate.run, {
    GITHUB_SHA: sha, RUNS: JSON.stringify({ workflow_runs: runs }),
    JOBS: JSON.stringify({ jobs: [{ name: 'OpenTV checks', conclusion }] }),
  });
  const pass = check([run]);
  assert.equal(pass.status, 0, pass.stderr);
  assert.notEqual(check([]).status, 0);
  assert.notEqual(check([{ ...run, conclusion: 'failure' }, run]).status, 0);
  assert.notEqual(check([run], 'skipped').status, 0);
});

test('rehearsal forwards only the declared signing and read-only cache secrets used by packaging', () => {
  const { secrets } = rehearsal.jobs.candidate;
  const { on, jobs } = workflow('candidate');
  const allowed = [
    'APPLE_SIGNING_CERTIFICATE_BASE64', 'APPLE_SIGNING_CERTIFICATE_PASSWORD', 'APPLE_TEAM_ID',
    'APPLE_APP_SPECIFIC_PASSWORD', 'APPLE_ID', 'CERTUM_EMAIL', 'CERTUM_OTP',
    'CLOUDFLARE_R2_CI_CACHE_PUBLIC_ORIGIN', 'CLOUDFLARE_R2_CI_CACHE_BUCKET', 'CLOUDFLARE_R2_CI_CACHE_URL',
    'CLOUDFLARE_R2_CI_CACHE_READ_AK', 'CLOUDFLARE_R2_CI_CACHE_READ_SK',
  ].sort();
  assert.notEqual(secrets, 'inherit');
  assert.deepEqual(Object.keys(secrets).sort(), allowed);
  for (const name of allowed) {
    assert.ok(Object.hasOwn(on.workflow_call.secrets, name), name);
    assert.equal(secrets[name], '${{ secrets.' + name + ' }}');
  }
  // Signed production builds skip cache writes and test endpoint injection.
  const used = new Set(Array.from(JSON.stringify(jobs.package.steps).matchAll(/secrets\.([A-Z0-9_]+)/g), m => m[1]));
  for (const name of ['CLOUDFLARE_R2_CI_CACHE_WRITE_AK', 'CLOUDFLARE_R2_CI_CACHE_WRITE_SK', 'OPENTV_TEST_ENDPOINTS']) used.delete(name);
  assert.deepEqual([...used].sort(), allowed);
});

test('the same run signs and upgrades all three platforms without entering publication or a preview', () => {
  const { candidate, upgrade, confirm } = rehearsal.jobs;
  assert.deepEqual(Object.keys(rehearsal.on), ['workflow_dispatch']);
  for (const name of ['sha', 'version']) assert.equal(rehearsal.on.workflow_dispatch.inputs[name].required, true);
  assert.equal(rehearsal['run-name'], 'Rehearse v${{ inputs.version }} at ${{ inputs.sha }}');
  assert.equal(candidate.needs, 'target');
  assert.equal(candidate.uses, './.github/workflows/desktop-candidate.yml');
  assert.deepEqual(candidate.with, {
    rehearsal_sha: '${{ needs.target.outputs.sha }}', rehearsal_tag: '${{ needs.target.outputs.tag }}',
    profile: 'release', api_env: 'prod', update_channel: 'stable', mac_arm64_runner: 'macos-15',
    include_mac_x64: true, sign: true, notarize: true,
  });
  assert.doesNotMatch(JSON.stringify(rehearsal), /FEISHU|CACHE_WRITE|R2_RELEASES|SENTRY_AUTH_TOKEN|OPENTV_TEST_ENDPOINTS|production-release|release-sync|gh release|contents":"write/);
  assert.deepEqual(upgrade.needs, ['target', 'candidate']);
  assert.equal(upgrade.uses, './.github/workflows/desktop-install-check.yml');
  assert.equal(upgrade.with.candidate_run, '${{ github.run_id }}');
  assert.equal(upgrade.with.rehearsal_sha, candidate.with.rehearsal_sha);
  for (const name of ['candidate', 'install-check']) {
    const { on, jobs } = workflow(name);
    assert.equal(on.workflow_dispatch.inputs.rehearsal_sha, undefined);
    const checkout = (jobs.package ?? jobs.verify).steps.find((s: Step) => s.uses?.startsWith('actions/checkout@'));
    assert.match(checkout.with.ref, /inputs.rehearsal_sha/);
  }
  assert.deepEqual(confirm.needs, ['target', 'candidate', 'upgrade']);
  assert.equal(confirm.name, 'Confirm ${{ needs.target.outputs.tag }} at ${{ needs.target.outputs.sha }}');
  assert.equal(confirm.steps.at(-1).name, 'Verify upgrades and assemble packages');
  assert.match(confirm.steps.at(-1).run, /checkRehearsalJobs\(GITHUB_RUN_ID[\s\S]*await assemble/);
});

test('confirmation rejects missing signing, smoke or upgrade evidence on any platform', () => {
  const assets = ['mac-arm64.dmg', 'mac-x64.dmg', 'win-x64-setup.exe'].map((name, i) =>
    ({ name, id: i + 1, digest: 'sha256:' + 'a'.repeat(64), created_at: '2026-01-01' }));
  const job = (name: string, ...steps: string[]) => ({ name, conclusion: 'success', started_at: '2026-04-01',
    steps: steps.map(name => ({ name, conclusion: 'success' })) });
  const mac = job('mac', 'Sign and notarize macOS app and DMG', 'Smoke test the packaged macOS UI');
  const win = job('win', 'Verify NSIS installer and every installed Windows executable and DLL', 'Smoke test the installed Windows UI');
  const jobs = [mac, mac, win, ...['macos-15', 'macos-15-intel', 'windows-2025'].map(os =>
    job(`upgrade / Verify ${os} from release 456 ${installerKey(assets)}`,
      'Verify upgrade driver for hardened Electron', 'Check installation or real upgrade'))];
  const check = (list: typeof jobs, id: unknown = 456) => checkRehearsalJobs('123', path =>
    JSON.stringify(path === 'releases/latest' ? { id, assets } : { jobs: list }));
  check(jobs);
  for (const id of [null, 0, -1, 1.5, '456', Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => check(jobs, id), /Invalid latest stable release ID/);
  }
  for (const [i, j] of jobs.entries()) {
    for (const step of j.steps) assert.throws(() => check(jobs.with(i, { ...j, steps: j.steps.filter(s => s !== step) })));
  }
});
