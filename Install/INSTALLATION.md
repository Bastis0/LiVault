# LiVault - Installationshandbuch (Debian, Fedora, Arch)

Dieses Handbuch führt dich Schritt für Schritt durch die Installation von LiVault auf einem frischen Linux-System ohne grafische Benutzeroberfläche (Headless).

## 0. Systemanforderungen und Ressourcenempfehlung

LiVault ist auf Effizienz getrimmt und benötigt nur wenig Ressourcen. Wenn du LiVault in einer VM (Virtual Machine) oder einem LXC-Container (z.B. in Proxmox) betreiben möchtest, empfehlen wir folgende Konfiguration:

### Empfohlene Ressourcen (Sorglos-Konfiguration):
*   **CPU:** 1 - 2 vCores (1 Core reicht im Betrieb völlig aus, 2 Cores beschleunigen den Build-Prozess).
*   **Arbeitsspeicher (RAM):**
    *   **LXC-Container:** 512 MB (Node.js benötigt im Betrieb ca. 150 MB).
    *   **VM (Virtual Machine):** 1 GB (inklusive Betriebssystem-Overhead).
*   **Speicherplatz (HDD/SSD):** 10 - 20 GB (davon belegt das System ca. 2-3 GB, der Rest steht für deine Lizenz-Anhänge und automatische Backups zur Verfügung).
*   **Swap:** Ein Swap-Speicher von ca. 1 GB wird empfohlen, falls das System weniger als 1 GB RAM hat, um den Build-Prozess stabil abzuwickeln.

### Betriebssysteme:
*   Debian 11 oder neuer (empfohlen)
*   Fedora 40 oder neuer
*   Arch Linux (aktuellster Stand)

---

## 1. Voraussetzungen

Bevor du beginnst, stelle sicher, dass folgende Punkte erfüllt sind:

*   **Hardware:** Ein PC oder Server (z.B. Raspberry Pi, alter Laptop oder VPS).
*   **Betriebssystem:** Ein frisch installiertes Linux (Debian 11+, Fedora 40+ oder Arch Linux).
*   **Internetverbindung:** Erforderlich für System-Updates und das Laden von Paketen.
*   **Benutzerrechte:** Du benötigst `root`-Rechte oder `sudo`-Zugriff.

## 2. Vorbereitung

Logge dich auf deinem Linux-System ein (lokal oder per SSH).

### System aktualisieren (Optional, aber empfohlen)
Obwohl das Installationsskript dies automatisch tut, kannst du es vorab manuell anstoßen:

**Debian/Ubuntu:**
```bash
sudo apt update && sudo apt upgrade -y
```

**Fedora:**
```bash
sudo dnf update -y
```

**Arch Linux:**
```bash
sudo pacman -Syu
```

## 3. LiVault herunterladen

Es gibt zwei Wege, LiVault auf deinen Server zu bringen:

### Variante A: Release-Zip (empfohlen für Neuaufsetzungen)

Auf deinem Entwicklungsrechner erstellst du ein fertiges Installationspaket:

```bash
cd LiVault
./Install/package-release.sh          # Version kommt aus app/package.json
# oder mit ausdrücklicher Versionsangabe:
./Install/package-release.sh 1.2.0
```

Das Ergebnis liegt unter `releases/livault-<version>.zip` und enthält die
komplette Source (keine `node_modules`, keine Build-Ausgaben, keine
Datenbanken, keine Anhänge und **keine** `data.csv`), die
Installations-/Update-Skripte und die Datei `VERSION`.

Das Zip auf den Server bringen und installieren:

```bash
unzip livault-<version>.zip
cd livault-<version>/Install
chmod +x install.sh update.sh reset-admin-password.sh
sudo ./install.sh
```

### Variante B: Git-Checkout

Du kannst die LiVault-Dateien per Git herunterladen:

```bash
# Git installieren, falls noch nicht vorhanden
# Debian: sudo apt install git -y
# Fedora: sudo dnf install git -y
# Arch: sudo pacman -S git

git clone <adresse-des-repositorys> livault
cd livault/Install
```

*(Hinweis: Setze die Adresse deines Repositorys ein oder lade die Dateien per SFTP in ein Verzeichnis deiner Wahl hoch.)*

## 4. Installation durchführen

Wechsle in das Verzeichnis `Install` innerhalb des LiVault-Ordners.

1.  **Skripte ausführbar machen:**
    ```bash
    chmod +x install.sh update.sh reset-admin-password.sh
    ```

2.  **Installation starten:**
    ```bash
    sudo ./install.sh
    ```

**Was das Skript für dich erledigt:**
*   Aktualisiert das System und installiert Node.js 22 & NPM. Ein vorhandenes Node.js bleibt unverändert, prüfe dann vorher mit `node -v`, dass es Version 22 oder neuer ist (Node 20 stürzt ab).
*   Erstellt einen eigenen System-Benutzer namens `livault`.
*   Richtet das Verzeichnis `/opt/livault` ein.
*   Kompiliert die Anwendung und die Website.
*   Erstellt einen Autostart-Dienst (Systemd).
*   Fragt nach dem Master-Admin Passwort (leer = Standard `admin123`).

## 5. Nach der Installation

Sobald das Skript fertig ist, läuft LiVault im Hintergrund.

### Erreichbarkeit
Die App ist standardmäßig über Port **3001** erreichbar.
Öffne deinen Browser und gib die IP-Adresse deines Servers ein:
`http://deine-server-ip:3001`

### Standard-Login
*   **Benutzer:** `admin`
*   **Passwort:** Wird während der Installation gesetzt (Standard: `admin123` bei leerer Eingabe).
*(Bitte ändere das Passwort sofort nach dem ersten Login in den Profileinstellungen!)*

## 6. Verwaltung des Dienstes

Du kannst LiVault wie ein Profi über den Befehl `systemctl` steuern:

*   **Status prüfen:** `sudo systemctl status livault`
*   **Stoppen:** `sudo systemctl stop livault`
*   **Starten:** `sudo systemctl start livault`
*   **Neu starten:** `sudo systemctl restart livault`

Der Dienst startet bei jedem Server-Reboot automatisch mit.

## 6a. Kontrollskript `livault`

Die Installation legt das Kontrollskript unter `/usr/local/sbin/livault` ab.
Ohne Parameter bzw. mit `livault help` gibt es die Befehlsübersicht im
Ultimate-Status-Design aus.

**Pflege:**
| Befehl | Wirkung |
|---|---|
| `livault status` | Ultimate Status: Dienst, Erreichbarkeit, Version, DB-Größen, Lizenzen, Backups, RAM, Disk, Fehler 24h |
| `livault update` | Update aus `/opt/livault/incoming/` einspielen (vorher `j/N`, danach Health-Check; bei Failure-Hinweis auf Rollback) |
| `livault rollback` | Code, **Datenbank und Anhänge** auf das neueste Backup aus `/opt/livault/backup/` zurücksetzen; spätere Änderungen gehen verloren (nur nach Eingabe von `JA`) |
| `livault rechte` | Dateirechte neu setzen: Code und Backups gehören root, Daten und Anhänge dem Dienst |
| `livault cleanup` | Alte Backups löschen (Aufbewahrung: 5) |

**Betrieb:**
| Befehl | Wirkung |
|---|---|
| `livault restart` | Neustart mit HTTP-Check (wartet bis 200 OK) |
| `livault up` / `livault down` | Dienst starten / stoppen |
| `livault logs [n]` | Letzte n Protokollzeilen von `journalctl -u livault` |
| `livault ui` | Interaktives Menü (Alias: `livault menu`) |
| `livault login-banner` | Block für `/root/.bashrc` ausgeben (Login-Banner ohne Netzwerkzugriff) |

### Update über das Kontrollskript (empfohlen)

Neues Release-Zip auf den Server laden und:

```bash
mkdir -p /opt/livault/incoming
cp livault-<neue-version>.zip /opt/livault/incoming/
livault update        # zeigt v-alt -> v-neu, fragt nach, spielt ein, prüft HTTP
```

Alle Aktionen werden in `/var/log/livault-maint.log` protokolliert.

**Login-Banner:** Mit `sudo livault login-banner >> /root/.bashrc` erscheint
bei jeder SSH-Session eine kompakte Statuszeile (Version, Dienststatus,
Disk) – ohne Netzwerkabfrage. Der Block ist mit
`# --- LiVault Login-Info ---` markiert und kann so später sauber ersetzt
oder entfernt werden.

## 7. Updates einspielen

Wenn es eine neue Version von LiVault gibt, kannst du diese einspielen, **ohne deine Daten oder Benutzer zu verlieren**.

### Mit einem Release-Zip (empfohlen)

Auf deinem Entwicklungsrechner ein neues Paket bauen (siehe Abschnitt 3),
auf den Server laden und dort:

```bash
unzip livault-<neue-version>.zip
cd livault-<neue-version>/Install
chmod +x install.sh update.sh reset-admin-password.sh
sudo ./update.sh
```

`update.sh` zeigt am Anfang, von welcher auf welche Version aktualisiert wird (z. B. `v1.0.0 -> v1.2.0`).

### Aus einem Git-Checkout

1.  Lade die neuen Dateien in dein Quellverzeichnis (z.B. per `git pull`).
2.  Führe das Update-Skript aus:
    ```bash
    cd Install
    sudo ./update.sh
    ```

**Was das Update-Skript macht:**
*   Stoppt den Dienst sicher.
*   Erstellt ein Backup deiner Datenbank **und deiner Anhänge (Uploads)** unter `/opt/livault/backup/<zeitstempel>/` – zusätzlich sichert es dort den kompletten bisherigen Programmcode, so dass du bei Problemen mit `livault rollback` zurückkannst.
*   Aktualisiert den Programmcode (deine Lizenzen und User bleiben erhalten!).
*   Führt eventuelle Datenbank-Erweiterungen automatisch durch. Ab 1.9.0 wird die Datenbank beim ersten Start verschlüsselt (Administratorhandbuch, „Verschlüsselte Datenbank“).
*   Schreibt die systemd-Unit und `/etc/livault/livault.env` neu. Alle Einträge in `livault.env` bleiben dabei erhalten.
*   Installiert bei Bedarf `smbclient` für die Sicherung aufs NAS. Klappt das nicht, läuft das Update trotzdem weiter.
*   Setzt die Version in `/opt/livault/VERSION`.
*   Startet den Dienst neu.

## 8. Admin-Passwort zurücksetzen

Falls du das Admin-Passwort vergessen hast, kannst du es direkt auf dem Server zurücksetzen:

```bash
cd Install
sudo ./reset-admin-password.sh
```

Das Skript fragt immer nach dem neuen Passwort (wenn `ADMIN_PASS` nicht gesetzt ist), setzt es in der Datenbank und startet den Dienst neu. Leere Eingabe setzt `admin123`. Eine aktive 2FA bleibt bestehen.

## 9. Sync-Schnittstelle für Clients

Statt der Web-Oberfläche können sich auch Geräte (Tauri-Clients) an LiVault synchronisieren:

*   `POST /api/auth/device` – Gerät mit Benutzername/Passwort (optional 2FA) registrieren; liefert ein langlebiges Device-Token
*   `POST /api/sync/pull` / `POST /api/sync/push` – Änderungen seit dem letzten Stand abholen bzw. hochsenden
*   `PUT /api/sync/attachments/:uuid/content` – binären Inhalt eines Anhangs hochladen (Header `x-sha256` ist Pflicht, der Hash wird geprüft)
*   `GET /api/sync/attachments/:uuid` – Anhang-Inhalt herunterladen

Alle Aufrufe außer der Geräteregistrierung verlangen das Device-Token als `Authorization: Bearer <token>`; die Zugriffsrechte sind dieselben wie in der Web-Oberfläche.

## 9a. Web-Zugriffsverwaltung (ab Version 1.2.0)

In der Web-Oberfläche lässt sich pro Lizenz im Dialog steuern, wer sie sehen darf (Sichtbarkeits-Umschalter) und sie gezielt für einzelne Nutzer oder Gruppen freigeben. Dafür genutzt werden:

*   `PUT /api/licenses/:id/visibility` – Sichtbarkeit setzen (Audit: `share.visibility`)
*   `GET/POST/DELETE /api/licenses/:id/shares` – Freigaben lesen, anlegen und entfernen (Audit: `share.add` / `share.remove`)
*   `GET /api/directory` – Liste der aktiven Nutzer (id, Benutzername, Anzeigename, is_active) und Gruppen (id, Name) für die Freigabe-Auswahl; keine E-Mail-Adressen

Anhänge werden nur noch über `GET /api/attachments/:id/file` ausgeliefert (Login + Prüfung, ob der Angemeldete die Lizenz sehen darf). Die bisher statische Route unter `/uploads/...` ist entfallen – alte Direktlinks (z. B. aus E-Mails oder Wikis) liefern dort 404. Nach dem Update offene Browser-Tabs einmal neu laden, sonst verweisen alte Anhang-Links noch auf den entfernten `/uploads`-Pfad.

## 9b. Deinstallation

`sudo ./uninstall.sh` im Ordner `Install` entfernt Dienst, Benutzer und `/opt/livault` **samt Datenbank, Anhängen und allen Backups, ohne Rückfrage**. Vorher alles Wichtige sichern. Das Kontrollskript `/usr/local/sbin/livault` bleibt liegen.

## 10. Fehlerbehebung (Troubleshooting)

*   **Dienst startet nicht?** Prüfe die Logs mit: `journalctl -u livault -f`
*   **Port belegt?** Stelle sicher, dass kein anderer Dienst Port 3001 nutzt.
*   **Berechtigungen?** Das Skript setzt alle Rechte korrekt für den User `livault`. Manuelle Änderungen im Ordner `/opt/livault` sollten vermieden werden.

---
Viel Freude mit LiVault! Bei Fragen schaue in die `app/TECHNICAL_OVERVIEW.md`.
