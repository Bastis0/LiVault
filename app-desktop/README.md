# LiVault Desktop und Android

Tauri-App für Linux, Windows und Android: React-Oberfläche um den gemeinsamen Kern
`clients/core`, lokale SQLite-Datenbank mit SQLCipher, HTTP über Rust. Die App arbeitet
eigenständig oder synchronisiert mit einem LiVault-Server.

Die Version steht in `package.json` und `src-tauri/tauri.conf.json` (beide gleich halten) und
ist unabhängig von der Serverversion.

## Entwicklung

```sh
npm ci
npx tauri dev          # Vite auf Port 5173 und App-Fenster
npx vitest run         # Tests der Oberfläche
npm run check          # Typprüfung
cd src-tauri && cargo test
```

## Aufbau

| Pfad | Inhalt |
|---|---|
| `src/` | Oberfläche, Einstellungen, Auto-Sync, Anbindung an Rust (`lib/bridge.ts`) |
| `src-tauri/src/` | Datenbank, Schlüssel, App-Schutz, HTTP, Dateien, Sicherung, Updates |
| `src-tauri/plugins/livault-android/` | Android-Teil (Kotlin): Keystore, Dateidialoge, HTTPS |
| `../clients/core/` | Speicher, Sync, Konflikte (wird direkt als Quelltext eingebunden) |
| `../app/src/assets/handbooks/` | Anwenderhandbuch, einzige Quelle, wird beim Bauen eingebettet |

Gebaut wird immer aus dem vollständigen Repository, weil die beiden letzten Ordner außerhalb
von `app-desktop/` liegen.

## Bauen und veröffentlichen

`npx tauri build` erzeugt AppImage und deb unter `src-tauri/target/release/bundle/`. Der erste
Release-Build dauert mehrere Minuten, weil SQLCipher mitkompiliert wird. Weil auch signierte
Update-Dateien entstehen, braucht der Build den Signaturschlüssel in der Umgebung. Für einen
Probebau ohne Schlüssel:

```sh
npx tauri build --config '{"bundle":{"createUpdaterArtifacts":false}}'
```

Windows, Android, Signierung und der Ablauf eines Releases stehen im
[Administratorhandbuch](../app/src/assets/handbooks/ADMINISTRATORHANDBUCH.md), Abschnitte
„Client-Builds" und „App verteilen und aktualisieren".

## Daten und Schlüssel

- Datenbank: `vault.db` im App-Datenverzeichnis, unter Linux
  `~/.local/share/de.mertinkat.livault/`.
- Der Geräteschlüssel liegt im Schlüsselbund des Systems (Dienst `LiVault`, Konto `device_key`),
  unter Android geschützt durch den Keystore. Es gibt keine Kopie in Dateien.
- Mit eingeschaltetem App-Schutz (`src-tauri/src/lock/`) liegen alle Geheimnisse stattdessen in `lock.db`, einer
  SQLCipher-Datei mit dem App-Kennwort als Passphrase. Der Schlüsselbund ist dann leer. Existiert `lock.db`, zählt nur sie.
  Android legt für den Fingerabdruck das App-Kennwort hinter einen Keystore-Schlüssel, der starke Biometrie verlangt.
- **Ohne Geräteschlüssel ist die lokale Datenbank nicht mehr lesbar.** Dann helfen nur der
  Server oder eine Sicherungsdatei (Einstellungen → Sicherung), die mit eigener Passphrase
  verschlüsselt ist und sich auf anderen Geräten einspielen lässt.

## Updates

- Linux und Windows: Einstellungen → Update, signiertes Manifest `latest.json` auf der Homepage.
  Ein AppImage benennt sich dabei auf die neue Version um.
- Android: Versionsvergleich und Link zur APK, Installation von Hand.

## Bekannte Grenzen

- AppImage braucht FUSE (`libfuse2`), sonst mit `--appimage-extract` entpacken.
- deb setzt `libwebkit2gtk-4.1-0` und `libgtk-3-0` voraus. Das Update eines deb braucht
  Root-Rechte und ist nicht getestet.
- Windows zeigt eine SmartScreen-Warnung, weil der Installer kein Zertifikat hat.
