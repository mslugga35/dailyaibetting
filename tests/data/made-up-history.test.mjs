/**
 * 2027-01-02: the published report said "covered in 7 of their last 10 such spots" and "hit at 56%". The model never
 * gets past results, so these were made up. Replays the real reports of three days.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import '../harness/helpers.mjs';

const { dropMadeUpHistory, claimsHistory } = await import('../../src/lib/daily-ai-picks/made-up-history.ts');
const { buildSystemPrompt, buildReportInstructions } = await import('../../src/lib/daily-ai-picks/prompt.ts');
const read = (day) => readFileSync(new URL(`./fixture-report-${day}.md`, import.meta.url), 'utf8');

test('Jan 2 report: the four made-up trends go, everything else stays word for word', () => {
  const before = read('20270102'), { report, dropped } = dropMadeUpHistory(before);
  assert.equal(dropped, 4);
  const gone = before.split('\n').filter((l) => !report.split('\n').includes(l));
  assert.equal(gone.length, 4);
  for (const part of ['7 of their last 10', '14 of his last 18', 'hit at 56%', '52% cover rate']) {
    assert.ok(gone.some((l) => l.includes(part)), part);
    assert.ok(!report.includes(part), part);
  }
  assert.ok(report.includes('## 📊 TRENDS & ANGLES') && report.includes('CLE/CHA pace'));
});

test('Dec 31 report: only the sentence with the claim goes, Jan 1 stays untouched', () => {
  const { report, dropped } = dropMadeUpHistory(read('20261231'));
  assert.equal(dropped, 1);
  assert.ok(!report.includes('68%+ clip'));
  assert.ok(report.includes('against an SMU team giving up 11 at market.'));
  const jan1 = read('20270101');
  assert.deepEqual(dropMadeUpHistory(jan1), { report: jan1, dropped: 0 });
});

test('a pick keeps its name and price, only the reason after the dash goes', () => {
  const r = '## TOP 5\n\n1. **Utah Jazz +11.5 (-110)** — covered in 7 of their last 10\n- Heat ML (+120) — 3 cappers agree. They are 12-4 ATS at home.\n';
  assert.deepEqual(dropMadeUpHistory(r), { report: '## TOP 5\n\n1. **Utah Jazz +11.5 (-110)**\n- Heat ML (+120) — 3 cappers agree.\n', dropped: 2 });
});

test('a heading with nothing left goes, the closing note stays', () => {
  const r = '## A\n\n- x\n\n---\n\n## TRENDS\n\n- Unders hit at 56%\n\n---\n\n*Bet responsibly.*';
  assert.equal(dropMadeUpHistory(r).report, '## A\n\n- x\n\n---\n\n*Bet responsibly.*');
});

test('real numbers of the report are not claims about the past', () => {
  for (const ok of ['Confidence: 72%', 'Win probability estimate: 58%', 'Over 7.5 assists (-133)', 'Yes: 61% YES ($120,000 vol)', 'Ohio State (12-1) @ Michigan (9-4)',
    '3 of 4 cappers agree', '(0.58 × $18.18) − (0.42 × $20) = +$2.14 EV', 'potential return (+474%)', 'the last 2 legs', 'covers the 11.5']) assert.equal(claimsHistory(ok), false, ok);
  for (const bad of ['won 8 of the last 9', '**7 of their last 10**', 'a 61.5% hit rate', 'covering 60% of the time', '12-4-1 ATS', 'over in his last 5 games']) assert.equal(claimsHistory(bad), true, bad);
});

test('the prompt says there are no past results and no longer asks for trends', () => {
  assert.match(buildSystemPrompt(), /The data holds no past results/);
  const asked = buildReportInstructions({ inSeasonSports: ['nba'], prizePicks: [] });
  assert.match(asked, /TODAY'S ANGLES/);
  assert.doesNotMatch(asked, /TRENDS|stat-based/);
});

test('the report is cleaned before it is stored', () => {
  const src = readFileSync(new URL('../../src/lib/daily-ai-picks/generate.ts', import.meta.url), 'utf8');
  assert.ok(src.indexOf('dropMadeUpHistory(corrected)') > 0);
  assert.ok(src.indexOf('dropMadeUpHistory(corrected)') < src.indexOf('await cacheReport(report, context)'));
});
