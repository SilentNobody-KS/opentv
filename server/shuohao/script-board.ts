import ZH from './zh-copy.json' with { type: 'json' };
import {
  asStr, cleanZh, englishOnly, nonEmptyArr, beatSec, dialogueSec, dialogueLen, splitLongLine,
  characterLabel, SHOT_SIZES, PROP_SCALES, type Dict,
} from './builders.ts';

const LENS_BY_SIZE: Record<string, string> = {
  'extreme-wide': ZH["sb42"],
  wide: ZH["sb41"],
  medium: ZH["sb40"],
  close: ZH["sb39"],
  'extreme-close': ZH["sb38"],
};


/* 4. Script                                                          */
/* ------------------------------------------------------------------ */

interface FlowRaw { speaker?: unknown; text?: unknown; action?: unknown; line?: unknown; delivery?: unknown }

function clipEnglishWords(text: string, max: number): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (clean.length <= max) return clean.replace(/[,.;:\s]+$/, '');
  const cut = clean.slice(0, max + 1);
  const lastSpace = cut.lastIndexOf(' ');
  const base = lastSpace > max * 0.6 ? cut.slice(0, lastSpace) : cut.slice(0, max);
  return base.replace(/[,.;:\s-]+$/, '');
}

export function buildScriptFromSeedAndFlow(scriptSeed: Dict, flowFrag: Dict, opts: { outline: Dict; art: Dict }): Dict {
  const artScenes = nonEmptyArr(opts.art.scenes) as Dict[];
  const artProps = nonEmptyArr(opts.art.props) as Dict[];
  const outlineChars = nonEmptyArr(opts.outline.characters) as Dict[];
  const charIds = new Set(outlineChars.map((c) => asStr(c.id)));
  const nameToId = new Map<string, string>();
  for (const c of outlineChars) {
    if (asStr(c.name)) nameToId.set(asStr(c.name), asStr(c.id));
  }

  const episodes = (nonEmptyArr(scriptSeed.episodes) as Dict[]).map((sep) => {
    const rawFlow: FlowRaw[] = Array.isArray(flowFrag.flow)
      ? (flowFrag.flow as FlowRaw[])
      : Array.isArray((flowFrag.scenes as Array<Dict> | undefined)?.[0]?.flow)
        ? ((flowFrag.scenes as Array<Dict>)[0].flow as FlowRaw[])
        : [];
    const epNum = Number(sep.ep) || 1;
    const target = Number(sep.targetSeconds) || Math.round(Number((opts.outline.params as Dict)?.minutesPerEpisode || 0.5) * 60);
    const sScene = artScenes[0] || { id: 'S01', lighting: [{ state: ZH["sb37"] }] };
    const lightState = asStr((sScene.lighting as Array<Dict> | undefined)?.[0]?.state, ZH["sb36"]);
    const sceneName = asStr(sScene.name, ZH["sb35"]);
    const sceneCharIds = nonEmptyArr((opts.outline.episodes as Array<Dict> | undefined)?.[0]?.characterIds).map((x) => asStr(x)).filter((id) => charIds.has(id));
    const sceneChars = sceneCharIds.length ? sceneCharIds : [...charIds].slice(0, 2);
    const scenePropIds = nonEmptyArr((opts.outline.episodes as Array<Dict> | undefined)?.[0]?.propIds).map((x) => asStr(x)).filter((pid) => artProps.some((p) => asStr(p.id) === pid));
    const mainCharName = asStr(outlineChars[0]?.name, ZH["sb34"]);
    const secondCharName = asStr(outlineChars[1]?.name, mainCharName);

    const flow: Dict[] = [];
    const pushAction = (text: string) => {
      const a = cleanZh(text, 80, `${mainCharName}${ZH["sb32"]}${sceneName}${ZH["sb33"]}`);
      if (!a) return;
      flow.push({ action: a });
    };
    const pushLine = (speakerRaw: string, text: string, deliveryRaw: string) => {
      const sid = charIds.has(speakerRaw) ? speakerRaw : (nameToId.get(speakerRaw) || '');
      const delivery = cleanZh(deliveryRaw, 30, ZH["sb31"]) || ZH["sb30"];
      for (const part of splitLongLine(text, 20)) {
        flow.push({ speaker: sid || sceneChars[0], line: part, delivery });
      }
    };

    const opening = cleanZh(flowFrag.openingVisual, 60, `${mainCharName}${ZH["sb28"]}${sceneName}${ZH["sb29"]}`);
    pushAction(opening);

    for (const item of rawFlow) {
      const spRaw = asStr(item.speaker);
      const lineText = cleanZh(item.line ?? item.text, 40, '');
      if (lineText && ((spRaw && spRaw !== 'none' && spRaw !== 'null') || asStr(item.action) === '')) {
        if (spRaw === 'none' || spRaw === 'null' || !spRaw) {
          pushAction(lineText);
        } else {
          pushLine(spRaw, lineText, asStr(item.delivery));
        }
      } else if (asStr(item.action)) {
        pushAction(asStr(item.action));
      }
    }

    const minFlow = Math.max(8, Math.min(18, Math.round(target / 2.4)));
    const fillers = [
      `${ZH["sb26"]}${mainCharName}${ZH["sb27"]}`,
      `${secondCharName}${ZH["sb25"]}`,
      `${mainCharName}${ZH["sb24"]}`,
      ZH["sb23"],
    ];
    let fi = 0;
    while (flow.length < minFlow && fi < 12) {
      flow.push({ action: fillers[fi % fillers.length] });
      fi++;
    }

    // Interleave back-to-back spoken lines with later action beats so dialogue spreads across segments.
    for (let i = 1; i < flow.length - 1; i++) {
      if (flow[i - 1].line && flow[i].line) {
        const nextAct = flow.findIndex((b, j) => j > i && typeof b.action === 'string');
        if (nextAct > i) {
          const [act] = flow.splice(nextAct, 1);
          flow.splice(i, 0, act);
          i++;
        }
      }
    }

    const estOf = () => flow.reduce((acc, b) => acc + beatSec(b), 0);
    const lower = target * 0.85 + 0.2;
    const upper = target * 1.15 - 0.2;
    while (estOf() < lower && flow.length < 26) {
      flow.splice(flow.length - 1, 0, { action: fillers[fi++ % fillers.length] });
    }
    while (estOf() > upper) {
      const idx = flow.findIndex((b, i) => i > 0 && typeof b.action === 'string');
      if (idx < 0) {
        // Shorten a dialogue line at a punctuation boundary instead of deleting the whole line.
        const li = flow.findIndex((b, i) => i > 0 && typeof b.line === 'string' && dialogueLen(String(b.line)) > 10);
        if (li < 0) break;
        const rawLine = String(flow[li].line);
        const head = rawLine.split(/[，,。！？!?.]/).find((part) => dialogueLen(part) >= 4);
        if (head && dialogueLen(head) < dialogueLen(rawLine)) {
          flow[li] = { ...flow[li], line: head };
        } else {
          flow.splice(li, 1);
        }
      } else {
        flow.splice(idx, 1);
      }
    }
    if (flow.length && typeof flow[0].line === 'string') {
      flow.unshift({ action: opening });
    }

    return {
      ep: epNum,
      targetSeconds: target,
      hook: cleanZh(sep.hook, 50, ZH["sb22"]),
      cliff: cleanZh(sep.cliff, 50, ZH["sb21"]),
      beatsClaimed: nonEmptyArr(sep.beatsClaimed).map((x) => asStr(x)).filter(Boolean),
      hookBeat: [1, 1],
      scenes: [{
        sceneId: asStr(sScene.id, 'S01'),
        lighting: lightState,
        characters: sceneChars,
        props: scenePropIds,
        flow,
      }],
    };
  });

  return { source: asStr(opts.outline.source, ZH["sb20"]), episodes };
}

/* ------------------------------------------------------------------ */
/* 5. Storyboard                                                      */
/* ------------------------------------------------------------------ */

export interface PlannedCut {
  startBeat: number;
  endBeat: number;
  seconds: number;
  dlgSec: number;
  size: string;
  camera: string;
  sceneIndex: number;
  characters: string[];
  props: string[];
  beats: Array<{ line?: string; speaker?: string; action?: string }>;
}

function fitCutSeconds(dlg: number, actionCount: number): number {
  const base = dlg > 0 ? Math.max(2, Math.ceil(dlg + 0.02)) : Math.min(5, Math.max(3, actionCount >= 2 ? 4 : 3));
  return Math.max(2, Math.min(5, Math.max(base, Math.ceil(dlg))));
}

export interface PlannedSegment { segmentId: string; ep: number; sceneIndex: number; cuts: PlannedCut[] }

/** Plan cuts and segments deterministically from validated script beats. */
export function planStoryboardCuts(script: Dict, outline: Dict): PlannedSegment[] {
  const outlineChars = nonEmptyArr(outline.characters) as Dict[];
  const outlineProps = nonEmptyArr(outline.props) as Dict[];
  const propKeywords = outlineProps.map((p) => {
    const n = asStr(p.name);
    return { id: asStr(p.id), words: [n, n.length >= 2 ? n.slice(-1) : n].filter(Boolean) };
  });

  const segments: PlannedSegment[] = [];
  const eps = nonEmptyArr(script.episodes) as Dict[];
  for (const ep of eps) {
    const epNum = Number(ep.ep) || 1;
    const target = Number(ep.targetSeconds) || 30;
    const scenes = nonEmptyArr(ep.scenes) as Dict[];
    const allCuts: PlannedCut[] = [];
    scenes.forEach((sc, sIdx) => {
      const sceneIndex = sIdx + 1;
      const flow = nonEmptyArr(sc.flow) as Array<{ line?: string; action?: string; speaker?: string }>;
      let curBeats: PlannedCut['beats'] = [];
      let curBeatIdx: number[] = [];
      let curChar: string[] = [];
      let curProps: string[] = [];
      let dlgSum = 0;
      let sumSec = 0;

      const flush = () => {
        if (!curBeats.length) return;
        const sec = fitCutSeconds(dlgSum, curBeats.filter((b) => b.action).length);
        allCuts.push({
          startBeat: curBeatIdx[0],
          endBeat: curBeatIdx[curBeatIdx.length - 1],
          seconds: sec,
          dlgSec: dlgSum,
          size: '',
          camera: '',
          sceneIndex,
          characters: curChar.slice(0, 3),
          props: curProps.slice(0, 2),
          beats: curBeats,
        });
        curBeats = []; curBeatIdx = []; curChar = []; curProps = []; dlgSum = 0; sumSec = 0;
      };

      const offset = curBeatGlobalOffset(sIdx, scenes);
      flow.forEach((b, localIdx) => {
        const bSec = beatSec(b);
        const isLine = typeof b.line === 'string';
        const nextDlg = dlgSum + (isLine ? dialogueSec(b.line as string) : 0);
        const nextLen = curBeats.length + 1;
        if (curBeats.length > 0 && (nextDlg > 4.7 || nextLen > 4 || sumSec + bSec > 10)) flush();
        curBeats.push(b);
        curBeatIdx.push(offset + localIdx + 1);
        dlgSum += isLine ? dialogueSec(b.line as string) : 0;
        sumSec += bSec;
        const textAll = `${b.action || ''}${b.line || ''}`;
        const foundChars: string[] = [];
        if (isLine && b.speaker) foundChars.push(String(b.speaker));
        for (const oc of outlineChars) {
          const on = asStr(oc.name);
          if (on && textAll.includes(on)) foundChars.push(asStr(oc.id));
        }
        for (const cid of foundChars) {
          if (!curChar.includes(cid) && curChar.length < 3 && (sc.characters as unknown[])?.includes?.(cid)) curChar.push(cid);
        }
        // If action names nobody, include previous active speaker so character stays framed.
        if (!foundChars.length) {
          const prevCid = lastCharOfFlow(flow, localIdx);
          if (prevCid && !curChar.includes(prevCid) && curChar.length < 3 && (sc.characters as unknown[])?.includes?.(prevCid)) curChar.push(prevCid);
        }
        for (const pk of propKeywords) {
          if (pk.words.some((w) => textAll.includes(w)) && !curProps.includes(pk.id) && (sc.props as unknown[])?.includes?.(pk.id)) curProps.push(pk.id);
        }
      });
      flush();
    });

    // Assign sizes and cameras (deterministic variety, last cut extreme-wide).
    const sizesCycle = ['medium', 'close', 'wide', 'close', 'medium', 'extreme-close'];
    const camsCycle = ['Push In', 'Static Shot', 'Pull Out', 'Truck Left', 'Arc Shot', 'Push In'];
    allCuts.forEach((c, i) => {
      c.size = i === allCuts.length - 1 ? 'extreme-wide' : (c.dlgSec > 0 ? ['close', 'medium', 'close', 'extreme-close'][i % 4] : sizesCycle[i % sizesCycle.length]);
      c.camera = camsCycle[i % camsCycle.length];
    });

    // Adjust cut durations (and split long multi-beat cuts if needed) BEFORE packing buckets.
    const sumCuts = () => allCuts.reduce((a, c) => a + c.seconds, 0);
    const lo = Math.ceil(target * 0.85) + 1; // comfortably above official lower bound (e.g. 27 for 30)
    const hi = Math.floor(target * 1.15) - 1;
    let guard = 0;
    while (sumCuts() < lo && guard++ < 30) {
      const cand = allCuts.find((c) => c.seconds < 5);
      if (cand) {
        cand.seconds += 1;
      } else {
        // All cuts are 5s: split the longest multi-beat cut in half to gain real screen time.
        const multi = [...allCuts].sort((a, b) => b.beats.length - a.beats.length)[0];
        if (!multi || multi.beats.length < 2) break;
        const mid = Math.ceil(multi.beats.length / 2);
        const origBeats = multi.beats;
        const halfCut = (arr: PlannedCut['beats'], b0: number, b1: number): PlannedCut => ({
          startBeat: b0, endBeat: b1,
          seconds: fitCutSeconds(arr.filter((b) => b.line).reduce((s, b) => s + dialogueSec(b.line as string), 0), arr.filter((b) => b.action).length),
          dlgSec: arr.filter((b) => b.line).reduce((s, b) => s + dialogueSec(b.line as string), 0),
          size: multi.size, camera: multi.camera, sceneIndex: multi.sceneIndex,
          characters: [...new Set(multi.characters)], props: [...new Set(multi.props)],
          beats: arr,
        });
        const idx = allCuts.indexOf(multi);
        const a1 = halfCut(origBeats.slice(0, mid), multi.startBeat, multi.startBeat + mid - 1);
        const a2 = halfCut(origBeats.slice(mid), multi.startBeat + mid, multi.endBeat);
        allCuts.splice(idx, 1, a1, a2);
      }
    }
    guard = 0;
    while (sumCuts() > hi && guard++ < 40) {
      const cand = allCuts.find((c) => c.seconds > Math.max(2, Math.ceil(c.dlgSec)));
      if (!cand) break;
      cand.seconds -= 1;
    }
    allCuts.forEach((c, i) => {
      c.size = i === allCuts.length - 1 ? 'extreme-wide' : (c.dlgSec > 0 ? ['close', 'medium', 'close', 'extreme-close'][i % 4] : sizesCycle[i % sizesCycle.length]);
      c.camera = camsCycle[i % camsCycle.length];
    });

    // Pack adjusted cuts of same sceneIndex into <=14s buckets.
    const buckets: Array<{ sceneIndex: number; cuts: PlannedCut[]; dur: number }> = [];
    for (const c of allCuts) {
      const last = buckets[buckets.length - 1];
      if (last && last.sceneIndex === c.sceneIndex && last.dur + c.seconds <= 14) {
        last.cuts.push(c);
        last.dur += c.seconds;
      } else {
        buckets.push({ sceneIndex: c.sceneIndex, cuts: [c], dur: c.seconds });
      }
    }

    buckets.forEach((b, i) => {
      segments.push({
        segmentId: `E${String(epNum).padStart(2, '0')}-${String(i + 1).padStart(2, '0')}`,
        ep: epNum,
        sceneIndex: b.sceneIndex,
        cuts: b.cuts,
      });
    });
  }
  return segments;
}

function lastCharOfFlow(flow: Array<{ line?: string; speaker?: string }>, idx: number): string {
  for (let i = idx - 1; i >= Math.max(0, idx - 3); i--) {
    if (flow[i]?.speaker) return String(flow[i].speaker);
  }
  for (let i = idx + 1; i < Math.min(flow.length, idx + 3); i++) {
    if (flow[i]?.speaker) return String(flow[i].speaker);
  }
  return String(flow.find((f) => f.speaker)?.speaker || '');
}

function curBeatGlobalOffset(sceneIdx: number, scenes: Dict[]): number {
  let sum = 0;
  for (let i = 0; i < sceneIdx; i++) sum += nonEmptyArr(scenes[i]?.flow).length;
  return sum;
}

function fmtH3Time(ms: number): string {
  const totalSec = Math.floor(ms / 1000);
  const remMs = ms % 1000;
  const mm = String(Math.floor(totalSec / 60)).padStart(2, '0');
  const ss = String(totalSec % 60).padStart(2, '0');
  return `${mm}:${ss}.${String(remMs).padStart(3, '0')}`;
}

export interface VisualFragment {
  size?: string;
  frameZh?: string;
  shotZh?: string;
  actionEn?: string;
  eyeline?: string;
}

function sanitizeShotZh(raw: string, labelZh: string, sceneName: string, banned: string[]): string {
  let s = asStr(raw, '');
  for (const n of banned) {
    if (n && s.includes(n)) s = s.split(n).join(labelZh);
  }
  s = s
    .replace(/【镜头/g, ' ')
    .replace(/镜头\s*\d+/g, ' ')
    .replace(/\d+(?:\.\d+)?\s*(?:[–\-~至到]\s*\d+(?:\.\d+)?\s*)?秒|\d{1,2}:\d{2}/g, '')
    .replace(/@?\s*\[?图片|<Picture|\[Shot|<\/?d>/gi, ' ')
    .replace(/[{}<>（）]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!/[一-龥]/.test(s) || s.length < 10) {
    s = `${labelZh}${ZH["sb18"]}${sceneName}${ZH["sb19"]}`;
  }
  return s;
}

/** Assemble full storyboard JSON from script + planned cuts + per-cut visual fragments. */
export function buildStoryboardFromCuts(
  script: Dict,
  outline: Dict,
  cast: Dict,
  art: Dict,
  plannedSegments: PlannedSegment[],
  visuals: Map<string, VisualFragment>,
  extras: { summaryEnBySegment?: Record<string, string> } = {},
): Dict {
  const outlineChars = nonEmptyArr(outline.characters) as Dict[];
  const outlineProps = nonEmptyArr(outline.props) as Dict[];
  const castChars = nonEmptyArr(cast.characters) as Dict[];
  const artScenes = nonEmptyArr(art.scenes) as Dict[];
  const artProps = nonEmptyArr(art.props) as Dict[];
  const banned: string[] = [];
  for (const cc of castChars) {
    banned.push(asStr(cc.name));
    for (const a of nonEmptyArr(cc.aliases)) banned.push(asStr(a));
  }
  const bannedClean = banned.filter(Boolean);
  const labelById = new Map<string, string>();
  castChars.forEach((c, i) => labelById.set(asStr(c.id), asStr(c.labelZh, '') || characterLabel(asStr(c.name), asStr(c.persona && (c.persona as Dict).appearance), i)));

  const charMeta = new Map(outlineChars.map((c, i) => {
    const id = asStr(c.id);
    const cc = castChars.find((x) => asStr(x.id) === id) || {};
    const en = clipEnglishWords(englishOnly(cc.image && (cc.image as Dict).prompt, [], 'a character in distinctive dark costume with strong silhouette'), 150);
    const voice = clipEnglishWords(englishOnly(cc.voice && (cc.voice as Dict).prompt, [], 'low clear restrained voice'), 90);
    return [id, {
      id,
      name: asStr(c.name),
      label: labelById.get(id) || `${ZH["sb16"]}${i + 1}${ZH["sb17"]}`,
      num: i + 1,
      descEn: en,
      voiceEn: voice,
    }];
  }));

  const propMeta = new Map(outlineProps.map((p) => {
    const id = asStr(p.id);
    const ap = artProps.find((x) => asStr(x.id) === id) || {};
    const scale = asStr(ap.scale, ZH["sb15"]);
    const scaleEn = PROP_SCALES[scale] || 'handheld scale';
    const promptEn = clipEnglishWords(englishOnly(ap.image && (ap.image as Dict).prompt, bannedClean, `compact metallic object at ${scaleEn}`).replace(/isolated on a pure white background/gi, ''), 130);
    return [id, { id, name: asStr(p.name), descEn: `${promptEn} at ${scaleEn}` }];
  }));

  const segments: Dict[] = [];
  for (const pseg of plannedSegments) {
    const epObj = (nonEmptyArr(script.episodes) as Dict[]).find((e) => Number(e.ep) === pseg.ep) || (nonEmptyArr(script.episodes) as Dict[])[0] || {};
    const sc = (nonEmptyArr(epObj.scenes) as Dict[])[pseg.sceneIndex - 1] || {};
    const scArt = artScenes.find((a) => asStr(a.id) === asStr(sc.sceneId)) || artScenes[0] || {};
    const sceneName = asStr(scArt.name, ZH["sb14"]);
    const lightState = asStr(sc.lighting, ZH["sb13"]);
    const scPromptEn = clipEnglishWords(englishOnly(scArt.image && (scArt.image as Dict).prompt, bannedClean, 'rain-soaked rooftop at night with neon reflections').replace(/,?\s*empty scene with no people/gi, ''), 135);

    const cutCharIds: string[] = [];
    const cutPropIds: string[] = [];
    for (const c of pseg.cuts) {
      for (const cid of c.characters) if (!cutCharIds.includes(cid)) cutCharIds.push(cid);
      for (const pid of c.props) if (!cutPropIds.includes(pid)) cutPropIds.push(pid);
    }
    // Scene always Subject 1; cap total subjects <= 8.
    const subjects: Array<{ k: number; kind: string; id: string; descEn: string }> = [
      { k: 1, kind: 'scene', id: asStr(sc.sceneId, 'S01'), descEn: scPromptEn },
    ];
    for (const cid of cutCharIds) {
      const cm = charMeta.get(cid);
      if (cm && subjects.length < 8) subjects.push({ k: subjects.length + 1, kind: 'char', id: cid, descEn: cm.descEn });
    }
    for (const pid of cutPropIds) {
      const pm = propMeta.get(pid);
      if (pm && subjects.length < 8) subjects.push({ k: subjects.length + 1, kind: 'prop', id: pid, descEn: pm.descEn });
    }
    const localKForChar = new Map<string, number>();
    const localKForProp = new Map<string, number>();
    for (const s of subjects) {
      if (s.kind === 'char') localKForChar.set(s.id, s.k);
      if (s.kind === 'prop') localKForProp.set(s.id, s.k);
    }

    const subjDefs = subjects.map((s) => `<Subject ${s.k}> is ${s.descEn} in <Picture ${s.k}>.`).join('\n');
    const segTagList = subjects.slice(1).map((s) => `<Subject ${s.k}>`).join(', ');
    const defaultSummary = `On <Subject 1>, ${segTagList || '<Subject 1>'} face off over a guarded secret, trading quiet threats before a sudden reveal turns into an open crisis.`;
    const summaryBody = englishOnly(extras.summaryEnBySegment?.[pseg.segmentId], bannedClean, defaultSummary);
    const summaryWithRef = summaryBody.startsWith('[reference generation]') ? summaryBody : `[reference generation] ${summaryBody.includes('<Subject') ? summaryBody : defaultSummary}`;

    const cutShotIdsForSubj = new Map<number, number[]>();
    pseg.cuts.forEach((c, ci) => {
      for (const s of subjects) {
        const used = s.kind === 'scene'
          || (s.kind === 'char' && c.characters.includes(s.id))
          || (s.kind === 'prop' && c.props.includes(s.id));
        if (used) {
          const arr = cutShotIdsForSubj.get(s.k) || [];
          arr.push(ci + 1);
          cutShotIdsForSubj.set(s.k, arr);
        }
      }
    });
    const retentionLines = subjects.map((s) => {
      const shots = cutShotIdsForSubj.get(s.k) || [1];
      const shotList = shots.map((n) => `[Shot ${n}]`).join(', ');
      return `<Subject ${s.k}> (appears in ${shotList}): fully_preserved - the distinctive design, material finish, proportions, and signature color accents of <Subject ${s.k}> are preserved.`;
    }).join('\n');

    const cutsOut: Dict[] = [];
    const cutParagraphs: string[] = [];
    let segMs = 0;
    pseg.cuts.forEach((c, ci) => {
      const vf = visuals.get(`${pseg.segmentId}#${ci}`) || {};
      const size = SHOT_SIZES[asStr(vf.size)] ? asStr(vf.size) : (SHOT_SIZES[c.size] ? c.size : 'medium');
      const sizeInfo = SHOT_SIZES[size] || SHOT_SIZES.medium;
      const labelZh = (c.characters[0] && labelById.get(c.characters[0])) || ZH["sb12"];
      const frameZhExtra = cleanZh(vf.frameZh, 80, '');
      const charNames = c.characters.map((cid) => charMeta.get(cid)?.name).filter(Boolean) as string[];
      const propNames = c.props.map((pid) => propMeta.get(pid)?.name).filter(Boolean) as string[];
      const missingNames = charNames.filter((n) => !frameZhExtra.includes(n));
      const missingProps = propNames.filter((n) => !frameZhExtra.includes(n));
      const nameSuffix = `${missingNames.length ? `${ZH["sb47"]}${missingNames.join('、')}` : ''}${missingProps.length ? `${missingNames.length ? ZH["sb49"] : ZH["sb48"]}${missingProps.join('、')}` : ''}`;
      const frame = `${sizeInfo.zh}，${lightState}${ZH["sb11"]}${sceneName}，${frameZhExtra || `${labelZh}${ZH["sb45"]}`}，${nameSuffix || `${charNames.join('、') || labelZh}${ZH["sb46"]}`}`;
      const shot = sanitizeShotZh(asStr(vf.shotZh), labelZh, sceneName, bannedClean);
      cutsOut.push({
        beats: [c.startBeat, c.endBeat],
        seconds: c.seconds,
        size,
        camera: c.camera,
        characters: c.characters,
        props: c.props,
        shot,
        lens: LENS_BY_SIZE[size] || LENS_BY_SIZE.medium,
        cameraPosition: `${labelZh}${ZH["sb10"]}`,
        composition: ZH["sb9"],
        eyeline: cleanZh(vf.eyeline, 24, ZH["sb8"]),
        focus: `${ZH["sb6"]}${labelZh}${ZH["sb7"]}`,
        stability: c.camera.startsWith('Shake') ? 'slight-shake' : 'stable',
        frame,
      });

      const startPrefix = ci === 0 ? '[Shot 1]' : `[Shot ${ci + 1}] At ${fmtH3Time(segMs)},`;
      segMs += c.seconds * 1000;
      const charTagsInCut = c.characters.map((cid) => localKForChar.get(cid)).filter((k): k is number => typeof k === 'number').map((k) => `<Subject ${k}>`);
      const propTagsInCut = c.props.map((pid) => localKForProp.get(pid)).filter((k): k is number => typeof k === 'number').map((k) => `<Subject ${k}>`);
      const tagPhrase = `With ${charTagsInCut.join(' and ') || '<Subject 1>'}${propTagsInCut.length ? ' and ' + propTagsInCut.join(' and ') : ''} clearly framed inside <Subject 1>`;
      const actionEn = englishOnly(vf.actionEn, bannedClean, 'the figure shifts weight forward, tension building in the shoulders and hands as light glints off wet surfaces');
      const dlgClauses: string[] = [];
      for (const b of c.beats) {
        if (typeof b.line === 'string' && b.speaker) {
          const cm = charMeta.get(String(b.speaker));
          const lk = localKForChar.get(String(b.speaker)) || 2;
          dlgClauses.push(`<Subject ${lk}> (S${cm?.num || 1}) speaks in ${cm?.voiceEn || 'low restrained voice'}, <d>[Chinese] ${b.line}</d> The speaker's gaze stays locked forward as the line lands.`);
        }
      }
      cutParagraphs.push(`${startPrefix} ${sizeInfo.phrase.charAt(0).toUpperCase() + sizeInfo.phrase.slice(1)}, the camera executes a ${c.camera.toLowerCase()} movement. ${tagPhrase}, ${actionEn} ${dlgClauses.join(' ')}`.trim());
    });
    const segCharLabels = cutCharIds.map((cid) => labelById.get(cid) || charMeta.get(cid)?.name || ZH["sb5"]);
    const h3Prompt = [
      `subject_definitions:
${subjDefs}`,
      `summary:
${summaryWithRef}`,
      `retention_analysis:
${retentionLines}`,
      `detailed_description:
${cutParagraphs.join('\n')}`,
      'overall_soundscape:\nAmbient environmental room tone and weather sounds, footsteps and fabric movement, metallic clicks, subtle breathing, and low mechanical hum matching the action.',
      'non_diegetic_music:\nLow ominous synth pulse building slowly into tense strings, rising with the reveal and cutting to a tight unresolved chord at the end.',
    ].join('\n\n');

    const epNum = Number((script.episodes as Array<Dict>)[0].ep) || 1;
    const segEpKey = pseg.ep || epNum;
    segments.push({
      id: pseg.segmentId,
      ep: segEpKey,
      sceneIndex: pseg.sceneIndex,
      cuts: cutsOut,
      blocking: `${segCharLabels.join(ZH["sb44"]) || ZH["sb43"]}${ZH["sb3"]}${sceneName}${ZH["sb4"]}`,
      soundscape: ZH["sb2"],
      music: ZH["sb1"],
      h3Prompt,
    });
  }

  // Group segments into episodes (only ep 1 in this pipeline, preserve ep tag).
  const byEp = new Map<number, Dict[]>();
  for (const seg of segments) {
    const e = Number(seg.ep) || 1;
    const arr = byEp.get(e) || [];
    arr.push(seg);
    byEp.set(e, arr);
  }
  const episodes = [...byEp.entries()].sort((a, b) => a[0] - b[0]).map(([ep, segs]) => ({
    ep,
    segments: segs.map(({ ep: _ep, ...rest }) => rest),
  }));
  return {
    source: asStr(outline.source, ZH["sb0"]),
    aspectRatio: '16:9',
    promptLang: 'en',
    episodes,
  };
}
