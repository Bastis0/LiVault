#!/bin/bash
# Baut ein Installations-/Update-Paket (Zip) für LiVault.
#
# Das Zip enthält die komplette Source (ohne node_modules, Build-Ausgaben,
# Datenbanken, Uploads und data.csv) sowie die Install-/Update-Skripte.
# Es ist die Quelle für eine Neuinstallation (install.sh) und Updates
# (update.sh) auf einem Zielsystem.
#
# Aufruf:
#   ./package-release.sh [VERSION]
#     VERSION   optional, überschreibt die Version aus app/package.json
#
# Ausgabe: releases/livault-<version>.zip im Projektverzeichnis

set -euo pipefail
IFS=$'\n\t'

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_ROOT="$(cd -- "$SCRIPT_DIR/.." && pwd)"
APP_SRC_DIR="$PROJECT_ROOT/app"
WEBSITE_SRC_DIR="$PROJECT_ROOT/Website"

if [ "$(id -u)" -eq 0 ]; then
  echo "Hinweis: Skript nicht als root ausführen – die Archiv-Dateien gehören dir, nicht root."
fi

# Version aus app/package.json lesen (Fallback), CLI-Argument überschreibt
VERSION="${1:-}"
if [ -z "$VERSION" ]; then
  VERSION="$(sed -n 's/.*"version" *: *"\([^"]*\)".*/\1/p' "$APP_SRC_DIR/package.json" | head -1)"
fi
if [ -z "$VERSION" ]; then
  echo "Fehler: Version weder als Argument noch aus app/package.json erkannt."
  exit 1
fi

# Benötigte Werkzeuge prüfen
for tool in rsync zip; do
  if ! command -v "$tool" &>/dev/null; then
    echo "Fehler: $tool fehlt. Bitte installieren (z. B. pacman -S $tool)."
    exit 1
  fi
done

RELEASE_DIR="$PROJECT_ROOT/releases"
STAGE="$(mktemp -d)"
trap 'rm -rf "$STAGE"' EXIT
PKG_NAME="livault-${VERSION}"
PKG_DIR="$STAGE/$PKG_NAME"

mkdir -p "$PKG_DIR/app" "$PKG_DIR/Install"

# --- app/ (Source, ohne Laufzeit- und Build-Daten) ------------------------
rsync -a --delete \
  --exclude 'node_modules/' \
  --exclude 'dist/' \
  --exclude 'dist-server/' \
  --exclude 'data/' \
  --exclude 'server/uploads/' \
  --exclude 'server.log' \
  --exclude '*.db' \
  --exclude '*.db-shm' \
  --exclude '*.db-wal' \
  --exclude '*.db-journal' \
  --exclude '.env' \
  --exclude '.env.*' \
  "$APP_SRC_DIR/" "$PKG_DIR/app/"

# --- Website/ (falls vorhanden) -------------------------------------------
if [ -d "$WEBSITE_SRC_DIR" ]; then
  mkdir -p "$PKG_DIR/Website"
  # livault/ holds the homepage handover material (internal notes), not part of the server.
  rsync -a --delete \
    --exclude '/livault/' \
    --exclude 'node_modules/' \
    --exclude 'dist/' \
    --exclude '.env' \
    --exclude '.env.*' \
    "$WEBSITE_SRC_DIR/" "$PKG_DIR/Website/"
fi

# --- Install/-Skripte + Doku ----------------------------------------------
rsync -a --delete "$SCRIPT_DIR/" "$PKG_DIR/Install/"

cp "$PROJECT_ROOT/LICENSE" "$PKG_DIR/LICENSE"

# --- Versionsstempel -------------------------------------------------------
printf '%s\n' "$VERSION" > "$PKG_DIR/VERSION"

# Keine sensiblen Dateien im Paket (hier als harte Kontrolle, obwohl die
# Excludes oben sie ohnehin nicht mitnehmen sollten):
for f in data.csv; do
  if find "$PKG_DIR" -name "$f" | grep -q .; then
    echo "Fehler: $f im Paket gefunden – Abbruch."
    exit 1
  fi
done

# --- Zip bauen --------------------------------------------------------------
mkdir -p "$RELEASE_DIR"
OUT_ZIP="$RELEASE_DIR/${PKG_NAME}.zip"
rm -f "$OUT_ZIP"
( cd "$STAGE" && zip -qr -X "$OUT_ZIP" "$PKG_NAME" )

ZIP_SIZE="$(du -h "$OUT_ZIP" | cut -f1)"
ZIP_FILES="$(unzip -l "$OUT_ZIP" | tail -1 | awk '{print $2}')"
echo "### Release-Paket erstellt ###"
echo "Datei : $OUT_ZIP"
echo "Version: $VERSION"
echo "Größe : $ZIP_SIZE ($ZIP_FILES Dateien)"
echo ""
echo "Verwendung auf dem Zielsystem:"
echo "  unzip $PKG_NAME.zip && cd $PKG_NAME/Install"
echo "  chmod +x install.sh update.sh reset-admin-password.sh"
echo "  sudo ./install.sh    (Neuinstallation)"
echo "  sudo ./update.sh     (bestehende Instanz aktualisieren)"
