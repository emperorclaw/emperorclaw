#!/usr/bin/env bash
# emperor-hermes: install, migrate, update and roll back Emperor Claw Hermes runtimes
# (bridge 0.9 + Hermes v0.22.4 gateway) on a remote Linux host, as systemd user units.
#
# Design: docs/design/hermes-persistent-runtime.md §8 (installer), §10 (fleet runbook), D21.
# Run `emperor-hermes help` for usage. Never needs sudo.
#
# Layout it manages (all under the invoking user's $HOME):
#   ~/.config/emperor-hermes/host.env          install-specific paths for the units
#   ~/.config/emperor-hermes/hostd.env         the host daemon's Emperor URL, host id and token (0600)
#   ~/.config/systemd/user/emperor-hermes-*    unit templates (from the bridge bundle)
#   ~/.local/share/emperor-hermes/             python symlink, per-profile records, log
#   ~/.hermes/hermes-agent-v0.22.4/            pinned Hermes, side by side with the old one
#   ~/.hermes/emperor-bridge/releases/<ver>/   bridge bundles, `current` symlink
#   ~/.hermes/backups/emperor-hermes/          state.db, config, .env, plugin and unit backups
set -Eeuo pipefail
umask 077

readonly EMPEROR_HERMES_VERSION="0.43.7"
readonly HERMES_REF="v0.22.4"
readonly HERMES_SHA="4d04303818b61bf3aa09278af48356315515965b"
readonly HERMES_CODE_VERSION="${HERMES_REF#v}"
readonly RELEASE_BASE="${EMPEROR_HERMES_RELEASE_BASE:-https://github.com/emperorclaw/emperorclaw/releases/download}"
readonly CLIENT_ENV_PASSTHROUGH='["EMPEROR_THREAD_ID","EMPEROR_THREAD_TYPE","EMPEROR_SESSION_GEN","EMPEROR_AGENT_ID","EMPEROR_PROFILE_HOME"]'

# Memory model for `doctor --plan` (D21). MiB. Overridable for re-measured numbers.
readonly MIB_STANDALONE="${EMPEROR_HERMES_STANDALONE_MIB:-345}"     # warm gateway (~300) + bridge (~45)
readonly MIB_SHARED_GATEWAY="${EMPEROR_HERMES_SHARED_GATEWAY_MIB:-300}"
readonly MIB_SHARED_BRIDGE="${EMPEROR_HERMES_SHARED_BRIDGE_MIB:-60}"
readonly MIB_RESERVE="${EMPEROR_HERMES_RESERVE_MIB:-512}"
readonly MIB_R1_GATE="${EMPEROR_HERMES_R1_GATE_MIB:-450}"            # R-1 item 1: shared gateway RSS gate

readonly HERMES_ROOT="$HOME/.hermes"
readonly PROFILES_ROOT="$HERMES_ROOT/profiles"
readonly BRIDGE_ROOT="$HERMES_ROOT/emperor-bridge"
readonly BACKUP_ROOT="$HERMES_ROOT/backups/emperor-hermes"
readonly LEGACY_CHECKOUT="$HERMES_ROOT/hermes-agent"
readonly CONFIG_DIR="$HOME/.config/emperor-hermes"
readonly HOST_ENV="$CONFIG_DIR/host.env"
readonly UNIT_DIR="$HOME/.config/systemd/user"
readonly DATA_DIR="$HOME/.local/share/emperor-hermes"
readonly RECORDS_DIR="$DATA_DIR/profiles"
readonly HOST_STATE="$DATA_DIR/host.state"
readonly STABLE_PYTHON="$DATA_DIR/python"
readonly LOG_FILE="$DATA_DIR/emperor-hermes.log"
readonly HOSTD_ENV="$CONFIG_DIR/hostd.env"
readonly HOSTD_UNIT="emperor-hermes-hostd.service"
readonly HOSTD_LOG="$DATA_DIR/hostd.log"
readonly LOCAL_HERMES="$HOME/.local/bin/hermes"
readonly DEFAULT_HERMES_DIR="$HERMES_ROOT/hermes-agent-${HERMES_REF}"

# Options (set by parse_args).
OPT_PROFILES=""
OPT_ALL=0
OPT_GATEWAY=""
OPT_HERMES_DIR=""
OPT_BUNDLE=""
OPT_VERSION=""
OPT_SKIP_BROWSER=0
OPT_YES=0
OPT_FORCE=0
OPT_TAKE_OVER=0
OPT_PLAN=0
OPT_MEASURE=0
OPT_WHEN_IDLE=0
OPT_SHARED=0
OPT_PURGE=0
OPT_BRIDGE_ONLY=0
OPT_RESTART_GATEWAYS=0
OPT_DISABLE_WATCHDOGS=0
OPT_MAX_PARALLEL=""
OPT_DELTA_MIB="${EMPEROR_HERMES_SHARED_DELTA_MIB:-40}"
OPT_TIMEOUT=900
OPT_URL=""
OPT_INSECURE=0
OPT_JSON=0
# No prompts, explicit --gateway, agent id required. Implied when the host daemon runs us (HOSTD_PROGRESS=1).
OPT_NON_INTERACTIVE=0
if [ "${HOSTD_PROGRESS:-0}" = 1 ]; then OPT_NON_INTERACTIVE=1; fi
OPT_ARGS=()
#: --when-idle bound for stop/start shared gateway restarts, inside the 300 s job deadline.
SWITCH_IDLE_TIMEOUT_SEC="${EMPEROR_HERMES_SWITCH_IDLE_TIMEOUT:-240}"
IDLE_POLL_SEC="${EMPEROR_HERMES_IDLE_POLL_SEC:-5}"
#: One overall time budget for stop/start and any rollback, below the 300 s job deadline.
SWITCH_BUDGET_SEC="${EMPEROR_HERMES_SWITCH_BUDGET:-270}"

# Runtime globals.
HERMES_DIR=""
HERMES_LAUNCHER=""
PLAN=""
PLAN_MOVE=""
LOCK_HELD=0
TMP_ROOT=""
CURRENT_PROFILES=""
LEGACY_STOPPED=0
SWITCH_DEADLINE=0
START_GATEWAY_TOUCHED=0
START_BRIDGE_TOUCHED=0

# ── output ──────────────────────────────────────────────────────────────────────────────────

log() {
    printf '%s\n' "$*" >&2
    if [ -d "$DATA_DIR" ]; then
        printf '%s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*" >>"$LOG_FILE" 2>/dev/null || true
    fi
}
step() { log "==> $*"; }
warn() { log "warning: $*"; }
die() {
    log "error: $*"
    if [ "$LEGACY_STOPPED" = 1 ] && [ -n "$CURRENT_PROFILES" ]; then
        log "The 0.3 bridge is stopped for: $CURRENT_PROFILES. Fix the problem and re-run, or go back with:"
        log "  emperor-hermes rollback --profile ${CURRENT_PROFILES// /,}"
    fi
    exit 1
}

on_error() {
    local rc=$? line=$1
    log "error: command failed (rc=$rc) at line $line. Details: $LOG_FILE"
    if [ "$LEGACY_STOPPED" = 1 ] && [ -n "$CURRENT_PROFILES" ]; then
        log "To go back to the 0.3 bridge: emperor-hermes rollback --profile ${CURRENT_PROFILES// /,}"
    fi
}
trap 'on_error $LINENO' ERR

cleanup() {
    if [ "$LOCK_HELD" = 1 ]; then rm -rf "$DATA_DIR/lock"; fi
    if [ -n "$TMP_ROOT" ] && [ -d "$TMP_ROOT" ]; then rm -rf "$TMP_ROOT"; fi
}
trap cleanup EXIT

usage() {
    cat <<EOF
emperor-hermes $EMPEROR_HERMES_VERSION: Emperor Claw Hermes runtime installer (Hermes $HERMES_REF)

Usage: emperor-hermes <command> [options]

Commands
  doctor [--plan|--measure] [--profiles a,b]
                       Preflight checks. --plan: memory/topology plan (standalone, shared or move).
                       --measure: RSS of running gateways and bridges (appends to measurements.jsonl).
  install --profile p[,q] [--gateway standalone|shared]
                       Install or re-apply bridge 0.9 for the profiles. Stops their 0.3 units first.
  migrate --all | --profile p   [--gateway standalone|shared]
                       Same as install, for every profile that has a 0.3 bridge unit.
  update [--bundle B] [--version V] [--restart-gateways]
                       Install a newer bridge bundle, re-resolve Hermes' Python, re-apply defaults.
  rollback --profile p | --all
                       Stop the 0.9 units, restore state.db/config/.env/plugin, restart the 0.3 unit.
  rollback --bridge-only
                       Point the bridge back at the previous bundle and restart the bridges.
  status [--profile p] [--json]
                       Gateway, bridge and legacy unit status. Exit 1 if anything is wrong.
                       --json: one JSON object on stdout (for scripts and the host daemon).
  remove --profile p [--purge]
                       Stop the agent's units, drop it from the shared bridge, archive its Hermes
                       profile (--purge deletes it and its backups). Asks first unless --yes.
  stop <profile>       Stop a profile Emperor deactivated: stop and disable its bridge first, then
                       its gateway (or drop it from the shared bridge and restart only the shared
                       bridge). Keeps its files, memory, skills, tokens and config; update,
                       restart and install do not start it again.
  start <profile>      Start that profile again: enable and start its gateway, then its bridge (or
                       put it back in the shared bridge).
  host connect [--url URL] CODE
                       Pair this machine with Emperor (code from Settings -> Runtime hosts) and start
                       the host daemon (emperor-hermes-hostd). Installs Hermes and the bridge if needed.
  host status | host disconnect
                       Show the host daemon / stop it and delete its token.
  restart-gateway [--profile p | --shared] [--when-idle] [--timeout S]
  finalize [--purge]   After the soak: point ~/.local/bin/hermes at $HERMES_REF, retire the 0.3 units,
                       bridge file and old checkout (archived; --purge deletes it).
  version | help

Options
  --hermes-dir DIR     Hermes checkout (default: ~/.hermes/hermes-agent-$HERMES_REF, side by side)
  --bundle PATH|URL    Bridge bundle (emperor-hermes-bridge-<ver>.tar.gz). Default: the GitHub release.
  --skip-browser       Install Hermes without the browser toolset.
  --max-parallel N     Set EMPEROR_CLAW_HERMES_MAX_PARALLEL_TURNS in the profiles' .env.
  --delta-mib N        Shared-gateway memory per extra profile for --plan (default 40, see R-1).
  --yes                Accept the shared-gateway trade-off without the interactive prompt.
  --non-interactive    Never prompt: install needs --gateway, a profile .env with EMPEROR_CLAW_API_URL,
                       _API_TOKEN and _AGENT_ID, and --yes for shared. Progress lines start with '==> '.
  --url URL            Emperor address for host connect (default: the URL the profiles use).
  --insecure           host connect: allow plain http to a public address (the host key travels unencrypted).
                       Without it, http is only accepted for localhost and literal private IPs.
  --force              Override the memory plan and the duplicate-runtime guard.
  --take-over-gateway  Stop and disable Hermes gateways emperor-hermes did not start (for example
                       hermes-gateway-<profile>.service) that serve the same profiles. Rollback restores them.
  --disable-watchdogs  Stop and disable self-made systemd timers/services and comment out crontab lines
                       that would restart the 0.3 bridges (creating duplicate runtimes). Rollback restores them.
EOF
}

# ── small helpers ───────────────────────────────────────────────────────────────────────────

have() { command -v "$1" >/dev/null 2>&1; }
sc() {
    # systemd keeps a per-unit start limit (default: 5 starts in 10 s). Re-running
    # `emperor-hermes update`, a rollback right after it, or any script that restarts a
    # bridge a few times in a row trips it, and from then on every start fails with
    # "Start request repeated too quickly" until someone resets the unit by hand.
    # Clear the counter before a restart so the restart is the only thing that decides.
    if [ "${1:-}" = restart ]; then systemctl --user reset-failed "${2:-}" 2>/dev/null || true; fi
    systemctl --user "$@"
}
unit_active() { systemctl --user is-active --quiet "$1" 2>/dev/null; }
unit_enabled() { systemctl --user is-enabled --quiet "$1" 2>/dev/null; }
unit_truly_enabled() { # unit -> 0 only when is-enabled reports a real "enabled" (static/indirect/generated/transient do not count)
    local out
    out=$(systemctl --user is-enabled "$1" 2>/dev/null) || return 1
    case "$out" in
        enabled | enabled-runtime | linked | linked-runtime | alias) return 0 ;;
        *) return 1 ;;
    esac
}

valid_profile() { [[ "$1" =~ ^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$ ]]; }
profile_home() { printf '%s/%s\n' "$PROFILES_ROOT" "$1"; }

split_csv() { # "a,b c" -> one per line, de-duplicated, order kept
    local item seen=","
    local IFS=$', \n\t'
    for item in $1; do
        [ -n "$item" ] || continue
        case "$seen" in *",$item,"*) continue ;; esac
        seen="$seen$item,"
        printf '%s\n' "$item"
    done
}
join_csv() { local IFS=,; printf '%s' "$*"; }
in_list() { # needle items...
    local needle=$1 item
    shift
    for item in "$@"; do [ "$item" = "$needle" ] && return 0; done
    return 1
}

safe_value() { # values written to host.env / .env must not break quoting
    case "$1" in *'"'* | *\\* | *$'\n'* | *'$'* | *'`'*) return 1 ;; esac
}

# KEY=value files (.env, host.env, records). Never sourced: parsed.
env_get() {
    [ -f "$1" ] || return 0
    awk -v k="$2" -v q="'" '
        { line = $0; sub(/^[ \t]+/, "", line); sub(/^export[ \t]+/, "", line) }
        index(line, k "=") == 1 { v = substr(line, length(k) + 2); found = 1 }
        END {
            if (found) {
                if (v ~ /^".*"$/ || (substr(v, 1, 1) == q && substr(v, length(v), 1) == q)) v = substr(v, 2, length(v) - 2)
                print v
            }
        }' "$1"
}
env_has() { [ -f "$1" ] && grep -Eq "^[[:space:]]*(export[[:space:]]+)?$2=" "$1"; }
env_set() {
    local f=$1 k=$2 v=$3 tmp
    safe_value "$v" || die "refusing to write an unsafe value for $k"
    mkdir -p "$(dirname "$f")"
    tmp=$(mktemp "$f.XXXXXX")
    if [ -f "$f" ]; then
        awk -v k="$k" '{ line = $0; sub(/^[ \t]+/, "", line); sub(/^export[ \t]+/, "", line); if (index(line, k "=") == 1) next; print }' "$f" >"$tmp"
        chmod "$(stat -c %a "$f")" "$tmp"
    fi
    printf '%s="%s"\n' "$k" "$v" >>"$tmp"
    mv -f "$tmp" "$f"
}
env_unset() {
    local f=$1 k=$2 tmp
    [ -f "$f" ] || return 0
    tmp=$(mktemp "$f.XXXXXX")
    awk -v k="$k" '{ line = $0; sub(/^[ \t]+/, "", line); sub(/^export[ \t]+/, "", line); if (index(line, k "=") == 1) next; print }' "$f" >"$tmp"
    chmod "$(stat -c %a "$f")" "$tmp"
    mv -f "$tmp" "$f"
}

record_file() { printf '%s/%s.env\n' "$RECORDS_DIR" "$1"; }
rec_get() { env_get "$(record_file "$1")" "$2"; }
rec_set() { env_set "$(record_file "$1")" "$2" "$3"; }
managed_profiles() { # profiles with a record whose status is active
    local f p
    for f in "$RECORDS_DIR"/*.env; do
        [ -e "$f" ] || continue
        p=${f##*/}; p=${p%.env}
        [ "$(env_get "$f" status)" = active ] && printf '%s\n' "$p"
    done
    return 0
}
recorded_profiles() { # every profile emperor-hermes installed and did not remove
    local f p
    for f in "$RECORDS_DIR"/*.env; do
        [ -e "$f" ] || continue
        [ "$(env_get "$f" status)" = removed ] && continue
        p=${f##*/}; printf '%s\n' "${p%.env}"
    done
    return 0
}

profile_stopped() { # profile -> 0 when its record says stopped (deactivated in Emperor)
    [ "$(rec_get "$1" stopped)" = 1 ]
}

skip_reason() { # profile -> "stopped" / "disabled" / "no token" when update/restart must leave it stopped, "" to serve it
    local p=$1 g="emperor-hermes-gateway@$1.service" b="emperor-hermes-bridge@$1.service"
    if profile_stopped "$p"; then
        printf 'stopped\n'
        return 0
    fi
    if [ "$(rec_get "$p" topology)" = standalone ] &&
        ! unit_truly_enabled "$g" && ! unit_truly_enabled "$b" && ! unit_active "$g" && ! unit_active "$b"; then
        printf 'disabled\n'
    elif [ -z "$(env_get "$(profile_home "$p")/.env" EMPEROR_CLAW_API_TOKEN)" ]; then
        printf 'no token\n'
    fi
    return 0
}
unit_wanted() { # unit -> 0 when it is enabled or running (update/restart may then restart it)
    unit_truly_enabled "$1" || unit_active "$1"
}
served_profiles() { # managed profiles update/restart may (re)start: not disabled, with a token
    local p
    for p in $(managed_profiles); do [ -n "$(skip_reason "$p")" ] || printf '%s\n' "$p"; done
    return 0
}

ln_atomic() { # target link
    local tmp="$2.new.$$"
    ln -sfn "$1" "$tmp"
    mv -Tf "$tmp" "$2"
}

ensure_tmp() { # sets TMP_ROOT once; call directly, never inside $(...)
    if [ -z "$TMP_ROOT" ]; then TMP_ROOT=$(mktemp -d "${TMPDIR:-/tmp}/emperor-hermes.XXXXXX"); fi
}

take_lock() {
    mkdir -p "$DATA_DIR"
    if ! mkdir "$DATA_DIR/lock" 2>/dev/null; then
        local pid
        pid=$(cat "$DATA_DIR/lock/pid" 2>/dev/null || true)
        if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then
            die "another emperor-hermes run is in progress (pid $pid)"
        fi
        rm -rf "$DATA_DIR/lock"
        mkdir "$DATA_DIR/lock"
    fi
    printf '%s\n' "$$" >"$DATA_DIR/lock/pid"
    LOCK_HELD=1
}

helper_python() {
    if [ -x "$STABLE_PYTHON" ]; then printf '%s\n' "$STABLE_PYTHON"; else command -v python3; fi
}

confirm() { # prompt text -> 0 when accepted
    if [ "$OPT_YES" = 1 ]; then return 0; fi
    if [ "$OPT_NON_INTERACTIVE" = 1 ] || [ ! -t 0 ]; then return 1; fi
    local answer
    printf '%s [type yes]: ' "$1" >&2
    read -r answer || return 1
    [ "$answer" = yes ]
}

# ── host.env ────────────────────────────────────────────────────────────────────────────────

host_get() { env_get "$HOST_ENV" "$1"; }
shared_list() { # shared profiles that may run: a stopped (deactivated) profile is never served
    local p
    while IFS= read -r p; do
        [ -n "$p" ] || continue
        profile_stopped "$p" && continue
        printf '%s\n' "$p"
    done < <(split_csv "$(host_get EMPEROR_HERMES_PROFILES)")
}
shared_csv() {
    local items=()
    mapfile -t items < <(shared_list)
    join_csv "${items[@]}"
}
in_shared() { # profile -> 0 when the shared bridge serves it
    local items=()
    mapfile -t items < <(shared_list)
    in_list "$1" "${items[@]}"
}
in_raw_shared() { # profile -> 0 when host.env still names it (regardless of the stopped record)
    local items=()
    mapfile -t items < <(split_csv "$(host_get EMPEROR_HERMES_PROFILES)")
    in_list "$1" ${items[@]+"${items[@]}"}
}
shared_without() { # profile -> the shared profile list without it
    local keep=() p
    while IFS= read -r p; do
        [ -n "$p" ] && [ "$p" != "$1" ] && keep+=("$p")
    done < <(shared_list)
    join_csv "${keep[@]}"
}
shared_with() { # profile -> the shared profile list with it (appended once, order kept)
    local items=() p
    mapfile -t items < <(shared_list)
    if ! in_list "$1" ${items[@]+"${items[@]}"}; then items+=("$1"); fi
    join_csv "${items[@]}"
}

write_host_env() { # shared_profiles_csv
    local shared=$1 tmp v
    mkdir -p "$CONFIG_DIR" || return 1
    for v in "$HERMES_LAUNCHER" "$STABLE_PYTHON" "$HERMES_DIR" "$shared"; do
        safe_value "$v" || die "unsafe path for host.env: $v"
        case "$v" in *' '*) die "paths with spaces are not supported: $v" ;; esac
    done
    tmp=$(mktemp "$HOST_ENV.XXXXXX") || return 1
    {
        printf '# Written by emperor-hermes %s on %s. Do not edit: emperor-hermes update rewrites it.\n' \
            "$EMPEROR_HERMES_VERSION" "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
        printf 'HERMES_LAUNCHER="%s"\n' "$HERMES_LAUNCHER"
        printf 'HERMES_PYTHON="%s"\n' "$STABLE_PYTHON"
        printf 'HERMES_CHECKOUT="%s"\n' "$HERMES_DIR"
        printf 'EMPEROR_HERMES_PROFILES="%s"\n' "$shared"
    } >"$tmp" || { rm -f "$tmp"; return 1; }
    chmod 600 "$tmp" || { rm -f "$tmp"; return 1; }
    mv -f "$tmp" "$HOST_ENV" || { rm -f "$tmp"; return 1; }
    return 0
}

load_host() { # fill HERMES_DIR / HERMES_LAUNCHER from options or host.env
    HERMES_DIR=${OPT_HERMES_DIR:-$(host_get HERMES_CHECKOUT)}
    HERMES_DIR=${HERMES_DIR:-$DEFAULT_HERMES_DIR}
    HERMES_DIR=${HERMES_DIR%/}
    HERMES_LAUNCHER=$(launcher_for "$HERMES_DIR" || true)
    if [ "$CMD" = update ] && [ -z "$OPT_HERMES_DIR" ] && [ "$(checkout_head "$HERMES_DIR")" != "$HERMES_SHA" ]; then
        HERMES_DIR=$DEFAULT_HERMES_DIR # the pin moved: install the new version side by side
        HERMES_LAUNCHER=$(launcher_for "$HERMES_DIR" || true)
    fi
    return 0
}

# ── preflight ───────────────────────────────────────────────────────────────────────────────

ensure_user_bus() {
    if systemctl --user show-environment >/dev/null 2>&1; then return 0; fi
    if [ -z "${XDG_RUNTIME_DIR:-}" ] && [ -d "/run/user/$(id -u)" ]; then
        XDG_RUNTIME_DIR="/run/user/$(id -u)"
        export XDG_RUNTIME_DIR
        if systemctl --user show-environment >/dev/null 2>&1; then return 0; fi
    fi
    return 1
}

linger_state() {
    if have loginctl; then
        loginctl show-user "$(id -un)" -p Linger --value 2>/dev/null || printf 'unknown\n'
    else
        printf 'unknown\n'
    fi
}

preflight() { # strict: 1 = fail on errors
    local strict=$1 problems=0 cmd
    [ "$(uname -s)" = Linux ] || die "Linux is required"
    [ "$(id -u)" != 0 ] || die "run emperor-hermes as the agents' user, not root"
    for cmd in curl git tar awk python3 systemctl; do
        if ! have "$cmd"; then log "  missing command: $cmd"; problems=$((problems + 1)); fi
    done
    if ensure_user_bus; then
        log "  systemd user bus: ok"
    else
        log "  systemd user bus: NOT reachable (log in over SSH, or set XDG_RUNTIME_DIR=/run/user/$(id -u))"
        problems=$((problems + 1))
    fi
    case "$(linger_state)" in
        yes) log "  linger: yes" ;;
        *) warn "linger is not enabled: units stop when you log out. Run: loginctl enable-linger $(id -un)" ;;
    esac
    if [ "$problems" -gt 0 ] && [ "$strict" = 1 ]; then die "preflight failed ($problems problem(s))"; fi
    return 0
}

# ── legacy (0.3) discovery ──────────────────────────────────────────────────────────────────

legacy_unit_files() {
    local f n
    for f in "$UNIT_DIR"/emperor-hermes-bridge-*.service; do
        [ -e "$f" ] || continue
        n=${f##*/}
        case "$n" in *@*|emperor-hermes-bridge-shared.service) continue ;; esac
        printf '%s\n' "$f"
    done
    return 0
}

legacy_unit_profile() { # unit file -> profile name
    local f=$1 p
    p=$(grep -Eo 'HERMES_PROFILE=[^"[:space:]]+' "$f" | tail -n 1 | cut -d= -f2 || true)
    if [ -z "$p" ]; then
        p=$(grep -Eo 'HERMES_HOME=[^"[:space:]]+' "$f" | tail -n 1 | sed -E 's#.*/profiles/([^/]+)/?$#\1#;t;d' || true)
    fi
    if [ -z "$p" ]; then p=${f##*/emperor-hermes-bridge-}; p=${p%.service}; fi
    printf '%s\n' "$p"
}

legacy_unit_for() { # profile -> unit name (recorded first, then discovered)
    local p=$1 u f
    u=$(rec_get "$p" legacy_unit 2>/dev/null || true)
    if [ -n "$u" ]; then printf '%s\n' "$u"; return 0; fi
    while IFS= read -r f; do
        [ -n "$f" ] || continue
        if [ "$(legacy_unit_profile "$f")" = "$p" ]; then printf '%s\n' "${f##*/}"; return 0; fi
    done < <(legacy_unit_files)
    return 0
}

legacy_profiles() {
    local f
    while IFS= read -r f; do
        [ -n "$f" ] && legacy_unit_profile "$f"
    done < <(legacy_unit_files)
    return 0
}

legacy_env_files() { # unit name -> EnvironmentFile paths
    local f="$UNIT_DIR/$1"
    [ -f "$f" ] || return 0
    grep -E '^[[:space:]]*EnvironmentFile=' "$f" | sed -E 's/^[[:space:]]*EnvironmentFile=-?//; s/^"//; s/"$//' |
        sed "s#%h#$HOME#g" || true
}

legacy_env_dir() { # unit name -> dir of its EnvironmentFile ("" when unknown)
    local envfile
    envfile=$(legacy_env_files "$1" | head -n1)
    [ -n "$envfile" ] || return 0
    printf '%s\n' "$(dirname "$envfile")"
}

# Retiring a 0.3 unit (moving its file out of $UNIT_DIR) is stronger than disable --now: nothing
# can `systemctl enable` it again and it does not come back on reboot. Only the dash-form
# emperor-hermes-bridge-<name>.service units are retired; the @ template, the shared bridge and the
# logrotate units are never touched.

readonly HOLD_FILE=".emperor-hermes-hold"
readonly HOLD_MARKER="Migrated to bridge 0.9 by emperor-hermes"

retire_legacy_unit() { # unit profile -> move the 0.3 unit file to retired-units and hold its env dir
    local u=$1 p=$2 envdir
    case "$u" in emperor-hermes-bridge-*.service) ;; *) return 0 ;; esac
    case "$u" in *@* | emperor-hermes-bridge-shared.service | emperor-hermes-logrotate.service | emperor-hermes-logrotate.timer) return 0 ;; esac
    [ -f "$UNIT_DIR/$u" ] || return 0
    envdir=$(legacy_env_dir "$u")
    mkdir -p "$BACKUP_ROOT/retired-units"
    mv -f "$UNIT_DIR/$u" "$BACKUP_ROOT/retired-units/$u"
    [ ! -d "$UNIT_DIR/$u.d" ] || mv -f "$UNIT_DIR/$u.d" "$BACKUP_ROOT/retired-units/$u.d"
    log "  $p: retired $u (moved to $BACKUP_ROOT/retired-units/)"
    if [ -n "$envdir" ] && [ -d "$envdir" ] && [ "$envdir" != "$HOME" ] && [ ! -e "$envdir/$HOLD_FILE" ]; then
        printf '%s (%s): runs as emperor-hermes-gateway@%s + emperor-hermes-bridge@%s. Do not start the 0.3 unit: it creates a duplicate runtime.\n' \
            "$HOLD_MARKER" "$(date -u +%Y-%m-%d)" "$p" "$p" >"$envdir/$HOLD_FILE"
    fi
}

restore_retired_unit() { # unit profile -> move the unit back from retired-units and remove our hold; 0 when restored
    local u=$1 p=$2 envdir first
    [ -e "$BACKUP_ROOT/retired-units/$u" ] || return 1
    mkdir -p "$UNIT_DIR"
    mv -f "$BACKUP_ROOT/retired-units/$u" "$UNIT_DIR/$u"
    [ ! -e "$BACKUP_ROOT/retired-units/$u.d" ] || mv -f "$BACKUP_ROOT/retired-units/$u.d" "$UNIT_DIR/$u.d"
    log "  $p: restored $u from retired-units"
    envdir=$(legacy_env_dir "$u")
    if [ -n "$envdir" ] && [ -f "$envdir/$HOLD_FILE" ]; then
        first=$(head -n1 "$envdir/$HOLD_FILE" 2>/dev/null || true)
        case "$first" in "$HOLD_MARKER"*) rm -f "$envdir/$HOLD_FILE" ;; esac
    fi
    return 0
}

legacy_procs_for() { # profile -> pids of 0.3 bridge processes serving it
    local p=$1 dir pid cmd envp home
    for dir in /proc/[0-9]*; do
        pid=${dir#/proc/}
        cmd=$(tr '\0' ' ' 2>/dev/null <"$dir/cmdline" || true)
        case "$cmd" in *emperor_hermes_bridge.py*) ;; *) continue ;; esac
        envp=$(tr '\0' '\n' 2>/dev/null <"$dir/environ" || true)
        home=$(printf '%s\n' "$envp" | sed -n 's/^HERMES_HOME=//p' | tail -n 1)
        if [[ $'\n'"$envp"$'\n' == *$'\n'"HERMES_PROFILE=$p"$'\n'* ]] || [ "${home%/}" = "$PROFILES_ROOT/$p" ]; then
            printf '%s\n' "$pid"
        fi
    done
    return 0
}

stray_procs_for() { # profile unit -> 0.3 bridge pids for the profile that are NOT in the unit
    local p=$1 unit=$2 pid
    while IFS= read -r pid; do
        [ -n "$pid" ] || continue
        if [ -n "$unit" ] && grep -q "/$unit" "/proc/$pid/cgroup" 2>/dev/null; then continue; fi
        printf '%s\n' "$pid"
    done < <(legacy_procs_for "$p")
    return 0
}

guard_no_duplicate() { # profile
    local pids
    pids=$(legacy_procs_for "$1" | tr '\n' ' ')
    if [ -n "${pids// /}" ]; then
        if [ "$OPT_FORCE" = 1 ]; then
            warn "0.3 bridge process(es) still serve $1 (pid $pids); continuing because of --force"
        else
            die "a 0.3 bridge process still serves $1 (pid $pids) outside the unit. Stop it first (no duplicate runtimes), or use --force."
        fi
    fi
}

# ── gateways we did not start ───────────────────────────────────────────────────────────────

gateway_proc_home() { # pid -> home a `hermes ... gateway run` process serves ("" when not a gateway)
    local pid=$1 args=() i prof="" home="" envp
    mapfile -d '' -t args 2>/dev/null <"/proc/$pid/cmdline" || return 0
    local is_gw=0 has_hermes=0
    for ((i = 0; i < ${#args[@]}; i++)); do
        case "${args[$i]}" in
            *hermes*) has_hermes=1 ;;
        esac
        if [ "${args[$i]}" = gateway ] && [ "${args[$((i + 1))]:-}" = run ]; then is_gw=1; fi
        if [ "${args[$i]}" = -p ] || [ "${args[$i]}" = --profile ]; then prof=${args[$((i + 1))]:-}; fi
    done
    if [ "$is_gw" != 1 ] || [ "$has_hermes" != 1 ]; then return 0; fi
    if [ -n "$prof" ]; then
        home=$(profile_home "$prof")
    else
        envp=$(tr '\0' '\n' 2>/dev/null <"/proc/$pid/environ" || true)
        home=$(printf '%s\n' "$envp" | sed -n 's/^HERMES_HOME=//p' | tail -n 1)
        home=${home%/}
        home=${home:-$HERMES_ROOT}
    fi
    printf '%s\n' "$home"
}

foreign_gateways() { # homes... -> one line per gateway serving them that emperor-hermes did not start
    local dir pid home h u name
    for dir in /proc/[0-9]*; do
        pid=${dir#/proc/}
        home=$(gateway_proc_home "$pid")
        [ -n "$home" ] || continue
        if grep -q 'emperor-hermes-gateway' "$dir/cgroup" 2>/dev/null; then continue; fi
        for h in "$@"; do
            if [ "$home" = "$h" ]; then printf 'process %s (gateway for %s)\n' "$pid" "$home"; fi
        done
    done
    while IFS= read -r u; do
        [ -n "$u" ] || continue
        unit_active "$u" || unit_enabled "$u" || continue
        name=${u%.service}
        name=${name#hermes-gateway}
        name=${name#[-@]}
        for h in "$@"; do
            if { [ -z "$name" ] && [ "$h" = "$HERMES_ROOT" ]; } || [ "$h" = "$(profile_home "$name")" ]; then
                printf 'unit %s\n' "$u"
            fi
        done
    done < <( { sc list-unit-files --type=service --no-legend --plain 'hermes-gateway*' 2>/dev/null
                sc list-units --type=service --all --no-legend --plain 'hermes-gateway*' 2>/dev/null; } |
              awk '$1 ~ /\.service$/ && !seen[$1]++ { print $1 }')
    return 0
}

gateway_homes() { # topology profiles... -> the homes our gateway(s) would serve
    local topo=$1 p
    shift
    if [ "$topo" = shared ]; then printf '%s\n' "$HERMES_ROOT"; fi
    for p in "$@"; do profile_home "$p"; done
}

guard_foreign_gateways() { # topology profiles... (before stopping anything)
    local topo=$1 found homes=() line u key
    shift
    mapfile -t homes < <(gateway_homes "$topo" "$@")
    found=$(foreign_gateways "${homes[@]}" | awk '!seen[$0]++')
    [ -n "$found" ] || return 0
    if [ "$OPT_TAKE_OVER" != 1 ]; then
        log "Hermes gateway(s) not started by emperor-hermes already serve these profiles:"
        log "$(printf '%s\n' "$found" | sed 's/^/    /')"
        die "refusing to replace them. Stop them yourself, or re-run with --take-over-gateway (rollback restores them)"
    fi
    while IFS= read -r line; do
        case "$line" in
            "unit "*)
                u=${line#unit }
                key="foreign_${u//[^A-Za-z0-9_]/_}"
                if [ -z "$(env_get "$HOST_STATE" "$key")" ]; then
                    env_set "$HOST_STATE" "$key" "$u:$(unit_enabled "$u" && printf enabled || printf disabled):$(unit_active "$u" && printf active || printf inactive)"
                fi
                sc disable --now "$u" >/dev/null 2>&1 || sc stop "$u" || true
                log "  took over: stopped and disabled $u"
                ;;
            *) warn "taking over: $line will be replaced (--replace)" ;;
        esac
    done <<<"$found"
}

restore_foreign_gateways() { # after a full rollback: restart what --take-over-gateway stopped
    local key val u en ac
    [ -f "$HOST_STATE" ] || return 0
    while IFS= read -r key; do
        val=$(env_get "$HOST_STATE" "$key")
        [ -n "$val" ] || continue
        u=${val%%:*}
        en=${val#*:}; en=${en%%:*}
        ac=${val##*:}
        if [ "$en" = enabled ]; then sc enable "$u" >/dev/null 2>&1 || true; fi
        if [ "$ac" = active ]; then sc start "$u" || warn "could not restart $u"; fi
        log "  restored $u ($en, $ac)"
        env_unset "$HOST_STATE" "$key"
    done < <(sed -n 's/^\(foreign_[A-Za-z0-9_]*\)=.*/\1/p' "$HOST_STATE")
}

# ── Hermes pin and venv ─────────────────────────────────────────────────────────────────────

launcher_for() {
    local d=$1 c
    for c in "$d/.hermes/bin/hermes" "$d/venv/bin/hermes" "$d/.venv/bin/hermes"; do
        if [ -x "$c" ]; then printf '%s\n' "$c"; return 0; fi
    done
    return 1
}

checkout_head() { git -C "$1" rev-parse HEAD 2>/dev/null || true; }

profiles_use_browser() {
    local p
    for p in "$@"; do
        if grep -Eqs '^[[:space:]]*(export[[:space:]]+)?(EMPEROR_CLAW_HERMES_TOOLSETS|HERMES_TOOLSETS)=.*browser' "$(profile_home "$p")/.env"; then
            return 0
        fi
    done
    return 1
}

ensure_hermes() { # profiles (for the browser decision)
    local head script args bin_before bin_after
    head=$(checkout_head "$HERMES_DIR")
    if [ "$head" = "$HERMES_SHA" ]; then
        HERMES_LAUNCHER=$(launcher_for "$HERMES_DIR") || die "$HERMES_DIR is at $HERMES_REF but has no launcher (.hermes/bin/hermes)"
        log "  Hermes $HERMES_REF already installed in $HERMES_DIR"
        return 0
    fi
    if [ -n "$head" ]; then
        die "$HERMES_DIR is a Hermes checkout at $head, not $HERMES_REF ($HERMES_SHA). Pick another --hermes-dir."
    fi
    if [ -e "$HERMES_DIR" ] && [ -n "$(ls -A "$HERMES_DIR" 2>/dev/null)" ]; then
        die "$HERMES_DIR exists and is not a Hermes checkout. Move it away or pick another --hermes-dir."
    fi
    step "Installing Hermes $HERMES_REF into $HERMES_DIR (side by side, a few minutes)"
    if [ -n "${EMPEROR_HERMES_HERMES_INSTALL_SCRIPT:-}" ]; then
        script=$EMPEROR_HERMES_HERMES_INSTALL_SCRIPT
    else
        ensure_tmp
        script="$TMP_ROOT/hermes-install.sh"
        # Fetched by the pinned commit, not the tag: a moved tag cannot run other code here.
        curl -fsSL --retry 3 "https://raw.githubusercontent.com/NousResearch/hermes-agent/${HERMES_SHA}/scripts/install.sh" -o "$script"
    fi
    args=(--skip-setup --skip-computer-use --branch "$HERMES_REF" --dir "$HERMES_DIR")
    if [ "$OPT_SKIP_BROWSER" = 1 ] || ! profiles_use_browser "$@"; then args+=(--skip-browser); fi
    bin_before=$(readlink -f "$LOCAL_HERMES" 2>/dev/null || true)
    if [ -e "$LOCAL_HERMES" ] && [ ! -e "$BACKUP_ROOT/host/local-bin-hermes" ]; then
        mkdir -p "$BACKUP_ROOT/host"
        cp -P "$LOCAL_HERMES" "$BACKUP_ROOT/host/local-bin-hermes"
    fi
    if ! bash "$script" "${args[@]}" >>"$LOG_FILE" 2>&1; then
        die "Hermes install failed. Details: $LOG_FILE"
    fi
    head=$(checkout_head "$HERMES_DIR")
    [ "$head" = "$HERMES_SHA" ] || die "pin check failed: $HERMES_DIR is at '${head:-?}', expected $HERMES_SHA"
    HERMES_LAUNCHER=$(launcher_for "$HERMES_DIR") || die "no Hermes launcher found under $HERMES_DIR"
    bin_after=$(readlink -f "$LOCAL_HERMES" 2>/dev/null || true)
    if [ "$bin_before" != "$bin_after" ] && [ -e "$BACKUP_ROOT/host/local-bin-hermes" ] && [ "$(host_state finalized)" != 1 ]; then
        warn "the Hermes installer changed $LOCAL_HERMES; restoring it (finalize repoints it later)"
        rm -f "$LOCAL_HERMES"
        cp -P "$BACKUP_ROOT/host/local-bin-hermes" "$LOCAL_HERMES"
    fi
    log "  pinned: $(git -C "$HERMES_DIR" describe --tags 2>/dev/null || true) $HERMES_SHA"
}

python_target() { # the venv interpreter the stable wrapper resolves to ("" when it resolves to none)
    [ -f "$STABLE_PYTHON" ] || return 0
    # Current wrappers resolve their interpreter at every start, so ask the wrapper (older pinned
    # wrappers do not advertise the flag and are read straight out of the file).
    if grep -q 'EMPEROR_HERMES_PRINT_TARGET' "$STABLE_PYTHON" 2>/dev/null; then
        EMPEROR_HERMES_PRINT_TARGET=1 sh "$STABLE_PYTHON" 2>/dev/null | head -n 1
        return 0
    fi
    sed -n 's/^exec "\(.*\)" "\$@"$/\1/p' "$STABLE_PYTHON" | head -n 1
}

install_key_of() { # venv python -> the installs/<key> it lives under ("" outside that layout)
    printf '%s\n' "$1" | sed -n 's#^.*/installs/\([^/][^/]*\)/environments/.*$#\1#p' | head -n 1
}

write_python_wrapper() { # venv python, install key -> $STABLE_PYTHON, atomically
    local target=$1 key=$2 tmp
    tmp="$STABLE_PYTHON.new.$$"
    if [ -n "$key" ]; then
        # The install key is stable; the environment hash under it is not. Resolving on every start
        # means a re-provisioned venv is picked up without rewriting this file (and without an
        # `emperor-hermes update` in between), which is what a bridge restart needs.
        {
            cat <<'WRAPPER_HEAD'
#!/bin/sh
# Stable bridge interpreter (written by emperor-hermes; do not edit).
# Resolves the venv named by installs/<key>/facts.json on every start, falling back to the newest
# environment under that key. EMPEROR_HERMES_PRINT_TARGET=1 prints the target instead of running it.
WRAPPER_HEAD
            printf "root='%s'\n" "$HERMES_ROOT"
            printf "key='%s'\n" "$key"
            cat <<'WRAPPER_BODY'
facts="$root/installs/$key/facts.json"
target=""
if [ -r "$facts" ]; then
    # packages.venv.environment is the venv Hermes provisioned for this checkout; the top-level
    # "environment" is the one this installer pinned. Both beat guessing by modification time.
    env_dir=$(python3 - "$facts" 2>/dev/null <<'PIN'
import json, sys
try:
    facts = json.load(open(sys.argv[1]))
except Exception:
    sys.exit(3)
print((facts.get("packages", {}).get("venv", {}) or {}).get("environment")
      or facts.get("environment") or "")
PIN
) || env_dir=""
    [ -n "$env_dir" ] || env_dir=$(grep -o '"environment"[[:space:]]*:[[:space:]]*"[^"]*"' "$facts" 2>/dev/null |
        head -n 1 | sed 's/^[^:]*:[[:space:]]*"//; s/"$//')
    [ -n "$env_dir" ] && target="$env_dir/bin/python"
fi
if [ ! -x "$target" ]; then
    target=$(ls -1dt "$root/installs/$key"/environments/*/venv/bin/python 2>/dev/null | head -n 1)
fi
if [ -z "$target" ] || [ ! -x "$target" ]; then
    printf 'emperor-hermes: no usable python under %s/installs/%s (run: emperor-hermes update)\n' "$root" "$key" >&2
    exit 78
fi
if [ "${EMPEROR_HERMES_PRINT_TARGET:-0}" = 1 ]; then printf '%s\n' "$target"; exit 0; fi
exec "$target" "$@"
WRAPPER_BODY
        } >"$tmp"
    else
        printf '#!/bin/sh\nexec "%s" "$@"\n' "$target" >"$tmp"
    fi
    chmod 755 "$tmp"
    mv -f "$tmp" "$STABLE_PYTHON"
}

pin_environment() { # install key, venv python -> records the venv in facts.json's top-level "environment"
    # The pin the design describes: the install key is stable, the environments/<hash> under it is not,
    # so facts.json says which one this install uses instead of leaving the wrapper to resolve by mtime.
    # Non-fatal: an unwritable facts.json leaves the wrapper on its documented fallback.
    local key=$1 target=$2 venv facts
    [ -n "$key" ] || return 0
    case "$target" in */bin/python) venv=${target%/bin/python} ;; *) return 0 ;; esac
    facts="$HERMES_ROOT/installs/$key/facts.json"
    [ -r "$facts" ] || return 0
    python3 - "$facts" "$venv" 2>/dev/null <<'PIN' || log "  warning: left $facts unreadable or unwritable; could not pin it to $venv"
import json, os, sys, tempfile
path, venv = sys.argv[1], sys.argv[2]
try:
    with open(path) as handle:
        facts = json.load(handle)
except (OSError, ValueError) as error:
    sys.exit(3)  # never rewrite a facts.json we could not read: that would drop Hermes' keys
if facts.get("environment") == venv:
    sys.exit(0)
facts["environment"] = venv
directory = os.path.dirname(os.path.abspath(path))
fd, tmp = tempfile.mkstemp(dir=directory, prefix=".facts.")
with os.fdopen(fd, "w") as handle:
    json.dump(facts, handle, indent=1, sort_keys=True)
    handle.write("\n")
os.replace(tmp, path)
PIN
}

venv_from_facts() { # checkout -> venv python named by ~/.hermes/installs/<key>/facts.json
    # Hermes v0.22.4 keys dependency state by checkout: <key> = sha256(realpath(checkout))[:16],
    # and facts.json's packages.venv.environment is the selected venv.
    python3 -c 'import hashlib, json, os, sys
root = os.path.realpath(sys.argv[1])
key = hashlib.sha256(root.encode()).hexdigest()[:16]
facts = json.load(open(os.path.join(sys.argv[2], "installs", key, "facts.json")))
print(os.path.join(facts["packages"]["venv"]["environment"], "bin", "python"))' "$1" "$HERMES_ROOT" 2>/dev/null || true
}

resolve_python() { # writes the stable wrapper (not a symlink: a venv is detected from the unresolved path)
    local target
    if [ -n "${HERMES_PYTHON:-}" ]; then
        target=$HERMES_PYTHON
    else
        target=$(venv_from_facts "$HERMES_DIR")
        [ -n "$target" ] || die "cannot read the venv of $HERMES_DIR from $HERMES_ROOT/installs/<key>/facts.json"
    fi
    [ -x "$target" ] || die "Hermes venv python $target is not executable"
    case "$target" in *'"'* | *\\* | *'$'* | *'`'*) die "unsupported venv path: $target" ;; esac
    "$target" -c 'import sys, websockets
major = int(websockets.__version__.split(".")[0])
sys.exit(0 if major >= 13 and sys.version_info >= (3, 11) else 1)' >/dev/null 2>&1 ||
        die "$target needs Python >= 3.11 and websockets >= 13"
    mkdir -p "$DATA_DIR"
    pin_environment "$(install_key_of "$target")" "$target"
    write_python_wrapper "$target" "$(install_key_of "$target")"
    log "  bridge python: $STABLE_PYTHON (wrapper) -> $(python_target)"
}

host_state() { env_get "$HOST_STATE" "$1"; }

# ── bridge bundle ───────────────────────────────────────────────────────────────────────────

sha256_of() { sha256sum "$1" | awk '{print $1}'; }

tree_hash() { # dir -> one sha256 over every file's path and content (Python caches and our own stamps excluded)
    (cd "$1" && find . -type f ! -name bundle.sha256 ! -name .unpacked ! -name '*.pyc' ! -path '*/__pycache__/*' -print0 |
        LC_ALL=C sort -z | xargs -0 -r sha256sum | sha256sum | awk '{print $1}')
}

unpacked_intact() { # release dir -> 0 when its files are exactly what was unpacked (stamp written after the copy)
    [ -s "$1/.unpacked" ] && [ "$(tree_hash "$1")" = "$(cat "$1/.unpacked")" ]
}

install_bundle() { # -> prints nothing; sets `current`
    local ver=${OPT_VERSION:-$EMPEROR_HERMES_VERSION} src=${OPT_BUNDLE:-} work tarball expected="" actual top dest prev
    if [ -z "$src" ] && { [ "$CMD" = install ] || [ "$CMD" = host ]; } && [ "$(bridge_version)" = "$ver" ] &&
        [ -s "$BRIDGE_ROOT/releases/$ver/bundle.sha256" ] && unpacked_intact "$BRIDGE_ROOT/releases/$ver"; then
        # Installing one more profile (or connecting the host) on a machine that already runs this
        # bundle, unchanged since it was verified and unpacked: no download. `update` always fetches
        # and verifies again.
        log "  bridge $ver already installed"
        env_set "$HOST_STATE" bridge_version "$ver"
        return 0
    fi
    if [ -z "$src" ]; then src="$RELEASE_BASE/v$ver/emperor-hermes-bridge-$ver.tar.gz"; fi
    ensure_tmp
    work="$TMP_ROOT/bundle"
    mkdir -p "$work"
    case "$src" in
        http://* | https://*)
            step "Downloading bridge bundle $src"
            tarball="$work/bundle.tar.gz"
            curl -fsSL --retry 3 "$src" -o "$tarball" || die "cannot download $src"
            expected=$(curl -fsSL --retry 3 "$src.sha256" 2>/dev/null | awk '{print $1}' || true)
            [ -n "$expected" ] || die "cannot download $src.sha256 (checksum required for downloads)"
            ;;
        *)
            [ -f "$src" ] || die "bundle not found: $src"
            tarball=$src
            if [ -f "$src.sha256" ]; then expected=$(awk '{print $1}' "$src.sha256"); fi
            ;;
    esac
    actual=$(sha256_of "$tarball")
    if [ -n "$expected" ] && [ "$expected" != "$actual" ]; then die "bundle checksum mismatch ($actual != $expected)"; fi
    tar -xzf "$tarball" -C "$work"
    top=$(find "$work" -mindepth 1 -maxdepth 1 -type d -name 'emperor-hermes-bridge-*' -print -quit)
    if [ -z "$top" ] || [ ! -f "$top/VERSION" ]; then die "not an emperor-hermes bridge bundle: $src"; fi
    ver=$(tr -d '[:space:]' <"$top/VERSION")
    [[ "$ver" =~ ^[0-9]+\.[0-9]+\.[0-9]+([.-][A-Za-z0-9.]+)?$ ]] || die "bad bundle version '$ver'"
    [ -f "$top/bridge/emperor_bridge/__main__.py" ] || die "bundle $ver has no bridge/emperor_bridge package"
    if [ ! -d "$top/plugin/emperor-claw" ] || [ ! -d "$top/systemd" ]; then die "bundle $ver is incomplete"; fi
    dest="$BRIDGE_ROOT/releases/$ver"
    mkdir -p "$BRIDGE_ROOT/releases"
    if [ -f "$dest/bundle.sha256" ] && [ "$(cat "$dest/bundle.sha256")" = "$actual" ] && unpacked_intact "$dest"; then
        log "  bridge $ver already unpacked"
    else
        rm -rf "$dest.tmp"
        cp -R "$top" "$dest.tmp"
        printf '%s\n' "$actual" >"$dest.tmp/bundle.sha256"
        tree_hash "$dest.tmp" >"$dest.tmp/.unpacked"
        rm -rf "$dest"
        mv "$dest.tmp" "$dest"
        log "  bridge $ver unpacked to $dest"
    fi
    prev=$(readlink "$BRIDGE_ROOT/current" 2>/dev/null || true)
    if [ "$prev" != "releases/$ver" ]; then
        if [ -n "$prev" ]; then env_set "$HOST_STATE" bridge_previous "${prev#releases/}"; fi
        ln_atomic "releases/$ver" "$BRIDGE_ROOT/current"
        env_set "$HOST_STATE" bridge_changed 1
    fi
    env_set "$HOST_STATE" bridge_version "$ver"
}

bridge_version() {
    local v
    v=$(cat "$BRIDGE_ROOT/current/VERSION" 2>/dev/null || true)
    printf '%s\n' "${v:-none}"
}

install_units() {
    local src="$BRIDGE_ROOT/current/systemd" f changed=0 conf
    [ -d "$src" ] || die "bundle has no systemd units"
    mkdir -p "$UNIT_DIR"
    for f in "$src"/*.service; do
        if ! cmp -s "$f" "$UNIT_DIR/${f##*/}"; then
            install -m 644 "$f" "$UNIT_DIR/${f##*/}"
            changed=1
        fi
    done
    if [ -f "$BRIDGE_ROOT/current/logrotate.conf" ] && have logrotate; then
        mkdir -p "$CONFIG_DIR" "$DATA_DIR"
        conf="$CONFIG_DIR/logrotate.conf"
        sed "s#@HOME@#$HOME#g" "$BRIDGE_ROOT/current/logrotate.conf" >"$conf.new"
        mv -f "$conf.new" "$conf"
        cat >"$UNIT_DIR/emperor-hermes-logrotate.service.new" <<EOF
# Written by emperor-hermes.
[Unit]
Description=Rotate Emperor Claw bridge logs

[Service]
Type=oneshot
ExecStart=$(command -v logrotate) -s %h/.local/share/emperor-hermes/logrotate.state %h/.config/emperor-hermes/logrotate.conf
EOF
        cat >"$UNIT_DIR/emperor-hermes-logrotate.timer.new" <<'EOF'
# Written by emperor-hermes.
[Unit]
Description=Daily rotation of Emperor Claw bridge logs

[Timer]
OnCalendar=daily
Persistent=true
RandomizedDelaySec=15min

[Install]
WantedBy=timers.target
EOF
        for f in emperor-hermes-logrotate.service emperor-hermes-logrotate.timer; do
            if cmp -s "$UNIT_DIR/$f.new" "$UNIT_DIR/$f"; then rm -f "$UNIT_DIR/$f.new"; else mv -f "$UNIT_DIR/$f.new" "$UNIT_DIR/$f"; changed=1; fi
        done
    elif ! have logrotate; then
        warn "logrotate not found: bridge logs will not be rotated"
    fi
    sc daemon-reload
    if [ -f "$UNIT_DIR/emperor-hermes-logrotate.timer" ]; then sc enable --now emperor-hermes-logrotate.timer >/dev/null 2>&1 || true; fi
    if [ "$changed" = 1 ]; then log "  units installed in $UNIT_DIR"; fi
}

# ── profile config ──────────────────────────────────────────────────────────────────────────

hermes_cmd() { # profile|"" args... (empty profile = default home)
    local p=$1
    shift
    if [ -n "$p" ]; then
        "$HERMES_LAUNCHER" -p "$p" "$@" >>"$LOG_FILE" 2>&1
    else
        "$HERMES_LAUNCHER" "$@" >>"$LOG_FILE" 2>&1
    fi
}

config_set() { # profile key value
    hermes_cmd "$1" config set "$2" "$3" || die "hermes ${1:+-p $1 }config set $2 failed. Details: $LOG_FILE"
}

builtin_defaults() {
    cat <<'EOF'
compression.threshold_tokens=80000
compression.proactive_prune_tokens=48000
compression.idle_compact_after_seconds=0
compression.protect_first_n=1
compression.proactive_prune_min_result_chars=4000
tool_output.max_bytes=16000
tools.tool_search.enabled=off
approvals.timeout=60
agent.restart_drain_timeout=30
agent.clarify_timeout=60
EOF
}

fetch_defaults() { # profile -> key=value lines
    local env url token out
    env="$(profile_home "$1")/.env"
    url=$(env_get "$env" EMPEROR_CLAW_API_URL)
    token=$(env_get "$env" EMPEROR_CLAW_API_TOKEN)
    if [ -n "$url" ] && [ -n "$token" ]; then
        # The token goes through stdin, never argv.
        if out=$(printf 'Authorization: Bearer %s\n' "$token" |
            curl -fsS --max-time 10 -H @- "${url%/}/api/mcp/runtime/profile-defaults" 2>/dev/null) &&
            [[ "$out" =~ (^|$'\n')[a-z_.]+= ]]; then
            printf '%s\n' "$out"
            return 0
        fi
    fi
    warn "could not fetch profile defaults from Emperor for $1; using the built-in $EMPEROR_HERMES_VERSION defaults"
    builtin_defaults
}

apply_profile_config() { # profile topology
    local p=$1 topo=$2 line key value
    while IFS= read -r line; do
        case "$line" in '' | '#'*) continue ;; esac
        key=${line%%=*}
        value=${line#*=}
        case "$key" in gateway.*) continue ;; esac # topology keys are ours
        config_set "$p" "$key" "$value"
    done < <(fetch_defaults "$p")
    config_set "$p" approvals.timeout 60
    config_set "$p" agent.restart_drain_timeout 30
    config_set "$p" agent.clarify_timeout 60
    config_set "$p" auxiliary.title_generation.enabled false
    config_set "$p" tools.tool_search.enabled off
    config_set "$p" terminal.client_env_passthrough "$CLIENT_ENV_PASSTHROUGH"
    if [ "$topo" = standalone ] || profile_stopped "$p"; then
        # A stopped (deactivated) shared profile is never handed back to the multiplexer.
        config_set "$p" gateway.standalone true
        config_set "$p" gateway.unmanaged_idle_exit_seconds 0
    else
        config_set "$p" gateway.standalone false
    fi
}

apply_default_home_shared() {
    config_set "" gateway.multiplex_profiles true
    config_set "" gateway.unmanaged_idle_exit_seconds 0
    config_set "" agent.restart_drain_timeout 30
    config_set "" agent.clarify_timeout 60
    config_set "" terminal.client_env_passthrough "$CLIENT_ENV_PASSTHROUGH"
}

merge_legacy_env() { # profile legacy_unit
    local p=$1 unit=$2 penv src line key added=0
    penv="$(profile_home "$p")/.env"
    [ -f "$penv" ] || { : >"$penv"; chmod 600 "$penv"; }
    [ -n "$unit" ] || return 0
    while IFS= read -r src; do
        if [ -z "$src" ] || [ ! -f "$src" ] || [ "$src" = "$penv" ]; then continue; fi
        while IFS= read -r line || [ -n "$line" ]; do
            line=${line#"${line%%[![:space:]]*}"}
            line=${line#export }
            case "$line" in '' | '#'*) continue ;; esac
            key=${line%%=*}
            [[ "$key" =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]] || continue
            case "$key" in HERMES_BIN | HERMES_HOME | HERMES_PROFILE | PATH | HOME | PYTHONPATH) continue ;; esac
            if [ "$key" = HERMES_TOOLSETS ]; then
                if ! env_has "$penv" EMPEROR_CLAW_HERMES_TOOLSETS; then
                    printf 'EMPEROR_CLAW_HERMES_TOOLSETS=%s\n' "${line#*=}" >>"$penv"
                    added=$((added + 1))
                fi
                continue
            fi
            if ! env_has "$penv" "$key"; then
                printf '%s\n' "$line" >>"$penv"
                added=$((added + 1))
            fi
        done <"$src"
    done < <(legacy_env_files "$unit")
    chmod 600 "$penv"
    if [ "$added" -gt 0 ]; then log "  $p: merged $added setting(s) from the 0.3 bridge env into $penv"; fi
}

check_credentials() {
    local penv
    penv="$(profile_home "$1")/.env"
    [ -n "$(env_get "$penv" EMPEROR_CLAW_API_URL)" ] || die "$1: EMPEROR_CLAW_API_URL is missing in $penv"
    [ -n "$(env_get "$penv" EMPEROR_CLAW_API_TOKEN)" ] || die "$1: EMPEROR_CLAW_API_TOKEN is missing in $penv"
    if [ -z "$(env_get "$penv" EMPEROR_CLAW_AGENT_ID)" ]; then
        [ "$OPT_NON_INTERACTIVE" != 1 ] || die "$1: EMPEROR_CLAW_AGENT_ID is missing in $penv (required with --non-interactive)"
        warn "$1: EMPEROR_CLAW_AGENT_ID is not set; the bridge resolves the agent by name"
    fi
}

install_plugin() { # profile
    local p=$1 home dest
    home=$(profile_home "$p")
    dest="$home/plugins/emperor-claw"
    mkdir -p "$home/plugins"
    rm -rf "$dest.new"
    cp -R "$BRIDGE_ROOT/current/plugin/emperor-claw" "$dest.new"
    rm -rf "$dest"
    mv "$dest.new" "$dest"
    hermes_cmd "$p" plugins enable emperor-claw || die "$p: hermes plugins enable emperor-claw failed"
}

restore_global_plugin() { # after a rollback: 0.3 bridges need the 0.3 plugin
    local b="$BACKUP_ROOT/host/plugin-emperor-claw.pre-0.9" dest="$HERMES_ROOT/plugins/emperor-claw"
    [ -d "$b" ] || return 0
    rm -rf "$dest"
    cp -R "$b" "$dest"
}

update_global_plugin() {
    local dest="$HERMES_ROOT/plugins/emperor-claw"
    [ -d "$dest" ] || return 0
    if [ ! -e "$BACKUP_ROOT/host/plugin-emperor-claw.pre-0.9" ]; then
        mkdir -p "$BACKUP_ROOT/host"
        cp -R "$dest" "$BACKUP_ROOT/host/plugin-emperor-claw.pre-0.9"
    fi
    rm -rf "$dest.new"
    cp -R "$BRIDGE_ROOT/current/plugin/emperor-claw" "$dest.new"
    rm -rf "$dest"
    mv "$dest.new" "$dest"
}

backup_files() { # profile: config.yaml, .env, plugin (once, before anything is changed)
    local p=$1 home dir
    home=$(profile_home "$p")
    dir="$BACKUP_ROOT/$p"
    mkdir -p "$dir"
    if [ -f "$home/config.yaml" ] && [ ! -e "$dir/config.yaml.pre-0.9" ]; then cp -p "$home/config.yaml" "$dir/config.yaml.pre-0.9"; fi
    if [ -f "$home/.env" ] && [ ! -e "$dir/env.pre-0.9" ]; then cp -p "$home/.env" "$dir/env.pre-0.9"; fi
    if [ ! -e "$dir/plugin.pre-0.9" ]; then
        if [ -d "$home/plugins/emperor-claw" ]; then
            cp -R "$home/plugins/emperor-claw" "$dir/plugin.pre-0.9"
        else
            mkdir -p "$dir/plugin.pre-0.9"
            : >"$dir/plugin.pre-0.9/.absent"
        fi
    fi
    return 0
}

backup_db() { # src dest (once; call with every writer of src stopped)
    local src=$1 dest=$2
    if [ ! -f "$src" ] || [ -f "$dest" ]; then return 0; fi
    mkdir -p "$(dirname "$dest")"
    python3 -c 'import sqlite3, sys
src = sqlite3.connect(sys.argv[1]); dst = sqlite3.connect(sys.argv[2])
src.backup(dst); dst.close(); src.close()' "$src" "$dest.tmp"
    mv "$dest.tmp" "$dest"
    log "  state.db backed up: $dest"
}

backup_default_home() { # before the first shared-gateway start
    if [ -f "$HERMES_ROOT/config.yaml" ] && [ ! -e "$BACKUP_ROOT/host/config.yaml.pre-0.9" ]; then
        mkdir -p "$BACKUP_ROOT/host"
        cp -p "$HERMES_ROOT/config.yaml" "$BACKUP_ROOT/host/config.yaml.pre-0.9"
    fi
    backup_db "$HERMES_ROOT/state.db" "$BACKUP_ROOT/host/state.db.pre-v0.22"
}

restore_default_home() { # after the last shared profile is rolled back
    if [ -f "$BACKUP_ROOT/host/config.yaml.pre-0.9" ]; then cp -p "$BACKUP_ROOT/host/config.yaml.pre-0.9" "$HERMES_ROOT/config.yaml"; fi
    if [ -f "$BACKUP_ROOT/host/state.db.pre-v0.22" ]; then
        if [ -f "$HERMES_ROOT/state.db" ]; then mv "$HERMES_ROOT/state.db" "$HERMES_ROOT/state.db.v0.22-rollback-$(date -u +%Y%m%dT%H%M%SZ)"; fi
        rm -f "$HERMES_ROOT/state.db-wal" "$HERMES_ROOT/state.db-shm"
        cp -p "$BACKUP_ROOT/host/state.db.pre-v0.22" "$HERMES_ROOT/state.db"
    fi
    local f ts
    ts=$(date -u +%Y%m%dT%H%M%SZ)
    for f in config.yaml.pre-0.9 state.db.pre-v0.22; do
        if [ -e "$BACKUP_ROOT/host/$f" ]; then mv "$BACKUP_ROOT/host/$f" "$BACKUP_ROOT/host/$f.rolled-back-$ts"; fi
    done
    return 0
}

legacy_active() { # 0 when any 0.3 bridge unit is still running
    local f
    while IFS= read -r f; do
        [ -n "$f" ] || continue
        unit_active "${f##*/}" && return 0
    done < <(legacy_unit_files)
    return 1
}

# ── self-made bridge watchdogs ───────────────────────────────────────────────────────────────
# An agent (or a hand-written timer) may have created its own systemd timer/service or cron job
# that re-enables/restarts the 0.3 bridges. Left alone it brings the 0.3 runtimes back next to the
# 0.9 ones (duplicate runtimes answering the same messages), so it must be caught and stopped first.

own_unit() { # unit name -> 0 when it is ours (0.9 units) or a 0.3 bridge unit, never a watchdog
    case "$1" in
        emperor-hermes-gateway@* | emperor-hermes-gateway-shared.service | \
        emperor-hermes-bridge@* | emperor-hermes-bridge-*.service | \
        emperor-hermes-hostd.service | emperor-hostd-job-*.service | \
        emperor-hermes-logrotate.service | emperor-hermes-logrotate.timer) return 0 ;;
        *) return 1 ;;
    esac
}

readonly START_VERB_RE='(^|[^[:alnum:]_])(start|restart|enable|reenable|reload-or-restart|try-restart)($|[^[:alnum:]_])'

has_start_verb() { # text -> 0 when it names a systemctl action that starts/restarts/enables
    printf '%s\n' "$1" | grep -Eq 'systemctl' &&
        printf '%s\n' "$1" | grep -Eq "$START_VERB_RE"
}

expand_path_word() { # word -> path with %h / $HOME / ${HOME} resolved
    local w=$1
    w=${w//'%h'/$HOME}
    w=${w//"\${HOME}"/$HOME}
    w=${w//"\$HOME"/$HOME}
    printf '%s\n' "$w"
}

watchdog_refs() { # text -> 0 when it would start/restart/enable a 0.3 bridge
    local text=$1
    printf '%s\n' "$text" | grep -Eq 'emperor_hermes_bridge\.py' && return 0
    printf '%s\n' "$text" | grep -Eq 'emperor-hermes-bridge-' || return 1
    has_start_verb "$text"
}

script_enables_bridge() { # path -> 0 when the readable script would start/restart/enable 0.3 bridges
    local path=$1
    [ -n "$path" ] || return 1
    path=${path/#\~/$HOME}
    case "$path" in
        "$HOME"/*) ;;
        *) return 1 ;;
    esac
    case "$path" in
        */emperor-hermes | */emperor-hermes.sh | "$BRIDGE_ROOT/releases"/*) return 1 ;;
    esac
    [ -f "$path" ] && [ -r "$path" ] || return 1
    [ "$(stat -c %s "$path" 2>/dev/null || printf 0)" -le 524288 ] || return 1
    if grep -Iq 'emperor_hermes_bridge\.py' "$path" 2>/dev/null; then return 0; fi
    grep -Iq 'emperor-hermes-bridge-' "$path" 2>/dev/null &&
        grep -Iq 'systemctl' "$path" 2>/dev/null &&
        grep -IqE "$START_VERB_RE" "$path" 2>/dev/null
}

candidate_units() { # -> user service/timer names that are neither ours nor 0.3 bridge units
    local f u
    for f in "$UNIT_DIR"/*.service "$UNIT_DIR"/*.timer; do
        [ -e "$f" ] || continue
        u=${f##*/}
        own_unit "$u" || printf '%s\n' "$u"
    done
    while IFS= read -r u; do
        [ -n "$u" ] || continue
        own_unit "$u" || printf '%s\n' "$u"
    done < <(sc list-units --all --type=service,timer --no-legend --plain 2>/dev/null | awk '$1 ~ /\.(service|timer)$/ { print $1 }')
    return 0
}

triggered_by() { # unit -> space-separated timers that trigger it ("" when none)
    systemctl --user show -p TriggeredBy --value "$1" 2>/dev/null || true
}

watchdog_timers_for() { # service -> timers that trigger it (one per line, de-duped)
    local svc=$1 timers t seen=","
    timers=$(triggered_by "$svc")
    [ -n "$timers" ] || timers="${svc%.service}.timer"
    for t in $timers; do
        case "$seen" in *",$t,"*) continue ;; esac
        seen="$seen$t,"
        printf '%s\n' "$t"
    done
}

unit_live() { # unit -> 0 when active, truly enabled, or (static and a triggering timer is enabled/active)
    local u=$1 en t
    unit_active "$u" && return 0
    unit_truly_enabled "$u" && return 0
    en=$(systemctl --user is-enabled "$u" 2>/dev/null || true)
    [ "$en" = static ] || return 1
    while IFS= read -r t; do
        [ -n "$t" ] || continue
        unit_active "$t" && return 0
        unit_truly_enabled "$t" && return 0
    done < <(watchdog_timers_for "$u")
    return 1
}

watchdog_units() { # -> unit names whose ExecStart* would bring the 0.3 bridges back (and are live)
    local u content word seen="," wd
    while IFS= read -r u; do
        [ -n "$u" ] || continue
        case "$seen" in *",$u,"*) continue ;; esac
        seen="$seen$u,"
        unit_live "$u" || continue
        content=$(sc cat "$u" 2>/dev/null || true)
        if watchdog_refs "$content"; then
            printf '%s\n' "$u"
            continue
        fi
        wd=$(sc show -p WorkingDirectory --value "$u" 2>/dev/null || true)
        while IFS= read -r word; do
            word=${word#\"}; word=${word%\"}
            [ -n "$word" ] || continue
            word=$(expand_path_word "$word")
            case "$word" in
                /* | ~/*) ;;
                *)
                    if [ -n "$wd" ]; then
                        word="$wd/$word"
                    else
                        continue
                    fi
                    ;;
            esac
            if script_enables_bridge "$word"; then printf '%s\n' "$u"; break; fi
        done < <(printf '%s\n' "$content" |
            sed -n -e 's/^[[:space:]]*ExecStartPre=-\?//p' -e 's/^[[:space:]]*ExecStart=-\?//p' |
            tr ' ' '\n' | sed '/^[[:space:]]*$/d')
    done < <(candidate_units)
    return 0
}

watchdog_crons() { # -> crontab lines that would bring the 0.3 bridges back
    local line word words=()
    while IFS= read -r line; do
        [ -n "$line" ] || continue
        case "$line" in \#*) continue ;; esac
        if watchdog_refs "$line"; then printf '%s\n' "$line"; continue; fi
        read -ra words <<<"$line"
        for word in "${words[@]}"; do
            word=${word#\"}; word=${word%\"}
            [ -n "$word" ] || continue
            word=$(expand_path_word "$word")
            case "$word" in
                /* | ~/*) ;;
                *) continue ;;
            esac
            if script_enables_bridge "$word"; then printf '%s\n' "$line"; break; fi
        done
    done < <(crontab -l 2>/dev/null || true)
    return 0
}

watchdog_cron_is() { # line crons(nl-separated) -> 0 when line is one of the detected crons
    local line=$1 c
    while IFS= read -r c; do
        [ -n "$c" ] && [ "$c" = "$line" ] && return 0
    done <<<"$2"
    return 1
}

crontab_read() { # -> current crontab lines; "" when none; die on real read errors
    local out
    if ! out=$(crontab -l 2>&1); then
        if printf '%s\n' "$out" | grep -Eqi 'no crontab for'; then return 0; fi
        die "cannot read the current crontab: ${out:-crontab -l failed}"
    fi
    printf '%s\n' "$out"
}

disable_watchdogs() { # units crons -> stop/disables them and records the state for rollback
    local units=$1 crons=$2 u key timer crontab_text crontab_backup tmp line
    while IFS= read -r u; do
        [ -n "$u" ] || continue
        key="watchdog_unit_${u//[^A-Za-z0-9_]/_}"
        if [ -z "$(env_get "$HOST_STATE" "$key")" ]; then
            env_set "$HOST_STATE" "$key" "$u:$(unit_truly_enabled "$u" && printf enabled || printf disabled):$(unit_active "$u" && printf active || printf inactive)"
        fi
        sc disable --now "$u" >/dev/null 2>&1 || sc stop "$u" || true
        log "  disabled watchdog $u"
        if [ "${u%.service}" != "$u" ]; then
            while IFS= read -r timer; do
                [ -n "$timer" ] || continue
                if [ -f "$UNIT_DIR/$timer" ] || sc list-unit-files --type=timer --no-legend --plain "$timer" 2>/dev/null | grep -q "$timer"; then
                    key="watchdog_unit_${timer//[^A-Za-z0-9_]/_}"
                    if [ -z "$(env_get "$HOST_STATE" "$key")" ]; then
                        env_set "$HOST_STATE" "$key" "$timer:$(unit_truly_enabled "$timer" && printf enabled || printf disabled):$(unit_active "$timer" && printf active || printf inactive)"
                    fi
                    sc disable --now "$timer" >/dev/null 2>&1 || true
                    log "  disabled watchdog timer $timer"
                fi
            done < <(watchdog_timers_for "$u")
        fi
    done <<<"$units"
    if [ -n "$crons" ]; then
        crontab_text=$(crontab_read)
        if [ -z "$(env_get "$HOST_STATE" watchdog_crontab)" ]; then
            mkdir -p "$BACKUP_ROOT"
            crontab_backup="$BACKUP_ROOT/crontab.$(date -u +%Y%m%dT%H%M%SZ)"
            printf '%s\n' "$crontab_text" >"$crontab_backup"
            env_set "$HOST_STATE" watchdog_crontab "$crontab_backup"
        else
            crontab_backup=$(env_get "$HOST_STATE" watchdog_crontab)
        fi
        ensure_tmp
        tmp="$TMP_ROOT/crontab.new"
        : >"$tmp"
        while IFS= read -r line; do
            if watchdog_cron_is "$line" "$crons"; then
                printf '# disabled by emperor-hermes: %s\n' "$line"
            else
                printf '%s\n' "$line"
            fi
        done <<<"$crontab_text" >"$tmp"
        if [ -n "$crontab_text" ] && [ ! -s "$tmp" ]; then
            die "refusing to install an empty crontab"
        fi
        crontab "$tmp" || die "cannot write the new crontab"
        if [ -n "$(watchdog_crons)" ]; then
            die "crontab rewrite did not take effect: watchdog cron lines are still live"
        fi
        log "  commented out watchdog crontab lines (backup: $crontab_backup)"
    fi
}

guard_watchdogs() { # before touching anything: refuse unless --disable-watchdogs
    local units crons u
    units=$(watchdog_units)
    crons=$(watchdog_crons)
    [ -n "$units$crons" ] || return 0
    if [ "$OPT_DISABLE_WATCHDOGS" = 1 ]; then
        step "Disabling self-made 0.3 bridge watchdogs"
        disable_watchdogs "$units" "$crons"
        return 0
    fi
    log "Self-made 0.3 bridge watchdogs detected. They would restart the 0.3 bridges and create duplicate runtimes:"
    while IFS= read -r u; do
        [ -n "$u" ] || continue
        log "  - unit/timer $u (script: $(sc cat "$u" 2>/dev/null | sed -n 's/^[[:space:]]*ExecStart\(Pre\)\?=-\?//p' | head -n1))"
    done <<<"$units"
    while IFS= read -r u; do
        [ -n "$u" ] || continue
        log "  - cron: $u"
    done <<<"$crons"
    die "it would restart the 0.3 bridges and create duplicate runtimes; rerun with --disable-watchdogs to stop it, or remove it yourself"
}

restore_watchdogs() { # after a full rollback: re-enable timers/services and un-comment the watchdog crontab lines
    local key val u en ac current line tmp
    [ -f "$HOST_STATE" ] || return 0
    while IFS= read -r key; do
        val=$(env_get "$HOST_STATE" "$key")
        [ -n "$val" ] || continue
        u=${val%%:*}
        en=${val#*:}; en=${en%%:*}
        ac=${val##*:}
        if [ "$en" = enabled ]; then sc enable "$u" >/dev/null 2>&1 || true; fi
        if [ "$ac" = active ]; then sc start "$u" || warn "could not restart watchdog $u"; fi
        log "  restored watchdog $u ($en, $ac)"
        env_unset "$HOST_STATE" "$key"
    done < <(sed -n 's/^\(watchdog_unit_[A-Za-z0-9_]*\)=.*/\1/p' "$HOST_STATE")
    if [ -n "$(env_get "$HOST_STATE" watchdog_crontab)" ]; then
        if current=$(crontab -l 2>/dev/null) && printf '%s\n' "$current" | grep -q '^# disabled by emperor-hermes: '; then
            ensure_tmp
            tmp="$TMP_ROOT/crontab.restore"
            : >"$tmp"
            while IFS= read -r line; do
                case "$line" in
                    "# disabled by emperor-hermes: "*) printf '%s\n' "${line#"# disabled by emperor-hermes: "}" ;;
                    *) printf '%s\n' "$line" ;;
                esac
            done <<<"$current" >"$tmp"
            if crontab "$tmp" 2>/dev/null; then log "  restored the watchdog crontab lines"; else warn "could not write the restored crontab"; fi
        fi
        env_unset "$HOST_STATE" watchdog_crontab
    fi
}

report_watchdogs() { # -> prints detected watchdogs; 0 when any were found
    local units crons u
    units=$(watchdog_units)
    crons=$(watchdog_crons)
    [ -n "$units" ] || [ -n "$crons" ] || return 1
    printf 'Self-made 0.3 bridge watchdogs detected (they would restart the 0.3 bridges and create duplicate runtimes):\n'
    while IFS= read -r u; do [ -n "$u" ] && printf '  - unit/timer %s\n' "$u"; done <<<"$units"
    while IFS= read -r u; do [ -n "$u" ] && printf '  - cron %s\n' "$u"; done <<<"$crons"
    return 0
}

# ── gateway identify ────────────────────────────────────────────────────────────────────────

identify() { # control_home -> "state code_version pid served_homes" or "down <reason>"
    "$(helper_python)" -c '
import json, os, socket, sys
home = sys.argv[1]
path = os.path.join(home, "gateway.sock")
redirect = path + ".path"
if os.path.exists(redirect):
    path = open(redirect).read().strip()
try:
    s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    s.settimeout(3)
    s.connect(path)
    s.sendall(b"{\"protocol\":1,\"verb\":\"identify\",\"id\":1}\n")
    data = b""
    while not data.endswith(b"\n"):
        chunk = s.recv(65536)
        if not chunk:
            break
        data += chunk
    r = json.loads(data).get("result") or {}
except Exception as exc:
    print("down", type(exc).__name__)
    sys.exit(0)
homes = ",".join(p.get("home", "") for p in r.get("served_profiles") or [])
print(r.get("state", "?"), r.get("code_version", "?"), r.get("pid", "?"), homes or "-")
' "$1"
}

gateway_serves_home() { # control_home home -> 0 when identify is up and reports serving that home
    local out list h
    out=$(identify "$1")
    case "$out" in down\ * | "") return 1 ;; esac
    list=$(printf '%s\n' "$out" | awk '{print $4}')
    local IFS=,
    for h in $list; do
        [ "$h" = "$2" ] && return 0
    done
    return 1
}

wait_ready() { # control_home label unit [budget_deadline]
    local home=$1 label=$2 budget=${4:-0} timeout now deadline used_budget=0 out
    timeout=${EMPEROR_HERMES_READY_TIMEOUT:-120}
    now=$(date +%s)
    deadline=$((now + timeout))
    if [ "$budget" != 0 ] && [ "$budget" -lt "$deadline" ]; then deadline=$budget; used_budget=1; fi
    while :; do
        out=$(identify "$home")
        case "$out" in
            "ready $HERMES_CODE_VERSION "*) log "  $label: gateway ready ($out)"; return 0 ;;
            "ready "*) die "$label: gateway runs code_version ${out#ready }, expected $HERMES_CODE_VERSION" ;;
        esac
        now=$(date +%s)
        if [ "$now" -ge "$deadline" ]; then
            if [ "$used_budget" = 1 ]; then
                die "$label: gateway not ready within the switch time budget ($out). See: journalctl --user -u $3"
            fi
            die "$label: gateway not ready after ${timeout}s ($out). See: journalctl --user -u $3"
        fi
        sleep 1
    done
}

# ── memory plan (D21) ───────────────────────────────────────────────────────────────────────

mem_available_mib() {
    awk '/^MemAvailable:/ { printf "%d\n", $2 / 1024; found = 1 } END { if (!found) print 0 }' "${EMPEROR_HERMES_MEMINFO:-/proc/meminfo}"
}

unit_mem_mib() { # unit -> MiB used (cgroup MemoryCurrent, else VmRSS of MainPID), 0 when stopped
    local u=$1 cur pid
    unit_active "$u" || { printf '0\n'; return 0; }
    cur=$(sc show -p MemoryCurrent --value "$u" 2>/dev/null || true)
    if [[ "$cur" =~ ^[0-9]{1,15}$ ]]; then
        printf '%d\n' $((cur / 1048576))
        return 0
    fi
    pid=$(sc show -p MainPID --value "$u" 2>/dev/null || printf '0')
    if [ "${pid:-0}" != 0 ] && [ -r "/proc/$pid/status" ]; then
        awk '/^VmRSS:/ { printf "%d\n", $2 / 1024 }' "/proc/$pid/status"
    else
        printf '0\n'
    fi
}

running_new(){ # profile -> 0 when its 0.9 units already run
    local p=$1
    unit_active "emperor-hermes-bridge@$p.service" && return 0
    in_shared "$p" && unit_active emperor-hermes-bridge-shared.service
}

compute_plan() { # profiles... -> sets PLAN (standalone|shared|move), PLAN_MOVE; prints the table
    local profiles=("$@") p n=0 avail reclaim=0 u m usable need_st need_sh keep i
    local shared_running=0
    unit_active emperor-hermes-gateway-shared.service && shared_running=1
    local new=()
    for p in "${profiles[@]}"; do
        if running_new "$p"; then continue; fi
        new+=("$p")
        n=$((n + 1))
        u=$(legacy_unit_for "$p")
        if [ -n "$u" ]; then m=$(unit_mem_mib "$u"); reclaim=$((reclaim + m)); fi
    done
    avail=$(mem_available_mib)
    usable=$((avail + reclaim - MIB_RESERVE))
    need_st=$((n * MIB_STANDALONE))
    if [ "$shared_running" = 1 ]; then
        need_sh=$((n * OPT_DELTA_MIB))
    elif [ "$n" -gt 0 ]; then
        need_sh=$((MIB_SHARED_GATEWAY + (n - 1) * OPT_DELTA_MIB + MIB_SHARED_BRIDGE))
    else
        need_sh=0
    fi
    PLAN_MOVE=""
    if [ "$need_st" -le "$usable" ]; then
        PLAN=standalone
    elif [ "$need_sh" -le "$usable" ]; then
        PLAN=shared
    else
        PLAN=move
        keep=0
        if [ "$usable" -gt 0 ]; then keep=$((usable / MIB_STANDALONE)); fi
        for ((i = keep; i < n; i++)); do PLAN_MOVE="$PLAN_MOVE ${new[$i]}"; done
        PLAN_MOVE=${PLAN_MOVE# }
    fi
    {
        printf 'Memory plan (D21), host %s (%s)\n' "$(uname -n)" "$(uname -m)"
        printf '  profiles to place:       %d (%s)\n' "$n" "$(join_csv "${new[@]}")"
        printf '  MemAvailable:            %d MiB\n' "$avail"
        printf '  + 0.3 bridges (stopped): %d MiB\n' "$reclaim"
        printf '  - reserve:               %d MiB\n' "$MIB_RESERVE"
        printf '  = usable:                %d MiB\n' "$usable"
        printf '  standalone needs:        %d MiB (%d x %d)\n' "$need_st" "$n" "$MIB_STANDALONE"
        printf '  shared needs:            %d MiB (gateway %d + %d x delta %d + bridge %d)\n' \
            "$need_sh" "$MIB_SHARED_GATEWAY" $((n > 0 ? n - 1 : 0)) "$OPT_DELTA_MIB" "$MIB_SHARED_BRIDGE"
        case "$PLAN" in
            standalone) printf 'PLAN: standalone x%d\n' "$n" ;;
            shared) printf 'PLAN: shared (requires --gateway shared; read the trade-off first)\n' ;;
            move) printf 'PLAN: move. Keep at most %d standalone here; move to another host: %s\n' "$keep" "${PLAN_MOVE:-none}" ;;
        esac
    }
}

# ── shared-mode trade-off ───────────────────────────────────────────────────────────────────

SHARED_TRADEOFF="Shared gateway trade-off:
  1. Every agent on this host runs in ONE Hermes process. A bug or a malicious tool could use
     another agent's Emperor token; actions would be attributed to the wrong agent.
  2. On a single-user host the agents' files are already mutually readable; the new exposure
     is in-process only.
  3. One gateway crash, restart or model-key rotation interrupts every agent on this host.
  Allowed only when all profiles here belong to ONE Emperor company, one operator, one OS user.
  Bridge 0.9 refuses to dispatch if Emperor reports otherwise (sharedHostOk=false)."

confirm_shared() {
    log "$SHARED_TRADEOFF"
    confirm "Use one shared gateway for: $*?" || die "shared gateway not confirmed (re-run with --yes to accept)"
    local urls
    urls=$(for p in "$@"; do env_get "$(profile_home "$p")/.env" EMPEROR_CLAW_API_URL; done | sort -u | grep -c . || true)
    if [ "${urls:-0}" -gt 1 ]; then die "shared gateway: the profiles point at different Emperor URLs"; fi
}

# ── commands ────────────────────────────────────────────────────────────────────────────────

target_profiles() { # -> profiles from --profile / --all
    local list=()
    if [ "$OPT_ALL" = 1 ]; then
        mapfile -t list < <( { legacy_profiles; recorded_profiles; } | awk '!seen[$0]++')
    fi
    if [ -n "$OPT_PROFILES" ]; then mapfile -t -O "${#list[@]}" list < <(split_csv "$OPT_PROFILES"); fi
    local p
    for p in "${list[@]}"; do valid_profile "$p" || die "invalid profile name: $p"; done
    printf '%s\n' "${list[@]}" | awk 'NF && !seen[$0]++'
}

stop_new_units_for() { # profile
    local p=$1
    sc disable --now "emperor-hermes-bridge@$p.service" >/dev/null 2>&1 || true
    sc disable --now "emperor-hermes-gateway@$p.service" >/dev/null 2>&1 || true
}

stop_unit_strict() { # unit -> 0 only when it is really inactive and not enabled; dies otherwise
    local u=$1 rc=0
    sc disable --now "$u" >/dev/null 2>&1 || rc=$?
    if unit_active "$u"; then die "$u is still active after stop"; fi
    if unit_truly_enabled "$u"; then die "$u is still enabled after stop"; fi
    [ "$rc" = 0 ] || die "could not disable $u (systemctl exited $rc)"
}

stop_standalone_profile() { # profile: bridge first, then the gateway
    stop_unit_strict "emperor-hermes-bridge@$1.service"
    stop_unit_strict "emperor-hermes-gateway@$1.service"
}

default_topology() { # profiles... -> recorded topology when they all agree, else standalone
    local p t first=""
    for p in "$@"; do
        t=$(rec_get "$p" topology)
        [ -n "$t" ] || { printf 'standalone\n'; return 0; }
        [ -z "$first" ] && first=$t
        [ "$t" = "$first" ] || { printf 'standalone\n'; return 0; }
    done
    printf '%s\n' "${first:-standalone}"
}

cmd_install() { # topology from --gateway, profiles from --profile/--all
    local topo p u unit shared_csv pids switched=0 retired_any=0
    local profiles=() shared_new=()
    mapfile -t profiles < <(target_profiles)
    [ "${#profiles[@]}" -gt 0 ] || die "no profiles: pass --profile p[,q] or --all"
    if [ "$OPT_NON_INTERACTIVE" = 1 ] && [ -z "$OPT_GATEWAY" ]; then
        die "--non-interactive needs an explicit --gateway standalone|shared"
    fi
    topo=${OPT_GATEWAY:-$(default_topology "${profiles[@]}")}
    case "$topo" in standalone | shared) ;; *) die "--gateway must be standalone or shared" ;; esac
    take_lock
    mkdir -p "$RECORDS_DIR" "$BACKUP_ROOT"
    CURRENT_PROFILES="${profiles[*]}"

    step "Preflight"
    preflight 1
    load_host
    compute_plan "${profiles[@]}" >&2
    case "$PLAN:$topo" in
        move:*) [ "$OPT_FORCE" = 1 ] || die "not enough memory for these agents on this host (see the plan). Use --force to override." ;;
        shared:standalone) [ "$OPT_FORCE" = 1 ] || die "standalone does not fit; re-run with --gateway shared (after reading the trade-off) or --force" ;;
        standalone:shared) warn "standalone would fit on this host; using shared because --gateway shared was given" ;;
    esac
    for p in "${profiles[@]}"; do
        [ -d "$(profile_home "$p")" ] || [ -n "$(legacy_unit_for "$p")" ] ||
            die "profile $p does not exist ($(profile_home "$p")). Create it with: hermes profile create $p --clone"
    done
    if [ "$topo" = shared ]; then confirm_shared "${profiles[@]}"; fi
    guard_foreign_gateways "$topo" "${profiles[@]}"
    guard_watchdogs

    step "Hermes $HERMES_REF"
    ensure_hermes "${profiles[@]}"
    resolve_python
    step "Bridge bundle"
    install_bundle
    install_units
    hostd_follow_bundle 0

    # Phase A, the 0.3 bridge still runs: back up and check everything we can first.
    step "Checking profiles"
    for p in "${profiles[@]}"; do
        u=$(legacy_unit_for "$p")
        if [ -n "$u" ]; then rec_set "$p" legacy_unit "$u"; fi
        if [ ! -d "$(profile_home "$p")" ]; then
            hermes_cmd "" profile create "$p" --clone || die "cannot create profile $p"
        fi
        pids=$(stray_procs_for "$p" "$u" | tr '\n' ' ')
        if [ -n "${pids// /}" ] && [ "$OPT_FORCE" != 1 ]; then
            die "a 0.3 bridge process serves $p outside its unit (pid $pids). Stop it first (no duplicate runtimes), or use --force."
        fi
        backup_files "$p"
        merge_legacy_env "$p" "$u"
        check_credentials "$p"
        if in_shared "$p" && [ "$topo" = standalone ]; then switched=1; fi
    done

    # Phase B: stop the 0.3 runtime (and any 0.9 unit of the other topology) for these profiles.
    step "Stopping 0.3 bridges: ${profiles[*]}"
    LEGACY_STOPPED=1
    for p in "${profiles[@]}"; do
        u=$(rec_get "$p" legacy_unit)
        if [ -n "$u" ] && [ -z "$(rec_get "$p" legacy_state)" ]; then
            # The 0.3 unit's state before this migration; rollback restores exactly this.
            rec_set "$p" legacy_state "$(unit_enabled "$u" && printf enabled || printf disabled):$(unit_active "$u" && printf active || printf inactive)"
        fi
        if [ -n "$u" ] && { unit_active "$u" || unit_enabled "$u"; }; then
            sc disable --now "$u" >/dev/null 2>&1 || sc stop "$u"
            log "  $p: stopped and disabled $u"
        fi
        if [ -n "$u" ]; then retire_legacy_unit "$u" "$p" && retired_any=1; fi
        if [ "$topo" = shared ]; then stop_new_units_for "$p"; fi
    done
    if [ "$retired_any" = 1 ]; then sc daemon-reload; fi
    if [ "$switched" = 1 ]; then
        sc stop emperor-hermes-bridge-shared.service emperor-hermes-gateway-shared.service >/dev/null 2>&1 || true
        log "  shared gateway stopped while profiles move to standalone"
    fi
    for p in "${profiles[@]}"; do
        guard_no_duplicate "$p"
        backup_db "$(profile_home "$p")/state.db" "$BACKUP_ROOT/$p/state.db.pre-v0.22"
    done

    # Phase C: plugin and Hermes config.
    step "Configuring profiles"
    for p in "${profiles[@]}"; do
        if [ -n "$OPT_MAX_PARALLEL" ]; then env_set "$(profile_home "$p")/.env" EMPEROR_CLAW_HERMES_MAX_PARALLEL_TURNS "$OPT_MAX_PARALLEL"; fi
        install_plugin "$p"
        apply_profile_config "$p" "$topo"
        mkdir -p "$(profile_home "$p")/emperor"
        [ -n "$(rec_get "$p" installed_at)" ] || rec_set "$p" installed_at "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
        log "  $p: configured ($topo)"
    done
    if ! legacy_active; then update_global_plugin; fi

    # The shared bridge's profile list after this run.
    while IFS= read -r p; do
        [ -n "$p" ] || continue
        if [ "$topo" = standalone ] && in_list "$p" "${profiles[@]}"; then continue; fi
        shared_new+=("$p")
    done < <(shared_list)
    if [ "$topo" = shared ]; then
        for p in "${profiles[@]}"; do
            profile_stopped "$p" && continue
            in_list "$p" "${shared_new[@]}" || shared_new+=("$p")
        done
    fi
    shared_csv=$(join_csv "${shared_new[@]}")
    write_host_env "$shared_csv"

    # Phase D: start. Gateway first, bridge once the gateway is ready. A profile whose record
    # says stopped (deactivated in Emperor) is never started here, only refreshed above.
    step "Starting 0.9 units"
    if [ "$topo" = standalone ]; then
        for p in "${profiles[@]}"; do
            if profile_stopped "$p"; then
                rec_set "$p" topology standalone
                rec_set "$p" status active
                log "  $p: stopped (deactivated in Emperor); files updated, not started"
                continue
            fi
            unit="emperor-hermes-gateway@$p.service"
            sc enable "$unit" >/dev/null 2>&1
            sc restart "$unit"
            wait_ready "$(profile_home "$p")" "$p" "$unit"
            sc enable "emperor-hermes-bridge@$p.service" >/dev/null 2>&1
            sc restart "emperor-hermes-bridge@$p.service"
            rec_set "$p" topology standalone
            rec_set "$p" status active
            log "  $p: emperor-hermes-gateway@$p + emperor-hermes-bridge@$p running"
        done
        if [ "$switched" = 1 ]; then
            if [ -n "$shared_csv" ]; then
                sc start emperor-hermes-gateway-shared.service
                wait_ready "$HERMES_ROOT" shared emperor-hermes-gateway-shared.service
                sc start emperor-hermes-bridge-shared.service
                log "  shared gateway + bridge restarted for: $shared_csv"
            else
                sc disable --now emperor-hermes-bridge-shared.service emperor-hermes-gateway-shared.service >/dev/null 2>&1 || true
            fi
        fi
    else
        backup_default_home
        apply_default_home_shared
        for p in "${profiles[@]}"; do
            rec_set "$p" topology shared
            rec_set "$p" status active
        done
        if [ -n "$shared_csv" ]; then
            sc enable emperor-hermes-gateway-shared.service >/dev/null 2>&1
            sc restart emperor-hermes-gateway-shared.service
            wait_ready "$HERMES_ROOT" shared emperor-hermes-gateway-shared.service
            sc enable emperor-hermes-bridge-shared.service >/dev/null 2>&1
            sc restart emperor-hermes-bridge-shared.service
            log "  emperor-hermes-gateway-shared + emperor-hermes-bridge-shared running for: $shared_csv"
        else
            log "  all shared profiles are stopped (deactivated in Emperor); shared units not started"
        fi
    fi
    env_set "$HOST_STATE" bridge_changed 0
    LEGACY_STOPPED=0
    CURRENT_PROFILES=""
    step "Done"
    OPT_PROFILES=$(join_csv "${profiles[@]}")
    cmd_status || true
}

cmd_migrate() {
    if [ "$OPT_ALL" = 1 ] && [ -z "$(legacy_profiles)" ] && [ -z "$(recorded_profiles)" ]; then
        die "no 0.3 bridge units (emperor-hermes-bridge-<profile>.service) found in $UNIT_DIR"
    fi
    cmd_install
}

restart_bridges() { # profiles... (default: served_profiles); never starts a stopped, disabled or token-less one
    local p u list=("$@")
    [ "$#" -gt 0 ] || mapfile -t list < <(served_profiles)
    for p in ${list[@]+"${list[@]}"}; do
        if profile_stopped "$p"; then continue; fi
        u="emperor-hermes-bridge@$p.service"
        if [ "$(rec_get "$p" topology)" = standalone ] && unit_wanted "$u"; then sc restart "$u"; fi
    done
    if [ -n "$(shared_list)" ]; then sc restart emperor-hermes-bridge-shared.service; fi
}

cmd_update() {
    local p topo old_py new_py old_launcher profiles=() served=()
    take_lock
    [ -f "$HOST_ENV" ] || die "nothing to update: run emperor-hermes install first"
    preflight 1
    load_host
    old_py=$(python_target || true)
    old_launcher=$(host_get HERMES_LAUNCHER)
    mapfile -t profiles < <(managed_profiles)
    # Decided before anything changes: only profiles whose units were enabled or running (and
    # that have a token) are restarted; a retired profile stays stopped.
    mapfile -t served < <(served_profiles)
    for p in "${profiles[@]}"; do
        topo=$(skip_reason "$p")
        [ -z "$topo" ] || log "  $p: skipped ($topo)"
    done
    step "Hermes $HERMES_REF"
    ensure_hermes "${profiles[@]}"
    resolve_python
    new_py=$(python_target || true)
    step "Bridge bundle"
    install_bundle
    install_units
    if ! legacy_active; then update_global_plugin; fi
    step "Re-applying profile config"
    for p in "${profiles[@]}"; do
        topo=$(rec_get "$p" topology)
        install_plugin "$p"
        apply_profile_config "$p" "$topo"
    done
    if [ -n "$(shared_list)" ]; then apply_default_home_shared; fi
    write_host_env "$(shared_csv)"
    hostd_follow_bundle 1
    if [ "$OPT_RESTART_GATEWAYS" = 1 ] || [ "$old_py" != "$new_py" ] || [ "$old_launcher" != "$HERMES_LAUNCHER" ]; then
        step "Restarting gateways (Hermes changed)"
        for p in ${served[@]+"${served[@]}"}; do
            if [ "$(rec_get "$p" topology)" = standalone ] && unit_wanted "emperor-hermes-gateway@$p.service"; then
                sc restart "emperor-hermes-gateway@$p.service"
                wait_ready "$(profile_home "$p")" "$p" "emperor-hermes-gateway@$p.service"
            fi
        done
        if [ -n "$(shared_list)" ]; then
            sc restart emperor-hermes-gateway-shared.service
            wait_ready "$HERMES_ROOT" shared emperor-hermes-gateway-shared.service
        fi
    fi
    step "Restarting bridges ($(bridge_version))"
    if [ "${#served[@]}" -gt 0 ]; then restart_bridges "${served[@]}"; fi
    env_set "$HOST_STATE" bridge_changed 0
    cmd_status || true
}

restore_profile_files() { # profile
    local p=$1 home dir ts
    home=$(profile_home "$p")
    dir="$BACKUP_ROOT/$p"
    ts=$(date -u +%Y%m%dT%H%M%SZ)
    if [ -f "$dir/state.db.pre-v0.22" ]; then
        if [ -f "$home/state.db" ]; then mv "$home/state.db" "$home/state.db.v0.22-rollback-$ts"; fi
        rm -f "$home/state.db-wal" "$home/state.db-shm"
        cp -p "$dir/state.db.pre-v0.22" "$home/state.db"
        log "  $p: state.db restored (0.22 copy kept as state.db.v0.22-rollback-$ts)"
    fi
    if [ -f "$dir/config.yaml.pre-0.9" ]; then cp -p "$dir/config.yaml.pre-0.9" "$home/config.yaml"; fi
    if [ -f "$dir/env.pre-0.9" ]; then cp -p "$dir/env.pre-0.9" "$home/.env"; fi
    if [ -d "$dir/plugin.pre-0.9" ]; then
        rm -rf "$home/plugins/emperor-claw"
        if [ ! -e "$dir/plugin.pre-0.9/.absent" ]; then cp -R "$dir/plugin.pre-0.9" "$home/plugins/emperor-claw"; fi
    fi
}

unfinalize() { # put back what finalize retired
    local f
    [ "$(host_state finalized)" = 1 ] || return 0
    step "Undoing finalize"
    if [ ! -d "$LEGACY_CHECKOUT" ]; then
        if [ -d "$BACKUP_ROOT/host/hermes-agent-legacy" ]; then
            mv "$BACKUP_ROOT/host/hermes-agent-legacy" "$LEGACY_CHECKOUT"
            log "  restored $LEGACY_CHECKOUT"
        else
            die "the old Hermes checkout was purged. Reinstall commit $(host_state legacy_hermes_commit) into $LEGACY_CHECKOUT first (install.sh --dir $LEGACY_CHECKOUT, then git checkout), then re-run rollback"
        fi
    fi
    if [ -e "$BACKUP_ROOT/host/local-bin-hermes" ] || [ -L "$BACKUP_ROOT/host/local-bin-hermes" ]; then
        rm -f "$LOCAL_HERMES"
        cp -P "$BACKUP_ROOT/host/local-bin-hermes" "$LOCAL_HERMES"
    fi
    for f in "$BACKUP_ROOT/host/units"/*.service; do
        [ -e "$f" ] || continue
        [ -e "$UNIT_DIR/${f##*/}" ] || install -m 644 "$f" "$UNIT_DIR/${f##*/}"
    done
    for f in "$BACKUP_ROOT/host/legacy-bridge"/*; do
        [ -e "$f" ] || continue
        [ -e "$BRIDGE_ROOT/${f##*/}" ] || cp -Rp "$f" "$BRIDGE_ROOT/${f##*/}"
    done
    sc daemon-reload
    env_set "$HOST_STATE" finalized 0
}

cmd_rollback_bridge() {
    local prev
    take_lock
    prev=$(host_state bridge_previous)
    if [ -z "$prev" ] || [ ! -d "$BRIDGE_ROOT/releases/$prev" ]; then die "no previous bridge bundle recorded"; fi
    load_host
    env_set "$HOST_STATE" bridge_previous "$(bridge_version)"
    ln_atomic "releases/$prev" "$BRIDGE_ROOT/current"
    env_set "$HOST_STATE" bridge_version "$prev"
    step "Bridge bundle back to $prev; restarting bridges"
    restart_bridges
    hostd_follow_bundle 0
}

cmd_rollback() {
    if [ "$OPT_BRIDGE_ONLY" = 1 ]; then
        cmd_rollback_bridge
        return
    fi
    local p u state touched_shared=0 remaining restored_any=0
    local profiles=() keep=()
    mapfile -t profiles < <(if [ "$OPT_ALL" = 1 ]; then recorded_profiles; fi; split_csv "$OPT_PROFILES")
    mapfile -t profiles < <(printf '%s\n' "${profiles[@]}" | awk 'NF && !seen[$0]++')
    [ "${#profiles[@]}" -gt 0 ] || die "rollback what? pass --profile p or --all"
    for p in "${profiles[@]}"; do
        [ -f "$(record_file "$p")" ] || die "$p was not installed by emperor-hermes"
    done
    take_lock
    ensure_user_bus || die "systemd user bus not reachable"
    load_host
    unfinalize

    step "Stopping 0.9 units: ${profiles[*]}"
    for p in "${profiles[@]}"; do
        stop_new_units_for "$p"
        if in_shared "$p"; then touched_shared=1; fi
    done
    if [ "$touched_shared" = 1 ]; then
        sc stop emperor-hermes-bridge-shared.service emperor-hermes-gateway-shared.service >/dev/null 2>&1 || true
    fi
    while IFS= read -r p; do
        [ -n "$p" ] && ! in_list "$p" "${profiles[@]}" && keep+=("$p")
    done < <(shared_list)
    remaining=$(join_csv "${keep[@]}")
    if [ -f "$HOST_ENV" ] && [ -n "$HERMES_LAUNCHER" ]; then write_host_env "$remaining"; fi

    step "Restoring profile files"
    for p in "${profiles[@]}"; do
        restore_profile_files "$p"
        rec_set "$p" status rolled-back
        # Retire this cycle's backups so a later install takes fresh ones.
        if [ -d "$BACKUP_ROOT/$p" ]; then
            mv "$BACKUP_ROOT/$p" "$BACKUP_ROOT/$p.rolled-back-$(date -u +%Y%m%dT%H%M%SZ)-$$"
        fi
    done
    if [ "$touched_shared" = 1 ]; then
        if [ -n "$remaining" ]; then
            sc start emperor-hermes-gateway-shared.service
            wait_ready "$HERMES_ROOT" shared emperor-hermes-gateway-shared.service
            sc start emperor-hermes-bridge-shared.service
            log "  shared gateway + bridge restarted for: $remaining"
        else
            sc disable emperor-hermes-bridge-shared.service emperor-hermes-gateway-shared.service >/dev/null 2>&1 || true
            restore_default_home
        fi
    fi

    restore_global_plugin
    step "Restoring 0.3 unit files"
    for p in "${profiles[@]}"; do
        u=$(rec_get "$p" legacy_unit)
        [ -n "$u" ] || continue
        restore_retired_unit "$u" "$p" && restored_any=1
    done
    if [ "$restored_any" = 1 ]; then sc daemon-reload; fi
    step "Starting 0.3 bridges"
    for p in "${profiles[@]}"; do
        if profile_stopped "$p"; then
            log "  $p: stopped (deactivated in Emperor); 0.3 unit not started"
            continue
        fi
        u=$(rec_get "$p" legacy_unit)
        if [ -n "$u" ] && [ -f "$UNIT_DIR/$u" ]; then
            state=$(rec_get "$p" legacy_state)
            state=${state:-enabled:active}
            if [ "${state%%:*}" = enabled ]; then sc enable "$u" >/dev/null 2>&1 || true; fi
            if [ "${state##*:}" = active ]; then sc restart "$u"; fi
            log "  $p: $u restored (${state/:/, })"
            env_unset "$(record_file "$p")" legacy_state
        else
            warn "$p: no 0.3 unit recorded; nothing to restart"
        fi
    done
    if [ -z "$(managed_profiles)" ]; then
        restore_foreign_gateways
        restore_watchdogs
        if [ -d "$BACKUP_ROOT/host/plugin-emperor-claw.pre-0.9" ]; then
            mv "$BACKUP_ROOT/host/plugin-emperor-claw.pre-0.9" "$BACKUP_ROOT/host/plugin-emperor-claw.rolled-back-$(date -u +%Y%m%dT%H%M%SZ)-$$"
        fi
    fi
    log "Rolled back: ${profiles[*]}"
}

idle() { # profiles... -> 0 when no turn is submitted/running
    local p
    for p in "$@"; do
        if ! "$(helper_python)" -c '
import json, sys
try:
    st = json.load(open(sys.argv[1]))
except Exception:
    sys.exit(0)
busy = [t for t in (st.get("turns") or {}).values() if t.get("status") in ("submitted", "running")]
sys.exit(1 if busy else 0)' "$(profile_home "$p")/emperor/bridge-state.json"; then
            return 1
        fi
    done
    return 0
}

wait_idle_bounded() { # label timeout_sec profiles... -> 0 when all profiles are idle (bounded)
    local label=$1 timeout=$2 deadline
    shift 2
    [ "$#" -gt 0 ] || return 0
    deadline=$(($(date +%s) + timeout))
    while ! idle "$@"; do
        if [ "$(date +%s)" -ge "$deadline" ]; then
            warn "$label: still busy after ${timeout}s; not restarting"
            return 1
        fi
        sleep "$IDLE_POLL_SEC"
    done
    return 0
}

switch_budget_start() { # start the overall stop/start (and rollback) budget
    SWITCH_DEADLINE=$(($(date +%s) + SWITCH_BUDGET_SEC))
}

switch_remaining_sec() { # seconds left in the stop/start budget (never negative)
    local left
    left=$((SWITCH_DEADLINE - $(date +%s)))
    [ "$left" -gt 0 ] || left=0
    printf '%s\n' "$left"
}

wait_idle_switch() { # label timeout_sec profiles... (bounded by the switch budget)
    local label=$1 timeout=$2 remaining
    shift 2
    remaining=$(switch_remaining_sec)
    [ "$timeout" -lt "$remaining" ] || timeout=$remaining
    if [ "$timeout" -le 0 ]; then
        warn "$label: switch time budget exhausted; not restarting"
        return 1
    fi
    wait_idle_bounded "$label" "$timeout" "$@"
}

cmd_restart_gateway() {
    local targets=() p
    ensure_user_bus || die "systemd user bus not reachable"
    load_host
    take_lock
    if [ "$OPT_SHARED" = 1 ]; then
        [ -n "$(shared_list)" ] || die "the shared gateway is stopped; start its profiles with: emperor-hermes start <profile>"
        targets=(shared)
    elif [ -n "$OPT_PROFILES" ]; then
        mapfile -t targets < <(split_csv "$OPT_PROFILES")
        for p in "${targets[@]}"; do
            if [ "$p" != shared ] && profile_stopped "$p"; then
                die "$p is stopped (deactivated in Emperor); start it with: emperor-hermes start $p"
            fi
        done
    else
        for p in $(served_profiles); do [ "$(rec_get "$p" topology)" = standalone ] && targets+=("$p"); done
        [ -n "$(shared_list)" ] && targets+=(shared)
    fi
    [ "${#targets[@]}" -gt 0 ] || die "no gateways to restart"
    for p in "${targets[@]}"; do
        if [ "$OPT_WHEN_IDLE" = 1 ]; then
            local watch=("$p")
            if [ "$p" = shared ]; then mapfile -t watch < <(shared_list); fi
            wait_idle_bounded "$p" "$OPT_TIMEOUT" ${watch[@]+"${watch[@]}"} || die "$p: still busy after ${OPT_TIMEOUT}s; not restarting"
        fi
        # Recheck immediately before the restart: a record or the shared list may have changed during the wait.
        if [ "$p" = shared ]; then
            [ -n "$(shared_list)" ] || die "the shared gateway is stopped; start its profiles with: emperor-hermes start <profile>"
        elif profile_stopped "$p"; then
            die "$p is stopped (deactivated in Emperor); start it with: emperor-hermes start $p"
        fi
        # "Restarted <unit>" tells the host daemon the restart happened even if the gateway is then slow to get ready.
        if [ "$p" = shared ]; then
            guard_foreign_gateways shared
            sc restart emperor-hermes-gateway-shared.service
            step "Restarted emperor-hermes-gateway-shared.service"
            wait_ready "$HERMES_ROOT" shared emperor-hermes-gateway-shared.service
        else
            guard_foreign_gateways standalone "$p"
            sc restart "emperor-hermes-gateway@$p.service"
            step "Restarted emperor-hermes-gateway@$p.service"
            wait_ready "$(profile_home "$p")" "$p" "emperor-hermes-gateway@$p.service"
        fi
    done
}

cmd_finalize() {
    local p u f commit
    take_lock
    ensure_user_bus || die "systemd user bus not reachable"
    load_host
    [ -n "$HERMES_LAUNCHER" ] || die "Hermes $HERMES_REF is not installed"
    [ "$(host_state finalized)" != 1 ] || { log "already finalized"; return 0; }
    for p in $(recorded_profiles); do
        [ "$(rec_get "$p" status)" = active ] || [ "$OPT_FORCE" = 1 ] || die "$p is not on 0.9 (status $(rec_get "$p" status)); use --force to finalize anyway"
    done
    while IFS= read -r f; do
        [ -n "$f" ] || continue
        p=$(legacy_unit_profile "$f")
        [ "$(rec_get "$p" status)" = active ] || [ "$OPT_FORCE" = 1 ] ||
            die "${f##*/} serves $p, which is not migrated yet; migrate it first or use --force"
    done < <(legacy_unit_files)
    step "Finalizing"
    mkdir -p "$BACKUP_ROOT/host/units" "$BACKUP_ROOT/host/legacy-bridge"
    while IFS= read -r f; do
        [ -n "$f" ] || continue
        u=${f##*/}
        sc disable --now "$u" >/dev/null 2>&1 || true
        cp -p "$f" "$BACKUP_ROOT/host/units/$u"
        rm -f "$f"
        log "  retired $u (copy in $BACKUP_ROOT/host/units)"
    done < <(legacy_unit_files)
    for f in emperor_hermes_bridge.py emperor_goals.py hermes_goal_adapter.py operating-guide.md; do
        if [ -e "$BRIDGE_ROOT/$f" ]; then mv -f "$BRIDGE_ROOT/$f" "$BACKUP_ROOT/host/legacy-bridge/$f"; fi
    done
    if [ -e "$LOCAL_HERMES" ] && [ ! -e "$BACKUP_ROOT/host/local-bin-hermes" ]; then cp -P "$LOCAL_HERMES" "$BACKUP_ROOT/host/local-bin-hermes"; fi
    mkdir -p "$(dirname "$LOCAL_HERMES")"
    ln_atomic "$HERMES_LAUNCHER" "$LOCAL_HERMES"
    log "  $LOCAL_HERMES -> $HERMES_LAUNCHER"
    if [ -d "$LEGACY_CHECKOUT" ] && [ "$(readlink -f "$LEGACY_CHECKOUT")" != "$(readlink -f "$HERMES_DIR")" ]; then
        commit=$(checkout_head "$LEGACY_CHECKOUT")
        env_set "$HOST_STATE" legacy_hermes_commit "${commit:-unknown}"
        if [ "$OPT_PURGE" = 1 ]; then
            rm -rf "$LEGACY_CHECKOUT"
            log "  removed $LEGACY_CHECKOUT (was ${commit:-unknown})"
        else
            rm -rf "$BACKUP_ROOT/host/hermes-agent-legacy"
            mv "$LEGACY_CHECKOUT" "$BACKUP_ROOT/host/hermes-agent-legacy"
            log "  archived $LEGACY_CHECKOUT (${commit:-unknown}) to $BACKUP_ROOT/host/hermes-agent-legacy"
        fi
    fi
    sc daemon-reload
    env_set "$HOST_STATE" finalized 1
    log "Finalized. Rollback still works: emperor-hermes rollback --all"
}

health_summary() { # profile -> one line from <home>/emperor/health.json (written by the bridge)
    "$(helper_python)" -c '
import json, sys
try:
    h = json.load(open(sys.argv[1]))
except Exception:
    print("no health.json yet")
    sys.exit(0)
keys = ("bridgeVersion", "registered", "duplicateRuntime", "sharedHostOk", "gatewayTopology", "lastError")
print(" ".join("%s=%s" % (k, h[k]) for k in keys if k in h) or "health.json present")
' "$(profile_home "$1")/emperor/health.json"
}

cmd_status() {
    local p topo skip bad=0 out u head pids profiles=()
    ensure_user_bus || die "systemd user bus not reachable"
    load_host
    if [ -n "$OPT_PROFILES" ]; then mapfile -t profiles < <(split_csv "$OPT_PROFILES"); else mapfile -t profiles < <(recorded_profiles); fi
    head=$(checkout_head "$HERMES_DIR")
    printf 'emperor-hermes %s on %s (%s)\n' "$EMPEROR_HERMES_VERSION" "$(uname -n)" "$(uname -m)"
    printf '  hermes:   %s %s\n' "$HERMES_DIR" "$([ "$head" = "$HERMES_SHA" ] && printf '(%s, pinned)' "$HERMES_REF" || printf '(NOT at %s: %s)' "$HERMES_REF" "${head:-missing}")"
    [ "$head" = "$HERMES_SHA" ] || bad=1
    local py
    py=$(python_target || true)
    printf '  python:   %s -> %s\n' "$STABLE_PYTHON" "${py:-MISSING}"
    if [ ! -x "$STABLE_PYTHON" ] || [ -z "$py" ] || [ ! -x "$py" ]; then
        printf '  python:   STALE: the wrapper does not resolve to an executable interpreter (run: emperor-hermes update)\n'
        bad=1
    fi
    printf '  bridge:   %s\n' "$(bridge_version)"
    printf '  finalized: %s\n' "$( [ "$(host_state finalized)" = 1 ] && printf yes || printf no)"
    if [ -f "$HOSTD_ENV" ]; then
        printf '  host daemon: %s (%s)\n' "$(sc is-active "$HOSTD_UNIT" 2>/dev/null || true)" "$(env_get "$HOSTD_ENV" EMPEROR_URL)"
    fi
    if report_watchdogs; then bad=1; fi
    if [ -n "$(shared_list)" ]; then
        out=$(identify "$HERMES_ROOT")
        printf '  shared gateway: %s, %s\n' "$(sc is-active emperor-hermes-gateway-shared.service 2>/dev/null || true)" "$out"
        printf '  shared bridge:  %s (%s)\n' "$(sc is-active emperor-hermes-bridge-shared.service 2>/dev/null || true)" "$(shared_csv)"
        unit_active emperor-hermes-gateway-shared.service && unit_active emperor-hermes-bridge-shared.service || bad=1
        case "$out" in "ready $HERMES_CODE_VERSION "*) ;; *) bad=1 ;; esac
    fi
    for p in "${profiles[@]}"; do
        topo=$(rec_get "$p" topology)
        printf '%s [%s, %s]\n' "$p" "${topo:-not installed}" "$(rec_get "$p" status)"
        [ "$(rec_get "$p" status)" = active ] || { bad=1; continue; }
        skip=$(skip_reason "$p")
        if [ -n "$skip" ]; then
            # Left stopped on purpose; the 0.3 duplicate checks below still apply.
            if profile_stopped "$p"; then
                if stop_state_verified "$p"; then
                    printf '  stopped (deactivated in Emperor)\n'
                else
                    printf '  stop unfinished (deactivated in Emperor)\n'
                    bad=1
                fi
            else
                printf '  skipped (%s)\n' "$skip"
            fi
        elif [ "$topo" = standalone ]; then
            out=$(identify "$(profile_home "$p")")
            printf '  gateway: %s, %s\n' "$(sc is-active "emperor-hermes-gateway@$p.service" 2>/dev/null || true)" "$out"
            printf '  bridge:  %s\n' "$(sc is-active "emperor-hermes-bridge@$p.service" 2>/dev/null || true)"
            unit_active "emperor-hermes-gateway@$p.service" && unit_active "emperor-hermes-bridge@$p.service" || bad=1
            case "$out" in "ready $HERMES_CODE_VERSION "*) ;; *) bad=1 ;; esac
        else
            in_shared "$p" || { printf '  NOT in the shared bridge profile list\n'; bad=1; }
        fi
        [ -n "$skip" ] || printf '  health:  %s\n' "$(health_summary "$p")"
        u=$(rec_get "$p" legacy_unit)
        if [ -n "$u" ] && [ -f "$UNIT_DIR/$u" ]; then
            printf '  0.3 unit %s: %s/%s\n' "$u" "$(sc is-active "$u" 2>/dev/null || true)" "$(sc is-enabled "$u" 2>/dev/null || true)"
            if unit_active "$u"; then printf '  DUPLICATE: the 0.3 unit is running too\n'; bad=1; fi
        elif [ -n "$u" ] && [ -e "$BACKUP_ROOT/retired-units/$u" ]; then
            printf '  0.3 unit %s: retired\n' "$u"
        fi
        pids=$(legacy_procs_for "$p" | tr '\n' ' ')
        if [ -n "${pids// /}" ]; then printf '  DUPLICATE: 0.3 bridge process(es) %s\n' "$pids"; bad=1; fi
    done
    if [ "$bad" = 1 ]; then printf 'STATUS: problems found\n'; return 1; fi
    printf 'STATUS: ok\n'
}

cmd_measure() {
    local u mib pid line json="" ts gw_shared=""
    ensure_user_bus || die "systemd user bus not reachable"
    mkdir -p "$DATA_DIR"
    ts=$(date -u +%Y-%m-%dT%H:%M:%SZ)
    printf 'Memory measurement %s on %s (%s), MemAvailable %d MiB\n' "$ts" "$(uname -n)" "$(uname -m)" "$(mem_available_mib)"
    printf '  %-48s %8s %8s\n' unit pid MiB
    while IFS= read -r line; do
        u=${line%% *}
        [ -n "$u" ] || continue
        mib=$(unit_mem_mib "$u")
        pid=$(sc show -p MainPID --value "$u" 2>/dev/null || printf 0)
        printf '  %-48s %8s %8s\n' "$u" "$pid" "$mib"
        json="$json{\"unit\":\"$u\",\"mib\":$mib},"
        [ "$u" = emperor-hermes-gateway-shared.service ] && gw_shared=$mib
    done < <(sc list-units --type=service --state=active --no-legend --plain 'emperor-hermes-*' 2>/dev/null | awk '{print $1}')
    printf '{"ts":"%s","host":"%s","arch":"%s","memAvailableMib":%d,"units":[%s]}\n' \
        "$ts" "$(uname -n)" "$(uname -m)" "$(mem_available_mib)" "${json%,}" >>"$DATA_DIR/measurements.jsonl"
    if [ -n "$gw_shared" ]; then
        if [ "$gw_shared" -le "$MIB_R1_GATE" ]; then
            printf 'R-1 item 1: shared gateway %d MiB <= %d MiB: PASS (valid only after ~20 warm turns per profile)\n' "$gw_shared" "$MIB_R1_GATE"
        else
            printf 'R-1 item 1: shared gateway %d MiB > %d MiB: FAIL\n' "$gw_shared" "$MIB_R1_GATE"
        fi
    fi
    printf 'Appended to %s\n' "$DATA_DIR/measurements.jsonl"
}

cmd_doctor() {
    if [ "$OPT_MEASURE" = 1 ]; then cmd_measure; return; fi
    local profiles=()
    if [ -n "$OPT_PROFILES" ]; then
        mapfile -t profiles < <(split_csv "$OPT_PROFILES")
    else
        mapfile -t profiles < <( { legacy_profiles; recorded_profiles; } | awk 'NF && !seen[$0]++')
    fi
    if [ "$OPT_PLAN" = 1 ]; then
        ensure_user_bus || warn "systemd user bus not reachable: 0.3 bridge memory is not counted"
        [ "${#profiles[@]}" -gt 0 ] || die "no profiles found; pass --profiles a,b"
        compute_plan "${profiles[@]}"
        local homes=() p found
        for p in "${profiles[@]}"; do homes+=("$(profile_home "$p")"); done
        found=$(foreign_gateways "$HERMES_ROOT" "${homes[@]}" | awk '!seen[$0]++')
        if [ -n "$found" ]; then
            printf 'NOTE: Hermes gateways not started by emperor-hermes serve these profiles (install needs --take-over-gateway):\n'
            printf '%s\n' "$found" | sed 's/^/  /'
        fi
        return 0
    fi
    local homes=() p
    for p in "${profiles[@]}"; do homes+=("$(profile_home "$p")"); done
    printf 'Preflight\n'
    preflight 0 2>&1
    load_host
    if [ "$(checkout_head "$HERMES_DIR")" = "$HERMES_SHA" ]; then
        printf 'Hermes checkout %s: pinned %s\n' "$HERMES_DIR" "$HERMES_REF"
    else
        printf 'Hermes checkout %s: not installed yet\n' "$HERMES_DIR"
    fi
    printf 'Legacy Hermes checkout %s: %s\n' "$LEGACY_CHECKOUT" "$(checkout_head "$LEGACY_CHECKOUT")"
    printf '0.3 bridge units: %s\n' "$(legacy_unit_files | sed 's#.*/##' | tr '\n' ' ')"
    printf 'Profiles: %s\n' "${profiles[*]:-none}"
    local foreign
    foreign=$(foreign_gateways "$HERMES_ROOT" "${homes[@]}" | awk '!seen[$0]++')
    if [ -n "$foreign" ]; then
        printf 'Hermes gateways not started by emperor-hermes (install refuses unless --take-over-gateway):\n'
        printf '%s\n' "$foreign" | sed 's/^/  /'
    fi
    report_watchdogs || true
    if [ -e "$STABLE_PYTHON" ]; then printf 'Bridge python: %s\n' "$(python_target)"; fi
}

# ── status --json ───────────────────────────────────────────────────────────────────────────

cmd_status_json() { # one JSON object on stdout; exit 1 when anything is wrong (same rules as status)
    local p topo st skip head bad=0 gw br ident u ustate dup shared_gw="" shared_br="" shared_ident="" profiles=()
    ensure_user_bus || die "systemd user bus not reachable"
    load_host
    if [ -n "$OPT_PROFILES" ]; then mapfile -t profiles < <(split_csv "$OPT_PROFILES"); else mapfile -t profiles < <(recorded_profiles); fi
    head=$(checkout_head "$HERMES_DIR")
    [ "$head" = "$HERMES_SHA" ] || bad=1
    { local py; py=$(python_target); [ -x "$STABLE_PYTHON" ] && [ -n "$py" ] && [ -x "$py" ]; } || bad=1
    if report_watchdogs >/dev/null; then bad=1; fi
    if [ -n "$(shared_list)" ]; then
        shared_gw=$(sc is-active emperor-hermes-gateway-shared.service 2>/dev/null || true)
        shared_br=$(sc is-active emperor-hermes-bridge-shared.service 2>/dev/null || true)
        shared_ident=$(identify "$HERMES_ROOT")
        [ "$shared_gw" = active ] && [ "$shared_br" = active ] || bad=1
        case "$shared_ident" in "ready $HERMES_CODE_VERSION "*) ;; *) bad=1 ;; esac
    fi
    local rows=()
    for p in "${profiles[@]}"; do
        valid_profile "$p" || continue
        topo=$(rec_get "$p" topology)
        st=$(rec_get "$p" status)
        gw="" br="" ident="" ustate="" dup=0 skip=""
        if [ "$st" = active ] && profile_stopped "$p"; then
            if stop_state_verified "$p"; then
                skip="stopped (deactivated in Emperor)"
            else
                skip="stop unfinished (deactivated in Emperor)"
                bad=1
            fi
        elif [ "$st" = active ]; then
            skip=$(skip_reason "$p")
        fi
        if [ "$st" != active ]; then
            bad=1
        elif [ -n "$skip" ]; then
            :
        elif [ "$topo" = standalone ]; then
            gw=$(sc is-active "emperor-hermes-gateway@$p.service" 2>/dev/null || true)
            br=$(sc is-active "emperor-hermes-bridge@$p.service" 2>/dev/null || true)
            ident=$(identify "$(profile_home "$p")")
            [ "$gw" = active ] && [ "$br" = active ] || bad=1
            case "$ident" in "ready $HERMES_CODE_VERSION "*) ;; *) bad=1 ;; esac
        else
            gw=$shared_gw br=$shared_br ident=$shared_ident
            in_shared "$p" || bad=1
        fi
        u=$(rec_get "$p" legacy_unit)
        if [ -n "$u" ] && [ -f "$UNIT_DIR/$u" ]; then
            ustate="$(sc is-active "$u" 2>/dev/null || true)"
            if unit_active "$u"; then dup=1; bad=1; fi
        elif [ -n "$u" ] && [ -e "$BACKUP_ROOT/retired-units/$u" ]; then
            ustate=retired
        fi
        if [ -n "$(legacy_procs_for "$p")" ]; then dup=1; bad=1; fi
        rows+=("$(printf 'P\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s' "$p" "${topo:-}" "${st:-}" "$gw" "$br" "$ident" "$u" "$ustate" "$dup" "$skip")")
    done
    {
        printf 'H\tversion\t%s\n' "$EMPEROR_HERMES_VERSION"
        printf 'H\thostname\t%s\n' "$(uname -n)"
        printf 'H\tarch\t%s\n' "$(uname -m)"
        printf 'H\thermesRef\t%s\n' "$HERMES_REF"
        printf 'H\thermesDir\t%s\n' "$HERMES_DIR"
        printf 'H\thermesPinned\t%s\n' "$([ "$head" = "$HERMES_SHA" ] && printf 1 || printf 0)"
        printf 'H\tpython\t%s\n' "$(python_target)"
        printf 'H\tbridgeVersion\t%s\n' "$(bridge_version)"
        printf 'H\tfinalized\t%s\n' "$([ "$(host_state finalized)" = 1 ] && printf 1 || printf 0)"
        printf 'H\thostConnected\t%s\n' "$([ -f "$HOSTD_ENV" ] && printf 1 || printf 0)"
        printf 'H\thostDaemon\t%s\n' "$(sc is-active "$HOSTD_UNIT" 2>/dev/null || true)"
        printf 'H\tsharedProfiles\t%s\n' "$(shared_csv)"
        printf 'H\tsharedGateway\t%s\n' "$shared_gw"
        printf 'H\tsharedBridge\t%s\n' "$shared_br"
        printf 'H\tsharedIdentify\t%s\n' "$shared_ident"
        printf 'H\tok\t%s\n' "$([ "$bad" = 0 ] && printf 1 || printf 0)"
        [ "${#rows[@]}" -eq 0 ] || printf '%s\n' "${rows[@]}"
    } | "$(helper_python)" -c '
import json, os, sys
home = sys.argv[1]
host, profiles = {}, []
for line in sys.stdin.read().splitlines():
    parts = line.split("\t")
    if parts[0] == "H" and len(parts) >= 3:
        host[parts[1]] = parts[2]
    elif parts[0] == "P" and len(parts) >= 10:
        name, topo, status, gw, br, ident, unit, ustate, dup = parts[1:10]
        skipped = parts[10] if len(parts) > 10 else ""
        try:
            h = json.load(open(os.path.join(home, name, "emperor", "health.json")))
        except Exception:
            h = {}
        keys = ("bridgeVersion", "registered", "duplicateRuntime", "sharedHostOk", "gatewayTopology", "lastError", "agentId", "updatedAt")
        profiles.append({"profile": name, "topology": topo or None, "status": status or None,
                         "gateway": gw or None, "bridge": br or None, "gatewayIdentify": ident or None,
                         "legacyUnit": unit or None, "legacyUnitState": ustate or None, "duplicate": dup == "1",
                         "skipped": skipped or None,
                         "health": {k: h[k] for k in keys if k in h} if isinstance(h, dict) else {}})
flag = lambda k: host.get(k) == "1"
print(json.dumps({
    "version": host.get("version"), "hostname": host.get("hostname"), "arch": host.get("arch"),
    "hermes": {"ref": host.get("hermesRef"), "dir": host.get("hermesDir"), "pinned": flag("hermesPinned")},
    "python": host.get("python") or None, "bridgeVersion": host.get("bridgeVersion"), "finalized": flag("finalized"),
    "hostDaemon": {"connected": flag("hostConnected"), "state": host.get("hostDaemon") or None},
    "shared": {"profiles": [p for p in host.get("sharedProfiles", "").split(",") if p],
               "gateway": host.get("sharedGateway") or None, "bridge": host.get("sharedBridge") or None,
               "gatewayIdentify": host.get("sharedIdentify") or None},
    "profiles": profiles, "ok": flag("ok"),
}, indent=2))
' "$PROFILES_ROOT"
    [ "$bad" = 0 ]
}

# ── stop / start (a profile deactivated in Emperor) ─────────────────────────────────────────

single_profile_arg() { # command -> the one profile from --profile or a positional argument
    local list=() p
    mapfile -t list < <(split_csv "$OPT_PROFILES")
    if [ "${#list[@]}" -ne 1 ]; then die "pass one profile: emperor-hermes $1 <profile>"; fi
    p=${list[0]}
    valid_profile "$p" || die "invalid profile name: $p"
    printf '%s\n' "$p"
}

profile_for_switch() { # command -> the profile's name once its record is an installed, active profile
    local verb=$1 p
    p=$(single_profile_arg "$verb")
    [ -f "$(record_file "$p")" ] || die "$p is not installed by emperor-hermes"
    [ "$(rec_get "$p" status)" = active ] || die "$p is not an active profile on this host (status: $(rec_get "$p" status))"
    case "$(rec_get "$p" topology)" in
        standalone | shared) ;;
        *) die "$p has no recorded topology; run emperor-hermes install --profile $p first" ;;
    esac
    printf '%s\n' "$p"
}

stop_state_verified() { # profile -> 0 when its stop is complete AND the real state matches
    local p=$1 topo home
    [ "$(rec_get "$p" stopped)" = 1 ] || return 1
    [ "$(rec_get "$p" stop_complete)" = 1 ] || return 1
    topo=$(rec_get "$p" topology)
    case "$topo" in
        standalone)
            ! unit_active "emperor-hermes-bridge@$p.service" && ! unit_active "emperor-hermes-gateway@$p.service" &&
            ! unit_truly_enabled "emperor-hermes-bridge@$p.service" && ! unit_truly_enabled "emperor-hermes-gateway@$p.service"
            ;;
        shared)
            home=$(profile_home "$p")
            ! in_raw_shared "$p" && ! gateway_serves_home "$HERMES_ROOT" "$home"
            ;;
        *) return 1 ;;
    esac
}

stop_shared_profile() { # profile [restart_gateway=1] [restart_bridge=1] -> verified
    local p=$1 restart_gateway=${2:-1} restart_bridge=${3:-1}
    local home remaining others=()
    home=$(profile_home "$p") || return 1
    # The multiplexer serves every profile whose config does not say standalone: say so for this
    # one before the gateway is restarted, so a rescan or a boot can never bring it back.
    config_set "$p" gateway.standalone true || return 1
    remaining=$(shared_without "$p") || return 1
    write_host_env "$remaining" || return 1
    if [ -n "$remaining" ]; then
        mapfile -t others < <(split_csv "$remaining")
        if [ "$restart_gateway" = 1 ] && unit_active emperor-hermes-gateway-shared.service; then
            wait_idle_switch "shared gateway" "$SWITCH_IDLE_TIMEOUT_SEC" "${others[@]}" || {
                warn "shared gateway: other profiles busy or switch time budget exhausted; not restarting"
                return 1
            }
            sc restart emperor-hermes-gateway-shared.service || return 1
            wait_ready "$HERMES_ROOT" shared emperor-hermes-gateway-shared.service "$SWITCH_DEADLINE" || return 1
            if gateway_serves_home "$HERMES_ROOT" "$home"; then
                warn "$p: still served by the shared gateway after restart; stop failed"
                return 1
            fi
        fi
        if gateway_serves_home "$HERMES_ROOT" "$home"; then
            warn "$p: still served by the shared gateway after stop; stop failed"
            return 1
        fi
        if [ "$restart_bridge" = 1 ] && unit_active emperor-hermes-bridge-shared.service; then
            sc restart emperor-hermes-bridge-shared.service || return 1
        fi
        log "  shared gateway + bridge updated for: $remaining"
    else
        stop_unit_strict emperor-hermes-bridge-shared.service || return 1
        stop_unit_strict emperor-hermes-gateway-shared.service || return 1
        if gateway_serves_home "$HERMES_ROOT" "$home"; then
            warn "$p: still served by the shared gateway after stop; stop failed"
            return 1
        fi
        log "  no shared profiles left: the shared gateway and bridge are stopped"
    fi
    return 0
}

start_standalone_profile() { # profile -> 0 only when the gateway is ready and the bridge is up
    local p=$1 g="emperor-hermes-gateway@$1.service" b="emperor-hermes-bridge@$1.service"
    sc enable "$g" >/dev/null 2>&1 || return 1
    sc start "$g" || return 1
    ( wait_ready "$(profile_home "$p")" "$p" "$g" ) || return 1
    sc enable "$b" >/dev/null 2>&1 || return 1
    sc start "$b" || return 1
    return 0
}

start_shared_profile() { # profile -> 0 only when the shared gateway serves it and the shared bridge is up
    local p=$1 home others=() added=0 n
    home=$(profile_home "$p")
    if ! profile_stopped "$p" && in_shared "$p" && unit_active emperor-hermes-gateway-shared.service &&
        unit_active emperor-hermes-bridge-shared.service && gateway_serves_home "$HERMES_ROOT" "$home"; then
        return 0 # already running: idempotent success, no restart of the other agents
    fi
    ( config_set "$p" gateway.standalone false ) || return 1
    if ! in_shared "$p"; then
        ( write_host_env "$(shared_with "$p")" ) || return 1
        added=1
    fi
    while IFS= read -r n; do
        [ -n "$n" ] && [ "$n" != "$p" ] && others+=("$n")
    done < <(shared_list)
    if unit_active emperor-hermes-gateway-shared.service; then
        wait_idle_switch "shared gateway" "$SWITCH_IDLE_TIMEOUT_SEC" ${others[@]+"${others[@]}"} || return 1
        sc restart emperor-hermes-gateway-shared.service || return 1
        START_GATEWAY_TOUCHED=1
        ( wait_ready "$HERMES_ROOT" shared emperor-hermes-gateway-shared.service "$SWITCH_DEADLINE" ) || return 1
    else
        sc enable emperor-hermes-gateway-shared.service >/dev/null 2>&1 || return 1
        sc start emperor-hermes-gateway-shared.service || return 1
        START_GATEWAY_TOUCHED=1
        ( wait_ready "$HERMES_ROOT" shared emperor-hermes-gateway-shared.service "$SWITCH_DEADLINE" ) || return 1
    fi
    if ! gateway_serves_home "$HERMES_ROOT" "$home"; then
        warn "$p: not in the shared gateway served_profiles after start"
        return 1
    fi
    if unit_active emperor-hermes-bridge-shared.service; then
        if [ "$added" = 1 ]; then
            sc restart emperor-hermes-bridge-shared.service || return 1
            START_BRIDGE_TOUCHED=1
        fi
    else
        sc enable emperor-hermes-bridge-shared.service >/dev/null 2>&1 || return 1
        sc start emperor-hermes-bridge-shared.service || return 1
        START_BRIDGE_TOUCHED=1
    fi
    return 0
}

cmd_stop() {
    local p topo
    p=$(profile_for_switch stop)
    take_lock
    ensure_user_bus || die "systemd user bus not reachable"
    load_host
    [ -n "$HERMES_LAUNCHER" ] || die "Hermes $HERMES_REF is not installed"
    topo=$(rec_get "$p" topology)
    step "Stopping $p"
    # A completed stop is cheap to verify and must not restart shared units for everyone else.
    if profile_stopped "$p" && stop_state_verified "$p"; then
        log "  $p: already stopped (deactivated in Emperor)"
        return 0
    fi
    switch_budget_start
    # Written before anything is stopped: a crash mid-way leaves the profile marked stopped (with no
    # stop_complete marker), so a redelivered or reconciled stop finishes the job. Nothing is deleted.
    env_unset "$(record_file "$p")" stop_complete
    rec_set "$p" stopped 1
    if [ "$topo" = standalone ]; then
        stop_standalone_profile "$p" || die "$p: could not stop bridge and gateway" # bridge first, then the gateway; verified inactive and disabled
        log "  $p: bridge and gateway stopped and disabled"
    else
        stop_shared_profile "$p" 1 1 || die "$p: could not finish the shared stop"
    fi
    rec_set "$p" stop_complete 1
    log "  $p: stopped (deactivated in Emperor); start it again with: emperor-hermes start $p"
}

cmd_start() {
    local p topo
    p=$(profile_for_switch start)
    take_lock
    ensure_user_bus || die "systemd user bus not reachable"
    load_host
    [ -n "$HERMES_LAUNCHER" ] || die "Hermes $HERMES_REF is not installed"
    topo=$(rec_get "$p" topology)
    step "Starting $p"
    env_unset "$(record_file "$p")" stop_complete
    START_GATEWAY_TOUCHED=0
    START_BRIDGE_TOUCHED=0
    switch_budget_start
    if [ "$topo" = standalone ]; then
        if ! start_standalone_profile "$p"; then
            rec_set "$p" stopped 1
            env_unset "$(record_file "$p")" stop_complete
            if stop_standalone_profile "$p"; then rec_set "$p" stop_complete 1; fi
            die "$p: start failed; left stopped"
        fi
        log "  $p: gateway and bridge started"
    else
        if ! start_shared_profile "$p"; then
            rec_set "$p" stopped 1
            env_unset "$(record_file "$p")" stop_complete
            if stop_shared_profile "$p" "$START_GATEWAY_TOUCHED" "$START_BRIDGE_TOUCHED"; then
                rec_set "$p" stop_complete 1
            fi
            die "$p: start failed; left stopped"
        fi
        log "  $p: back in the shared bridge"
    fi
    # Cleared only after the units are up: a failure above leaves the profile marked stopped.
    env_unset "$(record_file "$p")" stopped
    env_unset "$(record_file "$p")" stop_complete
    log "  $p: started"
}

# ── remove ──────────────────────────────────────────────────────────────────────────────────

cmd_remove() { # --profile p[,q] [--purge]
    local p remaining ts dest touched_shared=0 profiles=() keep=()
    mapfile -t profiles < <(split_csv "$OPT_PROFILES")
    [ "${#profiles[@]}" -gt 0 ] || die "remove what? pass --profile p"
    for p in "${profiles[@]}"; do
        valid_profile "$p" || die "invalid profile name: $p"
        if [ ! -f "$(record_file "$p")" ] || [ "$(rec_get "$p" status)" = removed ]; then die "$p is not installed by emperor-hermes"; fi
    done
    confirm "Remove ${profiles[*]} from this host ($([ "$OPT_PURGE" = 1 ] && printf 'DELETING' || printf 'archiving') the Hermes profile)?" ||
        die "not confirmed (re-run with --yes)"
    take_lock
    ensure_user_bus || die "systemd user bus not reachable"
    load_host
    step "Stopping units: ${profiles[*]}"
    for p in "${profiles[@]}"; do
        stop_new_units_for "$p"
        if in_shared "$p"; then touched_shared=1; fi
    done
    while IFS= read -r p; do
        [ -n "$p" ] && ! in_list "$p" "${profiles[@]}" && keep+=("$p")
    done < <(shared_list)
    remaining=$(join_csv "${keep[@]}")
    if [ -f "$HOST_ENV" ] && [ -n "$HERMES_LAUNCHER" ]; then write_host_env "$remaining"; fi
    if [ "$touched_shared" = 1 ]; then
        if [ -n "$remaining" ]; then
            sc restart emperor-hermes-bridge-shared.service
            log "  shared bridge restarted for: $remaining"
        else
            sc disable --now emperor-hermes-bridge-shared.service emperor-hermes-gateway-shared.service >/dev/null 2>&1 || true
            log "  no shared profiles left: the shared gateway and bridge are stopped"
        fi
    fi
    ts=$(date -u +%Y%m%dT%H%M%SZ)
    step "Removing profiles: ${profiles[*]}"
    for p in "${profiles[@]}"; do
        if [ -d "$(profile_home "$p")" ]; then
            if [ "$OPT_PURGE" = 1 ]; then
                rm -rf "$(profile_home "$p")"
                log "  $p: Hermes profile deleted"
            else
                dest="$BACKUP_ROOT/removed/$p-$ts"
                mkdir -p "$BACKUP_ROOT/removed"
                mv "$(profile_home "$p")" "$dest"
                log "  $p: Hermes profile archived to $dest"
            fi
        fi
        if [ "$OPT_PURGE" = 1 ]; then
            rm -f "$(record_file "$p")"
            rm -rf "${BACKUP_ROOT:?}/$p"
        else
            rec_set "$p" status removed
            rec_set "$p" removed_at "$ts"
            env_unset "$(record_file "$p")" stopped
        fi
    done
    log "Removed: ${profiles[*]}"
}

# ── host daemon (runtime hosts) ─────────────────────────────────────────────────────────────

valid_url() { # http(s)://host[:port], port 1-65535
    [[ "$1" =~ ^https?://([A-Za-z0-9.-]+|\[::1\])(:([0-9]{1,5}))?$ ]] || return 1
    [ -z "${BASH_REMATCH[3]}" ] || { [ "${BASH_REMATCH[3]}" -ge 1 ] && [ "${BASH_REMATCH[3]}" -le 65535 ]; }
}

private_http_url() { # url -> 0 for http://localhost or a LITERAL private IP (10/8, 172.16/12, 192.168/16, 127/8, ::1)
    local hostport host a b
    hostport=${1#http://}
    hostport=${hostport%%/*}
    if [ "$hostport" = "[::1]" ] || [[ "$hostport" == "[::1]:"* ]]; then return 0; fi
    host=${hostport%%:*}
    [ "$host" = localhost ] && return 0
    [[ "$host" =~ ^([0-9]{1,3})\.([0-9]{1,3})\.[0-9]{1,3}\.[0-9]{1,3}$ ]] || return 1
    a=${BASH_REMATCH[1]}
    b=${BASH_REMATCH[2]}
    [ "$a" = 10 ] || [ "$a" = 127 ] || { [ "$a" = 192 ] && [ "$b" = 168 ]; } || { [ "$a" = 172 ] && [ "$b" -ge 16 ] && [ "$b" -le 31 ]; }
}

# The host daemon ships in the bridge bundle (0.21+). When the current bundle has no daemon (a
# rollback to an older bridge), stop it and remember that; when a bundle with the daemon is back,
# start it again. With restart=1 (update), a running daemon is restarted to run the new code.
hostd_follow_bundle() { # restart(0|1)
    if [ ! -f "$BRIDGE_ROOT/current/bridge/emperor_hostd/__main__.py" ]; then
        if unit_enabled "$HOSTD_UNIT" || unit_active "$HOSTD_UNIT"; then
            sc disable --now "$HOSTD_UNIT" >/dev/null 2>&1 || true
            env_set "$HOST_STATE" hostd_paused_by_bundle 1
            warn "bridge $(bridge_version) has no host daemon: $HOSTD_UNIT stopped until a newer bundle is installed"
        fi
        return 0
    fi
    if [ "$(host_state hostd_paused_by_bundle)" = 1 ]; then
        env_unset "$HOST_STATE" hostd_paused_by_bundle
        if [ -f "$HOSTD_ENV" ]; then
            sc enable --now "$HOSTD_UNIT" >/dev/null 2>&1 || warn "could not start $HOSTD_UNIT"
            log "  $HOSTD_UNIT started again"
        fi
    elif [ "$1" = 1 ] && unit_enabled "$HOSTD_UNIT"; then
        sc restart "$HOSTD_UNIT" || warn "could not restart $HOSTD_UNIT"
        log "  $HOSTD_UNIT restarted on bridge $(bridge_version)"
    fi
}

default_emperor_url() { # hostd.env's URL, else the one URL every managed profile uses
    local p urls
    if [ -f "$HOSTD_ENV" ]; then env_get "$HOSTD_ENV" EMPEROR_URL; return 0; fi
    urls=$(for p in $(managed_profiles); do env_get "$(profile_home "$p")/.env" EMPEROR_CLAW_API_URL; done |
        sed -E 's#/+$##' | sort -u | grep . || true)
    if [ -n "$urls" ] && [ "$(printf '%s\n' "$urls" | grep -c .)" = 1 ]; then printf '%s\n' "$urls"; fi
    return 0
}

hostd_fingerprint() { # the same id the bridges send (emperor_bridge.config.host_fingerprint)
    "$STABLE_PYTHON" -c 'import sys
sys.path.insert(0, sys.argv[1])
from emperor_bridge.config import host_fingerprint
print(host_fingerprint() or "")' "$BRIDGE_ROOT/current/bridge"
}

cmd_host() {
    case "${OPT_ARGS[0]:-}" in
        connect) cmd_host_connect ;;
        status) cmd_host_status ;;
        disconnect) cmd_host_disconnect ;;
        *) die "usage: emperor-hermes host connect [--url URL] CODE | host status | host disconnect" ;;
    esac
}

cmd_host_connect() {
    local code=${OPT_ARGS[1]:-} url fingerprint body response status host_id="" host_token="" host_name="" tmp i line profiles=()
    [ "${#OPT_ARGS[@]}" -le 2 ] || die "host connect takes one CODE"
    [[ "$code" =~ ^[0-9A-Za-z]{4}-?[0-9A-Za-z]{4}$ ]] ||
        die "pass the pairing code from Emperor (Settings -> Runtime hosts -> Connect a host), e.g. ABCD-EFGH"
    url=${OPT_URL:-$(default_emperor_url)}
    url=${url%/}
    [ -n "$url" ] || die "pass --url with the address you open Emperor at (e.g. --url https://emperor.example.com)"
    valid_url "$url" || die "--url must be http(s)://host[:port] (got $url)"
    case "$url" in
        https://*) ;;
        *)
            if ! private_http_url "$url"; then
                [ "$OPT_INSECURE" = 1 ] || die "$url is plain http to a public address: the host key would travel unencrypted. Use https, or pass --insecure if you accept that"
                warn "$url is not https: the host key travels in clear text (--insecure)"
            fi
            ;;
    esac
    take_lock
    mkdir -p "$DATA_DIR" "$CONFIG_DIR"
    step "Preflight"
    preflight 1
    load_host
    mapfile -t profiles < <(managed_profiles)
    step "Hermes $HERMES_REF"
    ensure_hermes "${profiles[@]}"
    resolve_python
    step "Bridge bundle"
    install_bundle
    install_units
    if [ ! -f "$HOST_ENV" ]; then write_host_env "$(shared_csv)"; fi
    fingerprint=$(hostd_fingerprint || true)
    [[ "$fingerprint" =~ ^[0-9a-f]{64}$ ]] || die "cannot read /etc/machine-id (it identifies this host to Emperor)"
    step "Pairing with $url"
    # The code goes through stdin, never argv.
    body=$(printf '%s\n%s\n' "$code" "$fingerprint" | "$STABLE_PYTHON" -c 'import json, platform, re, socket, sys
code, fingerprint = sys.stdin.read().split()[:2]
osname = platform.system()
try:
    m = re.search(r"^PRETTY_NAME=\"?([^\"\n]+)", open("/etc/os-release").read(), re.M)
    osname = m.group(1) if m else osname
except OSError:
    pass
print(json.dumps({"code": code, "hostFingerprint": fingerprint, "hostname": socket.gethostname()[:255],
                  "os": osname[:80], "arch": platform.machine()[:40]}))')
    response=$(printf '%s' "$body" | curl -sS --max-time 30 -H 'Content-Type: application/json' --data-binary @- \
        -w '\n%{http_code}' "$url/api/runtime-hosts/pair") || die "cannot reach $url"
    status=${response##*$'\n'}
    response=${response%$'\n'*}
    case "$status" in
        201) ;;
        400) die "Emperor refused the code: it is wrong, expired (codes last 10 minutes) or already used. Create a new one in Settings -> Runtime hosts." ;;
        429) die "too many attempts from this address; wait a few minutes and try a new code" ;;
        *) die "pairing failed (HTTP $status from $url/api/runtime-hosts/pair)" ;;
    esac
    i=0
    while IFS= read -r line; do
        case "$i" in 0) host_id=$line ;; 1) host_token=$line ;; 2) host_name=$line ;; esac
        i=$((i + 1))
    done < <(printf '%s' "$response" | "$STABLE_PYTHON" -c 'import json, re, sys
d = json.load(sys.stdin)
hid, tok = str(d.get("hostId", "")), str(d.get("hostToken", ""))
if not re.fullmatch(r"[0-9a-f-]{36}", hid) or not re.fullmatch(r"ech_[0-9a-f]{64}", tok):
    sys.exit(1)
print(hid); print(tok); print(re.sub(r"[^\w.-]", "", str(d.get("name", "")))[:63] or "host")' || true)
    if [ -z "$host_id" ] || [ -z "$host_token" ]; then die "unexpected answer from $url"; fi
    tmp=$(mktemp "$HOSTD_ENV.XXXXXX")
    {
        printf '# Written by emperor-hermes %s on %s (host connect). Holds this host'"'"'s token: keep it private.\n' \
            "$EMPEROR_HERMES_VERSION" "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
        printf 'EMPEROR_URL="%s"\n' "$url"
        printf 'HOST_ID="%s"\n' "$host_id"
        printf 'HOST_TOKEN="%s"\n' "$host_token"
        if [ "$OPT_INSECURE" = 1 ]; then printf 'INSECURE="1"\n'; fi
    } >"$tmp"
    chmod 600 "$tmp"
    mv -f "$tmp" "$HOSTD_ENV"
    host_token=""
    env_unset "$HOST_STATE" hostd_paused_by_bundle
    step "Starting $HOSTD_UNIT"
    sc enable "$HOSTD_UNIT" >/dev/null 2>&1
    sc restart "$HOSTD_UNIT"
    for i in $(seq 1 20); do
        unit_active "$HOSTD_UNIT" && break
        sleep 0.5
    done
    unit_active "$HOSTD_UNIT" || die "$HOSTD_UNIT did not start. See: journalctl --user -u $HOSTD_UNIT and $HOSTD_LOG"
    log "Connected as \"$host_name\" ($host_id). It shows up in Emperor under Settings -> Runtime hosts."
}

cmd_host_status() {
    if [ ! -f "$HOSTD_ENV" ]; then
        printf 'not connected (run: emperor-hermes host connect --url URL CODE)\n'
        return 1
    fi
    ensure_user_bus || die "systemd user bus not reachable"
    printf 'emperor:  %s\n' "$(env_get "$HOSTD_ENV" EMPEROR_URL)"
    printf 'host id:  %s\n' "$(env_get "$HOSTD_ENV" HOST_ID)"
    printf 'daemon:   %s, %s\n' "$(sc is-active "$HOSTD_UNIT" 2>/dev/null || true)" "$(sc is-enabled "$HOSTD_UNIT" 2>/dev/null || true)"
    if [ -f "$HOSTD_LOG" ]; then
        printf 'log:      %s (last lines)\n' "$HOSTD_LOG"
        tail -n 5 "$HOSTD_LOG" | sed 's/^/  /'
    fi
    unit_active "$HOSTD_UNIT"
}

cmd_host_disconnect() {
    take_lock
    ensure_user_bus || die "systemd user bus not reachable"
    sc disable --now "$HOSTD_UNIT" >/dev/null 2>&1 || true
    if [ -f "$HOSTD_ENV" ]; then
        rm -f "$HOSTD_ENV"
        log "  deleted $HOSTD_ENV (the host token)"
    fi
    log "Host daemon stopped. Revoke this host in Emperor too (Settings -> Runtime hosts) so its token can never be used again."
}

parse_args() {
    while [ "$#" -gt 0 ]; do
        case "$1" in
            --profile | --profiles) [ "$#" -ge 2 ] || die "$1 needs a value"; OPT_PROFILES="${OPT_PROFILES:+$OPT_PROFILES,}$2"; shift ;;
            --profile=* | --profiles=*) OPT_PROFILES="${OPT_PROFILES:+$OPT_PROFILES,}${1#*=}" ;;
            --all) OPT_ALL=1 ;;
            --gateway) [ "$#" -ge 2 ] || die "--gateway needs a value"; OPT_GATEWAY=$2; shift ;;
            --gateway=*) OPT_GATEWAY=${1#*=} ;;
            --hermes-dir) [ "$#" -ge 2 ] || die "--hermes-dir needs a value"; OPT_HERMES_DIR=$2; shift ;;
            --hermes-dir=*) OPT_HERMES_DIR=${1#*=} ;;
            --bundle) [ "$#" -ge 2 ] || die "--bundle needs a value"; OPT_BUNDLE=$2; shift ;;
            --bundle=*) OPT_BUNDLE=${1#*=} ;;
            --version) [ "$#" -ge 2 ] || die "--version needs a value"; OPT_VERSION=$2; shift ;;
            --max-parallel) [ "$#" -ge 2 ] || die "--max-parallel needs a value"; OPT_MAX_PARALLEL=$2; shift ;;
            --delta-mib) [ "$#" -ge 2 ] || die "--delta-mib needs a value"; OPT_DELTA_MIB=$2; shift ;;
            --timeout) [ "$#" -ge 2 ] || die "--timeout needs a value"; OPT_TIMEOUT=$2; shift ;;
            --skip-browser) OPT_SKIP_BROWSER=1 ;;
            --yes | -y) OPT_YES=1 ;;
            --force) OPT_FORCE=1 ;;
            --take-over-gateway) OPT_TAKE_OVER=1 ;;
            --plan) OPT_PLAN=1 ;;
            --measure) OPT_MEASURE=1 ;;
            --when-idle) OPT_WHEN_IDLE=1 ;;
            --shared) OPT_SHARED=1 ;;
            --purge) OPT_PURGE=1 ;;
            --bridge-only) OPT_BRIDGE_ONLY=1 ;;
            --restart-gateways) OPT_RESTART_GATEWAYS=1 ;;
            --disable-watchdogs) OPT_DISABLE_WATCHDOGS=1 ;;
            --non-interactive) OPT_NON_INTERACTIVE=1 ;;
            --insecure) OPT_INSECURE=1 ;;
            --json) OPT_JSON=1 ;;
            --url) [ "$#" -ge 2 ] || die "--url needs a value"; OPT_URL=$2; shift ;;
            --url=*) OPT_URL=${1#*=} ;;
            -h | --help) usage; exit 0 ;;
            -*) die "unknown option: $1 (see emperor-hermes help)" ;;
            *) OPT_ARGS+=("$1") ;;
        esac
        shift
    done
    if [ -n "$OPT_HERMES_DIR" ]; then
        case "$OPT_HERMES_DIR" in "~"/*) OPT_HERMES_DIR="$HOME/${OPT_HERMES_DIR#\~/}" ;; /*) ;; *) OPT_HERMES_DIR="$PWD/$OPT_HERMES_DIR" ;; esac
    fi
    if [ -n "$OPT_BUNDLE" ]; then
        case "$OPT_BUNDLE" in http://* | https://* | /*) ;; *) OPT_BUNDLE="$PWD/$OPT_BUNDLE" ;; esac
    fi
    [[ "$OPT_DELTA_MIB" =~ ^[0-9]+$ ]] || die "--delta-mib must be a number"
    [[ "$OPT_TIMEOUT" =~ ^[0-9]+$ ]] || die "--timeout must be a number"
    [ -z "$OPT_MAX_PARALLEL" ] || [[ "$OPT_MAX_PARALLEL" =~ ^[1-9][0-9]*$ ]] || die "--max-parallel must be a positive number"
    case "$CMD" in
        stop | start)
            [ "${#OPT_ARGS[@]}" -le 1 ] || die "usage: emperor-hermes $CMD <profile>"
            if [ "${#OPT_ARGS[@]}" -eq 1 ]; then
                [ -z "$OPT_PROFILES" ] || die "pass the profile once: emperor-hermes $CMD <profile>"
                OPT_PROFILES=${OPT_ARGS[0]}
                OPT_ARGS=()
            fi
            ;;
    esac
    if [ "${#OPT_ARGS[@]}" -gt 0 ] && [ "$CMD" != host ]; then die "unexpected argument: ${OPT_ARGS[0]} (see emperor-hermes help)"; fi
    return 0
}

CMD=""
main() {
    CMD=${1:-help}
    local cmd=$CMD
    [ "$#" -gt 0 ] && shift
    parse_args "$@"
    mkdir -p "$DATA_DIR"
    case "$cmd" in
        install) cmd_install ;;
        migrate) cmd_migrate ;;
        update) cmd_update ;;
        rollback) cmd_rollback ;;
        status)
            if [ "$OPT_JSON" = 1 ]; then cmd_status_json || exit 1; else cmd_status || exit 1; fi
            ;;
        remove) cmd_remove ;;
        stop) cmd_stop ;;
        start) cmd_start ;;
        host) cmd_host || exit 1 ;;
        doctor) cmd_doctor ;;
        finalize) cmd_finalize ;;
        restart-gateway) cmd_restart_gateway ;;
        version | --version) printf 'emperor-hermes %s (Hermes %s %s)\n' "$EMPEROR_HERMES_VERSION" "$HERMES_REF" "$HERMES_SHA" ;;
        help | -h | --help) usage ;;
        *) usage >&2; die "unknown command: $cmd" ;;
    esac
}

# Sourced by tests (functions only); executed directly it runs the command line.
if [ "${BASH_SOURCE[0]}" = "$0" ]; then main "$@"; fi
