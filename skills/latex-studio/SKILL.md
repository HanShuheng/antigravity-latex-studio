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
4. **`latex_get_translation_tasks`** — Fetches **only** untranslated or modified (`stale`) LaTeX paragraphs for inline interlinear PDF translation (cached unchanged paragraphs are never returned to save tokens; supports `scope: "stale_only" | "page" | "file" | "all"` and `block_hash`).
5. **`latex_save_translations`** — Writes content-hash-keyed native-language translations into the local project cache (never modifying `.tex` files) so the PDF preview updates live.

## Workflow Guidelines

- **After editing `.tex` files**: If the user has LaTeX Studio open (or asked for live preview), compile the root file via `open_latex_studio({ tex_file, active_file, line, compile: true })` (or `latex_compile`) so the right PDF pane refreshes automatically while preserving scroll position.
- **Handling comments from LaTeX Studio**: User messages prefixed with `[LaTeX Studio 评论]` or `[LaTeX Studio Comment]` (or legacy `[LaTeX Studio 引用]`) include the exact file path, line range (resolved via SyncTeX when commented from PDF), selected text, and user review comment. Edit the exact file/lines directly, recompile, and verify there are zero new TeX errors.
- **Token-saving inline PDF translation sync**: When `open_latex_studio` or `latex_compile` reports modified (`stale`) translated paragraphs, call `latex_get_translation_tasks({ tex_file, scope: "stale_only" })`, translate **only** those returned paragraphs while preserving `$...$` math, `\ref{...}`, `\eqref{...}`, and `\cite{...}` verbatim (live numbers are resolved dynamically from `.aux` so renumbering never stales translations), and write them back via `latex_save_translations`. Deleted, inserted, minor-edited, and heavily rewritten paragraphs are automatically distinguished via content-token fingerprints (never re-translate unchanged cached paragraphs). When the user requests full-paper translation (`scope: "all"`), loop calling `latex_get_translation_tasks` with `limit: 25` and saving each batch immediately via `latex_save_translations` until `remainingPending === 0` so the PDF updates live and progress is resumable.
- **Visual layout verification**: When modifying figures, tables, equations, or spacing, you may additionally render modified PDF pages with `pdftoppm -png -r 150 -f <p> -l <p> <pdf> <prefix>` and inspect them with `read_file` to verify there are no overlaps or margin overflows.
