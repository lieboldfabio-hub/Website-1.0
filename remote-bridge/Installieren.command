#!/usr/bin/env bash
# Doppelklick im Finder startet die Installation im Terminal.
# Falls macOS meldet „kann nicht geöffnet werden“: Rechtsklick → Öffnen → Öffnen.
cd "$(dirname "$0")" || exit 1
./scripts/install-macos.sh
echo
read -r -p "Fertig. Mit Enter schließen."
