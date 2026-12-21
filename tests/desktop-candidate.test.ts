import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { parse } from 'yaml';

const workflow = parse(readFileSync(new URL('../.github/workflows/desktop-candidate.yml', import.meta.url), 'utf8'));
const { validate, package: pkg } = workflow.jobs;
const plan = validate.steps.find((step: { id?: string }) => step.id === 'plan');

function matrix(overrides: Record<string, string> = {}) {
  const output = execFileSync('bash', ['-eo', 'pipefail', '-c', plan.run.replace('>> "$GITHUB_OUTPUT"', '')], {
    encoding: 'utf8', stdio: 'pipe',
    env: {
      ...process.env, PROFILE: 'release', SIGN: 'true', NOTARIZE: 'true',
      WINDOWS_SIGNER: 'ssign', MAC_ARM64_RUNNER: workflow.on.workflow_dispatch.inputs.mac_arm64_runner.default, INCLUDE_MAC_X64: 'false', INCLUDE_LINUX: 'false',
      ...overrides,
    },
  });
  return JSON.parse(output.trim().replace(/^matrix=/, '')).include;
}

test('all packaged desktop jobs disable telemetry before running installers and smoke tests', () => {
  const install = parse(readFileSync(new URL('../.github/workflows/desktop-install-check.yml', import.meta.url), 'utf8'));
  const ci = parse(readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8'));
  const linux = ci.jobs.core.steps.find((step: { name?: string }) => step.name === 'Start the packaged Linux desktop');
  for (const env of [pkg.env, workflow.jobs.release_package.env, install.jobs.verify.env, linux?.env]) {
    assert.partialDeepStrictEqual(env, { OPENTV_TELEMETRY: '0', DO_NOT_TRACK: '1' });
  }
});

test('automatic updates isolate test APIs and require signed release builds', () => {
  const { inputs } = workflow.on.workflow_dispatch;
  const step = validate.steps.find((s: { id?: string }) => s.id === 'channel');
  assert.equal(inputs.update_channel.default, 'auto');
  assert.equal(validate.outputs.update_channel, '${{ steps.channel.outputs.channel }}');
  function channel(api = 'prod', requested = inputs.update_channel.default, profile = 'release', sign = true, certum = true) {
    const output = execFileSync('bash', ['-eo', 'pipefail', '-c', step.run.replace('>> "$GITHUB_OUTPUT"', '')], {
      encoding: 'utf8', stdio: 'pipe', env: { API_ENV: api, UPDATE_CHANNEL: requested },
    });
    return runInNewContext(pkg.env.OPENTV_UPDATE_CHANNEL.slice(3, -2), {
      inputs: { profile, sign }, matrix: { certum, runner: 'windows-2025' },
      startsWith: (s: string, prefix: string) => s.startsWith(prefix),
      needs: { validate: { outputs: { update_channel: output.trim().replace(/^channel=/, '') } } },
    });
  }
  assert.equal(channel(), 'stable');
  assert.equal(channel('test'), 'test');
  assert.equal(channel('prod', 'test'), 'test');
  assert.equal(channel('test', 'none'), 'none');
  assert.throws(() => channel('test', 'stable'));
  assert.equal(channel('test', 'auto', 'test'), 'none');
  assert.equal(channel('prod', 'auto', 'release', false), 'none');
  assert.equal(channel('test', 'auto', 'release', true, false), 'none');
});

test('release keeps both default platforms, optional architectures and signing checks', () => {
  const { inputs } = workflow.on.workflow_dispatch;
  assert.equal(inputs.profile.default, 'release');
  assert.equal(inputs.api_env.default, 'prod');
  assert.equal(inputs.enable_pricing, undefined);
  assert.equal(inputs.mac_arm64_runner.default, 'macos-15');
  assert.deepEqual(matrix(), [
    { runner: 'windows-2025', arch: 'x64', certum: true },
    { runner: 'macos-15', host: 'macos-15', arch: 'arm64' },
  ]);
  const full = matrix({ INCLUDE_MAC_X64: 'true', INCLUDE_LINUX: 'true', MAC_ARM64_RUNNER: 'macos-26' });
  assert.deepEqual(full.map((job: { runner: string }) => job.runner),
    ['windows-2025', 'macos-26', 'macos-15-intel', 'ubuntu-24.04']);
  assert.equal(full[1].host, 'macos-26');
  assert.equal(matrix({ MAC_ARM64_RUNNER: 'blacksmith-6vcpu-macos-15' })[1].host, 'blacksmith-6vcpu-macos-15');
  assert.equal(matrix({ MAC_ARM64_RUNNER: 'macos-15' })[1].host, 'macos-15');
  assert.throws(() => matrix({ MAC_ARM64_RUNNER: 'invalid' }));
  assert.throws(() => matrix({ SIGN: 'false' }));
  assert.throws(() => matrix({ WINDOWS_SIGNER: 'invalid' }));
  assert.equal(matrix({ SIGN: 'false', NOTARIZE: 'false' })[0].certum, false);
});

test('attested jobs use the selected Apple silicon host and the platform runner elsewhere', () => {
  const runsOn = workflow.jobs.release_package['runs-on'].slice(3, -2);
  for (const host of ['blacksmith-6vcpu-macos-15', 'macos-15', 'macos-26']) {
    const jobs = matrix({ MAC_ARM64_RUNNER: host, INCLUDE_MAC_X64: 'true', INCLUDE_LINUX: 'true' });
    assert.deepEqual(jobs.map((job: object) => runInNewContext(runsOn, { matrix: job })),
      ['windows-2025', host, 'macos-15-intel', 'ubuntu-24.04']);
  }
});

test('test builds exactly the selected platform without Certum, Intel or notarization', () => {
  const single = (platform: string, sign = 'true') => matrix({
    PROFILE: 'test', TEST_PLATFORM: platform, INCLUDE_LINUX: 'true', INCLUDE_MAC_X64: 'true',
    SIGN: sign, NOTARIZE: 'false',
  });
  assert.deepEqual(single('windows'), [{ runner: 'windows-2025', arch: 'x64', certum: false }]);
  assert.deepEqual(single('mac-arm64'), [{ runner: 'macos-15', host: 'macos-15', arch: 'arm64' }]);
  assert.deepEqual(single('linux'), [{ runner: 'ubuntu-24.04', arch: 'x64' }]);
  assert.throws(() => single('mac-arm64', 'false'));
  assert.throws(() => single('mac-x64'));
  assert.match(workflow.env.NOTARIZE, /inputs.profile == 'release' && inputs.notarize/);
  assert.match(validate.steps[0].if, /inputs.profile == 'release'/);
  assert.match(pkg.environment, /matrix.certum && .*'windows-signing'/);
  const steps = pkg.steps;
  const index = (name: string) => steps.findIndex((step: { name?: string }) => step.name === name);
  assert.match(steps[index('Sign macOS app without notarization')].if, /inputs.sign && env.NOTARIZE != 'true'/);
  assert.match(steps[index('Sign and notarize macOS app and DMG')].if, /inputs.sign && env.NOTARIZE == 'true'/);
  const upload = index('Upload candidates and update metadata');
  assert.ok(index('Verify candidate files and update metadata') < upload && upload < index('Save Electron cache to R2'));
});

test('preview jobs pin test mode and the hosted signing runner', () => {
  const preview = {
    PREVIEW_ID: 'pr-32', PREVIEW_SHA: 'a'.repeat(40), PREVIEW_ENV: 'test', PROFILE: 'test',
    TEST_PLATFORM: 'mac-arm64', MAC_ARM64_RUNNER: 'macos-15', NOTARIZE: 'false',
  };
  assert.deepEqual(matrix(preview), [{ runner: 'macos-15', host: 'macos-15', arch: 'arm64' }]);
  assert.deepEqual(matrix({ ...preview, PREVIEW_ID: 'nightly' }), matrix(preview));
  for (const invalid of [{ PREVIEW_ID: 'pr-0' }, { PREVIEW_ID: '../bad' }, { PREVIEW_ID: '' }, { PREVIEW_SHA: 'main' }, { PREVIEW_ENV: 'prod' },
    { PROFILE: 'release' }, { MAC_ARM64_RUNNER: 'opentv-macos-arm64' }]) {
    assert.throws(() => matrix({ ...preview, ...invalid }));
  }
});

test('only branch builds outside main supersede each other and pending signers queue', () => {
  const condition = "github.ref_type == 'branch' && github.ref != 'refs/heads/main'";
  assert.equal(workflow.concurrency.group, 'desktop-candidate-${{ ' + condition + " && github.ref || inputs.preview_sha && format('{0}-{1}', github.run_id, inputs.test_platform) || github.run_id }}");
  assert.equal(workflow.concurrency['cancel-in-progress'], '${{ ' + condition + ' }}');
  assert.equal(pkg.concurrency.queue, 'max');
});

test('Linux test builds skip screenshot collection while Windows and Mac require screenshots', () => {
  const { screenshots } = workflow.jobs;
  // This job condition uses boolean operators shared by Actions and JavaScript.
  const condition = screenshots.if.slice(3, -2);
  const collect = (profile: string, platform: string, result = 'success', cancelled = false) =>
    runInNewContext(condition, {
      inputs: { profile, test_platform: platform },
      needs: { package: { result }, release_package: { result: 'skipped' } },
      cancelled: () => cancelled,
    });
  assert.equal(collect('test', 'linux'), false);
  assert.equal(collect('test', 'windows'), true);
  assert.equal(collect('test', 'mac-arm64'), true);
  assert.equal(collect('release', 'linux'), true);
  assert.equal(collect('test', 'windows', 'failure'), true);
  assert.equal(collect('test', 'mac-arm64', 'skipped'), false);
  assert.equal(collect('release', 'windows', 'failure', true), false);

  const stage = pkg.steps.find((step: { with?: { name?: string } }) =>
    step.with?.name?.startsWith('ui-smoke-screenshots-stage-'));
  assert.equal(stage.with['if-no-files-found'], 'error');
  assert.equal(screenshots.steps.at(-1).with['if-no-files-found'], 'error');
});

test('only the approved runners for the signed protected tag production matrix can mint attestations', () => {
  const changelog = validate.steps.find((step: { id?: string }) => step.id === 'changelog');
  assert.equal(changelog.if, validate.outputs.attest);
  const gate = validate.outputs.attest.slice(3, -2);
  const allow = (override = {}, {
    ref = 'refs/tags/v0.1.4', protectedTag = true, signer = 'ssign', repositoryId = '1496612577', ready = 'true', channel = 'stable',
    event = 'workflow_dispatch',
  } = {}) =>
    runInNewContext(gate, {
      github: { repository_id: repositoryId, ref_type: ref.startsWith('refs/tags/') ? 'tag' : 'branch', ref_protected: false, event_name: event },
      inputs: {
        profile: 'release', api_env: 'prod', sign: true, notarize: true, include_mac_x64: true,
        mac_arm64_runner: workflow.on.workflow_dispatch.inputs.mac_arm64_runner.default, ...override,
      },
      vars: { WINDOWS_SIGNER: signer },
      steps: { tag: { outcome: protectedTag ? 'success' : 'failure' }, signing: { outputs: { ready } }, channel: { outputs: { channel } } },
    });
  assert.equal(allow(), true);
  assert.equal(allow({}, { protectedTag: false }), false);
  assert.equal(allow({}, { ref: 'refs/heads/main' }), false);
  assert.equal(allow({}, { ready: '' }), false);
  assert.equal(allow({ preview_sha: 'a'.repeat(40) }), false);
  assert.equal(allow({ validate_only: true }), false);
  for (const event of ['schedule', 'issue_comment', 'workflow_run', 'pull_request']) {
    assert.equal(allow({}, { event }), false);
  }
  assert.equal(allow({}, { channel: 'test' }), false);
  assert.equal(allow({}, { channel: 'none' }), false);
  for (const mac_arm64_runner of ['macos-15', 'macos-26']) {
    assert.equal(allow({ mac_arm64_runner }), true, mac_arm64_runner);
  }
  assert.equal(allow({}, { ref: 'refs/heads/topic' }), false);
  assert.equal(allow({}, { signer: 'none' }), false);
  assert.equal(allow({}, { repositoryId: '1' }), false);
  for (const override of [
    { profile: 'test' }, { api_env: 'test' }, { sign: false }, { notarize: false }, { include_mac_x64: false },
    { mac_arm64_runner: 'opentv-macos-arm64' }, { mac_arm64_runner: 'unknown' },
    // Blacksmith is self-hosted, so its attestations would fail --deny-self-hosted-runners.
    { mac_arm64_runner: 'blacksmith-6vcpu-macos-15' },
  ]) assert.equal(allow(override), false);
  const verify = pkg.steps.find((step: { name?: string }) => step.name === 'Verify signed macOS app');
  assert.match(verify.run, /certificate leaf\[subject\.OU\].*APPLE_TEAM_ID/);
});

test('Mac verification binds the plist and Developer ID requirement to the packaged channel', {
  skip: process.platform === 'win32',
}, () => {
  const verify = pkg.steps.find((step: { name?: string }) => step.name === 'Verify signed macOS app');
  // Execute the identity checks with the actual builder config and mock Apple tools.
  const checks = verify.run.split('[[ "$(plutil -extract CFBundleExecutable')[0];
  const stable = 'io.opentv.desktop';
  const candidate = 'io.opentv.desktop.candidate';
  for (const [api, channel, expected] of [
    ['prod', 'stable', stable], ['prod', 'none', stable], ['prod', 'test', candidate],
    ['test', 'test', candidate], ['test', 'none', candidate],
  ]) {
    for (const id of [stable, candidate, 'io.opentv.desktop.other']) {
      const result = spawnSync('bash', ['-eo', 'pipefail', '-c', `
        plutil() { [[ "$2" == CFBundleIdentifier ]] && echo "$PLIST_ID"; }
        codesign() { echo "$*"; }
        ${checks}
      `], {
        cwd: verify['working-directory'], encoding: 'utf8',
        env: { ...process.env, OPENTV_API_ENV: api, OPENTV_UPDATE_CHANNEL: channel, PLIST_ID: id, APPLE_TEAM_ID: 'ABCD123456' },
      });
      const context = api + '/' + channel + ' ' + id;
      if (id === expected) {
        assert.equal(result.status, 0, context + result.stderr);
        assert.ok(result.stdout.includes('--verify --deep --strict -R=identifier "' + expected + '" and anchor apple generic'), context);
        assert.ok(result.stdout.includes('certificate leaf[subject.OU] = "ABCD123456"'), context);
      } else {
        assert.equal(result.status, 1, context);
        assert.equal(result.stdout, '', context);
      }
    }
  }
});

test('candidate guide matches the default Apple silicon runner and signing requirements', () => {
  const guide = readFileSync(new URL('../desktop/README.md', import.meta.url), 'utf8');
  const runner = workflow.on.workflow_dispatch.inputs.mac_arm64_runner.default;
  assert.ok(guide.includes("Apple silicon builds default to GitHub-hosted `" + runner + "`"));
  const signed = guide.split('\n').find(line => line.startsWith('| true | false |'));
  assert.ok(signed?.includes('`APPLE_TEAM_ID`'));
});

test('only test builds read the endpoint secret, including trusted preview builds', () => {
  const build = pkg.steps.find((step: { name?: string }) => step.name === 'Build application');
  const expression = build.env.OPENTV_TEST_ENDPOINTS.slice(3, -2);
  const secrets = { OPENTV_TEST_ENDPOINTS: 'fixture' };
  const preview = { api_env: workflow.on.workflow_call.inputs.api_env.default, preview_sha: 'a'.repeat(40) };
  assert.equal(runInNewContext(expression, { inputs: preview, secrets }), 'fixture');
  assert.equal(runInNewContext(expression, { inputs: { api_env: 'test' }, secrets }), 'fixture');
  assert.equal(runInNewContext(expression, { inputs: { api_env: 'prod' } }), '');
});

test('preview checkouts do not receive Sentry settings or require candidate symbol artifacts', () => {
  const step = (name: string) => pkg.steps.find((entry: { name?: string }) => entry.name === name);
  const build = step('Build application');
  for (const key of ['OPENTV_DESKTOP_SOURCEMAPS', 'OPENTV_SENTRY_DSN', 'OPENTV_SENTRY_NATIVE_REPORTS']) {
    assert.match(build.env[key], /!inputs\.preview_sha && .* \|\| ''/);
  }
  const archive = step('Archive desktop symbols separately from installers');
  assert.match(archive.if, /!inputs\.preview_sha/);
  assert.equal(archive.with['if-no-files-found'], 'error');
});

test('signed Windows smoke uses the same synchronous uninstall as the lifecycle suite', () => {
  const smoke = pkg.steps.find((step: { id?: string }) => step.id === 'windows_ui');
  assert.equal(smoke.env.OPENTV_REQUIRE_NSIS_LOG, '1');
  assert.match(smoke.run, /desktop\/e2e\/windows\.ps1 Uninstall.*-Root.*-Report[\s\S]+node desktop\/e2e\/install\.mjs/);
  assert.doesNotMatch(smoke.run, /Start-Process/);
});

test('the pinned ssign archive is cached only before Certum credentials enter the job', () => {
  const steps = pkg.steps;
  const index = (name: string) => steps.findIndex((step: { name?: string }) => step.name === name);
  const restore = steps[index('Restore pinned ssign archive')];
  const setup = steps[index('Prepare pinned ssign and Windows SDK SignTool')];
  const save = steps[index('Save pinned ssign archive')];
  const sign = index('Sign Windows app, uninstaller and NSIS installer');
  assert.ok(index('Restore pinned ssign archive') < index('Prepare pinned ssign and Windows SDK SignTool'));
  assert.ok(index('Prepare pinned ssign and Windows SDK SignTool') < index('Save pinned ssign archive'));
  assert.ok(index('Save pinned ssign archive') < sign);
  assert.match(restore.uses, /^actions\/cache\/restore@[0-9a-f]{40}$/);
  assert.match(save.uses, /^actions\/cache\/save@[0-9a-f]{40}$/);
  assert.equal(restore.with.key, "ssign-windows-${{ hashFiles('scripts/windows-signing/signing.json') }}");
  assert.equal(save.with.key, '${{ steps.ssign_cache.outputs.cache-primary-key }}');
  assert.equal(restore.with.path, setup.env.SSIGN_ARCHIVE);
  assert.equal(save.with.path, setup.env.SSIGN_ARCHIVE);
  assert.equal(setup.env.SSIGN_MIRROR_URL, '${{ vars.SSIGN_MIRROR_URL }}');
  assert.match(save.if, /steps\.tools\.outputs\.cache == 'true'/);
  for (const step of [restore, setup, save]) {
    assert.match(step.if, /^matrix\.certum/);
    assert.doesNotMatch(JSON.stringify(step), /secrets\./);
  }
  for (const step of steps.slice(0, sign)) assert.doesNotMatch(JSON.stringify(step), /secrets\.CERTUM/);
  assert.match(JSON.stringify(steps[sign].env), /secrets\.CERTUM_OTP/);
});

test('upgrade requires successful signing checks for the selected architectures before download', () => {
  const check = parse(readFileSync(new URL('../.github/workflows/desktop-install-check.yml', import.meta.url), 'utf8'));
  const select = check.jobs.verify.steps.find((step: { run?: string }) => step.run?.includes('candidateCommit')).run;
  assert.match(select, /jobs\?per_page=100.*jobs\.json[\s\S]*const verified[\s\S]*gh run download/);
  const guard = select.slice(select.indexOf('const verified'), select.indexOf('\nJS\n'));
  const job = (arch: string, name: string, conclusion = 'success') => {
    assert.ok(pkg.steps.some((step: { name?: string }) => step.name === name));
    return { name: 'package (runner, ' + arch + ')', conclusion: 'success', steps: [{ name, conclusion }] };
  };
  const windows = 'Verify NSIS installer and every installed Windows executable and DLL';
  const mac = 'Verify signed macOS app';
  const verify = (...jobs: unknown[]) => runInNewContext(guard, { result: { jobs } });
  verify(job('x64', windows), job('arm64', mac));
  assert.throws(() => verify(job('x64', windows, 'skipped'), job('arm64', mac)), /Expected signed/);
  assert.throws(() => verify(job('x64', windows), job('x64', mac)), /Expected signed/);
  assert.throws(() => verify(job('x64', windows), job('arm64', mac, 'failure')), /Expected signed/);
  const intel = job('x64', mac);
  intel.name = 'package (macos-15-intel, x64)';
  verify(job('x64', windows), job('arm64', mac), intel);
  intel.steps[0].conclusion = 'skipped';
  assert.throws(() => verify(job('x64', windows), job('arm64', mac), intel), /Expected signed/);
});

test('Intel install checks select their own Mac candidate and produce unique reports', () => {
  const { jobs: { verify } } = parse(readFileSync(new URL('../.github/workflows/desktop-install-check.yml', import.meta.url), 'utf8'));
  const intel = verify.strategy.matrix.include.find((entry: { os: string }) => entry.os === 'macos-15-intel');
  assert.equal(intel.artifact, 'desktop-' + intel.os + '-x64');
  const select = verify.steps.find((step: { run?: string }) => step.run?.includes('candidateCommit'));
  assert.equal(select.env.INSTALL_OS, '${{ matrix.os }}');
  assert.match(select.run, /if \[\[ "\$INSTALL_OS" == macos-15-intel \]\] &&/);
  assert.doesNotMatch(select.run, /"\$PATTERN" ==/);
  assert.match(verify.steps.at(-1).with.name, /matrix\.os/);
});

test('desktop previews supply the reusable candidate contract and resolve a valid update channel', () => {
  const caller = parse(readFileSync(new URL('../.github/workflows/pr-desktop-preview.yml', import.meta.url), 'utf8'));
  const { inputs, secrets } = workflow.on.workflow_call;
  const channel = validate.steps.find((s: { id?: string }) => s.id === 'channel');
  const output = execFileSync('bash', ['-eo', 'pipefail', '-c', channel.run.replace('>> "$GITHUB_OUTPUT"', '')], {
    encoding: 'utf8', stdio: 'pipe',
    env: { API_ENV: inputs.api_env.default, UPDATE_CHANNEL: inputs.update_channel?.default ?? '' },
  });
  assert.equal(output.trim(), 'channel=none');
  for (const job of [pkg, workflow.jobs.release_package]) {
    for (const attest of ['true', 'false']) {
      const needs = { validate: { outputs: { attest } } };
      assert.equal(runInNewContext(job.if.slice(3, -2), { inputs: { validate_only: true }, needs }), false);
      assert.equal(runInNewContext(job.if.slice(3, -2), { inputs: {}, needs }), (job === pkg) === (attest === 'false'));
    }
  }
  for (const call of [caller.jobs.build, caller.jobs.contract]) {
    for (const [name, value] of Object.entries(call.with)) {
      assert.equal(inputs[name]?.type, typeof value, name);
    }
    for (const name of Object.keys(inputs)) {
      if (inputs[name].required) assert.ok(Object.hasOwn(call.with, name), name);
    }
    for (const name of Object.keys(call.secrets ?? {})) assert.ok(Object.hasOwn(secrets, name), name);
    for (const name of Object.keys(secrets)) {
      if (secrets[name].required) assert.ok(Object.hasOwn(call.secrets ?? {}, name), name);
    }
    const permissions = call.permissions ?? caller.permissions;
    for (const job of Object.values(workflow.jobs) as { permissions?: Record<string, string> }[]) {
      for (const [scope, access] of Object.entries(job.permissions ?? workflow.permissions)) {
        assert.equal(permissions[scope], access, scope);
      }
    }
  }
});

test('installed smoke measures all platforms and shuffles only nightly previews', () => {
  const source = (path: string) => readFileSync('desktop/' + path, 'utf8');
  assert.equal(source('e2e/fixture.mjs').match(/if \(measure\)/g)?.length, 2);
  const packaged = source('e2e/packaged.spec.mjs');
  for (const label of ['create-home', 'reopen-home', 'reopen-canvas']) {
    assert.match(packaged, new RegExp("^  await sampleMemory\\(\\w+, '" + label + "'\\);", 'm'));
  }
  assert.match(source('e2e/playwright.config.ts'), /retryStrategy: 'deferred'/);
  assert.match(pkg.env.OPENTV_E2E_SHUFFLE, /inputs.preview_id == 'nightly'/);
  for (const path of ['e2e/install.mjs', 'scripts/smoke-linux.mjs']) {
    assert.match(source(path), /execFileSync\(process.execPath, installedTests\(/);
  }
});

test('final package budgets block candidate upload and attestation on every runner', () => {
  const gate = pkg.steps.findIndex((s: { run?: string }) => s.run?.includes('scripts/check-package.mjs'));
  assert.ok(gate > pkg.steps.findIndex((s: { name: string }) => s.name === 'Verify candidate files and update metadata'));
  assert.equal(pkg.steps[gate].if, undefined);
  assert.equal(pkg.steps[gate]['continue-on-error'], undefined);
  assert.ok(gate < pkg.steps.findIndex((s: { uses?: string }) => s.uses?.startsWith('actions/attest@')));
});

test('production Mac signing uses the macos-signing environment while previews and test signing do not', () => {
  const environment = (inputs: object, matrixEntry: object, ref = 'refs/heads/main') => runInNewContext(pkg.environment.slice(3, -2), {
    inputs: { profile: 'release', sign: true, preview_sha: '', ...inputs }, matrix: matrixEntry, github: { ref },
    needs: { validate: { outputs: { signing_ready: 'true' } } },
    startsWith: (value: string, prefix: string) => value.startsWith(prefix),
  });
  const appleSilicon = { runner: 'macos-15', host: 'blacksmith-6vcpu-macos-15', arch: 'arm64' };
  const intel = { runner: 'macos-15-intel', arch: 'x64' };
  const windows = { runner: 'windows-2025', arch: 'x64', certum: true };
  const linux = { runner: 'ubuntu-24.04', arch: 'x64' };
  assert.equal(environment({}, appleSilicon), 'macos-signing');
  assert.equal(environment({}, intel), 'macos-signing');
  // Branch dispatches still declare it, so the environment ref restrictions apply.
  assert.equal(environment({}, appleSilicon, 'refs/heads/topic'), 'macos-signing');
  assert.equal(environment({}, windows), 'windows-signing');
  assert.equal(environment({}, linux), 'ci-cache-write');
  // Unsigned release builds keep the cache writer, and test or preview signing skips these environments.
  assert.equal(environment({ sign: false }, appleSilicon), 'ci-cache-write');
  assert.equal(environment({ profile: 'test' }, appleSilicon), '');
  assert.equal(environment({ profile: 'test', preview_sha: 'a'.repeat(40) }, { runner: 'macos-15', host: 'macos-15', arch: 'arm64' }), '');
  assert.equal(environment({ profile: 'test' }, { ...windows, certum: false }), '');
  assert.equal(workflow.jobs.release_package.environment, pkg.environment);

  // macos-signing has no cache write keys, so signed Mac jobs skip the R2 saves.
  for (const name of ['Save native media tools to R2', 'Save Electron cache to R2']) {
    const step = pkg.steps.find((s: { name?: string }) => s.name === name);
    assert.match(step.if, /!\(inputs\.sign && startsWith\(matrix\.runner, 'macos'\)\)/, name);
  }
});

test('signed macOS release runners restore media that cache maintenance prewarms', () => {
  // Signed Mac jobs never write R2, so every runner image they can use needs a warm entry.
  const maintenance = parse(readFileSync(new URL('../.github/workflows/cache-maintenance.yml', import.meta.url), 'utf8'));
  const warmed = maintenance.jobs['warm-media-cache'].strategy.matrix.include
    .map((entry: { runner: string; arch: string }) => entry.runner + '/' + entry.arch);
  const hosts = workflow.on.workflow_dispatch.inputs.mac_arm64_runner.options as string[];
  const runners = new Set(hosts.flatMap(host => matrix({ MAC_ARM64_RUNNER: host, SIGN: 'false', NOTARIZE: 'false', INCLUDE_MAC_X64: 'true' })
    .filter((job: { runner: string }) => job.runner.startsWith('macos'))
    .map((job: { runner: string; arch: string }) => job.runner + '/' + job.arch)));
  for (const runner of runners) assert.ok(warmed.includes(runner), runner);
});
