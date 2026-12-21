import { useEffect, useState } from 'react';
import { buildMediaEstimateRequest, isVideoConditionedEstimate } from '@shared/media-estimate';
import { computeEstimatedCostUsd, isLiteModelId, quoteModelGenerationCostUsd } from '@shared/model-presets';
import { isLocalCodingAgentModel } from '@shared/local-agent-models';
import type { CanvasDocument, CanvasNode, ModelDescriptor } from '@shared/types';
import { tvMembership } from '@/i18n/tvMembership';
import { apiFetch } from '@/api/transport';
import { useAppStore } from '@/store/useAppStore';
import { canQuoteAudioModel } from './nodeModelAvailability';

function useMediaEstimate(node: CanvasNode, model: ModelDescriptor | undefined, canvas?: CanvasDocument) {
  const scope = useAppStore(state => state.accountStatus?.accountScope);
  const projectId = useAppStore(state => state.activeProjectId);
  const ratio = useAppStore(state => state.getActiveProject()?.aspectRatio);
  const assets = useAppStore(state => (projectId ? state.projectAssets[projectId] : undefined));
  const request = model && buildMediaEstimateRequest(node, model, canvas, ratio, assets);
  const body = request && JSON.stringify(request);
  const [quote, setQuote] = useState<{
    scope: string; body: string; costUsd: number; waived?: boolean; concurrency?: number; until?: number;
  }>();
  const [nonce, retry] = useState(0);
  // Keep a matching quote during refresh, but never past its actual expiry,
  // even when the next request hangs. Timer setup must stay outside state updaters.
  useEffect(() => {
    const until = quote?.until;
    if (!until) return;
    let timer: number;
    const expire = () => {
      const remaining = until - Date.now();
      if (remaining > 0) timer = window.setTimeout(expire, Math.min(remaining, 2_147_483_647));
      else setQuote(current => current?.until === until ? undefined : current);
    };
    expire();
    return () => window.clearTimeout(timer);
  }, [quote?.until]);
  useEffect(() => {
    setQuote(prev => prev?.scope === scope && prev?.body === body ? prev : undefined);
    if (!scope || !body) return;
    const controller = new AbortController();
    let expiry: number | undefined;
    const timer = window.setTimeout(async () => {
      try {
        const response = await apiFetch('/models/estimate', {
          method: 'POST', body, signal: controller.signal,
          headers: { 'Content-Type': 'application/json', 'X-OpenTV-Account-Scope': scope },
        });
        if (controller.signal.aborted) return;
        if (response.status !== 200) {
          setQuote(undefined);
          return;
        }
        const { costUsd, concurrency, expiresAt } = await response.json();
        if (controller.signal.aborted) return;
        const until = typeof expiresAt === 'string' ? Date.parse(expiresAt) : Number.NaN;
        const validConcurrency = concurrency === undefined
          ? undefined
          : Number.isSafeInteger(concurrency) && concurrency > 0 ? concurrency : null;
        if (costUsd === 0 && validConcurrency !== null && until > Date.now()) {
          setQuote({ scope, body, costUsd: 0, waived: true, ...(validConcurrency ? { concurrency: validConcurrency } : {}), until });
          expiry = window.setTimeout(() => retry(n => n + 1), Math.min(until - Date.now(), 60000));
        } else if (Number.isFinite(costUsd) && costUsd > 0) {
          if (expiresAt !== undefined && !(until > Date.now())) {
            setQuote(undefined);
            return;
          }
          const nextUntil = Number.isFinite(until) ? until : undefined;
          setQuote({ scope, body, costUsd, ...(nextUntil ? { until: nextUntil } : {}) });
          if (nextUntil) expiry = window.setTimeout(() => retry(n => n + 1), Math.min(nextUntil - Date.now(), 60000));
        } else {
          setQuote(undefined);
        }
      } catch {
        if (!controller.signal.aborted) setQuote(undefined);
      }
    }, 150);
    return () => {
      window.clearTimeout(timer);
      window.clearTimeout(expiry);
      controller.abort();
    };
  }, [scope, body, nonce]);
  return quote && quote.scope === scope && quote.body === body && (!quote.until || quote.until > Date.now()) ? quote : undefined;
}

interface DockQuote {
  node: CanvasNode;
  canvas?: CanvasDocument;
  models: ModelDescriptor[];
  modelId?: string;
  model?: ModelDescriptor;
  promptLength: number;
  blocked: boolean;
  catalogReady: boolean;
  atlasHasApiKey: boolean;
}

export function useDockCostLabel({
  node, canvas, models, modelId, model, promptLength, blocked, catalogReady, atlasHasApiKey,
}: DockQuote) {
  const cloud = model?.providerKind === 'opendesign-account' || (!model && modelId?.startsWith('opendesign:'));
  const lite = isLiteModelId(modelId ?? '');
  const media = node.type === 'image' || node.type === 'video';
  const online = useMediaEstimate(node, media && cloud && !blocked && catalogReady && !lite ? model : undefined, canvas);
  const text = tvMembership[useAppStore(s => s.locale)];
  if (blocked || node.type === 'editor') return '';
  if (isLocalCodingAgentModel(modelId, model?.providerId)) return '';
  const audio = node.type === 'audio';
  if (audio && (!promptLength || !model || !canQuoteAudioModel(node.data, model, models))) return '';
  if (media && !atlasHasApiKey && (!model || model.providerKind === 'atlascloud')) return '';
  if ((cloud && (!catalogReady || !model)) || (lite && model && !isLiteModelId(model.id))) return '';
  const { durationSec, resolution, batchCount } = node.data;
  const count = Math.max(1, Math.min(4, Math.round(batchCount ?? 1)));
  if (online?.waived) {
    const prefix = count > 1 ? text.costEach : text.cost;
    return online.concurrency ? prefix + ' $0 · ' + text.concurrent(online.concurrency) : prefix + ' $0';
  }
  // Never fall back to catalog per-output-second rates when a cloud video-conditioned node has no live estimate.
  if (cloud && !lite && !online && isVideoConditionedEstimate(node, canvas)) return '';
  const unitCost = model
    ? online?.costUsd ?? quoteModelGenerationCostUsd(model, { durationSec, resolution, charCount: promptLength })
    : modelId && computeEstimatedCostUsd(modelId, { durationSec });
  const cost = unitCost ? unitCost * count : 0;
  if (cost) return `~$${cost < 0.001 ? Number(cost.toPrecision(3)) : cost.toFixed(3)}`;
  return '';
}
