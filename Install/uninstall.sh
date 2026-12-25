#!/bin/bash
# Uninstall LiVault (remove installed files, service, user/group)
# Run as root (sudo)

set -euo pipefail
IFS=$'\n\t'

APP_DIR="/opt/livault"
SERVICE_NAME="livault"
USER_NAME="livault"
GROUP_NAME="livault"
LIVAULT_HOME="/var/lib/livault"
ENV_DIR="/etc/$SERVICE_NAME"
ENV_FILE="$ENV_DIR/$SERVICE_NAME.env"

if [ "$(id -u)" -ne 0 ]; then
  echo "Bitte führen Sie dieses Skript als root aus (sudo ./uninstall.sh)."
  exit 1
fi

echo "### LiVault Deinstallation ###"
echo "Hinweis: Auch Datenbank und Schlüssel werden gelöscht. Danach lassen sich nur noch Sicherungen mit Passphrase (.lvbackup) einspielen."

# Stop and disable service if present
if systemctl list-unit-files | grep -q "^${SERVICE_NAME}\.service"; then
  echo "Stoppe und deaktiviere Dienst..."
  systemctl stop "$SERVICE_NAME" || true
  systemctl disable "$SERVICE_NAME" || true
  rm -f "/etc/systemd/system/$SERVICE_NAME.service"
  systemctl daemon-reload
  systemctl reset-failed "$SERVICE_NAME" || true
else
  echo "Dienst $SERVICE_NAME nicht gefunden, überspringe."
fi

# Remove installed files
if [ -d "$APP_DIR" ]; then
  echo "Entferne Installationsverzeichnis $APP_DIR..."
  rm -rf "$APP_DIR"
fi

rm -rf /usr/local/lib/livault
rm -f /usr/local/sbin/livault

# Remove app user home/cache
if [ -d "$LIVAULT_HOME" ]; then
  echo "Entferne Home-Verzeichnis $LIVAULT_HOME samt Datenbankschlüssel..."
  rm -rf "$LIVAULT_HOME"
fi

# Remove env file
if [ -f "$ENV_FILE" ]; then
  echo "Entferne Umgebungsdatei $ENV_FILE..."
  rm -f "$ENV_FILE"
fi
if [ -d "$ENV_DIR" ]; then
  rmdir "$ENV_DIR" 2>/dev/null || true
fi

# Remove user and group
if id "$USER_NAME" &>/dev/null; then
  echo "Entferne Benutzer $USER_NAME..."
  userdel "$USER_NAME" || true
fi
if getent group "$GROUP_NAME" >/dev/null; then
  echo "Entferne Gruppe $GROUP_NAME..."
  groupdel "$GROUP_NAME" || true
fi

echo "### Deinstallation abgeschlossen! ###"
echo "Hinweis: Quellverzeichnis bleibt unverändert."
