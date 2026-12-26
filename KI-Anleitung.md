# KI-Anleitung: LiVault übernehmen und weiterentwickeln

Diese Datei ist der Einstieg für alle, die LiVault ohne Vorwissen weiterführen wollen, **Mensch
oder KI**. Danach weißt du, was das Projekt ist, wie man es baut und prüft, wo was liegt, was du
nicht brechen darfst und wie du die erste Änderung machst. Einzelheiten stehen in den verlinkten
Dokumenten. Wo Dokument und Code sich widersprechen, gilt der Code; berichtige dann das Dokument.

**Inhalt:** [In einer Minute](#1-in-einer-minute) · [Einrichten und prüfen](#2-einrichten-und-prüfen) ·
[Aufbau](#3-aufbau) · [Vier Ideen](#4-vier-ideen-die-man-verstanden-haben-muss) ·
[Regeln](#5-regeln-und-ihre-gründe) · [Erste Änderung](#6-die-erste-änderung) ·
[Prüfen](#7-prüfen) · [Offenes](#8-stand-grenzen-offene-punkte) ·
[Dokumente](#9-welches-dokument-wofür) · [Startauftrag für eine KI](#10-startauftrag-für-eine-ki) ·
[Lizenz](#11-lizenz-für-mitwirkende)

---

## 1. In einer Minute

LiVault ist ein **selbst gehosteter Lizenzverwalter**: Schlüssel, Ablaufdaten, Notizen und Anhänge
von Softwarelizenzen, mit Benutzern, Gruppen, Freigaben, 2FA, Erinnerungsmails, Audit-Log und
verschlüsseltem Backup. Es läuft im eigenen Netz; nichts geht zu einer Cloud.

| | |
|---|---|
| Server | Node 22, Express 5, SQLite (verschlüsselt, SQLCipher), als ES-Modul über `tsx` |
| Web-App | React 19, Vite, Tailwind; wird vom Server ausgeliefert |
| Client-Kern | TypeScript in `clients/core`: lokaler Speicher, Sync, Konflikte — von den Apps genutzt |
| Apps | Tauri 2 (Rust `src-tauri`), Linux (AppImage/deb), Windows (NSIS), Android |
| Tests | Vitest (alle drei Pakete), `cargo test` (Rust), `tsc`, ESLint |
| Sprache der Texte | Oberfläche, Handbücher, Commits deutsch; Bezeichner und Kommentare im Code englisch |
| Lizenz | GNU AGPL 3 (`AGPL-3.0-only`) |

**Bewusst nicht dabei:** Cloud-Anbindung, Telemetrie, automatisches Teilen von Lizenzdaten
über das Internet. Der Server gehört dem Betreiber; Daten liegen nur auf seinen Geräten.

## 2. Einrichten und prüfen

Du brauchst Linux oder macOS mit **Node.js 22 oder neuer** (20 stürzt mit der SQLite-Bibliothek
ab), für die Desktop-App Rust und die [Tauri-Systempakete](https://tauri.app/start/prerequisites/).
Alle Befehle laufen im Repository-Stamm bzw. je Paket:

```sh
(cd app          && npm ci && npm test && npm run typecheck:server && npx eslint . && npm run build)
(cd clients/core && npm ci && npm test && npm run typecheck)
(cd app-desktop  && npm ci && npx vitest run && npm run check && cd src-tauri && cargo test)
```

**Prüfe alles vor der ersten Änderung**, damit du später weißt, welcher Fehler von dir ist. Der
erste Lauf dauert ein paar Minuten; `app-desktop/src-tauri` kompiliert SQLCipher mit.

Für die Web-App mit API am Stück: `cd app && npm run dev` (API auf Port 3001, Vite mit Proxy auf
`/api`). Beim ersten Start entsteht eine leere Datenbank mit dem Konto `admin` / `admin123` —
sofort ändern. Desktop: `cd app-desktop && npx tauri dev`.

Die Kern-Tests (`clients/core`) starten den **echten Server** aus `app/` als eigenen `tsx`-Prozess
über HTTP; dort müssen die Abhängigkeiten installiert sein. Windows- und Android-Bauen brauchen
jeweils eigene Werkzeuge (Windows zusätzlich Visual-Studio-Build-Tools, NSIS; Android JDK 17 und
das Android-SDK) — der Ablauf steht in [`docs/BAUEN.md`](docs/BAUEN.md).

## 3. Aufbau

```
app/server            Express-API: routes/ (Web), sync/ (Geräte), mail/, offsite/, Datenbank und Backup
app/src               Web-App (React): components/, shared/ (geteilt mit den Apps), lib/, assets/handbooks/
clients/core          Plattformneutraler Kern: Speicher, Server-API, Sync, Konflikte, Anhänge
app-desktop           Tauri-App auf dem Kern: src/ (Oberfläche), src-tauri/ (Rust: Datenbank, Schlüssel, HTTP,
                      Backup, Update), test/ (Vitest)
Install               install.sh, update.sh, Paketbau (nur Server; baut aus app/ + Website/ + Install/)
Website               Landingpage (statisch, unabhängig vom Server betrieben)
docs                  BAUEN.md, ERWEITERN.md
design-system/…       Regeln der Oberfläche (Farben, Abstände, Bedienungsregeln)
```

Server und Clients haben **getrennte Versionen**: `app/package.json` für den Server,
`app-desktop/package.json` und `app-desktop/src-tauri/tauri.conf.json` für die Apps.

**Wo du suchst:**

| Thema | Ort |
|---|---|
| Lizenzfelder (Liste, CSV, Audit) | `app/server/sync/licensing.ts`, `app/server/routes/csv.ts`, Rezept 2 in `docs/ERWEITERN.md` |
| Rechte, Sichtbarkeit, Freigaben | `app/server/sync/acl.ts`, `app/server/sync/shares.ts`, `app/server/auth.ts` |
| Geräte-Sync, Änderungsprotokoll | `app/server/sync/routes.ts`, `sync/changelog.ts` |
| Datenbankdateien und Schlüssel | `app/server/db-file.ts`, `attachment-files.ts` (Anhänge), `backup-crypto.ts` (`.lvbackup`) |
| Erinnerungsmails | `app/server/mail/` |
| Geteilte Ansichten und Designs | `app/src/shared/` (Liste, Leseansicht, Restlaufzeit, Farben) |
| Client-Speicher und Sync | `clients/core/src/` |
| Lokale Datenbank, App-Schutz, NAS-Sicherung | `app-desktop/src-tauri/src/` (`db.rs`, `lock/`, `offsite/`) |
| Android-Teil (Keystore, HTTPS, Dateidialoge) | `app-desktop/src-tauri/plugins/livault-android/` |

## 4. Vier Ideen, die man verstanden haben muss

**1. Der Server ist die Quelle der Wahrheit, und nichts ändert sich unbemerkt für die Geräte.**
Jede Änderung an Lizenzen oder Anhängen schreibt über `recordChange` eine Zeile in
`sync_changelog`; Clients holen ab ihrem Cursor nach. Rechteänderungen geschehen nur in
`withAccessTracking`, damit entzogene Einträge auf den Geräten verschwinden. Eine Route, die das
vergisst, arbeitet „richtig" für die Web-App und baut still Abweichungen auf den Geräten auf.

**2. Daten, die je auf einem Server waren, sind keine Daten der App allein.** Die lokalen
App-Einträge tragen `server_id` und `base_revision`: Sobald eines gesetzt ist, gehört der Eintrag
einem Konto und **kommt nie in eine App-Sicherung.** Der Export (`copy_own_data` in `backup.rs`)
kopiert nur Eigenes, und Tabellen einer Sicherung kommen aus `schema.sql`, nicht aus der Datei.
Diese Trennung ist für die Nutzer versprochen — sie nicht zu brechen, ist die wichtigste Regel im
Rust-Teil.

**3. Verschlüsselung ist hier kein Feature, sondern die Grundlage.** Auf dem Server ist die
Datenbankdatei verschlüsselt, Anhänge sind es als Datei ebenfalls (nur über
`attachment-files.ts`), Backups zusätzlich mit der Passphrase des Nutzers. Die Schlüssel liegen
in `LIVAULT_SECRETS_DIR` und werden nie überschrieben; die Apps halten ihren Geräteschlüssel im
Schlüsselbund bzw. Keystore und mit App-Schutz in `lock.db`. Dateioperationen an verschlüsselten
Dateien nie „direkt" bauen — die zugehörigen Module entscheiden, wie geöffnet wird.

**4. `app/src/shared/` gehört drei Frontends.** Liste, Leseansicht, Designs und Restlaufzeit
sind dort einmal geschrieben und werden von Web-App und beiden Apps eingebaut. Deshalb darf dort
nur React importiert werden (kein `@/`, lucide, sonner, shadcn), sonst baut `app-desktop` nicht,
und Farben nur als Tokens aus `themes.css`, sonst fehlen sie in einem der Designs. Die Ansichten
sind in beiden Designs (Classic/Timeline) zu sehen — Änderungen dort immer **beide** ansehen.

Dazu eine Versionsidee, die immer wieder zählt: Server und Apps haben getrennte Versionen, und ein
neues **Lizenzfeld** braucht eine Verhandlung. Der Pull meldet `license_fields`, Apps senden nur,
was der Server kennt. Deshalb gehört ein neues Feld in `ADDED_FIELDS` (`clients/core/src/types.ts`)
— siehe Rezept 2.

## 5. Regeln und ihre Gründe

Die vollständige Fassung steht in [`CLAUDE.md`](CLAUDE.md) und ist für alle Mitwirkenden
verbindlich. Das Wichtigste:

| Regel | Grund |
|---|---|
| Jede Änderung an Lizenzen/Anhängen mit `recordChange`, Rechteänderungen in `withAccessTracking` | Geräte sehen sonst die Änderung nie (Idee 1) |
| Datenbank immer über `db()`, nie ein Handle auf Modulebene | Der Restore wechselt die Verbindung — festgehaltene Handles zeigen danach ins Leere |
| Datenbankdateien nur über `openDatabase`, Anhänge nur über `attachment-files.ts` | Verschlüsselung und SQLite-Sperren; die laufende Datei nie zusätzlich mit `fs` öffnen |
| HTTP 410 + `code: "device_wipe"` nur für entfernte Geräte und gelöschte Konten, nie für fehlende Rechte | Apps löschen bei genau dieser Antwort serverseitige Daten — jede andere Verwendung löscht Nutzerdaten |
| Geheimnisse (Kennwörter, Passphrasen) nie in Datenbank, Log, Tests oder Dokumentation | Sie liegen in `LIVAULT_SECRETS_DIR` bzw. Rust-Schlüsselbund, nie daneben |
| `app/src/shared/` ohne etwas außer React, Farben nur Tokens | Idee 4 — sie werden mitgebaut |
| Neue Routen voll qualifiziert (`/api/...`) und je Route Rechte prüfen | Kein Router nutzt `router.use(authenticateToken)`: Es würde Anmeldung und Geräte-Sync mit abfangen |
| `upload` hält Dateien im Arbeitsspeicher; Exporte nie als Zwischendatei | Lizenzdaten sollen nicht lesbar auf der Platte liegen |
| Kein `admin`-Standardpasswort in Tests verwenden, nichts aus Echtdaten (`data.csv`, `app/data/`, `app/server/uploads/`) | Echtdaten bleiben draußen; die Tests bauen ihre Daten selbst |
| Dokument ändert sich mit dem Fakt im selben Commit | Ein falsches Handbuch ist schlimmer als keines |

Wirkt eine Stelle umständlich, lies vor dem „Verbessern" den zugehörigen README-Abschnitt oder das
Handbuch nach. Vieles steht dort mit Grund so.

## 6. Die erste Änderung

1. Rezept in [`docs/ERWEITERN.md`](docs/ERWEITERN.md) wählen (Tabelle „Welches Rezept passt?").
2. Branch anlegen, Schritte je Rezept in der Reihenfolge, Tests dort, wo sie das Rezept nennt.
3. Prüfen wie in Abschnitt 7.
4. Dokumente nachziehen (README, TECHNICAL_OVERVIEW, Handbücher, wenn sich Verhalten ändert), Commit auf
   Deutsch im Stil `feat: …`, `fix: …`, `docs: …`.

**Beispiel zum Umfang:** Ein neues Textfeld „Hersteller" an einer Lizenz berührt zwölf Stellen
(Rezept 2): Feldliste und Audit auf dem Server, Migration, CSV zweimal, Importdialog, Kern-Typen,
`schema.sql`, Rust-Test, Web-Typen, Anzeige, zwei Formulare, Labels. Vergisst du Kern-Typen,
`schema.sql` oder CSV-Zuordnung, meldet es ein Test; vergisst du Anzeige, Formulare oder
Wertebereinigung, meldet es **niemand** — dann an die Handprüfliste.

## 7. Prüfen

**Immer:** die drei Testsätze, `tsc` und `eslint` grün (Befehle in Abschnitt 2, Details auch
[`docs/ERWEITERN.md`](docs/ERWEITERN.md), Abschnitt „Prüfen").

**Bei Oberflächenänderungen:** die Stelle in **beiden** Designs und in schmaler und breiter Breite
ansehen (Web im Browser, Desktop mit `npx tauri dev`). Farbwerte gehören in `themes.css`, nicht in
Komponenten — die Regeln stehen in [`design-system/LiVault/MASTER.md`](design-system/LiVault/MASTER.md).

**Nur ein Mensch kann prüfen:** die App im echten Fenster und am Handy, Tastaturfokus und
Bildschirmleser, der Server im Heimnetz mit echten Geräten. Dafür gibt es die Fehlersuche- und
Betriebslisten im
[Administratorhandbuch](app/src/assets/handbooks/ADMINISTRATORHANDBUCH.md). Eine KI soll offen
sagen, was sie nicht geprüft hat, und die betroffenen Punkte nennen.

## 8. Stand, Grenzen, offene Punkte

Stand: Server 1.10.0, Apps 0.8.0. Alle in der README genannten Funktionen sind eingebaut.

- **deb-Update aus der App heraus** (Linux-Paketverwaltung über die App) ist gebaut, aber auf einem
  echten System noch nicht gelaufen — ein guter erster Prüflauf.
- **Windows-Build-VM:** der öffentliche Weg steht in [`docs/BAUEN.md`](docs/BAUEN.md); er wurde
  auf einer frischen Windows-VM eingerichtet, aber nicht von einem Externen gegengelesen.
- **Restlaufzeit und Kosten** rechnet jede Ansicht selbst, aus geteiltem Code in `app/src/shared/`
  (`expiry.ts`, `costs.ts`); der Server hat seine eigene Berechnung für `overview` und die
  Erinnerungsmails — dieselbe Änderung gehört deshalb an beide Orte, jeweils mit Test.

Zuletzt geprüft (25.12.2026, Server 1.10.0, Apps 0.8.0): alle Testsätze grün, Server-Paket gebaut
und auf Debian installiert, Updates von älteren Versionen getestet, Rollback getestet, NAS-Kopien
(SMB/WebDAV) zurückgespielt und verglichen.

## 9. Welches Dokument wofür

| Frage | Dokument |
|---|---|
| Was kann LiVault, wie benutze ich es? | [`app/src/assets/handbooks/ANWENDERHANDBUCH.md`](app/src/assets/handbooks/ANWENDERHANDBUCH.md) |
| Wie installiere und betriebe ich den Server? | [`Install/INSTALLATION.md`](Install/INSTALLATION.md), [Administratorhandbuch](app/src/assets/handbooks/ADMINISTRATORHANDBUCH.md) |
| Wie fange ich an? | diese Datei |
| Was darf ich nicht? | [`CLAUDE.md`](CLAUDE.md) |
| Wie baue ich X ein? | [`docs/ERWEITERN.md`](docs/ERWEITERN.md) |
| Wie baue ich eine Version für mein System? | [`docs/BAUEN.md`](docs/BAUEN.md) |
| Wie und warum ist es so gebaut? | [`app/TECHNICAL_OVERVIEW.md`](app/TECHNICAL_OVERVIEW.md), [`app-desktop/README.md`](app-desktop/README.md), [`clients/core/README.md`](clients/core/README.md) |
| Wie sieht die Oberfläche aus? | [`design-system/LiVault/MASTER.md`](design-system/LiVault/MASTER.md) |

## 10. Startauftrag für eine KI

Claude Code liest `CLAUDE.md` von selbst. Anderen Werkzeugen gibst du diesen Text mit:

> Du arbeitest am Projekt LiVault. Lies zuerst `KI-Anleitung.md` und `CLAUDE.md` vollständig, dann
> [`app/TECHNICAL_OVERVIEW.md`](app/TECHNICAL_OVERVIEW.md) und das passende Rezept in
> `docs/ERWEITERN.md`. Baue und prüfe das Projekt vor der ersten Änderung (Befehle in Abschnitt 2
> der KI-Anleitung). Halte die Regeln aus `CLAUDE.md` ein. Starte niemals den Server gegen echte
> Daten; die Tests isolieren ihre Daten selbst. Ändere nichts an Schlüssel-, Backup- oder
> Löschrouten, ohne die zugehörigen Regeln in `CLAUDE.md` gelesen zu haben. Sichere Oberflächen in
> beiden Designs an. Sage am Ende, was du geprüft hast und was ein Mensch noch prüfen muss.
>
> Meine Aufgabe für dich: …

## 11. Lizenz für Mitwirkende

LiVault steht unter der **GNU AGPL 3** ([`LICENSE`](LICENSE)). Wer eine veränderte Fassung
weitergibt — auch über ein Netz als Dienst —, veröffentlicht ihren Quellcode unter derselben
Lizenz und lässt die Namensnennung stehen: „LiVault von Bastian Mertinkat". Mitgelieferte
Bibliotheken und Schriften behalten ihre eigenen Lizenzen; vor einer neuen Abhängigkeit prüfen, ob
ihre Lizenz zur AGPL 3 passt. Beiträge zu diesem Repository stehen unter derselben Lizenz.
