import { execFileSync } from 'node:child_process';

export type Run = {
  id: number; run_attempt?: number; path: string; event: string; status: string; conclusion: string;
  head_branch?: string; display_title?: string; updated_at?: string; head_sha: string; head_repository: { full_name: string };
};

export type Job = { conclusion: string; steps: { name: string; conclusion: string }[] };

export type Api = (path: string) => string;

export function releaseApi(repo: string): Api {
  return path => execFileSync('gh', ['api', `repos/${repo}/${path}`], { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 });
}

export function checkSignedPackages(jobs: Job[], dryRun: boolean) {
  // A successful candidate alone can be unsigned or skip notarization.
  const count = (...names: string[]) => jobs.filter(job => job.conclusion === 'success' &&
    names.every(name => job.steps.some(step => step.name === name && step.conclusion === 'success'))).length;
  const mac = 'Sign and notarize macOS app and DMG';
  const windows = 'Verify NSIS installer and every installed Windows executable and DLL';
  if (count(mac) !== 2 || count(windows) !== 1) {
    throw new Error('CI publication requires both notarized Macs and verified Windows signing');
  }
  if (!dryRun && (count(mac, 'Smoke test the packaged macOS UI') !== 2 ||
      count(windows, 'Smoke test the installed Windows UI') !== 1)) {
    throw new Error('Publication requires successful UI smoke tests on both notarized Macs and signed Windows');
  }
}

export function requireJobs(
  api: Api, repo: string, sha: string, ref: string | undefined,
  workflow: string, event: 'push' | 'workflow_dispatch', label: string, title?: string,
) {
  const query = `event=${event}&head_sha=${sha}&per_page=100` + (event === 'push' ? '&branch=main' : '');
  let latest: Run | undefined;
  for (let page = 1; ; page++) {
    const result: { workflow_runs: Run[]; total_count: number } =
      JSON.parse(api(`actions/workflows/${workflow}/runs?${query}&page=${page}`));
    // Select before checking success so an older green run cannot mask a failed rerun.
    latest = result.workflow_runs.find(run => !title || run.display_title === title);
    if (latest || result.workflow_runs.length < 100 || page * 100 >= result.total_count) break;
  }
  if (latest?.status !== 'completed' || latest.conclusion !== 'success' || latest.head_sha !== sha ||
      latest.head_branch !== ref || latest.head_repository?.full_name !== repo ||
      latest.path !== `.github/workflows/${workflow}` || latest.event !== event) {
    throw new Error(`${label} must pass on ${ref} for candidate commit ${sha}`);
  }
  const jobs: (Job & { name: string; started_at: string })[] =
    JSON.parse(api(`actions/runs/${latest.id}/jobs?per_page=100`)).jobs;
  console.log(`Checking ${label} in run ${latest.id} at ${latest.head_sha} for candidate commit ${sha}`);
  return jobs;
}

export function requireMainCI(repo: string, sha: string, api: Api) {
  const ci = requireJobs(api, repo, sha, 'main', 'ci.yml', 'push', 'OpenTV checks');
  if (!ci.some(job => job.name === 'OpenTV checks' && job.conclusion === 'success')) {
    throw new Error(`OpenTV checks must pass on ${sha}`);
  }
}
