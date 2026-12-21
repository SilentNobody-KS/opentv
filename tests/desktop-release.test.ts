import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, matchesGlob } from 'node:path';
import { test, type TestContext } from 'node:test';
import { parse, stringify } from 'yaml';
import { manualInstaller } from '../desktop/src/updateFeed.ts';
import { channelObjects } from '../scripts/release/channel.ts';
import { BRAND } from '../shared/brand.ts';
import { checkInstalledClients } from '../scripts/release/compatibility.ts';
import { assemble } from '../scripts/release/assemble.ts';
import { plan, sha256, sums, verify } from '../scripts/release/manifest.ts';
import { rulesetCases } from './helpers/release-rules.ts';
import { candidateCommit, checkPublication } from '../scripts/release/prepare-draft.ts';

const repo = 'nexu-io/opentv';
const date = '2026-12-16T09:15:10.697Z';
const shellEnv = { PATH: process.env.PATH };

test('install checks download arm64 Mac packages without symbols or E2E reports', () => {
  const workflow = parse(readFileSync(new URL('../.github/workflows/desktop-install-check.yml', import.meta.url), 'utf8'));
  // Intel can precede Apple silicon in the install matrix.
  const entries: { os: string; artifact: string }[] = [
    { os: 'macos-15-intel', artifact: '*-macos-15-intel-x64' }, ...workflow.jobs.verify.strategy.matrix.include,
  ];
  const arm = entries.find(entry => entry.os === 'macos-15' && entry.artifact.endsWith('-arm64'));
  assert.ok(arm);
  const { artifact } = arm;
  for (const runner of ['macos-15', 'macos-26']) assert.ok(matchesGlob(`desktop-${runner}-arm64`, artifact));
  for (const name of ['desktop-symbols-macOS-arm64', 'desktop-e2e-macOS-arm64', 'desktop-macos-15-intel-x64']) {
    assert.ok(!matchesGlob(name, artifact), name);
  }
});

test('install checks download both historical and neutral candidate packages for the selected platform only', t => {
  const { jobs: { verify } } = parse(readFileSync(new URL('../.github/workflows/desktop-install-check.yml', import.meta.url), 'utf8'));
  const script = (needle: string): string => verify.steps.find((step: { run?: string }) => step.run?.includes(needle)).run;
  const download = script('candidateCommit').split('\nJS\n')[1].split('\nfi')[0];
  const upgrade = script('upgrade.mjs');
  const select = upgrade.slice(upgrade.indexOf('shopt -s nullglob'), upgrade.indexOf('args=('));
  const dir = mkdtempSync(join(tmpdir(), 'opentv-check-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const candidates = [
    'desktop-macos-15-arm64', 'OpenDesign-TV-macos-15-arm64',
    'desktop-windows-2025-x64', 'OpenDesign-TV-windows-2025-x64',
    'desktop-symbols-macOS-arm64', 'desktop-e2e-macOS-arm64', 'desktop-macos-15-intel-x64',
    'test-pr-32-abc-desktop-windows-2025-x64', 'other-macos-15-arm64',
  ];
  for (const os of ['windows-2025', 'macos-15']) {
    const { artifact } = verify.strategy.matrix.include.find((entry: { os: string }) => entry.os === os);
    const result = spawnSync('bash', ['-ec', 'gh() { printf "%s\\n" "$@"; }\n' + download], {
      encoding: 'utf8', env: { ...shellEnv, CANDIDATE_RUN: '123', PATTERN: artifact, INSTALL_OS: os },
    });
    assert.equal(result.status, 0, result.stderr);
    const args = result.stdout.trim().split('\n');
    const patterns = args.filter((_, i) => args[i - 1] === '--pattern');
    const expected = os === 'macos-15' ? candidates.slice(0, 2) : candidates.slice(2, 4);
    assert.deepEqual(candidates.filter(name => patterns.some(pattern => matchesGlob(name, pattern))), expected);
    for (const name of expected) {
      const cwd = join(dir, name);
      const path = 'candidate/' + name;
      mkdirSync(join(cwd, path), { recursive: true });
      writeFileSync(join(cwd, path, 'candidate-api-env.txt'), 'prod');
      const check = spawnSync('bash', ['-ec', select + 'printf "%s" "${dirs[0]}"'], { cwd, encoding: 'utf8' });
      assert.equal(check.status, 0, check.stderr);
      assert.equal(check.stdout, path);
    }
  }
});

test('only accepts a successful candidate dispatch from this repository', () => {
  const run = {
    id: 123, path: '.github/workflows/desktop-candidate.yml', event: 'workflow_dispatch',
    head_sha: 'a'.repeat(40), status: 'completed', conclusion: 'success', head_repository: { full_name: repo },
  };
  assert.equal(candidateCommit(run, repo, '123'), run.head_sha);
  for (const change of [
    { id: 124 }, { path: '.github/workflows/ci.yml' }, { event: 'pull_request' },
    { head_sha: 'main' }, { status: 'in_progress' }, { conclusion: 'failure' },
    { head_repository: { full_name: 'other/fork' } },
  ]) {
    assert.throws(() => candidateCommit({ ...run, ...change }, repo, '123'));
  }
});

test('automatic publication requires a tagged candidate with signed Windows and two notarized Macs', () => {
  const run = {
    id: 123, path: '.github/workflows/desktop-candidate.yml', event: 'workflow_dispatch', head_branch: 'v0.1.4',
    head_sha: 'a'.repeat(40), status: 'completed', conclusion: 'success', head_repository: { full_name: repo },
  };
  const workflow = parse(readFileSync(new URL('../.github/workflows/desktop-candidate.yml', import.meta.url), 'utf8'));
  const job = (pattern: RegExp) => ({
    conclusion: 'success',
    steps: workflow.jobs.package.steps.filter((step: { name?: string }) => pattern.test(step.name ?? '') || /^(Attest desktop|Upload candidates)/.test(step.name ?? ''))
      .map(({ name }: { name: string }) => ({ name, conclusion: 'success' })),
  });
  const mac = job(/^Sign and notarize|^Smoke test the packaged macOS UI$/);
  const win = job(/^Verify NSIS|^Smoke test the installed Windows UI$/);
  const jobs = [mac, mac, win];
  const tagRef = 'refs/tags/v0.1.4';
  checkPublication(run, jobs, tagRef, false);
  checkPublication(run, jobs, tagRef, true);
  assert.throws(() => checkPublication(run, jobs, 'refs/heads/other', false), /same tag/);
  assert.throws(() => checkPublication({ ...run, head_branch: 'other' }, jobs, tagRef, false), /same tag/);
  assert.throws(() => checkPublication(run, [mac, win], tagRef, false), /notarized/);
  const unsigned = { ...win, steps: win.steps.filter(({ name }: { name: string }) => !name.startsWith('Attest')) };
  assert.throws(() => checkPublication(run, [mac, mac, unsigned], tagRef, false), /attestations/);
  checkPublication(run, [mac, mac, unsigned], tagRef, false, true);
  for (const platform of [mac, win]) {
    const noSmoke = { ...platform, steps: platform.steps.filter(({ name }: { name: string }) => !name.startsWith('Smoke test')) };
    const incomplete = platform === mac ? [mac, noSmoke, win] : [mac, mac, noSmoke];
    assert.throws(() => checkPublication(run, incomplete, tagRef, false), /UI smoke/);
    for (const conclusion of ['skipped', 'failure', 'cancelled']) {
      const failed = { ...platform, steps: platform.steps.map((step: { name: string }) =>
        step.name.startsWith('Smoke test') ? { ...step, conclusion } : step) };
      assert.throws(() => checkPublication(run, platform === mac ? [mac, failed, win] : [mac, mac, failed], tagRef, false, true), /UI smoke/);
    }
  }
  win.steps[0].conclusion = 'skipped';
  assert.throws(() => checkPublication(run, jobs, tagRef, false), /Windows/);
});

test('tag publication and dry runs both reject unsigned candidates', t => {
  const dir = mkdtempSync(join(tmpdir(), 'opentv-sign-check-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const run = {
    id: 123, path: '.github/workflows/desktop-candidate.yml', event: 'workflow_dispatch', head_branch: 'v0.1.4',
    head_sha: 'a'.repeat(40), status: 'completed', conclusion: 'success', head_repository: { full_name: repo },
  };
  // Only the run and job lookups should happen before rejection.
  writeFileSync(join(dir, 'gh'), `#!/bin/sh
case "$2" in
  */runs/123) echo '${JSON.stringify(run)}' ;;
  */runs/123/jobs*) echo '{"jobs":[]}' ;;
  *) exit 42 ;;
esac
`, { mode: 0o755 });
  for (const dryRun of ['false', 'true']) {
    const result = spawnSync(process.execPath, ['scripts/release/prepare-draft.ts'], {
      encoding: 'utf8', env: {
        PATH: dir, CANDIDATE_RUN_ID: '123', GITHUB_REPOSITORY: repo, GITHUB_REF: 'refs/tags/v0.1.4',
        GITHUB_REF_PROTECTED: 'true', GITHUB_SHA: 'a'.repeat(40),
        RELEASE_TAG: 'v0.1.4', PRERELEASE: 'false', DRY_RUN: dryRun,
      },
    });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /both notarized Macs and verified Windows signing/);
  }
});

test('publication checks main CI and the latest two-platform upgrade for the exact candidate before downloading', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'opentv-evidence-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const candidate = {
    id: 123, path: '.github/workflows/desktop-candidate.yml', event: 'workflow_dispatch', head_branch: 'v0.1.4',
    head_sha: 'a'.repeat(40), status: 'completed', conclusion: 'success', head_repository: { full_name: repo },
    updated_at: '2026-12-16T09:00:00Z', run_attempt: 1,
  };
  const ci = { ...candidate, id: 124, path: '.github/workflows/ci.yml', event: 'push', head_branch: 'main' };
  const upgrade = { ...candidate, id: 125, path: '.github/workflows/desktop-install-check.yml',
    display_title: 'Desktop install check · 123' };
  const job = (name: string, ...names: string[]) => ({
    name, conclusion: 'success', started_at: date, steps: names.map(name => ({ name, conclusion: 'success' })),
  });
  const attest = ['Attest desktop build provenance', 'Attest desktop SBOM', 'Upload candidates and update metadata'];
  const mac = job('mac', 'Sign and notarize macOS app and DMG', 'Smoke test the packaged macOS UI', ...attest);
  const win = job('win', 'Verify NSIS installer and every installed Windows executable and DLL',
    'Smoke test the installed Windows UI', ...attest);
  const driver = 'Verify upgrade driver for hardened Electron';
  const step = 'Check installation or real upgrade';
  const checks = job('OpenTV checks');
  const sha = candidate.head_sha;
  const installers = ['mac-arm64.dmg', 'mac-x64.dmg', 'win-x64-setup.exe'].map((name, index) =>
    ({ name, id: index + 1, digest: 'sha256:' + String(index).repeat(64), created_at: '2026-12-15T09:00:00Z' }));
  const key = createHash('sha256').update(JSON.stringify(installers.map(a => [a.name, a.id, a.digest]))).digest('hex');
  const windows = job('Verify windows-2025 from release 456 ' + key, driver, step);
  const apple = job('Verify macos-15 from release 456 ' + key, driver, step);
  writeFileSync(join(dir, 'gh'), `#!/bin/sh
if [ "$1" = run ] && [ "$2" = download ]; then exit 0; fi
case "$2" in
  ${rulesetCases}
  */runs/123) echo "$CANDIDATE" ;;
  */runs/123/jobs*) echo '${JSON.stringify({ jobs: [mac, mac, win] })}' ;;
  */ci.yml/runs*event=push*head_sha=${sha}*) echo "$CI_RUNS" ;;
  */runs/124/jobs*) echo "$CI_JOBS" ;;
  */desktop-install-check.yml/runs*head_sha=${sha}*"&page=2") echo "$INSTALL_PAGE_2" ;;
  */desktop-install-check.yml/runs*event=workflow_dispatch*head_sha=${sha}*) echo "$INSTALL_RUNS" ;;
  */runs/125/jobs*) echo "$INSTALL_JOBS" ;;
  */releases/latest) echo "$LATEST_RELEASE" ;;
  */git/ref/tags/"$RELEASE_TAG") echo "$TAG_REF" ;;
  --paginate)
    case "$3" in
      */releases*) echo '{"tag_name":"v0.1.3","prerelease":false,"draft":false}' ;;
      */compare/v0.1.3...${sha}*) echo '"A tagged change (#42)"' ;;
      *) exit 43 ;;
    esac ;;
  *) exit 42 ;;
esac
`, { mode: 0o755 });
  writeFileSync(join(dir, 'git'), '#!/bin/sh\necho "Reviewed release notes $EXTRA_NOTES"\n', { mode: 0o755 });
  const verify = (changes: Record<string, string> = {}, success = false) => {
    const result = spawnSync(process.execPath, [join(process.cwd(), 'scripts/release/prepare-draft.ts')], {
      cwd: dir, encoding: 'utf8', env: {
        PATH: dir, RUNNER_TEMP: dir, TAG_REF: JSON.stringify({ object: { type: 'commit', sha: 'b'.repeat(40) } }), CANDIDATE_RUN_ID: '123', GITHUB_REPOSITORY: repo, GITHUB_REF: 'refs/tags/v0.1.4',
        GITHUB_REF_PROTECTED: 'true', GITHUB_SHA: 'a'.repeat(40),
        RELEASE_TAG: 'v0.1.4', PRERELEASE: 'false', DRY_RUN: 'false',
        CANDIDATE: JSON.stringify(candidate), CI_RUNS: JSON.stringify({ workflow_runs: [ci] }), CI_JOBS: JSON.stringify({ jobs: [checks] }),
        LATEST_RELEASE: JSON.stringify({ id: 456, assets: installers }),
        INSTALL_RUNS: JSON.stringify({ workflow_runs: [upgrade] }), INSTALL_JOBS: JSON.stringify({ jobs: [windows, apple] }),
        ...changes,
      },
    });
    if (success) assert.equal(result.status, 0, result.stderr);
    else assert.notEqual(result.status, 0);
    return result.stderr;
  };
  // The intentionally moved tag marks the first call after all gates.
  assert.match(verify({ CI_JOBS: '{"jobs":[]}' }), /OpenTV checks/);
  assert.match(verify({ CI_JOBS: JSON.stringify({ jobs: [{ ...checks, conclusion: 'skipped' }] }) }), /OpenTV checks/);
  for (const change of [{ head_sha: 'b'.repeat(40) }, { head_branch: 'other' }, { event: 'pull_request' },
    { conclusion: 'failure' }, { status: 'in_progress' }, { head_repository: { full_name: 'other/fork' } }]) {
    assert.match(verify({ CI_RUNS: JSON.stringify({ workflow_runs: [{ ...ci, ...change }, ci] }) }), /OpenTV checks/);
  }
  const e2e = join(dir, 'desktop', 'e2e');
  mkdirSync(e2e, { recursive: true });
  assert.match(verify({ INSTALL_RUNS: '{"workflow_runs":[]}' }), /#485.*Node Inspector/);
  writeFileSync(join(e2e, 'upgrade-driver.mjs'), 'export function stageUpdate() {}');
  writeFileSync(join(e2e, 'launch.mjs'), 'chromium.connectOverCDP(endpoint)');
  const entry = join(e2e, 'upgrade.mjs');
  const launch = "import { stageUpdate } from './upgrade-driver.mjs'; await launchPackaged({ args: feed.args });";
  writeFileSync(entry, launch + 'await _electron.launch(options);');
  assert.match(verify(), /#485.*Node Inspector/);
  writeFileSync(entry, launch);
  for (const steps of [[{ name: step, conclusion: 'success' }],
    [{ name: driver, conclusion: 'skipped' }, { name: step, conclusion: 'success' }]]) {
    assert.match(verify({ INSTALL_JOBS: JSON.stringify({ jobs: [{ ...windows, steps }, apple] }) }), /#485.*Node Inspector/);
  }
  const publicOnly = { ...upgrade, display_title: 'Desktop install check · public' };
  const laterMain = { ...upgrade, head_sha: 'b'.repeat(40) };
  assert.match(verify({ INSTALL_RUNS: JSON.stringify({ workflow_runs: [laterMain] }) }), /upgrade/);
  assert.match(verify({
    INSTALL_RUNS: JSON.stringify({ total_count: 101, workflow_runs: Array(100).fill(publicOnly) }),
    INSTALL_PAGE_2: JSON.stringify({ total_count: 101, workflow_runs: [upgrade] }),
  }), /Release tag moved/);
  for (const runs of [[], [publicOnly], [{ ...upgrade, display_title: 'Desktop install check · 1234' }],
    [{ ...upgrade, head_branch: 'other' }], [{ ...upgrade, head_repository: { full_name: 'other/fork' } }],
    [{ ...upgrade, event: 'push' }], [{ ...upgrade, path: ci.path }], [{ ...upgrade, status: 'in_progress' }],
    [{ ...upgrade, conclusion: 'failure' }, upgrade]]) {
    assert.match(verify({ INSTALL_RUNS: JSON.stringify({ workflow_runs: runs }) }), /upgrade/);
  }
  assert.match(verify({ LATEST_RELEASE: JSON.stringify({ id: 457, assets: installers }) }), /upgrade/);
  for (const change of [{ id: 9 }, { digest: 'sha256:' + 'a'.repeat(64) }, { name: 'other-mac-arm64.dmg' }]) {
    const assets = [{ ...installers[0], ...change }, ...installers.slice(1)];
    assert.match(verify({ LATEST_RELEASE: JSON.stringify({ id: 456, assets }) }), /upgrade/);
  }
  const replaced = [{ ...installers[0], created_at: '2026-12-17T09:00:00Z' }, ...installers.slice(1)];
  assert.match(verify({ LATEST_RELEASE: JSON.stringify({ id: 456, assets: replaced }) }), /upgrade/);
  assert.match(verify({ LATEST_RELEASE: '{}' }), /stable release/);
  const intel = job('Verify macos-15-intel from release 456 ' + key, driver, step);
  assert.match(verify({ INSTALL_JOBS: JSON.stringify({ jobs: [windows, apple, intel] }) }), /Release tag moved/);
  for (const jobs of [[windows], [apple, apple], [windows, intel], [windows, apple, { ...intel, steps: [] }],
    [windows, { ...apple, name: 'Verify macos-15 from release 455' }],
    [windows, { ...apple, conclusion: 'skipped' }],
    [windows, { ...apple, steps: [{ name: step, conclusion: 'skipped' }] }],
    [windows, { ...apple, started_at: '2026-12-16T08:00:00Z' }]]) {
    assert.match(verify({ INSTALL_JOBS: JSON.stringify({ jobs }) }), /upgrade/);
  }
  assert.match(verify({ INSTALL_RUNS: JSON.stringify({ workflow_runs: [publicOnly, upgrade] }) }), /Release tag moved/);
  assert.match(verify({ PRERELEASE: 'true', INSTALL_RUNS: '' }), /channel/);
  // A valid test tag reaches the live ref check without looking up any
  // upgrade or baseline, while still requiring the main push CI for this SHA.
  const testTag = 'v0.1.4-test.0';
  const testRun = {
    RELEASE_TAG: testTag, GITHUB_REF: 'refs/tags/' + testTag, PRERELEASE: 'true', GITHUB_REF_PROTECTED: 'false',
    CANDIDATE: JSON.stringify({ ...candidate, head_branch: testTag }), INSTALL_RUNS: '', LATEST_RELEASE: '',
  };
  assert.match(verify(testRun), /Release tag moved/);
  assert.match(verify({ ...testRun, CI_JOBS: '{"jobs":[]}' }), /OpenTV checks/);
  assert.match(verify({ DRY_RUN: 'true', CI_RUNS: '', INSTALL_RUNS: '' }), /Release tag moved/);
  const verifiedTag = JSON.stringify({ object: { type: 'commit', sha } });
  assert.match(verify({ TAG_REF: verifiedTag, EXTRA_NOTES: '<!-- release-notes-draft -->' }), /draft marker/);
  assert.match(verify({ TAG_REF: verifiedTag, EXTRA_NOTES: '<!-- opentv-upgrade candidate=999 -->' }), /Reserved upgrade evidence/);
  // Publish the draft later, after another release has become Latest.
  const { source } = fixture(t, false, '0.1.4');
  renameSync(source, join(dir, 'candidates'));
  verify({ TAG_REF: verifiedTag, GITHUB_RUN_ID: '999', GITHUB_OUTPUT: join(dir, 'output') }, true);
  const body = readFileSync(join(dir, 'notes.md'), 'utf8');
  assert.match(body, /<!-- opentv-upgrade candidate=123 attempt=1 baseline=456 /);
  const assetsDir = join(dir, 'assets');
  const names = [sums, ...readdirSync(assetsDir).filter(name => name !== sums)];
  const manifest = plan({
    tag_name: 'v0.1.4', draft: false, prerelease: false, published_at: date,
    assets: await Promise.all(names.map(async name => ({
      name, size: readFileSync(join(assetsDir, name)).length, digest: 'sha256:' + await sha256(join(assetsDir, name)),
    }))),
  });
  const { checkPromotion, pendingPromotion } = await import('../scripts/release/prepare-draft.ts');
  assert.match(body, /Reviewed release notes[\s\S]*v0\.1\.3\.\.v0\.1\.4[\s\S]*A tagged change \(#42\)/);
  const evidence = createHash('sha256').update(body.slice(body.indexOf('<!-- opentv-upgrade')).trim()).digest('hex');
  assert.ok(readFileSync(join(dir, 'output'), 'utf8').includes('evidence=' + evidence));
  const draft = { ...candidate, id: 999, event: 'push', path: '.github/workflows/desktop-release.yml', status: 'in_progress' };
  const proof = { name: 'upgrade-' + evidence + '-1', expired: false };
  let latest = 456;
  let jobs = [windows, apple];
  const release = {
    id: 777, tag_name: manifest.tag, draft: false, prerelease: false, body,
    assets: manifest.files.map(file => ({ name: file.name, size: file.size, digest: 'sha256:' + file.sha256 })),
  };
  const api = (path: string) => {
    if (path === 'actions/runs/123') return JSON.stringify(candidate);
    if (path === 'actions/runs/999') return JSON.stringify(draft);
    if (path === 'actions/runs/999/artifacts?per_page=100') return JSON.stringify({ artifacts: [proof] });
    if (path === 'git/ref/tags/v0.1.4') return JSON.stringify({ object: { type: 'commit', sha } });
    if (path.startsWith('actions/workflows/desktop-install-check.yml/')) return JSON.stringify({ workflow_runs: [upgrade] });
    if (path === 'actions/runs/125/jobs?per_page=100') return JSON.stringify({ jobs });
    if (path === 'releases/latest') return JSON.stringify({ id: latest, tag_name: 'v0.1.3', assets: installers });
    throw new Error(path);
  };
  const promote = (notes: string | null = body) => checkPromotion(manifest, release.id, repo,
    path => path === 'releases/777' ? JSON.stringify({ ...release, body: notes }) : api(path));
  promote();
  // A staged release can be edited on GitHub before full promotion.
  const [asset] = release.assets;
  const retained = release.assets.filter(a => /\.(dmg|exe)$/.test(a.name));
  assert.equal(retained.length, 3);
  release.assets = retained;
  promote();
  release.assets = [...retained, asset];
  promote();
  for (const invalid of [
    [], ...retained.map(a => retained.filter(other => other !== a)),
    [...retained, { ...asset, digest: 'sha256:' + 'd'.repeat(64) }],
    [...retained, { ...asset, name: 'new.yml' }], [...retained, retained[0]],
    [{ ...retained[0], digest: 'sha256:' + 'd'.repeat(64) }, ...retained.slice(1)],
  ]) {
    release.assets = invalid;
    assert.throws(() => promote(), /assets/);
  }
  // Editing both the release assets and the hidden comment cannot change the Actions record.
  const original = manifest.files[0].sha256;
  manifest.files[0].sha256 = 'c'.repeat(64);
  release.assets = [...retained, { ...asset, digest: 'sha256:' + manifest.files[0].sha256 }];
  assert.throws(() => promote(body.replace(original, manifest.files[0].sha256)), /evidence/);
  release.assets = retained;
  manifest.files[0].sha256 = original;
  proof.expired = true;
  assert.throws(() => promote(), /evidence/);
  proof.expired = false;
  draft.head_branch = 'other';
  assert.throws(() => promote(), /evidence/);
  draft.head_branch = manifest.tag;
  draft.event = 'workflow_dispatch';
  promote();
  draft.head_sha = 'c'.repeat(40);
  assert.throws(() => promote(), /evidence/);
  draft.head_sha = sha;
  assert.equal(pendingPromotion(manifest, release.id, repo, api), true);
  latest = release.id;
  assert.equal(pendingPromotion(manifest, release.id, repo, api), false);
  latest = 457;
  // A failed rollback has already revoked the newer release in latest.json.
  const newer = () => JSON.stringify({ id: 458, tag_name: 'v0.1.5' });
  const rollback = { ...manifest, revokedVersions: ['0.1.5'] };
  assert.equal(pendingPromotion(rollback, release.id, repo, newer), false);
  assert.equal(pendingPromotion(rollback, release.id, repo, api), true);
  assert.equal(pendingPromotion(manifest, release.id, repo, newer), true);
  // Backfilling a historical release checks its build without attempting a downgrade from Latest.
  checkPromotion(manifest, release.id, repo, path => path === 'releases/777' ? JSON.stringify(release) : api(path), false);
  assert.throws(() => promote(), /upgrade.*release 457/);
  jobs = jobs.map(job => ({ ...job, name: job.name.replace('456', '457') }));
  promote();
  for (const notes of [null, body + body, body.replace('attempt=1', 'attempt=2'), body.replace(sha, 'b'.repeat(40)),
    body.replace(manifest.files[0].sha256, '0'.repeat(64))]) assert.throws(() => promote(notes), /evidence/);
  for (const change of [{ version: '0.1.3' }, { channel: 'test' }]) {
    checkPromotion({ ...manifest, ...change }, release.id, repo, api);
  }
});

test('install evidence distinguishes the requested candidate from public installer checks', () => {
  const workflow = parse(readFileSync(new URL('../.github/workflows/desktop-install-check.yml', import.meta.url), 'utf8'));
  assert.equal(workflow['run-name'], "Desktop install check · ${{ inputs.candidate_run || 'public' }}");
  const verify = workflow.jobs.verify;
  assert.equal(verify.needs, 'baseline');
  assert.equal(verify.name, 'Verify ${{ matrix.os }} from release ${{ needs.baseline.outputs.id }} ${{ needs.baseline.outputs.key }}');
  assert.equal(workflow.jobs.baseline.outputs.id, '${{ steps.latest.outputs.id }}');
  const latest = workflow.jobs.baseline.steps.find(({ id }: { id: string }) => id === 'latest');
  assert.match(latest.run, /releases\/latest" > release\.json/);
  assert.match(latest.run, /jq -r '\.id' release\.json/);
  assert.match(latest.run, /node scripts\/release\/installer-key\.ts/);
  assert.equal(workflow.jobs.baseline.outputs.key, '${{ steps.latest.outputs.key }}');
  const select = verify.steps.find(({ run }: { run?: string }) => run?.includes('candidateCommit'));
  assert.equal(select.env.BASELINE_KEY, '${{ needs.baseline.outputs.key }}');
  assert.ok(select.run.includes('node scripts/release/installer-key.ts') && select.run.includes('$BASELINE_KEY'));
  assert.equal(select.env.BASELINE_ID, '${{ needs.baseline.outputs.id }}');
  assert.match(select.run, /releases\/\$BASELINE_ID" > release\.json/);
  assert.match(select.run, /gh run download "\$CANDIDATE_RUN"/);
  assert.equal(verify['runs-on'], '${{ matrix.os }}');
  const runners: string[] = verify.strategy.matrix.include.map(({ os }: { os: string }) => os);
  assert.ok(runners.some(os => os.startsWith('windows-')));
  assert.ok(runners.some(os => os.startsWith('macos-') && !os.endsWith('-intel')));
  assert.equal(new Set(runners).size, runners.length);
  assert.equal(verify.env.CANDIDATE_RUN, '${{ inputs.candidate_run }}');
  const driver = verify.steps.find(({ name }: { name: string }) => name === 'Verify upgrade driver for hardened Electron');
  assert.equal(driver?.if, "inputs.candidate_run != ''");
  assert.match(driver.run, /node scripts\/release\/check-upgrade-driver\.ts/);
  assert.ok(verify.steps.indexOf(driver) < verify.steps.indexOf(select));
  const step = verify.steps.find(({ name }: { name: string }) => name === 'Check installation or real upgrade');
  assert.match(step.run, /if \[\[ -z "\$CANDIDATE_RUN" \]\][\s\S]*else[\s\S]*node desktop\/e2e\/upgrade\.mjs/);
});

test('candidate workflow supports pre-brand previews but rejects incomplete or broken branding', t => {
  const { steps } = parse(readFileSync('.github/workflows/desktop-candidate.yml', 'utf8')).jobs.package;
  const step = steps.find((step: { id?: string }) => step.id === 'brand');
  const dir = mkdtempSync(join(tmpdir(), 'opentv-preview-brand-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const output = join(dir, 'outputs');
  function run(sha: string) {
    writeFileSync(output, '');
    return spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', step.run], {
      cwd: dir, encoding: 'utf8', env: { ...shellEnv, PREVIEW_SHA: sha, GITHUB_OUTPUT: output },
    });
  }
  const sha = 'a'.repeat(40);
  mkdirSync(join(dir, 'desktop'));
  mkdirSync(join(dir, 'shared'));
  writeFileSync(join(dir, 'desktop/package.json'), '{"productName":"OpenDesign TV"}');
  assert.notEqual(run('').status, 0);
  const old = run(sha);
  assert.equal(old.status, 0, old.stderr);
  assert.equal(readFileSync(output, 'utf8'), 'brand_display_name=OpenDesign TV\nartifact_prefix=OpenDesign-TV\n' +
    'mac_app_name=OpenDesign TV.app\nmac_helpers<<HELPERS\nOpenDesign TV Helper\nOpenTV Helper\nHELPERS\n');
  assert.equal(step.env.PREVIEW_SHA, '${{ inputs.preview_sha }}');
  const config = join(dir, 'shared/brand.json');
  writeFileSync(config, '{}');
  assert.notEqual(run(sha).status, 0);
  writeFileSync(join(dir, 'shared/brand.ts'), readFileSync('shared/brand.ts'));
  writeFileSync(config, '{broken');
  assert.notEqual(run(sha).status, 0);
  const flipped = JSON.parse(readFileSync('shared/brand.json', 'utf8'));
  flipped.brand.displayName = flipped.brand.artifactPrefix = flipped.internal.macBundleBaseName = 'OpenTV';
  writeFileSync(config, JSON.stringify(flipped));
  for (const ref of [sha, '']) {
    const current = run(ref);
    assert.equal(current.status, 0, current.stderr);
    assert.equal(readFileSync(output, 'utf8'), 'brand_display_name=OpenTV\nartifact_prefix=OpenTV\n' +
      'mac_app_name=OpenTV.app\nmac_helpers<<HELPERS\nOpenTV Helper\nOpenDesign TV Helper\nHELPERS\n');
  }
  delete flipped.brand.artifactPrefix;
  writeFileSync(config, JSON.stringify(flipped));
  assert.notEqual(run(sha).status, 0);
});

test('release title follows the verified candidate across a brand change', t => {
  const { steps } = parse(readFileSync('.github/workflows/desktop-release.yml', 'utf8')).jobs.release;
  const prepare = steps.find((step: { id?: string }) => step.id === 'prepare');
  const brand = steps.find((step: { id?: string }) => step.id === 'brand');
  const draft = steps.find((step: { run?: string }) => step.run?.includes('gh release create'));
  assert.ok(prepare);
  assert.ok(steps.indexOf(brand) > steps.indexOf(prepare));
  assert.equal(brand.env.CANDIDATE_SHA, '${{ steps.prepare.outputs.sha }}');
  assert.equal(draft.env.BRAND_DISPLAY_NAME, '${{ steps.brand.outputs.brand_display_name }}');
  assert.match(draft.run, /--title "\$BRAND_DISPLAY_NAME \$RELEASE_TAG"/);

  const dir = mkdtempSync(join(tmpdir(), 'opentv-release-brand-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const sha = 'a'.repeat(40);
  const output = join(dir, 'outputs');
  symlinkSync(process.execPath, join(dir, 'node'));
  writeFileSync(join(dir, 'gh'), `#!/bin/sh
[ "$PATH" = "$MOCK_BIN" ] || exit 43
if [ "$LISTING" = unavailable ]; then exit 1; fi
case "$2" in
  'repos/${repo}/contents/shared?ref=${sha}') printf '%s' "$LISTING" ;;
  'repos/${repo}/contents/shared/brand.json?ref=${sha}') printf '%s' "$CONFIG" ;;
  'repos/${repo}/contents/desktop/package.json?ref=${sha}') printf '%s' "$CONFIG" ;;
  *) exit 42 ;;
esac
`, { mode: 0o755 });
  function run(config: string, listing = '[{"name":"brand.json"}]') {
    writeFileSync(output, '');
    // Only the fixture gh and this Node executable may run, even in a remote shell.
    const script = 'export PATH="$MOCK_BIN"\n' + brand.run;
    const result = spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', script], {
      encoding: 'utf8', env: {
        ...shellEnv, MOCK_BIN: dir, CANDIDATE_SHA: sha, GITHUB_REPOSITORY: repo,
        GITHUB_OUTPUT: output, CONFIG: config, LISTING: listing,
      },
    });
    return { status: result.status, output: readFileSync(output, 'utf8') };
  }
  const expected = (name: string) => ({
    status: 0, output: `brand_display_name=${name}\nsentry_release_prefix=${BRAND.internal.sentryReleasePrefix}\n`,
  });
  assert.deepEqual(run('{"brand":{"displayName":"Candidate Brand"},"internal":{"sentryReleasePrefix":"other"}}'),
    expected('Candidate Brand'));
  assert.deepEqual(run('{"productName":"Pre-brand Desktop"}', '[]'), expected('Pre-brand Desktop'));
  assert.notEqual(run('{}', '[]').status, 0);
  for (const config of ['', '{}', '{"brand":{"displayName":" "}}', '{"brand":{"displayName":"x\\ninjected=y"}}']) {
    assert.notEqual(run(config).status, 0);
  }
  assert.notEqual(run('', 'unavailable').status, 0);
});

test('existing drafts and bare version aliases prevent duplicate uploads', () => {
  const workflow = parse(readFileSync(new URL('../.github/workflows/desktop-release.yml', import.meta.url), 'utf8'));
  const create = workflow.jobs.release.steps.find((step: { run?: string }) => step.run?.includes('gh release create'));
  assert.equal(workflow.concurrency.queue, 'max');
  assert.doesNotMatch(workflow.concurrency.group, /inputs.tag/);
  const stub = `gh() {
    if [[ $1 == release ]]; then echo "unexpected upload"; return; fi
    case "$2" in
      --paginate) echo "$DRAFT" ;;
      */tags/"$EXISTING") printf '[{"ref":"refs/tags/%s"}]' "$EXISTING" ;;
      *) echo '[]' ;;
    esac
  }`;
  for (const [tag, existing, draft] of [
    ['v0.1.1', '0.1.1'], ['v0.1.1', 'v0.1.1', 'v0.1.1'], ['v0.1.1', '', '0.1.1'],
  ]) {
    const result = spawnSync('bash', ['-eo', 'pipefail', '-c', stub + '\n' + create.run], {
      encoding: 'utf8', env: { ...shellEnv, RELEASE_TAG: tag, EXISTING: existing, DRAFT: draft },
    });
    assert.notEqual(result.status, 0);
    assert.match(result.stdout, /already exists/);
    assert.doesNotMatch(result.stdout, /unexpected upload/);
  }
});

test('test-profile artifacts cannot be promoted even alongside a complete stable matrix', async t => {
  const { source, win, build } = fixture(t);
  renameSync(win.path, join(source, 'test-' + basename(win.path)));
  await assert.rejects(build(), /test profile/i);
});

function fixture(t: TestContext, prerelease = false, version = prerelease ? '0.1.1-test.3' : '0.1.0', brandPrefix = 'OpenDesign-TV') {
  const dir = mkdtempSync(join(tmpdir(), 'opentv-draft-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const source = join(dir, 'source');
  const output = join(dir, 'assets');
  const tag = 'v' + version;
  const prefix = brandPrefix + '-' + version + '-';
  const options = { tag, prerelease, dryRun: false };
  const expected: string[] = [sums, 'latest-mac.yml'];

  function artifact(runner: string, metadata: string, suffix: string) {
    const path = join(source, 'desktop-' + runner);
    mkdirSync(path, { recursive: true });
    const marker = join(path, 'candidate-api-env.txt');
    writeFileSync(marker, prerelease ? 'test' : 'prod');
    writeFileSync(join(path, 'candidate-update-channel.txt'), prerelease ? 'test' : 'stable');
    const url = prefix + suffix;
    const names = [url];
    if (url.endsWith('.zip')) names.push(url.replace(/zip$/, 'dmg'));
    if (!url.endsWith('.AppImage')) names.push(url + '.blockmap');
    for (const name of names) writeFileSync(join(path, name), name);
    const platform = suffix.split('.')[0].replace('win-x64-setup', 'win-x64').replace('linux-x86_64', 'linux-x64');
    const sbom = prefix + platform + '.cdx.json';
    writeFileSync(join(path, sbom), JSON.stringify({
      bomFormat: 'CycloneDX', metadata: { component: { version } }, components: [{ name: 'electron' }],
    }));
    expected.push(...names, sbom);
    if (metadata !== 'latest-mac.yml') expected.push(metadata);
    const sha512 = createHash('sha512').update(url).digest('base64');
    const primary = { url, sha512, size: url.length };
    const update = { version, files: [primary], path: url, sha512, releaseDate: date };
    const yaml = join(path, metadata);
    writeFileSync(yaml, stringify(update));
    return { path, marker, yaml, update, primary };
  }

  const arm = artifact('macos-26-arm64', 'latest-mac.yml', 'mac-arm64.zip');
  const intel = artifact('macos-15-intel-x64', 'latest-mac.yml', 'mac-x64.zip');
  const win = artifact('windows-2025-x64', 'latest.yml', 'win-x64-setup.exe');
  const linux = () => artifact('ubuntu-24.04-x64', 'latest-linux.yml', 'linux-x86_64.AppImage');
  return { source, output, arm, intel, win, linux, options, expected, build: () => assemble(source, output, options) };
}

test('resolver source must accompany the installers and participate in release checksums', async t => {
  const { source, output, arm, options, build } = fixture(t, false);
  const file = join(arm.path, readdirSync(arm.path).find(name => name.endsWith('.cdx.json'))!);
  const bom = JSON.parse(readFileSync(file, 'utf8'));
  bom.components.push({ name: 'yt-dlp' });
  writeFileSync(file, JSON.stringify(bom));
  await assert.rejects(build(), /Missing resolver-sources/);
  const resolverSources = join(arm.path, '..', '..', 'resolver-sources.tar');
  writeFileSync(resolverSources, 'archive');
  await assemble(source, output, { ...options, resolverSources: () => resolverSources });
  assert.equal(readFileSync(join(output, 'resolver-sources.tar'), 'utf8'), 'archive');
  assert.ok(readFileSync(join(output, 'SHA256SUMS.txt'), 'utf8').includes(
    createHash('sha256').update('archive').digest('hex') + '  resolver-sources.tar'));
});

for (const prerelease of [false, true]) {
  test(`assembles a sync-compatible ${prerelease ? 'test release with Linux' : '14-asset stable release'}`, async t => {
    const { output, arm, intel, win, linux, options, expected, build } = fixture(t, prerelease);
    if (prerelease) linux();
    await build();
    const files = readdirSync(output).sort();
    assert.deepEqual(files, expected.sort());
    const mac = parse(readFileSync(join(output, 'latest-mac.yml'), 'utf8'));
    assert.deepEqual(mac, { ...intel.update, files: [intel.primary, arm.primary] });
    assert.deepEqual(readFileSync(join(output, 'latest.yml')), readFileSync(win.yaml));
    const assets = await Promise.all(files.map(async name => ({
      name, size: readFileSync(join(output, name)).length, digest: 'sha256:' + await sha256(join(output, name)),
    })));
    const manifest = plan({ tag_name: options.tag, draft: false, published_at: date, prerelease, assets });
    await verify(manifest, output);
    assert.equal(manifest.files.filter(file => file.name.endsWith('.cdx.json')).length, prerelease ? 4 : 3);
  });
}

test('manual installer URLs resolve to published channel objects on both channels', async t => {
  for (const channel of ['stable', 'test'] as const) {
    const prerelease = channel === 'test';
    const { output, linux, options, expected, build } = fixture(t, prerelease, prerelease ? '0.1.4-test.1' : '0.1.4');
    linux();
    await build();
    const assets = await Promise.all(expected.map(async name => ({
      name, size: readFileSync(join(output, name)).length, digest: 'sha256:' + await sha256(join(output, name)),
    })));
    const manifest = plan({ tag_name: options.tag, draft: false, published_at: date, prerelease, assets });
    const { copies } = channelObjects(manifest, output);
    for (const [os, arch, id] of [
      ['darwin', 'arm64', 'mac-arm64'], ['darwin', 'x64', 'mac-x64'],
      ['win32', 'x64', 'win-x64'], ['win32', 'arm64', 'win-x64'], ['linux', 'x64', 'linux-x64'],
    ] as const) {
      const file = manifest.files.find(file => file.platform === id)!;
      const url = manualInstaller(channel, os, arch);
      assert.ok(copies.some(copy => new URL('/' + copy.key, file.url).href === url &&
        copy.source === new URL(file.url).pathname.slice(1)), url);
    }
  }
});

test('skips screenshots, private symbols and desktop E2E reports alongside OpenTV and OpenDesign-TV candidates', async t => {
  const { source, output, win, arm, expected, build } = fixture(t);
  renameSync(arm.path, join(source, 'OpenDesign-TV-macos-26-arm64'));
  renameSync(win.path, join(source, 'OpenTV-windows-2025-x64'));
  for (const name of ['ui-smoke-screenshots-stage-Windows-x64', 'ui-smoke-screenshots-combined', 'desktop-symbols-Windows-x64']) {
    const dir = join(source, name);
    mkdirSync(dir);
    writeFileSync(join(dir, 'windows-home.png'), 'screenshot');
  }
  for (const platform of ['macOS-x64', 'macOS-arm64', 'Linux-x64', 'Windows-x64']) {
    mkdirSync(join(source, 'desktop-e2e-' + platform, 'html'), { recursive: true });
  }
  const unexpected = join(source, 'unrelated-artifact');
  mkdirSync(unexpected);
  await assert.rejects(build(), /Missing candidate-api-env.txt in unrelated-artifact/);
  rmSync(unexpected, { recursive: true });
  await build();
  assert.deepEqual(readdirSync(output).sort(), expected.sort());
});

test('rejects missing installers, updater payloads and blockmaps', async t => {
  for (const suffix of ['mac-arm64.cdx.json', 'win-x64.cdx.json', 'x64.dmg', 'arm64.zip', 'x64.zip.blockmap', 'setup.exe', 'setup.exe.blockmap']) {
    const { source, build } = fixture(t);
    const file = readdirSync(source, { recursive: true, encoding: 'utf8' }).find(name => name.endsWith(suffix))!;
    rmSync(join(source, file));
    await assert.rejects(build(), /Missing/);
  }
  const { intel, build } = fixture(t);
  rmSync(intel.path, { recursive: true });
  await assert.rejects(build(), /mac-x64/);
});

test('verifies both Mac architectures, Windows and Linux against their own files', async t => {
  for (const field of ['size', 'sha512', 'version', 'path', 'url', 'duplicate', 'legacyHash']) {
    const { arm, intel, win, linux, build } = fixture(t);
    const item = { size: arm, sha512: intel, version: win, path: win, url: linux(), duplicate: intel, legacyHash: arm }[field]!;
    if (field === 'size') item.primary.size++;
    if (field === 'sha512') item.update.sha512 = item.primary.sha512 = 'wrong';
    if (field === 'legacyHash') item.update.sha512 = 'wrong';
    if (field === 'version') item.update.version = '1.0.0';
    if (field === 'path') item.update.path = arm.primary.url;
    if (field === 'url') item.primary.url = '../' + item.primary.url;
    if (field === 'duplicate') item.update.files.push(item.primary);
    writeFileSync(item.yaml, stringify(item.update, { aliasDuplicateObjects: false }));
    await assert.rejects(build(), /mismatch|Invalid|Unexpected/);
  }
});

test('enforces tag and channel consistency, allowing unmarked legacy artifacts only for dry runs', async t => {
  const { arm, options, build } = fixture(t);
  options.tag = 'v0.2.0';
  await assert.rejects(build(), /Missing/);
  options.tag = 'v0.1.0-test.1';
  await assert.rejects(build(), /test channel/);
  options.tag = 'v0.1.0';
  writeFileSync(arm.marker, 'test');
  await assert.rejects(build(), /environment mismatch/);
  rmSync(arm.marker);
  await assert.rejects(build(), /Missing candidate-api-env/);
  options.dryRun = true;
  await build();
});

test('only legacy production candidates can omit the update channel with a warning', async t => {
  const warning = t.mock.method(console, 'warn', () => {});
  for (const [version, prerelease] of [['0.1.2', false], ['0.1.3', false], ['0.1.2', true]] as const) {
    const { arm, win, intel, build } = fixture(t, prerelease, version);
    for (const artifact of [arm, intel, win]) rmSync(join(artifact.path, 'candidate-update-channel.txt'));
    if (version === '0.1.2' && !prerelease) {
      await build();
      assert.equal(warning.mock.callCount(), 3);
      assert.match(String(warning.mock.calls[0].arguments), /stable/);
    } else await assert.rejects(build(), /Missing candidate-update-channel/);
  }
});

test('test updates are independent of API selection and reject cross-channel artifacts', async t => {
  const { arm, win, build } = fixture(t, true);
  writeFileSync(arm.marker, 'prod');
  const marker = join(win.path, 'candidate-update-channel.txt');
  for (const channel of ['stable', 'none']) {
    writeFileSync(marker, channel);
    await assert.rejects(build(), /Update channel mismatch/);
  }
  writeFileSync(marker, 'test');
  await build();
});

test('workflow requires an existing tag and waits for full promotion to set Latest', () => {
  const path = new URL('../.github/workflows/desktop-release.yml', import.meta.url);
  const workflow = parse(readFileSync(path, 'utf8'));
  const { inputs } = workflow.on.workflow_dispatch;
  assert.equal(inputs.publish_and_sync, undefined);
  assert.equal(inputs.replace_existing, undefined);
  assert.equal(inputs.dry_run.default, true);
  const steps = workflow.jobs.release.steps;
  const draft = steps.find((step: { run?: string }) => step.run?.includes('gh release create'));
  const record = steps.find((step: { name?: string }) => step.name === 'Record stable upgrade evidence');
  assert.equal(record?.if, "!inputs.dry_run && env.PRERELEASE == 'false'");
  assert.ok(steps.indexOf(record) < steps.indexOf(draft));
  assert.equal(record.with.name, 'upgrade-${{ steps.prepare.outputs.evidence }}-${{ github.run_attempt }}');
  assert.equal(record.with['if-no-files-found'], 'error');
  assert.equal(draft.if, '!inputs.dry_run');
  assert.match(draft.run, /--latest=false/);
  assert.match(draft.run, /if \[\[ -s "\$RUNNER_TEMP\/notes\.md" \]\]; then notes=\(--notes-file "\$RUNNER_TEMP\/notes\.md"\)/);
  const syncFile = new URL('../.github/workflows/release-sync.yml', import.meta.url);
  assert.equal(parse(readFileSync(syncFile, 'utf8')).permissions.actions, 'read');
  assert.match(draft.run, /--verify-tag/);
  assert.doesNotMatch(draft.run, /--target|--draft/);
  assert.match(draft.run, /tagCommit.*!== process.env.CANDIDATE_SHA/);
  assert.ok(draft.run.indexOf('tagCommit(process.env.RELEASE_TAG') < draft.run.indexOf('gh release create'));
  const { sync } = workflow.jobs;
  assert.equal(sync.needs, 'release');
  assert.equal(sync.if, '!inputs.dry_run');
  assert.equal(sync.uses, './.github/workflows/release-sync.yml');
  assert.deepEqual(sync.with, { tag: '${{ github.ref_name }}', dry_run: false, notify: true,
    staging_percentage: '${{ inputs.staging_percentage }}', mac_percentage: '${{ inputs.mac_percentage }}',
    windows_percentage: '${{ inputs.windows_percentage }}', require_sync: true });
  const target = parse(readFileSync(new URL('../.github/workflows/release-sync.yml', import.meta.url), 'utf8'));
  assert.equal(target.on.workflow_call.inputs.dry_run.default, true);
  // Pass only the six named secrets. Automatic sync runs without an environment.
  assert.notEqual(sync.secrets, 'inherit');
  const declared = Object.keys(target.on.workflow_call.secrets).sort();
  assert.deepEqual(declared, ['APPLE_TEAM_ID', 'CLOUDFLARE_R2_RELEASES_AK', 'CLOUDFLARE_R2_RELEASES_SK',
    'FEISHU_DESKTOP_NOTIFY_SECRET', 'FEISHU_DESKTOP_NOTIFY_WEBHOOK', 'OPENTV_MIRROR_URL']);
  assert.deepEqual(Object.keys(sync.secrets).sort(), declared);
  for (const name of declared) assert.equal(sync.secrets[name], '${{ secrets.' + name + ' }}', name);
});

test('real merged Mac and NSIS YAML must remain usable by the installed stable updater', async t => {
  const { output, build, options } = fixture(t);
  await build();
  const files = readdirSync(output);
  const assets = await Promise.all(files.map(async name => ({
    name, size: readFileSync(join(output, name)).length, digest: 'sha256:' + await sha256(join(output, name)),
  })));
  const manifest = plan({ tag_name: options.tag, draft: false, published_at: date, prerelease: false, assets });
  checkInstalledClients(manifest, output);
  const path = join(output, 'latest-mac.yml');
  const feed = parse(readFileSync(path, 'utf8'));
  feed.files.pop();
  writeFileSync(path, stringify(feed));
  assert.throws(() => checkInstalledClients(manifest, output), /Installed desktop/);
});

test('0.1.4 keeps OpenTV in release YAML, checksums and SBOMs while satisfying the frozen installed-client contract', async t => {
  const { output, build, expected, linux } = fixture(t, false, '0.1.4', 'OpenTV');
  linux();
  await build();
  assert.deepEqual(readdirSync(output).sort(), expected.sort());
  for (const name of ['latest.yml', 'latest-mac.yml', sums]) {
    const body = readFileSync(join(output, name), 'utf8');
    assert.match(body, /OpenTV-0\.1\.4-/);
    assert.doesNotMatch(body, /OpenDesign-TV/);
  }
  const assets = await Promise.all(expected.map(async name => ({
    name, size: readFileSync(join(output, name)).length, digest: 'sha256:' + await sha256(join(output, name)),
  })));
  const release = { tag_name: 'v0.1.4', draft: false, published_at: date, prerelease: false, assets };
  const manifest = plan(release);
  await verify(manifest, output);
  checkInstalledClients(manifest, output, 'OpenTV');
  assert.throws(() => checkInstalledClients(manifest, output, 'OpenDesign-TV'), /Installed desktop/);
  for (const suffix of ['.dmg', '.zip', '.blockmap', '.cdx.json']) {
    const mixed = assets.map(asset => asset.name.endsWith(suffix)
      ? { ...asset, name: asset.name.replace('OpenTV-', 'OpenDesign-TV-') } : asset);
    assert.throws(() => plan({ ...release, assets: mixed }), /single known artifact prefix/);
  }
});

test('draft assembly follows the candidate prefix even across a change of release checkout', async t => {
  for (const product of ['OpenTV', 'OpenDesign-TV']) {
    for (const prerelease of [false, true]) {
      const version = prerelease ? '0.1.4-test.1' : '0.1.4';
      const { source, output, linux, options, expected } = fixture(t, prerelease, version, product);
      linux();
      // Use the actual prepare-draft arguments, without a prefix override.
      await assemble(source, output, { tag: options.tag, prerelease, dryRun: false });
      assert.deepEqual(readdirSync(output).sort(), expected.sort());
      const assets = await Promise.all(expected.map(async name => ({
        name, size: readFileSync(join(output, name)).length, digest: 'sha256:' + await sha256(join(output, name)),
      })));
      const manifest = plan({ tag_name: options.tag, draft: false, published_at: date, prerelease, assets });
      await verify(manifest, output);
      checkInstalledClients(manifest, output);
    }
  }
});

test('draft assembly rejects inconsistent candidate prefixes within and across platforms', async t => {
  for (const wholePlatform of [false, true]) {
    const { source, output, arm, options } = fixture(t, true, '0.1.4-test.1');
    const renamed = fixture(t, true, '0.1.4-test.1', 'OpenTV');
    if (wholePlatform) {
      rmSync(arm.path, { recursive: true });
      renameSync(renamed.arm.path, arm.path);
    } else {
      const name = readdirSync(arm.path).find(name => name.endsWith('.cdx.json'))!;
      renameSync(join(arm.path, name), join(arm.path, name.replace('OpenDesign-TV-', 'OpenTV-')));
    }
    await assert.rejects(assemble(source, output, { tag: options.tag, prerelease: true, dryRun: false }),
      /single known artifact prefix/);
  }
});
