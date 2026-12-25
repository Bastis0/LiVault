# shellcheck shell=bash
# Gemeinsame Funktionen für install.sh, update.sh und livault (nach
# /usr/local/lib/livault/common.sh installiert). Wird nur eingelesen.
#
# Rechte: Programmcode, Builds und Backups gehören root, der Dienst darf den Code
# nur lesen. Schreiben darf er in app/data, app/server/uploads und die in
# livault.env eingetragenen Ordner. So kann ein übernommener Dienst weder seinen
# Code ändern noch root-Skripte auf fremde Dateien umlenken.

: "${APP_DIR:=/opt/livault}" "${SERVICE_NAME:=livault}" "${USER_NAME:=livault}" "${GROUP_NAME:=livault}"
: "${LIVAULT_HOME:=/var/lib/livault}" "${ENV_FILE:=/etc/$SERVICE_NAME/$SERVICE_NAME.env}"

# Gibt den absoluten Pfad je LIVAULT_*_DIR und den Ordner von LIVAULT_DB_PATH aus.
# Der Server löst relative Pfade ab dem app-Ordner auf ($1).
configured_dirs() {
    local line value
    while IFS= read -r line || [ -n "$line" ]; do
        value="$(printf '%s' "${line#*=}" | sed -E -e 's/[[:space:]]+$//' -e "s/^[\"'](.*)[\"']\$/\\1/")"
        [ -n "$value" ] || continue
        [[ "$value" = /* ]] || value="$1/$value"
        value="$(realpath -ms -- "$value")"
        [[ "$line" != *LIVAULT_DB_PATH=* ]] || value="$(dirname -- "$value")"
        printf '%s\n' "$value"
    done < <(grep -E '^[[:space:]]*LIVAULT_([A-Z_]+_DIR|DB_PATH)=' "$ENV_FILE" 2>/dev/null || true)
}

# Setzt CLI_ENV: Umgebung für server/cli.ts mit denselben Orten wie im Dienst.
cli_env() {
    local line
    CLI_ENV=("HOME=$LIVAULT_HOME" TSX_DISABLE_CACHE=1 "LIVAULT_SECRETS_DIR=$LIVAULT_HOME" "LIVAULT_DB_PATH=$APP_DIR/app/data/licenses.db")
    while IFS= read -r line; do
        CLI_ENV+=("$(printf '%s' "$line" | sed -E -e 's/^[[:space:]]+//' -e 's/[[:space:]]+$//' -e "s/=[\"'](.*)[\"']\$/=\\1/")")
    done < <(grep -E '^[[:space:]]*LIVAULT_(SECRETS_DIR|DB_PATH)=.' "$ENV_FILE" 2>/dev/null || true)
}

# Entfernt in den genannten Codeordnern, was es in der Quelle nicht mehr gibt.
# Kopiert nichts. Daten, Anhänge und in livault.env eingetragene Ordner bleiben.
remove_stale_files() {
    local src="$1" dest="$2" dir value
    local -a keep
    shift 2
    for dir in "$@"; do
        # Läuft als root: Links nie folgen.
        [ ! -L "$dest" ] && [ ! -L "$dest/$dir" ] && [ ! -L "$src/$dir" ] || continue
        [ -d "$dest/$dir" ] && [ -n "$(ls -A "$src/$dir" 2>/dev/null)" ] || continue
        keep=(--exclude=data --exclude=uploads --exclude=node_modules --exclude=dist --exclude='.env*' --exclude='*.db' --exclude='*.db-*')
        while IFS= read -r value; do
            case "$value" in
                "$dest/$dir") continue 2 ;;
                "$dest/$dir"/*)
                    value="$(printf '%s' "${value#"$dest/$dir"}" | sed 's/[][*?\\]/\\&/g')"
                    keep+=("--exclude=$value") ;;
            esac
        done < <(configured_dirs "$dest")
        rsync -a --delete --existing --ignore-existing "${keep[@]}" "$src/$dir/" "$dest/$dir/"
    done
}

# Ordner, in die der Dienst nie schreiben darf
is_program_dir() {
    case "$1" in
        "$APP_DIR"|"$APP_DIR/app"|"$APP_DIR/backup"|"$APP_DIR/incoming"|"$APP_DIR/Website"|"$APP_DIR"/Website/*) return 0 ;;
        "$APP_DIR/app/server/uploads"|"$APP_DIR/app/server/uploads"/*) return 1 ;;
        "$APP_DIR/app/node_modules"/*|"$APP_DIR/app/dist"/*) return 0 ;;
        "$APP_DIR"/app/src|"$APP_DIR"/app/server|"$APP_DIR"/app/public|"$APP_DIR"/app/scripts|"$APP_DIR"/app/node_modules|"$APP_DIR"/app/dist) return 0 ;;
    esac
    return 1
}

# Prüft vor jeder Änderung: Kein Programmordner ist ein fremder Link, und kein
# Eintrag in livault.env verlangt Schreibrechte in einem Programmordner.
check_install_dir() {
    local path
    for path in "$APP_DIR" "$APP_DIR"/{app,Website,backup,incoming} \
        "$APP_DIR"/app/{src,server,public,scripts,node_modules,dist} "$APP_DIR"/Website/{src,public,livault,node_modules,dist}; do
        if [ -L "$path" ] && [ "$(stat -c %u -- "$path")" != 0 ]; then
            echo "Abbruch: $path ist ein Link und gehört nicht root. Ziel prüfen, danach: chown -h root:root $path"
            return 1
        fi
    done
    while IFS= read -r path; do
        if is_program_dir "$path"; then
            echo "Abbruch: In $ENV_FILE ist $path eingetragen. Dort liegt Programmcode, der Dienst darf da nicht schreiben. Bitte einen eigenen Ordner eintragen und die Dateien dorthin verschieben."
            return 1
        fi
    done < <(configured_dirs "$APP_DIR/app")
}

# Übernimmt nach dem Stopp die obersten Ordner für root und prüft dann erneut:
# Ab hier kann der Dienstbenutzer keinen Programmordner mehr austauschen.
take_install_dir() {
    local path
    pkill -KILL -u "$USER_NAME" 2>/dev/null || true
    for path in "$APP_DIR" "$APP_DIR/app" "$APP_DIR/app/server" "$APP_DIR/Website" "$APP_DIR/backup"; do
        # Von oben nach unten: Der Ordner darüber gehört hier schon root. Einen
        # fremden Link nicht übernehmen, sonst sähe er danach vertrauenswürdig aus.
        if [ -L "$path" ]; then
            if [ "$(stat -c %u -- "$path")" != 0 ]; then
                echo "Abbruch: $path ist ein Link und gehört nicht root."
                return 1
            fi
        elif [ -e "$path" ]; then
            chown -h "root:$GROUP_NAME" "$path"
        fi
    done
    check_install_dir
}

# Setzt die Rechte der ganzen Installation. Links werden nie verfolgt.
secure_install_dir() {
    local dir known
    local -a runtime=("$APP_DIR/app/data" "$APP_DIR/app/server/uploads")

    chown -R -h -P "root:$GROUP_NAME" "$APP_DIR" || return 1
    chmod -R u=rwX,g=rX,o= "$APP_DIR" || return 1
    if [ -d "$APP_DIR/backup" ]; then
        chown -R -h -P root:root "$APP_DIR/backup"
        chmod 700 "$APP_DIR/backup"
    fi

    # Sortiert, damit ein Ordner vor seinen Unterordnern kommt
    while IFS= read -r dir; do
        [[ "$dir" = "$APP_DIR"/* ]] && ! is_program_dir "$dir" || continue
        # Unter einem Datenordner deckt das rekursive chown alles ab
        for known in "${runtime[@]}"; do
            [[ "$dir/" != "$known"/* ]] || continue 2
        done
        # configured_dirs liefert ohne Links aufgelöste Pfade: Weicht der echte
        # Weg innerhalb von $APP_DIR ab, liegt ein Link dazwischen.
        known="$(dirname -- "${dir#"$APP_DIR"/}")"
        if [ "$(realpath -m -- "$APP_DIR/$known")" != "$(realpath -ms -- "$(realpath -m -- "$APP_DIR")/$known")" ]; then
            echo "Warnung: Der Weg zu $dir führt über einen Link, die Rechte bitte selbst setzen."
            continue
        fi
        runtime+=("$dir")
    done < <(configured_dirs "$APP_DIR/app" | sort -u)

    mkdir -p "${runtime[@]}"
    # Harte Links auftrennen: Zeigt einer auf eine Programmdatei, bekäme der
    # Dienst diese sonst mit dem chown zurück.
    while IFS= read -r -d '' dir; do
        # ${dir%/*} statt $(dirname): Die Ersetzung verlöre Zeilenumbrüche im Namen
        known="$(mktemp -- "${dir%/*}/.kopie.XXXXXX")" &&
            cp --preserve=mode,timestamps -- "$dir" "$known" &&
            mv -fT -- "$known" "$dir" || break
    done < <(find -P "${runtime[@]}" -type f -links +1 -print0)
    # Ausdrücklich prüfen, set -e greift in Aufrufen mit || nicht
    known="$(find -P "${runtime[@]}" -type f -links +1 -printf x)" || return 1
    if [ -n "$known" ]; then
        echo "Abbruch: In den Datenordnern liegen harte Links, die sich nicht auftrennen lassen. Anzeigen mit: find $APP_DIR/app/data $APP_DIR/app/server/uploads -type f -links +1"
        return 1
    fi
    chown -R -h -P "$USER_NAME:$GROUP_NAME" "${runtime[@]}"
}

# Installiert die Abhängigkeiten in $1 und baut. Läuft als Dienstbenutzer, damit
# Skripte fremder Pakete keine root-Rechte haben; schreiben darf er dabei nur in
# node_modules und dist. Home und Cache sind frisch, sonst könnte der Dienst dort
# Einstellungen für npm hinterlegen. Danach gehört alles wieder root.
build_as_service_user() {
    local home rc=0
    home="$(mktemp -d /var/tmp/livault-build.XXXXXX)" || return 1
    (
        cd "$1" || exit 1
        # Neu anlegen statt übernehmen; npm ci und vite leeren beide ohnehin
        rm -rf -- node_modules dist && mkdir node_modules dist || exit 1
        chown -R -h -P "$USER_NAME:$GROUP_NAME" node_modules dist "$home" || exit 1
        # Eigene Sitzung ohne Terminal, sonst könnte ein Paketskript dort Eingaben für root absetzen
        build_env=(setsid --wait env HOME="$home" NPM_CONFIG_CACHE="$home/.npm" NPM_CONFIG_USERCONFIG=/dev/null)
        runuser -u "$USER_NAME" -- "${build_env[@]}" npm ci </dev/null || exit 1
        runuser -u "$USER_NAME" -- "${build_env[@]}" npm run build </dev/null
    ) || rc=$?
    pkill -KILL -u "$USER_NAME" 2>/dev/null || true
    rm -rf -- "$home"
    secure_install_dir || return 1
    return "$rc"
}
