import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  registerAppResource,
  registerAppTool,
  RESOURCE_MIME_TYPE,
} from "@modelcontextprotocol/ext-apps/server";
import { z } from "zod";
import {
  buildWorkspaceTree,
  compileLatex,
  detectPreferredEngine,
  detectTeXEnvironment,
  discoverProjectFiles,
  discoverRootTexFiles,
  resolveTexRoot,
  type CompileResult,
  type TexEngine,
  type WorkspaceTreeNode,
} from "./tex_engine.js";
import { resolveSynctexPath, synctexForward, synctexReverse } from "./synctex.js";
import {
  buildTranslationState,
  getStaleTranslationHint,
  getTranslationRevisionFast,
  getTranslationTasks,
  saveTranslations,
  setTranslationPrefs,
  type TranslationScope,
} from "./translation.js";

const APP_URI = "ui://latex-studio/app.html";
const __dirname = path.dirname(fileURLToPath(import.meta.url));

function parseDataDir(): string {
  for (const arg of process.argv.slice(2)) {
    if (arg.startsWith("--data-dir=")) {
      const val = arg.slice("--data-dir=".length).trim();
      if (val) return path.resolve(val);
    }
  }
  return path.join(os.homedir(), ".gemini", "config", "plugins", "latex-studio", ".data");
}

const DATA_DIR = parseDataDir();
const STATE_PATH = path.join(DATA_DIR, "state.json");

interface NormalizedRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

type CommentStatus = "draft" | "sent" | "resolved";

interface QuoteRecord {
  id: string;
  source: "tex" | "pdf";
  file: string;
  relFile: string;
  startLine?: number;
  endLine?: number;
  page?: number;
  rects?: NormalizedRect[];
  selectedText: string;
  comment?: string;
  status?: CommentStatus;
  createdAt: number;
  sentAt?: number;
}

interface PersistedState {
  lastWorkspaceDir?: string;
  lastRootFile?: string;
  lastActiveFile?: string;
  recentProjects: string[];
  quotesByRoot: Record<string, QuoteRecord[]>;
}

function loadState(): PersistedState {
  try {
    if (fs.existsSync(STATE_PATH)) {
      const raw = JSON.parse(fs.readFileSync(STATE_PATH, "utf8")) as Partial<PersistedState>;
      return {
        lastWorkspaceDir: raw.lastWorkspaceDir,
        lastRootFile: raw.lastRootFile,
        lastActiveFile: raw.lastActiveFile,
        recentProjects: Array.isArray(raw.recentProjects) ? raw.recentProjects : [],
        quotesByRoot: raw.quotesByRoot && typeof raw.quotesByRoot === "object" ? raw.quotesByRoot : {},
      };
    }
  } catch {
    // ignore corrupt state
  }
  return { recentProjects: [], quotesByRoot: {} };
}

function saveState(state: PersistedState): void {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(STATE_PATH, JSON.stringify(state, null, 2), "utf8");
  } catch {
    // ignore write failures
  }
}

function resolveInputPath(rawPath: string): string {
  return path.resolve(rawPath.trim().replace(/^~(?=\/|$)/, os.homedir()));
}

function isInsideDir(childPath: string, parentDir: string): boolean {
  const rel = path.relative(path.resolve(parentDir), path.resolve(childPath));
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function statSafe(p: string): fs.Stats | null {
  try {
    return fs.statSync(p);
  } catch {
    return null;
  }
}

function recordRecentProject(
  rootFile: string | null,
  activeFile?: string | null,
  workspaceDir?: string | null,
  existingState?: PersistedState
): PersistedState {
  const state = existingState ?? loadState();
  if (workspaceDir) state.lastWorkspaceDir = path.resolve(workspaceDir);
  if (rootFile) {
    state.lastRootFile = rootFile;
    state.recentProjects = [
      rootFile,
      ...state.recentProjects.filter((p) => p !== rootFile && fs.existsSync(p)),
    ].slice(0, 12);
  }
  if (activeFile) state.lastActiveFile = activeFile;
  saveState(state);
  return state;
}

let cachedHtmlPath: string | null = null;
let cachedHtmlMtimeMs = -1;
let cachedHtmlText = "";

function readAppHtmlCached(): string {
  const htmlPath = resolveAppHtmlPath();
  const stat = statSafe(htmlPath);
  if (stat && htmlPath === cachedHtmlPath && stat.mtimeMs === cachedHtmlMtimeMs && cachedHtmlText) {
    return cachedHtmlText;
  }
  const html = fs.readFileSync(htmlPath, "utf8");
  cachedHtmlPath = htmlPath;
  cachedHtmlMtimeMs = stat ? stat.mtimeMs : Date.now();
  cachedHtmlText = html;
  return html;
}

function resolveAppHtmlPath(): string {
  const envPath = process.env.LATEX_STUDIO_APP_HTML;
  if (envPath && fs.existsSync(envPath)) return envPath;
  const indexPath = path.resolve(__dirname, "index.html");
  if (fs.existsSync(indexPath)) return indexPath;
  const distPath = path.resolve(__dirname, "app.html");
  if (fs.existsSync(distPath)) return distPath;
  return path.resolve(__dirname, "..", "dist", "index.html");
}

function uriToFsPath(uri: string): string | null {
  try {
    if (uri.startsWith("file://")) {
      return fileURLToPath(uri);
    }
    return path.resolve(uri);
  } catch {
    return null;
  }
}

async function getWorkspaceDirs(server: McpServer): Promise<string[]> {
  const dirs: string[] = [];
  try {
    const clientCaps = server.server.getClientCapabilities();
    if (clientCaps?.roots) {
      const res = await Promise.race([
        server.server.listRoots(),
        new Promise<null>((resolve) => setTimeout(() => resolve(null), 1500)),
      ]);
      if (res?.roots) {
        for (const root of res.roots) {
          const fsPath = uriToFsPath(root.uri);
          if (fsPath && fs.existsSync(fsPath)) dirs.push(fsPath);
        }
      }
    }
  } catch {
    // client may not support roots/list
  }
  const cwd = process.cwd();
  if (
    cwd &&
    !cwd.includes(`${path.sep}.gemini${path.sep}config${path.sep}plugins${path.sep}`) &&
    fs.existsSync(cwd)
  ) {
    dirs.push(cwd);
  }
  return Array.from(new Set(dirs));
}

function buildStudioPayload(options: {
  workspaceDir?: string | null;
  rootFile: string | null;
  activeFile: string | null;
  jumpLine?: number | null;
  discoveredRoots: Array<{ path: string; name: string; dir: string; mtimeMs: number }>;
  compileResult?: CompileResult | null;
}) {
  const state = loadState();
  const wsStat = options.workspaceDir ? statSafe(options.workspaceDir) : null;
  const rootStat = options.rootFile ? statSafe(options.rootFile) : null;
  const resolvedWorkspace =
    wsStat && wsStat.isDirectory() && options.workspaceDir
      ? path.resolve(options.workspaceDir)
      : rootStat && options.rootFile
      ? path.dirname(path.resolve(options.rootFile))
      : null;
  const workspaceTree: WorkspaceTreeNode | null = resolvedWorkspace
    ? buildWorkspaceTree(resolvedWorkspace)
    : null;

  if (!options.rootFile || !rootStat) {
    const activeExists = options.activeFile ? statSafe(options.activeFile) : null;
    const updatedState = recordRecentProject(null, options.activeFile, resolvedWorkspace, state);
    return {
      workspaceDir: resolvedWorkspace,
      workspaceTree,
      rootFile: null,
      activeFile: options.activeFile && activeExists ? path.resolve(options.activeFile) : null,
      jumpLine: null,
      engine: "xelatex",
      projectFiles: [],
      discoveredRoots: options.discoveredRoots,
      recentProjects: updatedState.recentProjects.filter((p) => fs.existsSync(p)),
      pdfPath: null,
      pdfExists: false,
      pdfMtimeMs: null,
      pdfSize: null,
      synctexExists: false,
      compileResult: options.compileResult ?? null,
      quotes: [],
    };
  }

  const rootFile = path.resolve(options.rootFile);
  const rootDir = path.dirname(rootFile);
  const stem = path.basename(rootFile, path.extname(rootFile));
  const pdfPath = path.join(rootDir, `${stem}.pdf`);
  const projectFiles = discoverProjectFiles(rootFile);
  const activeStat = options.activeFile ? statSafe(options.activeFile) : null;
  const activeFile =
    options.activeFile && activeStat
      ? path.resolve(options.activeFile)
      : rootFile;
  const pdfStat = statSafe(pdfPath);
  const pdfExists = pdfStat !== null && pdfStat.isFile();

  const updatedState = recordRecentProject(rootFile, activeFile, resolvedWorkspace, state);

  return {
    workspaceDir: resolvedWorkspace,
    workspaceTree,
    rootFile,
    activeFile,
    jumpLine: options.jumpLine ?? null,
    engine: detectPreferredEngine(rootFile, projectFiles),
    projectFiles,
    discoveredRoots: options.discoveredRoots,
    recentProjects: updatedState.recentProjects,
    pdfPath,
    pdfExists,
    pdfMtimeMs: pdfStat ? pdfStat.mtimeMs : null,
    pdfSize: pdfStat ? pdfStat.size : null,
    synctexExists: resolveSynctexPath(pdfPath) !== null,
    compileResult: options.compileResult ?? null,
    quotes: updatedState.quotesByRoot[rootFile] ?? [],
  };
}

const server = new McpServer(
  {
    name: "latex-studio",
    version: "1.0.0",
  },
  {
    capabilities: {
      tools: {},
      resources: {},
    },
  }
);

// 1. Register the self-contained single-file HTML MCP App UI resource
registerAppResource(
  server,
  "LaTeX Studio App",
  APP_URI,
  {
    description: "Split-pane LaTeX editor and live PDF preview with SyncTeX and chat quote/comment actions.",
    _meta: {
      ui: {
        prefersBorder: false,
      },
    },
  },
  async () => {
    const html = readAppHtmlCached();
    return {
      contents: [
        {
          uri: APP_URI,
          mimeType: RESOURCE_MIME_TYPE,
          text: html,
          _meta: {
            ui: {
              prefersBorder: false,
            },
          },
        },
      ],
    };
  }
);

// 2. Primary model-visible + side-pane entrypoint tool: open_latex_studio
registerAppTool(
  server,
  "open_latex_studio",
  {
    title: "LaTeX Studio",
    description:
      "Open or refresh the split-pane LaTeX Studio (left: multi-file .tex source editor, right: live PDF preview with SyncTeX and direct chat quote/comment). All arguments are optional.",
    inputSchema: {
      tex_file: z
        .string()
        .optional()
        .describe("Absolute path to a .tex file (root or subfile) or a project folder. Auto-discovers from workspace if omitted."),
      workspace_dir: z
        .string()
        .optional()
        .describe("Optional workspace folder path to show in the collapsible file tree explorer."),
      active_file: z
        .string()
        .optional()
        .describe("Specific .tex file to show in the left editor pane."),
      line: z.number().int().positive().optional().describe("Optional 1-based line number to jump to."),
      compile: z
        .boolean()
        .optional()
        .describe("Compile the project before refreshing the preview (default: true if PDF does not yet exist)."),
      engine: z
        .enum(["auto", "xelatex", "pdflatex", "lualatex", "tectonic"])
        .optional()
        .describe("LaTeX engine override; defaults to auto-detection from % !TEX program or packages."),
    },
    _meta: {
      ui: {
        resourceUri: APP_URI,
      },
      "com.google.antigravity/ui": {
        entrypoints: [
          {
            type: "aux_pane",
            title: "LaTeX Studio",
            hideFloatingComposer: true,
          },
        ],
      },
    },
  },
  async (args) => {
    const workspaceDirs = await getWorkspaceDirs(server);
    const state = loadState();

    let explicitWs: string | null = args.workspace_dir ? resolveInputPath(args.workspace_dir) : null;
    if (explicitWs && (!fs.existsSync(explicitWs) || !fs.statSync(explicitWs).isDirectory())) {
      return {
        isError: true,
        content: [{ type: "text", text: `Workspace directory not found: ${explicitWs}` }],
      };
    }

    let requestedTex: string | null = null;
    if (args.tex_file) {
      const candidate = resolveInputPath(args.tex_file);
      if (!fs.existsSync(candidate)) {
        return {
          isError: true,
          content: [{ type: "text", text: `TeX file or folder not found: ${candidate}` }],
        };
      }
      if (fs.statSync(candidate).isDirectory()) {
        if (!explicitWs) explicitWs = candidate;
      } else {
        requestedTex = candidate;
      }
    }

    let workspaceDir: string | null = explicitWs;
    if (!workspaceDir) {
      if (requestedTex) {
        const matchingWs = workspaceDirs.find((d) => isInsideDir(requestedTex!, d));
        if (matchingWs) {
          workspaceDir = matchingWs;
        } else if (
          state.lastWorkspaceDir &&
          fs.existsSync(state.lastWorkspaceDir) &&
          isInsideDir(requestedTex, state.lastWorkspaceDir)
        ) {
          workspaceDir = state.lastWorkspaceDir;
        } else {
          workspaceDir = path.dirname(resolveTexRoot(requestedTex));
        }
      } else if (workspaceDirs.length > 0) {
        workspaceDir = workspaceDirs[0];
      } else if (
        state.lastWorkspaceDir &&
        fs.existsSync(state.lastWorkspaceDir) &&
        fs.statSync(state.lastWorkspaceDir).isDirectory()
      ) {
        workspaceDir = state.lastWorkspaceDir;
      }
    }

    const searchDirs = workspaceDir
      ? [workspaceDir, ...workspaceDirs.filter((d) => path.resolve(d) !== path.resolve(workspaceDir!))]
      : workspaceDirs;
    const discoveredRoots = discoverRootTexFiles(searchDirs);

    let rootFile: string | null = null;
    let activeFile: string | null = args.active_file ? resolveInputPath(args.active_file) : null;

    if (requestedTex) {
      rootFile = resolveTexRoot(requestedTex);
      if (!activeFile) activeFile = requestedTex;
    } else {
      const lastRoot = state.lastRootFile && fs.existsSync(state.lastRootFile) ? state.lastRootFile : null;
      if (workspaceDir) {
        if (lastRoot && isInsideDir(lastRoot, workspaceDir)) {
          rootFile = lastRoot;
          activeFile =
            activeFile ??
            (state.lastActiveFile &&
            fs.existsSync(state.lastActiveFile) &&
            isInsideDir(state.lastActiveFile, workspaceDir)
              ? state.lastActiveFile
              : lastRoot);
        } else {
          const inWs = discoveredRoots.find((r) => isInsideDir(r.path, workspaceDir!));
          if (inWs) {
            rootFile = inWs.path;
            activeFile = activeFile ?? rootFile;
          }
        }
      } else {
        const lastInWorkspace =
          lastRoot && workspaceDirs.some((d) => isInsideDir(lastRoot, d));
        if (lastInWorkspace && lastRoot) {
          rootFile = lastRoot;
          activeFile =
            activeFile ??
            (state.lastActiveFile && fs.existsSync(state.lastActiveFile) ? state.lastActiveFile : lastRoot);
        } else if (discoveredRoots.length > 0) {
          rootFile = discoveredRoots[0].path;
          activeFile = activeFile ?? rootFile;
        } else if (lastRoot) {
          rootFile = lastRoot;
          activeFile =
            activeFile ??
            (state.lastActiveFile && fs.existsSync(state.lastActiveFile) ? state.lastActiveFile : lastRoot);
        }
      }
    }

    if (!workspaceDir && rootFile) {
      workspaceDir = path.dirname(rootFile);
    }

    let compileResult: CompileResult | null = null;
    if (rootFile) {
      const stem = path.basename(rootFile, path.extname(rootFile));
      const pdfPath = path.join(path.dirname(rootFile), `${stem}.pdf`);
      const shouldCompile = args.compile === true || (args.compile !== false && !fs.existsSync(pdfPath));
      if (shouldCompile) {
        compileResult = await compileLatex({
          texFile: rootFile,
          engine: (args.engine as TexEngine) ?? "auto",
          runChktex: false,
        });
      }
    }

    const payload = buildStudioPayload({
      workspaceDir,
      rootFile,
      activeFile,
      jumpLine: args.line ?? null,
      discoveredRoots,
      compileResult,
    });

    const summaryLines: string[] = [];
    if (!payload.rootFile) {
      summaryLines.push(
        payload.workspaceDir
          ? `Opened LaTeX Studio workspace: ${payload.workspaceDir}. No .tex root file was found inside this folder.`
          : "Opened LaTeX Studio. No .tex file was auto-discovered; enter a .tex or folder path in the top bar or call open_latex_studio with tex_file."
      );
    } else {
      summaryLines.push(`Workspace: ${payload.workspaceDir ?? path.dirname(payload.rootFile)}`);
      summaryLines.push(`LaTeX Studio opened: ${payload.rootFile}`);
      summaryLines.push(`Active editor file: ${payload.activeFile}`);
      summaryLines.push(`Project files: ${payload.projectFiles.length}, Engine: ${payload.engine}`);
      summaryLines.push(
        `PDF: ${payload.pdfExists ? `${payload.pdfPath} (${payload.pdfSize} bytes)` : "not yet built"} | SyncTeX: ${payload.synctexExists ? "available" : "unavailable"}`
      );
      if (compileResult) {
        summaryLines.push(
          `Compile: ${compileResult.ok ? "PASSED" : "FAILED"} (${compileResult.compiler}/${compileResult.engine}, ${compileResult.durationMs}ms, ${compileResult.errors.length} errors, ${compileResult.warnings.length} warnings)`
        );
        if (!compileResult.ok && compileResult.errors.length > 0) {
          for (const e of compileResult.errors.slice(0, 5)) {
            summaryLines.push(`  - ${e.relFile}:${e.line ?? "?"}: ${e.message}`);
          }
        }
      }
      const staleHint = getStaleTranslationHint(DATA_DIR, payload.rootFile, payload.pdfPath);
      if (staleHint) {
        summaryLines.push(
          `Translations (${staleHint.targetLanguage}): ${staleHint.staleCount} modified paragraph(s) out of sync (unchanged paragraphs cached; call latex_get_translation_tasks with scope="stale_only" and latex_save_translations).`
        );
      }
    }

    return {
      content: [{ type: "text", text: summaryLines.join("\n") }],
      structuredContent: payload as unknown as Record<string, unknown>,
    };
  }
);

// 3. Model-visible compile tool (for headless/automated builds without reopening UI)
server.registerTool(
  "latex_compile",
  {
    title: "Compile LaTeX Project",
    description:
      "Compile a .tex file (resolving % !TEX root / subfiles and % !TEX program automatically) with latexmk/TeX Live or Tectonic fallback, preserving previous PDF on failure and returning structured diagnostics.",
    inputSchema: {
      tex_file: z.string().describe("Absolute path to the .tex file (root or subfile)."),
      engine: z.enum(["auto", "xelatex", "pdflatex", "lualatex", "tectonic"]).optional(),
      output_dir: z.string().optional(),
      run_chktex: z.boolean().optional().describe("Also run ChkTeX linter on tex_file."),
    },
  },
  async (args) => {
    const abs = path.resolve(args.tex_file);
    if (!fs.existsSync(abs)) {
      return {
        isError: true,
        content: [{ type: "text", text: `TeX file not found: ${abs}` }],
      };
    }
    const res = await compileLatex({
      texFile: abs,
      engine: (args.engine as TexEngine) ?? "auto",
      outputDir: args.output_dir,
      runChktex: args.run_chktex ?? false,
    });

    const lines = [
      `Status: ${res.ok ? "PASSED" : "FAILED"} (exit ${res.exitCode}, ${res.durationMs}ms)`,
      `Root: ${res.rootFile}`,
      `Compiler: ${res.compiler} (${res.engine})`,
      `PDF: ${res.pdfExists ? `${res.pdfPath} (${res.pdfSize} bytes)` : "not created"}${res.preservedPreviousPdf ? " [preserved previous PDF]" : ""}`,
      `SyncTeX: ${res.synctexExists ? "ready" : "missing"}`,
      `Errors: ${res.errors.length}, Warnings: ${res.warnings.length}`,
    ];
    for (const err of res.errors.slice(0, 12)) {
      lines.push(`ERROR ${err.relFile}:${err.line ?? "?"}: ${err.message}`);
    }
    for (const warn of res.warnings.slice(0, 12)) {
      lines.push(`WARN  ${warn.relFile}:${warn.line ?? "?"}: ${warn.message}`);
    }
    if (res.tectonicSuitability && !res.tectonicSuitability.suitable) {
      lines.push(`Tectonic note: unsuitable (${res.tectonicSuitability.reasons.join("; ")})`);
    }
    if (!res.ok && res.logTail) {
      lines.push("\n--- Build log tail ---\n" + res.logTail.slice(-2500));
    }
    if (res.ok) {
      const staleHint = getStaleTranslationHint(DATA_DIR, res.rootFile, res.pdfPath);
      if (staleHint) {
        lines.push(
          `Translations (${staleHint.targetLanguage}): ${staleHint.staleCount} modified paragraph(s) out of sync (unchanged paragraphs cached; call latex_get_translation_tasks with scope="stale_only" and latex_save_translations).`
        );
      }
    }

    return {
      isError: !res.ok,
      content: [{ type: "text", text: lines.join("\n") }],
      structuredContent: res as unknown as Record<string, unknown>,
    };
  }
);

// 4. Model-visible doctor tool
server.registerTool(
  "latex_doctor",
  {
    title: "LaTeX Environment Doctor",
    description:
      "Inspect local TeX Live / MacTeX, Tectonic, SyncTeX, ChkTeX, and pdftoppm readiness and optionally run a small smoke compilation.",
    inputSchema: {
      smoke_test: z.boolean().optional().describe("Run a temporary smoke compile test (default: true)."),
    },
  },
  async (args) => {
    const info = await detectTeXEnvironment(args.smoke_test ?? true);
    const lines = [
      `Status: ${info.status}`,
      `Active TeX bin: ${info.activeBinDir ?? "none"}`,
      `TEXMFROOT: ${info.texmfroot ?? "unknown"}`,
      "Tools:",
      ...Object.entries(info.tools).map(
        ([name, t]) => `  - ${name}: ${t.path ?? "missing"}${t.version ? ` (${t.version})` : ""}`
      ),
    ];
    if (info.missingRequired.length) {
      lines.push(`Missing required: ${info.missingRequired.join(", ")}`);
    }
    if (info.missingRecommended.length) {
      lines.push(`Missing recommended: ${info.missingRecommended.join(", ")}`);
    }
    if (info.smokeTest) {
      lines.push(
        `Smoke test (${info.smokeTest.engine}): ${info.smokeTest.passed ? "PASSED" : "FAILED"}`
      );
    }
    return {
      content: [{ type: "text", text: lines.join("\n") }],
      structuredContent: info as unknown as Record<string, unknown>,
    };
  }
);

// ================= APP-ONLY TOOLS (hidden from model, callable by UI) =================

const APP_ONLY_META = {
  ui: {
    visibility: ["app" as const],
  },
};

registerAppTool(
  server,
  "app_read_file",
  {
    description: "Read a project .tex/.bib file for the left editor pane.",
    inputSchema: {
      file_path: z.string(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ file_path }) => {
    const abs = path.resolve(file_path);
    const stat = statSafe(abs);
    if (!stat || !stat.isFile()) {
      return {
        isError: true,
        content: [{ type: "text", text: `File not found: ${abs}` }],
      };
    }
    const content = fs.readFileSync(abs, "utf8");
    return {
      content: [{ type: "text", text: "ok" }],
      structuredContent: {
        path: abs,
        content,
        mtimeMs: stat.mtimeMs,
        size: stat.size,
      },
    };
  }
);

registerAppTool(
  server,
  "app_write_file",
  {
    description: "Save edits from the left .tex editor pane to disk.",
    inputSchema: {
      file_path: z.string(),
      content: z.string(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ file_path, content }) => {
    const abs = path.resolve(file_path);
    const ext = path.extname(abs).toLowerCase();
    const allowed = new Set([".tex", ".bib", ".cls", ".sty", ".dtx", ".ins", ".md", ".txt", ".cfg"]);
    if (!allowed.has(ext)) {
      return {
        isError: true,
        content: [{ type: "text", text: `Refusing to write unsupported file extension: ${ext}` }],
      };
    }
    fs.writeFileSync(abs, content, "utf8");
    const stat = fs.statSync(abs);
    return {
      content: [{ type: "text", text: "saved" }],
      structuredContent: {
        path: abs,
        mtimeMs: stat.mtimeMs,
        size: stat.size,
      },
    };
  }
);

registerAppTool(
  server,
  "app_compile",
  {
    description: "Compile the current LaTeX root file from the UI and return structured diagnostics.",
    inputSchema: {
      root_file: z.string(),
      active_file: z.string().optional(),
      engine: z.enum(["auto", "xelatex", "pdflatex", "lualatex", "tectonic"]).optional(),
      run_chktex: z.boolean().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ root_file, active_file, engine, run_chktex }) => {
    const res = await compileLatex({
      texFile: root_file,
      engine: (engine as TexEngine) ?? "auto",
      runChktex: run_chktex ?? false,
    });
    const projectFiles = discoverProjectFiles(res.rootFile);
    if (active_file) {
      recordRecentProject(res.rootFile, path.resolve(active_file));
    }
    return {
      content: [{ type: "text", text: res.ok ? "compiled" : "failed" }],
      structuredContent: {
        compileResult: res,
        projectFiles,
      },
    };
  }
);

registerAppTool(
  server,
  "app_get_pdf",
  {
    description: "Fetch rendered PDF binary in base64 chunks to bypass single-result payload limits.",
    inputSchema: {
      pdf_path: z.string(),
      chunk_index: z.number().int().min(0).optional(),
      chunk_size: z.number().int().min(65536).max(600000).optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ pdf_path, chunk_index = 0, chunk_size = 450_000 }) => {
    const abs = path.resolve(pdf_path);
    const stat = statSafe(abs);
    if (!stat || !stat.isFile()) {
      return {
        isError: true,
        content: [{ type: "text", text: `PDF not found: ${abs}` }],
      };
    }
    const totalBytes = stat.size;
    const totalChunks = Math.max(1, Math.ceil(totalBytes / chunk_size));
    const safeIndex = Math.min(chunk_index, totalChunks - 1);
    const start = safeIndex * chunk_size;
    const length = Math.min(chunk_size, Math.max(0, totalBytes - start));
    const buf = Buffer.alloc(length);
    const fd = fs.openSync(abs, "r");
    try {
      fs.readSync(fd, buf, 0, length, start);
    } finally {
      fs.closeSync(fd);
    }
    return {
      content: [{ type: "text", text: "ok" }],
      structuredContent: {
        chunkBase64: buf.toString("base64"),
        chunkIndex: safeIndex,
        totalChunks,
        totalBytes,
        mtimeMs: stat.mtimeMs,
      },
    };
  }
);

registerAppTool(
  server,
  "app_synctex_reverse",
  {
    description: "Map a PDF page coordinate (page, x, y in PDF points from top-left) to a .tex file and line.",
    inputSchema: {
      pdf_path: z.string(),
      page: z.number().int().positive(),
      x: z.number(),
      y: z.number(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ pdf_path, page, x, y }) => {
    const res = await synctexReverse(pdf_path, page, x, y);
    return {
      content: [{ type: "text", text: res.ok ? "ok" : res.error ?? "miss" }],
      structuredContent: res as unknown as Record<string, unknown>,
    };
  }
);

registerAppTool(
  server,
  "app_synctex_forward",
  {
    description: "Map a .tex file line to PDF page highlight coordinates.",
    inputSchema: {
      pdf_path: z.string(),
      tex_file: z.string(),
      line: z.number().int().positive(),
      column: z.number().int().positive().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ pdf_path, tex_file, line, column }) => {
    const res = await synctexForward(pdf_path, tex_file, line, column ?? 1);
    return {
      content: [{ type: "text", text: res.ok ? "ok" : res.error ?? "miss" }],
      structuredContent: res as unknown as Record<string, unknown>,
    };
  }
);

registerAppTool(
  server,
  "app_poll_state",
  {
    description: "Lightweight file/PDF mtime check so the UI auto-refreshes when the agent edits or compiles files.",
    inputSchema: {
      root_file: z.string(),
      active_file: z.string(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ root_file, active_file }) => {
    const absRoot = path.resolve(root_file);
    const absActive = path.resolve(active_file);
    const rootDir = path.dirname(absRoot);
    const stem = path.basename(absRoot, path.extname(absRoot));
    const pdfPath = path.join(rootDir, `${stem}.pdf`);
    const auxPath = path.join(rootDir, `${stem}.aux`);
    const activeStat = statSafe(absActive);
    const pdfStat = statSafe(pdfPath);
    const auxStat = statSafe(auxPath);
    let projectMaxMtimeMs: number | null = activeStat ? activeStat.mtimeMs : null;
    try {
      const files = discoverProjectFiles(absRoot);
      for (const f of files) {
        if (f.kind === "bib") continue;
        if (projectMaxMtimeMs === null || f.mtimeMs > projectMaxMtimeMs) {
          projectMaxMtimeMs = f.mtimeMs;
        }
      }
    } catch {
      // non-fatal
    }
    return {
      content: [{ type: "text", text: "ok" }],
      structuredContent: {
        activeFileMtimeMs: activeStat ? activeStat.mtimeMs : null,
        pdfMtimeMs: pdfStat ? pdfStat.mtimeMs : null,
        pdfExists: pdfStat !== null,
        pdfSize: pdfStat ? pdfStat.size : null,
        synctexExists: resolveSynctexPath(pdfPath) !== null,
        translationRevision: getTranslationRevisionFast(DATA_DIR, absRoot),
        projectMaxMtimeMs,
        auxMtimeMs: auxStat ? auxStat.mtimeMs : null,
      },
    };
  }
);

registerAppTool(
  server,
  "app_open_project",
  {
    description: "Switch to another .tex file or workspace folder from the UI.",
    inputSchema: {
      tex_file: z.string(),
      workspace_dir: z.string().optional(),
      compile: z.boolean().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ tex_file, workspace_dir, compile }) => {
    const abs = resolveInputPath(tex_file);
    if (!fs.existsSync(abs)) {
      return {
        isError: true,
        content: [{ type: "text", text: `File or directory not found: ${abs}` }],
      };
    }

    const state = loadState();
    const explicitWs = workspace_dir ? resolveInputPath(workspace_dir) : null;
    const validExplicitWs =
      explicitWs && fs.existsSync(explicitWs) && fs.statSync(explicitWs).isDirectory() ? explicitWs : null;

    const clientWorkspaceDirs = await getWorkspaceDirs(server);

    if (fs.statSync(abs).isDirectory()) {
      const workspaceDir = abs;
      const searchDirs = [
        workspaceDir,
        ...clientWorkspaceDirs.filter((d) => path.resolve(d) !== path.resolve(workspaceDir)),
      ];
      const discoveredRoots = discoverRootTexFiles(searchDirs);
      const lastRoot =
        state.lastRootFile && fs.existsSync(state.lastRootFile) ? state.lastRootFile : null;
      const rootFile =
        lastRoot && isInsideDir(lastRoot, workspaceDir)
          ? lastRoot
          : discoveredRoots.find((r) => isInsideDir(r.path, workspaceDir))?.path ?? null;

      let compileResult: CompileResult | null = null;
      if (compile && rootFile) {
        compileResult = await compileLatex({ texFile: rootFile, engine: "auto" });
      }
      const payload = buildStudioPayload({
        workspaceDir,
        rootFile,
        activeFile: rootFile,
        discoveredRoots,
        compileResult,
      });
      return {
        content: [{ type: "text", text: "ok" }],
        structuredContent: payload as unknown as Record<string, unknown>,
      };
    }

    if (!fs.statSync(abs).isFile()) {
      return {
        isError: true,
        content: [{ type: "text", text: `Unsupported path: ${abs}` }],
      };
    }

    const isTex = abs.toLowerCase().endsWith(".tex");
    let rootFile: string | null = isTex ? resolveTexRoot(abs) : null;
    if (!rootFile && state.lastRootFile && fs.existsSync(state.lastRootFile)) {
      if (!validExplicitWs || isInsideDir(state.lastRootFile, validExplicitWs)) {
        rootFile = state.lastRootFile;
      }
    }

    const workspaceDir =
      validExplicitWs && isInsideDir(abs, validExplicitWs)
        ? validExplicitWs
        : rootFile
        ? path.dirname(rootFile)
        : path.dirname(abs);

    const searchDirs = [
      workspaceDir,
      ...clientWorkspaceDirs.filter((d) => path.resolve(d) !== path.resolve(workspaceDir)),
    ];
    const discoveredRoots = discoverRootTexFiles(searchDirs);
    if (!rootFile) {
      rootFile = discoveredRoots.find((r) => isInsideDir(r.path, workspaceDir))?.path ?? null;
    }

    let compileResult: CompileResult | null = null;
    if (compile && rootFile) {
      compileResult = await compileLatex({ texFile: rootFile, engine: "auto" });
    }

    const payload = buildStudioPayload({
      workspaceDir,
      rootFile,
      activeFile: abs,
      discoveredRoots,
      compileResult,
    });
    return {
      content: [{ type: "text", text: "ok" }],
      structuredContent: payload as unknown as Record<string, unknown>,
    };
  }
);

registerAppTool(
  server,
  "app_get_tree",
  {
    description: "Fetch workspace directory tree (filtered or all files including build artifacts).",
    inputSchema: {
      workspace_dir: z.string(),
      include_all: z.boolean().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ workspace_dir, include_all }) => {
    const abs = resolveInputPath(workspace_dir);
    if (!fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) {
      return {
        isError: true,
        content: [{ type: "text", text: `Workspace directory not found: ${abs}` }],
      };
    }
    const workspaceTree = buildWorkspaceTree(abs, { includeAll: Boolean(include_all) });
    return {
      content: [{ type: "text", text: "ok" }],
      structuredContent: {
        workspaceDir: abs,
        workspaceTree,
      },
    };
  }
);

registerAppTool(
  server,
  "app_save_quotes",
  {
    description: "Persist pending quotes/comments for a LaTeX project.",
    inputSchema: {
      root_file: z.string(),
      quotes: z.array(
        z.object({
          id: z.string(),
          source: z.enum(["tex", "pdf"]),
          file: z.string(),
          relFile: z.string(),
          startLine: z.number().optional(),
          endLine: z.number().optional(),
          page: z.number().optional(),
          rects: z
            .array(
              z.object({
                x: z.number(),
                y: z.number(),
                w: z.number(),
                h: z.number(),
              })
            )
            .optional(),
          selectedText: z.string(),
          comment: z.string().optional(),
          status: z.enum(["draft", "sent", "resolved"]).optional(),
          createdAt: z.number(),
          sentAt: z.number().optional(),
        })
      ),
    },
    _meta: APP_ONLY_META,
  },
  async ({ root_file, quotes }) => {
    const state = loadState();
    state.quotesByRoot[path.resolve(root_file)] = quotes;
    saveState(state);
    return {
      content: [{ type: "text", text: "saved" }],
      structuredContent: { count: quotes.length },
    };
  }
);

// 5. Model-visible token-saving inline PDF translation tools
server.registerTool(
  "latex_get_translation_tasks",
  {
    title: "Get Pending Translation Tasks",
    description:
      "Fetch ONLY untranslated or modified (stale) LaTeX paragraphs for inline PDF translation. Already-translated unchanged paragraphs are cached by content hash and never returned to save tokens.",
    inputSchema: {
      tex_file: z.string().describe("Absolute path to the .tex file (root or subfile)."),
      target_language: z.string().optional().describe("Target native language name, e.g. 简体中文, 日本語, Español."),
      scope: z
        .enum(["stale_only", "page", "file", "all"])
        .optional()
        .describe("Which pending blocks to fetch (default: stale_only to minimize tokens)."),
      page: z.number().int().positive().optional().describe("1-based PDF page number when scope='page'."),
      active_file: z.string().optional().describe("Absolute .tex path when scope='file'."),
      block_hash: z.string().optional().describe("Optional single paragraph hash for explicit re-translation."),
      limit: z
        .number()
        .int()
        .min(1)
        .max(50)
        .optional()
        .describe("Max paragraphs per call (default: 20 for all/file, 12 otherwise; max: 50)."),
    },
  },
  async (args) => {
    const abs = resolveInputPath(args.tex_file);
    if (!fs.existsSync(abs)) {
      return {
        isError: true,
        content: [{ type: "text", text: `TeX file not found: ${abs}` }],
      };
    }
    const rootFile = resolveTexRoot(abs);
    const stem = path.basename(rootFile, path.extname(rootFile));
    const pdfPath = path.join(path.dirname(rootFile), `${stem}.pdf`);
    const res = getTranslationTasks(DATA_DIR, rootFile, pdfPath, {
      targetLanguage: args.target_language,
      scope: args.scope as TranslationScope | undefined,
      page: args.page,
      activeFile: args.active_file,
      blockHash: args.block_hash,
      limit: args.limit,
    });
    const lines: string[] = [
      `Language: ${res.targetLanguage} | Scope: ${res.scope} | Progress: ${res.totalSynced}/${res.totalBlocks} | Returned: ${res.tasks.length} | Skipped cached unchanged: ${res.cachedUnchangedSkipped} | Remaining pending: ${res.remainingPending}`,
      "Preserve $...$ math, \\ref{...}, \\eqref{...}, and \\cite{...} verbatim (live numbers are resolved dynamically from .aux).",
    ];
    for (const item of res.tasks) {
      const envTag = item.envContext ? `, env=${item.envContext}` : "";
      lines.push(`[${item.hash}] (${item.status}, ${item.kind}, ${item.loc}${envTag})\n${item.text}`);
    }
    return {
      content: [{ type: "text", text: lines.join("\n\n") }],
      structuredContent: res as unknown as Record<string, unknown>,
    };
  }
);

server.registerTool(
  "latex_save_translations",
  {
    title: "Save Inline PDF Translations",
    description:
      "Save translated paragraphs (keyed by content hash) into the local LaTeX Studio cache so the PDF preview updates live and unchanged paragraphs are never re-translated.",
    inputSchema: {
      tex_file: z.string().describe("Absolute path to the .tex file (root or subfile)."),
      target_language: z.string().optional().describe("Target native language name matching the task."),
      items: z
        .array(
          z.object({
            hash: z.string().describe("Content hash from latex_get_translation_tasks."),
            translation: z.string().describe("Accurate native-language translation preserving $...$ math."),
          })
        )
        .describe("Translated paragraph entries to cache."),
    },
  },
  async (args) => {
    const abs = resolveInputPath(args.tex_file);
    if (!fs.existsSync(abs)) {
      return {
        isError: true,
        content: [{ type: "text", text: `TeX file not found: ${abs}` }],
      };
    }
    const rootFile = resolveTexRoot(abs);
    const stem = path.basename(rootFile, path.extname(rootFile));
    const pdfPath = path.join(path.dirname(rootFile), `${stem}.pdf`);
    const res = saveTranslations(DATA_DIR, rootFile, pdfPath, args.target_language, args.items);
    const msgLines = [
      `Saved ${res.saved} translation(s) (${res.targetLanguage}). Synced: ${res.totalSynced}, Remaining stale: ${res.remainingStale}, Remaining missing: ${res.remainingMissing}.`,
    ];
    if (res.unmatchedHashes && res.unmatchedHashes.length > 0) {
      msgLines.push(`Warning: ${res.unmatchedHashes.length} unmatched hash(es) did not match active blocks: ${res.unmatchedHashes.join(", ")}`);
    }
    return {
      content: [
        {
          type: "text",
          text: msgLines.join("\n"),
        },
      ],
      structuredContent: res as unknown as Record<string, unknown>,
    };
  }
);

// App-only translation state & preference tools
registerAppTool(
  server,
  "app_get_translations",
  {
    description: "Fetch paragraph-level inline translations and SyncTeX geometry for the PDF viewer.",
    inputSchema: {
      root_file: z.string(),
      pdf_path: z.string().optional(),
      target_language: z.string().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ root_file, pdf_path, target_language }) => {
    const absRoot = resolveInputPath(root_file);
    const stem = path.basename(absRoot, path.extname(absRoot));
    const resolvedPdf = pdf_path
      ? resolveInputPath(pdf_path)
      : path.join(path.dirname(absRoot), `${stem}.pdf`);
    const res = buildTranslationState(DATA_DIR, absRoot, resolvedPdf, target_language);
    return {
      content: [{ type: "text", text: "ok" }],
      structuredContent: res as unknown as Record<string, unknown>,
    };
  }
);

registerAppTool(
  server,
  "app_set_translation_prefs",
  {
    description: "Persist inline PDF translation preferences (target language, enabled, display mode).",
    inputSchema: {
      root_file: z.string(),
      pdf_path: z.string().optional(),
      target_language: z.string().optional(),
      enabled: z.boolean().optional(),
      display_mode: z.enum(["expanded", "collapsed"]).optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ root_file, pdf_path, target_language, enabled, display_mode }) => {
    const absRoot = resolveInputPath(root_file);
    const stem = path.basename(absRoot, path.extname(absRoot));
    const resolvedPdf = pdf_path
      ? resolveInputPath(pdf_path)
      : path.join(path.dirname(absRoot), `${stem}.pdf`);
    const res = setTranslationPrefs(DATA_DIR, absRoot, resolvedPdf, {
      targetLanguage: target_language,
      enabled,
      displayMode: display_mode,
    });
    return {
      content: [{ type: "text", text: "saved" }],
      structuredContent: res as unknown as Record<string, unknown>,
    };
  }
);

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  console.error("[latex-studio] Fatal error:", err);
  process.exit(1);
});
