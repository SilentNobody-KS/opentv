import { getInteractiveShareCopy } from '@/i18n/interactive-share';
import { getInteractiveStudioCopy } from '@/i18n/interactive-studio';
import { useEffect, useRef, useState, type CSSProperties } from 'react';
import { useNavigate } from 'react-router';
import { Button } from 'open-design-ui/button';
import { IconButton } from 'open-design-ui/icon-button';
import { Badge } from 'open-design-ui/badge';
import { Divider } from 'open-design-ui/divider';
import RiAddLine from 'open-design-ui/icons/add-line';
import RiEditLine from 'open-design-ui/icons/edit-line';
import RiPlayFill from 'open-design-ui/icons/play-fill';
import RiGitBranchLine from 'open-design-ui/icons/git-branch-line';
import RiUploadLine from 'open-design-ui/icons/upload-line';
import RiDeleteBinLine from 'open-design-ui/icons/delete-bin-line';
import RiFileCopyLine from 'open-design-ui/icons/file-copy-line';
import RiRefreshLine from 'open-design-ui/icons/refresh-line';
import RiShareForwardLine from 'open-design-ui/icons/share-forward-line';
import { INTERACTIVE_TEMPLATES } from '@shared/interactive-templates';
import type { InteractiveStoryDocument, InteractiveStorySummary, InteractiveTemplateMeta } from '@shared/interactive-types';
import { InteractiveShareModal } from './InteractiveShareModal';
import { normalizeTrackingTemplateId } from '@shared/tracking-config';
import { interactiveApi } from '@/api/interactive';
import { productMediaUrl } from '@/api/transport';
import { SelectDropdown } from '@/components/common/SelectDropdown';
import { LazyStyle } from '../common/LazyStyle';
import interactiveCss from './interactive.css?inline';
import interactiveHubCss from './interactive-hub.css?inline';
import { buildWorkspacePath } from '@/router/paths';
import { useAppStore } from '@/store/useAppStore';
import { trackUiClick } from '@/tracking/tracert';
import { difficultyLabels, TemplateTopologyPreview } from './TemplateTopologyPreview';

const HUB_POSTERS = [
  { name: 'midnight-station', focus: '50% 28%' },
  { name: 'game-cyber-boss', focus: '50% 34%' },
  { name: 'palace-reborn', focus: '50% 26%' },
  { name: 'game-fantasy-fork', focus: '50% 34%' },
  { name: 'neon-rain', focus: '50% 28%' },
  { name: 'game-anime-mystery', focus: '50% 24%' },
  { name: 'rooftop-sunset', focus: '50% 36%' },
  { name: 'game-pixel-dungeon', focus: '50% 48%' },
] as const;

const row: CSSProperties = { display: 'flex', gap: 'var(--od-space-10)', alignItems: 'center', flexWrap: 'wrap' };
const grid: CSSProperties = { display: 'grid', gap: 'var(--od-space-16)', gridTemplateColumns: 'repeat(auto-fit,minmax(min(320px,100%),1fr))' };
const panel: CSSProperties = { display: 'grid', gap: 'var(--od-space-12)', alignContent: 'start', padding: 'var(--od-space-20)',
  background: 'var(--otv-surface-1)', border: '1px solid var(--otv-border-subtle)', borderRadius: 'var(--otv-radius-lg)' };

export function ScriptImport({ zh, busy, onImport }: {
  zh: boolean;
  busy: boolean;
  onImport: (scriptText: string, title?: string) => void;
}) {
  const { hub } = getInteractiveStudioCopy(zh);
  const fileInput = useRef<HTMLInputElement>(null);
  const [text, setText] = useState('');
  const [title, setTitle] = useState('');
  const [reading, setReading] = useState(false);
  const [error, setError] = useState(false);
  return (
    <div className="otv-ig-script" style={{ display: 'grid', gap: 'var(--od-space-12)' }}>
      <h3>{hub.importScript}</h3>
      <input ref={fileInput} data-testid="interactive-script-file" type="file" hidden accept=".txt,.md,.markdown,text/plain,text/markdown"
        onChange={async event => {
          const file = event.currentTarget.files?.[0];
          event.currentTarget.value = '';
          if (!file) return;
          setReading(true);
          setError(false);
          try {
            setText(await file.text());
            setTitle(file.name.replace(/\.[^.]+$/, ''));
          } catch {
            setError(true);
          } finally {
            setReading(false);
          }
        }} />
      <textarea className="otv-ig-textarea" data-testid="interactive-script-text" rows={5}
        aria-label={hub.script} disabled={reading || busy} value={text}
        onChange={event => setText(event.target.value)}
        placeholder={hub.scriptExample} />
      {error && <span role="alert">{hub.fileError}</span>}
      <div style={row}>
        <Button variant="secondary" icon={<RiUploadLine />} disabled={busy || reading} onClick={() => fileInput.current?.click()}>
          {hub.chooseFile}
        </Button>
        <Button data-testid="interactive-import-script" icon={<RiGitBranchLine />} disabled={busy || reading || !text.trim()}
          onClick={() => onImport(text.trim(), title || undefined)}>{hub.buildTree}</Button>
      </div>
    </div>
  );
}

function TemplateLibrary({ zh, busy, creatingTemplateId, templates: catalog, refreshing, onRefresh, onCreate }: {
  zh: boolean;
  busy: boolean;
  creatingTemplateId: string | null;
  templates: InteractiveTemplateMeta[];
  refreshing: boolean;
  onRefresh: () => void;
  onCreate: (id: string) => void;
}) {
  const { hub } = getInteractiveStudioCopy(zh);
  const [kind, setKind] = useState('');
  const [category, setCategory] = useState('');
  const [difficulty, setDifficulty] = useState('');
  const [ratio, setRatio] = useState('');
  const categories = new Set(catalog.flatMap(item => item.category ? [item.category] : []));
  const templates = catalog.filter(item =>
    (!kind || kind === (item.kind ?? 'playable')) && (!category || category === item.category)
    && (!difficulty || difficulty === (item.difficulty ?? 'beginner')) && (!ratio || ratio === item.aspectRatio));
  const all = hub.all;
  function pills(label: string, options: Record<string, string>, value: string, select: (id: string) => void) {
    return <div role="group" aria-label={label} style={{ ...row, gap: 'var(--od-space-6)' }}>
      {Object.entries(options).map(([id, text]) => <Button key={id} size="sm" variant={value === id ? 'secondary' : 'ghost'}
        aria-pressed={value === id} onClick={() => select(id)} style={{ borderRadius: 'var(--otv-radius-pill)' }}>
        {text}
      </Button>)}
    </div>;
  }
  return <section className="otv-ig-stack">
    <div style={{ ...row, justifyContent: 'space-between' }}>
      <h2>{hub.templates}</h2>
      <Button size="sm" variant="ghost" icon={<RiRefreshLine />} data-testid="interactive-refresh-templates"
        disabled={refreshing || busy} onClick={onRefresh}>
        {hub.refreshTemplates}
      </Button>
    </div>
    <div style={{ ...row, justifyContent: 'space-between' }}>
      {pills(hub.type, { '': all, playable: hub.samples, skeleton: hub.skeletons }, kind, setKind)}
      <div style={row}>
        <SelectDropdown variant="outline" ariaLabel={hub.difficulty} value={difficulty} onValueChange={setDifficulty}
          options={[{ value: '', label: hub.allLevels }, ...Object.entries(difficultyLabels(zh)).map(([value, label]) => ({ value, label }))]} />
        <SelectDropdown variant="outline" ariaLabel={hub.ratio} value={ratio} onValueChange={setRatio}
          options={[{ value: '', label: hub.allRatios }, { value: '16:9', label: '16:9' }, { value: '9:16', label: '9:16' }]} />
      </div>
    </div>
    {pills(hub.category, { '': all, ...Object.fromEntries(Array.from(categories, name => [name, name])) }, category, setCategory)}
    {!templates.length && <div className="otv-ig-empty" role="status">
      {hub.noMatches}
      <Button size="sm" variant="ghost" onClick={() => { setKind(''); setCategory(''); setDifficulty(''); setRatio(''); }}>
        {hub.clearFilters}
      </Button>
    </div>}
    <div className="otv-ig-templates" style={{ ...grid, gridTemplateColumns: 'repeat(auto-fill,minmax(min(320px,100%),1fr))' }}>
      {templates.map(template => {
        const isLoadingThis = creatingTemplateId === template.id && template.hasRealVideo;
        return (
          <article key={template.id} className="otv-ig-card" style={{ ...panel, padding: 'var(--od-space-16)' }}>
            <TemplateTopologyPreview template={template} zh={zh} />
            <div style={row}>
              <h3>{template.title}</h3>
              {template.category && <span className="otv-ig-chip">{template.category}</span>}
            </div>
            <p>{template.description}</p>
            <div className="otv-ig-stack">
              <span>{hub.templateStats(template)}</span>
              <small>{template.tags.join(' · ')}</small>
            </div>
            <Button variant="secondary" data-testid={`interactive-template-${template.id}`} disabled={busy} onClick={() => onCreate(template.id)}>
              {isLoadingThis ? hub.downloadingTemplate : template.kind === 'skeleton' ? hub.useTemplate : hub.trySample}
            </Button>
          </article>
        );
      })}
    </div>
  </section>;
}

export function InteractiveHubView() {
  const locale = useAppStore(state => state.locale);
  const standalone = useAppStore(state => state.standalone);
  const { hub, isZh: zh } = getInteractiveStudioCopy(locale);
  const shareCopy = getInteractiveShareCopy(locale);
  const projects = useAppStore(state => state.projects);
  const activeProjectId = useAppStore(state => state.activeProjectId);
  const createProject = useAppStore(state => state.createProject);
  const deleteProject = useAppStore(state => state.deleteProject);
  const pushToast = useAppStore(state => state.pushToast);
  const navigate = useNavigate();
  const [stories, setStories] = useState<InteractiveStorySummary[]>();
  const [templates, setTemplates] = useState<InteractiveTemplateMeta[]>(INTERACTIVE_TEMPLATES);
  const [refreshingTemplates, setRefreshingTemplates] = useState(false);
  const [creatingTemplateId, setCreatingTemplateId] = useState<string | null>(null);
  const [shareTarget, setShareTarget] = useState<{ projectId: string; story: InteractiveStoryDocument } | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [reload, setReload] = useState(0);
  const [busy, setBusy] = useState(false);
  const [projectId, setProjectId] = useState(activeProjectId);
  const [canvasId, setCanvasId] = useState('');
  const canvasPanel = useRef<HTMLElement>(null);
  const scriptPanel = useRef<HTMLElement>(null);
  const templateReqSeq = useRef(0);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const project = projects.find(item => item.id === projectId) ?? projects[0];
  const canvas = project?.canvases.find(item => item.id === (canvasId || project.activeCanvasId)) ?? project?.canvases[0];
  const featured = templates.find(template => template.featured) ?? templates[0];
  const latestStory = stories?.[0];
  useEffect(() => {
    let cancelled = false;
    setLoadError(false);
    interactiveApi.listAllStories().then(result => {
      if (!cancelled) setStories(result.stories);
    }).catch(() => { if (!cancelled) setLoadError(true); });
    return () => { cancelled = true; };
  }, [reload]);

  useEffect(() => {
    const reqId = ++templateReqSeq.current;
    interactiveApi.listTemplates({ locale }).then(result => {
      if (mounted.current && reqId === templateReqSeq.current && result.templates.length > 0) {
        setTemplates(result.templates);
      }
    }).catch(() => {
      // fail-open: keep bundled built-in interactive templates if catalog fetch fails.
      return undefined;
    });
  }, [locale]);

  function refreshTemplates() {
    if (refreshingTemplates) return;
    const reqId = ++templateReqSeq.current;
    setRefreshingTemplates(true);
    interactiveApi.listTemplates({ locale, refresh: true }).then(result => {
      if (!mounted.current || reqId !== templateReqSeq.current) return;
      if (result.templates.length > 0) setTemplates(result.templates);
      if (result.syncError) pushToast(result.syncError, 'error');
    }).catch(error => {
      if (!mounted.current || reqId !== templateReqSeq.current) return;
      pushToast(error instanceof Error ? error.message : hub.operationFailed, 'error');
    }).finally(() => {
      if (mounted.current) setRefreshingTemplates(false);
    });
  }

  function open(owner: string, id: string, play = false, targetCanvasId?: string) {
    const params = new URLSearchParams({ story: id });
    if (play) {
      params.set('mode', 'play');
      trackUiClick('interactive', 'play_story', { work_id: owner, trigger: 'hub' });
    }
    void navigate(`${buildWorkspacePath(owner, 'interactive', targetCanvasId)}?${params}`);
  }
  async function run(operation: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    try {
      await operation();
    } catch (error) {
      pushToast(error instanceof Error ? error.message : hub.operationFailed, 'error');
    } finally {
      setBusy(false);
    }
  }
  function create(body: Parameters<typeof interactiveApi.createStory>[1]) {
    const trackedTemplateId = body.templateId ? normalizeTrackingTemplateId(body.templateId, true) : undefined;
    trackUiClick('interactive', 'create_story', {
      option_value: body.mode,
      ...(trackedTemplateId ? { template_id: trackedTemplateId } : {}),
      trigger: 'hub',
    });
    void run(async () => {
      setCreatingTemplateId(body.templateId ?? null);
      let ownerId: string | null = null;
      try {
        const template = templates.find(item => item.id === body.templateId);
        const owner = await createProject({
          name: template?.title ?? body.title ?? hub.untitled,
          aspectRatio: template?.aspectRatio ?? '16:9', launchAgent: false,
        });
        ownerId = owner.id;
        const { story } = await interactiveApi.createStory(owner.id, body);
        ownerId = null;
        open(owner.id, story.id);
      } catch (error) {
        if (ownerId) {
          await deleteProject(ownerId).catch(() => {
            // fail-open: preserve original creation failure if empty-project rollback fails.
            return false;
          });
        }
        throw error;
      } finally {
        setCreatingTemplateId(null);
      }
    });
  }
  const myStoriesSection = (loadError || (stories && stories.length > 0)) && (
    <section className="otv-ig-stack">
      <h2>{hub.myFilms}</h2>
      <div className="otv-ig-library" data-testid="interactive-story-list" style={grid}>
        {loadError ? (
          <Button variant="outline" onClick={() => setReload(reload + 1)}>{hub.loadFailed}</Button>
        ) : stories?.map(item => (
          <article key={`${item.projectId}:${item.id}`} className="otv-ig-card" style={panel} data-testid={`interactive-story-${item.id}`}>
            <small>{item.projectName ?? item.projectId}</small>
            <h3>{item.title}</h3>
            <span>{hub.filmStats(item)}</span>
            <span style={row}>
              <Badge dot variant={item.publishable ? 'success' : 'warning'} />
              {item.publishable ? hub.ready
                : item.errorCount ? hub.issues(item.errorCount) : hub.reviewNeeded}
              {standalone && item.share?.status === 'published' && (
                <span data-testid={`interactive-shared-badge-${item.id}`} style={{ display: 'inline-flex', alignItems: 'center', gap: 'var(--od-space-4)' }}>
                  <Badge dot variant="success" />
                  {typeof item.share.plays === 'number'
                    ? shareCopy.sharedWithPlays(item.share.plays)
                    : shareCopy.sharedBadge}
                </span>
              )}
            </span>
            <div style={row}>
              <Button size="sm" disabled={busy} onClick={() => open(item.projectId, item.id)}>{hub.edit}</Button>
              <Button size="sm" variant="secondary" icon={<RiPlayFill />} disabled={busy} data-testid={`interactive-play-${item.id}`}
                onClick={() => open(item.projectId, item.id, true)}>{hub.playNow}</Button>
              {standalone && <IconButton
                variant="ghost"
                icon={<RiShareForwardLine />}
                disabled={busy}
                aria-label={shareCopy.manageShare}
                title={shareCopy.manageShare}
                data-testid={`interactive-share-${item.id}`}
                onClick={() => void run(async () => {
                  trackUiClick('interactive', 'share_story', { work_id: item.projectId, option_value: 'open', trigger: 'hub' });
                  const loaded = await interactiveApi.getStory(item.projectId, item.id);
                  setShareTarget({ projectId: item.projectId, story: loaded.story });
                })}
              />}
              {standalone && item.share?.status === 'published' && item.share.url && (
                <IconButton
                  variant="ghost"
                  icon={<RiFileCopyLine />}
                  disabled={busy}
                  aria-label={shareCopy.copyQuickLink}
                  title={shareCopy.copyQuickLink}
                  data-testid={`interactive-copy-share-${item.id}`}
                  onClick={() => {
                    const url = item.share?.url;
                    if (!url) return;
                    trackUiClick('interactive', 'share_story', { work_id: item.projectId, option_value: 'copy', trigger: 'hub' });
                    if (!navigator.clipboard?.writeText) {
                      pushToast(shareCopy.copyFailed, 'error');
                      return;
                    }
                    void navigator.clipboard.writeText(url).then(
                      () => pushToast(shareCopy.copied, 'success'),
                      () => pushToast(shareCopy.copyFailed, 'error'),
                    );
                  }}
                />
              )}
              <IconButton variant="ghost" icon={<RiDeleteBinLine />} disabled={busy} aria-label={hub.deleteFilm}
                data-testid={`interactive-delete-${item.id}`} onClick={() => {
                  if (!window.confirm(hub.confirmDelete(item.title))) return;
                  void run(async () => {
                    await interactiveApi.deleteStory(item.projectId, item.id);
                    setStories(previous => previous?.filter(story => story.id !== item.id || story.projectId !== item.projectId));
                  });
                }} />
            </div>
          </article>
        ))}
      </div>
    </section>
  );
  return (
    <div className="otv-ig-hub" data-testid="interactive-hub">
      <LazyStyle id="interactive" css={interactiveCss} />
      <LazyStyle id="interactive-hub" css={interactiveHubCss} />
      <header className="otv-ig-hub-hero" aria-labelledby="otv-ig-hub-title">
        <div className="otv-ig-poster-strip" aria-hidden="true">
          <div className="otv-ig-poster-track" style={{ '--poster-count': HUB_POSTERS.length } as CSSProperties}>
            {[0, 1].map(copy => (
              <div className="otv-ig-poster-set" key={copy}>
                {HUB_POSTERS.map(({ name, focus }) => (
                  <img
                    key={name}
                    src={productMediaUrl(`/stills/ig-${name}.webp`)}
                    style={{ objectPosition: focus }}
                    alt=""
                    decoding="async"
                  />
                ))}
              </div>
            ))}
          </div>
        </div>
        <div className="otv-ig-hub-intro">
          <h1 id="otv-ig-hub-title">{hub.title}</h1>
          <p>{hub.subtitle}</p>
        </div>
        <div className="otv-ig-hub-actions">
          {latestStory && (
            <Button icon={<RiEditLine />} data-testid="interactive-resume-latest" disabled={busy}
              onClick={() => open(latestStory.projectId, latestStory.id)}>
              {hub.resume(latestStory.title)}
            </Button>
          )}
          <Button variant={latestStory ? 'secondary' : 'primary'} icon={<RiPlayFill />} data-testid="interactive-create-featured"
            disabled={busy} onClick={() => create({ mode: 'template', templateId: featured.id })}>
            {hub.tryFeatured(featured.title)}
          </Button>
          <Button variant="secondary" icon={<RiAddLine />} data-testid="interactive-create-blank"
            disabled={busy} onClick={() => create({ mode: 'blank' })}>{hub.newBlank}</Button>
          <Button variant="secondary" onClick={() => scriptPanel.current?.querySelector('textarea')?.focus()}>
            {hub.importScript}
          </Button>
          <Button variant="secondary" onClick={() => canvasPanel.current?.scrollIntoView({ block: 'center' })}>
            {hub.importCanvas}
          </Button>
        </div>
      </header>
      <div className="otv-ig-hub-body">
        {myStoriesSection}
        <TemplateLibrary zh={zh} busy={busy} creatingTemplateId={creatingTemplateId} templates={templates}
          refreshing={refreshingTemplates} onRefresh={refreshTemplates}
          onCreate={templateId => create({ mode: 'template', templateId })} />
        <Divider />
        <div style={grid}>
          <section ref={canvasPanel} className="otv-ig-card" style={panel}>
            <h3>{hub.importExisting}</h3>
            <SelectDropdown
              testId="interactive-project"
              variant="outline"
              size="sm"
              ariaLabel={hub.selectProject}
              placeholder={hub.noProjects}
              disabled={busy || !projects.length}
              value={project?.id ?? ''}
              style={{ width: '100%' }}
              options={projects.map(item => ({ value: item.id, label: item.name }))}
              onValueChange={nextId => { setProjectId(nextId); setCanvasId(''); }}
            />
            <SelectDropdown
              testId="interactive-canvas"
              variant="outline"
              size="sm"
              ariaLabel={hub.projectCanvas}
              placeholder={hub.noCanvases}
              disabled={busy || !canvas}
              value={canvas?.id ?? ''}
              style={{ width: '100%' }}
              options={(project?.canvases ?? []).map(item => ({ value: item.id, label: item.name }))}
              onValueChange={setCanvasId}
            />
            <Button data-testid="interactive-import-canvas" disabled={!project || !canvas || busy} onClick={() => void run(async () => {
              trackUiClick('interactive', 'import_canvas', { work_id: project.id, trigger: 'hub' });
              const { story } = await interactiveApi.importFromCanvas(project.id, { canvasId: canvas.id });
              open(project.id, story.id, false, canvas.id);
            })}>{hub.importCreate}</Button>
          </section>
          <section ref={scriptPanel} className="otv-ig-card" style={panel}>
            <ScriptImport zh={zh} busy={busy} onImport={(scriptText, title) => create({ mode: 'script', scriptText, title })} />
          </section>
        </div>
      </div>
      {standalone && shareTarget && (
        <InteractiveShareModal
          projectId={shareTarget.projectId}
          story={shareTarget.story}
          locale={locale}
          hasUnsavedEdits={false}
          onSaveBeforeShare={async () => true}
          onFocusIssue={() => open(shareTarget.projectId, shareTarget.story.id)}
          onStatusChange={next => {
            setStories(previous => previous?.map(entry => (
              entry.projectId === shareTarget.projectId && entry.id === shareTarget.story.id
                ? {
                    ...entry,
                    share: next.active
                      ? {
                          status: next.active.status,
                          url: next.active.url,
                          version: next.active.version,
                          freshness: next.freshness,
                          plays: next.active.stats?.plays,
                          uniquePlayers: next.active.stats?.uniquePlayers,
                          updatedAt: next.active.updatedAt,
                        }
                      : undefined,
                  }
                : entry
            )));
          }}
          onClose={() => setShareTarget(null)}
        />
      )}
    </div>
  );
}
