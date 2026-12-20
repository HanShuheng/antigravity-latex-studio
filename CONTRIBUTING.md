# Contributing to Antigravity LaTeX Studio

Thank you for your interest in improving **Antigravity LaTeX Studio**!

## Development Setup

1. Fork and clone the repository:

   ```bash
   git clone https://github.com/<your-username>/antigravity-latex-studio.git
   cd antigravity-latex-studio
   npm install
   ```

2. Run type-checking, build, and the MCP smoke test:

   ```bash
   npm run typecheck
   npm run build
   npm run test:smoke
   ```

3. Install into your local Antigravity plugins directory to test interactively:

   ```bash
   ./scripts/install.sh
   ```

   For rapid UI iteration without rebuilding the whole plugin directory, you can point `LATEX_STUDIO_APP_HTML` in `mcp_config.json` to your local `dist/index.html` and run `npm run build:app`.

## Project Structure

```text
antigravity-latex-studio/
├── assets/logo.svg             # Plugin icon
├── mcp_config.json             # Antigravity MCP server definition
├── plugin.json                 # Antigravity plugin manifest
├── scripts/install.sh          # Build and install helper
├── skills/                     # Bundled Antigravity skills (SKILL.md)
├── src/
│   ├── app/                    # Single-file MCP App frontend (CodeMirror 6 + pdf.js)
│   └── server/                 # Stdio MCP Server, TeX engine, SyncTeX integration
└── test/smoke.mjs              # End-to-end stdio MCP protocol smoke test
```

## Guidelines

- Keep the frontend strictly self-contained (bundled into a single HTML file under 10 MiB via `vite-plugin-singlefile`) with zero external network calls so it satisfies the default MCP App CSP (`default-src 'none'`).
- Preserve existing `plugin.json` top-level schema compatibility with Antigravity (only documented fields).
- Use clear, concise commit messages (e.g., `feat: ...`, `fix: ...`, `docs: ...`, `chore: ...`).
- Before opening a Pull Request, ensure all checks pass:

  ```bash
  npm run typecheck && npm run build && npm run test:smoke
  ```
