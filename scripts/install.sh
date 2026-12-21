#!/usr/bin/env bash
# Antigravity Babysit — One-command installer for GitHub users
# Installs CLI, Antigravity plugin (hooks + skill + MCP App + Sidecar panel), and systemd user service.
set -euo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BIN="$REPO_DIR/bin/agy-babysit.mjs"

echo "==> Installing Antigravity Babysit from $REPO_DIR"
chmod +x "$BIN" "$REPO_DIR/hooks/bridge.mjs" "$REPO_DIR/plugin/mcp/babysit-mcp.mjs" 2>/dev/null || true

# 1) Link CLI into ~/.local/bin
mkdir -p "$HOME/.local/bin"
ln -sf "$BIN" "$HOME/.local/bin/agy-babysit"
echo "    CLI linked: $HOME/.local/bin/agy-babysit"

# 2) Install Antigravity plugin (hooks, skill, sidecar panel, MCP App)
node "$BIN" install-plugin

# 3) Install systemd user service (Linux)
if command -v systemctl >/dev/null 2>&1; then
  node "$BIN" install-service --yes >/dev/null
  systemctl --user daemon-reload || true
  systemctl --user enable --now agy-babysit.service || true
  systemctl --user restart agy-babysit.service || true
  echo "    systemd service enabled & started: agy-babysit.service"
else
  echo "    systemctl not found — start manually with: agy-babysit daemon"
fi

sleep 2
echo ""
echo "==> Done!"
echo "    Dashboard:  http://127.0.0.1:4789"
echo "    CLI status: agy-babysit status"
echo "    In Antigravity app: open the Babysit panel from the sidebar / '+' aux pane menu."
echo "    If Antigravity is already open, restart it once so it loads the new plugin + MCP App."
echo "    Built by Nerdy Prince — https://github.com/Nerdy-Prince/antigravity-babysit"
