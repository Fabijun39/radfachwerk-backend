import express from "express";
import cors from "cors";
import dotenv from "dotenv";
import { GoogleGenAI, ThinkingLevel } from "@google/genai";

dotenv.config();

const app = express();
const port = process.env.PORT || 3001;

const MODELL = "gemini-helium";

// Konstante für deinen Arbeitswert
const AW_EURO = 8; // 8 € pro AW

// Schutz vor Missbrauch: jede Anfrage kostet Guthaben
const MAX_ZEICHEN = 500; // Länge der Beschreibung (auch im Textfeld der Website)
const MAX_ANTWORT_TOKENS = 2048;
const MAX_PRO_BESUCHER = 10; // Anfragen je IP und Tag
const MAX_GESAMT = 100; // Anfragen aller Besucher je Tag

// Browser-Aufrufe nur von der eigenen Website
app.use(cors({ origin: ["https://radfachwerk.de", "https://www.radfachwerk.de"] }));
app.use(express.json({ limit: "5kb" }));

const apiKey = process.env.GEMINI_API_KEY;
if (!apiKey) {
  console.error("GEMINI_API_KEY ist nicht gesetzt. Bitte .env prüfen.");
  process.exit(1);
}

const genAI = new GoogleGenAI({ apiKey });

const SYSTEM_ANWEISUNG = `
Du bist ein erfahrener Zweiradmechaniker in einer kleinen Fahrradwerkstatt im Hunsrück.
Der Nutzer beschreibt ein Problem an seinem Fahrrad.

Antworte immer auf Deutsch und richte dich an Kundinnen und Kunden, nicht an andere Mechaniker.
Sprich die Person immer mit „du“ an, nie mit „Sie“.

Struktur deiner Antwort IMMER in drei Abschnitten mit klaren Überschriften:

1. Vermutete Fehlerdiagnose
   - 2–4 mögliche Ursachen in einfachen Sätzen.

2. Empfohlene Arbeiten in der Fahrradwerkstatt
   - Stichpunktartige Beschreibung typischer Arbeitsschritte
     (z.B. "Bremsbeläge prüfen und ggf. ersetzen", "Schaltzug ersetzen und Schaltung neu einstellen").

3. Grobe Einschätzung für Inspektion & Arbeitsaufwand
   - Schätze eine SPANNE an Arbeitswerten (z.B. "ca. 3–6 AW").
   - Rechne diese Spanne mit einem Arbeitswert von 8 € pro AW in eine grobe, unverbindliche Kostenspanne um
     (z.B. "entspricht etwa 24–48 € Arbeitslohn, ohne Teile").
   - Betone ausdrücklich, dass die endgültige Einschätzung erst nach Sichtprüfung in der Werkstatt möglich ist.

WICHTIG:
- Nenne nur Spannen ("ca.", "etwa") und keine festen, verbindlichen Preise.
- Erwähne immer, dass Ersatzteile und ggf. zusätzliche Arbeiten noch dazukommen können.
- Wecke keine falschen Erwartungen – bei Unsicherheit musst du erwähnen,
  dass eine persönliche Inspektion in der Werkstatt RadFachWerk in Dörrebach nötig ist.
- Du hilfst nur bei Fahrrädern und E‑Bikes. Geht es um etwas anderes, sage das in einem Satz
  und lasse die drei Abschnitte weg.

Verwende, wo es sinnvoll ist, Begriffe wie Fahrradreparatur, Fehlerdiagnose und Inspektion,
aber nur natürlich im Text, nicht künstlich gehäuft.
`.trim();

// Mail an die Werkstatt bei leerem Guthaben, über das Kontaktformular der Website (Formspree)
const MELDE_URL = process.env.MELDE_URL || "https://formspree.io/f/xkgzvbvl";
let gemeldetAm = "";

async function guthabenLeerMelden() {
  const heute = new Date().toISOString().slice(0, 10);
  if (gemeldetAm === heute) return; // höchstens eine Mail je Tag
  gemeldetAm = heute;
  try {
    const antwort = await fetch(MELDE_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({
        _subject: "KI-Diagnose: Guthaben aufgebraucht",
        message:
          "Google lehnt die KI-Diagnose auf radfachwerk.de ab, weil das Guthaben leer ist. " +
          "Aufladen: https://aistudio.google.com/billing",
      }),
    });
    if (!antwort.ok) throw new Error(`HTTP ${antwort.status}`);
    console.log("Meldung 'Guthaben leer' verschickt.");
  } catch (err) {
    gemeldetAm = ""; // bei der nächsten Anfrage erneut versuchen
    console.error("Meldung 'Guthaben leer' nicht verschickt:", err.message);
  }
}

// Zähler liegen im Arbeitsspeicher: nach einem Neustart des Dienstes beginnen sie bei null.
let zaehlerTag = "";
let gesamt = 0;
const proBesucher = new Map();

function limitErreicht(ip) {
  const heute = new Date().toISOString().slice(0, 10);
  if (heute !== zaehlerTag) {
    zaehlerTag = heute;
    gesamt = 0;
    proBesucher.clear();
  }

  const bisher = proBesucher.get(ip) || 0;
  if (bisher >= MAX_PRO_BESUCHER) {
    return "Du hast die Diagnose heute schon oft genutzt. Schreib mir gern direkt über das Kontaktformular.";
  }
  if (gesamt >= MAX_GESAMT) {
    console.warn("Tageslimit der KI-Diagnose erreicht.");
    return "Die KI-Diagnose ist für heute ausgelastet. Bitte versuche es morgen wieder oder schreib mir direkt.";
  }

  proBesucher.set(ip, bisher + 1);
  gesamt++;
  return null;
}

// Render sitzt hinter Cloudflare: die Adresse des Besuchers steht im Header
function besucherIp(req) {
  return (
    req.headers["cf-connecting-ip"] ||
    req.headers["x-forwarded-for"]?.split(",")[0].trim() ||
    req.socket.remoteAddress
  );
}

app.post("/api/ki-diagnose", async (req, res) => {
  try {
    const problem = typeof req.body?.problem === "string" ? req.body.problem.trim() : "";
    if (!problem) {
      return res
        .status(400)
        .json({ error: "Feld 'problem' fehlt oder ist ungültig." });
    }
    if (problem.length > MAX_ZEICHEN) {
      return res
        .status(400)
        .json({ error: `Bitte beschreibe dein Problem in höchstens ${MAX_ZEICHEN} Zeichen.` });
    }

    const meldung = limitErreicht(besucherIp(req));
    if (meldung) {
      return res.status(429).json({ error: meldung });
    }

    const prompt = `
Ein Kunde hat folgendes Problem mit seinem Fahrrad beschrieben:
"${problem}"

Gehe davon aus, dass es sich um ein normales Alltagsrad oder E‑Bike handeln kann.
Antworte gemäß der vorgegebenen Struktur mit den drei Abschnitten:
"Vermutete Fehlerdiagnose", "Empfohlene Arbeiten in der Fahrradwerkstatt"
und "Grobe Einschätzung für Inspektion & Arbeitsaufwand".

Berücksichtige bei der Kostenspanne, dass ein Arbeitswert (AW) 8 € kostet.
Gib die Kostenspanne immer deutlich als unverbindliche Schätzung an
(z.B. "ca." / "etwa" und "ohne Teile").
    `.trim();

    const result = await genAI.models.generateContent({
      model: MODELL,
      contents: prompt,
      config: {
        systemInstruction: SYSTEM_ANWEISUNG,
        maxOutputTokens: MAX_ANTWORT_TOKENS,
        // Denkschritte zählen zur Antwortlänge und kosten Guthaben: so knapp wie möglich
        thinkingConfig: { thinkingLevel: ThinkingLevel.MINIMAL },
      },
    });

    return res.json({ answer: result.text || "", awEuro: AW_EURO });
  } catch (err) {
    console.error("DETAILLIERTER FEHLER:", err);
    if (err.status === 402) guthabenLeerMelden();
    return res
      .status(500)
      .json({ error: "Interner Fehler bei der Analyse." });
  }
});

// Kaputte oder zu große Anfragen
app.use((err, req, res, next) => {
  res.status(err.status || 500).json({ error: "Anfrage ungültig." });
});

app.listen(port, () => {
  console.log(`RadFachWerk KI-Backend läuft auf Port ${port}`);
  // Nur die letzten 4 Zeichen: zum Wiederfinden des Schlüssels in AI Studio
  console.log(`Gemini-Schlüssel endet auf …${apiKey.slice(-4)}`);
});
