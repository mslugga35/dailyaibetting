import { createClient } from '@supabase/supabase-js';
const N = 500;
const settle = async () => { for (let i = 0; i < 4; i++) { global.gc(); await new Promise((r) => setTimeout(r, 50)); } };
async function run(label, opts) {
  await settle();
  const t0 = process.getActiveResourcesInfo().length;
  let collected = 0; const reg = new FinalizationRegistry(() => collected++);
  for (let i = 0; i < N; i++) reg.register(createClient('http://127.0.0.1:9', 'k', opts), i);
  await new Promise((r) => setTimeout(r, 300)); await settle();
  console.log(label.padEnd(34), 'collected', collected + '/' + N, 'newActiveResources', process.getActiveResourcesInfo().length - t0);
}
await run('default', undefined);
await run('persistSession:false only', { auth: { persistSession: false } });
await run('autoRefreshToken:false only', { auth: { autoRefreshToken: false } });
await run('both false', { auth: { autoRefreshToken: false, persistSession: false } });
process.exit(0);
