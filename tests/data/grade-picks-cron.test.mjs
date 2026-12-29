/**
 * GET /api/cron/grade-picks end to end (the first job the Hetzner scheduler enables).
 * Proves its whole footprint: reads ESPN scoreboards (free), updates only PENDING
 * ai_picks rows from the last 7 days, writes nothing else, and calls no other host.
 * The one optional extra effect (a Discord summary) happens only when
 * AI_PICKS_DISCORD_WEBHOOK is set (it is not set in production).
 */
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { setup, harness, req } from '../harness/helpers.mjs';

const route = await import('../../src/app/api/cron/grade-picks/route.ts');

const dayUTC = (offset) => new Date(Date.now() - offset * 86400000).toISOString().split('T')[0];
const NBA = {
  events: [{
    status: { type: { completed: true } },
    competitions: [{ competitors: [
      { homeAway: 'home', score: '110', team: { displayName: 'Los Angeles Lakers', abbreviation: 'LAL' } },
      { homeAway: 'away', score: '101', team: { displayName: 'Boston Celtics', abbreviation: 'BOS' } },
    ] }],
  }],
};

function seedPicks() {
  harness().db.seed('ai_picks', [
    { id: 'win', pick_date: dayUTC(1), sport: 'NBA', team: 'Lakers', opponent: 'Celtics', bet_type: 'ML', line: null, result: 'PENDING' },
    { id: 'loss', pick_date: dayUTC(1), sport: 'NBA', team: 'Celtics', opponent: 'Lakers', bet_type: 'ML', line: null, result: 'PENDING' },
    { id: 'kprop', pick_date: dayUTC(1), sport: 'NBA', team: 'Lakers', opponent: 'Celtics', bet_type: 'K_OVER', line: 'O 6.5 Ks', result: 'PENDING' },
    { id: 'old', pick_date: dayUTC(10), sport: 'NBA', team: 'Lakers', opponent: 'Celtics', bet_type: 'ML', line: null, result: 'PENDING' },
    { id: 'done', pick_date: dayUTC(1), sport: 'NBA', team: 'Celtics', opponent: 'Lakers', bet_type: 'ML', line: null, result: 'WIN', final_score: 'kept' },
  ]);
}

beforeEach(() => {
  setup({ env: { AI_PICKS_DISCORD_WEBHOOK: undefined } });
  harness().fetchRoutes.set('https://site.api.espn.com/', async (url) =>
    Response.json(url.includes('/basketball/nba/') ? NBA : { events: [] }));
  seedPicks();
});

const run = (headers = { Authorization: `Bearer ${process.env.CRON_SECRET}` }) =>
  route.GET(req('/api/cron/grade-picks', { headers }));
const row = (id) => harness().db.rows('ai_picks').find((r) => r.id === id);

test('grades only pending ai_picks from the last 7 days against ESPN finals', async () => {
  const res = await run();
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.success, true);
  assert.equal(body.aiPicks.graded, 2);

  assert.equal(row('win').result, 'WIN');
  assert.match(row('win').final_score, /Boston Celtics 101 @ Los Angeles Lakers 110/);
  assert.ok(row('win').graded_at);
  assert.equal(row('loss').result, 'LOSS');
  assert.equal(row('kprop').result, 'PENDING', 'K props are not graded from team scores');
  assert.equal(row('old').result, 'PENDING', 'outside the 7-day window: untouched');
  assert.equal(row('done').final_score, 'kept', 'already-graded rows are never rewritten');
});

test('external footprint: ESPN GETs only, no refused calls, and writes touch ai_picks only', async () => {
  await run();
  const f = harness().fetches;
  assert.ok(f.length > 0);
  for (const x of f) {
    assert.ok(x.url.startsWith('https://site.api.espn.com/'), `unexpected host: ${x.url}`);
    assert.equal(x.method, 'GET');
    assert.equal(x.allowed, true);
  }
  const writes = harness().db.log.filter((l) => l.op && !['select', 'rpc'].includes(l.op));
  assert.ok(writes.length > 0);
  for (const w of writes) {
    assert.equal(w.table, 'ai_picks', `unexpected write to ${w.table}`);
    assert.equal(w.op, 'update', `unexpected ${w.op}`);
  }
});

test('Discord summary is posted only when AI_PICKS_DISCORD_WEBHOOK is configured', async () => {
  setup({ env: { AI_PICKS_DISCORD_WEBHOOK: 'https://discord.test/api/webhooks/1/x' } });
  harness().fetchRoutes.set('https://site.api.espn.com/', async (url) =>
    Response.json(url.includes('/basketball/nba/') ? NBA : { events: [] }));
  harness().fetchRoutes.set('https://discord.test/', async () => new Response(null, { status: 204 }));
  seedPicks();
  await run();
  await new Promise((r) => setTimeout(r, 10)); // the post is fire-and-forget
  assert.equal(harness().fetches.filter((x) => x.url.startsWith('https://discord.test/')).length, 1);
});

test('without the cron bearer: 401, no ESPN call, nothing written', async () => {
  for (const headers of [{}, { Authorization: 'Bearer nope' }, { Authorization: process.env.CRON_SECRET }]) {
    assert.equal((await run(headers)).status, 401);
  }
  assert.equal(harness().fetches.length, 0);
  assert.equal(row('win').result, 'PENDING');
});

// ── ESPN refuses the server: grade from our stored finals ──
const YESTERDAY = dayUTC(1);
const final = (sport, away_team, away_score, home_team, home_score, extra = {}) => ({
  sport, home_team, away_team, home_score, away_score, completed: true, commence_time: `${YESTERDAY}T20:00:00Z`, ...extra });
const aiPick = (id, sport, team, opponent, bet_type, line) => ({ id, pick_date: YESTERDAY, sport, team, opponent, bet_type, line, result: 'PENDING' });

test('ESPN refuses (403): picks are graded from stored finals, both teams must match', async () => {
  setup({ env: { AI_PICKS_DISCORD_WEBHOOK: undefined } });
  harness().fetchRoutes.set('https://site.api.espn.com/', async () => new Response('<HTML>Access Denied</HTML>', { status: 403 }));
  harness().db.seed('hb_games', [
    final('icehockey_nhl', 'New York Rangers', 4, 'New Jersey Devils', 2),
    final('basketball_nba', 'Los Angeles Lakers', 100, 'Los Angeles Clippers', 106),
    final('basketball_ncaab', 'Texas Southern Tigers', 60, 'Troy Trojans', 70),
    final('basketball_ncaab', 'Virginia Cavaliers', 71, 'Clemson Tigers', 65),
    final('americanfootball_nfl', 'Buffalo Bills', 20, 'Denver Broncos', 23),
    final('icehockey_nhl', 'Dallas Stars', 3, 'Ottawa Senators', 1, { commence_time: `${dayUTC(2)}T20:00:00Z` }),
    final('icehockey_nhl', 'Calgary Flames', null, 'San Jose Sharks', null),
  ]);
  harness().db.seed('ai_picks', [
    aiPick('ny', 'NHL', 'New York Rangers', 'New Jersey Devils', 'ML', 'ML'),        // "New " is not enough
    aiPick('la', 'NBA', 'Los Angeles Lakers', 'Los Angeles Clippers', 'SPREAD', '+5.5'),
    aiPick('push', 'NBA', 'Los Angeles Clippers', 'Los Angeles Lakers', 'SPREAD', '-6'),
    aiPick('over', 'NCAAB', 'Virginia Cavaliers', 'Clemson Tigers', 'OVER', '135.5'),
    aiPick('under', 'NFL', 'Denver Broncos', 'Buffalo Bills', 'UNDER', '43.5'),
    aiPick('texas', 'NCAAB', 'Texas Longhorns', 'Troy Trojans', 'ML', 'ML'),         // Texas Southern played, not Texas
    aiPick('wrongopp', 'NFL', 'Denver Broncos', 'Las Vegas Raiders', 'ML', 'ML'),    // played someone else
    aiPick('noopp', 'NFL', 'Denver Broncos', 'Unknown', 'ML', 'ML'),
    aiPick('otherday', 'NHL', 'Dallas Stars', 'Ottawa Senators', 'ML', 'ML'),
    aiPick('noscore', 'NHL', 'Calgary Flames', 'San Jose Sharks', 'ML', 'ML'),
    aiPick('prop', 'NFL', 'Denver Broncos', 'Buffalo Bills', 'PROP', 'o65.5'),
  ]);
  assert.equal((await run()).status, 200);
  const got = Object.fromEntries(harness().db.rows('ai_picks').map((x) => [x.id, x.result]));
  assert.deepEqual(got, {
    ny: 'WIN', la: 'LOSS', push: 'PUSH', over: 'WIN', under: 'WIN',
    texas: 'PENDING', wrongopp: 'PENDING', noopp: 'PENDING', otherday: 'PENDING', noscore: 'PENDING', prop: 'PENDING',
  });
  assert.match(row('ny').final_score, /New York Rangers 4 @ New Jersey Devils 2/);
});

test('ESPN answers: a pick against another opponent stays pending', async () => {
  harness().db.seed('ai_picks', [aiPick('stale', 'NBA', 'Lakers', 'Knicks', 'ML', null)]);
  await run();
  assert.equal(row('stale').result, 'PENDING');
});

test('an unclear result stays pending: two different games, odds as a line, 0-0; the bet type decides over or under', async () => {
  setup({ env: { AI_PICKS_DISCORD_WEBHOOK: undefined } });
  harness().fetchRoutes.set('https://site.api.espn.com/', async () => new Response('', { status: 403 }));
  harness().db.seed('hb_games', [
    final('baseball_mlb', 'Chicago Cubs', 5, 'St. Louis Cardinals', 1), final('baseball_mlb', 'Chicago Cubs', 0, 'St. Louis Cardinals', 7),
    final('icehockey_nhl', 'Dallas Stars', 4, 'Ottawa Senators', 3), final('basketball_nba', 'Miami Heat', 0, 'Oklahoma City Thunder', 0),
  ]);
  harness().db.seed('ai_picks', [
    aiPick('split', 'MLB', 'Chicago Cubs', 'St. Louis Cardinals', 'ML', 'ML'),
    aiPick('both', 'MLB', 'Chicago Cubs', 'St. Louis Cardinals', 'OVER', '5.5'),
    aiPick('ou', 'NHL', 'Dallas Stars', 'Ottawa Senators', 'UNDER', 'O/U 5.5'),
    aiPick('odds', 'NHL', 'Dallas Stars', 'Ottawa Senators', 'OVER', '-110'),
    aiPick('oddsline', 'NHL', 'Dallas Stars', 'Ottawa Senators', 'SPREAD', '-110'),
    aiPick('zero', 'NBA', 'Oklahoma City Thunder', 'Miami Heat', 'UNDER', '220.5'),
  ]);
  await run();
  assert.deepEqual(Object.fromEntries(harness().db.rows('ai_picks').map((x) => [x.id, x.result])),
    { split: 'PENDING', both: 'WIN', ou: 'LOSS', odds: 'PENDING', oddsline: 'PENDING', zero: 'PENDING' });
});

test('a failed read of the stored scores is reported', async () => {
  harness().db.fail({ table: 'hb_games' });
  const body = await (await run()).json();
  assert.ok(body.aiPicks.scoreReadErrors > 0);
});
