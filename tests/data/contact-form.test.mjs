/**
 * /api/contact. Regression for the 2026-12-03 finding: since the route was added (2026-04-03) it inserted a `site`
 * column that the shared contact_messages table does not have, so PostgREST rejected every submission (PGRST204)
 * and visitors saw "Failed to save message". The fake DB now enforces the real column list.
 */
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { setup, harness, req, body, quietly } from '../harness/helpers.mjs';

const route = await import('../../src/app/api/contact/route.ts');
const post = (payload) => quietly(() => route.POST(req('/api/contact', { method: 'POST', body: payload })));
const valid = { name: 'Test Person', email: 'Person@Example.test', message: 'Hello, I have a question about Pro.' };

beforeEach(() => setup());

test('a valid message is saved and the visitor gets success', async () => {
  const res = await post(valid);
  assert.equal(res.status, 200);
  assert.deepEqual(await body(res), { success: true });
  const rows = harness().db.dump('contact_messages');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].email, 'person@example.test');
  assert.equal(rows[0].reason, route.CONTACT_REASON);
});

test('the insert names only columns the live table has (no `site`)', async () => {
  await post(valid);
  const insert = harness().db.log.find((l) => l.table === 'contact_messages' && l.op === 'insert');
  assert.ok(insert, 'expected an insert');
  const live = ['id', 'name', 'email', 'reason', 'message', 'status', 'created_at', 'responded_at', 'notes'];
  const rows = Array.isArray(insert.rows ?? insert.values) ? (insert.rows ?? insert.values) : [insert.rows ?? insert.values ?? {}];
  for (const r of rows) for (const col of Object.keys(r || {})) assert.ok(live.includes(col), `unknown column ${col}`);
  assert.equal(harness().db.dump('contact_messages').length, 1);
});

test('the fake DB rejects an unknown column the way PostgREST does', async () => {
  const { error } = await harness().db.from('contact_messages').insert({ name: 'a', email: 'b@c.d', message: 'x', site: 'dailyaibetting' });
  assert.equal(error?.code, 'PGRST204');
});

test('no outbound call is made (n8n webhook retired)', async () => {
  process.env.N8N_CONTACT_EMAIL_WEBHOOK = 'https://example.invalid/webhook';
  try {
    await post(valid);
    assert.equal(harness().fetches.length, 0);
  } finally {
    delete process.env.N8N_CONTACT_EMAIL_WEBHOOK;
  }
  assert.doesNotMatch(readFileSync(new URL('../../src/app/api/contact/route.ts', import.meta.url), 'utf8'), /N8N_/);
});

test('a database error returns 500 and saves nothing', async () => {
  harness().db.fail({ table: 'contact_messages', op: 'insert' });
  const res = await post(valid);
  assert.equal(res.status, 500);
  assert.equal(harness().db.dump('contact_messages').length, 0);
});

test('invalid input is rejected before any write', async () => {
  for (const bad of [{ ...valid, name: 'A' }, { ...valid, email: 'nope' }, { ...valid, message: 'short' }, null]) {
    const res = await post(bad ?? 'not json');
    assert.equal(res.status, 400);
  }
  assert.equal(harness().db.dump('contact_messages').length, 0);
});
