import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Hono } from 'hono';
import type { AssetRef, CanvasDocument } from '../shared/types.ts';
import { buildFilmCanvasFromData } from '../server/film/build.ts';
import { buildFilmCanvas } from '../server/film/plan.ts';
import { applyH3Style, buildStoryboardPlan, storyboardSlug } from '../server/film/storyboard.ts';
import { registerStoryboardFilmRoutes } from '../server/film/storyboard-http.ts';
import { ProjectStore } from '../server/projects/store.ts';

const PNG_1X1 = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
const STYLE = 'Cinematic test style sentence.';

function h3Prompt(subjects: string[], shotsCount = 1): string {
  const subjLines = subjects.map((s, i) => `<Subject ${i + 1}> is ${s} in <Picture ${i + 1}>`).join('\n');
  const shots = Array.from({ length: shotsCount }, (_, i) => `[Shot ${i + 1}] At 00:00.0${i}0, the scene moves forward with light and shadow.`).join('\n');
  return [
    'subject_definitions:',
    subjLines,
    '',
    'summary:',
    '[reference generation] A short scene using the referenced subjects.',
    '',
    'retention_analysis:',
    'All subjects keep their appearance consistent throughout.',
    '',
    'detailed_description:',
    '',
    shots,
    '',
    'overall_soundscape:',
    'Ambient wind and distant footsteps.',
    '',
    'non_diegetic_music:',
    'Low orchestral strings.',
  ].join('\n');
}

function syntheticBundle() {
  const storyboard = {
    source: 'Test Drama',
    aspectRatio: '16:9',
    episodes: [{
      ep: 1,
      segments: [
        {
          id: 'E01-01', sceneIndex: 1,
          cuts: [
            { seconds: 4, characters: ['C01', 'C02'], props: ['P01'], size: 'wide' },
            { seconds: 4, characters: ['C02'], props: [], size: 'close' },
          ],
          h3Prompt: h3Prompt(['the stone hall', 'the young woman', 'the black knight', 'the long sword'], 2),
        },
        {
          id: 'E01-02', sceneIndex: 2,
          cuts: [{ seconds: 5, characters: ['C02', 'C01'], props: ['P01'], size: 'medium' }],
          h3Prompt: h3Prompt(['the stone hall', 'the black knight', 'the young woman', 'the long sword'], 1),
        },
      ],
    }],
  };
  const script = {
    episodes: [{ ep: 1, scenes: [{ sceneId: 'S02' }, { sceneId: 'S05' }] }],
  };
  const outline = { characters: [{ id: 'C01', name: 'Ling' }, { id: 'C02', name: 'Mecha' }] };
  const art = { scenes: [{ id: 'S02', name: 'Stone Hall' }, { id: 'S05', name: 'Courtyard' }], props: [{ id: 'P01', name: 'Long Sword' }] };
  return { storyboard, script, outline, art };
}

/** Mirrors executor.ts incoming ref_image ordering: y (within 20px) then x then edge id. */
function wiredAssetOrder(canvas: CanvasDocument, shotId: string): string[] {
  const nodes = new Map(canvas.nodes.map(n => [n.id, n]));
  const incoming = canvas.edges.filter(e => e.target === shotId && e.targetHandle === 'ref_image');
  const sorted = [...incoming].sort((a, b) => {
    const sa = nodes.get(a.source)!;
    const sb = nodes.get(b.source)!;
    const dy = sa.position.y - sb.position.y;
    if (Math.abs(dy) > 20) return dy;
    const dx = sa.position.x - sb.position.x;
    if (dx !== 0) return dx;
    return a.id.localeCompare(b.id);
  });
  return sorted.map(e => String(nodes.get(e.source)!.data.outputAssets?.[0]?.relativePath ?? ''));
}

test('storyboard converter builds per-shot ref nodes preserving per-segment <Picture N> order', () => {
  const bundle = syntheticBundle();
  const plan = buildStoryboardPlan(bundle, { style: STYLE, channel: 'v3' });
  assert.equal(plan.segments.length, 2);
  assert.equal(plan.totalDurationSec, 13);
  assert.equal(plan.preset.perShotRefNodes, true);
  assert.deepEqual(plan.preset.shots[0].refKeys, ['S02', 'C01', 'C02', 'P01']);
  // Second segment lists C02 before C01 — its <Picture 1> must still be C02.
  assert.deepEqual(plan.preset.shots[1].refKeys, ['S05', 'C02', 'C01', 'P01']);
  assert.ok(plan.preset.shots[0].prompt.includes(`detailed_description:\n\n${STYLE}\n\n[Shot 1]`));
  assert.ok(plan.preset.refs.every(r => r.prompt === ''));
  assert.equal(plan.preset.shots[0].provider, 'comfyui');
  assert.equal(plan.channels.comfyui?.model, 'local/minimax-h3-v3');

  const assets: Record<string, AssetRef> = {};
  for (const key of plan.preset.refs.map(r => r.key)) {
    assets[key] = { relativePath: `assets/images/${key}.png` } as unknown as AssetRef;
  }
  const built = buildFilmCanvas({ preset: plan.preset, assets });
  assert.equal(built.nodes.filter(n => n.type === 'video').length, 2);
  assert.deepEqual(wiredAssetOrder(built as unknown as CanvasDocument, plan.preset.shots[0].id), ['S02.png', 'C01.png', 'C02.png', 'P01.png'].map(k => `assets/images/${k}`));
  assert.deepEqual(wiredAssetOrder(built as unknown as CanvasDocument, plan.preset.shots[1].id), ['S05.png', 'C02.png', 'C01.png', 'P01.png'].map(k => `assets/images/${k}`));
  assert.ok(built.nodes.every(n => n.data.mode !== 'text-to-video' || n.type !== 'video'));
});

test('official channel override and inline i2va / bad Picture mapping validation', () => {
  const bundle = syntheticBundle();
  const official = buildStoryboardPlan(bundle, { channel: 'official', style: STYLE });
  assert.equal(official.channels.comfyui?.model, 'local/minimax-h3-ref2v-official');
  assert.equal(official.preset.shots[0].provider, 'comfyui');

  const badFormat = structuredClone(bundle);
  (badFormat.storyboard.episodes[0].segments[0] as { h3Prompt: string }).h3Prompt = 'How the reference pictures align in time: 0.0s -> f1.png';
  assert.throws(() => buildStoryboardPlan(badFormat, { style: STYLE }), /Ref2VA/);

  const badOrder = structuredClone(bundle);
  badOrder.storyboard.episodes[0].segments[0].h3Prompt = badOrder.storyboard.episodes[0].segments[0].h3Prompt.replace('<Subject 1> is the stone hall in <Picture 1>', '<Subject 1> is the stone hall in <Picture 2>');
  assert.throws(() => buildStoryboardPlan(badOrder, { style: STYLE }), /Subject 1/);

  const tooLong = structuredClone(bundle);
  tooLong.storyboard.episodes[0].segments[0].cuts = [{ seconds: 20, characters: ['C01'], props: [] }] as never;
  assert.throws(() => buildStoryboardPlan(tooLong, { style: STYLE }), /outside \(0, 15s\]/);
  assert.equal(storyboardSlug(' 沈知微 / A·B '), '沈知微-A-B');
});

test('text-to-video fallback clears dangling <Picture N> tags instead of misaligning partial refs', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'opentv-sb-fb-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new ProjectStore(root);
  const { project } = await store.createProject({ name: 'fallback-test' });
  const bundle = syntheticBundle();
  const plan = buildStoryboardPlan(bundle, { style: STYLE });
  await assert.rejects(() => buildFilmCanvasFromData(store, { projectId: project.id, preset: plan.preset, assets: {} }), /reference images/i);

  const result = await buildFilmCanvasFromData(store, { projectId: project.id, preset: plan.preset, assets: {}, allowMissingRefs: true });
  assert.equal(result.fallbackSegments.length, 2);
  const videos = result.canvas.nodes.filter(n => n.type === 'video');
  assert.ok(videos.every(n => n.data.mode === 'text-to-video'));
  assert.ok(videos.every(n => !(n.data.prompt ?? '').includes('<Picture ')));
  assert.ok(videos[0].data.prompt?.includes('<Subject 2>'));
});

test('HTTP preview & build routes auto-import imagesDir sheets, character-refs fronts and discover sibling JSON', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'opentv-sb-http-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new ProjectStore(root);
  const { project } = await store.createProject({ name: 'storyboard-http' });

  // Sibling directory layout: storyboard.json named 渡口-style *-storyboard.json plus *-script.json etc.
  const bundle = syntheticBundle();
  const jsonDir = path.join(root, 'bundle-json');
  await mkdir(jsonDir, { recursive: true });
  await writeFile(path.join(jsonDir, 'demo-storyboard.json'), JSON.stringify(bundle.storyboard));
  await writeFile(path.join(jsonDir, 'demo-script.json'), JSON.stringify(bundle.script));
  await writeFile(path.join(jsonDir, 'demo-outline.json'), JSON.stringify(bundle.outline));
  await writeFile(path.join(jsonDir, 'demo-art.json'), JSON.stringify(bundle.art));

  // imagesDir has sheet PNGs for Stone Hall, Ling, Long Sword and a character-refs folder for Mecha (v2 newer).
  const imagesDir = path.join(root, 'images');
  await mkdir(path.join(imagesDir, 'Mecha'), { recursive: true });
  await writeFile(path.join(imagesDir, `${storyboardSlug('Stone Hall')}-sheet.png`), PNG_1X1);
  await writeFile(path.join(imagesDir, `${storyboardSlug('Courtyard')}-sheet.png`), PNG_1X1);
  await writeFile(path.join(imagesDir, `${storyboardSlug('Ling')}-sheet.png`), PNG_1X1);
  await writeFile(path.join(imagesDir, `${storyboardSlug('Long Sword')}-sheet.png`), PNG_1X1);
  await writeFile(path.join(imagesDir, 'Mecha', 'front-full.v1.png'), PNG_1X1);
  await writeFile(path.join(imagesDir, 'Mecha', 'front-full.v2.png'), PNG_1X1);

  let startedRun: { projectId: string; canvasId: string; retries: number } | null = null;
  const events: string[] = [];
  const app = new Hono();
  registerStoryboardFilmRoutes(app, {
    store,
    startRun: async (projectId, canvasId, retries) => { startedRun = { projectId, canvasId, retries }; return { id: 'run-1', shots: [{}] }; },
    onCanvasCreated: (projectId, canvas) => { events.push(`${projectId}:${canvas.id}`); },
  });

  const storyboardPath = path.join(jsonDir, 'demo-storyboard.json');
  const previewRes = await app.request(`http://local/projects/${project.id}/films/storyboard-preview`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ storyboardPath, imagesDir, style: STYLE }),
  });
  assert.equal(previewRes.status, 200);
  const preview = await previewRes.json() as { missingCount: number; segmentCount: number; subjects: Array<{ key: string; suggestedLocalImage: string | null; resolvedAssetPath: string | null }> };
  assert.equal(preview.segmentCount, 2);
  assert.equal(preview.missingCount, 0);
  const mecha = preview.subjects.find(s => s.key === 'C02')!;
  assert.ok(mecha.suggestedLocalImage?.endsWith('front-full.v2.png'));
  // Preview must not import files into the project.
  assert.equal((await store.listAssets(project.id)).filter(a => a.kind === 'image').length, 0);

  const buildRes = await app.request(`http://local/projects/${project.id}/films/from-storyboard`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ storyboardPath, imagesDir, style: STYLE, start: true, allowMissingRefs: false }),
  });
  const buildBody = await buildRes.text();
  assert.equal(buildRes.status, 201, buildBody);
  const built = JSON.parse(buildBody) as { canvas: CanvasDocument; importedAssets: unknown[]; shotCount: number };
  assert.equal(built.shotCount, 2);
  assert.ok(built.importedAssets.length >= 3);
  assert.deepEqual(startedRun, { projectId: project.id, canvasId: built.canvas.id, retries: 1 });
  assert.deepEqual(events, [`${project.id}:${built.canvas.id}`]);
  const videoNodes = built.canvas.nodes.filter(n => n.type === 'video');
  assert.ok(videoNodes.every(n => n.data.mode === 'reference-to-video'));
  assert.equal(wiredAssetOrder(built.canvas, videoNodes[0].id).length, 4);

  // Template now exposes all 9 reference image slots.
  const templateRaw = await readFile(path.join(process.cwd(), 'workflows', 'h3-comfyui-r2v.json'), 'utf8');
  for (let i = 1; i <= 9; i += 1) assert.ok(templateRaw.includes(`{{REF_IMAGE_${i}}}`), `missing REF_IMAGE_${i}`);
  for (let i = 0; i < 9; i += 1) assert.ok(templateRaw.includes(`"ref_image_${i}"`), `missing ref_image_${i}`);
  assert.ok(applyH3Style('detailed_description:\n\n[Shot 1] x', STYLE).includes(`${STYLE}\n\n[Shot 1]`));
});
