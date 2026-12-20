import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
  type McpUiHostContext,
} from "@modelcontextprotocol/ext-apps";
import { EditorView, keymap, lineNumbers, highlightActiveLine, highlightActiveLineGutter, Decoration, type DecorationSet } from "@codemirror/view";
import { EditorState, StateEffect, StateField } from "@codemirror/state";
import { defaultKeymap, history, historyKeymap } from "@codemirror/commands";
import { searchKeymap, highlightSelectionMatches } from "@codemirror/search";
import { bracketMatching } from "@codemirror/language";
import * as pdfjsLib from "pdfjs-dist/build/pdf.min.mjs";
import * as pdfjsWorker from "pdfjs-dist/build/pdf.worker.min.mjs";
import { z } from "zod";
import { latexHighlightStyle, latexStreamLanguage } from "./latex_lang";

// Run PDF.js worker in-thread so it works under strict single-file MCP App CSP (no blob:/external worker)
(globalThis as unknown as { pdfjsWorker: unknown }).pdfjsWorker = pdfjsWorker;

const IS_MAC = /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent);
const MOD_LABEL = IS_MAC ? "⌘" : "Ctrl+";

function isPrimaryMod(e: { metaKey: boolean; ctrlKey: boolean }): boolean {
  return IS_MAC ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
}

function isPrimaryModKey(key: string): boolean {
  return IS_MAC ? key === "Meta" : key === "Control";
}

interface ProjectFileItem {
  path: string;
  relPath: string;
  kind: "root" | "subfile" | "input" | "bib";
  mtimeMs: number;
}

interface WorkspaceTreeNode {
  name: string;
  path: string;
  relPath: string;
  type: "dir" | "file";
  ext?: string;
  editable?: boolean;
  children?: WorkspaceTreeNode[];
}

interface DiagnosticItem {
  severity: "error" | "warning";
  file: string;
  relFile: string;
  line: number | null;
  column?: number | null;
  message: string;
  source: "tex" | "chktex";
}

interface CompileResult {
  ok: boolean;
  preservedPreviousPdf: boolean;
  rootFile: string;
  pdfPath: string;
  pdfExists: boolean;
  pdfMtimeMs: number | null;
  pdfSize: number | null;
  synctexExists: boolean;
  compiler: string;
  engine: string;
  exitCode: number;
  durationMs: number;
  errors: DiagnosticItem[];
  warnings: DiagnosticItem[];
  logTail: string;
}

interface QuoteRecord {
  id: string;
  source: "tex" | "pdf";
  file: string;
  relFile: string;
  startLine?: number;
  endLine?: number;
  page?: number;
  selectedText: string;
  comment?: string;
  createdAt: number;
}

interface StudioPayload {
  workspaceDir?: string | null;
  workspaceTree?: WorkspaceTreeNode | null;
  rootFile: string | null;
  activeFile: string | null;
  jumpLine?: number | null;
  engine: string;
  projectFiles: ProjectFileItem[];
  discoveredRoots: Array<{ path: string; name: string; dir: string; mtimeMs: number }>;
  recentProjects: string[];
  pdfPath: string | null;
  pdfExists: boolean;
  pdfMtimeMs: number | null;
  pdfSize: number | null;
  synctexExists: boolean;
  compileResult?: CompileResult | null;
  quotes?: QuoteRecord[];
}

interface PendingSelection {
  source: "tex" | "pdf";
  file: string;
  relFile: string;
  startLine?: number;
  endLine?: number;
  page?: number;
  selectedText: string;
  anchorX: number;
  anchorY: number;
}

// CodeMirror SyncTeX highlight effect
const setSyncLineEffect = StateEffect.define<number | null>();
const syncLineField = StateField.define<DecorationSet>({
  create() {
    return Decoration.none;
  },
  update(decos, tr) {
    for (const e of tr.effects) {
      if (e.is(setSyncLineEffect)) {
        if (e.value == null) return Decoration.none;
        const lineNum = Math.min(Math.max(1, e.value), tr.state.doc.lines);
        const line = tr.state.doc.line(lineNum);
        return Decoration.set([Decoration.line({ class: "cm-synctex-line" }).range(line.from)]);
      }
    }
    return decos.map(tr.changes);
  },
  provide: (f) => EditorView.decorations.from(f),
});

// DOM references
const el = {
  btnToggleTree: document.getElementById("btn-toggle-tree") as HTMLButtonElement,
  treeIconOpen: document.getElementById("tree-icon-open") as unknown as SVGSVGElement,
  treeIconClosed: document.getElementById("tree-icon-closed") as unknown as SVGSVGElement,
  fileSelect: document.getElementById("file-select") as HTMLSelectElement,
  btnOpenPath: document.getElementById("btn-open-path") as HTMLButtonElement,
  engineSelect: document.getElementById("engine-select") as HTMLSelectElement,
  btnCompile: document.getElementById("btn-compile") as HTMLButtonElement,
  compileSpinner: document.getElementById("compile-spinner") as HTMLSpanElement,
  compileLabel: document.getElementById("compile-label") as HTMLSpanElement,
  chkAutocompile: document.getElementById("chk-autocompile") as HTMLInputElement,
  btnForwardSync: document.getElementById("btn-forward-sync") as HTMLButtonElement,
  btnDiagBadge: document.getElementById("btn-diag-badge") as HTMLButtonElement,
  btnZoomOut: document.getElementById("btn-zoom-out") as HTMLButtonElement,
  btnZoomFit: document.getElementById("btn-zoom-fit") as HTMLButtonElement,
  btnZoomIn: document.getElementById("btn-zoom-in") as HTMLButtonElement,
  pageIndicator: document.getElementById("page-indicator") as HTMLSpanElement,

  pathBar: document.getElementById("path-bar") as HTMLDivElement,
  pathInput: document.getElementById("path-input") as HTMLInputElement,
  btnPathGo: document.getElementById("btn-path-go") as HTMLButtonElement,
  btnPathClose: document.getElementById("btn-path-close") as HTMLButtonElement,
  discoveredList: document.getElementById("discovered-list") as HTMLDivElement,

  diagDrawer: document.getElementById("diag-drawer") as HTMLDivElement,
  diagTitle: document.getElementById("diag-title") as HTMLSpanElement,
  btnFixErrors: document.getElementById("btn-fix-errors") as HTMLButtonElement,
  btnToggleLog: document.getElementById("btn-toggle-log") as HTMLButtonElement,
  btnDiagClose: document.getElementById("btn-diag-close") as HTMLButtonElement,
  diagList: document.getElementById("diag-list") as HTMLDivElement,
  diagLog: document.getElementById("diag-log") as HTMLPreElement,

  workspace: document.getElementById("workspace") as HTMLElement,
  treeCollapsedRail: document.getElementById("tree-collapsed-rail") as HTMLButtonElement,
  treePane: document.getElementById("tree-pane") as HTMLElement,
  btnTreeView: document.getElementById("btn-tree-view") as HTMLButtonElement,
  treeViewLabel: document.getElementById("tree-view-label") as HTMLSpanElement,
  treeViewMenu: document.getElementById("tree-view-menu") as HTMLDivElement,
  btnTreeLocate: document.getElementById("btn-tree-locate") as HTMLButtonElement,
  btnTreeExpandAll: document.getElementById("btn-tree-expand-all") as HTMLButtonElement,
  btnTreeCollapseAll: document.getElementById("btn-tree-collapse-all") as HTMLButtonElement,
  btnTreeRefresh: document.getElementById("btn-tree-refresh") as HTMLButtonElement,
  btnTreeClose: document.getElementById("btn-tree-close") as HTMLButtonElement,
  treeContent: document.getElementById("tree-content") as HTMLDivElement,
  resizerTree: document.getElementById("resizer-tree") as HTMLDivElement,
  splitMain: document.getElementById("split-main") as HTMLDivElement,
  texPane: document.getElementById("tex-pane") as HTMLElement,
  resizerEditor: document.getElementById("resizer-editor") as HTMLDivElement,
  pdfPane: document.getElementById("pdf-pane") as HTMLElement,
  btnFontDec: document.getElementById("btn-font-dec") as HTMLButtonElement,
  btnFontReset: document.getElementById("btn-font-reset") as HTMLButtonElement,
  btnFontInc: document.getElementById("btn-font-inc") as HTMLButtonElement,
  activeFileLabel: document.getElementById("active-file-label") as HTMLSpanElement,
  dirtyDot: document.getElementById("dirty-dot") as HTMLSpanElement,
  btnOpenNative: document.getElementById("btn-open-native") as HTMLButtonElement,
  editorHost: document.getElementById("editor-host") as HTMLDivElement,

  pdfStatusLabel: document.getElementById("pdf-status-label") as HTMLSpanElement,
  pdfScroll: document.getElementById("pdf-scroll") as HTMLDivElement,
  pdfEmpty: document.getElementById("pdf-empty") as HTMLDivElement,
  pdfPages: document.getElementById("pdf-pages") as HTMLDivElement,

  quotesTray: document.getElementById("quotes-tray") as HTMLElement,
  quotesCount: document.getElementById("quotes-count") as HTMLSpanElement,
  btnSendAllQuotes: document.getElementById("btn-send-all-quotes") as HTMLButtonElement,
  btnClearQuotes: document.getElementById("btn-clear-quotes") as HTMLButtonElement,
  quotesChips: document.getElementById("quotes-chips") as HTMLDivElement,

  popover: document.getElementById("selection-popover") as HTMLDivElement,
  popoverLoc: document.getElementById("popover-loc") as HTMLSpanElement,
  btnPopQuote: document.getElementById("btn-pop-quote") as HTMLButtonElement,
  btnPopComment: document.getElementById("btn-pop-comment") as HTMLButtonElement,
  btnPopJump: document.getElementById("btn-pop-jump") as HTMLButtonElement,
  btnPopClose: document.getElementById("btn-pop-close") as HTMLButtonElement,
  popoverCommentBox: document.getElementById("popover-comment-box") as HTMLDivElement,
  popoverExcerpt: document.getElementById("popover-excerpt") as HTMLDivElement,
  popoverTextarea: document.getElementById("popover-textarea") as HTMLTextAreaElement,
  btnPopAttachComment: document.getElementById("btn-pop-attach-comment") as HTMLButtonElement,
  btnPopSendComment: document.getElementById("btn-pop-send-comment") as HTMLButtonElement,

  toast: document.getElementById("toast") as HTMLDivElement,
};

type TreeViewMode = "workspace" | "compact" | "document" | "all";

// App state
const state = {
  workspaceDir: null as string | null,
  workspaceTree: null as WorkspaceTreeNode | null,
  allFilesTree: null as WorkspaceTreeNode | null,
  treeViewMode: "workspace" as TreeViewMode,
  expandedDirs: new Set<string>(),
  treeVisible: false,
  treeInitialized: false,
  treeWidthPx: 224,
  texSplitPct: 48,
  editorFontSize: 12.5,
  lastActivePane: "tex" as "tex" | "pdf",
  rootFile: null as string | null,
  activeFile: null as string | null,
  activeFileMtimeMs: null as number | null,
  dirty: false,
  projectFiles: [] as ProjectFileItem[],
  discoveredRoots: [] as Array<{ path: string; name: string; dir: string; mtimeMs: number }>,
  recentProjects: [] as string[],
  engine: "auto",
  pdfPath: null as string | null,
  pdfMtimeMs: null as number | null,
  synctexExists: false,
  lastCompile: null as CompileResult | null,
  compiling: false,
  quotes: [] as QuoteRecord[],
  pendingSelection: null as PendingSelection | null,
  selectionToken: 0,

  // PDF viewer state
  pdfDoc: null as pdfjsLib.PDFDocumentProxy | null,
  pdfBytes: null as Uint8Array | null,
  pdfBasePageWidth: 612,
  pdfBasePageHeight: 792,
  pdfRenderGen: 0,
  zoomMode: "fit" as "fit" | "manual",
  manualScale: 1.15,
  currentScale: 1.0,
  renderedScale: 1.0,
  totalPages: 0,
  currentPage: 1,
  renderedPages: new Set<number>(),
  pageObserver: null as IntersectionObserver | null,

  // Host capabilities
  canSendMessage: true,
  canUpdateContext: true,

  // Timers & wheel accumulators
  autoCompileTimer: null as number | null,
  pdfWheelTimer: null as number | null,
  texWheelAccum: 0,
  texWheelResetTimer: null as number | null,
  syncClearTimer: null as number | null,
  toastTimer: null as number | null,
  suppressEditorChange: false,
};

const app = new App({ name: "LaTeX Studio", version: "1.0.0" }, {});
let editorView: EditorView | null = null;

function showToast(msg: string, ms = 2200) {
  el.toast.textContent = msg;
  el.toast.classList.remove("hidden");
  if (state.toastTimer) window.clearTimeout(state.toastTimer);
  state.toastTimer = window.setTimeout(() => {
    el.toast.classList.add("hidden");
  }, ms);
}

function getRelFile(absPath: string): string {
  const found = state.projectFiles.find((f) => f.path === absPath);
  if (found) return found.relPath;
  if (state.rootFile) {
    const rootDir = state.rootFile.slice(0, state.rootFile.lastIndexOf("/") + 1);
    if (absPath.startsWith(rootDir)) return absPath.slice(rootDir.length);
  }
  const parts = absPath.split("/");
  return parts[parts.length - 1] || absPath;
}

function applyTheme(ctx: McpUiHostContext | undefined) {
  if (!ctx) return;
  if (ctx.theme) {
    applyDocumentTheme(ctx.theme);
    document.documentElement.dataset.theme = ctx.theme;
  }
  if (ctx.styles?.variables) {
    applyHostStyleVariables(ctx.styles.variables);
  }
}

async function callTool<T = Record<string, unknown>>(
  name: string,
  args: Record<string, unknown>
): Promise<T> {
  const res = await app.callServerTool({ name, arguments: args });
  if (res.isError) {
    const first = res.content?.[0];
    const msg = first && first.type === "text" ? first.text : `Tool ${name} failed`;
    throw new Error(msg);
  }
  return (res.structuredContent ?? {}) as T;
}

// ================= CODEMIRROR EDITOR =================

function initEditor(initialText = "") {
  if (editorView) {
    editorView.destroy();
  }
  const customKeys = keymap.of([
    {
      key: "Mod-s",
      run: () => {
        void saveAndCompile(true);
        return true;
      },
    },
    {
      key: "Mod-j",
      run: () => {
        void runForwardSync();
        return true;
      },
    },
    {
      key: "Mod-Alt-j",
      run: () => {
        void runForwardSync();
        return true;
      },
    },
  ]);

  editorView = new EditorView({
    parent: el.editorHost,
    state: EditorState.create({
      doc: initialText,
      extensions: [
        lineNumbers(),
        highlightActiveLineGutter(),
        highlightActiveLine(),
        history(),
        bracketMatching(),
        highlightSelectionMatches(),
        EditorView.lineWrapping,
        latexStreamLanguage,
        latexHighlightStyle,
        syncLineField,
        customKeys,
        keymap.of([...defaultKeymap, ...historyKeymap, ...searchKeymap]),
        EditorView.domEventHandlers({
          mousedown(event, view) {
            if (event.button === 0 && isPrimaryMod(event) && !event.altKey && !event.shiftKey) {
              const pos = view.posAtCoords({ x: event.clientX, y: event.clientY });
              if (pos !== null) {
                event.preventDefault();
                const lineObj = view.state.doc.lineAt(pos);
                const line = lineObj.number;
                const column = pos - lineObj.from + 1;
                view.dispatch({ selection: { anchor: pos } });
                hidePopover();
                void runForwardSync(line, column);
                return true;
              }
            }
            return false;
          },
        }),
        EditorView.updateListener.of((update) => {
          if (update.docChanged && !state.suppressEditorChange && isEditableFile(state.activeFile)) {
            setDirty(true);
            scheduleAutoCompile();
          }
        }),
      ],
    }),
  });
}

function setEditorDoc(text: string, preserveScroll = false) {
  if (!editorView) {
    initEditor(text);
    return;
  }
  const prevScroll = preserveScroll ? editorView.scrollDOM.scrollTop : 0;
  const prevHead = preserveScroll ? Math.min(editorView.state.selection.main.head, text.length) : 0;
  state.suppressEditorChange = true;
  editorView.dispatch({
    changes: { from: 0, to: editorView.state.doc.length, insert: text },
    selection: { anchor: prevHead },
  });
  state.suppressEditorChange = false;
  if (preserveScroll) {
    editorView.scrollDOM.scrollTop = prevScroll;
  }
}

function setDirty(flag: boolean) {
  state.dirty = flag;
  el.dirtyDot.classList.toggle("hidden", !flag);
}

function scheduleAutoCompile() {
  if (!el.chkAutocompile.checked) return;
  if (state.autoCompileTimer) window.clearTimeout(state.autoCompileTimer);
  state.autoCompileTimer = window.setTimeout(() => {
    if (state.dirty && !state.compiling) {
      void saveAndCompile(true);
    }
  }, 1300);
}

function jumpEditorToLine(lineNum: number, highlight = true) {
  if (!editorView) return;
  const clamped = Math.min(Math.max(1, lineNum), editorView.state.doc.lines);
  const line = editorView.state.doc.line(clamped);
  editorView.dispatch({
    selection: { anchor: line.from },
    effects: [
      EditorView.scrollIntoView(line.from, { y: "center" }),
      ...(highlight ? [setSyncLineEffect.of(clamped)] : []),
    ],
  });
  if (highlight) {
    if (state.syncClearTimer) window.clearTimeout(state.syncClearTimer);
    state.syncClearTimer = window.setTimeout(() => {
      editorView?.dispatch({ effects: setSyncLineEffect.of(null) });
    }, 2600);
  }
}

async function openEditorFile(filePath: string, jumpLine?: number | null, preserveScroll = false) {
  if (state.dirty && state.activeFile && state.activeFile !== filePath) {
    await saveActiveFile();
  }
  const data = await callTool<{ path: string; content: string; mtimeMs: number }>("app_read_file", {
    file_path: filePath,
  });
  state.activeFile = data.path;
  state.activeFileMtimeMs = data.mtimeMs;
  setEditorDoc(data.content, preserveScroll);
  setDirty(false);
  el.activeFileLabel.textContent = getRelFile(data.path);
  el.activeFileLabel.title = data.path;

  // Ensure dropdown reflects active file (even if it wasn't in initial projectFiles)
  if (!Array.from(el.fileSelect.options).some((o) => o.value === data.path)) {
    const opt = document.createElement("option");
    opt.value = data.path;
    opt.textContent = getRelFile(data.path);
    el.fileSelect.appendChild(opt);
  }
  el.fileSelect.value = data.path;

  if (jumpLine && jumpLine > 0) {
    jumpEditorToLine(jumpLine, true);
  }
  expandAncestors(data.path);
  renderWorkspaceTree();
}

const EDITABLE_EXTS = new Set([".tex", ".bib", ".cls", ".sty", ".dtx", ".ins", ".md", ".txt", ".cfg"]);
const BINARY_ASSET_EXTS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".svg",
  ".eps",
  ".xdv",
  ".dvi",
  ".gz",
  ".zip",
  ".ico",
  ".woff",
  ".woff2",
]);

function isEditableFile(filePath: string | null): boolean {
  if (!filePath) return false;
  const dot = filePath.lastIndexOf(".");
  if (dot < 0) return false;
  return EDITABLE_EXTS.has(filePath.slice(dot).toLowerCase());
}

function isBinaryAsset(node: WorkspaceTreeNode): boolean {
  const lower = node.name.toLowerCase();
  if (lower.endsWith(".synctex.gz")) return true;
  return Boolean(node.ext && BINARY_ASSET_EXTS.has(node.ext));
}

function normalizeWheelDeltaY(e: WheelEvent): number {
  let dy = e.deltaY;
  if (e.deltaMode === 1) dy *= 16;
  else if (e.deltaMode === 2) dy *= 240;
  return Math.max(-80, Math.min(80, dy));
}

function setEditorFontSize(size: number, showFeedback = true) {
  const clamped = Math.max(9, Math.min(24, Math.round(size * 2) / 2));
  state.editorFontSize = clamped;
  el.editorHost.style.setProperty("--editor-font-size", `${clamped}px`);
  el.btnFontReset.textContent = Number.isInteger(clamped) ? String(clamped) : clamped.toFixed(1);
  if (showFeedback) {
    showToast(`TeX 字号: ${clamped}px`, 1100);
  }
}

function applyPdfVisualScale(nextScale: number, anchorX?: number, anchorY?: number) {
  if (!state.pdfDoc || el.pdfPages.children.length === 0) return;

  const aX = anchorX ?? el.pdfScroll.clientWidth / 2;
  const aY = anchorY ?? el.pdfScroll.clientHeight / 2;
  const prevScrollH = Math.max(1, el.pdfScroll.scrollHeight);
  const prevScrollW = Math.max(1, el.pdfScroll.scrollWidth);
  const relY = (el.pdfScroll.scrollTop + aY) / prevScrollH;
  const relX = (el.pdfScroll.scrollLeft + aX) / prevScrollW;

  for (const wrapper of Array.from(el.pdfPages.children) as HTMLDivElement[]) {
    const bw = Number(wrapper.dataset.baseWidth || state.pdfBasePageWidth);
    const bh = Number(wrapper.dataset.baseHeight || state.pdfBasePageHeight);
    const newW = Math.round(bw * nextScale);
    const newH = Math.round(bh * nextScale);

    wrapper.style.width = `${newW}px`;
    wrapper.style.height = `${newH}px`;
    wrapper.style.setProperty("--scale-factor", String(nextScale));
    wrapper.dataset.scale = String(nextScale);

    const canvas = wrapper.querySelector("canvas") as HTMLCanvasElement | null;
    if (canvas && canvas.width > 0) {
      canvas.style.width = `${newW}px`;
      canvas.style.height = `${newH}px`;
    }

    const tl = wrapper.querySelector(".textLayer") as HTMLElement | null;
    const rScale = Number(wrapper.dataset.renderedScale || state.renderedScale || nextScale);
    if (tl && rScale > 0) {
      tl.style.transform = Math.abs(nextScale - rScale) > 0.001 ? `scale(${nextScale / rScale})` : "";
    }
  }

  el.pdfScroll.scrollTop = Math.max(0, relY * el.pdfScroll.scrollHeight - aY);
  el.pdfScroll.scrollLeft = Math.max(0, relX * el.pdfScroll.scrollWidth - aX);
  updateCurrentPageIndicator();
}

function commitPdfZoomRender() {
  if (!state.pdfDoc) {
    if (state.pdfBytes) void renderPdfBytes(state.pdfBytes, true);
    return;
  }
  const gen = ++state.pdfRenderGen;
  const scale = state.currentScale;
  state.renderedScale = scale;
  state.renderedPages.clear();
  attachPageObserver(state.pdfDoc, scale, gen);
}

function scheduleCommitPdfZoom(immediate: boolean) {
  if (state.pdfWheelTimer) {
    window.clearTimeout(state.pdfWheelTimer);
    state.pdfWheelTimer = null;
  }
  if (immediate) {
    commitPdfZoomRender();
  } else {
    state.pdfWheelTimer = window.setTimeout(() => {
      state.pdfWheelTimer = null;
      commitPdfZoomRender();
    }, 160);
  }
}

function zoomPdfByFactor(factor: number, immediate = true, anchorX?: number, anchorY?: number) {
  if (!state.pdfDoc && !state.pdfBytes) return;
  const nextScale = Math.max(0.45, Math.min(3.2, Number((state.currentScale * factor).toFixed(4))));
  if (Math.abs(nextScale - state.currentScale) < 0.0005) return;

  state.zoomMode = "manual";
  state.manualScale = nextScale;
  state.currentScale = nextScale;
  updateZoomLabel();

  if (state.pdfDoc) {
    applyPdfVisualScale(nextScale, anchorX, anchorY);
    scheduleCommitPdfZoom(immediate);
  } else if (state.pdfBytes) {
    scheduleCommitPdfZoom(immediate);
  }
}

function resetPdfZoom() {
  state.zoomMode = "fit";
  if (!state.pdfDoc && !state.pdfBytes) return;
  const fitScale = computeTargetScale(state.pdfBasePageWidth);
  state.currentScale = fitScale;
  updateZoomLabel();
  if (state.pdfDoc) {
    applyPdfVisualScale(fitScale);
  }
  scheduleCommitPdfZoom(true);
  showToast("PDF: 自适应宽度", 1100);
}

function fitPdfInPlace(immediate = false) {
  if (state.zoomMode !== "fit") return;
  if (!state.pdfDoc) {
    if (state.pdfBytes) void renderPdfBytes(state.pdfBytes, true);
    return;
  }
  const fitScale = computeTargetScale(state.pdfBasePageWidth);
  state.currentScale = fitScale;
  updateZoomLabel();
  applyPdfVisualScale(fitScale);
  scheduleCommitPdfZoom(immediate);
}

async function saveActiveFile(): Promise<boolean> {
  if (!state.activeFile || !editorView) return false;
  if (!isEditableFile(state.activeFile)) {
    showToast("该脚本文件为只读预览（仅支持保存 LaTeX 相关文件）", 2200);
    return false;
  }
  const content = editorView.state.doc.toString();
  const res = await callTool<{ mtimeMs: number }>("app_write_file", {
    file_path: state.activeFile,
    content,
  });
  state.activeFileMtimeMs = res.mtimeMs;
  setDirty(false);
  return true;
}

// ================= COMPILATION & DIAGNOSTICS =================

function setCompilingUI(active: boolean) {
  state.compiling = active;
  el.btnCompile.disabled = active;
  el.compileSpinner.classList.toggle("hidden", !active);
  el.compileLabel.textContent = active ? "编译中…" : "编译";
}

function renderDiagnostics(res: CompileResult | null) {
  state.lastCompile = res;
  if (!res) {
    el.btnDiagBadge.classList.add("hidden");
    return;
  }

  const errCount = res.errors.length;
  const warnCount = res.warnings.length;
  el.btnDiagBadge.classList.remove("hidden", "ok", "error", "warn");
  if (!res.ok || errCount > 0) {
    el.btnDiagBadge.classList.add("error");
    el.btnDiagBadge.textContent = `✕ ${errCount || 1} 错误`;
  } else if (warnCount > 0) {
    el.btnDiagBadge.classList.add("warn");
    el.btnDiagBadge.textContent = `✓ ${(res.durationMs / 1000).toFixed(1)}s · ${warnCount} 警告`;
  } else {
    el.btnDiagBadge.classList.add("ok");
    el.btnDiagBadge.textContent = `✓ ${(res.durationMs / 1000).toFixed(1)}s`;
  }

  el.diagTitle.textContent = `编译结果 (${res.compiler}/${res.engine}) · ${errCount} 错误, ${warnCount} 警告${res.preservedPreviousPdf ? " · 已保留上一版 PDF" : ""}`;
  el.diagLog.textContent = res.logTail || "(无日志)";
  el.btnFixErrors.classList.toggle("hidden", res.ok && errCount === 0);

  el.diagList.innerHTML = "";
  const all = [...res.errors, ...res.warnings];
  if (all.length === 0) {
    const empty = document.createElement("div");
    empty.className = "diag-item";
    empty.textContent = "编译通过，无错误或警告。";
    el.diagList.appendChild(empty);
  } else {
    for (const item of all) {
      const row = document.createElement("div");
      row.className = "diag-item";
      const badge = document.createElement("span");
      badge.className = `diag-badge ${item.severity}`;
      badge.textContent = item.severity === "error" ? "ERR" : "WARN";
      const loc = document.createElement("span");
      loc.className = "diag-loc";
      loc.textContent = `${item.relFile}${item.line ? `:${item.line}` : ""}`;
      const msg = document.createElement("span");
      msg.className = "diag-msg";
      msg.textContent = item.message;
      row.append(badge, loc, msg);
      row.addEventListener("click", () => {
        void openEditorFile(item.file, item.line ?? 1);
      });
      el.diagList.appendChild(row);
    }
  }

  if (!res.ok) {
    el.diagDrawer.classList.remove("hidden");
  }
}

async function saveAndCompile(saveFirst = true) {
  if (!state.rootFile || state.compiling) return;
  if (state.autoCompileTimer) {
    window.clearTimeout(state.autoCompileTimer);
    state.autoCompileTimer = null;
  }
  setCompilingUI(true);
  try {
    if (saveFirst && state.dirty && isEditableFile(state.activeFile)) {
      await saveActiveFile();
    }
    const { compileResult, projectFiles } = await callTool<{
      compileResult: CompileResult;
      projectFiles: ProjectFileItem[];
    }>("app_compile", {
      root_file: state.rootFile,
      active_file: state.activeFile ?? state.rootFile,
      engine: el.engineSelect.value || "auto",
    });

    if (projectFiles?.length) {
      state.projectFiles = projectFiles;
      populateFileSelect();
    }
    state.synctexExists = compileResult.synctexExists;
    renderDiagnostics(compileResult);

    if (compileResult.ok && compileResult.pdfExists) {
      el.diagDrawer.classList.add("hidden");
      state.pdfPath = compileResult.pdfPath;
      state.pdfMtimeMs = compileResult.pdfMtimeMs;
      await loadPdfFromServer(compileResult.pdfPath, true);
      showToast(`编译成功 (${(compileResult.durationMs / 1000).toFixed(1)}s)`);
    } else if (!compileResult.ok) {
      showToast(
        compileResult.preservedPreviousPdf
          ? "编译失败（已保留上一版 PDF 预览）"
          : "编译失败，请查看诊断信息",
        3000
      );
    }
  } catch (err) {
    showToast(`编译出错: ${err instanceof Error ? err.message : String(err)}`, 3500);
  } finally {
    setCompilingUI(false);
  }
}

// ================= PDF VIEWER (pdf.js + Selectable TextLayer) =================

function base64ToUint8Array(b64: string): Uint8Array {
  const bin = atob(b64);
  const arr = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    arr[i] = bin.charCodeAt(i);
  }
  return arr;
}

async function fetchPdfBytesChunked(pdfPath: string): Promise<{ bytes: Uint8Array; mtimeMs: number }> {
  const first = await callTool<{
    chunkBase64: string;
    chunkIndex: number;
    totalChunks: number;
    totalBytes: number;
    mtimeMs: number;
  }>("app_get_pdf", { pdf_path: pdfPath, chunk_index: 0 });

  const chunks: Uint8Array[] = [base64ToUint8Array(first.chunkBase64)];
  for (let i = 1; i < first.totalChunks; i++) {
    const next = await callTool<{ chunkBase64: string }>("app_get_pdf", {
      pdf_path: pdfPath,
      chunk_index: i,
    });
    chunks.push(base64ToUint8Array(next.chunkBase64));
  }

  const full = new Uint8Array(first.totalBytes);
  let offset = 0;
  for (const c of chunks) {
    full.set(c, offset);
    offset += c.length;
  }
  return { bytes: full, mtimeMs: first.mtimeMs };
}

function computeTargetScale(basePageWidthPt: number): number {
  if (state.zoomMode === "manual") {
    return state.manualScale;
  }
  const avail = Math.max(240, el.pdfScroll.clientWidth - 28);
  return Math.max(0.5, Math.min(2.6, avail / basePageWidthPt));
}

function updateZoomLabel() {
  el.btnZoomFit.textContent =
    state.zoomMode === "fit" ? "适应" : `${Math.round(state.currentScale * 100)}%`;
}

async function loadPdfFromServer(pdfPath: string, preserveScroll: boolean) {
  el.pdfStatusLabel.textContent = "PDF 加载中…";
  try {
    const { bytes, mtimeMs } = await fetchPdfBytesChunked(pdfPath);
    state.pdfBytes = bytes;
    state.pdfMtimeMs = mtimeMs;
    await renderPdfBytes(bytes, preserveScroll);
    const kb = Math.round(bytes.byteLength / 1024);
    el.pdfStatusLabel.textContent = `${getRelFile(pdfPath)} (${state.totalPages} 页 · ${kb} KB)`;
  } catch (err) {
    el.pdfStatusLabel.textContent = "PDF 加载失败";
    showToast(`PDF 加载失败: ${err instanceof Error ? err.message : String(err)}`, 3000);
  }
}

function attachPageObserver(doc: pdfjsLib.PDFDocumentProxy, scale: number, gen: number) {
  if (state.pageObserver) {
    state.pageObserver.disconnect();
    state.pageObserver = null;
  }
  state.pageObserver = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        if (entry.isIntersecting) {
          const wrapper = entry.target as HTMLDivElement;
          const pageNum = Number(wrapper.dataset.page);
          if (!state.renderedPages.has(pageNum)) {
            void renderSinglePage(doc, pageNum, wrapper, scale, gen);
          }
        }
      }
    },
    {
      root: el.pdfScroll,
      rootMargin: "700px 0px",
    }
  );
  for (const child of Array.from(el.pdfPages.children)) {
    state.pageObserver.observe(child);
  }
}

async function renderPdfBytes(bytes: Uint8Array, preserveScroll: boolean) {
  const gen = ++state.pdfRenderGen;
  const prevScrollTop = preserveScroll ? el.pdfScroll.scrollTop : 0;

  if (state.pageObserver) {
    state.pageObserver.disconnect();
    state.pageObserver = null;
  }
  if (state.pdfDoc) {
    try {
      await state.pdfDoc.destroy();
    } catch {
      // ignore
    }
    state.pdfDoc = null;
  }

  // Copy bytes because pdfjs transfers/detaches buffer internally
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const loadingTask = pdfjsLib.getDocument({ data: copy });
  const doc = await loadingTask.promise;
  if (gen !== state.pdfRenderGen) {
    void doc.destroy();
    return;
  }

  state.pdfDoc = doc;
  state.totalPages = doc.numPages;
  state.renderedPages.clear();

  const firstPage = await doc.getPage(1);
  if (gen !== state.pdfRenderGen) return;
  const baseVp = firstPage.getViewport({ scale: 1 });
  state.pdfBasePageWidth = baseVp.width;
  state.pdfBasePageHeight = baseVp.height;

  const scale = computeTargetScale(baseVp.width);
  state.currentScale = scale;
  state.renderedScale = scale;
  updateZoomLabel();

  el.pdfEmpty.classList.add("hidden");
  el.pdfPages.innerHTML = "";

  // Build accurately-sized page shells first so scroll position restores immediately!
  const defaultW = Math.round(baseVp.width * scale);
  const defaultH = Math.round(baseVp.height * scale);

  for (let p = 1; p <= doc.numPages; p++) {
    const wrapper = document.createElement("div");
    wrapper.className = "pdf-page-wrapper";
    wrapper.dataset.page = String(p);
    wrapper.dataset.scale = String(scale);
    wrapper.dataset.renderedScale = String(scale);
    wrapper.dataset.baseWidth = String(baseVp.width);
    wrapper.dataset.baseHeight = String(baseVp.height);
    wrapper.style.width = `${defaultW}px`;
    wrapper.style.height = `${defaultH}px`;
    wrapper.style.setProperty("--scale-factor", String(scale));

    const badge = document.createElement("div");
    badge.className = "pdf-page-badge";
    badge.textContent = `${p}`;
    wrapper.appendChild(badge);

    const canvas = document.createElement("canvas");
    wrapper.appendChild(canvas);

    const textLayerDiv = document.createElement("div");
    textLayerDiv.className = "textLayer";
    wrapper.appendChild(textLayerDiv);

    const hlLayer = document.createElement("div");
    hlLayer.className = "synctex-highlight-layer";
    wrapper.appendChild(hlLayer);

    el.pdfPages.appendChild(wrapper);
  }

  if (preserveScroll) {
    el.pdfScroll.scrollTop = prevScrollTop;
  }

  // Lazy-render visible & nearby pages using IntersectionObserver for instant startup
  attachPageObserver(doc, scale, gen);
  updateCurrentPageIndicator();
}

async function renderSinglePage(
  doc: pdfjsLib.PDFDocumentProxy,
  pageNum: number,
  wrapper: HTMLDivElement,
  scale: number,
  gen: number
) {
  if (gen !== state.pdfRenderGen || state.renderedPages.has(pageNum)) return;
  state.renderedPages.add(pageNum);

  try {
    const page = await doc.getPage(pageNum);
    if (gen !== state.pdfRenderGen) return;

    const baseVp = page.getViewport({ scale: 1 });
    wrapper.dataset.baseWidth = String(baseVp.width);
    wrapper.dataset.baseHeight = String(baseVp.height);

    const viewport = page.getViewport({ scale });
    const dpr = Math.min(window.devicePixelRatio || 1, 2.5);

    wrapper.style.width = `${viewport.width}px`;
    wrapper.style.height = `${viewport.height}px`;
    wrapper.style.setProperty("--scale-factor", String(scale));
    wrapper.dataset.scale = String(scale);

    // Render to an offscreen canvas so existing page bitmap stays visible with zero flicker!
    const newCanvas = document.createElement("canvas");
    newCanvas.width = Math.floor(viewport.width * dpr);
    newCanvas.height = Math.floor(viewport.height * dpr);
    newCanvas.style.width = `${viewport.width}px`;
    newCanvas.style.height = `${viewport.height}px`;

    const ctx = newCanvas.getContext("2d");
    if (!ctx) return;

    await page.render({
      canvasContext: ctx,
      viewport,
      transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : undefined,
    }).promise;

    if (gen !== state.pdfRenderGen) return;

    const oldCanvas = wrapper.querySelector("canvas");
    if (oldCanvas) {
      oldCanvas.replaceWith(newCanvas);
    } else {
      wrapper.prepend(newCanvas);
    }
    wrapper.dataset.renderedScale = String(scale);

    // Render selectable TextLayer accurately over the canvas
    const textLayerDiv = wrapper.querySelector(".textLayer") as HTMLDivElement;
    textLayerDiv.style.transform = "";
    textLayerDiv.innerHTML = "";
    const textContent = await page.getTextContent();
    if (gen !== state.pdfRenderGen) return;

    const textLayer = new pdfjsLib.TextLayer({
      textContentSource: textContent,
      container: textLayerDiv,
      viewport,
    });
    await textLayer.render();
  } catch {
    state.renderedPages.delete(pageNum);
  }
}

function updateCurrentPageIndicator() {
  if (state.totalPages === 0) {
    el.pageIndicator.textContent = "0 / 0";
    return;
  }
  const scrollMid = el.pdfScroll.scrollTop + el.pdfScroll.clientHeight * 0.3;
  let active = 1;
  for (const child of Array.from(el.pdfPages.children) as HTMLDivElement[]) {
    if (child.offsetTop <= scrollMid) {
      active = Number(child.dataset.page) || active;
    } else {
      break;
    }
  }
  state.currentPage = active;
  el.pageIndicator.textContent = `${active} / ${state.totalPages}`;
}

// ================= SYNCTEX BIDIRECTIONAL =================

async function runForwardSync(explicitLine?: number, explicitColumn?: number) {
  if (!state.pdfPath || !state.activeFile || !editorView) return;
  const head = editorView.state.selection.main.head;
  const lineObj = editorView.state.doc.lineAt(head);
  const line = explicitLine ?? lineObj.number;
  const column = explicitColumn ?? (explicitLine === undefined ? head - lineObj.from + 1 : 1);
  try {
    const res = await callTool<{
      ok: boolean;
      page?: number;
      boxes?: Array<{ page: number; h: number; v: number; w: number; height: number }>;
      error?: string;
    }>("app_synctex_forward", {
      pdf_path: state.pdfPath,
      tex_file: state.activeFile,
      line,
      column,
    });

    if (!res.ok || !res.page || !res.boxes?.length) {
      showToast("未找到对应 PDF 位置（请先编译生成 SyncTeX）");
      return;
    }

    const wrapper = el.pdfPages.querySelector(
      `.pdf-page-wrapper[data-page="${res.page}"]`
    ) as HTMLDivElement | null;
    if (!wrapper) return;

    const scale = Number(wrapper.dataset.scale || state.currentScale);
    const firstBox = res.boxes[0];
    const targetTop = wrapper.offsetTop + Math.max(0, (firstBox.v - firstBox.height) * scale - 120);
    el.pdfScroll.scrollTo({ top: targetTop, behavior: "smooth" });

    // Ensure page is rendered
    if (state.pdfDoc && !state.renderedPages.has(res.page)) {
      await renderSinglePage(state.pdfDoc, res.page, wrapper, scale, state.pdfRenderGen);
    }

    const hlLayer = wrapper.querySelector(".synctex-highlight-layer") as HTMLDivElement;
    hlLayer.innerHTML = "";
    for (const b of res.boxes.filter((x) => x.page === res.page)) {
      const div = document.createElement("div");
      div.className = "synctex-box";
      div.style.left = `${Math.max(0, b.h * scale - 2)}px`;
      div.style.top = `${Math.max(0, (b.v - b.height) * scale - 2)}px`;
      div.style.width = `${Math.max(18, b.w * scale + 4)}px`;
      div.style.height = `${Math.max(12, b.height * scale + 4)}px`;
      hlLayer.appendChild(div);
    }
    window.setTimeout(() => {
      hlLayer.innerHTML = "";
    }, 2500);
  } catch (err) {
    showToast(`SyncTeX 定位失败: ${err instanceof Error ? err.message : String(err)}`);
  }
}

async function resolveReverseSync(page: number, pdfX: number, pdfY: number) {
  if (!state.pdfPath || !state.synctexExists) return null;
  try {
    const res = await callTool<{ ok: boolean; file?: string; line?: number }>("app_synctex_reverse", {
      pdf_path: state.pdfPath,
      page,
      x: pdfX,
      y: pdfY,
    });
    if (res.ok && res.file && res.line) {
      return { file: res.file, line: res.line };
    }
  } catch {
    // ignore
  }
  return null;
}

// ================= SELECTION POPOVER, QUOTES & COMMENTS =================

function hidePopover() {
  el.popover.classList.add("hidden");
  el.popoverCommentBox.classList.add("hidden");
  el.popoverTextarea.value = "";
  state.pendingSelection = null;
}

function positionPopover(x: number, y: number) {
  el.popover.classList.remove("hidden");
  const pw = el.popover.offsetWidth || 280;
  const ph = el.popover.offsetHeight || 42;
  const left = Math.max(8, Math.min(window.innerWidth - pw - 8, x - pw / 2));
  let top = y - ph - 10;
  if (top < 48) {
    top = Math.min(window.innerHeight - ph - 8, y + 18);
  }
  el.popover.style.left = `${left}px`;
  el.popover.style.top = `${top}px`;
}

function formatSelectionLoc(sel: PendingSelection): string {
  if (sel.source === "tex") {
    const range =
      sel.startLine && sel.endLine && sel.endLine !== sel.startLine
        ? `L${sel.startLine}-${sel.endLine}`
        : sel.startLine
        ? `L${sel.startLine}`
        : "";
    return `${sel.relFile}${range ? `:${range}` : ""}`;
  }
  const srcPart = sel.startLine ? `${sel.relFile}:L${sel.startLine} · ` : "";
  return `${srcPart}PDF p.${sel.page ?? "?"}`;
}

function showSelectionPopover(sel: PendingSelection, openCommentImmediately = false) {
  state.pendingSelection = sel;
  el.popoverLoc.textContent = formatSelectionLoc(sel);
  el.btnPopJump.textContent = sel.source === "tex" ? "→ PDF" : "← 源码";
  el.btnPopQuote.classList.toggle("hidden", !state.canUpdateContext);
  el.btnPopAttachComment.classList.toggle("hidden", !state.canUpdateContext);
  el.btnPopSendComment.classList.toggle("hidden", !state.canSendMessage);
  el.btnPopComment.classList.toggle("hidden", !state.canUpdateContext && !state.canSendMessage);

  const preview =
    sel.selectedText.length > 180 ? sel.selectedText.slice(0, 180) + "…" : sel.selectedText;
  el.popoverExcerpt.textContent = preview;

  if (openCommentImmediately) {
    el.popoverCommentBox.classList.remove("hidden");
  } else {
    el.popoverCommentBox.classList.add("hidden");
  }
  positionPopover(sel.anchorX, sel.anchorY);
  if (openCommentImmediately) {
    el.popoverTextarea.focus();
  }
}

function formatQuoteLabel(q: QuoteRecord): string {
  const prefix = q.comment ? "评论" : "引用";
  const lineStr =
    q.startLine && q.endLine && q.endLine !== q.startLine
      ? `:L${q.startLine}-${q.endLine}`
      : q.startLine
      ? `:L${q.startLine}`
      : q.page
      ? ` p.${q.page}`
      : "";
  return `${prefix} · ${q.relFile}${lineStr}`;
}

function formatQuoteForModel(q: QuoteRecord): string {
  const lines: string[] = [];
  const origin =
    q.source === "pdf"
      ? `PDF 渲染视图 (第 ${q.page ?? "?"} 页)`
      : "LaTeX 源码视图";
  const lineRange =
    q.startLine && q.endLine && q.endLine !== q.startLine
      ? `L${q.startLine}-L${q.endLine}`
      : q.startLine
      ? `L${q.startLine}`
      : "未映射行号";

  lines.push(`[LaTeX Studio ${q.comment ? "评论" : "引用"}]`);
  lines.push(`来源: ${origin}`);
  lines.push(`文件: ${q.file} (${lineRange})`);
  lines.push("选中内容:");
  lines.push("```");
  lines.push(q.selectedText);
  lines.push("```");
  if (q.comment) {
    lines.push(`用户评论: ${q.comment}`);
  }
  return lines.join("\n");
}

async function syncQuotesToHostAndServer() {
  renderQuotesTray();
  if (state.canUpdateContext) {
    try {
      await app.updateModelContext({
        content: state.quotes.map((q) => ({
          type: "text" as const,
          text: formatQuoteForModel(q),
          _meta: {
            "com.google.antigravity/ui": {
              label: formatQuoteLabel(q),
            },
          },
        })),
      });
    } catch (err) {
      showToast(`挂载上下文失败: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  if (state.rootFile) {
    try {
      await callTool("app_save_quotes", {
        root_file: state.rootFile,
        quotes: state.quotes,
      });
    } catch {
      // non-fatal
    }
  }
}

function renderQuotesTray() {
  if (state.quotes.length === 0) {
    el.quotesTray.classList.add("hidden");
    return;
  }
  el.quotesTray.classList.remove("hidden");
  el.quotesCount.textContent = `已挂载到 Antigravity 对话框：${state.quotes.length} 处`;
  el.btnSendAllQuotes.classList.toggle("hidden", !state.canSendMessage);
  el.quotesChips.innerHTML = "";

  for (const q of state.quotes) {
    const chip = document.createElement("div");
    chip.className = "quote-chip";
    chip.title = `${formatQuoteLabel(q)}\n${q.comment ? `评论: ${q.comment}\n` : ""}${q.selectedText}`;

    const tag = document.createElement("span");
    tag.className = "quote-chip-tag";
    tag.textContent = formatQuoteLabel(q);

    const text = document.createElement("span");
    text.className = "quote-chip-text";
    text.textContent = q.comment ? q.comment : q.selectedText.replace(/\s+/g, " ");

    const rm = document.createElement("button");
    rm.className = "quote-chip-rm";
    rm.textContent = "×";
    rm.title = "移除此引用";
    rm.addEventListener("click", (e) => {
      e.stopPropagation();
      state.quotes = state.quotes.filter((item) => item.id !== q.id);
      void syncQuotesToHostAndServer();
    });

    chip.addEventListener("click", () => {
      if (q.file) void openEditorFile(q.file, q.startLine ?? 1);
    });

    chip.append(tag, text, rm);
    el.quotesChips.appendChild(chip);
  }
}

async function addSelectionAsQuote(comment?: string) {
  const sel = state.pendingSelection;
  if (!sel) return;
  const record: QuoteRecord = {
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    source: sel.source,
    file: sel.file,
    relFile: sel.relFile,
    startLine: sel.startLine,
    endLine: sel.endLine,
    page: sel.page,
    selectedText: sel.selectedText,
    comment: comment?.trim() || undefined,
    createdAt: Date.now(),
  };
  state.quotes.push(record);
  hidePopover();
  await syncQuotesToHostAndServer();
  showToast(comment ? "评论已挂载到 Antigravity 对话框" : "已引用到 Antigravity 对话框");
}

async function sendCommentNow(comment: string) {
  const sel = state.pendingSelection;
  if (!sel || !state.canSendMessage) return;
  const record: QuoteRecord = {
    id: `${Date.now()}`,
    source: sel.source,
    file: sel.file,
    relFile: sel.relFile,
    startLine: sel.startLine,
    endLine: sel.endLine,
    page: sel.page,
    selectedText: sel.selectedText,
    comment: comment.trim() || "请检查并优化这一处。",
    createdAt: Date.now(),
  };
  const messageText = formatQuoteForModel(record);
  hidePopover();
  try {
    await app.sendMessage({
      role: "user",
      content: [{ type: "text", text: messageText }],
    });
    showToast("已发送到 Antigravity 对话");
  } catch (err) {
    showToast(`发送失败: ${err instanceof Error ? err.message : String(err)}`, 3000);
  }
}

// ================= UI EVENTS =================

function hasNestedSubdirs(node: WorkspaceTreeNode | null): boolean {
  return Boolean(node?.children?.some((c) => c.type === "dir"));
}

function expandAncestorsInTree(tree: WorkspaceTreeNode | null, targetPath: string | null) {
  if (!tree) return;
  state.expandedDirs.add(tree.path);
  if (!targetPath) return;

  function dfs(node: WorkspaceTreeNode): boolean {
    if (node.type === "file") {
      return node.path === targetPath;
    }
    let found = false;
    for (const child of node.children ?? []) {
      if (dfs(child)) found = true;
    }
    if (found) {
      state.expandedDirs.add(node.path);
    }
    return found;
  }

  dfs(tree);
}

function expandAncestors(targetPath: string | null) {
  expandAncestorsInTree(state.workspaceTree, targetPath);
  expandAncestorsInTree(getActiveTreeRoot(), targetPath);
}

function collectDirPaths(node: WorkspaceTreeNode | null, out: string[] = []): string[] {
  if (!node) return out;
  if (node.type === "dir") {
    out.push(node.path);
    for (const child of node.children ?? []) {
      collectDirPaths(child, out);
    }
  }
  return out;
}

function compactWorkspaceTree(node: WorkspaceTreeNode): WorkspaceTreeNode {
  if (node.type !== "dir") return node;
  let compactedChildren = (node.children ?? []).map(compactWorkspaceTree);

  const flattenSingleChildDirs = (cur: WorkspaceTreeNode): WorkspaceTreeNode => {
    let curNode = cur;
    while (
      curNode.type === "dir" &&
      curNode.children &&
      curNode.children.length === 1 &&
      curNode.children[0].type === "dir"
    ) {
      const only = curNode.children[0];
      curNode = {
        ...only,
        name: `${curNode.name} / ${only.name}`,
      };
    }
    return curNode;
  };

  compactedChildren = compactedChildren.map((c) => (c.type === "dir" ? flattenSingleChildDirs(c) : c));
  return {
    ...node,
    children: compactedChildren,
  };
}

function buildDocumentLogicTree(projectFiles: ProjectFileItem[], rootFile: string | null): WorkspaceTreeNode | null {
  if (!rootFile || projectFiles.length === 0) return null;
  const slashIdx = rootFile.lastIndexOf("/");
  const rootDir = slashIdx >= 0 ? rootFile.slice(0, slashIdx) : ".";
  const rootName = rootDir.split("/").filter(Boolean).pop() || "Document";

  const rootNode: WorkspaceTreeNode = {
    name: `${rootName} (文档引用树)`,
    path: rootDir,
    relPath: ".",
    type: "dir",
    children: [],
  };

  const dirMap = new Map<string, WorkspaceTreeNode>([[".", rootNode]]);
  const ensureDir = (relDir: string): WorkspaceTreeNode => {
    if (!relDir || relDir === ".") return rootNode;
    const existing = dirMap.get(relDir);
    if (existing) return existing;
    const parts = relDir.split("/").filter(Boolean);
    let curParent = rootNode;
    let accRel = "";
    for (const part of parts) {
      accRel = accRel ? `${accRel}/${part}` : part;
      let next = dirMap.get(accRel);
      if (!next) {
        next = {
          name: part,
          path: `${rootDir}/${accRel}`,
          relPath: accRel,
          type: "dir",
          children: [],
        };
        curParent.children!.push(next);
        dirMap.set(accRel, next);
      }
      curParent = next;
    }
    return curParent;
  };

  for (const item of projectFiles) {
    const cleanRel = item.relPath.replace(/^\.\//, "");
    const parts = cleanRel.split("/");
    const fileName = parts.pop() || cleanRel;
    const relDir = parts.join("/") || ".";
    const parent = ensureDir(relDir);
    const dot = fileName.lastIndexOf(".");
    const ext = dot >= 0 ? fileName.slice(dot).toLowerCase() : "";
    parent.children!.push({
      name: fileName,
      path: item.path,
      relPath: cleanRel,
      type: "file",
      ext,
      editable: EDITABLE_EXTS.has(ext),
    });
  }

  return rootNode;
}

function getActiveTreeRoot(): WorkspaceTreeNode | null {
  switch (state.treeViewMode) {
    case "compact":
      return state.workspaceTree ? compactWorkspaceTree(state.workspaceTree) : null;
    case "document":
      return buildDocumentLogicTree(state.projectFiles, state.rootFile) ?? state.workspaceTree;
    case "all":
      return state.allFilesTree ?? state.workspaceTree;
    case "workspace":
    default:
      return state.workspaceTree;
  }
}

const TREE_VIEW_LABELS: Record<TreeViewMode, string> = {
  workspace: "工作区文件",
  compact: "精简目录",
  document: "文档结构",
  all: "全部文件",
};

async function switchTreeViewMode(mode: TreeViewMode) {
  state.treeViewMode = mode;
  el.treeViewLabel.textContent = TREE_VIEW_LABELS[mode];
  for (const item of Array.from(el.treeViewMenu.querySelectorAll(".tree-menu-item")) as HTMLButtonElement[]) {
    const active = item.dataset.view === mode;
    item.classList.toggle("active", active);
    const check = item.querySelector(".tree-menu-check");
    if (check) check.textContent = active ? "✓" : "";
  }
  el.treeViewMenu.classList.add("hidden");

  if (mode === "all" && state.workspaceDir && !state.allFilesTree) {
    try {
      const res = await callTool<{ workspaceTree: WorkspaceTreeNode | null }>("app_get_tree", {
        workspace_dir: state.workspaceDir,
        include_all: true,
      });
      state.allFilesTree = res.workspaceTree;
    } catch (err) {
      showToast(`加载全部文件失败: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  const root = getActiveTreeRoot();
  expandAncestorsInTree(root, state.activeFile);
  renderWorkspaceTree();
}

function setTreeVisible(visible: boolean) {
  state.treeVisible = visible;
  el.treePane.classList.toggle("hidden", !visible);
  el.resizerTree.classList.toggle("hidden", !visible);
  el.treeCollapsedRail.classList.toggle("hidden", visible || !state.workspaceTree);
  el.treeIconOpen.classList.toggle("hidden", !visible);
  el.treeIconClosed.classList.toggle("hidden", visible);
  el.btnToggleTree.classList.toggle("is-open", visible);
  el.btnToggleTree.setAttribute("aria-pressed", String(visible));
  el.btnToggleTree.title = visible
    ? `收起工作区侧边栏 (${MOD_LABEL}B / ${MOD_LABEL}1)`
    : `展开工作区侧边栏 (${MOD_LABEL}B / ${MOD_LABEL}1)`;
  if (visible) {
    el.treePane.style.width = `${state.treeWidthPx}px`;
  }
  if (state.zoomMode === "fit" && (state.pdfDoc || state.pdfBytes)) {
    window.setTimeout(() => {
      fitPdfInPlace(true);
    }, 30);
  }
}

function makeSvgIcon(svgInner: string): HTMLElement {
  const span = document.createElement("span");
  span.className = "tree-icon";
  span.innerHTML = svgInner;
  return span;
}

function createTreeIcon(node: WorkspaceTreeNode): HTMLElement {
  if (node.type === "dir") {
    const color =
      node.name === "tools" ? "#8b5cf6" : node.name === "build" ? "#6366f1" : "#64748b";
    return makeSvgIcon(
      `<svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="${color}" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round"><path d="M1.8 4.2A1.4 1.4 0 0 1 3.2 2.8h2.8l1.2 1.4h5.6a1.4 1.4 0 0 1 1.4 1.4v6.2a1.4 1.4 0 0 1-1.4 1.4H3.2a1.4 1.4 0 0 1-1.4-1.4z"/></svg>`
    );
  }

  switch (node.ext) {
    case ".tex": {
      const span = document.createElement("span");
      span.className = "tree-icon tree-tex-glyph";
      span.textContent = "T";
      return span;
    }
    case ".pdf":
      return makeSvgIcon(
        `<svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="#ef4444" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round"><path d="M3.5 2.2h6.2l3 3v8.6a1 1 0 0 1-1 1H3.5a1 1 0 0 1-1-1V3.2a1 1 0 0 1 1-1z"/><path d="M9.5 2.2v3.2h3.2"/><path d="M5.2 10.6c1.1-2.4 2.3-3.5 2.8-3.5s.6 1.5-.2 2.7c-.8 1.2-2.2 1.5-2.6.8zm1.8-.3c1.2-.6 2.9-.7 3.8-.2"/></svg>`
      );
    case ".cls":
    case ".sty":
    case ".dtx":
    case ".ins":
      return makeSvgIcon(
        `<svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="#2563eb" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M5.5 4.5L2.2 8l3.3 3.5"/><path d="M10.5 4.5L13.8 8l-3.3 3.5"/><path d="M9 3.2L7 12.8"/></svg>`
      );
    case ".bib":
      return makeSvgIcon(
        `<svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="#6366f1" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round"><path d="M3 2.8h4.2a1.6 1.6 0 0 1 1.6 1.6v8.8a1.2 1.2 0 0 0-1.2-1.2H3z"/><path d="M13 2.8H8.8a1.6 1.6 0 0 0-1.6 1.6v8.8a1.2 1.2 0 0 1 1.2-1.2H13z"/></svg>`
      );
    case ".py":
      return makeSvgIcon(
        `<svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="#0d9488" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round"><path d="M5.5 6.2V4.1a1.6 1.6 0 0 1 1.6-1.6h2.2a1.6 1.6 0 0 1 1.6 1.6v2.1a1.4 1.4 0 0 1-1.4 1.4H6.5A1.4 1.4 0 0 0 5.1 9v2.9a1.6 1.6 0 0 0 1.6 1.6h2.2a1.6 1.6 0 0 0 1.6-1.6V9.8"/><circle cx="7.1" cy="4.3" r="0.6" fill="#0d9488"/><circle cx="8.9" cy="11.7" r="0.6" fill="#0d9488"/></svg>`
      );
    case ".sh":
      return makeSvgIcon(
        `<svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="#10b981" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M3 4.5l3.5 3.2L3 10.9"/><path d="M8.5 11.2h4.5"/></svg>`
      );
    default:
      return makeSvgIcon(
        `<svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="#64748b" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round"><path d="M3.5 2.2h6.2l3 3v8.6a1 1 0 0 1-1 1H3.5a1 1 0 0 1-1-1V3.2a1 1 0 0 1 1-1z"/><path d="M9.5 2.2v3.2h3.2"/></svg>`
      );
  }
}

function renderWorkspaceTree() {
  el.treeContent.innerHTML = "";
  const root = getActiveTreeRoot();
  if (!root) return;

  const renderNode = (node: WorkspaceTreeNode, container: HTMLElement, isRoot = false) => {
    const row = document.createElement("div");
    row.className = "tree-row";
    if (isRoot) row.classList.add("root-dir");
    row.title = node.relPath === "." ? node.path : node.relPath;

    if (node.type === "dir") {
      const expanded = state.expandedDirs.has(node.path);
      const icon = createTreeIcon(node);
      const name = document.createElement("span");
      name.className = "tree-name";
      name.textContent = node.name;

      row.append(icon, name);
      row.addEventListener("click", () => {
        if (state.expandedDirs.has(node.path)) {
          state.expandedDirs.delete(node.path);
        } else {
          state.expandedDirs.add(node.path);
        }
        renderWorkspaceTree();
      });
      container.appendChild(row);

      if (expanded && node.children && node.children.length > 0) {
        const childrenWrap = document.createElement("div");
        childrenWrap.className = "tree-children";
        for (const child of node.children) {
          renderNode(child, childrenWrap, false);
        }
        container.appendChild(childrenWrap);
      }
      return;
    }

    const isActive = node.path === state.activeFile || node.path === state.pdfPath;
    if (isActive) row.classList.add("active");
    const isBinary = isBinaryAsset(node);
    if (!node.editable && node.ext !== ".pdf") row.classList.add("muted");

    const icon = createTreeIcon(node);
    const name = document.createElement("span");
    name.className = "tree-name";
    name.textContent = node.name;

    row.append(icon, name);

    if (node.path === state.rootFile) {
      const badge = document.createElement("span");
      badge.className = "tree-badge";
      badge.textContent = "main";
      row.appendChild(badge);
    }

    row.addEventListener("click", () => {
      if (node.ext === ".pdf") {
        state.pdfPath = node.path;
        renderWorkspaceTree();
        void loadPdfFromServer(node.path, false);
        showToast(`已预览 ${node.name}`, 1600);
        return;
      }
      if (!isBinary) {
        if (node.ext === ".tex" && !state.projectFiles.some((f) => f.path === node.path)) {
          void switchProject(node.path, state.workspaceDir ?? undefined);
          return;
        }
        void openEditorFile(node.path);
        return;
      }
      showToast(`${node.name} 为二进制/图片资源，请点击 PDF 预览或外部查看`, 2000);
    });

    container.appendChild(row);
  };

  renderNode(root, el.treeContent, true);
}

function populateFileSelect() {
  el.fileSelect.innerHTML = "";
  for (const f of state.projectFiles) {
    const opt = document.createElement("option");
    opt.value = f.path;
    const prefix = f.kind === "root" ? "★ " : f.kind === "bib" ? "📚 " : "  ";
    opt.textContent = `${prefix}${f.relPath}`;
    el.fileSelect.appendChild(opt);
  }
  if (state.activeFile) {
    el.fileSelect.value = state.activeFile;
  }
}

function renderDiscoveredRoots() {
  el.discoveredList.innerHTML = "";
  const combined = new Map<string, string>();
  for (const r of state.discoveredRoots) {
    combined.set(r.path, `${r.name} (${r.dir.split("/").slice(-2).join("/")})`);
  }
  for (const p of state.recentProjects) {
    if (!combined.has(p)) {
      combined.set(p, p.split("/").slice(-2).join("/"));
    }
  }
  for (const [fullPath, label] of combined.entries()) {
    const chip = document.createElement("button");
    chip.className = "discovered-chip";
    chip.textContent = label;
    chip.title = fullPath;
    chip.addEventListener("click", () => {
      void switchProject(fullPath);
    });
    el.discoveredList.appendChild(chip);
  }
}

async function applyStudioPayload(payload: StudioPayload) {
  state.discoveredRoots = payload.discoveredRoots ?? state.discoveredRoots;
  state.recentProjects = payload.recentProjects ?? state.recentProjects;
  renderDiscoveredRoots();

  if (payload.workspaceDir !== undefined) {
    if (state.workspaceDir !== payload.workspaceDir) {
      state.allFilesTree = null;
    }
    state.workspaceDir = payload.workspaceDir;
  }
  if (payload.workspaceTree !== undefined) {
    state.workspaceTree = payload.workspaceTree;
  }

  if (state.workspaceTree) {
    state.expandedDirs.add(state.workspaceTree.path);
    expandAncestors(payload.rootFile ?? null);
    expandAncestors(payload.activeFile ?? null);
    if (!state.treeInitialized) {
      state.treeInitialized = true;
      if (hasNestedSubdirs(state.workspaceTree) || !payload.rootFile) {
        setTreeVisible(true);
      } else {
        setTreeVisible(false);
      }
    } else {
      el.treeCollapsedRail.classList.toggle("hidden", state.treeVisible);
    }
    renderWorkspaceTree();
  }

  if (!payload.rootFile) {
    if (!payload.workspaceDir) {
      el.pathBar.classList.remove("hidden");
    } else {
      showToast("已打开文件夹，请在左侧目录树中选择或新建 .tex 文件", 2600);
    }
    return;
  }

  const rootChanged = state.rootFile !== payload.rootFile;
  state.rootFile = payload.rootFile;
  state.projectFiles = payload.projectFiles ?? [];
  state.engine = payload.engine || "auto";
  el.engineSelect.value = state.engine;
  state.pdfPath = payload.pdfPath;
  state.synctexExists = payload.synctexExists;
  if (rootChanged && Array.isArray(payload.quotes)) {
    state.quotes = payload.quotes;
    renderQuotesTray();
  }

  populateFileSelect();
  renderWorkspaceTree();
  if (payload.compileResult) {
    renderDiagnostics(payload.compileResult);
  }

  const targetFile = payload.activeFile || payload.rootFile;
  await openEditorFile(targetFile, payload.jumpLine ?? null, !rootChanged && targetFile === state.activeFile);

  if (payload.pdfExists && payload.pdfPath) {
    const shouldReloadPdf =
      rootChanged ||
      !state.pdfDoc ||
      (payload.pdfMtimeMs !== null && payload.pdfMtimeMs !== state.pdfMtimeMs);
    if (shouldReloadPdf) {
      await loadPdfFromServer(payload.pdfPath, !rootChanged);
    }
  } else {
    el.pdfEmpty.classList.remove("hidden");
    el.pdfPages.innerHTML = "";
  }
}

async function switchProject(texOrDirPath: string, workspaceDir?: string) {
  if (!texOrDirPath.trim()) return;
  try {
    const payload = await callTool<StudioPayload>("app_open_project", {
      tex_file: texOrDirPath.trim(),
      ...(workspaceDir ? { workspace_dir: workspaceDir } : {}),
    });
    el.pathBar.classList.add("hidden");
    await applyStudioPayload(payload);
    showToast(`已打开 ${getRelFile(payload.rootFile ?? payload.workspaceDir ?? texOrDirPath)}`);
  } catch (err) {
    showToast(`打开失败: ${err instanceof Error ? err.message : String(err)}`, 3000);
  }
}

function wireEvents() {
  // Workspace tree toggle, rail, view modes, and IDEA toolbar actions
  el.btnToggleTree.addEventListener("click", () => setTreeVisible(!state.treeVisible));
  el.treeCollapsedRail.addEventListener("click", () => setTreeVisible(true));
  el.btnTreeClose.addEventListener("click", () => setTreeVisible(false));
  el.btnTreeRefresh.addEventListener("click", async () => {
    state.allFilesTree = null;
    const target = state.activeFile || state.workspaceDir;
    if (target) {
      await switchProject(target, state.workspaceDir ?? undefined);
      if (state.treeViewMode === "all") {
        await switchTreeViewMode("all");
      }
    }
  });
  el.btnTreeLocate.addEventListener("click", () => {
    if (!state.activeFile) return;
    expandAncestors(state.activeFile);
    renderWorkspaceTree();
    const activeRow = el.treeContent.querySelector(".tree-row.active") as HTMLElement | null;
    activeRow?.scrollIntoView({ block: "center", behavior: "smooth" });
  });
  el.btnTreeExpandAll.addEventListener("click", () => {
    const root = getActiveTreeRoot();
    for (const dirPath of collectDirPaths(root)) {
      state.expandedDirs.add(dirPath);
    }
    renderWorkspaceTree();
  });
  el.btnTreeCollapseAll.addEventListener("click", () => {
    const root = getActiveTreeRoot();
    state.expandedDirs.clear();
    if (root) state.expandedDirs.add(root.path);
    renderWorkspaceTree();
  });
  el.btnTreeView.addEventListener("click", (e) => {
    e.stopPropagation();
    el.treeViewMenu.classList.toggle("hidden");
  });
  for (const item of Array.from(el.treeViewMenu.querySelectorAll(".tree-menu-item")) as HTMLButtonElement[]) {
    item.addEventListener("click", () => {
      const mode = (item.dataset.view as TreeViewMode) || "workspace";
      void switchTreeViewMode(mode);
    });
  }

  // Track which pane user is interacting with for Cmd+= / - / 0
  for (const evt of ["mouseenter", "mousedown", "focusin"] as const) {
    el.texPane.addEventListener(evt, () => {
      state.lastActivePane = "tex";
    });
    el.pdfPane.addEventListener(evt, () => {
      state.lastActivePane = "pdf";
    });
  }

  // TeX font-size buttons & Cmd/Ctrl + Wheel zoom
  el.btnFontDec.addEventListener("click", () => setEditorFontSize(state.editorFontSize - 1));
  el.btnFontReset.addEventListener("click", () => setEditorFontSize(12.5));
  el.btnFontInc.addEventListener("click", () => setEditorFontSize(state.editorFontSize + 1));

  el.editorHost.addEventListener(
    "wheel",
    (e) => {
      if (isPrimaryMod(e)) {
        e.preventDefault();
        state.lastActivePane = "tex";
        const dy = normalizeWheelDeltaY(e);
        if (dy === 0) return;
        state.texWheelAccum += dy;
        if (state.texWheelResetTimer) window.clearTimeout(state.texWheelResetTimer);
        state.texWheelResetTimer = window.setTimeout(() => {
          state.texWheelAccum = 0;
          state.texWheelResetTimer = null;
        }, 250);
        const THRESHOLD = 55;
        while (Math.abs(state.texWheelAccum) >= THRESHOLD) {
          const step = state.texWheelAccum < 0 ? 0.5 : -0.5;
          setEditorFontSize(state.editorFontSize + step, false);
          state.texWheelAccum += state.texWheelAccum > 0 ? -THRESHOLD : THRESHOLD;
        }
      }
    },
    { passive: false }
  );

  el.pdfScroll.addEventListener(
    "wheel",
    (e) => {
      if (isPrimaryMod(e)) {
        e.preventDefault();
        state.lastActivePane = "pdf";
        const dy = normalizeWheelDeltaY(e);
        if (dy === 0) return;
        const sensitivity = 0.0014;
        const factor = Math.exp(-dy * sensitivity);
        const rect = el.pdfScroll.getBoundingClientRect();
        const anchorX = e.clientX - rect.left;
        const anchorY = e.clientY - rect.top;
        zoomPdfByFactor(factor, false, anchorX, anchorY);
      }
    },
    { passive: false }
  );

  // File switch
  el.fileSelect.addEventListener("change", () => {
    if (el.fileSelect.value) {
      void openEditorFile(el.fileSelect.value);
    }
  });

  // Path bar
  el.btnOpenPath.addEventListener("click", () => {
    el.pathBar.classList.toggle("hidden");
    if (!el.pathBar.classList.contains("hidden")) {
      el.pathInput.value = state.workspaceDir ?? state.rootFile ?? "";
      el.pathInput.focus();
    }
  });
  el.btnPathClose.addEventListener("click", () => el.pathBar.classList.add("hidden"));
  el.btnPathGo.addEventListener("click", () => void switchProject(el.pathInput.value));
  el.pathInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter") void switchProject(el.pathInput.value);
  });

  // Compile & SyncTeX
  el.btnCompile.addEventListener("click", () => void saveAndCompile(true));
  el.btnForwardSync.addEventListener("click", () => void runForwardSync());

  // Diagnostics drawer
  el.btnDiagBadge.addEventListener("click", () => el.diagDrawer.classList.toggle("hidden"));
  el.btnDiagClose.addEventListener("click", () => el.diagDrawer.classList.add("hidden"));
  el.btnToggleLog.addEventListener("click", () => el.diagLog.classList.toggle("hidden"));
  el.btnFixErrors.addEventListener("click", async () => {
    if (!state.lastCompile || !state.canSendMessage) return;
    const errs = state.lastCompile.errors
      .slice(0, 8)
      .map((e) => `- ${e.file}:${e.line ?? "?"}: ${e.message}`)
      .join("\n");
    const msg = `请修复当前 LaTeX 编译错误并重新编译：\nRoot: ${state.lastCompile.rootFile}\n${errs || state.lastCompile.logTail.slice(-1500)}`;
    await app.sendMessage({ role: "user", content: [{ type: "text", text: msg }] });
    showToast("已将编译报错发送给 Agent 修复");
  });

  // Open in Antigravity native file tab
  el.btnOpenNative.addEventListener("click", async () => {
    if (!state.activeFile) return;
    try {
      await app.request(
        {
          method: "com.google.antigravity/toggle-aux-pane",
          params: { tabType: "fileView", uri: `file://${encodeURI(state.activeFile)}` },
        } as unknown as Parameters<typeof app.request>[0],
        z.object({ isError: z.boolean().optional() }).passthrough()
      );
    } catch {
      showToast("当前宿主不支持外部标签页打开");
    }
  });

  // PDF Zoom controls
  el.btnZoomIn.addEventListener("click", () => zoomPdfByFactor(1.15, true));
  el.btnZoomOut.addEventListener("click", () => zoomPdfByFactor(1 / 1.15, true));
  el.btnZoomFit.addEventListener("click", () => resetPdfZoom());

  // Track PDF scroll page indicator
  el.pdfScroll.addEventListener("scroll", () => {
    updateCurrentPageIndicator();
  });

  // 3-Pane independent resizable splitters (Tree | TeX | PDF)
  let activeResizer: "tree" | "editor" | null = null;
  const finishResizing = () => {
    if (!activeResizer) return;
    activeResizer = null;
    el.resizerTree.classList.remove("dragging");
    el.resizerEditor.classList.remove("dragging");
    document.body.classList.remove("is-resizing");
    fitPdfInPlace(true);
  };

  el.resizerTree.addEventListener("mousedown", (e) => {
    activeResizer = "tree";
    el.resizerTree.classList.add("dragging");
    document.body.classList.add("is-resizing");
    e.preventDefault();
  });
  el.resizerTree.addEventListener("dblclick", () => {
    state.treeWidthPx = 224;
    el.treePane.style.width = "224px";
    fitPdfInPlace(true);
  });

  el.resizerEditor.addEventListener("mousedown", (e) => {
    activeResizer = "editor";
    el.resizerEditor.classList.add("dragging");
    document.body.classList.add("is-resizing");
    e.preventDefault();
  });
  el.resizerEditor.addEventListener("dblclick", () => {
    state.texSplitPct = 48;
    el.texPane.style.flex = "0 0 48%";
    fitPdfInPlace(true);
  });

  window.addEventListener("mousemove", (e) => {
    if (!activeResizer) return;
    if (activeResizer === "tree") {
      const rect = el.workspace.getBoundingClientRect();
      const widthPx = Math.max(150, Math.min(440, e.clientX - rect.left));
      state.treeWidthPx = Math.round(widthPx);
      el.treePane.style.width = `${state.treeWidthPx}px`;
    } else {
      const rect = el.splitMain.getBoundingClientRect();
      const pct = Math.max(18, Math.min(82, ((e.clientX - rect.left) / rect.width) * 100));
      state.texSplitPct = Number(pct.toFixed(2));
      el.texPane.style.flex = `0 0 ${state.texSplitPct}%`;
    }
  });
  window.addEventListener("mouseup", finishResizing);
  window.addEventListener("blur", finishResizing);

  // Left .tex selection -> Floating Quote/Comment Popover
  const handleTexSelection = () => {
    if (!editorView || !state.activeFile) return;
    const sel = editorView.state.selection.main;
    if (sel.empty) return;
    const selectedText = editorView.state.doc.sliceString(sel.from, sel.to).trim();
    if (!selectedText) return;

    const startLine = editorView.state.doc.lineAt(sel.from).number;
    const endLine = editorView.state.doc.lineAt(sel.to).number;
    const coords = editorView.coordsAtPos(sel.to) || editorView.coordsAtPos(sel.from);
    if (!coords) return;

    showSelectionPopover({
      source: "tex",
      file: state.activeFile,
      relFile: getRelFile(state.activeFile),
      startLine,
      endLine,
      selectedText,
      anchorX: coords.left,
      anchorY: coords.top,
    });
  };
  el.editorHost.addEventListener("mouseup", () => window.setTimeout(handleTexSelection, 15));
  el.editorHost.addEventListener("keyup", (e) => {
    if (e.shiftKey) window.setTimeout(handleTexSelection, 15);
  });

  const getPdfHitFromMouseEvent = (
    e: MouseEvent
  ): { page: number; pdfX: number; pdfY: number } | null => {
    const target = e.target as HTMLElement | null;
    const wrapper = target?.closest(".pdf-page-wrapper") as HTMLDivElement | null;
    if (!wrapper) return null;
    const page = Number(wrapper.dataset.page) || 1;
    const scale = Number(wrapper.dataset.scale || state.currentScale);
    const wrapRect = wrapper.getBoundingClientRect();
    const pdfX = Math.max(0, (e.clientX - wrapRect.left) / scale);
    const pdfY = Math.max(0, (e.clientY - wrapRect.top) / scale);
    return { page, pdfX, pdfY };
  };

  // Right PDF Cmd/Ctrl + Left-Click (or Shift + Left-Click) -> SyncTeX reverse jump to left .tex
  el.pdfScroll.addEventListener("mousedown", (e) => {
    if (e.button === 0 && isPrimaryMod(e) && !e.altKey) {
      const hit = getPdfHitFromMouseEvent(e);
      if (!hit) return;
      e.preventDefault();
      window.getSelection()?.removeAllRanges();
      hidePopover();
      void (async () => {
        const mapped = await resolveReverseSync(hit.page, hit.pdfX, hit.pdfY);
        if (!mapped) {
          showToast("未检测到 SyncTeX 映射（请先重新编译）");
          return;
        }
        await openEditorFile(mapped.file, mapped.line);
        showToast(`已跳转到 ${getRelFile(mapped.file)}:L${mapped.line}`, 1600);
      })();
    }
  });

  // Right PDF text selection -> Floating Quote/Comment Popover + SyncTeX resolution
  el.pdfScroll.addEventListener("mouseup", (e) => {
    if (isPrimaryMod(e)) return;
    window.setTimeout(async () => {
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed || sel.rangeCount === 0) return;
      const selectedText = sel.toString().trim();
      if (!selectedText) return;

      const range = sel.getRangeAt(0);
      const containerNode =
        range.commonAncestorContainer.nodeType === Node.ELEMENT_NODE
          ? (range.commonAncestorContainer as HTMLElement)
          : range.commonAncestorContainer.parentElement;
      const wrapper = containerNode?.closest(".pdf-page-wrapper") as HTMLDivElement | null;
      if (!wrapper) return;

      const page = Number(wrapper.dataset.page) || 1;
      const scale = Number(wrapper.dataset.scale || state.currentScale);
      const rect = range.getBoundingClientRect();
      const wrapRect = wrapper.getBoundingClientRect();
      const pdfX = Math.max(0, (rect.left - wrapRect.left) / scale);
      const pdfY = Math.max(0, (rect.top + Math.min(rect.height, 24) / 2 - wrapRect.top) / scale);

      const token = ++state.selectionToken;
      const pending: PendingSelection = {
        source: "pdf",
        file: state.activeFile || state.rootFile || "",
        relFile: getRelFile(state.activeFile || state.rootFile || ""),
        page,
        selectedText,
        anchorX: rect.left + rect.width / 2,
        anchorY: rect.top,
      };
      showSelectionPopover(pending);

      // Enrich with exact SyncTeX source file & line
      const mapped = await resolveReverseSync(page, pdfX, pdfY);
      if (mapped && token === state.selectionToken && state.pendingSelection) {
        state.pendingSelection.file = mapped.file;
        state.pendingSelection.relFile = getRelFile(mapped.file);
        state.pendingSelection.startLine = mapped.line;
        state.pendingSelection.endLine = mapped.line;
        el.popoverLoc.textContent = formatSelectionLoc(state.pendingSelection);
      }
    }, 15);
  });

  // Right PDF double-click -> SyncTeX reverse jump to left .tex + quick quote/comment for figures/equations!
  el.pdfScroll.addEventListener("dblclick", async (e) => {
    const hit = getPdfHitFromMouseEvent(e);
    if (!hit) return;

    const mapped = await resolveReverseSync(hit.page, hit.pdfX, hit.pdfY);
    if (!mapped) {
      showToast("未检测到 SyncTeX 映射（请先重新编译）");
      return;
    }

    await openEditorFile(mapped.file, mapped.line);
    const lineText =
      editorView && mapped.line <= editorView.state.doc.lines
        ? editorView.state.doc.line(mapped.line).text.trim()
        : "";
    showSelectionPopover({
      source: "pdf",
      file: mapped.file,
      relFile: getRelFile(mapped.file),
      startLine: mapped.line,
      endLine: mapped.line,
      page: hit.page,
      selectedText:
        lineText || `[PDF 第 ${hit.page} 页位置 (${Math.round(hit.pdfX)}, ${Math.round(hit.pdfY)})]`,
      anchorX: e.clientX,
      anchorY: e.clientY,
    });
  });

  // Popover buttons
  el.btnPopClose.addEventListener("click", () => hidePopover());
  el.btnPopQuote.addEventListener("click", () => void addSelectionAsQuote());
  el.btnPopComment.addEventListener("click", () => {
    el.popoverCommentBox.classList.remove("hidden");
    if (state.pendingSelection) {
      positionPopover(state.pendingSelection.anchorX, state.pendingSelection.anchorY);
    }
    el.popoverTextarea.focus();
  });
  el.btnPopJump.addEventListener("click", async () => {
    const sel = state.pendingSelection;
    if (!sel) return;
    if (sel.source === "tex") {
      await runForwardSync(sel.startLine);
    } else if (sel.file && sel.startLine) {
      await openEditorFile(sel.file, sel.startLine);
    }
    hidePopover();
  });
  el.btnPopAttachComment.addEventListener("click", () => {
    void addSelectionAsQuote(el.popoverTextarea.value || "请检查此处");
  });
  el.btnPopSendComment.addEventListener("click", () => {
    void sendCommentNow(el.popoverTextarea.value);
  });
  el.popoverTextarea.addEventListener("keydown", (e) => {
    if (isPrimaryMod(e) && e.key === "Enter") {
      e.preventDefault();
      void sendCommentNow(el.popoverTextarea.value);
    } else if (e.key === "Escape") {
      hidePopover();
    }
  });

  // Bottom Quotes tray controls
  el.btnClearQuotes.addEventListener("click", () => {
    state.quotes = [];
    void syncQuotesToHostAndServer();
    showToast("已清空挂载引用");
  });
  el.btnSendAllQuotes.addEventListener("click", async () => {
    if (state.quotes.length === 0 || !state.canSendMessage) return;
    const body = state.quotes.map((q, idx) => `### 第 ${idx + 1} 处\n${formatQuoteForModel(q)}`).join("\n\n");
    const prompt = `请根据以下 ${state.quotes.length} 处 LaTeX 引用/评论进行检查与修改：\n\n${body}`;
    await app.sendMessage({ role: "user", content: [{ type: "text", text: prompt }] });
    state.quotes = [];
    await syncQuotesToHostAndServer();
    showToast("已发送全部引用/评论到 Antigravity 对话");
  });

  // Dismiss popover & tree menu when clicking outside
  document.addEventListener("mousedown", (e) => {
    const t = e.target as HTMLElement | null;
    if (!t) return;
    if (!el.popover.classList.contains("hidden") && !el.popover.contains(t)) {
      hidePopover();
    }
    if (
      !el.treeViewMenu.classList.contains("hidden") &&
      !el.treeViewMenu.contains(t) &&
      !el.btnTreeView.contains(t)
    ) {
      el.treeViewMenu.classList.add("hidden");
    }
  });

  // Modifier-key cursor feedback, zoom/sidebar shortcuts & Escape
  window.addEventListener("keydown", (e) => {
    if (isPrimaryModKey(e.key)) {
      document.body.classList.add("mod-key-held");
      return;
    }
    if (e.key === "Escape") {
      hidePopover();
      el.diagDrawer.classList.add("hidden");
      el.treeViewMenu.classList.add("hidden");
      return;
    }
    if (isPrimaryMod(e) && !e.altKey) {
      if (e.key === "=" || e.key === "+") {
        e.preventDefault();
        if (state.lastActivePane === "tex") {
          setEditorFontSize(state.editorFontSize + 1);
        } else {
          zoomPdfByFactor(1.15, true);
        }
      } else if (e.key === "-" && !e.shiftKey) {
        e.preventDefault();
        if (state.lastActivePane === "tex") {
          setEditorFontSize(state.editorFontSize - 1);
        } else {
          zoomPdfByFactor(1 / 1.15, true);
        }
      } else if (e.key === "0" && !e.shiftKey) {
        e.preventDefault();
        if (state.lastActivePane === "tex") {
          setEditorFontSize(12.5);
        } else {
          resetPdfZoom();
        }
      } else if ((e.key.toLowerCase() === "b" || e.key === "1") && !e.shiftKey) {
        e.preventDefault();
        setTreeVisible(!state.treeVisible);
      }
    }
  });
  window.addEventListener("keyup", (e) => {
    if (!isPrimaryMod(e)) {
      document.body.classList.remove("mod-key-held");
    }
  });
  window.addEventListener("blur", () => {
    document.body.classList.remove("mod-key-held");
  });
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) {
      document.body.classList.remove("mod-key-held");
    }
  });

  // Re-fit PDF on pane resize
  new ResizeObserver(() => {
    if (state.zoomMode !== "fit" || (!state.pdfDoc && !state.pdfBytes)) return;
    fitPdfInPlace(false);
  }).observe(el.pdfScroll);
}

// ================= EXTERNAL EDIT POLLING (SYNC WITH AGENT EDITS) =================

function startPolling() {
  window.setInterval(async () => {
    if (document.hidden || state.compiling || !state.rootFile || !state.activeFile) return;
    try {
      const poll = await callTool<{
        activeFileMtimeMs: number | null;
        pdfMtimeMs: number | null;
        pdfExists: boolean;
        synctexExists: boolean;
      }>("app_poll_state", {
        root_file: state.rootFile,
        active_file: state.activeFile,
      });

      state.synctexExists = poll.synctexExists;

      // Agent edited the currently open .tex file -> reload cleanly if user has no unsaved edits
      if (
        !state.dirty &&
        poll.activeFileMtimeMs !== null &&
        state.activeFileMtimeMs !== null &&
        Math.abs(poll.activeFileMtimeMs - state.activeFileMtimeMs) > 10
      ) {
        await openEditorFile(state.activeFile, null, true);
      }

      // Agent or external tool recompiled PDF -> live refresh right pane preserving scroll!
      if (
        poll.pdfExists &&
        state.pdfPath &&
        poll.pdfMtimeMs !== null &&
        state.pdfMtimeMs !== null &&
        Math.abs(poll.pdfMtimeMs - state.pdfMtimeMs) > 10
      ) {
        await loadPdfFromServer(state.pdfPath, true);
      }
    } catch {
      // ignore transient poll errors
    }
  }, 2000);
}

// ================= BOOTSTRAP =================

function applyPlatformShortcutHints() {
  if (IS_MAC) return;
  for (const node of Array.from(document.querySelectorAll("[title]")) as HTMLElement[]) {
    if (node.title.includes("⌘")) {
      node.title = node.title.replace(/⌘⌥/g, "Ctrl+Alt+").replace(/⌘/g, "Ctrl+");
    }
  }
  for (const node of Array.from(document.querySelectorAll(".hint-text")) as HTMLElement[]) {
    if (node.textContent && node.textContent.includes("⌘")) {
      node.textContent = node.textContent.replace(/⌘/g, "Ctrl+");
    }
  }
}

async function bootstrap() {
  applyPlatformShortcutHints();
  initEditor("");
  wireEvents();

  // Register MCP App handlers BEFORE connect()
  app.ontoolinput = () => {
    el.pdfStatusLabel.textContent = "正在加载 LaTeX 项目…";
  };

  app.ontoolresult = (result) => {
    const payload = result.structuredContent as unknown as StudioPayload | undefined;
    if (payload) {
      void applyStudioPayload(payload);
    }
  };

  app.onhostcontextchanged = (ctx) => {
    applyTheme(ctx);
  };

  await app.connect();
  applyTheme(app.getHostContext());

  const caps = app.getHostCapabilities();
  state.canSendMessage = Boolean(caps?.message);
  state.canUpdateContext = Boolean(caps?.updateModelContext);

  startPolling();
}

void bootstrap();
