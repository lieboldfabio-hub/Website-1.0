#!/usr/bin/env bash
# Baut claude-bridge.zip zum Weitergeben (ohne node_modules, Ausführrechte bleiben erhalten).
# Aufruf: ./scripts/paket-bauen.sh [zielordner]
set -euo pipefail
cd "$(dirname "$0")/.."
ZIEL="$(cd "${1:-..}" && pwd)"
TMP="$(mktemp -d)"
mkdir "$TMP/claude-bridge"
tar --exclude=node_modules -cf - . | (cd "$TMP/claude-bridge" && tar -xf -)
(cd "$TMP" && zip -qr -X "$ZIEL/claude-bridge.zip" claude-bridge)
rm -rf "$TMP"
echo "Gebaut: $ZIEL/claude-bridge.zip"
