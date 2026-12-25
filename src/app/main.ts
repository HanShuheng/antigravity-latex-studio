import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
  type McpUiHostContext,
} from "@modelcontextprotocol/ext-apps";
import {
  Decoration,
  EditorView,
  gutter,
  GutterMarker,
  highlightActiveLine,
  highlightActiveLineGutter,
  keymap,
  lineNumbers,
  type DecorationSet,
} from "@codemirror/view";
import { EditorState, RangeSet, RangeSetBuilder, StateEffect, StateField } from "@codemirror/state";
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
  rects?: NormalizedRect[];
  selectedText: string;
  anchorX: number;
  anchorY: number;
}

interface TranslatedBlockView {
  id: string;
  anchorKey: string;
  file: string;
  relFile: string;
  startLine: number;
  endLine: number;
  kind: "title" | "heading" | "paragraph" | "item" | "caption";
  sourceTex: string;
  hash: string;
  page?: number;
  startPage?: number;
  cutBp?: number;
  startBp?: number;
  bottomBp?: number;
  leftBp?: number;
  rightBp?: number;
  status: "synced" | "stale" | "missing";
  staleReason?: "edited" | "rewritten";
  translation: string | null;
  updatedAt?: number;
}

interface SerializedPageLayout {
  page: number;
  columns: 1 | 2;
  pageTextLeft: number;
  pageTextRight: number;
}

interface TranslationSummary {
  total: number;
  synced: number;
  stale: number;
  missing: number;
}

interface TranslationStateResponse {
  rootFile: string;
  targetLanguage: string;
  enabled: boolean;
  displayMode: "expanded" | "collapsed";
  revision: number;
  summary: TranslationSummary;
  blocks: TranslatedBlockView[];
  pageLayouts: SerializedPageLayout[];
  labelMap?: Record<string, string>;
  citeMap?: Record<string, string>;
  macros?: Record<string, string>;
}

interface PageSlot {
  pageNum: number;
  wrapper: HTMLDivElement;
  canvas: HTMLCanvasElement;
  textLayerDiv: HTMLDivElement;
  hlLayer: HTMLDivElement;
  commentLayer: HTMLDivElement;
  interlinearHost: HTMLDivElement;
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

// CodeMirror inline comment line highlights & clickable gutter pins
interface CommentLineSpec {
  line: number;
  hasDraft: boolean;
  commentIds: string[];
  tooltip: string;
}

interface CommentDecorationPayload {
  gutterSpecs: CommentLineSpec[];
  lineHighlights: Array<{ line: number; hasDraft: boolean }>;
}

const setCommentLinesEffect = StateEffect.define<CommentDecorationPayload>();

const commentLineDecoField = StateField.define<DecorationSet>({
  create() {
    return Decoration.none;
  },
  update(decos, tr) {
    for (const e of tr.effects) {
      if (e.is(setCommentLinesEffect)) {
        const builder = new RangeSetBuilder<Decoration>();
        const sorted = [...e.value.lineHighlights].sort((a, b) => a.line - b.line);
        let lastLine = -1;
        for (const item of sorted) {
          const lineNum = Math.min(Math.max(1, item.line), tr.state.doc.lines);
          if (lineNum === lastLine) continue;
          lastLine = lineNum;
          const line = tr.state.doc.line(lineNum);
          const cls = item.hasDraft
            ? "cm-comment-line cm-comment-draft"
            : "cm-comment-line cm-comment-sent";
          builder.add(line.from, line.from, Decoration.line({ class: cls }));
        }
        return builder.finish();
      }
    }
    return decos.map(tr.changes);
  },
  provide: (f) => EditorView.decorations.from(f),
});

const COMMENT_BUBBLE_SVG_DRAFT = `<svg viewBox="0 0 16 16" width="12" height="12" fill="currentColor"><path d="M2.5 3.2h11a1.2 1.2 0 0 1 1.2 1.2v6.1a1.2 1.2 0 0 1-1.2 1.2H6.4l-2.9 2.4v-2.4h-1a1.2 1.2 0 0 1-1.2-1.2V4.4a1.2 1.2 0 0 1 1.2-1.2z"/></svg>`;
const COMMENT_BUBBLE_SVG_SENT = `<svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M2.5 3.5h11a1 1 0 0 1 1 1v6a1 1 0 0 1-1 1H6.2l-2.7 2.2v-2.2h-1a1 1 0 0 1-1-1v-6a1 1 0 0 1 1-1z"/><path d="M5.6 7.4l1.6 1.6 3.2-3.2"/></svg>`;

class CommentGutterMarker extends GutterMarker {
  constructor(
    readonly commentIds: string[],
    readonly hasDraft: boolean,
    readonly tooltip: string
  ) {
    super();
  }

  eq(other: GutterMarker): boolean {
    return (
      other instanceof CommentGutterMarker &&
      this.hasDraft === other.hasDraft &&
      this.tooltip === other.tooltip &&
      this.commentIds.length === other.commentIds.length &&
      this.commentIds.every((id, idx) => id === other.commentIds[idx])
    );
  }

  toDOM(): HTMLElement {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = `cm-comment-pin ${this.hasDraft ? "is-draft" : "is-sent"}`;
    btn.title = this.tooltip;
    btn.innerHTML = this.hasDraft ? COMMENT_BUBBLE_SVG_DRAFT : COMMENT_BUBBLE_SVG_SENT;
    const stop = (e: Event) => {
      e.stopPropagation();
    };
    btn.addEventListener("mousedown", stop);
    btn.addEventListener("mouseup", stop);
    btn.addEventListener("dblclick", stop);
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      e.preventDefault();
      const rect = btn.getBoundingClientRect();
      openCommentCard(this.commentIds, rect.right + 8, rect.top + rect.height / 2);
    });
    return btn;
  }
}

const commentGutterField = StateField.define<RangeSet<GutterMarker>>({
  create() {
    return RangeSet.empty;
  },
  update(markers, tr) {
    for (const e of tr.effects) {
      if (e.is(setCommentLinesEffect)) {
        const builder = new RangeSetBuilder<GutterMarker>();
        const sorted = [...e.value.gutterSpecs].sort((a, b) => a.line - b.line);
        let lastLine = -1;
        for (const spec of sorted) {
          const lineNum = Math.min(Math.max(1, spec.line), tr.state.doc.lines);
          if (lineNum === lastLine) continue;
          lastLine = lineNum;
          const line = tr.state.doc.line(lineNum);
          builder.add(
            line.from,
            line.from,
            new CommentGutterMarker(spec.commentIds, spec.hasDraft, spec.tooltip)
          );
        }
        return builder.finish();
      }
    }
    return markers.map(tr.changes);
  },
});

const commentGutterExtension = gutter({
  class: "cm-comment-gutter",
  markers: (view) => view.state.field(commentGutterField),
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
  btnCommentsBadge: document.getElementById("btn-comments-badge") as HTMLButtonElement,
  commentsBadgeCount: document.getElementById("comments-badge-count") as HTMLSpanElement,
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

  commentsDrawer: document.getElementById("comments-drawer") as HTMLDivElement,
  commentsDrawerTitle: document.getElementById("comments-drawer-title") as HTMLSpanElement,
  btnDrawerSendDrafts: document.getElementById("btn-drawer-send-drafts") as HTMLButtonElement,
  btnDrawerClearSent: document.getElementById("btn-drawer-clear-sent") as HTMLButtonElement,
  btnDrawerClearAll: document.getElementById("btn-drawer-clear-all") as HTMLButtonElement,
  btnCommentsClose: document.getElementById("btn-comments-close") as HTMLButtonElement,
  commentsDrawerList: document.getElementById("comments-drawer-list") as HTMLDivElement,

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
  btnTransToggle: document.getElementById("btn-trans-toggle") as HTMLButtonElement,
  btnTransSync: document.getElementById("btn-trans-sync") as HTMLButtonElement,
  btnTransMenu: document.getElementById("btn-trans-menu") as HTMLButtonElement,
  transPopover: document.getElementById("trans-popover") as HTMLDivElement,
  transLangPresets: document.getElementById("trans-lang-presets") as HTMLDivElement,
  transLangInput: document.getElementById("trans-lang-input") as HTMLInputElement,
  btnTransApplyLang: document.getElementById("btn-trans-apply-lang") as HTMLButtonElement,
  btnTransModeExpanded: document.getElementById("btn-trans-mode-expanded") as HTMLButtonElement,
  btnTransModeCollapsed: document.getElementById("btn-trans-mode-collapsed") as HTMLButtonElement,
  transSyncStats: document.getElementById("trans-sync-stats") as HTMLDivElement,
  btnSyncStale: document.getElementById("btn-sync-stale") as HTMLButtonElement,
  btnSyncPage: document.getElementById("btn-sync-page") as HTMLButtonElement,
  btnSyncFile: document.getElementById("btn-sync-file") as HTMLButtonElement,
  btnSyncAll: document.getElementById("btn-sync-all") as HTMLButtonElement,
  transFloatingCard: document.getElementById("trans-floating-card") as HTMLDivElement,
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
  btnPopComment: document.getElementById("btn-pop-comment") as HTMLButtonElement,
  btnPopJump: document.getElementById("btn-pop-jump") as HTMLButtonElement,
  btnPopClose: document.getElementById("btn-pop-close") as HTMLButtonElement,
  popoverCommentBox: document.getElementById("popover-comment-box") as HTMLDivElement,
  popoverExcerpt: document.getElementById("popover-excerpt") as HTMLDivElement,
  popoverTextarea: document.getElementById("popover-textarea") as HTMLTextAreaElement,
  btnPopAttachComment: document.getElementById("btn-pop-attach-comment") as HTMLButtonElement,
  btnPopSendComment: document.getElementById("btn-pop-send-comment") as HTMLButtonElement,

  commentCard: document.getElementById("comment-card-popover") as HTMLDivElement,
  commentCardStatus: document.getElementById("comment-card-status") as HTMLSpanElement,
  commentCardLoc: document.getElementById("comment-card-loc") as HTMLSpanElement,
  commentCardNav: document.getElementById("comment-card-nav") as HTMLDivElement,
  btnCardPrev: document.getElementById("btn-card-prev") as HTMLButtonElement,
  commentCardIndex: document.getElementById("comment-card-index") as HTMLSpanElement,
  btnCardNext: document.getElementById("btn-card-next") as HTMLButtonElement,
  btnCardClose: document.getElementById("btn-card-close") as HTMLButtonElement,
  commentCardExcerpt: document.getElementById("comment-card-excerpt") as HTMLDivElement,
  commentCardBody: document.getElementById("comment-card-body") as HTMLDivElement,
  commentCardEditor: document.getElementById("comment-card-editor") as HTMLTextAreaElement,
  btnCardJump: document.getElementById("btn-card-jump") as HTMLButtonElement,
  btnCardEdit: document.getElementById("btn-card-edit") as HTMLButtonElement,
  btnCardCancelEdit: document.getElementById("btn-card-cancel-edit") as HTMLButtonElement,
  btnCardSaveEdit: document.getElementById("btn-card-save-edit") as HTMLButtonElement,
  btnCardResolve: document.getElementById("btn-card-resolve") as HTMLButtonElement,
  btnCardSend: document.getElementById("btn-card-send") as HTMLButtonElement,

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
  sentHistory: [] as QuoteRecord[],
  isSendingComment: false,
  openFileToken: 0,
  editorDocVersion: 0,
  pendingSelection: null as PendingSelection | null,
  selectionToken: 0,
  activeCardCommentIds: [] as string[],
  activeCardIndex: 0,
  activeCardEditing: false,
  activeCardAnchor: null as { x: number; y: number } | null,

  // Inline interlinear PDF translation state
  translationVisible: false,
  translationTargetLang: "简体中文",
  translationDisplayMode: "expanded" as "expanded" | "collapsed",
  translationRevision: 0,
  translationSummary: { total: 0, synced: 0, stale: 0, missing: 0 } as TranslationSummary,
  translationBlocks: [] as TranslatedBlockView[],
  translationPageLayouts: new Map<number, SerializedPageLayout>(),
  translationLabelMap: {} as Record<string, string>,
  translationCiteMap: {} as Record<string, string>,
  translationMacros: {} as Record<string, string>,
  collapsedBlockIds: new Set<string>(),
  expandedBlockIds: new Set<string>(),
  translationFetchInFlight: false,
  translationFetchQueued: false,
  translationFetchQueuedHydrate: false,
  projectMaxMtimeMs: null as number | null,
  auxMtimeMs: null as number | null,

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
    { desc: t("shortcuts.translation"), keys: [modKey, "⇧", "T"] },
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
  syncAllCommentViews();
  updateTranslationControlsUI();
  if (!el.commentCard.classList.contains("hidden")) {
    renderActiveCommentCard();
  }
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
        commentGutterExtension,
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
        commentLineDecoField,
        commentGutterField,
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
            state.editorDocVersion++;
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
  const token = ++state.openFileToken;
  const data = await callTool<{ path: string; content: string; mtimeMs: number }>("app_read_file", {
    file_path: filePath,
  });
  if (token !== state.openFileToken) return;
  state.activeFile = data.path;
  state.activeFileMtimeMs = data.mtimeMs;
  setEditorDoc(data.content, preserveScroll);
  setDirty(false);
  syncEditorCommentMarkers();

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
  const hadInterlinearAbove =
    slot.wrapper.classList.contains("has-interlinear") &&
    slot.topPx + slot.heightPx < el.pdfScroll.scrollTop;
  const oldH = slot.heightPx;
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
  clearInterlinearOnSlot(slot);
  if (hadInterlinearAbove && oldH > slot.heightPx) {
    el.pdfScroll.scrollTop = Math.max(0, el.pdfScroll.scrollTop - (oldH - slot.heightPx));
    syncInterlinearMetrics();
  }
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
  const relX = (prevScrollLeft + aX) / prevScrollW;

  // Capture page-relative anchor before clearing interlinear so zoom doesn't jump reading position
  let anchorPageInfo: { pageNum: number; relInPage: number } | null = null;
  let anyInterlinear = false;
  for (const s of state.pageSlots) {
    if (s.wrapper.classList.contains("has-interlinear") || s.wrapper.classList.contains("has-twocol-trans")) {
      anyInterlinear = true;
      break;
    }
  }
  if (anyInterlinear) {
    const absY = prevScrollTop + aY;
    for (const s of state.pageSlots) {
      if (absY >= s.topPx && absY <= s.topPx + s.heightPx + PDF_PAGE_GAP) {
        anchorPageInfo = {
          pageNum: s.pageNum,
          relInPage: Math.max(0, Math.min(1, (absY - s.topPx) / Math.max(1, s.heightPx))),
        };
        break;
      }
    }
  }
  const relY = (prevScrollTop + aY) / prevScrollH;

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
    if (
      slot.wrapper.classList.contains("has-interlinear") ||
      slot.wrapper.classList.contains("has-twocol-trans")
    ) {
      clearInterlinearOnSlot(slot);
    }
    slot.wrapper.style.width = `${newW}px`;
    slot.wrapper.style.height = `${newH}px`;
    slot.wrapper.style.setProperty("--pdf-scale", String(nextScale));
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
  let targetScrollTop = relY * Math.max(clientH, newScrollH) - aY;
  if (anchorPageInfo) {
    const anchoredSlot = state.pageSlots[anchorPageInfo.pageNum - 1];
    if (anchoredSlot) {
      targetScrollTop = anchoredSlot.topPx + anchorPageInfo.relInPage * anchoredSlot.heightPx - aY;
    }
  }
  el.pdfScroll.scrollTop = Math.max(0, Math.min(maxTop, targetScrollTop));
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

  renderPdfCommentPins();
  applyInterlinearToAllRenderedPages();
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
  const versionAtSave = state.editorDocVersion;
  const content = editorView.state.doc.toString();
  const res = await callTool<{ mtimeMs: number }>("app_write_file", {
    file_path: state.activeFile,
    content,
  });
  state.activeFileMtimeMs = res.mtimeMs;
  if (state.editorDocVersion === versionAtSave) {
    setDirty(false);
  }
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
      await loadTranslationsFromServer();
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

    const commentLayer = document.createElement("div");
    commentLayer.className = "comment-annotation-layer";
    wrapper.appendChild(commentLayer);

    const interlinearHost = document.createElement("div");
    interlinearHost.className = "pdf-interlinear-host";
    wrapper.appendChild(interlinearHost);

    slots.push({
      pageNum: p,
      wrapper,
      canvas,
      textLayerDiv,
      hlLayer,
      commentLayer,
      interlinearHost,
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
  renderPdfCommentPins();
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
        if (state.translationVisible) {
          applyInterlinearToSlot(slot);
          syncInterlinearMetrics();
        }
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
    if (state.translationVisible) {
      applyInterlinearToSlot(slot);
      syncInterlinearMetrics();
    }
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
  const prevPage = state.currentPage;
  state.currentPage = active;
  const text = `${active} / ${state.totalPages}`;
  if (text !== state.lastPageText) {
    state.lastPageText = text;
    el.pageIndicator.textContent = text;
  }
  if (active !== prevPage && (state.translationVisible || !el.transPopover.classList.contains("hidden"))) {
    updateTranslationControlsUI();
  }
}

// ================= SYNCTEX BIDIRECTIONAL =================

function bpToInterlinearOffsetPx(slot: PageSlot, yBp: number): number {
  if (!slot.wrapper.classList.contains("has-interlinear")) {
    return yBp * state.currentScale;
  }
  const bands = Array.from(slot.interlinearHost.querySelectorAll(".pdf-slice-band")) as HTMLDivElement[];
  if (bands.length === 0) return yBp * state.currentScale;
  let nearest: HTMLDivElement = bands[0];
  let bestDist = Infinity;
  for (const band of bands) {
    const y0 = Number(band.dataset.yStartBp || 0);
    const y1 = Number(band.dataset.yEndBp || slot.baseHeight);
    if (yBp >= y0 && yBp <= y1) {
      return band.offsetTop + Math.max(0, yBp - y0) * state.currentScale;
    }
    const dist = Math.min(Math.abs(yBp - y0), Math.abs(yBp - y1));
    if (dist < bestDist) {
      bestDist = dist;
      nearest = band;
    }
  }
  const ny0 = Number(nearest.dataset.yStartBp || 0);
  return nearest.offsetTop + Math.max(0, yBp - ny0) * state.currentScale;
}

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
    const firstTopBp = Math.max(0, firstBox.v - firstBox.height);
    const baseTop = slot ? slot.topPx : wrapper.offsetTop;
    const localOffsetPx = slot
      ? bpToInterlinearOffsetPx(slot, firstTopBp)
      : firstTopBp * scale;
    const targetTop = baseTop + Math.max(0, localOffsetPx - 120);
    el.pdfScroll.scrollTo({ top: targetTop, behavior: "smooth" });

    if (slot && pageNeedsRender(slot, scale)) {
      enqueuePageRender(res.page, true);
      void pumpPdfRenderQueue();
    }

    const pageBoxes = res.boxes.filter((x) => x.page === res.page);
    if (slot && slot.wrapper.classList.contains("has-interlinear")) {
      const cleanupLayers: HTMLDivElement[] = [];
      const bands = Array.from(slot.interlinearHost.querySelectorAll(".pdf-slice-band")) as HTMLDivElement[];
      for (const old of Array.from(slot.interlinearHost.querySelectorAll(".synctex-highlight-layer"))) {
        old.remove();
      }
      for (const b of pageBoxes) {
        const bTopBp = b.v - b.height;
        const bMidBp = bTopBp + b.height / 2;
        const band = bands.find((bd) => {
          const y0 = Number(bd.dataset.yStartBp || 0);
          const y1 = Number(bd.dataset.yEndBp || slot.baseHeight);
          return bMidBp >= y0 && bMidBp <= y1;
        }) ?? bands[0];
        const overlay = band?.querySelector(".pdf-slice-overlay") as HTMLDivElement | null;
        if (!overlay) continue;
        let layer = overlay.querySelector(".synctex-highlight-layer") as HTMLDivElement | null;
        if (!layer) {
          layer = document.createElement("div");
          layer.className = "synctex-highlight-layer";
          overlay.appendChild(layer);
          cleanupLayers.push(layer);
        }
        const div = document.createElement("div");
        div.className = "synctex-box";
        div.style.left = `${Math.max(0, b.h * scale - 2)}px`;
        div.style.top = `${Math.max(0, bTopBp * scale - 2)}px`;
        div.style.width = `${Math.max(18, b.w * scale + 4)}px`;
        div.style.height = `${Math.max(12, b.height * scale + 4)}px`;
        layer.appendChild(div);
      }
      window.setTimeout(() => {
        for (const l of cleanupLayers) l.remove();
      }, 2500);
    } else {
      const hlLayer = slot ? slot.hlLayer : (wrapper.querySelector(".synctex-highlight-layer") as HTMLDivElement);
      hlLayer.replaceChildren();
      for (const b of pageBoxes) {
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
    }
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

// ================= SELECTION POPOVER & CODEX INLINE COMMENTS =================

function getCommentStatus(c: QuoteRecord): "draft" | "sent" {
  return c.status === "sent" ? "sent" : "draft";
}

function splitLoadedComments(raw: QuoteRecord[]): {
  drafts: QuoteRecord[];
  sentHistory: QuoteRecord[];
} {
  const drafts: QuoteRecord[] = [];
  const sentHistory: QuoteRecord[] = [];
  for (const r of raw) {
    if (r.status === "resolved") continue;
    if (r.status === "sent") {
      sentHistory.push({ ...r, status: "sent" });
    } else {
      drafts.push({ ...r, status: "draft" });
    }
  }
  sentHistory.sort((a, b) => (b.sentAt ?? b.createdAt) - (a.sentAt ?? a.createdAt));
  return { drafts, sentHistory: sentHistory.slice(0, 20) };
}

function clearActiveTextSelection(source: "tex" | "pdf") {
  try {
    window.getSelection()?.removeAllRanges();
  } catch {
    // ignore
  }
  if (source === "tex" && editorView) {
    const sel = editorView.state.selection.main;
    if (!sel.empty) {
      editorView.dispatch({ selection: { anchor: sel.head } });
    }
  }
}

function captureNormalizedSelectionRects(range: Range, wrapper: HTMLDivElement): NormalizedRect[] {
  const isInterlinear = wrapper.classList.contains("has-interlinear");
  const bands = isInterlinear
    ? (Array.from(wrapper.querySelectorAll(".pdf-slice-band")) as Array<HTMLDivElement>).map((bd) => ({
        el: bd,
        rect: bd.getBoundingClientRect(),
        yStartBp: Number(bd.dataset.yStartBp || 0),
      }))
    : [];
  const scale = Number(wrapper.dataset.scale || state.currentScale) || 1;
  const baseH = Number(wrapper.dataset.baseHeight || state.pdfBasePageHeight) || 792;
  const wrapRect = wrapper.getBoundingClientRect();

  const rawRects: NormalizedRect[] = [];
  for (const r of Array.from(range.getClientRects())) {
    if (r.width < 1 || r.height < 1) continue;
    if (isInterlinear && bands.length > 0) {
      const cy = r.top + r.height / 2;
      const bandInfo = bands.find((b) => cy >= b.rect.top - 1 && cy <= b.rect.bottom + 1);
      if (!bandInfo || bandInfo.rect.width <= 1 || bandInfo.rect.height <= 1) continue;
      const refRect = bandInfo.rect;
      const interLeft = Math.max(r.left, refRect.left);
      const interTop = Math.max(r.top, refRect.top);
      const interRight = Math.min(r.right, refRect.right);
      const interBottom = Math.min(r.bottom, refRect.bottom);
      if (interRight - interLeft < 1 || interBottom - interTop < 1) continue;
      rawRects.push({
        x: (interLeft - refRect.left) / refRect.width,
        y: Math.max(0, Math.min(1, (bandInfo.yStartBp + (interTop - refRect.top) / scale) / baseH)),
        w: (interRight - interLeft) / refRect.width,
        h: Math.max(0.008, Math.min(1, (interBottom - interTop) / (scale * baseH))),
      });
    } else {
      const refRect = wrapRect;
      if (refRect.width <= 1 || refRect.height <= 1) return [];
      const refH = wrapper.classList.contains("has-twocol-trans")
        ? Math.max(1, baseH * scale)
        : refRect.height;
      const interLeft = Math.max(r.left, refRect.left);
      const interTop = Math.max(r.top, refRect.top);
      const interRight = Math.min(r.right, refRect.right);
      const interBottom = Math.min(r.bottom, refRect.top + refH);
      if (interRight - interLeft < 1 || interBottom - interTop < 1) continue;
      rawRects.push({
        x: (interLeft - refRect.left) / refRect.width,
        y: (interTop - refRect.top) / refH,
        w: (interRight - interLeft) / refRect.width,
        h: (interBottom - interTop) / refH,
      });
    }
  }
  if (rawRects.length === 0) return [];
  rawRects.sort((a, b) => (Math.abs(a.y - b.y) < 0.008 ? a.x - b.x : a.y - b.y));
  const merged: NormalizedRect[] = [rawRects[0]];
  for (let i = 1; i < rawRects.length; i++) {
    const cur = rawRects[i];
    const prev = merged[merged.length - 1];
    const prevCy = prev.y + prev.h / 2;
    const curCy = cur.y + cur.h / 2;
    if (Math.abs(curCy - prevCy) < 0.008 && cur.x <= prev.x + prev.w + 0.015) {
      const right = Math.max(prev.x + prev.w, cur.x + cur.w);
      const bottom = Math.max(prev.y + prev.h, cur.y + cur.h);
      prev.x = Math.min(prev.x, cur.x);
      prev.y = Math.min(prev.y, cur.y);
      prev.w = right - prev.x;
      prev.h = bottom - prev.y;
    } else {
      merged.push(cur);
    }
  }
  return merged;
}

function hidePopover() {
  el.popover.classList.add("hidden");
  el.popoverCommentBox.classList.add("hidden");
  el.popoverTextarea.value = "";
  state.pendingSelection = null;
}

function closeCommentCard() {
  el.commentCard.classList.add("hidden");
  el.commentCardEditor.classList.add("hidden");
  el.commentCardBody.classList.remove("hidden");
  state.activeCardCommentIds = [];
  state.activeCardIndex = 0;
  state.activeCardEditing = false;
  state.activeCardAnchor = null;
  updateActivePdfPinClasses();
}

function positionFixedElement(target: HTMLElement, x: number, y: number) {
  target.classList.remove("hidden");
  const pw = target.offsetWidth || 300;
  const ph = target.offsetHeight || 48;
  const left = Math.max(8, Math.min(window.innerWidth - pw - 8, x - pw / 2));
  let top = y - ph - 10;
  if (top < 48) {
    top = Math.min(window.innerHeight - ph - 8, y + 18);
  }
  target.style.left = `${left}px`;
  target.style.top = `${top}px`;
}

function positionPopover(x: number, y: number) {
  positionFixedElement(el.popover, x, y);
}

function positionCommentCard(x: number, y: number) {
  el.commentCard.classList.remove("hidden");
  const pw = el.commentCard.offsetWidth || 340;
  const ph = el.commentCard.offsetHeight || 180;
  let left = x - pw - 10;
  if (left < 8) {
    left = Math.min(window.innerWidth - pw - 8, x + 12);
  }
  left = Math.max(8, Math.min(window.innerWidth - pw - 8, left));
  const top = Math.max(48, Math.min(window.innerHeight - ph - 8, y - ph / 2));
  el.commentCard.style.left = `${left}px`;
  el.commentCard.style.top = `${top}px`;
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

function formatCommentLoc(c: QuoteRecord): string {
  const lineStr =
    c.startLine && c.endLine && c.endLine !== c.startLine
      ? `:L${c.startLine}-${c.endLine}`
      : c.startLine
      ? `:L${c.startLine}`
      : "";
  if (c.source === "pdf" || c.page) {
    const srcPart = lineStr ? `${c.relFile}${lineStr} · ` : `${c.relFile} · `;
    return `${srcPart}p.${c.page ?? "?"}`;
  }
  return `${c.relFile}${lineStr}`;
}

function showSelectionPopover(sel: PendingSelection, openCommentImmediately = false) {
  closeCommentCard();
  state.pendingSelection = sel;
  el.popoverTextarea.value = "";
  el.popoverLoc.textContent = formatSelectionLoc(sel);
  el.btnPopJump.textContent = sel.source === "tex" ? t("popover.jumpToPdf") : t("popover.jumpToTex");
  el.btnPopSendComment.classList.toggle("hidden", !state.canSendMessage);
  el.btnPopAttachComment.classList.remove("hidden");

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
  const prefix = t("quotes.tagComment");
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

  lines.push(t("quotes.modelHeader", { kind: t("quotes.tagComment") }));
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

async function clearHostModelContext() {
  if (!state.canUpdateContext) return;
  try {
    await app.updateModelContext({ content: [] });
  } catch {
    // non-fatal
  }
}

async function persistComments() {
  if (!state.rootFile) return;
  try {
    await callTool("app_save_quotes", {
      root_file: state.rootFile,
      quotes: [...state.quotes, ...state.sentHistory.slice(0, 20)],
    });
  } catch {
    // non-fatal
  }
}

function updateActivePdfPinClasses() {
  const activeSet = new Set(state.activeCardCommentIds);
  for (const pin of Array.from(el.pdfPages.querySelectorAll(".pdf-comment-pin")) as HTMLElement[]) {
    const cid = pin.dataset.commentId || "";
    pin.classList.toggle("is-active", activeSet.has(cid));
  }
  for (const rect of Array.from(el.pdfPages.querySelectorAll(".pdf-comment-rect")) as HTMLElement[]) {
    const cid = rect.dataset.commentId || "";
    rect.classList.toggle("is-active", activeSet.has(cid));
  }
}

function renderPdfCommentPins() {
  if (state.pageSlots.length === 0) return;
  const byPage = new Map<number, QuoteRecord[]>();
  for (const c of state.quotes) {
    if (c.status === "resolved" || !c.page) continue;
    const list = byPage.get(c.page) ?? [];
    list.push(c);
    byPage.set(c.page, list);
  }

  for (const slot of state.pageSlots) {
    slot.commentLayer.replaceChildren();
    const list = byPage.get(slot.pageNum);
    if (!list || list.length === 0) continue;

    list.sort((a, b) => (a.rects?.[0]?.y ?? 0) - (b.rects?.[0]?.y ?? 0));
    const minSpacingPct = (26 / Math.max(240, slot.heightPx)) * 100;
    let lastPinTopPct = -Infinity;
    const frag = document.createDocumentFragment();

    for (const c of list) {
      const status = getCommentStatus(c);
      const isDraft = status === "draft";
      const rects = c.rects && c.rects.length > 0 ? c.rects : [];
      for (const r of rects) {
        const div = document.createElement("div");
        div.className = `pdf-comment-rect ${isDraft ? "is-draft" : "is-sent"}`;
        div.dataset.commentId = c.id;
        div.style.left = `${(r.x * 100).toFixed(3)}%`;
        div.style.top = `${(r.y * 100).toFixed(3)}%`;
        div.style.width = `${(r.w * 100).toFixed(3)}%`;
        div.style.height = `${(r.h * 100).toFixed(3)}%`;
        frag.appendChild(div);
      }

      const rawTopPct = rects.length > 0 ? rects[0].y * 100 : 6;
      const topPct = Math.max(1.5, Math.min(93, Math.max(rawTopPct, lastPinTopPct + minSpacingPct)));
      lastPinTopPct = topPct;

      const pin = document.createElement("button");
      pin.type = "button";
      pin.className = `pdf-comment-pin ${isDraft ? "is-draft" : "is-sent"}`;
      pin.dataset.commentId = c.id;
      pin.style.top = `${topPct.toFixed(3)}%`;
      const commentPreview = (c.comment || c.selectedText).replace(/\s+/g, " ").slice(0, 120);
      pin.title = isDraft
        ? t("commentCard.pinTooltipDraft", { comment: commentPreview })
        : t("commentCard.pinTooltipSent", { comment: commentPreview });
      pin.innerHTML = isDraft ? COMMENT_BUBBLE_SVG_DRAFT : COMMENT_BUBBLE_SVG_SENT;

      const stop = (e: Event) => e.stopPropagation();
      pin.addEventListener("mousedown", stop);
      pin.addEventListener("mouseup", stop);
      pin.addEventListener("dblclick", stop);
      pin.addEventListener("mouseenter", () => {
        for (const rEl of Array.from(
          slot.commentLayer.querySelectorAll(`.pdf-comment-rect[data-comment-id="${c.id}"]`)
        )) {
          rEl.classList.add("is-hovered");
        }
      });
      pin.addEventListener("mouseleave", () => {
        for (const rEl of Array.from(
          slot.commentLayer.querySelectorAll(`.pdf-comment-rect[data-comment-id="${c.id}"]`)
        )) {
          rEl.classList.remove("is-hovered");
        }
      });
      pin.addEventListener("click", (e) => {
        e.stopPropagation();
        e.preventDefault();
        const pinRect = pin.getBoundingClientRect();
        openCommentCard([c.id], pinRect.left, pinRect.top + pinRect.height / 2);
      });
      frag.appendChild(pin);
    }

    slot.commentLayer.appendChild(frag);
  }
  updateActivePdfPinClasses();
  if (state.translationVisible) {
    applyInterlinearToAllRenderedPages();
  }
}

// ================= INLINE INTERLINEAR PDF TRANSLATION =================

function clearInterlinearOnSlot(slot: PageSlot) {
  slot.wrapper.classList.remove("has-interlinear", "has-twocol-trans");
  slot.wrapper.style.removeProperty("--pdf-page-height");
  slot.interlinearHost.replaceChildren();
  const twocolFooter = slot.wrapper.querySelector(".pdf-twocol-footer");
  twocolFooter?.remove();
  for (const pin of Array.from(slot.commentLayer.querySelectorAll(".pdf-twocol-pin"))) {
    pin.remove();
  }
  const restoreH = Math.round(slot.baseHeight * state.currentScale);
  slot.heightPx = restoreH;
  slot.wrapper.style.height = `${restoreH}px`;
}

function syncInterlinearMetrics() {
  let y = PDF_PAD_TOP;
  let maxW = 0;
  for (let i = 0; i < state.pageSlots.length; i++) {
    const slot = state.pageSlots[i];
    const expandedLayout =
      slot.wrapper.classList.contains("has-interlinear") ||
      slot.wrapper.classList.contains("has-twocol-trans");
    const measuredH = expandedLayout
      ? Math.max(slot.wrapper.offsetHeight, Math.round(slot.baseHeight * state.currentScale))
      : Math.round(slot.baseHeight * state.currentScale);
    slot.widthPx = Math.round(slot.baseWidth * state.currentScale);
    slot.heightPx = measuredH;
    slot.topPx = y;
    if (slot.widthPx > maxW) maxW = slot.widthPx;
    y += measuredH + PDF_PAGE_GAP;
  }
  state.pdfContentHeight =
    state.pageSlots.length > 0 ? y - PDF_PAGE_GAP + PDF_PAD_BOTTOM : 0;
  state.pdfContentWidth = maxW > 0 ? maxW + PDF_PAD_X : 0;
  updateCurrentPageIndicator();
}

function readBalancedArg(s: string, openIdx: number): { content: string; endIdx: number } | null {
  if (openIdx < 0 || s[openIdx] !== "{") return null;
  let depth = 0;
  for (let i = openIdx; i < s.length; i++) {
    if (s[i] === "\\") {
      i++;
      continue;
    }
    if (s[i] === "{") depth++;
    else if (s[i] === "}") {
      depth--;
      if (depth === 0) return { content: s.slice(openIdx + 1, i), endIdx: i };
    }
  }
  return null;
}

function expandCustomMacros(tex: string, macros: Record<string, string>): string {
  const keys = Object.keys(macros);
  if (keys.length === 0) return tex;
  let out = tex;
  for (let pass = 0; pass < 2; pass++) {
    let changed = false;
    out = out.replace(/\\([a-zA-Z]+)(?![a-zA-Z])/g, (full, name: string) => {
      const repl = macros[name];
      if (!repl) return full;
      changed = true;
      return repl;
    });
    if (!changed) break;
  }
  return out;
}

const MATHBB_MAP: Record<string, string> = {
  R: "ℝ",
  N: "ℕ",
  Z: "ℤ",
  Q: "ℚ",
  C: "ℂ",
  E: "𝔼",
  P: "ℙ",
  F: "𝔽",
};

const TEX_SYMBOL_MAP: Array<[RegExp, string]> = [
  [/\\(?:left|right|big|Big|bigg|Bigg|allowbreak)\b/g, ""],
  [/\\(?:quad|qquad)\b/g, "  "],
  [/\\ge(?:q)?\b/g, "≥"],
  [/\\le(?:q)?\b/g, "≤"],
  [/\\(?:neq|ne)\b/g, "≠"],
  [/\\approx\b/g, "≈"],
  [/\\equiv\b/g, "≡"],
  [/\\cong\b/g, "≅"],
  [/\\simeq\b/g, "≃"],
  [/\\sim\b/g, "∼"],
  [/\\propto\b/g, "∝"],
  [/\\preceq\b/g, "≼"],
  [/\\succeq\b/g, "≽"],
  [/\\prec\b/g, "≺"],
  [/\\succ\b/g, "≻"],
  [/\\ll\b/g, "≪"],
  [/\\gg\b/g, "≫"],
  [/\\lceil\b/g, "⌈"],
  [/\\rceil\b/g, "⌉"],
  [/\\lfloor\b/g, "⌊"],
  [/\\rfloor\b/g, "⌋"],
  [/\\langle\b/g, "⟨"],
  [/\\rangle\b/g, "⟩"],
  [/\\(?:lVert|rVert|Vert)\b/g, "‖"],
  [/\\(?:lvert|rvert|vert)\b/g, "|"],
  [/\\(?:leftrightarrow|iff)\b/g, "↔"],
  [/\\Leftrightarrow\b/g, "⇔"],
  [/\\(?:to|rightarrow)\b/g, "→"],
  [/\\Rightarrow\b/g, "⇒"],
  [/\\(?:gets|leftarrow)\b/g, "←"],
  [/\\Leftarrow\b/g, "⇐"],
  [/\\mapsto\b/g, "↦"],
  [/\\times\b/g, "×"],
  [/\\(?:cdot|bullet)\b/g, "·"],
  [/\\circ\b/g, "∘"],
  [/\\oplus\b/g, "⊕"],
  [/\\otimes\b/g, "⊗"],
  [/\\pm\b/g, "±"],
  [/\\mp\b/g, "∓"],
  [/\\notin\b/g, "∉"],
  [/\\in\b/g, "∈"],
  [/\\supseteq\b/g, "⊇"],
  [/\\supset\b/g, "⊃"],
  [/\\subseteq\b/g, "⊆"],
  [/\\subset\b/g, "⊂"],
  [/\\bigcup\b/g, "⋃"],
  [/\\bigcap\b/g, "⋂"],
  [/\\cup\b/g, "∪"],
  [/\\cap\b/g, "∩"],
  [/\\sum\b/g, "∑"],
  [/\\prod\b/g, "∏"],
  [/\\int\b/g, "∫"],
  [/\\setminus\b/g, "∖"],
  [/\\(?:varnothing|emptyset)\b/g, "∅"],
  [/\\infty\b/g, "∞"],
  [/\\forall\b/g, "∀"],
  [/\\exists\b/g, "∃"],
  [/\\(?:neg|lnot)\b/g, "¬"],
  [/\\(?:land|wedge)\b/g, "∧"],
  [/\\(?:lor|vee)\b/g, "∨"],
  [/\\mid\b/g, "∣"],
  [/\\parallel\b/g, "∥"],
  [/\\perp\b/g, "⊥"],
  [/\\angle\b/g, "∠"],
  [/\\nabla\b/g, "∇"],
  [/\\partial\b/g, "∂"],
  [/\\dagger\b/g, "†"],
  [/\\star\b/g, "⋆"],
  [/\\ast\b/g, "*"],
  [/\\prime\b/g, "′"],
  [/\\top\b/g, "⊤"],
  [/\\bot\b/g, "⊥"],
  [/\\alpha\b/g, "α"],
  [/\\beta\b/g, "β"],
  [/\\gamma\b/g, "γ"],
  [/\\delta\b/g, "δ"],
  [/\\(?:varepsilon|epsilon)\b/g, "ε"],
  [/\\zeta\b/g, "ζ"],
  [/\\eta\b/g, "η"],
  [/\\(?:vartheta|theta)\b/g, "θ"],
  [/\\iota\b/g, "ι"],
  [/\\kappa\b/g, "κ"],
  [/\\lambda\b/g, "λ"],
  [/\\(?:upmu|mu)\b/g, "μ"],
  [/\\nu\b/g, "ν"],
  [/\\xi\b/g, "ξ"],
  [/\\pi\b/g, "π"],
  [/\\(?:varrho|rho)\b/g, "ρ"],
  [/\\(?:varsigma|sigma)\b/g, "σ"],
  [/\\tau\b/g, "τ"],
  [/\\upsilon\b/g, "υ"],
  [/\\(?:varphi|phi)\b/g, "φ"],
  [/\\chi\b/g, "χ"],
  [/\\psi\b/g, "ψ"],
  [/\\omega\b/g, "ω"],
  [/\\Gamma\b/g, "Γ"],
  [/\\Delta\b/g, "Δ"],
  [/\\Theta\b/g, "Θ"],
  [/\\Lambda\b/g, "Λ"],
  [/\\Xi\b/g, "Ξ"],
  [/\\Pi\b/g, "Π"],
  [/\\Sigma\b/g, "Σ"],
  [/\\Upsilon\b/g, "Υ"],
  [/\\Phi\b/g, "Φ"],
  [/\\Psi\b/g, "Ψ"],
  [/\\Omega\b/g, "Ω"],
  [/\\ell\b/g, "ℓ"],
  [/\\(?:log|ln|min|max|sup|inf|arg|det|dim|exp|lim|deg|mod)\b/g, (m: string) => m.slice(1)] as unknown as [RegExp, string],
  [/\\(?:dots|ldots|cdots)\b/g, "…"],
  [/\\[,;! ]/g, " "],
  [/\\([{}%])/g, "$1"],
];

function preprocessTexMath(raw: string): string {
  let s = expandCustomMacros(raw, state.translationMacros);

  // Convert \mathbb{X}
  s = s.replace(/\\mathbb\s*\{([A-Z])\}/g, (full, ch: string) => MATHBB_MAP[ch] ?? full);

  // Convert balanced \frac, \tfrac, \dfrac, \binom, \sqrt
  const replaceBinaryCmd = (input: string, cmdRe: RegExp, fmt: (a: string, b: string) => string): string => {
    let out = "";
    let idx = 0;
    while (idx < input.length) {
      cmdRe.lastIndex = idx;
      const m = cmdRe.exec(input);
      if (!m) {
        out += input.slice(idx);
        break;
      }
      out += input.slice(idx, m.index);
      const aOpen = m.index + m[0].length - 1;
      const aBal = readBalancedArg(input, aOpen);
      if (!aBal) {
        out += m[0];
        idx = aOpen + 1;
        continue;
      }
      let bOpen = aBal.endIdx + 1;
      while (bOpen < input.length && /\s/.test(input[bOpen])) bOpen++;
      const bBal = readBalancedArg(input, bOpen);
      if (!bBal) {
        out += m[0];
        idx = aOpen + 1;
        continue;
      }
      out += fmt(preprocessTexMath(aBal.content), preprocessTexMath(bBal.content));
      idx = bBal.endIdx + 1;
    }
    return out;
  };

  s = replaceBinaryCmd(s, /\\[td]?frac\s*\{/g, (a, b) => `(${a})/(${b})`);
  s = replaceBinaryCmd(s, /\\binom\s*\{/g, (a, b) => `C(${a},${b})`);

  // Convert balanced \sqrt{x}
  for (let pass = 0; pass < 3; pass++) {
    const sm = /\\sqrt\s*(?:\[([^\]]+)\])?\s*\{/.exec(s);
    if (!sm) break;
    const openIdx = sm.index + sm[0].length - 1;
    const bal = readBalancedArg(s, openIdx);
    if (!bal) break;
    const deg = sm[1] ? `${sm[1]}√` : "√";
    s = `${s.slice(0, sm.index)}${deg}(${bal.content})${s.slice(bal.endIdx + 1)}`;
  }

  // Iteratively unwrap style wrappers (\mathsf{}, \mathrm{}, \mbox{}, etc.)
  const wrapRe = /\\(?:mbox|text|mathrm|emph|textbf|textit|mathbf|boldsymbol|mathit|mathcal|mathsf|operatorname)\s*\{/;
  for (let pass = 0; pass < 6; pass++) {
    const wm = wrapRe.exec(s);
    if (!wm) break;
    const openIdx = wm.index + wm[0].length - 1;
    const bal = readBalancedArg(s, openIdx);
    if (!bal) break;
    s = `${s.slice(0, wm.index)}${bal.content}${s.slice(bal.endIdx + 1)}`;
  }

  // Accents
  s = s.replace(/\\(?:widehat|hat)\s*\{([^{}]*)\}/g, "$1\u0302");
  s = s.replace(/\\(?:widetilde|tilde)\s*\{([^{}]*)\}/g, "$1\u0303");
  s = s.replace(/\\vec\s*\{([^{}]*)\}/g, "$1\u20D7");

  // Preserve \overline{...} and \bar{...} markers for recursive DOM renderer
  s = s.replace(/\\(?:prec)(?:eq)?\b/g, (m) => (m === "\\preceq" ? "≼" : "≺"));
  for (const [re, repl] of TEX_SYMBOL_MAP) {
    if (typeof repl === "string") {
      s = s.replace(re, repl);
    } else if (re.source.includes("log|ln")) {
      s = s.replace(re, repl as (m: string) => string);
    }
  }
  return s.replace(/\s+/g, " ").trim();
}

function appendMathNodes(parent: HTMLElement, mathStr: string) {
  let i = 0;
  while (i < mathStr.length) {
    // Handle \overline{...} / \bar{...}
    if (mathStr.startsWith("\\overline", i) || mathStr.startsWith("\\bar", i)) {
      const cmdLen = mathStr.startsWith("\\overline", i) ? 9 : 4;
      let j = i + cmdLen;
      while (j < mathStr.length && /\s/.test(mathStr[j])) j++;
      if (mathStr[j] === "{") {
        const bal = readBalancedArg(mathStr, j);
        if (bal) {
          const ov = document.createElement("span");
          ov.className = "math-overline";
          appendMathNodes(ov, bal.content);
          parent.appendChild(ov);
          i = bal.endIdx + 1;
          continue;
        }
      } else if (j < mathStr.length) {
        const ov = document.createElement("span");
        ov.className = "math-overline";
        ov.textContent = mathStr[j];
        parent.appendChild(ov);
        i = j + 1;
        continue;
      }
    }

    // Handle superscript / subscript recursively (supporting nested braces)
    const ch = mathStr[i];
    if ((ch === "^" || ch === "_") && i + 1 < mathStr.length) {
      const tag = ch === "^" ? "sup" : "sub";
      const next = mathStr[i + 1];
      if (next === "{") {
        const bal = readBalancedArg(mathStr, i + 1);
        if (bal) {
          const node = document.createElement(tag);
          appendMathNodes(node, bal.content);
          parent.appendChild(node);
          i = bal.endIdx + 1;
          continue;
        }
      } else {
        const node = document.createElement(tag);
        node.textContent = next;
        parent.appendChild(node);
        i += 2;
        continue;
      }
    }

    // Consume contiguous plain text
    let end = i + 1;
    while (
      end < mathStr.length &&
      mathStr[end] !== "^" &&
      mathStr[end] !== "_" &&
      !mathStr.startsWith("\\overline", end) &&
      !mathStr.startsWith("\\bar", end)
    ) {
      end++;
    }
    parent.appendChild(document.createTextNode(mathStr.slice(i, end)));
    i = end;
  }
}

function appendFormattedMath(parent: HTMLElement, mathText: string) {
  const span = document.createElement("span");
  span.className = "pdf-trans-math";
  const cleaned = preprocessTexMath(mathText);
  appendMathNodes(span, cleaned);
  parent.appendChild(span);
}

function formatTexProsePunct(text: string): string {
  return text
    .replace(/---/g, "—")
    .replace(/--/g, "–")
    .replace(/~/g, "\u00A0")
    .replace(/``/g, "“")
    .replace(/''/g, "”")
    .replace(/\\([%&#_{}])/g, "$1");
}

function renderFormattedTranslation(container: HTMLElement, text: string) {
  container.replaceChildren();
  let i = 0;
  let plainBuf = "";
  const flushPlain = () => {
    if (plainBuf) {
      container.appendChild(document.createTextNode(formatTexProsePunct(plainBuf)));
      plainBuf = "";
    }
  };

  while (i < text.length) {
    // Escaped \$
    if (text[i] === "\\" && text[i + 1] === "$") {
      plainBuf += "$";
      i += 2;
      continue;
    }

    // Inline math $...$
    if (text[i] === "$") {
      let end = i + 1;
      while (end < text.length) {
        if (text[end] === "\\" && text[end + 1] === "$") {
          end += 2;
          continue;
        }
        if (text[end] === "$") break;
        end++;
      }
      if (end < text.length && end > i + 1) {
        flushPlain();
        appendFormattedMath(container, text.slice(i + 1, end));
        i = end + 1;
        continue;
      }
    }

    // Markdown **bold**
    if (text.startsWith("**", i)) {
      const end = text.indexOf("**", i + 2);
      if (end > i + 2) {
        flushPlain();
        const strong = document.createElement("strong");
        renderFormattedTranslation(strong, text.slice(i + 2, end));
        container.appendChild(strong);
        i = end + 2;
        continue;
      }
    }

    // Markdown `code`
    if (text[i] === "`" && text[i + 1] !== "`") {
      const end = text.indexOf("`", i + 1);
      if (end > i + 1) {
        flushPlain();
        const code = document.createElement("code");
        code.textContent = text.slice(i + 1, end);
        container.appendChild(code);
        i = end + 1;
        continue;
      }
    }

    // LaTeX commands: \ref, \cref, \Cref, \eqref, \cite*, \emph, \textit, \textbf, \texttt, \mbox
    if (text[i] === "\\") {
      const rest = text.slice(i);
      const refM = /^\\(ref|cref|Cref|eqref)\s*\{([^}]+)\}/.exec(rest);
      if (refM) {
        flushPlain();
        const cmd = refM[1];
        const key = refM[2].trim();
        const num = state.translationLabelMap[key];
        const span = document.createElement("span");
        span.className = "pdf-trans-ref";
        span.textContent = num
          ? cmd === "eqref"
            ? `(${num})`
            : num
          : `[?${key}]`;
        span.title = `\\${cmd}{${key}}`;
        container.appendChild(span);
        i += refM[0].length;
        continue;
      }

      const citeM = /^\\cite[a-z]*\s*(?:\[([^\]]*)\])?\s*\{([^}]+)\}/.exec(rest);
      if (citeM) {
        flushPlain();
        const note = citeM[1]?.trim();
        const keys = citeM[2].split(",").map((k) => k.trim()).filter(Boolean);
        const resolved = keys.map((k) => state.translationCiteMap[k] ?? k);
        const span = document.createElement("span");
        span.className = "pdf-trans-cite";
        span.textContent = note ? `[${resolved.join(", ")}, ${note}]` : `[${resolved.join(", ")}]`;
        span.title = citeM[0];
        container.appendChild(span);
        i += citeM[0].length;
        continue;
      }

      const fmtM = /^\\(emph|textit|textbf|texttt|mbox|text)\s*\{/.exec(rest);
      if (fmtM) {
        const openIdx = i + fmtM[0].length - 1;
        const bal = readBalancedArg(text, openIdx);
        if (bal) {
          flushPlain();
          const cmd = fmtM[1];
          const elNode = document.createElement(
            cmd === "textbf"
              ? "strong"
              : cmd === "emph" || cmd === "textit"
              ? "em"
              : cmd === "texttt"
              ? "code"
              : "span"
          );
          renderFormattedTranslation(elNode, bal.content);
          container.appendChild(elNode);
          i = bal.endIdx + 1;
          continue;
        }
      }
    }

    plainBuf += text[i];
    i++;
  }
  flushPlain();
}

function isBlockExpanded(block: TranslatedBlockView): boolean {
  if (block.status === "missing") return true;
  if (state.expandedBlockIds.has(block.id)) return true;
  if (state.collapsedBlockIds.has(block.id)) return false;
  return state.translationDisplayMode === "expanded";
}

function openCommentForTranslationBlock(block: TranslatedBlockView, anchorEl: HTMLElement) {
  const rect = anchorEl.getBoundingClientRect();
  const slot = block.page ? state.pageSlots[block.page - 1] : null;
  const baseW = slot?.baseWidth || state.pdfBasePageWidth || 612;
  const baseH = slot?.baseHeight || state.pdfBasePageHeight || 792;
  const normRects: NormalizedRect[] =
    block.page && block.startBp !== undefined && block.bottomBp !== undefined
      ? [
          {
            x: Math.max(0, Math.min(0.9, (block.leftBp ?? 36) / baseW)),
            y: Math.max(0, Math.min(0.95, block.startBp / baseH)),
            w: Math.max(0.08, Math.min(0.92, ((block.rightBp ?? baseW - 36) - (block.leftBp ?? 36)) / baseW)),
            h: Math.max(0.015, Math.min(0.4, (block.bottomBp - block.startBp) / baseH)),
          },
        ]
      : [];

  showSelectionPopover(
    {
      source: "pdf",
      file: block.file,
      relFile: block.relFile,
      startLine: block.startLine,
      endLine: block.endLine,
      page: block.page,
      rects: normRects,
      selectedText: block.sourceTex,
      anchorX: rect.left + rect.width / 2,
      anchorY: rect.top,
    },
    true
  );
}

function createTranslationBlockElement(block: TranslatedBlockView, slot: PageSlot): HTMLDivElement {
  const card = document.createElement("div");
  const isStale = block.status === "stale";
  const isMissing = block.status === "missing";
  const expanded = isBlockExpanded(block);

  card.className = "pdf-trans-block";
  if (block.kind === "heading" || block.kind === "title") card.classList.add("is-heading");
  const isRewritten = isStale && (block.staleReason === "rewritten" || !block.translation);
  if (isRewritten) card.classList.add("is-rewritten");
  else if (isStale) card.classList.add("is-stale");
  if (isMissing) card.classList.add("is-missing");
  if (!expanded && !isRewritten) card.classList.add("is-collapsed");

  const layout = slot.pageNum ? state.translationPageLayouts.get(slot.pageNum) : undefined;
  const colLeftBp = layout?.pageTextLeft ?? block.leftBp ?? 36;
  const colRightBp = layout?.pageTextRight ?? block.rightBp ?? slot.baseWidth - 36;
  const indentBp = block.kind === "item" ? Math.max(0, (block.leftBp ?? colLeftBp) - colLeftBp) : 0;
  const alignedLeftBp = colLeftBp + Math.min(20, indentBp);
  const leftPct = Math.max(3, Math.min(24, (alignedLeftBp / Math.max(1, slot.baseWidth)) * 100));
  const widthPct = Math.max(
    55,
    Math.min(94 - leftPct, ((colRightBp - alignedLeftBp) / Math.max(1, slot.baseWidth)) * 100)
  );
  card.style.marginLeft = `${leftPct.toFixed(2)}%`;
  card.style.width = `${widthPct.toFixed(2)}%`;

  const stop = (e: Event) => e.stopPropagation();
  card.addEventListener("mousedown", stop);
  card.addEventListener("mouseup", stop);
  card.addEventListener("dblclick", stop);

  if (isRewritten) {
    const header = document.createElement("div");
    header.className = "pdf-trans-header";
    const meta = document.createElement("div");
    meta.className = "pdf-trans-meta";
    const badge = document.createElement("span");
    badge.className = "pdf-trans-stale-badge";
    badge.textContent = t("trans.cardRewrittenBadge");
    meta.appendChild(badge);
    const actions = document.createElement("div");
    actions.className = "pdf-trans-actions";
    const btnSync = document.createElement("button");
    btnSync.type = "button";
    btnSync.className = "pdf-trans-act-btn";
    btnSync.textContent = `↻ ${t("trans.cardSyncOne")}`;
    btnSync.addEventListener("click", (e) => {
      e.stopPropagation();
      void requestAgentTranslationSync("stale_only", block.hash);
    });
    const btnComment = document.createElement("button");
    btnComment.type = "button";
    btnComment.className = "pdf-trans-act-btn";
    btnComment.textContent = `💬 ${t("trans.cardComment")}`;
    btnComment.addEventListener("click", (e) => {
      e.stopPropagation();
      openCommentForTranslationBlock(block, btnComment);
    });
    const btnSrc = document.createElement("button");
    btnSrc.type = "button";
    btnSrc.className = "pdf-trans-act-btn";
    btnSrc.textContent = `→ ${t("trans.cardSource")}`;
    btnSrc.addEventListener("click", (e) => {
      e.stopPropagation();
      void openEditorFile(block.file, block.startLine);
    });
    actions.append(btnSync, btnComment, btnSrc);
    header.append(meta, actions);

    const hint = document.createElement("div");
    hint.className = "pdf-trans-rewritten-hint";
    hint.textContent = `${t("trans.cardRewrittenHint")} · ${block.relFile}:L${block.startLine}`;
    card.append(header, hint);
    return card;
  }

  if (!expanded) {
    const bar = document.createElement("div");
    bar.className = "pdf-trans-collapsed-bar";
    const lbl = document.createElement("span");
    lbl.textContent = `▸ ${t("trans.cardExpand", { lang: state.translationTargetLang })}`;
    bar.appendChild(lbl);
    if (isStale) {
      const badge = document.createElement("span");
      badge.className = "pdf-trans-stale-badge";
      badge.textContent = t("trans.cardStaleBadge");
      bar.appendChild(badge);
    }
    card.appendChild(bar);
    card.addEventListener("click", (e) => {
      e.stopPropagation();
      state.collapsedBlockIds.delete(block.id);
      state.expandedBlockIds.add(block.id);
      applyInterlinearToSlot(slot);
      syncInterlinearMetrics();
    });
    return card;
  }

  if (isMissing) {
    const row = document.createElement("div");
    row.className = "pdf-trans-missing-row";
    const hint = document.createElement("span");
    hint.textContent = `${t("trans.cardMissingHint")} · ${block.relFile}:L${block.startLine}`;
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "pdf-trans-act-btn";
    btn.textContent = t("trans.cardTranslateOne");
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      void requestAgentTranslationSync("page", block.hash);
    });
    row.append(hint, btn);
    card.appendChild(row);
    return card;
  }

  const header = document.createElement("div");
  header.className = "pdf-trans-header";

  const meta = document.createElement("div");
  meta.className = "pdf-trans-meta";
  if (isStale) {
    const badge = document.createElement("span");
    badge.className = "pdf-trans-stale-badge";
    badge.textContent = t("trans.cardStaleBadge");
    meta.appendChild(badge);
  }

  const actions = document.createElement("div");
  actions.className = "pdf-trans-actions";

  const btnComment = document.createElement("button");
  btnComment.type = "button";
  btnComment.className = "pdf-trans-act-btn";
  btnComment.textContent = `💬 ${t("trans.cardComment")}`;
  btnComment.addEventListener("click", (e) => {
    e.stopPropagation();
    openCommentForTranslationBlock(block, btnComment);
  });

  const btnRetrans = document.createElement("button");
  btnRetrans.type = "button";
  btnRetrans.className = "pdf-trans-act-btn";
  btnRetrans.textContent = isStale ? `↻ ${t("trans.cardSyncOne")}` : `↻ ${t("trans.cardRetranslate")}`;
  btnRetrans.addEventListener("click", (e) => {
    e.stopPropagation();
    void requestAgentTranslationSync(isStale ? "stale_only" : "page", block.hash);
  });

  const btnSrc = document.createElement("button");
  btnSrc.type = "button";
  btnSrc.className = "pdf-trans-act-btn";
  btnSrc.textContent = `→ ${t("trans.cardSource")}`;
  btnSrc.addEventListener("click", (e) => {
    e.stopPropagation();
    void openEditorFile(block.file, block.startLine);
  });

  const btnFold = document.createElement("button");
  btnFold.type = "button";
  btnFold.className = "pdf-trans-act-btn";
  btnFold.textContent = `▾ ${t("trans.cardCollapse")}`;
  btnFold.addEventListener("click", (e) => {
    e.stopPropagation();
    state.expandedBlockIds.delete(block.id);
    state.collapsedBlockIds.add(block.id);
    applyInterlinearToSlot(slot);
    syncInterlinearMetrics();
  });

  actions.append(btnComment, btnRetrans, btnSrc, btnFold);
  header.append(meta, actions);

  const textEl = document.createElement("div");
  textEl.className = "pdf-trans-text";
  renderFormattedTranslation(textEl, block.translation || "");

  card.append(header, textEl);
  return card;
}

function buildPageCommentsForBand(
  slot: PageSlot,
  pageComments: QuoteRecord[],
  yStartBp: number,
  yEndBp: number
): HTMLDivElement {
  const layer = document.createElement("div");
  layer.className = "comment-annotation-layer";
  const baseH = Math.max(1, slot.baseHeight);
  const frag = document.createDocumentFragment();
  const minSpacingBp = 26 / Math.max(0.45, state.currentScale);
  let lastPinTopBp = -Infinity;
  const sortedComments = [...pageComments].sort(
    (a, b) => (a.rects?.[0]?.y ?? 0.06) - (b.rects?.[0]?.y ?? 0.06)
  );
  for (const c of sortedComments) {
    const firstYBp = (c.rects?.[0]?.y ?? 0.06) * baseH;
    const isDraft = getCommentStatus(c) === "draft";
    for (const r of c.rects ?? []) {
      const rTopBp = r.y * baseH;
      const rBotBp = (r.y + r.h) * baseH;
      if (rBotBp < yStartBp || rTopBp > yEndBp) continue;
      const div = document.createElement("div");
      div.className = `pdf-comment-rect ${isDraft ? "is-draft" : "is-sent"}`;
      div.dataset.commentId = c.id;
      div.style.left = `${(r.x * 100).toFixed(3)}%`;
      div.style.top = `${(r.y * 100).toFixed(3)}%`;
      div.style.width = `${(r.w * 100).toFixed(3)}%`;
      div.style.height = `${(r.h * 100).toFixed(3)}%`;
      frag.appendChild(div);
    }
    if (firstYBp >= yStartBp && firstYBp < yEndBp) {
      const pinTopBp = Math.max(yStartBp + 4, Math.min(yEndBp - 6, Math.max(firstYBp, lastPinTopBp + minSpacingBp)));
      lastPinTopBp = pinTopBp;
      const pin = document.createElement("button");
      pin.type = "button";
      pin.className = `pdf-comment-pin ${isDraft ? "is-draft" : "is-sent"}`;
      pin.dataset.commentId = c.id;
      pin.style.top = `${Math.max(1.5, Math.min(96, (pinTopBp / baseH) * 100)).toFixed(3)}%`;
      const preview = (c.comment || c.selectedText).replace(/\s+/g, " ").slice(0, 120);
      pin.title = isDraft
        ? t("commentCard.pinTooltipDraft", { comment: preview })
        : t("commentCard.pinTooltipSent", { comment: preview });
      pin.innerHTML = isDraft ? COMMENT_BUBBLE_SVG_DRAFT : COMMENT_BUBBLE_SVG_SENT;
      const stop = (e: Event) => e.stopPropagation();
      pin.addEventListener("mousedown", stop);
      pin.addEventListener("mouseup", stop);
      pin.addEventListener("dblclick", stop);
      pin.addEventListener("mouseenter", () => {
        for (const rEl of Array.from(
          slot.wrapper.querySelectorAll(`.pdf-comment-rect[data-comment-id="${c.id}"]`)
        )) {
          rEl.classList.add("is-hovered");
        }
      });
      pin.addEventListener("mouseleave", () => {
        for (const rEl of Array.from(
          slot.wrapper.querySelectorAll(`.pdf-comment-rect[data-comment-id="${c.id}"]`)
        )) {
          rEl.classList.remove("is-hovered");
        }
      });
      pin.addEventListener("click", (e) => {
        e.stopPropagation();
        e.preventDefault();
        const pinRect = pin.getBoundingClientRect();
        openCommentCard([c.id], pinRect.left, pinRect.top + pinRect.height / 2);
      });
      frag.appendChild(pin);
    }
  }
  layer.appendChild(frag);
  return layer;
}

function applyInterlinearToSlot(slot: PageSlot) {
  if (!state.translationVisible || state.isPdfZooming || slot.renderedScale <= 0) {
    clearInterlinearOnSlot(slot);
    return;
  }

  const pageBlocks = state.translationBlocks
    .filter((b) => b.page === slot.pageNum && b.cutBp !== undefined)
    .sort((a, b) => (a.cutBp ?? 0) - (b.cutBp ?? 0));
  if (pageBlocks.length === 0) {
    clearInterlinearOnSlot(slot);
    return;
  }

  const layout = state.translationPageLayouts.get(slot.pageNum);
  const scale = state.currentScale;
  slot.wrapper.style.setProperty("--pdf-scale", String(scale));

  // Two-column fallback: keep uncut page + aligned text/comment layers, attach collision-free edge pills + collapsible footer
  if (layout?.columns === 2) {
    clearInterlinearOnSlot(slot);
    const pageHpx = Math.round(slot.baseHeight * scale);
    slot.wrapper.classList.add("has-twocol-trans");
    slot.wrapper.style.setProperty("--pdf-page-height", `${pageHpx}px`);
    slot.wrapper.style.height = "auto";

    let lastLeftPx = -Infinity;
    let lastRightPx = -Infinity;
    const minPinGapPx = 22;
    for (const block of pageBlocks) {
      if (!block.startBp) continue;
      const pin = document.createElement("button");
      pin.type = "button";
      pin.className = `pdf-twocol-pin ${block.status === "stale" ? "is-stale" : ""}`;
      pin.textContent = t("trans.toggleLabel");
      const isLeft = ((block.leftBp ?? 0) + (block.rightBp ?? 0)) / 2 < slot.baseWidth / 2;
      const rawTopPx = Math.max(4, Math.min(pageHpx - 22, block.startBp * scale));
      const placedTopPx = isLeft
        ? Math.min(pageHpx - 22, Math.max(rawTopPx, lastLeftPx + minPinGapPx))
        : Math.min(pageHpx - 22, Math.max(rawTopPx, lastRightPx + minPinGapPx));
      if (isLeft) lastLeftPx = placedTopPx;
      else lastRightPx = placedTopPx;
      pin.style.top = `${placedTopPx.toFixed(1)}px`;
      pin.style.left = isLeft ? "4px" : "";
      pin.style.right = isLeft ? "" : "4px";
      const stop = (e: Event) => e.stopPropagation();
      pin.addEventListener("mousedown", stop);
      pin.addEventListener("mouseup", stop);
      pin.addEventListener("dblclick", stop);
      pin.addEventListener("click", (e) => {
        e.stopPropagation();
        const r = pin.getBoundingClientRect();
        const card = createTranslationBlockElement(block, slot);
        card.style.marginLeft = "0";
        card.style.width = "100%";
        el.transFloatingCard.replaceChildren(card);
        el.transFloatingCard.classList.remove("hidden");
        positionFixedElement(el.transFloatingCard, r.left + r.width / 2, r.top);
      });
      slot.commentLayer.appendChild(pin);
    }

    const footer = document.createElement("div");
    footer.className = "pdf-twocol-footer";
    const fh = document.createElement("div");
    fh.className = "pdf-twocol-footer-header";
    fh.textContent = t("trans.twoColFooterTitle", { count: pageBlocks.length });
    const list = document.createElement("div");
    for (const block of pageBlocks) {
      const card = createTranslationBlockElement(block, slot);
      card.style.marginLeft = "0";
      card.style.width = "100%";
      list.appendChild(card);
    }
    fh.addEventListener("click", (e) => {
      e.stopPropagation();
      list.classList.toggle("hidden");
      syncInterlinearMetrics();
    });
    footer.append(fh, list);
    slot.wrapper.appendChild(footer);
    return;
  }

  // Single-column interlinear slicing: restore normal wrapper height BEFORE measuring textLayerDiv
  if (slot.canvas.width <= 0 || slot.canvas.height <= 0) {
    clearInterlinearOnSlot(slot);
    return;
  }
  slot.interlinearHost.replaceChildren();
  slot.wrapper.classList.remove("has-interlinear", "has-twocol-trans");
  slot.wrapper.style.removeProperty("--pdf-page-height");
  const baseH = slot.baseHeight;
  const restoredH = Math.round(baseH * scale);
  slot.wrapper.style.height = `${restoredH}px`;

  const tlRect = slot.textLayerDiv.getBoundingClientRect();
  const refH = tlRect.height > 1 ? tlRect.height : restoredH;
  const spanItems: Array<{ node: Node; midBp: number }> = [];
  if (refH > 1) {
    for (const child of Array.from(slot.textLayerDiv.childNodes)) {
      if (child.nodeType !== Node.ELEMENT_NODE) continue;
      const elNode = child as HTMLElement;
      if (elNode.classList.contains("endOfContent")) continue;
      const r = elNode.getBoundingClientRect();
      if (r.height < 0.5) continue;
      const midBp = ((r.top + r.height / 2 - tlRect.top) / refH) * baseH;
      spanItems.push({ node: elNode, midBp });
    }
  }

  // Group blocks whose cutBp are within 4bp into clean horizontal cuts
  const cuts: Array<{ cutBp: number; blocks: TranslatedBlockView[] }> = [];
  for (const b of pageBlocks) {
    const rawCut = Math.max(12, Math.min(baseH - 4, b.cutBp ?? b.bottomBp ?? 0));
    const prev = cuts[cuts.length - 1];
    if (prev && Math.abs(rawCut - prev.cutBp) < 4) {
      prev.blocks.push(b);
      prev.cutBp = Math.max(prev.cutBp, rawCut);
    } else {
      cuts.push({ cutBp: rawCut, blocks: [b] });
    }
  }

  const pageComments = state.quotes.filter((q) => q.status !== "resolved" && q.page === slot.pageNum);
  const pxPerBpY = slot.canvas.height / Math.max(1, baseH);
  const fullCanvasW = slot.canvas.width;
  const hostFrag = document.createDocumentFragment();

  const segments: Array<{ y0: number; y1: number; afterBlocks: TranslatedBlockView[] }> = [];
  let cursorY = 0;
  for (const cut of cuts) {
    if (cut.cutBp > cursorY + 1) {
      segments.push({ y0: cursorY, y1: cut.cutBp, afterBlocks: cut.blocks });
      cursorY = cut.cutBp;
    } else if (segments.length > 0) {
      segments[segments.length - 1].afterBlocks.push(...cut.blocks);
    }
  }
  if (cursorY < baseH - 1) {
    segments.push({ y0: cursorY, y1: baseH, afterBlocks: [] });
  }

  for (const seg of segments) {
    const bandHpx = Math.max(1, (seg.y1 - seg.y0) * scale);
    const band = document.createElement("div");
    band.className = "pdf-slice-band";
    band.dataset.yStartBp = String(seg.y0);
    band.dataset.yEndBp = String(seg.y1);
    band.style.height = `${bandHpx.toFixed(2)}px`;

    const sy = Math.max(0, Math.floor(seg.y0 * pxPerBpY));
    const sh = Math.max(1, Math.min(slot.canvas.height - sy, Math.ceil((seg.y1 - seg.y0) * pxPerBpY)));
    const sliceCanvas = document.createElement("canvas");
    sliceCanvas.className = "pdf-slice-canvas";
    sliceCanvas.width = fullCanvasW;
    sliceCanvas.height = sh;
    const sCtx = sliceCanvas.getContext("2d", { alpha: false });
    if (sCtx) {
      sCtx.fillStyle = "#ffffff";
      sCtx.fillRect(0, 0, fullCanvasW, sh);
      sCtx.drawImage(slot.canvas, 0, sy, fullCanvasW, sh, 0, 0, fullCanvasW, sh);
    }
    band.appendChild(sliceCanvas);

    const overlay = document.createElement("div");
    overlay.className = "pdf-slice-overlay";
    overlay.style.top = `${(-seg.y0 * scale).toFixed(2)}px`;
    overlay.style.height = `${(baseH * scale).toFixed(2)}px`;

    // Clone textLayer spans belonging to this band
    const tlClone = document.createElement("div");
    tlClone.className = "textLayer";
    tlClone.style.setProperty("--scale-factor", String(scale));
    for (const item of spanItems) {
      if (item.midBp >= seg.y0 && item.midBp < seg.y1) {
        tlClone.appendChild(item.node.cloneNode(true));
      }
    }
    overlay.appendChild(tlClone);

    if (pageComments.length > 0) {
      overlay.appendChild(buildPageCommentsForBand(slot, pageComments, seg.y0, seg.y1));
    }

    band.appendChild(overlay);
    hostFrag.appendChild(band);

    for (const b of seg.afterBlocks) {
      hostFrag.appendChild(createTranslationBlockElement(b, slot));
    }
  }

  slot.interlinearHost.replaceChildren(hostFrag);
  slot.wrapper.classList.add("has-interlinear");
  slot.wrapper.style.height = "auto";
}

function applyInterlinearToAllRenderedPages() {
  if (!state.pageSlots.length) return;
  for (const slot of state.pageSlots) {
    if (!state.translationVisible) {
      if (slot.wrapper.classList.contains("has-interlinear") || slot.interlinearHost.childElementCount > 0) {
        clearInterlinearOnSlot(slot);
      }
    } else if (slot.renderedScale > 0 && !state.isPdfZooming) {
      applyInterlinearToSlot(slot);
    }
  }
  syncInterlinearMetrics();
}

function updateTranslationControlsUI() {
  el.btnTransToggle.classList.toggle("is-active", state.translationVisible);
  el.btnTransToggle.setAttribute("aria-pressed", String(state.translationVisible));

  const { total, synced, stale, missing } = state.translationSummary;
  const pageBlocks = state.translationBlocks.filter(
    (b) => (b.page === state.currentPage || b.startPage === state.currentPage) && b.status !== "synced"
  );
  const fileBlocks = state.translationBlocks.filter(
    (b) => state.activeFile && b.file === state.activeFile && b.status !== "synced"
  );

  if (total > 0 && (state.translationVisible || synced > 0 || stale > 0)) {
    el.btnTransSync.classList.remove("hidden", "has-pending", "is-synced", "is-progress");
    if (stale > 0) {
      el.btnTransSync.classList.add("has-pending");
      el.btnTransSync.textContent = t("trans.syncPending", { count: stale });
    } else if (missing > 0 && synced > 0) {
      el.btnTransSync.classList.add("is-progress");
      el.btnTransSync.textContent = t("trans.syncProgress", { synced, total });
    } else if (missing > 0 && state.translationVisible) {
      el.btnTransSync.classList.add("has-pending");
      el.btnTransSync.textContent = t("trans.syncProgress", { synced: 0, total });
    } else {
      el.btnTransSync.classList.add("is-synced");
      el.btnTransSync.textContent = t("trans.syncSynced");
    }
  } else {
    el.btnTransSync.classList.add("hidden");
  }

  // Update popover controls
  el.transLangInput.value = state.translationTargetLang;
  for (const chip of Array.from(el.transLangPresets.querySelectorAll(".trans-preset-chip")) as HTMLButtonElement[]) {
    chip.classList.toggle("active", chip.dataset.lang === state.translationTargetLang);
  }
  el.btnTransModeExpanded.classList.toggle("active", state.translationDisplayMode === "expanded");
  el.btnTransModeCollapsed.classList.toggle("active", state.translationDisplayMode === "collapsed");

  el.transSyncStats.textContent = t("trans.syncStats", { synced, stale, missing });
  el.btnSyncStale.classList.toggle("hidden", stale === 0);
  el.btnSyncStale.textContent = t("trans.syncStaleOnly", { count: stale });
  el.btnSyncPage.textContent = t("trans.syncCurrentPage", {
    page: state.currentPage,
    count: pageBlocks.length,
  });
  el.btnSyncPage.disabled = pageBlocks.length === 0;
  el.btnSyncFile.textContent = t("trans.syncCurrentFile", { count: fileBlocks.length });
  el.btnSyncFile.disabled = fileBlocks.length === 0;
  el.btnSyncAll.textContent = t("trans.syncAll", { count: stale + missing });
  el.btnSyncAll.disabled = stale + missing === 0;
  const promoteAll = stale === 0 && missing > 0;
  el.btnSyncAll.className = `${promoteAll ? "primary-btn" : "ghost-btn"} small trans-sync-action`;
}

function applyTranslationState(res: TranslationStateResponse) {
  state.translationTargetLang = res.targetLanguage || state.translationTargetLang;
  state.translationDisplayMode = res.displayMode || "expanded";
  state.translationRevision = res.revision || 0;
  state.translationSummary = res.summary;
  state.translationBlocks = res.blocks || [];
  state.translationPageLayouts = new Map((res.pageLayouts || []).map((p) => [p.page, p]));
  state.translationLabelMap = res.labelMap ?? {};
  state.translationCiteMap = res.citeMap ?? {};
  state.translationMacros = res.macros ?? {};
  updateTranslationControlsUI();
  applyInterlinearToAllRenderedPages();
}

async function loadTranslationsFromServer(hydrateVisibility = false) {
  if (!state.rootFile) return;
  if (state.translationFetchInFlight) {
    state.translationFetchQueued = true;
    state.translationFetchQueuedHydrate = state.translationFetchQueuedHydrate || hydrateVisibility;
    return;
  }
  state.translationFetchInFlight = true;
  try {
    const res = await callTool<TranslationStateResponse>("app_get_translations", {
      root_file: state.rootFile,
      pdf_path: state.pdfPath ?? undefined,
    });
    if (hydrateVisibility) {
      state.translationVisible = Boolean(res.enabled);
    }
    applyTranslationState(res);
  } catch {
    // non-fatal
  } finally {
    state.translationFetchInFlight = false;
    if (state.translationFetchQueued) {
      const nextHydrate = state.translationFetchQueuedHydrate;
      state.translationFetchQueued = false;
      state.translationFetchQueuedHydrate = false;
      void loadTranslationsFromServer(nextHydrate);
    }
  }
}

async function persistTranslationPrefs(prefs: {
  targetLanguage?: string;
  enabled?: boolean;
  displayMode?: "expanded" | "collapsed";
}) {
  if (!state.rootFile) return;
  try {
    const res = await callTool<TranslationStateResponse>("app_set_translation_prefs", {
      root_file: state.rootFile,
      pdf_path: state.pdfPath ?? undefined,
      target_language: prefs.targetLanguage,
      enabled: prefs.enabled,
      display_mode: prefs.displayMode,
    });
    applyTranslationState(res);
  } catch {
    // non-fatal
  }
}

async function toggleTranslationVisible() {
  state.translationVisible = !state.translationVisible;
  if (state.translationVisible && state.rootFile && !state.synctexExists) {
    showToast(t("trans.needSynctexHint"), 2600);
  }
  updateTranslationControlsUI();
  if (state.translationVisible && state.translationBlocks.length === 0) {
    await loadTranslationsFromServer(false);
  } else {
    applyInterlinearToAllRenderedPages();
  }
  void persistTranslationPrefs({ enabled: state.translationVisible });
}

async function requestAgentTranslationSync(
  scope: "stale_only" | "page" | "file" | "all",
  blockHash?: string
) {
  if (!state.rootFile || !state.canSendMessage) return;
  if (!state.translationVisible) {
    state.translationVisible = true;
    updateTranslationControlsUI();
    applyInterlinearToAllRenderedPages();
    void persistTranslationPrefs({ enabled: true });
  }
  const lang = state.translationTargetLang;
  const args: Record<string, unknown> = {
    tex_file: state.rootFile,
    target_language: lang,
    scope,
  };
  if (blockHash) args.block_hash = blockHash;
  else if (scope === "page") args.page = state.currentPage;
  else if (scope === "file" && state.activeFile) args.active_file = state.activeFile;
  else if (scope === "all") args.limit = 25;

  const isZh = state.locale === "zh";
  const prompt = isZh
    ? blockHash
      ? `请调用 latex_get_translation_tasks(${JSON.stringify(args)}) 拉取该段落，忠实翻译为${lang}（保留 $...$ 公式、\\ref{...}、\\eqref{...}、\\cite{...} 原样与术语一致性），再调用 latex_save_translations 写回缓存。仅处理返回的这 1 段，无需读取整篇文件。`
      : scope === "all"
      ? `请执行全文增量翻译（目标语言：${lang}，已缓存未改动段自动跳过、0 Token 消耗）：循环调用 latex_get_translation_tasks(${JSON.stringify(args)})，每批忠实翻译后立即调用 latex_save_translations 写回缓存（保留 $...$ 公式、\\ref{...}、\\eqref{...}、\\cite{...} 原样与术语一致性），直到 remainingPending 为 0。`
      : `请调用 latex_get_translation_tasks(${JSON.stringify(args)}) 仅拉取未译/已改段落（已缓存段不会返回，以节省 token），逐段忠实翻译为${lang}（保留 $...$ 公式、\\ref{...}、\\eqref{...}、\\cite{...} 原样与术语），然后调用 latex_save_translations 批量写回缓存。`
    : blockHash
    ? `Call latex_get_translation_tasks(${JSON.stringify(args)}) to fetch this single paragraph, translate it faithfully into ${lang} (preserving $...$ math, \\ref{...}, \\eqref{...}, and \\cite{...} verbatim), and save it back with latex_save_translations. Only process this 1 block.`
    : scope === "all"
    ? `Run incremental full-paper translation into ${lang} (unchanged cached blocks are skipped at 0 tokens): loop calling latex_get_translation_tasks(${JSON.stringify(args)}), translate each batch faithfully (preserving $...$ math, \\ref{...}, \\eqref{...}, and \\cite{...} verbatim), and immediately save each batch via latex_save_translations until remainingPending is 0.`
    : `Call latex_get_translation_tasks(${JSON.stringify(args)}) to fetch only untranslated/modified blocks, translate faithfully into ${lang} (preserving $...$ math, \\ref{...}, \\eqref{...}, and \\cite{...} verbatim), and save back via latex_save_translations.`;

  el.transPopover.classList.add("hidden");
  try {
    await app.sendMessage({ role: "user", content: [{ type: "text", text: prompt }] });
    showToast(scope === "all" && !blockHash ? t("trans.sentFullSyncToast") : t("trans.sentSyncToast"), 2400);
  } catch (err) {
    showToast(t("toast.sendFailed", { err: err instanceof Error ? err.message : String(err) }), 3000);
  }
}

function syncEditorCommentMarkers() {
  if (!editorView) return;
  if (!state.activeFile) {
    editorView.dispatch({
      effects: setCommentLinesEffect.of({ gutterSpecs: [], lineHighlights: [] }),
    });
    return;
  }

  const gutterMap = new Map<number, { hasDraft: boolean; commentIds: string[]; previews: string[] }>();
  const lineMap = new Map<number, boolean>();

  for (const c of state.quotes) {
    if (c.status === "resolved") continue;
    if (c.file !== state.activeFile || !c.startLine) continue;
    const isDraft = getCommentStatus(c) === "draft";
    const start = Math.max(1, c.startLine);
    const end = Math.max(start, c.endLine ?? start);

    const gEntry = gutterMap.get(start) ?? { hasDraft: false, commentIds: [], previews: [] };
    gEntry.hasDraft = gEntry.hasDraft || isDraft;
    gEntry.commentIds.push(c.id);
    const snippet = (c.comment || c.selectedText).replace(/\s+/g, " ").slice(0, 80);
    gEntry.previews.push(
      isDraft
        ? t("commentCard.pinTooltipDraft", { comment: snippet })
        : t("commentCard.pinTooltipSent", { comment: snippet })
    );
    gutterMap.set(start, gEntry);

    for (let ln = start; ln <= end; ln++) {
      lineMap.set(ln, Boolean(lineMap.get(ln)) || isDraft);
    }
  }

  const gutterSpecs: CommentLineSpec[] = Array.from(gutterMap.entries())
    .sort((a, b) => a[0] - b[0])
    .map(([line, v]) => ({
      line,
      hasDraft: v.hasDraft,
      commentIds: v.commentIds,
      tooltip: v.previews.join("\n"),
    }));

  const lineHighlights = Array.from(lineMap.entries())
    .sort((a, b) => a[0] - b[0])
    .map(([line, hasDraft]) => ({ line, hasDraft }));

  editorView.dispatch({
    effects: setCommentLinesEffect.of({ gutterSpecs, lineHighlights }),
  });
}

function renderDraftTray() {
  const drafts = state.quotes.filter((q) => getCommentStatus(q) === "draft");
  if (drafts.length === 0) {
    el.quotesTray.classList.add("hidden");
    return;
  }
  el.quotesTray.classList.remove("hidden");
  el.quotesCount.textContent = t("comments.draftCount", { count: drafts.length });
  el.btnSendAllQuotes.textContent = t("comments.sendAllDrafts", { count: drafts.length });
  el.btnSendAllQuotes.classList.toggle("hidden", !state.canSendMessage);

  const frag = document.createDocumentFragment();
  for (const q of drafts) {
    const chip = document.createElement("div");
    chip.className = "quote-chip";
    chip.title = `${formatCommentLoc(q)}\n${q.comment ?? ""}\n${q.selectedText}`;

    const tag = document.createElement("span");
    tag.className = "quote-chip-tag";
    tag.textContent = formatQuoteLabel(q);

    const text = document.createElement("span");
    text.className = "quote-chip-text";
    text.textContent = q.comment ? q.comment : q.selectedText.replace(/\s+/g, " ");

    const rm = document.createElement("button");
    rm.className = "quote-chip-rm";
    rm.textContent = "×";
    rm.title = t("commentCard.delete");
    rm.addEventListener("click", (e) => {
      e.stopPropagation();
      void removeComment(q.id, false);
    });

    chip.addEventListener("click", () => {
      void jumpToComment(q);
    });

    chip.append(tag, text, rm);
    frag.appendChild(chip);
  }
  el.quotesChips.replaceChildren(frag);
}

function renderCommentsBadgeAndDrawer() {
  const drafts = state.quotes.filter((q) => q.status !== "resolved" && getCommentStatus(q) === "draft");
  const history = state.sentHistory;

  el.commentsBadgeCount.textContent = String(drafts.length);
  el.commentsBadgeCount.classList.toggle("hidden", drafts.length === 0);
  el.btnCommentsBadge.classList.toggle("has-drafts", drafts.length > 0);

  el.commentsDrawerTitle.textContent = t("comments.drawerTitle", {
    draft: drafts.length,
  });
  el.btnDrawerSendDrafts.textContent = t("comments.sendAllDrafts", { count: drafts.length });
  el.btnDrawerSendDrafts.classList.toggle("hidden", drafts.length === 0 || !state.canSendMessage);
  el.btnDrawerClearSent.classList.toggle("hidden", history.length === 0);
  el.btnDrawerClearAll.classList.toggle("hidden", drafts.length === 0 && history.length === 0);

  const frag = document.createDocumentFragment();
  if (drafts.length === 0 && history.length === 0) {
    const empty = document.createElement("div");
    empty.className = "comments-drawer-empty";
    empty.textContent = t("comments.empty");
    el.commentsDrawerList.replaceChildren(empty);
    return;
  }

  const buildRow = (c: QuoteRecord, isDraft: boolean) => {
    const row = document.createElement("div");
    row.className = `comment-drawer-row ${isDraft ? "is-draft" : "is-sent"}`;

    const main = document.createElement("div");
    main.className = "comment-drawer-main";

    const meta = document.createElement("div");
    meta.className = "comment-drawer-meta";

    const pill = document.createElement("span");
    pill.className = `comment-status-pill ${isDraft ? "draft" : "sent"}`;
    pill.textContent = isDraft ? t("comments.statusDraft") : t("comments.statusSent");

    const loc = document.createElement("span");
    loc.className = "comment-drawer-loc";
    loc.textContent = formatCommentLoc(c);
    meta.append(pill, loc);

    const text = document.createElement("div");
    text.className = "comment-drawer-text";
    text.textContent = (c.comment || c.selectedText).replace(/\s+/g, " ");

    main.append(meta, text);

    const btns = document.createElement("div");
    btns.className = "comment-drawer-btns";

    if (state.canSendMessage) {
      const sendBtn = document.createElement("button");
      sendBtn.type = "button";
      sendBtn.className = isDraft ? "pop-btn primary" : "pop-btn";
      sendBtn.textContent = isDraft ? t("commentCard.send") : t("commentCard.resend");
      sendBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        void sendExistingComment(c.id);
      });
      btns.appendChild(sendBtn);
    }

    if (isDraft) {
      const rmBtn = document.createElement("button");
      rmBtn.type = "button";
      rmBtn.className = "pop-btn subtle";
      rmBtn.textContent = "×";
      rmBtn.title = t("commentCard.delete");
      rmBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        void removeComment(c.id, true);
      });
      btns.appendChild(rmBtn);
    }

    row.addEventListener("click", () => {
      void jumpToComment(c);
    });

    row.append(main, btns);
    return row;
  };

  for (const c of drafts) {
    frag.appendChild(buildRow(c, true));
  }

  if (history.length > 0) {
    const details = document.createElement("details");
    details.className = "comments-history-section";
    if (drafts.length === 0) details.open = true;
    const summary = document.createElement("summary");
    summary.className = "comments-history-summary";
    summary.textContent = t("comments.historyTitle", { count: history.length });
    const listWrap = document.createElement("div");
    listWrap.className = "comments-history-list";
    for (const c of history) {
      listWrap.appendChild(buildRow(c, false));
    }
    details.append(summary, listWrap);
    frag.appendChild(details);
  }

  el.commentsDrawerList.replaceChildren(frag);
}

function syncAllCommentViews() {
  renderDraftTray();
  renderCommentsBadgeAndDrawer();
  renderPdfCommentPins();
  syncEditorCommentMarkers();
}

function getActiveCardComment(): QuoteRecord | null {
  const id = state.activeCardCommentIds[state.activeCardIndex];
  if (!id) return null;
  return state.quotes.find((q) => q.id === id) ?? state.sentHistory.find((q) => q.id === id) ?? null;
}

function renderActiveCommentCard() {
  const c = getActiveCardComment();
  if (!c) {
    closeCommentCard();
    return;
  }
  const isDraft = getCommentStatus(c) === "draft";
  el.commentCardStatus.textContent = isDraft ? t("comments.statusDraft") : t("comments.statusSent");
  el.commentCardStatus.className = `comment-status-pill ${isDraft ? "draft" : "sent"}`;
  el.commentCardLoc.textContent = formatCommentLoc(c);

  const showNav = state.activeCardCommentIds.length > 1;
  el.commentCardNav.classList.toggle("hidden", !showNav);
  if (showNav) {
    el.commentCardIndex.textContent = `${state.activeCardIndex + 1}/${state.activeCardCommentIds.length}`;
  }

  const preview =
    c.selectedText.length > 220 ? c.selectedText.slice(0, 220) + "…" : c.selectedText;
  el.commentCardExcerpt.textContent = preview;
  el.commentCardBody.textContent = c.comment || "";
  el.commentCardBody.classList.toggle("hidden", state.activeCardEditing);
  el.commentCardEditor.classList.toggle("hidden", !state.activeCardEditing);
  if (state.activeCardEditing) {
    el.commentCardEditor.value = c.comment || "";
  }

  el.btnCardJump.textContent = c.source === "tex" ? t("popover.jumpToPdf") : t("popover.jumpToTex");
  el.btnCardEdit.classList.toggle("hidden", state.activeCardEditing);
  el.btnCardCancelEdit.classList.toggle("hidden", !state.activeCardEditing);
  el.btnCardSaveEdit.classList.toggle("hidden", !state.activeCardEditing);
  el.btnCardResolve.textContent = isDraft ? t("commentCard.delete") : t("commentCard.resolve");
  el.btnCardSend.textContent = isDraft ? t("commentCard.send") : t("commentCard.resend");
  el.btnCardSend.classList.toggle("hidden", !state.canSendMessage || state.activeCardEditing);

  if (state.activeCardAnchor) {
    positionCommentCard(state.activeCardAnchor.x, state.activeCardAnchor.y);
  }
  updateActivePdfPinClasses();
}

function openCommentCard(commentIds: string[], anchorX: number, anchorY: number) {
  const valid = commentIds.filter((id) => state.quotes.some((q) => q.id === id));
  if (valid.length === 0) return;
  hidePopover();
  state.activeCardCommentIds = valid;
  state.activeCardIndex = 0;
  state.activeCardEditing = false;
  state.activeCardAnchor = { x: anchorX, y: anchorY };
  renderActiveCommentCard();
}

async function scrollPdfToComment(c: QuoteRecord) {
  if (!c.page) {
    if (c.file && c.startLine) {
      await openEditorFile(c.file, c.startLine);
      await runForwardSync(c.startLine);
    }
    return;
  }
  const slot = state.pageSlots[c.page - 1];
  if (!slot) return;
  const firstYBp = (c.rects?.[0]?.y ?? 0) * slot.baseHeight;
  const targetTop = slot.topPx + Math.max(0, bpToInterlinearOffsetPx(slot, firstYBp) - 120);
  el.pdfScroll.scrollTo({ top: targetTop, behavior: "smooth" });
  if (pageNeedsRender(slot, state.currentScale)) {
    enqueuePageRender(c.page, true);
    void pumpPdfRenderQueue();
  }
  for (const rEl of Array.from(
    slot.wrapper.querySelectorAll(`[data-comment-id="${c.id}"]`)
  )) {
    rEl.classList.add("is-hovered");
    window.setTimeout(() => rEl.classList.remove("is-hovered"), 2000);
  }
}

async function jumpToComment(c: QuoteRecord) {
  if (c.file) {
    await openEditorFile(c.file, c.startLine ?? 1);
  }
  await scrollPdfToComment(c);
}

async function removeComment(id: string, showToastMsg = true) {
  const target = state.quotes.find((q) => q.id === id);
  if (!target) return;
  const wasDraft = getCommentStatus(target) === "draft";
  state.quotes = state.quotes.filter((q) => q.id !== id);

  if (state.activeCardCommentIds.includes(id)) {
    state.activeCardCommentIds = state.activeCardCommentIds.filter((cid) => cid !== id);
    if (state.activeCardCommentIds.length === 0) {
      closeCommentCard();
    } else {
      state.activeCardIndex = Math.min(state.activeCardIndex, state.activeCardCommentIds.length - 1);
      renderActiveCommentCard();
    }
  }

  syncAllCommentViews();
  await persistComments();
  if (showToastMsg) {
    showToast(wasDraft ? t("commentCard.deletedToast") : t("commentCard.resolvedToast"));
  }
}

async function enrichTexCommentWithPdfRects(record: QuoteRecord) {
  if (!state.pdfPath || !state.synctexExists || !record.startLine || !record.file) return;
  try {
    const res = await callTool<{
      ok: boolean;
      page?: number;
      boxes?: Array<{ page: number; h: number; v: number; w: number; height: number }>;
    }>("app_synctex_forward", {
      pdf_path: state.pdfPath,
      tex_file: record.file,
      line: record.startLine,
      column: 1,
    });
    if (!res.ok || !res.page || !res.boxes?.length) return;
    const slot = state.pageSlots[res.page - 1];
    const baseW = slot?.baseWidth || state.pdfBasePageWidth;
    const baseH = slot?.baseHeight || state.pdfBasePageHeight;
    if (baseW <= 0 || baseH <= 0) return;

    const rects: NormalizedRect[] = res.boxes
      .filter((b) => b.page === res.page)
      .slice(0, 6)
      .map((b) => ({
        x: Math.max(0, Math.min(1, b.h / baseW)),
        y: Math.max(0, Math.min(1, (b.v - b.height) / baseH)),
        w: Math.max(0.02, Math.min(1, b.w / baseW)),
        h: Math.max(0.012, Math.min(1, b.height / baseH)),
      }));

    const live = state.quotes.find((q) => q.id === record.id);
    if (!live) return;
    live.page = res.page;
    live.rects = rects;
    renderPdfCommentPins();
    renderCommentsBadgeAndDrawer();
    await persistComments();
  } catch {
    // non-fatal background enrichment
  }
}

async function saveSelectionAsDraft(comment: string) {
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
    rects: sel.rects,
    selectedText: sel.selectedText,
    comment: comment.trim() || t("popover.defaultAttachComment"),
    status: "draft",
    createdAt: Date.now(),
  };
  state.quotes.push(record);
  hidePopover();
  syncAllCommentViews();
  await persistComments();
  if (record.source === "tex") {
    void enrichTexCommentWithPdfRects(record);
  }
  showToast(t("popover.savedDraftToast"));
}

async function sendSelectionCommentNow(comment: string) {
  const sel = state.pendingSelection;
  if (!sel || !state.canSendMessage || state.isSendingComment) return;
  const rawInput = comment;
  const now = Date.now();
  const record: QuoteRecord = {
    id: `${now}-${Math.random().toString(36).slice(2, 7)}`,
    source: sel.source,
    file: sel.file,
    relFile: sel.relFile,
    startLine: sel.startLine,
    endLine: sel.endLine,
    page: sel.page,
    rects: sel.rects,
    selectedText: sel.selectedText,
    comment: rawInput.trim() || t("popover.defaultComment"),
    status: "sent",
    createdAt: now,
    sentAt: now,
  };
  const messageText = formatQuoteForModel(record);

  // Instant clean UX: lock, clear input & popover & text selection immediately
  state.isSendingComment = true;
  el.btnPopSendComment.disabled = true;
  el.btnPopAttachComment.disabled = true;
  el.popoverTextarea.value = "";
  hidePopover();
  clearActiveTextSelection(sel.source);

  try {
    await app.sendMessage({
      role: "user",
      content: [{ type: "text", text: messageText }],
    });
    state.sentHistory = [record, ...state.sentHistory.filter((h) => h.id !== record.id)].slice(0, 20);
    await clearHostModelContext();
    syncAllCommentViews();
    await persistComments();
    showToast(t("popover.sentToast"));
  } catch (err) {
    // Restore input & popover cleanly on failure
    showSelectionPopover(sel, true);
    el.popoverTextarea.value = rawInput;
    el.popoverTextarea.focus();
    showToast(t("toast.sendFailed", { err: err instanceof Error ? err.message : String(err) }), 3000);
  } finally {
    state.isSendingComment = false;
    el.btnPopSendComment.disabled = false;
    el.btnPopAttachComment.disabled = false;
  }
}

async function sendExistingComment(id: string) {
  if (!state.canSendMessage || state.isSendingComment) return;
  const draftIdx = state.quotes.findIndex((q) => q.id === id);
  const fromHistory = draftIdx < 0 ? state.sentHistory.find((q) => q.id === id) : undefined;
  const c = draftIdx >= 0 ? state.quotes[draftIdx] : fromHistory;
  if (!c) return;

  state.isSendingComment = true;
  try {
    await app.sendMessage({
      role: "user",
      content: [{ type: "text", text: formatQuoteForModel(c) }],
    });
    const now = Date.now();
    const sentCopy: QuoteRecord = { ...c, status: "sent", sentAt: now };
    if (draftIdx >= 0) {
      state.quotes = state.quotes.filter((q) => q.id !== id);
    }
    state.sentHistory = [sentCopy, ...state.sentHistory.filter((h) => h.id !== id)].slice(0, 20);
    closeCommentCard();
    await clearHostModelContext();
    syncAllCommentViews();
    await persistComments();
    showToast(t("popover.sentToast"));
  } catch (err) {
    showToast(t("toast.sendFailed", { err: err instanceof Error ? err.message : String(err) }), 3000);
  } finally {
    state.isSendingComment = false;
  }
}

async function sendAllDraftComments() {
  const drafts = state.quotes.filter((q) => getCommentStatus(q) === "draft");
  if (drafts.length === 0 || !state.canSendMessage || state.isSendingComment) return;
  const body = drafts
    .map((q, idx) => `${t("quotes.itemHeader", { index: idx + 1 })}\n${formatQuoteForModel(q)}`)
    .join("\n\n");
  const prompt = t("comments.sendAllPrompt", { count: drafts.length, body });
  const draftIdSet = new Set(drafts.map((d) => d.id));

  state.isSendingComment = true;
  el.btnSendAllQuotes.disabled = true;
  el.btnDrawerSendDrafts.disabled = true;
  try {
    await app.sendMessage({ role: "user", content: [{ type: "text", text: prompt }] });
    const now = Date.now();
    const sentCopies: QuoteRecord[] = drafts.map((q) => ({ ...q, status: "sent", sentAt: now }));
    state.quotes = state.quotes.filter((q) => !draftIdSet.has(q.id));
    state.sentHistory = [
      ...sentCopies,
      ...state.sentHistory.filter((h) => !draftIdSet.has(h.id)),
    ].slice(0, 20);
    closeCommentCard();
    await clearHostModelContext();
    syncAllCommentViews();
    await persistComments();
    showToast(t("comments.sendAllToast", { count: drafts.length }));
  } catch (err) {
    showToast(t("toast.sendFailed", { err: err instanceof Error ? err.message : String(err) }), 3000);
  } finally {
    state.isSendingComment = false;
    el.btnSendAllQuotes.disabled = false;
    el.btnDrawerSendDrafts.disabled = false;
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
    state.pdfPath = null;
    state.pdfMtimeMs = null;
    state.synctexExists = false;
    state.quotes = [];
    state.sentHistory = [];
    state.translationBlocks = [];
    state.translationLabelMap = {};
    state.translationCiteMap = {};
    state.translationMacros = {};
    state.projectMaxMtimeMs = null;
    state.auxMtimeMs = null;
    cancelActivePdfRenders();
    for (const slot of state.pageSlots) evictPageSlot(slot);
    state.pageSlots = [];
    state.visiblePages.clear();
    if (state.pdfDoc) {
      void state.pdfDoc.destroy();
      state.pdfDoc = null;
    }
    el.pdfEmpty.classList.remove("hidden");
    el.pdfPages.replaceChildren();
    state.totalPages = 0;
    syncAllCommentViews();
    updateTranslationControlsUI();
    updateProjectChipLabel();
    populateFileSelect();
    updatePdfStatusLabel("default");
    updateCurrentPageIndicator();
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
    const split = splitLoadedComments(payload.quotes);
    state.quotes = split.drafts;
    state.sentHistory = split.sentHistory;
    syncAllCommentViews();
  }
  void loadTranslationsFromServer(rootChanged);

  updateProjectChipLabel();
  populateFileSelect();
  if (payload.compileResult) {
    renderDiagnostics(payload.compileResult);
  }

  const targetFile = payload.activeFile || payload.rootFile;
  const skipDirtyReload = !rootChanged && state.dirty && targetFile === state.activeFile;
  if (!skipDirtyReload) {
    await openEditorFile(
      targetFile,
      payload.jumpLine ?? null,
      !rootChanged && targetFile === state.activeFile,
      true
    );
  } else if (payload.jumpLine && payload.jumpLine > 0) {
    jumpEditorToLine(payload.jumpLine, true);
  }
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
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === "Enter") void switchProject(el.pathInput.value);
  });

  // Compile & SyncTeX
  el.btnCompile.addEventListener("click", () => void saveAndCompile(true));
  el.btnForwardSync.addEventListener("click", () => void runForwardSync());

  // Diagnostics & Comments drawers
  el.btnDiagBadge.addEventListener("click", () => {
    el.commentsDrawer.classList.add("hidden");
    el.diagDrawer.classList.toggle("hidden");
  });
  el.btnDiagClose.addEventListener("click", () => el.diagDrawer.classList.add("hidden"));
  el.btnToggleLog.addEventListener("click", () => el.diagLog.classList.toggle("hidden"));
  el.btnCommentsBadge.addEventListener("click", () => {
    el.diagDrawer.classList.add("hidden");
    el.commentsDrawer.classList.toggle("hidden");
    renderCommentsBadgeAndDrawer();
  });
  el.btnCommentsClose.addEventListener("click", () => el.commentsDrawer.classList.add("hidden"));
  el.btnDrawerSendDrafts.addEventListener("click", () => void sendAllDraftComments());
  el.btnDrawerClearSent.addEventListener("click", () => {
    state.sentHistory = [];
    closeCommentCard();
    syncAllCommentViews();
    void persistComments();
    showToast(t("comments.clearSentToast"));
  });
  el.btnDrawerClearAll.addEventListener("click", () => {
    state.quotes = [];
    state.sentHistory = [];
    closeCommentCard();
    syncAllCommentViews();
    void persistComments();
    showToast(t("comments.clearAllToast"));
  });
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

  // Inline PDF translation controls & token-saving sync popover
  el.btnTransToggle.addEventListener("click", () => void toggleTranslationVisible());
  el.btnTransSync.addEventListener("click", (e) => {
    e.stopPropagation();
    if (state.translationSummary.stale > 0) {
      void requestAgentTranslationSync("stale_only");
    } else {
      updateTranslationControlsUI();
      el.transPopover.classList.toggle("hidden");
    }
  });
  el.btnTransMenu.addEventListener("click", (e) => {
    e.stopPropagation();
    updateTranslationControlsUI();
    el.transPopover.classList.toggle("hidden");
  });
  for (const chip of Array.from(el.transLangPresets.querySelectorAll(".trans-preset-chip")) as HTMLButtonElement[]) {
    chip.addEventListener("click", () => {
      const lang = chip.dataset.lang;
      if (!lang) return;
      state.translationTargetLang = lang;
      el.transLangInput.value = lang;
      void persistTranslationPrefs({ targetLanguage: lang });
      showToast(t("trans.savedLangToast", { lang }), 1600);
    });
  }
  el.btnTransApplyLang.addEventListener("click", () => {
    const lang = el.transLangInput.value.trim();
    if (!lang) return;
    state.translationTargetLang = lang;
    void persistTranslationPrefs({ targetLanguage: lang });
    showToast(t("trans.savedLangToast", { lang }), 1600);
  });
  el.transLangInput.addEventListener("keydown", (e) => {
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === "Enter") {
      e.preventDefault();
      el.btnTransApplyLang.click();
    }
  });
  el.btnTransModeExpanded.addEventListener("click", () => {
    state.translationDisplayMode = "expanded";
    state.collapsedBlockIds.clear();
    void persistTranslationPrefs({ displayMode: "expanded" });
  });
  el.btnTransModeCollapsed.addEventListener("click", () => {
    state.translationDisplayMode = "collapsed";
    state.expandedBlockIds.clear();
    void persistTranslationPrefs({ displayMode: "collapsed" });
  });
  el.btnSyncStale.addEventListener("click", () => void requestAgentTranslationSync("stale_only"));
  el.btnSyncPage.addEventListener("click", () => void requestAgentTranslationSync("page"));
  el.btnSyncFile.addEventListener("click", () => void requestAgentTranslationSync("file"));
  el.btnSyncAll.addEventListener("click", () => void requestAgentTranslationSync("all"));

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
    if (target?.closest(".pdf-trans-block") || target?.closest(".pdf-twocol-footer")) return null;
    const wrapper = target?.closest(".pdf-page-wrapper") as HTMLDivElement | null;
    if (!wrapper) return null;
    const page = Number(wrapper.dataset.page) || 1;
    const scale = Number(wrapper.dataset.scale || state.currentScale);
    const band = target?.closest(".pdf-slice-band") as HTMLDivElement | null;
    if (band) {
      const bandRect = band.getBoundingClientRect();
      const yStartBp = Number(band.dataset.yStartBp || 0);
      const pdfX = Math.max(0, (e.clientX - bandRect.left) / scale);
      const pdfY = Math.max(0, yStartBp + (e.clientY - bandRect.top) / scale);
      return { page, pdfX, pdfY };
    }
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
      if (containerNode?.closest(".pdf-trans-block") || containerNode?.closest(".pdf-twocol-footer")) {
        return;
      }

      const page = Number(wrapper.dataset.page) || 1;
      const scale = Number(wrapper.dataset.scale || state.currentScale);
      const rect = range.getBoundingClientRect();
      const isInterlinear = wrapper.classList.contains("has-interlinear");
      const bands = isInterlinear
        ? (Array.from(wrapper.querySelectorAll(".pdf-slice-band")) as HTMLDivElement[])
        : [];
      const bandForY = (yPx: number): HTMLDivElement | null => {
        if (!isInterlinear || bands.length === 0) return null;
        return (
          bands.find((bd) => {
            const br = bd.getBoundingClientRect();
            return yPx >= br.top - 1 && yPx <= br.bottom + 1;
          }) ?? bands[0]
        );
      };
      const startYScreen = rect.top + Math.min(rect.height, 14) / 2;
      const endYScreen = rect.bottom - Math.min(rect.height, 14) / 2;
      const startBand = bandForY(startYScreen) ?? (containerNode?.closest(".pdf-slice-band") as HTMLDivElement | null);
      const endBand = bandForY(endYScreen) ?? startBand;
      const wrapRect = wrapper.getBoundingClientRect();
      const rects = captureNormalizedSelectionRects(range, wrapper);
      const startRefRect = startBand ? startBand.getBoundingClientRect() : wrapRect;
      const pdfX = Math.max(0, (rect.left - startRefRect.left) / scale);
      const pdfY = startBand
        ? Math.max(0, Number(startBand.dataset.yStartBp || 0) + (startYScreen - startRefRect.top) / scale)
        : Math.max(0, (startYScreen - wrapRect.top) / scale);
      const endRefRect = endBand ? endBand.getBoundingClientRect() : wrapRect;
      const endPdfX = Math.max(0, (rect.right - endRefRect.left) / scale);
      const endPdfY = endBand
        ? Math.max(0, Number(endBand.dataset.yStartBp || 0) + (endYScreen - endRefRect.top) / scale)
        : Math.max(0, (endYScreen - wrapRect.top) / scale);

      const token = ++state.selectionToken;
      const pending: PendingSelection = {
        source: "pdf",
        file: state.activeFile || state.rootFile || "",
        relFile: getRelFile(state.activeFile || state.rootFile || ""),
        page,
        rects,
        selectedText,
        anchorX: rect.left + rect.width / 2,
        anchorY: rect.top,
      };
      showSelectionPopover(pending);

      const isMultiLine = rects.length > 1 || rect.height > 26;
      const [mappedStart, mappedEnd] = await Promise.all([
        resolveReverseSync(page, pdfX, pdfY),
        isMultiLine ? resolveReverseSync(page, endPdfX, endPdfY) : Promise.resolve(null),
      ]);
      if (mappedStart && token === state.selectionToken && state.pendingSelection) {
        state.pendingSelection.file = mappedStart.file;
        state.pendingSelection.relFile = getRelFile(mappedStart.file);
        state.pendingSelection.startLine = mappedStart.line;
        if (mappedEnd && mappedEnd.file === mappedStart.file && mappedEnd.line >= mappedStart.line) {
          state.pendingSelection.endLine = mappedEnd.line;
        } else {
          state.pendingSelection.endLine = mappedStart.line;
        }
        el.popoverLoc.textContent = formatSelectionLoc(state.pendingSelection);
      }
    }, 15);
  });

  // Right PDF double-click -> SyncTeX reverse jump + quick quote/comment
  el.pdfScroll.addEventListener("dblclick", async (e) => {
    const hit = getPdfHitFromMouseEvent(e);
    if (!hit) return;
    const token = ++state.selectionToken;

    const mapped = await resolveReverseSync(hit.page, hit.pdfX, hit.pdfY);
    if (token !== state.selectionToken) return;
    if (!mapped) {
      showToast(t("toast.reverseSyncMiss"));
      return;
    }

    await openEditorFile(mapped.file, mapped.line);
    const lineText =
      editorView && mapped.line <= editorView.state.doc.lines
        ? editorView.state.doc.line(mapped.line).text.trim()
        : "";
    const slot = state.pageSlots[hit.page - 1];
    const baseW = slot?.baseWidth || state.pdfBasePageWidth;
    const baseH = slot?.baseHeight || state.pdfBasePageHeight;
    const syntheticRects: NormalizedRect[] =
      baseW > 0 && baseH > 0
        ? [
            {
              x: Math.max(0, Math.min(0.94, (hit.pdfX - 24) / baseW)),
              y: Math.max(0, Math.min(0.96, (hit.pdfY - 8) / baseH)),
              w: Math.min(0.24, 48 / baseW),
              h: Math.min(0.03, 16 / baseH),
            },
          ]
        : [];
    showSelectionPopover({
      source: "pdf",
      file: mapped.file,
      relFile: getRelFile(mapped.file),
      startLine: mapped.line,
      endLine: mapped.line,
      page: hit.page,
      rects: syntheticRects,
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

  // Popover buttons (Codex-style comment-only flow)
  el.btnPopClose.addEventListener("click", () => hidePopover());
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
    void saveSelectionAsDraft(el.popoverTextarea.value);
  });
  el.btnPopSendComment.addEventListener("click", () => {
    void sendSelectionCommentNow(el.popoverTextarea.value);
  });
  el.popoverTextarea.addEventListener("keydown", (e) => {
    if (e.isComposing || e.keyCode === 229) return;
    if (isPrimaryMod(e) && e.key === "Enter") {
      e.preventDefault();
      void sendSelectionCommentNow(el.popoverTextarea.value);
    } else if (e.key === "Escape") {
      hidePopover();
    }
  });

  // Inline comment detail card controls
  el.btnCardClose.addEventListener("click", () => closeCommentCard());
  el.btnCardPrev.addEventListener("click", () => {
    if (state.activeCardCommentIds.length <= 1) return;
    state.activeCardIndex =
      (state.activeCardIndex - 1 + state.activeCardCommentIds.length) %
      state.activeCardCommentIds.length;
    state.activeCardEditing = false;
    renderActiveCommentCard();
  });
  el.btnCardNext.addEventListener("click", () => {
    if (state.activeCardCommentIds.length <= 1) return;
    state.activeCardIndex = (state.activeCardIndex + 1) % state.activeCardCommentIds.length;
    state.activeCardEditing = false;
    renderActiveCommentCard();
  });
  el.btnCardJump.addEventListener("click", () => {
    const c = getActiveCardComment();
    if (!c) return;
    void (async () => {
      if (c.source === "tex") {
        await scrollPdfToComment(c);
      } else if (c.file) {
        await openEditorFile(c.file, c.startLine ?? 1);
      }
      closeCommentCard();
    })();
  });
  el.btnCardEdit.addEventListener("click", () => {
    state.activeCardEditing = true;
    renderActiveCommentCard();
    el.commentCardEditor.focus();
  });
  el.btnCardCancelEdit.addEventListener("click", () => {
    state.activeCardEditing = false;
    renderActiveCommentCard();
  });
  el.btnCardSaveEdit.addEventListener("click", async () => {
    const c = getActiveCardComment();
    if (!c) return;
    const nextText = el.commentCardEditor.value.trim();
    if (nextText) c.comment = nextText;
    state.activeCardEditing = false;
    syncAllCommentViews();
    renderActiveCommentCard();
    await persistComments();
    showToast(t("commentCard.updatedToast"));
  });
  el.commentCardEditor.addEventListener("keydown", (e) => {
    if (e.isComposing || e.keyCode === 229) return;
    if (isPrimaryMod(e) && e.key === "Enter") {
      e.preventDefault();
      el.btnCardSaveEdit.click();
    } else if (e.key === "Escape") {
      state.activeCardEditing = false;
      renderActiveCommentCard();
    }
  });
  el.btnCardResolve.addEventListener("click", () => {
    const c = getActiveCardComment();
    if (c) void removeComment(c.id, true);
  });
  el.btnCardSend.addEventListener("click", () => {
    const c = getActiveCardComment();
    if (c) void sendExistingComment(c.id);
  });

  // Bottom Draft Comments bar controls
  el.btnClearQuotes.addEventListener("click", () => {
    state.quotes = state.quotes.filter((q) => getCommentStatus(q) !== "draft");
    closeCommentCard();
    syncAllCommentViews();
    void persistComments();
    showToast(t("comments.clearDraftsToast"));
  });
  el.btnSendAllQuotes.addEventListener("click", () => void sendAllDraftComments());

  // Dismiss popovers & menus when clicking outside
  document.addEventListener("mousedown", (e) => {
    const tNode = e.target as HTMLElement | null;
    if (!tNode) return;
    if (!el.popover.classList.contains("hidden") && !el.popover.contains(tNode)) {
      hidePopover();
    }
    if (
      !el.commentCard.classList.contains("hidden") &&
      !el.commentCard.contains(tNode) &&
      !tNode.closest(".pdf-comment-pin") &&
      !tNode.closest(".cm-comment-pin")
    ) {
      closeCommentCard();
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
    if (
      !el.transPopover.classList.contains("hidden") &&
      !el.transPopover.contains(tNode) &&
      !el.btnTransMenu.contains(tNode) &&
      !el.btnTransSync.contains(tNode)
    ) {
      el.transPopover.classList.add("hidden");
    }
    if (
      !el.transFloatingCard.classList.contains("hidden") &&
      !el.transFloatingCard.contains(tNode) &&
      !tNode.closest(".pdf-twocol-pin")
    ) {
      el.transFloatingCard.classList.add("hidden");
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
      closeCommentCard();
      el.diagDrawer.classList.add("hidden");
      el.commentsDrawer.classList.add("hidden");
      el.treeViewMenu.classList.add("hidden");
      el.shortcutsPopover.classList.add("hidden");
      el.transPopover.classList.add("hidden");
      el.transFloatingCard.classList.add("hidden");
      return;
    }
    if (isPrimaryMod(e) && !e.altKey) {
      if (e.shiftKey && e.key.toLowerCase() === "t") {
        e.preventDefault();
        void toggleTranslationVisible();
        return;
      }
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
        translationRevision?: number;
        projectMaxMtimeMs?: number | null;
        auxMtimeMs?: number | null;
      }>("app_poll_state", {
        root_file: state.rootFile,
        active_file: state.activeFile,
      });

      state.synctexExists = poll.synctexExists;

      const projectChanged =
        poll.projectMaxMtimeMs !== undefined &&
        poll.projectMaxMtimeMs !== null &&
        state.projectMaxMtimeMs !== null &&
        Math.abs(poll.projectMaxMtimeMs - state.projectMaxMtimeMs) > 10;
      const auxChanged =
        poll.auxMtimeMs !== undefined &&
        poll.auxMtimeMs !== null &&
        state.auxMtimeMs !== null &&
        Math.abs(poll.auxMtimeMs - state.auxMtimeMs) > 10;
      if (poll.projectMaxMtimeMs !== undefined) state.projectMaxMtimeMs = poll.projectMaxMtimeMs;
      if (poll.auxMtimeMs !== undefined) state.auxMtimeMs = poll.auxMtimeMs;

      if (
        !state.dirty &&
        poll.activeFileMtimeMs !== null &&
        state.activeFileMtimeMs !== null &&
        Math.abs(poll.activeFileMtimeMs - state.activeFileMtimeMs) > 10
      ) {
        await openEditorFile(state.activeFile, null, true);
        void loadTranslationsFromServer(false);
      }

      if (
        poll.pdfExists &&
        state.pdfPath &&
        poll.pdfMtimeMs !== null &&
        (state.pdfMtimeMs === null || Math.abs(poll.pdfMtimeMs - state.pdfMtimeMs) > 10)
      ) {
        await loadTranslationsFromServer(false);
        await loadPdfFromServer(state.pdfPath, true);
      } else if (
        (typeof poll.translationRevision === "number" &&
          poll.translationRevision > 0 &&
          poll.translationRevision !== state.translationRevision) ||
        projectChanged ||
        auxChanged
      ) {
        await loadTranslationsFromServer(false);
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

  await clearHostModelContext();
  startPolling();
}

void bootstrap();
