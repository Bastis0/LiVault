#!/bin/bash
# Install LiVault on Debian/Fedora/Arch
# Run as root (sudo)

set -euo pipefail
IFS=$'\n\t'

APP_DIR="/opt/livault"
SERVICE_NAME="livault"
USER_NAME="livault"
GROUP_NAME="livault"
NODE_VERSION="22"
LIVAULT_HOME="/var/lib/livault"
SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_ROOT="$(cd -- "$SCRIPT_DIR/.." && pwd)"
APP_SRC_DIR="$PROJECT_ROOT/app"
WEBSITE_SRC_DIR="$PROJECT_ROOT/Website"

# Admin password (default admin123 if empty)
DEFAULT_ADMIN_PASS="admin123"
ADMIN_PASS="${ADMIN_PASS:-$DEFAULT_ADMIN_PASS}"
if [ -t 0 ]; then
    while true; do
        read -r -s -p "Master-Admin Passwort setzen [${DEFAULT_ADMIN_PASS}]: " ADMIN_INPUT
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

if [ "$(id -u)" -ne 0 ]; then
  echo "Bitte führen Sie dieses Skript als root aus (sudo ./install.sh)."
  exit 1
fi

# shellcheck source=common.sh
. "$SCRIPT_DIR/common.sh"

echo "### LiVault Installer ###"
echo "Erkanntes OS: $(grep PRETTY_NAME /etc/os-release | cut -d= -f2 | tr -d '"')"

# Port selection (interactive if possible)
DEFAULT_PORT="3001"
PORT="${PORT:-$DEFAULT_PORT}"
if [ -t 0 ]; then
    read -r -p "Welcher Port soll verwendet werden? [${PORT}]: " PORT_INPUT
    if [ -n "${PORT_INPUT:-}" ]; then
        PORT="$PORT_INPUT"
    fi
fi
if ! [[ "$PORT" =~ ^[0-9]+$ ]] || [ "$PORT" -lt 1 ] || [ "$PORT" -gt 65535 ]; then
    echo "Ungültiger Port: $PORT"
    exit 1
fi

JWT_SECRET="${JWT_SECRET:-}"
if [ -t 0 ] && [ -z "$JWT_SECRET" ]; then
    read -r -p "JWT_SECRET setzen (leer lassen, um zufällig zu generieren): " JWT_INPUT
    if [ -n "${JWT_INPUT:-}" ]; then
        JWT_SECRET="$JWT_INPUT"
    fi
fi
if [ -z "$JWT_SECRET" ]; then
    JWT_SECRET="$(openssl rand -hex 32)"
    echo "JWT_SECRET wurde zufällig generiert."
fi

# 1. System Update & Dependencies
if [ -f /etc/debian_version ]; then
    echo "Update Debian System..."
    apt-get update && apt-get upgrade -y
    apt-get install -y curl gnupg build-essential git rsync unzip

    # Node.js Install (via NodeSource)
    if ! command -v node &> /dev/null; then
        echo "Installiere Node.js $NODE_VERSION..."
        curl -fsSL https://deb.nodesource.com/setup_$NODE_VERSION.x | bash -
        apt-get install -y nodejs
    fi

elif [ -f /etc/fedora-release ]; then
    echo "Update Fedora System..."
    dnf update -y
    dnf install -y curl git rsync gcc-c++ make unzip

    # Node.js Install
    if ! command -v node &> /dev/null; then
        dnf module install -y nodejs:$NODE_VERSION/common
    fi

elif [ -f /etc/arch-release ]; then
    echo "Update Arch System..."
    pacman -Syu --noconfirm
    pacman -S --noconfirm nodejs npm git rsync unzip base-devel
else
    echo "Nicht unterstütztes Betriebssystem."
    exit 1
fi

# NAS-Sicherung per SMB; ohne das Paket läuft alles andere trotzdem.
if ! command -v smbclient &> /dev/null; then
    if [ -f /etc/debian_version ]; then
        apt-get install -y --no-install-recommends smbclient || true
    elif [ -f /etc/fedora-release ]; then
        dnf install -y samba-client || true
    else
        pacman -S --noconfirm smbclient || true
    fi
    command -v smbclient &> /dev/null || echo "Hinweis: smbclient fehlt, die NAS-Sicherung per SMB ist nicht verfügbar."
fi

# Ensure latest npm
if command -v corepack &>/dev/null; then
    corepack enable
    corepack prepare npm@latest --activate
fi
npm install -g npm@latest

# 2. User & Group Creation
if ! getent group "$GROUP_NAME" >/dev/null; then
    echo "Erstelle Gruppe $GROUP_NAME..."
    groupadd -r "$GROUP_NAME"
fi
if ! id "$USER_NAME" &>/dev/null; then
    echo "Erstelle Benutzer $USER_NAME..."
    useradd -r -g "$GROUP_NAME" -s /bin/false -d "$LIVAULT_HOME" "$USER_NAME"
else
    # Align existing user home if missing and ensure livault home exists for npm cache
    CURRENT_HOME="$(getent passwd "$USER_NAME" | cut -d: -f6)"
    if [ -n "${CURRENT_HOME:-}" ] && [ "$CURRENT_HOME" != "$LIVAULT_HOME" ]; then
        if [ ! -d "$CURRENT_HOME" ]; then
            echo "Setze Home-Verzeichnis von $USER_NAME auf $LIVAULT_HOME..."
            usermod -d "$LIVAULT_HOME" "$USER_NAME"
        else
            echo "Hinweis: Bestehendes Home-Verzeichnis bleibt: $CURRENT_HOME"
        fi
    fi
fi

# 3. Directory Setup
echo "Erstelle Installationsverzeichnis $APP_DIR..."
check_install_dir
systemctl stop "$SERVICE_NAME" 2>/dev/null || true
take_install_dir
mkdir -p "$APP_DIR"
mkdir -p "$LIVAULT_HOME"
chown -R "$USER_NAME:$GROUP_NAME" "$LIVAULT_HOME"
mkdir -p "$APP_DIR/app/data"
mkdir -p "$APP_DIR/app/server/uploads"
mkdir -p "$APP_DIR/incoming"

# 4. Copy Application Files
echo "Kopiere Anwendungsdateien..."
# Kopiere app/
rsync -av --exclude 'node_modules' --exclude 'dist' --exclude 'data' --exclude 'server/uploads' "$APP_SRC_DIR/" "$APP_DIR/app/"

# Kopiere Website/ (falls vorhanden)
if [ -d "$WEBSITE_SRC_DIR" ]; then
    rsync -av --exclude 'node_modules' --exclude 'dist' "$WEBSITE_SRC_DIR/" "$APP_DIR/Website/"
fi

# Versionsstempel (aus einem Release-Paket oder Fallback)
NEW_VERSION="unbekannt"
if [ -f "$PROJECT_ROOT/VERSION" ]; then
    NEW_VERSION="$(head -1 "$PROJECT_ROOT/VERSION" | tr -d '[:space:]')"
    [ -n "$NEW_VERSION" ] || NEW_VERSION="unbekannt"
fi
printf '%s\n' "$NEW_VERSION" > "$APP_DIR/VERSION"

# Setze Berechtigungen: Code gehört root, der Dienst schreibt nur in Datenordner
secure_install_dir

# 5. Build Application
echo "Installiere Abhängigkeiten und baue App..."
build_as_service_user "$APP_DIR/app"

# Website Build (Optional)
if [ -d "$APP_DIR/Website" ]; then
    echo "Baue Website..."
    build_as_service_user "$APP_DIR/Website"
fi

# Ensure admin password is set (default: admin123)
if [ -x "$SCRIPT_DIR/reset-admin-password.sh" ]; then
    echo "Setze Admin-Passwort..."
    ADMIN_PASS="$ADMIN_PASS" "$SCRIPT_DIR/reset-admin-password.sh" --non-interactive
else
    echo "Hinweis: reset-admin-password.sh nicht gefunden, Admin-Passwort bleibt unverändert."
fi

# 6. Systemd Service
echo "Erstelle Systemd Service..."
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
EnvironmentFile=-/etc/$SERVICE_NAME/$SERVICE_NAME.env

[Install]
WantedBy=multi-user.target
EOF

# 6b. Control script for installation / maintenance / update
if [ -x "$SCRIPT_DIR/livault.sh" ]; then
    echo "Installiere Kontrollskript /usr/local/sbin/livault ..."
    install -D -m 644 "$SCRIPT_DIR/common.sh" /usr/local/lib/livault/common.sh
    install -m 750 "$SCRIPT_DIR/livault.sh" /usr/local/sbin/livault
else
    echo "Hinweis: livault.sh nicht gefunden, Kontrollskript bleibt uninstalliert."
fi

# 6c. Write service environment
mkdir -p "/etc/$SERVICE_NAME"
cat <<EOF > /etc/$SERVICE_NAME/$SERVICE_NAME.env
PORT=$PORT
JWT_SECRET=$JWT_SECRET
EOF
chmod 600 "/etc/$SERVICE_NAME/$SERVICE_NAME.env"

# 7. Start Service
echo "Aktiviere und starte Dienst..."
systemctl daemon-reload
systemctl enable "$SERVICE_NAME"
systemctl start "$SERVICE_NAME"

echo "### Installation abgeschlossen! ###"
PRIMARY_IP="$(hostname -I | awk '{print $1}')"
echo "Der Dienst läuft unter Port $PORT."
if [ -n "${PRIMARY_IP:-}" ]; then
    echo "Erreichbar unter: http://${PRIMARY_IP}:${PORT}"
fi
echo "Status prüfen: systemctl status $SERVICE_NAME"
