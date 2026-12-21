import type {
  AdaptAnalysis,
  AdaptDraft,
  AdaptLookupResult,
  AdaptSessionDetail,
  AdaptSessionSummary,
  AdaptSuggestion,
  AdaptWorkflowResult,
  RemakeCapabilities,
  RemakeCastMember,
  RemakeDetectedRole,
  RemakeFaceBox,
  RemakeJob,
  RemakeLibraryItem,
  RemakeLibraryKind,
  RemakeMode,
  RemakeSample,
  RemakeSession,
  RemakeShotPatch,
  RemakeShotState,
} from '@shared/remake-types';
import { ApiError, apiRequest } from './client';
import { detectClientSurface, getTrackingRequestHeaders, shouldSuppressServerTracking } from '../tracking/tracert';

export interface CreateRemakeSessionInput {
  videoFile?: File;
  actorPhotoFile?: File;
  sampleId?: string;
  videoUrl?: string;
  mode?: RemakeMode;
  actorPrompt?: string;
  libraryItemId?: string;
  storyPremise?: string;
  customTweak?: string;
  title?: string;
  imageModel?: string;
  videoModel?: string;
  audioModel?: string;
  startSec?: number;
  endSec?: number;
}

export interface CreateRemakeSessionOptions {
  /** Reports the multipart upload fraction (0–1) while the request body is sent. */
  onUploadProgress?: (fraction: number) => void;
}

export interface SwapRemakeActorInput {
  actorPhotoFile?: File;
  libraryItemId?: string;
  actorPrompt?: string;
  customTweak?: string;
}

export interface UpdateRemakeSessionInput {
  mode?: RemakeMode;
  storyPremise?: string;
  customTweak?: string;
  actorPrompt?: string;
  voiceId?: string | null;
  imageModel?: string;
  videoModel?: string;
  audioModel?: string;
  /** Switches back to a lead that was already cast in this session. */
  activeCastId?: string;
}

export interface GenerateRemakeCastInput {
  description: string;
  name?: string;
  aspectRatio?: string;
  styleHint?: string;
  imageModel?: string;
}

export interface GenerateRemakeCastResult {
  member: RemakeCastMember;
  item: RemakeLibraryItem;
  modelUsed: string;
}

export interface RemakeSessionResult {
  session: RemakeSession;
  job: RemakeJob | null;
}

export interface AddManualRoleInput {
  shotIndex: number;
  box: RemakeFaceBox;
  label?: string;
}

export interface PatchRemakeRoleInput {
  actorPhotoFile?: File;
  libraryItemId?: string;
  actorPrompt?: string;
  /** Explicit null keeps the original person in the footage (restores the role). */
  replacementCastId?: string | null;
  label?: string;
  shotIndices?: number[];
}

export interface RemakeRoleResult {
  session: RemakeSession;
  role: RemakeDetectedRole;
}

export interface AnalyzeReferenceRequest {
  previewId?: string;
  videoFile?: File;
  sampleId?: string;
  videoUrl?: string;
  storyText?: string;
  title?: string;
  startSec?: number;
  endSec?: number;
  aspectRatio?: '9:16' | '16:9' | '1:1';
  /** SHA-256 of `videoFile`, so the server can recognise a source it already broke down. */
  fileHash?: string;
  /** Break the source down again even when an identical one is already stored. */
  force?: boolean;
}

export interface AnalyzeReferenceResult {
  analysis: AdaptAnalysis;
  /** True when the server returned a stored breakdown instead of running a new one. */
  reused: boolean;
}

export interface AdaptLinkPreview {
  id: string;
  title: string;
  durationSec: number;
  cover?: string;
}

export interface AdaptLookupRequest {
  videoUrl?: string;
  sampleId?: string;
  storyText?: string;
  fileHash?: string;
  startSec?: number;
  endSec?: number;
}

export interface DraftAdaptScriptRequest {
  videoModelMode?: 'auto' | 'fixed';
  analysisId: string;
  videoModel?: string;
  suggestionId?: string;
  useCustomOnly?: boolean;
  customDirection?: string;
  targetStyle?: string;
  shotCount?: number | 'auto';
  aspectRatio?: '9:16' | '16:9' | '1:1';
}

export interface RegenerateSuggestionsRequest {
  excludeTitles?: string[];
  preferenceHint?: string;
}

export type AdaptAudioSyncMode = 'native' | 'tts';

export interface BuildAdaptWorkflowRequest {
  videoModelMode?: 'auto' | 'fixed';
  autoFilmReview?: boolean;
  autoRetake?: boolean;
  directVideo?: boolean;
  analysisId: string;
  /** The adaptation this build belongs to; a build never touches the source's other adaptations. */
  runId?: string;
  suggestionId?: string;
  customDirection?: string;
  targetStyle?: string;
  shotCount?: number;
  aspectRatio?: '9:16' | '16:9' | '1:1';
  imageModel?: string;
  videoModel?: string;
  audioModel?: string;
  audioSyncMode?: AdaptAudioSyncMode;
  burnSubtitles?: boolean;
  draft?: AdaptDraft;
}

export interface RemakeLibraryResult {
  items: RemakeLibraryItem[];
  total: number;
}

export interface RewriteRemakeStoryResult {
  session: RemakeSession;
  source: 'llm' | 'template';
  warning?: string;
}

export interface PatchRemakeShotResult {
  session: RemakeSession;
  shot: RemakeShotState;
}

const SESSIONS_URL = '/api/remake/sessions';

function sessionUrl(projectId: string, suffix = ''): string {
  return `${SESSIONS_URL}/${encodeURIComponent(projectId)}${suffix}`;
}

function parseBody(text: string): unknown {
  if (!text) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

function toApiError(status: number, parsed: unknown): ApiError {
  const message =
    typeof parsed === 'object' && parsed !== null && 'error' in parsed
      ? String((parsed as { error: unknown }).error)
      : `HTTP ${status}`;
  return new ApiError(message, status, parsed);
}

function remakeTrackingHeaders(): Record<string, string> {
  const surface = detectClientSurface();
  const suppressTracking = shouldSuppressServerTracking();
  return {
    ...(surface === 'desktop' ? { 'X-OpenTV-Surface': 'desktop' } : {}),
    ...(suppressTracking ? { 'X-OpenTV-DNT': '1' } : getTrackingRequestHeaders()),
  };
}

async function request<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    ...init,
    headers: {
      ...(init?.body instanceof FormData || !init?.body ? {} : { 'Content-Type': 'application/json' }),
      ...remakeTrackingHeaders(),
      ...(init?.headers ?? {}),
    },
  });
  const parsed = parseBody(await res.text());
  if (!res.ok) throw toApiError(res.status, parsed);
  return parsed as T;
}

function postJson<T>(url: string, body: unknown, method: 'POST' | 'PATCH' = 'POST'): Promise<T> {
  return request<T>(url, { method, body: JSON.stringify(body ?? {}) });
}

/** fetch() cannot report request-body progress, so large video uploads go through XHR. */
function uploadForm<T>(url: string, form: FormData, onProgress?: (fraction: number) => void): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', url);
    for (const [key, value] of Object.entries(remakeTrackingHeaders())) {
      xhr.setRequestHeader(key, value);
    }
    xhr.upload.onprogress = (evt) => {
      if (evt.lengthComputable && evt.total > 0) onProgress?.(evt.loaded / evt.total);
    };
    xhr.onload = () => {
      const parsed = parseBody(xhr.responseText);
      if (xhr.status >= 200 && xhr.status < 300) {
        resolve(parsed as T);
      } else {
        reject(toApiError(xhr.status, parsed));
      }
    };
    xhr.onerror = () => reject(new ApiError('Network error', 0));
    xhr.onabort = () => reject(new ApiError('Upload aborted', 0));
    xhr.send(form);
  });
}

function compact<T extends Record<string, unknown>>(value: T): Partial<T> {
  const out: Partial<T> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (entry === undefined || entry === '') continue;
    (out as Record<string, unknown>)[key] = entry;
  }
  return out;
}

function normalizeResult(data: { session: RemakeSession; job?: RemakeJob | null }): RemakeSessionResult {
  return { session: data.session, job: data.job ?? data.session.job ?? null };
}

const adaptBase = '/api/remake/adapt';

export const remakeApi = {
  async getCapabilities(): Promise<RemakeCapabilities> {
    const data = await request<{ capabilities: RemakeCapabilities }>('/api/remake/capabilities');
    return data.capabilities;
  },

  async listSamples(): Promise<RemakeSample[]> {
    const data = await request<{ samples: RemakeSample[] }>('/api/remake/samples');
    return data.samples ?? [];
  },

  async listLibrary(
    params: { kind?: RemakeLibraryKind; q?: string } = {},
    signal?: AbortSignal,
  ): Promise<RemakeLibraryResult> {
    const query = new URLSearchParams();
    if (params.kind) query.set('kind', params.kind);
    if (params.q?.trim()) query.set('q', params.q.trim());
    const suffix = query.toString();
    const data = await request<Partial<RemakeLibraryResult>>(
      `/api/remake/library${suffix ? `?${suffix}` : ''}`,
      { signal },
    );
    const items = data.items ?? [];
    return { items, total: data.total ?? items.length };
  },

  generateCast(input: GenerateRemakeCastInput): Promise<GenerateRemakeCastResult> {
    return postJson<GenerateRemakeCastResult>('/api/remake/cast/generate', compact({ ...input }));
  },

  async listSessions(): Promise<RemakeSession[]> {
    const data = await request<{ sessions: RemakeSession[] }>(SESSIONS_URL);
    return data.sessions ?? [];
  },

  async createSession(
    input: CreateRemakeSessionInput,
    options: CreateRemakeSessionOptions = {},
  ): Promise<RemakeSessionResult> {
    const fields = compact({
      sampleId: input.sampleId,
      videoUrl: input.videoUrl,
      mode: input.mode,
      actorPrompt: input.actorPrompt,
      libraryItemId: input.libraryItemId,
      storyPremise: input.storyPremise,
      customTweak: input.customTweak,
      title: input.title,
      imageModel: input.imageModel,
      videoModel: input.videoModel,
      audioModel: input.audioModel,
      startSec: input.startSec,
      endSec: input.endSec,
    });

    if (input.videoFile || input.actorPhotoFile) {
      const form = new FormData();
      if (input.videoFile) form.append('video', input.videoFile);
      if (input.actorPhotoFile) form.append('actorPhoto', input.actorPhotoFile);
      for (const [key, value] of Object.entries(fields)) form.append(key, String(value));
      const data = await uploadForm<{ session: RemakeSession; job?: RemakeJob | null }>(
        SESSIONS_URL,
        form,
        options.onUploadProgress,
      );
      return normalizeResult(data);
    }

    return normalizeResult(
      await postJson<{ session: RemakeSession; job?: RemakeJob | null }>(SESSIONS_URL, fields),
    );
  },

  async getSession(projectId: string, signal?: AbortSignal): Promise<RemakeSession> {
    const data = await request<{ session: RemakeSession }>(sessionUrl(projectId), { signal });
    return data.session;
  },

  async updateSession(projectId: string, patch: UpdateRemakeSessionInput): Promise<RemakeSession> {
    const data = await postJson<{ session: RemakeSession }>(sessionUrl(projectId), patch, 'PATCH');
    return data.session;
  },

  async addManualRole(projectId: string, input: AddManualRoleInput): Promise<RemakeRoleResult> {
    return postJson<RemakeRoleResult>(
      sessionUrl(projectId, '/roles/manual'),
      compact({ shotIndex: input.shotIndex, box: input.box, label: input.label }),
    );
  },

  async patchRole(
    projectId: string,
    roleId: string,
    input: PatchRemakeRoleInput,
  ): Promise<RemakeRoleResult> {
    const url = sessionUrl(projectId, `/roles/${encodeURIComponent(roleId)}`);
    if (input.actorPhotoFile) {
      const form = new FormData();
      form.append('actorPhoto', input.actorPhotoFile);
      if (input.label) form.append('label', input.label);
      if (input.actorPrompt) form.append('actorPrompt', input.actorPrompt);
      return request<RemakeRoleResult>(url, { method: 'PATCH', body: form });
    }
    return postJson<RemakeRoleResult>(
      url,
      compact({
        libraryItemId: input.libraryItemId,
        actorPrompt: input.actorPrompt,
        replacementCastId: input.replacementCastId,
        label: input.label,
        shotIndices: input.shotIndices,
      }),
      'PATCH',
    );
  },

  async mergeRoles(
    projectId: string,
    sourceRoleId: string,
    targetRoleId: string,
  ): Promise<RemakeSession> {
    const data = await postJson<{ session: RemakeSession }>(sessionUrl(projectId, '/roles/merge'), {
      sourceRoleId,
      targetRoleId,
    });
    return data.session;
  },

  async deleteRole(projectId: string, roleId: string): Promise<RemakeSession> {
    const data = await request<{ session: RemakeSession }>(
      sessionUrl(projectId, `/roles/${encodeURIComponent(roleId)}`),
      { method: 'DELETE' },
    );
    return data.session;
  },

  async swapActor(projectId: string, input: SwapRemakeActorInput): Promise<RemakeSession> {
    const url = sessionUrl(projectId, '/swap-actor');
    if (input.actorPhotoFile) {
      const form = new FormData();
      form.append('actorPhoto', input.actorPhotoFile);
      if (input.actorPrompt) form.append('actorPrompt', input.actorPrompt);
      if (input.customTweak) form.append('customTweak', input.customTweak);
      const data = await request<{ session: RemakeSession }>(url, { method: 'POST', body: form });
      return data.session;
    }
    const data = await postJson<{ session: RemakeSession }>(
      url,
      compact({
        libraryItemId: input.libraryItemId,
        actorPrompt: input.actorPrompt,
        customTweak: input.customTweak,
      }),
    );
    return data.session;
  },

  rewriteStory(
    projectId: string,
    input: { storyPremise: string; customTweak?: string },
  ): Promise<RewriteRemakeStoryResult> {
    return postJson<RewriteRemakeStoryResult>(sessionUrl(projectId, '/rewrite-story'), compact({ ...input }));
  },

  patchShot(projectId: string, index: number, patch: RemakeShotPatch): Promise<PatchRemakeShotResult> {
    return postJson<PatchRemakeShotResult>(sessionUrl(projectId, `/shots/${index}`), patch, 'PATCH');
  },

  async generateKeyframes(
    projectId: string,
    opts: { shotIndex?: number; force?: boolean } = {},
  ): Promise<RemakeSessionResult> {
    return normalizeResult(
      await postJson(sessionUrl(projectId, '/keyframes'), {
        ...(typeof opts.shotIndex === 'number' ? { shotIndex: opts.shotIndex } : {}),
        ...(opts.force ? { force: true } : {}),
      }),
    );
  },

  async audition(projectId: string, shotIndex?: number): Promise<RemakeSessionResult> {
    return normalizeResult(
      await postJson(
        sessionUrl(projectId, '/audition'),
        typeof shotIndex === 'number' ? { shotIndex } : {},
      ),
    );
  },

  async renderFull(projectId: string, opts: { force?: boolean } = {}): Promise<RemakeSessionResult> {
    return normalizeResult(
      await postJson(sessionUrl(projectId, '/render-full'), opts.force ? { force: true } : {}),
    );
  },

  async pauseJob(projectId: string, jobId: string): Promise<RemakeSessionResult> {
    return normalizeResult(
      await postJson(sessionUrl(projectId, `/jobs/${encodeURIComponent(jobId)}/pause`), {}),
    );
  },

  async resumeJob(projectId: string, jobId: string): Promise<RemakeSessionResult> {
    return normalizeResult(
      await postJson(sessionUrl(projectId, `/jobs/${encodeURIComponent(jobId)}/resume`), {}),
    );
  },

  async cancelJob(projectId: string, jobId: string): Promise<RemakeSessionResult> {
    return normalizeResult(
      await postJson(sessionUrl(projectId, `/jobs/${encodeURIComponent(jobId)}/cancel`), {}),
    );
  },

  async listAdaptSessions(): Promise<AdaptSessionSummary[]> {
    const data = await request<{ sessions: AdaptSessionSummary[] }>('/api/remake/adapt/sessions');
    return data.sessions ?? [];
  },

  /** Without `runId` the server opens the most recently updated adaptation of this source. */
  async getAdaptSession(analysisId: string, runId?: string): Promise<AdaptSessionDetail> {
    const query = runId ? `?runId=${encodeURIComponent(runId)}` : '';
    const data = await request<AdaptSessionDetail>(
      `/api/remake/adapt/${encodeURIComponent(analysisId)}${query}`,
    );
    return { ...data, runs: data.runs ?? [], activeRunId: data.activeRunId ?? null };
  },

  previewAdaptLink: (videoUrl: string, signal: AbortSignal) =>
    apiRequest<AdaptLinkPreview>(adaptBase + '/link-preview', {
      method: 'POST', body: JSON.stringify({ videoUrl }), signal,
    }),
  releaseAdaptLink: (id: string) =>
    apiRequest<void>(adaptBase + '/link-preview/' + encodeURIComponent(id), { method: 'DELETE' }),

  async lookupAdaptSource(input: AdaptLookupRequest, signal?: AbortSignal): Promise<AdaptLookupResult> {
    const data = await request<AdaptLookupResult>(adaptBase + '/lookup', {
      method: 'POST',
      body: JSON.stringify(compact({ ...input })),
      signal,
    });
    return { match: data.match ?? null };
  },

  async saveAdaptDraft(analysisId: string, draft: AdaptDraft): Promise<AdaptDraft> {
    const data = await postJson<{ draft: AdaptDraft }>(
      `/api/remake/adapt/${encodeURIComponent(analysisId)}/draft`,
      draft as unknown as Record<string, unknown>,
      'PATCH',
    );
    return data.draft;
  },

  async duplicateAdaptRun(analysisId: string, runId: string): Promise<AdaptDraft> {
    const data = await postJson<{ draft: AdaptDraft }>(
      `/api/remake/adapt/${encodeURIComponent(analysisId)}/runs/${encodeURIComponent(runId)}/duplicate`,
      {},
    );
    return data.draft;
  },

  async analyzeReference(
    input: AnalyzeReferenceRequest,
    options?: CreateRemakeSessionOptions,
  ): Promise<AnalyzeReferenceResult> {
    if (input.videoFile) {
      const form = new FormData();
      form.append('video', input.videoFile);
      if (input.title) form.append('title', input.title);
      if (input.startSec !== undefined) form.append('startSec', String(input.startSec));
      if (input.endSec !== undefined) form.append('endSec', String(input.endSec));
      if (input.aspectRatio) form.append('aspectRatio', input.aspectRatio);
      if (input.fileHash) form.append('fileHash', input.fileHash);
      if (input.force) form.append('force', 'true');
      const data = await uploadForm<{ analysis: AdaptAnalysis; reused?: boolean }>(
        '/api/remake/adapt/analyze',
        form,
        options?.onUploadProgress,
      );
      return { analysis: data.analysis, reused: Boolean(data.reused) };
    }
    const { videoFile: _unused, force, ...rest } = input;
    const data = await postJson<{ analysis: AdaptAnalysis; reused?: boolean }>(
      '/api/remake/adapt/analyze',
      compact({ ...rest, force: force || undefined }),
    );
    return { analysis: data.analysis, reused: Boolean(data.reused) };
  },

  async regenerateAdaptSuggestions(
    analysisId: string,
    input: RegenerateSuggestionsRequest = {},
  ): Promise<{ suggestions: AdaptSuggestion[]; modelUsed: string }> {
    return postJson<{ suggestions: AdaptSuggestion[]; modelUsed: string }>(
      `/api/remake/adapt/${encodeURIComponent(analysisId)}/regenerate-suggestions`,
      compact(input as Record<string, unknown>),
    );
  },

  async draftAdaptScript(input: DraftAdaptScriptRequest): Promise<AdaptDraft> {
    const data = await postJson<{ draft: AdaptDraft }>(
      '/api/remake/adapt/draft-script',
      compact(input as unknown as Record<string, unknown>),
    );
    return data.draft;
  },

  async replanAdaptDraft(input: { analysisId: string; runId: string; videoModel: string; draft: AdaptDraft }) {
    const data = await postJson<{ draft: AdaptDraft }>('/api/remake/adapt/replan', input);
    return data.draft;
  },

  async uploadAdaptCastImage(analysisId: string, file: File): Promise<{ photoUrl: string }> {
    const form = new FormData();
    form.append('file', file);
    return uploadForm<{ photoUrl: string }>(
      `/api/remake/adapt/${encodeURIComponent(analysisId)}/upload-cast`,
      form,
    );
  },

  async reviseAdaptShot(input: { analysisId: string; runId: string; index: number; note?: string }) {
    const result = await postJson<{ proposal: { summary: string; action: string; prompt: string } }>(
      '/api/remake/adapt/revise-shot', compact(input),
    );
    return result.proposal;
  },

  async buildAdaptWorkflow(input: BuildAdaptWorkflowRequest): Promise<AdaptWorkflowResult> {
    const data = await postJson<{ workflow: AdaptWorkflowResult }>(
      '/api/remake/adapt/build-workflow',
      compact(input as unknown as Record<string, unknown>),
    );
    return data.workflow;
  },
};

// ---------------------------------------------------------------------------
// Session view helpers shared by the remake components
// ---------------------------------------------------------------------------

/** Job states that still change on their own, so the client keeps polling. */
export function isRemakeJobActive(job: RemakeJob | null | undefined): boolean {
  if (!job) return false;
  return (
    job.status === 'queued' ||
    job.status === 'running' ||
    job.status === 'pausing' ||
    job.status === 'cancelling'
  );
}

/** A job that has not reached a terminal state blocks new generation requests. */
export function isRemakeJobBlocking(job: RemakeJob | null | undefined): boolean {
  return isRemakeJobActive(job) || job?.status === 'paused';
}

export function remakeErrorCode(err: unknown): string | null {
  if (!(err instanceof ApiError) || typeof err.body !== 'object' || err.body === null) return null;
  const code = (err.body as { code?: unknown }).code;
  return typeof code === 'string' ? code : null;
}

/**
 * Server messages are English only. `codeMessages` maps the stable error codes to
 * localized copy (plus a `network` entry for requests that never reached the server).
 */
export function remakeErrorMessage(
  err: unknown,
  fallback: string,
  codeMessages?: Readonly<Record<string, string>>,
): string {
  const code = remakeErrorCode(err);
  if (code && codeMessages && Object.hasOwn(codeMessages, code)) return codeMessages[code];
  const unreachable = (err instanceof ApiError && err.status === 0) || err instanceof TypeError;
  if (unreachable) return codeMessages?.network ?? fallback;
  if (err instanceof Error && err.message) return err.message;
  return fallback;
}

/**
 * Regenerated media keeps its URL, and the per-document image cache ignores HTTP
 * cache headers, so a changing key is the only way to show the new file.
 */
export function withMediaKey(url: string | null | undefined, key: number | string): string | undefined {
  if (!url) return undefined;
  return `${url}${url.includes('?') ? '&' : '?'}v=${encodeURIComponent(String(key))}`;
}

export function formatCopy(template: string, values: Record<string, string | number>): string {
  return template.replace(/\{(\w+)\}/g, (match, key: string) =>
    key in values ? String(values[key]) : match,
  );
}

export function formatTimecode(startSec: number, endSec: number): string {
  return `${startSec.toFixed(1)}s–${endSec.toFixed(1)}s`;
}

export function formatClock(totalSec: number): string {
  const safe = Number.isFinite(totalSec) && totalSec > 0 ? Math.floor(totalSec) : 0;
  const hours = Math.floor(safe / 3600);
  const minutes = Math.floor((safe % 3600) / 60);
  const seconds = safe % 60;
  if (hours > 0) {
    return `${hours}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
  }
  return `${minutes}:${String(seconds).padStart(2, '0')}`;
}

export function formatFileSize(bytes: number): string {
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
