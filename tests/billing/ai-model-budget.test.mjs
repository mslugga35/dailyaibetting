/**
 * Claude API client (src/lib/utils/ai-model.ts), replacing OpenRouter (2026-11-24).
 * Requirements: zero spend beyond the included API credit; fail closed on anything unconfirmable;
 * a monthly cap enforced on the WORST-CASE cost of each call before it is sent; the real cost from
 * `usage` recorded after; credit exhaustion is a budget stop; never another provider.
 */
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setup, harness } from '../harness/helpers.mjs';

const ai = await import('../../src/lib/utils/ai-model.ts');
const budgetRoute = await import('../../src/app/api/cron/openrouter-budget/route.ts');

const MSG_URL = 'https://api.anthropic.com/v1/messages';
let dir;
let ledger;
let reply;
const BASE_ENV = () => ({ ANTHROPIC_API_KEY: 'sk-ant-harness-never-sent', AI_MONTHLY_BUDGET_USD: '15', AI_SPEND_LEDGER_PATH: ledger });
/** setup() resets the harness, so the fake Anthropic endpoint is registered again each time. */
function env(over = {}) {
  setup({ env: { ...BASE_ENV(), ...over } });
  ai._setClientForTests(null);
  harness().fetchRoutes.set('https://api.anthropic.com/', async (url) => (url.startsWith(MSG_URL) ? reply() : new Response('nope', { status: 404 })));
}
// Each test gets its own temp ledger dir; remove it afterwards (they used to pile up in %TEMP%, ~11 per run).
afterEach(() => { if (dir) rmSync(dir, { recursive: true, force: true }); dir = undefined; });
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'dai-ai-ledger-'));
  ledger = join(dir, 'sub', 'ai-spend.json');
  mkdirSync(join(dir, 'sub'));
  writeFileSync(ledger, JSON.stringify({ month: new Date().toISOString().slice(0, 7), spentUsd: 0, calls: 0 })); // setup step
  reply = () => Response.json({
    id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-sonnet-4-6', stop_reason: 'end_turn',
    content: [{ type: 'text', text: 'report text' }],
    usage: { input_tokens: 10_000, output_tokens: 2_000 },
  });
  env();
});

const calls = () => harness().fetches.filter((f) => f.allowed && String(f.url).startsWith(MSG_URL));
const call = (opts = { maxTokens: 6000 }) => ai.callModel('system', 'user prompt', opts);
const refused = (p, re) => assert.rejects(p, (e) => e.name === 'AiBudgetError' && (!re || re.test(e.message)));
const readL = () => JSON.parse(readFileSync(ledger, 'utf8'));
const month = new Date().toISOString().slice(0, 7);

test('within budget: one Messages call to Anthropic only, text returned, real cost recorded', async () => {
  assert.equal(await call(), 'report text');
  assert.equal(calls().length, 1);
  assert.equal(harness().fetches.filter((f) => /openrouter/.test(String(f.url))).length, 0);
  const body = JSON.parse(calls()[0].body);
  assert.equal(body.model, 'claude-sonnet-4-6');
  assert.equal(body.max_tokens, 6000);
  assert.equal('temperature' in body, false, 'sampling params are rejected by the current API version');
  const l = readL();
  assert.equal(l.month, month);
  assert.ok(Math.abs(l.spentUsd - (10_000 * 3e-6 + 2_000 * 15e-6)) < 1e-9, `recorded ${l.spentUsd}`); // $0.06
  assert.equal(l.calls, 1);
});

test('the worst case of the NEXT call is checked before it is sent (cap reached = no request)', async () => {
  await call();
  writeFileSync(ledger, JSON.stringify({ month, spentUsd: 14.95, calls: 9 }));
  await refused(call(), /Monthly AI budget reached/);
  assert.equal(calls().length, 1, 'no second request');
});

test('fail closed: unset key, unset/invalid cap, unset ledger path, corrupt ledger, unknown model', async () => {
  for (const over of [{ ANTHROPIC_API_KEY: undefined }, { AI_MONTHLY_BUDGET_USD: undefined }, { AI_MONTHLY_BUDGET_USD: '0' },
    { AI_MONTHLY_BUDGET_USD: '2000' }, { AI_MONTHLY_BUDGET_USD: 'abc' }, { AI_SPEND_LEDGER_PATH: undefined }]) {
    env(over);
    await refused(call());
    assert.equal(calls().length, 0, JSON.stringify(over));
  }
  env();
  rmSync(ledger);
  await refused(call(), /ledger missing/); // a deleted ledger never reads as $0 spent
  writeFileSync(ledger, '{not json');
  await refused(call(), /corrupt/);
  writeFileSync(ledger, JSON.stringify({ month, spentUsd: -5 }));
  await refused(call(), /corrupt/);
  await refused(ai.callModel('s', 'u', { model: 'claude-unknown-9' }), /No price/);
  assert.equal(calls().length, 0);
});

test('a new UTC month starts from zero', async () => {
  await call();
  writeFileSync(ledger, JSON.stringify({ month: '2020-01', spentUsd: 14.99, calls: 99 }));
  assert.equal(await call(), 'report text');
  assert.equal(readL().month, month);
  assert.ok(readL().spentUsd < 1);
});

test('credit exhausted / usage limit is a budget stop; a rejected request is not charged', async () => {
  for (const [status, body] of [
    [400, { type: 'error', error: { type: 'invalid_request_error', message: 'Your credit balance is too low to access the Anthropic API.' } }],
    [400, { type: 'error', error: { type: 'invalid_request_error', message: 'You have reached your specified API usage limits.' } }],
    [402, { type: 'error', error: { type: 'billing_error', message: 'Billing problem' } }],
  ]) {
    reply = () => Response.json(body, { status });
    await refused(call(), /credit exhausted/i);
  }
  assert.equal(calls().length, 3, 'one request each: no retry, no other provider');
  assert.equal(readL().spentUsd, 0);
});

test('server error: one request (no SDK retry), not a budget error, nothing charged, never another provider', async () => {
  reply = () => Response.json({ type: 'error', error: { type: 'api_error', message: 'boom' } }, { status: 500 });
  await assert.rejects(call(), (e) => e.name !== 'AiBudgetError');
  assert.equal(harness().fetches.filter((f) => !String(f.url).startsWith(MSG_URL)).length, 0);
  assert.equal(calls().length, 1);
  assert.equal(readL().spentUsd, 0);
});

test('connection failure (billing unknown): the worst case stays counted', async () => {
  reply = () => { throw new TypeError('socket hang up'); };
  await assert.rejects(call());
  assert.equal(calls().length, 1);
  assert.ok(readL().spentUsd >= ai.worstCaseCostUsd('claude-sonnet-4-6', 'system'.length + 'user prompt'.length, 6000) - 1e-9);
});

test('refusal stop reason is an error, not content', async () => {
  reply = () => Response.json({ id: 'm', type: 'message', role: 'assistant', model: 'claude-sonnet-4-6', stop_reason: 'refusal', content: [], usage: { input_tokens: 5, output_tokens: 0 } });
  await assert.rejects(call(), /declined/);
});

test('concurrent calls are serialized: two cannot both pass the same check', async () => {
  await call();
  // Room for exactly one more worst-case call.
  const wc = ai.worstCaseCostUsd('claude-sonnet-4-6', 'system'.length + 'user prompt'.length, 6000);
  writeFileSync(ledger, JSON.stringify({ month, spentUsd: 15 - wc * 1.5, calls: 1 }));
  reply = () => Response.json({ id: 'm', type: 'message', role: 'assistant', model: 'claude-sonnet-4-6', stop_reason: 'end_turn', content: [{ type: 'text', text: 'x' }], usage: { input_tokens: 1, output_tokens: 6000 } });
  const r = await Promise.allSettled([call(), call()]);
  assert.deepEqual(r.map((x) => x.status).sort(), ['fulfilled', 'rejected']);
});

test('budget route: cron-only numbers, 503 when unconfirmable, never the key', async () => {
  const { req } = await import('../harness/helpers.mjs');
  const cron = () => ({ headers: { Authorization: `Bearer ${process.env.CRON_SECRET}` } });
  assert.equal((await budgetRoute.GET(req('/api/cron/openrouter-budget'))).status, 401);
  const ok = await budgetRoute.GET(req('/api/cron/openrouter-budget', cron()));
  const j = await ok.json();
  assert.equal(ok.status, 200);
  assert.equal(j.allowed, true);
  assert.equal(j.budgetUsd, 15);
  assert.doesNotMatch(JSON.stringify(j), /sk-ant/);
  const before = readFileSync(ledger, 'utf8');
  env({ AI_MONTHLY_BUDGET_USD: undefined });
  const bad = await budgetRoute.GET(req('/api/cron/openrouter-budget', cron()));
  assert.equal(bad.status, 503);
  assert.equal((await bad.json()).allowed, false);
  assert.equal(readFileSync(ledger, 'utf8'), before, 'a budget check never writes the ledger');
  env();
  rmSync(ledger);
  assert.equal((await budgetRoute.GET(req('/api/cron/openrouter-budget', cron()))).status, 503, 'missing ledger: not allowed');
});

test('timeout contract: one request, no retries, model timeout below the scheduler budget', async () => {
  const src = readFileSync(new URL('../../src/lib/utils/ai-model.ts', import.meta.url), 'utf8');
  assert.match(src, /new Anthropic\(\{ apiKey, timeout: MODEL_TIMEOUT_MS, maxRetries: 0 \}\)/);
  const job = readFileSync(new URL('../../ops/hetzner-cron/dailyai-job.sh', import.meta.url), 'utf8');
  const t = (j) => Number(job.match(new RegExp(`${j}\\)\\s+ROUTE=\\S+\\s+PAID=1; TIMEOUT=(\\d+)`))[1]);
  assert.ok(ai.MODEL_TIMEOUT_MS / 1000 + 120 <= t('daily-report'), 'report: data + model fits the job timeout');
  assert.ok(ai.MODEL_TIMEOUT_MS / 1000 + 60 <= t('ai-picks'), 'picks: model fits the job timeout');
});
