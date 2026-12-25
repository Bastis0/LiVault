#!/bin/bash
# Reset admin password in LiVault database
# Run as root (sudo). Uses ADMIN_PASS env or prompts.

set -euo pipefail
IFS=$'\n\t'

APP_DIR="/opt/livault"
DB_PATH="$APP_DIR/app/data/licenses.db"
USER_NAME="livault"
GROUP_NAME="livault"
LIVAULT_HOME="/var/lib/livault"
SERVICE_NAME="livault"
ENV_FILE="/etc/$SERVICE_NAME/$SERVICE_NAME.env"
# shellcheck source=common.sh
. "$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)/common.sh"

if [ "$(id -u)" -ne 0 ]; then
  echo "Bitte führen Sie dieses Skript als root aus (sudo ./reset-admin-password.sh)."
  exit 1
fi

if [ ! -f "$APP_DIR/app/server/cli.ts" ]; then
  echo "Installiert ist eine Version vor 1.9.0. Bitte das Skript aus dem Paket dieser Version verwenden."
  exit 1
fi

ADMIN_PASS="${ADMIN_PASS:-}"
if [ -t 0 ] && [ -z "$ADMIN_PASS" ]; then
  while true; do
    read -r -s -p "Neues Admin-Passwort (leer = admin123): " ADMIN_INPUT
    echo
    read -r -s -p "Passwort wiederholen: " ADMIN_INPUT_CONFIRM
    echo
    if [ "${ADMIN_INPUT:-}" != "${ADMIN_INPUT_CONFIRM:-}" ]; then
      echo "Passwörter stimmen nicht überein. Bitte erneut eingeben."
      continue
    fi
    if [ -n "${ADMIN_INPUT:-}" ]; then
      if [ "${#ADMIN_INPUT}" -lt 8 ]; then
        read -r -p "Passwort ist kurz (<8 Zeichen). Trotzdem verwenden? [y/N]: " SHORT_OK
        if [ "${SHORT_OK:-}" != "y" ] && [ "${SHORT_OK:-}" != "Y" ]; then
          continue
        fi
      fi
      ADMIN_PASS="$ADMIN_INPUT"
    fi
    break
  done
fi

if [ -z "$ADMIN_PASS" ]; then
  ADMIN_PASS="admin123"
fi

DB_DIR="$(dirname "$DB_PATH")"
mkdir -p "$DB_DIR"
chown -R "$USER_NAME:$GROUP_NAME" "$DB_DIR"

echo "Stoppe Dienst (falls aktiv)..."
if systemctl is-active --quiet "$SERVICE_NAME"; then
  systemctl stop "$SERVICE_NAME"
fi

echo "Setze Admin-Passwort in der Datenbank..."
cli_env
rc=0
# Das Passwort nur über die Umgebung, Argumente sieht jeder Benutzer in der Prozessliste.
# Eigene Sitzung ohne Terminal, sonst könnte der Dienstbenutzer dort Eingaben für root absetzen.
(cd "$APP_DIR/app" && ADMIN_PASS="$ADMIN_PASS" runuser -u "$USER_NAME" -- \
  setsid --wait env "${CLI_ENV[@]}" node_modules/.bin/tsx server/cli.ts reset-admin </dev/null) || rc=$?
[ "$rc" = 0 ] || echo "Fehler: Das Passwort wurde nicht gesetzt."

echo "Starte Dienst neu..."
if ! systemctl start "$SERVICE_NAME"; then
  echo "Hinweis: Dienst konnte nicht gestartet werden. Bitte prüfen mit: systemctl status $SERVICE_NAME"
fi

[ "$rc" = 0 ] && echo "Fertig."
exit "$rc"
