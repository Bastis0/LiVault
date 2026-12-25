#!/bin/bash
# Update LiVault on Debian/Fedora/Arch
# Run as root (sudo)
#
# Bringt eine bestehende Installation (installiert via install.sh oder aus
# einem Release-Zip) auf den Stand dieses Pakets. Daten (Datenbank und
# Uploads) bleiben erhalten; vor den Änderungen wird ein Backup gelegt.

set -euo pipefail
IFS=$'\n\t'

APP_DIR="/opt/livault"
SERVICE_NAME="livault"
USER_NAME="livault"
GROUP_NAME="livault"
LIVAULT_HOME="/var/lib/livault"
ENV_FILE="/etc/$SERVICE_NAME/$SERVICE_NAME.env"
SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_ROOT="$(cd -- "$SCRIPT_DIR/.." && pwd)"
APP_SRC_DIR="$PROJECT_ROOT/app"
WEBSITE_SRC_DIR="$PROJECT_ROOT/Website"

NEW_VERSION="unbekannt"
if [ -f "$PROJECT_ROOT/VERSION" ]; then
  NEW_VERSION="$(head -1 "$PROJECT_ROOT/VERSION" | tr -d '[:space:]')"
  [ -n "$NEW_VERSION" ] || NEW_VERSION="unbekannt"
fi
OLD_VERSION="unbekannt"
if [ -f "$APP_DIR/VERSION" ]; then
  OLD_VERSION="$(head -1 "$APP_DIR/VERSION" | tr -d '[:space:]')"
  [ -n "$OLD_VERSION" ] || OLD_VERSION="unbekannt"
fi

if [ "$(id -u)" -ne 0 ]; then
  echo "Bitte führen Sie dieses Skript als root aus (sudo ./update.sh)."
  exit 1
fi

# shellcheck source=common.sh
. "$SCRIPT_DIR/common.sh"

# Liest einen Wert, ohne die Datei als Shell-Code auszuführen: Werte mit
# Leerzeichen sind für systemd gültig, würden hier aber als Befehl laufen.
read_env_value() {
    [ -f "$1" ] || return 0
    sed -n -E "s/^[[:space:]]*$2=//p" "$1" | tail -n 1 |
        sed -E -e 's/[[:space:]]+$//' -e 's/^"(.*)"$/\1/' -e "s/^'(.*)'\$/\1/"
}

# Schreibt PORT und JWT_SECRET neu und übernimmt alle anderen Zeilen.
write_env_file() {
    local file="$1" port="$2" secret="$3" temporary
    temporary="$(mktemp "$file.XXXXXX")"
    if [ -f "$file" ]; then
        grep -v -E '^[[:space:]]*(PORT|JWT_SECRET)=' "$file" > "$temporary" || true
    fi
    printf 'JWT_SECRET=%s\nPORT=%s\n' "$secret" "$port" >> "$temporary"
    chmod 600 "$temporary"
    mv -f "$temporary" "$file"
}

echo "### LiVault Updater (v$OLD_VERSION -> v$NEW_VERSION) ###"

check_install_dir

# 0. Programm für die NAS-Sicherung per SMB. Vor dem Stopp, damit der Dienst
#    nicht länger steht; ohne das Paket läuft alles andere weiter.
if ! command -v smbclient >/dev/null 2>&1; then
    echo "Installiere smbclient (NAS-Sicherung per SMB)..."
    if command -v apt-get >/dev/null 2>&1; then
        { apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends smbclient; } || true
    elif command -v dnf >/dev/null 2>&1; then
        dnf install -y samba-client || true
    elif command -v pacman >/dev/null 2>&1; then
        pacman -S --noconfirm smbclient || true
    fi
    command -v smbclient >/dev/null 2>&1 || echo "Hinweis: smbclient fehlt weiterhin, die NAS-Sicherung per SMB ist nicht verfügbar."
fi

# 1. Stop Service
echo "Stoppe Dienst $SERVICE_NAME..."
if systemctl is-active --quiet "$SERVICE_NAME" 2>/dev/null; then
    systemctl stop "$SERVICE_NAME"
fi

# Ab hier darf nur noch root Ordner austauschen, noch vor dem ersten Kopieren.
if ! take_install_dir; then
    systemctl start "$SERVICE_NAME" || true
    exit 1
fi
secure_install_dir

# 2. Backup Critical Data (Datenbank + Anhänge + bisherigen Code)
BACKUP_DIR="$APP_DIR/backup/$(date +%Y%m%d%H%M%S)"
echo "Erstelle Sicherungskopie in $BACKUP_DIR ..."
mkdir -p "$BACKUP_DIR"
chmod 700 "$APP_DIR/backup"
if [ -d "$APP_DIR/app/data" ]; then
    cp -a "$APP_DIR/app/data" "$BACKUP_DIR/data"
fi
if [ -d "$APP_DIR/app/server/uploads" ]; then
    cp -a "$APP_DIR/app/server/uploads" "$BACKUP_DIR/uploads"
fi
# Bisherigen Code sichern (ohne node_modules/dist) für einen manuellen
# Rollback, falls das Update schiefgeht.
CODE_BACKUP_OK=1
rsync -a --exclude 'node_modules' --exclude 'dist' --exclude 'dist-server' \
      --exclude 'data' --exclude 'server/uploads' \
      "$APP_DIR/app/" "$BACKUP_DIR/app-code/" 2>/dev/null || CODE_BACKUP_OK=0
[ -f "$APP_DIR/VERSION" ] && cp -a "$APP_DIR/VERSION" "$BACKUP_DIR/VERSION.old"

# 3. Update Code (Preserve Data & Uploads)
echo "Aktualisiere Dateien..."
# Kopiere app/ aber schütze data/ und uploads/
rsync -av --exclude 'node_modules' --exclude 'data' --exclude 'server/uploads' --exclude 'dist' "$APP_SRC_DIR/" "$APP_DIR/app/"

# Kopiere Website/ (falls vorhanden)
if [ -d "$WEBSITE_SRC_DIR" ]; then
    rsync -a --exclude 'node_modules' --exclude 'dist' "$WEBSITE_SRC_DIR/" "$APP_DIR/Website/"
fi

# In der neuen Version weggefallene Dateien entfernen, nur mit Sicherung davor.
if [ "$CODE_BACKUP_OK" = 1 ]; then
    remove_stale_files "$APP_SRC_DIR" "$APP_DIR/app" src server public scripts ||
        echo "Hinweis: Alte Programmdateien wurden nicht vollständig entfernt."
    if [ -d "$WEBSITE_SRC_DIR" ]; then
        remove_stale_files "$WEBSITE_SRC_DIR" "$APP_DIR/Website" src public livault ||
            echo "Hinweis: Alte Website-Dateien wurden nicht vollständig entfernt."
    fi
else
    echo "Hinweis: Der bisherige Code ließ sich nicht sichern, alte Programmdateien bleiben liegen."
fi

# Neue Dateien für den Dienstbenutzer lesbar machen, der Build läuft als dieser.
secure_install_dir

# 4. Rebuild Application
echo "Aktualisiere Abhängigkeiten und baue App..."
build_as_service_user "$APP_DIR/app"

# Website Build (Optional)
if [ -d "$APP_DIR/Website" ]; then
    echo "Baue Website..."
    build_as_service_user "$APP_DIR/Website"
fi

# 5. Database Migrations (Handled by App Startup)
echo "Datenbank-Updates werden beim Start der App automatisch durchgeführt."

# 6. Systemd Unit & Environment aktualisieren (alle Werte aus livault.env
#    bleiben bei bestehenden Installationen erhalten)
PORT="$(read_env_value "$ENV_FILE" PORT)"
JWT_SECRET="$(read_env_value "$ENV_FILE" JWT_SECRET)"
DEFAULT_PORT="3001"
PORT="${PORT:-$DEFAULT_PORT}"
if ! [[ "$PORT" =~ ^[0-9]+$ ]] || [ "$PORT" -lt 1 ] || [ "$PORT" -gt 65535 ]; then
    echo "Ungültiger konfigurierter Port: $PORT – verwende $DEFAULT_PORT."
    PORT="$DEFAULT_PORT"
fi
if [ -z "$JWT_SECRET" ]; then
    JWT_SECRET="$(openssl rand -hex 32)"
    echo "JWT_SECRET fehlte – neu generiert."
fi

echo "Schreibe Systemd Unit $SERVICE_NAME.service..."
cat <<EOF > /etc/systemd/system/$SERVICE_NAME.service
[Unit]
Description=LiVault License Manager
After=network.target

[Service]
Type=simple
User=$USER_NAME
Group=$GROUP_NAME
StateDirectory=livault
StateDirectoryMode=0750
WorkingDirectory=$APP_DIR/app
ExecStart=/usr/bin/env npm run server
Restart=always
RestartSec=10
Environment=NODE_ENV=production
Environment=PORT=$PORT
EnvironmentFile=-$ENV_FILE

[Install]
WantedBy=multi-user.target
EOF

mkdir -p "/etc/$SERVICE_NAME"
write_env_file "$ENV_FILE" "$PORT" "$JWT_SECRET"
chown root:root "$ENV_FILE"

# 7. Build-Ergebnisse und alles Übrige wieder root geben
secure_install_dir

# 7b. Control script for maintenance / update
if [ -x "$SCRIPT_DIR/livault.sh" ]; then
    install -D -m 644 "$SCRIPT_DIR/common.sh" /usr/local/lib/livault/common.sh
    install -m 750 "$SCRIPT_DIR/livault.sh" /usr/local/sbin/livault
fi

# 8. Versionsstempel setzen und Dienst starten
printf '%s\n' "$NEW_VERSION" > "$APP_DIR/VERSION"
chown "root:$GROUP_NAME" "$APP_DIR/VERSION"
chmod 640 "$APP_DIR/VERSION"

echo "Starte Dienst neu..."
systemctl daemon-reload
systemctl start "$SERVICE_NAME"

echo "### Update erfolgreich abgeschlossen (v$OLD_VERSION -> v$NEW_VERSION)! ###"
echo "Status prüfen: systemctl status $SERVICE_NAME"
echo "Backup/Code der Vorversion: $BACKUP_DIR"
