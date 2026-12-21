---
name: latex-studio
description: Open and drive the split-pane LaTeX Studio (left .tex source, right live PDF preview with SyncTeX and Codex-style inline comments), compile multi-file TeX projects, and handle review comments from the preview pane.
---

# LaTeX Studio

Use this skill whenever the user wants to view, edit, compile, preview, or review a LaTeX (`.tex`) manuscript side-by-side with live PDF rendering.

## Core Tools (MCP Server: `latex-studio_studio`)

1. **`open_latex_studio`** — Opens or refreshes the side-pane split view (**Left**: multi-file `.tex` editor with inline comment gutter markers; **Right**: live `pdf.js` PDF viewer with selectable text, SyncTeX bidirectional sync, and Codex-style inline **Comment** pins and highlights sent directly to chat).
   - Call with `{ tex_file: "/abs/path/to/main.tex", compile: true }` when the user asks to preview, compile and view, or after you finish editing a `.tex` file and want the preview updated.
   - Pass `active_file` and `line` to focus the left editor directly on the section you edited.
2. **`latex_compile`** — Headless compilation via `latexmk` (`xelatex`/`pdflatex`/`lualatex`, honoring `% !TEX root`, `\documentclass[...]{subfiles}`, and `% !TEX program`) or Tectonic fallback. Preserves the previous good PDF if compilation fails and returns structured file/line diagnostics.
3. **`latex_doctor`** — Diagnoses local TeX Live / MacTeX, Tectonic, SyncTeX, ChkTeX, and `pdftoppm` readiness.

## Workflow Guidelines

- **After editing `.tex` files**: If the user has LaTeX Studio open (or asked for live preview), compile the root file via `open_latex_studio({ tex_file, active_file, line, compile: true })` (or `latex_compile`) so the right PDF pane refreshes automatically while preserving scroll position.
- **Handling comments from LaTeX Studio**: User messages prefixed with `[LaTeX Studio 评论]` or `[LaTeX Studio Comment]` (or legacy `[LaTeX Studio 引用]`) include the exact file path, line range (resolved via SyncTeX when commented from PDF), selected text, and user review comment. Edit the exact file/lines directly, recompile, and verify there are zero new TeX errors.
- **Visual layout verification**: When modifying figures, tables, equations, or spacing, you may additionally render modified PDF pages with `pdftoppm -png -r 150 -f <p> -l <p> <pdf> <prefix>` and inspect them with `read_file` to verify there are no overlaps or margin overflows.
