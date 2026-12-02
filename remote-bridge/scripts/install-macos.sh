#!/usr/bin/env bash
# Installiert die Claude Remote Bridge auf macOS.
# Aufruf aus dem Ordner remote-bridge:   ./scripts/install-macos.sh
# Verändert nichts ohne Rückfrage außerhalb von: diesem Ordner (node_modules),
# ~/.local/bin/bridge und ~/Library/Application Support/ClaudeBridge.
set -euo pipefail

cd "$(dirname "$0")/.."
ROOT="$(pwd)"

info() { printf '\033[1m%s\033[0m\n' "$*"; }
warn() { printf '\033[33m%s\033[0m\n' "$*"; }
ask() { local a; read -r -p "$1 (j/n) [${2:-n}]: " a; a="${a:-${2:-n}}"; [[ "$a" =~ ^[jJyY] ]]; }

[[ "$(uname -s)" == "Darwin" ]] || { echo "Dieses Skript ist für macOS."; exit 1; }
[[ "$(id -u)" != "0" ]] || { echo "Bitte NICHT mit sudo/root ausführen."; exit 1; }

info "1/6 Node.js prüfen"
if ! command -v node >/dev/null || [[ "$(node -p 'process.versions.node.split(".")[0]')" -lt 20 ]]; then
  if command -v brew >/dev/null && ask "Node.js 20+ fehlt. Mit Homebrew installieren?" j; then
    brew install node
  else
    echo "Bitte Node.js 20 oder neuer installieren: https://nodejs.org (LTS) – dann erneut starten."; exit 1
  fi
fi
echo "Node $(node -v)"

info "2/6 Abhängigkeiten installieren"
npm ci --omit=dev --no-audit --no-fund

info "3/6 Befehl 'bridge' einrichten"
mkdir -p "$HOME/.local/bin"
chmod +x "$ROOT/bin/bridge.js"
ln -sf "$ROOT/bin/bridge.js" "$HOME/.local/bin/bridge"
if [[ ":$PATH:" != *":$HOME/.local/bin:"* ]]; then
  if ask "~/.local/bin zum PATH in ~/.zprofile hinzufügen?" j; then
    echo 'export PATH="$HOME/.local/bin:$PATH"' >> "$HOME/.zprofile"
  fi
  export PATH="$HOME/.local/bin:$PATH"
fi

info "4/6 Werkzeuge prüfen"
if command -v claude >/dev/null; then
  echo "Claude Code: $(claude --version 2>/dev/null | head -1)"
else
  warn "Claude Code fehlt. Installieren: npm install -g @anthropic-ai/claude-code   und einmal 'claude' starten, um dich anzumelden."
fi
command -v git >/dev/null && echo "git: $(git --version)" || warn "git fehlt (xcode-select --install)"
command -v gh >/dev/null && echo "GitHub-CLI: vorhanden" || warn "GitHub-CLI (optional): brew install gh && gh auth login"

TS=""
for c in tailscale /Applications/Tailscale.app/Contents/MacOS/Tailscale; do command -v "$c" >/dev/null 2>&1 && TS="$c" && break; done
if [[ -n "$TS" ]]; then
  echo "Tailscale: vorhanden"
elif command -v cloudflared >/dev/null; then
  echo "cloudflared: vorhanden"
else
  warn "Kein Tunnel-Programm gefunden. Empfohlen: Tailscale (kostenlos, feste Adresse)."
  echo "  Tailscale: https://tailscale.com/download/mac installieren, anmelden, dann dieses Skript erneut starten"
  if command -v brew >/dev/null && ask "Stattdessen jetzt cloudflared installieren (ohne Konto, aber wechselnde Adresse)?" n; then
    brew install cloudflared
  fi
fi

info "5/6 Einrichtung"
node "$ROOT/bin/bridge.js" setup

info "6/6 Start"
if ask "Autostart bei jeder Anmeldung am Mac einschalten?" n; then
  node "$ROOT/bin/bridge.js" autostart enable <<< "j"
  sleep 3
  node "$ROOT/bin/bridge.js" status || true
else
  node "$ROOT/bin/bridge.js" start
fi

echo
STATUS="$(node "$ROOT/bin/bridge.js" status 2>&1 || true)"
URL="$(printf '%s\n' "$STATUS" | sed -n 's/^ChatGPT-MCP: *//p' | head -1)"
if [[ "$STATUS" == *"NICHT aktiv"* || -z "$URL" ]]; then
  warn "Der Tunnel läuft noch nicht. Die letzten Zeilen aus dem Log:"
  node "$ROOT/bin/bridge.js" logs 15 || true
  echo
  echo "Beim ersten Mal mit Tailscale steht dort ein Link: im Browser öffnen, Funnel erlauben,"
  echo "dann in einem NEUEN Terminal-Fenster:  bridge restart   – danach zeigt  bridge status  die Adresse."
else
  printf '%s' "$URL" | pbcopy
  info "════════════════════════════════════════════════════════════"
  info " Fertig! Deine Adresse für ChatGPT (schon in der Zwischenablage):"
  echo
  info "   $URL"
  echo
  info "════════════════════════════════════════════════════════════"
  echo "In ChatGPT: Plugins → „+“ → „Add custom MCP server“ → Adresse einfügen → OAuth."
  if ask "ChatGPT jetzt im Browser öffnen?" j; then open "https://chatgpt.com"; fi
fi
echo "Notfall: 'bridge panic' sperrt sofort alles. Anleitung: README.md"
