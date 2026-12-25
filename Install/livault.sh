#!/bin/bash
# livault.sh - LiVault ULTIMATE STATUS, Pflege und Update-Kontrolle
# Installation: /usr/local/sbin/livault  (via install.sh bzw. update.sh)
# Design nach Wesley-Shell-Script-Design (Referenz mailarchiver.sh)

set -Euo pipefail
export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
export LC_ALL=C.UTF-8

if [[ -t 1 ]]; then
  B=$'\e[1m'; D=$'\e[2m'; G=$'\e[32m'; Y=$'\e[33m'; R=$'\e[31m'
  BL=$'\e[34m'; W=$'\e[97m'; N=$'\e[0m'
else
  B=""; D=""; G=""; Y=""; R=""; BL=""; W=""; N=""
fi

# ================== Konfiguration ==================
APP_DIR="/opt/livault"
SERVICE_NAME="livault"
ENV_FILE="/etc/livault/livault.env"
DB_PATH="$APP_DIR/app/data/licenses.db"
UPLOADS_DIR="$APP_DIR/app/server/uploads"
BACKUP_DIR="$APP_DIR/backup"
INCOMING_DIR="$APP_DIR/incoming"
LOGFILE="/var/log/livault-maint.log"
DEFAULT_PORT="3001"
KEEP_BACKUPS="5"             # Backups, die `livault cleanup` aufbewahrt
HEALTH_TIMEOUT="5"           # Sekunden fuer den HTTP-Health-Check

# Schwellwerte
DISK_WARN="70"               # %  gelb
DISK_CRIT="85"               # %  rot
BACKUP_WARN_HOURS="24"       # neuestes Backup: gelb darueber
BACKUP_CRIT_HOURS="168"      # rot darueber (7 Tage)

# Neben dem Skript (Paket) oder installiert
for _common in "$(dirname -- "$(readlink -f -- "${BASH_SOURCE[0]}")")/common.sh" /usr/local/lib/livault/common.sh; do
  # shellcheck source=common.sh
  if [ -f "$_common" ]; then . "$_common"; break; fi
done
unset _common

# ================== Helfer ==================
IND="        "
LINE="======================================================"
_log()    { { printf '%s [%s] %s\n' "$(date '+%F %T')" "$1" "$2" >> "$LOGFILE"; } 2>/dev/null || true; }
banner()  { printf '\n%s%s%s\n' "$BL" "$LINE" "$N"; printf '%s     🔐 %s%s\n' "$BL" "$1" "$N"; printf '%s%s%s\n' "$BL" "$LINE" "$N"; }
footer()  { printf '\n%s%s%s\n\n' "$BL" "$LINE" "$N"; }
framed()  { local title="$1" rc=0; shift; banner "$title"; "$@" || rc=$?; footer; return "$rc"; }
section() { printf '\n%s%s%s\n' "$B$Y" "$1:" "$N"; _log INFO "== $1 =="; }
kv()      { local l="$1:" p; p=$(( 27 - ${#l} )); (( p < 1 )) && p=1; printf '%s│ %s%*s%s\n' "$IND" "$l" "$p" "" "$2${N}"; }
blank()   { printf '%s│\n' "$IND"; }
info()    { printf '%s│ %s\n' "$IND" "$1"; _log INFO "$1"; }
ok()      { printf '%s│ %s✔ %s%s\n' "$IND" "$G" "$1" "$N"; _log OK "$1"; }
warn()    { printf '%s│ %s⚠ %s%s\n' "$IND" "$Y" "$1" "$N"; _log WARN "$1"; }
err()     { printf '%s│ %s✖ %s%s\n' "$IND" "$R" "$1" "$N"; _log ERROR "$1"; }
indent()  { sed "s/^/${IND}│   /"; }
hrow()    { printf '%s│ %s%-22s%s %s\n' "$IND" "$G" "$1" "$N" "$2"; }   # Hilfe-Zeile

require_root() {
  if [ "$(id -u)" -ne 0 ]; then
    err "Diese Aktion muss als root ausgeführt werden (sudo livault $1)."
    return 1
  fi
}

# PORT und JWT_SECRET gezielt aus der Env-Datei holen (kein source)
get_env_value() {
  grep -E "^$1=" "$ENV_FILE" 2>/dev/null | head -1 | cut -d= -f2- || true
}

installed_version() {
  local v=""
  [ -f "$APP_DIR/VERSION" ] && v="$(head -1 "$APP_DIR/VERSION" | tr -d '[:space:]')"
  if [ -z "$v" ]; then v="unbekannt"; fi
  printf '%s' "$v"
}

service_state() {
  systemctl is-active "$SERVICE_NAME" 2>/dev/null || true
}

service_installed() {
  systemctl list-unit-files "$SERVICE_NAME.service" --no-legend 2>/dev/null | grep -q .
}

http_code() {
  curl -s -o /dev/null -w '%{http_code}' -m "$HEALTH_TIMEOUT" "http://127.0.0.1:$1/" 2>/dev/null || echo "000"
}

newest_file() {
  # newest_file <dir> <pattern>  -> Pfad der neuesten Datei (leer, wenn keine)
  local dir="$1" pattern="$2" f=""
  f="$(ls -1t "$dir"/$pattern 2>/dev/null | head -1 || true)"
  if [ -n "$f" ] && [ -f "$f" ]; then printf '%s' "$f"; fi
}

zip_version() {
  # VERSION-Datei aus einem Paket lesen, ohne es zu entpacken
  unzip -p "$1" '*/VERSION' 2>/dev/null | head -1 | tr -d '[:space:]' || true
}

db_counts() {
  # Lizenzen, Papierkorb, Benutzer, Anhänge; leer, wenn nicht lesbar. Nur LESEND.
  # Als Dienstbenutzer: root soll keinen Code aus node_modules laden
  local -a as=()
  if [ "$(id -u)" -eq 0 ]; then as=(runuser -u "$USER_NAME" -- setsid --wait); fi
  if [ -f "$APP_DIR/app/server/cli.ts" ]; then
    (cd "$APP_DIR/app" && "${as[@]}" env "${CLI_ENV[@]}" node_modules/.bin/tsx server/cli.ts counts </dev/null) 2>/dev/null || true
    return 0
  fi
  # Vor 1.9.0 (nach einem Rollback): unverschlüsselte Datenbank
  (cd / && "${as[@]}" node -e '
    try {
      const Database = require("'$APP_DIR'/app/node_modules/better-sqlite3");
      const db = new Database(process.argv[1], { readonly: true });
      const count = from => db.prepare("SELECT COUNT(*) FROM " + from).pluck().get();
      console.log([count("licenses WHERE is_deleted = 0"), count("licenses WHERE is_deleted = 1"), count("users"), count("attachments")].join(" "));
    } catch (e) { process.exit(1); }
  ' "$DB_PATH" </dev/null) 2>/dev/null || true
}

fmt_age() {
  # fmt_age <sekunden> -> human-readable
  local s="$1"
  if [ "$s" -lt 3600 ]; then
    printf '%d Min.' $(( s / 60 ))
  elif [ "$s" -lt 86400 ]; then
    printf '%d h %d Min.' $(( s / 3600 )) $(( (s % 3600) / 60 ))
  else
    printf '%d d %d h' $(( s / 86400 )) $(( (s % 86400) / 3600 ))
  fi
}

# ================== 1. PFLEGE ==================

cmd_update() {
  require_root update || return 1
  local pkg_zip pkg_dir newver oldver choice code
  oldver="$(installed_version)"

  # Quelle finden: 1) entpacktes Paket neben dem Skript, 2) Zip in incoming/
  pkg_dir=""
  if [ -d "$APP_DIR/incoming/app" ] && [ -f "$APP_DIR/incoming/VERSION" ]; then
    pkg_dir="$APP_DIR/incoming"
    info "Update-Quelle: $pkg_dir (vorbereitetes Paket)"
  else
    pkg_zip="$(newest_file "$INCOMING_DIR" '*.zip')"
    if [ -n "$pkg_zip" ]; then
      newver="$(zip_version "$pkg_zip")"
      if [ -z "$newver" ]; then
        err "Im Zip fehlt die VERSION-Datei: $pkg_zip"
        return 1
      fi
      pkg_dir="$(mktemp -d)"
      unzip -q "$pkg_zip" -d "$pkg_dir"
      # Zip enthält ein Unterverzeichnis livault-<version>/ -> dieses verwenden
      local inner
      inner="$(find "$pkg_dir" -mindepth 1 -maxdepth 1 -type d | head -1)"
      if [ -n "$inner" ] && [ -f "$inner/Install/update.sh" ]; then
        pkg_dir="$inner"
      fi
      info "Update-Quelle: $pkg_zip (v$newver)"
    else
      err "Kein Update-Paket gefunden."
      info "Ein Release-Zip nach $INCOMING_DIR/ legen und erneut aufrufen:"
      indent <<< "$D mkdir -p $INCOMING_DIR && cp livault-<version>.zip $INCOMING_DIR/$N"
      return 1
    fi
  fi

  [ -f "$pkg_dir/VERSION" ] && [ -f "$pkg_dir/Install/update.sh" ] || {
    err "Paket unvollständig (VERSION und Install/update.sh werden benötigt)."
    [ -n "${pkg_zip:-}" ] && rm -rf "$pkg_dir"
    return 1
  }

  newver="$(head -1 "$pkg_dir/VERSION" | tr -d '[:space:]')"
  if [ "$newver" = "$oldver" ]; then
    warn "Zielversion $newver ist bereits installiert."
    if ! ask "Trotzdem aktualisieren?"; then [ -n "${pkg_zip:-}" ] && rm -rf "$pkg_dir"; return 0; fi
  fi

  section "Update-Zusammenfassung"
  kv "Vorhanden" "v$oldver"
  kv "Ziel" "${W}v$newver${N}"
  kv "Daten bleiben" "Lizenzen, Benutzer, Anhänge, Port, JWT_SECRET"
  warn "Der Dienst wird während des Updates kurz gestoppt."

  if ! ask "Update auf v$newver starten?"; then
    info "Update abgebrochen."
    [ -n "${pkg_zip:-}" ] && rm -rf "$pkg_dir"
    return 0
  fi

  "$pkg_dir/Install/update.sh"

  section "Kontrolle nach dem Update"
  if [ "$(service_state)" = "active" ]; then
    local port
    port="$(get_env_value PORT)"
    code="$(http_code "${port:-$DEFAULT_PORT}")"
    if [ "$code" = "200" ]; then
      ok "Dienst läuft, HTTP $code"
      if [ -n "${pkg_zip:-}" ]; then
        mkdir -p "$BACKUP_DIR/packages"
        mv "$pkg_zip" "$BACKUP_DIR/packages/" 2>/dev/null || rm -f "$pkg_zip"
        rm -rf "$pkg_dir"
        ok "Zip ins Backup verschoben, temporäres Entpacken aufgeräumt."
      fi
      ok "Update auf v$newver abgeschlossen."
      return 0
    else
      err "HTTP-Check fehlgeschlagen (Code $code) – Rollback möglich: livault rollback"
      return 1
    fi
  else
    err "Dienst ist nicht aktiv – prüfen: journalctl -u $SERVICE_NAME -f"
    info "Rollback möglich: livault rollback"
    return 1
  fi
}

ask() {
  local ans=""
  read -r -p "$1 [j/N]: " ans
  [ "$ans" = "j" ] || [ "$ans" = "J" ] || [ "$ans" = "y" ]
}

cmd_rollback() {
  require_root rollback || return 1
  local latest data_dir="" ans
  latest="$(find "$BACKUP_DIR" -mindepth 1 -maxdepth 1 -type d -name '[0-9]*' 2>/dev/null | sort -r | head -1)"
  latest="${latest##*/}"
  if [ -z "$latest" ] || [ ! -d "$BACKUP_DIR/$latest/app-code" ]; then
    err "Kein Rollback-Material gefunden ($BACKUP_DIR)."
    return 1
  fi

  section "Rollback-Vorschau"
  kv "Backup" "$latest"
  kv "Code" "$BACKUP_DIR/$latest/app-code"
  kv "Daten" "$BACKUP_DIR/$latest/data $R(überschreibt aktive Daten!)$N"
  kv "Anhänge" "$BACKUP_DIR/$latest/uploads $R(überschreibt aktive Anhänge!)$N"
  warn "Der Dienst wird gestoppt, danach folgt Code-Restore + npm ci + Build."

  read -r -p "VOLLSTÄNDIG zurückrollen? Zum Bestätigen JA eingeben: " ans
  if [ "$ans" != "JA" ]; then
    info "Rollback abgebrochen."
    return 0
  fi

  check_install_dir || return 1
  systemctl stop "$SERVICE_NAME" 2>/dev/null || true
  take_install_dir || { systemctl start "$SERVICE_NAME" 2>/dev/null || true; return 1; }
  secure_install_dir || { err "Rechte nicht vollständig gesetzt."; systemctl start "$SERVICE_NAME" 2>/dev/null || true; return 1; }

  info "Restore Programmcode..."
  rsync -a --exclude 'node_modules' --exclude 'dist' --exclude 'dist-server' \
        "$BACKUP_DIR/$latest/app-code/" "$APP_DIR/app/"
  remove_stale_files "$BACKUP_DIR/$latest/app-code" "$APP_DIR/app" src server public scripts ||
    warn "Dateien der neueren Version wurden nicht vollständig entfernt."
  if [ -d "$BACKUP_DIR/$latest/data" ]; then
    info "Restore Datenbank..."
    rm -rf "$APP_DIR/app/data"
    cp -a "$BACKUP_DIR/$latest/data" "$APP_DIR/app/data"
  fi
  if [ -d "$BACKUP_DIR/$latest/uploads" ]; then
    info "Restore Anhänge..."
    rm -rf "$UPLOADS_DIR"
    cp -a "$BACKUP_DIR/$latest/uploads" "$UPLOADS_DIR"
  fi

  if [ -f "$BACKUP_DIR/$latest/VERSION.old" ]; then
    cp -a "$BACKUP_DIR/$latest/VERSION.old" "$APP_DIR/VERSION"
  fi

  info "Node-Module installieren und bauen (dauert einige Minuten)..."
  secure_install_dir && build_as_service_user "$APP_DIR/app" || {
    err "Rebuild fehlgeschlagen – manuell prüfen: journalctl -u $SERVICE_NAME -f"
    systemctl start "$SERVICE_NAME" 2>/dev/null || true
    return 1
  }

  systemctl daemon-reload
  systemctl start "$SERVICE_NAME"
  ok "Rollback abgeschlossen."
  warn "Prüfe den App-Zustand im Browser: livault status"
}

cmd_rechte() {
  require_root rechte || return 1
  check_install_dir || return 1
  local running=0
  [ "$(service_state)" != "active" ] || running=1
  systemctl stop "$SERVICE_NAME" 2>/dev/null || true
  take_install_dir && secure_install_dir || { err "Rechte nicht vollständig gesetzt."; [ "$running" = 0 ] || systemctl start "$SERVICE_NAME"; return 1; }
  [ "$running" = 0 ] || systemctl start "$SERVICE_NAME"
  ok "Rechte gesetzt: Code und Backups gehören root, Daten und Anhänge dem Dienst."
}

cmd_cleanup() {
  require_root cleanup || return 1
  local keep="$KEEP_BACKUPS" dir count removed="" i=0 ans
  [ -d "$BACKUP_DIR" ] || { info "Kein Backup-Verzeichnis – nichts zu tun."; return 0; }
  # Nur Ordner mit Zeitstempel als Namen (14 Ziffern), wie update.sh sie anlegt
  mapfile -d '' -t dirs < <(find "$BACKUP_DIR" -mindepth 1 -maxdepth 1 -type d -regextype posix-extended -regex '.*/[0-9]{14}' -print0 | sort -rz)
  count="${#dirs[@]}"
  if [ "$count" -le "$keep" ]; then
    ok "Nur $count Backups vorhanden (Aufbewahrung: $keep) – nichts zu löschen."
    return 0
  fi
  section "Backups aufräumen"
  for d in "${dirs[@]:$keep}"; do
    removed+="$d "
  done
  kv "Behalten" "${dirs[*]:0:$keep}"
  kv "Löschen" "$removed"
  if ! ask "Löschen bestätigen?"; then
    info "Abgebrochen – nichts gelöscht."
    return 0
  fi
  for d in "${dirs[@]:$keep}"; do
    rm -rf -- "$d" && ok "Gelöscht: $d"
  done
}

# ================== 2. BETRIEB ==================

cmd_status() {
  local port state code ver db_total db_deleted db_users db_att
  port="$(get_env_value PORT)"
  if [ -z "$port" ]; then
    port="$DEFAULT_PORT"
  fi

  banner "LIVAULT ULTIMATE STATUS"

  section "1. System & Erreichbarkeit"
  state="$(service_state)"
  if ! service_installed; then
    kv "Dienst" "${R}● nicht installiert ($SERVICE_NAME.service fehlt)$N"
  elif [ "$state" = "active" ]; then
    kv "Dienst" "${G}● läuft$N"
  else
    kv "Dienst" "${R}● $state$N"
  fi
  if [ -f "$ENV_FILE" ]; then
    kv "Env-Datei" "$BL$ENV_FILE$N"
  else
    kv "Env-Datei" "${Y}fehlt (Installation unvollständig?)$N"
  fi
  if [ "$state" = "active" ]; then
    code="$(http_code "$port")"
    if [ "$code" = "200" ]; then
      kv "Web-Interface" "${G}Bereit ($code)$N"
      kv "URL" "${D}http://$(hostname -I 2>/dev/null | awk '{print $1}'):${port}$N"
    else
      kv "Web-Interface" "${R}Nicht erreichbar (HTTP $code)$N"
    fi
  else
    kv "Web-Interface" "${D}gestoppt (Port $port)$N"
  fi

  section "2. Version & Update"
  ver="$(installed_version)"
  if [ "$ver" = "unbekannt" ]; then
    kv "Installiert" "${W}unbekannt (kein VERSION-Stempel)$N"
  else
    kv "Installiert" "${W}v$ver$N"
  fi
  local pkg_zip zv
  pkg_zip="$(newest_file "$INCOMING_DIR" '*.zip')"
  if [ -n "$pkg_zip" ]; then
    zv="$(zip_version "$pkg_zip")"
    if [ -n "$zv" ] && [ "$zv" != "$ver" ]; then
      kv "Update" "${Y}v$zv bereit in incoming/$N"
      kv "Starten" "${D}livault update$N"
    elif [ -n "$zv" ]; then
      kv "Update" "${G}Paket v$zv bereits installiert$N"
    else
      kv "Update" "${Y}Paket ohne VERSION-Stempel in incoming/$N"
    fi
  else
    kv "Update" "${D}kein Paket in $INCOMING_DIR/$N"
  fi

  section "3. Daten & Sicherungen"
  if [ -f "$DB_PATH" ]; then
    local db_size wal_size
    db_size="$(du -h "$DB_PATH" 2>/dev/null | cut -f1)"
    kv "Datenbank" "$BL$db_size$N"
    if [ -f "$DB_PATH-wal" ]; then
      wal_size="$(du -h "$DB_PATH-wal" 2>/dev/null | cut -f1)"
      kv "WAL" "$BL$wal_size$N"
    fi
  else
    warn "Datenbank nicht gefunden: $DB_PATH"
  fi
  if [ -d "$UPLOADS_DIR" ]; then
    kv "Anhänge" "$BL$(du -sh "$UPLOADS_DIR" 2>/dev/null | cut -f1)$N"
  fi
  if [ -d "$BACKUP_DIR" ]; then
    local nb bage bage_s bcol=""
    nb="$(find "$BACKUP_DIR" -mindepth 1 -maxdepth 1 -type d -name '[0-9]*' 2>/dev/null | sort -r | head -1 | xargs -r basename)"
    if [ -n "$nb" ]; then
      bage_s=$(( $(date +%s) - $(stat -c %Y "$BACKUP_DIR/$nb" 2>/dev/null || date +%s) ))
      bage="$(fmt_age "$bage_s")"
      bcol="$G"
      if [ "$bage_s" -ge "$BACKUP_CRIT_HOURS" ]; then bcol="$R"
      elif [ "$bage_s" -ge "$BACKUP_WARN_HOURS" ]; then bcol="$Y"; fi
      kv "Neuestes Backup" "${bcol}$bage ($nb)$N"
      kv "Backups" "${D}$(find "$BACKUP_DIR" -mindepth 1 -maxdepth 1 -type d -name '[0-9]*' 2>/dev/null | wc -l) (Aufbewahrung: $KEEP_BACKUPS)$N"
    else
      kv "Neuestes Backup" "${D}noch keins$N"
    fi
  else
    warn "Noch kein Backup vorhanden ($BACKUP_DIR)."
  fi

  section "4. Datenbank-Details"
  if [ -f "$DB_PATH" ]; then
    cli_env
    IFS=' ' read -r db_total db_deleted db_users db_att <<< "$(db_counts)"
    if [ -n "$db_total" ]; then
      kv "Lizenzen" "${W}${db_total} aktiv${N}"
      kv "Papierkorb" "$BL${db_deleted:-0}$N"
      kv "Anhänge" "$BL${db_att:-0}$N"
      kv "Benutzer" "$BL${db_users:-0}$N"
    else
      warn "Datenbank nicht lesbar (App läuft, aber Abfrage schlug fehl)."
    fi
  else
    info "Datenbank nicht vorhanden (noch keine Installation?)."
  fi

  section "5. Dienst-Details"
  if [ "$state" = "active" ]; then
    local pid mem restarts
    pid="$(systemctl show -p MainPID --value "$SERVICE_NAME" 2>/dev/null)"
    mem="$(systemctl show -p MemoryCurrent --value "$SERVICE_NAME" 2>/dev/null)"
    restarts="$(systemctl show -p NRestarts --value "$SERVICE_NAME" 2>/dev/null)"
    kv "PID" "$BL${pid:-?}$N"
    if [ -n "$mem" ] && [ "$mem" != "[not set]" ] && [ -n "$mem" ]; then
      kv "RAM" "$BL$(( mem / 1024 / 1024 )) MB$N"
    fi
    if [ "${restarts:-0}" -gt 0 ]; then
      kv "Neustarts" "$Y${restarts}$N"
    else
      kv "Neustarts" "${D}0$N"
    fi
  else
    info "Dienst läuft nicht – keine Details verfügbar."
  fi

  section "6. Speicher & Protokoll"
  local disk col=""
  disk="$(df --output=pcent "$APP_DIR" 2>/dev/null | tail -1 | tr -dc '0-9')"
  if [ -n "$disk" ]; then
    col="$G"
    if [ "$disk" -ge "$DISK_CRIT" ]; then col="$R"
    elif [ "$disk" -ge "$DISK_WARN" ]; then col="$Y"; fi
    kv "Disk /opt/livault" "${col}${disk} %$N"
  else
    warn "Festplatte konnte nicht gelesen werden."
  fi
  if command -v journalctl &>/dev/null; then
    local errcount
    errcount="$(journalctl -u "$SERVICE_NAME" --since -24h -p err --no-pager 2>/dev/null | wc -l)"
    # Kopfzeile von journalctl abziehen
    errcount=$(( errcount > 0 ? errcount - 1 : 0 ))
    if [ "${errcount:-0}" -gt 0 ]; then
      kv "Fehler 24h" "$R${errcount} Einträge$N"
      kv "Ansehen" "${D}livault logs$N"
    else
      kv "Fehler 24h" "${G}0$N"
    fi
  fi

  footer
}

cmd_logs() {
  local lines="${1:-100}"
  banner "LIVAULT PROTOKOLL"
  if command -v journalctl &>/dev/null; then
    journalctl -u "$SERVICE_NAME" -n "$lines" --no-pager 2>/dev/null | indent
    if ! systemctl list-unit-files "$SERVICE_NAME.service" &>/dev/null; then
      warn "Dienst $SERVICE_NAME ist auf diesem System nicht vorhanden."
    fi
  else
    err "journalctl nicht verfügbar."
  fi
  footer
  return 0
}

cmd_down() { framed "LIVAULT STOPPEN" svc_change_stop; }
cmd_up()   { framed "LIVAULT STARTEN"  svc_change_start; }

svc_change_stop() {
  require_root down || return 1
  systemctl stop "$SERVICE_NAME"
  ok "Dienst gestoppt."
}
svc_change_start() {
  require_root up || return 1
  systemctl start "$SERVICE_NAME"
  local port; port="$(get_env_value PORT)"
  sleep 2
  local code; code="$(http_code "${port:-$DEFAULT_PORT}")"
  if [ "$code" = "200" ]; then
    ok "Dienst gestartet, HTTP $code."
  else
    warn "Dienst gestartet, HTTP-Check noch offen (Code $code)."
  fi
}

cmd_restart() {
  require_root restart || return 1
  banner "LIVAULT NEUSTART"
  systemctl restart "$SERVICE_NAME"
  local port; port="$(get_env_value PORT)"
  local i code="000"
  for i in $(seq 1 10); do
    code="$(http_code "${port:-$DEFAULT_PORT}")"
    [ "$code" = "200" ] && break
    sleep 1
  done
  if [ "$code" = "200" ]; then
    ok "Neustart erfolgreich, HTTP $code."
  else
    err "HTTP-Check fehlgeschlagen (Code $code) – prüfen: journalctl -u $SERVICE_NAME -f"
    return 1
  fi
  footer
}

# ================== Login-Banner ==================

cmd_login_banner() {
  # Block zum Einfügen in /root/.bashrc (Start- und Endemarkierung im Block)
  cat <<'BANNER_EOF'
# --- LiVault Login-Info ---
if [[ $- == *i* ]]; then
  _lv_ver=$(head -1 /opt/livault/VERSION 2>/dev/null)
  _lv_state=$(systemctl is-active livault 2>/dev/null || echo "unbekannt")
  _lv_disk=$(df --output=pcent /opt/livault 2>/dev/null | tail -1 | tr -dc '0-9')
  if [[ $_lv_state == active ]]; then _lv_s=$'\e[32m● läuft'; else _lv_s=$'\e[31m● '"$_lv_state"; fi
  _lv_c=$'\e[32m'; (( ${_lv_disk:-0} >= 70 )) && _lv_c=$'\e[33m'; (( ${_lv_disk:-0} >= 85 )) && _lv_c=$'\e[31m'
  _lv_l="======================================================"
  printf '\n\e[34m%s\n     🔐 LIVAULT\n%s\e[0m\n' "$_lv_l" "$_lv_l"
  printf '        │ %-14s \e[32m%s\e[0m\n'  "Version:"   "${_lv_ver:-?}"
  printf '        │ %-14s %s\e[0m\n'        "Status:"    "$_lv_s"
  printf '        │ %-14s %s%s %%\e[0m\n'   "Disk:"      "$_lv_c" "${_lv_disk:-?}"
  printf '        │\n'
  printf '        │ %-14s \e[32m%s\e[0m\n'  "Hilfe:"     "livault"
  printf '        │ Menü:          \e[32m%s\e[0m\n' "livault ui"
  printf '\e[34m%s\e[0m\n\n' "$_lv_l"
  unset _lv_ver _lv_state _lv_disk _lv_s _lv_c _lv_l
fi
# --- /LiVault Login-Info ---
BANNER_EOF
}

# ================== Hilfe ==================

cmd_help() {
  banner "LIVAULT HILFE"
  kv "Skript" "${D}livault (Version- und Pflege-Skript)$N"
  blank
  section "1. Pflege"
  hrow "livault update"    "Update aus incoming/ einspielen (j/N, dann Health-Check)"
  hrow "livault rollback"  "Rückrollen auf letzten Code-Stand (nur nach JA)"
  hrow "livault rechte"    "Dateirechte der Installation neu setzen"
  hrow "livault cleanup"   "Alte Backups löschen (Aufbewahrung: $KEEP_BACKUPS)"
  blank
  section "2. Betrieb"
  hrow "livault status"    "Ultimate Status (Dienst, Version, DB, Backups, RAM)"
  hrow "livault restart"   "Neustart mit HTTP-Check"
  hrow "livault up"        "Dienst starten"
  hrow "livault down"      "Dienst stoppen"
  hrow "livault logs [n]"  "Letzte n Protokollzeilen (Standard: 100)"
  blank
  section "Sonstiges"
  hrow "livault ui"        "Interaktives Menü (Alias: menu)"
  hrow "livault login-banner" ".bashrc-Block für den Login-Banner ausgeben"
  hrow "livault help"      "Diese Hilfe (auch ohne Parameter, -h, --help)"
  blank
  section "Beispiele"
  info "${D}Update-Paket einspielen:$N"
  hrow "cp livault-1.2.0.zip" "${D}nach $INCOMING_DIR/$N"
  hrow "livault update" "${D}Paket prüfen, einspielen, kontrollieren$N"
  blank
  info "Alle Aktionen werden in $LOGFILE protokolliert."
  footer
}

# ================== Menü ==================

cmd_ui() {
  local choice
  while true; do
    banner "LIVAULT MENÜ"
    kv "Version" "${W}v$(installed_version)$N"
    local state; state="$(service_state)"
    if [ "$state" = "active" ]; then
      kv "Status" "$G● läuft$N"
    else
      kv "Status" "$R● $state$N"
    fi
    blank
    section "1. Pflege"
    printf '%s│ %s1)%s Update einspielen\n' "$IND" "$G" "$N"
    printf '%s│ %s2)%s Rollback auf letztes Backup\n' "$IND" "$G" "$N"
    printf '%s│ %s3)%s Backups aufräumen\n' "$IND" "$G" "$N"
    section "2. Betrieb"
    printf '%s│ %s4)%s Status zeigen\n' "$IND" "$G" "$N"
    printf '%s│ %s5)%s Protokoll ansehen\n' "$IND" "$G" "$N"
    printf '%s│ %s6)%s Neustart\n' "$IND" "$G" "$N"
    printf '%s│ %s7)%s Stoppen\n' "$IND" "$G" "$N"
    printf '%s│ %s8)%s Starten\n' "$IND" "$G" "$N"
    printf '%s│ %s0)%s Beenden\n' "$IND" "$G" "$N"
    footer
    read -r -p "Auswahl: " choice || return 0
    case "$choice" in
      1) framed "LIVAULT UPDATE" cmd_update ;;
      2) framed "LIVAULT ROLLBACK" cmd_rollback ;;
      3) framed "LIVAULT BACKUPS" cmd_cleanup ;;
      4) cmd_status ;;
      5) framed "LIVAULT PROTOKOLL" tail_logs ;;
      6) framed "LIVAULT NEUSTART" cmd_restart ;;
      7) cmd_down ;;
      8) cmd_up ;;
      0) return 0 ;;
      *) err "Unbekannte Auswahl: $choice" ;;
    esac
    printf '%s' "$D""Weiter mit Enter ...""$N"
    read -r || return 0
  done
}

tail_logs() { journalctl -u "$SERVICE_NAME" -n 100 --no-pager 2>/dev/null | indent; true; }

# ================== Einstieg ==================

case "${1:-help}" in
  ui|menu)      cmd_ui ;;
  status|os)    cmd_status ;;
  update)       framed "LIVAULT UPDATE" cmd_update ;;
  rollback)     framed "LIVAULT ROLLBACK" cmd_rollback ;;
  rechte)       framed "LIVAULT RECHTE" cmd_rechte ;;
  cleanup|pflege) framed "LIVAULT PFLEGE" cmd_cleanup ;;
  logs)         framed "LIVAULT PROTOKOLL" cmd_logs "${2:-100}" ;;
  up)           cmd_up ;;
  down)         cmd_down ;;
  restart)      cmd_restart ;;
  login-banner) cmd_login_banner ;;
  help|-h|--help) cmd_help ;;
  *)
    cmd_help
    err "Unbekannter Befehl: $1"
    exit 2
    ;;
esac
