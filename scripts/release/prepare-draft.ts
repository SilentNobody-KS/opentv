import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { rollout } from './channel.ts';
import { resolveGitHubRepository } from '../../shared/brand.ts';
import { assemble } from './assemble.ts';
import { releaseTarget, requireTagRules, tagCommit } from './tag.ts';
import { githubApi, publishedNotes, releaseNotes } from './draft-notes.ts';
import { sha256, sums, versionOf, type Manifest } from './manifest.ts';
import { compareVersions } from '../../shared/desktop-version.ts';
import { installerKey } from './installer-key.ts';
import { checkPublishedAssets, installerOnlyRelease, marker } from './published-assets.ts';
import type { Release } from './github.ts';
import { driverError, driverStep, requireUpgradeDriver } from './check-upgrade-driver.ts';
import { checkSignedPackages, requireJobs, requireMainCI, releaseApi, type Api, type Job, type Run } from './evidence.ts';

export function candidateCommit(run: Run, repo: string, id: string) {
  if (String(run.id) !== id || run.head_repository.full_name !== repo ||
      run.path !== '.github/workflows/desktop-candidate.yml' || run.event !== 'workflow_dispatch' ||
      run.status !== 'completed' || run.conclusion !== 'success' || !/^[0-9a-f]{40}$/.test(run.head_sha)) {
    throw new Error('Expected a successful Desktop candidates run in this repository');
  }
  return run.head_sha;
}

export function checkPublication(run: Run, jobs: Job[], workflowRef: string, dryRun: boolean, prerelease = false) {
  if (!run.head_branch || workflowRef !== 'refs/tags/' + run.head_branch) {
    throw new Error('CI publication requires a candidate from the same tag');
  }
  checkSignedPackages(jobs, dryRun);
  if (!prerelease && !dryRun) {
    const packages = jobs.filter(job => job.steps.some(step =>
      step.name === 'Upload candidates and update metadata' && step.conclusion === 'success'));
    if (packages.length < 3 || packages.some(job =>
      ['Attest desktop build provenance', 'Attest desktop SBOM'].some(name =>
        !job.steps.some(step => step.name === name && step.conclusion === 'success')))) {
      throw new Error('Stable publication requires build provenance and SBOM attestations on every platform');
    }
  }
}

function checkReleaseEvidence(candidate: Run, stage: 'prerelease' | 'stable' | 'promotion', api: Api) {
  const sha = candidate.head_sha;
  const repo = candidate.head_repository.full_name;
  if (stage !== 'promotion') {
    requireMainCI(repo, sha, api);
    if (stage === 'prerelease') return;
    requireUpgradeDriver();
  }
  const label = `Desktop upgrade for candidate ${candidate.id}`;
  const upgrades = requireJobs(api, repo, sha, candidate.head_branch, 'desktop-install-check.yml', 'workflow_dispatch', label,
    `Desktop install check · ${candidate.id}`);
  const { id: baseline, assets } = JSON.parse(api('releases/latest'));
  if (!Number.isSafeInteger(baseline) || baseline < 1) throw new Error('Invalid latest stable release ID');
  // A rebuilt candidate keeps its run ID. Both platforms must have tested the new build.
  // An Intel rehearsal can supplement, but cannot replace, the arm64 check.
  const checks = upgrades.filter(job => job.name.startsWith('Verify '));
  const key = installerKey(assets, Math.min(...checks.map(job => Date.parse(job.started_at))));
  if (checks.some(job => !job.steps.some(step => step.name === driverStep && step.conclusion === 'success'))) {
    throw new Error(driverError);
  }
  if (!checks.some(job => job.name.startsWith('Verify windows-')) ||
      !checks.some(job => job.name.startsWith('Verify macos-') && !job.name.includes('-intel ')) ||
      !checks.every(job => job.name.endsWith(` from release ${baseline} ${key}`) && job.conclusion === 'success' &&
        Date.parse(job.started_at) >= Date.parse(candidate.updated_at ?? '') &&
        job.steps.some(step => step.name === 'Check installation or real upgrade' && step.conclusion === 'success'))) {
    throw new Error(`${label} must pass on Windows and macOS from release ${baseline} after the latest build at ${sha}. Rerun Desktop install check.`);
  }
  return baseline;
}

const evidenceHash = (record: string) => createHash('sha256').update(record).digest('hex');

// latest.json is committed before aliases. A retry is still a promotion
// until the same release has also become GitHub Latest.
export function pendingPromotion(manifest: Manifest, releaseId: number, repo: string, api = releaseApi(repo)) {
  if (!installerOnlyRelease(manifest)) return false;
  const latest: Release = JSON.parse(api('releases/latest'));
  if (latest.id === releaseId) return false;
  // An interrupted rollback already revoked the newer release in latest.json.
  // Its retry restores aliases and cannot rehearse an upgrade to a lower version.
  const previous = versionOf(latest.tag_name);
  return !(manifest.revokedVersions?.includes(previous) && compareVersions(previous, manifest.version) > 0);
}

export function checkPromotion(manifest: Manifest, releaseId: number, repo: string, api = releaseApi(repo), promoting = true) {
  if (!installerOnlyRelease(manifest)) return;
  // A staged rollout or a long upload can outlive a change on GitHub.
  const release: Release = JSON.parse(api(`releases/${releaseId}`));
  if (release.id !== releaseId) throw new Error('Published GitHub release ID mismatch');
  const [record, id, attempt, baseline, sha, , draftId] = checkPublishedAssets(manifest, release)!;
  // Release notes and assets are editable. Only trust a matching record from
  // the tag release workflow, which can still be running its reusable sync job.
  const draft: Run = JSON.parse(api(`actions/runs/${draftId}`));
  const proof = 'upgrade-' + evidenceHash(marker + record) + '-';
  const { artifacts }: { artifacts: { name: string; expired: boolean }[] } =
    JSON.parse(api(`actions/runs/${draftId}/artifacts?per_page=100`));
  if (String(draft.id) !== draftId || draft.head_repository.full_name !== repo || draft.head_branch !== manifest.tag || draft.head_sha !== sha ||
      !['push', 'workflow_dispatch'].includes(draft.event) || draft.path !== '.github/workflows/desktop-release.yml' ||
      !artifacts.some(file => !file.expired && file.name.startsWith(proof))) {
    throw new Error('Missing, expired or mismatched upgrade evidence from the tag release workflow');
  }
  const run: Run = JSON.parse(api(`actions/runs/${id}`));
  if (candidateCommit(run, repo, id) !== sha || run.head_branch !== manifest.tag || String(run.run_attempt) !== attempt ||
      tagCommit(manifest.tag, api) !== sha) {
    throw new Error('Upgrade evidence does not match the candidate build, tag or checksums');
  }
  if (!promoting) return;
  // A new successful rehearsal against the new Latest can unblock an existing draft.
  console.log(`Rechecking candidate ${id} from draft baseline ${baseline} against GitHub Latest`);
  checkReleaseEvidence(run, 'promotion', api);
}

if (import.meta.main) {
  const env = process.env;
  rollout(env.STAGING_PERCENTAGE, env.MAC_PERCENTAGE, env.WINDOWS_PERCENTAGE);
  const repo = resolveGitHubRepository(env);
  const id = env.CANDIDATE_RUN_ID!;
  const tag = env.RELEASE_TAG!;
  const { prerelease } = releaseTarget(tag);
  const dryRun = env.DRY_RUN === 'true';
  if (env.GITHUB_REF !== 'refs/tags/' + tag || env.PRERELEASE !== String(prerelease)) {
    throw new Error('Release tag, channel or protection mismatch');
  }
  if (!/^[1-9]\d*$/.test(id)) throw new Error('Invalid candidate run ID');
  const api = releaseApi(repo);
  const run: Run = JSON.parse(api(`actions/runs/${id}`));
  const sha = candidateCommit(run, repo, id);
  if (sha !== env.GITHUB_SHA) throw new Error('Candidate commit does not match release tag');
  const { jobs } = JSON.parse(api(`actions/runs/${id}/jobs?per_page=100`));
  checkPublication(run, jobs, env.GITHUB_REF, dryRun, prerelease);
  requireTagRules(tag, repo, api);
  const baseline = dryRun ? undefined : checkReleaseEvidence(run, prerelease ? 'prerelease' : 'stable', api);
  if (tagCommit(tag, api) !== sha) throw new Error('Release tag moved');

  const temp = env.RUNNER_TEMP!;
  const source = join(temp, 'candidates');
  const output = join(temp, 'assets');
  const curated = releaseNotes({
    notesPath: prerelease ? undefined : `docs/release-notes/${tag}.md`, publish: true,
    prerelease, tag, sha,
  }, {
    // Read only a blob from the checked-out revision, never a runner file or a symlink target.
    readBlob: path => execFileSync('git', ['cat-file', 'blob', `HEAD:${path}`], { encoding: 'utf8' }),
    api: githubApi(repo),
    warn: message => console.log(`::warning::${message}`),
  });
  const notes = publishedNotes(tag, sha, githubApi(repo), curated);
  if (notes.includes(marker)) throw new Error('Reserved upgrade evidence marker in notes');
  writeFileSync(join(temp, 'notes.md'), notes);
  execFileSync('gh', ['run', 'download', id, '--repo', repo, '--dir', source], { stdio: 'inherit' });
  await assemble(source, output, {
    tag, prerelease, dryRun,
    resolverSources() {
      const archive = join(temp, 'resolver-sources.tar');
      execFileSync('python3', ['scripts/release/resolver-sources.py', archive], {
        stdio: 'inherit', env: { PATH: env.PATH },
      });
      return archive;
    },
  });
  const checksums = readFileSync(join(output, sums), 'utf8');
  if (baseline) {
    if (!run.run_attempt || !Number.isSafeInteger(run.run_attempt) || run.run_attempt < 1) throw new Error('Invalid candidate attempt');
    const digest = await sha256(join(output, sums));
    if (!/^[1-9]\d*$/.test(env.GITHUB_RUN_ID ?? '')) throw new Error('Invalid draft run ID');
    const record = `${marker}candidate=${id} attempt=${run.run_attempt} baseline=${baseline} sha=${sha} sums=${digest} draft=${env.GITHUB_RUN_ID} -->`;
    appendFileSync(join(temp, 'notes.md'), `\n\n${record}\n`);
    if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `evidence=${evidenceHash(record)}\n`);
  }
  const summary = [`### ${tag} from candidate ${id} at ${sha}`, '', '```', checksums.trim(), '```', '',
    'Keep all GitHub assets until R2 sync and public verification succeed.', ''].join('\n');
  console.log(summary);
  if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, summary);
  if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `sha=${sha}\n`);
}
