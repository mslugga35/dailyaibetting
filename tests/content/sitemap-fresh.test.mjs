import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const src = readFileSync(new URL('../../src/app/sitemap.ts', import.meta.url), 'utf8');

test('sitemap is built on request, not frozen at build time', () => {
  assert.match(src, /^export const dynamic = 'force-dynamic';$/m);
});

test('sitemap database reads bypass the Next.js fetch cache', () => {
  assert.match(src, /createClient\(url, key, \{[\s\S]*?cache: 'no-store'[\s\S]*?\}\);/);
});
