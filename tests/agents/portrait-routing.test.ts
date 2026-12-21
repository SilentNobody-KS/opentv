import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AgentRuntime } from '../../server/agents/runtime.ts';
import { buildTurnContext } from '../../server/agents/turn-context.ts';
import type { McpDeps } from '../../server/mcp/tools.ts';
import type { AgentSession, AssetRef, CanvasDocument, ModelDescriptor, ProjectMetadata } from '../../shared/types.ts';

const videoModel: ModelDescriptor = {
  id: 'opendesign:doubao-seedance-2-5-260628', name: 'Seedance', displayName: 'Seedance',
  providerKind: 'opendesign-account', providerId: 'opendesign-account', modality: 'video',
  categories: ['IMAGE-TO-VIDEO'], costTier: 'standard', available: true,
  capabilities: { maxInputImages: 1, durations: [4, 5] }, supportsAudioOutput: true,
};

function fixture() {
  const createdAt = new Date().toISOString();
  const image: AssetRef = {
    id: 'portrait', kind: 'image', name: 'Portrait', relativePath: 'assets/images/portrait.jpg', createdAt,
    imageOrigin: { model: 'opendesign:seedream-5.0-pro', providerId: videoModel.providerId, mode: 'image-to-image' },
  };
  const projectId = 'proj-portrait';
  const canvas: CanvasDocument = {
    projectId, id: 'canvas-1', name: 'Portraits', createdAt, updatedAt: createdAt,
    nodes: [
      { type: 'image', id: 'edited', position: { x: 0, y: 0 }, data: {
        label: 'Frame', nodeType: 'image', status: 'completed', outputAssets: [image],
      } },
      { type: 'video', id: 'take', position: { x: 450, y: 0 }, data: {
        label: 'Take', nodeType: 'video', status: 'idle', mode: 'image-to-video', model: videoModel.id,
      } },
    ],
    edges: [{ id: 'edge', source: 'edited', target: 'take', targetHandle: 'first_frame' }],
  };
  const project = { id: projectId, name: 'Portraits', activeCanvasId: canvas.id } as ProjectMetadata;
  const routingRequests: unknown[] = [];
  const deps = {
    projectStore: {
      getCanvas: async () => canvas, getProject: async () => project, resolveProjectRoot: async () => '.',
      async mutateCanvas(_id: string, _canvasId: string, mutate: (c: CanvasDocument) => { patch: Partial<CanvasDocument>; meta: unknown }) {
        const { patch, meta } = mutate(canvas);
        return { canvas: Object.assign(canvas, patch), meta };
      },
    },
    providers: {
      listModels: async () => [{ ...videoModel, id: 'opendesign:another' }, videoModel],
      getConfiguredModelDefaults: async () => ({ video: videoModel.id }),
      listProviders: async () => [],
      mediaCatalog: async () => () => ({ entry: videoModel }),
      resolveNodeModelBinding: async (input: Record<string, unknown>) => {
        if (input.nodeType === 'video') routingRequests.push([input.generateAudio, input.imageInputCount]);
        return { model: input.model };
      },
    },
  } as unknown as McpDeps;
  const runtime = new AgentRuntime(deps);
  const session = { id: 'session', projectId, canvasId: canvas.id, mode: 'canvas-only' } as AgentSession;
  const native = (name: string, args = {}) => runtime.executeNativeTool(session, name, args);
  return { canvas, image, native, project, routingRequests };
}

test('native planning passes sound and input counts to routing and flags edits before spending', async () => {
  const { canvas, routingRequests, native } = fixture();
  const result = await native('batch_build_workflow', {
    replaceExisting: true,
    nodes: [
      { key: 'frame', type: 'image', mode: 'image-to-image' },
      { key: 'dialogue', type: 'video', mode: 'image-to-video', model: videoModel.id, generateAudio: true },
      { key: 'silent', type: 'video', mode: 'image-to-video', model: videoModel.id, generateAudio: false },
    ],
    edges: ['dialogue', 'silent'].map(targetKey => ({ sourceKey: 'frame', targetKey, targetHandle: 'first_frame' })),
  }) as Record<string, unknown>;
  const videos = canvas.nodes.filter(n => n.type === 'video');
  assert.deepEqual(routingRequests, [[true, 1], [false, 1]]);
  assert.deepEqual(videos.map(n => n.data.generateAudio), [true, false]);
  assert.deepEqual(result.portraitChecks, videos.map(n => ({ nodeId: n.id, reason: 'edited', level: 'caution' })));
});

test('native model discovery shows portrait restrictions only on applicable models', async () => {
  const { native } = fixture();
  const list = await native('list_models', { modality: 'video' }) as Record<string, unknown>[];
  assert.equal(list[0].id, videoModel.id);
  assert.equal(list[0].isUserDefault, true);
  assert.equal(list[1].isUserDefault, undefined);
  assert.deepEqual(list[0].portraitPolicy, {
    family: 'seedance', input: 'realistic-face', trustedTextToImage: 'seedream-5.0', maxAgeDays: 30,
  });
  assert.equal(list[0].maxInputImages, 1);
  assert.equal(list[1].portraitPolicy, undefined);
});

test('the agent sees the actual attached frame, including edits and changes of take, without mutating it', async () => {
  const { native, canvas, image, project } = fixture();
  const before = structuredClone(canvas);
  for (const name of ['get_canvas', 'get_node']) {
    const read = await native(name, { nodeId: 'take' }) as Record<string, unknown>;
    assert.deepEqual(read.portraitChecks, [{ nodeId: 'take', reason: 'edited', level: 'caution' }]);
  }
  const source = await native('get_node', { nodeId: 'edited' }) as Record<string, unknown>;
  assert.equal(source.portraitChecks, undefined);
  const context = buildTurnContext({ project, canvas, selectedNodeIds: ['take'], references: [], query: 'Review this', mode: 'plan' });
  assert.match(context, /"portraitCheck":\{[^}]*"reason":"edited"/);
  assert.deepEqual(canvas, before);
  image.imageOrigin!.mode = 'text-to-image';
  assert.deepEqual((await native('get_canvas') as Record<string, unknown>).portraitChecks, [{ nodeId: 'take', reason: 'candidate', level: 'info' }]);
  canvas.nodes[1].data.model = 'opendesign:another';
  assert.equal((await native('get_canvas') as Record<string, unknown>).portraitChecks, undefined);
});
