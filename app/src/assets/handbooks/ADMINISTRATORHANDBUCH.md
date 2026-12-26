# LiVault Administratorhandbuch (Server 1.10.1 / Clients 0.8.0)

Für die Installation und Pflege des LiVault-Servers im Heimnetz und die
Verteilung der Clients. LiVault ist freie Software unter der **GNU AGPL 3**
(`LICENSE`).

## Architektur auf einen Blick

- **Server** `app/`: Node 22, Express 5, SQLite mit Verschlüsselung (better-sqlite3-multiple-ciphers), JWT-Anmeldung.
  Daten: `data/licenses.db` (WAL), Anhänge in `server/uploads/`
  (nur per authentifiziertem Download erreichbar, `/uploads` ist abgeschaltet).
- **Clients**: Web-Frontend (im Server ausgeliefert), Desktop (Tauri + SQLCipher)
  und Android (Tauri). Clients synchronisieren per `/api/sync` mit
  Geräte-Tokens; lokale Daten sind stets verschlüsselt.
- **Website** `Website/`: statische Landingpage, unabhängig vom Server.

## Installation (Heimnetz-Linux)

```bash
unzip livault-<version>.zip && cd livault-<version>/Install
chmod +x install.sh update.sh reset-admin-password.sh
sudo ./install.sh      # Neuinstallation
```

- `install.sh` legt `/opt/livault` an, systemd-Unit `livault` (Port 3001),
  Systemuser `livault`/`/var/lib/livault`, installiert Node 22 (Pflicht:
  die SQLite-Bibliothek stürzt unter Node 20 ab) und das Kontrollskript **livault**
  (`livault status`, `livault rollback`, `livault login-banner`).
- **Voraussetzungen:** Linux (Debian getestet, im LXC), `tar`, `zip`, `curl`;
  kein Docker nötig. Für Updates immer `VERSION`-Stempel in
  `/opt/livault/VERSION` beachten (`update.sh` meldet die Vorversion).

## Wichtige Einstellungen / Umgebung

| Variable | Bedeutung |
|---|---|
| `JWT_SECRET` | **Pflicht in Produktion** (Server endet sonst bewusst). Steht in `/etc/livault/livault.env`; `update.sh` erzeugt fehlende automatisch |
| `JWT_EXPIRES_IN` | Tokenlebensdauer (Standard 24h) |
| `CORS_ORIGIN` | kommaseparierte Allowlist (leer = alle; fürs Heimnetz i. d. R. leer) |
| `PORT` | Server-Port (Standard 3001) |
| `LIVAULT_SYNC_RETENTION_DAYS` | sync_changelog-Aufbewahrung in Tagen (Standard 90, `0` = aus); läuft beim Start + alle 24 h, Devices unter der Löschwelle machen beim nächsten Sync einen vollen Nachhol-Abgleich |
| `LIVAULT_LOGIN_MAX_FAILURES` / `LIVAULT_LOGIN_WINDOW_MINUTES` | Rate-Limit der Anmeldung (Standard 10 / 15) |
| `LIVAULT_DB_PATH` | Pfad der Datenbankdatei (Standard `data/licenses.db`) |
| `LIVAULT_UPLOAD_DIR` | Ordner für Anhänge (Standard `server/uploads`). Vorsicht: `update.sh` und `livault rollback` sichern nur den Standardordner |
| `LIVAULT_BACKUP_DIR` | Ordner der Auto-Backups (Standard `data/auto-backups`) |
| `LIVAULT_SECRETS_DIR` | Ordner für den Datenbankschlüssel und für Passphrase und Kennwörter von NAS-Kopie und Mailserver (Standard `/var/lib/livault`). Nie unter `app/data` legen, sonst liegt der Schlüssel in jedem Update-Backup. Beim Ändern die Dateien selbst umziehen |

`update.sh` schreibt `/etc/livault/livault.env` neu und übernimmt dabei alle Zeilen (vor 1.5.0 nur
`PORT` und `JWT_SECRET`).

## Updates

```bash
# Neues Zip besorgen (selbst bauen: docs/BAUEN.md im Quelltext) und auf das System kopieren:
unzip livault-<version>.zip && cd livault-<version>/Install
sudo ./update.sh
```

- Ablauf: Backup nach `/opt/livault/backup/<zeitstempel>/` (DB, Uploads,
  Altcode, VERSION.old) → rsync → weggefallene Programmdateien entfernen →
  Builds (app + Website) → Rechte setzen → Unit neu schreiben → Dienst starten.
- **Rechte (ab 1.6.3):** Programmcode, Builds und Backups gehören root. Der Dienst `livault` darf
  den Code nur lesen und schreibt nur in `app/data`, `app/server/uploads` und in Ordner, die in
  `livault.env` eingetragen sind. Diese Ordner nicht mit Programmordnern oder `backup/` zusammenlegen.
  `livault rechte` setzt alles neu, `chown -R livault:livault /opt/livault` bitte nicht mehr verwenden.
- Ab 1.6.2 entfernt `update.sh` Dateien, die es in der neuen Version nicht mehr
  gibt, nur in `app/src`, `app/server`, `app/public`, `app/scripts` und den
  Website-Ordnern. Datenbank, Anhänge und in `livault.env` eingetragene Ordner
  bleiben unberührt. Eigene Dateien nicht in diese Codeordner legen.
- **Rollback:** `livault rollback` (fragt „JA") setzt Code, **Datenbank und
  Anhänge** auf das neueste Backup unter `/opt/livault/backup/` zurück, danach
  `npm ci` und Build. **Alles, was seit diesem Backup geändert wurde, geht
  verloren.** Vorher deshalb `/opt/livault/app/data` und
  `/opt/livault/app/server/uploads` bei gestopptem Dienst wegkopieren. Beide sind verschlüsselt und nur mit
  `/var/lib/livault/database.key` dieses Servers lesbar.
- Alte Backups: `livault cleanup` behält die fünf neuesten (vor 1.6.2 meldete der
  Befehl „Gelöscht", ließ die Backups aber liegen).
- Daten-Restore manuell: Dienst stoppen, `data/` und `uploads/` aus demselben
  Backup zurückkopieren, `livault rechte` ausführen, starten.

## Benutzer, Gruppen, Rechte

- **Benutzer** (Einstellungen → **Benutzer**, nur für Administratoren sichtbar):
  anlegen, ändern, deaktivieren, Kennwort setzen, 2FA zurücksetzen. Ein
  vergessenes Admin-Kennwort setzt `Install/reset-admin-password.sh` neu (2FA
  bleibt dabei aktiv).
- **Adminrechte entziehen:** Der Benutzer verlässt dabei alle Gruppen, die mehr als Lizenzrechte enthalten.
  Beim normalen Speichern bleiben seine Gruppen unverändert.
- **Rollen:** `is_admin` (=1) umgeht alle Rechteprüfungen; sonst gilt
  Rechte-/Gruppenmodell (`licenses.*`, `users.*`, `groups.*`,
  `backup.restore`) mit Gruppen als Träger der Rechte.
- **Grenzen von `users.manage` und `groups.manage`:** Niemand kann sich oder
  anderen damit mehr Rechte geben, als er selbst hat. Adminrechte und
  Gruppenrechte vergeben nur Administratoren. Konten und Gruppen mit Rechten,
  die dem Verwalter fehlen, sind für ihn gesperrt (403). Er
  vergibt nur Gruppen, in denen er selbst Mitglied ist. Um Konten anzulegen, muss er
  deshalb in der Gruppe „Benutzer" sein.
  Beachte: Wer Kennwörter setzen darf, kann sich als dieser Benutzer anmelden und
  dessen Einträge sehen. Vergib `users.manage` nur an Vertrauenspersonen.
- **Löschen:** Wer einen Eintrag **besitzt**, darf ihn immer löschen (Papierkorb
  und endgültig, einzeln und per Mehrfachauswahl) — auch ohne `licenses.delete`.
  Für fremde Einträge braucht es `licenses.delete` (Standardgruppe „Benutzer"
  hat es bewusst nicht) oder Administratorrechte. Fehlt beides, antwortet der
  Server mit 403 „Permission denied".
- **Sichtbarkeit/Freigaben:** Einträge sind privat oder stehen auf „Gruppe" (dann
  sehen sie alle Benutzer); Freigaben je Eintrag „Ansehen"/„Bearbeiten" (Audit-Einträge
  `share.add/remove/visibility`).
  Neu Freigegebenes erhalten die Geräte samt Anhängen beim nächsten Sync. Wird der Zugriff entzogen (Freigabe
  gelöscht, Eintrag auf „Privat", Gruppe verlassen), entfernt der nächste Sync den Eintrag vom Gerät, auch wenn
  dort noch ungesendete Änderungen daran liegen.
- **Benutzer löschen:** Seine Apps löschen beim nächsten Kontakt alle Serverdaten. Seine Einträge bleiben auf dem
  Server, nicht geteilte sehen danach nur noch Administratoren. **Deaktivieren** sperrt nur den Zugriff. Auf den
  Geräten bleiben die Daten, bis eine eingestellte Frist ohne Kontakt abläuft (siehe **Geräte**).
- **Audit-Log:** Einstellungen → **Audit-Log** (Administratoren); alle relevanten Aktionen (Anmeldung,
  Freigaben, Gruppenzuordnung, Backup/Restore) mit Zeit und Akteur. Die
  Aufbewahrung in Tagen steht oben im Dialog unter den Filtern (`0` = unbegrenzt).
  Dialog und PDF zeigen die Ortszeit, CSV und JSON die gespeicherte UTC-Zeit.
  **Log löschen** entfernt alle Einträge, vorher exportieren.
  Schlüssel und Kennwörter erscheinen dort ab 1.6.5 nur als `••••`. Ältere Einträge maskiert der Server beim Start.

## Geräte

Einstellungen → **Geräte** (ab Server 1.6.0) zeigt alle Apps, die sich mit dem Server synchronisieren, mit System
und letztem Kontakt. Jeder Benutzer sieht und entfernt seine eigenen, Administratoren alle.

**Gerät entfernen** sperrt den Zugriff sofort. Beim nächsten Kontakt löscht die App alle Serverdaten und meldet das
zurück. Das können Apps ab 0.5.0, ein älteres Gerät also erst aktualisieren und dann entfernen. Darunter steht der
Stand:

| Anzeige | Bedeutung |
|---|---|
| Wartet | Das Gerät war seither nicht am Server. Die Daten sind noch darauf. |
| Gemeldet, Löschen nicht bestätigt | Das Gerät wurde abgewiesen, hat das Löschen aber nicht bestätigt. Apps vor 0.5.0 löschen nichts. |
| Daten auf dem Gerät gelöscht | Erledigt. Der Eintrag verschwindet nach 90 Tagen. |

**Verlust oder Diebstahl:** Gerät entfernen und das Kennwort des Benutzers ändern. Ein neues Kennwort allein sperrt
die App nicht. Ein Gerät, das nie wieder ins Netz geht, erreicht der Löschauftrag nicht. Dagegen hilft die erste Frist.

**App-Schutz** (Apps ab 0.6.0, schaltet jeder auf seinem Gerät selbst ein, siehe Anwenderhandbuch): Ohne das App-Kennwort
kommt man auf einem verlorenen Gerät nicht an die Einträge, auch nicht über den Schlüsselbund. Das gilt, wenn die App beendet
war. Lief sie noch, liegt der Schlüssel im Speicher. Entferne ein verlorenes Gerät deshalb trotzdem. Der Server sieht
nicht, ob der Schutz an ist, und kann ein App-Kennwort nicht zurücksetzen. Gesperrt holt eine App den Löschauftrag erst
nach dem Entsperren ab.

**Fristen ohne Kontakt** (nur Administratoren, ab Werk aus, wirkt auf Apps ab 0.5.0):

- **Daten auf dem Gerät löschen** (1 bis 365 Tage): Erreicht eine App den Server so lange nicht, löscht sie die
  Serverdaten von selbst. Das Gerät bleibt angemeldet und lädt beim nächsten Kontakt alles neu. Beispiel: Bei 14 Tagen
  ist das Handy nach drei Wochen Urlaub leer und nach dem ersten Sync wieder aktuell. Nicht übertragene Änderungen
  sind dann verloren. Jede App übernimmt die Einstellung mit ihrem nächsten Sync. Es zählt die Uhr des Geräts, und
  die App muss dafür gestartet sein.
- **Gerät vom Server entfernen** (1 bis 3650 Tage): Der Server entfernt Geräte ohne Kontakt wie von Hand. Sie müssen
  sich neu anmelden. War der Server selbst mehr als zwei Tage aus oder wurde ein Backup eingespielt, beginnt die
  Frist für alle Geräte neu.

Einträge, die nie auf einem Server waren, bleiben bei allen Wegen auf dem Gerät. Sicherungsdateien der Apps
(`livault-backup-vorher-*.db`, `.lvbackup`) löscht LiVault nicht.

## CSV-Import und -Export

Vor dem Import die Zuordnung prüfen: Spalten wie „Zuletzt geändert", „Wichtigkeit" oder „UUID" gehören in kein Feld und
werden ab 1.6.5 nicht mehr vorgeschlagen. Als Status gelten nur Aktiv, Abgelaufen und Ausstehend, alles andere wird Aktiv.
Daten mit Uhrzeit übernimmt der Import ohne die Uhrzeit.

Ab 1.7.0 gibt es dazu Hersteller, Lizenzart, Preis, Währung, Zahlweise und „Installiert auf". Preise wie `59,99`,
`1.234,56 €` oder `59.99` liest der Import. Ist ein Preis nicht lesbar, bleibt das Feld leer und der
ursprüngliche Text steht in den Anmerkungen. CSV-Dateien aus älteren Versionen passen weiter.

Text, den eine Tabellenkalkulation als Formel ausführen würde (Beginn mit `=`,
`+`, `-` oder `@`), steht im CSV-Export mit einem `'` davor. Der Import in LiVault
entfernt es wieder. Wer Werte direkt aus der CSV-Datei kopiert, muss das Zeichen
weglassen. Der JSON-Export enthält die Werte unverändert.

## Backup / Wiederherstellung (Server)

- **Backup herunterladen** im Web (Einstellungen → **Backup**): eine `.lvbackup`-Datei mit
  Datenbank **und allen Dateianhängen**, verschlüsselt mit einer Passphrase (mindestens 12 Zeichen).
  Sie lässt sich auf jedem Server ab 1.9.0 einspielen. Fehlt eine Anhangsdatei auf dem Server oder ist sie beschädigt, meldet
  der Dialog das. Bis 1.8.1 war es eine unverschlüsselte `.db`-Datei: Solche alten Dateien löschen.
- **Auto-Backup** auf derselben Seite, **ab Werk ausgeschaltet**: gleicher Inhalt,
  Zeitplan einstellbar, Ablage in `data/auto-backups/`. Ab 1.9.0 mit dem Schlüssel des Servers
  verschlüsselt: Einspielen geht ohne Passphrase, aber **nur auf diesem Server**.
- **Aufbewahrung (rollierend):** Tage, Wochen und Monate sind frei wählbar
  (Standard 7, 4 und 3, `0` = aus). Behalten wird jeweils die neueste Sicherung
  jedes dieser Zeiträume, der laufende zählt mit; Wochen beginnen am Montag. Dazu
  bleiben die neuesten Sicherungen nach Anzahl (Standard 7), wichtig bei
  stündlichem Rhythmus. Alles andere löscht der Server nach jeder erfolgreichen
  Sicherung. Zeiträume ohne Sicherung zählen nicht: War der Server länger aus,
  bleibt die ältere Historie erhalten.
- Jede Sicherung enthält alle Anhänge, der Platzbedarf wächst mit der Anzahl.
  Die Uhrzeit gilt in der Zeitzone des Servers (oft UTC).
- **Einspielen** im selben Dialog, im laufenden Betrieb: Die Datei wird zuerst
  geprüft; bei einem Fehler bleibt alles beim Alten. Danach sind Datenbank und
  Anhänge auf dem Stand der Sicherung, Neueres ist weg. Auch die Einstellungen
  des Auto-Backups und die NAS-Ziele kommen aus der Sicherung, danach kontrollieren.
- **Vorheriger Stand:** Vor jedem Einspielen legt der Server
  `data/auto-backups/pre-restore-<zeit>.db` an (die letzten drei bleiben).
- **Ältere Sicherungen (bis 1.3.8)** enthalten keine Anhänge. Sie lassen sich
  weiter einspielen, die Anhangsdateien auf dem Server bleiben dabei unverändert.
  Neue Sicherungen immer auf 1.3.9 oder neuer einspielen, ältere Server
  übernehmen daraus nur die Datenbank.
- Auto-Backups liegen auf demselben Datenträger und schützen nicht vor dessen
  Ausfall. Deshalb die Kopie auf ein NAS einrichten (nächster Abschnitt).
- **Geräte ohne Server** sichern sich selbst, ab App 0.4.0 auch automatisch auf ein NAS (siehe
  Anwenderhandbuch). Mit Server ist das in der App gesperrt. Synchronisierte Einträge kommen auch
  nach dem Trennen in keine Sicherung der App. Dateien aus Apps bis 0.3.1 können sie enthalten.

### Verschlüsselte Datenbank (ab 1.9.0)

Datenbank und Auto-Backups sind mit AES-256 verschlüsselt (SQLCipher 4). Der Schlüssel liegt in
`/var/lib/livault/database.key`, nur für den Dienst lesbar. LiVault legt ihn beim ersten Start an und stellt eine
vorhandene Datenbank dabei um. Vorher prüft es die verschlüsselte Kopie, bei einem Fehler arbeitet es mit der alten
weiter und meldet das unter Einstellungen → **Backup**.

- **Schützt** kopierte Datenbankdateien und Backups. **Schützt nicht** vor root auf dem Server oder einem
  Administratorkonto. Eine Sicherung des ganzen Containers oder der ganzen VM enthält auch den Schlüssel: selbst
  verschlüsseln. CSV- und JSON-Exporte bleiben lesbar.
- **Anhänge (ab 1.10.0):** Auch die Dateien in `server/uploads` sind verschlüsselt (AES-256-GCM, abgeleitet aus demselben Schlüssel). Der
  erste Start stellt vorhandene um. Klappt das bei einer Datei nicht, bleibt sie benutzbar, die Backup-Seite nennt die Anzahl und der nächste
  Start versucht es erneut. Direkt aus dem Ordner lassen sich Anhänge nicht mehr öffnen, nur über die Web-App und die Apps.
- **Ohne den Schlüssel sind Datenbank, Anhänge, Auto-Backups und Update-Backups verloren.** Deshalb eine Kopie mit Passphrase
  haben: auf dem NAS oder heruntergeladen. Der Schlüssel steht in keinem Backup.
- **„LiVault startet nicht: Der Schlüssel fehlt":** `database.key` an den alten Ort zurücklegen (Besitzer `livault`,
  Rechte 600). Gibt es ihn nicht mehr oder ist er beschädigt: Dienst stoppen, `data/licenses.db*`, den Inhalt von
  `server/uploads` und eine vorhandene `database.key` in einen anderen Ordner verschieben (nicht löschen), Dienst starten, mit `admin`/`admin123` anmelden und eine `.lvbackup`-Datei einspielen. Der Server erzeugt nie von
  selbst einen neuen Schlüssel, solange eine verschlüsselte Datenbank da ist.
- **Umzug auf einen anderen Server:** eine `.lvbackup`-Datei einspielen, den Schlüssel nicht kopieren.
- **Rollback auf 1.8.1 oder älter** geht nur mit dem Update-Backup von vor der Umstellung. `livault rollback` nimmt
  das neueste, direkt nach dem Update passt es. Für einen Rollback auf 1.9.0 gilt dasselbe wegen der Anhänge. Ein eigener
  `LIVAULT_UPLOAD_DIR` ist in keinem Update-Backup: vor dem Update auf 1.10.0 selbst kopieren, ältere Versionen können die
  verschlüsselten Anhänge nicht lesen.
- **Alte lesbare Dateien** bleiben nach der Umstellung liegen: Auto-Backups in `data/auto-backups`, Update-Backups in
  `/opt/livault/backup`, früher heruntergeladene `.db`-Dateien. Löschen, sobald eine neue Kopie mit Passphrase
  geprüft ist.
- Mit dem Standardwerkzeug `sqlcipher` lässt sich die Datei im Notfall öffnen: `PRAGMA key = "x'<Inhalt von database.key>'";`

### Verschlüsselte Kopie auf dem NAS (ab 1.5.0)

Einstellungen → **Backup** → **Kopie auf dem NAS**. Jedes Auto-Backup wird verschlüsselt, per SMB
und/oder WebDAV übertragen, zurückgelesen und verglichen. Das Auto-Backup muss dafür eingeschaltet sein.

1. Auf dem NAS einen eigenen Benutzer und einen eigenen, leeren Ordner anlegen. Der Benutzer braucht
   nur dort Schreibrechte. Mehrere LiVault-Server dürfen sich keinen Ordner teilen.
2. In LiVault eine **Passphrase** festlegen (mindestens 12 Zeichen) und im Passwortmanager ablegen.
   **Ohne sie ist die Kopie nicht zu gebrauchen**, auch nicht für den Hersteller.
3. Ziel einschalten, Daten eintragen, **Verbindung testen**, **Speichern**.

- **SMB** braucht SMB 3 und auf dem Server das Programm `smbclient` (kommt mit Installation und Update).
  Domänenbenutzer als `DOMÄNE\benutzer` eintragen.
- **WebDAV** geht nur über `https`. Bei einem selbst signierten Zertifikat zeigt der Test den
  Fingerabdruck. Erst nach der Bestätigung werden Zugangsdaten gesendet. Nach einem
  Zertifikatswechsel neu testen und bestätigen.
- Auf dem NAS gilt dieselbe **Aufbewahrung** wie lokal. Fremde Dateien im Ordner bleiben unberührt.
- Bei Fehlern erscheint ein roter Punkt an „Einstellungen“, der Server versucht es stündlich erneut.
  Das lokale Auto-Backup läuft davon unabhängig. Log: `journalctl -u livault | grep offsite`.
- Passphrase und NAS-Kennwörter stehen in `/var/lib/livault/backup-secrets.json`, nur für den Dienst
  lesbar. Sie sind in keiner Sicherung enthalten und müssen auf einem neuen Server neu eingegeben werden.
- Eine **neue Passphrase** gilt nur für neue Kopien. Die alte aufheben, solange alte Kopien existieren.
- **Einspielen:** `.lvbackup` vom NAS holen, unter **Wiederherstellen** auswählen, Passphrase eingeben.
  Das geht auch auf einem frisch installierten Server, für Kopien ab 1.9.0 mit derselben oder einer neueren Version.
- **Nach dem Einspielen prüfen:** Benutzer, Kennwörter, Rechte und Freigaben haben wieder den Stand der Sicherung.
  Gelöschte Konten und entzogene Freigaben können also zurück sein, ein Fenster erinnert daran. Entfernte und
  abgemeldete Geräte bleiben gesperrt. Kommt ein gelöschter Benutzer zurück, arbeiten auch seine Geräte wieder.
  Einträge, die ein Benutzer dadurch nicht mehr sehen darf, verschwinden beim nächsten Sync von seinen Geräten.
  Ansonsten behalten schon synchronisierte Geräte zunächst ihren neueren Stand. Damit sie den der Sicherung übernehmen, in
  der App die Verbindung trennen und neu verbinden.

## Erinnerungen per E-Mail (ab 1.8.0)

Einstellungen → **E-Mail**. LiVault schickt einmal am Tag eine Mail an ein zentrales Postfach, wenn bald Lizenzen ablaufen.

1. **Zieladresse** eintragen (Pflichtfeld), zum Beispiel ein gemeinsames Postfach mehrerer Administratoren. Sie ist
   unabhängig von den Benutzerkonten. **Vorlauf** wählen, voreingestellt sind 30 und 7 Tage.
2. **Mailserver** eintragen: Server, Port, Verschlüsselung, Benutzername, Kennwort, Absenderadresse.
   „Unverschlüsselt" nur, wenn der Mailserver auf demselben Rechner oder in einem vertrauenswürdigen Netz steht.
3. **Testmail an die Zieladresse** prüft die Angaben, auch vor dem Speichern.
4. **Erinnerungen verschicken** einschalten, die **Uhrzeit** wählen, **Speichern**. Die Uhrzeit gilt in der Zeitzone des
   Browsers, mit dem sie gespeichert wurde, auch wenn der Server auf UTC läuft.

- **Welche Einträge:** alle mit Sichtbarkeit „Gruppe" und alle ohne Besitzer. Private Einträge stehen nie in der zentralen
  Mail, an sie kann sich nur der Besitzer selbst erinnern lassen.
- **Persönliche Erinnerung:** Zusätzlich kann jeder Benutzer unter **Mein Konto** eine eigene Mail einschalten. Sie geht an
  die Adresse seines Kontos (unter **Benutzer**). Eine abweichende Adresse können nur Administratoren für sich eintragen,
  damit niemand über den Mailserver Fremde anschreibt.
- **Mailserver nicht erreichbar:** Der Server versucht es stündlich, höchstens 8 Mal. Danach meldet es die Web-App über der
  Liste und mit einem roten Punkt an „Einstellungen". Administratoren sehen den Grund, Benutzer mit eingeschalteter
  Erinnerung nur, dass die Mails nicht ankommen. **Erneut versuchen** und das Speichern geänderter Angaben beginnen
  sofort neu, sonst geht es am nächsten Tag zur gewählten Uhrzeit mit neuen 8 Versuchen weiter. Die Meldung bleibt, bis
  der Mailserver wieder annimmt.
- Lehnt der Mailserver nur eine Adresse ab, bekommen die anderen ihre Mail trotzdem. LiVault nennt den Benutzer.
- War der Server zur gewählten Uhrzeit aus, holt er den Versand am selben Tag nach. Wer den Versand erst nach der
  Uhrzeit einschaltet, startet am nächsten Tag.
- **Zertifikat:** Der eingetragene Servername muss im Zertifikat stehen. Bei einer eigenen Zertifizierungsstelle deren
  Zertifikat als Datei ablegen, die der Dienst lesen darf, `NODE_EXTRA_CA_CERTS=/pfad/ca.pem` in `/etc/livault/livault.env`
  eintragen und den Dienst neu starten.
- Das Kennwort steht in `/var/lib/livault/backup-secrets.json`, nicht in der Datenbank und in keiner Sicherung. Nach dem
  Einspielen auf einem neuen Server neu eingeben, vorher verschickt er nichts. Ausschalten geht auch ohne Kennwort.
- Log: `journalctl -u livault | grep "reminder mail"`, dazu Einträge `mail.*` im Audit-Log.

## Transport: TLS / VPN

Der Server spricht HTTP. Im Heimnetz reicht das hinter der Firewall; für
Fernzugriff einen Reverse-Proxy mit TLS (nginx/Caddy/Traefik, Auth via
Server-TLS-Weiterleitung) oder einen VPN-Tunnel (WireGuard) vor den Port
3001 legen. JWT_SECRET gesetzt lassen; `CORS_ORIGIN` eng setzen, wenn der
Server aus einem fremden Netz erreichbar sein soll.

## Fehlersuche

| Symptom | Ursache | Fix |
|---|---|---|
| exit 139 (Segfault) bei Start | SQLite-Bibliothek + Node 20 | Node 22 installieren (`livault`-Skript oder nodesource) |
| Dienst bleibt nach Update stehen | Build abgebrochen | Protokoll lesen, `update.sh` erneut ausführen, sonst `livault rollback` |
| Anhang am Handy/Desktop nicht speicherbar (`no valid SHA-256`) | Web-Upload auf Servern bis 1.3.7 | ≥ 1.3.8 installieren, danach Gerät synchronisieren |
| Eintrag nicht auffindbar | Suche aktiv oder Tippfehler im Namen | Suchfeld leeren |
| 500 bei Anhang-Download | (alte Versionen) | ≥ 1.2.2 installieren |
| Anmeldung unendlich „2FA erforderlich" | Uhrabweichung > 60 s | Serverzeit synchronisieren (NTP) |
| 429 beim Login | Rate-Limit (10/15 min Benutzer+IP) | abwarten (Retry-After) oder Env anheben |
| Clients syncen nicht | Gerät am Server entfernt | in der App neu verbinden; Server-Version ≥ 1.3.0 für Apps |
| Website leer | `NODE_ENV=production` + `dist/` fehlt | `npm run build` in `app/` (und `Website/` für die Landingpage) |
| App-Kennwort vergessen | nicht zurücksetzbar | in der App **Kennwort vergessen?**, danach neu verbinden und das alte Gerät entfernen |

## Client-Builds

Werkzeuge, Befehle und Signierung für alle drei Plattformen:
[`docs/BAUEN.md`](https://github.com/Bastis0/LiVault/blob/main/docs/BAUEN.md). Das Wichtigste:

- **Linux:** in `app-desktop/` — `npx tauri build` → AppImage (FUSE nötig im
  Betrieb) + deb (needs libwebkit2gtk-4.1, libgtk-3).
- **Windows:** Node 22, Rust (`stable-msvc`), VS Build Tools („Desktop development
  with C++"), Git; `npx tauri build --bundles nsis` →
  `LiVault_<version>_x64-setup.exe`. Ohne Code-Signatur zeigt Windows eine
  SmartScreen-Warnung (erwartet).
- **Android:** JDK 17 und Android-SDK/NDK; `npx tauri android build
  --target aarch64 --target x86_64 --apk` → universelle APK, signiert mit einem
  eigenen Keystore (`~/.livault-signing` oder `LIVAULT_KEYSTORE_PROPERTIES`,
  anlegen in `docs/BAUEN.md`). Dauerhaft aufbewahren: ohne ihn liefern Updates
  nicht über bestehende Installationen.
- Versionen in `package.json` und `src-tauri/tauri.conf.json`
  gleichziehen (Desktop-Eigenversion, unabhängig vom Server).

## App verteilen und aktualisieren (Auto-Update der Desktop-Apps)

Die Desktop-Apps (Linux, Windows) prüfen über **Einstellungen → Tab „Update"**
(Knopf **„Nach Updates suchen"**) die Update-Quelle und installieren signierte
Updates. Android zeigt im selben Tab nur Version und den Link auf die APK; die
Version kommt aus `latest.json`, der Link wird daraus gebildet. Android lädt den
Manifest-Text über den Android-eigenen HTTPS-Stack (Systemzertifikate).
Ab 0.2.6 laufen auf Android auch alle **https-Serveranfragen** (Sync) über
diesen Stack; http-Adressen bleiben unverändert. Zuvor stürzte die Android-App
bei einer https-Server-URL ab (reqwest/rustls ohne Zertifikatsprüfung auf
Android). Selbstsignierte Zertifikate vertraut Android nur, wenn sie im
System installiert sind.
Nach einem AppImage-Update benennt die App die Datei auf die neue Version um
(nur bei dem Namensschema `LiVault_<Version>_amd64.AppImage`, nie ein
Überschreiben).

**Update-Quelle** und öffentlicher Signaturschlüssel stehen in
`app-desktop/src-tauri/tauri.conf.json` (`plugins.updater.endpoints`, `plugins.updater.pubkey`;
HTTPS Pflicht). Fehlt die Manifestdatei, meldet die App „Update-Suche
fehlgeschlagen". Wer die Programmbauten der Projektseite nutzt, bekommt die
Updates der Projektseite; wer **eigene Bauten** und seine eigene Update-Quelle
verteilt, trägt dort eigene Werte ein und signiert selbst (Ablauf und
Manifestformat: `docs/BAUEN.md`).

**Reihenfolge ab 0.7.0:** erst den Server auf 1.7.0 bringen, dann die Apps.
Andersherum geht nichts verloren, die neuen Felder bleiben nur bis zum
Server-Update auf dem Gerät. Ältere Apps arbeiten mit Server 1.7.0 weiter und
lassen die neuen Felder unberührt. Server 1.8.0 und Apps 0.8.0 sind
voneinander unabhängig: Erinnerungsmails verschickt nur der Server, „Läuft
bald ab" und „Kosten" rechnet jede App selbst.

**Merke:** Die Signatur gilt für genau die ausgelegten Bytes. Wer eine Datei
neu baut oder neu packt, muss neu signieren und das Manifest erneuern.

## Tests / Qualität

- `app/`: `npm test` (vitest), `npm run typecheck:server`
  (Server-Typprüfung), `npm run build` (Frontend), `npx eslint .` (0 Fehler).
- `clients/core/`: `npm test`, `npm run typecheck`.
- `app-desktop/`: `npx vitest run`, `npm run check`; `cd src-tauri && cargo test`; Android-Zweige
  `cargo check --target aarch64-linux-android`.

## Lizenz und Weitergabe

- **GNU AGPL 3** (`AGPL-3.0-only`, ab Server 1.6.4 und Apps 0.6.2): Jeder darf LiVault nutzen, ändern
  und weitergeben, auch gewerblich. Wer es weitergibt, muss den Quelltext unter derselben Lizenz
  mitliefern. Ohne Gewährleistung.
- **Eigene Änderungen am Server:** Wer eine geänderte Version betreibt, muss allen, die sie über das
  Netz nutzen, den geänderten Quelltext anbieten (Abschnitt 13). Für die unveränderte Version ist nichts zu tun.
- **Quelltext:** Der aller Teile liegt öffentlich unter
  `https://github.com/Bastis0/LiVault`; der Server-Zip (`livault-<Version>.zip`)
  enthält den Quelltext zusätzlich, der Lizenztext als `LICENSE` daneben.
- Versionen bis Server 1.6.3 und Apps 0.6.1 erschienen unter CC BY-NC-SA 4.0. Wer sie hat, darf sie
  weiter unter diesen Bedingungen nutzen.
- Bibliotheken und Schriften in LiVault behalten ihre eigenen Lizenzen. Vor einer neuen Abhängigkeit
  prüfen, ob ihre Lizenz zur AGPL 3 passt.
- Der Lizenzhinweis steht in der Seitenleiste der Web-App und der Apps und in der Fußzeile der Website.
