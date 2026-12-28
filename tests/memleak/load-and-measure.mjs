// HIOP memleak harness: start mock Supabase + `next start` under --inspect, drive the routes production serves
// most (consensus/daily-bets APIs + key pages), and after each round force a full GC through the inspector and
// record heapUsed and RSS. At the end, count live GoTrueClient / SupabaseClient objects in a heap snapshot.
// Usage: node tests/memleak/load-and-measure.mjs <label> [rounds=8] [reqsPerRound=400]
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const label = process.argv[2] || 'run';
const ROUNDS = Number(process.argv[3] || 8);
const PER = Number(process.argv[4] || 400);
const PORT = 3999, INSPECT = 9339, MOCK = 54399;
const ROUTES = ['/api/consensus', '/api/daily-bets', '/api/consensus', '/api/picks', '/', '/consensus', '/results', '/stats', '/blog/does-not-exist', '/api/results'];
const out = path.resolve('..', `memleak-${label}.csv`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const mock = spawn(process.execPath, ['tests/memleak/mock-supabase.mjs', String(MOCK)], { stdio: 'ignore' });
const app = spawn(process.execPath, [`--inspect=127.0.0.1:${INSPECT}`, 'node_modules/next/dist/bin/next', 'start', '-p', String(PORT)], { stdio: ['ignore', 'ignore', 'pipe'], env: { ...process.env, NODE_ENV: 'production' } });
app.stderr.on('data', () => {});
const stop = () => { try { app.kill(); } catch {} try { mock.kill(); } catch {} };
process.on('exit', stop);

async function waitUp() {
  for (let i = 0; i < 120; i++) { try { const r = await fetch(`http://127.0.0.1:${PORT}/`); await r.arrayBuffer(); return; } catch {} await sleep(500); }
  throw new Error('app did not start');
}

let ws, seq = 0; const pending = new Map(); let chunks = [];
async function cdp(method, params = {}) {
  const id = ++seq; ws.send(JSON.stringify({ id, method, params }));
  return new Promise((res, rej) => pending.set(id, { res, rej }));
}
async function connect() {
  const list = await (await fetch(`http://127.0.0.1:${INSPECT}/json/list`)).json();
  ws = new WebSocket(list[0].webSocketDebuggerUrl);
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.method === 'HeapProfiler.addHeapSnapshotChunk') { chunks.push(m.params.chunk); return; }
    if (m.id && pending.has(m.id)) { const p = pending.get(m.id); pending.delete(m.id); m.error ? p.rej(new Error(m.error.message)) : p.res(m.result); }
  };
}
async function measure() {
  await cdp('HeapProfiler.collectGarbage'); await cdp('HeapProfiler.collectGarbage');
  const r = await cdp('Runtime.evaluate', { expression: 'JSON.stringify(process.memoryUsage())', returnByValue: true });
  return JSON.parse(r.result.value);
}
async function countObjects(names) {
  chunks = [];
  await cdp('HeapProfiler.enable');
  await cdp('HeapProfiler.takeHeapSnapshot', { reportProgress: false });
  const snap = JSON.parse(chunks.join('')); chunks = [];
  const f = snap.snapshot.meta.node_fields, nf = f.length, typeIdx = f.indexOf('type'), nameIdx = f.indexOf('name');
  const types = snap.snapshot.meta.node_types[0];
  const counts = Object.fromEntries(names.map((n) => [n, 0]));
  for (let i = 0; i < snap.nodes.length; i += nf) {
    if (types[snap.nodes[i + typeIdx]] !== 'object') continue;
    const n = snap.strings[snap.nodes[i + nameIdx]];
    if (n in counts) counts[n]++;
  }
  return counts;
}

async function round() {
  let ok = 0, fail = 0;
  const one = async (i) => { try { const r = await fetch(`http://127.0.0.1:${PORT}${ROUTES[i % ROUTES.length]}`); await r.arrayBuffer(); ok++; } catch { fail++; } };
  for (let i = 0; i < PER; i += 10) await Promise.all(Array.from({ length: 10 }, (_, k) => one(i + k)));
  return { ok, fail };
}

await waitUp(); await connect();
// warm-up so module init and route compilation are not counted as growth
await round();
const base = await measure();
const rows = [['round', 'requests', 'heapUsedMB', 'rssMB', 'externalMB']];
rows.push([0, 0, (base.heapUsed / 1048576).toFixed(1), (base.rss / 1048576).toFixed(1), (base.external / 1048576).toFixed(1)]);
console.log(`[${label}] baseline heap ${(base.heapUsed / 1048576).toFixed(1)} MB rss ${(base.rss / 1048576).toFixed(1)} MB`);
let total = 0;
for (let r = 1; r <= ROUNDS; r++) {
  const { ok, fail } = await round(); total += ok + fail;
  const m = await measure();
  rows.push([r, total, (m.heapUsed / 1048576).toFixed(1), (m.rss / 1048576).toFixed(1), (m.external / 1048576).toFixed(1)]);
  console.log(`[${label}] round ${r} reqs ${total} (fail ${fail}) heap ${(m.heapUsed / 1048576).toFixed(1)} MB rss ${(m.rss / 1048576).toFixed(1)} MB`);
}
const counts = await countObjects(['GoTrueClient', 'SupabaseClient', 'RealtimeClient', 'PostgrestClient']);
console.log(`[${label}] live objects after GC:`, JSON.stringify(counts));
fs.writeFileSync(out, rows.map((r) => r.join(',')).join('\n') + `\n# live objects ${JSON.stringify(counts)}\n`);
console.log(`[${label}] wrote ${out}`);
stop(); process.exit(0);
