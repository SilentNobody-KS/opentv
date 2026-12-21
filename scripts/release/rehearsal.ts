import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { BRAND, resolveGitHubRepository } from '../../shared/brand.ts';
import { buildStartCard } from './build-start.ts';
import { driverStep } from './check-upgrade-driver.ts';
import { checkSignedPackages, releaseApi, requireMainCI, type Api, type Job } from './evidence.ts';
import { installerKey } from './installer-key.ts';
import { releaseTarget } from './tag.ts';

function onMain(sha: string) {
  if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error('Provide a full 40-character commit SHA');
  execFileSync('git', ['merge-base', '--is-ancestor', sha, 'refs/remotes/origin/main']);
}

export function validateRehearsal(env: NodeJS.ProcessEnv, api = releaseApi(resolveGitHubRepository(env))) {
  if (env.GITHUB_REPOSITORY_ID !== BRAND.repositoryId || env.GITHUB_REF !== 'refs/heads/main' ||
      env.GITHUB_EVENT_NAME !== 'workflow_dispatch') throw new Error('Dispatch the desktop rehearsal on main');
  const sha = env.TARGET_SHA ?? '';
  const tag = 'v' + (env.TARGET_VERSION ?? '');
  if (releaseTarget(tag).prerelease) throw new Error('Expected a stable X.Y.Z version');
  onMain(sha);
  requireMainCI(resolveGitHubRepository(env), sha, api);
  // Confirm imports from the target commit, which can predate this workflow.
  for (const path of ['scripts/release/rehearsal.ts', 'scripts/release/evidence.ts', 'scripts/release/assemble.ts']) {
    const entry = execFileSync('git', ['ls-tree', sha, '--', path], { encoding: 'utf8' });
    if (!/^100(?:644|755) blob /.test(entry)) {
      throw new Error(`Target commit ${sha} is missing ${path}. Select a main commit with desktop rehearsal support.`);
    }
  }
  // Read the target blob without executing any code from the requested checkout.
  buildStartCard(tag, execFileSync('git', ['cat-file', 'blob', sha + ':docs/release-notes/' + tag + '.md'], { encoding: 'utf8' }));
  appendFileSync(env.GITHUB_OUTPUT!, `sha=${sha}\ntag=${tag}\n`);
}

type NamedJob = Job & { name: string; started_at: string };

export function checkRehearsalJobs(id: string, api: Api) {
  const { jobs }: { jobs: NamedJob[] } = JSON.parse(api(`actions/runs/${id}/jobs?per_page=100`));
  checkSignedPackages(jobs, false);
  const { id: baseline, assets } = JSON.parse(api('releases/latest'));
  if (!Number.isSafeInteger(baseline) || baseline < 1) throw new Error('Invalid latest stable release ID');
  for (const os of ['windows-2025', 'macos-15', 'macos-15-intel']) {
    const job = jobs.find(job => job.name.includes(`Verify ${os} from release ${baseline} `));
    if (job?.conclusion !== 'success' || !job.name.endsWith(installerKey(assets, Date.parse(job.started_at))) ||
        ![driverStep, 'Check installation or real upgrade'].every(name =>
          job.steps.some(step => step.name === name && step.conclusion === 'success'))) {
      throw new Error(`Missing successful ${os} upgrade from GitHub Latest`);
    }
  }
}
