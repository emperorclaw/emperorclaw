#!/usr/bin/env bash
# shellcheck disable=SC2016
# Lifecycle tests for integrations/hermes/install/emperor-hermes.sh stop|start.
#
# Runs against a fake service manager (a stateful `systemctl` stub) and a fake Hermes gateway
# control socket, so no systemd, Docker or network is needed on a Linux host. Covers: standalone
# and shared stop/start, the last shared profile, other profiles untouched, update and restart-all
# skipping a stopped profile while update still refreshes its files, status text, explicit restart
# refusal, and removing a stopped profile.
#
# Usage: bash tests/hermes-lifecycle.test.sh
set -Eeuo pipefail

[ "$(uname -s)" = Linux ] || { echo "this test needs Linux (AF_UNIX sockets)"; exit 2; }

REPO=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
EH_SRC="$REPO/integrations/hermes/install/emperor-hermes.sh"
PIN_SHA=4d04303818b61bf3aa09278af48356315515965b

T=$(mktemp -d "${TMPDIR:-/tmp}/ehlc.XXXXXX")
GW_PID=""
cleanup() {
    [ -z "$GW_PID" ] || kill "$GW_PID" 2>/dev/null || true
    rm -rf "$T"
}
trap cleanup EXIT
export HOME="$T/home"
BIN="$T/bin"
mkdir -p "$HOME" "$BIN"

PASS=0
FAIL=0
ok() { PASS=$((PASS + 1)); printf '  ok   %s\n' "$*"; }
bad() { FAIL=$((FAIL + 1)); printf '  FAIL %s\n' "$*"; }
check() { local d=$1; shift; if "$@"; then ok "$d"; else bad "$d"; fi; }
check_not() { local d=$1; shift; if "$@" >/dev/null 2>&1; then bad "$d"; else ok "$d"; fi; }
eq() { if [ "$2" = "$3" ]; then ok "$1"; else bad "$1 (got '$2', want '$3')"; fi; }
section() { printf '\n== %s\n' "$*"; }
contains_file() { grep -Fq -- "$2" "$1"; }
env_value() { [ -f "$1" ] && sed -n "s/^$2=\"\\(.*\\)\"$/\\1/p" "$1" | tail -n 1; }
record() { env_value "$HOME/.local/share/emperor-hermes/profiles/$1.env" "$2"; }
shared_list_now() { env_value "$HOME/.config/emperor-hermes/host.env" EMPEROR_HERMES_PROFILES; }
sorted_csv() { tr ',' '\n' <<<"$1" | sed '/^$/d' | sort | tr '\n' ' ' | sed 's/ $//'; }
calls() { cat "$HOME/.fake-calls.log" 2>/dev/null || true; }
calls_have() { grep -Fq -- "$1" "$HOME/.fake-calls.log"; }
restart_count() { # unit -> number of restart calls in the fake systemctl log
    local n
    n=$(grep -Fc -- "--user restart $1" "$HOME/.fake-calls.log" 2>/dev/null || true)
    printf '%s\n' "${n:-0}"
}
start_count() { # unit -> number of start calls in the fake systemctl log
    local n
    n=$(grep -Fc -- "--user start $1" "$HOME/.fake-calls.log" 2>/dev/null || true)
    printf '%s\n' "${n:-0}"
}
call_order() { # first second -> first appears before second in the fake systemctl log
    awk -v a="$1" -v b="$2" 'index($0, a) { if (!xa) xa = NR } index($0, b) { if (!xb) xb = NR } END { exit !(xa && xb && xa < xb) }' "$HOME/.fake-calls.log"
}
unit_active() { systemctl --user is-active --quiet "$1"; }
unit_enabled() { systemctl --user is-enabled --quiet "$1"; }
unit_state() { # unit active enabled
    mkdir -p "$HOME/.fake-units"
    printf '%s\n' "$2" >"$HOME/.fake-units/$1.active"
    printf '%s\n' "$3" >"$HOME/.fake-units/$1.enabled"
}
config_value() { # config.yaml key -> last value
    sed -n "s/^$2: //p" "$1" | tail -n 1
}
served_homes() { # control_home -> comma-separated served_profiles homes
    python3 - "$1" <<'PY'
import json, os, socket, sys
home = sys.argv[1]
path = os.path.join(home, "gateway.sock")
try:
    s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    s.settimeout(3)
    s.connect(path)
    s.sendall(b'{"protocol":1,"verb":"identify","id":1}\n')
    data = b""
    while not data.endswith(b"\n"):
        chunk = s.recv(65536)
        if not chunk:
            break
        data += chunk
    r = json.loads(data).get("result") or {}
except Exception:
    print("")
    sys.exit(0)
print(",".join(sorted(p.get("home", "") for p in r.get("served_profiles") or [])))
PY
}
shared_served() { served_homes "$HERMES" | tr ',' '\n' | sed '/^$/d; s#.*/##' | sort | tr '\n' ' ' | sed 's/ $//'; }
profile_served() { served_homes "$1" | tr ',' '\n' | grep -F "/$2" >/dev/null; }
eh() { "$EH" "$@"; }

# ── fake service manager and helpers ────────────────────────────────────────────────────────

cat >"$BIN/systemctl" <<'SH'
#!/usr/bin/env bash
printf 'systemctl %s\n' "$*" >>"$HOME/.fake-calls.log"
STATE="$HOME/.fake-units"
state_set() { mkdir -p "$STATE"; printf '%s\n' "$2" >"$STATE/$1.$3"; }
state_get() { cat "$STATE/$1.$2" 2>/dev/null || printf '0\n'; }
should_fail() { # verb unit -> 0 when the test asked this call to fail
    [ -f "$HOME/.fake-systemctl-fail" ] || return 1
    awk -v v="$1" -v u="$2" '$1 == v && ($2 == u || $2 == "*") { found = 1 } END { exit !found }' "$HOME/.fake-systemctl-fail"
}
[ "${1:-}" = "--user" ] || { echo "fake systemctl: only --user is supported" >&2; exit 1; }
shift
cmd=${1:-}
[ "$#" -gt 0 ] && shift
case "$cmd" in
    show-environment | daemon-reload | reset-failed) exit 0 ;;
    is-active)
        quiet=0
        while [ "${1:-}" = "--quiet" ] || [ "${1:-}" = "-q" ]; do quiet=1; shift; done
        rc=0
        for u in "$@"; do
            if [ "$(state_get "$u" active)" = 1 ]; then [ "$quiet" = 1 ] || printf 'active\n'
            else rc=3; [ "$quiet" = 1 ] || printf 'inactive\n'; fi
        done
        exit "$rc" ;;
    is-enabled)
        quiet=0
        while [ "${1:-}" = "--quiet" ] || [ "${1:-}" = "-q" ]; do quiet=1; shift; done
        rc=0
        for u in "$@"; do
            if [ "$(state_get "$u" enabled)" = 1 ]; then [ "$quiet" = 1 ] || printf 'enabled\n'
            else rc=1; [ "$quiet" = 1 ] || printf 'disabled\n'; fi
        done
        exit "$rc" ;;
    enable | disable)
        now=0
        for arg in "$@"; do
            case "$arg" in
                --now) now=1 ;;
                -*) ;;
                *) if should_fail "$cmd" "$arg"; then exit 1; fi ;;
            esac
        done
        for arg in "$@"; do
            case "$arg" in
                --now) now=1 ;;
                -*) ;;
                *) state_set "$arg" "$([ "$cmd" = enable ] && printf 1 || printf 0)" enabled
                   [ "$now" = 1 ] && state_set "$arg" "$([ "$cmd" = enable ] && printf 1 || printf 0)" active ;;
            esac
        done
        exit 0 ;;
    start | restart)
        for u in "$@"; do
            if should_fail "$cmd" "$u"; then exit 1; fi
        done
        for u in "$@"; do state_set "$u" 1 active; done
        exit 0 ;;
    stop)
        for u in "$@"; do state_set "$u" 0 active; done
        exit 0 ;;
    show)
        key=""
        while [ "$#" -gt 0 ]; do
            case "$1" in
                -p) key=${2:-}; shift 2 ;;
                --value) shift ;;
                *) shift ;;
            esac
        done
        case "$key" in
            MainPID) printf '4242\n' ;;
            *) printf '\n' ;;
        esac
        exit 0 ;;
    cat)
        u=${1:-}
        if [ -f "$HOME/.config/systemd/user/$u" ]; then cat "$HOME/.config/systemd/user/$u"; fi
        exit 0 ;;
    list-units | list-unit-files) exit 0 ;;
    *) exit 0 ;;
esac
SH
chmod +x "$BIN/systemctl"

cat >"$BIN/uname" <<'SH'
#!/bin/sh
case "${1:-}" in
    -s) echo Linux ;;
    -n) echo testhost ;;
    -m) echo x86_64 ;;
    *) echo Linux ;;
esac
SH
chmod +x "$BIN/uname"

cat >"$BIN/id" <<'SH'
#!/bin/sh
case "${1:-}" in
    -u) echo 1000 ;;
    -un | -nu | -n) echo testuser ;;
    *) echo "uid=1000(testuser)" ;;
esac
SH
chmod +x "$BIN/id"

cat >"$BIN/loginctl" <<'SH'
#!/bin/sh
if [ "${1:-}" = show-user ]; then echo yes; exit 0; fi
exit 0
SH
chmod +x "$BIN/loginctl"

cat >"$BIN/git" <<SH
#!/bin/sh
if [ "\${1:-}" = -C ]; then shift 2; fi
if [ "\${1:-}" = rev-parse ]; then echo $PIN_SHA; exit 0; fi
exit 0
SH
chmod +x "$BIN/git"

cat >"$BIN/crontab" <<'SH'
#!/bin/sh
if [ "${1:-}" = "-l" ]; then echo "no crontab for testuser" >&2; exit 1; fi
exit 0
SH
chmod +x "$BIN/crontab"
export PATH="$BIN:$PATH"

# ── fake installation, fake gateway sockets ────────────────────────────────────────────────

mkdir -p "$HOME/.local/bin"
EH="$HOME/.local/bin/emperor-hermes"
install -m 755 "$EH_SRC" "$EH"

CONFIG="$HOME/.config/emperor-hermes"
DATA="$HOME/.local/share/emperor-hermes"
RECORDS="$DATA/profiles"
UNIT_DIR="$HOME/.config/systemd/user"
HERMES="$HOME/.hermes"
CHECKOUT="$HERMES/hermes-agent-v0.22.4"
mkdir -p "$CONFIG" "$RECORDS" "$UNIT_DIR" "$CHECKOUT/.hermes/bin" "$HERMES/emperor-bridge/current" "$DATA"
cat >"$CHECKOUT/.hermes/bin/hermes" <<'SH'
#!/usr/bin/env bash
set -euo pipefail
printf '%s\n' "$*" >>"$HOME/.fake-hermes.log"
p=""
if [ "${1:-}" = -p ]; then p=${2:-}; shift 2; fi
if [ "${1:-}" = config ] && [ "${2:-}" = set ]; then
    home="$HOME/.hermes"
    [ -z "$p" ] || home="$HOME/.hermes/profiles/$p"
    mkdir -p "$home"
    f="$home/config.yaml"
    tmp="$f.tmp.$$"
    if [ -f "$f" ]; then awk -v k="$3" '{ if (index($0, k ":") != 1) print }' "$f" >"$tmp"; else : >"$tmp"; fi
    printf '%s: %s\n' "$3" "$4" >>"$tmp"
    mv -f "$tmp" "$f"
fi
exit 0
SH
chmod +x "$CHECKOUT/.hermes/bin/hermes"
echo 0.9.0 >"$HERMES/emperor-bridge/current/VERSION"
PYTARGET=$(command -v python3)
STABLE="$DATA/python"
cat >"$STABLE" <<EOF
#!/bin/sh
if [ "\${EMPEROR_HERMES_PRINT_TARGET:-0}" = 1 ]; then printf '%s\\n' "$PYTARGET"; exit 0; fi
exec "$PYTARGET" "\$@"
EOF
chmod +x "$STABLE"

write_record() { # profile topology
    printf 'status="active"\ntopology="%s"\n' "$2" >"$RECORDS/$1.env"
}
for p in viktor qa ana bo; do
    mkdir -p "$HERMES/profiles/$p/emperor" "$HERMES/profiles/$p/skills/demo"
    cat >"$HERMES/profiles/$p/.env" <<EOF
EMPEROR_CLAW_API_URL="https://emperor.example.com"
EMPEROR_CLAW_API_TOKEN="token-$p"
EMPEROR_CLAW_AGENT_ID="00000000-0000-4000-8000-00000000000${#p}"
EOF
    printf 'memory of %s\n' "$p" >"$HERMES/profiles/$p/memory.md"
    printf 'skill of %s\n' "$p" >"$HERMES/profiles/$p/skills/demo/SKILL.md"
    printf 'model: fake\n' >"$HERMES/profiles/$p/config.yaml"
    printf 'db of %s\n' "$p" >"$HERMES/profiles/$p/state.db"
done
write_record viktor standalone
write_record qa standalone
write_record ana shared
write_record bo shared
for p in viktor qa; do printf 'gateway.standalone: true\n' >>"$HERMES/profiles/$p/config.yaml"; done
for p in ana bo; do printf 'gateway.standalone: false\n' >>"$HERMES/profiles/$p/config.yaml"; done
cat >"$CONFIG/host.env" <<EOF
HERMES_LAUNCHER="$CHECKOUT/.hermes/bin/hermes"
HERMES_PYTHON="$STABLE"
HERMES_CHECKOUT="$CHECKOUT"
EMPEROR_HERMES_PROFILES="ana,bo"
EOF
cat >"$CONFIG/host.state" <<'EOF'
finalized="0"
EOF

for p in viktor qa; do
    unit_state "emperor-hermes-gateway@$p.service" 1 1
    unit_state "emperor-hermes-bridge@$p.service" 1 1
done
unit_state emperor-hermes-gateway-shared.service 1 1
unit_state emperor-hermes-bridge-shared.service 1 1
: >"$HOME/.fake-calls.log"

cat >"$T/gateway_server.py" <<'PY'
import json, os, socket, sys, threading
ROOT = os.path.expanduser("~/.hermes")
NOT_READY = os.path.expanduser("~/.fake-gateway-not-ready")
def config_value(path, key):
    value = None
    try:
        lines = open(path).read().splitlines()
    except OSError:
        return None
    for line in lines:
        if line.startswith(key + ":"):
            value = line.split(":", 1)[1].strip()
    return value
def served_for(home):
    if home != ROOT:
        return [home]
    pdir = os.path.join(ROOT, "profiles")
    out = []
    for name in sorted(os.listdir(pdir)) if os.path.isdir(pdir) else []:
        h = os.path.join(pdir, name)
        if os.path.isdir(h) and config_value(os.path.join(h, "config.yaml"), "gateway.standalone") != "true":
            out.append(h)
    return out
def not_ready():
    try:
        return set(open(NOT_READY).read().split())
    except OSError:
        return set()
def serve(path):
    try:
        os.unlink(path)
    except OSError:
        pass
    srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    srv.bind(path)
    srv.listen(16)
    while True:
        conn, _ = srv.accept()
        with conn:
            try:
                conn.recv(65536)
                home = path[: -len("/gateway.sock")]
                name = "shared" if home == ROOT else os.path.basename(home)
                state = "starting" if name in not_ready() else "ready"
                homes = served_for(home)
                res = {"ok": True, "protocol": 1, "id": 1, "result": {
                    "state": state, "code_version": "0.22.4", "pid": 4242,
                    "served_profiles": [{"home": h, "profile_id": h} for h in homes]}}
                conn.sendall((json.dumps(res) + "\n").encode())
            except OSError:
                pass
for p in sys.argv[1:]:
    threading.Thread(target=serve, args=(p,), daemon=True).start()
threading.Event().wait()
PY
SOCKETS=("$HERMES/gateway.sock")
for p in viktor qa ana bo; do SOCKETS+=("$HERMES/profiles/$p/gateway.sock"); done
python3 "$T/gateway_server.py" "${SOCKETS[@]}" >/dev/null 2>&1 &
GW_PID=$!
for _ in $(seq 1 50); do
    [ -S "$HERMES/gateway.sock" ] && [ -S "$HERMES/profiles/viktor/gateway.sock" ] && break
    sleep 0.1
done
[ -S "$HERMES/gateway.sock" ] || { echo "fake gateway socket did not start" >&2; exit 2; }

# ── tests ──────────────────────────────────────────────────────────────────────────────────

section "standalone stop"
check "stop viktor" eh stop viktor
eq "viktor record says stopped" "$(record viktor stopped)" 1
eq "viktor stop_complete set after a verified stop" "$(record viktor stop_complete)" 1
check "bridge disabled before gateway" call_order "disable --now emperor-hermes-bridge@viktor.service" "disable --now emperor-hermes-gateway@viktor.service"
check_not "bridge@viktor not active" unit_active "emperor-hermes-bridge@viktor.service"
check_not "gateway@viktor not active" unit_active "emperor-hermes-gateway@viktor.service"
check_not "bridge@viktor not enabled" unit_enabled "emperor-hermes-bridge@viktor.service"
check_not "gateway@viktor not enabled" unit_enabled "emperor-hermes-gateway@viktor.service"
check "profile config kept" contains_file "$HERMES/profiles/viktor/.env" 'EMPEROR_CLAW_API_TOKEN="token-viktor"'
check "profile memory kept" test -s "$HERMES/profiles/viktor/memory.md"
check "profile skill kept" test -s "$HERMES/profiles/viktor/skills/demo/SKILL.md"
check "profile state kept" test -s "$HERMES/profiles/viktor/state.db"
check "other standalone qa untouched" bash -c 'systemctl --user is-active --quiet emperor-hermes-gateway@qa.service && systemctl --user is-active --quiet emperor-hermes-bridge@qa.service'
check "shared units untouched" bash -c 'systemctl --user is-active --quiet emperor-hermes-gateway-shared.service && systemctl --user is-active --quiet emperor-hermes-bridge-shared.service'
: >"$HOME/.fake-calls.log"
check "stop is idempotent" eh stop viktor
eq "record still stopped" "$(record viktor stopped)" 1
eq "completed standalone stop does not disable or restart units again" "$(grep -Ec 'systemctl --user (disable|restart|start|stop)' "$HOME/.fake-calls.log" || true)" 0
out_rc=0
out=$(eh status --profile viktor 2>&1) || out_rc=$?
eq "status exits 0 for a stopped profile" "$out_rc" 0
check "status says stopped (deactivated in Emperor)" grep -Fq "stopped (deactivated in Emperor)" <<<"$out"
check_not "status does not mark it broken" grep -Fq "problems found" <<<"$out"
out_rc=0
eh status --json --profile viktor >"$T/stopped-status.json" || out_rc=$?
eq "status --json exits 0 for a stopped profile" "$out_rc" 0
eq "status --json skipped field" "$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["profiles"][0]["skipped"])' "$T/stopped-status.json")" \
    "stopped (deactivated in Emperor)"

section "standalone start"
: >"$HOME/.fake-calls.log"
check "start viktor" eh start viktor
eq "stopped cleared" "$(record viktor stopped)" ""
eq "stop_complete cleared on start" "$(record viktor stop_complete)" ""
check "gateway start before bridge start" call_order "start emperor-hermes-gateway@viktor.service" "start emperor-hermes-bridge@viktor.service"
check "gateway enabled" unit_enabled "emperor-hermes-gateway@viktor.service"
check "bridge enabled" unit_enabled "emperor-hermes-bridge@viktor.service"
check "gateway active" unit_active "emperor-hermes-gateway@viktor.service"
check "bridge active" unit_active "emperor-hermes-bridge@viktor.service"
check "start is idempotent" eh start viktor
check "qa still active" unit_active "emperor-hermes-bridge@qa.service"
check "qa still served" profile_served "$HERMES/profiles/qa" qa

section "failed standalone start rolls back to fully stopped"
check "stop viktor before the failed start" eh stop viktor
printf 'viktor\n' >"$HOME/.fake-gateway-not-ready"
out_rc=0
out=$(EMPEROR_HERMES_READY_TIMEOUT=1 eh start viktor 2>&1) || out_rc=$?
check_not "start exits non-zero on wait_ready timeout" test "$out_rc" = 0
eq "record still stopped after failed start" "$(record viktor stopped)" 1
check_not "gateway@viktor disabled after rollback" unit_enabled "emperor-hermes-gateway@viktor.service"
check_not "bridge@viktor disabled after rollback" unit_enabled "emperor-hermes-bridge@viktor.service"
check_not "gateway@viktor inactive after rollback" unit_active "emperor-hermes-gateway@viktor.service"
check_not "bridge@viktor inactive after rollback" unit_active "emperor-hermes-bridge@viktor.service"
rm -f "$HOME/.fake-gateway-not-ready"
check "start viktor succeeds once ready" eh start viktor
eq "stopped cleared on success" "$(record viktor stopped)" ""
out_rc=0
check "stop viktor before a unit start failure" eh stop viktor
printf 'start emperor-hermes-gateway@viktor.service\n' >"$HOME/.fake-systemctl-fail"
out_rc=0
out=$(eh start viktor 2>&1) || out_rc=$?
rm -f "$HOME/.fake-systemctl-fail"
check_not "start exits non-zero when systemctl start fails" test "$out_rc" = 0
eq "record still stopped after start failure" "$(record viktor stopped)" 1
check_not "gateway@viktor inactive after start failure rollback" unit_active "emperor-hermes-gateway@viktor.service"
check_not "gateway@viktor disabled after start failure rollback" unit_enabled "emperor-hermes-gateway@viktor.service"
check "start viktor succeeds after the failed unit start" eh start viktor
eq "stopped cleared" "$(record viktor stopped)" ""

section "stop fails when disable fails"
printf 'disable emperor-hermes-gateway@qa.service\n' >"$HOME/.fake-systemctl-fail"
out_rc=0
out=$(eh stop qa 2>&1) || out_rc=$?
rm -f "$HOME/.fake-systemctl-fail"
check_not "stop exits non-zero when disable fails" test "$out_rc" = 0
eq "qa record marked stopped before stopping" "$(record qa stopped)" 1
eq "stop_complete is cleared when a stop begins and fails" "$(record qa stop_complete)" ""
check "gateway@qa still active (fake disable failure)" unit_active "emperor-hermes-gateway@qa.service"
check "gateway@qa still enabled (fake disable failure)" unit_enabled "emperor-hermes-gateway@qa.service"
check "start qa recovers after failed stop" eh start qa
eq "qa stopped cleared" "$(record qa stopped)" ""
check "qa active again" unit_active "emperor-hermes-bridge@qa.service"

section "stop and start refuse an empty launcher before any change"
cp "$CONFIG/host.env" "$T/host.env.before"
mv "$CHECKOUT/.hermes/bin/hermes" "$CHECKOUT/.hermes/bin/hermes.bak"
out_rc=0
out=$(eh stop qa 2>&1) || out_rc=$?
check_not "stop refuses when HERMES_LAUNCHER is empty" test "$out_rc" = 0
eq "qa record untouched" "$(record qa stopped)" ""
check "host.env untouched" cmp -s "$CONFIG/host.env" "$T/host.env.before"
check "qa units untouched" bash -c 'systemctl --user is-active --quiet emperor-hermes-gateway@qa.service && systemctl --user is-active --quiet emperor-hermes-bridge@qa.service'
out_rc=0
out=$(eh start qa 2>&1) || out_rc=$?
check_not "start refuses when HERMES_LAUNCHER is empty" test "$out_rc" = 0
check "host.env untouched by start" cmp -s "$CONFIG/host.env" "$T/host.env.before"
mv "$CHECKOUT/.hermes/bin/hermes.bak" "$CHECKOUT/.hermes/bin/hermes"

section "shared stop: other profiles untouched and shared gateway drops the profile"
eq "shared gateway initially serves ana and bo" "$(shared_served)" "ana bo"
: >"$HOME/.fake-calls.log"
check "stop ana (shared)" eh stop ana
eq "ana record says stopped" "$(record ana stopped)" 1
eq "ana stop_complete set after a verified shared stop" "$(record ana stop_complete)" 1
eq "ana config set gateway.standalone true" "$(config_value "$HERMES/profiles/ana/config.yaml" gateway.standalone)" true
eq "shared list keeps bo" "$(sorted_csv "$(shared_list_now)")" "bo"
check "shared gateway restarted to drop ana" calls_have "restart emperor-hermes-gateway-shared.service"
check "shared bridge restarted" calls_have "restart emperor-hermes-bridge-shared.service"
eq "shared served_profiles drops ana and keeps bo" "$(shared_served)" "bo"
check "shared gateway still active" unit_active "emperor-hermes-gateway-shared.service"
check "shared bridge still active" unit_active "emperor-hermes-bridge-shared.service"
check_not "bo not marked stopped" test "$(record bo stopped)" = 1
check "bo stays served" profile_served "$HERMES/profiles/bo" bo
check "standalone viktor untouched and served" profile_served "$HERMES/profiles/viktor" viktor
check "standalone qa untouched and served" profile_served "$HERMES/profiles/qa" qa
: >"$HOME/.fake-calls.log"
check "shared stop is idempotent" eh stop ana
eq "shared served_profiles still excludes ana" "$(shared_served)" "bo"
eq "completed shared stop restarts the gateway zero times" "$(restart_count emperor-hermes-gateway-shared.service)" 0
eq "completed shared stop restarts the bridge zero times" "$(restart_count emperor-hermes-bridge-shared.service)" 0

section "shared start: puts it back and verifies served"
: >"$HOME/.fake-calls.log"
check "start ana (shared)" eh start ana
eq "ana stopped cleared" "$(record ana stopped)" ""
eq "ana config set gateway.standalone false" "$(config_value "$HERMES/profiles/ana/config.yaml" gateway.standalone)" false
eq "shared list has ana and bo" "$(sorted_csv "$(shared_list_now)")" "ana bo"
eq "shared served_profiles has ana and bo" "$(shared_served)" "ana bo"
check "shared gateway restarted to pick ana up" calls_have "restart emperor-hermes-gateway-shared.service"
check "shared bridge restarted to pick it up" calls_have "restart emperor-hermes-bridge-shared.service"
check "shared gateway still active" unit_active "emperor-hermes-gateway-shared.service"
check "bo stayed served" profile_served "$HERMES/profiles/bo" bo
check "shared start is idempotent" eh start ana
eq "shared served_profiles unchanged after idempotent start" "$(shared_served)" "ana bo"

section "2. a failed shared stop is reported as unfinished, not stopped"
printf '{"turns":{"t1":{"status":"running"}}}\n' >"$HERMES/profiles/bo/emperor/bridge-state.json"
: >"$HOME/.fake-calls.log"
out_rc=0
out=$(EMPEROR_HERMES_SWITCH_IDLE_TIMEOUT=0 eh stop ana 2>&1) || out_rc=$?
check_not "shared stop fails while another profile is busy" test "$out_rc" = 0
eq "ana record says stopped before the stop finished" "$(record ana stopped)" 1
eq "ana stop_complete absent after failed shared stop" "$(record ana stop_complete)" ""
eq "failed shared stop removed ana from the list" "$(sorted_csv "$(shared_list_now)")" "bo"
out_rc=0
out=$(eh status --profile ana 2>&1) || out_rc=$?
check_not "status exits non-zero for an unfinished stop" test "$out_rc" = 0
check "status says stop unfinished" grep -Fq "stop unfinished (deactivated in Emperor)" <<<"$out"
rm -f "$HERMES/profiles/bo/emperor/bridge-state.json"
check "stop ana finishes once the other profile is idle" eh stop ana
eq "ana stop_complete set after the verified retry" "$(record ana stop_complete)" 1
check "start ana again before the wait_ready failure" eh start ana
printf 'shared\n' >"$HOME/.fake-gateway-not-ready"
out_rc=0
out=$(EMPEROR_HERMES_READY_TIMEOUT=1 eh stop ana 2>&1) || out_rc=$?
rm -f "$HOME/.fake-gateway-not-ready"
check_not "shared stop fails when the restarted gateway is not ready" test "$out_rc" = 0
eq "ana stop_complete absent after wait_ready failure" "$(record ana stop_complete)" ""
out_rc=0
out=$(eh status --profile ana 2>&1) || out_rc=$?
check_not "status exits non-zero after wait_ready failure" test "$out_rc" = 0
check "status shows unfinished after wait_ready failure" grep -Fq "stop unfinished (deactivated in Emperor)" <<<"$out"
check "stop ana finishes after the gateway recovers" eh stop ana
eq "ana stop_complete set after recovery" "$(record ana stop_complete)" 1

section "last shared profile stops the shared gateway only when none is left"
check "stop ana again" eh stop ana
: >"$HOME/.fake-calls.log"
check "stop bo (last shared)" eh stop bo
eq "shared list empty" "$(shared_list_now)" ""
eq "bo record says stopped" "$(record bo stopped)" 1
eq "bo config set gateway.standalone true" "$(config_value "$HERMES/profiles/bo/config.yaml" gateway.standalone)" true
check "shared bridge disabled before shared gateway" call_order "disable --now emperor-hermes-bridge-shared.service" "disable --now emperor-hermes-gateway-shared.service"
check_not "shared bridge not active" unit_active "emperor-hermes-bridge-shared.service"
check_not "shared gateway not active" unit_active "emperor-hermes-gateway-shared.service"
check_not "shared bridge not enabled" unit_enabled "emperor-hermes-bridge-shared.service"
check_not "shared gateway not enabled" unit_enabled "emperor-hermes-gateway-shared.service"
eq "shared served_profiles empty" "$(shared_served)" ""
check "standalone qa still active" unit_active "emperor-hermes-bridge@qa.service"
check "standalone viktor still active" unit_active "emperor-hermes-gateway@viktor.service"
check "last shared stop is idempotent" eh stop bo
out_rc=0
out=$(eh status --profile bo 2>&1) || out_rc=$?
eq "status exits 0 with the last shared profile stopped" "$out_rc" 0
check "status shows bo stopped (deactivated in Emperor)" grep -Fq "stopped (deactivated in Emperor)" <<<"$out"
: >"$HOME/.fake-calls.log"
check "start bo (last shared)" eh start bo
eq "bo stopped cleared" "$(record bo stopped)" ""
eq "bo config set gateway.standalone false" "$(config_value "$HERMES/profiles/bo/config.yaml" gateway.standalone)" false
eq "shared list has bo" "$(shared_list_now)" "bo"
eq "shared served_profiles has bo" "$(shared_served)" "bo"
check "shared gateway started before shared bridge" call_order "start emperor-hermes-gateway-shared.service" "start emperor-hermes-bridge-shared.service"
check "shared gateway enabled" unit_enabled "emperor-hermes-gateway-shared.service"
check "shared bridge enabled" unit_enabled "emperor-hermes-bridge-shared.service"
check "shared gateway active" unit_active "emperor-hermes-gateway-shared.service"
check "shared bridge active" unit_active "emperor-hermes-bridge-shared.service"
: >"$HOME/.fake-calls.log"
check "start ana back into the shared bridge" eh start ana
eq "shared list has both" "$(sorted_csv "$(shared_list_now)")" "ana bo"
eq "shared served_profiles has both" "$(shared_served)" "ana bo"
check "shared gateway restarted for ana" calls_have "restart emperor-hermes-gateway-shared.service"
check "shared bridge restarted for ana" calls_have "restart emperor-hermes-bridge-shared.service"
check "bo stayed served for ana start" profile_served "$HERMES/profiles/bo" bo

section "failed shared start rolls back to fully stopped"
check "stop ana before failed shared start" eh stop ana
check "stop bo (last shared) before failed shared start" eh stop bo
printf 'shared\n' >"$HOME/.fake-gateway-not-ready"
out_rc=0
out=$(EMPEROR_HERMES_READY_TIMEOUT=1 eh start bo 2>&1) || out_rc=$?
check_not "shared start exits non-zero on wait_ready timeout" test "$out_rc" = 0
eq "bo still stopped after failed shared start" "$(record bo stopped)" 1
eq "shared list empty after shared start rollback" "$(shared_list_now)" ""
eq "bo config back to standalone true after rollback" "$(config_value "$HERMES/profiles/bo/config.yaml" gateway.standalone)" true
check_not "shared gateway inactive after rollback" unit_active "emperor-hermes-gateway-shared.service"
check_not "shared bridge inactive after rollback" unit_active "emperor-hermes-bridge-shared.service"
check_not "shared gateway disabled after rollback" unit_enabled "emperor-hermes-gateway-shared.service"
check_not "shared bridge disabled after rollback" unit_enabled "emperor-hermes-bridge-shared.service"
rm -f "$HOME/.fake-gateway-not-ready"
check "start bo (last shared) after failed start" eh start bo
eq "bo stopped cleared after success" "$(record bo stopped)" ""
eq "shared served_profiles has bo after recovery" "$(shared_served)" "bo"
check "start ana after failed shared start" eh start ana
eq "shared served_profiles has both after recovery" "$(shared_served)" "ana bo"

section "restart-all skips a stopped profile and refuses an explicit restart"
check "stop viktor" eh stop viktor
check "stop ana" eh stop ana
: >"$HOME/.fake-calls.log"
check "restart-gateway (all)" eh restart-gateway
check "qa gateway restarted" calls_have "restart emperor-hermes-gateway@qa.service"
check "shared gateway restarted for bo" calls_have "restart emperor-hermes-gateway-shared.service"
check "stopped viktor gateway not restarted" bash -c '! grep -Fq "emperor-hermes-gateway@viktor.service" "$HOME/.fake-calls.log"'
check "stopped viktor bridge not started" bash -c '! grep -Fq "emperor-hermes-bridge@viktor.service" "$HOME/.fake-calls.log"'
check_not "viktor still stopped" unit_active "emperor-hermes-gateway@viktor.service"
out_rc=0
out=$(eh restart-gateway --profile viktor 2>&1) || out_rc=$?
check_not "explicit restart of a stopped profile is refused" test "$out_rc" = 0
check "refusal names emperor-hermes start" grep -Fq "emperor-hermes start viktor" <<<"$out"
check_not "refused restart did not start viktor" unit_active "emperor-hermes-gateway@viktor.service"

section "update refreshes files but never starts a stopped profile"
: >"$HOME/.fake-calls.log"
: >"$HOME/.updated-profiles"
# Functions defined after sourcing intentionally override the installer's own for this unit test.
# shellcheck disable=SC2317,SC2329,SC2034,SC1090
(
    source "$EH_SRC"
    preflight() { return 0; }
    ensure_hermes() { return 0; }
    resolve_python() { return 0; }
    install_bundle() { return 0; }
    install_units() { return 0; }
    update_global_plugin() { return 0; }
    apply_default_home_shared() { return 0; }
    hostd_follow_bundle() { return 0; }
    cmd_status() { return 0; }
    python_target() { printf '%s\n' "$PYTARGET"; }
    bridge_version() { printf '0.9.0\n'; }
    load_host() {
        HERMES_DIR="$HOME/.hermes/hermes-agent-v0.22.4"
        HERMES_LAUNCHER="$HERMES_DIR/.hermes/bin/hermes"
    }
    install_plugin() { printf '%s\n' "$1" >>"$HOME/.updated-profiles"; }
    apply_profile_config() { printf '%s\n' "$1" >>"$HOME/.updated-profiles"; }
    CMD=update
    cmd_update
) >"$T/update.log" 2>&1 || {
    bad "sourced cmd_update finished"
    sed -n '1,40p' "$T/update.log" | sed 's/^/    ! /' >&2
}
rm -rf "$DATA/lock" # in case the subshell's EXIT trap did not run under a failure
check "update refreshed the stopped profile's files" bash -c 'grep -qx viktor "$HOME/.updated-profiles"'
check "update refreshed the stopped shared profile's files" bash -c 'grep -qx ana "$HOME/.updated-profiles"'
check "update refreshed an active profile's files" bash -c 'grep -qx qa "$HOME/.updated-profiles"'
check "update restarted active bridge@qa" calls_have "restart emperor-hermes-bridge@qa.service"
check "update restarted the shared bridge for bo" calls_have "restart emperor-hermes-bridge-shared.service"
check "update never touched stopped viktor units" bash -c '! grep -Fq "viktor" "$HOME/.fake-calls.log"'
check "update never touched stopped ana units" bash -c '! grep -Fq "gateway@ana" "$HOME/.fake-calls.log"'
check_not "stopped viktor still not active" unit_active "emperor-hermes-gateway@viktor.service"
check_not "stopped viktor still not enabled" unit_enabled "emperor-hermes-gateway@viktor.service"
eq "update kept viktor stopped" "$(record viktor stopped)" 1

section "profile config keeps a stopped shared profile out of the multiplexer"
: >"$HOME/.config-sets.log"
# shellcheck disable=SC2317,SC2329,SC2034,SC1090
(
    source "$EH_SRC"
    CMD=update
    fetch_defaults() { return 0; }
    config_set() { printf '%s %s=%s\n' "$1" "$2" "$3" >>"$HOME/.config-sets.log"; }
    apply_profile_config ana shared
    apply_profile_config bo shared
) >"$T/profile-config.log" 2>&1 || bad "sourced apply_profile_config finished"
check "stopped shared ana keeps gateway.standalone true" grep -qx 'ana gateway.standalone=true' "$HOME/.config-sets.log"
check_not "stopped shared ana is not handed back with false" grep -qx 'ana gateway.standalone=false' "$HOME/.config-sets.log"
check "running shared bo still gets gateway.standalone false" grep -qx 'bo gateway.standalone=false' "$HOME/.config-sets.log"

section "restart-gateway --when-idle rechecks the record and the shared list before each restart"
: >"$HOME/.fake-calls.log"
recheck_rc=0
# shellcheck disable=SC2317,SC2329,SC2034,SC1090
(
    source "$EH_SRC"
    CMD=restart-gateway
    OPT_WHEN_IDLE=1
    OPT_SHARED=0
    OPT_PROFILES=qa
    OPT_TIMEOUT=10
    idle() { env_set "$(record_file qa)" stopped 1; return 0; }
    cmd_restart_gateway
) >"$T/restart-recheck-qa.log" 2>&1 || recheck_rc=$?
rm -rf "$DATA/lock"
check_not "restart-gateway refuses a profile stopped during the wait" test "$recheck_rc" = 0
check_not "gateway@qa not restarted after its record changed" calls_have "restart emperor-hermes-gateway@qa.service"
sed -i '/^stopped=/d' "$RECORDS/qa.env"
: >"$HOME/.fake-calls.log"
recheck_rc=0
# shellcheck disable=SC2317,SC2329,SC2034,SC1090
(
    source "$EH_SRC"
    CMD=restart-gateway
    OPT_WHEN_IDLE=1
    OPT_SHARED=1
    OPT_PROFILES=""
    OPT_TIMEOUT=10
    idle() { env_set "$(record_file bo)" stopped 1; return 0; }
    cmd_restart_gateway
) >"$T/restart-recheck-shared.log" 2>&1 || recheck_rc=$?
rm -rf "$DATA/lock"
check_not "restart-gateway --shared refuses when its last profile stops during the wait" test "$recheck_rc" = 0
check_not "shared gateway not restarted after the shared list emptied" calls_have "restart emperor-hermes-gateway-shared.service"
sed -i '/^stopped=/d' "$RECORDS/bo.env"

section "install over a stopped shared profile keeps it out of the multiplexer"
: >"$HOME/.fake-calls.log"
: >"$HOME/.installed-profiles"
# shellcheck disable=SC2317,SC2329,SC2034,SC1090
(
    source "$EH_SRC"
    preflight() { return 0; }
    ensure_hermes() { return 0; }
    resolve_python() { return 0; }
    install_bundle() { return 0; }
    install_units() { return 0; }
    hostd_follow_bundle() { return 0; }
    compute_plan() { PLAN=shared; PLAN_MOVE=""; }
    guard_foreign_gateways() { return 0; }
    guard_watchdogs() { return 0; }
    legacy_unit_for() { return 0; }
    stray_procs_for() { return 0; }
    backup_files() { return 0; }
    backup_db() { return 0; }
    merge_legacy_env() { return 0; }
    check_credentials() { return 0; }
    guard_no_duplicate() { return 0; }
    fetch_defaults() { return 0; }
    install_plugin() { printf '%s\n' "$1" >>"$HOME/.installed-profiles"; }
    legacy_active() { return 1; }
    update_global_plugin() { return 0; }
    cmd_status() { return 0; }
    CMD=install
    OPT_PROFILES=ana
    OPT_GATEWAY=shared
    OPT_NON_INTERACTIVE=1
    OPT_YES=1
    OPT_ALL=0
    OPT_MAX_PARALLEL=""
    cmd_install
) >"$T/install-ana.log" 2>&1 || {
    bad "sourced cmd_install over stopped ana finished"
    sed -n '1,40p' "$T/install-ana.log" | sed 's/^/    ! /' >&2
}
rm -rf "$DATA/lock"
check "install over stopped ana refreshed its files" bash -c 'grep -qx ana "$HOME/.installed-profiles"'
eq "install kept ana stopped" "$(record ana stopped)" 1
eq "ana record stays active and shared" "$(record ana status) $(record ana topology)" "active shared"
eq "install kept ana config gateway.standalone true" "$(config_value "$HERMES/profiles/ana/config.yaml" gateway.standalone)" true
eq "install did not add ana back to the shared list" "$(shared_list_now)" "bo"
eq "shared gateway serves only bo after install" "$(shared_served)" "bo"
check "install did not start ana's units" bash -c '! grep -Eq "systemctl --user (start|restart) emperor-hermes-(gateway|bridge)@ana" "$HOME/.fake-calls.log"'

section "rollback over a stopped profile never starts it"
printf 'legacy_unit="emperor-hermes-bridge-viktor.service"\nlegacy_state="enabled:active"\n' >>"$RECORDS/viktor.env"
printf '[Service]\n' >"$UNIT_DIR/emperor-hermes-bridge-viktor.service"
: >"$HOME/.fake-calls.log"
# shellcheck disable=SC2317,SC2329,SC2034,SC1090
(
    source "$EH_SRC"
    unfinalize() { return 0; }
    restore_profile_files() { return 0; }
    restore_global_plugin() { return 0; }
    restore_foreign_gateways() { return 0; }
    restore_watchdogs() { return 0; }
    load_host() { HERMES_DIR="$CHECKOUT"; HERMES_LAUNCHER="$CHECKOUT/.hermes/bin/hermes"; }
    CMD=rollback
    OPT_PROFILES=viktor
    OPT_ALL=0
    cmd_rollback
) >"$T/rollback-viktor.log" 2>&1 || bad "sourced cmd_rollback over stopped viktor finished"
rm -rf "$DATA/lock"
eq "rollback kept viktor stopped" "$(record viktor stopped)" 1
eq "rollback marked viktor rolled-back" "$(record viktor status)" rolled-back
check "rollback did not start the stopped 0.3 bridge" bash -c '! grep -Eq "systemctl --user (enable|restart) emperor-hermes-bridge-viktor.service" "$HOME/.fake-calls.log"'
check "rollback did not start viktor 0.9 units" bash -c '! grep -Eq "systemctl --user (start|restart) emperor-hermes-(gateway|bridge)@viktor" "$HOME/.fake-calls.log"'
check "rollback kept the profile files" test -d "$HERMES/profiles/viktor"
sed -i '/^legacy_unit=/d;/^legacy_state=/d' "$RECORDS/viktor.env"
rm -f "$UNIT_DIR/emperor-hermes-bridge-viktor.service"

section "remove a stopped profile still works"
: >"$HOME/.fake-calls.log"
check "remove stopped viktor" eh remove --profile viktor --yes
check "stopped profile dir archived" bash -c 'ls -d "$HOME/.hermes/backups/emperor-hermes/removed/viktor-"* >/dev/null'
check_not "stopped profile dir gone" test -d "$HERMES/profiles/viktor"
eq "record says removed" "$(record viktor status)" removed
eq "remove without purge cleared stopped" "$(record viktor stopped)" ""
check_not "removed profile units not active" unit_active "emperor-hermes-bridge@viktor.service"
check "qa still active after removal" unit_active "emperor-hermes-bridge@qa.service"
check "bo still shared and active after removal" unit_active "emperor-hermes-bridge-shared.service"
check "remove did not start the stopped profile" bash -c '! grep -Eq "systemctl --user (start|restart) emperor-hermes-(gateway|bridge)@viktor" "$HOME/.fake-calls.log"'

section "remove then reinstall starts the profile again"
archived=$(find "$HOME/.hermes/backups/emperor-hermes/removed" -maxdepth 1 -type d -name 'viktor-*' -print -quit)
mv "$archived" "$HERMES/profiles/viktor"
: >"$HOME/.fake-calls.log"
# shellcheck disable=SC2317,SC2329,SC2034,SC1090
(
    source "$EH_SRC"
    preflight() { return 0; }
    ensure_hermes() { return 0; }
    resolve_python() { return 0; }
    install_bundle() { return 0; }
    install_units() { return 0; }
    hostd_follow_bundle() { return 0; }
    compute_plan() { PLAN=standalone; PLAN_MOVE=""; }
    guard_foreign_gateways() { return 0; }
    guard_watchdogs() { return 0; }
    legacy_unit_for() { return 0; }
    stray_procs_for() { return 0; }
    backup_files() { return 0; }
    backup_db() { return 0; }
    merge_legacy_env() { return 0; }
    check_credentials() { return 0; }
    guard_no_duplicate() { return 0; }
    fetch_defaults() { return 0; }
    install_plugin() { printf '%s\n' "$1" >>"$HOME/.reinstalled-profiles"; }
    legacy_active() { return 1; }
    update_global_plugin() { return 0; }
    cmd_status() { return 0; }
    CMD=install
    OPT_PROFILES=viktor
    OPT_GATEWAY=standalone
    OPT_NON_INTERACTIVE=1
    OPT_YES=1
    OPT_ALL=0
    OPT_MAX_PARALLEL=""
    cmd_install
) >"$T/reinstall-viktor.log" 2>&1 || {
    bad "sourced cmd_install over removed viktor finished"
    sed -n '1,40p' "$T/reinstall-viktor.log" | sed 's/^/    ! /' >&2
}
rm -rf "$DATA/lock"
eq "reinstall left stopped cleared" "$(record viktor stopped)" ""
eq "reinstall activated the record" "$(record viktor status) $(record viktor topology)" "active standalone"
check "reinstall started gateway@viktor" unit_active "emperor-hermes-gateway@viktor.service"
check "reinstall started bridge@viktor" unit_active "emperor-hermes-bridge@viktor.service"
check "reinstall enabled both units" bash -c 'systemctl --user is-enabled --quiet emperor-hermes-gateway@viktor.service && systemctl --user is-enabled --quiet emperor-hermes-bridge@viktor.service'

section "5. one switch budget covers the rollback; rollback restarts only a gateway the start touched"
check "ensure ana is stopped before the rollback tests" eh stop ana
printf '{"turns":{"t":{"status":"running"}}}\n' >"$HERMES/profiles/bo/emperor/bridge-state.json"
: >"$HOME/.fake-calls.log"
out_rc=0
out=$(EMPEROR_HERMES_SWITCH_IDLE_TIMEOUT=0 eh start ana 2>&1) || out_rc=$?
check_not "shared start fails while the other profile is busy" test "$out_rc" = 0
eq "failed start leaves ana stopped" "$(record ana stopped)" 1
eq "rollback did not restart a gateway this start never restarted" "$(restart_count emperor-hermes-gateway-shared.service)" 0
eq "rollback did not restart a bridge this start never restarted" "$(restart_count emperor-hermes-bridge-shared.service)" 0
rm -f "$HERMES/profiles/bo/emperor/bridge-state.json"
: >"$HOME/.fake-calls.log"
printf 'shared\n' >"$HOME/.fake-gateway-not-ready"
out_rc=0
out=$(EMPEROR_HERMES_READY_TIMEOUT=1 eh start ana 2>&1) || out_rc=$?
rm -f "$HOME/.fake-gateway-not-ready"
check_not "shared start fails when the restarted gateway is not ready" test "$out_rc" = 0
eq "a start that touched the gateway gets one rollback restart too" "$(restart_count emperor-hermes-gateway-shared.service)" 2
eq "failed start leaves ana stopped after the rollback" "$(record ana stopped)" 1
check "finish stopping ana after the rollback test" eh stop ana
printf 'shared\n' >"$HOME/.fake-gateway-not-ready"
SECONDS=0
out_rc=0
out=$(EMPEROR_HERMES_READY_TIMEOUT=30 EMPEROR_HERMES_SWITCH_BUDGET=2 eh start ana 2>&1) || out_rc=$?
elapsed=$SECONDS
rm -f "$HOME/.fake-gateway-not-ready"
check_not "shared start fails inside the switch budget" test "$out_rc" = 0
check "start and rollback together stayed inside the overall budget" test "$elapsed" -lt 15
check "finish stopping ana after the budget test" eh stop ana
eq "ana stop_complete set after the budget cleanup" "$(record ana stop_complete)" 1

section "6. a shared stop restarts only active shared units"
check "start ana before the inactive-units test" eh start ana
unit_state emperor-hermes-gateway-shared.service 0 1
unit_state emperor-hermes-bridge-shared.service 0 1
: >"$HOME/.fake-calls.log"
check "stop ana with inactive shared units succeeds" eh stop ana
eq "inactive shared gateway not restarted" "$(restart_count emperor-hermes-gateway-shared.service)" 0
eq "inactive shared gateway not started" "$(start_count emperor-hermes-gateway-shared.service)" 0
eq "inactive shared bridge not restarted" "$(restart_count emperor-hermes-bridge-shared.service)" 0
eq "inactive shared bridge not started" "$(start_count emperor-hermes-bridge-shared.service)" 0
check_not "shared gateway stayed inactive" unit_active emperor-hermes-gateway-shared.service
check_not "shared bridge stayed inactive" unit_active emperor-hermes-bridge-shared.service
unit_state emperor-hermes-gateway-shared.service 1 1
unit_state emperor-hermes-bridge-shared.service 1 1

section "C. rollback treats every failed stop step as a failure (no ignored failure under if)"
rollback_step_rc=0
# shellcheck disable=SC2317,SC2329,SC2034,SC1090
(
    source "$EH_SRC"
    CMD=start
    take_lock() { :; }
    ensure_user_bus() { return 0; }
    load_host() { HERMES_LAUNCHER="$CHECKOUT/.hermes/bin/hermes"; }
    profile_for_switch() { printf 'ana\n'; }
    start_shared_profile() { START_GATEWAY_TOUCHED=1; START_BRIDGE_TOUCHED=1; return 1; }
    config_set() { return 0; }
    write_host_env() { return 0; }
    unit_active() { return 0; }
    wait_idle_switch() { return 0; }
    wait_ready() { return 0; }
    gateway_serves_home() { return 1; }
    sc() {
        case "$*" in
            *"restart emperor-hermes-bridge-shared.service"*) return 1 ;;
            *) return 0 ;;
        esac
    }
    cmd_start
) >"$T/rollback-step.log" 2>&1 || rollback_step_rc=$?
rm -rf "$DATA/lock"
check_not "cmd_start fails when a rollback stop step fails" test "$rollback_step_rc" = 0
eq "rollback failure keeps ana stopped" "$(record ana stopped)" 1
eq "rollback failure does not write stop_complete" "$(record ana stop_complete)" ""
check "rollback failure log says the start failed and stayed stopped" grep -Fq "start failed; left stopped" "$T/rollback-step.log"
sed -i '/^stop_complete=/d;/^stopped=/d' "$RECORDS/ana.env"

printf '\n%d passed, %d failed\n' "$PASS" "$FAIL"
[ "$FAIL" = 0 ]
