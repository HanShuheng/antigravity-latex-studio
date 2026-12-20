# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- Support `Cmd/Ctrl + Left-Click` bidirectional SyncTeX jump in both `.tex` and PDF panes (plus `Cmd/Ctrl + Option/Alt + J` forward sync and `Cmd/Ctrl + Shift + Left-Click` Skim-style PDF reverse sync), with pointer-cursor feedback while holding `Cmd`/`Ctrl`.
- Support opening an entire workspace folder in `open_latex_studio` / `app_open_project` and browsing `.tex`, `.bib`, style, figure, and `.pdf` files in a collapsible left-hand Workspace File Tree (`工作区`) that filters out LaTeX build artifacts.
- Add independent 3-pane draggable splitters (`Tree | TeX | PDF`), `Cmd/Ctrl + B` / `Cmd/Ctrl + 1` sidebar collapse with a clickable left-edge expand rail and two-state open/collapsed toolbar icon, `Cmd/Ctrl + Mouse Wheel` and `Cmd/Ctrl + = / - / 0` independent zoom for `.tex` font size and PDF preview, plus 4 IntelliJ IDEA-inspired tree view modes (`Workspace Files`, `Compact Middle Folders`, `Document Structure`, `All Files`) and Locate/Expand All/Collapse All actions.

### Fixed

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
