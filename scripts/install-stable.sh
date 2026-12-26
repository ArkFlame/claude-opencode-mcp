#!/usr/bin/env bash
# Install a self-contained copy of the bridge on the system disk, so the MCP
# server still starts when the repository's disk is not mounted (the SDD disk
# is a user-mounted removable disk). Builds, copies dist/agents/package.json,
# installs production dependencies without the optional OpenCode binary (the
# bridge uses the `opencode` on PATH / OPENCODE_BIN), then swaps the copy in.
# Usage: scripts/install-stable.sh [dest]   (default: ~/.local/share/claude-opencode-mcp)
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DEST="${1:-$HOME/.local/share/claude-opencode-mcp}"
STAGE="$DEST.stage"

cd "$ROOT"
npm run build >/dev/null

rm -rf "$STAGE"
mkdir -p "$STAGE"
cp -r dist agents package.json package-lock.json "$STAGE/"
(cd "$STAGE" && npm ci --omit=dev --omit=optional --ignore-scripts --no-audit --no-fund >/dev/null)

rm -rf "$DEST.old"
if [ -e "$DEST" ]; then mv "$DEST" "$DEST.old"; fi
mv "$STAGE" "$DEST"
rm -rf "$DEST.old"
echo "installed $DEST"
