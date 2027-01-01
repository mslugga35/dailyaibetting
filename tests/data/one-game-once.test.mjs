/**
 * 2027-01-01: the published 3-leg parlay had Detroit -6.5 and Orlando +5.5, one game, and the report offered
 * "Boise State @ Wake Forest", a pairing that never happened. Replays that morning with the real rows and text.
 */
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { setup, harness, quietly } from '../harness/helpers.mjs';

const { withoutReplacedGames } = await import('../../src/lib/consensus/replaced-games.ts');
const { dropBothSidesParlays, backsBothSides } = await import('../../src/lib/daily-ai-picks/parlay-sides.ts');
const { settleParlays } = await import('../../src/lib/daily-ai-picks/parlay-totals.ts');
const m = await import('../../src/lib/consensus/market-check.ts');

const FB = 'americanfootball_ncaaf', T8 = '2027-01-02T01:00:00Z', T4 = '2027-01-01T21:00:00Z';
const row = (away_team, home_team, updated_at, x = {}) => ({ sport: FB, away_team, home_team, commence_time: T8, updated_at, ...x });
const names = (rows) => rows.map((r) => `${r.away_team} @ ${r.home_team}`);
const left = async (rows) => names(await quietly(() => withoutReplacedGames(rows)));
const NEW = '2027-01-01T13:00:05Z', OLD = '2026-12-19T18:00:11Z';
beforeEach(() => setup());

test('the three old bowl pairings go, the three real games stay', async () => {
  assert.deepEqual(await left([
    row('Boise State Broncos', 'Wake Forest Demon Deacons', OLD), row('Texas Longhorns', 'Wake Forest Demon Deacons', NEW),
    row('BYU Cougars', 'Georgia Bulldogs', NEW, { commence_time: T4 }), row('Indiana Hoosiers', 'Georgia Bulldogs', '2026-12-18T22:00:00Z', { commence_time: T4 }),
    row('Tennessee Volunteers', 'Notre Dame Fighting Irish', OLD, { commence_time: T4 }), row('Iowa Hawkeyes', 'Notre Dame Fighting Irish', NEW, { commence_time: T4 }),
  ]), ['Texas Longhorns @ Wake Forest Demon Deacons', 'BYU Cougars @ Georgia Bulldogs', 'Iowa Hawkeyes @ Notre Dame Fighting Irish']);
});

test('what must stay: one game in two spellings, other days, baseball, unknown or equal times, a lone old row', async () => {
  const all = async (rows) => assert.deepEqual(await left(rows), names(rows));
  const nba = { sport: 'basketball_nba' }, ncaab = { sport: 'basketball_ncaab' };
  await all([row('Boston Celtics', 'Los Angeles Clippers', OLD, nba), row('Boston Celtics', 'LA Clippers', NEW, nba)]);
  await all([row('Baylor Bears', 'Kansas St Wildcats', OLD, ncaab), row('Baylor Bears', 'Kansas State Wildcats', NEW, ncaab)]);
  await all([row('Butler Bulldogs', 'UConn Huskies', OLD, ncaab), row('Butler Bulldogs', 'Connecticut Huskies', NEW, ncaab)]);
  await all([row('Boise State Broncos', 'Wake Forest Demon Deacons', OLD, { commence_time: '2026-12-31T01:00:00Z' }), row('Texas Longhorns', 'Wake Forest Demon Deacons', NEW)]);
  await all([row('New York Yankees', 'Boston Red Sox', OLD, { sport: 'baseball_mlb' }), row('Chicago Cubs', 'Boston Red Sox', NEW, { sport: 'baseball_mlb' })]);
  await all([row('Boise State Broncos', 'Wake Forest Demon Deacons', null), row('Texas Longhorns', 'Wake Forest Demon Deacons', NEW)]);
  await all([row('Boise State Broncos', 'Wake Forest Demon Deacons', '2026-12-31T14:00:00Z'), row('Texas Longhorns', 'Wake Forest Demon Deacons', NEW)]);
  await all([row('Boise State Broncos', 'Wake Forest Demon Deacons', OLD)]);
  // Same sport words, another school: Oregon plays Ohio State, Oregon State plays somebody else.
  await all([row('Oregon Ducks', 'Ohio State Buckeyes', OLD), row('Oregon State Beavers', 'Utah Utes', NEW)]);
});

test('an old pairing gives no market line', async () => {
  const day = new Date().toLocaleDateString('en-CA', { timeZone: 'America/New_York' }), at = `${day}T17:00:00Z`;
  const base = { home_score: null, away_score: null, status: 'scheduled', opening_spread: null, opening_total: null };
  harness().db.seed('hb_games', [
    { id: 'old', ...row('Boise State Broncos', 'Wake Forest Demon Deacons', OLD), ...base, commence_time: at, closing_spread: -13.5, closing_total: 60.5 },
    { id: 'real', ...row('Texas Longhorns', 'Wake Forest Demon Deacons', new Date().toISOString()), ...base, commence_time: at, closing_spread: 3.5, closing_total: 45 },
  ]);
  assert.deepEqual((await quietly(() => m.loadMarketGames())).map((g) => g.id), ['real']);
});

test('every reader of today\'s stored games asks for the time and leaves old pairings out', () => {
  for (const f of ['consensus/market-check.ts', 'consensus/game-schedule.ts', 'daily-ai-picks/collect.ts']) {
    const src = readFileSync(new URL(`../../src/lib/${f}`, import.meta.url), 'utf8');
    const reads = src.split(".from('hb_games')").length - 1;
    assert.equal((src.match(/\.select\('[^']*home_team[^']*updated_at/g) ?? []).length, reads, f);
    assert.equal(src.split('withoutReplacedGames(').length - 1, reads, f);
  }
});

const g = (sport, away, home, spread = null, total = null) => ({ id: away, sport, away, home, spread, total });
const GAMES = [g('nba', 'Orlando Magic', 'Detroit Pistons', -7.5, 210.5), g('nba', 'San Antonio Spurs', 'Washington Wizards', 12.5, 218), g('ncaab', "Gardner-Webb Runnin' Bulldogs", 'Winthrop Eagles', -5.5),
  g('nhl', 'Florida Panthers', 'Nashville Predators', 1.5, 6), g('nhl', 'Boston Bruins', 'Chicago Blackhawks', 1.5, 6), g('nhl', 'New Jersey Devils', 'Anaheim Ducks', 1.5), g('ncaaf', 'BYU Cougars', 'Georgia Bulldogs', -17.5), g('ncaab', 'Drake Bulldogs', 'Murray State Racers', -16.5)];

test('the report of Jan 1: only the 3-leg parlay goes, everything else stays as it was', () => {
  const text = readFileSync(new URL('./fixture-report-20270101.md', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const { report, dropped } = dropBothSidesParlays(text, GAMES);
  assert.equal(dropped, 1);
  const cut = (t) => { const i = t.indexOf('## 🎯 BEST 3-LEG PARLAY'), k = t.indexOf('## 🏀 BEST PLAYER PROP PARLAY'); return [t.slice(0, i), t.slice(i, k), t.slice(k)]; };
  const [a, was, b] = cut(text), [c, now, d] = cut(report);
  assert.equal(c, a); assert.equal(d, b); assert.match(was, /69\.58/);
  assert.equal(now, '## 🎯 BEST 3-LEG PARLAY\n\n- No parlay here today: two of its legs were opposite sides of the same game.\n\n---\n\n');
  const settled = settleParlays(report).report;
  assert.match(settled, /36\.45/); assert.ok(settled.includes('No parlay here today')); assert.ok(!/69\.58/.test(settled));
});

test('which legs are two sides of one game', () => {
  const both = (...legs) => backsBothSides(legs.map((l, i) => `${i + 1}. ${l}`), GAMES);
  for (const legs of [['**Detroit Pistons -6.5 (-110)**', '**Orlando Magic +5.5 (-110)**'], ['Pistons ML (-280)', 'Magic +7.5'], ['Detroit -6.5', 'Winthrop -5.5', 'Orlando moneyline (+230)'],
    ['Orlando Magic @ Detroit Pistons OVER 210.5', 'Magic/Pistons under 212'], ['BYU Cougars ML *(big dog)*', 'Georgia Bulldogs −17.5']]) assert.equal(both(...legs), true, legs.join(' + '));
  for (const legs of [['Detroit Pistons -6.5', 'Pistons ML'], ['Detroit Pistons -6.5', 'Orlando Magic @ Detroit Pistons OVER 210.5'], ['Florida Panthers -1.5', 'Boston Bruins -1.5', 'New Jersey Devils -1.5'],
    ['Georgia Bulldogs -17.5', 'Drake Bulldogs +16.5'], ['Victor Wembanyama OVER 10.5 reb', 'Tyler Herro UNDER 4.5 ast'], ['Somebody Unknown -3', 'Nobody Known +3'],
    ['Pistons over 108.5 team total', 'Pistons under 120']]) assert.equal(both(...legs), false, legs.join(' + '));
});

test('plain bullets, two parlays under one heading, no games known', () => {
  const s = (body) => `## BEST 2-LEG PARLAY\n\n${body}\n\n## NEXT\n\n- x\n`;
  assert.equal(dropBothSidesParlays(s('- Detroit Pistons -6.5 (-110)\n- Orlando Magic +5.5 (-110)'), GAMES).dropped, 1);
  assert.ok(dropBothSidesParlays(s('- Detroit Pistons -6.5 (-110)\n- Orlando Magic +5.5 (-110)'), GAMES).report.endsWith('same game.\n\n## NEXT\n\n- x\n'));
  const two = s('1. Detroit Pistons -6.5\n2. Winthrop -5.5\n\n1. Orlando Magic +5.5\n2. San Antonio Spurs -12.5');
  assert.deepEqual(dropBothSidesParlays(two, GAMES), { report: two, dropped: 0 });
  const one = s('1. Detroit Pistons -6.5\n2. Orlando Magic +5.5');
  assert.deepEqual(dropBothSidesParlays(one, []), { report: one, dropped: 0 });
  // Single bets on both sides in a list that is no parlay stay: that is the expert opinion of two cappers.
  const list = '## TOP 5\n\n1. Detroit Pistons -6.5\n2. Orlando Magic +5.5\n';
  assert.deepEqual(dropBothSidesParlays(list, GAMES), { report: list, dropped: 0 });
});

test('the report generator takes such a parlay out before the totals', () => {
  const src = readFileSync(new URL('../../src/lib/daily-ai-picks/generate.ts', import.meta.url), 'utf8');
  assert.match(src, /dropBothSidesParlays\(corrected, context\.market \?\? \[\]\)[\s\S]*settleParlays\(possible\)/);
});
