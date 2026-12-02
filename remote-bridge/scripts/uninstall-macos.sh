#!/usr/bin/env bash
# Entfernt die Claude Remote Bridge: stoppt sie, schaltet den Autostart ab,
# löscht die Einträge im Schlüsselbund und (nach Rückfrage) Daten und Protokoll.
set -uo pipefail
cd "$(dirname "$0")/.."

ask() { local a; read -r -p "$1 (j/n) [n]: " a; [[ "$a" =~ ^[jJyY] ]]; }

node bin/bridge.js stop || true
[[ "$(uname -s)" == "Darwin" ]] && node bin/bridge.js autostart disable || true

for name in passphrase totp signing-key openai-api-key cloudflared-token; do
  security delete-generic-password -s claude-remote-bridge -a "$name" >/dev/null 2>&1 && echo "Schlüsselbund: $name entfernt"
done

rm -f "$HOME/.local/bin/bridge"

DATA="$HOME/Library/Application Support/ClaudeBridge"
if [[ -d "$DATA" ]] && ask "Daten, Geräte-Verknüpfungen und Protokoll in '$DATA' löschen?"; then
  rm -rf "$DATA"
  echo "Gelöscht."
fi
echo "Bridge entfernt. Den Connector in ChatGPT bitte dort ebenfalls löschen."
