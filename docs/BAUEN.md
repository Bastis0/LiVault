# LiVault selbst bauen

LiVault besteht aus zwei Produkten mit getrennten Versionen: der **Server** (Web-API und
Weboberfläche, `app/`) und den **Apps** (Linux, Windows, Android; `app-desktop/`). Beide bauen aus
diesem Repository allein; fertige Installationspakete gibt es auf der
[Homepage](https://www.mertinkat.de/).

Vor jedem Bau die Tests laufen lassen (Ablauf in [`./KI-Anleitung.md`](../KI-Anleitung.md),
Abschnitt „Einrichten und prüfen"). Ein grünes Bauen allein ist kein Nachweis.

## Server

Werkzeuge: Node.js 22 oder neuer, Linux (etw. Debian getestet). Am schnellsten:

```sh
./Install/package-release.sh          # liest die Version aus app/package.json
# oder mit ausdrücklicher Versionsangabe:
./Install/package-release.sh 1.11.0
```

Das erzeugt `releases/livault-<version>.zip` (Quelltext von `app/` und `Website/`, die
Installations- und Update-Skripte, der Versionsstempel `VERSION`). Außerhalb liegen
nichts Persönliches und keine Laufzeitdaten — das Skript bricht ab, falls doch.

Auf dem Zielsystem (Linux, Debian/Fedora/Arch):

```sh
unzip livault-<version>.zip && cd livault-<version>/Install
chmod +x install.sh update.sh reset-admin-password.sh
sudo ./install.sh                     # Neuinstallation; sudo ./update.sh für Updates
```

`install.sh` legt `/opt/livault` an, richtet Node 22, einen Systembenutzer und eine systemd-Unit
ein und baut Frontend und Website. Einstellungen (Port, `JWT_SECRET`, Ordner für Daten und
Backups) stehen in `/etc/livault/livault.env`. Details, Updates, Rollback und Fehlersuche:
[`Install/INSTALLATION.md`](../Install/INSTALLATION.md) und
[Administratorhandbuch](../app/src/assets/handbooks/ADMINISTRATORHANDBUCH.md).

Statt des Zips geht auch ein Git-Checkout (`git clone … && cd livault/Install && sudo ./install.sh`).
Ohne systemd (Docker, eigener Prozessmanager): `cd app && npm ci && npm run build && NODE_ENV=production npm run
server` mit den Umgebungsvariablen aus [`app/TECHNICAL_OVERVIEW.md`](../app/TECHNICAL_OVERVIEW.md)
(`JWT_SECRET` in Produktion Pflicht).

## Apps

Alle drei Plattformen bauen mit `npx tauri build` in `app-desktop/`; der erste Lauf dauert
deutlich (SQLCipher wird mitkompiliert). Ergebnis unter
`app-desktop/src-tauri/target/release/bundle/`. Die Versionsnummern der Apps stehen in
`app-desktop/package.json` **und** `app-desktop/src-tauri/tauri.conf.json` — beide gleich halten.
Probeläufe ohne signierte Update-Artefakte:

```sh
npx tauri build --config '{"bundle":{"createUpdaterArtifacts":false}}'
# Windows (Powershell verschluckt die Anführungszeichen):
#   Datei no-updater.json mit dem Inhalt {"bundle":{"createUpdaterArtifacts":false}} anlegen und
#   npx tauri build --bundles nsis --config C:\Pfad\no-updater.json
```

### Linux (AppImage, deb)

```sh
cd app-desktop && npm ci && npx tauri build
```

Das AppImage braucht FUSE (`libfuse2`) auf dem Zielrechner, das deb `libwebkit2gtk-4.1` und
`libgtk-3`.

### Windows (Installer)

Voraussetzungen: Node 22, Rust (Toolchain `stable-msvc`), Visual-Studio-Build-Tools mit
„Desktop development with C++" (braucht rund 8 GB), Git, Strawberry Perl (im `PATH` vor dem Perl von Git,
sonst scheitert der SQLCipher-Bau). Dann:

```cmd
cd app-desktop
npm install
npx tauri build --bundles nsis
REM Ergebnis: src-tauri\target\release\bundle\nsis\LiVault_<version>_x64-setup.exe
```

Ohne Code-Signatur zeigt Windows eine SmartScreen-Warnung — erwartet. Das Installieren geht danach
trotzdem („Trotzdem ausführen").

### Android (APK)

Voraussetzungen: JDK 17, Android-SDK mit NDK. Am Linux-Rechner mit den üblichen Pfaden:

```sh
cd app-desktop
JAVA_HOME=/usr/lib/jvm/java-17-openjdk ANDROID_HOME=~/Android/Sdk \
NDK_HOME=~/Android/Sdk/ndk/<version> npx tauri android build --target aarch64 --target x86_64 --apk
```

Das Release-APK wird mit einem eigenen Signaturschlüssel unterschrieben; es liegt standardmäßig
unter `~/.livault-signing/keystore.properties` (über die Umgebungsvariable
`LIVAULT_KEYSTORE_PROPERTIES` umstellbar, siehe `app-desktop/src-tauri/gen/android/app/build.gradle.kts`).
Ohne diese Datei baut nur die Debug-Variante. Einen neuen Schlüssel anlegen (einmalig, sicher
verwahren — damit bauen Updates nicht mehr, die über bestehende Installationen verteilt werden):

```sh
mkdir -p ~/.livault-signing && keytool -genkeypair -v \
  -keystore ~/.livault-signing/livault.jks -alias livault -keyalg RSA -keysize 2048 -validity 10000
```

Die nötigen vier Zeilen (`storeFile`, `storePassword`, `keyAlias`, `keyPassword`) in
`~/.livault-signing/keystore.properties` ablegen (Rechte 600) und anschließend wie oben bauen. Das
signierte APK heißt `livault-android-<version>.apk`.

### Automatische Updates (nur, wer sie verteilt)

Die Desktop-Apps prüfen in **Einstellungen → Update** die in ihre Konfiguration eingetragene
Update-Quelle. Wer **unveränderte** Bauten installiert, bekommt Updates von der Projektseite und
braucht nichts zu ändern. Wer **eigene Bauten verteilt**, trägt die eigene Update-Quelle ein:

- Quell-URL und öffentlichen Schlüssel in `app-desktop/src-tauri/tauri.conf.json` (`plugins.updater.endpoints`,
  `plugins.updater.pubkey`) auf die eigene Installation ändern.
- App-Kennung `identifier` in `tauri.conf.json` ändern und in `app-desktop/src-tauri/src/update.rs` die
  Konstante `DOWNLOAD_BASE` (Adresse der Android-APK).
- Signaturschlüssel-Paar nach der [Tauri-Anleitung](https://tauri.app/plugin/updater/) erzeugen
  (`npx tauri signer generate`), den öffentlichen Schlüssel in die Config tragen.
- Bauten mit `TAURI_SIGNING_PRIVATE_KEY` und `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` in der Umgebung
  bauen — neben AppImage und `.exe` entsteht je eine `.sig`-Datei; beide hochladen.
  Android-APKs bleiben beim Keystore-Signieren, sie werden von Hand installiert.
- Manifest `latest.json` mit Version, Bemerkung und je Plattform Adresse und Signatur schreiben.

## Nach dem Bau prüfen

- Server-Tests und App-Tests (siehe `KI-Anleitung.md`), bevor ein neues Paket entsteht.
- Installer einmal probehalber installieren (Linux-Paket oder `.exe`), Server-URL verbinden oder eigenständig
  nutzen, Einstellungen öffnen, Sicherung erstellen und zurücksichern.
- Mit eigenem Signaturschlüssel: In einer bestehenden Installation „Nach Updates suchen" — die App
  muss die neue Version anbieten, die Signatur prüfen und akzeptieren.

Die Namensnennung „LiVault" und der Lizenzhinweis (AGPL 3, `LICENSE`) bleiben bei Weitergaben —
siehe [`./KI-Anleitung.md`](../KI-Anleitung.md), Abschnitt „Lizenz".
