#!/usr/bin/env node
/**
 * OpenTV Local MiniMax H3 Hardware & Service Doctor
 *
 * Probes local CPU/RAM/Disk/GPU hardware and running MiniMax H3 runtimes
 * (FreeVideo, ComfyUI, SGLang, h3.c) with zero external dependencies.
 *
 * Upstream license notes:
 * - FlashML-org/FreeVideo: Apache-2.0 (https://github.com/FlashML-org/FreeVideo)
 * - MiniMax-H3 model weights: subject to upstream MiniMax model license
 * - antirez/h3.c: MIT/BSD-style open-source C inference engine
 *
 * Usage:
 *   node scripts/local-h3/doctor-h3.mjs [--json] [--port 8188] [--install-dir ~/.opentv/local-h3]
 */

import { describeDisplay } from './display.mjs';
import { modelDirectory, verifiedWeights } from './weights.mjs';
import { probeTelaService } from './tela-probe.mjs';
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statfsSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// The packaged doctor is copied without the source tree. The sidecar supplies its brand.
const displayName = process.env.OPENTV_DOCTOR_DISPLAY_NAME ||
  (await import('../../shared/brand.json', { with: { type: 'json' } })).default.brand.displayName;

const DEFAULT_PORT = 8188;
const PROBE_TIMEOUT_MS = 1500;
const environment = process.env;

function parseArgs(argv) {
  let json = false;
  let port = DEFAULT_PORT;
  let installDir = path.join(os.homedir(), '.opentv', 'local-h3');

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--json') {
      json = true;
    } else if (arg === '--port' && argv[i + 1]) {
      const parsed = Number.parseInt(argv[++i], 10);
      if (Number.isFinite(parsed) && parsed > 0 && parsed < 65536) {
        port = parsed;
      }
    } else if (arg === '--install-dir' && argv[i + 1]) {
      installDir = path.resolve(argv[++i]);
    }
  }
  return { json, port, installDir };
}

function round1(value) {
  return Math.round(value * 10) / 10;
}

function safeExec(cmd, args, timeoutMs = 2000) {
  try {
    const env = { ...environment, LC_ALL: 'C' };
    for (const key of Object.keys(env)) {
      if (/^(ELECTRON_|OPENTV_)/i.test(key)) delete env[key];
    }
    return execFileSync(cmd, args, {
      env, windowsHide: true,
      encoding: 'utf8',
      timeout: timeoutMs,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return '';
  }
}

function findBinaryOnPath(names) {
  const pathEnv = environment.PATH || '';
  const dirs = pathEnv.split(path.delimiter).filter(Boolean);
  for (const name of names) {
    for (const dir of dirs) {
      const candidate = path.join(dir, name);
      if (existsSync(candidate)) return candidate;
    }
  }
  return undefined;
}

function detectFreeDiskGb(targetPath) {
  const candidates = [targetPath, os.homedir(), os.platform() === 'win32' ? 'C:\\' : '/'];
  for (const candidate of candidates) {
    try {
      if (!existsSync(candidate)) continue;
      const stats = statfsSync(candidate);
      const availBytes = Number(stats.bavail) * Number(stats.bsize);
      if (Number.isFinite(availBytes) && availBytes >= 0) {
        return round1(availBytes / 1024 ** 3);
      }
    } catch {
      /* try next candidate */
    }
  }
  return 0;
}

function detectHardware(installDir) {
  const rawPlatform = os.platform();
  const platform = rawPlatform === 'darwin' || rawPlatform === 'win32' ? rawPlatform : 'linux';
  const arch = os.arch();
  const totalRamGb = round1(os.totalmem() / 1024 ** 3);
  const modelDir = modelDirectory(installDir);
  const freeDiskGb = detectFreeDiskGb(existsSync(modelDir) ? modelDir : installDir);

  let cpuModel = os.cpus()?.[0]?.model?.trim() || undefined;
  const appleSilicon = platform === 'darwin' && arch === 'arm64';

  if (platform === 'darwin') {
    const brand = safeExec('sysctl', ['-n', 'machdep.cpu.brand_string']);
    if (brand) cpuModel = brand;
  }

  let gpuVendor = 'unknown';
  let gpuName;
  let vramGb;
  let computeCapability;

  // 1. Check NVIDIA GPU via nvidia-smi
  const nvidiaOut = safeExec('nvidia-smi', [
    '--query-gpu=name,memory.total,compute_cap',
    '--format=csv,noheader,nounits',
  ]);
  if (nvidiaOut) {
    let best = null;
    for (const rawLine of nvidiaOut.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line) continue;
      const parts = line.split(',').map((s) => s.trim());
      if (parts.length < 2) continue;
      const name = parts[0];
      const memMib = Number.parseFloat(parts[1]);
      const cap = parts[2] || undefined;
      if (!Number.isFinite(memMib)) continue;
      if (!best || memMib > best.memMib) {
        best = { name, memMib, cap };
      }
    }
    if (best) {
      gpuVendor = 'nvidia';
      gpuName = best.name;
      vramGb = round1(best.memMib / 1024);
      computeCapability = best.cap;
    }
  }

  // 2. Apple Silicon unified memory
  if (gpuVendor === 'unknown' && appleSilicon) {
    gpuVendor = 'apple';
    gpuName = cpuModel || 'Apple Silicon';
  }

  // 3. AMD / Intel discrete Vulkan GPUs (Linux DRM sysfs or Windows CIM)
  if (gpuVendor === 'unknown' && platform === 'linux') {
    try {
      const drmDir = '/sys/class/drm';
      if (existsSync(drmDir)) {
        let best = null;
        for (const entry of readdirSync(drmDir)) {
          if (!/^card\d+$/.test(entry)) continue;
          const devDir = path.join(drmDir, entry, 'device');
          const vendorFile = path.join(devDir, 'vendor');
          if (!existsSync(vendorFile)) continue;
          const vendorHex = readFileSync(vendorFile, 'utf8').trim().toLowerCase();
          const vendor =
            vendorHex === '0x1002' ? 'amd' : vendorHex === '0x8086' ? 'intel' : null;
          if (!vendor) continue;
          let memGb;
          const vramFile = path.join(devDir, 'mem_info_vram_total');
          if (existsSync(vramFile)) {
            const bytes = Number.parseFloat(readFileSync(vramFile, 'utf8').trim());
            if (Number.isFinite(bytes) && bytes > 0) memGb = round1(bytes / 1024 ** 3);
          }
          if (!best || (memGb ?? 0) > (best.memGb ?? 0)) {
            best = { vendor, memGb };
          }
        }
        if (best) {
          gpuVendor = best.vendor;
          vramGb = best.memGb;
          const lspci = safeExec('lspci', ['-mm']);
          const matchLine = lspci
            .split(/\r?\n/)
            .find((l) => /VGA|3D|Display/i.test(l) && new RegExp(best.vendor === 'amd' ? 'AMD|ATI|Radeon' : 'Intel|Arc', 'i').test(l));
          if (matchLine) {
            const quoted = [...matchLine.matchAll(/"([^"]+)"/g)].map((m) => m[1]);
            gpuName = quoted[2] || quoted[1] || (best.vendor === 'amd' ? 'AMD Radeon GPU' : 'Intel GPU');
          } else {
            gpuName = best.vendor === 'amd' ? 'AMD Radeon GPU' : 'Intel GPU';
          }
        }
      }
      // fail-open: Linux DRM sysfs may be unavailable in containers or sandboxes
    } catch {
      /* ignore sysfs probe errors */
    }
  } else if (gpuVendor === 'unknown' && platform === 'win32') {
    const psOut = safeExec(
      'powershell',
      ['-NoProfile', '-Command', 'Get-CimInstance Win32_VideoController | Select-Object Name,AdapterRAM | ConvertTo-Json -Compress'],
      3000,
    );
    if (psOut) {
      try {
        const parsed = JSON.parse(psOut);
        const list = Array.isArray(parsed) ? parsed : [parsed];
        let best = null;
        for (const item of list) {
          const name = typeof item?.Name === 'string' ? item.Name.trim() : '';
          if (!name || /Microsoft Basic|Remote Desktop|Parsec|Virtual/i.test(name)) continue;
          const vendor = /NVIDIA/i.test(name)
            ? 'nvidia'
            : /AMD|Radeon|ATI/i.test(name)
              ? 'amd'
              : /Intel|Arc/i.test(name)
                ? 'intel'
                : null;
          if (!vendor) continue;
          const bytes = Number(item?.AdapterRAM);
          const memGb = Number.isFinite(bytes) && bytes > 0 ? round1(bytes / 1024 ** 3) : undefined;
          const priority = vendor === 'nvidia' ? 3 : vendor === 'amd' ? 2 : /Arc/i.test(name) ? 2 : 1;
          if (!best || priority > best.priority || (priority === best.priority && (memGb ?? 0) > (best.memGb ?? 0))) {
            best = { vendor, name, memGb, priority };
          }
        }
        if (best) {
          gpuVendor = best.vendor;
          gpuName = best.name;
          vramGb = best.memGb;
        }
      // fail-open: PowerShell GPU output is optional and may vary by Windows locale
      } catch {
        /* ignore malformed powershell json */
      }
    }
  }

  return {
    platform,
    arch,
    ...(cpuModel ? { cpuModel } : {}),
    totalRamGb,
    freeDiskGb,
    gpuVendor,
    ...(gpuName ? { gpuName } : {}),
    ...(vramGb !== undefined ? { vramGb } : {}),
    appleSilicon,
    ...(computeCapability ? { computeCapability } : {}),
  };
}

async function fetchJson(url, timeoutMs = PROBE_TIMEOUT_MS) {
  try {
    const res = await fetch(url, {
      method: 'GET', redirect: 'error',
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return { ok: false, status: res.status, data: null };
    const data = await res.json();
    return { ok: true, status: res.status, data };
  } catch {
    return { ok: false, status: 0, data: null };
  }
}

const weightComponents = ['transformer', 'text_encoder', 'audio_vae', 'video_vae/source'];

function cachedWeightGb(modelDir) {
  let bytes = 0;
  for (const component of weightComponents) {
    const dir = path.join(modelDir, 'FL2VA', component);
    try {
      for (const file of readdirSync(dir, { withFileTypes: true })) {
        if (file.isFile() && /^model(?:-\d+-of-\d+)?\.safetensors$/.test(file.name)) {
          bytes += statSync(path.join(dir, file.name)).blocks * 512;
        }
      }
    } catch {
      continue;
    }
  }
  return Math.floor(bytes / 1024 ** 3);
}

function detectFreeVideoInstallPath(installDir, platform) {
  const candidates = [
    path.join(installDir, 'FreeVideo'),
    path.join(installDir, 'FreeVideo.exe'),
    path.join(installDir, 'FreeVideo.app'),
  ];
  if (platform === 'darwin') {
    candidates.push('/Applications/FreeVideo.app', path.join(os.homedir(), 'Applications', 'FreeVideo.app'));
  } else if (platform === 'win32') {
    if (environment.LOCALAPPDATA) {
      candidates.push(path.join(environment.LOCALAPPDATA, 'FreeVideo', 'FreeVideo.exe'));
      candidates.push(path.join(environment.LOCALAPPDATA, 'Programs', 'FreeVideo', 'FreeVideo.exe'));
    }
  }
  return candidates.find((p) => existsSync(p));
}

function detectComfyUiInstallPath(installDir) {
  const candidates = [
    path.join(installDir, 'ComfyUI'),
    path.join(os.homedir(), 'ComfyUI'),
    path.join(os.homedir(), 'Desktop', 'ComfyUI'),
  ];
  return candidates.find((p) => existsSync(p));
}

function supportsAppleH3(hardware) {
  return hardware.appleSilicon && hardware.totalRamGb >= 24 && Number.parseInt(os.release(), 10) >= 24;
}

function supportsVulkanH3Ncnn(hardware) {
  if (hardware.totalRamGb < 4) return false;
  if (hardware.gpuVendor === 'nvidia') {
    return typeof hardware.vramGb === 'number' && hardware.vramGb >= 4;
  }
  if (hardware.gpuVendor === 'amd') {
    return hardware.vramGb === undefined || hardware.vramGb >= 4;
  }
  if (hardware.gpuVendor === 'intel') {
    return typeof hardware.vramGb === 'number' && hardware.vramGb >= 4;
  }
  return false;
}

function detectH3NcnnBinary(installDir, platform) {
  const exeName = platform === 'win32' ? 'h3-ncnn-vulkan.exe' : 'h3-ncnn-vulkan';
  const candidates = [
    path.join(installDir, 'h3-ncnn', exeName),
    path.join(installDir, 'h3-ncnn-vulkan', exeName),
    path.join(os.homedir(), 'h3-ncnn-vulkan', exeName),
  ];
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  return findBinaryOnPath(platform === 'win32' ? ['h3-ncnn-vulkan.exe', 'h3-ncnn-vulkan'] : ['h3-ncnn-vulkan']);
}

function detectH3NcnnModelDir(installDir, binPath) {
  const candidates = [
    path.join(installDir, 'models', 'h3-ncnn', 'h3'),
    path.join(installDir, 'h3-ncnn', 'models', 'h3'),
    ...(binPath ? [path.join(path.dirname(binPath), 'models', 'h3')] : []),
  ];
  for (const c of candidates) {
    if (hasH3NcnnWeights(c)) return c;
  }
  return candidates[0];
}

function hasH3NcnnWeights(modelDir) {
  const required = [
    'processor/vocab.txt',
    'vae/decoder.ncnn.param',
    'vae/decoder.ncnn.bin',
    'audio_vae/decoder.ncnn.param',
    'audio_vae/decoder.ncnn.bin',
    'transformer/fl2va/transformer-core.ncnn.param',
    'transformer/fl2va/transformer-core.ncnn.bin',
  ];
  return required.every((rel) => {
    const file = path.join(modelDir, rel);
    try {
      return statSync(file).size > 0;
    // fail-open: missing or unreadable weight shard simply reports weights as incomplete
    } catch {
      return false;
    }
  });
}

function cachedH3NcnnWeightGb(modelDir) {
  let bytes = 0;
  const walk = (dir, depth = 0) => {
    if (depth > 4) return;
    try {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full, depth + 1);
        else if (entry.isFile() && /\.(bin|param|safetensors)$/i.test(entry.name)) {
          bytes += statSync(full).size;
        }
      }
    // fail-open: model cache directory may not exist yet before first download
    } catch {
      /* ignore missing dir */
    }
  };
  walk(modelDir);
  return Math.floor(bytes / 1024 ** 3);
}

function detectH3cBinary(installDir, hardware) {
  const { platform } = hardware;
  const bundled = path.resolve(import.meta.dirname, '../../h3/h3');
  if (platform === 'darwin' && existsSync(bundled)) return supportsAppleH3(hardware) ? bundled : undefined;
  const exeName = platform === 'win32' ? 'h3.exe' : 'h3';
  const candidates = [
    path.join(installDir, 'h3.c', exeName),
    path.join(os.homedir(), 'h3.c', exeName),
  ];
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  return findBinaryOnPath(platform === 'win32' ? ['h3.exe', 'h3'] : ['h3']);
}

async function probeServices(port, installDir, hardware) {
  const { platform, freeDiskGb } = hardware;
  const comfyBaseUrl = `http://127.0.0.1:${port}`;
  const freeVideoPath = detectFreeVideoInstallPath(installDir, platform);
  const comfyUiPath = detectComfyUiInstallPath(installDir);
  const h3cBin = detectH3cBinary(installDir, hardware);
  const h3cModelDir = modelDirectory(installDir);
  const h3cHasWeights = verifiedWeights(installDir, h3cModelDir);
  const h3cReady = Boolean(h3cBin && h3cHasWeights && (platform !== 'darwin' || supportsAppleH3(hardware)));
  const cachedGb = h3cHasWeights || platform === 'win32' ? 0 : cachedWeightGb(h3cModelDir);

  const h3NcnnBin = detectH3NcnnBinary(installDir, platform);
  const h3NcnnModelDir = detectH3NcnnModelDir(installDir, h3NcnnBin);
  const h3NcnnHasWeights = hasH3NcnnWeights(h3NcnnModelDir);
  const h3NcnnReady = Boolean(h3NcnnBin && h3NcnnHasWeights);
  const h3NcnnCachedGb = h3NcnnHasWeights ? 0 : cachedH3NcnnWeightGb(h3NcnnModelDir);

  const [statsRes, objInfoRes, sglang30k, sglang8k, telaService] = await Promise.all([
    fetchJson(`${comfyBaseUrl}/system_stats`),
    fetchJson(`${comfyBaseUrl}/object_info`),
    fetchJson('http://127.0.0.1:30000/v1/models'),
    fetchJson('http://127.0.0.1:8000/v1/models'),
    probeTelaService(fetchJson, findBinaryOnPath),
  ]);

  // Determine whether port 8188 is FreeVideo or generic ComfyUI
  let freeVideoRunning = false;
  let comfyRunning = false;
  let comfyDetail;

  if (statsRes.ok) {
    const objKeys =
      objInfoRes.ok && objInfoRes.data && typeof objInfoRes.data === 'object'
        ? Object.keys(objInfoRes.data)
        : [];
    const statsJson = JSON.stringify(statsRes.data ?? '').toLowerCase();
    const hasFreeVideoNodes = objKeys.some((k) => /freevideo|minimax.?h3|h3.?video/i.test(k));
    const isFreeVideo = hasFreeVideoNodes || statsJson.includes('freevideo') || Boolean(freeVideoPath);

    const deviceName = statsRes.data?.devices?.[0]?.name;
    const version = statsRes.data?.system?.comfyui_version;
    comfyDetail = [
      version ? `v${version}` : null,
      deviceName || null,
      objKeys.length ? `${objKeys.length} nodes` : null,
    ]
      .filter(Boolean)
      .join(' · ') || 'Healthy on /system_stats';

    if (isFreeVideo) {
      freeVideoRunning = true;
    } else {
      comfyRunning = true;
    }
  }

  // SGLang / OpenAI-compatible local video server
  let sglangRunning = false;
  let sglangEndpoint;
  let sglangDetail;
  const activeSglang = sglang30k.ok
    ? { endpoint: 'http://127.0.0.1:30000', data: sglang30k.data }
    : sglang8k.ok
      ? { endpoint: 'http://127.0.0.1:8000', data: sglang8k.data }
      : null;

  if (activeSglang) {
    sglangRunning = true;
    sglangEndpoint = activeSglang.endpoint;
    const count = Array.isArray(activeSglang.data?.data) ? activeSglang.data.data.length : 0;
    sglangDetail = count > 0 ? `${count} model(s) exposed on /v1/models` : 'OpenAI-compatible server responding';
  }
  const sglangBin = findBinaryOnPath(['sglang', 'sglang.exe']);

  // Build LocalH3ServiceInfo[]
  const services = [
    telaService,
    {
      engine: 'freevideo',
      running: freeVideoRunning,
      installed: freeVideoRunning || Boolean(freeVideoPath),
      ...(freeVideoRunning ? { endpoint: comfyBaseUrl } : {}),
      ...(freeVideoPath ? { binaryPath: freeVideoPath } : {}),
      detail: freeVideoRunning
        ? comfyDetail
        : freeVideoPath
          ? `Installed at ${freeVideoPath} (not running)`
          : 'Not installed',
    },
    {
      engine: 'comfyui',
      running: comfyRunning,
      installed: comfyRunning || Boolean(comfyUiPath),
      ...(comfyRunning ? { endpoint: comfyBaseUrl } : {}),
      ...(comfyUiPath ? { binaryPath: comfyUiPath } : {}),
      detail: comfyRunning
        ? comfyDetail
        : comfyUiPath
          ? `Installed at ${comfyUiPath} (not running)`
          : 'Not detected on port ' + port,
    },
    {
      engine: 'sglang',
      running: sglangRunning,
      installed: sglangRunning || Boolean(sglangBin),
      ...(sglangEndpoint ? { endpoint: sglangEndpoint } : {}),
      ...(sglangBin ? { binaryPath: sglangBin } : {}),
      detail: sglangRunning
        ? sglangDetail
        : sglangBin
          ? `CLI installed at ${sglangBin} (server stopped)`
          : 'Not detected on ports 30000 / 8000',
    },
    {
      engine: 'h3c',
      running: h3cReady,
      installed: Boolean(h3cBin),
      weightsReady: h3cHasWeights,
      cachedGb,
      lowDisk: !h3cHasWeights && freeDiskGb + cachedGb < 140,
      ...(h3cReady ? { endpoint: `h3c://${h3cModelDir}` } : {}),
      ...(h3cBin ? { binaryPath: h3cBin } : {}),
      detail: h3cBin
        ? h3cReady
          ? `CLI + weights ready (${h3cModelDir})`
          : `Binary found at ${h3cBin} (weights not in ${h3cModelDir})`
        : 'Not installed',
    },
    {
      engine: 'h3-ncnn',
      running: h3NcnnReady,
      installed: Boolean(h3NcnnBin),
      weightsReady: h3NcnnHasWeights,
      cachedGb: h3NcnnCachedGb,
      lowDisk: !h3NcnnHasWeights && freeDiskGb + h3NcnnCachedGb < 140,
      ...(h3NcnnReady ? { endpoint: `h3ncnn://${h3NcnnModelDir}` } : {}),
      ...(h3NcnnBin ? { binaryPath: h3NcnnBin } : {}),
      detail: h3NcnnBin
        ? h3NcnnReady
          ? `Vulkan CLI + weights ready (${h3NcnnModelDir})`
          : `Vulkan binary found at ${h3NcnnBin} (weights not in ${h3NcnnModelDir})`
        : 'Not installed',
    },
  ];

  return services;
}

function buildCommands() {
  const command = 'opentv_local_h3_status {"action":"start"}';
  return {
    setupCommand: command,
    cnSetupCommand: 'opentv_local_h3_status {"action":"start","mirror":"cn"}',
    startCommand: command,
  };
}

function evaluateRecommendation(hardware, services) {
  const byEngine = new Map(services.map((s) => [s.engine, s]));
  const runningHttp = ['tela', 'freevideo', 'comfyui', 'sglang'].map((k) => byEngine.get(k)).find((s) => s?.running);
  const h3cReady = byEngine.get('h3c')?.running ? byEngine.get('h3c') : undefined;
  const h3NcnnReady = byEngine.get('h3-ncnn')?.running ? byEngine.get('h3-ncnn') : undefined;
  const activeService = runningHttp ?? h3cReady ?? h3NcnnReady;

  const computeCapNum = hardware.computeCapability ? Number.parseFloat(hardware.computeCapability) : 0;
  const hasStrongNvidia =
    hardware.gpuVendor === 'nvidia' &&
    typeof hardware.vramGb === 'number' &&
    hardware.vramGb >= 8 &&
    computeCapNum >= 8.0;
  const hasStrongApple = supportsAppleH3(hardware);
  const hasVulkanH3Ncnn = supportsVulkanH3Ncnn(hardware);

  let recommendedEngine = 'cloud-fallback';
  let recommendationCode = 'hardware_below_threshold';
  let canRunLocally = false;
  let summary = '';

  const nvidiaLabel = hardware.gpuName
    ? /^nvidia\b/i.test(hardware.gpuName)
      ? hardware.gpuName
      : `NVIDIA ${hardware.gpuName}`
    : 'NVIDIA GPU';

  if (hasStrongNvidia) {
    canRunLocally = true;
    if (byEngine.get('tela')?.running) {
      recommendedEngine = 'tela';
      recommendationCode = 'nvidia_tela_running';
      summary = `${nvidiaLabel} (${hardware.vramGb} GB VRAM, SM ${hardware.computeCapability}) detected with BYO Tela server already running on :8765 — ready to connect.`;
    } else if (byEngine.get('comfyui')?.running) {
      recommendedEngine = 'comfyui';
      recommendationCode = 'nvidia_comfyui_running';
      summary = `${nvidiaLabel} (${hardware.vramGb} GB VRAM, SM ${hardware.computeCapability}) detected with ComfyUI already running — ready to connect.`;
    } else if (byEngine.get('sglang')?.running) {
      recommendedEngine = 'sglang';
      recommendationCode = 'nvidia_sglang_running';
      summary = `${nvidiaLabel} (${hardware.vramGb} GB VRAM, SM ${hardware.computeCapability}) detected with SGLang server already running — ready to connect.`;
    } else if (byEngine.get('freevideo')?.running) {
      recommendedEngine = 'freevideo';
      recommendationCode = 'nvidia_freevideo_running';
      summary = `${nvidiaLabel} (${hardware.vramGb} GB VRAM, SM ${hardware.computeCapability}) detected with FreeVideo already running — ready to connect.`;
    } else {
      recommendedEngine = 'freevideo';
      recommendationCode = 'nvidia_freevideo_recommended';
      summary = `${nvidiaLabel} (${hardware.vramGb} GB VRAM, SM ${hardware.computeCapability}) meets local MiniMax H3 requirements. FreeVideo is recommended.`;
    }
  } else if (hasStrongApple) {
    canRunLocally = true;
    if (byEngine.get('tela')?.running) {
      recommendedEngine = 'tela';
      recommendationCode = 'apple_tela_running';
      summary = `${hardware.gpuName || 'Apple Silicon'} (${hardware.totalRamGb} GB unified RAM) detected with BYO Tela server running on :8765 — ready to connect.`;
    } else if (byEngine.get('comfyui')?.running) {
      recommendedEngine = 'comfyui';
      recommendationCode = 'apple_comfyui_running';
      summary = `${hardware.gpuName || 'Apple Silicon'} (${hardware.totalRamGb} GB unified RAM) detected with ComfyUI running — ready to connect.`;
    } else if (byEngine.get('sglang')?.running) {
      recommendedEngine = 'sglang';
      recommendationCode = 'apple_sglang_running';
      summary = `${hardware.gpuName || 'Apple Silicon'} (${hardware.totalRamGb} GB unified RAM) detected with SGLang running — ready to connect.`;
    } else if (byEngine.get('freevideo')?.running) {
      recommendedEngine = 'freevideo';
      recommendationCode = 'apple_freevideo_running';
      summary = `${hardware.gpuName || 'Apple Silicon'} (${hardware.totalRamGb} GB unified RAM) detected with FreeVideo running — ready to connect.`;
    } else if (byEngine.get('h3c')?.running) {
      recommendedEngine = 'h3c';
      recommendationCode = 'apple_h3c_ready';
      summary = `${hardware.gpuName || 'Apple Silicon'} (${hardware.totalRamGb} GB unified RAM) with native Metal h3.c + weights ready — click Connect to generate locally.`;
    } else {
      recommendedEngine = 'h3c';
      const isLowDisk = Boolean(byEngine.get('h3c')?.lowDisk);
      recommendationCode = isLowDisk ? 'apple_h3c_low_disk' : 'apple_h3c_recommended';
      const diskNote = isLowDisk
        ? ` Note: MiniMax-H3 FL2VA weights require ~135 GB SSD (${hardware.freeDiskGb} GB free — choose a model folder on an external SSD or cloud MiniMax H3 at $0.015/s).`
        : ' Native Metal h3.c (headless C binary, no external client app) is recommended.';
      summary = `${hardware.gpuName || 'Apple Silicon'} (${hardware.totalRamGb} GB unified RAM) supports native Metal h3.c.${diskNote}`;
    }
  } else if (activeService) {
    canRunLocally = true;
    recommendedEngine = activeService.engine;
    recommendationCode =
      activeService.engine === 'h3-ncnn' && hasVulkanH3Ncnn
        ? 'vulkan_h3ncnn_ready'
        : 'running_service_detected';
    summary =
      activeService.engine === 'h3-ncnn' && hasVulkanH3Ncnn
        ? `${hardware.gpuName || 'Vulkan GPU'}${hardware.vramGb !== undefined ? ` (${hardware.vramGb} GB VRAM)` : ''} with h3-ncnn-vulkan + weights ready — click Connect to generate locally.`
        : `Detected running local ${activeService.engine} service at ${activeService.endpoint}. Ready to connect to ${displayName}.`;
  } else if (hasVulkanH3Ncnn) {
    canRunLocally = true;
    recommendedEngine = 'h3-ncnn';
    const isLowDisk = Boolean(byEngine.get('h3-ncnn')?.lowDisk);
    recommendationCode = isLowDisk ? 'vulkan_h3ncnn_low_disk' : 'vulkan_h3ncnn_recommended';
    const gpuLabel =
      hardware.gpuVendor === 'nvidia'
        ? nvidiaLabel
        : hardware.gpuName || (hardware.gpuVendor === 'amd' ? 'AMD Radeon GPU' : 'Intel GPU');
    const vramPart = hardware.vramGb !== undefined ? ` (${hardware.vramGb} GB VRAM)` : '';
    const diskNote = isLowDisk
      ? ` Note: h3-ncnn-vulkan BF16 weights require ~131 GB SSD (${hardware.freeDiskGb} GB free — choose an external SSD or cloud MiniMax H3 at $0.015/s).`
      : ' Portable h3-ncnn-vulkan (no CUDA/Python required, runs unquantized BF16 from 4 GB RAM + 6 GB VRAM) is recommended.';
    summary = `${gpuLabel}${vramPart} supports low-VRAM Vulkan h3-ncnn-vulkan.${diskNote}`;
  } else if (hardware.appleSilicon && hardware.totalRamGb >= 24) {
    recommendationCode = 'apple_h3c_os_unsupported';
    summary = 'Local h3.c requires macOS 15 or later. Upgrade macOS or connect to a running service.';
  } else {
    canRunLocally = false;
    recommendedEngine = 'cloud-fallback';
    recommendationCode = 'hardware_below_threshold';
    const hwDesc =
      hardware.gpuVendor === 'nvidia'
        ? `${nvidiaLabel} (${hardware.vramGb ?? '?'} GB VRAM, SM ${hardware.computeCapability ?? '?'})`
        : hardware.appleSilicon
          ? `${hardware.gpuName || 'Apple Silicon'} (${hardware.totalRamGb} GB RAM)`
          : `${hardware.cpuModel || hardware.arch} (${hardware.totalRamGb} GB RAM, no CUDA GPU)`;
    summary = `${hwDesc} is below the recommended local threshold (NVIDIA >= 8GB VRAM Compute 8.0+ or Apple Silicon >= 24GB unified RAM). Use ${displayName} cloud MiniMax H3 (minimax/h3-developer at $0.015/s) instead.`;
  }

  return {
    recommendedEngine,
    recommendationCode,
    canRunLocally,
    summary,
    ...(activeService?.endpoint ? { activeEndpoint: activeService.endpoint } : {}),
    ...(activeService?.engine ? { activeEngine: activeService.engine } : {}),
  };
}

function printPretty(report) {
  const c = process.stdout.isTTY
    ? {
        reset: '\x1b[0m',
        bold: '\x1b[1m',
        dim: '\x1b[2m',
        green: '\x1b[32m',
        yellow: '\x1b[33m',
        cyan: '\x1b[36m',
        red: '\x1b[31m',
      }
    : { reset: '', bold: '', dim: '', green: '', yellow: '', cyan: '', red: '' };

  const hw = report.hardware;
  console.log(`\n${c.bold}${c.cyan}${displayName} Local MiniMax H3 Doctor${c.reset}`);
  console.log(`${c.dim}Checked at ${report.checkedAt}${c.reset}\n`);

  console.log(`${c.bold}Hardware${c.reset}`);
  console.log(`  Platform : ${hw.platform} (${hw.arch})`);
  if (hw.cpuModel) console.log(`  CPU      : ${hw.cpuModel}`);
  console.log(`  Memory   : ${hw.totalRamGb} GB RAM  |  Free Disk: ${hw.freeDiskGb} GB`);
  if (hw.gpuVendor === 'nvidia') {
    console.log(`  GPU      : ${hw.gpuName} (${hw.vramGb} GB VRAM, Compute ${hw.computeCapability || 'unknown'})`);
  } else if (hw.appleSilicon) {
    console.log(`  GPU      : ${hw.gpuName || 'Apple Silicon'} (Unified Memory ${hw.totalRamGb} GB)`);
  } else {
    console.log(`  GPU      : ${hw.gpuName || 'None / Unsupported GPU detected'}`);
  }

  console.log(`\n${c.bold}Local Services${c.reset}`);
  for (const svc of report.services) {
    const statusIcon = svc.running
      ? `${c.green}● RUNNING${c.reset}`
      : svc.installed
        ? `${c.yellow}◐ INSTALLED${c.reset}`
        : `${c.dim}○ NOT FOUND${c.reset}`;
    const ep = svc.endpoint ? ` (${svc.endpoint})` : '';
    console.log(`  ${svc.engine.padEnd(10)} ${statusIcon}${ep} ${c.dim}${svc.detail || ''}${c.reset}`);
  }

  console.log(`\n${c.bold}Recommendation${c.reset}`);
  const badge = report.canRunLocally ? `${c.green}LOCAL READY${c.reset}` : `${c.yellow}CLOUD FALLBACK${c.reset}`;
  console.log(`  Status   : ${badge}  (engine: ${report.recommendedEngine})`);
  console.log(`  Summary  : ${report.summary}`);
  if (report.canRunLocally) {
    console.log(`\n${c.bold}Next Steps${c.reset}`);
    if (report.activeEndpoint) {
      console.log(`  Connect  : node scripts/local-h3/register-h3.mjs --base-url "${report.activeEndpoint}" --engine ${report.activeEngine}`);
    } else {
      console.log(`  Setup    : ${report.setupCommand}`);
      console.log(`  CN Mirror: ${report.cnSetupCommand}`);
      console.log(`  Start    : ${report.startCommand}`);
    }
  }
  console.log('');
}

async function main() {
  const { json, port, installDir } = parseArgs(process.argv.slice(2));
  const hardware = detectHardware(installDir);
  const services = await probeServices(port, installDir, hardware);
  const evalResult = evaluateRecommendation(hardware, services);
  const commands = buildCommands();
  describeDisplay(hardware, evalResult, safeExec);

  const report = {
    checkedAt: new Date().toISOString(),
    hardware,
    services,
    recommendedEngine: evalResult.recommendedEngine,
    recommendationCode: evalResult.recommendationCode,
    canRunLocally: evalResult.canRunLocally,
    summary: evalResult.summary,
    setupCommand: commands.setupCommand,
    startCommand: commands.startCommand,
    cnSetupCommand: commands.cnSetupCommand,
    ...(evalResult.activeEndpoint ? { activeEndpoint: evalResult.activeEndpoint } : {}),
    ...(evalResult.activeEngine ? { activeEngine: evalResult.activeEngine } : {}),
  };

  if (json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    printPretty(report);
  }
}

main().catch((err) => {
  console.error(`doctor-h3 failed: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
