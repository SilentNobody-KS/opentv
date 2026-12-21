#!/usr/bin/env node
/**
 * OpenTV Local MiniMax H3 Config Registrar
 *
 * Atomically upserts the `local-minimax-h3` provider into `~/.opentv/config.json`
 * (or `OPENTV_CONFIG_PATH` / `--config`) while strictly preserving all other
 * providers, API keys, and `customAgents`.
 *
 * Usage:
 *   node scripts/local-h3/register-h3.mjs \
 *     --base-url http://127.0.0.1:8188 \
 *     --engine freevideo \
 *     [--config /path/to/config.json] \
 *     [--h3c-bin /path/to/h3] \
 *     [--h3c-model-dir /path/to/MiniMax-H3] \
 *     [--json]
 */

import { resolveOpenTvConfigPath } from '../../server/config-path.ts';
import { withProviderConfigLock } from '../../server/providers/config-lock.ts';
import { readConfigBytes, writePrivateConfig } from '../../server/providers/private-config.ts';
import path from 'node:path';

const VALID_ENGINES = new Set(['freevideo', 'comfyui', 'sglang', 'tela', 'h3c', 'h3-ncnn']);
const DEFAULT_BASE_URL = 'http://127.0.0.1:8188';
const PROVIDER_ID = 'local-minimax-h3';

function parseArgs(argv) {
  let baseUrl = '';
  let engine = 'freevideo';
  let configPath = '';
  let h3cBin = '';
  let h3cModelDir = '';
  let h3ncnnBin = '';
  let h3ncnnModelDir = '';
  let h3ncnnLora = '';
  let h3ncnnRoughMode = '';
  let h3ncnnSteps = '';
  let name = 'Local MiniMax H3 (Free)';
  let apiKey = '';
  let json = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--base-url' && argv[i + 1]) {
      baseUrl = argv[++i].trim();
    } else if (arg === '--engine' && argv[i + 1]) {
      engine = argv[++i].trim().toLowerCase();
    } else if (arg === '--config' && argv[i + 1]) {
      configPath = path.resolve(argv[++i]);
    } else if (arg === '--h3c-bin' && argv[i + 1]) {
      h3cBin = argv[++i].trim();
    } else if (arg === '--h3c-model-dir' && argv[i + 1]) {
      h3cModelDir = argv[++i].trim();
    } else if (arg === '--h3ncnn-bin' && argv[i + 1]) {
      h3ncnnBin = argv[++i].trim();
    } else if (arg === '--h3ncnn-model-dir' && argv[i + 1]) {
      h3ncnnModelDir = argv[++i].trim();
    } else if (arg === '--h3ncnn-lora' && argv[i + 1]) {
      h3ncnnLora = argv[++i].trim();
    } else if (arg === '--h3ncnn-rough-mode' && argv[i + 1]) {
      h3ncnnRoughMode = argv[++i].trim();
    } else if (arg === '--h3ncnn-steps' && argv[i + 1]) {
      h3ncnnSteps = argv[++i].trim();
    } else if (arg === '--name' && argv[i + 1]) {
      name = argv[++i].trim();
    } else if (arg === '--api-key' && argv[i + 1]) {
      apiKey = argv[++i].trim();
    } else if (arg === '--json') {
      json = true;
    } else if (arg === '--help' || arg === '-h') {
      console.log(
        'Usage: register-h3.mjs --base-url <url> --engine <freevideo|comfyui|sglang|tela|h3c|h3-ncnn> [--api-key <key>] [--config <path>] [--h3c-bin <path>] [--h3c-model-dir <path>] [--h3ncnn-bin <path>] [--h3ncnn-model-dir <path>] [--h3ncnn-lora <path>] [--h3ncnn-rough-mode <0-3>] [--h3ncnn-steps <n>] [--json]',
      );
      process.exit(0);
    }
  }

  if (!VALID_ENGINES.has(engine)) {
    throw new Error(`Invalid --engine "${engine}". Expected one of: ${[...VALID_ENGINES].join(', ')}`);
  }

  if (!baseUrl) {
    if (engine === 'h3c' && h3cModelDir) {
      baseUrl = `h3c://${h3cModelDir}`;
    } else if (engine === 'h3-ncnn' && h3ncnnModelDir) {
      baseUrl = `h3ncnn://${h3ncnnModelDir}`;
    } else if (engine === 'sglang') {
      baseUrl = 'http://127.0.0.1:30000';
    } else if (engine === 'tela') {
      baseUrl = 'http://127.0.0.1:8765';
    } else {
      baseUrl = DEFAULT_BASE_URL;
    }
  }

  return {
    baseUrl,
    engine,
    configPath: configPath || resolveOpenTvConfigPath(),
    h3cBin,
    h3cModelDir,
    h3ncnnBin,
    h3ncnnModelDir,
    h3ncnnLora,
    h3ncnnRoughMode,
    h3ncnnSteps,
    name: name || 'Local MiniMax H3 (Free)',
    apiKey,
    json,
  };
}

function buildNotes({ engine, h3cBin, h3cModelDir, h3ncnnBin, h3ncnnModelDir, h3ncnnLora, h3ncnnRoughMode, h3ncnnSteps }) {
  const parts = [`engine=${engine}`];
  if (h3cBin) parts.push(`h3cBin=${h3cBin}`);
  if (h3cModelDir) parts.push(`h3cModelDir=${h3cModelDir}`);
  if (h3ncnnBin) parts.push(`h3ncnnBin=${h3ncnnBin}`);
  if (h3ncnnModelDir) parts.push(`h3ncnnModelDir=${h3ncnnModelDir}`);
  if (h3ncnnLora) parts.push(`h3ncnnLora=${h3ncnnLora}`);
  if (h3ncnnRoughMode) parts.push(`h3ncnnRoughMode=${h3ncnnRoughMode}`);
  if (h3ncnnSteps) parts.push(`h3ncnnSteps=${h3ncnnSteps}`);
  return parts.join('; ');
}

async function register(opts, assertLocked) {
  let current = {};
  const raw = (await readConfigBytes(opts.configPath))?.toString('utf8').trim();
  if (raw) {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Invalid configuration');
    current = parsed;
  }

  const existingProviders = Array.isArray(current.providers) ? [...current.providers] : [];
  const idx = existingProviders.findIndex((p) => p && typeof p === 'object' && p.id === PROVIDER_ID);
  const prev = idx >= 0 ? existingProviders[idx] : undefined;

  const updatedProvider = {
    ...(prev && typeof prev === 'object' ? prev : {}),
    id: PROVIDER_ID,
    kind: 'local-video',
    name: opts.name,
    enabled: true,
    baseUrl: opts.baseUrl,
    ...(opts.apiKey ? { apiKey: opts.apiKey } : {}),
    defaultVideoModel: prev?.defaultVideoModel || 'local/minimax-h3-fl2va',
    defaultImageModel: prev?.defaultImageModel || 'local/minimax-h3-image',
    notes: buildNotes(opts),
    updatedAt: new Date().toISOString(),
  };

  if (idx >= 0) {
    existingProviders[idx] = updatedProvider;
  } else {
    existingProviders.push(updatedProvider);
  }

  const nextConfig = {
    ...current,
    providers: existingProviders,
  };

  await writePrivateConfig(opts.configPath, `${JSON.stringify(nextConfig, null, 2)}\n`, false, assertLocked);

  if (opts.json) {
    const { apiKey: _key, encryptedApiKey: _encryptedKey, ...provider } = updatedProvider;
    process.stdout.write(`${JSON.stringify({ ok: true, configPath: opts.configPath, provider }, null, 2)}\n`);
  } else {
    console.log(`Registered ${updatedProvider.name} (${opts.engine}) -> ${opts.baseUrl}`);
    console.log(`Config updated: ${opts.configPath}`);
  }
}

try {
  const opts = parseArgs(process.argv.slice(2));
  await withProviderConfigLock(opts.configPath, (guard) => register(opts, guard));
} catch (err) {
  console.error(`register-h3 failed: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}
