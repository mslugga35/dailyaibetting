# DailyAI memory: leak fix, watch and safety net (HIOP 2026-12-02)

## Root cause (fixed in this branch)
Server code built a new supabase-js client per call (`createClient(url, key)`, 17 call sites). supabase-js defaults to
`autoRefreshToken: true`; outside a browser that starts a 30 s refresh `setInterval` that is never cleared, so every
client stays reachable forever. Measured on PC2 with the deployed commit 2cff0c4:

| Build | Heap after forced GC, 0 → 3,200 requests | Retained per request |
|---|---|---|
| before (2cff0c4) | 135 → 332 MB, linear | ~62 KB |
| after (this branch) | 109 → 106 MB, flat (10,000-request soak: 109 → 107 MB) | ~0 |

Fix: every server client passes `{ auth: SERVER_AUTH }` (`src/lib/supabase/server-auth.ts`).
`tests/security/supabase-server-clients.test.mjs` fails the build on any new server `createClient` without it.
Repro tools: `tests/memleak/` (mock Supabase, `next start --inspect` load + GC + heap curve).

## Safety net 1: let PM2 see the real process (PROPOSAL, not applied)
Today PM2 runs `npm start`; the ~20 MB npm wrapper is what PM2 measures, so `max_memory_restart` can never fire
for next-server. Run Next directly, with a limit that only catches a NEW leak (normal is ~200-250 MB):

```
pm2 delete dailyaibetting   # after a dump/backup; ports and env as today
pm2 start node_modules/next/dist/bin/next --name dailyaibetting --cwd /root/apps/dailyaibetting \
  --max-memory-restart 700M -- start -p 3103
pm2 save
```
Same pattern applies to the other Next apps (3104, 3105, 3107, ...), one at a time, each verified.

## Safety net 2: memory-growth alert (PROPOSAL, not installed)
`ops/memory/next-mem-watch.sh`: a 15-minute root cron (not a service) that alerts through the existing
`/root/hiop/bin/hiop-alert.sh` when a Next server is over 600 MB RAM+swap or grew >150 MB in 6 h without a restart.
It never restarts anything.

## Rollout (needs Muse review + owner OK)
1. Merge, build off-peak on Hetzner (memory-capped), `pm2 restart dailyaibetting`. Expected: ~1 GB freed at once
   (the current process holds ~816 MB RSS + ~240 MB swap).
2. Watch RSS for 48 h (the watch script, or `grep VmRSS /proc/<pid>/status`): expect flat ~200-250 MB.
3. Then safety net 1, then install the watch for all Next ports.
