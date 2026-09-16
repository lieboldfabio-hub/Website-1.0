const U = process.env.U || "http://127.0.0.1:4180";
/*
  Prüft den Vorschau-Bau — den, der im Artefakt liegt und den man ohne Server
  öffnet.

  `pruefen.mjs` taugt dafür nicht: der Vorschau-Bau tauscht den Router
  (HashRouter statt BrowserRouter), und dort sucht die Hauptprüfung
  `href="/ausstellung"`, findet aber `href="#/ausstellung"`. Das ist kein
  Mangel des Baus, sondern ein anderer Prüfgegenstand — hier wird jeder Weg
  hinter dem `#` einzeln angesteuert.

  Was dabei auffallen soll: eine Unterseite, die nur eine weiße Fläche liefert,
  weil der Hash nicht aufgelöst wird oder ein Pfad ins Leere zeigt. Über
  `file://` und im Artefakt gibt es keine Umleitung, die das auffängt.

  Aufruf:  npx vite preview --outDir dist-vorschau --port 4180
           node werkzeuge/vorschau.mjs
*/
import pw from "/opt/node22/lib/node_modules/playwright/index.js";
const { chromium } = pw;

const browser = await chromium.launch();
const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
const seite = await ctx.newPage();

const meckern = [];
seite.on("console", (m) => { if (m.type() === "error") meckern.push(m.text()); });
seite.on("pageerror", (e) => meckern.push(String(e)));

await seite.goto(U + "/", { waitUntil: "networkidle" });

/* Die Wege kommen aus dem Dokument selbst, nicht aus einer getippten Liste —
   eine neue Seite wird so automatisch mitgeprüft. */
const wege = await seite.evaluate(() =>
  [...new Set([...document.querySelectorAll("a[href]")]
    .map((a) => a.getAttribute("href"))
    .filter((h) => h && h.startsWith("#/")))]);

let fehler = 0;
console.log(`${wege.length} Adressen hinter dem #`);

for (const weg of wege) {
  await seite.goto(U + "/" + weg, { waitUntil: "networkidle" });
  const b = await seite.evaluate(() => {
    const h = document.querySelectorAll("h1");
    return { anzahl: h.length, text: h[0]?.textContent?.trim().slice(0, 44) ?? "" };
  });
  const ok = b.anzahl === 1 && b.text.length > 3;
  if (!ok) fehler++;
  console.log(`${ok ? "✓" : "✗"} ${weg.padEnd(26)} H1: ${b.anzahl} — „${b.text}"`);
}

/* Ein echter Klick, nicht nur ein direkter Aufruf: der Router muss die
   Adresse auch aus der Seite heraus wechseln können. */
await seite.goto(U + "/", { waitUntil: "networkidle" });
await seite.click('.hauptmenue a[href="#/ausstellung"]');
await seite.waitForTimeout(400);
const nach = await seite.evaluate(() => ({ hash: location.hash, y: Math.round(scrollY) }));
const klickOk = nach.hash === "#/ausstellung" && nach.y === 0;
if (!klickOk) fehler++;
console.log(`${klickOk ? "✓" : "✗"} Menüklick → ${nach.hash}, oben bei ${nach.y}`);

await browser.close();

if (meckern.length) { console.log(`✗ ${meckern.length} Konsolenfehler: ${meckern[0]}`); fehler++; }
else console.log("✓ Keine Fehler in der Konsole");

console.log(fehler ? `\n${fehler} Beanstandung(en).` : "\n✓ Alle Wege des Vorschau-Baus tragen.");
process.exit(fehler ? 1 : 0);
