// HIOP memleak repro: does a server-side supabase-js createClient() stay in memory after use?
// node --expose-gc tests/memleak/supabase-client-retention.mjs [n]
// No network, no credentials: a dummy URL is enough, the retention happens at construction.
import { createClient } from '@supabase/supabase-js';

const N = Number(process.argv[2] || 2000);
const URL_ = 'http://127.0.0.1:9';
const KEY = 'dummy-key-for-memleak-repro';

const settle = async () => { for (let i = 0; i < 4; i++) { global.gc(); await new Promise((r) => setTimeout(r, 50)); } };
const mb = (b) => (b / 1048576).toFixed(1);

async function run(label, opts) {
  await settle();
  const before = process.memoryUsage().heapUsed;
  const reg = new FinalizationRegistry(() => { collected++; });
  let collected = 0;
  for (let i = 0; i < N; i++) {
    const c = createClient(URL_, KEY, opts);
    reg.register(c, i);
    c.from('t'); // touch it the way a request does (no await, no network needed)
  }
  await new Promise((r) => setTimeout(r, 300)); // let async auth init run (it starts the ticker)
  await settle();
  const after = process.memoryUsage().heapUsed;
  console.log(`${label.padEnd(28)} clients=${N} heapDelta=${mb(after - before)} MB perClient=${((after - before) / N / 1024).toFixed(1)} KB collected=${collected}/${N} activeTimers=${process.getActiveResourcesInfo().filter((x) => x === 'Timeout').length}`);
}

await run('default options', undefined);
await run('autoRefreshToken:false', { auth: { autoRefreshToken: false, persistSession: false } });
process.exit(0);
