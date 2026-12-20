<div align="center">
  <img src="./assets/logo.svg" alt="Antigravity LaTeX Studio Logo" width="88" height="88" />
  <h1>Antigravity LaTeX Studio</h1>
  <p>
    Split-pane LaTeX workbench for <strong>Google Antigravity</strong>: multi-file <code>.tex</code> editor on the left, live PDF preview on the right, bidirectional SyncTeX, and instant text-selection Quote &amp; Comment into Antigravity chat.
  </p>
  <p>
    <strong>English</strong> | <a href="./README.zh-CN.md">简体中文</a>
  </p>
  <p>
    <a href="https://github.com/HanShuheng/antigravity-latex-studio/actions/workflows/ci.yml">
      <img src="https://github.com/HanShuheng/antigravity-latex-studio/actions/workflows/ci.yml/badge.svg" alt="CI" />
    </a>
    <a href="./LICENSE">
      <img src="https://img.shields.io/badge/License-MIT-blue.svg" alt="License: MIT" />
    </a>
    <img src="https://img.shields.io/badge/Node.js-%3E%3D20-339933.svg" alt="Node.js >= 20" />
    <img src="https://img.shields.io/badge/MCP-App%20(SEP--1865)-6366f1.svg" alt="MCP App (SEP-1865)" />
  </p>
</div>

---

## Features

- **Collapsible Workspace File Tree (IDEA-Style View Modes)**: Open an entire LaTeX project folder (via `open_latex_studio`, the `📂` bar, or workspace auto-discovery) and toggle the sidebar anytime with `Cmd/Ctrl+B`, `Cmd/Ctrl+1`, or the left-edge rail. Switch between 4 IntelliJ IDEA-inspired views (**Workspace Files**, **Compact Middle Folders**, **Document Logical Tree**, and **All Files** including `.aux`/`.log`/`.gitignore`) plus one-click Locate Active File, Expand All, and Collapse All.
- **Left Pane — Multi-file `.tex` Source Editor**: Powered by CodeMirror 6 with LaTeX syntax highlighting, line numbers, search, bracket matching, and auto-compile on edit pause or save (`Cmd/Ctrl+S`). Automatically discovers `\subfile`, `\input`, `\include`, and bibliography files from your root `.tex` document.
- **Right Pane — Live Offline `pdf.js` Preview**: Self-contained single-file MCP App UI (`dist/index.html`, no external network requests) with selectable text layer, HiDPI/Retina canvas rendering, fit-width or manual zoom, and scroll-position preservation across recompiles. If a build fails, the previous valid PDF stays visible while errors appear in the diagnostics drawer.
- **Quote & Comment Directly into Antigravity Chat**:
  - Select any text in the `.tex` editor or rendered PDF (or double-click a figure/equation on the PDF).
  - **引用 (Quote)** attaches a labeled context pill to Antigravity's chat input via `updateModelContext()`, carrying the exact file path, line range (resolved via SyncTeX when quoting from PDF), page number, and quoted snippet.
  - **评论 (Comment)** lets you queue multiple review notes or send an instruction immediately into the active Antigravity conversation via `sendMessage()`.
- **Bidirectional SyncTeX**:
  - **Forward sync**: `Cmd/Ctrl + Left-Click` in the `.tex` editor, press `Cmd+Option+J` (`Ctrl+Alt+J`) / `Cmd/Ctrl+J`, or click `⇄ 定位PDF` to highlight the line in the rendered PDF.
  - **Reverse sync**: `Cmd/Ctrl + Left-Click` (or `Cmd/Ctrl + Shift + Left-Click`, or double-click) anywhere on the PDF to jump the left editor to the exact `.tex` file and line.
- **Smart Engine Detection & Diagnostics**: Honors `% !TEX root = ...`, `\documentclass[...]{subfiles}`, and `% !TEX program = ...`, automatically choosing `xelatex` when `fontspec`/`xeCJK`/`ctex`/`polyglossia` are present, running `latexmk -norc -synctex=1` with Tectonic fallback, and parsing file/line errors plus optional `chktex` warnings.
- **Live Sync with Agent Edits**: Polls file and PDF timestamps while open so edits or compilations performed by Antigravity automatically refresh both panes.

---

## Prerequisites

1. **Google Antigravity** (with MCP Apps / plugin support).
2. **Node.js `>= 20`** (`node` and `npm`).
3. **Local TeX distribution** (any of the following):
   - **macOS**: MacTeX / TeX Live (`/Library/TeX/texbin` with `latexmk`, `xelatex`/`pdflatex`, `synctex`).
   - **Linux / Windows**: TeX Live (`latexmk`, `pdflatex`/`xelatex`, `synctex`) or **Tectonic** on `PATH`.

---

## Quick Start

### Option A: One-Command Install Script (Recommended)

```bash
git clone https://github.com/HanShuheng/antigravity-latex-studio.git
cd antigravity-latex-studio
./scripts/install.sh
```

The script installs dependencies, builds the self-contained server and single-file UI, and copies only the runtime plugin files into `~/.gemini/config/plugins/latex-studio` (or `$ANTIGRAVITY_PLUGIN_DIR` if set).

### Option B: Direct Clone into Antigravity Plugins Directory

```bash
git clone https://github.com/HanShuheng/antigravity-latex-studio.git ~/.gemini/config/plugins/latex-studio
cd ~/.gemini/config/plugins/latex-studio
npm install && npm run build
```

### Open in Antigravity

- **From Chat**: Ask Antigravity, e.g. `"Open LaTeX Studio for main.tex"` or `"Compile my paper and show the preview"`.
- **From Side Pane**: Click the **`+`** menu in the auxiliary side pane and choose **`LaTeX Studio`**.
- **Verify Setup**: Ask Antigravity to run `latex_doctor` to check local TeX Live, XeLaTeX, SyncTeX, ChkTeX, and `pdftoppm`.

> [!NOTE]
> If the plugin card or side-pane `+` menu does not immediately reflect a freshly installed plugin directory, refresh the Antigravity UI or restart the desktop app once.

---

## Usage & Shortcuts

| Action | How to Trigger |
| --- | --- |
| Save & recompile | `Cmd/Ctrl + S` or click **编译** |
| Forward SyncTeX (`.tex` → PDF) | `Cmd/Ctrl + Left-Click` in `.tex`, `Cmd+Option+J` / `Cmd/Ctrl + J`, or click **⇄ 定位PDF** |
| Reverse SyncTeX (PDF → `.tex`) | `Cmd/Ctrl + Left-Click`, `Cmd/Ctrl + Shift + Left-Click`, or **Double-click** on a PDF page |
| Quote to Antigravity input | Select text in `.tex` or PDF → click **引用** |
| Comment & send to chat | Select text in `.tex` or PDF → click **评论** → `Cmd/Ctrl + Enter` |
| Search inside `.tex` editor | `Cmd/Ctrl + F` |
| Close popover / diagnostics drawer / menu | `Esc` |
| Toggle Workspace sidebar | `Cmd/Ctrl + B`, `Cmd/Ctrl + 1`, toolbar **工作区**, or left-edge expand rail |
| Zoom `.tex` font size or PDF | `Cmd/Ctrl + Mouse Wheel` over the target pane, or `Cmd/Ctrl + = / - / 0` |
| Resize 3-pane splitters | Drag either vertical divider (`Tree \| TeX \| PDF`); double-click divider to reset |

---

## Architecture

```mermaid
flowchart LR
    Host["Antigravity Host<br/>(Chat & Side Pane)"] <-->|"stdio JSON-RPC (MCP)"| Server["dist/server.mjs<br/>(MCP Server + TeX/SyncTeX)"]
    Host <-->|"postMessage (SEP-1865)<br/>updateModelContext / sendMessage"| UI["dist/index.html<br/>(CodeMirror 6 + pdf.js)"]
    UI <-->|"app-only tools/call"| Server
    Server -->|"latexmk -norc / tectonic"| TeX["Local TeX Toolchain"]
    Server <-->|"synctex view / edit"| SyncTeX["SyncTeX CLI"]
```

- **Strict Isolation**: `dist/index.html` runs inside Antigravity's sandboxed iframe under the default MCP App CSP (`default-src 'none'`), with all scripts and `pdf.js` workers bundled inline.
- **Chunked PDF Transfer**: Binary PDFs are streamed via the app-only `app_get_pdf` tool in base64 chunks so large manuscripts bypass the 1 MiB trajectory result limit.

---

## MCP Tools & Bundled Skills

### MCP Server (`latex-studio_studio`)

| Tool | Visibility | Purpose |
| --- | --- | --- |
| `open_latex_studio` | Model + `aux_pane` | Open/refresh split-pane UI (`tex_file` file or folder, `workspace_dir`, `active_file`, `line`, `compile`, `engine` — all optional) |
| `latex_compile` | Model | Compile root or subfile `.tex` project and return structured diagnostics + optional `chktex` lint |
| `latex_doctor` | Model | Check TeX Live / MacTeX / Tectonic / SyncTeX / ChkTeX / `pdftoppm` and run an optional smoke test |
| `app_*` (`10` tools) | `["app"]` only | File read/write, compile, chunked PDF fetch, SyncTeX forward/reverse, polling, project switch, directory tree, quote persistence |

### Bundled Skills

- `latex-studio` ([skills/latex-studio/SKILL.md](./skills/latex-studio/SKILL.md)): Drives `open_latex_studio`, handles `[LaTeX Studio 引用]` / `[LaTeX Studio 评论]` context from users, and verifies compiled pages.
- `latex-doctor` ([skills/latex-doctor/SKILL.md](./skills/latex-doctor/SKILL.md)): Runs environment diagnostics and reports missing tools.

---

## Development & Testing

```bash
npm install
npm run typecheck
npm run build
npm run test:smoke
```

For fast UI iteration without restarting the MCP server process, set `LATEX_STUDIO_APP_HTML` in `mcp_config.json` to your local `dist/index.html` path and run `npm run build:app`; reopening the side-pane view picks up your edits immediately.

---

## Troubleshooting

- **`No usable TeX compiler found`**: Run `latex_doctor` and ensure `/Library/TeX/texbin` (MacTeX), TeX Live, or `tectonic` is installed and accessible.
- **Wrong compiler used (e.g. `pdflatex` instead of `xelatex`)**: Add `% !TEX program = xelatex` to the top of your root `.tex` file, or pick `XeLaTeX` in the top toolbar.
- **SyncTeX double-click says unavailable**: Recompile at least once inside LaTeX Studio so a fresh `.synctex.gz` is generated alongside the PDF.
- **Quote/Comment button hidden**: `updateModelContext` and `sendMessage` are available in conversation side-pane views; standalone global views without an owning conversation omit those capabilities.

---

## Contributing & Security

- Contributions are welcome! See [CONTRIBUTING.md](./CONTRIBUTING.md) and [CODE_OF_CONDUCT.md](./CODE_OF_CONDUCT.md).
- For security model details or vulnerability reporting, see [SECURITY.md](./SECURITY.md).
- Changelog: [CHANGELOG.md](./CHANGELOG.md).

## License

[MIT](./LICENSE) © 2026 Shuheng Han
