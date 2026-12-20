# Security Policy

## Supported Versions

| Version | Supported |
| ------- | --------- |
| 1.0.x   | Yes       |

## Security Model

Antigravity LaTeX Studio runs 100% locally on your machine:

- **No telemetry or external requests**: The compiled UI (`dist/index.html`) bundles all assets (including `pdf.js` and CodeMirror 6) inline and operates under Antigravity's strict MCP App default CSP (`default-src 'none'`).
- **Safe `latexmk` invocation**: Compilations pass `-norc` to `latexmk` so untrusted workspace `.latexmkrc` Perl scripts are never automatically executed.
- **Write-extension allowlist**: Editor saves via `app_write_file` are restricted to LaTeX-related text extensions (`.tex`, `.bib`, `.cls`, `.sty`, `.dtx`, `.ins`, `.md`, `.txt`, `.cfg`).

## Reporting a Vulnerability

If you discover a security vulnerability (for example, command injection in TeX/SyncTeX invocation or unsafe path handling):

1. Please **do not** disclose exploits publicly in open issues before a fix is ready.
2. Report the issue privately via [GitHub Security Advisories](https://github.com/HanShuheng/antigravity-latex-studio/security/advisories/new).
3. If private advisories are unavailable, open a minimal issue requesting a private contact channel without posting exploit payloads.
