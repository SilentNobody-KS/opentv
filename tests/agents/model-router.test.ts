import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  classifyByRules,
  isLocalDefaultModel,
  judgeRoute,
  parseJudgeDecision,
  resolveRoute,
  ROUTES,
} from '../../server/agents/model-router.ts';

test('classifyByRules stays light without bulk signals', () => {
  assert.equal(classifyByRules('what is this node'), 'light');
  assert.equal(classifyByRules(''), 'light');
});

test('classifyByRules escalates to heavy for bulk signals', () => {
  assert.equal(classifyByRules('look', { attachmentCount: 2 }), 'heavy');
  assert.equal(classifyByRules('look', { selectedNodeCount: 3 }), 'heavy');
});

test('parseJudgeDecision reads JSON and bare tokens, falls back to light', () => {
  assert.equal(parseJudgeDecision('{"tier":"heavy"}'), 'heavy');
  assert.equal(parseJudgeDecision('{"tier":"light"}'), 'light');
  assert.equal(parseJudgeDecision('heavy'), 'heavy');
  assert.equal(parseJudgeDecision('light'), 'light');
  assert.equal(parseJudgeDecision(''), 'light');
  assert.equal(parseJudgeDecision('unrelated noise'), 'light');
});

test('resolveRoute maps light to local and heavy to cloud', () => {
  const light = resolveRoute('light');
  assert.equal(light.providerId, ROUTES.light.providerId);
  assert.equal(light.model, ROUTES.light.model);
  assert.equal(light.agentModelId, `byok:${ROUTES.light.providerId}:${ROUTES.light.model}`);

  const heavy = resolveRoute('heavy');
  assert.equal(heavy.providerId, ROUTES.heavy.providerId);
  assert.equal(heavy.model, ROUTES.heavy.model);
});

test('judgeRoute returns the configured judge target', () => {
  assert.deepEqual(judgeRoute(), ROUTES.judge);
});

test('isLocalDefaultModel recognizes local default bindings', () => {
  assert.equal(isLocalDefaultModel(undefined), true);
  assert.equal(isLocalDefaultModel('default'), true);
  assert.equal(isLocalDefaultModel(`byok:${ROUTES.light.providerId}:${ROUTES.light.model}`), true);
  assert.equal(isLocalDefaultModel(`byok:${ROUTES.heavy.providerId}:${ROUTES.heavy.model}`), false);
});
