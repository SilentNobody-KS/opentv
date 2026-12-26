import { randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { AssetRef, CanvasNode } from '../../shared/types.ts';
import type { ProjectStore } from '../projects/store.ts';
import type { WorkflowExecutor } from '../workflows/executor.ts';

type ShotStatus = 'pending' | 'running' | 'completed' | 'error' | 'skipped';
type RunStatus = 'running' | 'completed' | 'error' | 'cancelled';

export interface FilmShotProgress {
  id: string;
  label?: string;
  status: ShotStatus;
  attempts: number;
  assetRelativePath?: string;
  durationMs?: number;
  error?: string;
}

export interface FilmRunState {
  id: string;
  projectId: string;
  canvasId: string;
  presetId?: string;
  status: RunStatus;
  startedAt: string;
  updatedAt: string;
  finishedAt?: string;
  shots: FilmShotProgress[];
  finalAssetRelativePath?: string;
  message?: string;
}

export interface StartFilmRunInput {
  projectId: string;
  canvasId: string;
  presetId?: string;
  retries?: number;
  canAccessProject?: (projectId: string) => boolean;
}

interface RunnerDeps {
  store: ProjectStore;
  executor: WorkflowExecutor;
}

const sleep = (ms: number) => new Promise<void>(resolve => { setTimeout(resolve, ms); });

function outputPath(node: CanvasNode | undefined) {
  const assets = (node?.data?.outputAssets ?? []) as AssetRef[];
  return assets[0]?.relativePath;
}

/**
 * Runs a film canvas shot by shot, then stitches it. Every run is fire-and-forget
 * so an agent turn can start it and poll instead of blocking for an hour.
 */
export class FilmRunner {
  private readonly runs = new Map<string, FilmRunState>();
  private readonly runByCanvas = new Map<string, string>();
  private readonly controllers = new Map<string, AbortController>();
  private readonly loadedProjects = new Set<string>();
  private readonly deps: RunnerDeps;

  constructor(deps: RunnerDeps) {
    this.deps = deps;
  }

  private canvasKey(projectId: string, canvasId: string) {
    return `${projectId}::${canvasId}`;
  }

  private async stateFile(projectId: string) {
    const project = await this.deps.store.getProject(projectId);
    return path.join(project.rootDir, 'film-runs.json');
  }

  private async hydrate(projectId: string) {
    if (this.loadedProjects.has(projectId)) return;
    this.loadedProjects.add(projectId);
    try {
      const raw = await readFile(await this.stateFile(projectId), 'utf8');
      const parsed = JSON.parse(raw) as { runs?: FilmRunState[] };
      for (const run of parsed.runs ?? []) {
        if (!run?.id) continue;
        // A run interrupted by a server restart can never resume its in-flight job.
        const wasRunning = run.status === 'running';
        if (wasRunning) {
          run.status = 'error';
          run.message = 'Interrupted by a server restart.';
          run.finishedAt = run.finishedAt ?? run.updatedAt;
          for (const shot of run.shots) if (shot.status === 'running') shot.status = 'error';
        }
        this.runs.set(run.id, run);
        if (wasRunning) this.runByCanvas.set(this.canvasKey(run.projectId, run.canvasId), run.id);
      }
    } catch {
      // fail-open: no state file yet, which is the normal first run for a project.
    }
  }

  private async persist(projectId: string, run: FilmRunState) {
    run.updatedAt = new Date().toISOString();
    const runs = [...this.runs.values()].filter(item => item.projectId === projectId).slice(-20);
    try {
      await writeFile(await this.stateFile(projectId), JSON.stringify({ runs }, null, 2), 'utf8');
    } catch {
      // fail-open: status stays in memory when the project folder is read-only.
    }
  }

  async activeRun(projectId: string, canvasId: string): Promise<FilmRunState | undefined> {
    await this.hydrate(projectId);
    const id = this.runByCanvas.get(this.canvasKey(projectId, canvasId));
    return id ? this.runs.get(id) : undefined;
  }

  async latestRun(projectId: string, canvasId: string): Promise<FilmRunState | undefined> {
    await this.hydrate(projectId);
    const active = await this.activeRun(projectId, canvasId);
    if (active) return active;
    return [...this.runs.values()]
      .filter(run => run.projectId === projectId && run.canvasId === canvasId)
      .sort((a, b) => b.startedAt.localeCompare(a.startedAt))[0];
  }

  async start(input: StartFilmRunInput): Promise<FilmRunState> {
    const { projectId, canvasId } = input;
    await this.hydrate(projectId);
    const existing = await this.activeRun(projectId, canvasId);
    if (existing) return existing;

    const canvas = await this.deps.store.getCanvas(projectId, canvasId);
    const shots = canvas.nodes.filter(node => node.type === 'video');
    const editor = canvas.nodes.find(node => node.type === 'editor');
    if (shots.length === 0) throw new Error('This canvas has no video nodes to run.');

    const now = new Date().toISOString();
    const run: FilmRunState = {
      id: `film-${randomUUID().slice(0, 8)}`,
      projectId,
      canvasId,
      ...(input.presetId ? { presetId: input.presetId } : {}),
      status: 'running',
      startedAt: now,
      updatedAt: now,
      shots: shots.map(shot => ({
        id: shot.id,
        ...(typeof shot.data.label === 'string' ? { label: shot.data.label } : {}),
        status: 'pending',
        attempts: 0,
      })),
      message: shots.length + ' shots queued.',
    };
    this.runs.set(run.id, run);
    this.runByCanvas.set(this.canvasKey(projectId, canvasId), run.id);
    const controller = new AbortController();
    this.controllers.set(run.id, controller);
    await this.persist(projectId, run);
    void this.execute(run, shots, editor, controller, input.retries ?? 1, input.canAccessProject);
    return run;
  }

  private async runShot(
    run: FilmRunState,
    shotId: string,
    input: StartFilmRunInput,
    controller: AbortController,
  ) {
    const progress = run.shots.find(item => item.id === shotId)!;
    progress.status = 'running';
    progress.attempts += 1;
    run.message = `Running ${shotId} (attempt ${progress.attempts}).`;
    await this.persist(run.projectId, run);
    const startedAt = Date.now();
    const result = await this.deps.executor.runNode(run.projectId, run.canvasId, shotId, {
      canAccessProject: input.canAccessProject ?? (() => true),
      jobId: `film-${run.id}-${shotId}-${progress.attempts}`,
      signal: controller.signal,
    });
    const node = result.node ?? result.canvas.nodes.find(item => item.id === shotId);
    const relativePath = outputPath(node);
    progress.durationMs = Date.now() - startedAt;
    if (!relativePath) throw new Error(`${shotId} finished without an output video.`);
    progress.assetRelativePath = relativePath;
    progress.status = 'completed';
    delete progress.error;
    run.message = `${shotId} done.`;
    await this.persist(run.projectId, run);
    return relativePath;
  }

  private async execute(
    run: FilmRunState,
    shots: CanvasNode[],
    editor: CanvasNode | undefined,
    controller: AbortController,
    retries: number,
    canAccessProject: ((projectId: string) => boolean) | undefined,
  ) {
    const input: StartFilmRunInput = {
      projectId: run.projectId,
      canvasId: run.canvasId,
      retries,
      ...(canAccessProject ? { canAccessProject } : {}),
    };
    try {
      for (const shot of shots) {
        if (controller.signal.aborted) throw new Error('Film run cancelled.');
        let lastError: unknown;
        for (let attempt = 0; attempt <= retries; attempt += 1) {
          try {
            await this.runShot(run, shot.id, input, controller);
            lastError = undefined;
            break;
          } catch (error) {
            lastError = error;
            if (controller.signal.aborted) break;
            const progress = run.shots.find(item => item.id === shot.id);
            if (progress) progress.error = error instanceof Error ? error.message : String(error);
            run.message = `${shot.id} failed on attempt ${attempt + 1}: ${progress?.error ?? 'unknown error'}`;
            await this.persist(run.projectId, run);
            if (attempt < retries) await sleep(5000);
          }
        }
        if (lastError !== undefined) {
          run.shots.find(item => item.id === shot.id)!.status = 'error';
          run.status = controller.signal.aborted ? 'cancelled' : 'error';
          run.message = `${shot.id} failed: ${lastError instanceof Error ? lastError.message : String(lastError)}`;
          run.finishedAt = new Date().toISOString();
          await this.persist(run.projectId, run);
          return;
        }
      }

      if (editor) {
        run.message = 'Stitching the film.';
        await this.persist(run.projectId, run);
        const result = await this.deps.executor.runNode(run.projectId, run.canvasId, editor.id, {
          canAccessProject: canAccessProject ?? (() => true),
          jobId: `film-${run.id}-stitch`,
          signal: controller.signal,
        });
        const node = result.node ?? result.canvas.nodes.find(item => item.id === editor.id);
        const relativePath = outputPath(node);
        if (relativePath) run.finalAssetRelativePath = relativePath;
      }

      run.status = controller.signal.aborted ? 'cancelled' : 'completed';
      run.message = run.finalAssetRelativePath ? 'Film is ready.' : 'Shots are ready but stitching produced no file.';
      run.finishedAt = new Date().toISOString();
      await this.persist(run.projectId, run);
    } catch (error) {
      run.status = controller.signal.aborted ? 'cancelled' : 'error';
      run.message = error instanceof Error ? error.message : String(error);
      run.finishedAt = new Date().toISOString();
      await this.persist(run.projectId, run);
    } finally {
      this.controllers.delete(run.id);
      if (this.runByCanvas.get(this.canvasKey(run.projectId, run.canvasId)) === run.id) {
        this.runByCanvas.delete(this.canvasKey(run.projectId, run.canvasId));
      }
    }
  }

  async cancel(projectId: string, canvasId: string): Promise<FilmRunState | undefined> {
    const active = await this.activeRun(projectId, canvasId);
    if (!active) return undefined;
    this.controllers.get(active.id)?.abort();
    active.status = 'cancelled';
    active.message = 'Cancelled by request.';
    active.finishedAt = new Date().toISOString();
    await this.persist(projectId, active);
    return active;
  }
}

const runners = new WeakMap<WorkflowExecutor, FilmRunner>();

/** One runner per executor, so the HTTP API and the embedded agent share progress. */
export function getFilmRunner(deps: RunnerDeps): FilmRunner {
  const existing = runners.get(deps.executor);
  if (existing) return existing;
  const created = new FilmRunner(deps);
  runners.set(deps.executor, created);
  return created;
}
