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
  envContext?: string;
  fallbackSyncLine?: number;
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
  labelMap?: Record<string, string>;
  citeMap?: Record<string, string>;
  macros?: Record<string, string>;
}

export interface TranslationTaskItem {
  hash: string;
  loc: string;
  kind: BlockKind;
  status: BlockSyncStatus;
  envContext?: string;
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

function skipBalancedBracket(text: string, openIdx: number): number {
  if (openIdx < 0 || text[openIdx] !== "[") return openIdx;
  let depth = 0;
  let braceDepth = 0;
  for (let i = openIdx; i < text.length; i++) {
    const ch = text[i];
    if (ch === "\\") {
      i++;
      continue;
    }
    if (ch === "{") braceDepth++;
    else if (ch === "}") braceDepth = Math.max(0, braceDepth - 1);
    else if (braceDepth === 0) {
      if (ch === "[") depth++;
      else if (ch === "]") {
        depth--;
        if (depth === 0) return i + 1;
      }
    }
  }
  return openIdx;
}

function extractBalancedBraceAcrossLines(
  lines: string[],
  startLineIdx: number,
  endIdx: number,
  startCol: number,
  maxLookahead = 20
): { content: string; endLineIdx: number; endCol: number } | null {
  const limit = Math.min(endIdx, startLineIdx + maxLookahead);
  const sliced: string[] = [];
  for (let li = startLineIdx; li < limit; li++) {
    sliced.push(stripTexComment(lines[li]));
  }
  const combined = sliced.join("\n");
  if (combined[startCol] !== "{") return null;
  const bal = extractBalancedBrace(combined, startCol);
  if (!bal) return null;
  const prefix = combined.slice(0, bal.endIdx + 1);
  const lineBreaks = prefix.split("\n");
  const endLineIdx = startLineIdx + lineBreaks.length - 1;
  const endCol = lineBreaks[lineBreaks.length - 1].length;
  return { content: bal.content, endLineIdx, endCol };
}

function cleanAuxNumber(raw: string): string {
  let s = raw.trim();
  while (s.startsWith("{") && s.endsWith("}")) {
    const bal = extractBalancedBrace(s, 0);
    if (bal && bal.endIdx === s.length - 1) {
      s = bal.content.trim();
    } else {
      break;
    }
  }
  s = s
    .replace(/\\protect\b\s*/g, "")
    .replace(/\\relax\b\s*/g, "")
    .replace(/\\hbox\s*\{([^}]*)\}/g, "$1")
    .replace(/\\@firstoftwo\s*\{([^}]*)\}\s*\{[^}]*\}/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
  return s;
}

export function parseAuxReferences(
  rootFile: string,
  pdfPath?: string | null
): { labelMap: Record<string, string>; citeMap: Record<string, string> } {
  const absRoot = path.resolve(rootFile);
  const rootDir = path.dirname(absRoot);
  const stem = path.basename(absRoot, path.extname(absRoot));
  const candidates: string[] = [path.join(rootDir, `${stem}.aux`)];
  if (pdfPath) {
    const pdfDir = path.dirname(path.resolve(pdfPath));
    const altAux = path.join(pdfDir, `${stem}.aux`);
    if (altAux !== candidates[0]) candidates.push(altAux);
  }

  const labelMap: Record<string, string> = {};
  const crefFallbackMap: Record<string, string> = {};
  const citeMap: Record<string, string> = {};
  const visited = new Set<string>();

  const scanAux = (auxPath: string) => {
    const absAux = path.resolve(auxPath);
    if (visited.has(absAux)) return;
    let content: string;
    try {
      content = fs.readFileSync(absAux, "utf8");
    } catch {
      return;
    }
    visited.add(absAux);
    const auxDir = path.dirname(absAux);

    const lines = content.split(/\r?\n/);
    for (const line of lines) {
      if (line.startsWith("\\@input{")) {
        const bal = extractBalancedBrace(line, line.indexOf("{"));
        if (bal) {
          const child = path.resolve(auxDir, bal.content.trim());
          scanAux(child);
        }
        continue;
      }

      if (line.startsWith("\\newlabel{")) {
        const keyBal = extractBalancedBrace(line, line.indexOf("{"));
        if (!keyBal) continue;
        const valOpen = line.indexOf("{", keyBal.endIdx + 1);
        if (valOpen < 0) continue;
        const valBal = extractBalancedBrace(line, valOpen);
        if (!valBal) continue;
        const key = keyBal.content.trim();
        const inner = valBal.content.trim();
        let numStr = "";
        if (inner.startsWith("{")) {
          const firstField = extractBalancedBrace(inner, 0);
          if (firstField) numStr = cleanAuxNumber(firstField.content);
        } else {
          numStr = cleanAuxNumber(inner);
        }
        if (!numStr || !key) continue;

        if (key.endsWith("@cref")) {
          const baseKey = key.slice(0, -5);
          // cref format is often [type][sub][parent]num
          const strippedCref = numStr.replace(/^(\[[^\]]*\])+/g, "").trim();
          if (strippedCref) {
            crefFallbackMap[baseKey] = strippedCref;
          }
        } else {
          labelMap[key] = numStr;
        }
        continue;
      }

      if (line.startsWith("\\bibcite{")) {
        const keyBal = extractBalancedBrace(line, line.indexOf("{"));
        if (!keyBal) continue;
        const valOpen = line.indexOf("{", keyBal.endIdx + 1);
        if (valOpen < 0) continue;
        const valBal = extractBalancedBrace(line, valOpen);
        if (!valBal) continue;
        const key = keyBal.content.trim();
        const val = cleanAuxNumber(valBal.content);
        if (key && val) {
          citeMap[key] = val;
        }
      }
    }
  };

  for (const cand of candidates) {
    if (fs.existsSync(cand)) {
      scanAux(cand);
      break;
    }
  }

  for (const [baseKey, val] of Object.entries(crefFallbackMap)) {
    if (!(baseKey in labelMap)) {
      labelMap[baseKey] = val;
    }
  }

  return { labelMap, citeMap };
}

const SKIP_MACRO_NAMES = new Set([
  "figurename",
  "tablename",
  "arraystretch",
  "topfraction",
  "bottomfraction",
  "textfraction",
  "floatpagefraction",
  "section",
  "subsection",
  "subsubsection",
  "paragraph",
  "chapter",
  "appendix",
  "bibliography",
  "refname",
  "bibname",
  "abstractname",
  "contentsname",
  "listfigurename",
  "listtablename",
]);

export function extractPreambleMacros(rootFile: string): Record<string, string> {
  const absRoot = path.resolve(rootFile);
  const rootDir = path.dirname(absRoot);
  const macros: Record<string, string> = {};
  const visited = new Set<string>();

  const scanPreambleFile = (filePath: string, stopAtBeginDoc: boolean) => {
    const abs = path.resolve(filePath);
    if (visited.has(abs)) return;
    let raw: string;
    try {
      raw = fs.readFileSync(abs, "utf8");
    } catch {
      return;
    }
    visited.add(abs);
    const fileDir = path.dirname(abs);

    const lines = raw.split(/\r?\n/);
    let sliceEnd = lines.length;
    if (stopAtBeginDoc) {
      const idx = lines.findIndex((l) => /\\begin\s*\{document\}/.test(stripTexComment(l)));
      if (idx >= 0) sliceEnd = idx;
    }
    const text = lines.slice(0, sliceEnd).map(stripTexComment).join("\n");

    const cmdRe = /\\(?:newcommand|renewcommand|providecommand)\*?\s*\{\\([a-zA-Z]+)\}\s*\{/g;
    let m: RegExpExecArray | null;
    while ((m = cmdRe.exec(text)) !== null) {
      const name = m[1];
      if (SKIP_MACRO_NAMES.has(name)) continue;
      const openIdx = m.index + m[0].length - 1;
      const bal = extractBalancedBrace(text, openIdx);
      if (!bal) continue;
      const body = bal.content.trim();
      if (!body || body.length > 80) continue;
      if (/#|\b(?:def|fontsize|AtBegin|selectfont|if|csname|setlength|renewcommand|newcommand|startsection|makeatletter)\b/.test(body)) {
        continue;
      }
      if (/\\@/.test(body)) continue;
      macros[name] = body;
    }

    const opRe = /\\DeclareMathOperator\*?\s*\{\\([a-zA-Z]+)\}\s*\{/g;
    while ((m = opRe.exec(text)) !== null) {
      const name = m[1];
      if (SKIP_MACRO_NAMES.has(name)) continue;
      const openIdx = m.index + m[0].length - 1;
      const bal = extractBalancedBrace(text, openIdx);
      if (!bal) continue;
      const body = bal.content.trim();
      if (!body || body.length > 60 || /#/.test(body)) continue;
      macros[name] = `\\operatorname{${body}}`;
    }

    // Recurse into \input{...} inside preamble
    const incRe = /\\input\s*\{([^}]+)\}/g;
    while ((m = incRe.exec(text)) !== null) {
      const resolved = resolveIncludePath(m[1], rootDir, fileDir);
      if (resolved) scanPreambleFile(resolved, false);
    }
  };

  scanPreambleFile(absRoot, true);
  return macros;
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
  "algorithm",
  "algorithm*",
  "algorithm2e",
  "algorithm2e*",
  "procedure",
  "procedure*",
  "function",
  "function*",
  "algorithmic",
  "algorithmicx",
  "tikzpicture",
  "pgfpicture",
  "tikzcd",
  "forest",
  "axis",
  "semilogxaxis",
  "loglogaxis",
  "tabular",
  "tabular*",
  "tabularx",
  "tabulary",
  "longtable",
  "supertabular",
  "tblr",
  "tabularray",
  "array",
  "matrix",
  "pmatrix",
  "bmatrix",
  "Bmatrix",
  "vmatrix",
  "Vmatrix",
  "smallmatrix",
  "cases",
  "dcases",
  "rcases",
  "aligned",
  "alignedat",
  "gathered",
  "split",
  "equation",
  "equation*",
  "align",
  "align*",
  "flalign",
  "flalign*",
  "alignat",
  "alignat*",
  "gather",
  "gather*",
  "multline",
  "multline*",
  "eqnarray",
  "eqnarray*",
  "subequations",
  "lstlisting",
  "minted",
  "verbatim",
  "verbatim*",
  "BVerbatim",
  "Verbatim",
  "thebibliography",
  "filecontents",
  "filecontents*",
  "comment",
  "MSCcodes",
  "AMS",
  "IEEEbiography",
  "IEEEbiographynophoto",
  "adjustbox",
]);

const FLOAT_ENVS = new Set([
  "figure",
  "figure*",
  "table",
  "table*",
  "algorithm",
  "algorithm*",
  "algorithm2e",
  "algorithm2e*",
  "procedure",
  "procedure*",
  "function",
  "function*",
  "sidewaysfigure",
  "sidewaystable",
  "wrapfigure",
  "wraptable",
  "subfigure",
  "subtable",
  "subalgorithm",
]);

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
  "conjecture",
  "claim",
  "assumption",
  "fact",
  "observation",
  "notation",
  "problem",
  "property",
  "note",
  "exercise",
  "solution",
  "case",
  "subcase",
  "step",
  "itemize",
  "enumerate",
  "description",
  "quote",
  "quotation",
  "frontmatter",
  "titlepage",
]);

const SEMANTIC_ENV_CONTEXTS = new Set([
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
  "conjecture",
  "claim",
  "assumption",
  "fact",
  "observation",
  "notation",
  "problem",
  "property",
  "note",
  "exercise",
  "solution",
]);

const WRAPPER_IGNORE_ENVS = new Set([
  "center",
  "flushleft",
  "flushright",
  "minipage",
  "sloppypar",
  "singlespace",
  "doublespace",
  "onehalfspace",
  "spacing",
  "small",
  "footnotesize",
]);

const DIRECTIVE_ONLY_RE =
  /^\\(label|setcounter|addtocounter|FloatBarrier|Needspace|newpage|clearpage|cleardoublepage|pagebreak|vspace|hspace|smallskip|medskip|bigskip|centering|raggedright|raggedleft|maketitle|headers|author|subtitle|bibliographystyle|bibliography|addbibresource|includegraphics|subfile|input|include|hfill|noindent|refstepcounter|theoremstyle|if[a-zA-Z]*|fi|else|csname|endcsname|def|renewcommand|newcommand|providecommand|DeclareMathOperator|setlength|addtolength|pagestyle|thispagestyle|tableofcontents|appendix|clubpenalty|widowpenalty|displaywidowpenalty|brokenpenalty|tolerance|emergencystretch|linespread|small|footnotesize|scriptsize|tiny|normalsize|large|Large|LARGE|huge|Huge|bfseries|itshape|rmfamily|sffamily|ttfamily|normalfont|raggedbottom|flushbottom|allowdisplaybreaks|sloppy|fussy|SetKw[a-zA-Z]*|DontPrintSemicolon|LinesNumbered|RestyleAlgo|DecMargin|IncMargin|email|address|affiliation|hypersetup|lstset|tikzset|pgfplotsset|printbibliography|listoffigures|listoftables|vfill|indent|newline|linebreak|nolinebreak|nopagebreak|endinput|makeatletter|makeatother|protect|relax|begingroup|endgroup|ChapterBodyStart|ChapterBodyEnd)\b/;

const BARE_TEX_ASSIGN_RE = /^\\[a-zA-Z@]+\s*=\s*-?\d+/;
const INCLUDE_CMD_RE = /^\\(subfile|input|include)\s*\{([^}]+)\}/;
const HEADING_CMD_RE = /^\\(chapter|section|subsection|subsubsection|paragraph)\*?\s*(\[[^\]]*\])?\s*\{/;
const CAPTION_CMD_RE = /\\(?:sub)?caption\*?\s*(\[[^\]]*\])?\s*\{/;
const CAPTIONOF_CMD_RE = /\\captionof\*?\s*\{[^}]+\}\s*(\[[^\]]*\])?\s*\{/;
const MACRO_DEF_CMD_RE = /^\\(?:newcommand|renewcommand|providecommand|DeclareMathOperator)\*?\s*\{/;

function findUnescapedToken(text: string, token: "\\[" | "\\]" | "$$", fromIdx = 0): number {
  for (let i = fromIdx; i < text.length; i++) {
    const ch = text[i];
    if (ch === "\\") {
      if (token === "\\[" && text[i + 1] === "[") return i;
      if (token === "\\]" && text[i + 1] === "]") return i;
      i++; // skip escaped next char (so \\[ or \\] or \$ are skipped)
      continue;
    }
    if (token === "$$" && ch === "$" && text[i + 1] === "$") {
      return i;
    }
  }
  return -1;
}

function getActiveEnvContext(envStack: string[]): string | undefined {
  for (let k = envStack.length - 1; k >= 0; k--) {
    if (SEMANTIC_ENV_CONTEXTS.has(envStack[k])) {
      return envStack[k];
    }
  }
  return undefined;
}

function extractInlineCaption(
  lines: string[],
  i: number,
  endIdx: number,
  trimmed: string
): { content: string; spanLines: number } | null {
  const m = CAPTION_CMD_RE.exec(trimmed) ?? CAPTIONOF_CMD_RE.exec(trimmed);
  if (!m) return null;
  const combinedStart = lines.slice(i, Math.min(endIdx, i + 20)).map(stripTexComment);
  const combined = combinedStart.join("\n");
  const cMatch = CAPTION_CMD_RE.exec(combined) ?? CAPTIONOF_CMD_RE.exec(combined);
  if (!cMatch) return null;
  const openIdx = cMatch.index + cMatch[0].length - 1;
  const bal = extractBalancedBrace(combined, openIdx);
  if (!bal) return null;
  const spanLines = combined.slice(0, bal.endIdx + 1).split("\n").length;
  return { content: bal.content.trim(), spanLines };
}

function stripEnvOptionalArg(text: string): string {
  const leadTrimmed = text.trimStart();
  if (!leadTrimmed.startsWith("[")) return leadTrimmed;
  const after = skipBalancedBracket(leadTrimmed, 0);
  if (after > 0) return leadTrimmed.slice(after).trim();
  return leadTrimmed;
}

function isDirectiveOnlyLine(trimmed: string): boolean {
  if (BARE_TEX_ASSIGN_RE.test(trimmed)) return true;
  if (DIRECTIVE_ONLY_RE.test(trimmed)) {
    const withoutLabels = trimmed.replace(/\\label\s*\{[^}]*\}/g, "").trim();
    if (!withoutLabels || DIRECTIVE_ONLY_RE.test(withoutLabels)) return true;
  }
  return false;
}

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
    rawLines: string[],
    extra?: { envContext?: string; fallbackSyncLine?: number }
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
      ...(extra?.envContext ? { envContext: extra.envContext } : {}),
      ...(extra?.fallbackSyncLine ? { fallbackSyncLine: extra.fallbackSyncLine } : {}),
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
    let rootTitleExtracted = false;

    const beginDocIdx = lines.findIndex((l) => /\\begin\s*\{document\}/.test(stripTexComment(l)));
    const endDocIdx =
      beginDocIdx >= 0
        ? lines.findIndex((l, i) => i >= beginDocIdx + 1 && /\\end\s*\{document\}/.test(stripTexComment(l)))
        : -1;

    let maketitleLine: number | undefined;
    if (isRoot && beginDocIdx >= 0) {
      const bodyEnd = endDocIdx >= 0 ? endDocIdx : lines.length;
      const mtIdx = lines.findIndex(
        (l, i) => i >= beginDocIdx + 1 && i < bodyEnd && /\\maketitle\b/.test(stripTexComment(l))
      );
      if (mtIdx >= 0) maketitleLine = mtIdx + 1;
    }

    if (beginDocIdx >= 0) {
      if (isRoot) {
        const preText = lines.slice(0, beginDocIdx).map(stripTexComment).join("\n");
        const titleM = /\\title\s*(\[[^\]]*\])?\s*\{/.exec(preText);
        if (titleM) {
          const openIdx = titleM.index + titleM[0].length - 1;
          const bal = extractBalancedBrace(preText, openIdx);
          if (bal) {
            const titleLine = preText.slice(0, titleM.index).split("\n").length;
            const titleEnd = preText.slice(0, bal.endIdx + 1).split("\n").length;
            pushBlock(absFile, titleLine, titleEnd, "title", [bal.content.trim()], {
              fallbackSyncLine: maketitleLine,
            });
            rootTitleExtracted = true;
          }
        }
      }
      startIdx = beginDocIdx + 1;
    }
    if (endDocIdx >= 0) {
      endIdx = endDocIdx;
    }

    const fileDir = path.dirname(absFile);
    let skipDepth = 0;
    let floatDepth = 0;
    let displayMathEnd: "\\]" | "$$" | null = null;
    const envStack: string[] = [];

    let pendingStart = -1;
    let pendingEnd = -1;
    let pendingKind: BlockKind = "paragraph";
    let pendingEnvContext: string | undefined;
    let pendingLines: string[] = [];

    const flush = () => {
      if (pendingLines.length > 0 && pendingStart > 0) {
        pushBlock(absFile, pendingStart, pendingEnd, pendingKind, pendingLines, {
          envContext: pendingEnvContext,
        });
      }
      pendingStart = -1;
      pendingEnd = -1;
      pendingKind = "paragraph";
      pendingEnvContext = undefined;
      pendingLines = [];
    };

    const appendProseLine = (text: string, lineNum: number) => {
      const cleaned = text.trim();
      if (!cleaned) return;
      if (pendingStart < 0) {
        pendingStart = lineNum;
        pendingKind = "paragraph";
        pendingEnvContext = getActiveEnvContext(envStack);
      }
      pendingEnd = lineNum;
      pendingLines.push(cleaned);
    };

    for (let i = startIdx; i < endIdx; i++) {
      const lineNum = i + 1;
      const stripped = stripTexComment(lines[i]);
      let trimmed = stripped.trim();

      // Handle ongoing multi-line display math (\[ ... \] or $$ ... $$)
      if (displayMathEnd !== null) {
        const closeIdx = findUnescapedToken(trimmed, displayMathEnd);
        if (closeIdx < 0) {
          continue;
        }
        const afterClose = trimmed.slice(closeIdx + displayMathEnd.length).trim();
        displayMathEnd = null;
        if (!afterClose) continue;
        trimmed = afterClose;
      }

      if (trimmed === "") {
        flush();
        continue;
      }

      // Skip multi-line macro definitions inside document body (e.g. \newcommand{\foo}[1]{\begin{adjustbox}...})
      if (floatDepth === 0 && skipDepth === 0 && MACRO_DEF_CMD_RE.test(trimmed)) {
        flush();
        const combined = lines.slice(i, Math.min(endIdx, i + 25)).map(stripTexComment).join("\n");
        const firstBrace = combined.indexOf("{");
        const nameBal = firstBrace >= 0 ? extractBalancedBrace(combined, firstBrace) : null;
        if (nameBal) {
          let cursor = nameBal.endIdx + 1;
          while (cursor < combined.length && /\s/.test(combined[cursor])) cursor++;
          // skip optional [nargs] and [default]
          while (combined[cursor] === "[") {
            const nextPos = skipBalancedBracket(combined, cursor);
            if (nextPos <= cursor) break;
            cursor = nextPos;
            while (cursor < combined.length && /\s/.test(combined[cursor])) cursor++;
          }
          if (combined[cursor] === "{") {
            const bodyBal = extractBalancedBrace(combined, cursor);
            if (bodyBal) {
              const spanLines = combined.slice(0, bodyBal.endIdx + 1).split("\n").length;
              i += spanLines - 1;
              continue;
            }
          }
        }
        continue;
      }

      // Extract \title{...} inside document body (e.g. frontmatter) if not yet extracted from preamble
      if (isRoot && !rootTitleExtracted && floatDepth === 0 && skipDepth === 0 && /^\\title\s*(\[[^\]]*\])?\s*\{/.test(trimmed)) {
        flush();
        const titleM = /^\\title\s*(\[[^\]]*\])?\s*\{/.exec(trimmed);
        if (titleM) {
          const leadSpaces = stripped.length - stripped.trimStart().length;
          const openCol = leadSpaces + titleM[0].length - 1;
          const bal = extractBalancedBraceAcrossLines(lines, i, endIdx, openCol, 10);
          if (bal) {
            pushBlock(absFile, lineNum, bal.endLineIdx + 1, "title", [bal.content.trim()], {
              fallbackSyncLine: maketitleLine,
            });
            rootTitleExtracted = true;
            i = bal.endLineIdx;
            continue;
          }
        }
      }

      // Check for \begin{...} / \end{...}
      const beginM = /\\begin\s*\{([^}]+)\}/.exec(trimmed);
      const endM = /\\end\s*\{([^}]+)\}/.exec(trimmed);

      if (beginM && (!endM || beginM.index <= endM.index)) {
        const envName = beginM[1].trim();
        const before = trimmed.slice(0, beginM.index).trim();
        const isSkip = SKIP_ENVS.has(envName);
        const isFloat = FLOAT_ENVS.has(envName);
        const isBoundary = PROSE_BOUNDARY_ENVS.has(envName);
        const isWrapper = WRAPPER_IGNORE_ENVS.has(envName);

        if (before && floatDepth === 0 && skipDepth === 0 && !isDirectiveOnlyLine(before)) {
          appendProseLine(before, lineNum);
        }
        if (isBoundary || isSkip || isFloat || isWrapper) {
          flush();
        }
        envStack.push(envName);
        if (isFloat) floatDepth++;
        if (isSkip) skipDepth++;

        const sameEndRe = new RegExp(`\\\\end\\s*\\{\\s*${envName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*\\}`);
        const afterBeginRaw = trimmed.slice(beginM.index + beginM[0].length);
        const sameEndM = sameEndRe.exec(afterBeginRaw);

        if (sameEndM) {
          // Single-line \begin{env}[opt] content \end{env}
          if (isFloat && !isSkip) {
            const cap = extractInlineCaption(lines, i, endIdx, afterBeginRaw.slice(0, sameEndM.index));
            if (cap) pushBlock(absFile, lineNum, lineNum + cap.spanLines - 1, "caption", [cap.content]);
          } else if (isFloat && isSkip) {
            const cap = extractInlineCaption(lines, i, endIdx, afterBeginRaw.slice(0, sameEndM.index));
            if (cap) pushBlock(absFile, lineNum, lineNum + cap.spanLines - 1, "caption", [cap.content]);
          } else if (!isSkip && floatDepth === 0) {
            const inner = stripEnvOptionalArg(afterBeginRaw.slice(0, sameEndM.index));
            if (inner && !isDirectiveOnlyLine(inner)) {
              appendProseLine(inner, lineNum);
              flush();
            }
          }
          const popIdx = envStack.lastIndexOf(envName);
          if (popIdx >= 0) envStack.splice(popIdx, 1);
          if (isFloat) floatDepth = Math.max(0, floatDepth - 1);
          if (isSkip) skipDepth = Math.max(0, skipDepth - 1);

          const trailing = afterBeginRaw.slice(sameEndM.index + sameEndM[0].length).trim();
          if (trailing && floatDepth === 0 && skipDepth === 0 && !isDirectiveOnlyLine(trailing)) {
            appendProseLine(trailing, lineNum);
          }
          continue;
        }

        if (isFloat) {
          const afterOpt = stripEnvOptionalArg(afterBeginRaw);
          if (afterOpt && (CAPTION_CMD_RE.test(afterOpt) || CAPTIONOF_CMD_RE.test(afterOpt))) {
            const cap = extractInlineCaption(lines, i, endIdx, afterOpt);
            if (cap) {
              pushBlock(absFile, lineNum, lineNum + cap.spanLines - 1, "caption", [cap.content]);
              i += cap.spanLines - 1;
            }
          }
          continue;
        }
        if (isSkip) {
          continue;
        }
        if (isBoundary || isWrapper) {
          const afterOpt = stripEnvOptionalArg(afterBeginRaw);
          if (afterOpt && floatDepth === 0 && skipDepth === 0 && !isDirectiveOnlyLine(afterOpt)) {
            appendProseLine(afterOpt, lineNum);
          }
          continue;
        }
        // Unknown wrapper environment with no content left on line: ignore wrapper line cleanly
        const afterOpt = stripEnvOptionalArg(afterBeginRaw);
        if (!afterOpt) {
          continue;
        }
        if (afterOpt.startsWith("{")) {
          const argBal = extractBalancedBrace(afterOpt, 0);
          if (argBal && !afterOpt.slice(argBal.endIdx + 1).trim()) {
            continue;
          }
        }
        continue;
      }

      if (endM && (!beginM || endM.index < beginM.index)) {
        const envName = endM[1].trim();
        const isSkip = SKIP_ENVS.has(envName);
        const isFloat = FLOAT_ENVS.has(envName);
        const isBoundary = PROSE_BOUNDARY_ENVS.has(envName);
        const isWrapper = WRAPPER_IGNORE_ENVS.has(envName);
        const before = trimmed.slice(0, endM.index).trim();
        if (before && floatDepth === 0 && skipDepth === 0 && !isDirectiveOnlyLine(before)) {
          appendProseLine(before, lineNum);
        }
        if (isBoundary || isSkip || isFloat || isWrapper || !isDirectiveOnlyLine(trimmed)) {
          flush();
        }
        const popIdx = envStack.lastIndexOf(envName);
        if (popIdx >= 0) envStack.splice(popIdx, 1);
        if (isFloat) floatDepth = Math.max(0, floatDepth - 1);
        if (isSkip) skipDepth = Math.max(0, skipDepth - 1);
        const afterEnd = trimmed.slice(endM.index + endM[0].length).trim();
        if (afterEnd && floatDepth === 0 && skipDepth === 0 && !isDirectiveOnlyLine(afterEnd)) {
          appendProseLine(afterEnd, lineNum);
        }
        continue;
      }

      // Captions inside figure/table/algorithm/algorithm2e floats
      if (floatDepth > 0) {
        const cap = extractInlineCaption(lines, i, endIdx, trimmed);
        if (cap) {
          flush();
          pushBlock(absFile, lineNum, lineNum + cap.spanLines - 1, "caption", [cap.content]);
          i += cap.spanLines - 1;
        }
        continue;
      }

      if (skipDepth > 0) continue;

      // Display math detection (single-line or multi-line \[ ... \] or $$ ... $$)
      const openBracketMath = findUnescapedToken(trimmed, "\\[");
      const openDollarMath = findUnescapedToken(trimmed, "$$");
      let mathOpenIdx = -1;
      let mathDelim: "\\[" | "$$" | null = null;
      if (openBracketMath >= 0 && (openDollarMath < 0 || openBracketMath < openDollarMath)) {
        mathOpenIdx = openBracketMath;
        mathDelim = "\\[";
      } else if (openDollarMath >= 0) {
        mathOpenIdx = openDollarMath;
        mathDelim = "$$";
      }
      if (mathOpenIdx >= 0 && mathDelim !== null) {
        const beforeMath = trimmed.slice(0, mathOpenIdx).trim();
        if (beforeMath && !isDirectiveOnlyLine(beforeMath)) {
          appendProseLine(beforeMath, lineNum);
        }
        flush();
        const closeDelim: "\\]" | "$$" = mathDelim === "\\[" ? "\\]" : "$$";
        const closeIdx = findUnescapedToken(trimmed, closeDelim, mathOpenIdx + mathDelim.length);
        if (closeIdx < 0) {
          displayMathEnd = closeDelim;
        } else {
          const afterMath = trimmed.slice(closeIdx + closeDelim.length).trim();
          if (afterMath && !isDirectiveOnlyLine(afterMath)) {
            appendProseLine(afterMath, lineNum);
          }
        }
        continue;
      }
      if (trimmed.startsWith("\\]") || trimmed === "\\par") {
        flush();
        continue;
      }

      // Standalone \captionof outside floats
      if (CAPTIONOF_CMD_RE.test(trimmed)) {
        const cap = extractInlineCaption(lines, i, endIdx, trimmed);
        if (cap) {
          flush();
          pushBlock(absFile, lineNum, lineNum + cap.spanLines - 1, "caption", [cap.content]);
          i += cap.spanLines - 1;
          continue;
        }
      }

      // Follow \subfile / \input / \include in document body order
      const incM = INCLUDE_CMD_RE.exec(trimmed);
      if (incM) {
        flush();
        const resolved = resolveIncludePath(incM[2], rootDir, fileDir);
        if (resolved) scanFile(resolved, false);
        continue;
      }

      // Headings (multi-line supported)
      const headM = HEADING_CMD_RE.exec(trimmed);
      if (headM) {
        flush();
        const leadSpaces = stripped.length - stripped.trimStart().length;
        const openCol = leadSpaces + headM[0].length - 1;
        const bal = extractBalancedBraceAcrossLines(
          lines,
          i,
          endIdx,
          openCol,
          10
        );
        if (bal) {
          pushBlock(absFile, lineNum, bal.endLineIdx + 1, "heading", [bal.content.trim()]);
          i = bal.endLineIdx;
        }
        continue;
      }

      if (isDirectiveOnlyLine(trimmed)) {
        flush();
        continue;
      }

      // List \item starts a fresh block (balanced optional label)
      if (/^\\item(?![a-zA-Z])/.test(trimmed)) {
        flush();
        let rest = trimmed.replace(/^\\item\s*/, "");
        let labelPrefix = "";
        if (rest.startsWith("[")) {
          const endBracket = skipBalancedBracket(rest, 0);
          if (endBracket > 0) {
            const rawLbl = rest.slice(1, endBracket - 1).trim();
            rest = rest.slice(endBracket).trim();
            if (rawLbl && /[a-zA-Z0-9\u4e00-\u9fff]/.test(rawLbl) && !/^\\(bullet|cdot|circ|textbullet|diamond|star|ast|square|blacktriangleright)$/.test(rawLbl)) {
              labelPrefix = `${rawLbl} `;
            }
          }
        }
        pendingStart = lineNum;
        pendingEnd = lineNum;
        pendingKind = "item";
        pendingEnvContext = getActiveEnvContext(envStack);
        const itemText = `${labelPrefix}${rest}`.trim();
        if (itemText) pendingLines.push(itemText);
        continue;
      }

      appendProseLine(trimmed, lineNum);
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

  const lastBottomByFilePage = new Map<string, number>();

  for (const b of blocks) {
    const absFile = path.resolve(b.file);
    const fileMap = parsed.boxesByFileLine.get(absFile);
    let collected: SynctexLineBox[] = [];

    if (fileMap) {
      for (let ln = b.startLine; ln <= b.endLine; ln++) {
        const hit = fileMap.get(ln);
        if (hit) collected.push(...hit);
      }
      if (collected.length === 0 && b.fallbackSyncLine) {
        const fbHit = fileMap.get(b.fallbackSyncLine);
        if (fbHit) collected.push(...fbHit);
      }
      if (collected.length === 0) {
        const nextHit = fileMap.get(b.endLine + 1);
        if (nextHit) collected.push(...nextHit);
      }
    }
    if (collected.length === 0) continue;

    let minPage = Infinity;
    let maxPage = 0;
    for (const bx of collected) {
      if (bx.page < minPage) minPage = bx.page;
      if (bx.page > maxPage) maxPage = bx.page;
    }

    let endPageBoxes = collected.filter((bx) => bx.page === maxPage);

    // Eliminate leading bleed boxes from the previous block on the same file & page
    const fpKey = `${absFile}::${maxPage}`;
    const prevBottom = lastBottomByFilePage.get(fpKey);
    if (prevBottom !== undefined && b.kind !== "caption") {
      const hasBleed = endPageBoxes.some((bx) => bx.v <= prevBottom + 1.5);
      const hasAfter = endPageBoxes.some((bx) => bx.v > prevBottom + 2.5);
      if (hasBleed && hasAfter) {
        endPageBoxes = endPageBoxes.filter((bx) => bx.v > prevBottom + 1.5);
      }
    }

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

    if (b.kind !== "caption") {
      lastBottomByFilePage.set(fpKey, Math.max(prevBottom ?? 0, bottomBp));
    }

    const pLayout = parsed.pageLayouts.get(maxPage);
    if (pLayout) {
      const sameColumn = (lnH: number, lnW: number): boolean => {
        if (pLayout.columns === 1) return true;
        const blockCenter = ((b.leftBp ?? 0) + (b.rightBp ?? 0)) / 2;
        const lineCenter = lnH + lnW / 2;
        const pageMid = (pLayout.pageTextLeft + pLayout.pageTextRight) / 2;
        return (blockCenter <= pageMid) === (lineCenter <= pageMid);
      };
      let nextLine: { topBp: number; bottomBp: number } | null = null;
      for (const ln of pLayout.lines) {
        if (
          ln.bottomBp > bottomBp + 2.5 &&
          ln.topBp >= bottomBp - 2.0 &&
          ln.w > 24 &&
          sameColumn(ln.h, ln.w)
        ) {
          nextLine = ln;
          break;
        }
      }
      if (nextLine) {
        if (nextLine.topBp > bottomBp) {
          b.cutBp = bottomBp + Math.min(nextLine.topBp - bottomBp, 16) * 0.48;
        } else {
          b.cutBp = Math.min(bottomBp + 0.8, nextLine.bottomBp - 4);
        }
      } else {
        b.cutBp = bottomBp + 4;
      }
    } else {
      b.cutBp = bottomBp + 4;
    }
  }

  // Fallback title placement: detect topmost title cluster on Page 1 above first body block
  for (const b of blocks) {
    if (b.kind !== "title" || b.page !== undefined) continue;
    const p1Layout = parsed.pageLayouts.get(1);
    if (!p1Layout || p1Layout.lines.length === 0) continue;
    let firstBodyStartBp = Infinity;
    for (const other of blocks) {
      if (other !== b && other.page === 1 && other.startBp !== undefined) {
        if (other.startBp < firstBodyStartBp) firstBodyStartBp = other.startBp;
      }
    }
    const maxAllowedBottom = Number.isFinite(firstBodyStartBp) ? firstBodyStartBp - 6 : 260;
    const candidates = p1Layout.lines.filter(
      (ln) => ln.topBp >= 30 && ln.bottomBp < maxAllowedBottom && ln.w > 24
    );
    if (candidates.length === 0) continue;
    const cluster = [candidates[0]];
    for (let k = 1; k < candidates.length; k++) {
      if (candidates[k].topBp - cluster[cluster.length - 1].bottomBp <= 16) {
        cluster.push(candidates[k]);
      } else {
        break;
      }
    }
    const startBp = cluster[0].topBp;
    const bottomBp = cluster[cluster.length - 1].bottomBp;
    const leftBp = Math.min(...cluster.map((ln) => ln.h));
    const rightBp = Math.max(...cluster.map((ln) => ln.h + ln.w));
    const nextAfter = p1Layout.lines.find((ln) => ln.topBp > bottomBp + 1.5);
    b.startPage = 1;
    b.page = 1;
    b.startBp = startBp;
    b.bottomBp = bottomBp;
    b.leftBp = leftBp;
    b.rightBp = rightBp;
    b.cutBp = nextAfter
      ? bottomBp + Math.min(nextAfter.topBp - bottomBp, 16) * 0.48
      : bottomBp + 4;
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
  const { labelMap, citeMap } = parseAuxReferences(absRoot, pdfPath);
  const macros = extractPreambleMacros(absRoot);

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
    labelMap,
    citeMap,
    macros,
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
  const limit = Math.min(Math.max(1, opts.limit ?? defaultLimit), 50);

  if (opts.blockHash) {
    const match = full.blocks.find((b) => b.hash === opts.blockHash);
    const tasks: TranslationTaskItem[] = match
      ? [
          {
            hash: match.hash,
            loc: `${match.relFile}:L${match.startLine}-${match.endLine}`,
            kind: match.kind,
            status: match.status,
            ...(match.envContext ? { envContext: match.envContext } : {}),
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
    ...(b.envContext ? { envContext: b.envContext } : {}),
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
  unmatchedHashes?: string[];
} {
  const absRoot = path.resolve(rootFile);
  const store = loadTranslationStore(dataDir, absRoot);
  const lang = targetLanguage?.trim() || store.targetLanguage || DEFAULT_LANG;
  store.targetLanguage = lang;
  const bucket = getLangBucket(store, lang);
  const now = Date.now();

  const blocks = extractProjectBlocks(absRoot);
  const activeHashes = new Set<string>(blocks.map((b) => b.hash));
  const prevSnapshots = bucket.fileSnapshots ?? {};

  // Identify previous snapshot hashes replaced by newly saved blocks (before updating bucket.byHash)
  const savedHashSet = new Set<string>();
  const savedHashes: string[] = [];
  for (const item of items) {
    const h = item.hash?.trim();
    const text = item.translation?.trim();
    if (!h || !text) continue;
    savedHashSet.add(h);
    savedHashes.push(h);
  }

  const blocksByFile = new Map<string, TexParagraphBlock[]>();
  for (const b of blocks) {
    const list = blocksByFile.get(b.relFile) ?? [];
    list.push(b);
    blocksByFile.set(b.relFile, list);
  }

  const replacedSnapHashesByFile = new Map<string, Set<string>>();
  for (const [relFile, fBlocks] of blocksByFile.entries()) {
    const claimedPrev = new Set<string>();
    const newlySavedIndices: number[] = [];
    for (let bi = 0; bi < fBlocks.length; bi++) {
      const b = fBlocks[bi];
      if (bucket.byHash[b.hash]?.text && !savedHashSet.has(b.hash)) {
        claimedPrev.add(b.hash);
      } else if (savedHashSet.has(b.hash)) {
        newlySavedIndices.push(bi);
      }
    }
    if (newlySavedIndices.length === 0) continue;

    const unclaimedPrev = (prevSnapshots[relFile] ?? []).filter((s) => !claimedPrev.has(s.hash));
    const matchedPrevIdx = new Set<number>();
    const replacedSet = new Set<string>();
    const unmatchedSavedIndices: number[] = [];

    // 2a: Similarity match for edited blocks being re-saved
    for (const bi of newlySavedIndices) {
      const bTokens = extractContentTokens(fBlocks[bi].sourceTex);
      let bestPrevIdx = -1;
      let bestScore = 0;
      let bestJaccard = 0;
      let bestContainment = 0;
      for (let pIdx = 0; pIdx < unclaimedPrev.length; pIdx++) {
        if (matchedPrevIdx.has(pIdx)) continue;
        const sim = computeTokenSimilarity(bTokens, unclaimedPrev[pIdx].tokens ?? []);
        const score = Math.max(sim.jaccard, sim.containment * 0.85);
        if (score > bestScore) {
          bestScore = score;
          bestPrevIdx = pIdx;
          bestJaccard = sim.jaccard;
          bestContainment = sim.containment;
        }
      }
      if (bestPrevIdx >= 0 && (bestJaccard >= 0.25 || bestContainment >= 0.4)) {
        matchedPrevIdx.add(bestPrevIdx);
        replacedSet.add(unclaimedPrev[bestPrevIdx].hash);
      } else {
        unmatchedSavedIndices.push(bi);
      }
    }

    // 2b: Position match for rewritten blocks being re-saved
    const denom = Math.max(1, fBlocks.length - 1);
    const available = new Set<number>(unmatchedSavedIndices);
    for (let pIdx = 0; pIdx < unclaimedPrev.length; pIdx++) {
      if (matchedPrevIdx.has(pIdx) || available.size === 0) continue;
      const targetPos = unclaimedPrev[pIdx].relPos ?? 0.5;
      let bestBi = -1;
      let bestDist = Infinity;
      for (const bi of available) {
        const dist = Math.abs(bi / denom - targetPos);
        if (dist < bestDist) {
          bestDist = dist;
          bestBi = bi;
        }
      }
      if (bestBi >= 0) {
        available.delete(bestBi);
        replacedSet.add(unclaimedPrev[pIdx].hash);
      }
    }
    replacedSnapHashesByFile.set(relFile, replacedSet);
  }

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

  // Refresh per-file snapshots from currently synced blocks, preserving unclaimed snapshots ONLY if stale blocks remain and excluding replaced hashes
  const nextSnapshots: Record<string, StoredFileBlockSnapshot[]> = {};
  for (const [relFile, fBlocks] of blocksByFile.entries()) {
    const syncedSnaps: StoredFileBlockSnapshot[] = [];
    let unmatchedCount = 0;
    const claimed = new Set<string>();
    const replacedSet = replacedSnapHashesByFile.get(relFile) ?? new Set<string>();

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
      const stillNeeded = (prevSnapshots[relFile] ?? []).filter(
        (s) => !claimed.has(s.hash) && !replacedSet.has(s.hash)
      );
      nextSnapshots[relFile] = [...syncedSnaps, ...stillNeeded];
    } else {
      nextSnapshots[relFile] = syncedSnaps;
    }
  }

  bucket.fileSnapshots = nextSnapshots;
  pruneLangBucketLRU(bucket, activeHashes, now);

  saveTranslationStore(dataDir, store);
  const updated = buildTranslationState(dataDir, absRoot, pdfPath, lang);
  const unmatchedHashes = savedHashes.filter((h) => !activeHashes.has(h));

  return {
    rootFile: absRoot,
    targetLanguage: lang,
    saved,
    remainingStale: updated.summary.stale,
    remainingMissing: updated.summary.missing,
    totalSynced: updated.summary.synced,
    revision: updated.revision,
    ...(unmatchedHashes.length > 0 ? { unmatchedHashes } : {}),
  };
}
