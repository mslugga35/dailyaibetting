/**
 * Price table, tiered reservation and billing-period math for src/lib/utils/ai-model.ts.
 * Prices checked against https://platform.claude.com/docs/en/about-claude/pricing (read 2026-12-02).
 */
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setup, harness } from '../harness/helpers.mjs';

const ai = await import('../../src/lib/utils/ai-model.ts');
const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} !~ ${b}`);
const U = (iso) => new Date(iso);

test('actual cost: documented per-MTok rates for every priced model', () => {
  const use = { input_tokens: 1_000_000, output_tokens: 1_000_000 };
  near(ai.actualCostUsd('claude-sonnet-4-6', use), 3 + 15);
  near(ai.actualCostUsd('claude-haiku-4-5', use), 1 + 5);
  near(ai.actualCostUsd('claude-haiku-4-5-20251001', use), 1 + 5);
  near(ai.actualCostUsd('claude-haiku-5-5', { input_tokens: 50_000, output_tokens: 50_000 }), 0.05 * 0.1 + 0.05 * 0.5);
  near(ai.actualCostUsd('claude-sonnet-5-5', use), 2 + 10);
  near(ai.actualCostUsd('claude-opus-5-5', use), 4 + 20);
});

test('actual cost: cache read/write rates are per model', () => {
  near(ai.actualCostUsd('claude-sonnet-5-5', { cache_read_input_tokens: 1e6 }), 0.1);
  near(ai.actualCostUsd('claude-opus-5-5', { cache_read_input_tokens: 1e6 }), 0.2);
  near(ai.actualCostUsd('claude-sonnet-4-6', { cache_read_input_tokens: 1e6 }), 0.3);
  near(ai.actualCostUsd('claude-haiku-4-5', { cache_read_input_tokens: 1e6 }), 0.1);
  // writes are counted at the 1-hour rate (never under-counted)
  near(ai.actualCostUsd('claude-sonnet-5-5', { cache_creation_input_tokens: 1e6 }), 4);
});

test('Haiku 5.5 is tiered: >100K-token prompt (input + cache read + cache write) pays the higher rates', () => {
  near(ai.actualCostUsd('claude-haiku-5-5', { input_tokens: 100_000, output_tokens: 1000 }), 100_000 * 0.1e-6 + 1000 * 0.5e-6);
  near(ai.actualCostUsd('claude-haiku-5-5', { input_tokens: 100_001, output_tokens: 1000 }), 100_001 * 0.5e-6 + 1000 * 2.5e-6);
  near(ai.actualCostUsd('claude-haiku-5-5', { input_tokens: 10, cache_read_input_tokens: 100_000, output_tokens: 0 }), 10 * 0.5e-6 + 100_000 * 0.05e-6);
});

test('reservation uses the HIGHER Haiku 5.5 tier even for a tiny prompt', () => {
  const r = ai.worstCaseCostUsd('claude-haiku-5-5', 300, 1000); // 100 tok * 1.3 = 130 tok
  near(r, 130 * 0.5e-6 + 1000 * 2.5e-6);
  assert.ok(r > 130 * 0.1e-6 + 1000 * 0.5e-6);
});

test('reservation: 4.7+ tokenizer models assume ~30% more tokens; older models unchanged', () => {
  near(ai.worstCaseCostUsd('claude-sonnet-4-6', 3000, 0), 1000 * 3e-6);
  near(ai.worstCaseCostUsd('claude-sonnet-5-5', 3000, 0), 1300 * 2e-6);
  near(ai.worstCaseCostUsd('claude-opus-5-5', 3000, 500), 1300 * 4e-6 + 500 * 20e-6);
});

test('unknown / inherited-key models are refused (fail closed); default model unchanged', () => {
  for (const m of ['claude-unknown-9', 'claude-fable-5-2', '', 'constructor', 'toString', '__proto__', 'claude-sonnet-5-5 ']) {
    assert.throws(() => ai.worstCaseCostUsd(m, 10, 10), (e) => e.name === 'AiBudgetError', m);
    assert.throws(() => ai.actualCostUsd(m, {}), (e) => e.name === 'AiBudgetError', m);
  }
  assert.equal(ai.DEFAULT_MODEL, 'claude-sonnet-4-6');
});

test('AI_BUDGET_RESET_DAY: unset = 1; 1-28 integers accepted; everything else refused', () => {
  const prev = process.env.AI_BUDGET_RESET_DAY;
  try {
    delete process.env.AI_BUDGET_RESET_DAY;
    assert.equal(ai.budgetResetDay(), 1);
    process.env.AI_BUDGET_RESET_DAY = '  ';
    assert.equal(ai.budgetResetDay(), 1);
    for (const [v, n] of [['1', 1], ['15', 15], ['28', 28], [' 7 ', 7], ['07', 7]]) {
      process.env.AI_BUDGET_RESET_DAY = v;
      assert.equal(ai.budgetResetDay(), n);
    }
    for (const bad of ['0', '29', '31', '-1', 'abc', '1.5', 'NaN', 'Infinity', '1e1', '100', '0x10']) {
      process.env.AI_BUDGET_RESET_DAY = bad;
      assert.throws(() => ai.budgetResetDay(), (e) => e.name === 'AiBudgetError', bad);
    }
  } finally {
    if (prev === undefined) delete process.env.AI_BUDGET_RESET_DAY; else process.env.AI_BUDGET_RESET_DAY = prev;
  }
});

test('periodKey: reset day 1 is the UTC calendar month (unchanged behaviour)', () => {
  assert.equal(ai.periodKey(U('2026-12-02T10:00:00Z')), '2026-12');
  assert.equal(ai.periodKey(U('2026-12-31T23:59:59Z'), 1), '2026-12');
  assert.equal(ai.periodKey(U('2027-01-01T00:00:00Z'), 1), '2027-01');
});

test('periodKey: reset day boundaries, month ends, year rollover, leap day', () => {
  assert.equal(ai.periodKey(U('2026-12-14T23:59:59Z'), 15), '2026-11-15');
  assert.equal(ai.periodKey(U('2026-12-15T00:00:00Z'), 15), '2026-12-15');
  assert.equal(ai.periodKey(U('2026-12-31T23:59:59Z'), 15), '2026-12-15');
  assert.equal(ai.periodKey(U('2027-01-01T00:00:00Z'), 15), '2026-12-15');
  assert.equal(ai.periodKey(U('2027-01-14T12:00:00Z'), 15), '2026-12-15');
  assert.equal(ai.periodKey(U('2027-01-15T00:00:00Z'), 15), '2027-01-15');
  assert.equal(ai.periodKey(U('2028-02-29T12:00:00Z'), 28), '2028-02-28');
  assert.equal(ai.periodKey(U('2027-02-27T12:00:00Z'), 28), '2027-01-28');
  assert.equal(ai.periodKey(U('2027-02-28T00:00:00Z'), 28), '2027-02-28');
  assert.equal(ai.periodKey(U('2027-03-01T00:00:00Z'), 28), '2027-02-28');
  assert.equal(ai.periodKey(U('2027-01-02T00:00:00Z'), 2), '2027-01-02');
  assert.equal(ai.periodKey(U('2027-01-01T23:59:59Z'), 2), '2026-12-02');
});

let dir; let ledger; let reply;
const MSG_URL = 'https://api.anthropic.com/v1/messages';
function env(over = {}) {
  setup({ env: { ANTHROPIC_API_KEY: 'sk-ant-harness-never-sent', AI_MONTHLY_BUDGET_USD: '15', AI_SPEND_LEDGER_PATH: ledger, AI_BUDGET_RESET_DAY: undefined, ...over } });
  ai._setClientForTests(null);
  harness().fetchRoutes.set('https://api.anthropic.com/', async (url) => (url.startsWith(MSG_URL) ? reply() : new Response('nope', { status: 404 })));
}
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'dai-ai-pricing-'));
  mkdirSync(join(dir, 'sub'));
  ledger = join(dir, 'sub', 'ai-spend.json');
  reply = () => Response.json({ id: 'm', type: 'message', role: 'assistant', model: 'x', stop_reason: 'end_turn', content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 1000, output_tokens: 1000 } });
});
const readL = () => JSON.parse(readFileSync(ledger, 'utf8'));
const calls = () => harness().fetches.filter((f) => f.allowed && String(f.url).startsWith(MSG_URL));

test('newer model through callModel: priced, recorded, one request', async () => {
  writeFileSync(ledger, JSON.stringify({ month: ai.periodKey(new Date(), 1), spentUsd: 0, calls: 0 }));
  env();
  assert.equal(await ai.callModel('s', 'u', { model: 'claude-haiku-5-5', maxTokens: 2000 }), 'ok');
  near(readL().spentUsd, 1000 * 0.1e-6 + 1000 * 0.5e-6);
  assert.equal(calls().length, 1);
});

test('tiered reservation refuses a Haiku 5.5 call that the low tier would allow', async () => {
  const wcHigh = ai.worstCaseCostUsd('claude-haiku-5-5', 'smaller'.length + 1, 8000);
  const wcLow = 8000 * 0.5e-6 + 10 * 0.1e-6;
  writeFileSync(ledger, JSON.stringify({ month: ai.periodKey(new Date(), 1), spentUsd: 15 - (wcHigh + wcLow) / 2, calls: 1 }));
  env();
  await assert.rejects(ai.callModel('smaller', 'u', { model: 'claude-haiku-5-5', maxTokens: 8000 }), (e) => e.name === 'AiBudgetError' && /budget reached/.test(e.message));
  assert.equal(calls().length, 0);
});

test('reset day in a ledger: same period keeps spend, older period resets, invalid env refuses', async () => {
  const now = new Date();
  env({ AI_BUDGET_RESET_DAY: '15' });
  const key = ai.periodKey(now, 15);
  writeFileSync(ledger, JSON.stringify({ month: key, spentUsd: 5, calls: 2 }));
  await ai.callModel('s', 'u', { maxTokens: 100 });
  assert.equal(readL().month, key);
  assert.ok(readL().spentUsd >= 5);
  writeFileSync(ledger, JSON.stringify({ month: '2020-01-15', spentUsd: 14.9, calls: 9 }));
  await ai.callModel('s', 'u', { maxTokens: 100 });
  assert.equal(readL().month, key);
  assert.ok(readL().spentUsd < 1);
  env({ AI_BUDGET_RESET_DAY: '31' });
  await assert.rejects(ai.callModel('s', 'u', { maxTokens: 100 }), (e) => e.name === 'AiBudgetError');
  await assert.rejects(ai.getBudgetStatus(), (e) => e.name === 'AiBudgetError');
  assert.equal(calls().length, 0, 'no request with an invalid reset day');
});

test('a not-older stored period keeps its spend (changing the reset day never loosens the cap); garbage keys refuse', async () => {
  // Stored period starts in the FUTURE relative to now: must be treated as current, not reset.
  env({ AI_BUDGET_RESET_DAY: '15' });
  writeFileSync(ledger, JSON.stringify({ month: '2099-01', spentUsd: 14.99, calls: 3 }));
  await assert.rejects(ai.callModel('s', 'u', { maxTokens: 8000 }), (e) => /budget reached/.test(e.message));
  writeFileSync(ledger, JSON.stringify({ month: 'garbage', spentUsd: 0, calls: 0 }));
  await assert.rejects(ai.callModel('s', 'u', { maxTokens: 100 }), /corrupt/);
});
