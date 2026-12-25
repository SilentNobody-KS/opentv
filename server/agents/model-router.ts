import { agentProviderModelId } from '../../shared/agent-model-id.ts';

// Task-tier routing for the native director agent.
//
// Light/medium turns go to the local model; heavy turns go to the cloud model.
// The judge model only classifies a turn; it never answers the user.
// Routing maps are hard-coded here; environment overrides can be added later
// through the project's env registry once a stable registry exists.

export type TaskTier = 'light' | 'heavy';

export interface ModelRoute {
  providerId: string;
  model: string;
  /** Persisted form used in session.modelId: byok:<providerId>:<model>. */
  agentModelId: string;
}

export interface TaskSignals {
  attachmentCount?: number;
  selectedNodeCount?: number;
}

interface ProviderModel {
  providerId: string;
  model: string;
}

export const ROUTES: { judge: ProviderModel; light: ProviderModel; heavy: ProviderModel } = {
  judge: { providerId: 'openai-compatible', model: 'claude-haiku-5-5' },
  light: { providerId: 'local-locmodel', model: 'qwen36-vl' },
  // The heavy turn runs on the same gateway as the judge: measured through the Pi loop it
  // streams and finishes. The DeepSeek endpoint fails inside the Pi loop with an immediate
  // "Model request failed." even though the same key answers direct calls, so it stays an
  // @-mention option until that incompatibility is diagnosed.
  heavy: { providerId: 'openai-compatible', model: 'claude-sonnet-5-5' },
};

/**
 * Pure rule-based first pass. Conservative: only unambiguous bulk signals
 * (multiple attachments, several selected nodes) force heavy; anything else
 * stays light and lets the judge model decide.
 */
export function classifyByRules(_content: string, signals: TaskSignals = {}): TaskTier {
  const attachments = signals.attachmentCount ?? 0;
  const selectedNodes = signals.selectedNodeCount ?? 0;
  if (attachments >= 2 || selectedNodes >= 3) return 'heavy';
  return 'light';
}

/** Extract a tier from a judge reply; anything unrecognized falls back to light. */
export function parseJudgeDecision(text: string): TaskTier {
  const raw = (text || '').trim();
  const match = /"tier"\s*:\s*"(light|heavy)"/i.exec(raw)
    ?? /\b(light|heavy)\b/i.exec(raw);
  if (!match) return 'light';
  return match[1].toLowerCase() === 'heavy' ? 'heavy' : 'light';
}

export function resolveRoute(tier: TaskTier): ModelRoute {
  const target = tier === 'heavy' ? ROUTES.heavy : ROUTES.light;
  return {
    providerId: target.providerId,
    model: target.model,
    agentModelId: agentProviderModelId(target.providerId, target.model),
  };
}

export function judgeRoute(): ProviderModel {
  return ROUTES.judge;
}

/** True when a session modelId points at the local light default, so auto-routing may take over. */
export function isLocalDefaultModel(modelId: string | undefined): boolean {
  if (!modelId || modelId === 'default') return true;
  const provider = /^byok:([^:]+):.+$/.exec(modelId)?.[1];
  return provider === ROUTES.light.providerId;
}
