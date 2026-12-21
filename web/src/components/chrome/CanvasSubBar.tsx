import { ExportJobActions, exportStage } from '../common/ExportJobActions';
import { getInteractiveStudioCopy } from '@/i18n/interactive-studio';
import { BRAND } from '@shared/brand';
import { mediaLimitMessage } from '@shared/media-limit';
import type { WorkflowJob } from '@shared/types';
import { formatQueuedReason, pendingOrderNotice, queueCopy, videoOrders } from '../../i18n/video-orders';
import { classifyNodeError } from '../../utils/monetization';
import { displayNodeLabel } from '../../utils/nodeVisuals';
import { PortalContainer } from '../../productRoot';
import { formatUserError } from '../../utils/errorDisplay';
import { use, useEffect, useRef, useState } from 'react';
import RiAddLine from 'open-design-ui/icons/add-line';
import RiArchiveStackLine from 'open-design-ui/icons/archive-stack-line';
import RiArtboard2Line from 'open-design-ui/icons/artboard-2-line';
import RiListCheck3 from 'open-design-ui/icons/list-check-3';
import RiListUnordered from 'open-design-ui/icons/list-unordered';
import RiArrowGoBackLine from 'open-design-ui/icons/arrow-go-back-line';
import RiArrowGoForwardLine from 'open-design-ui/icons/arrow-go-forward-line';
import RiBookmark2Line from 'open-design-ui/icons/bookmark-2-line';
import RiDeleteBinLine from 'open-design-ui/icons/delete-bin-line';
import RiMoreLine from 'open-design-ui/icons/more-line';
import RiPencilLine from 'open-design-ui/icons/pencil-line';
import RiShareLine from 'open-design-ui/icons/share-line';
import RiStopFill from 'open-design-ui/icons/stop-fill';
import { Badge } from 'open-design-ui/badge';
import { Button } from 'open-design-ui/button';
import { cn } from 'open-design-ui/cn';
import { Dropdown, DropdownContent, DropdownItem, DropdownSeparator, DropdownTrigger } from 'open-design-ui/dropdown';
import { IconButton } from 'open-design-ui/icon-button';
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from 'open-design-ui/popover';
import { useLocation, useNavigate } from 'react-router';
import { buildWorkspacePath, parseWorkspacePath } from '../../router/paths';
import { canOpenExport, confirmCanvasLeave, useAppStore, useCanvasSaveStatus } from '../../store/useAppStore';
import { useI18n } from '../../store/useI18n';
import { trackUiClick } from '../../tracking/tracert';
import { useElementViewed } from '../../tracking/useElementViewed';
import '../../styles/loading.css';
import { ConfirmDialog } from '../common/ConfirmDialog';
import { OpenTvMark } from '../common/OpenTvMark';
import { SelectDropdown } from '../common/SelectDropdown';
import { RenameCanvasDialog } from './RenameCanvasDialog';
import { LazyStyle } from '../common/LazyStyle';
import canvasSubbarCss from './canvas-subbar.css?inline';

interface PendingCanvasDelete {
  projectId: string;
  canvasId: string;
  name: string;
  positionIndex: number;
  nodeCount: number;
  isActive: boolean;
  hasDuplicateName: boolean;
}

// Keep aligned 1-to-1 with @container canvas-subbar breakpoints in canvas-subbar.css.
const SUBBAR_BP = {
  LABELS_MD: 1320,
  OVERFLOW_SECONDARY: 1220,
  COMPACT_CHROME: 960,
  COMPACT_ACTIONS: 820,
  COMPACT_PRIMARY: 680,
  COLLAPSE_UTILITIES: 580,
  ULTRA_NARROW: 460,
} as const;

const jobBadge: Partial<Record<WorkflowJob['status'], string>> = {
  running: 'otv-badge-cyan', completed: 'otv-badge-success', error: 'otv-badge-danger',
};

export function CanvasSubBar({ hostChrome = false, inert = false }: { hostChrome?: boolean; inert?: boolean }) {
  const t = useI18n();
  const location = useLocation();
  const navigate = useNavigate();
  const locale = useAppStore((s) => s.locale);
  const projects = useAppStore((s) => s.projects);
  const project = useAppStore((s) => s.getActiveProject());
  const activeProjectId = project?.id;
  const createProject = useAppStore((s) => s.createProject);
  const activeCanvasId = useAppStore((s) => s.activeCanvasId);
  const exportEnabled = useAppStore(canOpenExport);
  const loadedCanvases = useAppStore((s) => s.canvases);
  const viewMode = useAppStore((s) => s.viewMode);
  const saveStatus = useCanvasSaveStatus();
  const flushCanvasSaves = useAppStore(s => s.canvasSaves.flushAll);
  const projectSync = useAppStore((s) => s.syncState);
  const syncState = saveStatus === 'synced' ? projectSync : saveStatus;
  const { chrome: copy, isZh } = getInteractiveStudioCopy(locale);
  const allJobs = useAppStore((s) => s.jobs);
  const agentTasks = useAppStore((s) => s.agentTasks);
  const openAgentTask = useAppStore((s) => s.openAgentTask);
  const stopAgentSession = useAppStore((s) => s.stopAgentSession);
  const canUndo = useAppStore((s) => s.canUndo);
  const canRedo = useAppStore((s) => s.canRedo);

  const createCanvas = useAppStore((s) => s.createCanvas);
  const deleteCanvas = useAppStore((s) => s.deleteCanvas);
  const undo = useAppStore((s) => s.undo);
  const redo = useAppStore((s) => s.redo);
  const cancelJob = useAppStore((s) => s.cancelJob);
  const recoverVideoOrder = useAppStore(s => s.recoverVideoOrder);
  const [recovering, setRecovering] = useState<string>();
  const saveTemplate = useAppStore((s) => s.saveTemplate);
  const openModal = useAppStore((s) => s.openModal);
  const portalContainer = use(PortalContainer);

  const [canvasMenuOpen, setCanvasMenuOpen] = useState(false);
  const [creatingCanvas, setCreatingCanvas] = useState(false);
  const [jobsMenuOpen, setJobsMenuOpen] = useState(false);
  const [saveTemplateOpen, setSaveTemplateOpen] = useState(false);
  const [moreMenuOpen, setMoreMenuOpen] = useState(false);
  const [moreMenuWidth, setMoreMenuWidth] = useState(1440);
  const [overflowAnchor, setOverflowAnchor] = useState<'jobs' | null>(null);
  const [templateName, setTemplateName] = useState('');
  const [templateDesc, setTemplateDesc] = useState('');
  const [row2El, setRow2El] = useState<HTMLDivElement | null>(null);
  const [renameTarget, setRenameTarget] = useState<{ projectId: string; id: string } | null>(null);
  const [pendingDelete, setPendingDelete] = useState<PendingCanvasDelete | null>(null);
  const [deletingCanvas, setDeletingCanvas] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const deletingRef = useRef(false);
  const switcherBtnRef = useRef<HTMLButtonElement | null>(null);
  const moreBtnRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    if (!pendingDelete || deletingCanvas) return;
    const targetStillExists = Boolean(
      project &&
        project.id === pendingDelete.projectId &&
        (project.canvases ?? []).some((c) => c.id === pendingDelete.canvasId),
    );
    if (!targetStillExists) {
      setPendingDelete(null);
      setDeleteError(null);
    }
  }, [pendingDelete, deletingCanvas, project]);

  useElementViewed(
    Boolean(project && jobsMenuOpen),
    project && jobsMenuOpen ? `canvas_header:jobs:${project.id}` : null,
    'canvas_header',
    'jobs_popover',
    activeProjectId ? { work_id: activeProjectId } : undefined,
  );
  useElementViewed(
    Boolean(project && saveTemplateOpen),
    project && saveTemplateOpen ? `canvas_header:save_template:${project.id}` : null,
    'canvas_header',
    'save_template_popover',
    activeProjectId ? { work_id: activeProjectId } : undefined,
  );

  if (!project) return null;

  const canvases = project.canvases ?? [];
  const currentCanvas = canvases.find(c => c.id === activeCanvasId);
  // The durable receipt below replaces local timeout entries, which would
  // otherwise keep saying "waiting" after the video was recovered.
  const jobs = allJobs.filter(job => job.projectId === project.id && job.status !== 'waiting');
  const currentViewMode = parseWorkspacePath(location.pathname)?.viewMode ?? viewMode;
  const suffix = currentViewMode === 'interactive' ? location.search : '';
  const canvasNameCounts = new Map<string, number>();
  for (const c of canvases) {
    canvasNameCounts.set(c.name, (canvasNameCounts.get(c.name) ?? 0) + 1);
  }
  const cd = t.modals.canvasDelete;

  const handleCancelDelete = () => {
    if (deletingRef.current) return;
    setPendingDelete(null);
    setDeleteError(null);
  };

  const handleConfirmDelete = async () => {
    if (!pendingDelete || deletingRef.current) return;
    deletingRef.current = true;
    setDeletingCanvas(true);
    setDeleteError(null);
    const target = pendingDelete;
    try {
      const result = await deleteCanvas(target.projectId, target.canvasId, { silentError: true });
      if (result.cancelled) {
        setPendingDelete(null);
        return;
      }
      if (!result.ok) {
        setDeleteError(
          result.error
            ? formatUserError(result.error, useAppStore.getState().locale)
            : cd.deleteErrorFallback,
        );
        return;
      }
      trackUiClick('canvas_header', 'delete_canvas', { work_id: target.projectId });
      setPendingDelete(null);
      setDeleteError(null);
      if (target.canvasId === activeCanvasId && result.activeCanvasId) {
        const path = buildWorkspacePath(target.projectId, currentViewMode, result.activeCanvasId);
        void navigate(path + suffix, { replace: true });
      }
    } finally {
      deletingRef.current = false;
      setDeletingCanvas(false);
    }
  };
  const activeJobs = jobs.filter((j) => j.status === 'running' || j.status === 'queued');
  const activeWorkflowIdsWithChildren = new Set<string>();
  for (const j of activeJobs) {
    if (j.workflowJobId) activeWorkflowIdsWithChildren.add(j.workflowJobId);
  }
  const activeJobCount = activeJobs.filter(
    (j) => !(j.kind === 'workflow' && activeWorkflowIdsWithChildren.has(j.id)),
  ).length;
  const activeAgentTasks = agentTasks.filter((t) => t.state === 'running' || t.state === 'waiting');
  const videoCopy = videoOrders[locale];
  const recoverable = project.videoOrders?.filter(o => o.canvasId === activeCanvasId && (o.status === 'pending' || o.status === 'succeeded')
    && !activeJobs.some(job => job.id === (o.jobId ?? o.id))) ?? [];
  const totalRunningCount = activeJobCount + activeAgentTasks.length;

  const exportHint = t.workspace.addNodeBeforeExport;
  const qCopy = queueCopy[locale];
  const localizeJobKind = (kind: WorkflowJob['kind']): string => qCopy.jobKind[kind] ?? kind;
  const getJobTitle = (j: WorkflowJob): string => {
    if (j.nodeId) {
      const doc =
        loadedCanvases[`${j.projectId}:${j.canvasId}`] ??
        (activeCanvasId ? loadedCanvases[`${project.id}:${activeCanvasId}`] : undefined);
      const node = doc?.nodes.find((n) => n.id === j.nodeId);
      if (node) return displayNodeLabel(node.data);
    }
    return localizeJobKind(j.kind);
  };
  const formatJobStatus = (j: WorkflowJob): string => {
    switch (j.status) {
      case 'queued':
        return qCopy.queued;
      case 'running': {
        if (j.kind === 'stitch' || j.kind === 'export') return exportStage(j, t.exportTask);
        const pct = typeof j.progress === 'number' && Number.isFinite(j.progress) && j.progress > 0
          ? Math.round(j.progress)
          : 0;
        return pct > 0 ? `${qCopy.running} · ${pct}%` : qCopy.running;
      }
      case 'completed':
        return qCopy.done;
      case 'waiting':
        return videoCopy.pending;
      case 'cancelled':
        return qCopy.cancelled;
      case 'error':
        return qCopy.failed;
    }
  };
  const formatJobMessage = (j: WorkflowJob): string | undefined => {
    if ((j.kind === 'stitch' || j.kind === 'export') && j.status !== 'error') return;
    if (j.status === 'queued') return formatQueuedReason(j, isZh);
    if (j.videoDispatch?.status === 'stopped') {
      return videoCopy.stoppedDuringSubmit(j.videoDispatch.workspaceId || videoCopy.original);
    }
    if (j.videoTask && j.status === 'cancelled') return videoCopy.stopped;
    const raw = j.status === 'error' ? (j.error || j.message) : j.message;
    if (!raw) return undefined;
    if (j.status === 'error') {
      const code = classifyNodeError(raw);
      const friendly = code ? mediaLimitMessage(code, isZh) : undefined;
      if (friendly) return friendly;
    }
    return raw;
  };
  const activeWorkflowJobs = jobs.filter(
    (j) => j.kind === 'workflow' && (j.status === 'running' || j.status === 'queued'),
  );
  const activeWorkflowIdSet = new Set(activeWorkflowJobs.map((j) => j.id));
  const nonPinnedJobs = jobs.filter((j) => !activeWorkflowIdSet.has(j.id));
  const activeRunningJobs = nonPinnedJobs
    .filter((j) => j.status === 'running')
    .sort((a, b) => a.startedAt.localeCompare(b.startedAt));
  const activeQueuedJobs = nonPinnedJobs
    .filter((j) => j.status === 'queued')
    .sort((a, b) => {
      const aAhead = typeof a.queueAhead === 'number' ? a.queueAhead : Number.MAX_SAFE_INTEGER;
      const bAhead = typeof b.queueAhead === 'number' ? b.queueAhead : Number.MAX_SAFE_INTEGER;
      if (aAhead !== bAhead) return aAhead - bAhead;
      return a.startedAt.localeCompare(b.startedAt);
    });
  const terminalJobs = nonPinnedJobs
    .filter((j) => j.status !== 'running' && j.status !== 'queued')
    .sort((a, b) => (b.finishedAt ?? b.startedAt).localeCompare(a.finishedAt ?? a.startedAt));
  const activeDisplayJobs = [...activeRunningJobs, ...activeQueuedJobs];
  const visibleJobs = [
    ...activeDisplayJobs,
    ...terminalJobs.slice(0, Math.max(0, 8 - activeDisplayJobs.length)),
  ];
  const syncLabel = syncState === 'error' ? t.workspace.syncFailed
    : syncState === 'syncing' ? t.workspace.syncing : t.workspace.synced;
  const jobsLabel = t.workspace.activityLabel;
  const jobsTitle = totalRunningCount ? `${jobsLabel} (${totalRunningCount})` : jobsLabel;
  const anyPopoverOpen = canvasMenuOpen || jobsMenuOpen || saveTemplateOpen;

  const showSyncInMore = moreMenuWidth <= SUBBAR_BP.COMPACT_ACTIONS && saveStatus !== 'error';
  const showUndoRedoInMore = moreMenuWidth <= SUBBAR_BP.COLLAPSE_UTILITIES;
  const showJobsInMore = moreMenuWidth <= SUBBAR_BP.ULTRA_NARROW && totalRunningCount === 0;
  const showShareInMore = !hostChrome && moreMenuWidth <= SUBBAR_BP.COLLAPSE_UTILITIES;

  return (
    <div
      ref={setRow2El}
      className="otv-row2" inert={inert}
      data-testid="canvas-sub-bar"
      data-host-chrome={hostChrome ? 'true' : undefined}
      data-popover-open={anyPopoverOpen ? 'true' : undefined}
    >
      <div className="otv-row2-inner">
      <LazyStyle id="canvas-subbar" css={canvasSubbarCss} />
      <div className="otv-row2-left">
        {!hostChrome && (
        <div
          className="otv-brand-emblem"
          title={`${BRAND.displayName} Studio`}
          style={{ padding: 0, border: 'none', background: 'transparent', color: 'var(--otv-text-1)' }}
        >
          <OpenTvMark size={24} decorative={false} title={BRAND.displayName} style={{ display: 'block' }} />
        </div>
        )}

        {hostChrome && (
          <div style={{ display: 'inline-flex', alignItems: 'center', gap: 'var(--od-space-4)' }}>
            <SelectDropdown
              size="xs"
              variant="ghost"
              style={{ maxWidth: 180 }}
              menuStyle={{ maxWidth: 260 }}
              value={project.id}
              ariaLabel={copy.switchProject}
              onValueChange={(nextId) => {
                trackUiClick('project_tab_bar', 'switch_project_tab', {
                  work_id: nextId,
                  trigger: 'host_select',
                });
                void navigate(buildWorkspacePath(nextId, viewMode));
              }}
              options={projects.map((p) => ({ value: p.id, label: p.name }))}
            />
            <IconButton
              type="button"
              variant="ghost"
              size="xs"
              title={copy.newProject}
              aria-label={copy.newProject}
              icon={<RiAddLine size={13} aria-hidden="true" />}
              onClick={async () => {
                if (!await confirmCanvasLeave()) return;
                trackUiClick('project_create', 'create_blank', { trigger: 'host_subbar' });
                const created = await createProject({
                  name: copy.projectName(projects.length + 1),
                  kind: 'short-drama',
                  aspectRatio: '9:16',
                });
                if (created) void navigate(buildWorkspacePath(created.id, viewMode, created.activeCanvasId));
              }}
            />
          </div>
        )}

        {currentCanvas && (
          <div className="otv-current-canvas" title={currentCanvas.name}>
            <RiArtboard2Line size={14} aria-hidden="true" />
            <span className="otv-tab-label">{currentCanvas.name}</span>
          </div>
        )}
        <Button
          type="button"
          variant="plain"
          size="xs"
          className="otv-canvas-action"
          icon={<RiAddLine size={16} aria-hidden="true" />}
          aria-label={t.workspace.addCanvas}
          data-testid="add-canvas-btn"
          loading={creatingCanvas}
          onClick={async () => {
            setCanvasMenuOpen(false);
            trackUiClick('canvas_header', 'create_canvas', {
              work_id: project.id,
              trigger: 'header_bar',
            });
            setCreatingCanvas(true);
            try {
              const created = await createCanvas(project.id);
              if (created) void navigate(buildWorkspacePath(project.id, viewMode, created.id) + suffix);
            } finally {
              setCreatingCanvas(false);
            }
          }}
        />
        <Popover
          open={canvasMenuOpen}
          onOpenChange={(nextOpen) => {
            if (nextOpen) {
              trackUiClick('canvas_header', 'open_canvas_switcher', { work_id: project.id });
            }
            setCanvasMenuOpen(nextOpen);
          }}
        >
          <PopoverTrigger
            render={
              <Button
                ref={switcherBtnRef}
                type="button"
                variant="plain"
                size="xs"
                className="otv-canvas-action"
                aria-label={copy.switchCanvas}
                data-icon-tooltip={copy.canvasCount(canvases.length)}
                data-canvas-count={canvases.length}
                icon={<RiListUnordered size={16} aria-hidden="true" />}
                data-testid="canvas-switcher-btn"
              />
            }
          />
          <PopoverContent
            placement="bottom-end"
            arrow={false}
            sideOffset={6}
            container={row2El}
            positionerClassName="otv-od-positioner"
            className="otv-popover otv-canvas-switcher-popover"
            data-testid="canvas-switcher-popover"
          >
            <PopoverTitle className="otv-canvas-switcher-title">
              {copy.allCanvases}
            </PopoverTitle>
            {canvases.map((c, idx) => {
              const isActive = c.id === activeCanvasId;
              const liveDoc = loadedCanvases[`${project.id}:${c.id}`];
              const displayNodeCount = liveDoc ? liveDoc.nodes.length : (c.nodeCount ?? 0);
              const hasDuplicateName = (canvasNameCounts.get(c.name) ?? 0) > 1;
              const positionIndex = idx + 1;
              const deleteAria = hasDuplicateName
                ? cd.deleteButtonDuplicateAria
                    .replace('{n}', String(positionIndex))
                    .replace('{name}', c.name)
                : cd.deleteButtonAria.replace('{name}', c.name);
              return (
                <div key={c.id} className={cn('otv-form-row otv-canvas-switcher-row', isActive && 'active')}>
                  <Button
                    type="button"
                    variant="plain"
                    className="otv-canvas-switcher-item"
                    aria-current={isActive ? 'page' : undefined}
                    title={c.name}
                    data-testid={`canvas-menu-item-${c.id}`}
                    onClick={() => {
                      setCanvasMenuOpen(false);
                      if (!isActive) {
                        trackUiClick('canvas_header', 'switch_canvas', {
                          work_id: project.id,
                          trigger: 'switcher_menu',
                        });
                      }
                      void navigate(buildWorkspacePath(project.id, viewMode, c.id) + suffix);
                    }}
                  >
                    <span className="otv-canvas-switcher-name-group">
                      <RiArtboard2Line size={14} aria-hidden="true" />
                      <span className="otv-tab-label">{c.name}</span>
                      {hasDuplicateName && (
                        <span className="otv-canvas-switcher-ordinal">#{positionIndex}</span>
                      )}
                    </span>
                    <span className="otv-canvas-switcher-count">{displayNodeCount}</span>
                  </Button>
                  <IconButton
                    type="button"
                    variant="ghost"
                    size="xs"
                    title={copy.renameCanvas}
                    aria-label={copy.renameLabel(positionIndex, c.name)}
                    data-testid={`rename-canvas-btn-${c.id}`}
                    icon={<RiPencilLine size={13} aria-hidden="true" />}
                    onClick={() => {
                      setCanvasMenuOpen(false);
                      setRenameTarget({ projectId: project.id, id: c.id });
                    }}
                  />
                  {canvases.length > 1 && (
                    <IconButton
                      type="button"
                      variant="ghost"
                      size="xs"
                      onClick={() => {
                        setCanvasMenuOpen(false);
                        setDeleteError(null);
                        setPendingDelete({
                          projectId: project.id,
                          canvasId: c.id,
                          name: c.name,
                          positionIndex,
                          nodeCount: displayNodeCount,
                          isActive,
                          hasDuplicateName,
                        });
                      }}
                      title={deleteAria}
                      aria-label={deleteAria}
                      data-testid={`delete-canvas-btn-${c.id}`}
                      icon={<RiDeleteBinLine size={13} aria-hidden="true" />}
                    />
                  )}
                </div>
              );
            })}
          </PopoverContent>
        </Popover>
      </div>

      <div className="otv-row2-right">
        <IconButton
          type="button"
          variant="ghost"
          size="sm"
          className="otv-subbar-undo-btn"
          disabled={!canUndo}
          onClick={() => {
            trackUiClick('canvas_header', 'undo', { work_id: project.id });
            undo();
          }}
          title={`${t.workspace.undo} (Cmd/Ctrl+Z)`}
          aria-label={t.workspace.undo}
          icon={<RiArrowGoBackLine size={14} aria-hidden="true" />}
          data-testid="undo-btn"
        />

        <IconButton
          type="button"
          variant="ghost"
          size="sm"
          className="otv-subbar-redo-btn"
          disabled={!canRedo}
          onClick={() => {
            trackUiClick('canvas_header', 'redo', { work_id: project.id });
            redo();
          }}
          title={`${t.workspace.redo} (Cmd/Ctrl+Shift+Z)`}
          aria-label={t.workspace.redo}
          icon={<RiArrowGoForwardLine size={14} aria-hidden="true" />}
          data-testid="redo-btn"
        />

        {saveStatus === 'error' ? (
          <Button
            type="button"
            variant="plain"
            className="otv-badge otv-badge-danger otv-subbar-sync-error-btn"
            data-testid="retry-canvas-save"
            onClick={() => {
              trackUiClick('canvas_header', 'retry_sync', { work_id: project.id });
              void flushCanvasSaves();
            }}
          >
            {copy.saveFailed} · {copy.retry}
          </Button>
        ) : (
          <span
            className={cn(
              'otv-subbar-sync-pill',
              syncState === 'syncing' && 'is-syncing',
              syncState === 'error' && 'is-error',
            )}
            role="status"
            aria-label={syncLabel}
            data-icon-tooltip={syncLabel}
            title={project.rootDir}
          >
            <Badge
              dot
              size="sm"
              variant={syncState === 'synced' ? 'success' : syncState === 'syncing' ? 'warning' : 'danger'}
            />
            <span className="otv-hide-label-md">{syncLabel}</span>
          </span>
        )}

        <Popover
          open={jobsMenuOpen}
          onOpenChange={(nextOpen) => {
            if (nextOpen) {
              trackUiClick('canvas_header', 'open_jobs', { work_id: project.id });
            }
            setJobsMenuOpen(nextOpen);
            if (!nextOpen && overflowAnchor === 'jobs') {
              setOverflowAnchor(null);
            }
          }}
        >
          <PopoverTrigger
            render={
              <Button
                type="button"
                variant="plain"
                className={cn(
                  'otv-badge otv-subbar-jobs-pill',
                  totalRunningCount === 0 && 'otv-subbar-jobs-idle',
                  totalRunningCount > 0 && 'otv-badge-accent otv-subbar-jobs-running',
                )}
                title={jobsTitle}
                aria-label={jobsTitle}
              >
                <RiListCheck3 size={12} aria-hidden="true" />
                {totalRunningCount > 0 && (
                  <Badge count={totalRunningCount} variant="brand" size="sm" />
                )}
                <span className="otv-hide-label-md">
                  {totalRunningCount > 0 ? t.workspace.runningJobs : jobsLabel}
                </span>
              </Button>
            }
          />
          <PopoverContent
            placement="bottom-end"
            arrow={false}
            sideOffset={6}
            anchor={overflowAnchor === 'jobs' ? moreBtnRef : undefined}
            container={row2El}
            positionerClassName="otv-od-positioner"
            className="otv-popover"
            style={{
              width: 'min(320px, calc(100vw - 24px))',
              maxHeight: 340,
              overflowY: 'auto',
              padding: 'var(--od-space-10)',
              display: 'flex',
              flexDirection: 'column',
              gap: 'var(--od-space-6)',
            }}
          >
            {agentTasks.length > 0 && (
              <>
                <PopoverTitle style={{ fontSize: 'var(--od-text-sm)' }}>
                  {copy.agentTasks}
                </PopoverTitle>
                {agentTasks.slice(0, 5).map((task) => (
                  <div
                    key={`${task.projectId}:${task.id}`}
                    className="otv-queue-row"
                    style={{
                      padding: 'var(--od-space-8) var(--od-space-10)',
                      borderRadius: 'var(--otv-radius-sm)',
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: 'var(--od-space-6)',
                    }}
                  >
                    <Button
                      type="button"
                      variant="plain"
                      style={{
                        flex: 1,
                        minWidth: 0,
                        textAlign: 'left',
                        padding: 0,
                        display: 'flex',
                        flexDirection: 'column',
                        alignItems: 'flex-start',
                        gap: 'var(--od-space-2)',
                      }}
                      onClick={() => {
                        setJobsMenuOpen(false);
                        void openAgentTask(task.projectId, task.id);
                      }}
                    >
                      <span
                        style={{
                          fontWeight: 600,
                          fontSize: 'var(--od-text-sm)',
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap',
                          maxWidth: '100%',
                        }}
                      >
                        {task.title}
                      </span>
                      <span className="otv-muted" style={{ fontSize: 'var(--od-text-xs)' }}>
                        {task.projectName ? `${task.projectName} · ` : ''}
                        {task.agentId} · {task.state}
                      </span>
                    </Button>
                    {task.state === 'running' && (
                      <IconButton
                        type="button"
                        variant="ghost"
                        size="sm"
                        onClick={() => void stopAgentSession(task.projectId, task.id)}
                        title={copy.stopTask}
                        aria-label={copy.stopTask}
                        icon={<RiStopFill size={14} aria-hidden="true" />}
                      />
                    )}
                  </div>
                ))}
              </>
            )}

            <PopoverTitle style={{ fontSize: 'var(--od-text-sm)' }}>
              {copy.renderJobs}
            </PopoverTitle>
            {recoverable.map(order => (
              <div key={order.id} style={{ overflowWrap: 'anywhere', fontSize: 'var(--od-text-sm)' }}>
                <div>{order.workspaceId || videoCopy.original} · {order.taskId}</div>
                <div>
                  {order.status === 'pending' ? pendingOrderNotice(videoCopy, order.waitTimedOut) : videoCopy.ready}
                  {order.actualCostUsd !== undefined && ` · $${order.actualCostUsd}`}{order.supersededBy && ` · ${videoCopy.superseded}`}
                </div>
                <Button
                  type="button"
                  size="sm"
                  variant="secondary"
                  data-testid="recover-video-order"
                  disabled={!!recovering}
                  onClick={async () => {
                    setRecovering(order.id);
                    try { await recoverVideoOrder(order.id); } finally { setRecovering(undefined); }
                  }}
                >
                  {order.status === 'pending' ? videoCopy.query : videoCopy.recover}
                </Button>
              </div>
            ))}
            {activeWorkflowJobs.map((wf) => {
              const wfChildren = activeJobs.filter((j) => j.workflowJobId === wf.id);
              const wfRunning = wfChildren.filter((j) => j.status === 'running').length;
              const wfQueued = wfChildren.filter((j) => j.status === 'queued').length;
              const summaryParts: string[] = [];
              if (wfRunning > 0) summaryParts.push(qCopy.runningCount(wfRunning));
              if (wfQueued > 0) summaryParts.push(qCopy.queuedCount(wfQueued));
              const summaryText =
                summaryParts.length > 0
                  ? summaryParts.join(' · ')
                  : wf.status === 'queued'
                    ? qCopy.queued
                    : qCopy.workflowRunning;
              return (
                <div
                  key={wf.id}
                  className="otv-queue-row"
                  style={{
                    padding: 'var(--od-space-8) var(--od-space-10)',
                    borderRadius: 'var(--otv-radius-sm)',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 'var(--od-space-8)',
                  }}
                >
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--od-space-2)', minWidth: 0 }}>
                    <span
                      style={{
                        fontWeight: 600,
                        fontSize: 'var(--od-text-sm)',
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                      }}
                    >
                      {localizeJobKind('workflow')}
                    </span>
                    <span className="otv-muted" style={{ fontSize: 'var(--od-text-xs)' }}>
                      {summaryText}
                    </span>
                  </div>
                  {wf.cancellable !== false && (
                    <Button
                      type="button"
                      variant="secondary"
                      size="xs"
                      data-testid={`cancel-job-${wf.id}`}
                      onClick={() => {
                        trackUiClick('canvas_run', 'cancel_job', {
                          option_value: wf.kind,
                          ...(activeProjectId ? { work_id: activeProjectId } : {}),
                        });
                        void cancelJob(wf.id);
                      }}
                    >
                      {qCopy.stopAll}
                    </Button>
                  )}
                </div>
              );
            })}
            {visibleJobs.length === 0 && activeWorkflowJobs.length === 0 && !recoverable.length ? (
              <div
                className="otv-subtle"
                style={{ padding: 'var(--od-space-6) var(--od-space-2)', fontSize: 'var(--od-text-sm)' }}
              >
                {t.app.empty}
              </div>
            ) : (
              visibleJobs.map((j) => {
                const jobTitle = getJobTitle(j);
                const jobMessage = formatJobMessage(j);
                const isQueuedRow = j.status === 'queued';
                return (
                  <div
                    key={j.id}
                    className="otv-queue-row"
                    style={{
                      padding: 'var(--od-space-8) var(--od-space-10)',
                      borderRadius: 'var(--otv-radius-sm)',
                      display: 'flex',
                      flexDirection: 'column',
                      gap: 'var(--od-space-4)',
                    }}
                  >
                    <div className="otv-queue-heading">
                      <div className="otv-queue-identity">
                        <span
                          title={jobTitle}
                          style={{
                            fontWeight: 600,
                            fontSize: 'var(--od-text-sm)',
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                            whiteSpace: 'nowrap',
                            minWidth: 0,
                          }}
                        >
                          {jobTitle}
                        </span>
                        <span className={('otv-badge ' + (jobBadge[j.status] ?? '')).trim()}>{formatJobStatus(j)}</span>
                      </div>
                      {j.cancellable !== false && (j.status === 'running' || isQueuedRow) && (
                        <IconButton
                          type="button"
                          variant="ghost"
                          size="xs"
                          onClick={() => {
                            trackUiClick('canvas_run', 'cancel_job', {
                              option_value: j.kind,
                              ...(activeProjectId ? { work_id: activeProjectId } : {}),
                            });
                            void cancelJob(j.id);
                          }}
                          title={isQueuedRow ? qCopy.cancelQueue : t.workspace.cancelJob}
                          aria-label={isQueuedRow ? qCopy.cancelQueue : t.workspace.cancelJob}
                          icon={<RiStopFill size={14} aria-hidden="true" />}
                          data-testid={`cancel-job-${j.id}`}
                        />
                      )}
                      {(j.kind === 'stitch' || j.kind === 'export') && <ExportJobActions job={j} />}
                    </div>
                    {!isQueuedRow && j.videoDispatch?.status === 'submitting' && (
                      <span className="otv-muted" style={{ fontSize: 'var(--od-text-xs)' }}>
                        {j.videoDispatch.workspaceId || videoCopy.original} · {videoCopy.cancelRisk}
                      </span>
                    )}
                    {j.videoTask && (
                      <span style={{ fontSize: 'var(--od-text-xs)', overflowWrap: 'anywhere' }}>
                        {j.videoTask.workspaceId || videoCopy.original} · {j.videoTask.taskId}
                        {j.videoTask.actualCostUsd !== undefined && ` · $${j.videoTask.actualCostUsd}`}
                        {!isQueuedRow && j.videoTask.status === 'pending' && !j.finishedAt && ` · ${videoCopy.cancelRisk}`}
                      </span>
                    )}
                    {jobMessage && (
                      <span className="otv-muted" style={{ fontSize: 'var(--od-text-xs)' }}>
                        {jobMessage}
                      </span>
                    )}
                  </div>
                );
              })
            )}
          </PopoverContent>
        </Popover>

        <Popover open={saveTemplateOpen} onOpenChange={setSaveTemplateOpen}>
          <PopoverContent
            placement="bottom-end"
            arrow={false}
            sideOffset={6}
            anchor={moreBtnRef}
            container={row2El}
            positionerClassName="otv-od-positioner"
            className="otv-popover"
            style={{
              width: 'min(260px, calc(100vw - 24px))',
              padding: 'var(--od-space-10)',
              display: 'flex',
              flexDirection: 'column',
              gap: 'var(--od-space-8)',
            }}
          >
            <PopoverTitle style={{ fontSize: 'var(--od-text-sm)' }}>{t.workspace.saveTemplate}</PopoverTitle>
            <input
              className="otv-input"
              value={templateName}
              onChange={(e) => setTemplateName(e.target.value)}
              placeholder={copy.templateName}
            />
            <input
              className="otv-input"
              value={templateDesc}
              onChange={(e) => setTemplateDesc(e.target.value)}
              placeholder={copy.description}
            />
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 'var(--od-space-6)' }}>
              <Button
                type="button"
                variant="secondary"
                size="sm"
                onClick={() => setSaveTemplateOpen(false)}
              >
                {t.app.cancel}
              </Button>
              <Button
                type="button"
                variant="primary"
                size="sm"
                className="otv-btn-primary"
                onClick={async () => {
                  if (!templateName.trim()) return;
                  const category = project.kind === 'comic-drama' ? 'comic-drama' : 'short-drama';
                  trackUiClick('canvas_header', 'save_template', {
                    option_value: category,
                    work_id: project.id,
                  });
                  await saveTemplate({
                    name: templateName.trim(),
                    description: templateDesc.trim() || undefined,
                    category,
                  });
                  setSaveTemplateOpen(false);
                }}
              >
                {t.app.save}
              </Button>
            </div>
          </PopoverContent>
        </Popover>

        {!hostChrome && (
          <Button
            type="button"
            variant="secondary"
            size="sm"
            className="otv-subbar-share-btn"
            onClick={() => {
              trackUiClick('canvas_header', 'open_export', {
                option_value: 'bundle',
                ...(activeProjectId ? { work_id: activeProjectId } : {}),
              });
              openModal('export', 'bundle');
            }}
            disabled={!exportEnabled}
            title={exportEnabled ? t.modals.exportTitle : exportHint}
            aria-label={t.modals.exportTitle}
            data-testid="share-bundle-btn"
          >
            {t.modals.exportTitle}
          </Button>
        )}

        <Button
          type="button"
          variant="primary"
          size={hostChrome ? 'xs' : 'sm'}
          className="otv-subbar-export-btn"
          onClick={() => {
            trackUiClick('canvas_header', 'open_export', {
              option_value: 'video',
              ...(activeProjectId ? { work_id: activeProjectId } : {}),
            });
            openModal('export', 'video');
          }}
          disabled={!exportEnabled}
          title={exportEnabled ? t.workspace.exportSettings : exportHint}
          aria-label={t.workspace.exportSettings}
          data-testid="export-settings-btn"
        >
          {hostChrome ? copy.export : t.workspace.exportSettings}
        </Button>

        <Dropdown
          open={moreMenuOpen}
          onOpenChange={(open) => {
            if (open) {
              trackUiClick('canvas_header', 'open_more_menu', { work_id: project.id });
              if (row2El) {
                setMoreMenuWidth(row2El.clientWidth);
              }
            }
            setMoreMenuOpen(open);
          }}
        >
          <DropdownTrigger
            render={
              <IconButton
                ref={moreBtnRef}
                type="button"
                variant="ghost"
                size="sm"
                className="otv-subbar-more-btn"
                title={t.workspace.moreActions}
                aria-label={t.workspace.moreActions}
                data-testid="canvas-subbar-more-btn"
                icon={<RiMoreLine size={15} aria-hidden="true" />}
              />
            }
          />
          <DropdownContent
            container={portalContainer}
            placement="bottom-end"
            positionerClassName="otv-od-positioner"
            className="otv-subbar-more-menu"
            data-testid="canvas-subbar-more-menu"
          >
            {showSyncInMore && (
              <>
                <div className="otv-subbar-more-status" title={project.rootDir}>
                  <Badge
                    dot
                    size="sm"
                    variant={syncState === 'synced' ? 'success' : syncState === 'syncing' ? 'warning' : 'danger'}
                  />
                  <span>{syncLabel}</span>
                </div>
                <DropdownSeparator />
              </>
            )}

            {showUndoRedoInMore && (
              <>
                <DropdownItem
                  icon={<RiArrowGoBackLine size={14} aria-hidden="true" />}
                  disabled={!canUndo}
                  data-testid="more-menu-undo"
                  onClick={() => {
                    setMoreMenuOpen(false);
                    trackUiClick('canvas_header', 'undo', {
                      work_id: project.id,
                      trigger: 'more_menu',
                    });
                    undo();
                  }}
                >
                  {t.workspace.undo}
                </DropdownItem>
                <DropdownItem
                  icon={<RiArrowGoForwardLine size={14} aria-hidden="true" />}
                  disabled={!canRedo}
                  data-testid="more-menu-redo"
                  onClick={() => {
                    setMoreMenuOpen(false);
                    trackUiClick('canvas_header', 'redo', {
                      work_id: project.id,
                      trigger: 'more_menu',
                    });
                    redo();
                  }}
                >
                  {t.workspace.redo}
                </DropdownItem>
                <DropdownSeparator />
              </>
            )}

            {showJobsInMore && (
              <DropdownItem
                icon={<RiListCheck3 size={14} aria-hidden="true" />}
                data-testid="more-menu-jobs"
                onClick={() => {
                  setMoreMenuOpen(false);
                  trackUiClick('canvas_header', 'open_jobs', {
                    work_id: project.id,
                    trigger: 'more_menu',
                  });
                  setOverflowAnchor('jobs');
                  setJobsMenuOpen(true);
                }}
              >
                {jobsTitle}
              </DropdownItem>
            )}
            <DropdownItem
              icon={<RiBookmark2Line size={14} aria-hidden="true" />}
              data-testid="more-menu-save-template"
              onClick={() => {
                setMoreMenuOpen(false);
                trackUiClick('canvas_header', 'open_save_template', {
                  work_id: project.id,
                  trigger: 'more_menu',
                });
                setTemplateName(copy.defaultTemplateName(project.name));
                setTemplateDesc(project.description ?? '');
                setSaveTemplateOpen(true);
              }}
            >
              {t.workspace.saveTemplate}
            </DropdownItem>
            {showShareInMore && (
              <DropdownItem
                icon={<RiShareLine size={14} aria-hidden="true" />}
                data-testid="more-menu-share"
                disabled={!exportEnabled}
                title={exportEnabled ? undefined : exportHint}
                onClick={() => {
                  setMoreMenuOpen(false);
                  trackUiClick('canvas_header', 'open_export', {
                    option_value: 'bundle',
                    trigger: 'more_menu',
                    work_id: project.id,
                  });
                  openModal('export', 'bundle');
                }}
              >
                {t.modals.exportTitle}
              </DropdownItem>
            )}
            <DropdownItem
              icon={<RiArchiveStackLine size={14} aria-hidden="true" />}
              data-testid="more-menu-models"
              onClick={() => {
                setMoreMenuOpen(false);
                trackUiClick('canvas_header', 'open_budget_models', {
                  work_id: project.id,
                  trigger: 'more_menu',
                });
                openModal('settings', 'models');
              }}
            >
              {t.settings.modelManager}
            </DropdownItem>
          </DropdownContent>
        </Dropdown>
      </div>
      </div>

      {renameTarget && project.id === renameTarget.projectId && (
        <RenameCanvasDialog
          {...renameTarget}
          isZh={isZh}
          onClose={() => setRenameTarget(null)}
          returnFocus={switcherBtnRef}
        />
      )}
      <ConfirmDialog
        open={Boolean(pendingDelete)}
        title={cd.title}
        details={
          pendingDelete ? (
            <div
              className="otv-canvas-delete-summary"
              data-testid="delete-canvas-confirm-summary"
            >
              <div className="otv-canvas-delete-summary-head">
                <span className="otv-canvas-delete-name">{pendingDelete.name}</span>
                {pendingDelete.isActive && (
                  <span className="otv-canvas-switcher-active-pill">{cd.activeBadge}</span>
                )}
              </div>
              <div className="otv-canvas-delete-meta">
                <span>
                  {pendingDelete.nodeCount === 0
                    ? cd.emptyCanvasCount
                    : pendingDelete.nodeCount === 1
                      ? cd.nodeCountSingle
                      : cd.nodeCountPlural.replace('{count}', String(pendingDelete.nodeCount))}
                </span>
                {pendingDelete.hasDuplicateName && (
                  <>
                    <span className="otv-canvas-delete-meta-sep" aria-hidden="true">
                      ·
                    </span>
                    <span>
                      {cd.tabOrderLabel.replace('{n}', String(pendingDelete.positionIndex))}
                    </span>
                  </>
                )}
              </div>
              {pendingDelete.hasDuplicateName && (
                <p className="otv-canvas-delete-note">
                  {cd.duplicateHint.replace('{n}', String(pendingDelete.positionIndex))}
                </p>
              )}
              {pendingDelete.isActive && (
                <p className="otv-canvas-delete-note">{cd.switchActiveNotice}</p>
              )}
            </div>
          ) : null
        }
        description={
          pendingDelete
            ? pendingDelete.nodeCount === 0
              ? cd.impactEmpty
              : pendingDelete.nodeCount === 1
                ? cd.impactWithSingleNode
                : cd.impactWithNodes.replace('{count}', String(pendingDelete.nodeCount))
            : ''
        }
        error={deleteError}
        confirmLabel={deleteError ? cd.retryAction : cd.confirmAction}
        loadingLabel={cd.deleting}
        cancelLabel={t.app.cancel}
        closeLabel={t.app.close}
        confirmVariant="danger"
        loading={deletingCanvas}
        testId="delete-canvas-confirm-dialog"
        popupAttrs={pendingDelete ? { 'data-canvas-id': pendingDelete.canvasId } : undefined}
        finalFocusRef={switcherBtnRef}
        onConfirm={() => void handleConfirmDelete()}
        onCancel={handleCancelDelete}
      />
    </div>
  );
}
