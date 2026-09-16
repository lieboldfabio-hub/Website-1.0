/*
  Baut die ganze Seite in **eine** HTML-Datei.

  Wofür: eine Vorführung beim Kunden, die ohne Internet auskommt. Doppelklick,
  Browser auf, fertig — kein Server, kein WLAN, keine fremde Adresse in der
  Adresszeile.

  Drei Dinge müssen dafür anders sein als beim Livebau:

  1. **Kein ES-Modul.** Über `file://` verweigert der Browser Module, weil
     ihnen ein Origin fehlt. Der Bau läuft deshalb als `iife`.
  2. **Alles eingebettet.** Schriften und Bilder werden zu data-URIs,
     Stylesheet und Skript wandern in die HTML. Übrig bleibt eine Datei.
  3. **Adressen hinter dem #.** Ohne Server gibt es keine Umleitung auf
     index.html, also übernimmt der HashRouter (VITE_VORSCHAU=1).

  Aufruf:  node werkzeuge/eine-datei.mjs
  Ergebnis: vorfuehrung/Marion-Sens-Website.html
*/
import { build } from "vite";
import react from "@vitejs/plugin-react";
import { readFile, writeFile, mkdir, rm } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const wurzel = join(dirname(fileURLToPath(import.meta.url)), "..");
const bau = join(wurzel, ".einzeldatei-bau");
const ziel = join(wurzel, "vorfuehrung");

process.env.VITE_VORSCHAU = "1";

await build({
  root: wurzel,
  base: "./",
  plugins: [react()],
  logLevel: "warn",
  build: {
    outDir: bau,
    emptyOutDir: true,
    cssCodeSplit: false,
    // Alles unter 50 MB wird eingebettet — also alles.
    assetsInlineLimit: 50 * 1024 * 1024,
    rollupOptions: {
      output: { format: "iife", inlineDynamicImports: true, entryFileNames: "seite.js" },
    },
  },
});

let html = await readFile(join(bau, "index.html"), "utf8");

/*
  Einsetzen, aber mit einer Funktion als Ersatz.

  `String.replace` mit einem String deutet `$&`, `$\'` und `` $` `` als
  Sondersequenzen — in 237 kB minifiziertem JavaScript kommen die vor, und der
  eingesetzte Code käme zerstückelt an. Mit einer Funktion gibt es keine
  Ersetzung im Ersatz. (Genau daran ist dieses Skript beim ersten Versuch
  gescheitert: „missing ) after argument list".)
*/
const einsetzen = (html, muster, bauen) => {
  const treffer = html.match(muster);
  return treffer ? { html: html.replace(muster, () => bauen(treffer)), datei: treffer[1] } : { html, datei: null };
};

const cssTreffer = html.match(/<link rel="stylesheet"[^>]*href="\.\/([^"]+)"[^>]*>/);
if (cssTreffer) {
  const inhalt = await readFile(join(bau, cssTreffer[1]), "utf8");
  html = html.replace(cssTreffer[0], () => `<style>\n${inhalt}\n</style>`);
}

/*
  Alle Skripte mit `src`, nicht nur das erste — und **ohne** `type="module"`:
  über `file://` verweigert der Browser Module, weil ihnen ein Origin fehlt.

  Sie wandern dabei ans Ende des Body. Ein Modul wird vom Browser von selbst
  zurückgestellt und läuft erst, wenn das Dokument steht; ein klassisches
  Skript läuft sofort. Bliebe es im Kopf, liefe React los, bevor es den
  Container gibt, in den es zeichnen soll — „Target container is not a DOM
  element".
*/
const skripte = [];
for (const treffer of [...html.matchAll(/<script[^>]*\bsrc="\.\/([^"]+)"[^>]*>\s*<\/script>/g)]) {
  const inhalt = await readFile(join(bau, treffer[1]), "utf8");
  // `</script>` im Code würde das Element vorzeitig schließen.
  skripte.push(inhalt.replace(/<\/script>/gi, "<\\/script>"));
  html = html.replace(treffer[0], () => "");
}
if (skripte.length) {
  const block = skripte.map((s) => `<script>\n${s}\n</script>`).join("\n");
  html = html.includes("</body>")
    ? html.replace("</body>", () => `${block}\n</body>`)
    : html + block;
}

/* Die Vorladung zeigt auf eine Datei, die es nicht mehr gibt — die Schrift
   steckt jetzt im Stylesheet. */
html = html.replace(/<link rel="preload"[^>]*>\s*/g, "");

await mkdir(ziel, { recursive: true });
const datei = join(ziel, "Marion-Sens-Website.html");
await writeFile(datei, html);
await rm(bau, { recursive: true, force: true });

const groesse = (html.length / 1024 / 1024).toFixed(2);
console.log(`✓ ${datei}`);
console.log(`  ${groesse} MB, eine Datei, läuft ohne Server und ohne Internet.`);
/*
  Schlusskontrolle an der Seitenstruktur, nicht am Text: der eingebettete Code
  enthält selbst Zeichenfolgen wie `src="./seite.js"`, und eine Textsuche
  würde daran hängenbleiben. Gezählt wird, was der Browser als Element sieht.
*/
const offeneVerweise =
  [...html.matchAll(/<script[^>]*\bsrc=/g)].length +
  [...html.matchAll(/<link[^>]*\brel="(stylesheet|preload)"/g)].length;
if (offeneVerweise > 0) {
  console.log(`✗ ${offeneVerweise} Verweis(e) zeigen noch nach außen — die Datei ist nicht eigenständig.`);
  process.exit(1);
}
