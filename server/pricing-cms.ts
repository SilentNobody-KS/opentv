import { readPlanPerks } from './plan-perks.ts';
import { pricingClient } from './pricing-client.ts';
import {
  buildFallbackPricingConfig,
  desktopPricingResourceSchema,
  parseSharedPricingRepeatTiers,
  PRISM_SHARED_PRICING_RESOURCE_ID,
  resolvePricingPrismEnv,
  toPrismPricingLocale,
  type OpenTvPricingCmsConfig,
  type PricingPrismEnv,
} from '../shared/prism-pricing.ts';
import { goPricingWithMeta } from './go-pricing.ts';

const CONFIG_CACHE_TTL_MS = 5 * 60_000;
const CONFIG_ERROR_BACKOFF_MS = 60_000;

interface ConfigCacheEntry {
  expires: number;
  config: OpenTvPricingCmsConfig;
}

const configCaches = new Map<string, ConfigCacheEntry>();
const pendingConfigs = new Map<string, Promise<OpenTvPricingCmsConfig>>();

export function resetPricingCmsCache(): void {
  configCaches.clear();
  pendingConfigs.clear();
}

export interface GetOpenTvPricingConfigOptions {
  onFailure?: (error: unknown) => void;
  locale?: string;
  environment?: PricingPrismEnv;
  sharedPricingResourceId?: string;
  desktopPricingResourceId?: string;
  modelsResourceId?: string;
}

/**
 * Load desktop Pricing display configuration from Prism CMS with strict environment
 * isolation (production never falls back to dev) and offline bundled defaults.
 *
 * Sources merged in priority order:
 * 1. Bundled defaults (safe offline fallback).
 * 2. Read-only shared `pricing` resource (`campaign.topup.tiers`, v5/v6 dual-compatible).
 * 3. `corouterModels` resource (structured per-image reference micros).
 * 4. Optional dedicated `opentv-pricing` resource (`OPENTV_PRISM_PRICING_RESOURCE_ID`)
 *    for desktop-specific presets, featured models, and localized UI copy.
 */
export async function getOpenTvPricingConfig(
  options?: GetOpenTvPricingConfigOptions,
): Promise<OpenTvPricingCmsConfig> {
  const environment = options?.environment ?? resolvePricingPrismEnv();
  const prismLocale = toPrismPricingLocale(options?.locale);
  const sharedPricingResourceId =
    options?.sharedPricingResourceId?.trim() || PRISM_SHARED_PRICING_RESOURCE_ID;
  const desktopPricingResourceId =
    options?.desktopPricingResourceId?.trim() ||
    process.env.OPENTV_PRISM_PRICING_RESOURCE_ID?.trim() ||
    '';
  const modelsResourceId = options?.modelsResourceId?.trim() || undefined;

  if (environment === 'off') {
    return buildFallbackPricingConfig('off', prismLocale);
  }

  const cacheKey = `${environment}:${prismLocale}:${sharedPricingResourceId}:${desktopPricingResourceId}:${modelsResourceId ?? ''}`;
  const cached = configCaches.get(cacheKey);
  if (cached && cached.expires > Date.now()) {
    return cached.config;
  }

  const inflight = pendingConfigs.get(cacheKey);
  if (inflight) return inflight;

  const client = pricingClient(environment);

  const promise = (async (): Promise<OpenTvPricingCmsConfig> => {
    const config = buildFallbackPricingConfig(environment, prismLocale);
    let anyPrismHit = false;

    const readResource = async <T>(
      resourceId: string,
      locale: string,
      parse: (raw: unknown) => T,
    ) => {
      try {
        return await client.resource(resourceId, { locale, parse });
      } catch (error) {
        options?.onFailure?.(error);
        // fail-open: fall back to bundled defaults or other Prism sources when one resource is unavailable.
        return null;
      }
    };

    const [sharedResult, modelsSnapshot, desktopResult] = await Promise.all([
      readResource(sharedPricingResourceId, prismLocale, (raw) => raw),
      goPricingWithMeta({ environment, resourceId: modelsResourceId }).catch(error => {
        options?.onFailure?.(error);
        // fail-open: retain bundled image micros when the remote models catalog is unreachable.
        return null;
      }),
      desktopPricingResourceId
        ? readResource(desktopPricingResourceId, prismLocale, (raw) =>
            desktopPricingResourceSchema.parse(raw),
          )
        : Promise.resolve(null),
    ]);

    if (sharedResult) {
      anyPrismHit = true;
      config.planPerks = readPlanPerks(sharedResult.data);
      const pointer = desktopPricingResourceSchema.pick({ membershipResourceId: true }).safeParse(sharedResult.data);
      if (pointer.data?.membershipResourceId) config.membershipResourceId = pointer.data.membershipResourceId;
      config.meta.sharedPricingVersion = sharedResult.meta.version;
      config.meta.sharedPricingSchemaVersion = sharedResult.meta.schemaVersion;
      const repeatTiers = parseSharedPricingRepeatTiers(sharedResult.data);
      if (repeatTiers?.length) {
        config.repeatTiers = repeatTiers;
      }
    }

    if (modelsSnapshot?.source === 'prism') {
      anyPrismHit = true;
      config.meta.modelsCatalogVersion = modelsSnapshot.version;
      config.modelMicrosBySlug = { ...modelsSnapshot.imageMicrosBySlug };
    }

    if (desktopResult) {
      anyPrismHit = true;
      if (desktopResult.data.membershipResourceId) config.membershipResourceId = desktopResult.data.membershipResourceId;
      config.meta.desktopPricingVersion = desktopResult.meta.version;
      const d = desktopResult.data;
      if (d.presetsUsd?.length) config.presetsUsd = [...d.presetsUsd];
      if (d.minCustomUsd !== undefined) config.minCustomUsd = d.minCustomUsd;
      if (d.largeAmountThresholdUsd !== undefined) {
        config.largeAmountThresholdUsd = d.largeAmountThresholdUsd;
      }
      if (d.firstTopUpBonusPercent !== undefined) {
        config.firstTopUpBonusPercent = d.firstTopUpBonusPercent;
      }
      if (d.salesContactEmail) config.salesContactEmail = d.salesContactEmail;
      if (d.featuredModels?.length) config.featuredRates = d.featuredModels;
      if (d.copy && Object.keys(d.copy).length > 0) config.copyOverrides = d.copy;
    }

    if (anyPrismHit) {
      config.source = 'prism';
      configCaches.set(cacheKey, { config, expires: Date.now() + CONFIG_CACHE_TTL_MS });
      return config;
    }

    const fallback = cached?.config ?? config;
    configCaches.set(cacheKey, { config: fallback, expires: Date.now() + CONFIG_ERROR_BACKOFF_MS });
    return fallback;
  })().finally(() => {
    pendingConfigs.delete(cacheKey);
  });

  pendingConfigs.set(cacheKey, promise);
  return promise;
}
