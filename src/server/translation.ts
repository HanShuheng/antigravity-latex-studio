import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { parseSynctexLayout, type SynctexLineBox } from "./synctex.js";

export type BlockKind = "title" | "heading" | "paragraph" | "item" | "caption";
export type BlockSyncStatus = "synced" | "stale" | "missing";
export type StaleReason = "edited" | "rewritten";
export type TranslationDisplayMode = "expanded" | "collapsed";
export type TranslationScope = "stale_only" | "page" | "file" | "all";

export interface TexParagraphBlock {
  id: string;
  anchorKey: string;
  file: string;
  relFile: string;
  startLine: number;
  endLine: number;
  kind: BlockKind;
  sourceTex: string;
  hash: string;
  page?: number;
  startPage?: number;
  cutBp?: number;
  startBp?: number;
  bottomBp?: number;
  leftBp?: number;
  rightBp?: number;
}

export interface TranslatedBlockView extends TexParagraphBlock {
  status: BlockSyncStatus;
  staleReason?: StaleReason;
  translation: string | null;
  updatedAt?: number;
}

export interface SerializedPageLayout {
  page: number;
  columns: 1 | 2;
  pageTextLeft: number;
  pageTextRight: number;
}

export interface TranslationSummary {
  total: number;
  synced: number;
  stale: number;
  missing: number;
}

export interface TranslationStateResponse {
  rootFile: string;
  targetLanguage: string;
  enabled: boolean;
  displayMode: TranslationDisplayMode;
  revision: number;
  summary: TranslationSummary;
  blocks: TranslatedBlockView[];
  pageLayouts: SerializedPageLayout[];
}

export interface TranslationTaskItem {
  hash: string;
  loc: string;
  kind: BlockKind;
  status: BlockSyncStatus;
  text: string;
}

interface StoredTranslationEntry {
  text: string;
  updatedAt: number;
  lastUsedAt?: number;
  tokens?: string[];
}

interface StoredFileBlockSnapshot {
  hash: string;
  text: string;
  tokens: string[];
  kind: BlockKind;
  updatedAt: number;
  relPos?: number;
}

interface StoredLangBucket {
  byHash: Record<string, StoredTranslationEntry>;
  lastByAnchor?: Record<string, StoredTranslationEntry>;
  fileSnapshots?: Record<string, StoredFileBlockSnapshot[]>;
}

interface TranslationStore {
  version: 1;
  rootFile: string;
  targetLanguage: string;
  enabled: boolean;
  displayMode: TranslationDisplayMode;
  revision: number;
  byLang: Record<string, StoredLangBucket>;
}

const DEFAULT_LANG = "简体中文";

function storeFilePath(dataDir: string, rootFile: string): string {
  const key = crypto.createHash("sha1").update(path.resolve(rootFile)).digest("hex").slice(0, 20);
  return path.join(dataDir, "translations", `${key}.json`);
}

function statSafe(p: string): fs.Stats | null {
  try {
    return fs.statSync(p);
  } catch {
    return null;
  }
}

export function hasTranslationStore(dataDir: string, rootFile: string): boolean {
  return statSafe(storeFilePath(dataDir, rootFile)) !== null;
}

const revisionCache = new Map<string, { mtimeMs: number; revision: number }>();

export function getTranslationRevisionFast(dataDir: string, rootFile: string): number {
  const p = storeFilePath(dataDir, rootFile);
  const st = statSafe(p);
  if (!st) return 0;
  const cached = revisionCache.get(p);
  if (cached && cached.mtimeMs === st.mtimeMs) {
    return cached.revision;
  }
  try {
    const raw = JSON.parse(fs.readFileSync(p, "utf8")) as Partial<TranslationStore>;
    const rev = typeof raw.revision === "number" ? raw.revision : Math.floor(st.mtimeMs);
    revisionCache.set(p, { mtimeMs: st.mtimeMs, revision: rev });
    return rev;
  } catch {
    return Math.floor(st.mtimeMs);
  }
}

export function loadTranslationStore(dataDir: string, rootFile: string): TranslationStore {
  const absRoot = path.resolve(rootFile);
  const p = storeFilePath(dataDir, absRoot);
  try {
    if (fs.existsSync(p)) {
      const raw = JSON.parse(fs.readFileSync(p, "utf8")) as Partial<TranslationStore>;
      return {
        version: 1,
        rootFile: absRoot,
        targetLanguage:
          typeof raw.targetLanguage === "string" && raw.targetLanguage.trim()
            ? raw.targetLanguage.trim()
            : DEFAULT_LANG,
        enabled: Boolean(raw.enabled),
        displayMode: raw.displayMode === "collapsed" ? "collapsed" : "expanded",
        revision: typeof raw.revision === "number" ? raw.revision : 0,
        byLang: raw.byLang && typeof raw.byLang === "object" ? raw.byLang : {},
      };
    }
  } catch {
    // ignore corrupt translation cache
  }
  return {
    version: 1,
    rootFile: absRoot,
    targetLanguage: DEFAULT_LANG,
    enabled: false,
    displayMode: "expanded",
    revision: 0,
    byLang: {},
  };
}

function saveTranslationStore(dataDir: string, store: TranslationStore): void {
  const p = storeFilePath(dataDir, store.rootFile);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  store.revision = Date.now();
  const tmp = `${p}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(store, null, 2), "utf8");
  fs.renameSync(tmp, p);
  const st = statSafe(p);
  if (st) {
    revisionCache.set(p, { mtimeMs: st.mtimeMs, revision: store.revision });
  }
}

function stripTexComment(line: string): string {
  return line.replace(/(^|[^\\])%.*$/, "$1");
}

function normalizeForHash(tex: string): string {
  return tex
    .replace(/\\label\s*\{[^}]*\}/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function hashTex(tex: string): string {
  const norm = normalizeForHash(tex);
  return crypto.createHash("sha256").update(norm).digest("hex").slice(0, 16);
}

function extractBalancedBrace(text: string, openBraceIdx: number): { content: string; endIdx: number } | null {
  if (openBraceIdx < 0 || text[openBraceIdx] !== "{") return null;
  let depth = 0;
  for (let i = openBraceIdx; i < text.length; i++) {
    const ch = text[i];
    if (ch === "\\") {
      i++;
      continue;
    }
    if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) {
        return { content: text.slice(openBraceIdx + 1, i), endIdx: i };
      }
    }
  }
  return null;
}

function hasEnoughProse(tex: string, kind: BlockKind): boolean {
  const cleaned = tex
    .replace(/\\label\s*\{[^}]*\}/g, " ")
    .replace(/\\ref\s*\{[^}]*\}/g, " ")
    .replace(/\\cref\s*\{[^}]*\}/g, " ")
    .replace(/\\Cref\s*\{[^}]*\}/g, " ")
    .replace(/\\cite[a-z]*\s*(\[[^\]]*\])?\s*\{[^}]*\}/g, " ")
    .replace(/\\[a-zA-Z]+\*?/g, " ")
    .replace(/[{}[\]$_^~&\\]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const minLen = kind === "heading" || kind === "title" ? 3 : 12;
  const alphaCount = (cleaned.match(/[\p{L}\p{N}]/gu) ?? []).length;
  return alphaCount >= minLen;
}

const SKIP_ENVS = new Set([
  "tikzpicture",
  "pgfpicture",
  "tabular",
  "tabularx",
  "array",
  "algorithm",
  "algorithmic",
  "lstlisting",
  "verbatim",
  "equation",
  "equation*",
  "align",
  "align*",
  "gather",
  "gather*",
  "multline",
  "multline*",
  "thebibliography",
  "filecontents",
  "comment",
  "MSCcodes",
  "AMS",
]);

const FLOAT_ENVS = new Set(["figure", "figure*", "table", "table*", "algorithm", "algorithm*"]);

const PROSE_BOUNDARY_ENVS = new Set([
  "abstract",
  "keywords",
  "acknowledgments",
  "acknowledgements",
  "theorem",
  "lemma",
  "proposition",
  "corollary",
  "definition",
  "remark",
  "example",
  "proof",
  "itemize",
  "enumerate",
  "description",
  "quote",
  "quotation",
]);

const DIRECTIVE_ONLY_RE =
  /^\\(label|setcounter|addtocounter|FloatBarrier|Needspace|newpage|clearpage|cleardoublepage|pagebreak|vspace|hspace|smallskip|medskip|bigskip|centering|raggedright|raggedleft|maketitle|headers|author|subtitle|bibliographystyle|bibliography|addbibresource|includegraphics|subfile|input|include|hfill|noindent|refstepcounter|theoremstyle|if[a-zA-Z]*|fi|else|csname|endcsname|def|renewcommand|newcommand|providecommand|setlength|pagestyle|thispagestyle|tableofcontents|appendix|medskip|noindent)\b/;

const INCLUDE_CMD_RE = /^\\(subfile|input|include)\s*\{([^}]+)\}/;
const HEADING_CMD_RE = /^\\(section|subsection|subsubsection)\*?\s*(\[[^\]]*\])?\s*\{/;
const CAPTION_CMD_RE = /\\caption\*?\s*(\[[^\]]*\])?\s*\{/;

function resolveIncludePath(rawArg: string, rootDir: string, fileDir: string): string | null {
  const clean = rawArg.trim();
  if (!clean || clean.includes("\\") || clean.startsWith("|")) return null;
  const candidates = [
    path.resolve(rootDir, clean),
    path.resolve(rootDir, clean.endsWith(".tex") ? clean : `${clean}.tex`),
    path.resolve(fileDir, clean),
    path.resolve(fileDir, clean.endsWith(".tex") ? clean : `${clean}.tex`),
  ];
  for (const cand of candidates) {
    const st = statSafe(cand);
    if (st && st.isFile()) return cand;
  }
  return null;
}

export function extractProjectBlocks(rootFile: string): TexParagraphBlock[] {
  const absRoot = path.resolve(rootFile);
  const rootDir = path.dirname(absRoot);
  const visited = new Set<string>();
  const blocks: TexParagraphBlock[] = [];
  const anchorCounters = new Map<string, number>();

  const pushBlock = (
    file: string,
    startLine: number,
    endLine: number,
    kind: BlockKind,
    rawLines: string[]
  ) => {
    const sourceTex = rawLines.join("\n").replace(/^\s*\n|\n\s*$/g, "").trim();
    if (!sourceTex || !hasEnoughProse(sourceTex, kind)) return;
    const relFile = path.relative(rootDir, file) || path.basename(file);
    const baseAnchor = `${relFile}::${kind}`;
    const ord = (anchorCounters.get(baseAnchor) ?? 0) + 1;
    anchorCounters.set(baseAnchor, ord);
    blocks.push({
      id: `${relFile}::${startLine}-${endLine}`,
      anchorKey: `${baseAnchor}::${ord}`,
      file,
      relFile,
      startLine,
      endLine,
      kind,
      sourceTex,
      hash: hashTex(sourceTex),
    });
  };

  const scanFile = (filePath: string, isRoot: boolean) => {
    const absFile = path.resolve(filePath);
    if (visited.has(absFile)) return;
    let content: string;
    try {
      content = fs.readFileSync(absFile, "utf8");
    } catch {
      return;
    }
    visited.add(absFile);

    const lines = content.split(/\r?\n/);
    let startIdx = 0;
    let endIdx = lines.length;

    const beginDocIdx = lines.findIndex((l) => /\\begin\s*\{document\}/.test(stripTexComment(l)));
    if (beginDocIdx >= 0) {
      if (isRoot) {
        // Extract \title{...} from preamble once
        const preText = lines.slice(0, beginDocIdx).map(stripTexComment).join("\n");
        const titleM = /\\title\s*(\[[^\]]*\])?\s*\{/.exec(preText);
        if (titleM) {
          const openIdx = titleM.index + titleM[0].length - 1;
          const bal = extractBalancedBrace(preText, openIdx);
          if (bal) {
            const titleLine = preText.slice(0, titleM.index).split("\n").length;
            const titleEnd = preText.slice(0, bal.endIdx).split("\n").length;
            pushBlock(absFile, titleLine, titleEnd, "title", [bal.content.trim()]);
          }
        }
      }
      startIdx = beginDocIdx + 1;
    }
    const endDocIdx = lines.findIndex(
      (l, i) => i >= startIdx && /\\end\s*\{document\}/.test(stripTexComment(l))
    );
    if (endDocIdx >= 0) {
      endIdx = endDocIdx;
    }

    const fileDir = path.dirname(absFile);
    let skipDepth = 0;
    let floatDepth = 0;
    const envStack: string[] = [];

    let pendingStart = -1;
    let pendingEnd = -1;
    let pendingKind: BlockKind = "paragraph";
    let pendingLines: string[] = [];

    const flush = () => {
      if (pendingLines.length > 0 && pendingStart > 0) {
        pushBlock(absFile, pendingStart, pendingEnd, pendingKind, pendingLines);
      }
      pendingStart = -1;
      pendingEnd = -1;
      pendingKind = "paragraph";
      pendingLines = [];
    };

    for (let i = startIdx; i < endIdx; i++) {
      const lineNum = i + 1;
      const stripped = stripTexComment(lines[i]);
      const trimmed = stripped.trim();

      // Handle nested \begin{...} / \end{...} tracking
      const beginM = /\\begin\s*\{([^}]+)\}/.exec(trimmed);
      const endM = /\\end\s*\{([^}]+)\}/.exec(trimmed);

      if (trimmed === "") {
        flush();
        continue;
      }

      if (beginM) {
        const envName = beginM[1].trim();
        if (PROSE_BOUNDARY_ENVS.has(envName) || SKIP_ENVS.has(envName) || FLOAT_ENVS.has(envName)) {
          flush();
        }
        envStack.push(envName);
        if (FLOAT_ENVS.has(envName)) floatDepth++;
        if (SKIP_ENVS.has(envName)) {
          skipDepth++;
          if (envName === "algorithm" || envName === "algorithm*") {
            // allow captions inside algorithm handled below
          }
          continue;
        }
        // Handle single-line \begin{env} text \end{env}
        if (endM && endM[1].trim() === envName) {
          envStack.pop();
          if (FLOAT_ENVS.has(envName)) floatDepth = Math.max(0, floatDepth - 1);
          continue;
        }
        if (PROSE_BOUNDARY_ENVS.has(envName) || FLOAT_ENVS.has(envName)) {
          // Capture inline prose after \begin{abstract} etc. if any
          const after = trimmed.slice(beginM.index + beginM[0].length).replace(/^\[[^\]]*\]/, "").trim();
          if (after && !DIRECTIVE_ONLY_RE.test(after) && floatDepth === 0 && skipDepth === 0) {
            pendingStart = lineNum;
            pendingEnd = lineNum;
            pendingKind = "paragraph";
            pendingLines.push(after);
          }
          continue;
        }
      }

      if (endM && (!beginM || beginM[1].trim() !== endM[1].trim())) {
        const envName = endM[1].trim();
        if (PROSE_BOUNDARY_ENVS.has(envName) || SKIP_ENVS.has(envName) || FLOAT_ENVS.has(envName)) {
          flush();
        }
        const popIdx = envStack.lastIndexOf(envName);
        if (popIdx >= 0) envStack.splice(popIdx, 1);
        if (FLOAT_ENVS.has(envName)) floatDepth = Math.max(0, floatDepth - 1);
        if (SKIP_ENVS.has(envName)) {
          skipDepth = Math.max(0, skipDepth - 1);
        }
        continue;
      }

      // Captions inside figure/table/algorithm floats
      if (floatDepth > 0) {
        const capM = CAPTION_CMD_RE.exec(trimmed);
        if (capM) {
          flush();
          // Collect lines until balanced caption closing brace
          let combined = lines.slice(i, Math.min(endIdx, i + 12)).map(stripTexComment).join("\n");
          const cMatch = CAPTION_CMD_RE.exec(combined);
          if (cMatch) {
            const openIdx = cMatch.index + cMatch[0].length - 1;
            const bal = extractBalancedBrace(combined, openIdx);
            if (bal) {
              const spanLines = combined.slice(0, bal.endIdx + 1).split("\n").length;
              pushBlock(absFile, lineNum, lineNum + spanLines - 1, "caption", [bal.content.trim()]);
              i += spanLines - 1;
            }
          }
        }
        continue;
      }

      if (skipDepth > 0) continue;

      // Follow \subfile / \input / \include in document body order
      const incM = INCLUDE_CMD_RE.exec(trimmed);
      if (incM) {
        flush();
        const resolved = resolveIncludePath(incM[2], rootDir, fileDir);
        if (resolved) scanFile(resolved, false);
        continue;
      }

      // Headings
      const headM = HEADING_CMD_RE.exec(trimmed);
      if (headM) {
        flush();
        const openIdx = headM.index + headM[0].length - 1;
        const bal = extractBalancedBrace(trimmed, openIdx);
        if (bal) {
          pushBlock(absFile, lineNum, lineNum, "heading", [bal.content.trim()]);
        }
        continue;
      }

      // Standalone paragraph break / display math line / directive
      if (trimmed === "\\par" || trimmed.startsWith("\\[") || trimmed === "\\]" || trimmed === "$$") {
        flush();
        continue;
      }
      if (DIRECTIVE_ONLY_RE.test(trimmed)) {
        // Keep inline \label{...} inside a continuing paragraph only if mixed with prose
        const withoutLabels = trimmed.replace(/\\label\s*\{[^}]*\}/g, "").trim();
        if (!withoutLabels || DIRECTIVE_ONLY_RE.test(withoutLabels)) {
          flush();
          continue;
        }
      }

      // List \item starts a fresh block
      if (/^\\item(\[[^\]]*\])?\b/.test(trimmed)) {
        flush();
        pendingStart = lineNum;
        pendingEnd = lineNum;
        pendingKind = "item";
        pendingLines.push(trimmed.replace(/^\\item\s*(\[[^\]]*\])?\s*/, "").trim());
        continue;
      }

      if (pendingStart < 0) {
        pendingStart = lineNum;
        pendingKind = "paragraph";
      }
      pendingEnd = lineNum;
      pendingLines.push(trimmed);
    }

    flush();
  };

  scanFile(absRoot, true);
  return blocks;
}

export function attachSynctexGeometry(
  blocks: TexParagraphBlock[],
  pdfPath?: string | null
): SerializedPageLayout[] {
  if (!pdfPath || !fs.existsSync(pdfPath) || blocks.length === 0) return [];
  const filterFiles = new Set(blocks.map((b) => path.resolve(b.file)));
  const parsed = parseSynctexLayout(pdfPath, filterFiles);
  if (!parsed) return [];

  for (const b of blocks) {
    const fileMap = parsed.boxesByFileLine.get(path.resolve(b.file));
    if (!fileMap) continue;

    const collected: SynctexLineBox[] = [];
    for (let ln = b.startLine; ln <= b.endLine; ln++) {
      const hit = fileMap.get(ln);
      if (hit) collected.push(...hit);
    }
    if (collected.length === 0) {
      const nextHit = fileMap.get(b.endLine + 1);
      if (nextHit) collected.push(...nextHit);
    }
    if (collected.length === 0) continue;

    let minPage = Infinity;
    let maxPage = 0;
    for (const bx of collected) {
      if (bx.page < minPage) minPage = bx.page;
      if (bx.page > maxPage) maxPage = bx.page;
    }

    const endPageBoxes = collected.filter((bx) => bx.page === maxPage);
    let startBp = Infinity;
    let bottomBp = 0;
    let leftBp = Infinity;
    let rightBp = 0;
    for (const bx of endPageBoxes) {
      const top = bx.v - bx.H;
      const bot = bx.v + bx.D;
      if (top < startBp) startBp = top;
      if (bot > bottomBp) bottomBp = bot;
      if (bx.h < leftBp) leftBp = bx.h;
      if (bx.h + bx.w > rightBp) rightBp = bx.h + bx.w;
    }

    b.startPage = minPage;
    b.page = maxPage;
    b.startBp = Number.isFinite(startBp) ? startBp : bottomBp - 10;
    b.bottomBp = bottomBp;
    b.leftBp = Number.isFinite(leftBp) ? leftBp : 36;
    b.rightBp = rightBp > b.leftBp ? rightBp : b.leftBp + 400;

    const pLayout = parsed.pageLayouts.get(maxPage);
    if (pLayout) {
      const sameColumn = (lnH: number, lnW: number): boolean => {
        if (pLayout.columns === 1) return true;
        const blockCenter = ((b.leftBp ?? 0) + (b.rightBp ?? 0)) / 2;
        const lineCenter = lnH + lnW / 2;
        const pageMid = (pLayout.pageTextLeft + pLayout.pageTextRight) / 2;
        return (blockCenter <= pageMid) === (lineCenter <= pageMid);
      };
      let nextTop: number | null = null;
      for (const ln of pLayout.lines) {
        if (ln.topBp > bottomBp + 1.0 && ln.w > 40 && sameColumn(ln.h, ln.w)) {
          nextTop = ln.topBp;
          break;
        }
      }
      b.cutBp =
        nextTop !== null ? (bottomBp + Math.min(nextTop, bottomBp + 24)) / 2 : bottomBp + 4;
    } else {
      b.cutBp = bottomBp + 4;
    }
  }

  return Array.from(parsed.pageLayouts.values()).map((p) => ({
    page: p.page,
    columns: p.columns,
    pageTextLeft: p.pageTextLeft,
    pageTextRight: p.pageTextRight,
  }));
}

function getLangBucket(store: TranslationStore, lang: string): StoredLangBucket {
  if (!store.byLang[lang]) {
    store.byLang[lang] = { byHash: {}, lastByAnchor: {}, fileSnapshots: {} };
  }
  if (!store.byLang[lang].fileSnapshots) {
    store.byLang[lang].fileSnapshots = {};
  }
  return store.byLang[lang];
}

function extractContentTokens(tex: string): string[] {
  const cleaned = tex
    .replace(/(^|[^\\])%.*$/gm, "$1")
    .replace(/\\label\s*\{[^}]*\}/g, " ")
    .replace(/\\(?:ref|cref|Cref|eqref|pageref)\s*\{[^}]*\}/g, " ")
    .replace(/\\cite[a-z]*\s*(\[[^\]]*\])?\s*\{[^}]*\}/g, " ")
    .replace(/\\[a-zA-Z]+\*?/g, " ")
    .toLowerCase();
  const raw = cleaned.match(/[a-z0-9]{3,}|[\u4e00-\u9fff]{2,}/g) ?? [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const tok of raw) {
    if (seen.has(tok)) continue;
    seen.add(tok);
    out.push(tok);
    if (out.length >= 80) break;
  }
  return out;
}

function computeTokenSimilarity(
  a: string[],
  b: string[]
): { jaccard: number; containment: number } {
  if (a.length === 0 || b.length === 0) return { jaccard: 0, containment: 0 };
  const setB = new Set(b);
  let inter = 0;
  for (const tok of a) {
    if (setB.has(tok)) inter++;
  }
  const union = a.length + b.length - inter;
  const minLen = Math.min(a.length, b.length);
  return {
    jaccard: union > 0 ? inter / union : 0,
    containment: minLen > 0 ? inter / minLen : 0,
  };
}

const LRU_HARD_LIMIT = 2000;
const LRU_SOFT_LIMIT = 500;
const LRU_MAX_AGE_MS = 45 * 24 * 60 * 60 * 1000;

function pruneLangBucketLRU(
  bucket: StoredLangBucket,
  activeHashes: Set<string>,
  now: number
): void {
  const keys = Object.keys(bucket.byHash);
  if (keys.length <= LRU_SOFT_LIMIT) return;

  const candidates = keys
    .filter((h) => !activeHashes.has(h))
    .map((h) => {
      const e = bucket.byHash[h];
      return { hash: h, ts: e.lastUsedAt ?? e.updatedAt ?? 0 };
    })
    .sort((a, b) => a.ts - b.ts);

  let remaining = keys.length;
  for (const item of candidates) {
    const expired = remaining > LRU_SOFT_LIMIT && now - item.ts > LRU_MAX_AGE_MS;
    const overHardCap = remaining > LRU_HARD_LIMIT;
    if (!expired && !overHardCap) break;
    delete bucket.byHash[item.hash];
    remaining--;
  }
}

export function buildTranslationState(
  dataDir: string,
  rootFile: string,
  pdfPath?: string | null,
  targetLanguageOverride?: string
): TranslationStateResponse {
  const absRoot = path.resolve(rootFile);
  const store = loadTranslationStore(dataDir, absRoot);
  const lang = targetLanguageOverride?.trim() || store.targetLanguage || DEFAULT_LANG;
  const bucket: StoredLangBucket = store.byLang[lang] ?? {
    byHash: {},
    lastByAnchor: {},
    fileSnapshots: {},
  };

  const blocks = extractProjectBlocks(absRoot);
  const pageLayouts = attachSynctexGeometry(blocks, pdfPath);

  // Pass 1: exact content-hash claims (0 tokens, reorder-safe)
  const claimedHashes = new Set<string>();
  const views: TranslatedBlockView[] = new Array(blocks.length);
  const unmatchedByFile = new Map<string, number[]>();

  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i];
    const exact = bucket.byHash[b.hash];
    if (exact && exact.text) {
      claimedHashes.add(b.hash);
      views[i] = {
        ...b,
        status: "synced",
        translation: exact.text,
        updatedAt: exact.updatedAt,
      };
    } else {
      const list = unmatchedByFile.get(b.relFile) ?? [];
      list.push(i);
      unmatchedByFile.set(b.relFile, list);
    }
  }

  // Pass 2: per-file unclaimed snapshot matching (edits / splits / merges / heavy rewrites / inserts)
  for (const [relFile, indices] of unmatchedByFile.entries()) {
    const unclaimedPrev = (bucket.fileSnapshots?.[relFile] ?? []).filter(
      (snap) => !claimedHashes.has(snap.hash)
    );
    const matchedForEdit = new Set<number>();
    const stillUnmatched: number[] = [];

    // 2a: Similarity matching (allows splits & merges via containment)
    for (const idx of indices) {
      const b = blocks[idx];
      if (unclaimedPrev.length === 0) {
        stillUnmatched.push(idx);
        continue;
      }
      const bTokens = extractContentTokens(b.sourceTex);
      let bestPrevIdx = -1;
      let bestScore = 0;
      let bestJaccard = 0;
      let bestContainment = 0;

      for (let pIdx = 0; pIdx < unclaimedPrev.length; pIdx++) {
        const snap = unclaimedPrev[pIdx];
        const sim = computeTokenSimilarity(bTokens, snap.tokens ?? []);
        const score = Math.max(sim.jaccard, sim.containment * 0.85);
        if (score > bestScore) {
          bestScore = score;
          bestPrevIdx = pIdx;
          bestJaccard = sim.jaccard;
          bestContainment = sim.containment;
        }
      }

      if (bestPrevIdx >= 0 && (bestJaccard >= 0.25 || bestContainment >= 0.4)) {
        const snap = unclaimedPrev[bestPrevIdx];
        matchedForEdit.add(bestPrevIdx);
        views[idx] = {
          ...b,
          status: "stale",
          staleReason: "edited",
          translation: snap.text,
          updatedAt: snap.updatedAt,
        };
      } else {
        stillUnmatched.push(idx);
      }
    }

    // 2b: Match remaining vanished snapshots to nearest still-unmatched block by relative file position
    const vanished = unclaimedPrev.filter((_, pIdx) => !matchedForEdit.has(pIdx));
    const fileBlockPositions = new Map<number, number>();
    const fileAllIndices: number[] = [];
    for (let k = 0; k < blocks.length; k++) {
      if (blocks[k].relFile === relFile) fileAllIndices.push(k);
    }
    const denom = Math.max(1, fileAllIndices.length - 1);
    fileAllIndices.forEach((globalIdx, posIdx) => {
      fileBlockPositions.set(globalIdx, posIdx / denom);
    });

    const rewrittenIndices = new Set<number>();
    const available = new Set<number>(stillUnmatched);
    for (const snap of vanished) {
      if (available.size === 0) break;
      const targetPos = snap.relPos ?? 0.5;
      let bestIdx = -1;
      let bestDist = Infinity;
      for (const candIdx of available) {
        const dist = Math.abs((fileBlockPositions.get(candIdx) ?? 0.5) - targetPos);
        if (dist < bestDist) {
          bestDist = dist;
          bestIdx = candIdx;
        }
      }
      if (bestIdx >= 0) {
        available.delete(bestIdx);
        rewrittenIndices.add(bestIdx);
      }
    }

    for (const idx of stillUnmatched) {
      const b = blocks[idx];
      if (rewrittenIndices.has(idx)) {
        views[idx] = {
          ...b,
          status: "stale",
          staleReason: "rewritten",
          translation: null,
        };
      } else {
        // Pure newly inserted paragraph (never mis-attaches neighbor translation)
        views[idx] = {
          ...b,
          status: "missing",
          translation: null,
        };
      }
    }
  }

  let synced = 0;
  let stale = 0;
  let missing = 0;
  for (const v of views) {
    if (v.status === "synced") synced++;
    else if (v.status === "stale") stale++;
    else missing++;
  }

  return {
    rootFile: absRoot,
    targetLanguage: lang,
    enabled: store.enabled,
    displayMode: store.displayMode,
    revision: store.revision,
    summary: {
      total: blocks.length,
      synced,
      stale,
      missing,
    },
    blocks: views,
    pageLayouts,
  };
}

export function getStaleTranslationHint(
  dataDir: string,
  rootFile: string,
  pdfPath?: string | null
): { targetLanguage: string; staleCount: number } | null {
  if (!hasTranslationStore(dataDir, rootFile)) return null;
  const state = buildTranslationState(dataDir, rootFile, pdfPath);
  if (state.summary.stale <= 0) return null;
  return { targetLanguage: state.targetLanguage, staleCount: state.summary.stale };
}

export function setTranslationPrefs(
  dataDir: string,
  rootFile: string,
  pdfPath: string | null | undefined,
  prefs: {
    targetLanguage?: string;
    enabled?: boolean;
    displayMode?: TranslationDisplayMode;
  }
): TranslationStateResponse {
  const store = loadTranslationStore(dataDir, rootFile);
  if (prefs.targetLanguage && prefs.targetLanguage.trim()) {
    store.targetLanguage = prefs.targetLanguage.trim();
  }
  if (typeof prefs.enabled === "boolean") {
    store.enabled = prefs.enabled;
  }
  if (prefs.displayMode === "expanded" || prefs.displayMode === "collapsed") {
    store.displayMode = prefs.displayMode;
  }
  saveTranslationStore(dataDir, store);
  return buildTranslationState(dataDir, rootFile, pdfPath, store.targetLanguage);
}

function compactSourceForPrompt(tex: string): string {
  return tex
    .replace(/\\label\s*\{[^}]*\}/g, "")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n+/g, " ")
    .replace(/\s{2,}/g, " ")
    .trim();
}

export function getTranslationTasks(
  dataDir: string,
  rootFile: string,
  pdfPath: string | null | undefined,
  opts: {
    targetLanguage?: string;
    scope?: TranslationScope;
    page?: number;
    activeFile?: string;
    blockHash?: string;
    limit?: number;
  }
): {
  rootFile: string;
  targetLanguage: string;
  scope: TranslationScope;
  tasks: TranslationTaskItem[];
  remainingPending: number;
  cachedUnchangedSkipped: number;
  totalBlocks: number;
  totalSynced: number;
} {
  const full = buildTranslationState(dataDir, rootFile, pdfPath, opts.targetLanguage);
  const scope: TranslationScope = opts.scope ?? "stale_only";
  const defaultLimit = scope === "all" || scope === "file" ? 20 : 12;
  const limit = Math.min(Math.max(1, opts.limit ?? defaultLimit), 30);

  if (opts.blockHash) {
    const match = full.blocks.find((b) => b.hash === opts.blockHash);
    const tasks: TranslationTaskItem[] = match
      ? [
          {
            hash: match.hash,
            loc: `${match.relFile}:L${match.startLine}-${match.endLine}`,
            kind: match.kind,
            status: match.status,
            text: compactSourceForPrompt(match.sourceTex),
          },
        ]
      : [];
    return {
      rootFile: full.rootFile,
      targetLanguage: full.targetLanguage,
      scope,
      tasks,
      remainingPending: 0,
      cachedUnchangedSkipped: Math.max(0, full.summary.synced - (match?.status === "synced" ? 1 : 0)),
      totalBlocks: full.summary.total,
      totalSynced: full.summary.synced,
    };
  }

  let candidates = full.blocks.filter((b) => b.status !== "synced");
  if (scope === "stale_only") {
    candidates = candidates.filter((b) => b.status === "stale");
  } else if (scope === "page" && opts.page) {
    candidates = candidates.filter((b) => b.page === opts.page || b.startPage === opts.page);
  } else if (scope === "file" && opts.activeFile) {
    const absActive = path.resolve(opts.activeFile);
    candidates = candidates.filter((b) => path.resolve(b.file) === absActive);
  }

  // Prioritize stale (modified) blocks before missing ones
  candidates.sort((a, b) => {
    if (a.status !== b.status) return a.status === "stale" ? -1 : 1;
    return 0;
  });

  const sliced = candidates.slice(0, limit);
  const tasks: TranslationTaskItem[] = sliced.map((b) => ({
    hash: b.hash,
    loc: `${b.relFile}:L${b.startLine}-${b.endLine}`,
    kind: b.kind,
    status: b.status,
    text: compactSourceForPrompt(b.sourceTex),
  }));

  return {
    rootFile: full.rootFile,
    targetLanguage: full.targetLanguage,
    scope,
    tasks,
    remainingPending: Math.max(0, candidates.length - sliced.length),
    cachedUnchangedSkipped: full.summary.synced,
    totalBlocks: full.summary.total,
    totalSynced: full.summary.synced,
  };
}

export function saveTranslations(
  dataDir: string,
  rootFile: string,
  pdfPath: string | null | undefined,
  targetLanguage: string | undefined,
  items: Array<{ hash: string; translation: string }>
): {
  rootFile: string;
  targetLanguage: string;
  saved: number;
  remainingStale: number;
  remainingMissing: number;
  totalSynced: number;
  revision: number;
} {
  const absRoot = path.resolve(rootFile);
  const store = loadTranslationStore(dataDir, absRoot);
  const lang = targetLanguage?.trim() || store.targetLanguage || DEFAULT_LANG;
  store.targetLanguage = lang;
  const bucket = getLangBucket(store, lang);
  const now = Date.now();

  let saved = 0;
  for (const item of items) {
    const h = item.hash?.trim();
    const text = item.translation?.trim();
    if (!h || !text) continue;
    const prev = bucket.byHash[h];
    bucket.byHash[h] = {
      text,
      updatedAt: now,
      lastUsedAt: now,
      tokens: prev?.tokens,
    };
    saved++;
  }

  // Refresh per-file snapshots from currently synced blocks, preserving unclaimed snapshots ONLY if stale blocks remain in that file
  const blocks = extractProjectBlocks(absRoot);
  const activeHashes = new Set<string>(blocks.map((b) => b.hash));
  const prevSnapshots = bucket.fileSnapshots ?? {};
  const nextSnapshots: Record<string, StoredFileBlockSnapshot[]> = {};
  const blocksByFile = new Map<string, TexParagraphBlock[]>();

  for (const b of blocks) {
    const list = blocksByFile.get(b.relFile) ?? [];
    list.push(b);
    blocksByFile.set(b.relFile, list);
  }

  for (const [relFile, fBlocks] of blocksByFile.entries()) {
    const syncedSnaps: StoredFileBlockSnapshot[] = [];
    let unmatchedCount = 0;
    const claimed = new Set<string>();

    const denom = Math.max(1, fBlocks.length - 1);
    for (let bi = 0; bi < fBlocks.length; bi++) {
      const b = fBlocks[bi];
      const entry = bucket.byHash[b.hash];
      if (entry && entry.text) {
        const tokens = entry.tokens?.length ? entry.tokens : extractContentTokens(b.sourceTex);
        entry.tokens = tokens;
        entry.lastUsedAt = now;
        claimed.add(b.hash);
        syncedSnaps.push({
          hash: b.hash,
          text: entry.text,
          tokens,
          kind: b.kind,
          updatedAt: entry.updatedAt,
          relPos: bi / denom,
        });
      } else {
        unmatchedCount++;
      }
    }

    if (unmatchedCount > 0) {
      const stillNeeded = (prevSnapshots[relFile] ?? []).filter((s) => !claimed.has(s.hash));
      nextSnapshots[relFile] = [...syncedSnaps, ...stillNeeded];
    } else {
      nextSnapshots[relFile] = syncedSnaps;
    }
  }

  bucket.fileSnapshots = nextSnapshots;
  pruneLangBucketLRU(bucket, activeHashes, now);

  saveTranslationStore(dataDir, store);
  const updated = buildTranslationState(dataDir, absRoot, pdfPath, lang);

  return {
    rootFile: absRoot,
    targetLanguage: lang,
    saved,
    remainingStale: updated.summary.stale,
    remainingMissing: updated.summary.missing,
    totalSynced: updated.summary.synced,
    revision: updated.revision,
  };
}
