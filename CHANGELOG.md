# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- Support `Cmd/Ctrl + Left-Click` bidirectional SyncTeX jump in both `.tex` and PDF panes (plus `Cmd/Ctrl + Option/Alt + J` forward sync and `Cmd/Ctrl + Shift + Left-Click` Skim-style PDF reverse sync), with pointer-cursor feedback while holding `Cmd`/`Ctrl`.
- Support opening an entire workspace folder in `open_latex_studio` / `app_open_project` and browsing `.tex`, `.bib`, style, figure, and `.pdf` files in a collapsible left-hand Workspace File Tree (`工作区`) that filters out LaTeX build artifacts.
- Add independent 3-pane draggable splitters (`Tree | TeX | PDF`), `Cmd/Ctrl + B` / `Cmd/Ctrl + 1` sidebar collapse with a clickable left-edge expand rail and two-state open/collapsed toolbar icon, `Cmd/Ctrl + Mouse Wheel` and `Cmd/Ctrl + = / - / 0` independent zoom for `.tex` font size and PDF preview, plus 4 IntelliJ IDEA-inspired tree view modes (`Workspace Files`, `Compact Middle Folders`, `Document Structure`, `All Files`) and Locate/Expand All/Collapse All actions.
- Streamline and deduplicate the top toolbar and pane headers into 3 clear zones (workspace toggle + project chip on the left; unified engine + compile pill, auto-compile toggle, and diagnostics status in the center; language switch and `?` shortcuts popover on the right), moving `.tex` file selection & Sync PDF into the TeX header and page indicator & PDF zoom into the PDF header.
- Add full Chinese/English UI internationalization (`src/app/i18n.ts`) that automatically follows the host/device locale (`zh` / `en`) and supports manual switching in the top bar.
- Unify quoting/commenting into a Codex-style inline Comment workflow: remove standalone `Quote` mounting, display persistent text highlights and clickable message-bubble pins on both PDF pages (normalized `[0..1]` rects) and `.tex` editor lines (CodeMirror gutter markers), add an inline Comment detail card popover (edit/send/resend/jump/resolve) and top-bar Comments drawer, and replace `updateModelContext` queuing with direct `app.sendMessage()` dispatch so draft counts sync immediately after sending (clearing any stale host context pills).
- Add zero-config, token-saving **Inline Interlinear PDF Translation** (`src/server/translation.ts`, pure-Node `.synctex.gz` layout parser in `src/server/synctex.ts`): slice single-column PDF pages cleanly between paragraphs to insert user-defined native-language translations inline (with two-column edge-pin + page-footer fallback), add show/hide toggle (`⌘⇧T`), expanded/collapsed strip modes, custom target language persistence, per-paragraph comment/retranslate/source actions, one-click batched full-paper translation with live progress (`译 X/N`) and resumable batch saving, content-fingerprint diff matching (handling deletes, inserts, reorders, minor edits, heavy rewrites, splits, and merges without neighbor mis-alignment) with bounded LRU cache GC, and content-hash cached MCP tools (`latex_get_translation_tasks`, `latex_save_translations`, `app_get_translations`, `app_set_translation_prefs`).

### Performance & Fixes

- Eliminate progressive PDF zoom lag on multi-page manuscripts by isolating page shells with CSS `contain: strict`, driving live wheel zoom via GPU transforms + `requestAnimationFrame` coalescing without updating `--scale-factor` during drag/wheel, bounding active rendered pages (LRU eviction of offscreen canvases, `page.cleanup()`, and a 4.5M-pixel HiDPI canvas budget), serializing a priority visible-first render queue with immediate `RenderTask.cancel()` interruption, and updating `TextLayer` in place via `TextLayer.update()`.
- Optimize LaTeX CodeMirror tokenization with single-character dispatch and batch plain/math text consumption, delegate workspace tree clicks with `DocumentFragment` rendering, parallelize chunked PDF transfers, and avoid layout-thrashing forced reflows across splitter drag and scroll handlers.
- Cache TeX toolchain path discovery (60s TTL), read `.tex` headers instead of full files during root/engine discovery, eliminate redundant `existsSync`/`statSync` calls and double `state.json` reads, and add `mtimeMs`-validated caching for the single-file UI resource on the MCP server.
- Smooth 60fps real-time PDF wheel zoom with cursor-anchored visual scaling, damped wheel sensitivity, and flicker-free offscreen HiDPI canvas swap.
- Strictly enforce a single primary modifier per OS (`Cmd` only on macOS, `Ctrl` only on Windows/Linux) for wheel zoom, SyncTeX click jumps, and keyboard shortcuts.

## [1.0.0] - 2026-12-20

### Added

- Split-pane **LaTeX Studio** MCP App (`aux_pane` entrypoint) for Antigravity:
  - Left pane: CodeMirror 6 `.tex`/`.bib` editor with LaTeX syntax highlighting, line numbers, search, auto-compile, and multi-file `\subfile` / `\input` / `\include` project discovery.
  - Right pane: Offline single-file `pdf.js` live PDF renderer with selectable text layer, Retina scaling, fit-width/manual zoom, scroll-position preservation across recompiles, and automatic preservation of the previous valid PDF when a build fails.
- Direct **Quote (`引用`) & Comment (`评论`)** integration into Antigravity chat from either `.tex` source selection or rendered PDF text selection/double-click:
  - Attach labeled context pills via `app.updateModelContext()` or dispatch review comments immediately via `app.sendMessage()`.
  - Persistent per-project pending quote/comment queue.
- Bidirectional **SyncTeX** navigation (`app_synctex_forward` and `app_synctex_reverse`) between editor lines and PDF coordinates.
- Headless MCP tools (`open_latex_studio`, `latex_compile`, `latex_doctor`) and bundled Antigravity skills (`latex-studio`, `latex-doctor`).
- Structured TeX log error/warning parsing and optional `chktex` lint integration.
