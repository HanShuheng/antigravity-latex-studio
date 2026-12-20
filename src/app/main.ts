import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
  type McpUiHostContext,
} from "@modelcontextprotocol/ext-apps";
import {
  Decoration,
  EditorView,
  highlightActiveLine,
  highlightActiveLineGutter,
  keymap,
  lineNumbers,
  type DecorationSet,
} from "@codemirror/view";
import { EditorState, StateEffect, StateField } from "@codemirror/state";
import { defaultKeymap, history, historyKeymap } from "@codemirror/commands";
import { highlightSelectionMatches, searchKeymap } from "@codemirror/search";
import { bracketMatching } from "@codemirror/language";
import * as pdfjsLib from "pdfjs-dist/build/pdf.min.mjs";
import * as pdfjsWorker from "pdfjs-dist/build/pdf.worker.min.mjs";
import { z } from "zod";
import { latexHighlightStyle, latexStreamLanguage } from "./latex_lang";
import {
  createTranslator,
  detectInitialLocale,
  IS_MAC,
  MOD_LABEL,
  resolveLocale,
  saveLocalePreference,
  type I18nKey,
  type Locale,
} from "./i18n";

// Run PDF.js worker in-thread so it works under strict single-file MCP App CSP (no blob:/external worker)
(globalThis as unknown as { pdfjsWorker: unknown }).pdfjsWorker = pdfjsWorker;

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

interface PageSlot {
  pageNum: number;
  wrapper: HTMLDivElement;
  canvas: HTMLCanvasElement;
  textLayerDiv: HTMLDivElement;
  hlLayer: HTMLDivElement;
  baseWidth: number;
  baseHeight: number;
  widthPx: number;
  heightPx: number;
  topPx: number;
  renderedScale: number;
  textScale: number;
  textLayer: pdfjsLib.TextLayer | null;
  pdfPage: pdfjsLib.PDFPageProxy | null;
  lastUsedAt: number;
}

// PDF layout & memory budget constants (must match styles.css)
const PDF_PAD_TOP = 14;
const PDF_PAD_BOTTOM = 32;
const PDF_PAD_X = 24;
const PDF_PAGE_GAP = 12;
const MAX_RENDERED_PAGES = 8;
const MAX_CANVAS_PIXELS = 4_500_000;
const PDF_ZOOM_COMMIT_DEBOUNCE_MS = 200;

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
  btnOpenPath: document.getElementById("btn-open-path") as HTMLButtonElement,
  projectChipLabel: document.getElementById("project-chip-label") as HTMLSpanElement,
  engineSelect: document.getElementById("engine-select") as HTMLSelectElement,
  btnCompile: document.getElementById("btn-compile") as HTMLButtonElement,
  compileSpinner: document.getElementById("compile-spinner") as HTMLSpanElement,
  compileIcon: document.getElementById("compile-icon") as unknown as SVGSVGElement,
  compileLabel: document.getElementById("compile-label") as HTMLSpanElement,
  chkAutocompile: document.getElementById("chk-autocompile") as HTMLInputElement,
  btnDiagBadge: document.getElementById("btn-diag-badge") as HTMLButtonElement,
  btnLang: document.getElementById("btn-lang") as HTMLButtonElement,
  btnShortcuts: document.getElementById("btn-shortcuts") as HTMLButtonElement,
  shortcutsPopover: document.getElementById("shortcuts-popover") as HTMLDivElement,
  shortcutsList: document.getElementById("shortcuts-list") as HTMLDivElement,

  fileSelect: document.getElementById("file-select") as HTMLSelectElement,
  btnForwardSync: document.getElementById("btn-forward-sync") as HTMLButtonElement,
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
  treeContent: document.getElementById("tree-content") as HTMLDivElement,
  resizerTree: document.getElementById("resizer-tree") as HTMLDivElement,
  splitMain: document.getElementById("split-main") as HTMLDivElement,
  texPane: document.getElementById("tex-pane") as HTMLElement,
  resizerEditor: document.getElementById("resizer-editor") as HTMLDivElement,
  pdfPane: document.getElementById("pdf-pane") as HTMLElement,
  btnFontDec: document.getElementById("btn-font-dec") as HTMLButtonElement,
  btnFontReset: document.getElementById("btn-font-reset") as HTMLButtonElement,
  btnFontInc: document.getElementById("btn-font-inc") as HTMLButtonElement,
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
type PdfStatusKind = "default" | "loading" | "projectLoading" | "loaded" | "error";

const initialLocaleInfo = detectInitialLocale();

// App state
const state = {
  locale: initialLocaleInfo.locale as Locale,
  manualLocale: initialLocaleInfo.manual,

  workspaceDir: null as string | null,
  workspaceTree: null as WorkspaceTreeNode | null,
  allFilesTree: null as WorkspaceTreeNode | null,
  treeViewMode: "workspace" as TreeViewMode,
  expandedDirs: new Set<string>(),
  treeNodeByPath: new Map<string, WorkspaceTreeNode>(),
  treeVisible: false,
  treeInitialized: false,
  treeWidthPx: 224,
  texSplitPct: 48,
  activeResizer: null as "tree" | "editor" | null,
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
  pdfSizeBytes: 0,
  pdfStatusKind: "default" as PdfStatusKind,
  synctexExists: false,
  lastCompile: null as CompileResult | null,
  compiling: false,
  quotes: [] as QuoteRecord[],
  pendingSelection: null as PendingSelection | null,
  selectionToken: 0,

  // PDF viewer bounded state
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
  lastPageText: "0 / 0",
  pageSlots: [] as PageSlot[],
  visiblePages: new Set<number>(),
  renderedPages: new Set<number>(),
  renderQueue: [] as number[],
  renderQueueRunning: false,
  renderingPageNum: null as number | null,
  activeRenderTask: null as pdfjsLib.RenderTask | null,
  activeTextLayerTask: null as pdfjsLib.TextLayer | null,
  pdfContentHeight: 0,
  pdfContentWidth: 0,
  pageObserver: null as IntersectionObserver | null,

  // Zoom / scroll coalescing
  isPdfZooming: false,
  zoomRafId: null as number | null,
  pendingZoomFactor: 1,
  pendingZoomAnchorX: undefined as number | undefined,
  pendingZoomAnchorY: undefined as number | undefined,
  scrollRafId: null as number | null,

  // Host capabilities
  canSendMessage: true,
  canUpdateContext: true,

  // Timers & accumulators
  autoCompileTimer: null as number | null,
  pdfWheelTimer: null as number | null,
  texWheelAccum: 0,
  texWheelResetTimer: null as number | null,
  syncClearTimer: null as number | null,
  toastTimer: null as number | null,
  suppressEditorChange: false,
  pollInFlight: false,
};

const t = createTranslator(() => state.locale);

const app = new App({ name: "LaTeX Studio", version: "1.0.0" }, {});
let editorView: EditorView | null = null;

function pathBaseName(p: string): string {
  const clean = p.replace(/\/+$/, "");
  const idx = clean.lastIndexOf("/");
  return idx >= 0 ? clean.slice(idx + 1) : clean;
}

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
  return pathBaseName(absPath) || absPath;
}

function applyHostContext(ctx: McpUiHostContext | undefined) {
  if (!ctx) return;
  if (ctx.theme) {
    applyDocumentTheme(ctx.theme);
    document.documentElement.dataset.theme = ctx.theme;
  }
  if (ctx.styles?.variables) {
    applyHostStyleVariables(ctx.styles.variables);
  }
  if (ctx.locale && !state.manualLocale) {
    const hostLocale = resolveLocale(ctx.locale);
    if (hostLocale !== state.locale) {
      state.locale = hostLocale;
      applyI18n();
    }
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

// ================= INTERNATIONALIZATION (i18n) =================

const TREE_VIEW_LABEL_KEYS: Record<TreeViewMode, I18nKey> = {
  workspace: "tree.mode.workspace",
  compact: "tree.mode.compact",
  document: "tree.mode.document",
  all: "tree.mode.all",
};

function updateProjectChipLabel() {
  const target = state.workspaceDir || state.rootFile;
  if (target) {
    const name = pathBaseName(target) || target;
    el.projectChipLabel.textContent = name;
    el.btnOpenPath.title = `${target}\n${t("toolbar.openProjectTitle")}`;
  } else {
    el.projectChipLabel.textContent = t("toolbar.openProject");
    el.btnOpenPath.title = t("toolbar.openProjectTitle");
  }
}

function updatePdfStatusLabel(kind?: PdfStatusKind) {
  if (kind) state.pdfStatusKind = kind;
  switch (state.pdfStatusKind) {
    case "loading":
      el.pdfStatusLabel.textContent = t("pdf.loading");
      break;
    case "projectLoading":
      el.pdfStatusLabel.textContent = t("pdf.projectLoading");
      break;
    case "error":
      el.pdfStatusLabel.textContent = t("pdf.loadFailed");
      break;
    case "loaded":
      if (state.pdfPath) {
        const kb = Math.round(state.pdfSizeBytes / 1024);
        el.pdfStatusLabel.textContent = t("pdf.statusLoaded", {
          name: getRelFile(state.pdfPath),
          pages: state.totalPages,
          kb,
        });
      } else {
        el.pdfStatusLabel.textContent = t("pdf.statusDefault");
      }
      break;
    case "default":
    default:
      el.pdfStatusLabel.textContent = t("pdf.statusDefault");
      break;
  }
}

function renderShortcutsPopover() {
  const modKey = MOD_LABEL.replace(/\+$/, "");
  const rows: Array<{ desc: string; keys: string[] }> = [
    { desc: t("shortcuts.compile"), keys: [modKey, "S"] },
    { desc: t("shortcuts.forwardSync"), keys: [modKey, t("shortcuts.clickKey"), `${modKey}J`] },
    { desc: t("shortcuts.reverseSync"), keys: [modKey, t("shortcuts.clickKey"), t("shortcuts.dblClickKey")] },
    { desc: t("shortcuts.zoom"), keys: [modKey, t("shortcuts.wheelKey"), "+ / − / 0"] },
    { desc: t("shortcuts.sidebar"), keys: [modKey, "B / 1"] },
    { desc: t("shortcuts.quote"), keys: [t("shortcuts.selectText")] },
  ];

  const frag = document.createDocumentFragment();
  for (const r of rows) {
    const row = document.createElement("div");
    row.className = "shortcut-row";
    const desc = document.createElement("span");
    desc.className = "shortcut-desc";
    desc.textContent = r.desc;
    const keysWrap = document.createElement("span");
    keysWrap.className = "shortcut-keys";
    for (const k of r.keys) {
      const kbd = document.createElement("kbd");
      kbd.textContent = k;
      keysWrap.appendChild(kbd);
    }
    row.append(desc, keysWrap);
    frag.appendChild(row);
  }
  el.shortcutsList.replaceChildren(frag);
}

function applyI18n() {
  document.documentElement.lang = state.locale === "zh" ? "zh-CN" : "en";

  for (const node of Array.from(document.querySelectorAll("[data-i18n]")) as HTMLElement[]) {
    const key = node.dataset.i18n as I18nKey | undefined;
    if (key) node.textContent = t(key);
  }
  for (const node of Array.from(document.querySelectorAll("[data-i18n-title]")) as HTMLElement[]) {
    const key = node.dataset.i18nTitle as I18nKey | undefined;
    if (key) node.title = t(key);
  }
  for (const node of Array.from(
    document.querySelectorAll("[data-i18n-placeholder]")
  ) as HTMLInputElement[]) {
    const key = node.dataset.i18nPlaceholder as I18nKey | undefined;
    if (key) node.placeholder = t(key);
  }

  el.btnLang.textContent = t("toolbar.langToggle");
  el.treeViewLabel.textContent = t(TREE_VIEW_LABEL_KEYS[state.treeViewMode]);
  el.compileLabel.textContent = state.compiling ? t("toolbar.compiling") : t("toolbar.compile");

  const sidebarTitle = state.treeVisible ? t("sidebar.collapseTitle") : t("sidebar.expandTitle");
  el.btnToggleTree.title = sidebarTitle;

  updateProjectChipLabel();
  updateZoomLabel();
  updatePdfStatusLabel();
  renderShortcutsPopover();

  if (state.lastCompile) {
    renderDiagnostics(state.lastCompile, false);
  }
  renderQuotesTray();
  populateFileSelect();
  if (state.treeViewMode === "document" && state.workspaceTree) {
    renderWorkspaceTree();
  }
  if (!el.popover.classList.contains("hidden") && state.pendingSelection) {
    el.btnPopJump.textContent =
      state.pendingSelection.source === "tex" ? t("popover.jumpToPdf") : t("popover.jumpToTex");
  }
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

async function openEditorFile(
  filePath: string,
  jumpLine?: number | null,
  preserveScroll = false,
  skipTreeRender = false
) {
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

  // Ensure dropdown reflects active file (even if outside initial projectFiles)
  if (!Array.from(el.fileSelect.options).some((o) => o.value === data.path)) {
    // Remove placeholder option if present
    if (el.fileSelect.options.length === 1 && el.fileSelect.options[0].value === "") {
      el.fileSelect.innerHTML = "";
    }
    const opt = document.createElement("option");
    opt.value = data.path;
    opt.textContent = getRelFile(data.path);
    el.fileSelect.appendChild(opt);
  }
  el.fileSelect.value = data.path;
  el.fileSelect.title = `${data.path}\n${t("tex.fileSelectTitle")}`;

  if (jumpLine && jumpLine > 0) {
    jumpEditorToLine(jumpLine, true);
  }
  if (!skipTreeRender) {
    const expandedAny = expandAncestors(data.path);
    if (expandedAny || el.treeContent.childElementCount === 0) {
      renderWorkspaceTree();
    } else {
      syncActiveTreeHighlight();
    }
  }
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
    showToast(t("tex.fontToast", { size: clamped }), 1100);
  }
}

// ================= HIGH-PERFORMANCE PDF ENGINE =================

function releaseCanvas(canvas: HTMLCanvasElement) {
  canvas.width = 0;
  canvas.height = 0;
}

function yieldToMain(): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, 0));
}

function cancelActivePdfRenders() {
  state.pdfRenderGen++;
  state.renderQueue.length = 0;
  if (state.activeRenderTask) {
    try {
      state.activeRenderTask.cancel();
    } catch {
      // ignore cancellation errors
    }
    state.activeRenderTask = null;
  }
  if (state.activeTextLayerTask) {
    try {
      state.activeTextLayerTask.cancel();
    } catch {
      // ignore cancellation errors
    }
    state.activeTextLayerTask = null;
  }
  state.renderingPageNum = null;
}

function evictPageSlot(slot: PageSlot) {
  if (state.renderingPageNum === slot.pageNum) return;
  releaseCanvas(slot.canvas);
  if (slot.textLayer) {
    try {
      slot.textLayer.cancel();
    } catch {
      // ignore
    }
    slot.textLayer = null;
  }
  slot.textLayerDiv.replaceChildren();
  slot.textLayerDiv.style.transform = "";
  slot.textLayerDiv.style.removeProperty("--scale-factor");
  slot.renderedScale = 0;
  slot.textScale = 0;
  slot.wrapper.dataset.renderedScale = "0";
  state.renderedPages.delete(slot.pageNum);
  if (slot.pdfPage) {
    try {
      slot.pdfPage.cleanup();
    } catch {
      // ignore
    }
    slot.pdfPage = null;
  }
}

function evictDistantPages() {
  while (state.renderedPages.size > MAX_RENDERED_PAGES) {
    const candidates: PageSlot[] = [];
    for (const pageNum of state.renderedPages) {
      if (state.visiblePages.has(pageNum) || pageNum === state.renderingPageNum) continue;
      const slot = state.pageSlots[pageNum - 1];
      if (slot) candidates.push(slot);
    }
    if (candidates.length === 0) break;
    candidates.sort((a, b) => {
      const distDiff = Math.abs(b.pageNum - state.currentPage) - Math.abs(a.pageNum - state.currentPage);
      if (distDiff !== 0) return distDiff;
      return a.lastUsedAt - b.lastUsedAt;
    });
    evictPageSlot(candidates[0]);
  }
}

function recomputePageLayoutMetrics(scale: number) {
  let y = PDF_PAD_TOP;
  let maxW = 0;
  for (let i = 0; i < state.pageSlots.length; i++) {
    const slot = state.pageSlots[i];
    const w = Math.round(slot.baseWidth * scale);
    const h = Math.round(slot.baseHeight * scale);
    slot.widthPx = w;
    slot.heightPx = h;
    slot.topPx = y;
    if (w > maxW) maxW = w;
    y += h + PDF_PAGE_GAP;
  }
  state.pdfContentHeight =
    state.pageSlots.length > 0 ? y - PDF_PAGE_GAP + PDF_PAD_BOTTOM : 0;
  state.pdfContentWidth = maxW > 0 ? maxW + PDF_PAD_X : 0;
}

function enqueuePageRender(pageNum: number, prioritizeFront = false) {
  const idx = state.renderQueue.indexOf(pageNum);
  if (prioritizeFront) {
    if (idx > 0) state.renderQueue.splice(idx, 1);
    if (idx !== 0) state.renderQueue.unshift(pageNum);
  } else if (idx < 0) {
    state.renderQueue.push(pageNum);
  }
}

function pageNeedsRender(slot: PageSlot, targetScale: number): boolean {
  if (slot.renderedScale <= 0) return true;
  return Math.abs(slot.renderedScale - targetScale) / targetScale > 0.015;
}

function applyPdfVisualScale(nextScale: number, anchorX?: number, anchorY?: number) {
  if (!state.pdfDoc || state.pageSlots.length === 0) return;

  // Read layout metrics ONCE before batching DOM style writes (zero forced reflow)
  const clientW = el.pdfScroll.clientWidth;
  const clientH = el.pdfScroll.clientHeight;
  const prevScrollTop = el.pdfScroll.scrollTop;
  const prevScrollLeft = el.pdfScroll.scrollLeft;
  const prevScrollH = Math.max(1, state.pdfContentHeight || clientH);
  const prevScrollW = Math.max(1, state.pdfContentWidth || clientW);
  const aX = anchorX ?? clientW / 2;
  const aY = anchorY ?? clientH / 2;
  const relY = (prevScrollTop + aY) / prevScrollH;
  const relX = (prevScrollLeft + aX) / prevScrollW;

  let y = PDF_PAD_TOP;
  let maxW = 0;

  for (let i = 0; i < state.pageSlots.length; i++) {
    const slot = state.pageSlots[i];
    const newW = Math.round(slot.baseWidth * nextScale);
    const newH = Math.round(slot.baseHeight * nextScale);
    slot.widthPx = newW;
    slot.heightPx = newH;
    slot.topPx = y;
    if (newW > maxW) maxW = newW;
    y += newH + PDF_PAGE_GAP;

    // Update contained wrapper size ONLY (never --scale-factor on wrapper; canvas scales via CSS 100%)
    slot.wrapper.style.width = `${newW}px`;
    slot.wrapper.style.height = `${newH}px`;
    slot.wrapper.dataset.scale = String(nextScale);

    // GPU-transform only rendered TextLayers (<= MAX_RENDERED_PAGES) without relayouting 16k spans
    if (slot.textScale > 0 && slot.textLayer) {
      const ratio = nextScale / slot.textScale;
      slot.textLayerDiv.style.transform = Math.abs(ratio - 1) > 0.001 ? `scale(${ratio})` : "";
    }
  }

  const newScrollH = state.pageSlots.length > 0 ? y - PDF_PAGE_GAP + PDF_PAD_BOTTOM : 0;
  const newScrollW = maxW > 0 ? maxW + PDF_PAD_X : 0;
  state.pdfContentHeight = newScrollH;
  state.pdfContentWidth = newScrollW;

  const maxTop = Math.max(0, newScrollH - clientH);
  const maxLeft = Math.max(0, newScrollW - clientW);
  el.pdfScroll.scrollTop = Math.max(0, Math.min(maxTop, relY * Math.max(clientH, newScrollH) - aY));
  el.pdfScroll.scrollLeft = Math.max(0, Math.min(maxLeft, relX * Math.max(clientW, newScrollW) - aX));
  updateCurrentPageIndicator();
}

function commitPdfZoomRender() {
  state.isPdfZooming = false;
  if (!state.pdfDoc) {
    if (state.pdfBytes) void renderPdfBytes(state.pdfBytes, true);
    return;
  }

  cancelActivePdfRenders();
  const scale = state.currentScale;
  state.renderedScale = scale;

  const targets =
    state.visiblePages.size > 0
      ? Array.from(state.visiblePages)
      : [Math.min(Math.max(1, state.currentPage), state.totalPages)];
  targets.sort((a, b) => Math.abs(a - state.currentPage) - Math.abs(b - state.currentPage));

  for (const pageNum of targets) {
    const slot = state.pageSlots[pageNum - 1];
    if (slot && pageNeedsRender(slot, scale)) {
      enqueuePageRender(pageNum);
    }
  }

  if (!state.pageObserver) {
    attachPageObserver(state.pdfDoc);
  }
  void pumpPdfRenderQueue();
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
    }, PDF_ZOOM_COMMIT_DEBOUNCE_MS);
  }
}

function zoomPdfByFactor(
  factor: number,
  immediate = true,
  anchorX?: number,
  anchorY?: number,
  alreadyCancelled = false
) {
  if (!state.pdfDoc && !state.pdfBytes) return;
  const nextScale = Math.max(0.45, Math.min(3.2, Number((state.currentScale * factor).toFixed(4))));
  if (Math.abs(nextScale - state.currentScale) < 0.0005) return;

  if (!alreadyCancelled) {
    cancelActivePdfRenders();
  }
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

function flushPendingPdfZoom() {
  state.zoomRafId = null;
  const factor = state.pendingZoomFactor;
  const ax = state.pendingZoomAnchorX;
  const ay = state.pendingZoomAnchorY;
  state.pendingZoomFactor = 1;
  state.pendingZoomAnchorX = undefined;
  state.pendingZoomAnchorY = undefined;
  if (Math.abs(factor - 1) >= 0.0005) {
    zoomPdfByFactor(factor, false, ax, ay, true);
  }
}

function resetPdfZoom() {
  state.zoomMode = "fit";
  state.isPdfZooming = false;
  if (!state.pdfDoc && !state.pdfBytes) return;
  cancelActivePdfRenders();
  const fitScale = computeTargetScale(state.pdfBasePageWidth);
  state.currentScale = fitScale;
  updateZoomLabel();
  if (state.pdfDoc) {
    applyPdfVisualScale(fitScale);
  }
  scheduleCommitPdfZoom(true);
  showToast(t("pdf.fitToast"), 1100);
}

function fitPdfInPlace(immediate = false) {
  if (state.zoomMode !== "fit") return;
  if (!state.pdfDoc) {
    if (state.pdfBytes) void renderPdfBytes(state.pdfBytes, true);
    return;
  }
  const fitScale = computeTargetScale(state.pdfBasePageWidth);
  if (Math.abs(fitScale - state.currentScale) < 0.004) return;
  cancelActivePdfRenders();
  state.currentScale = fitScale;
  updateZoomLabel();
  applyPdfVisualScale(fitScale);
  scheduleCommitPdfZoom(immediate);
}

async function saveActiveFile(): Promise<boolean> {
  if (!state.activeFile || !editorView) return false;
  if (!isEditableFile(state.activeFile)) {
    showToast(t("tex.readOnlySaveToast"), 2200);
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
  el.compileIcon.classList.toggle("hidden", active);
  el.compileLabel.textContent = active ? t("toolbar.compiling") : t("toolbar.compile");
}

function renderDiagnostics(res: CompileResult | null, openDrawerOnError = true) {
  state.lastCompile = res;
  if (!res) {
    el.btnDiagBadge.classList.add("hidden");
    return;
  }

  const errCount = res.errors.length;
  const warnCount = res.warnings.length;
  const sec = (res.durationMs / 1000).toFixed(1);
  el.btnDiagBadge.classList.remove("hidden", "ok", "error", "warn");
  if (!res.ok || errCount > 0) {
    el.btnDiagBadge.classList.add("error");
    el.btnDiagBadge.textContent = t("diag.badgeError", { count: errCount || 1 });
  } else if (warnCount > 0) {
    el.btnDiagBadge.classList.add("warn");
    el.btnDiagBadge.textContent = t("diag.badgeWarn", { sec, count: warnCount });
  } else {
    el.btnDiagBadge.classList.add("ok");
    el.btnDiagBadge.textContent = t("diag.badgeOk", { sec });
  }

  el.diagTitle.textContent = t("diag.summary", {
    compiler: res.compiler,
    engine: res.engine,
    errors: errCount,
    warnings: warnCount,
    preserved: res.preservedPreviousPdf ? t("diag.preservedSuffix") : "",
  });
  el.diagLog.textContent = res.logTail || t("diag.noLog");
  el.btnFixErrors.classList.toggle("hidden", res.ok && errCount === 0);

  const frag = document.createDocumentFragment();
  const all = [...res.errors, ...res.warnings];
  if (all.length === 0) {
    const empty = document.createElement("div");
    empty.className = "diag-item";
    empty.textContent = t("diag.emptyOk");
    frag.appendChild(empty);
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
      frag.appendChild(row);
    }
  }
  el.diagList.replaceChildren(frag);

  if (openDrawerOnError && !res.ok) {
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
      showToast(t("toast.compileSuccess", { sec: (compileResult.durationMs / 1000).toFixed(1) }));
    } else if (!compileResult.ok) {
      showToast(
        compileResult.preservedPreviousPdf
          ? t("toast.compileFailedPreserved")
          : t("toast.compileFailedDiag"),
        3000
      );
    }
  } catch (err) {
    showToast(
      t("toast.compileError", { err: err instanceof Error ? err.message : String(err) }),
      3500
    );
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

async function fetchPdfBytesChunked(
  pdfPath: string
): Promise<{ bytes: Uint8Array; mtimeMs: number }> {
  const first = await callTool<{
    chunkBase64: string;
    chunkIndex: number;
    totalChunks: number;
    totalBytes: number;
    mtimeMs: number;
  }>("app_get_pdf", { pdf_path: pdfPath, chunk_index: 0 });

  const chunks: Uint8Array[] = new Array(first.totalChunks);
  chunks[0] = base64ToUint8Array(first.chunkBase64);

  if (first.totalChunks > 1) {
    const remaining = Array.from({ length: first.totalChunks - 1 }, (_, i) => i + 1);
    const workers = Array.from({ length: Math.min(4, remaining.length) }, async () => {
      while (remaining.length > 0) {
        const idx = remaining.shift();
        if (idx === undefined) break;
        const next = await callTool<{ chunkBase64: string }>("app_get_pdf", {
          pdf_path: pdfPath,
          chunk_index: idx,
        });
        chunks[idx] = base64ToUint8Array(next.chunkBase64);
      }
    });
    await Promise.all(workers);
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
    state.zoomMode === "fit" ? t("pdf.fitLabel") : `${Math.round(state.currentScale * 100)}%`;
}

async function loadPdfFromServer(pdfPath: string, preserveScroll: boolean) {
  updatePdfStatusLabel("loading");
  try {
    const { bytes, mtimeMs } = await fetchPdfBytesChunked(pdfPath);
    state.pdfBytes = bytes;
    state.pdfSizeBytes = bytes.byteLength;
    state.pdfMtimeMs = mtimeMs;
    await renderPdfBytes(bytes, preserveScroll);
    updatePdfStatusLabel("loaded");
  } catch (err) {
    updatePdfStatusLabel("error");
    showToast(
      t("toast.pdfLoadFailed", { err: err instanceof Error ? err.message : String(err) }),
      3000
    );
  }
}

function attachPageObserver(_doc: pdfjsLib.PDFDocumentProxy) {
  if (state.pageObserver) {
    state.pageObserver.disconnect();
    state.pageObserver = null;
  }
  state.visiblePages.clear();
  state.pageObserver = new IntersectionObserver(
    (entries) => {
      let added = false;
      for (const entry of entries) {
        const wrapper = entry.target as HTMLDivElement;
        const pageNum = Number(wrapper.dataset.page);
        if (!pageNum) continue;
        if (entry.isIntersecting) {
          state.visiblePages.add(pageNum);
          const slot = state.pageSlots[pageNum - 1];
          if (slot && pageNeedsRender(slot, state.currentScale)) {
            enqueuePageRender(pageNum);
            added = true;
          }
        } else {
          state.visiblePages.delete(pageNum);
        }
      }
      if (added && !state.isPdfZooming) {
        void pumpPdfRenderQueue();
      }
    },
    {
      root: el.pdfScroll,
      rootMargin: "300px 0px",
    }
  );
  for (const slot of state.pageSlots) {
    state.pageObserver.observe(slot.wrapper);
  }
}

async function pumpPdfRenderQueue() {
  if (state.renderQueueRunning || state.isPdfZooming || !state.pdfDoc) return;
  state.renderQueueRunning = true;
  try {
    while (state.renderQueue.length > 0 && !state.isPdfZooming && state.pdfDoc) {
      state.renderQueue.sort((a, b) => {
        const aVis = state.visiblePages.has(a) ? 0 : 1;
        const bVis = state.visiblePages.has(b) ? 0 : 1;
        if (aVis !== bVis) return aVis - bVis;
        return Math.abs(a - state.currentPage) - Math.abs(b - state.currentPage);
      });

      const pageNum = state.renderQueue.shift();
      if (pageNum === undefined) break;

      const slot = state.pageSlots[pageNum - 1];
      if (!slot || !pageNeedsRender(slot, state.currentScale)) continue;

      await renderSinglePage(state.pdfDoc, slot, state.currentScale, state.pdfRenderGen);
      evictDistantPages();
      await yieldToMain();
    }
  } finally {
    state.renderQueueRunning = false;
  }
}

async function renderPdfBytes(bytes: Uint8Array, preserveScroll: boolean) {
  cancelActivePdfRenders();
  const gen = state.pdfRenderGen;
  const prevScrollTop = preserveScroll ? el.pdfScroll.scrollTop : 0;

  if (state.pageObserver) {
    state.pageObserver.disconnect();
    state.pageObserver = null;
  }

  for (const slot of state.pageSlots) {
    evictPageSlot(slot);
  }
  state.pageSlots = [];
  state.visiblePages.clear();
  state.renderedPages.clear();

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
  state.pdfBytes = null;
  state.totalPages = doc.numPages;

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

  const defaultW = Math.round(baseVp.width * scale);
  const defaultH = Math.round(baseVp.height * scale);
  const frag = document.createDocumentFragment();
  const slots: PageSlot[] = [];
  let y = PDF_PAD_TOP;

  for (let p = 1; p <= doc.numPages; p++) {
    const wrapper = document.createElement("div");
    wrapper.className = "pdf-page-wrapper";
    wrapper.dataset.page = String(p);
    wrapper.dataset.scale = String(scale);
    wrapper.dataset.renderedScale = "0";
    wrapper.dataset.baseWidth = String(baseVp.width);
    wrapper.dataset.baseHeight = String(baseVp.height);
    wrapper.style.width = `${defaultW}px`;
    wrapper.style.height = `${defaultH}px`;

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

    slots.push({
      pageNum: p,
      wrapper,
      canvas,
      textLayerDiv,
      hlLayer,
      baseWidth: baseVp.width,
      baseHeight: baseVp.height,
      widthPx: defaultW,
      heightPx: defaultH,
      topPx: y,
      renderedScale: 0,
      textScale: 0,
      textLayer: null,
      pdfPage: p === 1 ? firstPage : null,
      lastUsedAt: 0,
    });
    y += defaultH + PDF_PAGE_GAP;
    frag.appendChild(wrapper);
  }

  state.pageSlots = slots;
  state.pdfContentHeight = slots.length > 0 ? y - PDF_PAGE_GAP + PDF_PAD_BOTTOM : 0;
  state.pdfContentWidth = slots.length > 0 ? defaultW + PDF_PAD_X : 0;
  el.pdfPages.replaceChildren(frag);

  if (preserveScroll) {
    el.pdfScroll.scrollTop = prevScrollTop;
  }

  attachPageObserver(doc);
  updateCurrentPageIndicator();
}

async function renderSinglePage(
  doc: pdfjsLib.PDFDocumentProxy,
  slot: PageSlot,
  scale: number,
  gen: number
) {
  if (gen !== state.pdfRenderGen || state.isPdfZooming) return;

  state.renderingPageNum = slot.pageNum;
  let newCanvas: HTMLCanvasElement | null = null;
  let swappedCanvas = false;

  try {
    const page = slot.pdfPage ?? (await doc.getPage(slot.pageNum));
    slot.pdfPage = page;
    if (gen !== state.pdfRenderGen || state.isPdfZooming) return;

    const baseVp = page.getViewport({ scale: 1 });
    if (
      Math.abs(baseVp.width - slot.baseWidth) > 0.5 ||
      Math.abs(baseVp.height - slot.baseHeight) > 0.5
    ) {
      slot.baseWidth = baseVp.width;
      slot.baseHeight = baseVp.height;
      slot.wrapper.dataset.baseWidth = String(baseVp.width);
      slot.wrapper.dataset.baseHeight = String(baseVp.height);
      recomputePageLayoutMetrics(state.currentScale);
    }

    const viewport = page.getViewport({ scale });
    const rawDpr = Math.min(window.devicePixelRatio || 1, 2);
    const maxDprByPixels = Math.sqrt(
      MAX_CANVAS_PIXELS / Math.max(1, viewport.width * viewport.height)
    );
    const dpr = Math.max(0.75, Math.min(rawDpr, maxDprByPixels));

    const cssW = Math.round(viewport.width);
    const cssH = Math.round(viewport.height);
    slot.widthPx = cssW;
    slot.heightPx = cssH;
    slot.wrapper.style.width = `${cssW}px`;
    slot.wrapper.style.height = `${cssH}px`;
    slot.wrapper.dataset.scale = String(scale);

    // Opaque offscreen canvas sized within memory/pixel budget
    newCanvas = document.createElement("canvas");
    newCanvas.width = Math.max(1, Math.floor(viewport.width * dpr));
    newCanvas.height = Math.max(1, Math.floor(viewport.height * dpr));

    const ctx = newCanvas.getContext("2d", { alpha: false });
    if (!ctx) {
      releaseCanvas(newCanvas);
      return;
    }
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, newCanvas.width, newCanvas.height);

    const renderTask = page.render({
      canvasContext: ctx,
      viewport,
      transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : undefined,
    });
    state.activeRenderTask = renderTask;
    await renderTask.promise;
    state.activeRenderTask = null;

    if (gen !== state.pdfRenderGen || state.isPdfZooming) {
      releaseCanvas(newCanvas);
      return;
    }

    const oldCanvas = slot.canvas;
    oldCanvas.replaceWith(newCanvas);
    releaseCanvas(oldCanvas);
    slot.canvas = newCanvas;
    swappedCanvas = true;
    slot.renderedScale = scale;
    slot.wrapper.dataset.renderedScale = String(scale);
    slot.lastUsedAt = Date.now();
    state.renderedPages.add(slot.pageNum);

    // Yield 1 tick so the crisp canvas paints immediately before TextLayer layout
    await yieldToMain();
    if (gen !== state.pdfRenderGen || state.isPdfZooming) return;

    slot.textLayerDiv.style.setProperty("--scale-factor", String(scale));
    slot.textLayerDiv.style.transform = "";
    slot.textScale = scale;

    if (slot.textLayer) {
      try {
        slot.textLayer.update({ viewport });
        return;
      } catch {
        // Fallback to clean TextLayer rebuild if update throws
        try {
          slot.textLayer.cancel();
        } catch {
          // ignore
        }
        slot.textLayer = null;
      }
    }

    slot.textLayerDiv.replaceChildren();
    const textContent = await page.getTextContent();
    if (gen !== state.pdfRenderGen || state.isPdfZooming) {
      slot.textScale = 0;
      return;
    }

    const textLayer = new pdfjsLib.TextLayer({
      textContentSource: textContent,
      container: slot.textLayerDiv,
      viewport,
    });
    state.activeTextLayerTask = textLayer;
    await textLayer.render();
    state.activeTextLayerTask = null;

    if (gen !== state.pdfRenderGen || state.isPdfZooming) {
      slot.textLayerDiv.replaceChildren();
      slot.textScale = 0;
      return;
    }
    slot.textLayer = textLayer;
  } catch {
    state.activeRenderTask = null;
    state.activeTextLayerTask = null;
    if (newCanvas && !swappedCanvas) {
      releaseCanvas(newCanvas);
    }
  } finally {
    if (state.renderingPageNum === slot.pageNum) {
      state.renderingPageNum = null;
    }
  }
}

function updateCurrentPageIndicator() {
  if (state.totalPages === 0 || state.pageSlots.length === 0) {
    if (state.lastPageText !== "0 / 0") {
      state.lastPageText = "0 / 0";
      el.pageIndicator.textContent = "0 / 0";
    }
    return;
  }
  const scrollMid = el.pdfScroll.scrollTop + el.pdfScroll.clientHeight * 0.3;
  let lo = 0;
  let hi = state.pageSlots.length - 1;
  let active = 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (state.pageSlots[mid].topPx <= scrollMid) {
      active = state.pageSlots[mid].pageNum;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  state.currentPage = active;
  const text = `${active} / ${state.totalPages}`;
  if (text !== state.lastPageText) {
    state.lastPageText = text;
    el.pageIndicator.textContent = text;
  }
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
      showToast(t("toast.forwardSyncMiss"));
      return;
    }

    const slot = state.pageSlots[res.page - 1];
    const wrapper =
      slot?.wrapper ??
      (el.pdfPages.querySelector(`.pdf-page-wrapper[data-page="${res.page}"]`) as HTMLDivElement | null);
    if (!wrapper) return;

    const scale = state.currentScale;
    const firstBox = res.boxes[0];
    const baseTop = slot ? slot.topPx : wrapper.offsetTop;
    const targetTop = baseTop + Math.max(0, (firstBox.v - firstBox.height) * scale - 120);
    el.pdfScroll.scrollTo({ top: targetTop, behavior: "smooth" });

    if (slot && pageNeedsRender(slot, scale)) {
      enqueuePageRender(res.page, true);
      void pumpPdfRenderQueue();
    }

    const hlLayer = slot ? slot.hlLayer : (wrapper.querySelector(".synctex-highlight-layer") as HTMLDivElement);
    hlLayer.replaceChildren();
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
      hlLayer.replaceChildren();
    }, 2500);
  } catch (err) {
    showToast(t("toast.synctexFailed", { err: err instanceof Error ? err.message : String(err) }));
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
  el.btnPopJump.textContent = sel.source === "tex" ? t("popover.jumpToPdf") : t("popover.jumpToTex");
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
  const prefix = q.comment ? t("quotes.tagComment") : t("quotes.tagQuote");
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
      ? t("quotes.originPdf", { page: q.page ?? "?" })
      : t("quotes.originTex");
  const lineRange =
    q.startLine && q.endLine && q.endLine !== q.startLine
      ? `L${q.startLine}-L${q.endLine}`
      : q.startLine
      ? `L${q.startLine}`
      : t("quotes.unmappedLine");

  lines.push(
    t("quotes.modelHeader", {
      kind: q.comment ? t("quotes.tagComment") : t("quotes.tagQuote"),
    })
  );
  lines.push(t("quotes.modelOrigin", { origin }));
  lines.push(t("quotes.modelFile", { file: q.file, lineRange }));
  lines.push(t("quotes.modelSelection"));
  lines.push("```");
  lines.push(q.selectedText);
  lines.push("```");
  if (q.comment) {
    lines.push(t("quotes.modelUserComment", { comment: q.comment }));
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
      showToast(
        t("toast.updateContextFailed", { err: err instanceof Error ? err.message : String(err) })
      );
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
  el.quotesCount.textContent = t("quotes.count", { count: state.quotes.length });
  el.btnSendAllQuotes.classList.toggle("hidden", !state.canSendMessage);

  const frag = document.createDocumentFragment();
  for (const q of state.quotes) {
    const chip = document.createElement("div");
    chip.className = "quote-chip";
    chip.title = `${formatQuoteLabel(q)}\n${
      q.comment ? `${t("quotes.chipPrefixComment")}: ${q.comment}\n` : ""
    }${q.selectedText}`;

    const tag = document.createElement("span");
    tag.className = "quote-chip-tag";
    tag.textContent = formatQuoteLabel(q);

    const text = document.createElement("span");
    text.className = "quote-chip-text";
    text.textContent = q.comment ? q.comment : q.selectedText.replace(/\s+/g, " ");

    const rm = document.createElement("button");
    rm.className = "quote-chip-rm";
    rm.textContent = "×";
    rm.title = t("quotes.removeTitle");
    rm.addEventListener("click", (e) => {
      e.stopPropagation();
      state.quotes = state.quotes.filter((item) => item.id !== q.id);
      void syncQuotesToHostAndServer();
    });

    chip.addEventListener("click", () => {
      if (q.file) void openEditorFile(q.file, q.startLine ?? 1);
    });

    chip.append(tag, text, rm);
    frag.appendChild(chip);
  }
  el.quotesChips.replaceChildren(frag);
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
  showToast(comment ? t("popover.attachedCommentToast") : t("popover.attachedQuoteToast"));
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
    comment: comment.trim() || t("popover.defaultComment"),
    createdAt: Date.now(),
  };
  const messageText = formatQuoteForModel(record);
  hidePopover();
  try {
    await app.sendMessage({
      role: "user",
      content: [{ type: "text", text: messageText }],
    });
    showToast(t("popover.sentToast"));
  } catch (err) {
    showToast(t("toast.sendFailed", { err: err instanceof Error ? err.message : String(err) }), 3000);
  }
}

// ================= WORKSPACE TREE & VIEW MODES =================

function hasNestedSubdirs(node: WorkspaceTreeNode | null): boolean {
  return Boolean(node?.children?.some((c) => c.type === "dir"));
}

function expandAncestorsInTree(tree: WorkspaceTreeNode | null, targetPath: string | null): boolean {
  if (!tree) return false;
  let changed = false;
  if (!state.expandedDirs.has(tree.path)) {
    state.expandedDirs.add(tree.path);
    changed = true;
  }
  if (!targetPath) return changed;

  function dfs(node: WorkspaceTreeNode): boolean {
    if (node.type === "file") {
      return node.path === targetPath;
    }
    let found = false;
    for (const child of node.children ?? []) {
      if (dfs(child)) found = true;
    }
    if (found && !state.expandedDirs.has(node.path)) {
      state.expandedDirs.add(node.path);
      changed = true;
    }
    return found;
  }

  dfs(tree);
  return changed;
}

function expandAncestors(targetPath: string | null): boolean {
  const c1 = expandAncestorsInTree(state.workspaceTree, targetPath);
  const c2 = expandAncestorsInTree(getActiveTreeRoot(), targetPath);
  return c1 || c2;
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

  compactedChildren = compactedChildren.map((c) =>
    c.type === "dir" ? flattenSingleChildDirs(c) : c
  );
  return {
    ...node,
    children: compactedChildren,
  };
}

function buildDocumentLogicTree(
  projectFiles: ProjectFileItem[],
  rootFile: string | null
): WorkspaceTreeNode | null {
  if (!rootFile || projectFiles.length === 0) return null;
  const slashIdx = rootFile.lastIndexOf("/");
  const rootDir = slashIdx >= 0 ? rootFile.slice(0, slashIdx) : ".";
  const rootName = rootDir.split("/").filter(Boolean).pop() || "Document";

  const rootNode: WorkspaceTreeNode = {
    name: t("tree.docTreeSuffix", { name: rootName }),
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

async function switchTreeViewMode(mode: TreeViewMode) {
  state.treeViewMode = mode;
  el.treeViewLabel.textContent = t(TREE_VIEW_LABEL_KEYS[mode]);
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
      showToast(t("toast.loadAllTreeFailed", { err: err instanceof Error ? err.message : String(err) }));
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
  el.btnToggleTree.title = visible ? t("sidebar.collapseTitle") : t("sidebar.expandTitle");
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

function syncActiveTreeHighlight() {
  for (const row of Array.from(el.treeContent.querySelectorAll(".tree-row")) as HTMLDivElement[]) {
    const p = row.dataset.path;
    const node = p ? state.treeNodeByPath.get(p) : undefined;
    if (!node || node.type === "dir") continue;
    const isActive = node.path === state.activeFile || node.path === state.pdfPath;
    row.classList.toggle("active", isActive);
  }
}

function renderWorkspaceTree() {
  state.treeNodeByPath.clear();
  const root = getActiveTreeRoot();
  if (!root) {
    el.treeContent.replaceChildren();
    return;
  }

  const frag = document.createDocumentFragment();
  const renderNode = (node: WorkspaceTreeNode, container: Node, isRoot = false) => {
    state.treeNodeByPath.set(node.path, node);
    const row = document.createElement("div");
    row.className = "tree-row";
    row.dataset.path = node.path;
    if (isRoot) row.classList.add("root-dir");
    row.title = node.relPath === "." ? node.path : node.relPath;

    if (node.type === "dir") {
      const expanded = state.expandedDirs.has(node.path);
      const icon = createTreeIcon(node);
      const name = document.createElement("span");
      name.className = "tree-name";
      name.textContent = node.name;

      row.append(icon, name);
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
    if (!node.editable && node.ext !== ".pdf") row.classList.add("muted");

    const icon = createTreeIcon(node);
    const name = document.createElement("span");
    name.className = "tree-name";
    name.textContent = node.name;

    row.append(icon, name);

    if (node.path === state.rootFile) {
      const badge = document.createElement("span");
      badge.className = "tree-badge";
      badge.textContent = t("tex.rootTag");
      row.appendChild(badge);
    }

    container.appendChild(row);
  };

  renderNode(root, frag, true);
  el.treeContent.replaceChildren(frag);
}

function populateFileSelect() {
  const frag = document.createDocumentFragment();
  if (state.projectFiles.length === 0 && !state.activeFile) {
    const opt = document.createElement("option");
    opt.value = "";
    opt.textContent = t("tex.noFilePlaceholder");
    opt.disabled = true;
    opt.selected = true;
    frag.appendChild(opt);
    el.fileSelect.replaceChildren(frag);
    return;
  }

  for (const f of state.projectFiles) {
    const opt = document.createElement("option");
    opt.value = f.path;
    const suffix =
      f.kind === "root" ? ` (${t("tex.rootTag")})` : f.kind === "bib" ? " (bib)" : "";
    opt.textContent = `${f.relPath}${suffix}`;
    frag.appendChild(opt);
  }
  if (
    state.activeFile &&
    !state.projectFiles.some((f) => f.path === state.activeFile)
  ) {
    const opt = document.createElement("option");
    opt.value = state.activeFile;
    opt.textContent = getRelFile(state.activeFile);
    frag.appendChild(opt);
  }
  el.fileSelect.replaceChildren(frag);
  if (state.activeFile) {
    el.fileSelect.value = state.activeFile;
    el.fileSelect.title = `${state.activeFile}\n${t("tex.fileSelectTitle")}`;
  }
}

function renderDiscoveredRoots() {
  const combined = new Map<string, string>();
  for (const r of state.discoveredRoots) {
    combined.set(r.path, `${r.name} (${r.dir.split("/").slice(-2).join("/")})`);
  }
  for (const p of state.recentProjects) {
    if (!combined.has(p)) {
      combined.set(p, p.split("/").slice(-2).join("/"));
    }
  }
  const frag = document.createDocumentFragment();
  for (const [fullPath, label] of combined.entries()) {
    const chip = document.createElement("button");
    chip.className = "discovered-chip";
    chip.textContent = label;
    chip.title = fullPath;
    chip.addEventListener("click", () => {
      void switchProject(fullPath);
    });
    frag.appendChild(chip);
  }
  el.discoveredList.replaceChildren(frag);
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
      setTreeVisible(hasNestedSubdirs(state.workspaceTree) || !payload.rootFile);
    } else {
      el.treeCollapsedRail.classList.toggle("hidden", state.treeVisible);
    }
  }

  if (!payload.rootFile) {
    state.rootFile = null;
    updateProjectChipLabel();
    populateFileSelect();
    if (state.workspaceTree) renderWorkspaceTree();
    if (!payload.workspaceDir) {
      el.pathBar.classList.remove("hidden");
    } else {
      showToast(t("toast.openFolderHint"), 2600);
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

  updateProjectChipLabel();
  populateFileSelect();
  if (payload.compileResult) {
    renderDiagnostics(payload.compileResult);
  }

  const targetFile = payload.activeFile || payload.rootFile;
  await openEditorFile(
    targetFile,
    payload.jumpLine ?? null,
    !rootChanged && targetFile === state.activeFile,
    true
  );
  if (state.workspaceTree) {
    expandAncestors(targetFile);
    renderWorkspaceTree();
  }

  if (payload.pdfExists && payload.pdfPath) {
    const shouldReloadPdf =
      rootChanged ||
      !state.pdfDoc ||
      (payload.pdfMtimeMs !== null && payload.pdfMtimeMs !== state.pdfMtimeMs);
    if (shouldReloadPdf) {
      await loadPdfFromServer(payload.pdfPath, !rootChanged);
    }
  } else {
    cancelActivePdfRenders();
    for (const slot of state.pageSlots) evictPageSlot(slot);
    state.pageSlots = [];
    state.visiblePages.clear();
    el.pdfEmpty.classList.remove("hidden");
    el.pdfPages.replaceChildren();
    state.totalPages = 0;
    updatePdfStatusLabel("default");
    updateCurrentPageIndicator();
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
    const openedTarget = payload.rootFile ?? payload.workspaceDir ?? texOrDirPath;
    showToast(t("toast.opened", { name: getRelFile(openedTarget) }));
  } catch (err) {
    showToast(
      t("toast.openFailed", { err: err instanceof Error ? err.message : String(err) }),
      3000
    );
  }
}

function wireEvents() {
  // Workspace tree toggle, rail, view modes, and IDEA toolbar actions
  el.btnToggleTree.addEventListener("click", () => setTreeVisible(!state.treeVisible));
  el.treeCollapsedRail.addEventListener("click", () => setTreeVisible(true));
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
    if (expandAncestors(state.activeFile)) {
      renderWorkspaceTree();
    } else {
      syncActiveTreeHighlight();
    }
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

  // Single delegated click listener for the entire workspace tree
  el.treeContent.addEventListener("click", (e) => {
    const target = e.target as HTMLElement | null;
    const row = target?.closest(".tree-row") as HTMLDivElement | null;
    const rowPath = row?.dataset.path;
    if (!rowPath) return;
    const node = state.treeNodeByPath.get(rowPath);
    if (!node) return;

    if (node.type === "dir") {
      if (state.expandedDirs.has(node.path)) {
        state.expandedDirs.delete(node.path);
      } else {
        state.expandedDirs.add(node.path);
      }
      renderWorkspaceTree();
      return;
    }

    if (node.ext === ".pdf") {
      state.pdfPath = node.path;
      syncActiveTreeHighlight();
      void loadPdfFromServer(node.path, false);
      showToast(t("toast.previewPdf", { name: node.name }), 1600);
      return;
    }

    if (!isBinaryAsset(node)) {
      if (node.ext === ".tex" && !state.projectFiles.some((f) => f.path === node.path)) {
        void switchProject(node.path, state.workspaceDir ?? undefined);
        return;
      }
      void openEditorFile(node.path);
      return;
    }

    showToast(t("toast.binaryAsset", { name: node.name }), 2000);
  });

  // Language switcher & shortcuts popover
  el.btnLang.addEventListener("click", () => {
    state.locale = state.locale === "zh" ? "en" : "zh";
    state.manualLocale = true;
    saveLocalePreference(state.locale);
    applyI18n();
  });

  el.btnShortcuts.addEventListener("click", (e) => {
    e.stopPropagation();
    el.shortcutsPopover.classList.toggle("hidden");
  });

  // Track which pane user is interacting with for Cmd+= / - / 0
  for (const evt of ["mouseenter", "mousedown", "focusin"] as const) {
    el.texPane.addEventListener(evt, () => {
      state.lastActivePane = "tex";
    });
    el.pdfPane.addEventListener(evt, () => {
      state.lastActivePane = "pdf";
    });
  }

  // TeX font-size buttons & primary-mod + Wheel zoom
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

  // PDF wheel zoom: rAF coalescing + immediate cancellation of background in-thread renders
  el.pdfScroll.addEventListener(
    "wheel",
    (e) => {
      if (isPrimaryMod(e)) {
        e.preventDefault();
        state.lastActivePane = "pdf";
        const dy = normalizeWheelDeltaY(e);
        if (dy === 0) return;

        if (!state.isPdfZooming) {
          state.isPdfZooming = true;
          cancelActivePdfRenders();
        }
        const sensitivity = 0.0014;
        state.pendingZoomFactor *= Math.exp(-dy * sensitivity);

        const rect = el.pdfScroll.getBoundingClientRect();
        state.pendingZoomAnchorX = e.clientX - rect.left;
        state.pendingZoomAnchorY = e.clientY - rect.top;

        if (state.zoomRafId === null) {
          state.zoomRafId = window.requestAnimationFrame(flushPendingPdfZoom);
        }
        scheduleCommitPdfZoom(false);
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
    const msg = t("diag.fixPrompt", {
      rootFile: state.lastCompile.rootFile,
      details: errs || state.lastCompile.logTail.slice(-1500),
    });
    await app.sendMessage({ role: "user", content: [{ type: "text", text: msg }] });
    showToast(t("diag.sentToAgent"));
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
      showToast(t("tex.openNativeUnsupported"));
    }
  });

  // PDF Zoom controls
  el.btnZoomIn.addEventListener("click", () => zoomPdfByFactor(1.15, true));
  el.btnZoomOut.addEventListener("click", () => zoomPdfByFactor(1 / 1.15, true));
  el.btnZoomFit.addEventListener("click", () => resetPdfZoom());

  // Passive rAF-throttled scroll page indicator
  el.pdfScroll.addEventListener(
    "scroll",
    () => {
      if (state.scrollRafId !== null) return;
      state.scrollRafId = window.requestAnimationFrame(() => {
        state.scrollRafId = null;
        updateCurrentPageIndicator();
      });
    },
    { passive: true }
  );

  // 3-Pane independent resizable splitters with rAF coalescing & cached rect
  let dragContainerRect: DOMRect | null = null;
  let pendingResizeX = 0;
  let resizeRafId: number | null = null;

  const applyPendingResize = () => {
    resizeRafId = null;
    if (!state.activeResizer || !dragContainerRect) return;
    if (state.activeResizer === "tree") {
      const widthPx = Math.max(150, Math.min(440, pendingResizeX - dragContainerRect.left));
      state.treeWidthPx = Math.round(widthPx);
      el.treePane.style.width = `${state.treeWidthPx}px`;
    } else {
      const pct = Math.max(
        18,
        Math.min(82, ((pendingResizeX - dragContainerRect.left) / Math.max(1, dragContainerRect.width)) * 100)
      );
      state.texSplitPct = Number(pct.toFixed(2));
      el.texPane.style.flex = `0 0 ${state.texSplitPct}%`;
    }
  };

  const finishResizing = () => {
    if (!state.activeResizer) return;
    if (resizeRafId !== null) {
      window.cancelAnimationFrame(resizeRafId);
      resizeRafId = null;
    }
    state.activeResizer = null;
    dragContainerRect = null;
    el.resizerTree.classList.remove("dragging");
    el.resizerEditor.classList.remove("dragging");
    document.body.classList.remove("is-resizing");
    fitPdfInPlace(true);
  };

  el.resizerTree.addEventListener("mousedown", (e) => {
    state.activeResizer = "tree";
    dragContainerRect = el.workspace.getBoundingClientRect();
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
    state.activeResizer = "editor";
    dragContainerRect = el.splitMain.getBoundingClientRect();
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
    if (!state.activeResizer) return;
    pendingResizeX = e.clientX;
    if (resizeRafId === null) {
      resizeRafId = window.requestAnimationFrame(applyPendingResize);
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

  // Right PDF Cmd/Ctrl + Left-Click -> SyncTeX reverse jump to left .tex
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
          showToast(t("toast.reverseSyncMiss"));
          return;
        }
        await openEditorFile(mapped.file, mapped.line);
        showToast(t("toast.jumpedTo", { loc: `${getRelFile(mapped.file)}:L${mapped.line}` }), 1600);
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
      const pdfY = Math.max(
        0,
        (rect.top + Math.min(rect.height, 24) / 2 - wrapRect.top) / scale
      );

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

  // Right PDF double-click -> SyncTeX reverse jump + quick quote/comment
  el.pdfScroll.addEventListener("dblclick", async (e) => {
    const hit = getPdfHitFromMouseEvent(e);
    if (!hit) return;

    const mapped = await resolveReverseSync(hit.page, hit.pdfX, hit.pdfY);
    if (!mapped) {
      showToast(t("toast.reverseSyncMiss"));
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
        lineText ||
        t("popover.pdfPosFallback", {
          page: hit.page,
          x: Math.round(hit.pdfX),
          y: Math.round(hit.pdfY),
        }),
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
    void addSelectionAsQuote(el.popoverTextarea.value || t("popover.defaultAttachComment"));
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
    showToast(t("quotes.clearToast"));
  });
  el.btnSendAllQuotes.addEventListener("click", async () => {
    if (state.quotes.length === 0 || !state.canSendMessage) return;
    const body = state.quotes
      .map((q, idx) => `${t("quotes.itemHeader", { index: idx + 1 })}\n${formatQuoteForModel(q)}`)
      .join("\n\n");
    const prompt = t("quotes.sendAllPrompt", { count: state.quotes.length, body });
    await app.sendMessage({ role: "user", content: [{ type: "text", text: prompt }] });
    state.quotes = [];
    await syncQuotesToHostAndServer();
    showToast(t("quotes.sendAllToast"));
  });

  // Dismiss popovers & menus when clicking outside
  document.addEventListener("mousedown", (e) => {
    const tNode = e.target as HTMLElement | null;
    if (!tNode) return;
    if (!el.popover.classList.contains("hidden") && !el.popover.contains(tNode)) {
      hidePopover();
    }
    if (
      !el.treeViewMenu.classList.contains("hidden") &&
      !el.treeViewMenu.contains(tNode) &&
      !el.btnTreeView.contains(tNode)
    ) {
      el.treeViewMenu.classList.add("hidden");
    }
    if (
      !el.shortcutsPopover.classList.contains("hidden") &&
      !el.shortcutsPopover.contains(tNode) &&
      !el.btnShortcuts.contains(tNode)
    ) {
      el.shortcutsPopover.classList.add("hidden");
    }
  });

  // Strict per-OS modifier cursor feedback, zoom/sidebar shortcuts & Escape
  window.addEventListener("keydown", (e) => {
    if (isPrimaryModKey(e.key)) {
      document.body.classList.add("mod-key-held");
      return;
    }
    if (e.key === "Escape") {
      hidePopover();
      el.diagDrawer.classList.add("hidden");
      el.treeViewMenu.classList.add("hidden");
      el.shortcutsPopover.classList.add("hidden");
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

  // Re-fit PDF on pane resize (skipped while dragging splitters)
  new ResizeObserver(() => {
    if (
      state.activeResizer !== null ||
      state.zoomMode !== "fit" ||
      (!state.pdfDoc && !state.pdfBytes)
    ) {
      return;
    }
    fitPdfInPlace(false);
  }).observe(el.pdfScroll);
}

// ================= EXTERNAL EDIT POLLING (SYNC WITH AGENT EDITS) =================

function startPolling() {
  window.setInterval(async () => {
    if (
      document.hidden ||
      state.compiling ||
      state.isPdfZooming ||
      state.activeResizer !== null ||
      state.pollInFlight ||
      !state.rootFile ||
      !state.activeFile
    ) {
      return;
    }
    state.pollInFlight = true;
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

      if (
        !state.dirty &&
        poll.activeFileMtimeMs !== null &&
        state.activeFileMtimeMs !== null &&
        Math.abs(poll.activeFileMtimeMs - state.activeFileMtimeMs) > 10
      ) {
        await openEditorFile(state.activeFile, null, true);
      }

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
    } finally {
      state.pollInFlight = false;
    }
  }, 3000);
}

// ================= BOOTSTRAP =================

async function bootstrap() {
  applyI18n();
  initEditor("");
  wireEvents();

  // Register MCP App handlers BEFORE connect()
  app.ontoolinput = () => {
    updatePdfStatusLabel("projectLoading");
  };

  app.ontoolresult = (result) => {
    const payload = result.structuredContent as unknown as StudioPayload | undefined;
    if (payload) {
      void applyStudioPayload(payload);
    }
  };

  app.onhostcontextchanged = (ctx) => {
    applyHostContext(ctx);
  };

  await app.connect();
  applyHostContext(app.getHostContext());

  const caps = app.getHostCapabilities();
  state.canSendMessage = Boolean(caps?.message);
  state.canUpdateContext = Boolean(caps?.updateModelContext);

  startPolling();
}

void bootstrap();
