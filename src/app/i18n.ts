export type Locale = "zh" | "en";

export const IS_MAC = /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent);
export const MOD_LABEL = IS_MAC ? "⌘" : "Ctrl+";
export const MOD_ALT_LABEL = IS_MAC ? "⌘⌥" : "Ctrl+Alt+";

const LOCALE_STORAGE_KEY = "latex-studio-locale";

export function resolveLocale(raw?: string | null): Locale {
  if (!raw) return "en";
  return raw.trim().toLowerCase().startsWith("zh") ? "zh" : "en";
}

export function detectInitialLocale(hostLocale?: string | null): {
  locale: Locale;
  manual: boolean;
} {
  try {
    const saved = window.localStorage?.getItem(LOCALE_STORAGE_KEY);
    if (saved === "zh" || saved === "en") {
      return { locale: saved, manual: true };
    }
  } catch {
    // Sandboxed iframes may forbid localStorage
  }
  const sysLocale =
    hostLocale ||
    (Array.isArray(navigator.languages) ? navigator.languages[0] : undefined) ||
    navigator.language ||
    "en";
  return { locale: resolveLocale(sysLocale), manual: false };
}

export function saveLocalePreference(locale: Locale): void {
  try {
    window.localStorage?.setItem(LOCALE_STORAGE_KEY, locale);
  } catch {
    // Ignore storage errors in sandboxed frames
  }
}

const zh = {
  "sidebar.expandTitle": "展开工作区侧边栏 ({mod}B / {mod}1)",
  "sidebar.collapseTitle": "收起工作区侧边栏 ({mod}B / {mod}1)",

  "toolbar.openProject": "打开项目",
  "toolbar.openProjectTitle": "打开工作区文件夹或指定 .tex 文件路径",
  "toolbar.engineTitle": "选择编译引擎",
  "toolbar.compile": "编译",
  "toolbar.compiling": "编译中…",
  "toolbar.compileTitle": "保存并编译 ({mod}S)",
  "toolbar.autocompile": "自动编译",
  "toolbar.autocompileTitle": "编辑暂停或保存后自动重新编译",
  "toolbar.diagBadgeTitle": "查看编译诊断详情",
  "toolbar.diagDefault": "编译诊断",
  "toolbar.langToggle": "EN",
  "toolbar.langToggleTitle": "Switch to English",
  "toolbar.shortcutsTitle": "快捷键与操作指南",

  "pathBar.placeholder": "输入项目文件夹路径或 .tex 文件绝对路径...",
  "pathBar.open": "打开",

  "common.close": "关闭",

  "diag.titleDefault": "编译诊断",
  "diag.fixWithAgent": "让 Agent 修复报错",
  "diag.fullLog": "完整日志",
  "diag.noLog": "(无日志)",
  "diag.emptyOk": "编译通过，无错误或警告。",
  "diag.preservedSuffix": " · 已保留上一版 PDF",
  "diag.summary": "编译结果 ({compiler}/{engine}) · {errors} 错误, {warnings} 警告{preserved}",
  "diag.badgeError": "✕ {count} 错误",
  "diag.badgeWarn": "✓ {sec}s · {count} 警告",
  "diag.badgeOk": "✓ {sec}s",
  "diag.fixPrompt": "请修复当前 LaTeX 编译错误并重新编译：\nRoot: {rootFile}\n{details}",
  "diag.sentToAgent": "已将编译报错发送给 Agent 修复",

  "tree.viewSwitchTitle": "切换工作区显示方式 (IDEA 风格)",
  "tree.mode.workspace": "工作区文件",
  "tree.mode.workspaceDesc": "标准目录树（过滤编译临时文件）",
  "tree.mode.compact": "精简目录",
  "tree.mode.compactDesc": "折叠单层中间目录（IDEA Compact）",
  "tree.mode.document": "文档结构",
  "tree.mode.documentDesc": "按主文档 \\subfile / \\input 逻辑树",
  "tree.mode.all": "全部文件",
  "tree.mode.allDesc": "含 .aux / .log / .gitignore 等全部文件",
  "tree.locateTitle": "定位当前打开文件",
  "tree.expandAllTitle": "全部展开",
  "tree.collapseAllTitle": "全部折叠",
  "tree.refreshTitle": "刷新工作区目录",
  "tree.docTreeSuffix": "{name} (文档引用树)",

  "tex.fileSelectTitle": "切换项目 .tex 文件",
  "tex.noFilePlaceholder": "未打开文件",
  "tex.dirtyTitle": "有未保存修改",
  "tex.forwardSyncLabel": "定位 PDF",
  "tex.forwardSyncTitle": "将左侧当前光标行同步定位到右侧 PDF ({modAlt}J / {mod}J)",
  "tex.fontDecTitle": "缩小 TeX 字号 ({mod}- / {mod}滚轮)",
  "tex.fontResetTitle": "重置 TeX 字号 ({mod}0)",
  "tex.fontIncTitle": "放大 TeX 字号 ({mod}+ / {mod}滚轮)",
  "tex.openNativeTitle": "在 Antigravity 编辑器标签页中打开",
  "tex.rootTag": "main",
  "tex.fontToast": "TeX 字号: {size}px",
  "tex.readOnlySaveToast": "该文件为只读预览（仅支持保存 LaTeX 相关文本文件）",
  "tex.openNativeUnsupported": "当前宿主不支持外部标签页打开",

  "pdf.statusDefault": "PDF 实时预览",
  "pdf.loading": "PDF 加载中…",
  "pdf.loadFailed": "PDF 加载失败",
  "pdf.projectLoading": "正在加载 LaTeX 项目…",
  "pdf.statusLoaded": "{name} ({pages} 页 · {kb} KB)",
  "pdf.zoomOutTitle": "缩小 PDF ({mod}- / {mod}滚轮)",
  "pdf.fitLabel": "适应",
  "pdf.zoomFitTitle": "自适应右侧栏宽度 ({mod}0)",
  "pdf.zoomInTitle": "放大 PDF ({mod}+ / {mod}滚轮)",
  "pdf.fitToast": "PDF: 自适应宽度",
  "pdf.empty": "打开或编译 .tex 文件后，此处将实时渲染 PDF。",

  "quotes.count": "已挂载到 Antigravity 对话框：{count} 处",
  "quotes.sendAll": "一键全部发送到对话",
  "quotes.clear": "清空",
  "quotes.clearToast": "已清空挂载引用",
  "quotes.sendAllToast": "已发送全部引用/评论到 Antigravity 对话",
  "quotes.sendAllPrompt": "请根据以下 {count} 处 LaTeX 引用/评论进行检查与修改：\n\n{body}",
  "quotes.itemHeader": "### 第 {index} 处",
  "quotes.removeTitle": "移除此引用",
  "quotes.tagComment": "评论",
  "quotes.tagQuote": "引用",
  "quotes.chipPrefixComment": "评论",
  "quotes.originPdf": "PDF 渲染视图 (第 {page} 页)",
  "quotes.originTex": "LaTeX 源码视图",
  "quotes.unmappedLine": "未映射行号",
  "quotes.modelHeader": "[LaTeX Studio {kind}]",
  "quotes.modelOrigin": "来源: {origin}",
  "quotes.modelFile": "文件: {file} ({lineRange})",
  "quotes.modelSelection": "选中内容:",
  "quotes.modelUserComment": "用户评论: {comment}",

  "comments.btnTitle": "查看行内评论列表",
  "comments.drawerTitle": "评论 ({draft} 待发 · {sent} 已发)",
  "comments.empty": "暂无行内评论。在左侧源码或右侧 PDF 中选中文本即可添加评论。",
  "comments.sendAllDrafts": "发送全部待发 ({count})",
  "comments.clearSent": "清除已发",
  "comments.clearAll": "全部清空",
  "comments.statusDraft": "待发送",
  "comments.statusSent": "已发送",
  "comments.draftCount": "待发送评论：{count} 条",
  "comments.clearDrafts": "清空草稿",
  "comments.clearDraftsToast": "已清空待发送草稿",
  "comments.clearSentToast": "已清除已发送评论标记",
  "comments.clearAllToast": "已清空全部评论",
  "comments.sendAllPrompt": "请根据以下 {count} 处 LaTeX 评论进行检查与修改：\n\n{body}",
  "comments.sendAllToast": "已发送 {count} 条评论到对话",

  "popover.quote": "引用",
  "popover.quoteTitle": "作为引用标签挂载到 Antigravity 输入框",
  "popover.comment": "评论",
  "popover.commentTitle": "添加行内评论",
  "popover.jumpTitle": "同步定位到另一侧",
  "popover.jumpToPdf": "→ PDF",
  "popover.jumpToTex": "← 源码",
  "popover.textareaPlaceholder": "写下评论或修改意见… ({mod}Enter 直接发送)",
  "popover.attachComment": "加入待发",
  "popover.sendComment": "发送",
  "popover.saveDraft": "加入待发",
  "popover.sendNow": "发送",
  "popover.defaultComment": "请检查并优化这一处。",
  "popover.defaultAttachComment": "请检查此处",
  "popover.pdfPosFallback": "[PDF 第 {page} 页位置 ({x}, {y})]",
  "popover.attachedCommentToast": "已添加待发评论",
  "popover.attachedQuoteToast": "已添加待发评论",
  "popover.savedDraftToast": "已添加待发评论",
  "popover.sentToast": "已发送评论并标记位置",
  "popover.sentPinnedToast": "已发送评论并标记位置",

  "commentCard.edit": "编辑",
  "commentCard.save": "保存",
  "commentCard.cancel": "取消",
  "commentCard.send": "发送",
  "commentCard.resend": "再次发送",
  "commentCard.resolve": "✓ 解决",
  "commentCard.delete": "删除",
  "commentCard.resolvedToast": "已解决并移除标记",
  "commentCard.deletedToast": "已删除评论",
  "commentCard.updatedToast": "评论已更新",
  "commentCard.pinTooltipDraft": "[待发送] {comment}",
  "commentCard.pinTooltipSent": "[已发送] {comment}",

  "shortcuts.header": "快捷键与操作指南",
  "shortcuts.compile": "保存并编译",
  "shortcuts.forwardSync": "源码跳 PDF 对应位置",
  "shortcuts.reverseSync": "PDF 跳源码对应行",
  "shortcuts.zoom": "分别缩放 TeX / PDF",
  "shortcuts.sidebar": "展开/收起工作区侧边栏",
  "shortcuts.quote": "划词添加行内评论",
  "shortcuts.clickKey": "左键",
  "shortcuts.dblClickKey": "双击",
  "shortcuts.wheelKey": "滚轮",
  "shortcuts.selectText": "选中文本",

  "toast.loadAllTreeFailed": "加载全部文件失败: {err}",
  "toast.previewPdf": "已预览 {name}",
  "toast.binaryAsset": "{name} 为二进制/图片资源，请点击 PDF 预览或外部查看",
  "toast.openFolderHint": "已打开文件夹，请在左侧目录树中选择或新建 .tex 文件",
  "toast.opened": "已打开 {name}",
  "toast.openFailed": "打开失败: {err}",
  "toast.compileSuccess": "编译成功 ({sec}s)",
  "toast.compileFailedPreserved": "编译失败（已保留上一版 PDF 预览）",
  "toast.compileFailedDiag": "编译失败，请查看诊断信息",
  "toast.compileError": "编译出错: {err}",
  "toast.pdfLoadFailed": "PDF 加载失败: {err}",
  "toast.forwardSyncMiss": "未找到对应 PDF 位置（请先编译生成 SyncTeX）",
  "toast.synctexFailed": "SyncTeX 定位失败: {err}",
  "toast.reverseSyncMiss": "未检测到 SyncTeX 映射（请先重新编译）",
  "toast.jumpedTo": "已跳转到 {loc}",
  "toast.updateContextFailed": "挂载上下文失败: {err}",
  "toast.sendFailed": "发送失败: {err}",
} as const;

export type I18nKey = keyof typeof zh;

const en: Record<I18nKey, string> = {
  "sidebar.expandTitle": "Expand workspace sidebar ({mod}B / {mod}1)",
  "sidebar.collapseTitle": "Collapse workspace sidebar ({mod}B / {mod}1)",

  "toolbar.openProject": "Open Project",
  "toolbar.openProjectTitle": "Open workspace folder or .tex file path",
  "toolbar.engineTitle": "Select TeX engine",
  "toolbar.compile": "Compile",
  "toolbar.compiling": "Compiling…",
  "toolbar.compileTitle": "Save & Compile ({mod}S)",
  "toolbar.autocompile": "Auto",
  "toolbar.autocompileTitle": "Auto-compile after editing pauses or on save",
  "toolbar.diagBadgeTitle": "View build diagnostics",
  "toolbar.diagDefault": "Diagnostics",
  "toolbar.langToggle": "中文",
  "toolbar.langToggleTitle": "切换到中文",
  "toolbar.shortcutsTitle": "Shortcuts & Tips",

  "pathBar.placeholder": "Enter project folder path or .tex file path...",
  "pathBar.open": "Open",

  "common.close": "Close",

  "diag.titleDefault": "Diagnostics",
  "diag.fixWithAgent": "Fix with Agent",
  "diag.fullLog": "Build Log",
  "diag.noLog": "(No log output)",
  "diag.emptyOk": "Build succeeded with no errors or warnings.",
  "diag.preservedSuffix": " · Previous PDF preserved",
  "diag.summary": "Build ({compiler}/{engine}) · {errors} errors, {warnings} warnings{preserved}",
  "diag.badgeError": "✕ {count} errors",
  "diag.badgeWarn": "✓ {sec}s · {count} warn",
  "diag.badgeOk": "✓ {sec}s",
  "diag.fixPrompt": "Please fix these LaTeX build errors and recompile:\nRoot: {rootFile}\n{details}",
  "diag.sentToAgent": "Sent build errors to Agent",

  "tree.viewSwitchTitle": "Switch tree view mode (IDEA style)",
  "tree.mode.workspace": "Workspace",
  "tree.mode.workspaceDesc": "Standard folder tree (build artifacts hidden)",
  "tree.mode.compact": "Compact Folders",
  "tree.mode.compactDesc": "Flatten single-child middle folders (IDEA Compact)",
  "tree.mode.document": "Document Tree",
  "tree.mode.documentDesc": "Logical \\subfile / \\input hierarchy from root",
  "tree.mode.all": "All Files",
  "tree.mode.allDesc": "Include .aux, .log, dotfiles, and build files",
  "tree.locateTitle": "Locate active file",
  "tree.expandAllTitle": "Expand all",
  "tree.collapseAllTitle": "Collapse all",
  "tree.refreshTitle": "Refresh workspace tree",
  "tree.docTreeSuffix": "{name} (Document Tree)",

  "tex.fileSelectTitle": "Switch project .tex file",
  "tex.noFilePlaceholder": "No file open",
  "tex.dirtyTitle": "Unsaved changes",
  "tex.forwardSyncLabel": "Sync PDF",
  "tex.forwardSyncTitle": "Sync cursor line to PDF ({modAlt}J / {mod}J)",
  "tex.fontDecTitle": "Decrease TeX font size ({mod}- / {mod}Wheel)",
  "tex.fontResetTitle": "Reset TeX font size ({mod}0)",
  "tex.fontIncTitle": "Increase TeX font size ({mod}+ / {mod}Wheel)",
  "tex.openNativeTitle": "Open in Antigravity editor tab",
  "tex.rootTag": "main",
  "tex.fontToast": "TeX Font: {size}px",
  "tex.readOnlySaveToast": "Read-only preview (only LaTeX text files can be saved)",
  "tex.openNativeUnsupported": "Host does not support opening native editor tabs",

  "pdf.statusDefault": "PDF Preview",
  "pdf.loading": "Loading PDF…",
  "pdf.loadFailed": "Failed to load PDF",
  "pdf.projectLoading": "Loading LaTeX project…",
  "pdf.statusLoaded": "{name} ({pages}p · {kb} KB)",
  "pdf.zoomOutTitle": "Zoom out PDF ({mod}- / {mod}Wheel)",
  "pdf.fitLabel": "Fit",
  "pdf.zoomFitTitle": "Fit PDF to pane width ({mod}0)",
  "pdf.zoomInTitle": "Zoom in PDF ({mod}+ / {mod}Wheel)",
  "pdf.fitToast": "PDF: Fit width",
  "pdf.empty": "Open or compile a .tex file to render the live PDF preview.",

  "quotes.count": "Attached to Antigravity chat: {count}",
  "quotes.sendAll": "Send All to Chat",
  "quotes.clear": "Clear",
  "quotes.clearToast": "Cleared attached quotes",
  "quotes.sendAllToast": "Sent all quotes/comments to Antigravity chat",
  "quotes.sendAllPrompt": "Please review and update these {count} LaTeX quotes/comments:\n\n{body}",
  "quotes.itemHeader": "### Item {index}",
  "quotes.removeTitle": "Remove quote",
  "quotes.tagComment": "Comment",
  "quotes.tagQuote": "Quote",
  "quotes.chipPrefixComment": "Comment",
  "quotes.originPdf": "PDF Preview (Page {page})",
  "quotes.originTex": "LaTeX Source",
  "quotes.unmappedLine": "unmapped line",
  "quotes.modelHeader": "[LaTeX Studio {kind}]",
  "quotes.modelOrigin": "Source: {origin}",
  "quotes.modelFile": "File: {file} ({lineRange})",
  "quotes.modelSelection": "Selection:",
  "quotes.modelUserComment": "Comment: {comment}",

  "comments.btnTitle": "View inline comments",
  "comments.drawerTitle": "Comments ({draft} draft · {sent} sent)",
  "comments.empty": "No inline comments yet. Select text in TeX source or PDF to add a comment.",
  "comments.sendAllDrafts": "Send All Drafts ({count})",
  "comments.clearSent": "Clear Sent",
  "comments.clearAll": "Clear All",
  "comments.statusDraft": "Draft",
  "comments.statusSent": "Sent",
  "comments.draftCount": "{count} draft comment(s) ready to send",
  "comments.clearDrafts": "Discard Drafts",
  "comments.clearDraftsToast": "Discarded draft comments",
  "comments.clearSentToast": "Cleared sent comment pins",
  "comments.clearAllToast": "Cleared all comments",
  "comments.sendAllPrompt": "Please review and address these {count} LaTeX comments:\n\n{body}",
  "comments.sendAllToast": "Sent {count} comments to chat",

  "popover.quote": "Quote",
  "popover.quoteTitle": "Attach selection to Antigravity input box",
  "popover.comment": "Comment",
  "popover.commentTitle": "Add inline comment",
  "popover.jumpTitle": "Sync position to other pane",
  "popover.jumpToPdf": "→ PDF",
  "popover.jumpToTex": "← Source",
  "popover.textareaPlaceholder": "Write a comment or revision note… ({mod}Enter to send)",
  "popover.attachComment": "Save Draft",
  "popover.sendComment": "Send",
  "popover.saveDraft": "Save Draft",
  "popover.sendNow": "Send",
  "popover.defaultComment": "Please review and improve this part.",
  "popover.defaultAttachComment": "Please review this part",
  "popover.pdfPosFallback": "[PDF Page {page} at ({x}, {y})]",
  "popover.attachedCommentToast": "Draft comment pinned",
  "popover.attachedQuoteToast": "Draft comment pinned",
  "popover.savedDraftToast": "Draft comment pinned",
  "popover.sentToast": "Comment sent and pinned",
  "popover.sentPinnedToast": "Comment sent and pinned",

  "commentCard.edit": "Edit",
  "commentCard.save": "Save",
  "commentCard.cancel": "Cancel",
  "commentCard.send": "Send",
  "commentCard.resend": "Resend",
  "commentCard.resolve": "✓ Resolve",
  "commentCard.delete": "Delete",
  "commentCard.resolvedToast": "Comment resolved",
  "commentCard.deletedToast": "Comment deleted",
  "commentCard.updatedToast": "Comment updated",
  "commentCard.pinTooltipDraft": "[Draft] {comment}",
  "commentCard.pinTooltipSent": "[Sent] {comment}",

  "shortcuts.header": "Shortcuts & Interactions",
  "shortcuts.compile": "Save & Compile",
  "shortcuts.forwardSync": "Source → PDF SyncTeX",
  "shortcuts.reverseSync": "PDF → Source SyncTeX",
  "shortcuts.zoom": "Zoom Active Pane (TeX / PDF)",
  "shortcuts.sidebar": "Toggle Workspace Sidebar",
  "shortcuts.quote": "Select Text to Comment",
  "shortcuts.clickKey": "Click",
  "shortcuts.dblClickKey": "DblClick",
  "shortcuts.wheelKey": "Wheel",
  "shortcuts.selectText": "Select text",

  "toast.loadAllTreeFailed": "Failed to load all files: {err}",
  "toast.previewPdf": "Previewing {name}",
  "toast.binaryAsset": "{name} is a binary/image asset; preview PDF or open externally",
  "toast.openFolderHint": "Folder opened; select or create a .tex file in the tree",
  "toast.opened": "Opened {name}",
  "toast.openFailed": "Failed to open: {err}",
  "toast.compileSuccess": "Compiled ({sec}s)",
  "toast.compileFailedPreserved": "Build failed (previous PDF preserved)",
  "toast.compileFailedDiag": "Build failed; check Diagnostics",
  "toast.compileError": "Compile error: {err}",
  "toast.pdfLoadFailed": "Failed to load PDF: {err}",
  "toast.forwardSyncMiss": "No PDF position found (compile first for SyncTeX)",
  "toast.synctexFailed": "SyncTeX failed: {err}",
  "toast.reverseSyncMiss": "No SyncTeX mapping found (compile first)",
  "toast.jumpedTo": "Jumped to {loc}",
  "toast.updateContextFailed": "Failed to attach context: {err}",
  "toast.sendFailed": "Failed to send: {err}",
};

export const STRINGS: Record<Locale, Record<I18nKey, string>> = { zh, en };

export function createTranslator(getLocale: () => Locale) {
  return (key: I18nKey, params?: Record<string, string | number>): string => {
    const dict = STRINGS[getLocale()];
    let out = dict[key] ?? en[key] ?? key;
    out = out.replace(/\{modAlt\}/g, MOD_ALT_LABEL).replace(/\{mod\}/g, MOD_LABEL);
    if (params) {
      for (const [k, v] of Object.entries(params)) {
        out = out.replace(new RegExp(`\\{${k}\\}`, "g"), String(v));
      }
    }
    return out;
  };
}
