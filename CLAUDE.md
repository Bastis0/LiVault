# LiVault – Hinweise für Claude

Überblick, Befehle und Doku-Verzeichnis: `README.md`. Serveraufbau: `app/TECHNICAL_OVERVIEW.md`.
Einstieg für Mitwirkende: `KI-Anleitung.md`. (Die internen Abläufe dieses Projekts sind
nicht Teil dieses Spiegels.)

## Regeln

- **Echtdaten bleiben draußen:** `data.csv`, `app/data/` und `app/server/uploads/` enthalten
  echte Lizenzdaten. Nie committen, nie in Tests verwenden. Signaturschlüssel nie ins Repo.
- **Server nicht aus dem Arbeitsverzeichnis testen, wenn Backup-Routen beteiligt sind:**
  `LIVAULT_DB_PATH` isoliert nur die Datenbank. Zusätzlich `LIVAULT_UPLOAD_DIR`,
  `LIVAULT_BACKUP_DIR` und `LIVAULT_SECRETS_DIR` setzen (die Tests tun das in `helpers.ts`) oder eine Kopie von `app/` ohne
  `data/` benutzen.
- `update.sh` und `livault rollback` löschen in `src`, `server`, `public`, `scripts` alles, was die Quelle nicht enthält
  (`remove_stale_files` in `Install/common.sh`). Laufzeitdaten nie in diese Ordner legen, außer `server/uploads`.
- Auf dem Server gehört der Code root, der Dienst schreibt nur in `data/`, `server/uploads/` und Ordner aus `livault.env`
  (`secure_install_dir`). Schreibt der Server künftig woanders hin, muss der Ordner dort eingetragen werden.
- `Install/package-release.sh` ohne Argument überschreibt das Zip der aktuellen Version in
  `releases/`. Für Probeläufe eine Testversion angeben.
- Oberfläche, Handbücher und Commit-Texte auf Deutsch, Codekommentare auf Englisch.

## Neue Client-Version

Ablauf zum Bauen und zur Ausgabe: `docs/BAUEN.md`.

## Lizenz

GNU AGPL 3 (`AGPL-3.0-only`, seit Server 1.6.4 / Clients 0.6.2). Neue Abhängigkeiten nur mit dazu passender Lizenz.

## Handbücher

Einzige Quelle: `app/src/assets/handbooks/`. Keine Kopien anlegen. Der Ort ist Absicht: Das
Server-Zip enthält nur `app/`, `Website/` und `Install/`, eine Quelle in `docs/` würde den Build
auf dem Server brechen. `app-desktop` importiert von dort.

## Oberfläche

- `app/src/shared/` nutzen Web-App **und** Clients: Liste, Leseansicht, Designs, Restlaufzeit. Dort nur
  React importieren (kein `@/`, lucide, sonner, shadcn), sonst baut `app-desktop` nicht. Tests:
  `app-desktop/test/visuals.test.ts`.
- Farben nur über die Tokens aus `shared/themes.css` (`brand`, `shell`, `line`, `ink`, `side`), keine
  festen Hexwerte. Änderungen in beiden Designs ansehen. Regeln: `design-system/LiVault/MASTER.md`.
- Ein neues Design braucht auch einen Eintrag in `DESIGNS` in `server/routes/profile.ts`.

## Sicherung der Apps (`app-desktop`)

- Nichts, was je auf einem Server war (`server_id` gesetzt oder `base_revision > 0`), darf in eine
  Sicherung. Der Export (`copy_own_data` in `backup.rs`) kopiert nur Erlaubtes: Neue Tabellen und
  Einstellungen dort bewusst ergänzen. Diese beiden Spalten nie zurücksetzen.
- Einspielen übernimmt nur Werte: Tabellen kommen aus `src-tauri/src/schema.sql` (muss `clients/core/src/schema.ts` entsprechen,
  `test/schema.test.ts`). SQL-Text aus einer Datei nie ausführen. Neue Tabellen auch in `TABLES`/`check_schema`; Sicherungen aller
  veröffentlichten Versionen müssen gültig bleiben.
- Mit gespeicherter Server-Adresse bleibt „Sicherung" ausgeblendet, `ensure_standalone` sperrt in Rust.
- Was Kennungen von Servereinträgen enthält (z. B. `expiry_notice_hidden`), nie in `EXPORTED_SETTINGS` und in `removeServerData` löschen.
- NAS-Kennwörter und Passphrase bleiben im Rust-Teil (`offsite_*` im Schlüsselbund).
- SMB-Tests laufen nur mit `LIVAULT_TEST_SMB`, sonst überspringen sie sich still (siehe `offsite/smb.rs`).

## App-Schutz (`app-desktop`)

- Geheimnisse nur über `secrets.rs` lesen und schreiben. Ein neues Geheimnis in `lock::KEYS` eintragen, sonst bleibt es beim
  Einschalten offen im Schlüsselbund.
- `lock_after_minutes` gehört zum Gerät: Eine Sicherung bringt es nicht mit, das Einspielen behält es (`DEVICE_SETTINGS`).
- Existiert `lock.db`, zählt nur sie. Bei vorhandener `vault.db` nie einen neuen Datenbankschlüssel erzeugen.
- SQLCipher öffnet eine leere Datei mit jedem Kennwort: `lock.db` nur über `lock::file::open` öffnen.
- Sperrreihenfolge: erst Datenbankverbindung (`StoreState.conn`), dann `Lock::session`.
- Kommandos, die am Handy eine Dateiauswahl oder den Browser öffnen, in `OWN_DIALOGS` (`src/lib/tauri.ts`) eintragen, sonst
  sperrt „Sofort beim Verlassen" die App.
- Eine neu geladene Seite gilt bei eingeschaltetem Schutz als gesperrt (`stateForPage`): Der Rust-Teil bleibt dabei offen.
- Was unter der Sperrmaske weiterläuft, muss `paused` beachten (Ausnahme: `useOfflineGuard`).

## Server (`app/server`)

- `index.ts` startet nur, `app.ts` enthält Middleware und Router (in Tests importierbar). Neue
  Routen gehören nach `routes/` oder `sync/`.
- Router in `routes/` nennen den vollen Pfad (`/api/...`) und prüfen Rechte je Route. Kein
  `router.use(authenticateToken)`: Es würde auch Anmeldung und Geräte-Sync abfangen.
- `duplicatesRouter` muss vor `licensesRouter` stehen (`/duplicates` passt auf `/:id`).
- Datenbank immer über `db()` holen, nie ein Handle oder Statement auf Modulebene halten:
  Der Restore schließt und öffnet die Verbindung neu.
- Datenbankdateien nur über `openDatabase` (`db-file.ts`) öffnen, nie mit `new Database(...)`. Die laufende Datei nie zusätzlich
  mit `fs` öffnen (auch nicht `isPlainDatabase`, `copyFileSync`): Das löst die Sperren von SQLite. Dafür gibt es `isDatabaseEncrypted`.
- `database.key` nie überschreiben und bei verschlüsselter Datenbank nie neu erzeugen. Was den Server verlässt, geht durch `exportBackup`.
- Pfade stehen in `config.ts`, weil sie vom Ort der Datei abhängen. Upload-Ordner immer über
  `uploadDir()` holen.
- `attachments.file_path` nur über `storedUploadPath()` in einen Pfad umwandeln (kann aus einer
  eingespielten Sicherung stammen).
- Anhangdateien nur über `attachment-files.ts` lesen und schreiben (verschlüsselt, der Dateikopf entscheidet). `sha256` und `file_size` gelten
  für den Originalinhalt. Im laufenden Betrieb `existingServerKey()` nehmen, nie `serverKey()`: Das legt einen fehlenden Schlüssel neu an.
- `upload` hält Dateien im Arbeitsspeicher, damit nichts lesbar auf die Platte kommt. Wer `uploadBackup.single(...)` nutzt, muss die Datei auf
  jedem Fehlerpfad mit `discardUpload` entfernen. Exporte nie als Zwischendatei schreiben.
- Jede Änderung an Lizenzen oder Anhängen braucht `recordChange`, sonst sehen Sync-Clients sie nicht.
- Änderungen an Freigaben, Sichtbarkeit, Gruppen oder Adminrecht nur in `withAccessTracking` (`sync/access.ts`), sonst
  behalten Geräte entzogene Einträge.
- Ein neues Lizenzfeld gehört in `LICENSE_FIELDS` (`sync/licensing.ts`), die Migration in `database.ts`, `clients/core` (`LICENSE_FIELDS`,
  `ADDED_FIELDS`, `schema.ts`) und `schema.sql`. Der Pull meldet `license_fields`: Apps senden nur, was der Server kennt.
- HTTP 410 mit `code: "device_wipe"` löscht die Serverdaten in den Apps. Nie für etwas anderes verwenden.
- Erinnerungsmails (`mail/`): Laufzustand und Versuchszähler stehen in der Datenbank (`mail_run`), damit ein Neustart keine neuen
  Versuche bringt. Uhrzeiten nur mit `localTime(now, zone)`, der Server läuft auf UTC. Der Zugang ist an Server, Port,
  Verschlüsselung und Benutzer gebunden, auch ohne Anmeldung: Ohne Geheimnisdatei wird nichts verschickt.
  Die zentrale Zieladresse (`mail_to`) ist Pflicht und bekommt nie private Einträge.
- Relative Importe mit Endung `.js`; der Server läuft als ES-Modul über `tsx`.
- Die Logzeile `Server running on port` nicht ändern, die Tests in `clients/core` warten darauf.
