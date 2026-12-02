/**
 * Memory-leak guard (HIOP 2026-12-02). On the server, supabase-js `createClient()` with its default
 * `autoRefreshToken: true` starts a 30 s refresh ticker (setInterval) that is never cleared, so every client
 * built per request stays reachable forever. In production that retained ~62 KB per request and grew the
 * next-server process past 1 GB in two days.
 *
 * Rule: every `createClient(` from '@supabase/supabase-js' in server code passes SERVER_AUTH (or an explicit
 * `autoRefreshToken: false`). Browser code ('use client' files and lib/supabase/client.ts) is exempt: there the
 * ticker is wanted, and one client lives per tab.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(fileURLToPath(import.meta.url), '..', '..', '..');
const SRC = join(ROOT, 'src');
const EXEMPT = new Set(['src/lib/supabase/client.ts']);

function walk(dir, out = []) {
  for (const n of readdirSync(dir)) {
    const p = join(dir, n);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (/\.(ts|tsx|mjs|js)$/.test(n) && !/\.test\./.test(n)) out.push(p);
  }
  return out;
}

/** The argument text of each createClient( ... ) call, matched by parenthesis depth. */
function calls(text) {
  const found = [];
  const re = /\bcreateClient\s*(<[^>]*>)?\s*\(/g;
  let m;
  while ((m = re.exec(text))) {
    let depth = 1, i = re.lastIndex;
    while (i < text.length && depth) { if (text[i] === '(') depth++; else if (text[i] === ')') depth--; i++; }
    found.push({ line: text.slice(0, m.index).split('\n').length, args: text.slice(re.lastIndex, i - 1) });
  }
  return found;
}

export function offenders() {
  const bad = [];
  for (const file of walk(SRC)) {
    const rel = relative(ROOT, file).replace(/\\/g, '/');
    if (EXEMPT.has(rel)) continue;
    const text = readFileSync(file, 'utf8');
    if (!/from ['"]@supabase\/supabase-js['"]/.test(text)) continue;
    if (/^\s*['"]use client['"]/.test(text)) continue;
    for (const c of calls(text)) {
      if (!/SERVER_AUTH|autoRefreshToken:\s*false/.test(c.args)) bad.push(`${rel}:${c.line}`);
    }
  }
  return bad;
}

test('every server-side supabase-js client disables the auto-refresh ticker', () => {
  const bad = offenders();
  assert.deepEqual(bad, [], `server createClient() without SERVER_AUTH (leaks one client per call):\n  ${bad.join('\n  ')}`);
});

test('the guard detects a leaking call (self-check)', () => {
  const sample = "import { createClient } from '@supabase/supabase-js';\nconst a = createClient(u, k);\nconst b = createClient(u, k, { auth: SERVER_AUTH });\n";
  const leaking = calls(sample).filter((c) => !/SERVER_AUTH|autoRefreshToken:\s*false/.test(c.args));
  assert.equal(leaking.length, 1);
  assert.equal(leaking[0].line, 2);
});
