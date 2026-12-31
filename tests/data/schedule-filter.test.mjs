/** The "is this team playing today" filter must not drop teams that do play (review of PR #20). */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setup, harness, quietly } from '../harness/helpers.mjs';

const { normalizePicks } = await import('../../src/lib/consensus/consensus-builder.ts');
const { getTodayET } = await import('../../src/lib/utils/date.ts');
const { filterToTodaysGamesAsync, teamWords, namedTeams } = await import('../../src/lib/consensus/game-schedule.ts');

/** One league per line: NBA, NFL, NHL, MLB. */
const PRO_TEAMS = `Atlanta Hawks|Boston Celtics|Brooklyn Nets|Charlotte Hornets|Chicago Bulls|Cleveland Cavaliers|Dallas Mavericks|Denver Nuggets|Detroit Pistons|Golden State Warriors|Houston Rockets|Indiana Pacers|Los Angeles Clippers|Los Angeles Lakers|Memphis Grizzlies|Miami Heat|Milwaukee Bucks|Minnesota Timberwolves|New Orleans Pelicans|New York Knicks|Oklahoma City Thunder|Orlando Magic|Philadelphia 76ers|Phoenix Suns|Portland Trail Blazers|Sacramento Kings|San Antonio Spurs|Toronto Raptors|Utah Jazz|Washington Wizards
Arizona Cardinals|Atlanta Falcons|Baltimore Ravens|Buffalo Bills|Carolina Panthers|Chicago Bears|Cincinnati Bengals|Cleveland Browns|Dallas Cowboys|Denver Broncos|Detroit Lions|Green Bay Packers|Houston Texans|Indianapolis Colts|Jacksonville Jaguars|Kansas City Chiefs|Las Vegas Raiders|Los Angeles Chargers|Los Angeles Rams|Miami Dolphins|Minnesota Vikings|New England Patriots|New Orleans Saints|New York Giants|New York Jets|Philadelphia Eagles|Pittsburgh Steelers|San Francisco 49ers|Seattle Seahawks|Tampa Bay Buccaneers|Tennessee Titans|Washington Commanders
Anaheim Ducks|Boston Bruins|Buffalo Sabres|Calgary Flames|Carolina Hurricanes|Chicago Blackhawks|Colorado Avalanche|Columbus Blue Jackets|Dallas Stars|Detroit Red Wings|Edmonton Oilers|Florida Panthers|Los Angeles Kings|Minnesota Wild|Montreal Canadiens|Nashville Predators|New Jersey Devils|New York Islanders|New York Rangers|Ottawa Senators|Philadelphia Flyers|Pittsburgh Penguins|San Jose Sharks|Seattle Kraken|St Louis Blues|Tampa Bay Lightning|Toronto Maple Leafs|Utah Mammoth|Vancouver Canucks|Vegas Golden Knights|Washington Capitals|Winnipeg Jets
Arizona Diamondbacks|Atlanta Braves|Baltimore Orioles|Boston Red Sox|Chicago Cubs|Chicago White Sox|Cincinnati Reds|Cleveland Guardians|Colorado Rockies|Detroit Tigers|Houston Astros|Kansas City Royals|Los Angeles Angels|Los Angeles Dodgers|Miami Marlins|Milwaukee Brewers|Minnesota Twins|New York Mets|New York Yankees|Athletics|Philadelphia Phillies|Pittsburgh Pirates|San Diego Padres|San Francisco Giants|Seattle Mariners|St Louis Cardinals|Tampa Bay Rays|Texas Rangers|Toronto Blue Jays|Washington Nationals`;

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
    icehockey_nhl: ['NHL', ['Detroit Red Wings', 'New York Rangers'], ['Wings', 'Wings ML', 'Red Wings', 'DET Red Wings', 'Rangers in regulation', 'Rangers o/u 6.5', 'Rangers Money Line', 'Rangers to win', 'The Red Wings', 'Wings/Rangers over 6', 'Rangers ML', 'Rangers -1.5', 'NY Rangers', 'Detroit'], ['New York Islanders', 'Isles', 'Edmonton Oilers ML', 'Oilers/Kings over 6']] };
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

// Final review of 63d177a1: a tag or qualifier that was not on a list dropped teams that play.
test('words around the team never decide: every pro team is named in every wrapping, and only that team', async () => {
  const { teamMappings } = await import('../../src/lib/consensus/team-mappings.ts');
  const wraps = ['LOCK x', 'Live bet x', 'CASH x', 'POTD: x', 'MAX BET x', 'Lock: x', "x's ML", 'x 1P ML', 'x 3-way', 'x OT', "x pk'em", 'x to cover', 'x-3.5', 'x -3½ -110 at PlayMGM', 'x first 5 ML', 'Over 6 x', 'x wins', 'x 60 min'];
  for (const sport of ['MLB', 'NBA', 'NFL', 'NHL']) for (const [team, names] of Object.entries(teamMappings[sport])) for (const name of names.filter((n) => n.replace(/[^a-z0-9]/gi, '').length > 3)) for (const w of wraps) {
    assert.deepEqual(namedTeams(w.replace('x', name), sport), [team], `${sport} ${w.replace('x', name)}`);
  }
  // Full name, nickname and city of all 124: one team each, except the cities with two.
  const slates = { NBA: 0, NFL: 1, NHL: 2, MLB: 3 }, two = new Set(['new york', 'los angeles', 'la', 'chicago']);
  for (const [sport, n] of Object.entries(slates)) for (const full of PRO_TEAMS.split('\n')[n].split('|')) {
    const nick = /(Red Sox|White Sox|Blue Jays|Blue Jackets|Red Wings|Maple Leafs|Golden Knights|Trail Blazers|\S+)$/.exec(full)[1], city = full.slice(0, -nick.length).trim();
    const [team, ...others] = namedTeams(full, sport);
    assert.ok(team && others.length === 0, `${sport} ${full}`);
    for (const w of wraps) {
      assert.deepEqual(namedTeams(w.replace('x', full), sport), [team], w.replace('x', full));
      assert.deepEqual(namedTeams(w.replace('x', nick), sport), [team], w.replace('x', nick));
      if (city) { const c = namedTeams(w.replace('x', city), sport); assert.ok(c.includes(team) && (c.length === 1 || two.has(city.toLowerCase())), `${sport} ${w.replace('x', city)}: ${c}`); }
    }
  }
  for (const text of ['Lakers-76ers over 220', 'Lakers 76ers u220', 'LA Lakers @ Philly', 'Los Angeles Lakers vs. Philadelphia 76ers ML']) assert.deepEqual(namedTeams(text, 'NBA').sort(), ['76ers', 'Lakers'], text);
  assert.deepEqual(namedTeams('New York', 'NHL').sort(), ['Islanders', 'Rangers (NHL)']);
  assert.deepEqual(namedTeams('Rangers/Islanders over 6', 'NHL').sort(), ['Islanders', 'Rangers (NHL)']);
  assert.deepEqual(namedTeams('PHI -3', 'NBA'), ['76ers']);
  assert.deepEqual(namedTeams('no as in min over 220', 'NBA'), []);
  assert.deepEqual(namedTeams('Over 220', 'NBA'), []);

  setup({ env: { NEXT_PUBLIC_SUPABASE_URL: 'https://stub.supabase.co', SUPABASE_SERVICE_ROLE_KEY: 'stub' } });
  const realNow = Date.now, at = realNow() + 96 * 3600_000; Date.now = () => at;
  try {
    harness().fetchRoutes.set('https://site.api.espn.com/', async () => new Response('denied', { status: 403 }));
    harness().db.seed('hb_games', [['icehockey_nhl', 'Detroit Red Wings', 'New York Rangers'], ['icehockey_nhl', 'Utah Mammoth', 'Montréal Canadiens'], ['basketball_nba', 'Los Angeles Lakers', 'Philadelphia 76ers']]
      .map(([sport, away_team, home_team]) => ({ sport, away_team, home_team, commence_time: `${getTodayET()}T20:00:00Z` })));
    const run = async (sport, list) => (await quietly(() => filterToTodaysGamesAsync(list.map((team) => ({ sport, team }))))).filtered.map((p) => p.team);
    const play = ['LOCK Red Wings', 'LOCK Rangers', 'Rangers 1P ML', 'Rangers 3-way', 'Over 6 Rangers', 'LOCK Mammoth', 'Utah ML', 'CASH Detroit', 'Live bet Montreal', 'Wings', 'NY Rangers', 'New York Rangers PL'];
    assert.deepEqual(await run('NHL', [...play, 'LOCK Oilers', 'CASH Edmonton', 'New York Islanders', 'LOCK Islanders', 'Oilers-1.5', 'MAX BET Boston']), play);
    const nba = ['Lakers-3.5', 'Lakers-76ers over 220', 'Philly ML', 'LA Lakers', 'LOCK Sixers'];
    assert.deepEqual(await run('NBA', [...nba, 'LA Clippers', 'LOCK Nets', 'Denver-4', 'Nuggets/Celtics over 220']), nba);
  } finally { Date.now = realNow; }
});

// "win" once cut "Detroit Red Wings" to "detroit red": no betting word may cut a team name, in any league.
test('every pro team: the name is never cut, and betting text after it always is', () => {
  const teams = PRO_TEAMS.split(/[|\n]/);
  assert.equal(teams.length, 124);
  for (const team of teams) {
    const want = team.toLowerCase().split(' ');
    for (const text of ['', ' ML', ' Money Line', ' to win', ' in regulation', ' -3.5', ' +7 (-110)', ' PK', ' 1H -2', ' over 45.5', ' team total u24.5', ' (-120) 3u']) assert.deepEqual(teamWords(team + text), want, team + text);
  }
});

/** ESPN refuses the server (403), so only the stored games are known, as on 2026-12-31. */
async function onStoredGames(hours, games, picks) {
  setup({ env: { NEXT_PUBLIC_SUPABASE_URL: 'https://stub.supabase.co', SUPABASE_SERVICE_ROLE_KEY: 'stub' } });
  const realNow = Date.now;
  const later = realNow() + hours * 3600_000; // past the 30 min cache
  Date.now = () => later;
  try {
    harness().fetchRoutes.set('https://site.api.espn.com/', async () => new Response('no', { status: 403 }));
    const day = (n) => new Date(new Date(`${getTodayET()}T00:00:00Z`).getTime() + n * 86_400_000).toISOString().slice(0, 10);
    harness().db.seed('hb_games', games.map(([sport, away, home, dayOffset, time]) => ({ sport, away_team: away, home_team: home, commence_time: `${day(dayOffset)}T${time}Z` })));
    const { filtered } = await quietly(() => filterToTodaysGamesAsync(picks.map(([sport, team]) => ({ sport, team }))));
    return filtered.map((p) => p.team);
  } finally { Date.now = realNow; }
}

test('Dec 31: with only four bowl games today, a bowl played yesterday is dropped and today\'s bowls stay', async () => {
  const cfb = 'americanfootball_ncaaf';
  const bowls = [['SMU Mustangs', 'UCLA Bruins'], ['Nebraska Cornhuskers', 'Florida Gators'], ['Ole Miss Rebels', 'USC Trojans'], ['Missouri Tigers', 'Baylor Bears']];
  const kept = await onStoredGames(500, [...bowls.map(([a, h]) => [cfb, a, h, 0, '20:00:00']), [cfb, 'Miami Hurricanes', 'Utah Utes', -1, '20:00:00']], [
    ['NCAAF', 'MIAMI FLORIDA/Utah'], ['NCAAF', 'Miami'], ['NCAAF', 'Utah Utes'], ['NCAAF', 'Oregon Ducks'],
    ['NCAAF', 'UCLA Bruins'], ['NCAAF', 'UCLA'], ['NCAAF', 'SMU'], ['NCAAF', 'Florida Gators/Nebraska'], ['NCAAF', 'Nebraska Cornhuskers'], ['NCAAF', 'USC Trojans/Ole Miss'], ['NCAAF', 'Baylor/Missouri'],
  ]);
  assert.deepEqual(kept, ['UCLA Bruins', 'UCLA', 'SMU', 'Florida Gators/Nebraska', 'Nebraska Cornhuskers', 'USC Trojans/Ole Miss', 'Baylor/Missouri']);
});

test('basketball list still arriving: an unlisted team stays, one that played yesterday goes, unless it plays again today', async () => {
  const cbb = 'basketball_ncaab';
  const kept = await onStoredGames(502, [[cbb, 'Duke Blue Devils', 'Creighton Bluejays', 0, '20:00:00'], [cbb, 'Oregon Ducks', 'Ohio State Buckeyes', -1, '20:00:00'], [cbb, 'Creighton Bluejays', 'Iowa Hawkeyes', -1, '20:00:00']], [
    ['NCAAB', 'Elon Phoenix'], ['NCAAB', 'Oregon Ducks'], ['NCAAB', 'Ohio State'], ['NCAAB', 'Iowa/Creighton'], ['NCAAB', 'Creighton Bluejays'], ['NCAAB', 'Duke'],
  ]);
  assert.deepEqual(kept, ['Elon Phoenix', 'Creighton Bluejays', 'Duke']);
});
