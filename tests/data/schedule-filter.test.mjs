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
          harness().db.seed('hb_games', playing.map((s) => `${s} Mascots`).map((team, i) => (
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

test('college picks with betting text, rank or opponent keep their own school, on the raw and normalized path', async () => {
  setup();
  const realNow = Date.now;
  const later = realNow() + 9 * 3600_000;
  Date.now = () => later;
  try {
    harness().fetchRoutes.set('https://site.api.espn.com/', async (url) => Response.json({
      events: url.includes('mens-college-basketball') ? [...featured, game('Duke Devils', 'Miami Hurricanes'), game('Miami (OH) RedHawks', 'Alabama Tide')] : [],
    }));
    const forms = (school) => ['', ' 1H', ' 1H -2.5', ' (-3.5)', ' ML', ' moneyline', ' ML (-150) 3 units', ' -3.5 -110', ' -3.5 2u', ' -4½ (1.5u)', ' PK', ' TT o72.5', ' team total over 70', ' vs Kansas over 150.5', ' @ Kansas u140', '/Kansas Over 140.5'].map((f) => school + f)
      .concat(`#5 ${school}`, `No. 5 ${school} -3`, `Over 140.5 ${school}/Kansas`);
    const kept = async (names) => {
      const raw = names.map((team) => ({ team, sport: 'NCAAB' }));
      const norm = normalizePicks(names.map((n, i) => ({ service: `c${i}`, pick: n, matchup: '', league: 'NCAAB', date: getTodayET() })));
      return Promise.all([raw, norm].map(async (picks) => (await quietly(() => filterToTodaysGamesAsync(picks))).filtered.length));
    };
    for (const school of ['Duke', 'Miami (FL)', 'Miami (OH)', 'Alabama']) assert.deepEqual(await kept(forms(school)), [19, 19], school);
    for (const school of ['Duke State', 'Alabama State', 'North Alabama', 'Texas']) assert.deepEqual(await kept(forms(school)), [0, 0], school);
  } finally { Date.now = realNow; }
});

// 2026-12-29: an idle Edmonton Oilers pick passed because Montreal played ("mont" is in "Edmonton").
test('NHL slate of 2026-12-29: the 22 teams that play pass, the 10 idle ones do not, by full name and by mascot', async () => {
  setup({ env: { NEXT_PUBLIC_SUPABASE_URL: 'https://stub.supabase.co', SUPABASE_SERVICE_ROLE_KEY: 'stub' } });
  const realNow = Date.now;
  const at = realNow() + 24 * 3600_000; Date.now = () => at; // past the 30 min cache of every test above
  try {
    const slate = [['Columbus Blue Jackets', 'Montréal Canadiens'], ['Dallas Stars', 'Ottawa Senators'], ['Nashville Predators', 'Tampa Bay Lightning'], ['Detroit Red Wings', 'New York Rangers'],
      ['Carolina Hurricanes', 'Pittsburgh Penguins'], ['Vegas Golden Knights', 'Chicago Blackhawks'], ['San Jose Sharks', 'Calgary Flames'], ['St Louis Blues', 'Colorado Avalanche'],
      ['New Jersey Devils', 'Utah Mammoth'], ['Philadelphia Flyers', 'Seattle Kraken'], ['Toronto Maple Leafs', 'Anaheim Ducks']];
    const idle = ['Edmonton Oilers', 'New York Islanders', 'Los Angeles Kings', 'Boston Bruins', 'Buffalo Sabres', 'Florida Panthers', 'Minnesota Wild', 'Vancouver Canucks', 'Washington Capitals', 'Winnipeg Jets'];
    harness().fetchRoutes.set('https://site.api.espn.com/', async () => new Response('denied', { status: 403 }));
    harness().db.seed('hb_games', slate.map(([away_team, home_team]) => ({ sport: 'icehockey_nhl', away_team, home_team, commence_time: `${getTodayET()}T20:00:00Z` })));
    const mascot = (t) => t.replace(/^(New York|New Jersey|San Jose|Los Angeles|Tampa Bay|St Louis|\S+) /, '');
    for (const form of [(t) => t, mascot]) {
      const all = [...slate.flat(), ...idle].map(form);
      const { filtered } = await quietly(() => filterToTodaysGamesAsync(all.map((team) => ({ sport: 'NHL', team }))));
      assert.deepEqual(filtered.map((p) => p.team), slate.flat().map(form));
    }
  } finally { Date.now = realNow; }
});

test('pro teams match on whole words: look-alike idle teams are dropped, betting text and nicknames are not', async () => {
  const slates = { baseball_mlb: ['MLB', ['Boston Red Sox', 'Toronto Blue Jays'], ['Red Sox', 'Red Sox -1.5', 'Jays ML', 'Boston'], ['Cincinnati Reds', 'Reds', 'Chicago White Sox']],
    basketball_nba: ['NBA', ['Charlotte Hornets', 'Minnesota Timberwolves'], ['Hornets', 'Wolves -4', 'Hornets ML (-120)', 'Charlotte'], ['Brooklyn Nets', 'Nets', 'Nets +5']],
    icehockey_nhl: ['NHL', ['Nashville Predators', 'New York Rangers'], ['Preds', 'Rangers Money Line', 'Rangers to win', 'The Predators', 'NSH Predators', 'Preds/Rangers over 6', 'Rangers ML', 'Rangers -1.5', 'NY Rangers', 'Nashville'], ['New York Islanders', 'Isles', 'Edmonton Oilers ML', 'Oilers/Kings over 6']] };
  setup({ env: { NEXT_PUBLIC_SUPABASE_URL: 'https://stub.supabase.co', SUPABASE_SERVICE_ROLE_KEY: 'stub' } });
  const realNow = Date.now, at = realNow() + 48 * 3600_000; Date.now = () => at;
  try {
    harness().fetchRoutes.set('https://site.api.espn.com/', async () => new Response('denied', { status: 403 }));
    harness().db.seed('hb_games', Object.entries(slates).map(([sport, [, [away_team, home_team]]]) => ({ sport, away_team, home_team, commence_time: `${getTodayET()}T20:00:00Z` })));
    for (const [sport, , play, idle] of Object.values(slates)) {
      const { filtered } = await quietly(() => filterToTodaysGamesAsync([...play, ...idle].map((team) => ({ sport, team }))));
      assert.deepEqual(filtered.map((p) => p.team), play, sport);
    }
  } finally { Date.now = realNow; }
});

test('matchup picks: every pair of a slate passes in every spelling, a pair of idle teams does not', async () => {
  const play = ['Atlanta Hawks', 'Boston Celtics', 'Los Angeles Lakers', 'Golden State Warriors', 'Philadelphia 76ers', 'Portland Trail Blazers', 'New York Knicks', 'Oklahoma City Thunder'];
  setup({ env: { NEXT_PUBLIC_SUPABASE_URL: 'https://stub.supabase.co', SUPABASE_SERVICE_ROLE_KEY: 'stub' } });
  const realNow = Date.now, at = realNow() + 72 * 3600_000; Date.now = () => at;
  try {
    harness().fetchRoutes.set('https://site.api.espn.com/', async () => new Response('denied', { status: 403 }));
    harness().db.seed('hb_games', [0, 2, 4, 6].map((i) => ({ sport: 'basketball_nba', away_team: play[i], home_team: play[i + 1], commence_time: `${getTodayET()}T20:00:00Z` })));
    const short = (t) => t.split(' ').pop(), picks = [];
    for (const a of play) for (const b of play) if (a !== b) for (const f of [(t) => t, short]) for (const sep of ['/', ' / ', ' @ ', ' vs ', ' vs. ', ' at ']) picks.push(`${f(a)}${sep}${f(b)}`, `${f(a)}${sep}${f(b)} over 220.5`);
    const run = async (list) => (await quietly(() => filterToTodaysGamesAsync(list.map((team) => ({ sport: 'NBA', team }))))).filtered.map((p) => p.team);
    assert.deepEqual(await run(picks), picks);
    assert.deepEqual(await run(['Nets/Bulls over 220', 'Brooklyn Nets @ Chicago Bulls', 'Nets vs Heat', '/', 'over 220']), []);
  } finally { Date.now = realNow; }
});
