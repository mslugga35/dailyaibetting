#!/usr/bin/env bash
# DailyAI scheduled job runner (Hetzner). One invocation = one job; systemd timers call it.
#
#   dailyai-job.sh <grade-picks|ai-picks|daily-report|blog-recap|delivery-check> [--force]
#
# Guarantees
#   - auth:      CRON_SECRET is read from the app's .env.local and sent as a Bearer
#                header through a curl config on stdin (never on a command line / in ps).
#   - no overlap: a per-job flock; paid jobs also share one lock so they never run together.
#   - once a day: a paid job that already succeeded for today's ET date is skipped
#                 (unless --force). The app is idempotent per ET day as well.
#   - paid gate:  paid jobs do nothing unless /etc/dailyai-cron/paid-jobs.enabled exists
#                 AND the app confirms AI budget headroom (/api/cron/openrouter-budget: historical path, Claude API ledger).
#                 Anything unconfirmable = no paid call (fail closed).
#   - failures:   logged to /var/log/dailyai-cron/<job>.log + the journal, alerted to the
#                 ops Telegram chat, and the unit exits non-zero (systemctl --failed).
set -uo pipefail
umask 077

JOB="${1:-}"
FORCE="${2:-}"
APP_ENV="${DAILYAI_ENV_FILE:-/root/apps/dailyaibetting/.env.local}"
BASE_URL="${DAILYAI_BASE_URL:-http://127.0.0.1:3103}"
STATE_DIR="${DAILYAI_STATE_DIR:-/var/lib/dailyai-cron}"
LOG_DIR="${DAILYAI_LOG_DIR:-/var/log/dailyai-cron}"
LOCK_DIR="${DAILYAI_LOCK_DIR:-/run/lock}"
PAID_FLAG="${DAILYAI_PAID_FLAG:-/etc/dailyai-cron/paid-jobs.enabled}"
ALERT_ENV="${DAILYAI_ALERT_ENV:-/root/.hermes/.env}"
TELEGRAM_API="${DAILYAI_TELEGRAM_API:-https://api.telegram.org}"
RECAP_FINAL_HOUR_ET="${DAILYAI_RECAP_FINAL_HOUR_ET:-18}"   # = highest hour in dailyai-blog-recap.timer (a test pins it)

case "$JOB" in
  grade-picks)  ROUTE=/api/cron/grade-picks;         PAID=0; TIMEOUT=170 ;;
  ai-picks)     ROUTE=/api/cron/ai-picks;            PAID=1; TIMEOUT=360 ;;  # model <= 240 s
  daily-report) ROUTE=/api/cron/daily-ai-picks;      PAID=1; TIMEOUT=420 ;;  # data ~60-120 s + model <= 240 s
  blog-recap)   ROUTE=/api/cron/generate-blog-recap; PAID=0; TIMEOUT=170 ;;  # data template, no model (2026-11-24)
  delivery-check) ROUTE=/api/daily-bets;             PAID=0; TIMEOUT=60 ;;   # read-only, what a Pro customer sees
  *) echo "usage: $0 <grade-picks|ai-picks|daily-report|blog-recap|delivery-check> [--force]" >&2; exit 64 ;;
esac
if [ -n "$FORCE" ] && [ "$FORCE" != "--force" ]; then echo "unknown option: $FORCE" >&2; exit 64; fi
TIMEOUT="${DAILYAI_TIMEOUT:-$TIMEOUT}"

mkdir -p "$STATE_DIR" "$LOG_DIR" "$LOCK_DIR"
LOG="$LOG_DIR/$JOB.log"
TODAY_ET="$(TZ=America/New_York date +%F)"
MONTH_UTC="$(date -u +%Y-%m)"   # the AI spend ledger counts UTC months

log() {
  local line
  line="$(date -u +%FT%TZ) [$JOB] $*"
  printf '%s\n' "$line"
  printf '%s\n' "$line" >> "$LOG"
}

# Value of NAME from a dotenv file (last wins), without surrounding quotes or CR.
envval() {
  grep -E "^$1=" "$2" 2>/dev/null | tail -n 1 | cut -d= -f2- \
    | sed -e 's/\r$//' -e "s/^[\"']//" -e "s/[\"']\$//"
}

alert() {
  log "ALERT: $1"
  local token chat
  token="$(envval TELEGRAM_BOT_TOKEN "$ALERT_ENV")"
  chat="$(envval TELEGRAM_ALLOWED_USERS "$ALERT_ENV" | cut -d, -f1)"
  if [[ ! "$token" =~ ^[0-9]+:[A-Za-z0-9_-]+$ ]] || [[ ! "$chat" =~ ^-?[0-9]+$ ]]; then
    log "alert channel not configured ($ALERT_ENV): logged only"
    return 0
  fi
  # -f: an HTTP error from Telegram counts as not delivered. Returns 1 then (callers may retry).
  if ! printf 'url = "%s/bot%s/sendMessage"\n' "$TELEGRAM_API" "$token" \
    | curl -sS -f -o /dev/null --max-time 10 -K - \
        --data-urlencode "chat_id=$chat" \
        --data-urlencode "text=DailyAI cron [$JOB]: $1"; then
    log "alert delivery failed"
    return 1
  fi
}

# One run of a job at a time: a slow run is never overlapped by the next timer or a manual run.
exec 9>"$LOCK_DIR/dailyai-cron-$JOB.lock"
if ! flock -n 9; then log "previous run still active: skipped"; exit 0; fi

if [ "$PAID" = 1 ]; then
  if [ ! -f "$PAID_FLAG" ]; then
    log "paid jobs disabled ($PAID_FLAG absent): skipped, no call made"
    exit 0
  fi
  if [ "$FORCE" != "--force" ] && [ "$(cat "$STATE_DIR/$JOB.last-success" 2>/dev/null)" = "$TODAY_ET" ]; then
    log "already succeeded for $TODAY_ET: skipped"
    exit 0
  fi
  exec 8>"$LOCK_DIR/dailyai-cron-paid.lock"
  if ! flock -w 900 8; then alert "paid-job lock busy for 15 min: not run"; exit 1; fi
fi

SECRET="$(envval CRON_SECRET "$APP_ENV")"
if [ -z "$SECRET" ]; then alert "CRON_SECRET missing from $APP_ENV: not run"; exit 1; fi
if [[ ! "$SECRET" =~ ^[A-Za-z0-9._~+/=-]+$ ]]; then alert "CRON_SECRET has unexpected characters: not run"; exit 1; fi

TMP="$(mktemp)"
trap 'rm -f -- "$TMP"' EXIT

# GET $1 with the cron bearer, timeout $2 s. Body -> $TMP, status -> $CODE (000 = no response).
call() {
  : > "$TMP"
  CODE="$(printf 'header = "Authorization: Bearer %s"\n' "$SECRET" \
    | curl -sS -K - -o "$TMP" -w '%{http_code}' --max-time "$2" "$BASE_URL$1" 2>>"$LOG")"
  [ -n "$CODE" ] || CODE=000
}

# jget KEY: top-level field of the JSON body in $TMP ("true"/"false" for booleans, "?" if absent/unparseable)
jget() {
  python3 -c 'import json,sys
try:
  v=json.load(open(sys.argv[1])).get(sys.argv[2], "?")
except Exception:
  v="?"
print(("true" if v else "false") if isinstance(v,bool) else v)' "$TMP" "$1"
}

# Owner thresholds (HIOP 2026-12-02): 50 / 75 / 90 / 100 % of the cap, once per UTC month each,
# only the highest one crossed. $1 = percent used, $2 = dollars used. A "?" percent does nothing.
budget_thresholds() {
  local t
  for t in 100 90 75 50; do
    if python3 -c 'import sys; sys.exit(0 if float(sys.argv[1]) >= float(sys.argv[2]) else 1)' "$1" "$t" 2>/dev/null; then
      if [ ! -f "$STATE_DIR/budget-alert-$MONTH_UTC-$t" ]; then
        touch "$STATE_DIR/budget-alert-$MONTH_UTC-$t"
        alert "AI (Claude API) spend passed ${t}%: ${1}% of the \$${BUDGET} monthly cap (\$${2} used, UTC month $MONTH_UTC)"
      fi
      break
    fi
  done
}

if [ "$PAID" = 1 ]; then
  call /api/cron/openrouter-budget 30
  ALLOWED="$(jget allowed)"
  PCT="$(jget pct)"
  USED="$(jget usedMonthUsd)"
  BUDGET="$(jget budgetUsd)"
  if [ "$CODE" != 200 ] || [ "$ALLOWED" != true ]; then
    alert "budget check refused (HTTP $CODE, ${PCT}% of \$${BUDGET} used): paid job NOT run. $(jget error | head -c 200)"
    exit 1
  fi
  budget_thresholds "$PCT" "$USED"
fi

# Per-job AI cost (HIOP 2026-12-02): month spend after the run minus before it. Paid jobs share one
# lock, so the difference belongs to this run. Appends to $STATE_DIR/ai-cost.csv
# (utc_time,job,cost_usd,month_total_usd,cap_usd,route_http). The re-read runs in a subshell with its
# own temp file, so the route's body ($TMP) and CODE are never touched; any failure there only
# yields "?" values. route_http 000 = the client timed out, so spend may land in the next row.
# The thresholds are checked again on the post-run total: that is the only place 100% can show,
# because the app refuses every call once spend reaches the cap.
record_cost() {
  local after cost pct
  after="$( TMP="$(mktemp)" || exit 0; call /api/cron/openrouter-budget 30; [ "$CODE" = 200 ] && jget usedMonthUsd || echo '?'; rm -f -- "$TMP" )"
  [ -n "$after" ] || after='?'
  cost="$(python3 -c 'import sys
try: print("%.4f" % max(0.0, float(sys.argv[2]) - float(sys.argv[1])))
except Exception: print("?")' "$USED" "$after")"
  pct="$(python3 -c 'import sys
try: print(round(float(sys.argv[1]) / float(sys.argv[2]) * 100, 1))
except Exception: print("?")' "$after" "$BUDGET")"
  log "AI cost this run: \$$cost (UTC month total \$$after of \$$BUDGET cap)"
  printf '%s,%s,%s,%s,%s,%s\n' "$(date -u +%FT%TZ)" "$JOB" "$cost" "$after" "$BUDGET" "$CODE" >> "$STATE_DIR/ai-cost.csv"
  budget_thresholds "$pct" "$after"
}

if [ "$JOB" = delivery-check ]; then
  # After downtime systemd starts every missed timer at once (Persistent=true). A late start waits a little, then
  # for the shared paid-job lock, so it never checks a day whose morning jobs are still catching up (review sqbmyg).
  NOW_MIN_ET=$(( 10#$(TZ=America/New_York date +%H) * 60 + 10#$(TZ=America/New_York date +%M) ))
  if [ "$NOW_MIN_ET" -gt $(( 11 * 60 + 10 )) ]; then
    log "late start (catch-up): settling ${DAILYAI_CHECK_SETTLE_S:-300}s, then waiting for paid jobs"
    sleep "${DAILYAI_CHECK_SETTLE_S:-300}"
  fi
  exec 8>"$LOCK_DIR/dailyai-cron-paid.lock"
  if flock -w "${DAILYAI_CHECK_LOCK_WAIT_S:-900}" 8; then flock -u 8; else log "paid jobs still running after the wait: checking anyway"; fi
fi

START="$(date +%s)"
call "$ROUTE" "$TIMEOUT"
DUR=$(( $(date +%s) - START ))
BODY="$(head -c 600 "$TMP" | tr '\r\n' '  ' | sed -E 's/Bearer [^ "]+/Bearer [REDACTED]/g')"
SUCCESS="$(jget success)"
if [ "$PAID" = 1 ]; then record_cost; fi

# Same-day alarm for a silent stop: report and AI picks on the site, the report also on Discord
# (owner 2026-12-02; AI picks website only since 2026-12-12). It looks at what was
# DELIVERED today, so it also catches what the jobs cannot report: a disabled timer, a missing
# paid flag, a skipped run, or a Discord post that was refused.
# Jobs that reported "skipped" today (no slate / offseason) and never succeeded later are not expected to deliver.
skipped_today() {
  local j out=""
  for j in daily-report ai-picks; do
    if [ "$(cat "$STATE_DIR/$j.skipped" 2>/dev/null)" = "$TODAY_ET" ] \
       && [ "$(cat "$STATE_DIR/$j.last-success" 2>/dev/null)" != "$TODAY_ET" ]; then out="${out:+$out,}$j"; fi
  done
  printf '%s' "$out"
}
# What is missing today, with the cause when we know it. Reads $TMP (the /api/daily-bets body).
delivery_missing() {
  local skip="$1" m j label st
  m="$(python3 -c 'import json,sys
d=json.load(open(sys.argv[1]))
skip=set(x for x in sys.argv[2].split(",") if x)
deg=set(d.get("degraded") or [])
out=[]
for job, field, label in (("daily-report","aiReport","daily report"),("ai-picks","botPicks","AI picks")):
    if job in skip: continue
    if field in deg: out.append(label+" on the site UNKNOWN (database read failed)")
    elif not d.get(field): out.append(label+" on the site")
print(", ".join(out))' "$TMP" "$skip")" || m="site check unreadable"
  # AI picks are website only (owner 2026-12-12), so only the daily report is expected on Discord.
  for j in daily-report; do
    case ",$skip," in *",$j,"*) continue ;; esac
    [ "$(cat "$STATE_DIR/$j.discord-ok" 2>/dev/null)" = "$TODAY_ET" ] && continue
    label="daily report"
    st="$(cat "$STATE_DIR/$j.discord-state" 2>/dev/null)"
    case "$st" in
      "$TODAY_ET not_configured") m="${m:+$m, }$label on Discord (webhook not configured)" ;;
      "$TODAY_ET failed")         m="${m:+$m, }$label on Discord (Discord refused the post)" ;;
      *)                          m="${m:+$m, }$label on Discord (job did not post today)" ;;
    esac
  done
  printf '%s' "$m"
}

if [ "$JOB" = delivery-check ] && [ "$CODE" = 200 ] && [ "$SUCCESS" = true ]; then
  SKIP="$(skipped_today)"
  MISSING="$(delivery_missing "$SKIP")"
  if [ -n "$MISSING" ]; then
    # One re-check before alarming (review sqbmyg): a database blip or a job finishing late must not page anyone.
    log "first check: $MISSING; re-checking in ${DAILYAI_RECHECK_S:-120}s"
    sleep "${DAILYAI_RECHECK_S:-120}"
    call "$ROUTE" "$TIMEOUT"
    if [ "$CODE" = 200 ] && [ "$(jget success)" = true ]; then
      SKIP="$(skipped_today)"; MISSING="$(delivery_missing "$SKIP")"
    else
      MISSING="site check failed on re-check (HTTP $CODE)"
    fi
  fi
  [ -n "$SKIP" ] && log "skipped today, not expected: $SKIP"
  if [ -z "$MISSING" ]; then log "OK: site (report, AI picks) and Discord (report) delivered for $TODAY_ET"; exit 0; fi
  MSG="NOT DELIVERED for $TODAY_ET: $MISSING"
  alert "$MSG" || { sleep "${DAILYAI_ALERT_RETRY_S:-30}"; alert "$MSG"; }
  exit 1
fi

if [ "$CODE" = 200 ] && [ "$SUCCESS" = true ]; then
  log "OK (HTTP 200, ${DUR}s): $BODY"
  # A skipped run (e.g. no expert picks yet) made no paid call: leave the day open for a manual retry.
  if [ "$PAID" = 1 ] && [ "$(jget skipped)" != true ]; then
    printf '%s\n' "$TODAY_ET" > "$STATE_DIR/$JOB.last-success"
    # Read by delivery-check. A refused Discord post is not retried: that would pay for the model again.
    if [ "$(jget discord)" = posted ]; then printf '%s\n' "$TODAY_ET" > "$STATE_DIR/$JOB.discord-ok"; fi
    printf '%s %s\n' "$TODAY_ET" "$(jget discord)" > "$STATE_DIR/$JOB.discord-state"
  elif [ "$PAID" = 1 ]; then
    # No slate / nothing to do today: delivery-check does not expect this job unless a later run succeeds.
    printf '%s\n' "$TODAY_ET" > "$STATE_DIR/$JOB.skipped"
  fi
  exit 0
fi
# Only the route's own "no picks yet" answer is quiet. Any other 404 (a missing route after a bad
# deploy answers with an HTML page) falls through to the FAILED alert below.
if [ "$JOB" = blog-recap ] && [ "$CODE" = 404 ] && [[ "$(jget error)" == "No consensus picks"* ]]; then
  log "no consensus picks yet: nothing to write (HTTP 404, ${DUR}s)"
  # The timer retries until 18:40 ET. If the last try still has nothing, say so once:
  # a day without a recap is never silent (11-25 and 11-27 were). Stamped only once delivered.
  HOUR_ET="$(TZ=America/New_York date +%-H)"
  if [ "$HOUR_ET" -ge "$RECAP_FINAL_HOUR_ET" ] \
     && [ "$(cat "$STATE_DIR/blog-recap.no-picks-notice" 2>/dev/null)" != "$TODAY_ET" ]; then
    MSG="no recap for $TODAY_ET: no fire consensus (3+ cappers) by the last try. Nothing failed."
    if alert "$MSG" || { sleep "${DAILYAI_ALERT_RETRY_S:-30}"; alert "$MSG"; }; then
      printf '%s\n' "$TODAY_ET" > "$STATE_DIR/blog-recap.no-picks-notice"
    fi
  fi
  exit 0
fi
alert "FAILED (HTTP $CODE, ${DUR}s): $(printf '%s' "$BODY" | head -c 300)"
exit 1
