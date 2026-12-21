import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { createServer } from '../server/index.ts';
import { toTrackingWorkId } from '../shared/tracking-config.ts';
import { UI_CLICK_REGISTRY, UI_VIEW_REGISTRY } from '../shared/tracking-registry.ts';
import type { ModelDescriptor } from '../shared/types.ts';
import { startMockCollector, waitForCondition } from './helpers/tracking-collector.ts';
import {
  buildSeedanceBannerNodeData,
  resolveSeedanceBannerModel,
  SEEDANCE_BANNER_MEDIA,
} from '../web/src/components/home/seedanceBannerHelper.ts';

function makeModel(overrides: Partial<ModelDescriptor>): ModelDescriptor {
  return {
    id: 'opendesign:test',
    name: 'test',
    displayName: 'Test Model',
    providerId: 'opendesign-account',
    providerKind: 'opendesign-account',
    modality: 'video',
    categories: ['video'],
    costTier: 'standard',
    supportedModes: ['text-to-video', 'image-to-video'],
    ...overrides,
  };
}

describe('seedanceBannerHelper', () => {
  it('exposes an HTTPS poster and mp4 video with no internal hosts', () => {
    assert.match(SEEDANCE_BANNER_MEDIA.posterUrl, /^https:\/\//);
    assert.match(SEEDANCE_BANNER_MEDIA.videoUrl, /^https:\/\/.*\.mp4$/);
    assert.doesNotMatch(
      SEEDANCE_BANNER_MEDIA.posterUrl + SEEDANCE_BANNER_MEDIA.videoUrl,
      /powerformer/i,
    );
  });

  it('prefers available Seedance 2.6 Flagship -> 2.6 Flash -> 2.5 and skips disabled models', () => {
    const sd25 = makeModel({ id: 'opendesign:doubao-seedance-2-5-260628', displayName: 'Seedance 2.5' });
    const sd25Flash = makeModel({ id: 'opendesign:doubao-seedance-2-5-flash-261115', displayName: 'Seedance 2.5 Flash' });
    const sd26Flash = makeModel({ id: 'opendesign:doubao-seedance-2-6-flash', displayName: 'Seedance 2.6 Flash' });
    const sd26 = makeModel({ id: 'opendesign:doubao-seedance-2-6', displayName: 'Seedance 2.6' });
    const sd26Unavailable = makeModel({
      id: 'opendesign:doubao-seedance-2-6-unavail',
      displayName: 'Seedance 2.6',
      available: false,
    });
    const happywan = makeModel({ id: 'opendesign:happywan', displayName: 'HappyWan' });
    const i2vOnly = makeModel({
      id: 'opendesign:doubao-seedance-2-6-i2v',
      displayName: 'Seedance 2.6 I2V',
      supportedModes: ['image-to-video'],
    });
    const imageModel = makeModel({
      id: 'opendesign:seedance-2-6-img',
      displayName: 'Seedance 2.6 Image',
      modality: 'image',
      supportedModes: ['text-to-image'],
    });

    assert.deepEqual(resolveSeedanceBannerModel([happywan, imageModel]), { model: undefined, tier: 'none' });
    assert.deepEqual(resolveSeedanceBannerModel([sd26Unavailable, happywan]), { model: undefined, tier: 'none' });
    assert.equal(resolveSeedanceBannerModel([happywan, sd25Flash, sd25]).model?.id, sd25.id);
    assert.equal(resolveSeedanceBannerModel([happywan, sd25Flash, sd25]).tier, 'fallback-seedance');
    assert.equal(resolveSeedanceBannerModel([sd26Unavailable, sd25]).model?.id, sd25.id);
    assert.equal(resolveSeedanceBannerModel([sd26Unavailable, sd25]).tier, 'fallback-seedance');
    assert.equal(resolveSeedanceBannerModel([sd25, sd26Flash, i2vOnly]).model?.id, sd26Flash.id);
    assert.equal(resolveSeedanceBannerModel([sd25, sd26Flash, i2vOnly]).tier, 'exact-2-6');
    assert.equal(resolveSeedanceBannerModel([sd25, sd26Flash, sd26]).model?.id, sd26.id);
    assert.equal(resolveSeedanceBannerModel([sd25, sd26Flash, sd26]).tier, 'exact-2-6');
  });

  it('builds text-to-video 16:9 node data with reconciled model or leaves default specs untouched', () => {
    const sd26 = makeModel({ id: 'opendesign:doubao-seedance-2-6', providerId: 'opendesign-account' });
    const matched = buildSeedanceBannerNodeData({
      label: 'Seedance 2.6 Video Node',
      prompt: 'A colossal sea serpent rises inside a storm wave vortex.',
      model: sd26,
    });
    assert.equal(matched.mode, 'text-to-video');
    assert.equal(matched.aspectRatio, '16:9');
    assert.equal(matched.model, sd26.id);
    assert.equal(matched.providerId, sd26.providerId);
    assert.equal(matched.prompt, 'A colossal sea serpent rises inside a storm wave vortex.');

    const generic = buildSeedanceBannerNodeData({
      label: 'Video Node',
      prompt: 'A colossal sea serpent rises inside a storm wave vortex.',
    });
    assert.equal(generic.mode, 'text-to-video');
    assert.equal(generic.aspectRatio, undefined);
    assert.equal(generic.resolution, undefined);
    assert.equal(generic.durationSec, undefined);
    assert.equal(generic.generateAudio, undefined);
  });

  it('registers Seedance banner view, launch, and preview toggle events and aligns campaign attribution', async () => {
    assert.deepEqual(UI_VIEW_REGISTRY.home_banner.seedance_banner, { tier: 'core' });
    assert.deepEqual(UI_CLICK_REGISTRY.home_banner.launch_seedance_banner, { tier: 'core', navTarget: 'canvas' });
    assert.deepEqual(UI_CLICK_REGISTRY.home_banner.toggle_seedance_preview, { tier: 'utility', navTarget: 'none' });

    const bannerSource = await readFile(
      path.resolve(import.meta.dirname, '../web/src/components/home/HomeSeedanceBanner.tsx'),
      'utf8',
    );
    assert.match(bannerSource, /SEEDANCE_CAMPAIGN_ID\s*=\s*'seedance_26_launch'/);
    assert.match(bannerSource, /option_value:\s*SEEDANCE_CAMPAIGN_ID/);
    assert.match(bannerSource, /source:\s*'seedance_banner'/);
    assert.match(bannerSource, /entry_id:\s*entryId/);
    assert.match(bannerSource, /trackUiClick\('home_banner',\s*'toggle_seedance_preview'/);
  });

  it('attributes Seedance banner project creation with validated source and entry_id without polluting blank or template metrics', async () => {
    const collector = await startMockCollector();
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'opentv-tracking-sd26-'));
    const projectsDir = path.join(tmpDir, 'projects');
    const configPath = path.join(tmpDir, 'config.json');
    await writeFile(configPath, JSON.stringify({ providers: [], settings: { telemetryEnabled: true } }), 'utf8');

    const handle = await createServer({
      host: '127.0.0.1',
      port: 0,
      projectsDir,
      configPath,
      enableWatcher: false,
      writeRuntimeState: false,
      tracking: {
        spmA: 9,
        endpoint: collector.url,
        environment: 'test',
        forceAllowInTests: true,
        flushIntervalMs: 50,
        batchSize: 1,
        initialTelemetryEnabled: true,
        configDir: tmpDir,
        configFilePath: configPath,
      },
    });

    try {
      const { url } = await handle.listen(0);
      const validEntryId = randomUUID();
      const postProject = async (payload: Record<string, unknown>) => {
        const res = await fetch(`${url}/api/projects`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        });
        assert.equal(res.status, 201);
        return (await res.json()) as { project: { id: string } & Record<string, unknown> };
      };

      const bannerProject = await postProject({
        name: 'Seedance 2.6 Banner Project',
        kind: 'short-drama',
        aspectRatio: '16:9',
        source: 'seedance_banner',
        entryId: validEntryId,
      });
      assert.equal('source' in bannerProject.project, false);
      assert.equal('entryId' in bannerProject.project, false);

      const badEntryProject = await postProject({
        name: 'Seedance 2.6 Bad Entry',
        kind: 'short-drama',
        aspectRatio: '16:9',
        source: 'seedance_banner',
        entryId: 'not-a-uuid',
      });

      const untrustedSourceProject = await postProject({
        name: 'Untrusted Source Project',
        kind: 'short-drama',
        aspectRatio: '16:9',
        source: 'arbitrary_untrusted_source',
        entryId: randomUUID(),
      });

      const promptPrecedenceProject = await postProject({
        name: 'Prompt Precedence Project',
        kind: 'short-drama',
        aspectRatio: '16:9',
        initialPrompt: 'A sci-fi trailer opener',
        source: 'seedance_banner',
        entryId: randomUUID(),
      });

      await handle.tracker.flush(3000);
      await waitForCondition(() => collector.events.filter((e) => e.event === 'work_created').length >= 4);

      const byWorkId = (projectId: string) =>
        collector.events.find(
          (e) => e.event === 'work_created' && e.properties?.work_id === toTrackingWorkId(projectId),
        );

      const bannerEvent = byWorkId(bannerProject.project.id);
      assert.equal(bannerEvent?.properties?.source, 'seedance_banner');
      assert.equal(bannerEvent?.properties?.entry_id, validEntryId);
      assert.equal(bannerEvent?.properties?.template_id, undefined);
      assert.equal(bannerEvent?.properties?.draft_id, undefined);

      const badEntryEvent = byWorkId(badEntryProject.project.id);
      assert.equal(badEntryEvent?.properties?.source, 'seedance_banner');
      assert.equal(badEntryEvent?.properties?.entry_id, undefined);

      const untrustedEvent = byWorkId(untrustedSourceProject.project.id);
      assert.equal(untrustedEvent?.properties?.source, 'blank');
      assert.equal(untrustedEvent?.properties?.entry_id, undefined);

      const promptEvent = byWorkId(promptPrecedenceProject.project.id);
      assert.equal(promptEvent?.properties?.source, 'home_prompt');
      assert.equal(promptEvent?.properties?.entry_id, undefined);
    } finally {
      await handle.close();
      await collector.close();
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});
