#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TARGET_DIR="${ANTIGRAVITY_PLUGIN_DIR:-$HOME/.gemini/config/plugins/latex-studio}"

if ! command -v node >/dev/null 2>&1; then
  echo "Error: node (>= 20) is required but was not found on PATH." >&2
  exit 1
fi

NODE_MAJOR="$(node -p "process.versions.node.split('.')[0]")"
if [ "${NODE_MAJOR}" -lt 20 ]; then
  echo "Error: Node.js >= 20 is required (detected $(node -v))." >&2
  exit 1
fi

if ! command -v npm >/dev/null 2>&1; then
  echo "Error: npm is required but was not found on PATH." >&2
  exit 1
fi

echo "==> Building Antigravity LaTeX Studio..."
cd "$REPO_ROOT"
if [ -f package-lock.json ]; then
  npm ci --no-audit --no-fund || npm install --no-audit --no-fund
else
  npm install --no-audit --no-fund
fi
npm run build

REAL_REPO="$(cd "$REPO_ROOT" && pwd -P)"
mkdir -p "$TARGET_DIR"
REAL_TARGET="$(cd "$TARGET_DIR" && pwd -P)"

if [ "$REAL_REPO" != "$REAL_TARGET" ]; then
  echo "==> Installing runtime plugin files to: $TARGET_DIR"
  for item in plugin.json mcp_config.json README.md README.zh-CN.md LICENSE; do
    cp "$REPO_ROOT/$item" "$TARGET_DIR/$item"
  done
  for dir in assets skills dist; do
    rm -rf "${TARGET_DIR:?}/$dir"
    cp -R "$REPO_ROOT/$dir" "$TARGET_DIR/$dir"
  done
else
  echo "==> Built directly inside plugin directory: $TARGET_DIR"
fi

echo ""
echo "Done! LaTeX Studio is installed at: $TARGET_DIR"
echo "Next steps in Antigravity:"
echo "  1. Click '+' in the side pane -> 'LaTeX Studio', or ask: 'Open LaTeX Studio for main.tex'"
echo "  2. If the UI hasn't picked up the new plugin directory yet, refresh or restart Antigravity."
