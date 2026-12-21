import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import type { ProjectStore } from '../../server/projects/store.ts';
import { createWorkflowProviderAdapter, type ProviderService } from '../../server/providers/store.ts';
import { OpenTvTracker } from '../../server/tracking.ts';
import { WorkflowExecutor } from '../../server/workflows/executor.ts';

export async function checkDirectorBilling(t: TestContext, {
  signIn, providers, store, project, canvas, state,
}: {
  signIn: () => Promise<void>;
  providers: ProviderService;
  store: ProjectStore;
  project: { id: string };
  canvas: { id: string };
  state: { status: number; chats: number };
}) {
  await signIn();
  state.status = 402;
  const tracker = new OpenTvTracker({ spmA: null });
  const capture = t.mock.method(tracker, 'capture');
  const executor = new WorkflowExecutor(store, createWorkflowProviderAdapter(providers), {}, tracker);
  const { node } = await store.addNode(project.id, canvas.id, {
    type: 'director', data: { prompt: 'Scene' },
  });
  await assert.rejects(executor.runNode(project.id, canvas.id, node.id), /credits/);
  assert.equal(state.chats, 1);
  const finished = capture.mock.calls.filter(c => c.arguments[0] === 'generation_finished');
  assert.equal(finished.length, 1);
  assert.partialDeepStrictEqual(finished[0].arguments[1], {
    node_type: 'director', outcome: 'failure', http_status: 402, error_category: 'insufficient_balance',
    billing_route: 'platform', model_provider: 'opendesign-account', model: 'one',
  });
}
