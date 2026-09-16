const U = process.env.U || "http://127.0.0.1:4173";
/*
  Sitzt jede Karte des Rundgangs ganz in der Bühne, und ist alles darauf
  wirklich zu sehen?

  Zwei Fehler soll dieses Werkzeug fangen, beide schon einmal passiert:

  1. **Die Karte wächst über die Bühne hinaus.** Sie hängt an `top: 50%` und
     zieht sich um ihre halbe Höhe zurück. Stand dort eine feste Zahl und die
     Karte wuchs — auf Touchgeräten stand ihr Textfeld dauerhaft offen —,
     blieb die Mitte stehen und alles darunter lief unten aus dem Bild. Auf
     einem Tablet war deshalb nur der obere Teil jeder Karte zu sehen.
  2. **Das Aufdeckfeld verdeckt die Überschrift.** Es lag über der ganzen
     unteren Kartenhälfte, und genau dort steht der Titel. Beim Zeigen
     verschwand also das, was sagt, worum es geht.

  Gemessen wird an vier Punkten der Drehung, auf Zeiger- und auf
  Touchgeräten, plus der Zeigerfall auf dem Desktop.

  Aufruf:  node werkzeuge/karten.mjs     (Vorschau muss laufen)
*/
import pw from "/opt/node22/lib/node_modules/playwright/index.js";
const { chromium } = pw;

const browser = await chromium.launch();
let fehler = 0;

/* An welche Stelle des hohen Abschnitts wird gescrollt? */
async function abschnittVon(seite) {
  await seite.addStyleTag({ content: "html{scroll-behavior:auto !important}" });
  return seite.evaluate(() => {
    const e = document.querySelector(".buehne-abschnitt");
    return { oben: e.getBoundingClientRect().top + scrollY, hoehe: e.offsetHeight };
  });
}
const zweiBilder = (seite) =>
  seite.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));

/* ---------- 1. Sitz und Sichtbarkeit auf vier Geräten ------------------ */

const faelle = [
  { name: "iPad quer",    w: 1366, h: 1024, touch: true },
  { name: "iPad hoch",    w: 1024, h: 1366, touch: true },
  { name: "Laptop flach", w: 1280, h: 720,  touch: false },
  { name: "Desktop",      w: 1920, h: 1080, touch: false },
];

for (const f of faelle) {
  const ctx = await browser.newContext({
    viewport: { width: f.w, height: f.h },
    hasTouch: f.touch,
    deviceScaleFactor: 1,
  });
  const seite = await ctx.newPage();
  await seite.goto(U + "/ausstellung", { waitUntil: "networkidle" });
  const abschnitt = await abschnittVon(seite);
  const hoverNone = await seite.evaluate(() => matchMedia("(hover: none)").matches);

  for (const anteil of [0.05, 0.35, 0.65, 0.95]) {
    await seite.evaluate((y) => scrollTo(0, y), abschnitt.oben + abschnitt.hoehe * anteil);
    await zweiBilder(seite);

    const befund = await seite.evaluate(() => {
      const buehne = document.querySelector(".rundgang .buehne").getBoundingClientRect();
      const raus = [], verdeckt = [];

      /*
        Steht diese Karte dem Betrachter zugewandt?

        Nicht an der Breite ablesbar: eine gedrehte Karte, die durch die
        Perspektive näher steht, wird vergrößert und ist dann breiter als eine
        frontale weiter hinten. Also der Winkel selbst — die Drehung des
        Kreises aus seiner Matrix, plus der feste Winkel, mit dem die Karte
        darauf steht.
      */
      const kreis = document.querySelector(".rundgang-kreis");
      const m = new DOMMatrixReadOnly(getComputedStyle(kreis).transform);
      const kreisWinkel = (Math.atan2(-m.m13, m.m11) * 180) / Math.PI;
      const anzahl = parseFloat(getComputedStyle(kreis).getPropertyValue("--stationen")) || 7;
      const frontal = (k) => {
        const i = parseFloat(getComputedStyle(k).getPropertyValue("--i")) || 0;
        const w = ((((kreisWinkel + (i * 360) / anzahl) % 360) + 540) % 360) - 180;
        return Math.abs(w) < 12;
      };

      document.querySelectorAll(".rundgang-karte").forEach((k, i) => {
        const r = k.getBoundingClientRect();
        if (r.width < 80) return;          // steht seitlich, nicht beurteilbar
        const nr = i + 1;

        if (r.top < buehne.top - 2 || r.bottom > buehne.bottom + 2) {
          raus.push(`${nr}: ${Math.round(r.top - buehne.top)}/${Math.round(r.bottom - buehne.bottom)}px`);
        }

        const tafel = k.querySelector(".karte-tafel");
        const offen = tafel && getComputedStyle(tafel).opacity === "1";

        /*
          Ob etwas über die Kartenkante hinausragt, lässt sich an jeder Karte
          messen: Karte und Inhalt sind gleich gedreht, ihre Rechtecke sind
          untereinander vergleichbar.
        */
        for (const [was, el] of [
          ["Titel", k.querySelector("h2")],
          ["Nummer", k.querySelector(".karte-nummer")],
          ["Zeichnung", k.querySelector(".karte-blatt")],
          ...(offen ? [["Absatz", tafel.querySelector("p")], ["Knopf", tafel.querySelector("a")]] : []),
        ]) {
          if (!el) continue;
          const e = el.getBoundingClientRect();
          if (e.height < 2) { verdeckt.push(`${nr}: ${was} ohne Höhe`); continue; }
          if (e.bottom > r.bottom + 1 || e.top < r.top - 1) verdeckt.push(`${nr}: ${was} ragt hinaus`);
        }

        /*
          Ob etwas *verdeckt* ist, dagegen nur an der frontalen Karte. Bei
          einer schräg stehenden liefert `getBoundingClientRect` das
          achsenparallele Hüllrechteck der perspektivischen Projektion; zwei
          davon überlappen sich zwangsläufig, ohne dass im Bild irgendetwas
          verdeckt wäre. Gefragt wird deshalb der Treffertest, der die
          tatsächliche Darstellung befragt statt Zahlen zu vergleichen.
        */
        if (offen && frontal(k)) {
          for (const [was, el] of [["Titel", k.querySelector("h2")], ["Nummer", k.querySelector(".karte-nummer")]]) {
            const e = el.getBoundingClientRect();
            const treffer = document.elementFromPoint(e.x + Math.min(e.width / 2, 40), e.y + e.height / 2);
            if (treffer && !el.contains(treffer) && treffer !== el) {
              verdeckt.push(`${nr}: ${was} verdeckt von .${treffer.className || treffer.tagName}`);
            }
          }
        }
      });
      return { raus, verdeckt };
    });

    const marke = `${f.name} (hover:none=${hoverNone}) bei ${String(Math.round(anteil * 100)).padStart(2)}%`;
    if (befund.raus.length || befund.verdeckt.length) {
      fehler++;
      console.log(`✗ ${marke}`);
      if (befund.raus.length) console.log(`    aus der Bühne: ${befund.raus.join(" · ")}`);
      if (befund.verdeckt.length) console.log(`    nicht zu sehen: ${[...new Set(befund.verdeckt)].join(" · ")}`);
    } else {
      console.log(`✓ ${marke}`);
    }
  }
  await ctx.close();
}

/* ---------- 2. Der Zeigerfall ------------------------------------------ */

{
  const ctx = await browser.newContext({ viewport: { width: 1600, height: 1000 } });
  const seite = await ctx.newPage();
  await seite.goto(U + "/ausstellung", { waitUntil: "networkidle" });
  const abschnitt = await abschnittVon(seite);

  for (const anteil of [0.1, 0.4, 0.7]) {
    await seite.evaluate((y) => scrollTo(0, y), abschnitt.oben + abschnitt.hoehe * anteil);
    await zweiBilder(seite);

    const mitte = await seite.evaluate(() => {
      let best = null;
      document.querySelectorAll(".rundgang-karte").forEach((k) => {
        const r = k.getBoundingClientRect();
        if (!best || r.width > best.width) best = { width: r.width, x: r.x + r.width / 2, y: r.y + r.height / 2 };
      });
      return best;
    });
    await seite.mouse.move(mitte.x, mitte.y);
    await seite.waitForTimeout(420);

    const befund = await seite.evaluate(() => {
      const k = [...document.querySelectorAll(".rundgang-karte")].sort(
        (a, b) => b.getBoundingClientRect().width - a.getBoundingClientRect().width)[0];
      const t = k.querySelector(".karte-tafel");
      if (getComputedStyle(t).opacity !== "1") return { offen: false };
      const kr = k.getBoundingClientRect(), tr = t.getBoundingClientRect();
      const h2 = k.querySelector("h2").getBoundingClientRect();
      const p = t.querySelector("p").getBoundingClientRect();
      const knopf = t.querySelector("a").getBoundingClientRect();
      return {
        offen: true,
        // Echte Überlappung der Rechtecke, nicht nur "endet weiter unten".
        titelVerdeckt: h2.top < tr.bottom - 4 && h2.bottom > tr.top + 4,
        absatzRaus: p.top < kr.top - 1 || p.bottom > kr.bottom + 1,
        knopfRaus: knopf.bottom > kr.bottom + 1,
        titel: k.querySelector("h2").textContent.slice(0, 34),
      };
    });

    const p = String(Math.round(anteil * 100)).padStart(2);
    if (!befund.offen) {
      console.log(`✗ Zeigen bei ${p}%: das Feld öffnet nicht`);
      fehler++;
      continue;
    }
    const schlecht = befund.titelVerdeckt || befund.absatzRaus || befund.knopfRaus;
    if (schlecht) fehler++;
    console.log(
      `${schlecht ? "✗" : "✓"} Zeigen bei ${p}% „${befund.titel}…" — ` +
      `Titel verdeckt: ${befund.titelVerdeckt}, Absatz raus: ${befund.absatzRaus}, Knopf raus: ${befund.knopfRaus}`,
    );
  }
  await ctx.close();
}

await browser.close();
console.log(
  fehler === 0
    ? "\n✓ Jede Karte sitzt ganz in der Bühne, nichts ist verdeckt."
    : `\n${fehler} Beanstandung(en).`,
);
process.exit(fehler === 0 ? 0 : 1);
