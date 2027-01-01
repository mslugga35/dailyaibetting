/**
 * 2026-12-28: the report's top bet was Cowboys +3.5, a game played the day before. The ESPN boards were
 * a month old (Next fetch cache) and Sunday's picks were still in Monday's window. Replays that Monday.
 */
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { setup, harness, quietly } from '../harness/helpers.mjs';

const collect = await import('../../src/lib/daily-ai-picks/collect.ts');
const { filterToTodaysGamesAsync } = await import('../../src/lib/consensus/game-schedule.ts');

const now = new Date();
const et = (d) => d.toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
const today = et(now);
const yesterday = et(new Date(now.getTime() - 24 * 3600_000));
const game = (date, away, home, status) => ({ date, shortName: `${away} @ ${home}`, competitions: [{ status: { type: { name: status } },
  competitors: [['home', home], ['away', away]].map(([homeAway, displayName]) => ({
    homeAway, team: { displayName, shortDisplayName: displayName.split(' ').pop(), abbreviation: '' }, records: [{ summary: '1-1' }],
  })) }] });
const sunday = game(`${yesterday}T18:00:00Z`, 'Jacksonville Jaguars', 'Dallas Cowboys', 'STATUS_FINAL');
const monday = game(now.toISOString(), 'New York Giants', 'Detroit Lions', 'STATUS_SCHEDULED');

beforeEach(() => {
  setup();
  harness().fetchRoutes.set('https://site.api.espn.com/', async (url) => Response.json({
    leagues: [{ season: { type: { type: 2 } } }],
    // The default board is the whole week; the dated one is today only.
    events: url.includes('football/nfl') ? (url.includes('dates=') ? [monday] : [sunday, monday]) : [],
  }));
  for (const u of ['https://partner-api.prizepicks.com/', 'https://gamma-api.polymarket.com/', 'https://api.elections.kalshi.com/', 'https://statsapi.mlb.com/']) {
    harness().fetchRoutes.set(u, async () => Response.json(u.includes('gamma') ? [] : {}));
  }
});

test("yesterday's games and picks never reach the report; today's do", async () => {
  const pick = (team, pick_type, posted_at) => ({ sport: 'nfl', team, opponent: null, pick_type, line: '3.5', odds: -110, units: 5, capper_id: 'c1', posted_at });
  harness().db.seed('hb_cappers', [{ id: 'c1', name: 'Hank' }]);
  harness().db.seed('hb_picks', [
    pick('Dallas Cowboys', 'spread', `${yesterday}T21:00:00+00:00`),
    pick('Dak Prescott', 'prop', `${yesterday}T21:00:00+00:00`),
    pick('Detroit Lions', 'spread', `${yesterday}T23:00:00+00:00`),
    pick('Jahmyr Gibbs', 'prop', `${today}T15:00:00+00:00`),
  ]);
  const c = await quietly(() => collect.collectAllData(now));
  assert.deepEqual(c.expertPicks.picks.map((p) => p.team).sort(), ['Detroit Lions', 'Jahmyr Gibbs']);
  assert.deepEqual(c.espnSchedule.nfl.map((g) => g.name), ['New York Giants @ Detroit Lions']);
});

test('a finished or already started game is not offered', () => {
  assert.equal(collect.isUpcomingToday(monday, today), true);
  assert.equal(collect.isUpcomingToday(sunday, today), false);
  assert.equal(collect.isUpcomingToday(game(now.toISOString(), 'A', 'B', 'STATUS_IN_PROGRESS'), today), false);
});

test('AI picks for teams that are not playing are rejected', async () => {
  const { filtered, rejected } = await quietly(() => filterToTodaysGamesAsync(
    ['Buffalo Bills', 'Kansas City Chiefs', 'Philadelphia Eagles', 'Detroit Lions'].map((team) => ({ team, sport: 'NFL' }))));
  assert.deepEqual(filtered.map((p) => p.team), ['Detroit Lions']);
  assert.equal(rejected.length, 3);
});

test('the engine applies that filter before saving, and no schedule read is cached by Next', () => {
  const read = (p) => readFileSync(new URL(`../../src/lib/${p}`, import.meta.url), 'utf8');
  const engine = read('ai-picks/engine.ts');
  assert.ok(engine.indexOf('filterToTodaysGamesAsync(parsed)') > 0);
  assert.ok(engine.indexOf('filterToTodaysGamesAsync(parsed)') < engine.indexOf('await savePicks(picks)'));
  for (const p of ['daily-ai-picks/collect.ts', 'consensus/game-schedule.ts', 'data/espn-scores.ts']) {
    assert.doesNotMatch(read(p), /next:\s*\{\s*revalidate/, p);
  }
});

test('ESPN answers: stored games are not mixed in', async () => {
  harness().db.seed('hb_games', [{ sport: 'americanfootball_nfl', away_team: 'Buffalo Bills', home_team: 'Denver Broncos', status: 'scheduled', commence_time: new Date(Date.now() + 60_000).toISOString() }]);
  const c = await quietly(() => collect.collectAllData(now));
  assert.deepEqual(c.espnSchedule.nfl.map((g) => g.name), ['New York Giants @ Detroit Lions']);
});

const denied = () => new Response('<HTML>Access Denied</HTML>', { status: 403 });
const soon = (sport, away_team, home_team) => ({ sport, away_team, home_team, status: 'scheduled', commence_time: new Date(Date.now() + 60_000).toISOString() });

test('ESPN hangs on one sport: that sport still gets its stored games', async () => {
  harness().fetchRoutes.set('https://site.api.espn.com/', (url, init) => (url.includes('football/nfl')
    ? new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason)))
    : Promise.resolve(denied())));
  harness().db.seed('hb_games', [soon('americanfootball_nfl', 'Buffalo Bills', 'Denver Broncos'), soon('icehockey_nhl', 'Dallas Stars', 'Ottawa Senators')]);
  const c = await quietly(() => collect.collectAllData());
  assert.deepEqual(Object.keys(c.espnSchedule).sort(), ['nfl', 'nhl']);
});

test('stored games fail or hang: what ESPN did answer is kept', async () => {
  harness().fetchRoutes.set('https://site.api.espn.com/', async (url) => (url.includes('football/nfl')
    ? Response.json({ leagues: [{ season: { type: { type: 2 } } }], events: [monday] }) : denied()));
  for (const mode of ['fail', 'hang']) {
    harness().db[mode]({ table: 'hb_games' });
    const c = await quietly(() => collect.collectAllData(now));
    assert.deepEqual(Object.keys(c.espnSchedule), ['nfl'], mode);
  }
});

// 2026-12-29: the report offered Joe Burrow and Nikola Jokic lines on a day neither played.
test('player lines: only games that start later today', async () => {
  const at = Date.parse('2026-12-29T15:20:00Z'), day = '2026-12-29'; // 10:20 AM ET
  const keep = (t) => collect.startsLaterToday(t, day, at);
  assert.equal(keep('2026-12-29T19:00:00.000-05:00'), true);
  assert.equal(keep('2026-12-30T03:30:00Z'), true, '10:30 PM ET is still today');
  assert.equal(keep('2026-12-30T19:00:00.000-05:00'), false, 'tomorrow');
  assert.equal(keep('2027-01-03T13:00:00.000-05:00'), false, 'Sunday');
  assert.equal(keep('2026-12-29T09:00:00.000-05:00'), false, 'already started');
  for (const t of [undefined, '', 'soon']) assert.equal(keep(t), false);

  const line = (id, start) => ({ attributes: { odds_type: 'standard', stat_type: 'Pass Yards', line_score: '280.5', start_time: start }, relationships: { new_player: { data: { id } } } });
  harness().fetchRoutes.set('https://partner-api.prizepicks.com/', async (url) => Response.json(url.includes('league_id=9') ? {
    included: [{ type: 'new_player', id: '1', attributes: { name: 'Today Player' } }, { type: 'new_player', id: '2', attributes: { name: 'Joe Burrow' } }],
    data: [line('1', new Date(Date.now() + 60_000).toISOString()), line('2', new Date(Date.now() + 5 * 86400_000).toISOString())],
  } : {}));
  const c = await quietly(() => collect.collectAllData(now));
  assert.deepEqual(c.prizePicks.map((p) => p.player), ['Today Player']);
});

// 2026-12-29: experts' picks on Nikola Jokic and Donovan Mitchell were posted that day, but neither team played.
test('player picks: a player without a line for a game today is dropped; names are matched loosely enough', async () => {
  const p = (team, sport = 'nfl', pick_type = 'prop') => ({ sport, team, pick_type, opponent: null, line: null, odds: null, units: null, capper_name: team, posted_at: '' });
  const lines = ['Luka Dončić', 'Jabari Smith Jr.', 'Shai Gilgeous-Alexander', 'Stephen Curry', 'Josh Green', 'Chris Paul', 'LeBron James', 'P.J. Washington'].map((player) => ({ sport: 'nfl', player }));
  const names = async (picks, l = lines) => (await quietly(() => collect.dropIdlePlayers({ picks, capperCount: 9 }, l))).picks.map((x) => x.team);
  const stay = ['Luka Doncic', 'Jabari Smith', 'Shai Gilgeous Alexander over 31.5', 'S. Curry', 'STEPHEN CURRY', 'S.Curry over 4.5', 'LOCK S. Curry', 'Detroit Lions'];
  assert.deepEqual(await names([...stay, 'Nikola Jokic', 'Jalen Green', 'Seth Curry', 'Dallas Cowboys', 'Paul George over 22.5', 'James Harden', 'Curry Smith', 'Washington Commanders over 20', ''].map((t) => p(t))), stay);
  // Not a player pick, or a sport without lines: never touched here.
  assert.deepEqual(await names([p('Dallas Cowboys', 'nfl', 'spread'), p('Dylan Raiola', 'ncaaf')]), ['Dallas Cowboys', 'Dylan Raiola']);
  assert.deepEqual(await names([p('Nikola Jokic')], []), ['Nikola Jokic'], 'the source failed: can not be checked');
  // Final review: 45% of that night's NHL players had only "demon" lines. They count as playing; only standard lines are shown.
  const proj = (id, odds_type, days = 0) => ({ attributes: { odds_type, stat_type: 'Rec Yards', line_score: '80.5', start_time: new Date(Date.now() + 60_000 + days * 86400_000).toISOString() }, relationships: { new_player: { data: { id } } } });
  harness().fetchRoutes.set('https://partner-api.prizepicks.com/', async (url) => Response.json(url.includes('league_id=9') ? {
    included: ['Std Player', 'Demon Player', 'Next Week'].map((name, i) => ({ type: 'new_player', id: String(i), attributes: { name } })), data: [proj('0', 'standard'), proj('1', 'demon'), proj('2', 'standard', 5)] } : {}));
  harness().db.seed('hb_cappers', [{ id: 'c1', name: 'Hank' }]);
  harness().db.seed('hb_picks', ['Std Player', 'Demon Player', 'Next Week'].map((team) => ({ ...p(team), capper_id: 'c1', posted_at: `${today}T15:00:00+00:00` })));
  const c = await quietly(() => collect.collectAllData(now));
  assert.deepEqual(c.expertPicks.picks.map((x) => x.team).sort(), ['Demon Player', 'Std Player']);
  assert.deepEqual(c.prizePicks.map((x) => x.player), ['Std Player']);
  const all = { picks: [p('Luka Doncic')], capperCount: 1 };
  assert.equal(await collect.dropIdlePlayers(all, lines), all);
});

// 2026-12-29, as published: 10 legs worth 475x shown as 104x, and a +145 leg multiplied as 1.45.
test('parlays listed one leg per line: total, price and payout are corrected; a right one is untouched', async () => {
  const { validateParlayMath } = await import('../../src/lib/daily-ai-picks/parlay-math.ts');
  const legs = ['est. -180) → 1.56', '-110) → 1.91', '-110) → 1.91', '-110) → 1.91'].map((l, i) => `${i + 1}. **Team ${i} ML** (${l}`);
  const ten = ['## 10-LEG HIGH-PROBABILITY PARLAY ($2 stake)', ...legs, ...[1.91, 1.87, 1.87, 1.87, 1.87, 1.87].map((d, i) => `${i + 5}. **Player ${i} OVER 34.5** → ${d}`), '', '- **Combined decimal: ~104x**', '- **American: approx. +10,300**', '- **$2 bet → ~$208 potential return**', ''].join('\n');
  const a = validateParlayMath(ten);
  assert.equal(a.issues.length, 1);
  assert.match(a.corrected, /Combined decimal: ~47\dx/); assert.match(a.corrected, /approx\. \+47\d\d\d/); assert.match(a.corrected, /\$2 bet → ~\$9[45]\d /); assert.ok(!/104|10,300|208/.test(a.corrected));
  const five = ['## 5-LEG LONG-SHOT PARLAY', '1. **Oilers ML** — est. +145', '2. **Wildcats -15.5 (-110)**', '3. **A OVER 94.5**', '4. **B OVER 6.5**', '5. **C OVER 272.5**', '- Decimal combo: **1.45 × 1.91 × 2.00 × 1.87 × 2.00 = ~20.8**', '- **American odds: approx. +1980**', '- **$2 bet → ~$42 potential return**', ''].join('\n');
  const b = validateParlayMath(five).corrected;
  assert.match(b, /2\.45 × 1\.91 × 2\.00 × 1\.87 × 2\.00 = ~35\.0/); assert.match(b, /approx\. \+3400/); assert.match(b, /\$2 bet → ~\$70 /);
  for (const right of [ten.replace('104x', '475x').replace('10,300', '47,400').replace('$208', '$950'), '## BEST 2-LEG PARLAY\n- CAR ML → **1.56**\n- **Combined: 1.56 × 1.91 = 2.98 → +198 American**\n']) assert.equal(validateParlayMath(right).corrected, right);
});

test('listed parlays: a correct or unclear one is never touched; the prompt\'s bold titles are read', async () => {
  const { validateParlayMath } = await import('../../src/lib/daily-ai-picks/parlay-math.ts');
  const legs = '1. **A -3.5 (-110)**\n2. **B ML** (-110)\n';
  for (const total of ['Combined odds: +264', 'Combined (2 legs): 3.65', 'Combined decimal: 3.65x', 'Combined decimal odds: **~3.6**']) {
    const r = `## 2-LEG PARLAY\n${legs}- ${total}\n- $5 bet → ~$18\n`; assert.equal(validateParlayMath(r).corrected, r, total);
  }
  assert.match(validateParlayMath(`## 2-LEG PARLAY\n${legs}- Combined decimal: 9.00\n- Combined American: +800\n`).corrected, /decimal: 3\.64\n- Combined American: \+264/);
  const two = `## PARLAYS\n${legs}- Combined decimal: 3.65\n\n${legs}- Combined decimal: 3.65\n`; assert.equal(validateParlayMath(two).corrected, two);
  assert.equal(validateParlayMath(`**BEST 2-LEG PARLAY** ($5 stake)\n${legs}- Combined decimal: 9.10\n- $5 stake → $45 payout\n`).corrected, `**BEST 2-LEG PARLAY** ($5 stake)\n${legs}- Combined decimal: 3.64\n- $5 stake → $18 payout\n`);
});

// Keep this one last: it sets the clock to 10 AM ET, and the games it caches would look fresh to any later test that runs
// before 10 AM.
test('ESPN refuses the server (403): the schedule comes from our stored games, today and not started only', async () => {
  // Pinned to 10 AM ET, when the job runs, so the result does not depend on the time of the test run.
  const real = Date.now, at = new Date(`${today}T15:00:00Z`).getTime();
  const row = (sport, away_team, home_team, h, status = 'scheduled') => ({ sport, away_team, home_team, status, commence_time: new Date(at + h * 3600_000).toISOString() });
  harness().fetchRoutes.set('https://site.api.espn.com/', async () => new Response('<HTML>Access Denied</HTML>', { status: 403 }));
  harness().db.seed('hb_games', [
    row('icehockey_nhl', 'Dallas Stars', 'Ottawa Senators', 9),
    row('icehockey_nhl', 'Dallas Stars', 'Ottawa Senators', 9),        // stored twice
    row('icehockey_nhl', 'Vegas Golden Knights', 'Minnesota Wild', -2), // already started
    row('icehockey_nhl', 'Boston Bruins', 'Utah Mammoth', 27),          // tomorrow
    row('icehockey_nhl', 'Calgary Flames', 'San Jose Sharks', 9, 'postponed'),
    row('basketball_ncaab', 'Virginia Cavaliers', 'Clemson Tigers', 2),
  ]);
  Date.now = () => at;
  try {
    const c = await quietly(() => collect.collectAllData(new Date(at)));
    assert.deepEqual((c.espnSchedule.nhl ?? []).map((g) => g.name), ['Dallas Stars @ Ottawa Senators']);
    assert.deepEqual((c.espnSchedule.ncaab ?? []).map((g) => g.name), ['Virginia Cavaliers @ Clemson Tigers']);
    assert.equal(c.espnSchedule.nba, undefined); // nothing stored: left out, never guessed
  } finally { Date.now = real; }
});
