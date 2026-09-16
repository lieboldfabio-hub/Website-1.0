# Prüfskripte

Sechs Skripte, die vor jedem Ausliefern laufen. Sie brauchen Playwright und
eine laufende Vorschau; die Adresse kommt aus `U`, sonst `http://127.0.0.1:4173`.

```bash
npm run build
npx vite preview &            # liefert auf 4173 aus
node werkzeuge/pruefen.mjs    # 30 Prüfungen: Seiten, Fahrten, Formular, Konsole
node werkzeuge/fluss.mjs      # Scrollfluss, auch mit 4× gedrosselter CPU
node werkzeuge/ganzseiten.mjs # Bilder der ganzen Seiten + versteckter Inhalt
node werkzeuge/karten.mjs     # Rundgang: sitzen die Karten, ist alles zu sehen
node werkzeuge/regeln.mjs     # braucht keine Vorschau: prüft das Stylesheet

# und für den Vorschau-Bau, der im Artefakt liegt:
npx vite preview --outDir dist-vorschau --port 4180 &
node werkzeuge/vorschau.mjs   # trägt jeder Weg hinter dem #?
```

Was sie durchsetzen — und warum:

**`pruefen.mjs`** — jede verlinkte Seite ist erreichbar, hat genau eine H1,
einen eigenen Titel und eine eigene Beschreibung, läuft bei 1440, 820, 390
und 320 px nicht quer über, beide Querfahrten laufen monoton vorwärts und
enden exakt auf der letzten Station, das Formular ist bei Netlify angemeldet
und jedes Feld beschriftet.

**`fluss.mjs`** — drei Durchläufe je Seite, der erste verworfen (er enthält
das erstmalige Rastern). Verlangt Median ≤ 20 ms und ein 95. Perzentil
≤ 32 ms, auch bei vierfach gedrosselter CPU. **Das ist die Zahl, an der
Bewegung scheitert.** Wird sie gerissen, fliegt der teuerste Effekt raus —
die Messung wird nicht weggeredet.

**`ganzseiten.mjs`** — scrollt jede Seite einmal ganz durch und meldet danach
jedes Element mit Text, das unsichtbar ist und nicht `aria-hidden` trägt.
Inhalt, der auf einen Beobachter wartet, fehlt sonst in jeder Linkvorschau.
Dieser Fehler ist in diesem Projekt dreimal passiert; seitdem prüft ihn eine
Maschine statt eines Gedächtnisses.

**`karten.mjs`** — jede Karte des Rundgangs sitzt ganz in der Bühne, und
alles darauf ist zu sehen. Zwei Fehler hat es gefangen, die eine Seitenbreite
allein nicht zeigt:

- Auf einem Tablet stand nur der obere Teil jeder Karte im Bild. Die Karte
  hängt an `top: 50%` und zieht sich um ihre halbe Höhe zurück; ließ man sie
  wachsen — dort steht das Textfeld dauerhaft offen —, blieb die Mitte stehen
  und der Rest lief unten hinaus. `hover: none` greift auf einem 1024-px-Gerät,
  der Wischbahn-Rückfall aber erst unter 900 px: genau dieses Loch.
- Beim Zeigen verdeckte das Aufdeckfeld die Überschrift, weil es über der
  ganzen unteren Kartenhälfte lag.

Zwei Dinge beim Messen, die nicht offensichtlich sind. Für Verdeckung taugt
`getBoundingClientRect` an einer gedrehten Karte nicht: es liefert das
achsenparallele Hüllrechteck der perspektivischen Projektion, und zwei davon
überlappen sich zwangsläufig, ohne dass im Bild etwas verdeckt wäre. Gemessen
wird deshalb nur an der frontalen Karte, per Treffertest. Und welche das ist,
sagt der Drehwinkel aus der Matrix, nicht die Breite — eine gedrehte Karte, die
näher steht, ist durch die Perspektive breiter als eine frontale weiter hinten.

**`vorschau.mjs`** — für den Bau mit `VITE_VORSCHAU=1`, also den, der im
Artefakt liegt und den man ohne Server öffnet. Er tauscht den Router, deshalb
greift `pruefen.mjs` dort nicht: es sucht `href="/ausstellung"` und findet
`href="#/ausstellung"`. Hier wird stattdessen jeder Weg hinter dem `#` einzeln
angesteuert — die Liste kommt aus dem Dokument, eine neue Seite wird also
mitgeprüft, ohne dass jemand daran denken muss.

**`regeln.mjs`** — kein `box-shadow` und keine Geometrie in `@keyframes` oder
`transition`. Beides läuft im Mal- oder Layoutschritt und ist genau die Art
Kosten, die die Vorfassung unbrauchbar gemacht hat.

## Für eine Vorführung beim Kunden

```bash
npm run build              # dist/ — das kommt auf Netlify (Drag & Drop reicht)
node werkzeuge/eine-datei.mjs   # vorfuehrung/Marion-Sens-Website.html
```

Die Einzeldatei ist die ganze Seite in einer HTML: Stylesheet, Skript und
Schriften eingebettet, Adressen hinter dem `#`. Doppelklick genügt, kein
Server, kein Internet — für den Fall, dass beim Termin das WLAN streikt.

Zwei Fallen stecken darin, beide schon einmal zugeschnappt:

- **Einsetzen nur mit einer Funktion als Ersatz.** `String.replace` mit einem
  String deutet `$&` und `` $` `` als Sondersequenzen; in minifiziertem
  JavaScript kommen die vor, und der Code kommt zerstückelt an.
- **Das Skript gehört ans Ende des Body und darf kein Modul sein.** Über
  `file://` verweigert der Browser Module; ein klassisches Skript im Kopf
  läuft dagegen los, bevor es den Container gibt, in den React zeichnet.
