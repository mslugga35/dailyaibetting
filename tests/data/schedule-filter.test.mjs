/** The "is this team playing today" filter must not drop teams that do play (review of PR #20). */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setup, harness, quietly } from '../harness/helpers.mjs';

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
