# Technischer Überblick (Server und Web-App)

## Aufbau

- Oberfläche: `src/` (React, Vite, Tailwind, shadcn/ui)
- `src/shared/`: Liste, Leseansicht und die beiden Designs; auch `app-desktop` importiert von dort
- API: `server/` (Express 5, better-sqlite3-multiple-ciphers), läuft als ES-Modul über `tsx`
- Daten: `data/licenses.db` (WAL, verschlüsselt), Schlüssel `database.key` in `/var/lib/livault`, Auto-Backups in `data/auto-backups/`, Anhänge in `server/uploads/` (verschlüsselt, nur über `server/attachment-files.ts`)

### Servermodule

| Datei | Aufgabe |
|---|---|
| `index.ts` | Einstieg: Datenbank vorbereiten, Server starten, Wartungsläufe |
| `app.ts` | Middleware und Router, ohne Start (für Tests importierbar) |
| `config.ts` | Port, CORS, Pfade |
| `attachment-files.ts` | Anhangdateien verschlüsselt schreiben und lesen, vorhandene beim Start umstellen |
| `db-file.ts` | Schlüssel, Öffnen, Umschlüsseln und erstmaliges Verschlüsseln von Datenbankdateien |
| `cli.ts` | Befehle für `livault status` und `reset-admin-password.sh` |
| `database.ts` | Verbindung, Schema, Migrationen, Standardkonto |
| `auth.ts` | JWT-Prüfung, Rechteprüfung |
| `audit.ts`, `settings.ts`, `errors.ts`, `upload.ts`, `version.ts` | Audit-Eintrag, Einstellungen, Fehlerantwort, Datei-Upload, Version |
| `csv-export.ts` | CSV-Ausgabe im Speicher, ohne Zwischendatei |
| `backup.ts` | Sicherungsdatei (Datenbank + Anhänge), Auto-Backup samt Zeitplan |
| `retention.ts` | Rollierende Aufbewahrung der Auto-Backups (Tage, Wochen, Monate) |
| `restore.ts` | Sicherung prüfen, Anhänge zurückschreiben, Datenbank austauschen |
| `backup-crypto.ts` | Dateiformat `.lvbackup`: AES-256-GCM, Schlüssel per scrypt. Version 2 enthält eine Datenbank mit Einmal-Schlüssel |
| `offsite/index.ts` | NAS-Kopie: Ziele, Takt, Prüfung, Aufbewahrung |
| `offsite/smb.ts`, `offsite/webdav.ts` | Übertragung per `smbclient` bzw. HTTPS |
| `offsite/secrets.ts` | Passphrase, NAS-Kennwörter und Mailzugang in eigener Datei |
| `mail/mailer.ts` | Postausgang: Angaben prüfen, verbinden, senden, Fehler übersetzen |
| `mail/schedule.ts`, `mail/reminders.ts` | Fälligkeit je Zeitzone, täglicher Lauf, höchstens 8 Versuche, Meldung |
| `login-limiter.ts` | Sperre nach Fehlversuchen |
| `routes/auth.ts`, `routes/profile.ts` | Anmeldung; eigenes Kennwort, 2FA, Ansicht |
| `routes/licenses.ts`, `routes/duplicates.ts`, `routes/attachments.ts` | Lizenzen, Duplikate zusammenführen, Anhänge |
| `routes/csv.ts`, `routes/backup.ts` | Import/Export; Backup/Restore |
| `routes/users.ts`, `routes/groups.ts`, `routes/audit.ts` | Benutzer, Gruppen und Rechte, Audit-Log |
| `sync/licensing.ts`, `sync/acl.ts`, `sync/shares.ts`, `sync/directory.ts` | Geschäftslogik der Lizenzen, Sichtbarkeit, Freigaben, Adressbuch |
| `sync/routes.ts`, `sync/devices.ts`, `sync/changelog.ts`, `sync/schema.ts` | Sync-API, Geräte-Tokens, Änderungsprotokoll, Sync-Schema |
| `sync/access.ts` | Vergleicht den Lesezugriff vor und nach einer Rechteänderung und meldet Gewinn und Entzug an die Geräte |
| `routes/devices.ts`, `sync/device-policy.ts` | Geräteverwaltung der Web-App, Fristen ohne Kontakt |
| `sync/attachment-hash.ts` | SHA-256 der Anhänge, Nachtrag für Altbestand |

Die Reihenfolge in `app.ts` ist wichtig: `duplicatesRouter` steht vor `licensesRouter`, sonst
fängt `/api/licenses/:id` den Pfad `/duplicates` ab.

## Datenmodell

- `licenses` (Papierkorb über `is_deleted`, Archiv über `is_archived`), `attachments`
- `users`, `groups`, `user_groups`, `permissions`, `group_permissions`, `user_backup_codes`
- `sent_central_reminders` (dasselbe für das zentrale Postfach, ohne private Einträge)
- `sent_reminders` (angenommene Erinnerungsmails je Benutzer, Eintrag, Ablaufdatum und Vorlauf)
- `entry_shares` (Freigaben je Eintrag), `audit_log`, `settings`
- `devices`, `sync_changelog` (Sync), `access_revocations` (entzogener Zugriff), `device_wipes` (Löschaufträge, ohne
  Fremdschlüssel, damit sie Gerät und Konto überdauern)

## Anmeldung und Rechte

- Web: JWT (`Authorization: Bearer <token>`), optional TOTP oder Backup-Code.
- Desktop/Android: eigenes Geräte-Token über `POST /api/auth/device`, je Anmeldung eine neue Zeile in `devices`.
- Entferntes Gerät oder gelöschtes Konto: alle Sync-Routen antworten mit **410 und `code: "device_wipe"`**. Nur diese
  Antwort (oder die abgelaufene Frist `offline_wipe_days` aus der Pull-Antwort) lässt die Apps löschen, 401/403 nie. Die App
  bestätigt mit `POST /api/sync/wipe-done`.
- Rechteänderungen (Freigabe, Sichtbarkeit, Gruppe, Adminrecht) immer in `withAccessTracking` ausführen. Der Pull
  liefert für entzogene Einträge `deleted: 1, revoked: 1`.
- Restore: `keepSyncState` in `restore.ts` erhält Sperren, Löschaufträge und die laufende Nummer des Änderungsprotokolls.
- `is_admin=1` umgeht die Rechteprüfung. Sonst gelten `licenses.*`, `users.*`, `groups.*`,
  `backup.restore` über Gruppen.
- `users.manage` und `groups.manage` geben nie mehr Rechte weiter, als der Handelnde hat
  (`mayManageUser`, `mayAssignGroup`, `mayManageGroup` in `auth.ts`).
- Zusätzlich gilt die Sichtbarkeit je Eintrag (privat, Gruppe = alle Benutzer, Freigaben). Besitzer dürfen eigene
  Einträge immer löschen.

## API (Auswahl)

- `POST /api/auth/login`, `GET /api/auth/me`, `/api/user/*` (eigenes Profil)
- `/api/licenses`, `/api/licenses/:id`, dazu `/restore`, `/archive`, `/unarchive`, `/2fa/*`
- `/api/licenses/:id/shares`, `PUT /api/licenses/:id/visibility`, `GET /api/directory`
- `GET /api/licenses/duplicates`, `POST /api/licenses/duplicates/merge`
- `POST /api/licenses/:id/attachments`, `DELETE /api/attachments/:id`,
  `GET /api/attachments/:id/file` (ersetzt das frühere, abgeschaltete `/uploads`)
- `POST /api/import/csv`, `/api/import/csv/full`, `/api/import/csv/confirm`, `GET /api/export`, `GET /api/export/csv`
- `POST /api/backup` (`passphrase`), `GET /api/backup/auto`, `POST /api/restore` (`passphrase` für `.lvbackup`)
- `GET/PUT /api/mail`, `POST /api/mail/test`, `POST /api/mail/retry` (Administratoren), `GET /api/mail/notice`, `GET/PUT /api/user/reminders`
- `GET /api/overview`: Ablauf und Preise aller sichtbaren Einträge für Zähler, Hinweis und Kosten
- `GET /api/backup/offsite`, `PUT .../passphrase`, `PUT .../:id`, `POST .../:id/test`, `POST .../run` (`:id` = `smb`, `webdav`)
- `/api/users`, `/api/groups`, `GET /api/permissions`, `/api/audit-log`, `GET /api/version`
- Sync (Geräte-Token): `POST /api/sync/pull`, `POST /api/sync/push`, `/api/sync/attachments/*`, `/api/sync/devices`,
  `POST /api/sync/wipe-done`
- `GET /api/devices`, `DELETE /api/devices/:id`, `GET/PUT /api/devices/policy`

## Backup und Restore

- Backup: `VACUUM INTO` in eine `.partial`-Datei, dazu die Tabelle `livault_backup_files` mit allen
  in `attachments` genannten Dateien (Inhalt + SHA-256), am Ende umbenennen.
- Die Datei hat den Schlüssel des Servers. `exportBackup` macht daraus eine `.lvbackup`: Kopie auf einen Einmal-Schlüssel
  umschlüsseln, dann beides mit der Passphrase verschlüsseln.
- Restore: Arbeitskopie prüfen, Anhänge unter neuen Namen schreiben, auf den Schlüssel des Servers umschlüsseln, `pre-restore-*.db` anlegen,
  Datenbank austauschen (kein Neustart). Bei Fehlern bleibt der alte Stand.
- Ohne `livault_backup_files` (Sicherung bis 1.3.8) bleibt der Upload-Ordner unberührt.
- Beides läuft synchron, damit keine Anfrage zwischen den Schritten Daten ändert.
- Weil die Verbindung beim Restore wechselt, darf kein Modul ein Handle oder Statement festhalten.

### Verschlüsselung

- SQLCipher 4 mit rohem 32-Byte-Schlüssel. Ob eine Datei verschlüsselt ist, entscheidet ihr Kopf, kein Merker.
- `prepareDatabase` läuft vor dem Öffnen: Kopie `licenses.db.encrypting` umschlüsseln, Integrität und Zeilenzahlen
  vergleichen, umbenennen. Fehlt der Schlüssel zu einer verschlüsselten Datenbank, endet der Server mit Code 1.
- `temp_store = MEMORY`, weil SQLite Zwischendateien nicht verschlüsselt.

### Kopie auf dem NAS

- Ein Minutentakt vergleicht das neueste lokale Auto-Backup mit dem zuletzt kopierten je Ziel. Nach
  einem Fehler wartet er eine Stunde. Es läuft immer nur eine Übertragung.
- Ablauf: verschlüsseln, als `.partial` hochladen, zurücklesen, SHA-256 vergleichen, umbenennen, aufräumen.
- Geheimnisse nie in Datenbank, Log oder Argumente schreiben. Jedes Kennwort ist an Adresse und Benutzer
  gebunden (`boundTo`), damit eine eingespielte Datenbank es nicht umlenken kann.
- WebDAV prüft das Zertifikat vor der ersten Anfrage, `smbclient`-Befehle entstehen nur aus geprüften Namen.

## Sync

Jede Änderung an Lizenzen und Anhängen schreibt über `recordChange` eine Zeile in
`sync_changelog`. Clients holen ab ihrem Cursor nach. Beim Start ergänzt der Server fehlende
Zeilen für Altbestand und räumt alte Zeilen auf (danach alle 24 Stunden).

Neue Freigaben und der Wechsel auf „Gruppe“ schreiben Zeilen für den Eintrag und seine Anhänge,
damit Geräte mit weiter fortgeschrittenem Cursor sie erhalten. Clients prüfen Anhänge gegen
`sha256` und laden keine ohne Prüfsumme.

## Umgebungsvariablen

| Variable | Standard | Bedeutung |
|---|---|---|
| `PORT` | `3001` | Port |
| `JWT_SECRET` | – | in Produktion Pflicht, sonst beendet sich der Server |
| `JWT_EXPIRES_IN` | `24h` | Gültigkeit der Web-Anmeldung |
| `CORS_ORIGIN` | leer | Allowlist, durch Komma getrennt; leer erlaubt alle |
| `LIVAULT_LOGIN_MAX_FAILURES`, `LIVAULT_LOGIN_WINDOW_MINUTES` | `10`, `15` | Sperre nach Fehlversuchen |
| `LIVAULT_SYNC_RETENTION_DAYS` | `90` | Aufbewahrung des Änderungsprotokolls, `0` = aus |
| `LIVAULT_DB_PATH` | `data/licenses.db` | Datenbankdatei |
| `LIVAULT_UPLOAD_DIR` | `server/uploads` | Ordner für Anhänge; Update- und Rollback-Skripte sichern nur den Standardordner |
| `LIVAULT_SECRETS_DIR` | `STATE_DIRECTORY`, sonst `~/.livault` | Passphrase und NAS-Kennwörter |
| `LIVAULT_SMBCLIENT` | `smbclient` | Programm für SMB (Tests) |
| `LIVAULT_VERSION_FILE` | `../VERSION` | Versionsstempel (Tests) |
