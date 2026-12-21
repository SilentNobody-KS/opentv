export type RemakeMode = 'swap_actor' | 'rewrite_story';

export type RemakeCastSource = 'upload' | 'generated' | 'library';

export type RemakeLibraryKind = 'character' | 'image' | 'prop' | 'scene';

export type RemakeHorizontalPosition = 'left' | 'center' | 'right';

export interface RemakeFaceBox {
  /** Normalized coordinates (0..1) relative to shot frame width/height. */
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface RemakeRoleOccurrence {
  shotIndex: number;
  box: RemakeFaceBox;
  position: RemakeHorizontalPosition;
}

export interface RemakeDetectedRole {
  id: string;
  label: string;
  cropUrl: string;
  occurrences: RemakeRoleOccurrence[];
  shotIndices: number[];
  /** Null means keep the original person in the footage unchanged. */
  replacementCastId: string | null;
  source: 'auto' | 'manual';
}

export interface RemakeSample {
  id: string;
  title: string;
  titleEn: string;
  subtitle: string;
  subtitleEn: string;
  aspectRatio: '9:16' | '16:9';
  durationSec: number;
  coverUrl: string;
  videoUrl: string;
  previewCompareUrl?: string;
  defaultActorHint: string;
  defaultStoryPremise: string;
}

export interface RemakeLibraryItem {
  id: string;
  kind: RemakeLibraryKind;
  name: string;
  source: 'asset' | 'user' | 'official';
  imageUrl: string | null;
  prompt: string;
  projectId?: string;
  assetId?: string;
  materialId?: string;
}

export interface RemakeCastMember {
  id: string;
  name: string;
  description: string;
  photoUrl: string | null;
  source: RemakeCastSource;
  libraryItemId?: string;
  createdAt: string;
}

export type RemakeStageStatus = 'idle' | 'running' | 'completed' | 'error';

export type RemakeKeyframeStatus = RemakeStageStatus;
export type RemakeVideoStatus = RemakeStageStatus;
export type RemakeTtsStatus = RemakeStageStatus;

export interface RemakeStoryBeat {
  index: number;
  beatSummary: string;
  dialogue: string;
  visualPrompt: string;
  cameraMood: string;
}

export interface RemakeShotState extends RemakeStoryBeat {
  startSec: number;
  endSec: number;
  durationSec: number;
  origFrameUrl: string;
  origClipUrl: string;
  origAudioUrl: string | null;
  cloneFrameUrl: string | null;
  cloneVideoUrl: string | null;
  ttsAudioUrl: string | null;
  keepOriginal: boolean;
  keyframeStatus: RemakeKeyframeStatus;
  videoStatus: RemakeVideoStatus;
  ttsStatus: RemakeTtsStatus;
  errorCode?: string;
  error?: string;
  imageModelUsed?: string;
  videoModelUsed?: string;
  audioModelUsed?: string;
}

export type RemakeShotPatch = Partial<
  Pick<
    RemakeShotState,
    'keepOriginal' | 'beatSummary' | 'dialogue' | 'visualPrompt' | 'cameraMood'
  >
>;

export type RemakeJobKind =
  | 'deconstruct'
  | 'keyframes'
  | 'videos'
  | 'audition'
  | 'render_full';

export type RemakeJobStatus =
  | 'queued'
  | 'running'
  | 'pausing'
  | 'paused'
  | 'cancelling'
  | 'cancelled'
  | 'completed'
  | 'error';

export type RemakeJobPhase =
  | 'download'
  | 'detect'
  | 'extract'
  | 'rewrite'
  | 'tts'
  | 'keyframes'
  | 'videos'
  | 'stitch'
  | 'compare'
  | 'done';

export interface RemakeJob {
  id: string;
  projectId: string;
  kind: RemakeJobKind;
  status: RemakeJobStatus;
  phase: RemakeJobPhase;
  shotIndices: number[];
  activeShotIndices: number[];
  completedShotIndices: number[];
  failedShotIndices: number[];
  completedUnits: number;
  totalUnits: number;
  concurrency: number;
  etaSec: number | null;
  error?: string;
  createdAt: string;
  updatedAt: string;
}

export interface RemakeUsage {
  imageCalls: number;
  videoCalls: number;
  audioCalls: number;
  textCalls: number;
  totalVideoSec: number;
  reusedOriginalShots: number;
  knownEstimatedUsd: number;
  unknownCostCalls: number;
  estimatedUsd: number | null;
}

export interface RemakeEstimate {
  shotCount: number;
  activeShotCount: number;
  reusedOriginalCount: number;
  imageCalls: number;
  videoCalls: number;
  audioCalls: number;
  totalVideoSec: number;
  estimatedUsd: number | null;
  estimatedDurationSec: number;
  pricingNote: string;
}

export type RemakeSessionStatus =
  | 'processing'
  | 'deconstructed'
  | 'keyframes_ready'
  | 'audition_ready'
  | 'completed'
  | 'error';

export type RemakeFaceDetectionStatus = 'ready' | 'empty' | 'unavailable';

export interface RemakeSession {
  projectId: string;
  canvasId: string;
  title: string;
  mode: RemakeMode;
  aspectRatio: '9:16' | '16:9' | '1:1';
  durationSec: number;
  sourceKind: 'upload' | 'url' | 'sample';
  sourceUrlLabel?: string;
  sourceVideoUrl: string;
  actorPhotoUrl: string | null;
  cast: RemakeCastMember[];
  activeCastId: string | null;
  roles: RemakeDetectedRole[];
  faceDetectionStatus: RemakeFaceDetectionStatus;
  episodeNumber: number;
  seriesId: string | null;
  nextEpisodeCanvasId: string | null;
  actorPrompt: string;
  storyPremise: string;
  customTweak: string;
  voiceId: string | null;
  rewriteSource: 'llm' | 'template' | null;
  imageModel: string;
  videoModel: string;
  audioModel: string;
  shots: RemakeShotState[];
  finalVideoUrl: string | null;
  compareVideoUrl: string | null;
  job: RemakeJob | null;
  usage: RemakeUsage;
  estimate: RemakeEstimate;
  status: RemakeSessionStatus;
  revision: number;
  createdAt: string;
  updatedAt: string;
}

export interface RemakeCapabilities {
  urlDownloadSupported: boolean;
  ytDlpAvailable: boolean;
  ytDlpAutoSetup?: boolean;
  faceDetectionAvailable: boolean;
  maxUploadMb: number;
  maxDurationSec: number;
  maxShots: number;
  defaultVideoConcurrency: number;
  ttsAvailable: boolean;
  textRewriteAvailable: boolean;
  imageModel: string;
  videoModel: string;
  audioModel: string;
}

export const ADAPT_BEAT_STAGES = ['hook', 'setup', 'escalation', 'twist', 'climax', 'cliffhanger', 'resolution'] as const;
export type AdaptBeatStage = typeof ADAPT_BEAT_STAGES[number];

export interface AdaptCharacter {
  id: string;
  name: string;
  archetype: string;
  appearance: string;
  motivation: string;
  arc: string;
  portraitFrameIndex?: number;
}

export interface AdaptRelationship {
  from: string;
  to: string;
  label: string;
  tension: string;
}

export interface AdaptBeat {
  index: number;
  timeRange: string;
  durationSec: number;
  stage: AdaptBeatStage;
  summary: string;
  camera: string;
  emotion: string;
  keyLine?: string;
  frameUrl?: string;
}

export interface AdaptSuggestion {
  id: string;
  title: string;
  genreTag: string;
  hookPitch: string;
  characterShifts: string[];
  keptStructure: string;
  visualStyle: string;
  recommendedKind: 'short-drama' | 'comic-drama';
  recommendedVideoModel: string;
}

export interface AdaptAnalysis {
  id: string;
  sourceKind: 'url' | 'upload' | 'sample' | 'story';
  sourceTitle: string;
  sourceLabel?: string;
  sourceUrl?: string;
  sourceFingerprint?: string;
  evidence?: {
    version: number;
    ranges: { startSec: number; endSec: number }[];
    selectionReason?: string;
    adaptationFocus?: string;
    coverageMode?: 'video' | 'chapters' | 'frames';
    audioFallback?: 'unavailable' | 'failed' | 'no-track' | 'timeout' | 'incomplete' | 'truncated';
    sourceDurationSec: number;
    frameCount: number;
    captionCount: number;
    videoReader?: string;
    audioSent: boolean;
    reviewCount: number;
  };
  aspectRatio: '9:16' | '16:9' | '1:1';
  durationSec?: number;
  modelUsed: string;
  logline: string;
  viralFormula: {
    openingHook: string;
    coreConflict: string;
    turningPoint: string;
    pacingNote: string;
  };
  characters: AdaptCharacter[];
  relationships: AdaptRelationship[];
  beats: AdaptBeat[];
  suggestions: AdaptSuggestion[];
  contactSheetUrl?: string;
  createdAt: string;
}

export interface AdaptedCharacterSpec {
  id: string;
  name: string;
  role: string;
  sourceCharacterName?: string;
  description: string;
  visualPrompt: string;
  voiceStyle: string;
  libraryItemId?: string;
  photoUrl?: string;
}

export interface AdaptedSceneSpec {
  id: string;
  name: string;
  description: string;
  visualPrompt: string;
}

export interface AdaptedShotSpec {
  handoff?: 'continue' | 'reverse' | 'reset';
  lines?: import('./scene-dialogue.ts').SceneLine[];
  index: number;
  title: string;
  sceneId: string;
  characterIds: string[];
  durationSec: number;
  stage?: AdaptBeatStage;
  tensionScore?: number;
  camera: string;
  visualPrompt: string;
  motionPrompt: string;
  /** Optional direction for the boundary between this shot and the next. */
  cutToNext?: {
    kind: 'action' | 'reaction';
    leadOut: string;
    nextFrame: string;
    match: string;
  };
  dialogue: string;
  speakerName?: string;
}

export interface AdaptDraft {
  videoModelMode?: 'auto' | 'fixed';
  analysisId: string;
  runId?: string;
  revision?: number;
  suggestionId?: string;
  suggestionSnapshot?: AdaptSuggestion;
  genreTag: string;
  visualStyle: string;
  recommendedKind: 'short-drama' | 'comic-drama';
  recommendedVideoModel: string;
  aspectRatio: '9:16' | '16:9' | '1:1';
  adaptedTitle: string;
  logline: string;
  modelUsed: string;
  /** First-draft review only. Later user edits aren't automatically reviewed. */
  initialReviewReason?: 'truncated' | 'timeout' | 'malformed' | 'provider';
  initialReview?: 'passed' | 'revised' | 'invalid' | 'unavailable';
  characters: AdaptedCharacterSpec[];
  scenes: AdaptedSceneSpec[];
  shots: AdaptedShotSpec[];
  createdAt?: string;
  updatedAt?: string;
}

export interface AdaptWorkflowResult {
  videoModelMode?: 'auto' | 'fixed';
  autoFilmReview?: boolean;
  autoRetake?: boolean;
  directVideo?: boolean;
  runId?: string;
  imageModel?: string;
  videoModel?: string;
  audioModel?: string;
  audioSyncMode?: 'native' | 'tts';
  burnSubtitles?: boolean;
  projectId: string;
  canvasId: string;
  workspacePath: string;
  storyboardPath: string;
  adaptedTitle: string;
  logline: string;
  modelUsed: string;
  nodeCount: number;
  edgeCount: number;
  lockedCastCount: number;
  characters: AdaptedCharacterSpec[];
  scenes: AdaptedSceneSpec[];
  shots: (AdaptedShotSpec & { requestedDurationSec?: number })[];
  agentBrief: string;
}

export interface AdaptRunSummary {
  runId: string;
  adaptedTitle: string;
  genreTag: string;
  suggestionId?: string;
  stage: 'drafted' | 'ready';
  shotCount: number;
  projectId?: string;
  canvasId?: string;
  createdAt: string;
  updatedAt: string;
}

export interface AdaptSessionSummary {
  analysisId: string;
  sourceTitle: string;
  sourceKind: 'url' | 'upload' | 'sample' | 'story';
  sourceLabel?: string;
  sourceUrl?: string;
  aspectRatio: '9:16' | '16:9' | '1:1';
  coverUrl?: string;
  adaptedTitle?: string;
  stage: 'analyzed' | 'drafted' | 'ready';
  runCount: number;
  latestRunId?: string;
  projectId?: string;
  canvasId?: string;
  shotCount?: number;
  updatedAt: string;
}

export interface AdaptSessionDetail {
  analysis: AdaptAnalysis;
  draft: AdaptDraft | null;
  workflow: AdaptWorkflowResult | null;
  runs: AdaptRunSummary[];
  activeRunId: string | null;
}

export interface AdaptLookupResult {
  match: AdaptSessionSummary | null;
}
