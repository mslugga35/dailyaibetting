/**
 * 2026-12-30: "Oregon -4.5" (market +9.5) and "Duke +10.5" (market -20.5) were published as confidence-8 picks,
 * and the report showed "$10 bet pays ~$47.30" on a +273 parlay. Replays that morning with the real numbers.
 */
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { setup, harness, quietly } from '../harness/helpers.mjs';

const m = await import('../../src/lib/consensus/market-check.ts');
const { settleParlays, legPrice } = await import('../../src/lib/daily-ai-picks/parlay-totals.ts');
const { validateParlayMath } = await import('../../src/lib/daily-ai-picks/parlay-math.ts');
const { marketNote } = await import('../../src/lib/daily-ai-picks/prompt.ts');
const collect = await import('../../src/lib/daily-ai-picks/collect.ts');

const g = (id, sport, away, home, spread, total = null) => ({ id, sport, away, home, spread, total });
const GAMES = [
  g('1', 'ncaab', 'Oregon Ducks', 'Ohio State Buckeyes', -9.5, 161.5),
  g('2', 'ncaab', 'Duke Blue Devils', 'Georgia Tech Yellow Jackets', 20.5, 154.5),
  g('3', 'ncaab', 'East Carolina Pirates', 'Memphis Tigers', -18.5, 158.5),
  g('4', 'ncaab', 'Louisville Cardinals', 'Virginia Tech Hokies', 1.5, 147.5),
  g('5', 'ncaab', 'USC Trojans', 'Purdue Boilermakers', -2.5, 144.5),
  g('6', 'ncaab', 'Western Oregon Wolves', 'Oregon State Beavers', null),
  g('7', 'nhl', 'Buffalo Sabres', 'Florida Panthers', -1.5, 6.5),
  g('8', 'nba', 'Boston Celtics', 'Chicago Bulls', null),
];
const spread = (team, line, sport = 'NCAAB') => ({ sport, team, bet_type: 'SPREAD', line });

test('the four picks of Dec 30: Oregon and Duke are held back, Virginia Tech and East Carolina stay', async () => {
  const picks = [spread('Oregon Ducks', '-4.5'), spread('Duke Blue Devils', '+10.5'), spread('Virginia Tech Hokies', '+3.5'), spread('East Carolina Pirates', '+14')];
  const { kept, held } = await quietly(() => m.holdBackOffMarket(picks, GAMES, { strict: true }));
  assert.deepEqual(kept.map((p) => p.team), ['Virginia Tech Hokies', 'East Carolina Pirates']);
  assert.deepEqual(held.map((h) => [h.pick.team, h.why]), [['Oregon Ducks', 'off'], ['Duke Blue Devils', 'off']]);
});

test('spread, total and side limits', () => {
  const j = (p) => m.judgePick(p, GAMES);
  for (const [want, p] of [
    ['ok', spread('Oregon Ducks', '+9.5')], ['ok', spread('Ohio State Buckeyes', '-8.5')], ['ok', spread('Ohio State', '-10½')], ['ok', spread('Oregon Ducks', '+15.5')],
    ['off', spread('Oregon Ducks', '+16')], ['off', spread('Ohio State Buckeyes', '+9.5')], ['off', spread('Duke', '-10')],
    ['off', spread('Purdue Boilermakers', '+2.5')], // close in points, but the favorite turned into the underdog
    ['ok', spread('Virginia Tech Hokies', '-1')], ['ok', spread('Purdue', 'PK')],
    ['ok', spread('Florida Panthers', '+1.5', 'NHL')], ['off', spread('Florida Panthers', '-5.5', 'NHL')],
    ['ok', spread('Oregon', '+9.5')], ['off', spread('Oregon', '-4.5')], // the Ducks, never Oregon State or Western Oregon
    ['ok', spread('Blue Devils', '-20')], ['off', spread('Blue Devils', '+10.5')],
    ['off', { ...spread('Oregon Ducks', '-4.5'), bet_category: 'spread' }], ['off', { ...spread('Oregon Ducks', '-4.5'), bet_category: 'game' }], ['unknown', { ...spread('Oregon Ducks', '-4.5'), bet_category: 'first_half_spread' }],
    ['unknown', { sport: 'ncaab', team: 'Duke', pick_type: 'over', line: '72.5', bet_category: 'team_total' }], ['unknown', { sport: 'ncaab', team: 'Duke', pick_type: 'over', line: '72.5' }],
    ['off', { sport: 'ncaab', team: 'Duke', pick_type: 'over', line: '185' }], ['ok', { sport: 'ncaab', team: 'Duke', betType: 'OVER', line: '155' }],
    ['unknown', spread('Oregon State Beavers', '-20')], ['unknown', spread('Celtics', '-12.5', 'NBA')], ['unknown', spread('Lakers', '-3', 'NBA')], ['unknown', spread('Oregon Ducks', null)],
    ['ok', { sport: 'ncaab', team: 'Oregon Ducks/Ohio State Buckeyes', pick_type: 'over', line: '158' }], ['off', { sport: 'ncaab', team: 'Oregon Ducks/Ohio State Buckeyes', pick_type: 'under', line: '75.5' }],
    ['ok', { sport: 'NCAAB', team: 'Oregon Ducks', bet_type: 'ML', line: null }], ['ok', { sport: 'NBA', team: 'Tyrese Maxey', bet_type: 'PROP', line: '24.5' }],
  ]) assert.equal(j(p), want, JSON.stringify(p));
});

test('without a market line our own pick is held back, an expert pick only when clearly wrong', async () => {
  const picks = [spread('Celtics', '-12.5', 'NBA'), spread('Duke Blue Devils', '+13')];
  assert.deepEqual((await quietly(() => m.holdBackOffMarket(picks, GAMES, { strict: true }))).kept, []);
  assert.deepEqual((await quietly(() => m.holdBackOffMarket(picks, GAMES, { strict: false }))).kept.map((p) => p.team), ['Celtics']);
});

test('the same game stored twice (ESPN row without a line) still finds the line', () => {
  assert.equal(m.judgePick(spread('Duke Blue Devils', '+10.5'), [g('espn_2', 'ncaab', 'Duke Blue Devils', 'Georgia Tech Yellow Jackets', null), ...GAMES]), 'off');
});

test('shared consensus rows: the two wrong groups go, the others stay', async () => {
  const row = (game_id, side, team, consensus_line, market = 'spread') => ({ game_id, sport: 'ncaab', market, side, team, consensus_line });
  const rows = [row('1', 'away', 'Oregon Ducks', -4.5), row('2', 'away', 'Duke Blue Devils', 10.5), row('3', 'home', 'Memphis Tigers', -14), row('5', 'home', 'Purdue Boilermakers', -2),
    row('5', 'home', 'Purdue Boilermakers', null, 'moneyline'), row('1', 'over', null, 160, 'total'), row('1', 'under', null, 75, 'total'), row('gone', 'home', 'Unknown Team', -40)];
  const kept = await quietly(() => m.dropOffMarketRows(rows, GAMES));
  assert.deepEqual(kept, [rows[2], rows[3], rows[4], rows[5], rows[7]]);
});

const today = new Date().toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
const noon = `${today}T17:00:00.000Z`;
const stored = (id, sport, away_team, home_team, x = {}) => ({ id, sport, away_team, home_team, status: 'scheduled', commence_time: noon, opening_spread: null, closing_spread: null, opening_total: null, closing_total: null, ...x });

beforeEach(() => {
  setup();
  for (const u of ['https://partner-api.prizepicks.com/', 'https://gamma-api.polymarket.com/', 'https://api.elections.kalshi.com/', 'https://statsapi.mlb.com/']) harness().fetchRoutes.set(u, async () => Response.json(u.includes('gamma') ? [] : {}));
  harness().fetchRoutes.set('https://site.api.espn.com/', async () => new Response('denied', { status: 403 }));
});

test('market lines come from today\'s stored games: the latest line, else the first one', async () => {
  harness().db.seed('hb_games', [
    stored('a', 'basketball_ncaab', 'Oregon Ducks', 'Ohio State Buckeyes', { opening_spread: -8, closing_spread: -9.5, closing_total: 161.5 }),
    stored('b', 'basketball_nba', 'Boston Celtics', 'Chicago Bulls', { opening_spread: 12.5 }),
    stored('c', 'basketball_nba', 'New York Knicks', 'Utah Jazz', { commence_time: new Date(new Date(noon).getTime() + 24 * 3600_000).toISOString(), closing_spread: 4 }),
  ]);
  assert.deepEqual(await m.loadMarketGames(), [g('a', 'ncaab', 'Oregon Ducks', 'Ohio State Buckeyes', -9.5, 161.5), g('b', 'nba', 'Boston Celtics', 'Chicago Bulls', 12.5)]);
});

test('lines cannot be read: the site board stays, our own picks do not go out unchecked', async () => {
  harness().db.fail({ table: 'hb_games' });
  const rows = [{ game_id: '1', sport: 'ncaab', market: 'spread', side: 'away', team: 'Oregon Ducks', consensus_line: -4.5 }];
  assert.deepEqual(await quietly(() => m.withoutOffMarketRows(rows)), rows);
  await assert.rejects(m.loadMarketGames(), /could not be read/);
  assert.deepEqual((await quietly(() => m.holdBackOffMarket([spread('Oregon Ducks', '+9.5')], [], { strict: true }))).kept, []);
});

test('the report never sees a wrong expert line, shows the market next to the game, and has no NFL prop on a day without NFL', async () => {
  const p = (team, sport, pick_type, line) => ({ sport, team, opponent: null, pick_type, line, odds: -110, units: 1, capper_id: 'c1', posted_at: `${today}T15:00:00+00:00` });
  harness().db.seed('hb_cappers', [{ id: 'c1', name: 'TPD' }]);
  const later = new Date(Date.now() + 60_000).toISOString();
  harness().db.seed('hb_games', [stored('a', 'basketball_ncaab', 'Oregon Ducks', 'Ohio State Buckeyes', { closing_spread: -9.5, closing_total: 161.5, commence_time: later }), stored('d', 'basketball_ncaab', 'USC Trojans', 'Purdue Boilermakers', { closing_spread: -2.5, commence_time: later })]);
  harness().db.seed('hb_picks', [p('Oregon Ducks', 'ncaab', 'spread', '-4.5'), p('Purdue Boilermakers', 'ncaab', 'spread', '-2'), p('Lawayne McCoy', 'nfl', 'prop', '56.5')]);
  const c = await quietly(() => collect.collectAllData(new Date()));
  assert.deepEqual(c.expertPicks.picks.map((x) => x.team), ['Purdue Boilermakers']);
  assert.equal(marketNote(c.market, 'ncaab', c.espnSchedule.ncaab[0]), ' | market: Ohio State Buckeyes -9.5, total 161.5');
});

test('both writers use the check before anything is saved or shown', () => {
  const read = (f) => readFileSync(new URL(`../../src/${f}`, import.meta.url), 'utf8');
  const engine = read('lib/ai-picks/engine.ts');
  assert.ok(engine.indexOf('{ strict: true }') > 0 && engine.indexOf('{ strict: true }') < engine.indexOf('await savePicks(picks)'));
  for (const f of ['app/api/consensus/route.ts', 'app/api/daily-bets/route.ts', 'lib/daily-ai-picks/collect.ts']) assert.match(read(f), /withoutOffMarketRows\(await fetchHbConsensus\(\[(today|getTodayET\(\))\]/, f);
  const gen = read('lib/daily-ai-picks/generate.ts');
  assert.ok(gen.indexOf('settleParlays(corrected)') > 0 && gen.indexOf('settleParlays(corrected)') < gen.indexOf('await cacheReport(report'));
});

test('the parlays of Dec 30, as published: every total and payout is recalculated', () => {
  const text = readFileSync(new URL('./fixtures-parlays-20261230.md', import.meta.url), 'utf8');
  const { report, settled, removed } = settleParlays(validateParlayMath(text).corrected);
  assert.deepEqual([settled, removed], [3, 1]);
  for (const s of ['3.73x (+273)', '$10 bet pays $37.27', '7.12x (+612)', '$10 bet pays $71.16', '492x (+49,110)', '$2 bet pays $984.21', '$10 → ~$50']) assert.ok(report.includes(s), s);
  for (const s of ['47.30', '81.20', '310x', '30,900', '$622', '25.9x', '2,490', '53.80', '2.09']) assert.ok(!report.includes(s), s);
  assert.equal(settleParlays(report).report, report, 'a second run changes nothing');
});

test('leg prices: one clear price or none', () => {
  assert.equal(legPrice('1. **Alcaraz -1.5 (+120)** — note'), 2.2);
  assert.equal(legPrice('9. **Toronto ML** *(approx -120 market)* → 1.833').toFixed(3), '1.833');
  assert.equal(legPrice('2. Player Over 34.5 → 1.87'), 1.87);
  for (const l of ['3. **Auburn ML** — home dog', '2. ECU +14.5 (-120; or -110)', '2. Player Over 272.5 yards']) assert.ok(Number.isNaN(legPrice(l)), l);
  const two = '## PARLAYS\n1. A (-110)\n2. B (-110)\n- Combined: 3.64x\n1. C (-110)\n2. D (-110)\n- Combined: 9x\n';
  assert.ok(!settleParlays(two).report.includes('9x'));
  const other = '## BEST BETS\n1. A (-110)\n2. B (-110)\n- Combined units: 5\n'; assert.equal(settleParlays(other).report, other);
});

test('a nickname two teams share: held back only when the line is wrong for both', () => {
  const two = [g('a', 'ncaab', 'East Carolina Pirates', 'Memphis Tigers', -18.5), g('b', 'ncaab', 'Rice Owls', 'Missouri Tigers', -4)];
  assert.equal(m.judgePick(spread('Tigers', '-18'), two), 'unknown');
  assert.equal(m.judgePick(spread('Tigers', '+12'), two), 'off');
  const miami = [g('c', 'ncaab', 'Ball State Cardinals', 'Miami (OH) RedHawks', -15), g('d', 'ncaab', 'Miami Hurricanes', 'Duke Blue Devils', -9)];
  assert.equal(m.judgePick(spread('Miami', '+9'), miami), 'ok');
});

test('single expert picks (the Pro feed): today\'s wrong line goes, half-time bets and other days stay', async () => {
  harness().db.seed('hb_games', [stored('a', 'basketball_ncaab', 'Oregon Ducks', 'Ohio State Buckeyes', { closing_spread: -9.5 })]);
  const p = (line, x = {}) => ({ sport: 'NCAAB', team: 'Oregon Ducks', standardizedTeam: 'Oregon Ducks', betType: 'SPREAD', line, date: today, originalPick: `Oregon ${line}`, ...x });
  const rows = [p('-4.5'), p('+9.5'), p('-4.5', { originalPick: 'Oregon 1H -4.5' }), p('-4.5', { betCategory: 'first_half_spread' }), p('-4.5', { date: '2026-12-01' }), p('ML', { betType: 'ML' })];
  assert.deepEqual(await quietly(() => m.withoutOffMarketPicks(rows)), rows.slice(1));
  harness().db.fail({ table: 'hb_games' });
  assert.deepEqual(await quietly(() => m.withoutOffMarketPicks(rows)), rows);
});

test('yesterday is compared with yesterday\'s lines; the total comes from the other row of the same game', async () => {
  const day = new Date(new Date(noon).getTime() - 24 * 3600_000);
  const date = day.toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
  harness().db.seed('hb_games', [stored('y', 'basketball_ncaab', 'Oregon Ducks', 'Ohio State Buckeyes', { closing_spread: -9.5, commence_time: day.toISOString() })]);
  const row = { game_id: 'y', sport: 'ncaab', market: 'spread', side: 'away', team: 'Oregon Ducks', consensus_line: -4.5 };
  assert.deepEqual(await quietly(() => m.withoutOffMarketRows([row], date)), []);
  const twin = [g('e', 'ncaab', 'A Team', 'B Team', null), g('o', 'ncaab', 'A Team', 'B Team', null, 150)];
  assert.deepEqual(await quietly(() => m.dropOffMarketRows([{ ...row, game_id: 'e', market: 'total', side: 'over', team: null, consensus_line: 75 }], twin)), []);
  const read = (f) => readFileSync(new URL(`../../src/${f}`, import.meta.url), 'utf8');
  assert.match(read('app/api/consensus/route.ts'), /withoutOffMarketRows\(await fetchHbConsensus\(\[yesterday\], \{ minCappers: 2 \}\), yesterday\)/);
  assert.match(read('app/api/picks/route.ts'), /withoutOffMarketPicks\(cleanFeedPicks\(/);
});

test('parlay wording: winnings and payout, even money, legs as bullets, a missing leg, odds on their own line', () => {
  const two = (rest, legs = '1. A (-110)\n2. B (+100)') => settleParlays(`## 2-LEG PARLAY\n${legs}\n${rest}\n`).report;
  assert.match(two('- $10 bet pays ~$99'), /\$10 bet pays \$38\.18/);
  assert.match(two('- $10 wins ~$99'), /\$10 wins \$28\.18/);
  assert.match(two('- $10 to win $99'), /\$10 to win \$28\.18/);
  assert.match(two('- $10 bet wins $99 total payout'), /\$38\.18 total payout/);
  assert.doesNotMatch(two('- Combined: 9x', '1. A ML, a strong +EV spot\n2. B (-110)'), /Combined/);
  assert.match(settleParlays('## Dec 30 Team Parlay\n1. A (-110)\n2. B (+100)\n- Combined: 9x\n').report, /3\.82x/);
  assert.match(two('- $10 → $99 profit'), /\$28\.18 profit/);
  assert.match(two('- $10 bet pays $99 for a $89 profit'), /^\*\$10 bet pays \$38\.18\*$/m);
  assert.match(two('- Combined: 9x', '1. A (-110)\n2. B (EVEN)'), /3\.82x/);
  assert.match(two('- Combined: 9x', '- A (-110)\n- B (+100)\n- Both are home teams'), /3\.82x/);
  assert.match(two('- Combined: 9x', '1. A\n   - Odds: -110\n2. B\n   - Odds: +100'), /3\.82x/);
  assert.match(two('- Combined: 9x\n1. Bet early\n', '1. A (-110)\n2. B (+100)').replace(/\n/g, ' '), /^(?!.*9x)/);
  assert.match(two('- Combined: 9x', '1. A over 30 +1500 yards (-110)\n2. B (+100)'), /3\.82x/);
  assert.doesNotMatch(settleParlays('## 3-LEG PARLAY\n1. A (-110)\n2. B (+100)\n- Combined: 9x\n').report, /9x|3\.82x/);
  assert.doesNotMatch(settleParlays('## 3-LEG PARLAY\n- A (-110)\n- B (+100)\n- C\n- Combined: 9x\n- $10 pays $90\n').report, /9x|\$90/);
  const note = two('- Total odds: +999. Bet small.\n- Both teams combined for 150 points at +200 last week');
  assert.match(note, /Combined odds: 3\.82x \(\+282\)\*\* Bet small/); assert.match(note, /combined for 150 points/);
});

test('the report of Dec 31, as published: "Decimal odds" and "American" totals are recalculated, nothing else moves', () => {
  const text = readFileSync(new URL('./fixture-report-20261231.md', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const r = settleParlays(validateParlayMath(text).corrected);
  assert.deepEqual([r.settled, r.removed, r.unread], [4, 1, 0]);
  for (const s of ['3.19x (+219)', '5.74x (+474)', '28.06x (+2,706)', '415x (+41,351)', '$2 to win $54.13', '$2 to win $827.01']) assert.ok(r.report.includes(s), s);
  for (const s of ['+283', '+589', '3.83', '6.89', '2.20 ×', '+554', '6.54']) assert.ok(!r.report.includes(s), s);
  assert.equal(settleParlays(r.report).report, r.report, 'a second run changes nothing');
  const parlays = (report) => report.split(/(?=^## )/m).filter((x) => !/^## .*PARLAY/.test(x)).join('');
  assert.equal(parlays(r.report), parlays(text), 'other sections stay as they were');
});

test('a wrong total does not survive in any wording: it becomes the calculated one or goes', () => {
  const legs = '1. **UCLA Bruins -9.5 (-120)**\n2. **Creighton ML (-135)**\n   - UCLA laid -120 here, fair price';
  const wrong = [
    '- Decimal odds: (120/100+1) × (100/135+1) = 2.20 × 1.741 = **3.83**\n- **American: +283**', '- **American:** +283', '**Decimal:** 3.83', '- Decimal (approx.): 3.83 → +283',
    '- Parlay price: +283', '- Price: +283', '- **Payout odds: +283**', '- Final odds ≈ +283', '- Odds come out to +283', '**+283**', '- 3.83x (+283)', '- About 3.83x your money', '- 2.20 × 1.741 = 3.83',
    '- 2.20 x 1.741 → 3.83', '- That is a strong +283 parlay on two favorites we really like today', '- $10 returns $38.30', '- Payout: $38.30 on a $10 bet', '- Returns about $38.30 for ten dollars',
    '- Odds: +283', '- Roughly 3.83 times your stake', '- A price of plus 283', '| Combined | +283 |', '- Combined American odds: +283', '- Parlay odds: 3.83 (+283)', '- Fair decimal odds = 3.83',
  ];
  for (const w of wrong) {
    const out = settleParlays(`## 🎯 BEST 2-LEG PARLAY\n\n${legs}\n\n${w}\n- 🔥 Both have 5-capper consensus.\n`).report;
    assert.doesNotMatch(out, /283|3\.83|2\.20|38\.30/, w);
    assert.ok(out.includes('1. **UCLA Bruins -9.5 (-120)**') && out.includes('2. **Creighton ML (-135)**') && out.includes('fair price') && out.includes('5-capper consensus'), w);
  }
});

test('PrizePicks parlay: a combined price is made up and goes, the fixed multiple and the legs stay', () => {
  const legs = "1. **Ja'Marr Chase Over 87.5 Yards**\n2. **Devin Vassell Over 10.5 Points** (-127)\n   - KNIGHTLOCKS on over 9.5 (-127)\n3. **Naz Reid Over 16.5 Points**";
  const run = (rest) => settleParlays(validateParlayMath(`## 🏀 BEST PLAYER PROP PARLAY *(PrizePicks lines)*\n\n${legs}\n\n${rest}\n- 🔥 Good spot for all three.\n`).corrected).report;
  for (const w of ['- Decimal (est. -115 avg per leg): 1.87 × 1.87 × 1.87 = **6.54**\n- **American: +754**', '- Decimal: 8.10\n- American: +710', '- Combined odds: +554', '- $10 pays $65.40', '- Power Play at +754']) {
    const out = run(w);
    assert.doesNotMatch(out, /754|8\.10|710|554|6\.54|65\.40/, w);
    assert.ok(out.includes(legs) && out.includes('Good spot'), w);
  }
  for (const keep of ['- 3-pick Power Play pays ~5x stake', '- *3-pick Flex Play pays 2.25x*']) assert.ok(run(keep).includes(keep), keep);
});

test('a price in a note between the legs stays there; the total comes after the last leg', () => {
  for (const note of ['Odds moved from -110 to -120', 'Best odds: -115 at FanDuel', 'UCLA wins 7 of 8; ML is -380', 'Price: -118 elsewhere', 'American: -120']) {
    const out = settleParlays(`## BEST 2-LEG PARLAY\n1. UCLA -9.5 (-120)\n   - ${note}\n2. Creighton ML (-135)\n\n- Combined odds: 3.83x (+283)\n`).report;
    assert.equal(out, `## BEST 2-LEG PARLAY\n1. UCLA -9.5 (-120)\n   - ${note}\n2. Creighton ML (-135)\n\n- **Combined odds: 3.19x (+219)**\n`, note);
  }
});

test('a right total, leg notes and remarks stay; a parlay without any total is counted', () => {
  const say = (rest, head = '## 2-LEG PARLAY') => settleParlays(`${head}\n1. A -9.5 (-120)\n2. B ML (-135)\n${rest}\n`);
  assert.match(say('- American: +219').report, /3\.19x \(\+219\)/);
  for (const note of ['- A opened at +150 on Monday morning before the news broke', '- Both teams are 12-3 and 11-4 this season', '- B covers by 7.5 points', '- A at -120 is the best number', '- Total Over 3 (-120) also looks good']) {
    assert.ok(say(`- American: +219\n${note}`).report.includes(note), note);
  }
  assert.equal(say('- Good luck!').unread, 1);
  const straight = '## TOP 3 STRAIGHT BETS\n1. A (-120)\n2. B (-135)\n- American: +283\n';
  assert.equal(settleParlays(straight).report, straight);
  const ideas = '## PARLAY IDEAS\n- A (-110)\n- B (+120)\n| C | -150 |\n';
  assert.equal(settleParlays(ideas).report, ideas, 'legs that cannot be counted are not thrown away');
});
