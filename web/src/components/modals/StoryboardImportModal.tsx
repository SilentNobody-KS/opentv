import { useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router';
import RiCloseLine from 'open-design-ui/icons/close-line';
import RiUploadLine from 'open-design-ui/icons/upload-line';
import RiDownloadLine from 'open-design-ui/icons/download-line';
import RiLoader4Line from 'open-design-ui/icons/loader-4-line';
import { Button } from 'open-design-ui/button';
import { IconButton } from 'open-design-ui/icon-button';
import { api } from '../../api/client';
import { previewStoryboardFilm, buildFilmFromStoryboard, type StoryboardFilmPreviewDto } from '../../api/storyboard-film';
import { buildWorkspacePath } from '../../router/paths';
import { useAppStore } from '../../store/useAppStore';
import { useI18n } from '../../store/useI18n';
import { animateSpinner } from '../../utils/animateSpinner';
import { ModalDialog, ModalTitle } from './ModalDialog';

type Tpl = (key: keyof ReturnType<typeof useI18n>['storyboardFilm'], vars?: Record<string, string | number>) => string;

function useTpl(): Tpl {
  const t = useI18n().storyboardFilm;
  return (key, vars) => {
    let out: string = t[key];
    for (const [k, v] of Object.entries(vars ?? {})) out = out.replaceAll(`{${k}}`, String(v));
    return out;
  };
}

export function StoryboardImportModal() {
  const t = useI18n().storyboardFilm;
  const fmt = useTpl();
  const navigate = useNavigate();
  const closeModal = useAppStore((s) => s.closeModal);
  const activeProjectId = useAppStore((s) => s.activeProjectId);
  const pushToast = useAppStore((s) => s.pushToast);
  const openCanvas = useAppStore((s) => s.openCanvas);
  const refreshProjectAssets = useAppStore((s) => s.refreshProjectAssets);
  const projectImages = useAppStore((s) => (activeProjectId ? s.projectAssets[activeProjectId] : undefined))
    ?.filter((a) => a.kind === 'image') ?? [];

  const [mode, setMode] = useState<'path' | 'file'>('path');
  const [storyboardPath, setStoryboardPath] = useState('');
  const [storyboardFileName, setStoryboardFileName] = useState('');
  const [inlineStoryboard, setInlineStoryboard] = useState<Record<string, unknown> | null>(null);
  const [scriptPath, setScriptPath] = useState('');
  const [imagesDir, setImagesDir] = useState('');
  const [name, setName] = useState('');
  const [style, setStyle] = useState('Cinematic photorealistic live-action film look, natural lighting, 35mm lens, high detail.');
  const [channel, setChannel] = useState<'v3' | 'official' | 'freevideo'>('v3');
  const [resolution, setResolution] = useState('480p');
  const [allowMissingRefs, setAllowMissingRefs] = useState(false);
  const [startNow, setStartNow] = useState(false);

  const [preview, setPreview] = useState<StoryboardFilmPreviewDto | null>(null);
  const [selections, setSelections] = useState<Record<string, string>>({});
  const [previewing, setPreviewing] = useState(false);
  const [building, setBuilding] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!activeProjectId) return;
    void refreshProjectAssets(activeProjectId).catch(() => {
      // fail-open: reference dropdowns will also refresh when the canvas is built.
    });
  }, [activeProjectId, refreshProjectAssets]);

  const basePayload = useMemo(() => ({
    ...(inlineStoryboard ? { storyboard: inlineStoryboard } : { storyboardPath: storyboardPath.trim() }),
    ...(scriptPath.trim() ? { scriptPath: scriptPath.trim() } : {}),
    ...(imagesDir.trim() ? { imagesDir: imagesDir.trim() } : {}),
    ...(name.trim() ? { name: name.trim() } : {}),
    ...(style.trim() ? { style: style.trim() } : {}),
    channel,
    resolution,
    allowMissingRefs,
  }), [inlineStoryboard, storyboardPath, scriptPath, imagesDir, name, style, channel, resolution, allowMissingRefs]);

  const canSubmitSource = Boolean(inlineStoryboard || storyboardPath.trim());

  const runPreview = async (override?: Record<string, unknown>) => {
    if (!activeProjectId) return;
    setPreviewing(true);
    setError('');
    try {
      const payload = { ...basePayload, ...override };
      const res = await previewStoryboardFilm(activeProjectId, payload);
      setPreview(res);
      const nextSel: Record<string, string> = {};
      for (const s of res.subjects) {
        nextSel[s.key] = s.resolvedAssetPath
          ? `p|${s.resolvedAssetPath}`
          : s.suggestedLocalImage ? `l|${s.suggestedLocalImage}` : '';
      }
      setSelections(nextSel);
    } catch (err) {
      setPreview(null);
      setError(`${t.previewFailedTitle}: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setPreviewing(false);
    }
  };

  const handlePickFile = async (file: File | undefined) => {
    if (!file) return;
    setError('');
    try {
      const parsed = JSON.parse(await file.text()) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Top-level JSON value must be an object.');
      const obj = parsed as Record<string, unknown>;
      setInlineStoryboard(obj);
      setStoryboardFileName(file.name);
      await runPreview({ storyboard: obj, storyboardPath: undefined });
    } catch (err) {
      setInlineStoryboard(null);
      setError(`${t.previewFailedTitle}: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const handleBuild = async () => {
    if (!activeProjectId || !preview) return;
    if (!allowMissingRefs && Object.values(selections).some((v) => !v)) {
      setError(t.selectSubjectRequired);
      return;
    }
    const assets: Record<string, string> = {};
    const localImages: Record<string, string> = {};
    for (const [key, val] of Object.entries(selections)) {
      if (val.startsWith('p|')) assets[key] = val.slice(2);
      else if (val.startsWith('l|')) localImages[key] = val.slice(2);
    }
    setBuilding(true);
    setError('');
    try {
      const res = await buildFilmFromStoryboard(activeProjectId, {
        ...basePayload,
        assets,
        localImages,
        start: startNow,
      });
      await refreshProjectAssets(activeProjectId).catch(() => {
        // fail-open: project SSE events also refresh imported assets.
      });
      await useAppStore.getState().refreshProjects().catch(() => {
        // fail-open: openCanvas still fetches and opens the newly created canvas.
      });
      const opened = await openCanvas(activeProjectId, res.canvas.id);
      closeModal();
      if (opened.ok !== false) navigate(buildWorkspacePath(activeProjectId, 'canvas', res.canvas.id));
      pushToast(res.startError ?? (startNow && res.run ? t.startedToast : t.builtToast), res.startError ? 'warning' : 'success');
    } catch (err) {
      setError(`${t.buildFailedTitle}: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBuilding(false);
    }
  };

  const exportPreset = () => {
    if (!preview) return;
    const blob = new Blob([JSON.stringify(preview.preset, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `${preview.preset.id ?? 'storyboard-preset'}.json`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
  };

  const selectedMissingCount = preview
    ? preview.subjects.filter((s) => !selections[s.key]).length
    : 0;
  const busy = previewing || building;

  return (
    <ModalDialog
      onDismiss={closeModal}
      busy={busy}
      className="otv-modal"
      style={{ width: 'min(940px, 94vw)', maxWidth: '94vw', maxHeight: '88vh', display: 'flex', flexDirection: 'column' }}
      testId="storyboard-import-modal"
    >
      <div className="otv-modal-header">
        <ModalTitle className="otv-modal-title">{t.title}</ModalTitle>
        <IconButton
          type="button"
          variant="ghost"
          size="xs"
          aria-label={t.close}
          icon={<RiCloseLine size={16} aria-hidden="true" />}
          onClick={closeModal}
          disabled={busy}
        />
      </div>

      <div className="otv-modal-body" style={{ overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 'var(--od-space-14)' }}>
        <p className="otv-muted" style={{ margin: 0, fontSize: 'var(--od-text-sm)' }}>{t.subtitle}</p>

        <div style={{ display: 'flex', gap: 'var(--od-space-8)' }}>
          <Button type="button" size="sm" variant={mode === 'path' ? 'secondary' : 'ghost'} onClick={() => setMode('path')} disabled={busy}>
            {t.sourceModePath}
          </Button>
          <Button type="button" size="sm" variant={mode === 'file' ? 'secondary' : 'ghost'} onClick={() => setMode('file')} disabled={busy}>
            {t.sourceModeFile}
          </Button>
        </div>

        {mode === 'file' ? (
          <div style={{ display: 'flex', alignItems: 'center', gap: 'var(--od-space-12)' }}>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              icon={<RiUploadLine size={14} />}
              onClick={() => document.getElementById('sb-json-file-input')?.click()}
              disabled={busy}
            >
              {t.pickFile}
            </Button>
            <input
              id="sb-json-file-input"
              type="file"
              accept=".json,application/json"
              style={{ display: 'none' }}
              onChange={(e) => { void handlePickFile(e.target.files?.[0]); e.target.value = ''; }}
            />
            {storyboardFileName && <span className="otv-muted" style={{ fontSize: 'var(--od-text-xs)' }}>{fmt('fileLoaded', { name: storyboardFileName })}</span>}
          </div>
        ) : (
          <div className="otv-form-stack">
            <label htmlFor="sb-path" className="otv-muted" style={{ fontSize: 'var(--od-text-xs)' }}>{t.pathLabel}</label>
            <input
              id="sb-path"
              className="otv-input"
              value={storyboardPath}
              onChange={(e) => { setStoryboardPath(e.target.value); setInlineStoryboard(null); }}
              placeholder={t.pathPlaceholder}
              disabled={busy}
            />
          </div>
        )}

        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(280px, 1fr))', gap: 'var(--od-space-12)' }}>
          <div className="otv-form-stack">
            <label htmlFor="sb-script" className="otv-muted" style={{ fontSize: 'var(--od-text-xs)' }}>{t.scriptPathLabel}</label>
            <input id="sb-script" className="otv-input" value={scriptPath} onChange={(e) => setScriptPath(e.target.value)} disabled={busy} />
          </div>
          <div className="otv-form-stack">
            <label htmlFor="sb-images-dir" className="otv-muted" style={{ fontSize: 'var(--od-text-xs)' }}>{t.imagesDirLabel}</label>
            <input id="sb-images-dir" className="otv-input" value={imagesDir} onChange={(e) => setImagesDir(e.target.value)} placeholder={t.imagesDirPlaceholder} disabled={busy} />
          </div>
        </div>

        <div className="otv-form-stack">
          <label htmlFor="sb-style" className="otv-muted" style={{ fontSize: 'var(--od-text-xs)' }}>{t.styleLabel}</label>
          <input id="sb-style" className="otv-input" value={style} onChange={(e) => setStyle(e.target.value)} placeholder={t.stylePlaceholder} disabled={busy} />
        </div>

        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: 'var(--od-space-12)' }}>
          <div className="otv-form-stack">
            <label htmlFor="sb-channel" className="otv-muted" style={{ fontSize: 'var(--od-text-xs)' }}>{t.channelLabel}</label>
            <select id="sb-channel" className="otv-input" value={channel} onChange={(e) => setChannel(e.target.value as 'v3' | 'official' | 'freevideo')} disabled={busy}>
              <option value="v3">{t.channelV3}</option>
              <option value="official">{t.channelOfficial}</option>
              <option value="freevideo">{t.channelFreevideo}</option>
            </select>
          </div>
          <div className="otv-form-stack">
            <label htmlFor="sb-res" className="otv-muted" style={{ fontSize: 'var(--od-text-xs)' }}>{t.resolutionLabel}</label>
            <select id="sb-res" className="otv-input" value={resolution} onChange={(e) => setResolution(e.target.value)} disabled={busy}>
              <option value="480p">480p</option>
              <option value="720p">720p</option>
            </select>
          </div>
          <div className="otv-form-stack">
            <label htmlFor="sb-name" className="otv-muted" style={{ fontSize: 'var(--od-text-xs)' }}>{t.nameLabel}</label>
            <input id="sb-name" className="otv-input" value={name} onChange={(e) => setName(e.target.value)} placeholder={t.namePlaceholder} disabled={busy} />
          </div>
        </div>

        <label style={{ display: 'flex', alignItems: 'center', gap: 'var(--od-space-8)', fontSize: 'var(--od-text-sm)' }}>
          <input type="checkbox" checked={allowMissingRefs} onChange={(e) => setAllowMissingRefs(e.target.checked)} disabled={busy} />
          <span>{t.fallbackLabel}</span>
        </label>
        <label style={{ display: 'flex', alignItems: 'center', gap: 'var(--od-space-8)', fontSize: 'var(--od-text-sm)' }}>
          <input type="checkbox" checked={startNow} onChange={(e) => setStartNow(e.target.checked)} disabled={busy} />
          <span>{t.startLabel}</span>
        </label>

        <div style={{ display: 'flex', alignItems: 'center', gap: 'var(--od-space-10)' }}>
          <Button
            type="button"
            variant="secondary"
            size="sm"
            disabled={busy || !canSubmitSource}
            icon={previewing ? <RiLoader4Line ref={animateSpinner} size={14} /> : undefined}
            onClick={() => void runPreview()}
          >
            {previewing ? t.previewing : t.previewBtn}
          </Button>
          {preview?.gate && (
            <span className="otv-muted" style={{ fontSize: 'var(--od-text-xs)', color: preview.gate.ok ? 'var(--od-success)' : 'var(--od-danger)' }}>
              {preview.gate.ok ? t.gateOk : t.gateFail}
            </span>
          )}
        </div>

        {error && (
          <div role="alert" className="otv-banner" style={{ padding: 'var(--od-space-10) var(--od-space-12)', borderRadius: 'var(--od-radius-md)', border: '1px solid var(--od-danger)', whiteSpace: 'pre-wrap', fontSize: 'var(--od-text-xs)', overflowWrap: 'anywhere' }}>
            {error}
          </div>
        )}

        {preview && (
          <>
            <div>
              <div style={{ fontWeight: 600, fontSize: 'var(--od-text-sm)', marginBottom: 'var(--od-space-8)' }}>
                {t.summaryTitle.replace('{count}', String(preview.segmentCount)).replace('{total}', String(preview.totalDurationSec))}
              </div>
              <div style={{ border: '1px solid var(--od-border-subtle)', borderRadius: 'var(--od-radius-md)', maxHeight: 180, overflowY: 'auto' }}>
                {preview.segments.map((seg) => (
                  <div key={seg.shotId} style={{ display: 'grid', gridTemplateColumns: '110px 120px 1fr', gap: 'var(--od-space-8)', padding: 'var(--od-space-6) var(--od-space-10)', borderBottom: '1px solid var(--od-border-subtle)', fontSize: 'var(--od-text-xs)' }}>
                    <span style={{ fontWeight: 600 }}>{seg.segmentId}</span>
                    <span className="otv-muted">{seg.durationSec}s / {fmt('cutUnit', { n: seg.cutCount })}</span>
                    <span className="otv-muted">{seg.refs.map((r) => `${t.pictureBadge.replace('{p}', String(r.picture))}=${r.label}`).join(' · ')}</span>
                  </div>
                ))}
              </div>
            </div>

            <div>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 'var(--od-space-8)' }}>
                <span style={{ fontWeight: 600, fontSize: 'var(--od-text-sm)' }}>{t.subjectsTitle}</span>
                <span className="otv-muted" style={{ fontSize: 'var(--od-text-xs)' }}>
                  {selectedMissingCount > 0 ? fmt('missingCountLabel', { n: selectedMissingCount }) : t.allMappedLabel}
                </span>
              </div>
              <p className="otv-muted" style={{ margin: '0 0 var(--od-space-8)', fontSize: 'var(--od-text-xs)' }}>{t.refAutoHint}</p>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--od-space-8)', maxHeight: 260, overflowY: 'auto' }}>
                {preview.subjects.map((subj) => {
                  const val = selections[subj.key] ?? '';
                  const thumbRel = val.startsWith('p|') && activeProjectId ? val.slice(2) : null;
                  return (
                    <div key={subj.key} style={{ display: 'grid', gridTemplateColumns: '32px 1fr minmax(240px, 340px)', gap: 'var(--od-space-10)', alignItems: 'center', padding: 'var(--od-space-8) var(--od-space-10)', border: '1px solid var(--od-border-subtle)', borderRadius: 'var(--od-radius-md)' }}>
                      {thumbRel ? (
                        <img src={api.getAssetFileUrl(activeProjectId, { relativePath: thumbRel })} alt={subj.key} style={{ width: 32, height: 32, objectFit: 'cover', borderRadius: 'var(--od-radius-sm)' }} />
                      ) : (
                        <span style={{ width: 32, height: 32, display: 'inline-flex', alignItems: 'center', justifyContent: 'center', fontSize: 'var(--od-text-xs)', border: '1px dashed var(--od-border-subtle)', borderRadius: 'var(--od-radius-sm)' }}>{subj.kind.slice(0, 1).toUpperCase()}</span>
                      )}
                      <div style={{ minWidth: 0 }}>
                        <div style={{ fontSize: 'var(--od-text-xs)', fontWeight: 600 }}>{subj.key} · {subj.label}</div>
                        <div className="otv-muted" style={{ fontSize: 'var(--od-text-xs)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={subj.descriptor}>
                          {subj.usages.map((u) => `${u.segmentId} P${u.picture}`).join(', ')}
                        </div>
                      </div>
                      <select
                        className="otv-input"
                        aria-label={`${subj.key} ${t.refMapLabel}`}
                        value={val}
                        onChange={(e) => setSelections((prev) => ({ ...prev, [subj.key]: e.target.value }))}
                        disabled={busy}
                        style={{ fontSize: 'var(--od-text-xs)' }}
                      >
                        <option value="">{t.refNone}</option>
                        {subj.suggestedLocalImage && (
                          <option value={`l|${subj.suggestedLocalImage}`}>
                            [{t.importFromLocal}] {subj.suggestedLocalImage.split(/[/\\]/).pop()}
                          </option>
                        )}
                        {projectImages.map((a) => (
                          <option key={a.relativePath} value={`p|${a.relativePath}`}>{a.name}</option>
                        ))}
                      </select>
                    </div>
                  );
                })}
              </div>
            </div>

            {preview.warnings.length > 0 && (
              <div style={{ fontSize: 'var(--od-text-xs)' }} className="otv-muted">
                <div style={{ fontWeight: 600, marginBottom: 'var(--od-space-4)' }}>{t.warningsTitle}</div>
                {preview.warnings.map((w, i) => <div key={i}>· {w}</div>)}
              </div>
            )}
          </>
        )}
      </div>

      <div className="otv-modal-footer" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 'var(--od-space-10)' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 'var(--od-space-8)' }}>
          {preview && (
            <Button type="button" variant="ghost" size="sm" icon={<RiDownloadLine size={14} />} title={t.downloadPreset} onClick={exportPreset} disabled={busy}>
              {t.exportBtn}
            </Button>
          )}
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 'var(--od-space-8)' }}>
          <Button type="button" variant="ghost" size="sm" onClick={closeModal} disabled={busy}>{t.close}</Button>
          <Button
            type="button"
            variant="primary"
            size="sm"
            onClick={() => void handleBuild()}
            disabled={busy || !preview || !activeProjectId}
            data-testid="storyboard-build-submit"
          >
            {building ? t.building : t.buildBtn}
          </Button>
        </div>
      </div>
    </ModalDialog>
  );
}
