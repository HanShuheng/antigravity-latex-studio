import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { resolveSynctexPath } from "./synctex.js";

const execFileAsync = promisify(execFile);

export type TexEngine = "auto" | "xelatex" | "pdflatex" | "lualatex" | "tectonic";

export interface TectonicSuitability {
  suitable: boolean;
  reasons: string[];
  scannedFiles: string[];
}

export interface CompileAttempt {
  compiler: "latexmk" | "direct" | "tectonic";
  engine: string;
  skipped: boolean;
  skipReason?: string;
  command?: string[];
  exitCode?: number;
  pdfExists?: boolean;
}

export interface DiagnosticItem {
  severity: "error" | "warning";
  file: string;
  relFile: string;
  line: number | null;
  column?: number | null;
  message: string;
  source: "tex" | "chktex";
}

export interface ProjectFileItem {
  path: string;
  relPath: string;
  kind: "root" | "subfile" | "input" | "bib";
  mtimeMs: number;
}

export interface WorkspaceTreeNode {
  name: string;
  path: string;
  relPath: string;
  type: "dir" | "file";
  ext?: string;
  editable?: boolean;
  children?: WorkspaceTreeNode[];
}

export interface ToolCheck {
  path: string | null;
  version: string | null;
}

export interface TexEnvironmentInfo {
  status: "ready" | "partial" | "missing";
  searchPath: string;
  activeBinDir: string | null;
  texmfroot: string | null;
  tools: Record<string, ToolCheck>;
  missingRequired: string[];
  missingRecommended: string[];
  smokeTest?: {
    attempted: boolean;
    passed: boolean;
    engine?: string;
    log?: string;
  };
}

export interface CompileResult {
  ok: boolean;
  preservedPreviousPdf: boolean;
  rootFile: string;
  pdfPath: string;
  pdfExists: boolean;
  pdfMtimeMs: number | null;
  pdfSize: number | null;
  synctexExists: boolean;
  compiler: "latexmk" | "direct" | "tectonic" | "none";
  engine: string;
  command: string[];
  exitCode: number;
  durationMs: number;
  errors: DiagnosticItem[];
  warnings: DiagnosticItem[];
  logTail: string;
  attempts?: CompileAttempt[];
  tectonicSuitability?: TectonicSuitability;
}

const ROOT_DIRECTIVE_RE = /^%\s*!TEX\s+root\s*=\s*(.+?)\s*$/i;
const PROGRAM_DIRECTIVE_RE = /^%\s*!TEX\s+program\s*=\s*(.+?)\s*$/i;
const SUBFILES_CLASS_RE = /\\documentclass\s*\[([^\]]+)\]\s*\{subfiles\}/;
const DOC_CLASS_RE = /\\documentclass(?:\s*\[[^\]]*\])?\s*\{([^}]+)\}/;
const REF_FILE_RE = /\\(subfile|input|include|addbibresource|bibliography)\s*\{([^}]+)\}/g;
const XELATEX_HINT_RE = /\\usepackage(?:\s*\[[^\]]*\])?\s*\{[^}]*\b(fontspec|xeCJK|ctex|polyglossia)\b/;

const CACHE_TTL_MS = 60_000;
let cachedSearchPath: { value: string; ts: number } | null = null;
const whichCache = new Map<string, { value: string | null; ts: number }>();

export function buildTexSearchPath(forceRefresh = false): string {
  const now = Date.now();
  if (!forceRefresh && cachedSearchPath && now - cachedSearchPath.ts < CACHE_TTL_MS) {
    return cachedSearchPath.value;
  }

  const candidates: string[] = [
    "/Library/TeX/texbin",
    "/opt/homebrew/bin",
    "/usr/local/bin",
  ];

  // Discover /usr/local/texlive/*/bin/* newest first
  const texliveRoot = "/usr/local/texlive";
  if (fs.existsSync(texliveRoot)) {
    try {
      const years = fs
        .readdirSync(texliveRoot)
        .filter((d) => /^\d{4}$/.test(d))
        .sort()
        .reverse();
      for (const year of years) {
        const binParent = path.join(texliveRoot, year, "bin");
        if (fs.existsSync(binParent)) {
          for (const arch of fs.readdirSync(binParent)) {
            candidates.push(path.join(binParent, arch));
          }
        }
      }
    } catch {
      // ignore
    }
  }

  // Optional Codex managed TeX Live runtime fallback
  const managedRoot = path.join(os.homedir(), ".cache", "codex-runtimes", "codex-texlive");
  if (fs.existsSync(managedRoot)) {
    try {
      for (const entry of fs.readdirSync(managedRoot)) {
        const binParent = path.join(managedRoot, entry, "bin");
        if (fs.existsSync(binParent)) {
          for (const arch of fs.readdirSync(binParent)) {
            candidates.push(path.join(binParent, arch));
          }
        }
      }
    } catch {
      // ignore
    }
  }

  const envPath = process.env.PATH ?? "";
  for (const seg of envPath.split(path.delimiter)) {
    if (seg) candidates.push(seg);
  }

  const seen = new Set<string>();
  const valid: string[] = [];
  for (const dir of candidates) {
    const norm = path.normalize(dir);
    if (!norm || seen.has(norm)) continue;
    seen.add(norm);
    if (fs.existsSync(norm)) {
      valid.push(norm);
    }
  }
  const value = valid.join(path.delimiter);
  cachedSearchPath = { value, ts: now };
  return value;
}

export function whichInPath(cmd: string, searchPath: string): string | null {
  const cacheKey = `${searchPath}\0${cmd}`;
  const now = Date.now();
  const cached = whichCache.get(cacheKey);
  if (cached && now - cached.ts < CACHE_TTL_MS) {
    return cached.value;
  }

  let resolved: string | null = null;
  for (const dir of searchPath.split(path.delimiter)) {
    const full = path.join(dir, cmd);
    try {
      fs.accessSync(full, fs.constants.X_OK);
      const stat = fs.statSync(full);
      if (stat.isFile()) {
        resolved = full;
        break;
      }
    } catch {
      // keep searching
    }
  }
  whichCache.set(cacheKey, { value: resolved, ts: now });
  return resolved;
}

async function getToolVersion(tool: string, binPath: string, searchPath: string): Promise<string | null> {
  if (tool === "biber") return "present";
  const args = tool === "latexmk" ? ["-norc", "-v"] : ["--version"];
  try {
    const { stdout, stderr } = await execFileAsync(binPath, args, {
      env: { ...process.env, PATH: searchPath },
      timeout: 5000,
    });
    const combined = `${stdout}\n${stderr}`;
    for (const line of combined.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (trimmed) return trimmed;
    }
    return null;
  } catch {
    return null;
  }
}

const COMPLEX_TECTONIC_PACKAGES = new Set([
  "asymptote",
  "biblatex",
  "glossaries",
  "imakeidx",
  "luacode",
  "makeidx",
  "minted",
  "pythontex",
  "shellesc",
]);
const COMPLEX_TECTONIC_COMMANDS: Array<[string, RegExp]> = [
  ["\\bibliography", /\\bibliography\s*\{/],
  ["\\addbibresource", /\\addbibresource\s*\{/],
  ["\\makeindex", /\\makeindex\b/],
  ["\\makeglossaries", /\\makeglossaries\b/],
  ["\\tikzexternalize", /\\tikzexternalize\b/],
  ["\\write18", /\\write18\b/],
];

export function findTectonicBinary(searchPath: string): string | null {
  const envPath = process.env.CODEX_TECTONIC_PATH?.trim();
  if (envPath && path.isAbsolute(envPath)) {
    try {
      fs.accessSync(envPath, fs.constants.X_OK);
      if (fs.statSync(envPath).isFile()) {
        return envPath;
      }
    } catch {
      // fall through to PATH search
    }
  }
  return whichInPath("tectonic", searchPath);
}

export function checkTectonicSuitability(rootFile: string): TectonicSuitability {
  const absRoot = path.resolve(rootFile);
  const rootDir = path.dirname(absRoot);
  const reasons: string[] = [];
  const reasonSet = new Set<string>();
  const addReason = (r: string) => {
    if (!reasonSet.has(r)) {
      reasonSet.add(r);
      reasons.push(r);
    }
  };

  const scannedFiles: string[] = [];
  if (!fs.existsSync(absRoot)) {
    return { suitable: false, reasons: ["Root file does not exist"], scannedFiles };
  }

  const rootHead = readTexHeadSafe(absRoot, 16384);
  for (const line of rootHead.split(/\r?\n/).slice(0, 25)) {
    const m = PROGRAM_DIRECTIVE_RE.exec(line);
    if (m) {
      const val = m[1].trim().toLowerCase();
      if (val.includes("pdflatex") || val.includes("xelatex") || val.includes("lualatex")) {
        addReason(`Explicit % !TEX program = ${val}`);
      }
    }
  }

  const projectFiles = discoverProjectFiles(absRoot)
    .filter((f) => f.kind !== "bib")
    .slice(0, 40);
  const files = projectFiles.length > 0 ? projectFiles.map((f) => f.path) : [absRoot];
  const pkgRe = /\\(?:usepackage|RequirePackage)(?:\s*\[[^\]]*\])?\s*\{([^}]+)\}/g;

  for (const fPath of files) {
    const rel = path.relative(rootDir, fPath) || path.basename(fPath);
    scannedFiles.push(rel);
    const raw = readTexSafe(fPath);
    if (!raw) continue;
    const stripped = raw
      .split(/\r?\n/)
      .map((line) => line.replace(/(^|[^\\])%.*$/, "$1"))
      .join("\n");

    pkgRe.lastIndex = 0;
    let pm: RegExpExecArray | null;
    while ((pm = pkgRe.exec(stripped)) !== null) {
      for (const pkgRaw of pm[1].split(",")) {
        const pkg = pkgRaw.trim().toLowerCase();
        if (COMPLEX_TECTONIC_PACKAGES.has(pkg)) {
          addReason(`Uses package '${pkg}' in ${rel}`);
        }
      }
    }

    for (const [label, re] of COMPLEX_TECTONIC_COMMANDS) {
      if (re.test(stripped)) {
        addReason(`Uses command '${label}' in ${rel}`);
      }
    }
  }

  return {
    suitable: reasons.length === 0,
    reasons,
    scannedFiles,
  };
}

export async function detectTeXEnvironment(runSmokeTest = false): Promise<TexEnvironmentInfo> {
  whichCache.clear();
  const searchPath = buildTexSearchPath(true);
  const toolNames = [
    "latexmk",
    "xelatex",
    "pdflatex",
    "lualatex",
    "biber",
    "bibtex",
    "kpsewhich",
    "chktex",
    "synctex",
    "tectonic",
    "pdftoppm",
  ];
  const required = ["latexmk", "pdflatex", "kpsewhich"];
  const recommended = ["xelatex", "lualatex", "biber", "chktex", "synctex"];

  const tools: Record<string, ToolCheck> = {};
  await Promise.all(
    toolNames.map(async (name) => {
      const binPath = name === "tectonic" ? findTectonicBinary(searchPath) : whichInPath(name, searchPath);
      tools[name] = {
        path: binPath,
        version: binPath ? await getToolVersion(name, binPath, searchPath) : null,
      };
    })
  );

  let texmfroot: string | null = null;
  if (tools.kpsewhich?.path) {
    try {
      const { stdout } = await execFileAsync(tools.kpsewhich.path, ["-var-value=TEXMFROOT"], {
        env: { ...process.env, PATH: searchPath },
        timeout: 5000,
      });
      texmfroot = stdout.trim() || null;
    } catch {
      texmfroot = null;
    }
  }

  const missingRequired = required.filter((t) => !tools[t]?.path);
  const missingRecommended = recommended.filter((t) => !tools[t]?.path);
  const activeBinDir =
    tools.xelatex?.path
      ? path.dirname(tools.xelatex.path)
      : tools.pdflatex?.path
      ? path.dirname(tools.pdflatex.path)
      : tools.tectonic?.path
      ? path.dirname(tools.tectonic.path)
      : null;

  let status: "ready" | "partial" | "missing" = "missing";
  if (missingRequired.length === 0 || tools.tectonic?.path) {
    status = "ready";
  } else if (Object.values(tools).some((t) => t.path !== null)) {
    status = "partial";
  }

  const info: TexEnvironmentInfo = {
    status,
    searchPath,
    activeBinDir,
    texmfroot,
    tools,
    missingRequired,
    missingRecommended,
  };

  if (runSmokeTest) {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "latex-studio-smoke-"));
    try {
      const texFile = path.join(tmpDir, "smoke.tex");
      fs.writeFileSync(
        texFile,
        "\\documentclass{article}\n\\usepackage{amsmath}\n\\begin{document}\nLaTeX Studio smoke test: $E=mc^2$.\n\\end{document}\n",
        "utf8"
      );
      const engine: TexEngine = tools.xelatex?.path
        ? "xelatex"
        : tools.pdflatex?.path
        ? "pdflatex"
        : tools.tectonic?.path
        ? "tectonic"
        : "pdflatex";
      const res = await compileLatex({ texFile, engine, runChktex: false });
      info.smokeTest = {
        attempted: true,
        passed: res.ok,
        engine: res.engine,
        log: res.ok ? undefined : res.logTail,
      };
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  return info;
}

function readTexSafe(filePath: string): string {
  try {
    return fs.readFileSync(filePath, "utf8");
  } catch {
    return "";
  }
}

function readTexHeadSafe(filePath: string, maxBytes = 16384): string {
  try {
    const fd = fs.openSync(filePath, "r");
    try {
      const buf = Buffer.allocUnsafe(maxBytes);
      const bytesRead = fs.readSync(fd, buf, 0, maxBytes, 0);
      return buf.subarray(0, bytesRead).toString("utf8");
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return "";
  }
}

export function resolveTexRoot(inputTexFile: string): string {
  const abs = path.resolve(inputTexFile);
  if (!fs.existsSync(abs)) return abs;

  const head = readTexHeadSafe(abs, 16384);
  const topLines = head.split(/\r?\n/).slice(0, 30);

  // 1. % !TEX root = ...
  for (const line of topLines) {
    const m = ROOT_DIRECTIVE_RE.exec(line);
    if (m) {
      const candidate = path.resolve(path.dirname(abs), m[1].trim());
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        return candidate;
      }
    }
  }

  // 2. \documentclass[../../main_en.tex]{subfiles}
  const subfileMatch = SUBFILES_CLASS_RE.exec(head.slice(0, 2000));
  if (subfileMatch) {
    let rawRoot = subfileMatch[1].trim();
    if (!rawRoot.endsWith(".tex")) rawRoot += ".tex";
    const candidate = path.resolve(path.dirname(abs), rawRoot);
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      return candidate;
    }
  }

  // 3. Own \documentclass (non-subfiles)
  let docClassMatch = DOC_CLASS_RE.exec(head);
  if (!docClassMatch) {
    try {
      if (fs.statSync(abs).size > 16384) {
        docClassMatch = DOC_CLASS_RE.exec(readTexSafe(abs));
      }
    } catch {
      // ignore
    }
  }
  if (docClassMatch && docClassMatch[1].trim() !== "subfiles") {
    return abs;
  }

  // 4. Search parent directories (up to 3 levels) for a root main*.tex or \documentclass file
  let curDir = path.dirname(abs);
  for (let depth = 0; depth < 3; depth++) {
    try {
      const entries = fs.readdirSync(curDir).filter((f) => f.endsWith(".tex")).sort();
      const prioritized = [
        ...entries.filter((f) => /^main/i.test(f)),
        ...entries.filter((f) => !/^main/i.test(f)),
      ];
      for (const name of prioritized) {
        const cand = path.join(curDir, name);
        if (cand === abs) continue;
        const t = readTexHeadSafe(cand, 8192);
        const dc = DOC_CLASS_RE.exec(t);
        if (dc && dc[1].trim() !== "subfiles") {
          return cand;
        }
      }
    } catch {
      // ignore
    }
    const parent = path.dirname(curDir);
    if (parent === curDir) break;
    curDir = parent;
  }

  return abs;
}

export function discoverProjectFiles(rootFile: string): ProjectFileItem[] {
  const absRoot = path.resolve(rootFile);
  const rootDir = path.dirname(absRoot);
  const visited = new Set<string>();
  const ordered: ProjectFileItem[] = [];

  function walk(filePath: string, kind: ProjectFileItem["kind"]) {
    const resolved = path.resolve(filePath);
    if (visited.has(resolved) || ordered.length >= 120) return;
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) return;
    visited.add(resolved);

    const stat = fs.statSync(resolved);
    ordered.push({
      path: resolved,
      relPath: path.relative(rootDir, resolved) || path.basename(resolved),
      kind,
      mtimeMs: stat.mtimeMs,
    });

    if (kind === "bib") return;
    const text = readTexSafe(resolved);
    // Strip single-line % comments (naive but safe for \% escape)
    const stripped = text
      .split(/\r?\n/)
      .map((line) => line.replace(/(^|[^\\])%.*$/, "$1"))
      .join("\n");

    const fileDir = path.dirname(resolved);
    REF_FILE_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = REF_FILE_RE.exec(stripped)) !== null) {
      const cmd = m[1];
      const rawArgs = m[2].split(",").map((s) => s.trim()).filter(Boolean);
      for (const raw of rawArgs) {
        if (raw.includes("\\") || raw.startsWith("|")) continue;
        const isBib = cmd === "bibliography" || cmd === "addbibresource";
        const ext = isBib ? ".bib" : ".tex";
        const candidates = [
          path.resolve(rootDir, raw),
          path.resolve(rootDir, raw.endsWith(ext) ? raw : raw + ext),
          path.resolve(fileDir, raw),
          path.resolve(fileDir, raw.endsWith(ext) ? raw : raw + ext),
        ];
        for (const cand of candidates) {
          if (fs.existsSync(cand) && fs.statSync(cand).isFile()) {
            const childKind: ProjectFileItem["kind"] = isBib
              ? "bib"
              : cmd === "subfile"
              ? "subfile"
              : "input";
            walk(cand, childKind);
            break;
          }
        }
      }
    }
  }

  walk(absRoot, "root");
  return ordered;
}

export function detectPreferredEngine(
  rootFile: string,
  precomputedFiles?: ProjectFileItem[]
): "xelatex" | "pdflatex" | "lualatex" | "tectonic" {
  const absRoot = path.resolve(rootFile);
  const rootText = readTexHeadSafe(absRoot, 16384);

  // 1. % !TEX program = ...
  for (const line of rootText.split(/\r?\n/).slice(0, 25)) {
    const m = PROGRAM_DIRECTIVE_RE.exec(line);
    if (m) {
      const val = m[1].trim().toLowerCase();
      if (val.includes("xelatex")) return "xelatex";
      if (val.includes("lualatex")) return "lualatex";
      if (val.includes("pdflatex")) return "pdflatex";
      if (val.includes("tectonic")) return "tectonic";
    }
  }

  // 2. Check root + immediate preamble inputs for xelatex-only packages
  const filesToScan = (precomputedFiles ?? discoverProjectFiles(absRoot)).slice(0, 6);
  for (const f of filesToScan) {
    const content = readTexHeadSafe(f.path, 16384);
    if (XELATEX_HINT_RE.test(content)) {
      return "xelatex";
    }
  }

  return "pdflatex";
}

export function discoverRootTexFiles(directories: string[]): Array<{ path: string; name: string; dir: string; mtimeMs: number }> {
  const results: Array<{ path: string; name: string; dir: string; mtimeMs: number }> = [];
  const seen = new Set<string>();
  const skipDirs = new Set([".git", "node_modules", "build", "dist", ".venv", "__pycache__", "_minted"]);

  function scan(dir: string, depth: number) {
    if (depth > 4 || results.length >= 60) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name.startsWith(".") || skipDirs.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        scan(full, depth + 1);
      } else if (entry.isFile() && entry.name.endsWith(".tex")) {
        const resolved = path.resolve(full);
        if (seen.has(resolved)) continue;
        seen.add(resolved);
        const head = readTexHeadSafe(resolved, 4096);
        const dc = DOC_CLASS_RE.exec(head);
        if (dc && dc[1].trim() !== "subfiles") {
          const stat = fs.statSync(resolved);
          results.push({
            path: resolved,
            name: entry.name,
            dir: path.dirname(resolved),
            mtimeMs: stat.mtimeMs,
          });
        }
      }
    }
  }

  for (const dir of directories) {
    if (dir && fs.existsSync(dir)) scan(dir, 0);
  }

  results.sort((a, b) => {
    const aMain = /^main/i.test(a.name) ? 1 : 0;
    const bMain = /^main/i.test(b.name) ? 1 : 0;
    if (aMain !== bMain) return bMain - aMain;
    return b.mtimeMs - a.mtimeMs;
  });

  return results;
}

const TREE_SKIP_DIRS = new Set(["node_modules", "__pycache__", "dist"]);
const TREE_EDITABLE_EXTS = new Set([".tex", ".bib", ".cls", ".sty", ".dtx", ".ins", ".md", ".txt", ".cfg"]);
const TREE_KEEP_EXTS = new Set([
  ...TREE_EDITABLE_EXTS,
  ".py",
  ".sh",
  ".js",
  ".ts",
  ".json",
  ".yaml",
  ".yml",
  ".toml",
  ".csv",
  ".pdf",
  ".png",
  ".jpg",
  ".jpeg",
  ".svg",
  ".eps",
]);
const TREE_IGNORE_EXTS = new Set([
  ".aux",
  ".log",
  ".out",
  ".toc",
  ".lof",
  ".lot",
  ".fls",
  ".fdb_latexmk",
  ".xdv",
  ".bbl",
  ".blg",
  ".bcf",
  ".xml",
  ".thm",
  ".nav",
  ".snm",
  ".vrb",
  ".dvi",
  ".idx",
  ".ilg",
  ".ind",
  ".glo",
  ".gls",
  ".glg",
]);

export function buildWorkspaceTree(
  workspaceDir: string,
  options?: { includeAll?: boolean }
): WorkspaceTreeNode | null {
  const absRoot = path.resolve(workspaceDir);
  if (!fs.existsSync(absRoot) || !fs.statSync(absRoot).isDirectory()) {
    return null;
  }

  const includeAll = Boolean(options?.includeAll);
  const MAX_DEPTH = 6;
  const MAX_NODES = includeAll ? 600 : 400;
  let count = 0;

  function walk(dirPath: string, depth: number): WorkspaceTreeNode | null {
    if (count >= MAX_NODES) return null;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dirPath, { withFileTypes: true });
    } catch {
      return null;
    }

    const dirs: WorkspaceTreeNode[] = [];
    const files: WorkspaceTreeNode[] = [];

    for (const entry of entries) {
      if (count >= MAX_NODES) break;
      const name = entry.name;
      if (name === ".git" || name === ".DS_Store") continue;
      if (!includeAll && name.startsWith(".")) continue;
      if (entry.isDirectory()) {
        if (TREE_SKIP_DIRS.has(name) || (!includeAll && name.startsWith("_minted"))) continue;
        if (depth >= MAX_DEPTH) continue;
        const child = walk(path.join(dirPath, name), depth + 1);
        if (child && child.children && (includeAll || child.children.length > 0)) {
          dirs.push(child);
        }
      } else if (entry.isFile()) {
        const lower = name.toLowerCase();
        const ext = path.extname(lower);
        if (!includeAll) {
          if (lower.endsWith(".synctex.gz") || lower.endsWith(".run.xml")) continue;
          if (TREE_IGNORE_EXTS.has(ext) || !TREE_KEEP_EXTS.has(ext)) continue;
        }
        const full = path.join(dirPath, name);
        count++;
        files.push({
          name,
          path: full,
          relPath: path.relative(absRoot, full) || name,
          type: "file",
          ext,
          editable: TREE_EDITABLE_EXTS.has(ext),
        });
      }
    }

    dirs.sort((a, b) => a.name.localeCompare(b.name));
    files.sort((a, b) => {
      const aMain = /^main.*\.tex$/i.test(a.name) ? 0 : 1;
      const bMain = /^main.*\.tex$/i.test(b.name) ? 0 : 1;
      if (aMain !== bMain) return aMain - bMain;
      return a.name.localeCompare(b.name);
    });

    const children = [...dirs, ...files];
    if (depth > 0 && !includeAll && children.length === 0) return null;

    count++;
    return {
      name: path.basename(absRoot === dirPath ? absRoot : dirPath) || dirPath,
      path: dirPath,
      relPath: path.relative(absRoot, dirPath) || ".",
      type: "dir",
      children,
    };
  }

  return walk(absRoot, 0);
}

export function parseLatexOutput(
  output: string,
  rootFile: string
): { errors: DiagnosticItem[]; warnings: DiagnosticItem[] } {
  const absRoot = path.resolve(rootFile);
  const rootDir = path.dirname(absRoot);
  const errors: DiagnosticItem[] = [];
  const warnings: DiagnosticItem[] = [];
  const seen = new Set<string>();

  const lines = output.split(/\r?\n/);
  const fileLineErrorRe = /^((?:\.?\/|\/|[A-Za-z]:\\)[^\n:]+\.tex):(\d+):\s*(.+)$/;
  const warningLineRe = /^(LaTeX|Package\s+\S+|Class\s+\S+)\s+Warning:\s*(.+)$/;
  const inputLineRe = /\bon input line\s+(\d+)\b/;
  const overfullRe = /^(Overfull|Underfull)\s+\\[hv]box\s+\([^)]+\).+?lines?\s+(\d+)(?:--(\d+))?/;
  const fileExtCheckRe = /\.(tex|cls|sty|bib|bbl|def|cfg|fd|clo|aux|out|toc)$/i;

  const fileStack: Array<{ file: string; depth: number }> = [{ file: absRoot, depth: 0 }];
  let parenDepth = 0;

  const currentTexFile = (): string => {
    for (let k = fileStack.length - 1; k >= 0; k--) {
      if (fileStack[k].file.toLowerCase().endsWith(".tex")) {
        return fileStack[k].file;
      }
    }
    return absRoot;
  };

  const resolveLogFileCandidate = (rawToken: string): string | null => {
    const cleaned = rawToken.trim().replace(/^["']|["']$/g, "");
    if (!cleaned || cleaned.length > 512) return null;
    if (!fileExtCheckRe.test(cleaned)) {
      if (/^(\.?\/|\/|[A-Za-z]:\\)/.test(cleaned)) {
        const withTex = path.resolve(rootDir, `${cleaned}.tex`);
        if (fs.existsSync(withTex)) return withTex;
      }
      return null;
    }
    const candidate = path.resolve(rootDir, cleaned);
    if (fs.existsSync(candidate)) return candidate;
    return null;
  };

  const updateFileStack = (line: string) => {
    // Skip lines that are clearly diagnostic messages with parentheses (e.g. Overfull \hbox (12pt too wide))
    if (/^(Overfull|Underfull)\s+\\[hv]box\b/.test(line)) return;
    for (let cIdx = 0; cIdx < line.length; cIdx++) {
      const ch = line[cIdx];
      if (ch === "(") {
        parenDepth++;
        const rest = line.slice(cIdx + 1);
        const fileStart = /^(?:\.?\/|\/|[A-Za-z]:\\)[^\s()]+/.exec(rest);
        if (fileStart) {
          const resolved = resolveLogFileCandidate(fileStart[0]);
          if (resolved) {
            fileStack.push({ file: resolved, depth: parenDepth });
            cIdx += fileStart[0].length;
          }
        }
      } else if (ch === ")") {
        while (fileStack.length > 1 && fileStack[fileStack.length - 1].depth >= parenDepth) {
          fileStack.pop();
        }
        parenDepth = Math.max(0, parenDepth - 1);
      }
    }
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    // 1. -file-line-error format
    const fle = fileLineErrorRe.exec(line);
    if (fle) {
      const absFile = path.resolve(rootDir, fle[1]);
      const lineNum = parseInt(fle[2], 10);
      const msg = fle[3].trim();
      const key = `E:${absFile}:${lineNum}:${msg}`;
      if (!seen.has(key)) {
        seen.add(key);
        errors.push({
          severity: "error",
          file: absFile,
          relFile: path.relative(rootDir, absFile) || path.basename(absFile),
          line: Number.isFinite(lineNum) ? lineNum : null,
          message: msg,
          source: "tex",
        });
      }
      updateFileStack(line);
      continue;
    }

    // 2. Classic "! Error" format
    if (line.startsWith("! ")) {
      const activeFile = currentTexFile();
      const msg = line.slice(2).trim();
      let lineNum: number | null = null;
      for (let j = i + 1; j < Math.min(i + 6, lines.length); j++) {
        const lm = /^l\.(\d+)\b/.exec(lines[j]);
        if (lm) {
          lineNum = parseInt(lm[1], 10);
          break;
        }
      }
      const key = `E:${activeFile}:${lineNum}:${msg}`;
      if (!seen.has(key)) {
        seen.add(key);
        errors.push({
          severity: "error",
          file: activeFile,
          relFile: path.relative(rootDir, activeFile) || path.basename(activeFile),
          line: lineNum,
          message: msg,
          source: "tex",
        });
      }
      continue;
    }

    // 3. Warnings (join wrapped continuation lines)
    const wm = warningLineRe.exec(line);
    if (wm) {
      const activeFile = currentTexFile();
      const kindLabel = wm[1];
      let fullBody = wm[2].trim();
      let consumed = 0;
      const pkgShort = kindLabel.startsWith("Package ")
        ? kindLabel.slice(8).trim()
        : kindLabel.startsWith("Class ")
        ? kindLabel.slice(6).trim()
        : "";
      for (let j = i + 1; j < Math.min(i + 5, lines.length); j++) {
        const nextLine = lines[j];
        if (!nextLine.trim()) break;
        if (
          warningLineRe.test(nextLine) ||
          fileLineErrorRe.test(nextLine) ||
          nextLine.startsWith("! ") ||
          overfullRe.test(nextLine)
        ) {
          break;
        }
        const isCont =
          /^\s+/.test(nextLine) ||
          (pkgShort && nextLine.startsWith(`(${pkgShort})`)) ||
          /^\([A-Za-z0-9_-]+\)\s/.test(nextLine);
        if (!isCont) break;
        const contClean = nextLine.replace(/^\([A-Za-z0-9_-]+\)\s*/, "").trim();
        if (contClean) fullBody += ` ${contClean}`;
        consumed++;
      }
      i += consumed;
      const lm = inputLineRe.exec(fullBody);
      const lineNum = lm ? parseInt(lm[1], 10) : null;
      const cleanedBody = fullBody.replace(/\.$/, "").trim();
      const msg = `${kindLabel}: ${cleanedBody}`;
      const key = `W:${activeFile}:${lineNum}:${msg}`;
      if (!seen.has(key) && warnings.length < 40) {
        seen.add(key);
        warnings.push({
          severity: "warning",
          file: activeFile,
          relFile: path.relative(rootDir, activeFile) || path.basename(activeFile),
          line: lineNum,
          message: msg,
          source: "tex",
        });
      }
      continue;
    }

    const om = overfullRe.exec(line);
    if (om && warnings.length < 40) {
      const activeFile = currentTexFile();
      const lineNum = parseInt(om[2], 10);
      const key = `O:${activeFile}:${lineNum}:${line}`;
      if (!seen.has(key)) {
        seen.add(key);
        warnings.push({
          severity: "warning",
          file: activeFile,
          relFile: path.relative(rootDir, activeFile) || path.basename(activeFile),
          line: Number.isFinite(lineNum) ? lineNum : null,
          message: line.trim(),
          source: "tex",
        });
      }
      continue;
    }

    updateFileStack(line);
  }

  return { errors, warnings };
}

export async function runChktex(texFile: string, rootDir: string, searchPath: string): Promise<DiagnosticItem[]> {
  const chktexPath = whichInPath("chktex", searchPath);
  if (!chktexPath) return [];
  try {
    const { stdout } = await execFileAsync(
      chktexPath,
      ["-q", "-n1", "-n8", "-n24", "-n36", "-f", "%f|%l|%c|%k|%n|%m\n", texFile],
      {
        cwd: rootDir,
        env: { ...process.env, PATH: searchPath },
        timeout: 10000,
      }
    );
    const items: DiagnosticItem[] = [];
    for (const raw of stdout.split(/\r?\n/)) {
      if (!raw.trim()) continue;
      const parts = raw.split("|");
      if (parts.length < 6) continue;
      const [file, lineStr, colStr, kind, num, ...rest] = parts;
      const absFile = path.resolve(rootDir, file);
      items.push({
        severity: kind.toLowerCase().includes("error") ? "error" : "warning",
        file: absFile,
        relFile: path.relative(rootDir, absFile) || path.basename(absFile),
        line: parseInt(lineStr, 10) || null,
        column: parseInt(colStr, 10) || null,
        message: `[ChkTeX #${num}] ${rest.join("|").trim()}`,
        source: "chktex",
      });
    }
    return items.slice(0, 30);
  } catch (err: unknown) {
    // chktex returns non-zero when warnings exist; stdout still has lines
    const e = err as { stdout?: string };
    if (e?.stdout) {
      const items: DiagnosticItem[] = [];
      for (const raw of e.stdout.split(/\r?\n/)) {
        if (!raw.trim()) continue;
        const parts = raw.split("|");
        if (parts.length < 6) continue;
        const [file, lineStr, colStr, kind, num, ...rest] = parts;
        const absFile = path.resolve(rootDir, file);
        items.push({
          severity: kind.toLowerCase().includes("error") ? "error" : "warning",
          file: absFile,
          relFile: path.relative(rootDir, absFile) || path.basename(absFile),
          line: parseInt(lineStr, 10) || null,
          column: parseInt(colStr, 10) || null,
          message: `[ChkTeX #${num}] ${rest.join("|").trim()}`,
          source: "chktex",
        });
      }
      return items.slice(0, 30);
    }
    return [];
  }
}

function runCommandStreaming(
  command: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  timeoutMs = 120_000
): Promise<{ exitCode: number; output: string }> {
  return new Promise((resolve) => {
    const child = spawn(command, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    const MAX_OUT = 250_000;
    let chunks: string[] = [];
    let totalLen = 0;
    const append = (chunk: Buffer) => {
      const str = chunk.toString("utf8");
      chunks.push(str);
      totalLen += str.length;
      if (totalLen > MAX_OUT * 1.5) {
        const joined = chunks.join("").slice(-MAX_OUT);
        chunks = [joined];
        totalLen = joined.length;
      }
    };
    child.stdout.on("data", append);
    child.stderr.on("data", append);

    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);

    child.on("close", (code) => {
      clearTimeout(timer);
      let output = chunks.join("");
      if (output.length > MAX_OUT) output = output.slice(-MAX_OUT);
      if (timedOut) {
        output += "\n[LaTeX Studio] Compilation timed out after 120s.\n";
      }
      resolve({ exitCode: code ?? 1, output });
    });

    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({ exitCode: 127, output: String(err) });
    });
  });
}

export async function compileLatex(options: {
  texFile: string;
  engine?: TexEngine;
  outputDir?: string;
  runChktex?: boolean;
}): Promise<CompileResult> {
  const start = Date.now();
  const rootFile = resolveTexRoot(options.texFile);
  const rootDir = path.dirname(rootFile);
  const stem = path.basename(rootFile, path.extname(rootFile));
  const outDir = options.outputDir ? path.resolve(options.outputDir) : rootDir;
  if (!fs.existsSync(outDir)) {
    fs.mkdirSync(outDir, { recursive: true });
  }

  const pdfPath = path.join(outDir, `${stem}.pdf`);
  const synctexGzPath = path.join(outDir, `${stem}.synctex.gz`);
  const synctexPlainPath = path.join(outDir, `${stem}.synctex`);
  const searchPath = buildTexSearchPath();

  const requestedEngine = options.engine ?? "auto";
  const resolvedEngine =
    requestedEngine === "auto" ? detectPreferredEngine(rootFile) : requestedEngine;

  const latexmkBin = whichInPath("latexmk", searchPath);
  const engineBin = resolvedEngine === "tectonic" ? null : whichInPath(resolvedEngine, searchPath);
  const tectonicBin = findTectonicBinary(searchPath);
  const attempts: CompileAttempt[] = [];
  let tectonicSuitability: TectonicSuitability | undefined;

  let compiler: CompileResult["compiler"] = "none";
  let cmd: string[] = [];

  const buildTectonicCmd = (bin: string): string[] => [
    bin,
    "-X",
    "compile",
    "--outdir",
    outDir,
    "--outfmt",
    "pdf",
    "--synctex",
    "--print",
    "--untrusted",
    path.basename(rootFile),
  ];

  const buildLatexmkCmd = (bin: string, eng: string): string[] => {
    const engineFlag =
      eng === "xelatex" ? "-xelatex" : eng === "lualatex" ? "-lualatex" : "-pdf";
    const c = [
      bin,
      "-norc",
      engineFlag,
      "-file-line-error",
      "-interaction=nonstopmode",
      "-halt-on-error",
      "-synctex=1",
    ];
    if (outDir !== rootDir) {
      c.push(`-outdir=${outDir}`);
    }
    c.push(path.basename(rootFile));
    return c;
  };

  const buildDirectCmd = (bin: string): string[] => {
    const c = [
      bin,
      "-file-line-error",
      "-interaction=nonstopmode",
      "-halt-on-error",
      "-synctex=1",
    ];
    if (outDir !== rootDir) {
      c.push(`-output-directory=${outDir}`);
    }
    c.push(path.basename(rootFile));
    return c;
  };

  if (resolvedEngine === "tectonic" && tectonicBin) {
    tectonicSuitability = checkTectonicSuitability(rootFile);
    compiler = "tectonic";
    cmd = buildTectonicCmd(tectonicBin);
  } else if (latexmkBin && engineBin && resolvedEngine !== "tectonic") {
    compiler = "latexmk";
    cmd = buildLatexmkCmd(latexmkBin, resolvedEngine);
    if (requestedEngine === "auto" && tectonicBin) {
      attempts.push({
        compiler: "tectonic",
        engine: "tectonic",
        skipped: true,
        skipReason: "TeX Live was attempted",
      });
    }
  } else if (engineBin && resolvedEngine !== "tectonic") {
    compiler = "direct";
    cmd = buildDirectCmd(engineBin);
    if (requestedEngine === "auto" && tectonicBin) {
      attempts.push({
        compiler: "tectonic",
        engine: "tectonic",
        skipped: true,
        skipReason: "TeX Live was attempted",
      });
    }
  } else if (tectonicBin) {
    tectonicSuitability = checkTectonicSuitability(rootFile);
    compiler = "tectonic";
    cmd = buildTectonicCmd(tectonicBin);
  }

  if (compiler === "none") {
    return {
      ok: false,
      preservedPreviousPdf: false,
      rootFile,
      pdfPath,
      pdfExists: fs.existsSync(pdfPath),
      pdfMtimeMs: fs.existsSync(pdfPath) ? fs.statSync(pdfPath).mtimeMs : null,
      pdfSize: fs.existsSync(pdfPath) ? fs.statSync(pdfPath).size : null,
      synctexExists: resolveSynctexPath(pdfPath) !== null,
      compiler: "none",
      engine: resolvedEngine,
      command: [],
      exitCode: 127,
      durationMs: Date.now() - start,
      errors: [
        {
          severity: "error",
          file: rootFile,
          relFile: path.basename(rootFile),
          line: null,
          message: `No usable TeX compiler found for engine '${resolvedEngine}'. Run latex_doctor to inspect TeX Live / Tectonic.`,
          source: "tex",
        },
      ],
      warnings: [],
      logTail: "",
      attempts,
      tectonicSuitability,
    };
  }

  // Backup existing good PDF & synctex so preview stays alive if compilation fails!
  const backupDir = fs.mkdtempSync(path.join(os.tmpdir(), "latex-studio-bak-"));
  const hadPdf = fs.existsSync(pdfPath);
  const hadSyncGz = fs.existsSync(synctexGzPath);
  const hadSyncPlain = fs.existsSync(synctexPlainPath);
  const backupPdf = path.join(backupDir, "prev.pdf");
  const backupSyncGz = path.join(backupDir, "prev.synctex.gz");
  const backupSyncPlain = path.join(backupDir, "prev.synctex");
  try {
    if (hadPdf) fs.copyFileSync(pdfPath, backupPdf);
    if (hadSyncGz) fs.copyFileSync(synctexGzPath, backupSyncGz);
    if (hadSyncPlain) fs.copyFileSync(synctexPlainPath, backupSyncPlain);

    const runEnv: NodeJS.ProcessEnv =
      compiler === "tectonic"
        ? { ...process.env, PATH: searchPath, TECTONIC_UNTRUSTED_MODE: "1" }
        : { ...process.env, PATH: searchPath };

    let { exitCode, output } = await runCommandStreaming(
      cmd[0],
      cmd.slice(1),
      rootDir,
      runEnv
    );

    if (
      compiler === "direct" &&
      exitCode === 0 &&
      /Rerun to get cross-references right|Label\(s\) may have changed|Please rerun/i.test(output)
    ) {
      const pass2 = await runCommandStreaming(cmd[0], cmd.slice(1), rootDir, runEnv);
      exitCode = pass2.exitCode;
      output = `${output}\n--- [LaTeX Studio] Auto second pass ---\n${pass2.output}`;
    }

    const succeeded = exitCode === 0 && fs.existsSync(pdfPath);
    attempts.unshift({
      compiler,
      engine: compiler === "tectonic" ? "tectonic" : resolvedEngine,
      skipped: false,
      command: cmd,
      exitCode,
      pdfExists: succeeded,
    });

    let preservedPreviousPdf = false;
    if (!succeeded && hadPdf) {
      try {
        fs.copyFileSync(backupPdf, pdfPath);
        if (hadSyncGz) fs.copyFileSync(backupSyncGz, synctexGzPath);
        if (hadSyncPlain) fs.copyFileSync(backupSyncPlain, synctexPlainPath);
        preservedPreviousPdf = true;
      } catch {
        // ignore restore error
      }
    }

    const parsed = parseLatexOutput(output, rootFile);
    if (!succeeded && parsed.errors.length === 0) {
      parsed.errors.push({
        severity: "error",
        file: rootFile,
        relFile: path.basename(rootFile),
        line: null,
        message: `Compilation exited with code ${exitCode}. See build log for details.`,
        source: "tex",
      });
    }

    let warnings = parsed.warnings;
    if (options.runChktex) {
      const lint = await runChktex(options.texFile, rootDir, searchPath);
      warnings = [...warnings, ...lint];
    }

    const pdfExists = fs.existsSync(pdfPath);
    const pdfStat = pdfExists ? fs.statSync(pdfPath) : null;

    return {
      ok: succeeded,
      preservedPreviousPdf,
      rootFile,
      pdfPath,
      pdfExists,
      pdfMtimeMs: pdfStat ? pdfStat.mtimeMs : null,
      pdfSize: pdfStat ? pdfStat.size : null,
      synctexExists: resolveSynctexPath(pdfPath) !== null,
      compiler,
      engine: compiler === "tectonic" ? "tectonic" : resolvedEngine,
      command: cmd,
      exitCode,
      durationMs: Date.now() - start,
      errors: parsed.errors,
      warnings,
      logTail: output.slice(-8000),
      attempts,
      tectonicSuitability,
    };
  } finally {
    fs.rmSync(backupDir, { recursive: true, force: true });
  }
}
