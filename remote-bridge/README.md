# Claude Remote Bridge

Vom iPad, iPhone oder einem anderen Rechner über ChatGPT Aufträge an deinen Mac schicken:
Claude Code arbeiten lassen, Terminalbefehle ausführen, Dateien bearbeiten, Git und GitHub
bedienen, Fortschritt abrufen, Aufträge abbrechen. Funktioniert auch außerhalb des WLANs.

```
iPad / iPhone                     Internet (HTTPS)                     dein Mac
┌──────────────┐   MCP + OAuth   ┌──────────────────┐  ausgehend  ┌────────────────────────────┐
│ ChatGPT      │ ──────────────▶ │ Tailscale Funnel │ ◀────────── │ Bridge (nur 127.0.0.1:8787)│
│ (Connector)  │                 │ oder Cloudflare  │             │  ├─ Anmeldung (OAuth, 2FA) │
├──────────────┤   Browser       │ (TLS, feste URL) │             │  ├─ Regeln + Freigaben     │
│ Dashboard    │ ──────────────▶ │                  │             │  ├─ Jobs (abbrechbar)      │
│ (Freigaben,  │                 └──────────────────┘             │  ├─ claude -p (Claude Code)│
│  Notaus)     │                                                  │  ├─ zsh, git, gh           │
└──────────────┘                                                  │  └─ Protokoll (Hash-Kette) │
                                                                  └────────────────────────────┘
```

Der Mac öffnet keinen Port. Die Bridge lauscht nur lokal, der Tunnel baut eine ausgehende
Verbindung auf und liefert HTTPS. Ohne Anmeldung mit Passphrase **und** zweitem Faktor
kommt niemand an Befehle oder Dateien.

---

## 1. Was mit ChatGPT geht (Stand Dezember 2026)

| Weg | Was du brauchst | Kosten |
|---|---|---|
| **A. ChatGPT mit eigenem MCP-Server** (empfohlen) | ChatGPT-Tarif mit „Add custom MCP server“ unter *Plugins* | keine zusätzlichen |
| **B. Bridge-Dashboard im Browser** | nichts außer der Bridge; Claude Code und Terminal direkt bedienen, ohne ChatGPT | keine zusätzlichen |
| **C. Dashboard-Chat über die OpenAI Responses API** | eigener OpenAI-API-Schlüssel | API-Guthaben pro Nachricht |

**Zu A, ehrlich gekennzeichnet:** Die Originalseiten von OpenAI waren aus der Umgebung, in der
die Bridge gebaut wurde, nicht abrufbar. Grundlage sind Suchergebnisse vom 02.12.2026:

- Eigene Remote-MCP-Server fügt man in ChatGPT inzwischen unter **Plugins → „+“ → „Add custom MCP
  server“** hinzu; der frühere Schalter „Developer mode“ in den Einstellungen wurde laut
  mehreren Quellen um Oktober 2026 entfernt.
  ([OpenAI: Add custom MCP server](https://developers.openai.com/api/docs/guides/developer-mode),
  [DEV Community](https://dev.to/kinzarra/chatgpt-mcp-how-to-add-an-mcp-server-now-that-developer-mode-is-gone-4ia))
- Authentifizierung: OAuth, keine, oder beides. ChatGPT nutzt Dynamic Client Registration
  oder Client ID Metadata Documents (CIMD) und erwartet `iss` in der Antwort (RFC 9207).
  ([OpenAI: Authentication](https://developers.openai.com/plugins/build/auth))
- **Welche Tarife** das können, widersprechen sich die Quellen (Plus/Pro/Business/Enterprise/Edu
  werden genannt, teils auch Free). **Einrichten** geht laut OpenAI-Doku im **Web** (chatgpt.com).
  Ob der Connector danach in der iPad/iPhone-App nutzbar ist, war nicht verlässlich belegt.

→ **Prüfe in deinem ChatGPT im Browser:** links *Plugins* (oder *Apps*) → „+“. Gibt es
„Add custom MCP server“, nimm Weg A. Wenn nicht: Weg B kostet nichts und kann alles außer
freiem Chatten; Weg C ergänzt das um einen Chat, kostet aber API-Guthaben.

Die Bridge unterstützt alle OAuth-Varianten (DCR, CIMD, PKCE S256, `iss`, `resource`), damit sie
unabhängig davon funktioniert, welchen Weg ChatGPT gerade wählt.

**Ergänzend, von Anthropic selbst:** Claude Code hat „Remote Control“ (`claude --remote-control`):
eine lokale Session lässt sich aus der Claude-App am iPad steuern, ohne Tunnel. Das ist kein
ChatGPT-Weg, aber eine gute Ergänzung für reine Claude-Code-Arbeit.

---

## 2. Installation auf dem Mac

Voraussetzungen: macOS, Homebrew empfohlen, ein angemeldetes Claude Code (`claude` einmal
starten und einloggen), optional die GitHub-CLI (`gh auth login`).

```bash
cd ~/Pfad/zu/Website-1.0/remote-bridge
./scripts/install-macos.sh
```

Oder ohne Terminal: im Finder `Installieren.command` doppelklicken.

**Zum Weitergeben** an jemanden ohne Zugriff auf dieses Repo: `./scripts/paket-bauen.sh` baut
`claude-bridge.zip` (ohne `node_modules`). Die Anleitung zum Mitgeben in Kurzform: ZIP entpacken,
Ordner in den Benutzerordner ziehen, `Installieren.command` doppelklicken.

Das Skript prüft Node.js (installiert es bei Bedarf über Homebrew), installiert die
Abhängigkeiten, legt den Befehl `bridge` an (`~/.local/bin`), prüft Claude Code, git, gh und
den Tunnel, startet `bridge setup` und danach die Bridge. Autostart nur, wenn du ihn ausdrücklich
bestätigst.

### Was `bridge setup` abfragt

1. **Passphrase** – mindestens 12 Zeichen, am besten vier oder mehr Wörter. Gespeichert wird
   nur ein scrypt-Hash im macOS-Schlüsselbund.
2. **Authenticator-App (TOTP)** – empfohlen. Der Einrichtungsschlüssel wird angezeigt; auf dem
   iPhone in *Passwörter → Eintrag → Code für Bestätigung einrichten* (oder Google
   Authenticator, 1Password) eintragen. Danach einen Code zur Kontrolle eingeben.
   Ohne TOTP brauchst du für jede neue Verknüpfung einen Kopplungscode, der nur am Mac
   erzeugt werden kann (`bridge pair`) – unterwegs geht das dann nicht.
3. **Projektordner** – nur dort darf gearbeitet werden. Das ganze Home-Verzeichnis wird
   abgelehnt.
4. **Tunnel** – siehe Abschnitt 3.
5. **Schnellmodus** (Vorschlag: ja) – für jemanden, der selbst am Mac sitzt und über ChatGPT
   arbeitet. Siehe unten.

### Schnellmodus

Gedacht für den Alltag: ChatGPT sagt, Claude Code macht – ohne Umweg übers Dashboard.

| | Schnellmodus | Standard |
|---|---|---|
| Bestätigung riskanter Aktionen (`git push`, Löschen, …) | direkt im ChatGPT-Chat (Werkzeug `approve_action`, ChatGPT fragt dich vorher) | nur im Bridge-Dashboard mit eigener Anmeldung |
| Claude Code darf ohne Rückfrage | Dateien lesen/schreiben, `npm`, `npx`, `node`, `python3`, `git add/commit/switch/branch/pull`, `ls`, `mkdir`, … | Dateien lesen/schreiben, `git status/diff/log`, `npm test`, `npm run`, `ls` |
| Immer gesperrt (`sudo`, Schlüsselbund, …) | ja | ja |

Umschalten jederzeit: `bridge mode schnell` bzw. `bridge mode standard`, danach `bridge restart`.

Der Preis: Im Schnellmodus kann Claude Code über `npm`, `npx`, `node` und `python3` beliebigen
Code im Projektordner ausführen, und die Bestätigung hängt daran, dass ChatGPT vor
`approve_action` nachfragt. Für jemanden, der selbst vor dem Mac sitzt und zusieht, ist das
vertretbar; für Zugriff aus der Ferne ohne Aufsicht ist Standard die bessere Wahl.

---

## 3. Tunnel: Zugriff von unterwegs

### Tailscale Funnel (empfohlen, kostenlos, feste Adresse)

1. Tailscale für macOS installieren: <https://tailscale.com/download/mac> und anmelden
   (kostenloses Personal-Konto genügt für private Nutzung).
2. In der Admin-Konsole <https://login.tailscale.com/admin/dns> **MagicDNS** und
   **HTTPS Certificates** einschalten.
3. `bridge tunnel tailscale` und `bridge restart`. Beim allerersten Mal zeigt `bridge logs`
   einen Link, über den du Funnel für den Mac einmalig erlaubst; danach `bridge restart`.
4. `bridge status` zeigt die Adresse, z. B. `https://mac-mini.tail1234.ts.net`.

Funnel stellt **nur** die Bridge ins Netz, nicht den Mac. Beim Stoppen und beim Notaus schaltet
die Bridge Funnel wieder ab (`tailscale funnel --https=443 off`).

### Cloudflare Quick Tunnel (ohne Konto)

`brew install cloudflared`, dann `bridge tunnel cloudflared` und `bridge restart`.
Nachteil: **bei jedem Start eine neue Adresse** (`https://zufall.trycloudflare.com`) – den
Connector in ChatGPT musst du dann jedes Mal neu anlegen. Für Dauerbetrieb Tailscale nehmen,
oder `cloudflared-named` mit eigener Domain (Token wird im Schlüsselbund abgelegt).

---

## 4. ChatGPT verbinden (Weg A)

Am iPad im **Browser** (Safari, chatgpt.com) – die Einrichtung geht nicht in der App:

1. `bridge status` am Mac zeigt die **ChatGPT-MCP-Adresse**, z. B.
   `https://mac-mini.tail1234.ts.net/mcp`. (Hast du den Mac nicht vor dir: das Dashboard zeigt
   sie unter *Geräte*.)
2. ChatGPT → **Plugins** → **„+“** → **„Add custom MCP server“**.
3. Name: `Mac-Bridge`, URL: die Adresse von oben **mit `/mcp`**, Authentifizierung: **OAuth**.
   Client-ID/Secret leer lassen – ChatGPT registriert sich selbst.
4. ChatGPT öffnet die Seite **„Zugriff auf deinen Mac erlauben?“** der Bridge. Dort:
   Passphrase, 6-stelligen Code aus der Authenticator-App (oder Kopplungscode vom Mac),
   Gerätename → **Erlauben**.
5. Fertig. Im Chat den Connector auswählen (je nach Oberfläche über „+“ oder „@“) und loslegen.

Beispiele:

- „Zeig mir die Projekte auf meinem Mac.“
- „Lass Claude Code im Projekt *Website-1.0* die Kontaktseite auf Barrierefreiheit prüfen und
  die Fehler beheben. Melde dich mit dem Ergebnis.“
- „Mach mit der letzten Claude-Session weiter: jetzt noch die Tests laufen lassen.“
- „Führe `npm test` aus und zeig mir die fehlschlagenden Tests.“
- „Committe die Änderungen mit einer passenden Nachricht und pushe.“ → Push braucht Freigabe.
- „Brich den laufenden Auftrag ab.“

Lange Arbeiten laufen als **Job**: ChatGPT bekommt eine `job_id` und fragt mit `job_status`
nach, bis der Job fertig ist. Ein Job läuft auf dem Mac weiter, auch wenn der Chat schließt.

### Werkzeuge, die ChatGPT sieht

| Werkzeug | Zweck |
|---|---|
| `bridge_info` | Mac, Projekte, Rechte, laufende Jobs |
| `claude_task` | Claude Code beauftragen oder Session fortsetzen (`session_id`) |
| `claude_sessions` | letzte lokale Claude-Sessions je Projekt |
| `claude_cloud_start` | Claude-Code-Cloud-Session starten (`claude --cloud`), mit Freigabe |
| `claude_background_list` | Claude-Hintergrund-Sessions (`claude agents`) |
| `run_command` | Shell-Befehl (zsh) im Projektordner |
| `run_steps` | mehrstufiger Ablauf aus Befehlen und Claude-Schritten |
| `list_files`, `read_file`, `search_files` | lesen |
| `write_file`, `edit_file`, `delete_file` | schreiben; löschen nur mit Freigabe |
| `git`, `github` | git und GitHub-CLI mit Argumentliste (ohne Shell) |
| `job_status`, `list_jobs`, `cancel_job` | Fortschritt, Ausgabe, Abbruch |
| `approve_action` | nur im Freigabe-Modus `chatgpt` |

---

## 5. Dashboard im Browser (Weg B und für Freigaben)

`https://<deine-adresse>/` auf iPad/iPhone öffnen → Passphrase + Code → anmelden.
In Safari **Teilen → Zum Home-Bildschirm**, dann verhält es sich wie eine App.

- **Freigaben** erscheinen oben in Gelb: Erlauben oder Ablehnen.
- **Aufträge**: alle Jobs mit Live-Ausgabe, Abbrechen, „Claude-Session fortsetzen“.
- **Neu**: Claude Code beauftragen oder einen Terminalbefehl ausführen – ganz ohne ChatGPT.
- **Chat** (nur mit Weg C): wie ChatGPT, aber über die OpenAI-API.
- **Geräte**: verknüpfte Geräte sehen und einzeln trennen.
- **Protokoll**: alle Aktionen.
- **Notaus**: stoppt alle Jobs, trennt alle Geräte, schließt den Tunnel, sperrt die Bridge.

Die Anmeldung gilt 12 Stunden.

### Weg C: Chat über die OpenAI Responses API (optional, kostet)

```bash
bridge openai enable     # fragt den API-Schlüssel (sk-…) und das Modell ab
bridge restart
```

Der Schlüssel liegt im Schlüsselbund. Im Dashboard erscheint der Reiter *Chat*. Es gelten
dieselben Werkzeuge, Regeln und Freigaben wie in ChatGPT. Abschalten: `bridge openai disable`.

---

## 6. Sicherheit

| Schutz | Umsetzung |
|---|---|
| Kein offener Port | Bridge nur auf `127.0.0.1`; Zugriff ausschließlich über den Tunnel (TLS) |
| Geräteverknüpfung | OAuth 2.1 mit PKCE (S256 Pflicht), Passphrase **und** zweiter Faktor (TOTP oder einmaliger Kopplungscode) |
| Brute Force | nach 5 Fehlversuchen 15 Min. Pause; nach 20 in 24 h sperrt sich die Bridge selbst |
| Token | nur als SHA-256-Hash gespeichert; Zugriffstoken 1 h, Refresh 30 Tage, rotierend; Wiederverwendung eines alten Refresh-Tokens trennt das Gerät sofort |
| Fremde Clients | Redirect-URIs nur zu `chatgpt.com`, `chat.openai.com`, `claude.ai`, `claude.com` (einstellbar: `auth.redirectHosts`) |
| Zugangsdaten | macOS-Schlüsselbund (Werte gehen über stdin an `security`, nie in die Prozessliste) |
| Projektordner | jeder Pfad wird per `realpath` geprüft (auch Symlinks); `.env`, Schlüssel, `.ssh` usw. gesperrt |
| Keine Root-Rechte | Bridge startet nicht als root; `sudo`, `su` u. a. sind gesperrt |
| Bestätigungspflicht | Löschen, Verschieben, Überschreiben per Umleitung, `git push`/`reset --hard`/`clean`, GitHub-Schreibaktionen, Netzwerk zu anderen Rechnern, Prozesse beenden, Rechte ändern, macOS-Systemsteuerung, verschachtelte Shells/Inline-Code, Claude ohne Rückfragen, Cloud-Sessions |
| Immer gesperrt | `sudo`, Löschen von `/` oder `~`, Datenträger, Herunterfahren, Schlüsselbund, Token-Ausgabe (`gh auth token`), Änderungen an der Bridge selbst |
| Umgebung | Variablen mit TOKEN/SECRET/KEY/PASSWORD werden an Befehle nicht weitergegeben |
| Protokoll | jede Anfrage, Freigabe, Anmeldung und jedes Job-Ende als JSON-Zeile mit Hash-Kette; `bridge audit verify` erkennt Änderungen; Geheimnisse werden geschwärzt |
| Sofort trennen | `bridge panic` am Mac oder **Notaus** im Dashboard; einzelnes Gerät: `bridge revoke <id>` oder Dashboard → Geräte |
| Admin | nur über einen lokalen Unix-Socket (Rechte 0600) – über den Tunnel nicht erreichbar; Entsperren geht nur am Mac |

**Grenzen, die du kennen solltest:**

- Die Einstufung von Shell-Befehlen arbeitet mit Mustern. Sie ist ein Sicherheitsnetz, **keine
  Sandbox** – ein absichtlich verschleierter Befehl kann durchrutschen. Die eigentlichen
  Schutzschichten sind Anmeldung, Freigaben, fehlende Root-Rechte und das Protokoll.
  Strenger geht es mit `"shell": {"mode": "confirm_all"}` (jeder Befehl braucht Freigabe) oder
  `"allowlist"` (nur freigegebene Befehle). Zusätzlich gibt es experimentell
  `"shell": {"sandbox": true}`: macOS `sandbox-exec` erlaubt dann Schreibzugriffe nur in den
  Projektordnern, temporären Ordnern und Caches (auf einem Mac noch nicht getestet).
- **Claude Code entscheidet innerhalb seines Auftrags selbst.** Standard ist `acceptEdits`
  mit einer kleinen Liste erlaubter Bash-Befehle (`claude.allowedTools`). Alles andere lehnt
  Claude Code ab und meldet es. `bypassPermissions` braucht immer deine Freigabe.
- Freigabe-Modus `chatgpt` ist bequemer, verlässt sich aber darauf, dass ChatGPT dich vor
  `approve_action` fragt. Modus `dashboard` (Standard) ist strenger: Bestätigen geht nur mit
  eigener Anmeldung im Dashboard.
- Was ChatGPT über die Bridge sieht (Dateiinhalte, Ausgaben), geht an OpenAI.

---

## 7. Bedienung am Mac

| Befehl | Wirkung |
|---|---|
| `bridge start` / `stop` / `restart` / `status` | Betrieb; `status` zeigt Adressen, Geräte, laufende Jobs, offene Freigaben |
| `bridge pair [minuten]` | einmaliger Kopplungscode für ein neues Gerät |
| `bridge devices` / `bridge revoke <id\|all>` | Geräte anzeigen / trennen |
| `bridge approve <id>` / `bridge reject <id>` | Freigaben am Mac erteilen |
| `bridge cancel <job_id>` | Job abbrechen |
| `bridge lock` | sofort sperren: Jobs stoppen, Tunnel zu (Geräte bleiben verknüpft) |
| `bridge panic` | wie `lock`, zusätzlich alle Geräte trennen |
| `bridge unlock` | entsperren und Tunnel wieder öffnen |
| `bridge projects add <pfad> [name]` / `remove <name>` | Projektordner |
| `bridge tunnel <tailscale\|cloudflared\|cloudflared-named\|none>` | Tunnel wählen |
| `bridge mode <schnell\|standard>` | Betriebsart (Abschnitt 2) |
| `bridge approvals <dashboard\|chatgpt>` | nur den Ort der Bestätigung ändern |
| `bridge autostart enable\|disable\|status` | Start bei Anmeldung (launchd), nur auf ausdrücklichen Wunsch |
| `bridge audit [n]` / `bridge audit verify` / `bridge logs` | Protokoll, Prüfung, Serverlog |
| `./scripts/uninstall-macos.sh` | alles entfernen inkl. Schlüsselbund-Einträgen |

Daten liegen in `~/Library/Application Support/ClaudeBridge/` (Rechte 0700):
`config.json`, `state.json` (Geräte als Token-Hashes), `audit.log`, `jobs/`, `bridge.log`.

### Konfiguration (`config.json`)

Nur die wichtigsten Schlüssel; alle Standardwerte stehen in `src/config.js`. Nach Änderungen
`bridge restart`.

```jsonc
{
  "port": 8787,
  "projects": [{ "name": "Website-1.0", "path": "/Users/fabio/Projekte/Website-1.0" }],
  "permissions": { "shell": true, "files": true, "git": true, "github": true, "claude": true, "claudeCloud": true },
  "shell": { "mode": "standard", "timeoutSec": 900, "sandbox": false },
  "files": { "allowSecretFiles": false, "confirmOverwrite": false },
  "claude": { "defaultPermissionMode": "acceptEdits", "allowedTools": ["Read", "Edit", "Write", "Glob", "Grep", "Bash(npm test:*)"] },
  "approvals": { "mode": "dashboard", "ttlSec": 900 },
  "auth": { "totp": true, "accessTtlSec": 3600, "refreshTtlDays": 30, "redirectHosts": ["chatgpt.com", "chat.openai.com", "claude.ai", "claude.com"] },
  "openai": { "enabled": false, "model": "gpt-5-mini" }
}
```

---

## 8. Was getestet ist – und was nicht

Gebaut und getestet in einer Linux-Cloud-Umgebung (Node 22), als normaler Benutzer.
`npm test` führt 43 Tests aus:

| Bereich | Status |
|---|---|
| OAuth: Metadaten, DCR, CIMD, PKCE, `iss`, Code einmalig, Refresh-Rotation, Diebstahlerkennung | getestet (echte HTTP-Anfragen) |
| Zwei Faktoren: TOTP, Wiederverwendungsschutz, Kopplungscode, Drosselung | getestet |
| MCP mit dem offiziellen SDK-Client (Streamable HTTP): Werkzeugliste, Aufrufe, Fehler | getestet |
| Terminal: Ausgabe, Exit-Codes, Zeitlimit, Abbruch samt Kindprozessen, fortlaufende Ausgabe | getestet |
| Regeln: Sperren, Freigaben (erteilen/ablehnen), Ordnergrenzen, Symlinks, `.env`, Umgebungsfilter | getestet |
| Dateien, git, gh (Einstufung), mehrstufige Abläufe | getestet |
| Schnellmodus: Umschalten, Bestätigung über `approve_action` | getestet |
| Claude Code: Auftrag, Ergebnis, Session fortsetzen, Fehler, Abbruch | getestet mit Attrappe **und** einmal live mit echtem Claude Code (Lesen, Fortsetzen derselben Session, Datei anlegen) |
| Dashboard: Login, Freigabe, Claude-Auftrag, Live-Ausgabe | im Browser (Chromium, iPhone-Größe) durchgespielt |
| OpenAI-Responses-Chat | gegen eine nachgebaute API getestet – **nicht** gegen die echte (kein Schlüssel, Host gesperrt) |
| Kommandozeile: setup, start, status, pair, lock, unlock, panic, audit, stop | getestet als echte Prozesse |
| Tunnel-Steuerung (Tailscale, Cloudflare) | mit nachgebauten Programmen getestet |
| launchd-Plist | Format geprüft |

**Nicht durchführbar in der Bauumgebung – bitte auf dem Mac prüfen:**

1. **Echter Tunnel** (Tailscale Funnel / Cloudflare): ein öffentlicher Tunnel aus der
   Cloud-Umgebung war gesperrt. Ablauf: `bridge start`, dann am iPhone **im Mobilfunknetz**
   `https://<adresse>/healthz` öffnen → `{"ok":true,…}`.
2. **ChatGPT-Verbindung**: hängt von deinem Tarif und der aktuellen ChatGPT-Oberfläche ab
   (Abschnitt 1). Ablauf: Abschnitt 4, dann „Ruf bridge_info auf“.
3. **macOS-spezifisch**: Schlüsselbund (`security`), launchd-Autostart, `zsh -lc`,
   `sandbox-exec`, Tailscale-CLI-Syntax deiner Version (`tailscale funnel --bg …`).
4. **`claude --cloud`**: Startet echte Cloud-Sessions auf deinem Konto und wurde deshalb nur
   mit Attrappe getestet. Die Bridge erkennt die Session-URL in der Ausgabe; verwalten lassen
   sich Cloud-Sessions in der Claude-App.

Tests selbst ausführen: `npm install && npm test` (nicht als root).

---

## 9. Fehlerbehebung

| Problem | Lösung |
|---|---|
| `bridge status`: Tunnel NICHT aktiv | `bridge logs` lesen. Tailscale: angemeldet? MagicDNS und HTTPS an? Funnel einmal per Link freigegeben? |
| ChatGPT: „Some app settings were rejected“ / Registrierung schlägt fehl | ChatGPT nutzt eine Redirect-URI außerhalb von `auth.redirectHosts`. Den Host aus `bridge audit` (`oauth.register.rejected`) prüfen und ggf. ergänzen |
| ChatGPT verbindet, aber „Unbekannter Host“ (421) | `publicUrl` weicht vom Tunnel ab: `bridge restart` |
| Anmeldung: „Zu viele Fehlversuche“ | 15 Minuten warten |
| „Bridge ist gesperrt“ | am Mac `bridge unlock` |
| Claude-Auftrag: „Nicht erlaubte Werkzeuge: Bash“ | Befehl zu `claude.allowedTools` hinzufügen oder `permission_mode` wählen |
| Claude Code nicht gefunden (Autostart) | `bridge autostart disable && bridge autostart enable` – übernimmt den aktuellen PATH |
| „Operation not permitted“ bei Projekten in *Dokumente* oder *Schreibtisch* (nur mit Autostart) | macOS schützt diese Ordner vor Hintergrunddiensten. Ohne Autostart starten (`bridge start` im Terminal) oder unter Systemeinstellungen → Datenschutz & Sicherheit → Festplattenvollzugriff `node` erlauben |
| Cloudflare-Adresse hat sich geändert | Connector in ChatGPT mit neuer Adresse neu anlegen, oder Tailscale nutzen |

---

## 10. Laufende Kosten

Keine zusätzlichen bei Weg A und B: Tailscale Personal ist kostenlos, Cloudflare Quick Tunnel
ebenso, Claude Code läuft über dein bestehendes Abo, ChatGPT über deinen bestehenden Tarif.
Nur Weg C (Dashboard-Chat) verbraucht OpenAI-API-Guthaben.
