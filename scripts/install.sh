#!/usr/bin/env bash
# Build the bridge, install a stable copy on the system disk, and register that copy as a
# user-scope Claude Code MCP server. Idempotent. The stable copy starts even when this
# repository's disk is not mounted; re-run after code changes to refresh it.
# Usage: scripts/install.sh [server-name]   (default name: claude-opencode)
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
NAME="${1:-claude-opencode}"
STABLE="${CLAUDE_OPENCODE_STABLE_DIR:-$HOME/.local/share/claude-opencode-mcp}"

if ! command -v node >/dev/null 2>&1; then
  echo "node (>= 20) is required" >&2
  exit 1
fi

cd "$ROOT"
# Install without lifecycle scripts (no prepare/postinstall), then build explicitly.
if [ ! -f node_modules/.package-lock.json ]; then
  npm ci --ignore-scripts --no-audit --no-fund
fi
"$ROOT/scripts/install-stable.sh" "$STABLE"

if ! command -v claude >/dev/null 2>&1; then
  echo "claude CLI not found. Stable copy is ready; register manually with:" >&2
  echo "  claude mcp add --scope user $NAME -- node $STABLE/dist/index.js" >&2
  exit 2
fi

if claude mcp get "$NAME" >/dev/null 2>&1; then
  claude mcp remove --scope user "$NAME" >/dev/null
fi
claude mcp add --scope user "$NAME" -- node "$STABLE/dist/index.js"
echo "registered MCP server '$NAME' (user scope) -> $STABLE/dist/index.js"
