/** The "is this team playing today" filter must not drop teams that do play (review of PR #20). */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setup, harness, quietly } from '../harness/helpers.mjs';

const { normalizePicks } = await import('../../src/lib/consensus/consensus-builder.ts');
const { getTodayET } = await import('../../src/lib/utils/date.ts');
const { filterToTodaysGamesAsync } = await import('../../src/lib/consensus/game-schedule.ts');

const game = (away, home) => ({ date: new Date().toISOString(), competitions: [{ competitors: [home, away].map((displayName) => (
  { team: { displayName, location: displayName.split(' ').slice(0, -1).join(' '), shortDisplayName: displayName.split(' ').pop(), abbreviation: displayName.slice(0, 3).toUpperCase() } })) }] });
const featured = Array.from({ length: 6 }, (_, i) => game(`Featured${i} Aces`, `Listed${i} Kings`));

test('no-NFL day: NHL and college teams with NFL nicknames, unranked teams and one failed read all survive', async () => {
  setup();
  let nhlReads = 0;
  harness().fetchRoutes.set('https://site.api.espn.com/', async (url) => {
    if (url.includes('hockey/nhl')) return ++nhlReads === 1 ? new Response('down', { status: 500 }) : Response.json({ events: [game('Winnipeg Jets', 'Florida Panthers')] });
    if (url.includes('mens-college-basketball')) return Response.json({ events: url.includes('groups=50') ? [...featured, game('Toledo Rockets', 'Eastern Michigan Eagles'), game('Texas Southern Tigers', 'Kansas City Roos')] : featured });
    return Response.json({ events: [] });
  });
  const pick = (sport, team) => ({ sport, team });
  const { filtered, rejected } = await quietly(() => filterToTodaysGamesAsync([
    pick('NHL', 'Florida Panthers'), pick('NHL', 'Winnipeg Jets'), pick('NCAAB', 'Toledo Rockets'), pick('NCAAB', 'Eastern Michigan Eagles'),
    pick('NCAAB', 'Toledo'), pick('NCAAB', 'Texas Longhorns'), pick('NCAAB', 'Texas'), pick('NCAAB', 'Kansas Jayhawks'),
    pick('NCAAB', 'Dallas Cowboys'), pick('NFL', 'Buffalo Bills'), pick('NHL', 'Boston Bruins'),
  ]));
  assert.deepEqual(filtered.map((p) => p.team), ['Florida Panthers', 'Winnipeg Jets', 'Toledo Rockets', 'Eastern Michigan Eagles', 'Toledo']);
  assert.deepEqual(rejected.map((p) => p.team), ['Texas Longhorns', 'Texas', 'Kansas Jayhawks', 'Dallas Cowboys', 'Buffalo Bills', 'Boston Bruins']);
});

// Through normalizePicks, as the consensus pages do: it shortens "Texas Southern" to "Texas" before the filter.
const PAIRS = [['Texas', 'Texas Southern'], ['Texas', 'Texas A&M'], ['Florida', 'Florida Gulf Coast'], ['Kansas', 'Kansas City'], ['Seattle U', 'Washington'], ['App State', 'Citadel'], ['Missouri State', 'Missouri S&T']];
for (const source of ['ESPN', 'odds feed']) {
  for (const side of [0, 1]) {
    test(`college, ${source}: school ${side} of each pair plays, only that one is kept`, async () => {
      setup({ env: { NEXT_PUBLIC_SUPABASE_URL: 'https://stub.supabase.co', SUPABASE_SERVICE_ROLE_KEY: 'stub' } });
      const realNow = Date.now;
      const later = realNow() + (source === 'ESPN' ? 1 : 3) * 3600_000 + side * 3600_000; // past the 30 min cache
      Date.now = () => later;
      try {
        const playing = PAIRS.map((p) => p[side]);
        harness().fetchRoutes.set('https://site.api.espn.com/', async (url) => Response.json({
          events: source === 'ESPN' && url.includes('mens-college-basketball') ? [...featured, ...playing.map((s, i) => game(`${s} Mascots`, `Filler${i} Kings`))] : [],
        }));
        if (source === 'odds feed') {
          // The feed has no separate school name, so list each school as picks write it.
          harness().db.seed('hb_games', [...playing, ...Array.from({ length: 20 }, (_, i) => `Filler${i} Kings`)].map((team, i) => (
            { sport: 'basketball_ncaab', home_team: team, away_team: `Visitor${i} Aces`, commence_time: `${getTodayET()}T20:00:00Z` })));
        }
        const picks = normalizePicks(PAIRS.flat().map((team, i) => ({ service: `c${i}`, pick: `${team} -3.5`, matchup: '', league: 'NCAAB', date: getTodayET() })));
        assert.equal(picks.length, PAIRS.flat().length);
        const { filtered } = await quietly(() => filterToTodaysGamesAsync(picks));
        assert.deepEqual(filtered.map((p) => p.team).sort(), PAIRS.flat().filter((team) => playing.includes(team)).sort());
      } finally { Date.now = realNow; }
    });
  }
}
