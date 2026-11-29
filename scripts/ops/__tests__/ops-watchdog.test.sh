#!/usr/bin/env bash
# Hermetic tests for ops-watchdog.sh. `docker`, `curl` and `df` are stubbed on PATH:
# no database, network or real disk is read. Run: bash scripts/ops/__tests__/ops-watchdog.test.sh
set -uo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
script="$here/../ops-watchdog.sh"
failures=0
expect() { if [[ "$2" == "$3" ]]; then echo "ok   $1"; else echo "FAIL $1: got [$2] want [$3]"; failures=$((failures+1)); fi; }

TOKEN="123456:SECRET-test-token-xyz"
work="$(mktemp -d)"; bin="$work/bin"; mkdir -p "$bin"
cat > "$bin/docker" <<'EOF'
#!/usr/bin/env bash
echo "$*" >> "$DOCKER_LOG"
[[ -n "${HB_FAIL:-}" ]] && { echo "Error: No such container" >&2; exit 1; }
# Hang without holding the output pipe (Git Bash `exec` is a child, so a killed stub
# would otherwise leave sleep keeping $(...) open).
[[ -n "${HB_HANG:-}" ]] && { sleep 60 > /dev/null 2>&1; exit 0; }
printf '%s\n' "${HB_AGE:-}"
EOF
cat > "$bin/curl" <<'EOF'
#!/usr/bin/env bash
# argv and stdin logged separately: the token must only ever reach stdin.
printf '%s\n' "$*" >> "$CURL_ARGV_LOG"
cat >> "$CURL_STDIN_LOG"
[[ -n "${CURL_FAIL:-}" ]] && exit 22
echo '{"ok":true}'
EOF
cat > "$bin/df" <<'EOF'
#!/usr/bin/env bash
printf '    Avail\n%s\n' "${DF_AVAIL:-50000000000}"
EOF
cat > "$bin/stat" <<'EOF'
#!/usr/bin/env bash
[[ -n "${STAT_FAIL:-}" ]] && exit 1
exec /usr/bin/stat "$@"
EOF
cat > "$bin/timeout" <<'EOF'
#!/usr/bin/env bash
echo "$1" >> "$TIMEOUT_LOG"
exec /usr/bin/timeout "$@"
EOF
chmod +x "$bin/docker" "$bin/curl" "$bin/df" "$bin/stat" "$bin/timeout"

backups="$work/backups"; mkdir -p "$backups"; touch "$backups/grw-20261128T184525Z.dump"
apienv="$work/api.env"
reset() { rm -f "$work/state/last" "$work"/*.log; : > "$work/curl-argv.log"; : > "$work/curl-stdin.log"; : > "$work/docker.log"; : > "$work/timeout.log"; }
mode() { printf 'FOO=bar\nOPS_MANAGER=%s\nTELEGRAM_ALERT_BOT_TOKEN=%s\n' "$1" "$TOKEN" > "$apienv"; }
run() { # extra env assignments as args; prints exit code
  env PATH="$bin:$PATH" API_ENV="$apienv" STATE_FILE="$work/state/last" BACKUP_DIR="$backups" \
    DOCKER_LOG="$work/docker.log" TIMEOUT_LOG="$work/timeout.log" CURL_ARGV_LOG="$work/curl-argv.log" CURL_STDIN_LOG="$work/curl-stdin.log" \
    TELEGRAM_ALERT_BOT_TOKEN="$TOKEN" TELEGRAM_ALERT_CHAT_ID="-100777" HB_AGE=120 "$@" \
    bash "$script" > "$work/stdout" 2> "$work/stderr"
  echo $?
}
sends() { grep -c 'chat_id=' "$work/curl-argv.log"; }

# --- stale heartbeat: one send, then rate-limited ---------------------------
reset; mode observe
rc=$(run HB_AGE=1500.73)
expect "stale heartbeat exits 0" "$rc" 0
expect "stale heartbeat → one send" "$(sends)" 1
expect "message names the stale heartbeat" "$(grep -c 'heartbeat 1500 s old' "$work/curl-argv.log")" 1
expect "reads the heartbeat with psql -tA" \
  "$(grep -c "exec grw-postgres psql -U grw -d grw -tA -c select extract(epoch from now() - at) from ops_heartbeat where id='ops-manager'" "$work/docker.log")" 1
expect "psql is wrapped in timeout 20" "$(cat "$work/timeout.log")" 20
expect "state file written" "$(grep -cE '^[0-9]+$' "$work/state/last")" 1
expect "state written atomically (no tmp file left)" "$(ls "$work/state" | tr '\n' ' ')" "last "
rc=$(run HB_AGE=1800)
expect "second run within 60 min → no send" "$(sends)" 1
echo $(( $(date +%s) - 3601 )) > "$work/state/last"
rc=$(run HB_AGE=1800)
expect "run after 60 min → sends again" "$(sends)" 2
echo $(( $(date +%s) + 7200 )) > "$work/state/last"
rc=$(run HB_AGE=1800)
expect "last page in the future (clock stepped back) → sends" "$(sends)" 3

# --- the token never in argv -------------------------------------------------
expect "token never in curl argv" "$(grep -c "$TOKEN" "$work/curl-argv.log")" 0
expect "token reaches curl on stdin (-K -)" "$(grep -c "url = https://api.telegram.org/bot$TOKEN/sendMessage" "$work/curl-stdin.log")" 3
expect "curl reads config from stdin" "$(grep -c -- '-K -' "$work/curl-argv.log")" 3
expect "token never printed" "$(cat "$work/stdout" "$work/stderr" | grep -c "$TOKEN")" 0

# --- mode off / unknown / missing → silent, no checks ------------------------
for m in off OFF garbage ""; do
  reset; mode "$m"
  rc=$(run HB_AGE=99999 DF_AVAIL=1)
  expect "mode '$m' → exit 0" "$rc" 0
  expect "mode '$m' → no send" "$(sends)" 0
  expect "mode '$m' → database not queried" "$(wc -l < "$work/docker.log" | tr -d ' ')" 0
  expect "mode '$m' → silent" "$(cat "$work/stdout" "$work/stderr")" ""
done
reset; printf 'FOO=bar\n' > "$apienv"
rc=$(run HB_AGE=99999)
expect "no OPS_MANAGER line → no send" "$(sends)" 0
reset; rc=$(run HB_AGE=99999 API_ENV="$work/nope.env")
expect "unreadable api.env → exit 0" "$rc" 0
expect "unreadable api.env → no send" "$(sends)" 0
expect "unreadable api.env → one stderr line" "$(grep -c 'cannot read .*nope.env' "$work/stderr")/$(wc -l < "$work/stderr" | tr -d ' ')" "1/1"
expect "unreadable api.env → database not queried" "$(wc -l < "$work/docker.log" | tr -d ' ')" 0
reset; printf 'OPS_MANAGER="on"  # live\n' > "$apienv"
rc=$(run HB_AGE=99999)
expect "quoted mode with comment ('on') is honoured" "$(sends)" 1

# --- healthy → nothing --------------------------------------------------------
reset; mode on
rc=$(run HB_AGE=60)
expect "healthy → exit 0" "$rc" 0
expect "healthy → no send" "$(sends)" 0
expect "healthy → no state file" "$([[ -e "$work/state/last" ]] && echo yes || echo no)" no

# --- heartbeat missing ----------------------------------------------------------
reset; mode on
rc=$(run HB_AGE="")
expect "no heartbeat row → one send" "$(sends)" 1
expect "no row → says heartbeat missing" "$(grep -c 'heartbeat missing' "$work/curl-argv.log")" 1
expect "no row → not called unreachable" "$(grep -c 'database unreachable' "$work/curl-argv.log")" 0
reset; rc=$(run HB_FAIL=1)
expect "docker exec fails → one send" "$(sends)" 1
expect "docker exec fails → says database unreachable" "$(grep -c 'database unreachable' "$work/curl-argv.log")" 1
expect "docker exec fails → not called heartbeat missing" "$(grep -c 'heartbeat missing' "$work/curl-argv.log")" 0
reset; t0=$(date +%s); rc=$(run HB_HANG=1 DB_TIMEOUT_S=1); t1=$(date +%s)
# Stub hangs 60 s; Git Bash process start-up is slow, so allow generous slack.
expect "hung docker → cut off by timeout (well before the 60 s hang)" "$(( t1 - t0 < 30 ))" 1
expect "hung docker → one send" "$(sends)" 1
expect "hung docker → says database unreachable" "$(grep -c 'database unreachable' "$work/curl-argv.log")" 1

# --- host-only contracts ---------------------------------------------------------
reset; mode on
rc=$(run DF_AVAIL=$((2 * 1024 * 1024 * 1024 - 1)))
expect "disk free < 2 GB → one send" "$(sends)" 1
expect "message names the disk" "$(grep -c 'disk free on / 2047 MB' "$work/curl-argv.log")" 1
reset; rc=$(run DF_AVAIL=$((2 * 1024 * 1024 * 1024)))
expect "disk free = 2 GB → no send" "$(sends)" 0

reset; touch -d '27 hours ago' "$backups/grw-20261128T184525Z.dump"
rc=$(run)
expect "backup older than 26 h → one send" "$(sends)" 1
expect "message names the backup" "$(grep -c 'last backup grw-20261128T184525Z.dump is 27 h old' "$work/curl-argv.log")" 1
reset; touch -d '25 hours ago' "$backups/grw-20261128T184525Z.dump"
rc=$(run)
expect "backup 25 h old → no send" "$(sends)" 0
reset; empty="$work/empty"; mkdir -p "$empty"
rc=$(run BACKUP_DIR="$empty")
expect "no backup file → one send" "$(sends)" 1
reset; touch "$backups/grw-20261128T184525Z.dump"
rc=$(run STAT_FAIL=1)
expect "stat fails → script does not abort" "$rc" 0
expect "stat fails → one send" "$(sends)" 1
expect "stat fails → names the backup" "$(grep -c 'cannot read the age of last backup grw-20261128T184525Z.dump' "$work/curl-argv.log")" 1

reset; rc=$(run HB_AGE=5000 DF_AVAIL=1)
expect "several problems → still one send" "$(sends)" 1
rc=$(run HB_AGE=5000 DF_AVAIL=1)
expect "several problems, second run → rate-limited" "$(sends)" 1

# --- state write failure ------------------------------------------------------------
reset; printf 'x' > "$work/afile"
rc=$(run HB_AGE=5000 STATE_FILE="$work/afile/last")
expect "state write fails → page still sent" "$(sends)" 1
expect "state write fails → exit 1" "$rc" 1
expect "state write fails → stderr says so" "$(grep -c 'could not write' "$work/stderr")" 1

# --- send failures ----------------------------------------------------------------
reset; rc=$(run HB_AGE=5000 CURL_FAIL=1)
expect "failed send → exit 1" "$rc" 1
expect "failed send → no state (retried next run)" "$([[ -e "$work/state/last" ]] && echo yes || echo no)" no
reset; rc=$(run HB_AGE=5000 TELEGRAM_ALERT_BOT_TOKEN="")
expect "no token → exit 1" "$rc" 1
expect "no token → curl not called" "$(sends)" 0

rm -rf "$work"
if (( failures > 0 )); then echo "$failures FAILED"; exit 1; fi
echo "all ops-watchdog tests passed"
