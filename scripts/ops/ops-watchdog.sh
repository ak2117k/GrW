#!/usr/bin/env bash
# Host watchdog for the ops manager (run every 5 min by grw-ops-watchdog.timer).
# No Node, no AI: pages the owner on Telegram when
#   - the ops manager's heartbeat (ops_heartbeat id='ops-manager') is missing or older than 900 s,
#   - free disk on / is below 2 GB,
#   - the newest backup dump (/opt/grw/backups/grw-*.dump) is missing or older than 26 h.
# At most one page per 60 min (state file holds the epoch of the last page).
# OPS_MANAGER (read from api.env, value only compared, never printed) other than
# observe|on means off → exit 0 silently, no checks.
# The bot token goes to curl on stdin (`-K -`), never in argv. Exit 1 only when a page
# was due but could not be sent.
set -uo pipefail

API_ENV="${API_ENV:-/opt/grw/env/api.env}"
STATE_FILE="${STATE_FILE:-/opt/grw/state/ops-watchdog.last}"
BACKUP_DIR="${BACKUP_DIR:-/opt/grw/backups}"
DISK_PATH="${DISK_PATH:-/}"
PG_CONTAINER="${PG_CONTAINER:-grw-postgres}"
PG_USER="${PG_USER:-grw}"
PG_DB="${PG_DB:-grw}"
HEARTBEAT_MAX_S=900
DISK_MIN_BYTES=$((2 * 1024 * 1024 * 1024))
BACKUP_MAX_S=$((26 * 3600))
PAGE_EVERY_S=3600
DB_TIMEOUT_S="${DB_TIMEOUT_S:-20}"

# --- mode -------------------------------------------------------------------
if [[ ! -r "$API_ENV" ]]; then
  echo "ops-watchdog: cannot read $API_ENV - treating OPS_MANAGER as off" >&2
  exit 0
fi
mode="$(grep -E '^[[:space:]]*(export[[:space:]]+)?OPS_MANAGER=' "$API_ENV" | tail -n 1 | cut -d= -f2-)"
mode="${mode%%#*}"; mode="${mode//[[:space:]]/}"; mode="${mode//\"/}"; mode="${mode//\'/}"
mode="${mode,,}"
[[ "$mode" == observe || "$mode" == on ]] || exit 0

now="$(date +%s)"
problems=()

# --- heartbeat --------------------------------------------------------------
# `timeout`: a hung docker/database must not wedge the oneshot (unit also has TimeoutStartSec).
if age="$(timeout "$DB_TIMEOUT_S" docker exec "$PG_CONTAINER" psql -U "$PG_USER" -d "$PG_DB" -tA \
  -c "select extract(epoch from now() - at) from ops_heartbeat where id='ops-manager'" 2>/dev/null)"; then
  age="${age//[[:space:]]/}"; age="${age%%.*}"
  if [[ -z "$age" ]]; then
    problems+=("ops-manager heartbeat missing (no ops_heartbeat row)")
  elif [[ ! "$age" =~ ^-?[0-9]+$ ]]; then
    problems+=("ops-manager heartbeat unreadable (psql returned a non-number)")
  elif (( age > HEARTBEAT_MAX_S )); then
    problems+=("ops-manager heartbeat ${age} s old (> ${HEARTBEAT_MAX_S} s)")
  fi
else
  problems+=("database unreachable (docker exec psql failed or timed out after ${DB_TIMEOUT_S} s)")
fi

# --- disk -------------------------------------------------------------------
avail="$(df -B1 --output=avail "$DISK_PATH" 2>/dev/null | tail -n 1)"; avail="${avail//[[:space:]]/}"
if [[ ! "$avail" =~ ^[0-9]+$ ]]; then
  problems+=("disk free on $DISK_PATH unreadable")
elif (( avail < DISK_MIN_BYTES )); then
  problems+=("disk free on $DISK_PATH $((avail / 1024 / 1024)) MB (< 2048 MB)")
fi

# --- backup -----------------------------------------------------------------
newest="$(ls -1t "$BACKUP_DIR"/grw-*.dump 2>/dev/null | head -n 1)"
if [[ -z "$newest" ]]; then
  problems+=("no backup dump in $BACKUP_DIR")
else
  mtime="$(stat -c %Y "$newest" 2>/dev/null)"
  if [[ ! "$mtime" =~ ^[0-9]+$ ]]; then
    problems+=("cannot read the age of last backup $(basename "$newest")")
  elif bage=$(( now - mtime )); (( bage > BACKUP_MAX_S )); then
    problems+=("last backup $(basename "$newest") is $((bage / 3600)) h old (> 26 h)")
  fi
fi

(( ${#problems[@]} == 0 )) && exit 0

# --- rate limit -------------------------------------------------------------
last="$(cat "$STATE_FILE" 2>/dev/null)"; last="${last//[[:space:]]/}"
# A last-page time in the future (clock stepped back) does not suppress.
if [[ "$last" =~ ^[0-9]+$ ]] && (( now >= last && now - last < PAGE_EVERY_S )); then
  exit 0
fi

# --- page -------------------------------------------------------------------
if [[ -z "${TELEGRAM_ALERT_BOT_TOKEN:-}" || -z "${TELEGRAM_ALERT_CHAT_ID:-}" ]]; then
  echo "ops-watchdog: page due but TELEGRAM_ALERT_BOT_TOKEN/CHAT_ID not set: ${problems[*]}" >&2
  exit 1
fi
text="GrW OPS WATCHDOG"
for p in "${problems[@]}"; do text+=$'\n'"- $p"; done
# printf is a shell builtin: the token reaches curl's stdin only, never a process argv.
if printf 'url = https://api.telegram.org/bot%s/sendMessage\n' "$TELEGRAM_ALERT_BOT_TOKEN" \
  | curl -fsS -m 10 -K - --data-urlencode "chat_id=${TELEGRAM_ALERT_CHAT_ID}" \
      --data-urlencode "text=${text}" >/dev/null; then
  echo "ops-watchdog: paged: ${problems[*]}"
  tmp="$STATE_FILE.tmp.$$"
  if mkdir -p "$(dirname "$STATE_FILE")" 2>/dev/null && echo "$now" > "$tmp" 2>/dev/null \
    && mv -f "$tmp" "$STATE_FILE" 2>/dev/null; then
    exit 0
  fi
  rm -f "$tmp" 2>/dev/null
  echo "ops-watchdog: paged but could not write $STATE_FILE - rate limit will not hold" >&2
  exit 1
fi
echo "ops-watchdog: Telegram send FAILED: ${problems[*]}" >&2
exit 1
