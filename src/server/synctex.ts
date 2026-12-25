import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import zlib from "node:zlib";
import { buildTexSearchPath, whichInPath } from "./tex_engine.js";

const execFileAsync = promisify(execFile);

export interface SynctexLineBox {
  page: number;
  h: number;
  v: number;
  w: number;
  H: number;
  D: number;
}

export interface SynctexPageLayoutLine {
  topBp: number;
  bottomBp: number;
  h: number;
  w: number;
}

export interface SynctexPageLayout {
  page: number;
  columns: 1 | 2;
  pageTextLeft: number;
  pageTextRight: number;
  lines: SynctexPageLayoutLine[];
}

export interface ParsedSynctexLayout {
  mtimeMs: number;
  boxesByFileLine: Map<string, Map<number, SynctexLineBox[]>>;
  pageLayouts: Map<number, SynctexPageLayout>;
}

const layoutCache = new Map<string, ParsedSynctexLayout>();

export function resolveSynctexPath(pdfPath: string): string | null {
  const absPdf = path.resolve(pdfPath);
  const dir = path.dirname(absPdf);
  const stem = path.basename(absPdf, path.extname(absPdf));
  const gzPath = path.join(dir, `${stem}.synctex.gz`);
  if (fs.existsSync(gzPath)) return gzPath;
  const plainPath = path.join(dir, `${stem}.synctex`);
  if (fs.existsSync(plainPath)) return plainPath;
  return null;
}

function normalizeSyncPath(rawPath: string, baseDir: string): string {
  const clean = rawPath.trim();
  const abs = path.isAbsolute(clean) ? path.resolve(clean) : path.resolve(baseDir, clean);
  return abs.normalize("NFC");
}

function safeRealpath(p: string): string {
  try {
    return fs.realpathSync(p).normalize("NFC");
  } catch {
    return p;
  }
}

interface RawOpenBox {
  h: number;
  v: number;
  w: number;
  H: number;
  D: number;
}

const OPEN_HBOX_RE = /^\((\d+),(\d+):(-?\d+),(-?\d+):(-?\d+),(-?\d+),(-?\d+)/;
const LEAF_NODE_RE = /^[gkx$hv](\d+),(\d+):(-?\d+),(-?\d+)/;

export function parseSynctexLayout(
  pdfPath: string,
  filterFiles?: Set<string>
): ParsedSynctexLayout | null {
  const synctexPath = resolveSynctexPath(pdfPath);
  if (!synctexPath) return null;

  let stat: fs.Stats;
  try {
    stat = fs.statSync(synctexPath);
  } catch {
    return null;
  }

  const pdfDir = path.dirname(path.resolve(pdfPath));
  let cached = layoutCache.get(synctexPath);
  if (!cached || cached.mtimeMs !== stat.mtimeMs) {
    try {
      const buf = fs.readFileSync(synctexPath);
      const raw = synctexPath.endsWith(".gz")
        ? zlib.gunzipSync(buf).toString("utf8")
        : buf.toString("utf8");

      let mag = 1000;
      let unit = 1;
      let xOff = 0;
      let yOff = 0;
      let factor = 1 / 65536;
      let page = 0;

      const tagToFile = new Map<string, string>();
      const hboxStack: Array<RawOpenBox | null> = [];
      const contentBoxesByFileLine = new Map<string, Map<number, SynctexLineBox[]>>();
      const contentSeenByFileLine = new Map<string, Set<string>>();
      const fallbackBoxesByFileLine = new Map<string, Map<number, SynctexLineBox[]>>();
      const fallbackSeenByFileLine = new Map<string, Set<string>>();
      const pageLinesMap = new Map<number, SynctexPageLayoutLine[]>();
      const pageLinesSeen = new Map<number, Set<string>>();

      const lines = raw.split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        const l = lines[i];
        if (!l) continue;
        const c = l[0];

        if (c === "I" && l.startsWith("Input:")) {
          const idx2 = l.indexOf(":", 6);
          if (idx2 > 6) {
            tagToFile.set(l.slice(6, idx2), normalizeSyncPath(l.slice(idx2 + 1), pdfDir));
          }
          continue;
        }
        if (c === "M" && l.startsWith("Magnification:")) {
          mag = parseFloat(l.slice(14)) || 1000;
          continue;
        }
        if (c === "U" && l.startsWith("Unit:")) {
          unit = parseFloat(l.slice(5)) || 1;
          continue;
        }
        if (c === "X" && l.startsWith("X Offset:")) {
          xOff = parseFloat(l.slice(9)) || 0;
          continue;
        }
        if (c === "Y" && l.startsWith("Y Offset:")) {
          yOff = parseFloat(l.slice(9)) || 0;
          continue;
        }
        if (c === "C" && l.startsWith("Content:")) {
          factor = ((unit * mag) / (1000 * 65536)) * (72 / 72.27);
          continue;
        }
        if (c === "{") {
          page = parseInt(l.slice(1), 10) || 0;
          hboxStack.length = 0;
          continue;
        }
        if (c === "}") {
          page = 0;
          hboxStack.length = 0;
          continue;
        }
        if (page <= 0) continue;

        if (c === "(") {
          const m = OPEN_HBOX_RE.exec(l);
          if (m) {
            const box: RawOpenBox = {
              h: (parseFloat(m[3]) + xOff) * factor,
              v: (parseFloat(m[4]) + yOff) * factor,
              w: parseFloat(m[5]) * factor,
              H: parseFloat(m[6]) * factor,
              D: parseFloat(m[7]) * factor,
            };
            hboxStack.push(box);

            if (box.w > 8 && box.H > 2.0 && box.H < 64 && box.v > 10 && box.v < 2400) {
              const topBp = box.v - box.H;
              const bottomBp = box.v + box.D;
              const pKey = `${Math.round(topBp * 2)}:${Math.round(bottomBp * 2)}:${Math.round(box.h)}`;
              let pSeen = pageLinesSeen.get(page);
              if (!pSeen) {
                pSeen = new Set();
                pageLinesSeen.set(page, pSeen);
              }
              if (!pSeen.has(pKey)) {
                pSeen.add(pKey);
                let arr = pageLinesMap.get(page);
                if (!arr) {
                  arr = [];
                  pageLinesMap.set(page, arr);
                }
                arr.push({ topBp, bottomBp, h: box.h, w: box.w });
              }
            }
          } else {
            hboxStack.push(null);
          }
          continue;
        }
        if (c === ")") {
          hboxStack.pop();
          continue;
        }
        if (c === "g" || c === "k" || c === "x" || c === "$" || c === "h" || c === "v") {
          const m = LEAF_NODE_RE.exec(l);
          if (!m) continue;
          const file = tagToFile.get(m[1]);
          if (!file) continue;
          const lineNum = parseInt(m[2], 10);
          if (lineNum <= 0) continue;

          const isContent = c === "x" || c === "$" || c === "h" || c === "v";

          let enclosing: RawOpenBox | null = null;
          for (let j = hboxStack.length - 1; j >= 0; j--) {
            const b = hboxStack[j];
            if (b && b.w > 8 && b.H > 2.0 && b.H < 64 && b.v > 10 && b.v < 2400) {
              enclosing = b;
              break;
            }
          }

          const outBox: SynctexLineBox = enclosing
            ? {
                page,
                h: enclosing.h,
                v: enclosing.v,
                w: enclosing.w,
                H: enclosing.H,
                D: enclosing.D,
              }
            : {
                page,
                h: (parseFloat(m[3]) + xOff) * factor,
                v: (parseFloat(m[4]) + yOff) * factor,
                w: 60,
                H: 8,
                D: 2,
              };

          if (outBox.v <= 10 || outBox.v >= 2400) continue;

          const targetMap = isContent ? contentBoxesByFileLine : fallbackBoxesByFileLine;
          const targetSeen = isContent ? contentSeenByFileLine : fallbackSeenByFileLine;
          const dedupeKey = `${lineNum}:${page}:${Math.round(outBox.v * 2)}:${Math.round(outBox.h * 2)}`;
          let fSeen = targetSeen.get(file);
          if (!fSeen) {
            fSeen = new Set();
            targetSeen.set(file, fSeen);
          }
          if (fSeen.has(dedupeKey)) continue;
          fSeen.add(dedupeKey);

          let lineMap = targetMap.get(file);
          if (!lineMap) {
            lineMap = new Map();
            targetMap.set(file, lineMap);
          }
          let arr = lineMap.get(lineNum);
          if (!arr) {
            arr = [];
            lineMap.set(lineNum, arr);
          }
          arr.push(outBox);
        }
      }

      // Finalize: prefer content nodes (x, $, h, v) over glue/kern (g, k) per (file, line)
      const boxesByFileLine = new Map<string, Map<number, SynctexLineBox[]>>();
      const allFiles = new Set<string>([
        ...contentBoxesByFileLine.keys(),
        ...fallbackBoxesByFileLine.keys(),
      ]);
      for (const file of allFiles) {
        const cMap = contentBoxesByFileLine.get(file);
        const fMap = fallbackBoxesByFileLine.get(file);
        const merged = new Map<number, SynctexLineBox[]>();
        const allLines = new Set<number>([
          ...(cMap ? cMap.keys() : []),
          ...(fMap ? fMap.keys() : []),
        ]);
        for (const ln of allLines) {
          const cArr = cMap?.get(ln);
          if (cArr && cArr.length > 0) {
            merged.set(ln, cArr);
          } else {
            const fArr = fMap?.get(ln);
            if (fArr && fArr.length > 0) merged.set(ln, fArr);
          }
        }
        boxesByFileLine.set(file, merged);
      }

      const pageLayouts = new Map<number, SynctexPageLayout>();
      for (const [p, rawLines] of pageLinesMap.entries()) {
        // Merge boxes sharing nearly identical baseline, keeping widest spanning line box
        rawLines.sort((a, b) => a.bottomBp - b.bottomBp || a.topBp - b.topBp || b.w - a.w);
        const mergedLines: SynctexPageLayoutLine[] = [];
        for (const ln of rawLines) {
          let merged = false;
          for (let mIdx = mergedLines.length - 1; mIdx >= 0; mIdx--) {
            const prev = mergedLines[mIdx];
            if (ln.bottomBp - prev.bottomBp >= 2) break;
            if (
              Math.abs(ln.bottomBp - prev.bottomBp) < 2 &&
              Math.abs(ln.topBp - prev.topBp) < 3
            ) {
              // Keep separate if clearly in distinct horizontal columns
              const prevRight = prev.h + prev.w;
              const curRight = ln.h + ln.w;
              const horizGap = Math.max(prev.h - curRight, ln.h - prevRight);
              if (horizGap <= 10) {
                if (ln.w > prev.w) {
                  prev.h = ln.h;
                  prev.w = ln.w;
                  prev.topBp = Math.min(prev.topBp, ln.topBp);
                  prev.bottomBp = Math.max(prev.bottomBp, ln.bottomBp);
                }
                merged = true;
                break;
              }
            }
          }
          if (!merged) {
            mergedLines.push({ ...ln });
          }
        }
        mergedLines.sort((a, b) => a.topBp - b.topBp);

        let minLeft = Infinity;
        let maxRight = 0;
        for (const ln of mergedLines) {
          if (ln.h >= 0 && ln.h < minLeft) minLeft = ln.h;
          if (ln.h + ln.w > maxRight) maxRight = ln.h + ln.w;
        }
        const estWidth = maxRight > 100 ? maxRight + Math.max(0, minLeft) : 612;
        const midX = estWidth / 2;
        const fullWidthCount = mergedLines.filter((ln) => ln.w > estWidth * 0.58).length;
        const leftCols = mergedLines.filter(
          (ln) => ln.w >= estWidth * 0.26 && ln.w <= estWidth * 0.49 && ln.h + ln.w <= midX + 12
        );
        const rightCols = mergedLines.filter(
          (ln) => ln.w >= estWidth * 0.26 && ln.w <= estWidth * 0.49 && ln.h >= midX - 12
        );
        let overlapPairs = 0;
        for (const l of leftCols) {
          for (const r of rightCols) {
            if (l.h + l.w < r.h - 4 && Math.min(l.bottomBp, r.bottomBp) - Math.max(l.topBp, r.topBp) > 2) {
              overlapPairs++;
              break;
            }
          }
        }
        const columns: 1 | 2 =
          overlapPairs >= 4 && fullWidthCount < mergedLines.length * 0.45 ? 2 : 1;
        pageLayouts.set(p, {
          page: p,
          columns,
          pageTextLeft: Number.isFinite(minLeft) ? minLeft : 36,
          pageTextRight: maxRight > 0 ? maxRight : estWidth - 36,
          lines: mergedLines,
        });
      }

      cached = {
        mtimeMs: stat.mtimeMs,
        boxesByFileLine,
        pageLayouts,
      };
      layoutCache.set(synctexPath, cached);
    } catch {
      return null;
    }
  }

  if (!filterFiles || filterFiles.size === 0) return cached;
  const realIndex = new Map<string, string>();
  for (const k of cached.boxesByFileLine.keys()) {
    realIndex.set(safeRealpath(k), k);
  }
  const filtered = new Map<string, Map<number, SynctexLineBox[]>>();
  for (const f of filterFiles) {
    const resolved = normalizeSyncPath(f, pdfDir);
    const directHit = cached.boxesByFileLine.get(resolved);
    if (directHit) {
      filtered.set(resolved, directHit);
      continue;
    }
    const aliasKey = realIndex.get(safeRealpath(resolved));
    if (aliasKey) {
      const hit = cached.boxesByFileLine.get(aliasKey);
      if (hit) filtered.set(resolved, hit);
    }
  }
  return {
    mtimeMs: cached.mtimeMs,
    boxesByFileLine: filtered,
    pageLayouts: cached.pageLayouts,
  };
}

export interface ReverseSyncResult {
  ok: boolean;
  file?: string;
  line?: number;
  column?: number;
  error?: string;
}

export interface ForwardSyncBox {
  page: number;
  x: number;
  y: number;
  h: number;
  v: number;
  w: number;
  height: number;
}

export interface ForwardSyncResult {
  ok: boolean;
  page?: number;
  boxes?: ForwardSyncBox[];
  error?: string;
}

function fallbackReverseLookup(
  absPdf: string,
  page: number,
  x: number,
  y: number
): ReverseSyncResult | null {
  const parsed = parseSynctexLayout(absPdf);
  if (!parsed) return null;
  const targetPage = Math.max(1, Math.round(page));

  let bestContaining: { file: string; line: number; area: number } | null = null;
  let bestNear: { file: string; line: number; dist: number } | null = null;

  for (const [file, lineMap] of parsed.boxesByFileLine.entries()) {
    for (const [line, boxes] of lineMap.entries()) {
      for (const b of boxes) {
        if (b.page !== targetPage) continue;
        const left = b.h;
        const right = b.h + b.w;
        const top = b.v - b.H;
        const bottom = b.v + b.D;
        if (x >= left - 2 && x <= right + 2 && y >= top - 2 && y <= bottom + 2) {
          const area = Math.max(1, b.w * (bottom - top));
          if (!bestContaining || area < bestContaining.area) {
            bestContaining = { file, line, area };
          }
        } else {
          const dx = x < left ? left - x : x > right ? x - right : 0;
          const dy = y < top ? top - y : y > bottom ? y - bottom : 0;
          const dist = Math.hypot(dx * 0.5, dy);
          if (dist <= 36 && (!bestNear || dist < bestNear.dist)) {
            bestNear = { file, line, dist };
          }
        }
      }
    }
  }

  const chosen = bestContaining ?? bestNear;
  if (!chosen) return null;
  return { ok: true, file: chosen.file, line: chosen.line };
}

function fallbackForwardLookup(
  absPdf: string,
  absTex: string,
  line: number
): ForwardSyncResult | null {
  const parsed = parseSynctexLayout(absPdf, new Set([absTex]));
  if (!parsed) return null;
  const targetNorm = normalizeSyncPath(absTex, path.dirname(absPdf));
  const lineMap =
    parsed.boxesByFileLine.get(targetNorm) ?? parsed.boxesByFileLine.values().next().value;
  if (!lineMap) return null;

  const targetLine = Math.max(1, Math.round(line));
  let hit: SynctexLineBox[] | undefined = lineMap.get(targetLine);
  if (!hit || hit.length === 0) {
    for (let delta = 1; delta <= 3; delta++) {
      const plus = lineMap.get(targetLine + delta);
      if (plus && plus.length > 0) {
        hit = plus;
        break;
      }
      const minus = lineMap.get(targetLine - delta);
      if (minus && minus.length > 0) {
        hit = minus;
        break;
      }
    }
  }
  if (!hit || hit.length === 0) return null;

  const boxes: ForwardSyncBox[] = hit.slice(0, 12).map((b) => ({
    page: b.page,
    x: b.h,
    y: b.v,
    h: b.h,
    v: b.v,
    w: b.w,
    height: b.H,
  }));
  return { ok: true, page: boxes[0].page, boxes };
}

export async function synctexReverse(
  pdfPath: string,
  page: number,
  x: number,
  y: number
): Promise<ReverseSyncResult> {
  const absPdf = path.resolve(pdfPath);
  if (!fs.existsSync(absPdf)) {
    return { ok: false, error: `PDF not found: ${absPdf}` };
  }
  const searchPath = buildTexSearchPath();
  const synctexBin = whichInPath("synctex", searchPath);
  if (synctexBin) {
    try {
      const { stdout } = await execFileAsync(
        synctexBin,
        ["edit", "-o", `${Math.max(1, Math.round(page))}:${x.toFixed(2)}:${y.toFixed(2)}:${absPdf}`],
        { env: { ...process.env, PATH: searchPath }, timeout: 5000 }
      );

      const inputMatch = /^Input:(.+)$/m.exec(stdout);
      const lineMatch = /^Line:(\d+)$/m.exec(stdout);
      const colMatch = /^Column:(-?\d+)$/m.exec(stdout);

      if (inputMatch && lineMatch) {
        const resolvedFile = normalizeSyncPath(inputMatch[1], path.dirname(absPdf));
        const line = parseInt(lineMatch[1], 10);
        const column = colMatch ? parseInt(colMatch[1], 10) : -1;

        return {
          ok: true,
          file: resolvedFile,
          line: line > 0 ? line : 1,
          column: column >= 0 ? column : undefined,
        };
      }
    } catch {
      // fall through to pure-Node SyncTeX fallback
    }
  }

  const fb = fallbackReverseLookup(absPdf, page, x, y);
  if (fb) return fb;
  return {
    ok: false,
    error: synctexBin ? "No SyncTeX mapping found for this position" : "synctex binary not found",
  };
}

export async function synctexForward(
  pdfPath: string,
  texFile: string,
  line: number,
  column = 1
): Promise<ForwardSyncResult> {
  const absPdf = path.resolve(pdfPath);
  const absTex = path.resolve(texFile);
  if (!fs.existsSync(absPdf)) {
    return { ok: false, error: `PDF not found: ${absPdf}` };
  }
  const searchPath = buildTexSearchPath();
  const synctexBin = whichInPath("synctex", searchPath);
  if (synctexBin) {
    try {
      const { stdout } = await execFileAsync(
        synctexBin,
        ["view", "-i", `${Math.max(1, Math.round(line))}:${Math.max(1, Math.round(column))}:${absTex}`, "-o", absPdf],
        { env: { ...process.env, PATH: searchPath }, timeout: 5000 }
      );

      const boxes: ForwardSyncBox[] = [];
      const blocks = stdout.split(/^Output:/m).slice(1);
      for (const block of blocks) {
        const pageM = /^Page:(\d+)$/m.exec(block);
        const xM = /^x:([-\d.]+)$/m.exec(block);
        const yM = /^y:([-\d.]+)$/m.exec(block);
        const hM = /^h:([-\d.]+)$/m.exec(block);
        const vM = /^v:([-\d.]+)$/m.exec(block);
        const wM = /^W:([-\d.]+)$/m.exec(block);
        const htM = /^H:([-\d.]+)$/m.exec(block);
        if (pageM && hM && vM && wM && htM) {
          boxes.push({
            page: parseInt(pageM[1], 10),
            x: xM ? parseFloat(xM[1]) : parseFloat(hM[1]),
            y: yM ? parseFloat(yM[1]) : parseFloat(vM[1]),
            h: parseFloat(hM[1]),
            v: parseFloat(vM[1]),
            w: parseFloat(wM[1]),
            height: parseFloat(htM[1]),
          });
        }
      }

      if (boxes.length > 0) {
        return {
          ok: true,
          page: boxes[0].page,
          boxes: boxes.slice(0, 12),
        };
      }
    } catch {
      // fall through to pure-Node SyncTeX fallback
    }
  }

  const fb = fallbackForwardLookup(absPdf, absTex, line);
  if (fb) return fb;
  return {
    ok: false,
    error: synctexBin ? "No forward SyncTeX position found" : "synctex binary not found",
  };
}
