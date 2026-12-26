# Rezepte: LiVault erweitern

Diese Datei ist für alle, die LiVault erweitern wollen, **Mensch oder KI**. Jedes Rezept listet die
Stellen, die ein Vorhaben berührt, und nennt zu jeder den Test, der es meldet, wenn sie vergessen
wird. Dort, wo **niemand** es meldet, steht das ausdrücklich: Diese Stellen muss man selbst gegen
laufen bzw. an die Handprüfliste (`KI-Anleitung.md`, Abschnitt „Prüfen") hängen. Einzelheiten zum
Aufbau: [`app/TECHNICAL_OVERVIEW.md`](../app/TECHNICAL_OVERVIEW.md) (Server),
[`app-desktop/README.md`](../app-desktop/README.md) (Clients),
[`clients/core/README.md`](../clients/core/README.md) (Client-Kern). Der Ausweg „Wo Dokument und
Code sich widersprechen, gilt der Code" gilt auch hier; berichtige dann das Rezept.

Grundregeln für alle Rezepte:

- **Erst die Regeln aus `CLAUDE.md` lesen.** Sie sind für alle Mitwirkenden verbindlich, nicht nur
  für eine bestimmte KI. Die wichtigsten Gründe stehen nochmal in `KI-Anleitung.md`.
- Server-Tests niemals aus dem eigenen Arbeitsverzeichnis mit echten Daten laufen lassen, wenn
  Sicherungs-Routen beteiligt sind: Die Tests isolieren Datenbank und Ordner selbst (`app/server/__tests__/helpers.ts`,
  `clients/core/test/helpers/server.ts`). Wer eigene Aufrufe schreibt, setzt alle vier
  `LIVAULT_*`-Variablen, nicht nur die für die Datenbank.
- Oberflächliche Stellen in `app/src/shared/` bleiben frei von allem außer React — sie werden von
  Web-App **und** Desktop- und Android-App mitgebaut. Farben nur als Tokens aus `themes.css`.
- Am Ende die Prüfauswahl (letzter Abschnitt) laufen lassen; bei KI: `npm test`, `tsc` und `eslint`
  **grün** ist der Fußboden, nicht der Nachweis.

## 1. Welches Rezept passt?

| Ich will … | Rezept | Berührt vor allem |
|---|---|---|
| ein neues Feld an einer Lizenz | 2 | Server-Feldliste, Migration, CSV, Client-Kern, Formulare beider Apps |
| ein drittes (oder viertes) Design | 3 | `shared/design.ts`, `themes.css`, `DESIGNS` im Server |
| eine Servereinstellung oder -route | 4 | `settings.ts`, Route, Web-Einstellungsseite |
| eine App-Einstellung (Gerät, nicht Konto) | 5 | Client-Kern, Rust-Sicherung, `SettingsDialog` |
| ein natives Kommando in den Apps | 6 | Rust, Brücke, capabilities, Android-Plugin |

---

## 2. Neues Lizenzfeld

Beispiel: ein Textfeld **Kostenstelle** (Spaltenname `cost_center`, Anzeige „Kostenstelle"). Text ohne
eigene Regeln ist der einfachste Fall. Zahlen und Datumsangaben brauchen zusätzlich die
Normalisierung in Server wie Kern (siehe `price_cents`, `purchase_date`), die Reihenfolge bleibt
gleich. Alle Stellen, in der Reihenfolge, in der sie zu bearbeiten sind:

| # | Datei | Was |
|---|---|---|
| 1 | `app/server/sync/licensing.ts` | Spaltenname in `LICENSE_FIELDS`; Wertebereinigung in `deriveFieldValues`; Zeile in `auditFields` (deutsch, für das Audit-Log) |
| 2 | `app/server/database.ts` | Migration: Spalte mit passendem Typ (`TEXT`/`INTEGER`) anlegen |
| 3 | `app/server/routes/csv.ts` | Zeile in `IMPORT_TEXT_FIELDS`** und in `EXPORT_COLUMNS` (deutsche Spaltentitel) |
| 4 | `app/src/lib/import-fields.ts` | Zeile in `IMPORT_FIELDS` mit einordnenden Kurz-Unternamen (`aliases`) |
| 5 | `clients/core/src/types.ts` | Spaltenname in `ADDED_FIELDS` (nie in die feste Liste, siehe unten) |
| 6 | `app-desktop/src-tauri/src/schema.sql` | Spalte in der Tabelle `licenses` (muss zu `clients/core/src/schema.ts` passen) |
| 7 | `app-desktop/src-tauri/src/backup.rs` | Spalte in `NEWER_FIELDS` des Tests, Zählwert `before + n` und die Zahl der Spalten erhöhen |
| 8 | `app/src/types/index.ts` und `app/src/shared/visuals.ts` | Feld am Typ nachreichen |
| 9 | `app/src/shared/LicenseSheet.tsx` | Anzeige in der Leseansicht (`add(...)` in der gewünschten Reihenfolge) |
| 10 | `app/src/components/LicenseDialog.tsx` und `app-desktop/src/components/LicenseDialog.tsx` | Eingabe im Formular, ggf. Abschnitt in `SECTIONS` der App-Fassung |
| 11 | `app-desktop/src/lib/labels.ts` | Deutscher Name fürs Formular und die Konfliktliste (`FIELD_LABELS`) |
| 12 | Zählungen in Tests nachziehen | `clients/core/test/harness.test.ts`, `app/server/__tests__/web-api-regressions.test.ts` (CSV-Spalten), ggf. eigene Tests für Anzeige und Formular |

\** `IMPORT_TEXT_FIELDS` wird beim CSV-Import von der Spaltenzuordnung des Dialogs befeuert:
steht der Feldname dort nicht, verliert der Import den Wert **still** (siehe Tabelle unten).

**Was ein vergessener Schritt auslöst** (an einer Projektkopie nachgeprüft, Stand 0.8.0/1.10.0):

| Vergessen | Wer es merkt |
|---|---|
| 1a (`LICENSE_FIELDS`) | Zähltests: `LICENSE_FIELDS > has the 28 server fields` (Kern) und `matches app/server/sync/licensing.ts in length and order` |
| 1b (Wertebereinigung) | **niemand** — der Rohwert landet unberufen im Eintrag; bewusst eine Regel schreiben und testen |
| 1c (Audit-Feldliste) | **niemand** — das Audit-Log verschweigt Änderungen am Feld |
| 2 (Migration) | Server-, Kern- und App-Tests: beim Pull fehlt die Spalte |
| 3, Import (`IMPORT_TEXT_FIELDS`) | **niemand** — der CSV-Import verliert den Wert still |
| 3, Export / 4 (Importdialog) | Server-Test (CSV-Spaltentest bzw. `license-fields.test.ts > CSV > exports and imports the new fields unchanged`) |
| 5 (Kern-Typen) | Kern-, App- und Server-Tests schlagen **gleichzeitig** fehl, dazu `tsc` beider Apps |
| 6 (`schema.sql`) | `app-desktop/test/schema.test.ts > schema.sql > has the same tables and indexes as the client core` |
| 7 (`NEWER_FIELDS`) | **niemand** — die Sicherungstests laufen ohne das neue Feld durch und prüfen es dann nicht |
| 8 (Web-Typen) | `tsc` (auch in der App, weil beide dieselben Quelldateien nutzen) |
| 9 (Anzeige) | **niemand** — das Feld ist nie zu sehen; die Handprüfliste hat es |
| 10 (Formulare) | **niemand** — das Feld ließe sich nirgends eintippen; die Handprüfliste hat es |
| 11 (Labels) | `tsc` der App (`FIELD_LABELS` ist vollständig typisiert) |
| Zähltests nicht angepasst | die Zähltests schlagen fehl (gewollt — sie fangen ein vergessenes Stück vorher ab) |

**Warum der Kern zwei Feldlisten hat:** `LICENSE_FIELDS` baut die lokale Tabelle und die Formulare,
`ADDED_FIELDS` ist die Menge, die ältere Server nicht kennen. Der Pull meldet `license_fields`: die
Apps senden nur, was der Server kennt, und merken es sich, sobald er es kann. **Neue Felder gehören
immer in `ADDED_FIELDS`**, sonst schlagen die Feld-Tests der Kerns fehl.

---

## 3. Ein neues Design

Beispiel: ein drittes Design „Slate". **Regeln:** [`design-system/LiVault/MASTER.md`](../design-system/LiVault/MASTER.md)
(Farbtafeln, Fließtextgrößen, Fokus, Größen von Bedienflächen am Handy), Farben nur als Tokens.

| # | Datei | Was |
|---|---|---|
| 1 | `app/src/shared/design.ts` | Kennung in den Typ, Beschreibung in `DESIGNS` (beides ein Eintrag reicht, `isDesign` folgt der Liste) |
| 2 | `app/src/shared/themes.css` | Token-Block `:root[data-design='slate']` (`--lv-*`, Schrift) mit Werten aus dem Design-System |
| 3 | `app/src/index.css` | shadcn-Tokens für das neue Design (`--primary`, `--border`, `--ring`, …); gilt nur für die Web-App, die Apps binden nur `themes.css` ein |
| 4 | `app/server/routes/profile.ts` | Kennung in `DESIGNS` (der Server lehnt Unbekanntes an dieser Stelle ab) |
| 5 | Ansicht prüfen | Liste, Leseeite, Formular und Telefonbreite in **beiden** bisherigen und dem neuen Design beieinander |

**Wer es meldet, wenn es vergessen wird:** der Web-API-Test `design per user` (`web-api-regressions.test.ts`)
merkt nur eine fehlende Kennung im `DESIGNS`-Array, nichts Sonstiges. Schritt 1 ohne 4 meldet der
API-Test (400 beim Speichern), umgekehrt **niemand** — die Auswahl bietet das Design dann an, die
Oberfläche aber baut es nicht. `app-desktop/test/visuals.test.ts` hält die geteilten Ansichten
nur formell in beiden Fassungen. Die Bewertung der Anzeige ist Handarbeit (Handprüfliste).

---

## 4. Neue Servereinstellung oder -route

Beispiel: eine Frist, nach wie vielen Tagen ohne Kontakt ein Gerät ausgespart wird. **Regeln** (aus
`CLAUDE.md`): `index.ts` startet nur, `app.ts` enthält Middleware und Router. Neue Routen gehören
nach `routes/` (Web-API) oder `sync/` (Geräte-API) und tragen den vollen Pfad (`/api/...`) und ihre
eigene Rechteprüfung, niemals `router.use(authenticateToken)` — sonst fängt der Router auch
Anmeldung und Geräte-Sync ab. `duplicatesRouter` gehört vor `licensesRouter` (`/duplicates` passt
auf `/:id`).

| # | Datei | Was |
|---|---|---|
| 1 | `app/server/settings.ts` | Wert als `key/value`-Zeile der Tabelle `settings` anlegen (get/set/Default) |
| 2 | `app/server/routes/…` | Route mit vollen Pfad und Rechteprüfung; je Route `checkPermission`/`requireAdmin` passend |
| 3 | `app/src/components/settings/…` und `app/src/lib/api.ts` | Bedienung und Aufruf in der Weboberfläche |
| 4 | `app/server/__tests__/…` | Test anhand `helpers.ts` (setzt alle vier Datenpfade selbst); Fehlerpfad (401, 403, 400) mit testen |

Das gleiche Muster für eine **Geräte-API**: `sync/`-Router, authentifiziert mit Geräte-Token. Fehlende
Anmeldung oder Erlaubnis wird wie überall mit **401/403** beantwortet. **410 mit `code: "device_wipe"`
niemals dafür verwenden:** Die Apps löschen daraufhin die Serverdaten. Diese Antwort gibt es nur für ein
entferntes Gerät oder ein gelöschtes Konto. Änderungen an Freigaben, Sichtbarkeit, Gruppen
oder Adminrechten nur in `withAccessTracking` (`sync/access.ts`), sonst behalten Geräte entzogene
Einträge, bis der nächste volle Abgleich kommt.

**Wer es meldet, wenn es vergessen wird:** Routen ohne Rechteprüfung schlagen in den Rechte-Tests
`acl.test.ts`/`privilege-escalation.test.ts` an, je nachdem, was sie lesefreigeben. Die Einstellung
ohne Zeile in `settings.ts` hat keinen Test — der Wert liefe dann direkt in der Route. Beide
Fälle stehen in der Handprüfliste, wenn der Test nachreicht.

---

## 5. Neue Einstellung in den Apps

Beispiel: ein Grenzwert, nach dessen Ablauf die App eine Sicherung anmahnt. Die
Einstellung gehört **zum Gerät**, nicht zum Konto: Der Schlüssel liegt in `sync_state`, und
`EXPORTED_SETTINGS` in `app-desktop/src-tauri/src/backup.rs` entscheidet, ob eine Sicherung ihn mitnimmt.

| # | Datei | Was |
|---|---|---|
| 1 | `app-desktop/src/lib/settings.ts` | `getX/setX` über `sync_state` (siehe dort: Auto-Sync, Design, letzte Sicherung als Muster) |
| 2 | `app-desktop/src-tauri/src/backup.rs` | **Bewusst abwägen:** gehört die Einstellung in `EXPORTED_SETTINGS` (mit den Einträgen in Sicherungen) oder in `DEVICE_SETTINGS` (auf dem Gerät bleibt)? **Im Zweifel: `DEVICE_SETTINGS`.** Nie Schlüssel, die Servereinträge kennzeichnen (`expiry_notice_hidden` u. a.) exportieren |
| 3 | `app-desktop/test/settings.test.ts` | Vorgabewert, Roundtrip, ungültige Werte |
| 4 | `app-desktop/src/components/SettingsDialog.tsx` | Bedienung; der Test `settings.test.ts` deckt nur den Speicher ab, nicht die Ansicht |

**Wer es meldet, wenn es vergessen wird:** fehlt der Eintrag in der Sicherung, **meldet ihn kein
Test** — der Schlüssel würde still von der Sicherung ausgespart oder gerettet. Für die Trennung
steht in `backup.rs` und dem Test für die Sicherungsformate jeweils ein Kommentar. Bei Schritt 3
sind die Rust-Tests in `backup.rs` die Kontrolle für die Sicherungsformate,
`settings.test.ts` die für die Bedienung der Ansicht.

---

## 6. Ein natives Kommando in den Apps

Beispiel: „In den Downloads-Ordner kopieren" für einen Anhang (Muster im Code: `fs.rs`, `save_attachment_as`).

| # | Datei | Was |
|---|---|---|
| 1 | `app-desktop/src-tauri/src/…` | Kommando bauen, **einzige Quelle für Geheimnisse: `secrets.rs`**; Kennwort/Passphrase nicht in Log, Dateinamen oder Argumente |
| 2 | `app-desktop/src-tauri/src/lib.rs` | Eine Zeile in `generate_handler![…]` |
| 3 | `app-desktop/src-tauri/capabilities/default.json` | Rechte prüfen — Tauri erlaubt nur erlaubte Kommandos und Erlaubnisse |
| 4 | `app-desktop/src/lib/tauri.ts` bzw. `bridge.ts` | Aufruf über `tauriInvoke` |
| 5 | **Nur mobil:** `OWN_DIALOGS` in `app-desktop/src/lib/tauri.ts` | Öffnet das Kommando am Gerät die Dateiauswahl oder den Browser**, den Namen in `OWN_DIALOGS` eintragen, sonst sperrt „Sofort beim Verlassen" die App mitten im Vorgang |
| 6 | **Nur Android:** `app-desktop/src-tauri/plugins/livault-android/` | Was der Schlüsselbund, ein Dateidialog oder HTTPS auf Android kann, steht im Kotlin-Plugin, nicht in `fs.rs` |
| 7 | `cargo test` und `npx vitest run` | Beide Ebenen einzeln prüfen — Rust-Tests sind reine Logik, die Anzeige im Fenster ist Handarbeit |

\** Auch ein `<a href>` und ein `<input type=file>` lösen den Vorgang ohne Tauri-Kommando aus
(ein `onClick`-Hinweis in `tauri.ts` fängt sie ab); das ist gewollt und nur dort zu sehen.

---

## 7. Prüfen (für alle Rezepte)

```sh
cd app          && npm test && npm run typecheck:server && npx eslint . && npm run build
cd clients/core && npm test && npm run typecheck
cd app-desktop  && npx vitest run && npm run check && cd src-tauri && cargo test
```

Der `clients/core`-Testsatz startet den **echten** Server aus `app/` über HTTP (Hilfsprogramm
`clients/core/test/helpers/server.ts`) — `app` braucht dort installierte Abhängigkeiten.

Danach, bevor etwas behauptet wird, was nur auf dem Bildschirm zu sehen ist (beide Designs, die
Desktop-App, die Breite am Handy):

| Ansicht | Wie ansehen |
|---|---|
| Web-App | `cd app && npm run dev` und im Browser: Liste, Leseseite, Formular, in **beiden** Designs (`Einstellungen`), schmal und breit |
| Desktop-App | `cd app-desktop && npx tauri dev` (Linux-Fenster); am Handy die Breite im DevTools-Emulator nachbauen |

Wie bei Spruce gilt: „Build grün" heißt nicht „sieht richtig aus". Eine KI soll am Ende offen
sagen, was sie nur angesehen hat und was ein Mensch noch prüft.
