/**
 * /api/daily-bets `degraded` (PR #16 review sqbmyg, MAJOR 1): the same-day delivery check reads this route.
 * A database read error must be reported as "unknown" (degraded), never as "the report is missing";
 * a day with no report is NOT degraded. Names only: no error details reach the public body.
 */
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { setup, harness, req, body, quietly } from '../harness/helpers.mjs';

const { GET } = await import('../../src/app/api/daily-bets/route.ts');
const { getTodayET } = await import('../../src/lib/utils/date.ts');

const get = () => quietly(async () => GET(req('/api/daily-bets')));

beforeEach(() => {
  setup();
  harness().fetchRoutes.set('https://site.api.espn.com/', async () => new Response(
    JSON.stringify({ events: [] }), { status: 200, headers: { 'content-type': 'application/json' } },
  ));
});

test('report present: delivered, not degraded', async () => {
  harness().db.seed('daily_ai_report', [{ report_date: getTodayET(), report_text: 'Today in one page.', generated_at: `${getTodayET()}T15:00:00Z` }]);
  const b = await body(await get());
  assert.equal(b.success, true);
  assert.equal(b.aiReport, 'Today in one page.');
  assert.deepEqual(b.degraded, []);
});

test('no report today: missing (null), NOT degraded', async () => {
  const b = await body(await get());
  assert.equal(b.success, true);
  assert.equal(b.aiReport, null);
  assert.deepEqual(b.degraded, []);
});

test('report table unreadable: page still renders, degraded names aiReport only, no error text leaks', async () => {
  harness().db.seed('daily_ai_report', [{ report_date: getTodayET(), report_text: 'hidden by the outage', generated_at: `${getTodayET()}T15:00:00Z` }]);
  harness().db.fail({ table: 'daily_ai_report', error: { message: 'fetch failed: connect ETIMEDOUT secret-host', code: '' } });
  const res = await get();
  const b = await body(res);
  assert.equal(res.status, 200);
  assert.equal(b.success, true);
  assert.equal(b.aiReport, null);
  assert.deepEqual(b.degraded, ['aiReport']);
  assert.doesNotMatch(JSON.stringify(b), /ETIMEDOUT|secret-host/);
});

test('ai_picks unreadable: degraded names botPicks; an empty slate alone is not degraded', async () => {
  harness().aiPicksReadError = true;
  const b = await body(await get());
  assert.deepEqual(b.botPicks, []);
  assert.ok(b.degraded.includes('botPicks'));
  harness().aiPicksReadError = false;
  const ok = await body(await get());
  assert.deepEqual(ok.botPicks, []);
  assert.ok(!ok.degraded.includes('botPicks'));
});
