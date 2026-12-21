import { execFileSync } from 'node:child_process';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { channelObjects, compatPayloadPairs, isLatestRelease, partial, rollout, setFloor } from './channel.ts';
import { checkInstalledClients } from './compatibility.ts';
import { buildCard, send } from './feishu-release-card.ts';
import { recordSyncAction, syncActionTime, withReleaseFacts } from './feishu-release-facts.ts';
import { liveRollout, loadStartRollout, stableStartPercentage, startRollout } from './default-rollout.ts';
import { completeRelease, moveLatest, promotionTarget, repo, rollbackTag, updateNotes, type Release } from './github.ts';
import { releaseTarget } from './tag.ts';
import { inspectRelease, versionOf, type Manifest } from './manifest.ts';
import { checkPromotion, pendingPromotion } from './prepare-draft.ts';
import { checkPublishedAssets, installerOnlyRelease } from './published-assets.ts';
import { updatePointers } from './pointers.ts';
import { downloadPublic, latestKey, publish, r2Store } from './r2.ts';

const env = process.env;
const dir = join(env.RUNNER_TEMP!, 'opentv-release');
const files = join(dir, 'files');
const latest = join(dir, 'latest.json');
const snapshot = join(dir, 'github.json');
const card = join(dir, 'card.json');
const dryRun = env.DRY_RUN !== 'false';
const requested = rollout(env.STAGING_PERCENTAGE, env.MAC_PERCENTAGE, env.WINDOWS_PERCENTAGE);
// Steps after prepare reuse its start rollout, including any active staged rollout.
let percentage = requested ?? loadStartRollout(dir);
let staged = partial(percentage);
if (env.MIN_VERSION && staged) throw new Error('Set min_version only at full rollout');


function listReleases() {
  const releases = execFileSync('gh', [
    'api', '--paginate', `repos/${repo}/releases?per_page=100`, '--jq', '.[] | {tag_name, prerelease, draft}',
  ], { encoding: 'utf8' });
  return releases.trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
}

function promoted(release: Release) {
  if (!staged && !release.prerelease) moveLatest(release);
  appendFileSync(env.GITHUB_OUTPUT!, 'synced=true\npointers_updated=true\nfull=' + !staged + '\n');
}

async function servedRollout(manifest: Manifest) {
  const root = new URL(`/opentv/desktop/${manifest.channel}/`, env.PUBLIC_ORIGIN || 'https://releases.open-design.ai');
  const read = async (name: string) => {
    const path = join(dir, 'live-' + name);
    return await downloadPublic(new URL(name, root), path, true) === false ? undefined : readFileSync(path, 'utf8');
  };
  return liveRollout(manifest.version, { mac: await read('latest-mac.yml'), windows: await read('latest.yml') });
}

function summary(message: string) {
  console.log(message);
  if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, message + '\n\n');
}

function json(value: unknown) {
  return JSON.stringify(value, null, 2) + '\n';
}

function showVersionedCopies(manifest: Manifest) {
  for (const { sourceKey, compatKey, size } of compatPayloadPairs(manifest)) {
    summary(`- Copy ${sourceKey} → ${compatKey} (immutable, ${size} bytes) and verify public HEAD`);
  }
}

function showPlan(manifest: Manifest, { copies, feeds }: ReturnType<typeof channelObjects>, feedsOnly: boolean) {
  if (process.argv[2] === 'prepare') showVersionedCopies(manifest);
  if (!feedsOnly) {
    summary(`### After public HEAD checks\n\n- ${latestKey(manifest)}\n` +
      copies.map(c => `- Copy ${c.source} → ${c.key} (${c.headers.cacheControl}, ${c.headers.contentDisposition})`).join('\n'));
  }
  for (const feed of feeds) {
    summary(`#### ${feed.key} (${feed.headers.cacheControl})\n\n~~~yaml\n${feed.body}\n~~~`);
  }
}

function releaseCard(mirrorBase?: string) {
  const manifest: Manifest = JSON.parse(readFileSync(latest, 'utf8'));
  const release: Release = JSON.parse(readFileSync(snapshot, 'utf8'));
  const rollbackFrom = env.ROLLBACK_TO ? readFileSync(join(dir, 'rollback-from'), 'utf8') : undefined;
  const card = buildCard(manifest, env.SYNCED === 'true', release.body, rollbackFrom, mirrorBase, env);
  // Report only what this run did: dry runs preview the planned pointers, real
  // runs need confirmed pointer changes. Backfills of older releases keep them.
  const pointersChanged = dryRun ? env.LATEST_RELEASE !== 'false' : env.POINTERS_UPDATED === 'true';
  return withReleaseFacts(card, {
    rollout: percentage, actor: env.RELEASE_ACTOR, at: syncActionTime(dir), rollback: Boolean(rollbackFrom), pointersChanged,
  });
}

switch (process.argv[2]) {
  case 'pointers': {
    const feedsOnly = env.FEEDS_ONLY === 'true';
    if (!dryRun && (!env.BUCKET || !env.ENDPOINT || !env.AWS_ACCESS_KEY_ID || !env.AWS_SECRET_ACCESS_KEY)) {
      throw new Error('Missing R2 configuration for pointer change');
    }
    let target: Release | undefined;
    const { manifest, objects, previous } = await updatePointers(dir, {
      channel: env.POINTER_CHANNEL!, tag: env.RELEASE_TAG, rollbackTo: env.ROLLBACK_TO,
      origin: env.PUBLIC_ORIGIN || undefined, feedsOnly, percentage,
      fromVersion: env.FROM_VERSION, minVersion: env.MIN_VERSION,
      rollbackTag: dryRun ? undefined : version => rollbackTag(version, listReleases()),
      preflight(candidate, promoting, sameVersion) {
        if (dryRun) return;
        target = promotionTarget(candidate.tag, candidate.channel, staged);
        // A same-version withdrawal can also finish an interrupted publication.
        if (promoting || (sameVersion && pendingPromotion(candidate, target.id, repo))) {
          checkPromotion(candidate, target.id, repo);
        } else {
          checkPublishedAssets(candidate, target);
        }
      },
    }, dryRun ? undefined : r2Store(env.BUCKET!, env.ENDPOINT!));
    summary(`### ${dryRun ? 'Preview' : 'Updated'} ${manifest.channel} ${feedsOnly ? 'feeds' : 'rollback'} · ${previous} → ${manifest.version}`);
    if (target) {
      recordSyncAction(dir);
      writeFileSync(snapshot, json(target));
      if (!feedsOnly) writeFileSync(join(dir, 'rollback-from'), previous);
      promoted(target);
    }
    showPlan(manifest, objects, staged);
    if (!feedsOnly) summary('Rollback prevents further upgrades. Already updated clients need a higher fixed version.');
    if (dryRun) summary('Dry run — R2 writes and Feishu delivery skipped.');
    break;
  }
  case 'prepare': {
    const tag = env.RELEASE_TAG!;
    versionOf(tag);
    const release: Release = JSON.parse(execFileSync('gh', ['api', `repos/${repo}/releases/tags/${tag}`], { encoding: 'utf8' }));
    if (release.tag_name !== tag) throw new Error('Release tag mismatch');
    if (env.GITHUB_REF_TYPE === 'tag' && !dryRun && releaseTarget(tag).prerelease !== release.prerelease) {
      throw new Error('Published channel does not match the release tag');
    }
    inspectRelease(release, env.PUBLIC_ORIGIN || undefined);
    execFileSync('gh', ['release', 'download', tag, '--repo', repo, '--dir', files], { stdio: 'inherit' });
    const manifest = await completeRelease(release, files, env.PUBLIC_ORIGIN || undefined);
    setFloor(manifest, env.MIN_VERSION);
    writeFileSync(snapshot, json(release));
    writeFileSync(latest, json(manifest));
    summary(`### Verified ${tag} · R2 plan\n\n${manifest.files.map(f => `- ${f.url} (${f.size} bytes)`).join('\n')}`);
    const recovered = manifest.files.filter(f => !release.assets.some(a => a.name === f.name));
    if (recovered.length) summary('Recovered from R2: ' + recovered.map(f => f.name).join(', '));
    const latestRelease = isLatestRelease(manifest, listReleases());
    if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `latest_release=${latestRelease}\n`);
    // Without a percentage, the newest stable release keeps what the public feeds already serve.
    const live = requested === undefined && manifest.channel === 'stable' && latestRelease ? await servedRollout(manifest) : undefined;
    percentage = startRollout({ requested, channel: manifest.channel, latestRelease, minVersion: env.MIN_VERSION, dir, live });
    const defaulted = percentage !== requested;
    staged = partial(percentage);
    if (defaulted) {
      summary(live == null
        ? `Planned stable rollout: ${stableStartPercentage}%. Upload will verify the rollout against R2.`
        : `Keeping the live rollout of ${tag} (${JSON.stringify(percentage ?? 100)}). Pass a percentage to change it.`);
    }
    if (latestRelease) {
      const { copies, feeds } = channelObjects(manifest, files, percentage);
      if (manifest.channel === 'stable' && manifest.version !== '0.1.0') checkInstalledClients(manifest, files);
      if (staged) {
        try {
          promotionTarget(tag, manifest.channel, true);
        } catch (error) {
          if (!defaulted) throw error;
          throw new Error(`Cannot stage ${tag} without an explicit percentage. If GitHub already serves it as Latest ` +
            '(for example "Set as the latest release" was left checked), mark the previous stable release as Latest with ' +
            '`gh release edit <previous-tag> --latest` and re-run release-sync.yml to resume the live rollout, ' +
            'or re-run with staging_percentage=100 for a full rollout.', { cause: error });
        }
      }
      showPlan(manifest, { copies, feeds }, staged);
    } else {
      showVersionedCopies(manifest);
      summary('Skipping channel pointers because GitHub has a newer release.');
    }
    if (installerOnlyRelease(manifest)) summary('After R2 verification GitHub will retain the three installers.');
    if (dryRun) summary('Dry run — GitHub changes, R2 writes and Feishu delivery skipped.');
    break;
  }
  case 'upload': {
    if (dryRun) throw new Error('Upload disabled in dry run');
    const { BUCKET, ENDPOINT, AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY } = env;
    if (!BUCKET || !ENDPOINT || !AWS_ACCESS_KEY_ID || !AWS_SECRET_ACCESS_KEY) {
      if (env.REQUIRE_SYNC === 'true') {
        throw new Error('Missing R2 configuration for automatic sync. Fix it and retry release-sync.yml for this tag.');
      }
      summary('R2 skipped — missing CLOUDFLARE_R2_RELEASES_AK/SK credentials or CLOUDFLARE_R2_RELEASES_BUCKET/URL configuration. Using GitHub downloads.');
      break;
    }
    if (!['true', 'false'].includes(env.LATEST_RELEASE ?? '')) throw new Error('Missing latest release check');
    const manifest: Manifest = JSON.parse(readFileSync(latest, 'utf8'));
    const release: Release = JSON.parse(readFileSync(snapshot, 'utf8'));
    const { status, pointersUpdated } = await publish(manifest, dir, r2Store(BUCKET, ENDPOINT), env.LATEST_RELEASE === 'true',
      requested, env.MIN_VERSION, promoting => checkPromotion(manifest, release.id, repo, undefined, promoting),
      () => pendingPromotion(manifest, release.id, repo));
    recordSyncAction(dir);
    summary(`R2 synchronized. ${status}.`);
    if (!pointersUpdated) appendFileSync(env.GITHUB_OUTPUT!, 'synced=true\npointers_updated=false\nfull=false\n');
    else promoted(release);
    break;
  }
  case 'notes': {
    if (dryRun || env.SYNCED !== 'true' || env.VERIFIED !== 'success' || env.ROLLBACK_TO) {
      throw new Error('GitHub notes require a verified R2 sync');
    }
    const manifest: Manifest = JSON.parse(readFileSync(latest, 'utf8'));
    if (env.POINTERS_ONLY === 'true' && !installerOnlyRelease(manifest)) break;
    updateNotes(JSON.parse(readFileSync(snapshot, 'utf8')), manifest);
    summary('GitHub installer checksums are up to date.');
    break;
  }
  case 'card': {
    const payload = json(releaseCard());
    writeFileSync(card, payload);
    summary('### Feishu card\n\n```json\n' + payload + '```');
    break;
  }
  case 'notify': {
    // Staged starts are announced too. Backfills that keep the channel pointers stay silent.
    if (dryRun || env.POINTERS_UPDATED !== 'true' || env.NOTIFY_ENABLED !== 'true' || !env.WEBHOOK) {
      summary('Feishu delivery skipped — dry run, notifications disabled or webhook missing.');
      break;
    }
    // Keep private links out of the public preview artifact and job summary.
    await send(releaseCard(env.OPENTV_MIRROR_URL), env.WEBHOOK, env.SIGNING_SECRET);
    summary('Feishu card sent.');
    break;
  }
  default: throw new Error('Expected pointers, prepare, upload, notes, card or notify');
}
