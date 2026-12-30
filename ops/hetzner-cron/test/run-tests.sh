#!/usr/bin/env bash
# Local validation of the DailyAI scheduler (run on Linux / WSL, never on the server):
#   bash ops/hetzner-cron/test/run-tests.sh
# Exercises the REAL dailyai-job.sh against a mock app + Telegram, the timer schedules
# across DST (systemd-analyze), unit-file syntax, and install/uninstall in a scratch root.
set -uo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
SRC="$(cd "$HERE/.." && pwd)"
JOBSH="$SRC/dailyai-job.sh"
PASS=0; FAIL=0
ok()   { PASS=$((PASS+1)); echo "  ok   $*"; }
bad()  { FAIL=$((FAIL+1)); echo "  FAIL $*"; }
check() { local d="$1"; shift; if "$@"; then ok "$d"; else bad "$d"; fi; }

T="$(mktemp -d /tmp/dailyai-cron-test.XXXXXX)"
PORT=$(( 20000 + RANDOM % 20000 ))
SECRET='harness-cron-secret-7f3a'
TG_TOKEN='123456:harnessTokenNeverReal'
cleanup() { kill "$MOCK" 2>/dev/null; wait "$MOCK" 2>/dev/null; rm -rf -- "${T:?}"; }
trap cleanup EXIT

printf 'CRON_SECRET="%s"\nOTHER=x\n' "$SECRET" > "$T/app.env"
printf 'TELEGRAM_BOT_TOKEN=%s\nTELEGRAM_ALLOWED_USERS=42,43\n' "$TG_TOKEN" > "$T/alert.env"
echo '{}' > "$T/config.json"
: > "$T/req.jsonl"
python3 "$HERE/mock_server.py" "$PORT" "$T/config.json" "$T/req.jsonl" &
MOCK=$!
for _ in $(seq 1 50); do curl -s -o /dev/null "http://127.0.0.1:$PORT/" && break; sleep 0.1; done

export DAILYAI_ENV_FILE="$T/app.env" DAILYAI_BASE_URL="http://127.0.0.1:$PORT" \
  DAILYAI_STATE_DIR="$T/state" DAILYAI_LOG_DIR="$T/log" DAILYAI_LOCK_DIR="$T/lock" \
  DAILYAI_PAID_FLAG="$T/paid.enabled" DAILYAI_ALERT_ENV="$T/alert.env" \
  DAILYAI_TELEGRAM_API="http://127.0.0.1:$PORT" \
  DAILYAI_RECHECK_S=0 DAILYAI_CHECK_SETTLE_S=0 DAILYAI_CHECK_LOCK_WAIT_S=1

reset() { curl -s -o /dev/null -m 2 "http://127.0.0.1:$PORT/__reset"; : > "$T/req.jsonl"; rm -rf -- "${T:?}/state" "${T:?}/log"; rm -f -- "$T/paid.enabled"; echo "${1:-{\}}" > "$T/config.json"; }
count() { python3 -c 'import json,sys; print(sum(1 for l in open(sys.argv[1]) if json.loads(l)["path"]==sys.argv[2]))' "$T/req.jsonl" "$1"; }
alerts() { python3 -c 'import json,sys; print(sum(1 for l in open(sys.argv[1]) if json.loads(l)["path"].endswith("/sendMessage")))' "$T/req.jsonl"; }
run() { bash "$JOBSH" "$@" > "$T/out.txt" 2>&1; echo $?; }
BUDGET_OK='"/api/cron/openrouter-budget": {"status":200,"body":{"success":true,"allowed":true,"pct":12.5,"usedMonthUsd":2.5,"budgetUsd":20}}'

echo "== runner behaviour"
reset '{"/api/cron/grade-picks": {"status":200,"body":{"success":true,"message":"Graded 0 consensus + 3 AI picks"}}}'
check "grade-picks success exits 0"              [ "$(run grade-picks)" = 0 ]
check "exactly one request to the route"          [ "$(count /api/cron/grade-picks)" = 1 ]
check "sends Authorization: Bearer CRON_SECRET"    python3 -c 'import json,sys; r=[json.loads(l) for l in open(sys.argv[1])]; sys.exit(0 if r and r[0]["auth"]=="Bearer "+sys.argv[2] else 1)' "$T/req.jsonl" "$SECRET"
check "OK line logged with response"             grep -q 'OK (HTTP 200' "$T/log/grade-picks.log"
check "secret never written to the log"          bash -c "! grep -rq '$SECRET' '$T/log'"
check "grading is free: no budget check"          [ "$(count /api/cron/openrouter-budget)" = 0 ]

reset '{"/api/cron/grade-picks": {"status":500,"body":{"success":false,"error":"boom"}}}'
check "HTTP 500 exits non-zero"                  [ "$(run grade-picks)" = 1 ]
check "failure alerted to Telegram once"         [ "$(alerts)" = 1 ]
check "alert goes to first allowed chat id"      python3 -c 'import json,sys; r=[json.loads(l) for l in open(sys.argv[1]) if json.loads(l)["path"].endswith("/sendMessage")]; sys.exit(0 if r[0]["form"]["chat_id"]=="42" and "FAILED (HTTP 500" in r[0]["form"]["text"] else 1)' "$T/req.jsonl"
check "failure logged"                           grep -q 'ALERT: FAILED (HTTP 500' "$T/log/grade-picks.log"

reset '{"/api/cron/grade-picks": {"status":200,"body":{"success":false,"error":"partial"}}}'
check "HTTP 200 with success:false is a failure" [ "$(run grade-picks)" = 1 ]

reset; kill "$MOCK"; wait "$MOCK" 2>/dev/null
check "app down (no response) exits non-zero"    [ "$(run grade-picks)" = 1 ]
check "logged as HTTP 000"                       grep -q 'FAILED (HTTP 000' "$T/log/grade-picks.log"
python3 "$HERE/mock_server.py" "$PORT" "$T/config.json" "$T/req.jsonl" & MOCK=$!
for _ in $(seq 1 50); do curl -s -o /dev/null "http://127.0.0.1:$PORT/" && break; sleep 0.1; done

reset '{"/api/cron/grade-picks": {"status":200,"body":{"success":true},"delay":5}}'
DAILYAI_TIMEOUT=2 bash "$JOBSH" grade-picks > /dev/null 2>&1; rc=$?
check "hung app is cut off by the timeout (exit 1)" [ "$rc" = 1 ]

echo "== no overlap"
reset '{"/api/cron/grade-picks": {"status":200,"body":{"success":true},"delay":3}}'
bash "$JOBSH" grade-picks > "$T/first.txt" 2>&1 & FIRST=$!
sleep 1
check "second run while first is active exits 0"  [ "$(run grade-picks)" = 0 ]
check "and says it skipped"                       grep -q 'previous run still active' "$T/out.txt"
check "secret not on any process command line"    bash -c "! ps -eo args | grep -v grep | grep -q '$SECRET'"
wait "$FIRST"
check "only one request reached the app"          [ "$(count /api/cron/grade-picks)" = 1 ]

echo "== paid-job gates"
reset "{$BUDGET_OK, \"/api/cron/ai-picks\": {\"status\":200,\"body\":{\"success\":true,\"message\":\"Generated 9 AI picks\"}}}"
check "paid job without the flag exits 0"         [ "$(run ai-picks)" = 0 ]
check "... and calls nothing at all"              [ "$(wc -l < "$T/req.jsonl")" = 0 ]
check "... and logs why"                          grep -q 'paid jobs disabled' "$T/log/ai-picks.log"

touch "$T/paid.enabled"
check "with flag + budget headroom: runs"         [ "$(run ai-picks)" = 0 ]
check "budget checked before the job (and re-read after for the cost)" python3 -c 'import json,sys; p=[json.loads(l)["path"] for l in open(sys.argv[1])]; sys.exit(0 if p==["/api/cron/openrouter-budget","/api/cron/ai-picks","/api/cron/openrouter-budget"] else 1)' "$T/req.jsonl"
check "per-job cost row written"                  python3 -c 'import sys; r=open(sys.argv[1]).read().strip().split(","); sys.exit(0 if len(r)==6 and r[1]=="ai-picks" and r[2]=="0.0000" and r[3]=="2.5" and r[4]=="20" and r[5]=="200" else 1)' "$T/state/ai-cost.csv"
check "cost logged"                               grep -q 'AI cost this run: \$0.0000' "$T/log/ai-picks.log"
check "success stamped with today's ET date"      [ "$(cat "$T/state/ai-picks.last-success")" = "$(TZ=America/New_York date +%F)" ]
check "second run same ET day is skipped"         [ "$(run ai-picks)" = 0 ]
check "... with no extra request"                 [ "$(count /api/cron/ai-picks)" = 1 ]
check "--force runs it again"                     [ "$(run ai-picks --force)" = 0 ]
check "... one more request"                      [ "$(count /api/cron/ai-picks)" = 2 ]

reset '{"/api/cron/openrouter-budget": {"status":503,"body":{"success":false,"allowed":false,"error":"AI_MONTHLY_BUDGET_USD is not configured"}}, "/api/cron/daily-ai-picks": {"status":200,"body":{"success":true}}}'
touch "$T/paid.enabled"
check "budget unconfirmable: exits 1"             [ "$(run daily-report)" = 1 ]
check "... the paid route is never called"        [ "$(count /api/cron/daily-ai-picks)" = 0 ]
check "... and it is alerted"                     [ "$(alerts)" = 1 ]

reset '{"/api/cron/openrouter-budget": {"status":200,"body":{"success":true,"allowed":false,"pct":100.4,"usedMonthUsd":20.08,"budgetUsd":20}}, "/api/cron/daily-ai-picks": {"status":200,"body":{"success":true}}}'
touch "$T/paid.enabled"
check "budget exhausted: exits 1, route not called" bash -c "[ \"\$(bash '$JOBSH' daily-report >/dev/null 2>&1; echo \$?)\" = 1 ] && [ \"\$(grep -c daily-ai-picks '$T/req.jsonl')\" = 0 ]"

reset '{"/api/cron/openrouter-budget": {"status":200,"body":{"success":true,"allowed":"yes","pct":1}}, "/api/cron/daily-ai-picks": {"status":200,"body":{"success":true}}}'
touch "$T/paid.enabled"
check "malformed budget answer fails closed"      [ "$(run daily-report)" = 1 ]
check "... route not called"                      [ "$(count /api/cron/daily-ai-picks)" = 0 ]

reset '{"/api/cron/openrouter-budget": {"status":200,"body":{"success":true,"allowed":true,"pct":85,"usedMonthUsd":17,"budgetUsd":20}}, "/api/cron/daily-ai-picks": {"status":200,"body":{"success":true}}, "/api/cron/ai-picks": {"status":200,"body":{"success":true}}}'
touch "$T/paid.enabled"
run daily-report > /dev/null
check "85% spend: one 75% alert"                  [ "$(alerts)" = 1 ]
check "... says which threshold"                  grep -q 'passed 75%' "$T/log/daily-report.log"
run ai-picks > /dev/null
check "... not repeated the same month"           [ "$(alerts)" = 1 ]
check "... jobs still run under the cap"          [ "$(count /api/cron/ai-picks)" = 1 ]

reset '{"/api/cron/openrouter-budget": {"status":200,"body":{"success":true,"allowed":true,"pct":95,"usedMonthUsd":9.5,"budgetUsd":10}}, "/api/cron/ai-picks": {"status":200,"body":{"success":true}}}'
touch "$T/paid.enabled"
run ai-picks > /dev/null
check "95% spend: one 90% alert"                  bash -c "[ \"\$(python3 -c 'import json,sys; print(sum(1 for l in open(sys.argv[1]) if json.loads(l)[\"path\"].endswith(\"/sendMessage\")))' '$T/req.jsonl')\" = 1 ] && grep -q 'passed 90%' '$T/log/ai-picks.log'"
# Realistic crossing: the app allows the run at 95% (allowed = used < cap), the run itself pushes spend
# over the cap, and the post-run re-read is what reports 100% (the next pre-run check would refuse).
reset '{"/api/cron/openrouter-budget": {"seq":[{"status":200,"body":{"success":true,"allowed":true,"pct":95,"usedMonthUsd":9.5,"budgetUsd":10}},{"status":200,"body":{"success":true,"allowed":false,"pct":100.2,"usedMonthUsd":10.02,"budgetUsd":10}}]}, "/api/cron/ai-picks": {"status":200,"body":{"success":true}}}'
touch "$T/paid.enabled"
check "run that crosses the cap exits 0"          [ "$(run ai-picks)" = 0 ]
check "... post-run 100% alert"                   grep -q 'passed 100%: 100.2%' "$T/log/ai-picks.log"
check "... plus the pre-run 90% alert (2 total)"  [ "$(alerts)" = 2 ]
check "... real cost recorded (0.5200)"           grep -q ',ai-picks,0.5200,10.02,10,200$' "$T/state/ai-cost.csv"

reset '{"/api/cron/openrouter-budget": {"seq":[{"status":200,"body":{"success":true,"allowed":true,"pct":12.5,"usedMonthUsd":2.5,"budgetUsd":20}},{"status":200,"body":{"success":true,"allowed":true,"pct":13.1,"usedMonthUsd":2.62,"budgetUsd":20}}]}, "/api/cron/daily-ai-picks": {"status":200,"body":{"success":true}}}'
touch "$T/paid.enabled"
check "normal run exits 0"                        [ "$(run daily-report)" = 0 ]
check "... nonzero cost computed (0.1200)"        grep -q ',daily-report,0.1200,2.62,20,200$' "$T/state/ai-cost.csv"
check "... no alert under 50%"                    [ "$(alerts)" = 0 ]

reset '{"/api/cron/openrouter-budget": {"seq":[{"status":200,"body":{"success":true,"allowed":true,"pct":12.5,"usedMonthUsd":2.5,"budgetUsd":20}},{"status":503,"body":{"success":false,"error":"ledger busy"}}]}, "/api/cron/ai-picks": {"status":200,"body":{"success":true}}}'
touch "$T/paid.enabled"
check "cost re-read fails: job still exits 0"     [ "$(run ai-picks)" = 0 ]
check "... success still stamped"                 [ "$(cat "$T/state/ai-picks.last-success")" = "$(TZ=America/New_York date +%F)" ]
check "... row has ? and the route's 200"         grep -q ',ai-picks,?,?,20,200$' "$T/state/ai-cost.csv"
check "... no alert from the failed re-read"      [ "$(alerts)" = 0 ]

reset '{"/api/cron/openrouter-budget": {"seq":[{"status":200,"body":{"success":true,"allowed":true,"pct":12.5,"usedMonthUsd":2.5,"budgetUsd":20}},{"status":503,"body":{}}]}, "/api/cron/ai-picks": {"status":200,"body":{"success":true,"skipped":true}}}'
touch "$T/paid.enabled"
check "skipped run + failed re-read: exits 0"     [ "$(run ai-picks)" = 0 ]
check "... still NOT stamped (route body intact)" [ ! -f "$T/state/ai-picks.last-success" ]

reset "{$BUDGET_OK, \"/api/cron/ai-picks\": {\"status\":500,\"body\":{\"success\":false,\"error\":\"model down\"}}}"
touch "$T/paid.enabled"
check "paid route 500 still exits 1 after the cost re-read" [ "$(run ai-picks)" = 1 ]
check "... FAILED alert keeps the route's HTTP code" grep -q 'FAILED (HTTP 500' "$T/log/ai-picks.log"
check "... cost row records route_http 500"       grep -q ',ai-picks,0.0000,2.5,20,500$' "$T/state/ai-cost.csv"

reset "{$BUDGET_OK, \"/api/cron/ai-picks\": {\"status\":200,\"body\":{\"success\":true,\"skipped\":true,\"message\":\"Skipped: no expert picks\"}}}"
touch "$T/paid.enabled"
check "skipped run (no paid call) exits 0"        [ "$(run ai-picks)" = 0 ]
check "... is not stamped as today's success"     [ ! -f "$T/state/ai-picks.last-success" ]

reset "{\"/api/cron/generate-blog-recap\": {\"status\":404,\"body\":{\"success\":false,\"error\":\"No consensus picks available yet\"}}}"
check "blog-recap with no picks yet is not an error" [ "$(run blog-recap)" = 0 ]
check "... and not stamped (can run again today)" [ ! -f "$T/state/blog-recap.last-success" ]

echo "== blog-recap is a free job (data template, no model)"
reset '{"/api/cron/generate-blog-recap": {"status":200,"body":{"success":true,"slug":"x"}}}'
check "blog-recap runs without the paid flag"      [ "$(run blog-recap)" = 0 ]
check "... route called once"                      [ "$(count /api/cron/generate-blog-recap)" = 1 ]
check "... no AI budget check"                     [ "$(count /api/cron/openrouter-budget)" = 0 ]

echo "== delivery-check (site + Discord)"
TODAY="$(TZ=America/New_York date +%F)"
FULL='"/api/daily-bets": {"status":200,"body":{"success":true,"aiReport":"text","botPicks":[{"team":"X"}]}}'
reset "{$BUDGET_OK, $FULL, \"/api/cron/ai-picks\": {\"status\":200,\"body\":{\"success\":true,\"discord\":\"posted\"}}, \"/api/cron/daily-ai-picks\": {\"status\":200,\"body\":{\"success\":true,\"discord\":\"posted\"}}}"
touch "$T/paid.enabled"; run ai-picks > /dev/null; run daily-report > /dev/null
check "both channels delivered: exits 0"          [ "$(run delivery-check)" = 0 ]
check "... no alert"                              [ "$(alerts)" = 0 ]
reset "{$BUDGET_OK, $FULL, \"/api/cron/ai-picks\": {\"status\":200,\"body\":{\"success\":true,\"discord\":\"not_configured\"}}, \"/api/cron/daily-ai-picks\": {\"status\":200,\"body\":{\"success\":true,\"discord\":\"failed\"}}}"
touch "$T/paid.enabled"; run ai-picks > /dev/null; run daily-report > /dev/null
check "refused Discord post: exits 1"             [ "$(run delivery-check)" = 1 ]
check "... one alert"                             [ "$(alerts)" = 1 ]
check "... naming only that channel, with the cause" grep -q "ALERT: NOT DELIVERED for $TODAY: daily report on Discord (Discord refused the post)\$" "$T/log/delivery-check.log"
check "... after one re-check (two site reads)"      [ "$(count /api/daily-bets)" = 2 ]
check "... the paid job is not re-run"            [ "$(run ai-picks)$(count /api/cron/ai-picks)" = 01 ]
reset '{"/api/daily-bets": {"status":200,"body":{"success":true,"aiReport":null,"botPicks":[]}}}'
check "paid flag missing (silent skip) still pages" [ "$(run ai-picks)$(run delivery-check)" = 01 ]
check "... names all three missing deliveries"   grep -q 'daily report on the site, AI picks on the site, daily report on Discord (job did not post today)$' "$T/log/delivery-check.log"
reset "{$FULL}"; mkdir -p "$T/state"
echo 2020-01-01 > "$T/state/daily-report.discord-ok"
check "an old Discord stamp does not count"       [ "$(run delivery-check)" = 1 ]
reset '{"/api/daily-bets": {"status":500,"body":{"success":false}}}'
check "site API down: exits 1 and alerts"         [ "$(run delivery-check)$(alerts)" = 11 ]

echo "== delivery-check round 1 (review sqbmyg)"
POSTED="\"/api/cron/ai-picks\": {\"status\":200,\"body\":{\"success\":true,\"discord\":\"posted\"}}, \"/api/cron/daily-ai-picks\": {\"status\":200,\"body\":{\"success\":true,\"discord\":\"posted\"}}"
# MAJOR 1: a database read error is reported as UNKNOWN, not as "not on the site".
reset "{$BUDGET_OK, $POSTED, \"/api/daily-bets\": {\"status\":200,\"body\":{\"success\":true,\"aiReport\":null,\"botPicks\":[],\"degraded\":[\"aiReport\",\"botPicks\"]}}}"
touch "$T/paid.enabled"; run ai-picks > /dev/null; run daily-report > /dev/null
check "db read error twice: exits 1"                [ "$(run delivery-check)" = 1 ]
check "... diagnosis says UNKNOWN (database read failed)" grep -q 'daily report on the site UNKNOWN (database read failed), AI picks on the site UNKNOWN (database read failed)$' "$T/log/delivery-check.log"
# MAJOR 1: a blip that clears on the re-check pages nobody.
reset "{$BUDGET_OK, $POSTED, \"/api/daily-bets\": {\"seq\": [{\"status\":200,\"body\":{\"success\":true,\"aiReport\":null,\"botPicks\":[],\"degraded\":[\"aiReport\"]}}, {\"status\":200,\"body\":{\"success\":true,\"aiReport\":\"text\",\"botPicks\":[{\"team\":\"X\"}],\"degraded\":[]}}]}}"
touch "$T/paid.enabled"; run ai-picks > /dev/null; run daily-report > /dev/null
check "blip cleared on re-check: exits 0"           [ "$(run delivery-check)" = 0 ]
check "... no alert"                                [ "$(alerts)" = 0 ]
check "... the first miss is logged"                grep -q 'first check: .*re-checking' "$T/log/delivery-check.log"
# MODERATE: a job that reported "skipped" (no slate) is not expected.
reset "{$BUDGET_OK, \"/api/cron/ai-picks\": {\"status\":200,\"body\":{\"success\":true,\"skipped\":true}}, \"/api/cron/daily-ai-picks\": {\"status\":200,\"body\":{\"success\":true,\"discord\":\"posted\"}}, \"/api/daily-bets\": {\"status\":200,\"body\":{\"success\":true,\"aiReport\":\"text\",\"botPicks\":[]}}}"
touch "$T/paid.enabled"; run ai-picks > /dev/null; run daily-report > /dev/null
check "skipped ai-picks stamps .skipped"            [ "$(cat "$T/state/ai-picks.skipped")" = "$TODAY" ]
check "no-slate day: exits 0, no alert"             [ "$(run delivery-check)$(alerts)" = 00 ]
check "... and says what was not expected"          grep -q 'skipped today, not expected: ai-picks' "$T/log/delivery-check.log"
# A later successful run the same day makes the job expected again.
echo "$TODAY" > "$T/state/ai-picks.last-success"
check "skipped then succeeded: expected again (exits 1)" [ "$(run delivery-check)" = 1 ]
# Discord webhook missing is named as such.
reset "{$BUDGET_OK, $FULL, \"/api/cron/ai-picks\": {\"status\":200,\"body\":{\"success\":true,\"discord\":\"posted\"}}, \"/api/cron/daily-ai-picks\": {\"status\":200,\"body\":{\"success\":true,\"discord\":\"not_configured\"}}}"
touch "$T/paid.enabled"; run ai-picks > /dev/null; run daily-report > /dev/null
check "webhook not configured: exits 1 with that cause" bash -c "[ \"\$(bash '$JOBSH' delivery-check >/dev/null 2>&1; echo \$?)\" = 1 ] && grep -q 'daily report on Discord (webhook not configured)' '$T/log/delivery-check.log'"
# AI picks are website only (owner 2026-12-12): no Discord post is fine, missing from the site still pages.
reset "{$BUDGET_OK, $FULL, \"/api/cron/ai-picks\": {\"status\":200,\"body\":{\"success\":true,\"discord\":\"not_configured\"}}, \"/api/cron/daily-ai-picks\": {\"status\":200,\"body\":{\"success\":true,\"discord\":\"posted\"}}}"
touch "$T/paid.enabled"; run ai-picks > /dev/null; run daily-report > /dev/null
check "AI picks without Discord: exits 0, no alert" [ "$(run delivery-check)$(alerts)" = 00 ]
reset "{$BUDGET_OK, $POSTED, \"/api/daily-bets\": {\"status\":200,\"body\":{\"success\":true,\"aiReport\":\"text\",\"botPicks\":[]}}}"
touch "$T/paid.enabled"; run ai-picks > /dev/null; run daily-report > /dev/null
check "AI picks missing from the site: exits 1"     [ "$(run delivery-check)" = 1 ]
check "... naming only the site"                    grep -q "ALERT: NOT DELIVERED for $TODAY: AI picks on the site\$" "$T/log/delivery-check.log"
# MODERATE: a catch-up start waits for the paid-job lock instead of checking mid-run.
reset "{$FULL}"; mkdir -p "$T/state" "$T/lock"; echo "$TODAY" > "$T/state/ai-picks.discord-ok"; echo "$TODAY" > "$T/state/daily-report.discord-ok"
( exec 8>"$T/lock/dailyai-cron-paid.lock"; flock 8; sleep 2 ) & HOLD=$!
sleep 0.3
S0=$(date +%s); rc="$(DAILYAI_CHECK_LOCK_WAIT_S=10 run delivery-check)"; S1=$(date +%s); wait "$HOLD"
check "waits for a running paid job, then passes"   [ "$rc" = 0 ] && [ $(( S1 - S0 )) -ge 1 ]

echo "== config errors"
reset '{"/api/cron/grade-picks": {"status":200,"body":{"success":true}}}'
DAILYAI_ENV_FILE="$T/missing.env" bash "$JOBSH" grade-picks > /dev/null 2>&1; rc=$?
check "missing CRON_SECRET: exit 1"              [ "$rc" = 1 ]
check "... and the app is never called"           [ "$(count /api/cron/grade-picks)" = 0 ]
printf 'CRON_SECRET=bad"secret\n' > "$T/bad.env"
DAILYAI_ENV_FILE="$T/bad.env" bash "$JOBSH" grade-picks > /dev/null 2>&1; rc=$?
check "secret with a quote is refused (no curl-config injection)" [ "$rc" = 1 ]
check "unknown job rejected (64)"                 [ "$(run nope)" = 64 ]
check "unknown option rejected (64)"              [ "$(run grade-picks --now)" = 64 ]
DAILYAI_ALERT_ENV="$T/none.env" bash "$JOBSH" grade-picks > /dev/null 2>&1
reset '{"/api/cron/grade-picks": {"status":500,"body":{}}}'
DAILYAI_ALERT_ENV="$T/none.env" bash "$JOBSH" grade-picks > /dev/null 2>&1; rc=$?
check "no alert channel: still fails + logs, no crash" bash -c "[ $rc = 1 ] && grep -q 'alert channel not configured' '$T/log/grade-picks.log'"

echo "== schedules (America/New_York, across DST)"
next_utc() { # $1 OnCalendar, $2 base time (UTC) -> next elapse in UTC
  # A non-UTC local zone makes systemd print the "(in UTC)" line; on a UTC host (CI runners) it is omitted.
  TZ=America/New_York systemd-analyze calendar --base-time="$2" "$1" 2>/dev/null | sed -n 's/.*(in UTC): //p' | head -1
}
for spec in "grade-picks|03:15:00|08:15|07:15" "ai-picks|10:05:00|15:05|14:05" "daily-report|10:20:00|15:20|14:20" "blog-recap|10,12,14,16,18:40:00|15:40|14:40" "delivery-check|11:00:00|16:00|15:00"; do
  IFS='|' read -r job t winter summer <<< "$spec"
  oncal="$(sed -n 's/^OnCalendar=//p' "$SRC/dailyai-$job.timer")"
  check "$job timer is '*-*-* $t America/New_York'" [ "$oncal" = "*-*-* $t America/New_York" ]
  w="$(next_utc "$oncal" '2027-01-10 00:00:00 UTC')"
  s="$(next_utc "$oncal" '2027-07-10 00:00:00 UTC')"
  check "$job winter (EST) fires $winter UTC [$w]" bash -c "[[ '$w' == *' $winter:00 UTC' ]]"
  check "$job summer (EDT) fires $summer UTC [$s]" bash -c "[[ '$s' == *' $summer:00 UTC' ]]"
done
recap_last="$(sed -n 's/^OnCalendar=.* .*,\([0-9]*\):40:00 .*/\1/p' "$SRC/dailyai-blog-recap.timer")"
runner_last="$(sed -n 's/^RECAP_FINAL_HOUR_ET=.*:-\([0-9]*\)}.*/\1/p' "$SRC/dailyai-job.sh")"
check "blog-recap last try [$recap_last] = the runner's final hour [$runner_last]" [ -n "$recap_last" -a "$recap_last" = "$runner_last" ]
d1="$(next_utc '*-*-* 03:15:00 America/New_York' '2027-03-14 05:00:00 UTC')"
check "grading still runs on spring-forward day 2027-03-14 [$d1]" bash -c "[[ '$d1' == 'Sun 2027-03-14 07:15:00 UTC' ]]"
d2="$(next_utc '*-*-* 03:15:00 America/New_York' '2027-11-07 04:00:00 UTC')"
check "grading runs once on fall-back day 2027-11-07 [$d2]" bash -c "[[ '$d2' == 'Sun 2027-11-07 08:15:00 UTC' ]]"

echo "== unit files (systemd-analyze verify)"
mkdir -p "$T/units"
sed "s#/usr/local/lib/dailyai-cron/dailyai-job.sh#$JOBSH#" "$SRC/dailyai-cron@.service" > "$T/units/dailyai-cron@.service"; chmod 644 "$T/units/dailyai-cron@.service"
for f in "$SRC"/dailyai-*.timer; do install -m 644 "$f" "$T/units/"; done
# Only our units' findings count: verify also lints the host's own units (e.g. CI runner warnings about
# walinuxagent/xfs_scrub), which say nothing about these files. Every finding about ours names a dailyai unit.
out="$(cd "$T/units" && SYSTEMD_UNIT_PATH="$T/units:" systemd-analyze verify --man=no ./*.timer 'dailyai-cron@grade-picks.service' 2>&1 | grep -i 'dailyai' || true)"
check "systemd-analyze verify: no errors [${out:-clean}]" [ -z "$out" ]

echo "== install / uninstall (scratch root, fake systemctl)"
R="$T/root"; mkdir -p "$R"
printf '#!/bin/sh\necho "$*" >> %s\n' "$T/systemctl.log" > "$T/systemctl"; chmod +x "$T/systemctl"
DAILYAI_ROOT="$R" SYSTEMCTL="$T/systemctl" bash "$SRC/install.sh" grade-picks > /dev/null
check "runner installed 0755"                     [ "$(stat -c %a "$R/usr/local/lib/dailyai-cron/dailyai-job.sh")" = 755 ]
check "service + 5 timers installed"              [ "$(ls "$R/etc/systemd/system" | wc -l)" = 6 ]
check "only grade-picks enabled"                  bash -c "[ \"\$(grep -c 'enable --now' '$T/systemctl.log')\" = 1 ] && grep -q 'enable --now dailyai-grade-picks.timer' '$T/systemctl.log'"
check "paid flag NOT created by install"          [ ! -e "$R/etc/dailyai-cron/paid-jobs.enabled" ]
check "install rejects an unknown job"            bash -c "! DAILYAI_ROOT='$R' SYSTEMCTL='$T/systemctl' bash '$SRC/install.sh' grade-picks bogus >/dev/null 2>&1"
mkdir -p "$R/var/log/dailyai-cron" && echo keep > "$R/var/log/dailyai-cron/grade-picks.log"
touch "$R/etc/dailyai-cron/paid-jobs.enabled"
: > "$T/systemctl.log"
DAILYAI_ROOT="$R" SYSTEMCTL="$T/systemctl" bash "$SRC/uninstall.sh" > /dev/null
check "uninstall disables all 5 timers"           [ "$(grep -c 'disable --now dailyai-' "$T/systemctl.log")" = 5 ]
check "uninstall removes units + runner + flag"   bash -c "[ -z \"\$(ls -A '$R/etc/systemd/system')\" ] && [ ! -e '$R/usr/local/lib/dailyai-cron' ] && [ ! -e '$R/etc/dailyai-cron' ]"
check "uninstall keeps logs by default"           [ -f "$R/var/log/dailyai-cron/grade-picks.log" ]
DAILYAI_ROOT="$R" SYSTEMCTL="$T/systemctl" bash "$SRC/uninstall.sh" --purge > /dev/null
check "--purge removes logs"                      [ ! -e "$R/var/log/dailyai-cron" ]
check "uninstall is re-runnable (idempotent)"     bash -c "DAILYAI_ROOT='$R' SYSTEMCTL='$T/systemctl' bash '$SRC/uninstall.sh' >/dev/null"

echo
echo "scheduler validation: $PASS passed, $FAIL failed"
[ "$FAIL" = 0 ]
