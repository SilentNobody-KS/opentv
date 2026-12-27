import ZH from './zh-copy.json' with { type: 'json' };
/**
 * Deterministic shuohao JSON builders.
 * Local models only supply small creative fragments; all schema nesting, tags,
 * verbatim evidence slices, cut timing, and reference indices are code-generated.
 */
export type Dict = Record<string, unknown>;

export const SHOT_SIZES: Record<string, { zh: string; phrase: string }> = {
  'extreme-wide': { zh: ZH["b120"], phrase: 'extreme wide shot' },
  wide: { zh: ZH["b119"], phrase: 'wide shot' },
  medium: { zh: ZH["b118"], phrase: 'medium shot' },
  close: { zh: ZH["b117"], phrase: 'close-up' },
  'extreme-close': { zh: ZH["b116"], phrase: 'extreme close-up' },
};

export const CAMERA_MOVES = [
  'Static Shot', 'Push In', 'Pull Out', 'Zoom In', 'Zoom Out', 'Pan Left', 'Pan Right',
  'Truck Left', 'Truck Right', 'Tilt Up', 'Tilt Down', 'Pedestal Up', 'Pedestal Down',
  'Arc Shot', 'Tracking Shot', 'Shake Slightly', 'POV',
];

export const PROP_SCALES: Record<string, string> = {
  手持级: 'handheld scale',
  桌面级: 'tabletop scale',
  家具级: 'furniture scale',
};

const RISK_PATTERNS: Array<{ tag: string; re: RegExp }> = [
  { tag: ZH["b115"], re: /雨/ },
  { tag: ZH["b114"], re: /吻|拥抱|相拥|牵手|贴身|扭打|搂/ },
  { tag: ZH["b113"], re: /人群|围观|众人|满堂|满座|集市|人山/ },
  { tag: ZH["b112"], re: /手部|指尖|十指|特写.{0,4}手/ },
];

const NEG_CHAR = 'plastic or waxy skin, over-smoothed airbrushed complexion, poreless doll face, helmet-like hair with no loose strands, extra fingers, malformed hands, text, watermark, signature, busy background';
const NEG_SCENE = 'people, human figures, characters, crowds, silhouettes of people, plastic CG look, oversaturated colours, warped perspective, melted geometry, floating objects, text, watermark, signature';
const NEG_PROP = 'people, human figures, characters, crowds, silhouettes of people, hands, fingers, plastic CG look, oversaturated colours, warped perspective, melted geometry, floating objects, text, watermark, signature';

export function asStr(v: unknown, fallback = ''): string {
  return typeof v === 'string' ? v.trim() : fallback;
}

export function cleanZh(v: unknown, maxLen = 60, fallback = ''): string {
  const raw = asStr(v, fallback).replace(/[「」『』“”"']/g, '').replace(/\s+/g, ' ').trim();
  if (!raw) return fallback;
  return [...raw].slice(0, maxLen).join('');
}

export function englishOnly(v: unknown, bannedNames: string[] = [], fallback = ''): string {
  let s = typeof v === 'string' ? v : '';
  s = s.replace(/<[^>]*>/g, ' ').replace(/[^\x20-\x7e]/g, ' ');
  for (const name of bannedNames) {
    if (!name.trim()) continue;
    s = s.replace(new RegExp(escapeReg(name), 'gi'), 'the subject');
  }
  s = s.replace(/\s+/g, ' ').trim();
  if (!s) s = fallback;
  return s.replace(/[<>]/g, '');
}

function escapeReg(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function nonEmptyArr(v: unknown): unknown[] {
  return Array.isArray(v) ? v.filter((x) => x !== null && x !== undefined) : [];
}

export function dialogueLen(line: string): number {
  return [...line.replace(/\s+/g, '')].length;
}

export function dialogueSec(line: string): number {
  return Math.round((dialogueLen(line) / 4.5) * 10) / 10;
}

export function beatSec(b: { line?: string }): number {
  return typeof b.line === 'string' ? dialogueSec(b.line) : 2.5;
}

/** Split a dialogue line into contiguous verbatim substrings each <= maxChars. */
export function splitLongLine(line: string, maxChars = 20): string[] {
  const clean = line.replace(/\s+/g, '');
  if (!clean) return [];
  const out: string[] = [];
  let i = 0;
  while (i < clean.length) {
    const rest = clean.slice(i);
    if (dialogueLen(rest) <= maxChars) {
      out.push(rest);
      break;
    }
    const window = rest.slice(0, maxChars + 1);
    let cut = maxChars;
    for (let p = maxChars - 1; p >= Math.floor(maxChars * 0.45); p--) {
      if (/[，。！？；：、]/.test(window[p])) { cut = p + 1; break; }
    }
    out.push(rest.slice(0, cut));
    i += cut;
  }
  return out.filter((s) => dialogueLen(s) > 0);
}

/** Verbatim quotes sliced directly out of novelText — 100% substring guaranteed. */
export function extractEvidence(novel: string, names: string[], count = 3): string[] {
  const sentences = novel.match(/[^。！？\n]+[。！？]?/g) || [];
  const cleaned = names.map((n) => n.trim()).filter(Boolean);
  const scored = sentences.map((s, idx) => {
    const hits = cleaned.filter((n) => s.includes(n)).length;
    return { s, score: hits * 100 - idx, idx };
  });
  scored.sort((a, b) => b.score - a.score || a.idx - b.idx);
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of scored) {
    if (out.length >= count) break;
    const raw = item.s.replace(/^\s+|\s+$/g, '');
    if (!raw) continue;
    let quote = raw;
    if (dialogueLen(raw) > 60) {
      const stop = Math.min(raw.length, raw.indexOf('，') > 18 ? raw.indexOf('，') + 1 : 48);
      quote = raw.slice(0, stop);
    }
    if (dialogueLen(quote) < 6) continue;
    if (!seen.has(quote) && novel.includes(quote)) {
      seen.add(quote);
      out.push(quote);
    }
  }
  for (const s of sentences) {
    if (out.length >= count) break;
    const raw = s.trim().slice(0, 50);
    if (raw.length >= 6 && !seen.has(raw) && novel.includes(raw)) {
      seen.add(raw);
      out.push(raw);
    }
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* 1. Outline                                                         */
/* ------------------------------------------------------------------ */

export interface OutlineFragInput {
  title?: string;
  logline?: string;
  genre?: string;
  characters?: Array<Dict>;
  scene?: Dict;
  prop?: Dict | null;
  synopsis?: string;
  hook?: string;
  suspense?: string;
  keepWhy?: string;
  cutWhat?: string;
  cutWhy?: string;
  beats?: Array<Dict>;
}

export function buildOutlineFromFragment(frag: OutlineFragInput, opts: { novelText: string; targetSeconds: number; sourceTitle: string }): Dict {
  const targetSeconds = opts.targetSeconds > 0 ? opts.targetSeconds : 30;
  const rawChars = (Array.isArray(frag.characters) ? frag.characters : []).slice(0, 3);
  const charDefs = (rawChars.length >= 2 ? rawChars : [
    { name: ZH["b106"], aliases: [], role: ZH["b105"], arc: ZH["b104"] },
    { name: ZH["b103"], aliases: [], role: ZH["b102"], arc: ZH["b101"] },
  ]).map((c, i) => ({
    id: `C${String(i + 1).padStart(2, '0')}`,
    name: cleanZh(c.name, 10, i === 0 ? ZH["b100"] : ZH["b99"]),
    role: cleanZh(c.role, 10, i === 0 ? ZH["b98"] : ZH["b97"]),
    arc: cleanZh(c.arc, 40, ZH["b96"]),
    aliases: nonEmptyArr(c.aliases).map((a) => cleanZh(a, 8)).filter((a) => a && a !== cleanZh(c.name, 10)).slice(0, 3),
  }));

  const sceneRaw = (frag.scene || {}) as Dict;
  const sceneName = cleanZh(sceneRaw.name, 12, ZH["b95"]);
  const propRaw = frag.prop === null ? null : (frag.prop || {}) as Dict;
  const beatsRaw = Array.isArray(frag.beats) ? frag.beats : [];
  const defaultTypes = [ZH["b94"], ZH["b93"], ZH["b92"]];
  const beats = defaultTypes.map((dt, i) => {
    const b = (beatsRaw[i] || {}) as Dict;
    return {
      id: `B${String(i + 1).padStart(2, '0')}`,
      type: cleanZh(b.type, 8, dt) || dt,
      weight: i === 1 ? 'major' : 'minor',
      episode: 1,
      setup: cleanZh(b.setup, 30, ZH["b91"]) || ZH["b90"],
      payoff: cleanZh(b.payoff, 30, ZH["b89"]) || ZH["b88"],
    };
  });
  const propName = propRaw ? cleanZh(propRaw.name, 12, ZH["b87"]) : '';
  const synopsis = cleanZh(frag.synopsis, 150, `${charDefs[0].name}${ZH["b83"]}${sceneName}${ZH["b84"]}${charDefs[1].name}${ZH["b85"]}${propName || ZH["b126"]}${ZH["b86"]}`);
  const warnings = RISK_PATTERNS.filter((r) => r.re.test(synopsis)).map((r) => r.tag);
  warnings.push(ZH["b82"]);
  const hook = cleanZh(frag.hook, 40, `${ZH["b80"]}${propName || ZH["b125"]}${ZH["b81"]}`) || ZH["b79"];
  const suspense = cleanZh(frag.suspense, 40, ZH["b78"]) || ZH["b77"];
  const minutesPerEpisode = Number((targetSeconds / 60).toFixed(3));

  return {
    source: cleanZh(frag.title, 20, opts.sourceTitle || ZH["b76"]),
    lang: 'zh',
    params: {
      episodes: 1,
      minutesPerEpisode,
      genre: cleanZh(frag.genre, 16, ZH["b75"]),
      adaptMode: ZH["b74"],
      preferences: [ZH["b73"], ZH["b72"]],
    },
    adaptation: {
      core: cleanZh(frag.logline, 80, synopsis.slice(0, 50)),
      keep: [{
        what: sceneName,
        why: cleanZh(frag.keepWhy, 40, ZH["b71"]),
        evidence: extractEvidence(opts.novelText, [charDefs[0].name, sceneName], 1)[0] || opts.novelText.slice(0, 20),
      }],
      cut: [{ what: cleanZh(frag.cutWhat, 30, ZH["b70"]), why: cleanZh(frag.cutWhy, 40, ZH["b69"]) }],
      merge: [{ what: ZH["b68"], why: ZH["b67"] }],
      risks: [{ what: ZH["b66"], plan: ZH["b65"] }],
      cutNote: ZH["b64"],
      mergeNote: `${ZH["b62"]}${charDefs.map((c) => c.name).join('、')}${ZH["b63"]}`,
    },
    characters: charDefs.map((c, i) => ({
      id: c.id,
      name: c.name,
      role: c.role,
      arc: c.arc,
      from: [`${ZH["b61"]}${c.name}`],
      tier: i < 2 ? 'lead' : 'support',
    })),
    scenes: [{
      id: 'S01',
      name: sceneName,
      primary: true,
      reusePlan: ZH["b60"],
    }],
    props: propRaw ? [{
      id: 'P01',
      name: propName,
      function: cleanZh(propRaw.function, 50, ZH["b59"]),
      beatIds: beats.map((b) => b.id),
    }] : [],
    beats,
    episodes: [{
      ep: 1,
      synopsis,
      hook,
      suspense,
      sceneIds: ['S01'],
      characterIds: charDefs.map((c) => c.id),
      propIds: propRaw ? ['P01'] : [],
      crowdPlan: `${charDefs[0].name}${ZH["b57"]}${charDefs[1].name}${ZH["b58"]}`,
      warnings,
    }],
  };
}

/* ------------------------------------------------------------------ */
/* 2. Characters                                                      */
/* ------------------------------------------------------------------ */

export function characterLabel(name: string, appearanceZh: string, idx: number): string {
  const clean = appearanceZh.replace(new RegExp(escapeReg(name), 'g'), '');
  if (/机甲|机械|机体|女武神/.test(clean)) return ZH["b56"];
  if (/裙/.test(clean)) return ZH["b55"];
  const base = `${ZH["b53"]}${[ZH["b124"], ZH["b123"], ZH["b122"], ZH["b121"]][idx] || idx + 1}${ZH["b54"]}`;
  return cleanZh(clean.slice(0, 6), 6, base).replace(/[0-9]/g, '') || base;
}

export function mergeCastFromSeedAndFragment(seed: Dict, frag: Dict, opts: { novelText: string; outline: Dict }): Dict {
  const seedChars = nonEmptyArr(seed.characters) as Dict[];
  const fragChars = nonEmptyArr(frag.characters) as Dict[];
  const outlineChars = nonEmptyArr(opts.outline.characters) as Dict[];
  const allNames = outlineChars.flatMap((c) => [asStr(c.name)]).filter(Boolean);

  const characters = seedChars.map((sc, idx) => {
    const id = asStr(sc.id, `C${String(idx + 1).padStart(2, '0')}`);
    const f = (fragChars.find((x) => asStr(x.id) === id) || fragChars[idx] || {}) as Dict;
    const name = asStr(sc.name, `${ZH["b52"]}${idx + 1}`);
    const outlineChar = outlineChars.find((c) => asStr(c.id) === id) || {};
    const aliases = nonEmptyArr(f.aliases).length
      ? nonEmptyArr(f.aliases).map((a) => asStr(a)).filter(Boolean)
      : nonEmptyArr(outlineChar.aliases).map((a) => asStr(a)).filter(Boolean);
    const allSelf = [name, ...aliases];
    const appearanceZh = cleanZh(f.appearanceZh, 140, asStr(f.appearance, '') || `${name}${ZH["b51"]}`);
    const label = cleanZh(f.labelZh, 8, '') || characterLabel(name, appearanceZh, idx);
    const safeLabel = allSelf.reduce((s, n) => s.replace(new RegExp(escapeReg(n), 'g'), ZH["b50"]), label);
    const banned = [...allNames, ...allSelf];
    const appearanceEn = englishOnly(f.appearanceEn, banned,
      'A sharply defined fictional figure in distinctive dark costume with clean silhouette, standing in a guarded posture');
    const promptEn = `${appearanceEn}, three-quarter view, waist-up, plain neutral background, soft cool directional key light with rim light, natural skin and fabric texture, photorealistic detail, no text, no watermark`;
    const evidence = extractEvidence(opts.novelText, allSelf, 3);
    const personaFrag = (f.persona && typeof f.persona === 'object' ? f.persona : {}) as Dict;
    const personality = nonEmptyArr(f.personality).map((x) => cleanZh(x, 6)).filter(Boolean);
    const timbreEn = englishOnly(f.voicePromptEn, banned, 'clear and measured voice, steady articulation, restrained tension');

    return {
      id,
      name,
      importance: asStr(sc.importance, idx === 0 ? 'protagonist' : 'major'),
      aliases,
      oneLiner: cleanZh(f.oneLiner, 90, `${appearanceZh.slice(0, 40)}${ZH["b49"]}`),
      persona: {
        gender: cleanZh(f.gender || personaFrag.gender, 4, ZH["b48"]),
        ageRange: cleanZh(f.ageRange || personaFrag.ageRange, 10, ZH["b47"]),
        identity: cleanZh(f.identity || personaFrag.identity, 40, ZH["b46"]),
        appearance: appearanceZh,
        personality: personality.length >= 3 ? personality.slice(0, 5) : [ZH["b45"], ZH["b44"], ZH["b43"]],
        temperament: cleanZh(f.temperament, 100, ZH["b42"]),
        motivation: cleanZh(f.motivation, 80, ZH["b41"]),
        arc: asStr(sc.persona && (sc.persona as Dict).arc, '') || asStr(outlineChar.arc, ZH["b40"]),
        relationships: nonEmptyArr(sc.persona && (sc.persona as Dict).relationships).length
          ? nonEmptyArr(sc.persona && (sc.persona as Dict).relationships)
          : outlineChars.filter((c) => c !== outlineChar).map((c) => ({ name: asStr(c.name), relation: ZH["b39"] })),
        evidence,
      },
      image: {
        prompt: promptEn,
        promptLocal: `${appearanceZh}${ZH["b38"]}`,
        negativePrompt: NEG_CHAR,
        tags: ['character sheet', 'cinematic portrait', 'consistent design'],
        sheet: `Single character model sheet on ONE 16:9 landscape canvas. LEFT ZONE about 34% width: one front-facing bust portrait, head and shoulders, ${appearanceEn}. RIGHT-TOP ZONE: three full-body views of the same character side by side, front view, left side profile, back view, aligned on one shared ground line, feet fully drawn. RIGHT-BOTTOM ZONE: four small material and costume detail studies. Plain pure white background (#FFFFFF) throughout. ${appearanceEn}.`,
      },
      voice: {
        timbre: cleanZh(f.timbreZh, 30, ZH["b37"]),
        pitch: ZH["b36"],
        pace: ZH["b35"],
        accent: ZH["b34"],
        emotion: cleanZh(f.voiceEmotion, 20, ZH["b33"]),
        prompt: `${timbreEn}, standard Mandarin, natural pacing, no background music.`,
        referenceHint: ZH["b32"],
      },
      labelZh: safeLabel || `${ZH["b30"]}${idx + 1}${ZH["b31"]}`,
    };
  });

  return {
    source: asStr(opts.outline.source, ZH["b29"]),
    lang: 'zh',
    summary: `${ZH["b27"]}${characters.length}${ZH["b28"]}`,
    characters,
  };
}

/* ------------------------------------------------------------------ */
/* 3. Art                                                             */
/* ------------------------------------------------------------------ */

export function mergeArtFromSeedAndFragment(seed: Dict, frag: Dict, opts: { outline: Dict; cast: Dict }): Dict {
  const fragScenes = nonEmptyArr(frag.scenes) as Dict[];
  const fragProps = nonEmptyArr(frag.props) as Dict[];
  const castNames = (nonEmptyArr(opts.cast.characters) as Dict[]).map((c) => asStr(c.name));

  const scenes = (nonEmptyArr(seed.scenes) as Dict[]).map((ss) => {
    const sid = asStr(ss.id, 'S01');
    const f = (fragScenes.find((x) => asStr(x.id) === sid) || fragScenes[0] || {}) as Dict;
    const sName = asStr(ss.name, ZH["b26"]);
    const summary = cleanZh(f.summary, 120, `${sName}${ZH["b25"]}`);
    const anchorsRaw = nonEmptyArr(f.anchors) as Dict[];
    const anchorDefaults = [
      { name: ZH["b24"], desc: `${ZH["b22"]}${sName}${ZH["b23"]}` },
      { name: ZH["b21"], desc: ZH["b20"] },
      { name: ZH["b19"], desc: ZH["b18"] },
      { name: ZH["b17"], desc: ZH["b16"] },
    ];
    const anchors = [0, 1, 2, 3].map((i) => {
      const a = anchorsRaw[i] || {};
      const d = anchorDefaults[i];
      return { name: cleanZh(a.name, 14, d.name) || d.name, desc: cleanZh(a.desc, 50, d.desc) || d.desc };
    });
    const lightingRaw = (Array.isArray(f.lighting) && f.lighting[0] ? f.lighting[0] : {}) as Dict;
    const lightState = cleanZh(f.lightingState || lightingRaw.state, 10, ZH["b15"]) || ZH["b14"];
    const lightEn = englishOnly(f.lightingEn || lightingRaw.prompt, [], 'heavy night rain, wet dark ground reflecting cold cyan and distant red neon, moody volumetric haze, cool rim light');
    const sceneEn = englishOnly(f.imagePromptEn || (f.image as Dict | undefined)?.prompt, castNames, `wide establishing view of ${sName}, detailed weathered environment`);
    const basePrompt = sceneEn.toLowerCase().includes('empty scene with no people') ? sceneEn : `${sceneEn}, empty scene with no people`;
    const sheetBase = `${sceneEn}, wide cinematic view with clear spatial layout and consistent placement of anchors`;
    return {
      id: sid,
      name: sName,
      primary: Boolean(ss.primary),
      summary,
      anchors,
      lighting: [{ state: lightState, prompt: lightEn }],
      image: {
        prompt: `${basePrompt}, weathered and rain-stained materials, cinematic detail, 16:9 wide shot`,
        negativePrompt: NEG_SCENE,
        sheet: `Environment reference sheet on ONE 16:9 landscape canvas. MAIN ZONE top-left about 70% width: ${sheetBase}. RIGHT COLUMN: three stacked close-up detail panels of the key materials and props in the scene. BOTTOM STRIP: straight-on elevation of the horizon line. Same environment and lighting state (${lightEn}) in every panel. Empty scene with no people, human figures or silhouettes anywhere.`,
        tags: ['environment sheet', 'weathered materials', 'cinematic'],
      },
      usage: ss.usage || { episodes: [1], beats: [] },
    };
  });

  const props = (nonEmptyArr(seed.props) as Dict[]).map((sp, idx) => {
    const pid = asStr(sp.id, 'P01');
    const f = (fragProps.find((x) => asStr(x.id) === pid) || fragProps[idx] || {}) as Dict;
    const pName = asStr(sp.name, ZH["b13"]);
    const scale = PROP_SCALES[asStr(f.scale)] ? asStr(f.scale) : ZH["b12"];
    const scaleEn = PROP_SCALES[scale];
    const summary = cleanZh(f.summary, 100, `${pName}${ZH["b11"]}`);
    const anchorsRaw = nonEmptyArr(f.anchors) as Dict[];
    const anchorDefaults = [
      { name: ZH["b10"], desc: ZH["b9"] },
      { name: ZH["b8"], desc: ZH["b7"] },
      { name: ZH["b6"], desc: ZH["b5"] },
    ];
    const anchors = [0, 1, 2].map((i) => {
      const a = anchorsRaw[i] || {};
      const d = anchorDefaults[i];
      return { name: cleanZh(a.name, 14, d.name) || d.name, desc: cleanZh(a.desc, 50, d.desc) || d.desc };
    });
    const stRaw = nonEmptyArr(f.states) as Dict[];
    const states = [
      { state: cleanZh(stRaw[0]?.state, 10, ZH["b4"]) || ZH["b3"], prompt: englishOnly(stRaw[0]?.prompt, [], `closed state at ${scaleEn}, glowing core with steady soft red light`) },
      { state: cleanZh(stRaw[1]?.state, 10, ZH["b2"]) || ZH["b1"], prompt: englishOnly(stRaw[1]?.prompt, [], `active alert state at ${scaleEn}, core glowing intensely and casting red light`) },
    ];
    const propEn = englishOnly(f.imagePromptEn, [], `A compact matte dark titanium case at ${scaleEn}, bevelled corners, glowing crimson diamond core`);
    const related = nonEmptyArr(sp.relatedScenes).map((x) => asStr(x)).filter(Boolean);
    const carrier = asStr(f.carriedBy) && castNames.includes(asStr(f.carriedBy)) ? asStr(f.carriedBy) : (castNames[0] || '');
    return {
      id: pid,
      name: pName,
      summary,
      scale,
      anchors,
      states,
      relatedScenes: related.length ? related : scenes.map((s) => s.id),
      carriedBy: carrier ? [carrier] : castNames.slice(0, 1),
      image: {
        prompt: `${propEn}, ${scaleEn}, isolated on a pure white background, clean product lighting`,
        negativePrompt: NEG_PROP,
        sheet: `Prop design reference sheet on ONE 16:9 landscape canvas with pure white background (#FFFFFF) throughout. Main view top-left: three-quarter product view of ${propEn} at ${scaleEn}. Top-right: straight top-down view showing the top face layout. Bottom row: side profile and detail close-up of the surface texture and material finish. Isolated object at ${scaleEn} on pure white background (#FFFFFF) in every panel.`,
        tags: ['prop sheet', 'industrial design', 'pure white background'],
      },
      usage: sp.usage || { episodes: [1], beats: [] },
    };
  });

  return { source: asStr(opts.outline.source, ZH["b0"]), scenes, props, lang: 'zh' };
}
