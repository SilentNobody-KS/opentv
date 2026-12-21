import { GenerationTrace } from '../generation-tracking.ts';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import type {
  RemakeCapabilities, RemakeCastMember, RemakeDetectedRole, RemakeFaceBox, RemakeEstimate, RemakeJob, RemakeLibraryItem,
  RemakeMode, RemakeSample, RemakeSession, RemakeShotPatch, RemakeShotState, RemakeStoryBeat,
} from '../../shared/remake-types.ts';
import type { AssetItem, AssetRef, CanvasEdge, CanvasNode, ModelDescriptor, ScriptShot, StoryEntity } from '../../shared/types.ts';
import { preferredAdaptImageModel } from '../../shared/adapt-production.ts';
import { reportPortraitFailure } from './portrait-error.ts';
import { emitEvent } from '../events.ts';
import {
  buildSplitCompareVideo, convertRemakePortrait, detectRemakeShots, extractShotAssets,
  probeRemakeInput, remuxRemakeSpeech, stitchRemakeClips, trimRemakeSource,
} from '../media/ffmpeg.ts';
import { REPO_ROOT } from '../paths.ts';
import { buildAssetUrl, mimeTypeFromFilename, ProjectStore, sanitizeId, writeJsonAtomic } from '../projects/store.ts';
import type { MediaGenerationResult, ProviderService } from '../providers/store.ts';
import type { OpenTvTracker, RequestTrackingContext } from '../tracking.ts';
import { cropFaceRegion, detectAndClusterFaces, isFaceDetectionAvailable } from './face-detect.ts';
import { checkSize, downloadVideo, RemakeError, videoLinkCapabilities, VIDEO_EXTENSIONS } from './url-ingest.ts';

const samples = [
  {
    id: 'sample-neon-rain', dir: 'short-drama-neon-rain', title: '霓虹雨夜 · 赛博都市短剧',
    titleEn: 'Neon Rain', aspectRatio: '9:16',
    subtitle: '暴雨霓虹天台悬疑短剧', subtitleEn: 'A rooftop mystery in the rain',
    defaultActorHint: '黑色风衣，雨夜霓虹冷暖光影，神情警觉',
    defaultStoryPremise: '雨夜，侦探在天台接到十年前失踪的自己的电话。',
  },
  {
    id: 'sample-cyber-changan', dir: 'comic-drama-cyber-changan', title: '赛博长安 · 国风悬疑漫剧',
    titleEn: 'Cyber Chang’an', aspectRatio: '16:9',
    subtitle: '朱雀门霓虹夜雨国风漫剧', subtitleEn: 'Neon intrigue at the Vermilion Gate',
    defaultActorHint: '披着深色斗篷的长安旅人，神情坚毅，国风赛博服饰',
    defaultStoryPremise: '朱雀门前，旅人在灯笼的倒影中发现了明日的长安。',
  },
] as const;

export interface UploadedFilePayload { buffer: Buffer; filename: string }
export interface SwapActorInput {
  actorPhotoFile?: UploadedFilePayload;
  libraryItemId?: string;
  actorPrompt?: string;
  name?: string;
  customTweak?: string;
  imageModel?: string;
  videoModel?: string;
  audioModel?: string;
  voiceId?: string | null;
}
export interface CreateRemakeSessionInput extends SwapActorInput {
  sampleId?: string;
  inheritCastFromProjectId?: string;
  videoUrl?: string;
  videoFile?: UploadedFilePayload;
  startSec?: number;
  endSec?: number;
  title?: string;
  mode?: RemakeMode;
  storyPremise?: string;
}
interface JobOptions {
  shotIndex?: number;
  force?: boolean;
  imageModel?: string;
  videoModel?: string;
  audioModel?: string;
  voiceId?: string | null;
}
type JobKind = 'keyframes' | 'audition' | 'render_full';
type Phase = 'keyframes' | 'tts' | 'videos';
type Shot = RemakeShotState & { previewAudioDirty?: boolean };
// Persist only project-relative media references. Expand at the HTTP boundary.
type RecordV2 = RemakeSession & { schemaVersion: 2; width: number; height: number; originalAudio: string | null };
interface Run {
  record: RecordV2;
  job: RemakeJob;
  abort: AbortController;
  wake?: () => void;
  trackingCtx?: RequestTrackingContext;
}
const now = () => new Date().toISOString();
const active = (job: RemakeJob | null) => job && !['completed', 'cancelled', 'error'].includes(job.status);
const duration = (shot: Shot, videoModel?: string) => {
  const longCap = /wan-2\.7|seedance-2-5|kling-4\.5/i.test(videoModel ?? '') ? 10 : 5;
  const minDur = longCap > 5 ? 3 : 4;
  return Math.min(longCap, Math.max(minDur, Math.round(shot.durationSec)));
};
const needsSpeech = (r: RecordV2, s: Shot) => r.mode === 'rewrite_story' && !s.keepOriginal && !!s.dialogue.trim();
const noItem = () => new RemakeError(404, 'NOT_FOUND', 'Remake item not found.');
const invalid = () => new RemakeError(400, 'INVALID_INPUT', 'Invalid remake request.');
const invalidMedia = () => new RemakeError(422, 'INVALID_MEDIA', 'Provide a valid video or portrait in a supported media format.');
const portraitPattern = /^cast-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const imageExtensions = new Set(['.jpg', '.jpeg', '.png', '.webp']);
const assetKey = (a: AssetItem) => 'asset-' + createHash('sha256').update(JSON.stringify([a.projectId, a.relativePath])).digest('hex');
const portraitUrl = (id: string) => `/api/remake/library/${id}/image`;

async function temporary<T>(fn: (dir: string) => Promise<T>) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'opentv-remake-'));
  try { return await fn(dir); } finally { await rm(dir, { recursive: true, force: true }); }
}

async function upload(dir: string, file: UploadedFilePayload, kind: 'video' | 'image') {
  checkSize(file.buffer.length);
  const ext = path.extname(file.filename).toLowerCase();
  if (!(kind === 'video' ? VIDEO_EXTENSIONS : imageExtensions).has(ext)) throw invalidMedia();
  const dest = path.join(dir, kind + ext);
  await writeFile(dest, file.buffer);
  return dest;
}

function estimate(r: RemakeSession): RemakeEstimate {
  const shots = r.shots.filter(s => !s.keepOriginal);
  const videos = shots.filter(s => !s.cloneVideoUrl);
  const imageCalls = shots.filter(s => !s.cloneFrameUrl).length;
  const audioCalls = shots.filter(s => r.mode === 'rewrite_story' && s.dialogue.trim() && !s.ttsAudioUrl).length;
  const calls = imageCalls + videos.length + audioCalls;
  return {
    shotCount: r.shots.length, activeShotCount: shots.length, reusedOriginalCount: r.shots.length - shots.length,
    imageCalls, videoCalls: videos.length, audioCalls, totalVideoSec: videos.reduce((n, s) => n + duration(s, r.videoModel), 0),
    estimatedUsd: calls ? null : 0, pricingNote: 'Provider pricing varies by account and model.',
    estimatedDurationSec: 10 + Math.ceil(imageCalls / 5) * 30 + Math.ceil(videos.length / 5) * 55 + Math.ceil(audioCalls / 5) * 10,
  };
}

function publicSession(record: RecordV2): RemakeSession {
  const { schemaVersion, width, height, originalAudio, ...session } = structuredClone(record);
  const url = (p: string) => {
    if (!p.startsWith('assets/') || p.includes('..') || p.includes('\\')) throw invalidMedia();
    return buildAssetUrl(session.projectId, p);
  };
  session.sourceVideoUrl = url(session.sourceVideoUrl);
  if (session.actorPhotoUrl) session.actorPhotoUrl = url(session.actorPhotoUrl);
  if (session.finalVideoUrl) session.finalVideoUrl = url(session.finalVideoUrl);
  if (session.compareVideoUrl) session.compareVideoUrl = url(session.compareVideoUrl);
  for (const member of session.cast) if (member.photoUrl) member.photoUrl = url(member.photoUrl);
  for (const role of session.roles) role.cropUrl = url(role.cropUrl);
  for (const s of session.shots) {
    delete (s as Shot).previewAudioDirty;
    for (const key of ['origFrameUrl', 'origClipUrl', 'cloneFrameUrl', 'cloneVideoUrl', 'ttsAudioUrl', 'origAudioUrl'] as const) {
      if (s[key]) s[key] = url(s[key]);
    }
  }
  return session;
}

function sessionResult(r: RecordV2) {
  return {
    session: publicSession(r), job: null,
    ...(r.rewriteSource === 'template' ? { warning: 'No text model was available. A story template was used.' } : {}),
  };
}

function resetShot(r: RecordV2, s: Shot, stage: 'image' | 'audio' | 'video' | 'all' = 'all') {
  r.finalVideoUrl = r.compareVideoUrl = null;
  if (stage === 'all' || stage === 'image') {
    s.cloneFrameUrl = null;
    s.keyframeStatus = 'idle';
    delete s.imageModelUsed;
  }
  if (stage === 'all' || stage === 'audio') {
    s.ttsAudioUrl = null;
    s.ttsStatus = 'idle';
    delete s.audioModelUsed;
  }
  if (stage === 'audio') {
    if (s.cloneVideoUrl && r.mode === 'rewrite_story') s.previewAudioDirty = true;
  } else {
    delete s.previewAudioDirty;
    s.cloneVideoUrl = null;
    s.videoStatus = 'idle';
    delete s.videoModelUsed;
  }
  delete s.error;
  delete s.errorCode;
}

function lockedCast(r: RecordV2) {
  const ids = new Set(r.roles.map(role => role.replacementCastId).filter(Boolean));
  return r.cast.filter(m => m.photoUrl && (ids.size ? ids.has(m.id) : !r.roles.length || m.id === r.activeCastId));
}

function findRole(r: RecordV2, id: string) {
  const role = r.roles.find(role => role.id === id);
  if (!role) throw noItem();
  return role;
}

function invalidateRoles(r: RecordV2, indices: number[]) {
  for (const i of new Set(indices)) resetShot(r, r.shots[i], 'image');
  r.finalVideoUrl = r.compareVideoUrl = null;
  const primary = r.roles.find(role => role.replacementCastId);
  const member = r.cast.find(m => m.id === primary?.replacementCastId);
  r.activeCastId = member?.id ?? null;
  r.actorPhotoUrl = member?.photoUrl ?? null;
  r.actorPrompt = member?.description ?? '';
}

function setLead(r: RecordV2, member: RemakeCastMember) {
  const role = r.roles.find(role => role.replacementCastId) ?? r.roles[0];
  if (role) {
    role.replacementCastId = member.id;
    invalidateRoles(r, role.shotIndices);
  } else {
    r.activeCastId = member.id;
    r.actorPhotoUrl = member.photoUrl;
    r.actorPrompt = member.description;
    for (const s of r.shots) resetShot(r, s, 'image');
  }
}

function applyShotPatch(r: RecordV2, s: Shot, patch: RemakeShotPatch) {
  if (patch.keepOriginal !== undefined && patch.keepOriginal !== s.keepOriginal) resetShot(r, s);
  if (r.mode === 'rewrite_story' && patch.dialogue !== undefined && patch.dialogue !== s.dialogue) {
    resetShot(r, s, 'audio');
  }
  if ((['visualPrompt', 'cameraMood', 'beatSummary'] as const).some(k => patch[k] !== undefined && patch[k] !== s[k])) {
    resetShot(r, s, 'image');
  }
  Object.assign(s, patch);
}

function setPremise(r: RecordV2, premise: string) {
  if (premise === r.storyPremise) return;
  r.storyPremise = premise;
  r.rewriteSource = null;
  if (r.mode === 'rewrite_story') {
    for (const s of r.shots) resetShot(r, s, 'image');
  }
}

function direction(r: RecordV2, s: Shot) {
  return [
    r.mode === 'swap_actor' ? 'Preserve the original scene, pose, action and background.' : r.storyPremise,
    s.beatSummary, s.visualPrompt, s.cameraMood, r.customTweak, 'No captions or watermarks.',
  ].filter(Boolean).join(' ');
}

function motionPrompt(r: RecordV2, s: Shot) {
  return 'Animate the supplied first frame. Natural cinematic motion and expression, preserve identity and framing. ' + direction(r, s);
}

function keyframePlan(r: RecordV2, shot: Shot, offset = 0) {
  const present = r.roles.filter(role => role.shotIndices.includes(shot.index));
  const replacements = present.flatMap(role => {
    const member = r.cast.find(m => m.id === role.replacementCastId);
    if (!member?.photoUrl) return [];
    const occurrence = role.occurrences.find(o => o.shotIndex === shot.index);
    return [{ role, occurrence, photo: member.photoUrl }];
  });
  const paths = [shot.origFrameUrl];
  const instructions = ['Edit Image 1 strictly preserving framing, pose, lighting, camera angle, background, and every other person.'];
  if (!replacements.length) {
    // Never apply the global lead to someone explicitly left unchanged.
    const keep = present.length && r.roles.some(role => role.replacementCastId);
    if (!keep && r.activeCastId && r.actorPhotoUrl) {
      paths.push(r.actorPhotoUrl);
      instructions.push('Replace only the protagonist face and identity with Image 2. Strictly preserve the original character costume, outfit, accessories, pose, lighting, and scene from Image 1. Never copy clothing or background from Image 2.', r.actorPrompt);
    } else {
      instructions.push('Preserve all original identities. Do not insert people.');
    }
  } else {
    // A follow-up pass reserves Image 2 for the previous result. Image 1 is always the source.
    if (offset) instructions.push('Edit Image 2, the previous result. Retain all its completed replacements. Use Image 1 only to locate the original faces.');
    const paired = replacements.length <= 2;
    for (const { role, occurrence, photo } of replacements.slice(offset, offset + (offset ? 3 : 4))) {
      const position = occurrence ? 'on the ' + occurrence.position + ' side of Image 1' : 'in Image 1';
      const anchor = occurrence ? ' (face center ' +
        Math.round((occurrence.box.x + occurrence.box.w / 2) * 100) + '% from left, ' +
        Math.round((occurrence.box.y + occurrence.box.h / 2) * 100) + '% from top)' : '';
      const match = paired ? ' (matching the original face shown in Image ' + paths.push(role.cropUrl) + ')' : ' (' + role.label + ')';
      const image = paths.push(photo) + (offset ? 1 : 0);
      instructions.push(`Replace ONLY the person ${position}${match}${anchor} with the exact identity, face, and hair of Image ${image}, while strictly preserving the original character costume, outfit, pose, and lighting from Image 1. Never copy modern clothing from Image ${image}.`);
    }
    instructions.push('Never blend faces, exchange identities, or change anyone else.');
  }
  const next = offset + (offset ? 3 : 4);
  return { paths, prompt: [...instructions, direction(r, shot)].join(' '), next: next < replacements.length ? next : null };
}

const beatSchema = z.object({
  index: z.number().int(), beatSummary: z.string().trim().min(1).max(4000), dialogue: z.string().trim().max(2000),
  visualPrompt: z.string().trim().min(1).max(4000), cameraMood: z.string().trim().min(1).max(1000),
}).strict();

function parseBeats(text: string, shots: { index: number }[]) {
  const value = JSON.parse(text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, ''));
  const beats = z.array(beatSchema).length(shots.length).parse(Array.isArray(value) ? value : value.shots);
  beats.sort((a, b) => a.index - b.index);
  if (beats.some((beat, i) => beat.index !== shots[i].index)) throw invalid();
  return beats;
}

function template(r: RecordV2): RemakeStoryBeat[] {
  const beats = [
    ['发现异常', '等等，你看到了吗？', 'Establish the setting and reveal the first clue', 'Slow push in'],
    ['追查线索', '线索就在这里。', 'The protagonist follows a clue', 'Handheld tracking'],
    ['面对阻碍', '有人比我们先到。', 'A sudden obstacle stops the protagonist', 'Tight reaction shot'],
    ['重新判断', '我们想错了。', 'The protagonist reconsiders the evidence', 'Slow rack focus'],
    ['揭示真相', '原来是这样。', 'Reveal the truth through the protagonist’s reaction', 'Still close-up'],
  ];
  return r.shots.map(({ index }, i) => {
    const step = i === 0 ? 0 : i === r.shots.length - 1 ? 4 : 1 + (i - 1) % 3;
    const [zhAction, zhDialogue, detail, cameraMood] = beats[step];
    const [action, dialogue] = /[\u3400-\u9fff]/.test(r.storyPremise) ? [zhAction, zhDialogue] : [
      ['Discovery', 'Did you see that?'], ['The clue', 'Look, right here.'], ['Obstacle', 'Someone got here first.'],
      ['Reconsideration', 'We got it wrong.'], ['The truth', 'Now it makes sense.'],
    ][step];
    return { index, beatSummary: `${r.storyPremise} · ${action}`, dialogue,
      visualPrompt: [r.storyPremise, detail, r.customTweak].filter(Boolean).join(' '), cameraMood };
  });
}

function continuationTemplate(premise: string, count: number, names: string[], ending: string): RemakeStoryBeat[] {
  const chinese = /[\u3400-\u9fff]/.test(premise);
  const arc = [
    ['接到一段来自明天的录音', '这是我的声音。', 'hears a recording dated tomorrow', 'That’s my voice.', 'Slow push in'],
    ['听出录音里的钟声', '听，钟响了。', 'recognizes a bell in the recording', 'Hear those bells?', 'Tight reaction shot'],
    ['循声赶到钟楼', '就是这里。', 'follows the sound to a clock tower', 'This is the place.', 'Low tracking shot'],
    ['发现钟摆早已停下', '钟早就停了。', 'finds the pendulum frozen', 'The clock stopped.', 'Rack focus'],
    ['在钟下找到一把钥匙', '谁把它藏在这儿？', 'finds a key under the clock', 'Who hid this?', 'Macro insert'],
    ['用钥匙打开暗门', '门后有人。', 'unlocks a hidden door', 'Someone’s in there.', 'Handheld over shoulder'],
    ['看见亮着的监视器', '这是直播？', 'spots a glowing monitor', 'Is that live?', 'Pan into shadow'],
    ['在画面中看到自己进门', '有人在看我们。', 'sees their own arrival on screen', 'We’re being watched.', 'Screen reflection'],
    ['发现画面快了十秒', '它比我们快。', 'notices the feed is ten seconds ahead', 'It’s ahead of us.', 'Slow dolly in'],
    ['看着画面里的灯突然熄灭', '快走！', 'watches the lights go out on screen', 'Run!', 'Whip pan'],
    ['在黑暗中听到脚步', '别出声。', 'hears steps in the dark', 'Stay quiet.', 'Static wide shot'],
    ['接通来电，听见另一个自己在倒数', '三、二……', 'answers a call from their double counting down', 'Three, two…', 'Extreme close-up, cut to black'],
  ];
  return Array.from({ length: count }, (_, index) => {
    const [zh, line, en, speech, cameraMood] = arc[Math.round(index * (arc.length - 1) / (count - 1))];
    const who = names[index % names.length] ?? (chinese ? '主角' : 'The lead');
    const action = chinese ? who + zh : who + ' ' + en;
    const beatSummary = index ? action : [ending, premise, action].filter(Boolean).join(' · ');
    return { index, beatSummary, dialogue: chinese ? line : speech, visualPrompt: premise + ' — ' + action, cameraMood };
  });
}

function assetRef(asset: AssetItem): AssetRef {
  const { id, relativePath, kind, name, createdAt, role, category, mimeType, durationSec } = asset;
  return { id, relativePath, url: relativePath, kind, name, createdAt, role, category, mimeType, durationSec };
}

export class RemakeService {
  private readonly store: ProjectStore;
  private readonly providers: ProviderService;
  private readonly tracker?: OpenTvTracker;
  private readonly runs = new Map<string, Run>();
  private readonly locks = new Map<string, Promise<unknown>>();

  private readonly onFailure?: (error: unknown) => void;

  constructor(store: ProjectStore, providers: ProviderService, tracker?: OpenTvTracker, onFailure?: (error: unknown) => void) {
    this.onFailure = onFailure;
    this.store = store;
    this.providers = providers;
    this.tracker = tracker;
  }

  // The asset index and JSON snapshot both use read-modify-write. Only serialize
  // their commits, keeping expensive model calls parallel.
  private async serial<T>(key: string, work: () => Promise<T>): Promise<T> {
    const next = (this.locks.get(key) ?? Promise.resolve()).catch(() => {}).then(work);
    this.locks.set(key, next);
    try { return await next; } finally { if (this.locks.get(key) === next) this.locks.delete(key); }
  }

  listSamples(): RemakeSample[] {
    return samples.map(({ dir, ...s }) => ({
      ...s, durationSec: 10.2, coverUrl: `/api/remake/sample-media/${s.id}/cover`,
      videoUrl: `/api/remake/sample-media/${s.id}/video`,
    }));
  }

  resolveSampleMediaPath(id: string, kind: 'cover' | 'video') {
    const sample = samples.find(s => s.id === id);
    if (!sample) throw noItem();
    const absPath = path.join(REPO_ROOT, 'examples', sample.dir, kind === 'cover' ? 'thumb-1.webp' : 'final.mp4');
    return { absPath, mimeType: mimeTypeFromFilename(absPath) };
  }

  private async models(modality: ModelDescriptor['modality']) {
    try {
      const [models, providers] = await Promise.all([
        this.providers.listModels({ modality }), this.providers.listProviders?.(),
      ]);
      // AtlasCloud also advertises its offline catalog without an API key.
      const unavailable = new Set(providers?.filter(p => !p.enabled ||
        (['atlascloud', 'wavespeed', 'fal'].includes(p.kind) && !p.hasApiKey)).map(p => p.id));
      return models.filter(m => !unavailable.has(m.providerId) && (!m.modality || m.modality === modality) &&
        (modality !== 'audio' || !/music|sfx|sound.effects|transcri|speech.to.text/i.test([m.id, ...(m.categories ?? [])].join(' '))));
    } catch { return []; }
  }

  private async modelDefaults() {
    const [images, videos, audio] = await Promise.all([this.models('image'), this.models('video'), this.models('audio')]);
    const pick = (list: ModelDescriptor[], ...preferred: string[]) =>
      preferred.find(id => list.some(m => m.id === id)) ??
      list.find(m => m.id.startsWith('opendesign:'))?.id ?? list[0]?.id ?? '';
    return {
      imageModel: preferredAdaptImageModel(images),
      videoModel: pick(videos, 'opendesign:happywan', 'opendesign:magi-2', 'opendesign:kling-4.5-preview', 'opendesign:wan-2.7', 'opendesign:doubao-seedance-2-5-flash-261115'),
      audioModel: pick(audio, 'opendesign:byteplus-tts-2', 'opendesign:elevenlabs-v3'),
    };
  }

  async capabilities(): Promise<RemakeCapabilities> {
    const [defaults, text, links] = await Promise.all([this.modelDefaults(), this.models('text'), videoLinkCapabilities()]);
    return {
      ...defaults, faceDetectionAvailable: isFaceDetectionAvailable(), urlDownloadSupported: true, ...links, maxUploadMb: 500,
      maxDurationSec: 300, maxShots: 60, defaultVideoConcurrency: 5,
      ttsAvailable: !!defaults.audioModel, textRewriteAvailable: !!text.length,
    };
  }

  private async libraryRoot() {
    const userRoot = this.store.userDataRoot;
    if (!userRoot) throw noItem();
    await mkdir(userRoot, { recursive: true });
    const root = path.join(await realpath(userRoot), '.remake-library');
    await mkdir(root, { recursive: true });
    if (await realpath(root) !== root) throw noItem();
    return root;
  }

  async libraryImage(id: string) {
    if (!portraitPattern.test(id)) throw noItem();
    const root = await this.libraryRoot();
    const file = path.join(root, id + '.png');
    if (await realpath(file).catch(() => '') !== file || !(await stat(file)).isFile()) throw noItem();
    return file;
  }

  async listLibrary(kind?: string, query = '') {
    const [root, assets, materials] = await Promise.all([
      this.store.userDataRoot ? this.libraryRoot() : undefined,
      this.store.listAssets(undefined, { kind: 'image' }), this.store.listMaterials(),
    ]);
    const items: RemakeLibraryItem[] = [];
    const linked = new Set<string>();
    for (const entry of root ? await readdir(root, { withFileTypes: true }) : []) {
      const id = path.basename(entry.name, '.json');
      if (!entry.isFile() || !entry.name.endsWith('.json') || !portraitPattern.test(id)) continue;
      try {
        await this.libraryImage(id);
        const { name, prompt, materialId } = JSON.parse(await readFile(path.join(entry.parentPath, entry.name), 'utf8'));
        if (materialId) linked.add(materialId);
        items.push({ id, name, prompt, materialId, kind: 'character', source: 'user', imageUrl: portraitUrl(id) });
      } catch { /* Skip incomplete entries. */ }
    }
    for (const a of assets) {
      const base = path.basename(a.name).toLowerCase();
      if (/^(orig-shot-|remake-image-|role-)/.test(base)) continue;
      items.push({
        id: assetKey(a), name: path.basename(a.name), projectId: a.projectId, assetId: a.id, source: 'asset',
        kind: a.category === 'item' ? 'prop' : a.category === 'scene' || a.category === 'character' ? a.category : 'image',
        imageUrl: buildAssetUrl(a.projectId, a.relativePath), prompt: a.prompt ?? '',
      });
    }
    for (const m of materials) {
      if (linked.has(m.id)) continue;
      items.push({
        id: 'material-' + m.id, materialId: m.id, source: m.source, name: m.name, prompt: m.promptSnippet,
        kind: m.category === 'character' ? 'character' : 'image', imageUrl: null,
      });
    }
    const q = query.toLowerCase().trim();
    return items.filter(i => (!kind || i.kind === kind) && (i.name + ' ' + i.prompt).toLowerCase().includes(q));
  }

  async generateCast(input: { description: string; name?: string; aspectRatio?: string; styleHint?: string; imageModel?: string }, r?: RecordV2, trackingCtx?: RequestTrackingContext) {
    const root = await this.libraryRoot();
    const model = input.imageModel || r?.imageModel || preferredAdaptImageModel(await this.models('image'), input.aspectRatio ?? '9:16');
    if (!model) throw new RemakeError(422, 'PORTRAIT_MODEL', '暂无可用的生图模型，请检查登录和模型供应商设置。');
    const description = input.description.trim();
    if (!description) throw invalid();
    const name = input.name || description.slice(0, 32);
    const trace = new GenerationTrace(this.tracker, {
      workId: r?.projectId,
      nodeType: 'image',
      caller: 'ui',
      runScope: 'single_node',
      ctx: trackingCtx,
    });
    let result: MediaGenerationResult | undefined;
    try {
      result = await trace.run(() => this.providers.generateImage({
        model, mode: 'text-to-image', aspectRatio: input.aspectRatio ?? '9:16',
        prompt: ['Canonical studio portrait for a multi-shot casting reference. One subject, front-facing,',
          'head and upper body visible, clear even lighting, neutral background, sharp unobstructed face,',
          'consistent facial features, hair and wardrobe. No text, no collage, no watermark.', description, input.styleHint].join(' '),
      }));
      trace.move('save');
      const portrait = await this.savePortrait(root, result, name, description, input.styleHint, r);
      trace.finish({
        model: result.modelId || model, modelProvider: result.providerId,
        estimatedCostUsd: result.estimatedCostUsd, outcome: 'success',
      });
      return { ...portrait, modelUsed: result.modelId || model };
    } catch (error) {
      trace.finish({
        model: result?.modelId || model, modelProvider: result?.providerId,
        estimatedCostUsd: result?.estimatedCostUsd, outcome: 'failure', error,
      });
      if (!result) reportPortraitFailure(error);
      throw error;
    }
  }

  private async savePortrait(root: string, result: MediaGenerationResult, name: string,
    description: string, styleHint?: string, r?: RecordV2) {
    const output = result.outputs[0];
    if (!output?.buffer.length) throw invalidMedia();
    const id = 'cast-' + randomUUID();
    await temporary(async dir => {
      const file = path.join(dir, 'portrait.png');
      await writeFile(file, output.buffer);
      await convertRemakePortrait(file, path.join(root, id + '.png')).catch(() => { throw invalidMedia(); });
    });
    const item: RemakeLibraryItem = {
      id, kind: 'character', source: 'user', name, prompt: description, imageUrl: portraitUrl(id),
    };
    const material = await this.serial('materials', () => this.store.createUserMaterial({
      name, nameEn: name, description, promptSnippet: description, category: 'character', tags: ['remake', id],
      characterSheet: { appearance: description, wardrobe: styleHint || '' },
    })).catch(() => null);
    if (material) item.materialId = material.id;
    await writeJsonAtomic(path.join(root, id + '.json'), item);
    const member: RemakeCastMember = {
      id: randomUUID(), source: 'generated', name, description, photoUrl: item.imageUrl, libraryItemId: id, createdAt: now(),
    };
    if (r) await this.charge(r, 'imageCalls', result.estimatedCostUsd);
    return { member, item };
  }

  private async actorItem(input: SwapActorInput) {
    if (input.libraryItemId && input.actorPhotoFile) throw invalid();
    if (!input.libraryItemId) return null;
    const item = (await this.listLibrary()).find(i => i.id === input.libraryItemId);
    if (!item) throw noItem();
    return item;
  }

  private async lockActor(r: RecordV2, input: SwapActorInput, item: RemakeLibraryItem | null) {
    const description = input.actorPrompt || item?.prompt || '';
    const name = input.name || item?.name || description.slice(0, 32) || (r.cast.length ? '演员 ' + (r.cast.length + 1) : '主演');
    let id = item?.id;
    let file = input.actorPhotoFile;
    let source: RemakeCastMember['source'] = item ? 'library' : 'upload';
    if (item?.assetId) {
      const asset = (await this.store.listAssets(item.projectId, { kind: 'image' })).find(a => assetKey(a) === id);
      if (!asset) throw noItem();
      const abs = await this.store.resolveAssetAbsolutePath(asset.projectId, asset.relativePath);
      checkSize((await stat(abs)).size);
      file = { filename: path.basename(abs), buffer: await readFile(abs) };
    } else if (!file) {
      if (!id || !portraitPattern.test(id)) {
        if (!description) throw invalid();
        const cast = await this.generateCast({ description, name }, r);
        id = cast.item.id;
        source = 'generated';
      }
      file = { filename: 'actor.png', buffer: await readFile(await this.libraryImage(id)) };
    }
    const portrait = file;
    const photoUrl = await temporary(async dir => {
      const local = await upload(dir, portrait, 'image');
      await probeRemakeInput(local, 'image').catch(() => { throw invalidMedia(); });
      const asset = await this.store.saveAssetBuffer(r.projectId, {
        filename: 'actor' + path.extname(local), buffer: portrait.buffer, kind: 'image', category: 'character',
        role: 'character', prompt: description, source: source === 'generated' ? 'generated' : 'uploaded',
      });
      return asset.relativePath;
    });
    const member: RemakeCastMember = {
      id: randomUUID(), name, description, photoUrl, createdAt: now(), source, libraryItemId: id,
    };
    r.cast.push(member);
    return member;
  }

  private async recordFile(id: string) {
    if (!/^[a-zA-Z0-9_-]+$/.test(id)) throw noItem();
    const project = await this.store.resolveProjectRoot(id).catch(() => { throw noItem(); });
    // The project ZIP exporter includes sessions/, assets/ and canvases/.
    const dir = path.join(await realpath(project), 'sessions', 'remake');
    if (await realpath(dir).catch(() => '') !== dir) throw noItem();
    return path.join(dir, 'remake.json');
  }

  private read(id: string): Promise<RecordV2> {
    // A poll must not read the old snapshot and then find the run removed
    // after its final save. Keep the snapshot and interruption check together.
    return this.serial('write-' + id, () => this.readSnapshot(id));
  }

  private async readSnapshot(id: string): Promise<RecordV2> {
    const file = await this.recordFile(id);
    if (await realpath(file).catch(() => '') !== file) throw noItem();
    const r: RecordV2 = JSON.parse(await readFile(file, 'utf8'));
    if (r.schemaVersion !== 2 || !Array.isArray(r.shots) || !r.shots.length || r.shots.length > 30 ||
        !Number.isSafeInteger(r.width) || !Number.isSafeInteger(r.height) || r.width < 1 || r.height < 1 ||
        r.width * r.height > 50_000_000 || r.shots.some((s, i) => s.index !== i ||
          !Number.isFinite(s.durationSec) || s.durationSec < 0.5 || s.durationSec > 180)) throw noItem();
    // ZIP imports can allocate a different id on collision. Never resolve references
    // or write a job under the old project's id.
    r.projectId = id;
    // Older v2 sessions contain only a lead portrait and no detection metadata.
    r.roles ??= [];
    r.faceDetectionStatus ??= 'unavailable';
    r.episodeNumber ??= 1;
    r.seriesId ??= null;
    r.nextEpisodeCanvasId ??= null;
    if (r.job) r.job.projectId = id;
    if (r.job && active(r.job) && !this.runs.has(id)) {
      r.job.status = 'error';
      r.job.error = 'Generation interrupted. Retry the unfinished shots.';
      r.job.activeShotIndices = [];
      r.status = 'error';
      for (const s of r.shots) {
        for (const key of ['keyframeStatus', 'ttsStatus', 'videoStatus'] as const) {
          if (s[key] === 'running') s[key] = 'error';
        }
      }
    }
    return r;
  }

  async getSession(id: string) { return publicSession(await this.read(id)); }

  async listSessions() {
    const sessions: RemakeSession[] = [];
    for (const project of await this.store.listProjects()) {
      try { sessions.push(await this.getSession(project.id)); } catch { /* Other projects or unreadable sessions. */ }
    }
    return sessions.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  private async save(r: RecordV2, canvas = false) {
    r.updatedAt = now();
    r.revision++;
    r.estimate = estimate(r);
    r.status = active(r.job) ? 'processing' : r.job?.status === 'error' ? 'error' :
      r.finalVideoUrl ? 'completed' : r.shots.some(s => s.cloneVideoUrl) ? 'audition_ready' :
        r.shots.some(s => s.cloneFrameUrl) ? 'keyframes_ready' : 'deconstructed';
    if (r.job) r.job.updatedAt = r.updatedAt;
    const snapshot = structuredClone(r);
    await this.serial('write-' + r.projectId, async () => {
      if (canvas) await this.syncRemakeCanvas(snapshot);
      await writeJsonAtomic(await this.recordFile(snapshot.projectId), snapshot);
      const job = snapshot.job;
      if (job) emitEvent({ type: 'job:progress', projectId: snapshot.projectId, jobId: job.id,
        payload: { remakeJob: job, revision: snapshot.revision } });
    });
  }

  private async charge(r: RecordV2, key: 'imageCalls' | 'videoCalls' | 'audioCalls' | 'textCalls', cost: number) {
    const u = r.usage;
    u[key]++;
    if (cost > 0 && Number.isFinite(cost)) {
      u.knownEstimatedUsd = Number((u.knownEstimatedUsd + cost).toFixed(6));
      await this.store.addProjectCost(r.projectId, cost).catch(() => {});
    } else u.unknownCostCalls++;
    u.estimatedUsd = u.unknownCostCalls ? null : u.knownEstimatedUsd;
  }

  private async saveCharacter(projectId: string, file: string) {
    checkSize((await stat(file)).size);
    const asset = await this.store.saveAssetBuffer(projectId, {
      filename: path.basename(file), buffer: await readFile(file), kind: 'image',
      category: 'character', role: 'character', source: 'local',
    });
    return asset.relativePath;
  }

  private async inheritCast(r: RecordV2, source: RecordV2) {
    const assets = await this.store.listAssets(source.projectId, { kind: 'image' });
    for (const member of lockedCast(source)) {
      const portrait = assets.find(a => a.relativePath === member.photoUrl && a.role === 'character');
      if (!portrait) throw noItem();
      const file = await this.store.resolveAssetAbsolutePath(source.projectId, portrait.relativePath);
      await probeRemakeInput(file, 'image').catch(() => { throw invalidMedia(); });
      const photoUrl = await this.saveCharacter(r.projectId, file);
      r.cast.push({ ...member, photoUrl });
    }
  }

  async createSession(input: CreateRemakeSessionInput, trackingCtx?: RequestTrackingContext) {
    if ([input.sampleId, input.videoUrl, input.videoFile].filter(Boolean).length !== 1) throw invalid();
    const sourceId = input.inheritCastFromProjectId;
    if (sourceId !== undefined && (!sourceId.trim() || sanitizeId(sourceId) !== sourceId)) throw invalid();
    const source = sourceId ? await this.read(sourceId) : null;
    const item = await this.actorItem(input);
    return temporary(async dir => {
      let file = input.sampleId ? this.resolveSampleMediaPath(input.sampleId, 'video').absPath :
        input.videoUrl ? await downloadVideo(input.videoUrl, dir) : await upload(dir, input.videoFile!, 'video');
      const info = await stat(file).catch(error => {
        if (input.sampleId && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) throw noItem();
        throw error;
      });
      checkSize(info.size);
      if (input.actorPhotoFile) {
        const portrait = await upload(dir, input.actorPhotoFile, 'image');
        await probeRemakeInput(portrait, 'image').catch(() => { throw invalidMedia(); });
      }
      const probe = await probeRemakeInput(file, 'video').catch(() => { throw invalidMedia(); });
      if (probe.durationSec > 14400) throw new RemakeError(422, 'VIDEO_TOO_LONG', 'Videos over 4 hours are not supported.');
      const start = input.startSec ?? 0;
      const end = Math.min(input.endSec ?? start + 300, probe.durationSec, start + 300);
      if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end - start < 0.5) {
        throw new RemakeError(400, 'INVALID_TRIM', 'Choose a valid time range of at least 0.5 seconds.');
      }
      if (start || end < probe.durationSec) {
        const trimmed = path.join(dir, 'trim.mp4');
        await trimRemakeSource(file, trimmed, start, end - start);
        file = trimmed;
      }
      const detected = await detectRemakeShots(file, { maxDurationSec: 300, maxShots: 60 });
      const extracted = await extractShotAssets(file, detected.shots, dir, detected.hasAudio);
      const [detection, defaults] = await Promise.all([
        detectAndClusterFaces(extracted.shots.map(a => ({ shotIndex: a.index, absPath: a.framePath })), dir),
        this.modelDefaults(),
      ]);
      const sample = samples.find(s => s.id === input.sampleId);
      const { project, canvas } = await this.store.createProject({
        name: input.title || '复刻 · ' + (sample?.title || '短剧'), kind: 'short-drama', aspectRatio: detected.aspectRatio,
        tags: ['remake', '短剧复刻'], initialCanvasName: '复刻画布',
      });
      try {
        await mkdir(path.join(project.rootDir, 'sessions', 'remake'), { recursive: true });
        const saveFile = async (abs: string, role: AssetRef['role']) => (await this.store.importAssetFile(project.id,
          abs, { filename: path.basename(abs), role, canvasId: canvas.id, source: abs === file ? 'uploaded' : 'generated' })).relativePath;
        const sourceVideoUrl = await saveFile(file, 'reference');
        const originalAudio = extracted.fullAudioPath ? await saveFile(extracted.fullAudioPath, 'voiceover') :
          detected.hasAudio ? sourceVideoUrl : null;
        const shots: Shot[] = [];
        for (const shot of detected.shots) {
          const a = extracted.shots[shot.index];
          shots.push({
            ...shot, origFrameUrl: await saveFile(a.framePath, 'first_frame'), origClipUrl: await saveFile(a.clipPath, 'clip'),
            origAudioUrl: a.audioPath ? await saveFile(a.audioPath, 'voiceover') : null,
            cloneFrameUrl: null, cloneVideoUrl: null, ttsAudioUrl: null, keepOriginal: false,
            keyframeStatus: 'idle', videoStatus: 'idle', ttsStatus: 'idle',
            beatSummary: '', dialogue: '', visualPrompt: '', cameraMood: '',
          });
        }
        const record: RecordV2 = {
          schemaVersion: 2, projectId: project.id, canvasId: canvas.id, title: project.name,
          mode: input.mode ?? 'swap_actor', aspectRatio: detected.aspectRatio,
          width: detected.width, height: detected.height, durationSec: detected.durationSec,
          sourceKind: sample ? 'sample' : input.videoUrl ? 'url' : 'upload',
          sourceUrlLabel: input.videoUrl ? new URL(input.videoUrl).hostname : undefined,
          sourceVideoUrl, originalAudio, actorPhotoUrl: null, cast: [], activeCastId: null,
          roles: [], faceDetectionStatus: detection.status, episodeNumber: source ? source.episodeNumber + 1 : 1,
          seriesId: source ? source.seriesId ?? source.projectId : null, nextEpisodeCanvasId: null,
          actorPrompt: '', storyPremise: input.storyPremise || '', customTweak: input.customTweak || '',
          voiceId: input.voiceId || null, rewriteSource: null,
          imageModel: input.imageModel || defaults.imageModel, videoModel: input.videoModel || defaults.videoModel,
          audioModel: input.audioModel || defaults.audioModel, shots, finalVideoUrl: null, compareVideoUrl: null, job: null,
          usage: { imageCalls: 0, audioCalls: 0, videoCalls: 0, textCalls: 0, totalVideoSec: 0,
            reusedOriginalShots: 0, knownEstimatedUsd: 0, unknownCostCalls: 0, estimatedUsd: 0 },
          estimate: {} as RemakeEstimate, status: 'deconstructed', revision: 0, createdAt: now(), updatedAt: now(),
        };
        for (const { cropAbsPath, ...role } of detection.roles) {
          record.roles.push({ ...role, id: randomUUID(), cropUrl: await this.saveCharacter(project.id, cropAbsPath),
            source: 'auto', replacementCastId: null });
        }
        if (source) await this.inheritCast(record, source);
        if (input.actorPhotoFile || input.actorPrompt || input.libraryItemId) {
          setLead(record, await this.lockActor(record, input, item));
        }
        if (record.mode === 'rewrite_story' && record.storyPremise) await this.writeStory(record);
        await this.save(record, true);
        this.tracker?.trackWorkCreated({
          workId: project.id,
          source: 'remake',
          kind: project.kind,
          aspectRatio: project.aspectRatio,
          caller: 'ui',
          ctx: trackingCtx,
        });
        return sessionResult(record);
      } catch (error) {
        await this.store.deleteProject(project.id).catch(() => undefined);
        throw error;
      }
    });
  }

  private async generateBeats(r: RecordV2, shots: { index: number; durationSec: number }[], story: object) {
    const [model] = await this.models('text');
    if (!model) return null;
    const result = await this.providers.generateText({
      model: model.id, temperature: 0.4, maxTokens: 8192, responseFormat: { type: 'json_object' },
      messages: [
        { role: 'system', content: 'Write a coherent short drama in the language of the premise. For a continuation, pick up the prior ending, preserve the cast and close on a new cliffhanger. Return JSON {"shots":[{"index":0,"beatSummary":"...","dialogue":"...","visualPrompt":"...","cameraMood":"..."}]}. Match every supplied index exactly once. Keep speech short enough for its duration. Use empty dialogue for silence.' },
        { role: 'user', content: JSON.stringify({ ...story, direction: r.customTweak, shots }) },
      ],
    }).catch(() => { throw new RemakeError(502, 'REWRITE_FAILED', 'The story provider failed. Retry the rewrite.'); });
    let beats: RemakeStoryBeat[];
    try { beats = parseBeats(result.content, shots); }
    catch { throw new RemakeError(502, 'INVALID_STORY', 'The generated story did not match the shot list. Retry the rewrite.'); }
    await this.charge(r, 'textCalls', result.estimatedCostUsd);
    return beats;
  }

  private async writeStory(r: RecordV2) {
    if (!r.storyPremise) throw invalid();
    const generated = await this.generateBeats(r, r.shots.map(({ index, durationSec }) => ({ index, durationSec })), {
      premise: r.storyPremise, cast: r.actorPrompt,
    });
    const beats = generated ?? template(r);
    r.rewriteSource = generated ? 'llm' : 'template';
    const modeChanged = r.mode !== 'rewrite_story';
    r.mode = 'rewrite_story';
    for (const s of r.shots) {
      if (modeChanged) resetShot(r, s);
      applyShotPatch(r, s, beats[s.index]);
    }
  }

  private async edit(id: string, change: (r: RecordV2) => Promise<void>) {
    return this.serial('edit-' + id, async () => {
      if (this.runs.has(id)) throw new RemakeError(409, 'BUSY', 'Cancel or finish the current job before editing.');
      const r = await this.read(id);
      await change(r);
      r.job = null;
      await this.save(r, true);
      return sessionResult(r);
    });
  }

  async addManualRole(id: string, input: { shotIndex: number; box: RemakeFaceBox; label?: string }) {
    const roleId = randomUUID();
    const { session } = await this.edit(id, async r => {
      const { shotIndex, box } = input;
      const shot = r.shots[shotIndex];
      if (!shot) throw invalid();
      const frame = await this.store.resolveAssetAbsolutePath(id, shot.origFrameUrl);
      const cropUrl = await temporary(async dir => {
        const file = path.join(dir, 'manual-role.jpg');
        await cropFaceRegion(frame, box, file).catch(() => { throw invalidMedia(); });
        return this.saveCharacter(id, file);
      });
      const center = box.x + box.w / 2;
      const position = center < 0.38 ? 'left' : center > 0.62 ? 'right' : 'center';
      r.roles.push({
        id: roleId, source: 'manual', label: input.label || '人物 ' + (r.roles.length + 1),
        cropUrl, occurrences: [{ shotIndex, box, position }], shotIndices: [shotIndex], replacementCastId: null,
      });
    });
    return { session, role: session.roles.find(role => role.id === roleId)! };
  }

  async patchRole(id: string, roleId: string, input: SwapActorInput & {
    label?: string; shotIndices?: number[]; replacementCastId?: string | null;
  }) {
    const { session } = await this.edit(id, async r => {
      const role = findRole(r, roleId);
      const previous = role.shotIndices;
      const indices = input.shotIndices ? [...new Set(input.shotIndices)].sort((a, b) => a - b) : previous;
      if (indices.some(i => !r.shots[i])) throw invalid();
      if (input.label) role.label = input.label;
      let next = input.replacementCastId;
      if (input.actorPhotoFile || input.libraryItemId || input.actorPrompt) {
        if (next !== undefined) throw invalid();
        const member = await this.lockActor(r, input, await this.actorItem(input));
        next = member.id;
      } else if (next && !r.cast.some(m => m.id === next && m.photoUrl)) throw invalid();
      const changed = next !== undefined && next !== role.replacementCastId;
      if (next !== undefined) role.replacementCastId = next;
      role.shotIndices = indices;
      const affected = changed ? [...previous, ...indices] : [
        ...previous.filter(i => !indices.includes(i)), ...indices.filter(i => !previous.includes(i)),
      ];
      if (changed || affected.length) invalidateRoles(r, affected);
    });
    return { session, role: session.roles.find(role => role.id === roleId)! };
  }

  async mergeRoles(id: string, sourceId: string, targetId: string) {
    if (sourceId === targetId) throw invalid();
    const { session } = await this.edit(id, async r => {
      const source = findRole(r, sourceId);
      const target = findRole(r, targetId);
      const occurrences = new Map([...source.occurrences, ...target.occurrences].map(o => [o.shotIndex, o]));
      target.occurrences = [...occurrences.values()].sort((a, b) => a.shotIndex - b.shotIndex);
      target.shotIndices = [...new Set([...source.shotIndices, ...target.shotIndices])].sort((a, b) => a - b);
      target.replacementCastId ??= source.replacementCastId;
      r.roles = r.roles.filter(role => role !== source);
      invalidateRoles(r, target.shotIndices);
    });
    return { session };
  }

  async deleteRole(id: string, roleId: string) {
    const { session } = await this.edit(id, async r => {
      const role = findRole(r, roleId);
      r.roles = r.roles.filter(item => item !== role);
      if (role.replacementCastId) invalidateRoles(r, role.shotIndices);
    });
    return { session };
  }

  async rewriteStory(id: string, input: { storyPremise: string; customTweak?: string }) {
    const result = await this.edit(id, async r => {
      setPremise(r, input.storyPremise.trim());
      this.configure(r, { customTweak: input.customTweak });
      await this.writeStory(r);
    });
    return { ...result, source: result.session.rewriteSource };
  }

  private configure(r: RecordV2, input: JobOptions & { customTweak?: string }) {
    const image = (input.imageModel && input.imageModel !== r.imageModel) ||
      (input.customTweak !== undefined && input.customTweak !== r.customTweak);
    const audio = (input.audioModel && input.audioModel !== r.audioModel) ||
      (input.voiceId !== undefined && input.voiceId !== r.voiceId);
    const video = input.videoModel && input.videoModel !== r.videoModel;
    for (const key of ['imageModel', 'audioModel', 'videoModel', 'customTweak'] as const) {
      if (input[key] !== undefined) r[key] = input[key];
    }
    if (input.voiceId !== undefined) r.voiceId = input.voiceId;
    for (const s of r.shots) {
      if (image || video) resetShot(r, s, image ? 'image' : 'video');
      if (audio && needsSpeech(r, s)) resetShot(r, s, 'audio');
    }
  }

  async patchSession(id: string, input: SwapActorInput & { mode?: RemakeMode; storyPremise?: string; activeCastId?: string; title?: string }) {
    return this.edit(id, async r => {
      this.configure(r, input);
      if (input.title) {
        await this.store.updateProject(id, { name: input.title });
        r.title = input.title;
      }
      const { mode, storyPremise } = input;
      const modeChanged = mode !== undefined && r.mode !== mode;
      const premiseChanged = storyPremise !== undefined && storyPremise !== r.storyPremise;
      if (modeChanged) {
        r.mode = mode;
        for (const s of r.shots) {
          resetShot(r, s);
          if (r.mode === 'swap_actor') Object.assign(s, { beatSummary: '', dialogue: '', visualPrompt: '', cameraMood: '' });
        }
        r.rewriteSource = null;
      }
      if (input.activeCastId) {
        const member = r.cast.find(m => m.id === input.activeCastId);
        if (!member) throw noItem();
        if (r.activeCastId !== member.id) {
          setLead(r, member);
        }
      } else if (input.actorPhotoFile || input.libraryItemId || (input.actorPrompt && input.actorPrompt !== r.actorPrompt)) {
        setLead(r, await this.lockActor(r, input, await this.actorItem(input)));
      }
      if (premiseChanged) setPremise(r, storyPremise);
      if (r.mode === 'rewrite_story' && r.storyPremise && (modeChanged || premiseChanged)) await this.writeStory(r);
    });
  }

  async swapActor(id: string, input: SwapActorInput) {
    if (!input.actorPhotoFile && !input.libraryItemId && !input.actorPrompt && input.customTweak === undefined) throw invalid();
    return this.patchSession(id, input);
  }

  async patchShot(id: string, index: number, patch: RemakeShotPatch) {
    const result = await this.edit(id, async r => {
      const s = r.shots[index];
      if (!s) throw noItem();
      applyShotPatch(r, s, patch);
    });
    return { ...result, shot: result.session.shots[index] };
  }

  private async syncRemakeCanvas(r: RecordV2) {
    const byPath = new Map((await this.store.listAssets(r.projectId)).map(a => [a.relativePath, a]));
    const refs = (...paths: (string | null)[]): AssetRef[] => paths.flatMap(p => {
      const asset = p && byPath.get(p);
      if (!asset) return [];
      return [assetRef(asset)];
    });
    const nodes: CanvasNode[] = [];
    const edges: CanvasEdge[] = [];
    const link = (source: string, target: string) => edges.push({ id: `edge-${source}-${target}`, source, target });
    const actor = 'remake-actor-ref';
    const editor = 'remake-editor-final';
    nodes.push({ id: actor, type: 'image', position: { x: 60, y: 120 }, data: {
      nodeType: 'image', label: '主演参考照', status: r.actorPhotoUrl ? 'completed' : 'idle',
      prompt: r.actorPrompt, model: r.imageModel, outputAssets: refs(r.actorPhotoUrl),
    } });
    for (const s of r.shots) {
      const plan = keyframePlan(r, s);
      const prefix = `remake-shot-${s.index + 1}`;
      const y = 120 + s.index * 360;
      const label = 'S' + String(s.index + 1).padStart(2, '0');
      nodes.push({ id: prefix + '-img', type: 'image', position: { x: 420, y }, data: {
        label: label + ' 首帧', nodeType: 'image', model: s.imageModelUsed || r.imageModel,
        status: s.keepOriginal ? 'completed' : s.keyframeStatus, prompt: plan.prompt, aspectRatio: r.aspectRatio,
        inputAssets: refs(...plan.paths), outputAssets: refs(s.keepOriginal ? s.origFrameUrl : s.cloneFrameUrl),
        errorMessage: s.keyframeStatus === 'error' ? s.error : undefined,
      } });
      nodes.push({ id: prefix + '-vid', type: 'video', position: { x: 790, y }, data: {
        label: label + ' 镜头', nodeType: 'video', model: s.videoModelUsed || r.videoModel,
        status: s.keepOriginal ? 'completed' : s.videoStatus, prompt: motionPrompt(r, s),
        aspectRatio: r.aspectRatio, durationSec: s.durationSec, generateAudio: false,
        inputAssets: refs(s.keepOriginal ? s.origFrameUrl : s.cloneFrameUrl),
        outputAssets: refs(s.keepOriginal ? s.origClipUrl : s.cloneVideoUrl),
        errorMessage: s.videoStatus === 'error' ? s.error : undefined,
      } });
      // Spatial inputs must stay in their exact order without an upstream lead prepended.
      if (!r.roles.length) link(actor, prefix + '-img');
      link(prefix + '-img', prefix + '-vid');
      link(prefix + '-vid', editor);
      if (needsSpeech(r, s)) {
        nodes.push({ id: prefix + '-tts', type: 'audio', position: { x: 1160, y }, data: {
          label: label + ' 配音', nodeType: 'audio', status: s.ttsStatus, model: s.audioModelUsed || r.audioModel,
          prompt: s.dialogue, audioTrackKind: 'voiceover', outputAssets: refs(s.ttsAudioUrl),
          errorMessage: s.ttsStatus === 'error' ? s.error : undefined,
        } });
        link(prefix + '-tts', editor);
      }
    }
    nodes.push({ id: editor, type: 'editor', position: { x: 1550, y: 120 }, data: {
      label: '复刻成片', nodeType: 'editor', status: r.finalVideoUrl ? 'completed' : 'idle', fps: 24,
      aspectRatio: r.aspectRatio, outputAssets: refs(r.finalVideoUrl, r.compareVideoUrl),
    } });
    const { canvas } = await this.store.mutateCanvas(r.projectId, r.canvasId, existing => {
      const positions = new Map(existing.nodes.map(n => [n.id, n.position]));
      for (const n of nodes) n.position = positions.get(n.id) ?? n.position;
      return { meta: null, patch: {
        nodes: [...existing.nodes.filter(n => !n.id.startsWith('remake-')), ...nodes],
        edges: [...existing.edges.filter(e => !e.id.startsWith('edge-remake-')), ...edges],
      } };
    });
    emitEvent({ type: 'canvas:updated', projectId: r.projectId, canvasId: r.canvasId, payload: { canvas } });
  }

  async startJob(id: string, kind: JobKind, opts: JobOptions = {}, trackingCtx?: RequestTrackingContext) {
    return this.serial('edit-' + id, async () => {
      if (this.runs.has(id)) throw new RemakeError(409, 'BUSY', 'A remake job is already running.');
      const r = await this.read(id);
      if (kind === 'audition' && opts.shotIndex === undefined) {
        opts.shotIndex = r.shots.find(s => !s.keepOriginal)?.index ?? 0;
      }
      if (opts.shotIndex !== undefined && (!r.shots[opts.shotIndex] || kind === 'render_full')) throw invalid();
      const selected = opts.shotIndex === undefined ? r.shots : [r.shots[opts.shotIndex]];
      this.configure(r, opts);
      const candidates = selected.filter(s => !s.keepOriginal);
      if (r.mode === 'swap_actor' && r.roles.length > 0 && candidates.length && !r.activeCastId && !r.roles.some(role => role.replacementCastId)) {
        throw new RemakeError(400, 'NO_ROLE_ASSIGNED', 'Assign an actor to a role or keep the original shots before generating.');
      }
      if (opts.force) {
        for (const s of candidates) resetShot(r, s, kind === 'keyframes' ? 'image' : 'all');
      }
      const frames = candidates.filter(s => !s.cloneFrameUrl);
      const voices = kind === 'keyframes' ? [] : candidates.filter(s => needsSpeech(r, s) && s.ttsAudioUrl === null);
      const videos = kind === 'keyframes' ? [] : candidates.filter(s => !s.cloneVideoUrl);
      const job: RemakeJob = {
        id: randomUUID(), projectId: id, status: 'queued', kind, phase: 'keyframes',
        shotIndices: selected.map(s => s.index), activeShotIndices: [], completedShotIndices: [], failedShotIndices: [],
        completedUnits: 0, totalUnits: frames.length + voices.length + videos.length + (kind === 'render_full' ? 2 : 0),
        concurrency: 5, etaSec: null, createdAt: now(), updatedAt: now(),
      };
      r.job = job;
      const run: Run = { record: r, job, abort: new AbortController(), trackingCtx };
      this.runs.set(id, run);
      try { await this.save(r); }
      catch (error) { this.runs.delete(id); throw error; }
      setImmediate(() => {
        void this.execute(run, frames, voices, videos).catch(() => {
          // A disk write can itself fail. Do not allow a background rejection to crash the server.
          this.runs.delete(id);
        });
      });
      return { session: publicSession(r), job: structuredClone(job) };
    });
  }

  async controlJob(id: string, jobId: string, action: 'pause' | 'resume' | 'cancel') {
    const run = this.runs.get(id);
    if (!run || run.job.id !== jobId || !active(run.job)) throw noItem();
    const { job, record } = run;
    if (action === 'cancel') {
      job.status = 'cancelling';
      run.abort.abort();
    } else if (action === 'pause' && ['queued', 'running'].includes(job.status)) {
      job.status = job.activeShotIndices.length ? 'pausing' : 'paused';
    } else if (action === 'resume' && ['paused', 'pausing'].includes(job.status)) {
      job.status = 'running';
    } else throw new RemakeError(409, 'INVALID_TRANSITION', 'Job cannot change to that state.');
    const saved = this.save(record);
    const response = { session: publicSession(record), job: structuredClone(job) };
    run.wake?.();
    await saved;
    return response;
  }

  private async checkpoint(run: Run) {
    const { job, abort, record } = run;
    abort.signal.throwIfAborted();
    if (job.status === 'pausing') {
      job.status = 'paused';
      await this.save(record);
    }
    while (job.status === 'paused') {
      await new Promise<void>(resolve => { run.wake = resolve; });
      delete run.wake;
    }
    abort.signal.throwIfAborted();
  }

  private async execute(run: Run, frames: Shot[], voices: Shot[], videos: Shot[]) {
    const { job, record: r, abort } = run;
    try {
      await this.checkpoint(run);
      if (job.status === 'queued') job.status = 'running';
      await this.save(r);
      await this.phase(run, 'keyframes', frames);
      const runnableIds = new Set(r.shots.filter(s => s.cloneFrameUrl).map(s => s.index));
      const runnableVoices = voices.filter(s => runnableIds.has(s.index));
      const runnableVideos = videos.filter(s => runnableIds.has(s.index));
      await this.phase(run, 'tts', runnableVoices);
      // Commit paid speech first so cancellation or a local remux failure can
      // be retried without calling the provider again.
      if (job.kind !== 'keyframes') {
        for (const index of job.shotIndices) {
          const shot: Shot = r.shots[index];
          if (!shot.previewAudioDirty) continue;
          await this.checkpoint(run);
          await this.refreshPreview(r, shot);
          await this.save(r);
        }
      }
      await this.phase(run, 'videos', runnableVideos);
      await this.checkpoint(run);
      if (job.failedShotIndices.length) throw new Error('Incomplete shots');
      if (job.kind === 'render_full') await this.stitch(run);
      await this.checkpoint(run);
      job.phase = 'done';
      job.status = 'completed';
      job.completedShotIndices = [...job.shotIndices];
      job.etaSec = 0;
    } catch {
      job.status = abort.signal.aborted ? 'cancelled' : 'error';
      if (job.status === 'error') job.error = job.failedShotIndices.length ?
        'Some shots failed. Retry them or explicitly keep the original clips.' : 'Could not assemble the remake. Check the media and retry.';
      for (const s of r.shots) {
        for (const key of ['keyframeStatus', 'ttsStatus', 'videoStatus'] as const) {
          if (s[key] === 'running') s[key] = 'idle';
        }
      }
    } finally {
      job.activeShotIndices = [];
      try {
        await this.save(r, true);
      } catch {
        job.status = 'error';
        job.error = 'Could not save the project canvas. Retry after checking the project.';
        await this.save(r);
      } finally {
        this.runs.delete(r.projectId);
        if (job.status === 'error') this.onFailure?.(job.error);
      }
    }
  }

  private async phase(run: Run, phase: Phase, shots: Shot[]) {
    const { job, record: r, abort } = run;
    const key = phase === 'keyframes' ? 'keyframeStatus' : phase === 'tts' ? 'ttsStatus' : 'videoStatus';
    const pending = shots.map(shot => ({ shot, attempts: 0 }));
    while (pending.length) {
      await this.checkpoint(run);
      job.phase = phase;
      const batch = pending.splice(0, job.concurrency);
      job.activeShotIndices = batch.map(({ shot }) => shot.index);
      for (const { shot } of batch) {
        shot[key] = 'running';
        delete shot.error;
        delete shot.errorCode;
      }
      await this.save(r);
      let wait = 0;
      const settled = await Promise.allSettled(batch.map(async task => {
        const { shot } = task;
        try {
          abort.signal.throwIfAborted();
          await this.generate(run, phase, shot);
          shot[key] = 'completed';
          job.completedUnits++;
          if (phase === 'videos' || job.kind === 'keyframes') job.completedShotIndices.push(shot.index);
        } catch (error) {
          if (abort.signal.aborted) { shot[key] = 'idle'; return; }
          const details = error as { status?: number; statusCode?: number; code?: string };
          if ((details?.status === 429 || details?.statusCode === 429 || /rate.limit|concurren/i.test(details?.code ?? '') || /429|concurren|rate.limit|too many requests|并发/i.test(String(error))) && task.attempts < 3) {
            job.concurrency = Math.max(1, job.concurrency - 1);
            wait = Math.max(wait, 500 * 2 ** task.attempts++);
            shot[key] = 'idle';
            pending.unshift(task);
          } else if (/fetch failed|ECONNRESET|ETIMEDOUT|socket/i.test(String(error)) && task.attempts < 2) {
            wait = Math.max(wait, 1500 * ++task.attempts);
            shot[key] = 'idle';
            pending.unshift(task);
          } else {
            console.error('[remake]', phase, 'shot', shot.index + 1, 'failed:', error instanceof Error ? error.message : String(error));
            shot[key] = 'error';
            shot.errorCode = phase === 'keyframes' ? 'KEYFRAME_FAILED' : phase === 'tts' ? 'TTS_FAILED' : 'VIDEO_FAILED';
            const rawMsg = error instanceof Error ? error.message : '';
            const safeHint =
              /429|concurren|rate.limit|并发/i.test(rawMsg)
                ? 'Model rate-limited (concurrency limit). Please retry.'
                : /timed out|timeout/i.test(rawMsg)
                  ? 'Model generation timed out. Please retry.'
                  : /HTTP 4\d\d|HTTP 5\d\d|OpenDesign task (failed|expired)/i.test(rawMsg)
                    ? rawMsg.replace(/\/[^\s"')]+/g, '[path]').slice(0, 180)
                    : '';
            shot.error = safeHint || (phase === 'keyframes' ? 'Keyframe generation failed.' :
              phase === 'tts' ? 'Speech generation failed. Check the voice and TTS model.' : 'Video generation failed.');
            job.failedShotIndices.push(shot.index);
          }
        } finally {
          job.activeShotIndices = job.activeShotIndices.filter(i => i !== shot.index);
          await this.save(r);
        }
      }));
      if (settled.some(s => s.status === 'rejected')) throw new Error('Could not persist progress');
      await this.checkpoint(run);
      if (wait) await delay(wait, undefined, { signal: abort.signal });
    }
    if (job.failedShotIndices.length && job.kind !== 'render_full') throw new Error('Generation failed');
  }

  private async generate(run: Run, phase: Phase, shot: Shot) {
    const { record: r, abort, trackingCtx } = run;
    const signal = abort.signal;
    const resolve = (p: string) => this.store.resolveAssetAbsolutePath(r.projectId, p);
    const kind = phase === 'keyframes' ? 'image' : phase === 'tts' ? 'audio' : 'video';
    const requestedModel = r[`${kind}Model`];
    const trace = new GenerationTrace(this.tracker, {
      workId: r.projectId,
      nodeType: kind,
      caller: 'ui',
      runScope: 'workflow',
      ctx: trackingCtx,
    });
    let estimatedCostUsd: number | undefined;
    let result: MediaGenerationResult | undefined;
    try {
      if (kind === 'image') {
        let plan = keyframePlan(r, shot);
        let previous: Buffer | undefined;
        while (true) {
          const referenceImages: Array<string | Buffer> = await Promise.all(plan.paths.map(resolve));
          if (previous) referenceImages.splice(1, 0, previous);
          signal.throwIfAborted();
          result = await trace.run(() => this.providers.generateImage({
            model: r.imageModel, prompt: plan.prompt, aspectRatio: r.aspectRatio, referenceImages, signal,
          }));
          const cost = result.estimatedCostUsd;
          estimatedCostUsd = (estimatedCostUsd ?? 0) + cost;
          trace.batchCompleted(estimatedCostUsd);
          if (plan.next === null) break;
          previous = result.outputs[0]?.buffer;
          if (!previous?.length) throw invalidMedia();
          await this.serial('assets-' + r.projectId, () => this.charge(r, 'imageCalls', cost));
          plan = keyframePlan(r, shot, plan.next);
        }
      } else if (kind === 'audio') {
        if (!r.audioModel) throw new Error('No TTS provider');
        result = await trace.run(() => this.providers.generateAudio({
          model: r.audioModel, voice: r.voiceId || undefined, prompt: shot.dialogue, signal,
        }));
      } else {
        if (shot.keyframeStatus !== 'completed' || !shot.cloneFrameUrl) throw new Error('Missing generated frame');
        const image = await resolve(shot.cloneFrameUrl);
        signal.throwIfAborted();
        const preferredRes = /happywan/i.test(r.videoModel) ? undefined : /magi-2/i.test(r.videoModel) ? '1080p' : '720p';
        result = await trace.run(() => this.providers.generateVideo({
          model: r.videoModel, prompt: motionPrompt(r, shot), image,
          duration: duration(shot, r.videoModel), aspectRatio: r.aspectRatio, resolution: preferredRes, signal,
        }));
      }
      estimatedCostUsd ??= result.estimatedCostUsd;
      trace.move('save');
      await this.saveGenerated(r, shot, kind, result);
      trace.finish({
        model: result.modelId || requestedModel, modelProvider: result.providerId,
        estimatedCostUsd, outcome: 'success',
      });
    } catch (error) {
      trace.finish({
        model: result?.modelId || requestedModel, modelProvider: result?.providerId,
        estimatedCostUsd, outcome: signal.aborted ? 'cancelled' : 'failure', error,
      });
      throw error;
    }
  }

  private async saveGenerated(r: RecordV2, shot: Shot, kind: 'image' | 'audio' | 'video', result: MediaGenerationResult) {
    const resolve = (p: string) => this.store.resolveAssetAbsolutePath(r.projectId, p);
    // Once a provider returns, finish recording the paid output even if cancelled.
    const output = result.outputs[0];
    if (!output?.buffer.length) throw invalidMedia();
    const mime = output.mimeType || '';
    const ext = kind === 'video' ? '.mp4' : kind === 'image' ?
      (/jpe?g/.test(mime) ? '.jpg' : /webp/.test(mime) ? '.webp' : '.png') :
      (/wav/.test(mime) ? '.wav' : /mp4|m4a/.test(mime) ? '.m4a' : /ogg/.test(mime) ? '.ogg' : '.mp3');
    const model = result.modelId || r[`${kind}Model`];
    await temporary(async dir => {
      const filename = `remake-${kind}-${shot.index + 1}${ext}`;
      const file = path.join(dir, filename);
      await writeFile(file, output.buffer);
      await probeRemakeInput(file, kind);
      let normalized: string | undefined;
      if (kind === 'video') {
        normalized = path.join(dir, 'normalized.mp4');
        const audio = r.mode === 'swap_actor' ? await resolve(shot.origAudioUrl || shot.origClipUrl) : null;
        await stitchRemakeClips({
          clips: [{ file, durationSec: shot.durationSec, speech: shot.ttsAudioUrl ? await resolve(shot.ttsAudioUrl) : null }],
          originalAudio: r.originalAudio ? audio : null, width: r.width + r.width % 2, height: r.height + r.height % 2,
          output: normalized,
        });
      }
      await this.serial('assets-' + r.projectId, async () => {
        const opts = {
          filename, kind, model, source: 'generated', canvasId: r.canvasId,
          role: kind === 'image' ? 'first_frame' : kind === 'audio' ? 'voiceover' : 'clip',
        } as const;
        const asset = kind === 'video' && normalized ? await this.store.importAssetFile(r.projectId, normalized, opts) :
          await this.store.saveAssetBuffer(r.projectId, { ...opts, buffer: output.buffer });
        await this.charge(r, `${kind}Calls`, result.estimatedCostUsd);
        if (kind === 'image') {
          shot.cloneFrameUrl = asset.relativePath;
          shot.imageModelUsed = model;
        } else if (kind === 'audio') {
          shot.ttsAudioUrl = asset.relativePath;
          shot.audioModelUsed = model;
        } else {
          shot.cloneVideoUrl = asset.relativePath;
          shot.videoModelUsed = model;
          r.usage.totalVideoSec += duration(shot, r.videoModel);
        }
      });
    });
  }

  private async refreshPreview(r: RecordV2, shot: Shot) {
    if (!shot.cloneVideoUrl || (needsSpeech(r, shot) && !shot.ttsAudioUrl)) throw invalidMedia();
    const video = await this.store.resolveAssetAbsolutePath(r.projectId, shot.cloneVideoUrl);
    const speech = shot.ttsAudioUrl ? await this.store.resolveAssetAbsolutePath(r.projectId, shot.ttsAudioUrl) : null;
    await temporary(async dir => {
      const file = path.join(dir, 'preview.mp4');
      await remuxRemakeSpeech(video, speech, shot.durationSec, file);
      const preview = await this.store.importAssetFile(r.projectId, file, {
        filename: `remake-video-${shot.index + 1}.mp4`, kind: 'video', role: 'clip',
        source: 'generated', model: shot.videoModelUsed, canvasId: r.canvasId,
      });
      shot.cloneVideoUrl = preview.relativePath;
      delete shot.previewAudioDirty;
    });
  }

  private async stitch(run: Run) {
    const { job, record: r, abort, trackingCtx } = run;
    const resolve = (p: string) => this.store.resolveAssetAbsolutePath(r.projectId, p);
    job.phase = 'stitch';
    await this.save(r);
    const finishExport = this.tracker?.startExport({ workId: r.projectId, exportKind: 'video_stitch', ctx: trackingCtx });
    try {
      await temporary(async dir => {
        const clips = await Promise.all(r.shots.map(async s => {
          const file = s.keepOriginal ? s.origClipUrl : s.cloneVideoUrl;
          if (!file || (!s.keepOriginal && s.videoStatus !== 'completed')) throw invalidMedia();
          if (needsSpeech(r, s) && !s.ttsAudioUrl) throw invalidMedia();
          return { file: await resolve(file), durationSec: s.durationSec,
            speech: needsSpeech(r, s) ? await resolve(s.ttsAudioUrl!) : null };
        }));
        const output = path.join(dir, 'final.mp4');
        await stitchRemakeClips({
          clips, output, width: r.width + r.width % 2, height: r.height + r.height % 2,
          originalAudio: r.mode === 'swap_actor' && r.originalAudio ? await resolve(r.originalAudio) : null,
        });
        await this.checkpoint(run);
        job.completedUnits++;
        job.phase = 'compare';
        await this.save(r);
        const compare = path.join(dir, 'compare-split.mp4');
        await buildSplitCompareVideo(await resolve(r.sourceVideoUrl), output, compare, {
          height: Math.min(r.height, r.aspectRatio === '16:9' ? 720 : 960), useCloneAudio: true,
        });
        await this.checkpoint(run);
        const save = async (file: string) => (await this.store.importAssetFile(r.projectId, file, {
          filename: path.basename(file), category: 'final', role: 'final', kind: 'video', source: 'generated',
          durationSec: r.durationSec, canvasId: r.canvasId,
        })).relativePath;
        const final = await save(output);
        const comparison = await save(compare);
        r.finalVideoUrl = final;
        r.compareVideoUrl = comparison;
        r.usage.reusedOriginalShots = r.shots.filter(s => s.keepOriginal).length;
        job.completedUnits++;
      });
      finishExport?.({ outcome: 'success', clipCount: r.shots.length, hasSubtitles: false });
    } catch (error) {
      finishExport?.({ outcome: abort.signal.aborted ? 'cancelled' : 'failure', clipCount: r.shots.length, hasSubtitles: false, error });
      throw error;
    }
  }
}
