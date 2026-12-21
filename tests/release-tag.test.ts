import { BRAND } from '../shared/brand.ts';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { parse } from 'yaml';
import { announceBuild, buildStartCard } from '../scripts/release/build-start.ts';
import { rulesetCases, tagPolicy, tagRule } from './helpers/release-rules.ts';
import { releaseTarget, requireTagRules, tagCommit } from '../scripts/release/tag.ts';
import { versionEdits } from '../scripts/release/sync-versions.ts';

const workflow = (name: string) => parse(readFileSync('.github/workflows/' + name + '.yml', 'utf8'));
const release = workflow('desktop-release');
const { candidate, release: publish, sync } = release.jobs;
const { validate, package: regular, release_package: trusted } = workflow('desktop-candidate').jobs;
const sha = 'a'.repeat(40);
type Step = { id?: string; run?: string; uses?: string };

test('only canonical stable and test tags select a version and channel', () => {
  assert.deepEqual(releaseTarget('v1.2.3'), { channel: 'stable', version: '1.2.3', prerelease: false });
  assert.deepEqual(releaseTarget('v0.1.4-test.0'), { channel: 'test', version: '0.1.4-test.0', prerelease: true });
  for (const tag of ['1.2.3', 'V1.2.3', 'v1.2', 'v1.2.3-rc.1', 'v1.2.3-test.01', 'v1.2.3+build', 'v01.2.3', 'v1.2.3/next']) {
    assert.throws(() => releaseTarget(tag));
  }
  const target = JSON.stringify({ object: { type: 'commit', sha } });
  assert.equal(tagCommit('v1.2.3', () => target), sha);
  assert.equal(tagCommit('v1.2.3', path => path === 'git/tags/b' ? target :
    JSON.stringify({ object: { type: 'tag', sha: 'b' } })), sha);
  assert.throws(() => tagCommit('v1.2.3', () => JSON.stringify({ object: { type: 'tree', sha } })));
});

test('read-only tag rules must actively cover creation, updates and deletion of this exact tag', () => {
  const tag = 'v0.1.4-test.0';
  const check = (policy: object) => requireTagRules(tag, 'owner/repo', path =>
    JSON.stringify(path.startsWith('rulesets?') ? [tagRule] : policy));
  check(tagPolicy);
  for (const patch of [
    { enforcement: 'evaluate' }, { target: 'branch' }, { id: 8 }, { conditions: {} },
    { conditions: { ref_name: { include: ['refs/tags/beta*'], exclude: [] } } },
    { conditions: { ref_name: { include: ['~ALL'], exclude: ['refs/tags/*-test.*'] } } },
    { conditions: { ref_name: { include: ['~ALL'], exclude: ['refs/tags/[a-z]*'] } } },
    ...tagPolicy.rules.map(rule => ({ rules: tagPolicy.rules.filter(other => other !== rule) })),
  ]) assert.throws(() => check({ ...tagPolicy, ...patch }), /Missing active tag rules/);
  assert.throws(() => requireTagRules(tag, 'owner/repo', () => { throw new Error('HTTP 403'); }), /HTTP 403/);
  assert.throws(() => requireTagRules(tag, 'owner/repo', () => '[]'), /Missing active tag rules/);
  const pages: Record<string, unknown> = {
    'rulesets?includes_parents=true&per_page=100&page=1': Array(100).fill({ ...tagRule, target: 'branch' }),
    'rulesets?includes_parents=true&per_page=100&page=2': [tagRule, { ...tagRule, id: 8 }],
    'rulesets/7?includes_parents=true': { ...tagPolicy, rules: [{ type: 'creation' }] },
    'rulesets/8?includes_parents=true': { ...tagPolicy, id: 8, rules: tagPolicy.rules.slice(1) },
  };
  requireTagRules(tag, 'owner/repo', path => JSON.stringify(pages[path]));
});

test('push and recovery require the same protected tag before dispatch and again before signing', t => {
  assert.deepEqual(release.on.push, { tags: ['v*'] });
  assert.equal(release.on.workflow_dispatch.inputs.tag.required, true);
  assert.equal(release.on.workflow_dispatch.inputs.prerelease, undefined);
  assert.match(candidate.if, /github.ref_type == 'tag'/);
  for (const name of ['desktop-release', 'desktop-candidate', 'desktop-install-check', 'release-sync']) {
    assert.doesNotMatch(JSON.stringify(workflow(name)), /ref_protected/i);
  }
  assert.match(candidate.if, /github.event.created && !github.event.deleted && !github.event.forced/);
  assert.equal(publish.needs, 'candidate');
  assert.equal(publish.environment, "${{ !inputs.dry_run && 'desktop-production-release' || '' }}");
  assert.equal(publish.env.PRERELEASE, '${{ needs.candidate.outputs.prerelease }}');
  assert.equal(sync.needs, 'release');
  const delivery = workflow('release-sync').jobs.sync;
  const recheck = delivery.steps.find((s: Step) => s.run?.includes('requireTagRules'));
  assert.match(recheck.run, /git merge-base --is-ancestor/);
  assert.match(recheck.run, /git rev-parse --verify/);
  assert.equal(recheck.env.GH_TOKEN, '${{ github.token }}');
  const dir = mkdtempSync(join(tmpdir(), 'release-ref-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  // Emulate the checkout without creating any tag or contacting a remote.
  writeFileSync(join(dir, 'git'), `#!/bin/sh
case "$1" in
  merge-base) [ "$*" = "merge-base --is-ancestor $GITHUB_SHA refs/remotes/origin/main" ] && [ "$ANCESTOR" = true ] ;;
  rev-parse) echo "${sha}" ;;
  branch) echo "$COLLISION" ;;
  *) exit 1 ;;
esac
`, { mode: 0o755 });
  writeFileSync(join(dir, 'gh'), `#!/bin/sh
[ "$1" = api ] || exit 1
[ "$RULES" != unavailable ] || exit 1
case "$2" in
  ${rulesetCases}
  *) exit 1 ;;
esac
`, { mode: 0o755 });
  const install = workflow('desktop-install-check').jobs;
  assert.equal(install.verify.needs, 'baseline');
  for (const job of [candidate, validate, install.baseline]) {
    const checkout = job.steps.find((s: Step) => s.uses?.startsWith('actions/checkout@'));
    if (job === install.baseline) assert.match(checkout.with['fetch-depth'], /ref_type == 'tag' && '0'/);
    else assert.equal(checkout.with['fetch-depth'], 0);
    const cwd = mkdtempSync(join(dir, 'sparse-'));
    for (const path of checkout.with['sparse-checkout'].trim().split('\n')) {
      cpSync(path, join(cwd, path), { recursive: true });
    }
    const gate = job.steps.find((s: Step) => s.run?.includes('git merge-base'));
    assert.equal(gate.env.GH_TOKEN, '${{ github.token }}');
    assert.ok(job.steps.indexOf(gate) > job.steps.indexOf(checkout));
    const check = (env: NodeJS.ProcessEnv) => spawnSync('bash', ['-eo', 'pipefail', '-c', gate.run], {
      cwd, env: { PATH: dir + ':' + dirname(process.execPath) + ':/usr/bin:/bin', ANCESTOR: 'true', GITHUB_REF_PROTECTED: 'false', GITHUB_SHA: sha, GITHUB_REPOSITORY: 'owner/repo',
        GITHUB_REF: 'refs/tags/v0.1.4', GITHUB_REF_NAME: 'v0.1.4', GITHUB_OUTPUT: join(dir, 'output'),
        SIGNING_READY: 'true', REQUESTED_TAG: 'v0.1.4', CANDIDATE_CHANNEL: 'stable', ...env },
    });
    assert.equal(check({}).status, 0);
    for (const change of [{ ANCESTOR: 'false' }, { GITHUB_REF_PROTECTED: 'true', RULES: 'unavailable' }, { GITHUB_SHA: 'b'.repeat(40) },
      { GITHUB_REF: 'refs/heads/v0.1.4' }, { REQUESTED_TAG: 'v0.1.5' }, { COLLISION: 'origin/v0.1.4' }, { CANDIDATE_CHANNEL: 'test' }]) {
      assert.notEqual(check(change).status, 0, JSON.stringify(change));
    }
  }
});

test('dispatch follows returned run IDs and only rehearses stable upgrades', () => {
  const build = candidate.steps.find((s: Step) => s.id === 'build');
  assert.equal(build.env.CHANNEL, '${{ steps.target.outputs.channel }}');
  assert.ok(candidate.steps.indexOf(build) > candidate.steps.findIndex((s: Step) => s.id === 'target'));
  const stub = `gh() {
    echo "$*" >&2
    case "$*" in
      api*) [[ "$*" == *"X-GitHub-Api-Version: 2022-11-28 -F return_run_details=true "* ]] || return 0 ;;
    esac
    case "$*" in
      *desktop-candidate.yml/dispatches*) echo 123 ;;
      *desktop-install-check.yml/dispatches*) echo 456 ;;
      "run watch 123 "*) return "$BUILD_RESULT" ;;
      "run watch 456 "*) return 0 ;;
      *) return 1 ;;
    esac
  }`;
  const run = (channel: string, result = '0', dry = 'false', existing = '') =>
    spawnSync('bash', ['-eo', 'pipefail', '-c', stub + '\n' + build.run], {
      encoding: 'utf8', env: { CHANNEL: channel, BUILD_RESULT: result, GITHUB_OUTPUT: '/dev/null',
        GITHUB_REF_NAME: channel === 'test' ? 'v0.1.4-test.0' : 'v0.1.4', DRY_RUN: dry, EXISTING_ID: existing },
    });
  const stable = run('stable');
  assert.equal(stable.status, 0, stable.stderr);
  assert.match(stable.stderr, /ref=v0.1.4 .*inputs\[update_channel\]=stable.*inputs\[include_mac_x64\]=true/);
  assert.match(stable.stderr, /watch 123 .*--exit-status[\s\S]*inputs\[candidate_run\]=123[\s\S]*watch 456 .*--exit-status/);
  const preview = run('test');
  assert.equal(preview.status, 0);
  assert.match(preview.stderr, /ref=v0\.1\.4-test\.0 .*inputs\[update_channel\]=test/);
  assert.doesNotMatch(preview.stderr, /install-check/);
  assert.notEqual(run('stable', '1').status, 0);
  assert.equal(run('stable', '0', 'true', '123').stderr, '');
  assert.notEqual(run('stable', '0', 'true').status, 0);
});

test('each platform injects the tag into eleven manifests before building and retains dependency pins', () => {
  const changes = versionEdits('.', 'v91.2.3-test.0');
  assert.equal(changes.size, 11);
  for (const [file, text] of changes) {
    const old = JSON.parse(readFileSync(file, 'utf8'));
    old.version = '91.2.3-test.0';
    if (file.endsWith('package-lock.json')) old.packages[''].version = old.version;
    if (file.endsWith('marketplace.json')) old.plugins.find((p: { name: string }) => p.name === 'opentv').version = old.version;
    assert.deepEqual(JSON.parse(text), old, file);
  }
  for (const job of [regular, trusted]) {
    assert.equal(job.needs, 'validate');
    assert.match(job.environment, /windows-signing/);
    assert.match(job.environment, /macos-signing/);
    const inject = job.steps.findIndex((s: Step) => s.run?.includes('sync-versions.ts "$RELEASE_TAG"'));
    assert.ok(inject >= 0 && inject < job.steps.findIndex((s: { name: string }) => s.name === 'Build application'));
    assert.equal(job.steps[inject].if, "github.ref_type == 'tag' || inputs.rehearsal_sha != ''");
    assert.equal(job.steps[inject].env.RELEASE_TAG, '${{ inputs.rehearsal_tag || github.ref_name }}');
    const restore = job.steps.findIndex((s: Step) => s.id === 'electron_r2');
    assert.ok(restore >= 0 && restore < inject);
    assert.ok(job.steps[restore].env.ELECTRON_KEY.includes("hashFiles('desktop/package-lock.json')"));
  }
});

test('stable packaging requires curated notes before best-effort notification and both package jobs', () => {
  const check = validate.steps.find((step: Step) => step.id === 'changelog');
  const notify = validate.steps.find((step: Step) => step.run?.includes('webhook: process.env.WEBHOOK'));
  assert.equal(check.if, validate.outputs.attest);
  assert.match(check.if, /steps.tag.outcome == 'success'/);
  assert.equal(check['continue-on-error'], undefined);
  assert.match(notify.if, /steps.changelog.outcome == 'success'.*FEISHU_DESKTOP_NOTIFY_ENABLED/);
  assert.equal(notify['continue-on-error'], true);
  assert.equal(notify.env.WEBHOOK, sync.secrets.FEISHU_DESKTOP_NOTIFY_WEBHOOK);
  assert.equal(notify.env.SIGNING_SECRET, sync.secrets.FEISHU_DESKTOP_NOTIFY_SECRET);
  assert.ok(validate.steps.indexOf(check) < validate.steps.indexOf(notify));
  for (const job of [regular, trusted]) assert.equal(job.needs, 'validate');
});

test('start cards link to the tagged changelog, remove internal IDs and truncate safe summaries', () => {
  const body = (item: string) => '# Release\n<!-- feishu-summary -->\n- ' + item + '\n<!-- /feishu-summary -->';
  const notes = readFileSync('docs/release-notes/v0.1.3.md', 'utf8');
  const { card } = buildStartCard('v0.1.3', notes);
  assert.equal(card.schema, '2.0');
  assert.equal(card.header.template, 'wathet');
  assert.equal(card.header.title.content, BRAND.displayName + ' v0.1.3 正式版开始打包');
  const text = card.body.elements[0].content;
  assert.equal(text.match(/^- /gm)?.length, 6);
  assert.ok(text.includes('https://github.com/' + BRAND.repositorySlug + '/blob/v0.1.3/docs/release-notes/v0.1.3.md'));
  for (const missing of ['', '# Notes\n## Fixes\n- **Fallback**', body('PR #12'), body('')]) {
    assert.throws(() => buildStartCard('v0.1.4', missing), /notes_path|feishu-summary/);
  }
  assert.throws(() => buildStartCard('v0.1.4-test.0', notes));
  const ordinary = buildStartCard('v0.1.4', body('Run 3 tasks together and run 2.5 times faster.'));
  assert.match(ordinary.card.body.elements[0].content, /Run 3 tasks together and run 2\.5 times faster/);
  const long = body('Fixed PR #42 OPENTV-123 Actions run 1234 run #321 run 123456789 commit abcdefa a1b2c3d ' + 'x'.repeat(80));
  const shortened = buildStartCard('v0.1.4', long).card.body.elements[0].content;
  assert.match(shortened, /Fixed x+…/);
  assert.doesNotMatch(shortened, /#42|OPENTV|run|1234|abcdefa|a1b2c3d/);
  assert.equal(shortened.match(/\/blob\//g)?.length, 1);
});

test('invalid delivery configuration warns without aborting a validated build', async t => {
  const warn = t.mock.method(console, 'warn', () => {});
  await announceBuild('v0.1.3', { webhook: 'invalid' });
  assert.match(warn.mock.calls[0].arguments[0], /::warning::Feishu build notification failed/);
});

test('start card rejects an invalid tag before trying to read a git blob', async () => {
  await assert.rejects(announceBuild('../v1.2.3'), /Expected vX.Y.Z/);
});
