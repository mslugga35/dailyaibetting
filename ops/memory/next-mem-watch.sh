#!/usr/bin/env bash
# HIOP memory-growth watch for the Next.js servers on Hetzner (PROPOSAL: not installed; needs Muse + owner).
# Not a service: one short run from root's crontab, e.g.
#   */15 * * * * /root/hiop/bin/next-mem-watch.sh >> /root/hiop/state/next-mem-watch.log 2>&1
# For each port it finds the LISTENING process (the real next-server, not the `npm start` wrapper PM2 watches),
# records RSS+swap, and alerts through the existing /root/hiop/bin/hiop-alert.sh when
#   (a) RSS+swap is over MEM_LIMIT_MB, or
#   (b) it grew more than GROWTH_MB over the last WINDOW_H hours without a restart (a leak signature).
# One alert per port per condition per 6 h (stamp files). Never restarts anything itself.
set -uo pipefail
PORTS="${NEXT_MEM_PORTS:-3103}"          # e.g. "3103 3104 3105 3107"
MEM_LIMIT_MB="${MEM_LIMIT_MB:-600}"
GROWTH_MB="${GROWTH_MB:-150}"
WINDOW_H="${WINDOW_H:-6}"
STATE="${NEXT_MEM_STATE:-/root/hiop/state/next-mem}"
ALERT="${HIOP_ALERT:-/root/hiop/bin/hiop-alert.sh}"
mkdir -p "$STATE"; chmod 700 "$STATE"
now=$(date +%s)

alert_once() { # key message
  local stamp="$STATE/alert-$1"
  if [ -f "$stamp" ] && [ $(( now - $(stat -c %Y "$stamp") )) -lt 21600 ]; then return; fi
  touch "$stamp"; "$ALERT" "$2" || echo "alert failed: $2"
}

for port in $PORTS; do
  pid=$(ss -ltnpH "sport = :$port" | grep -o 'pid=[0-9]*' | head -1 | cut -d= -f2)
  if [ -z "$pid" ]; then echo "$(date -Is) port=$port no listener"; continue; fi
  rss=$(awk '/^VmRSS:/{print $2}' "/proc/$pid/status"); swp=$(awk '/^VmSwap:/{print $2}' "/proc/$pid/status")
  mb=$(( (rss + swp) / 1024 ))
  start=$(stat -c %Y "/proc/$pid")
  hist="$STATE/port-$port.csv"
  echo "$now,$pid,$mb" >> "$hist"
  tail -n 200 "$hist" > "$hist.tmp" && mv "$hist.tmp" "$hist"
  echo "$(date -Is) port=$port pid=$pid rss+swap=${mb}MB"
  if [ "$mb" -gt "$MEM_LIMIT_MB" ]; then
    alert_once "$port-limit" "HIOP memory: :$port (pid $pid) uses ${mb} MB RAM+swap, over ${MEM_LIMIT_MB} MB. Check for a leak before restarting."
  fi
  # oldest sample of THIS pid inside the window
  old=$(awk -F, -v p="$pid" -v t=$(( now - WINDOW_H * 3600 )) '$2==p && $1>=t {print $3; exit}' "$hist")
  first=$(awk -F, -v p="$pid" -v t=$(( now - WINDOW_H * 3600 )) '$2==p && $1>=t {print $1; exit}' "$hist")
  if [ -n "$old" ] && [ $(( now - first )) -ge $(( WINDOW_H * 3600 - 1800 )) ] && [ $(( mb - old )) -gt "$GROWTH_MB" ] && [ "$start" -lt "$first" ]; then
    alert_once "$port-growth" "HIOP memory: :$port (pid $pid) grew $(( mb - old )) MB in ${WINDOW_H} h without a restart (now ${mb} MB). Likely leak."
  fi
done
