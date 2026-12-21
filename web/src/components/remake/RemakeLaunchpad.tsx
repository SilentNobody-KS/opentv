import { useEffect, useId, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import Check from 'open-design-ui/icons/check-line';
import ChevronDown from 'open-design-ui/icons/arrow-down-s-line';
import Clock from 'open-design-ui/icons/time-line';
import Film from 'open-design-ui/icons/film-line';
import Link2 from 'open-design-ui/icons/link';
import PenLine from 'open-design-ui/icons/edit-line';
import Repeat2 from 'open-design-ui/icons/repeat-2-line';
import Upload from 'open-design-ui/icons/upload-line';
import UserRound from 'open-design-ui/icons/user-line';
import { Alert } from 'open-design-ui/alert';
import { Button } from 'open-design-ui/button';
import { Slider } from 'open-design-ui/slider';
import { Tabs, TabsIndicator, TabsList, TabsTrigger } from 'open-design-ui/tabs';
import type { RemakeCapabilities, RemakeMode, RemakeSample, RemakeSession } from '@shared/remake-types';
import {
  formatClock,
  formatCopy,
  formatFileSize,
  remakeApi,
  remakeErrorMessage,
  type CreateRemakeSessionInput,
  type RemakeSessionResult,
} from '../../api/remake';
import { useAppStore } from '../../store/useAppStore';
import { useI18n } from '../../store/useI18n';
import { trackUiClick } from '../../tracking/tracert';
import { SelectDropdown } from '../common/SelectDropdown';
import {
  CastStudioCard,
  Dropzone,
  castDisplayName,
  castImageUrl,
  castRequestFields,
  type CastSelection,
} from './CastStudioCard';
import './remake.css';

type SourceTab = 'upload' | 'link' | 'sample';
type LinkPlatform = 'douyin' | 'bilibili' | 'youtube' | 'xiaohongshu' | 'tiktok' | 'direct' | 'other';
type LoadStatus = 'loading' | 'ready' | 'error';
type SubmitPhase = 'idle' | 'uploading' | 'fetching' | 'creating';

interface PickedVideo {
  file: File;
  previewUrl: string;
  /** Stays null while probing, and when the browser cannot decode the file. */
  durationSec: number | null;
  ratio: number | null;
  poster?: string;
  previewable: boolean;
}

interface ParsedLink {
  url: string;
  host: string;
  platform: LinkPlatform;
}

const VIDEO_ACCEPT = 'video/mp4,video/quicktime,video/webm,.mp4,.mov,.webm,.m4v,.mkv';
const VIDEO_EXTENSION = /\.(mp4|mov|webm|m4v|mkv)$/i;
const DEFAULT_MAX_UPLOAD_MB = 500;
const DEFAULT_MAX_DURATION_SEC = 180;
/** Page links on these platforms are resolved by yt-dlp on the server. */
const YT_DLP_PLATFORMS: ReadonlySet<LinkPlatform> = new Set(['douyin', 'bilibili', 'youtube', 'xiaohongshu', 'tiktok']);

/** Share text from Douyin or Xiaohongshu wraps the URL in a sentence, so take the first URL found. */
function parseLink(raw: string): ParsedLink | null {
  const match = raw.match(/https?:\/\/[^\s"'<>，。；！）】]+/i);
  if (!match) return null;
  let url: URL;
  try {
    url = new URL(match[0]);
  } catch {
    return null;
  }
  const host = url.hostname.toLowerCase().replace(/^www\./, '');
  const onHost = (pattern: RegExp) => pattern.test(host);
  let platform: LinkPlatform = 'other';
  if (VIDEO_EXTENSION.test(url.pathname)) platform = 'direct';
  else if (onHost(/(^|\.)(douyin|iesdouyin)\.com$/)) platform = 'douyin';
  else if (onHost(/(^|\.)(bilibili\.com|b23\.tv)$/)) platform = 'bilibili';
  else if (onHost(/(^|\.)(youtube\.com|youtu\.be)$/)) platform = 'youtube';
  else if (onHost(/(^|\.)(xiaohongshu\.com|xhslink\.com)$/)) platform = 'xiaohongshu';
  else if (onHost(/(^|\.)tiktok\.com$/)) platform = 'tiktok';
  return { url: url.toString(), host, platform };
}

type VideoProbe = { durationSec: number; ratio: number; poster?: string };

function probeVideo(url: string): Promise<VideoProbe | null> {
  return new Promise((resolve) => {
    const video = document.createElement('video');
    video.muted = true;
    let metadata: VideoProbe | null = null;
    const finish = () => {
      window.clearTimeout(timer);
      video.onloadedmetadata = video.onloadeddata = video.onerror = null;
      video.removeAttribute('src');
      video.load();
      resolve(metadata);
    };
    const timer = window.setTimeout(finish, 8000);
    video.onloadedmetadata = () => {
      if (Number.isFinite(video.duration) && video.videoWidth > 0 && video.videoHeight > 0) {
        metadata = { durationSec: video.duration, ratio: video.videoWidth / video.videoHeight };
      } else {
        finish();
      }
    };
    // Uploads are still blob URLs. Reuse the one probe for both static previews.
    video.onloadeddata = () => {
      try {
        if (!metadata) return;
        const canvas = document.createElement('canvas');
        const scale = Math.min(1, 480 / Math.max(video.videoWidth, video.videoHeight));
        canvas.width = Math.max(1, Math.round(video.videoWidth * scale));
        canvas.height = Math.max(1, Math.round(video.videoHeight * scale));
        const ctx = canvas.getContext('2d');
        if (!ctx) return;
        ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
        metadata.poster = canvas.toDataURL('image/jpeg', 0.8);
      } catch {
        // Keep the measured duration even if the frame cannot be drawn.
      } finally {
        finish();
      }
    };
    video.onerror = finish;
    video.src = url;
  });
}

function Step({
  index,
  title,
  hint,
  children,
}: {
  index: string;
  title: string;
  hint: string;
  children: ReactNode;
}) {
  return (
    <section className="rmk-step">
      <span className="rmk-step-index" aria-hidden="true">
        {index}
      </span>
      <div className="rmk-step-main">
        <div className="rmk-step-head">
          <h2 className="rmk-step-title">{title}</h2>
          <p className="rmk-step-hint">{hint}</p>
        </div>
        {children}
      </div>
    </section>
  );
}

function SampleCard({
  sample,
  title,
  subtitle,
  durationLabel,
  selected,
  disabled,
  onSelect,
}: {
  sample: RemakeSample;
  title: string;
  subtitle: string;
  durationLabel: string;
  selected: boolean;
  disabled: boolean;
  onSelect: () => void;
}) {
  const [playing, setPlaying] = useState(false);
  const play = () => setPlaying(true);
  const stop = () => setPlaying(false);

  return (
    <Button
      type="button"
      variant="plain"
      className="rmk-sample"
      aria-pressed={selected}
      disabled={disabled}
      onClick={onSelect}
      onMouseEnter={play}
      onMouseLeave={stop}
      onFocus={play}
      onBlur={stop}
      data-testid={`remake-sample-${sample.id}`}
    >
      <span className="rmk-sample-poster">
        <img className="rmk-ambient" src={sample.coverUrl} alt="" aria-hidden="true" />
        {playing ? (
          <video className="rmk-sample-media" src={sample.videoUrl} poster={sample.coverUrl} muted loop playsInline autoPlay />
        ) : (
          <img className="rmk-sample-media" src={sample.coverUrl} alt="" loading="lazy" decoding="async" />
        )}
        <span className="rmk-sample-pills">
          <span className="rmk-media-pill">{sample.aspectRatio}</span>
          <span className="rmk-media-pill">{durationLabel}</span>
        </span>
        {selected && (
          <span className="rmk-check" aria-hidden="true">
            <Check size={13} />
          </span>
        )}
      </span>
      <span className="rmk-sample-meta">
        <span className="rmk-sample-title">{title}</span>
        <span className="rmk-sample-sub">{subtitle}</span>
      </span>
    </Button>
  );
}

export interface RemakeLaunchpadProps {
  onCreated: (result: RemakeSessionResult) => void;
  onOpenSession: (session: RemakeSession) => void;
}

export function RemakeLaunchpad({ onCreated, onOpenSession }: RemakeLaunchpadProps) {
  const t = useI18n();
  const l = t.remake.launch;
  const locale = useAppStore((s) => s.locale);
  const models = useAppStore((s) => s.models);
  const isZh = locale === 'zh-CN';
  const premiseId = useId();

  const [capabilities, setCapabilities] = useState<{ status: LoadStatus; value: RemakeCapabilities | null }>({
    status: 'loading',
    value: null,
  });
  const [samples, setSamples] = useState<{ status: LoadStatus; items: RemakeSample[] }>({
    status: 'loading',
    items: [],
  });
  const [recent, setRecent] = useState<RemakeSession[]>([]);
  const [loadKey, setLoadKey] = useState(0);

  const [sourceTab, setSourceTab] = useState<SourceTab>('upload');
  const [video, setVideo] = useState<PickedVideo | null>(null);
  const [videoError, setVideoError] = useState<string | null>(null);
  const [link, setLink] = useState('');
  const [sampleId, setSampleId] = useState<string | null>(null);

  const [cast, setCast] = useState<CastSelection | null>(null);
  const [mode, setMode] = useState<RemakeMode>('swap_actor');
  const [clipStartSec, setClipStartSec] = useState(0);
  const [clipStartText, setClipStartText] = useState('00:00');
  const [clipLimitSec, setClipLimitSec] = useState<30 | 60 | 180>(60);
  const [premise, setPremise] = useState('');
  const [modelsOpen, setModelsOpen] = useState(false);
  const [imageModel, setImageModel] = useState('');
  const [videoModel, setVideoModel] = useState('');
  const [audioModel, setAudioModel] = useState('');

  const [submit, setSubmit] = useState<{ phase: SubmitPhase; percent: number }>({ phase: 'idle', percent: 0 });
  const [submitError, setSubmitError] = useState<string | null>(null);

  const videoInputRef = useRef<HTMLInputElement | null>(null);
  const videoUrlRef = useRef<string | null>(null);
  const aliveRef = useRef(true);

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
      if (videoUrlRef.current) URL.revokeObjectURL(videoUrlRef.current);
      videoUrlRef.current = null;
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    setCapabilities((prev) => ({ ...prev, status: 'loading' }));
    setSamples((prev) => ({ ...prev, status: 'loading' }));
    remakeApi.getCapabilities().then(
      (value) => {
        if (cancelled) return;
        setCapabilities({ status: 'ready', value });
        setImageModel((prev) => prev || value.imageModel || '');
        setVideoModel((prev) => prev || value.videoModel || '');
        setAudioModel((prev) => prev || value.audioModel || '');
      },
      () => !cancelled && setCapabilities({ status: 'error', value: null }),
    );
    remakeApi.listSamples().then(
      (items) => !cancelled && setSamples({ status: 'ready', items }),
      () => !cancelled && setSamples({ status: 'error', items: [] }),
    );
    remakeApi.listSessions().then(
      (items) => !cancelled && setRecent(items),
      () => undefined,
    );
    return () => {
      cancelled = true;
    };
  }, [loadKey]);

  const caps = capabilities.value;
  const maxUploadMb = caps?.maxUploadMb ?? DEFAULT_MAX_UPLOAD_MB;
  const maxDurationSec = caps?.maxDurationSec ?? DEFAULT_MAX_DURATION_SEC;
  const busy = submit.phase !== 'idle';
  const serviceDown = capabilities.status === 'error' && samples.status === 'error';

  const replaceVideo = (next: PickedVideo | null) => {
    if (videoUrlRef.current && videoUrlRef.current !== next?.previewUrl) {
      URL.revokeObjectURL(videoUrlRef.current);
    }
    videoUrlRef.current = next?.previewUrl ?? null;
    setVideo(next);
  };

  const pickVideo = (file: File) => {
    // The server picks the container from the file extension.
    if (!VIDEO_EXTENSION.test(file.name)) {
      setVideoError(l.uploadBadType);
      return;
    }
    if (file.size > maxUploadMb * 1024 * 1024) {
      setVideoError(formatCopy(l.uploadTooLarge, { size: formatFileSize(file.size), maxMb: maxUploadMb }));
      return;
    }
    setVideoError(null);
    setSubmitError(null);
    setClipStartSec(0);
    setClipStartText('00:00');
    const previewUrl = URL.createObjectURL(file);
    replaceVideo({ file, previewUrl, durationSec: null, ratio: null, previewable: true });
    void probeVideo(previewUrl).then((meta) => {
      if (!aliveRef.current) return;
      setVideo((current) =>
        current && current.previewUrl === previewUrl
          ? {
              ...current,
              durationSec: meta?.durationSec ?? null,
              ratio: meta?.ratio ?? null,
              poster: meta?.poster,
              previewable: Boolean(meta?.poster),
            }
          : current,
      );
    });
  };

  const parsedLink = useMemo(() => parseLink(link), [link]);
  const linkTyped = link.trim().length > 0;
  const linkUnsupported = Boolean(caps && !caps.urlDownloadSupported);
  const linkNeedsYtDlp = parsedLink && caps && !caps.ytDlpAvailable && !caps.ytDlpAutoSetup
    && YT_DLP_PLATFORMS.has(parsedLink.platform);

  const platformLabels: Record<LinkPlatform, string> = {
    douyin: l.platformDouyin,
    bilibili: l.platformBilibili,
    youtube: l.platformYoutube,
    xiaohongshu: l.platformXiaohongshu,
    tiktok: 'TikTok',
    direct: l.platformDirect,
    other: l.platformOther,
  };

  const parseClockInput = (raw: string): number | null => {
    const parts = raw.trim().split(':').map((p) => Number(p));
    if (parts.some((n) => !Number.isFinite(n) || n < 0)) return null;
    if (parts.length === 1) return Math.floor(parts[0]);
    if (parts.length === 2) return Math.floor(parts[0] * 60 + parts[1]);
    if (parts.length === 3) return Math.floor(parts[0] * 3600 + parts[1] * 60 + parts[2]);
    return null;
  };

  const maxStartSec =
    sourceTab === 'upload' && video?.durationSec != null
      ? Math.max(0, Math.floor(video.durationSec - 2))
      : 14400;
  const clampedStartSec = Math.min(clipStartSec, maxStartSec);
  const previewEndSec =
    sourceTab === 'upload' && video?.durationSec != null
      ? Math.min(video.durationSec, clampedStartSec + clipLimitSec)
      : clampedStartSec + clipLimitSec;

  const videoProblem = videoError;

  const sample = samples.items.find((item) => item.id === sampleId) ?? null;
  const sampleTitle = (item: RemakeSample) => (isZh ? item.title : item.titleEn);

  const sourceReady =
    sourceTab === 'upload'
      ? Boolean(video) && !videoProblem
      : sourceTab === 'link'
        ? Boolean(parsedLink) && !linkNeedsYtDlp && !linkUnsupported
        : Boolean(sample);
  const premiseReady = mode === 'swap_actor' || premise.trim().length > 0;
  const canSubmit = sourceReady && Boolean(cast) && premiseReady && !busy;

  const sourceLabel =
    sourceTab === 'upload'
      ? (video?.file.name ?? '')
      : sourceTab === 'link'
        ? parsedLink
          ? parsedLink.platform === 'direct' || parsedLink.platform === 'other'
            ? parsedLink.host
            : platformLabels[parsedLink.platform]
          : ''
        : sample
          ? sampleTitle(sample)
          : '';

  const handleSubmit = async () => {
    if (!canSubmit || !cast) return;
    const projectTitle = (name: string) => formatCopy(l.projectTitle, { name: name.slice(0, 60) });
    const input: CreateRemakeSessionInput = {
      mode,
      storyPremise: mode === 'rewrite_story' ? premise.trim() : undefined,
      imageModel: imageModel || undefined,
      videoModel: videoModel || undefined,
      audioModel: audioModel || undefined,
      ...(sourceTab !== 'sample'
        ? { startSec: clampedStartSec, endSec: clampedStartSec + clipLimitSec }
        : {}),
      ...castRequestFields(cast),
    };
    let phase: SubmitPhase = 'creating';
    if (sourceTab === 'upload' && video) {
      input.videoFile = video.file;
      input.title = projectTitle(video.file.name.replace(/\.[^.]+$/, ''));
      phase = 'uploading';
    } else if (sourceTab === 'link' && parsedLink) {
      input.videoUrl = parsedLink.url;
      input.title = projectTitle(sourceLabel);
      phase = 'fetching';
    } else if (sourceTab === 'sample' && sample) {
      input.sampleId = sample.id;
      // The server already titles sample remakes in Chinese.
      if (!isZh) input.title = projectTitle(sample.titleEn);
    } else {
      return;
    }

    setSubmitError(null);
    setSubmit({ phase, percent: 0 });
    trackUiClick('remake', 'create_session', { option_value: sourceTab });
    try {
      const result = await remakeApi.createSession(input, {
        onUploadProgress: (fraction) => {
          if (phase !== 'uploading' || !aliveRef.current) return;
          setSubmit(
            fraction >= 1
              ? { phase: 'creating', percent: 100 }
              : { phase: 'uploading', percent: Math.round(fraction * 100) },
          );
        },
      });
      if (aliveRef.current) onCreated(result);
    } catch (err) {
      if (!aliveRef.current) return;
      setSubmitError(remakeErrorMessage(err, l.createFailed, t.remake.errors));
      setSubmit({ phase: 'idle', percent: 0 });
    }
  };

  const ctaLabel =
    submit.phase === 'uploading'
      ? formatCopy(l.ctaUploading, { percent: submit.percent })
      : submit.phase === 'fetching'
        ? l.ctaFetching
        : submit.phase === 'creating'
          ? l.ctaCreating
          : l.cta;

  const linkStatus: { tone: string; text: string } = !linkTyped
    ? capabilities.status === 'loading'
      ? { tone: 'running', text: l.linkChecking }
      : !caps
        ? { tone: 'neutral', text: l.linkUnknown }
        : linkUnsupported
          ? { tone: 'danger', text: l.linkUnsupported }
          : caps.ytDlpAvailable
            ? { tone: 'success', text: l.linkReady }
            : caps.ytDlpAutoSetup ? { tone: 'neutral', text: l.linkAutoSetup }
              : { tone: 'warning', text: l.linkNoYtDlp }
    : !parsedLink
      ? { tone: 'danger', text: l.linkInvalid }
      : linkUnsupported
        ? { tone: 'danger', text: l.linkUnsupported }
        : linkNeedsYtDlp
          ? { tone: 'warning', text: l.linkNeedsYtDlp }
          : {
              tone: 'success',
              text: `${formatCopy(l.linkDetected, { platform: platformLabels[parsedLink.platform] })} · ${parsedLink.host}`,
            };

  const castImage = castImageUrl(cast);
  const castName = castDisplayName(cast) || t.remake.cast.unnamed;
  const premiseChips: string[] = [
    ...(sourceTab === 'sample' && sample?.defaultStoryPremise ? [sample.defaultStoryPremise] : []),
    ...l.premiseChips,
  ];

  let sourceVisual: ReactNode = null;
  if (sourceTab === 'upload' && video) {
    sourceVisual = video.poster ? (
      <img src={video.poster} alt="" decoding="async" />
    ) : (
      <Film size={20} aria-hidden="true" />
    );
  } else if (sourceTab === 'link' && parsedLink) {
    sourceVisual = <Link2 size={20} aria-hidden="true" />;
  } else if (sourceTab === 'sample' && sample) {
    sourceVisual = <img src={sample.coverUrl} alt="" />;
  }

  return (
    <div className="rmk-page" data-testid="remake-launchpad">
      <header className="rmk-hero">
        <span className="rmk-eyebrow">{l.eyebrow}</span>
        <h1 className="rmk-hero-title">{l.title}</h1>
        <p className="rmk-hero-sub">{l.subtitle}</p>
      </header>

      {serviceDown && (
        <Alert
          variant="error"
          description={l.loadFailed}
          action={
            <Button type="button" variant="secondary" size="sm" onClick={() => setLoadKey((key) => key + 1)}>
              {l.retry}
            </Button>
          }
        />
      )}

      <div className="rmk-launch-grid">
        <div className="rmk-steps">
          <Step index="01" title={l.step1Title} hint={l.step1Hint}>
            <Tabs
              variant="pill"
              size="md"
              value={sourceTab}
              onValueChange={(next) => {
                setSourceTab(next as SourceTab);
                setSubmitError(null);
              }}
            >
              <TabsList aria-label={l.sourceTabsLabel}>
                <TabsIndicator />
                <TabsTrigger value="upload" data-testid="remake-source-upload">
                  {l.tabUpload}
                </TabsTrigger>
                <TabsTrigger value="link" data-testid="remake-source-link">
                  {l.tabLink}
                </TabsTrigger>
                <TabsTrigger value="sample" data-testid="remake-source-sample">
                  {l.tabSample}
                </TabsTrigger>
              </TabsList>
            </Tabs>

            {sourceTab === 'upload' && (
              <div className="rmk-stack">
                <input
                  ref={videoInputRef}
                  type="file"
                  hidden
                  accept={VIDEO_ACCEPT}
                  data-testid="remake-video-input"
                  onChange={(event) => {
                    const file = event.target.files?.[0];
                    event.currentTarget.value = '';
                    if (file) pickVideo(file);
                  }}
                />
                {video ? (
                  <div className="rmk-file" data-testid="remake-video-file">
                    <div
                      className="rmk-file-thumb"
                      style={video.ratio ? ({ '--rmk-ratio': String(video.ratio) } as CSSProperties) : undefined}
                    >
                      {video.poster ? (
                        <img src={video.poster} alt="" decoding="async" />
                      ) : (
                        <span className="rmk-file-thumb-fallback">
                          <Film size={22} aria-hidden="true" />
                        </span>
                      )}
                    </div>
                    <div className="rmk-file-meta">
                      <span className="rmk-file-name" title={video.file.name}>
                        {video.file.name}
                      </span>
                      <span className="rmk-file-sub">
                        {formatFileSize(video.file.size)}
                        {video.durationSec != null ? ` · ${formatClock(video.durationSec)}` : ''}
                      </span>
                      {!video.previewable && <span className="rmk-note">{l.uploadNoPreview}</span>}
                      <div className="rmk-file-actions">
                        <Button
                          type="button"
                          variant="secondary"
                          size="md"
                          disabled={busy}
                          onClick={() => videoInputRef.current?.click()}
                        >
                          {l.uploadReplace}
                        </Button>
                        <Button
                          type="button"
                          variant="ghost"
                          size="md"
                          disabled={busy}
                          onClick={() => {
                            replaceVideo(null);
                            setVideoError(null);
                          }}
                        >
                          {l.uploadRemove}
                        </Button>
                      </div>
                    </div>
                  </div>
                ) : (
                  <Dropzone
                    icon={<Upload size={20} />}
                    title={l.uploadTitle}
                    dropTitle={l.uploadDropNow}
                    hint={formatCopy(l.uploadHint, {
                      maxMin: Math.round(maxDurationSec / 60),
                      maxMb: maxUploadMb,
                    })}
                    disabled={busy}
                    testId="remake-video-drop"
                    onOpen={() => videoInputRef.current?.click()}
                    onFile={pickVideo}
                  />
                )}
                {videoProblem && (
                  <p className="rmk-note" data-tone="danger" role="alert">
                    {videoProblem}
                  </p>
                )}
                {!video && samples.items.length > 0 && (
                  <div className="rmk-row">
                    <Button type="button" variant="ghost" size="md" onClick={() => setSourceTab('sample')}>
                      {l.uploadTrySample}
                    </Button>
                  </div>
                )}
              </div>
            )}

            {sourceTab === 'link' && (
              <div className="rmk-stack">
                <label className="rmk-field rmk-field-lg" data-invalid={linkTyped && !parsedLink}>
                  <Link2 size={16} aria-hidden="true" />
                  <input
                    type="url"
                    inputMode="url"
                    value={link}
                    placeholder={l.linkPlaceholder}
                    aria-label={l.linkLabel}
                    disabled={busy}
                    autoComplete="off"
                    spellCheck={false}
                    onChange={(event) => {
                      setLink(event.target.value);
                      setSubmitError(null);
                    }}
                    data-testid="remake-link-input"
                  />
                </label>
                <p className="rmk-note" data-tone={linkStatus.tone} aria-live="polite" data-testid="remake-link-status">
                  <span className="rmk-dot" data-tone={linkStatus.tone} aria-hidden="true" />
                  {linkStatus.text}
                </p>
                <div className="rmk-row">
                  {(['douyin', 'bilibili', 'youtube', 'xiaohongshu', 'direct'] as const).map((platform) => (
                    <span key={platform} className="rmk-tag">
                      {platform === 'direct' ? 'MP4 / MOV / WebM' : platformLabels[platform]}
                    </span>
                  ))}
                </div>
                <p className="rmk-note">{l.linkRights}</p>
              </div>
            )}

            {sourceTab === 'sample' && (
              <div className="rmk-stack">
                {samples.status === 'loading' ? (
                  <div className="rmk-samples" aria-busy="true">
                    <div className="rmk-sample-poster rmk-skel" />
                    <div className="rmk-sample-poster rmk-skel" />
                  </div>
                ) : samples.items.length === 0 ? (
                  <div className="rmk-empty">
                    <span className="rmk-empty-title">{l.sampleEmpty}</span>
                    <Button
                      type="button"
                      variant="secondary"
                      size="md"
                      className="rmk-empty-action"
                      onClick={() => setLoadKey((key) => key + 1)}
                    >
                      {l.retry}
                    </Button>
                  </div>
                ) : (
                  <>
                    <div className="rmk-samples">
                      {samples.items.map((item) => (
                        <SampleCard
                          key={item.id}
                          sample={item}
                          title={sampleTitle(item)}
                          subtitle={isZh ? item.subtitle : item.subtitleEn}
                          durationLabel={formatCopy(l.sampleSeconds, { sec: Math.round(item.durationSec) })}
                          selected={item.id === sampleId}
                          disabled={busy}
                          onSelect={() => {
                            setSampleId(item.id);
                            setSubmitError(null);
                          }}
                        />
                      ))}
                    </div>
                    <p className="rmk-note">{l.sampleHint}</p>
                  </>
                )}
              </div>
            )}
            {sourceTab !== 'sample' && (
              <div className="rmk-stack">
                <span className="rmk-label">{l.clipLengthLabel}</span>
                <div className="rmk-chips" role="group" aria-label={l.clipLengthLabel}>
                  {(
                    [
                      { sec: 30, label: l.clip30 },
                      { sec: 60, label: l.clip60 },
                      { sec: 180, label: l.clipFull },
                    ] as const
                  ).map((opt) => (
                    <Button
                      key={opt.sec}
                      type="button"
                      variant="plain"
                      className="rmk-chip"
                      aria-pressed={clipLimitSec === opt.sec}
                      disabled={busy}
                      onClick={() => setClipLimitSec(opt.sec)}
                      data-testid={`remake-clip-${opt.sec}`}
                    >
                      {opt.label}
                    </Button>
                  ))}
                </div>
                <div className="rmk-trim-row">
                  <label className="rmk-field rmk-trim-input">
                    <Clock size={14} aria-hidden="true" />
                    <input
                      type="text"
                      value={clipStartText}
                      aria-label={l.clipStartLabel}
                      placeholder="00:00"
                      disabled={busy}
                      onChange={(event) => {
                        const raw = event.target.value;
                        setClipStartText(raw);
                        const parsed = parseClockInput(raw);
                        if (parsed !== null) setClipStartSec(Math.min(parsed, maxStartSec));
                      }}
                      onBlur={() => setClipStartText(formatClock(clampedStartSec))}
                      data-testid="remake-clip-start"
                    />
                  </label>
                  {sourceTab === 'upload' && video?.durationSec != null && video.durationSec > 30 && (
                    <div className="rmk-trim-slider">
                      <Slider
                        label={l.clipStartLabel}
                        value={clampedStartSec}
                        min={0}
                        max={Math.max(1, maxStartSec)}
                        step={1}
                        onPreview={(next) => {
                          setClipStartSec(next);
                          setClipStartText(formatClock(next));
                        }}
                        onCommit={(next) => {
                          setClipStartSec(next);
                          setClipStartText(formatClock(next));
                        }}
                      />
                    </div>
                  )}
                </div>
                <p className="rmk-note">
                  {formatCopy(l.clipRangeHint, {
                    start: formatClock(clampedStartSec),
                    end: formatClock(previewEndSec),
                  })}
                </p>
              </div>
            )}
          </Step>

          <Step index="02" title={l.step2Title} hint={l.step2Hint}>
            <CastStudioCard
              value={cast}
              onChange={(next) => {
                setCast(next);
                setSubmitError(null);
              }}
              promptHint={sourceTab === 'sample' ? sample?.defaultActorHint : undefined}
              imageModel={imageModel}
              onImageModelChange={setImageModel}
              disabled={busy}
            />
          </Step>

          <Step index="03" title={l.step3Title} hint={l.step3Hint}>
            <div className="rmk-modes" role="radiogroup" aria-label={l.modeLabel}>
              <Button
                type="button"
                variant="plain"
                role="radio"
                aria-checked={mode === 'swap_actor'}
                className="rmk-mode"
                disabled={busy}
                onClick={() => setMode('swap_actor')}
                data-testid="remake-mode-swap"
              >
                <span className="rmk-radio" aria-hidden="true">
                  <Check size={12} />
                </span>
                <span className="rmk-mode-icon" aria-hidden="true">
                  <Repeat2 size={18} />
                </span>
                <span className="rmk-mode-title">{l.modeSwapTitle}</span>
                <span className="rmk-mode-desc">{l.modeSwapDesc}</span>
                <span className="rmk-mode-note">{l.modeSwapNote}</span>
              </Button>
              <Button
                type="button"
                variant="plain"
                role="radio"
                aria-checked={mode === 'rewrite_story'}
                className="rmk-mode"
                disabled={busy}
                onClick={() => setMode('rewrite_story')}
                data-testid="remake-mode-rewrite"
              >
                <span className="rmk-radio" aria-hidden="true">
                  <Check size={12} />
                </span>
                <span className="rmk-mode-icon" aria-hidden="true">
                  <PenLine size={18} />
                </span>
                <span className="rmk-mode-title">{l.modeRewriteTitle}</span>
                <span className="rmk-mode-desc">{l.modeRewriteDesc}</span>
                <span className="rmk-mode-note">{l.modeRewriteNote}</span>
              </Button>
            </div>

            {mode === 'rewrite_story' && (
              <div className="rmk-stack">
                <span className="rmk-label" id={premiseId}>
                  {l.premiseLabel}
                </span>
                <label className="rmk-field rmk-field-lg">
                  <PenLine size={16} aria-hidden="true" />
                  <input
                    type="text"
                    value={premise}
                    maxLength={300}
                    placeholder={l.premisePlaceholder}
                    aria-labelledby={premiseId}
                    disabled={busy}
                    onChange={(event) => setPremise(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
                        event.preventDefault();
                        void handleSubmit();
                      }
                    }}
                    data-testid="remake-premise-input"
                  />
                </label>
                <div className="rmk-chips">
                  {premiseChips.map((chip) => (
                    <Button
                      key={chip}
                      type="button"
                      variant="plain"
                      className="rmk-chip"
                      aria-pressed={premise === chip}
                      disabled={busy}
                      onClick={() => setPremise(chip)}
                    >
                      {chip}
                    </Button>
                  ))}
                </div>
                {caps && !caps.ttsAvailable && (
                  <p className="rmk-note" data-tone="warning">
                    <span className="rmk-dot" data-tone="warning" aria-hidden="true" />
                    {l.modeRewriteTtsMissing}
                  </p>
                )}
              </div>
            )}
          </Step>
        </div>

        <aside className="rmk-slate" aria-label={l.slateTitle}>
          <span className="rmk-eyebrow">{l.slateTitle}</span>
          <div className="rmk-slate-duo">
            <div className="rmk-slate-cell">
              <div className="rmk-slate-frame" data-filled={sourceVisual !== null}>
                {sourceVisual ?? <Film size={20} aria-hidden="true" />}
              </div>
              <span className="rmk-slate-cap">{l.slateOriginal}</span>
            </div>
            <div className="rmk-slate-cell">
              <div className="rmk-slate-frame" data-filled={cast !== null}>
                {castImage ? (
                  <img src={castImage} alt="" />
                ) : cast ? (
                  <span className="rmk-slate-initial" aria-hidden="true">
                    {castName.slice(0, 1).toUpperCase()}
                  </span>
                ) : (
                  <UserRound size={20} aria-hidden="true" />
                )}
              </div>
              <span className="rmk-slate-cap">{l.slateLead}</span>
            </div>
          </div>

          <div className="rmk-slate-rows">
            <div className="rmk-slate-row">
              <span className="rmk-slate-key">{l.slateSource}</span>
              <span className="rmk-slate-val" data-empty={!sourceReady} title={sourceLabel}>
                {sourceReady ? sourceLabel : l.slateEmptySource}
              </span>
            </div>
            <div className="rmk-slate-row">
              <span className="rmk-slate-key">{l.slateCast}</span>
              <span className="rmk-slate-val" data-empty={!cast} title={cast ? castName : undefined}>
                {cast ? castName : l.slateEmptyCast}
              </span>
            </div>
            <div className="rmk-slate-row">
              <span className="rmk-slate-key">{l.slateMode}</span>
              <span className="rmk-slate-val" data-empty={!premiseReady}>
                {mode === 'swap_actor'
                  ? l.modeSwapTitle
                  : premiseReady
                    ? l.modeRewriteTitle
                    : l.slatePremiseMissing}
              </span>
            </div>
            <Button
              type="button"
              variant="plain"
              className="rmk-models-toggle"
              aria-expanded={modelsOpen}
              disabled={busy}
              onClick={() => setModelsOpen((open) => !open)}
              data-testid="remake-models-toggle"
            >
              <span className="rmk-slate-key">{l.slateModels}</span>
              <span className="rmk-models-summary">
                <span>
                  {[
                    models.find((m) => m.id === imageModel)?.displayName ??
                      imageModel.replace(/^opendesign:/, '') ??
                      l.modelsDefault,
                    models.find((m) => m.id === videoModel)?.displayName ??
                      videoModel.replace(/^opendesign:/, '') ??
                      l.modelsDefault,
                  ]
                    .filter(Boolean)
                    .join(' · ') || l.modelsDefault}
                </span>
                <ChevronDown
                  size={13}
                  aria-hidden="true"
                  className={modelsOpen ? 'rmk-chevron-open' : undefined}
                />
              </span>
            </Button>
            {modelsOpen && (
              <div className="rmk-models-panel" data-testid="remake-models-panel">
                <div className="rmk-model-row">
                  <span className="rmk-label">{l.modelsImage}</span>
                  <SelectDropdown
                    size="sm"
                    className="rmk-model-select"
                    value={imageModel}
                    onValueChange={setImageModel}
                    disabled={busy}
                    ariaLabel={l.modelsImage}
                    options={[
                      { value: '', label: l.modelsDefault },
                      ...models
                        .filter((m) => m.modality === 'image')
                        .map((m) => ({
                          value: m.id,
                          label: m.priceLabel ? `${m.displayName} (${m.priceLabel})` : m.displayName,
                        })),
                    ]}
                    testId="remake-image-model-select"
                  />
                </div>
                <div className="rmk-model-row">
                  <span className="rmk-label">{l.modelsVideo}</span>
                  <SelectDropdown
                    size="sm"
                    className="rmk-model-select"
                    value={videoModel}
                    onValueChange={setVideoModel}
                    disabled={busy}
                    ariaLabel={l.modelsVideo}
                    options={[
                      { value: '', label: l.modelsDefault },
                      ...models
                        .filter((m) => m.modality === 'video')
                        .map((m) => ({
                          value: m.id,
                          label: m.priceLabel ? `${m.displayName} (${m.priceLabel})` : m.displayName,
                        })),
                    ]}
                    testId="remake-video-model-select"
                  />
                </div>
                {mode === 'rewrite_story' && (
                  <div className="rmk-model-row">
                    <span className="rmk-label">{l.modelsAudio}</span>
                    <SelectDropdown
                      size="sm"
                      className="rmk-model-select"
                      value={audioModel}
                      onValueChange={setAudioModel}
                      disabled={busy}
                      ariaLabel={l.modelsAudio}
                      options={[
                        { value: '', label: l.modelsDefault },
                        ...models
                          .filter((m) => m.modality === 'audio')
                          .map((m) => ({
                            value: m.id,
                            label: m.priceLabel ? `${m.displayName} (${m.priceLabel})` : m.displayName,
                          })),
                      ]}
                      testId="remake-audio-model-select"
                    />
                  </div>
                )}
              </div>
            )}
          </div>

          <div className="rmk-slate-action">
            <Button
              type="button"
              variant="primary"
              size="lg"
              className="rmk-cta"
              loading={busy}
              disabled={!canSubmit}
              onClick={() => void handleSubmit()}
              data-testid="remake-launch-cta"
            >
              {ctaLabel}
            </Button>
            {submitError ? (
              <p className="rmk-note" data-tone="danger" role="alert" data-testid="remake-launch-error">
                {submitError}
              </p>
            ) : (
              <p className="rmk-cta-hint">{l.ctaHint}</p>
            )}
          </div>
        </aside>
      </div>

      {recent.length > 0 && (
        <section className="rmk-recent" aria-label={l.recentTitle}>
          <h2 className="rmk-section-title">{l.recentTitle}</h2>
          <div className="rmk-recent-list">
            {recent.slice(0, 12).map((session) => {
              const thumb = session.shots[0]?.origFrameUrl;
              return (
                <Button
                  key={session.projectId}
                  type="button"
                  variant="plain"
                  className="rmk-recent-item"
                  disabled={busy}
                  onClick={() => onOpenSession(session)}
                  data-testid={`remake-recent-${session.projectId}`}
                >
                  {thumb ? (
                    <img
                      className="rmk-recent-thumb"
                      src={thumb}
                      alt=""
                      loading="lazy"
                      onError={(event) => {
                        // Sessions from older builds may reference purged assets.
                        event.currentTarget.style.visibility = 'hidden';
                      }}
                    />
                  ) : (
                    <span className="rmk-recent-thumb" aria-hidden="true" />
                  )}
                  <span className="rmk-recent-meta">
                    <span className="rmk-recent-title">{session.title}</span>
                    <span className="rmk-recent-sub">
                      {formatCopy(l.recentShots, { n: session.shots.length })} · {t.remake.status[session.status]}
                    </span>
                  </span>
                </Button>
              );
            })}
          </div>
        </section>
      )}
    </div>
  );
}
