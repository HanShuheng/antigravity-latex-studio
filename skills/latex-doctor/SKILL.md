---
name: latex-doctor
description: Check local TeX Live / MacTeX, XeLaTeX, pdfLaTeX, LuaLaTeX, Tectonic, SyncTeX, ChkTeX, and pdftoppm readiness and run a compile smoke test.
---

# LaTeX Doctor

Use this skill when the user asks whether LaTeX compilation or SyncTeX is properly installed and working on this machine, or when troubleshooting build failures caused by missing TeX tools.

Call the `latex_doctor` tool on MCP server `latex-studio_studio` with `{ "smoke_test": true }` and summarize:
- Overall readiness status (`ready`, `partial`, or `missing`)
- Detected TeX bin directory and `TEXMFROOT`
- Available engines (`xelatex`, `pdflatex`, `lualatex`, `latexmk`, `tectonic`) and helpers (`biber`, `bibtex`, `synctex`, `chktex`, `pdftoppm`)
- Smoke-test compilation result
