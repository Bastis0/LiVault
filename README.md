# LiVault

Selbst gehostete Verwaltung für Softwarelizenzen: Schlüssel, Ablaufdaten, Notizen und
Dateianhänge, mit Rollen, Freigaben, 2FA, Audit-Log und Backup. Gedacht für die private
Nutzung im Heimnetz. Es gibt eine Web-App sowie Clients für Linux, Windows und Android,
die eigenständig arbeiten oder mit dem Server synchronisieren. Quelltext: `https://github.com/Bastis0/LiVault`,
fertige Installationspakete gibt es über die Homepage `https://www.mertinkat.de/`.

## Aufbau

| Ordner | Inhalt |
|---|---|
| `app/` | Server (Express, SQLite) und Weboberfläche (React, Vite) |
| `clients/core/` | Gemeinsamer Client-Kern: lokaler Speicher, Sync, Konflikte, Anhänge |
| `app-desktop/` | Tauri-App für Linux, Windows und Android auf Basis von `clients/core` |
| `Install/` | Installation, Update, Rollback und Paketbau für den Server |
| `Website/` | Landingpage und Übergabepaket für die Homepage (`Website/livault/`) |

Server und Clients haben getrennte Versionen: `app/package.json` für den Server,
`app-desktop/package.json` und `app-desktop/src-tauri/tauri.conf.json` für die Clients.

## Schnellstart (Entwicklung)

Voraussetzung ist Node.js 22 oder neuer, für die Desktop-App zusätzlich Rust und die
Tauri-Systempakete.

```sh
cd app && npm ci
npm run dev                 # API auf Port 3001, Vite mit Proxy auf /api
```

Beim ersten Start entsteht eine leere Datenbank mit dem Konto `admin` / `admin123`.
Das Kennwort sofort ändern.

```sh
cd app-desktop && npm ci
npx tauri dev               # Desktop-App
```

## Prüfen

```sh
(cd app          && npm test && npm run typecheck:server && npx eslint . && npm run build)
(cd clients/core && npm ci && npm test && npm run typecheck)
(cd app-desktop  && npx vitest run && npm run check && npm run build)
(cd app-desktop/src-tauri && cargo test)
```

Die Tests in `clients/core` starten den echten Server aus `app/`, dort müssen die
Abhängigkeiten installiert sein.

## Dokumentation

| Thema | Datei |
|---|---|
| Bedienung | [Anwenderhandbuch](app/src/assets/handbooks/ANWENDERHANDBUCH.md) |
| Betrieb, Client-Builds, Releases | [Administratorhandbuch](app/src/assets/handbooks/ADMINISTRATORHANDBUCH.md) |
| Server installieren | [Install/INSTALLATION.md](Install/INSTALLATION.md) |
| Serverarchitektur und API | [app/TECHNICAL_OVERVIEW.md](app/TECHNICAL_OVERVIEW.md) |
| Desktop- und Android-Client | [app-desktop/README.md](app-desktop/README.md) |
| Client-Kern | [clients/core/README.md](clients/core/README.md) |
| Designregeln | [design-system/LiVault/MASTER.md](design-system/LiVault/MASTER.md) |
| Einstieg für Mitwirkende (Mensch oder KI) | [KI-Anleitung.md](KI-Anleitung.md) |
| Projekt erweitern | [docs/ERWEITERN.md](docs/ERWEITERN.md) |
| Selbst bauen | [docs/BAUEN.md](docs/BAUEN.md) |

Die Handbücher gibt es nur einmal, unter `app/src/assets/handbooks/`. Web-App und Clients
binden sie beim Bauen von dort ein.

## Lizenz

Copyright (C) 2026 Bastian Mertinkat

LiVault ist freie Software unter der [GNU Affero General Public License, Version 3](LICENSE)
(`AGPL-3.0-only`). Du darfst sie nutzen, ändern und weitergeben, auch gewerblich. Wer sie weitergibt
oder eine geänderte Version als Webdienst anbietet, muss den Quelltext unter derselben Lizenz
mitliefern. Ohne Gewährleistung.

Versionen bis Server 1.6.3 und Apps 0.6.1 erschienen unter CC BY-NC-SA 4.0. Mitgelieferte
Bibliotheken und Schriften behalten ihre eigenen Lizenzen.
