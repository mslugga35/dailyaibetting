/**
 * Data collectors for DailyAI Picks report.
 * Gathers all data sources into a single structured context for the AI prompt.
 *
 * Sources (all network, all free; nothing is read from the local filesystem):
 *   1. Supabase hb_picks — expert picks from Discord + scrapers
 *   2. ESPN API — multi-sport scoreboards; also decides which sports are in season
 *   3. PrizePicks API — prop lines, only for in-season leagues
 *   4. MLB Stats API — probable pitchers, only while MLB is in season
 *   5. Polymarket / Kalshi — market prices (Kalshi series filtered to in-season sports)
 *
 * BallparkPal and Statcast were removed 2026-11-17: both were MLB-only caches that
 * existed only on one local box, and the report must follow the calendar instead
 * of assuming baseball. See ./season.ts.
 *
 * @created 2026-03-27
 */

import { getSupabaseAdmin } from '@/lib/api-helpers';
import { getTodayET, getYesterdayET, toEasternDate } from '@/lib/utils/date';
import { filterToTodaysGamesAsync } from '@/lib/consensus/game-schedule';
import { withoutReplacedGames } from '@/lib/consensus/replaced-games';
import { holdBackOffMarket, loadMarketGames, withoutOffMarketRows, type MarketGame } from '@/lib/consensus/market-check';
import { getConsensusSource, fetchHbConsensus, toConsensusPick } from '@/lib/data/hb-consensus';
import type { SharedConsensusLite } from '@/lib/ai-picks/consensus-section';
import {
  TRACKED_SPORTS, decideInSeasonSports, normalizeSport,
  type EspnSeasonSignal, type TrackedSport,
} from './season';

export interface ReportContext {
  date: string;
  expertPicks: { picks: ExpertPick[]; capperCount: number };
  /** Shared consensus groups (CONSENSUS_SOURCE=hb only); null in legacy mode or on failure. */
  sharedConsensus?: SharedConsensusLite[] | null;
  prizePicks: PrizePicksProp[];
  mlbSchedule: MLBGame[];
  espnSchedule: Record<string, ESPNGame[]>;
  polymarket: Array<{ question: string; probability: number; volume24hr: number }>;
  kalshi: KalshiMarket[];
  /** today's games with the market's spread (home side) and total */
  market?: MarketGame[];
  /** sport keys (hb_sport_type) the report covers today, from ./season.ts */
  inSeasonSports: string[];
  /** sport key → why it is in or out today */
  seasonReasons: Record<string, string>;
}

export interface ExpertPick {
  sport: string;
  team: string;
  opponent: string | null;
  pick_type: string;
  line: string | null;
  odds: string | null;
  units: number | null;
  capper_name: string;
  posted_at: string;
}

export interface PrizePicksProp {
  /** hb_sport_type key of the league the line came from */
  sport: string;
  player: string;
  team: string;
  position: string;
  stat: string;
  line: number;
  startTime: string;
}

export interface MLBGame {
  awayAbbr: string;
  homeAbbr: string;
  awayRecord: string;
  homeRecord: string;
  awayPitcher: string;
  homePitcher: string;
  venue: string;
  gameTime: string;
}

export interface ESPNGame {
  name: string;
  status: string;
  homeTeam: string;
  homeRecord: string;
  awayTeam: string;
  awayRecord: string;
}

// ── Supabase Expert Picks ─────────────────────────────────────────────────────

async function collectExpertPicks(): Promise<ReportContext['expertPicks']> {
  try {
    // Service role: since the HiddenBag paywall (2026-11-18) the public key only sees GRADED picks,
    // and this server-side cron needs today's pending expert picks.
    const supabase = getSupabaseAdmin();
    const today = getTodayET();
    // ET calendar day (a UTC date is already tomorrow after 7/8 PM ET and would drop today's picks).
    const yesterday = getYesterdayET();

    const { data: picks, error } = await supabase
      .from('hb_picks')
      .select('sport, team, opponent, pick_type, line, odds, units, capper_id, posted_at, bet_category')
      .gte('posted_at', `${yesterday}T20:00:00`)
      .lte('posted_at', `${today}T23:59:59`)
      .order('posted_at', { ascending: false })
      .limit(500);

    if (error || !picks) {
      // Logged so an RLS/auth failure is not mistaken for a quiet day (skipReason 'no_expert_picks').
      console.error('[daily-ai-picks] hb_picks read failed:', error?.message ?? 'no data');
      return { picks: [], capperCount: 0 };
    }

    // Get capper names
    const capperIds = [...new Set(picks.map(p => p.capper_id).filter(Boolean))];
    const { data: cappers } = await supabase
      .from('hb_cappers')
      .select('id, name')
      .in('id', capperIds);

    const capperMap = Object.fromEntries((cappers || []).map(c => [c.id, c.name]));

    const enriched = picks.map(p => ({
      ...p,
      // Without this a first-half line reads like a full-game line.
      line: p.line && /^first_half/.test(p.bet_category ?? '') && !/half|1h/i.test(p.line) ? `${p.line} (first half)` : p.line,
      // hb_picks.odds is numeric; the prompt only interpolates it, so the text is unchanged
      odds: p.odds == null ? null : String(p.odds),
      posted_at: p.posted_at ?? '', // never null here: the query filters on a posted_at range
      capper_name: capperMap[p.capper_id] || `Capper ${p.capper_id}`,
    }));

    return { picks: enriched, capperCount: capperIds.length };
  } catch (err) {
    // e.g. SUPABASE_SERVICE_ROLE_KEY missing in the cron env: fail closed, but loudly.
    console.error('[daily-ai-picks] expert picks unavailable:', err instanceof Error ? err.message : err);
    return { picks: [], capperCount: 0 };
  }
}

// ── PrizePicks API ────────────────────────────────────────────────────────────

/**
 * PrizePicks league ids per sport. Only leagues for in-season sports are fetched.
 * mlb=2 was the id this module always used; nba/nhl/nfl ids are PrizePicks'
 * documented-by-usage ids (UNVERIFIED against the live API in this change — a wrong
 * id returns no lines, it cannot add an off-season sport).
 */
export const PRIZEPICKS_LEAGUES: Partial<Record<TrackedSport, number>> = {
  mlb: 2, nba: 7, nhl: 8, nfl: 9,
};

/** lines = the standard lines the report shows; players = everyone with any line today (many have only "demon" or "goblin" ones). */
interface PlayerLines { lines: PrizePicksProp[]; players: Array<Pick<PrizePicksProp, 'sport' | 'player'>> }

async function collectPrizePicks(sports: string[]): Promise<PlayerLines> {
  const leagues = sports
    .map((s) => [s, PRIZEPICKS_LEAGUES[s as TrackedSport]] as const)
    .filter((e): e is readonly [string, number] => typeof e[1] === 'number');
  const results = await Promise.all(leagues.map(([sport, id]) => collectPrizePicksLeague(sport, id)));
  return { lines: results.flatMap((r) => r.lines), players: results.flatMap((r) => r.players) };
}

/** A line whose game starts later on this ET date. PrizePicks lists lines days ahead; no readable start time = left out. */
export function startsLaterToday(startTime: string | undefined, today: string, now: number): boolean {
  const start = Date.parse(startTime ?? '');
  return Number.isFinite(start) && start > now && toEasternDate(new Date(start).toISOString()) === today;
}

async function collectPrizePicksLeague(sport: string, leagueId: number): Promise<PlayerLines> {
  try {
    const res = await fetch(`https://partner-api.prizepicks.com/projections?league_id=${leagueId}&per_page=250`, {
      cache: 'no-store', // see collectESPN
    });
    if (!res.ok) return { lines: [], players: [] };
    const data = await res.json();

    const playerMap: Record<string, { name: string; team: string; position: string }> = {};
    for (const inc of (data.included || []) as Array<{ type: string; id: string; attributes?: Record<string, string> }>) {
      if (inc.type === 'new_player') {
        playerMap[inc.id] = {
          name: inc.attributes?.display_name || inc.attributes?.name || `Player ${inc.id}`,
          team: inc.attributes?.team || '',
          position: inc.attributes?.position || '',
        };
      }
    }

    const today = getTodayET(), now = Date.now();
    const props: PrizePicksProp[] = [], players = new Set<string>();
    for (const proj of (data.data || []) as Array<{ attributes?: Record<string, string>; relationships?: Record<string, { data?: { id?: string } }> }>) {
      const attrs = proj.attributes || {};
      if (!startsLaterToday(attrs.start_time, today, now)) continue;

      const playerId = proj.relationships?.new_player?.data?.id;
      const player = playerMap[playerId || ''] || { name: `ID:${playerId}`, team: '', position: '' };
      players.add(player.name);
      if (attrs.odds_type !== 'standard') continue;

      props.push({
        sport,
        player: player.name,
        team: player.team,
        position: player.position,
        stat: attrs.stat_type || '',
        line: parseFloat(attrs.line_score || '0'),
        startTime: attrs.start_time || '',
      });
    }
    return { lines: props, players: [...players].map((player) => ({ sport, player })) };
  } catch {
    return { lines: [], players: [] };
  }
}

// ── MLB Schedule ──────────────────────────────────────────────────────────────

async function collectMLBSchedule(): Promise<MLBGame[]> {
  try {
    const today = getTodayET();
    const res = await fetch(
      `https://statsapi.mlb.com/api/v1/schedule?sportId=1&date=${today}&hydrate=probablePitcher,team`,
      { cache: 'no-store' }
    );
    if (!res.ok) return [];
    const data = await res.json();

    const games: MLBGame[] = [];
    for (const date of (data.dates || [])) {
      for (const game of (date.games || [])) {
        const away = game.teams.away;
        const home = game.teams.home;
        games.push({
          gameTime: game.gameDate,
          venue: game.venue?.name || '',
          awayAbbr: away.team?.abbreviation || '',
          awayRecord: `${away.leagueRecord?.wins || 0}-${away.leagueRecord?.losses || 0}`,
          awayPitcher: away.probablePitcher?.fullName || 'TBD',
          homeAbbr: home.team?.abbreviation || '',
          homeRecord: `${home.leagueRecord?.wins || 0}-${home.leagueRecord?.losses || 0}`,
          homePitcher: home.probablePitcher?.fullName || 'TBD',
        });
      }
    }
    return games;
  } catch {
    return [];
  }
}

// ── ESPN Multi-Sport ──────────────────────────────────────────────────────────

/** An event that starts on this ET date and has not started: the only kind a new bet can be placed on. */
export function isUpcomingToday(event: Record<string, unknown>, today: string): boolean {
  const comp = (event.competitions as Array<{ status?: { type?: { name?: string } } }> | undefined)?.[0];
  return typeof event.date === 'string' && toEasternDate(event.date) === today
    && comp?.status?.type?.name === 'STATUS_SCHEDULED';
}

interface ESPNResult {
  schedule: Record<string, ESPNGame[]>;
  signals: Partial<Record<TrackedSport, EspnSeasonSignal>>;
}

/** ESPN lists only ranked college teams unless the whole division is asked for. */
const ESPN_ALL_TEAMS: Partial<Record<TrackedSport, string>> = {
  ncaab: '&groups=50&limit=400', ncaaf: '&groups=80&limit=300',
};

/** ESPN and then the stored games must both fit in the 15 s collectAllData allows. */
const ESPN_TIMEOUT_MS = 7000;
const STORED_GAMES_TIMEOUT_MS = 6000;

/**
 * Every collector here reads live (`no-store`). They run once a day, so caching saves nothing, and
 * Next's fetch cache served the 2026-11-23 scoreboards to every run until 2026-12-28: finished games,
 * wrong opponents and month-old records reached the report and the AI picks.
 */
async function collectESPN(): Promise<ESPNResult> {
  const today = getTodayET();
  const schedule: Record<string, ESPNGame[]> = {};
  const signals: Partial<Record<TrackedSport, EspnSeasonSignal>> = {};
  const results = await Promise.allSettled(
    TRACKED_SPORTS.map(async (sport) => {
      const url = `https://site.api.espn.com/apis/site/v2/sports/${sport.espnPath}/scoreboard`;
      // The default board (a week, or the latest slate) says whether the sport is in season;
      // the dated board says who plays today.
      const [res, dayRes] = await Promise.all([
        fetch(url, { cache: 'no-store', signal: AbortSignal.timeout(ESPN_TIMEOUT_MS) }),
        fetch(`${url}?dates=${today.replace(/-/g, '')}${ESPN_ALL_TEAMS[sport.key] ?? ''}`, { cache: 'no-store', signal: AbortSignal.timeout(ESPN_TIMEOUT_MS) }),
      ]);
      // A failed fetch is "unknown", not "no games": season.ts falls back to the calendar.
      if (!res.ok || !dayRes.ok) throw new Error(`ESPN ${sport.key} ${res.status}/${dayRes.status}`);
      const data = await res.json();
      const dayEvents = ((await dayRes.json()).events || []) as Array<Record<string, unknown>>;
      const events = (data.events || []) as Array<Record<string, unknown>>;
      const rawType = (data.leagues as Array<{ season?: { type?: { type?: unknown } } }> | undefined)?.[0]?.season?.type?.type;
      const signal: EspnSeasonSignal = {
        fetched: true,
        eventDates: events.map((e) => String(e.date || '')).filter(Boolean),
        seasonType: Number.isFinite(Number(rawType)) && rawType !== null && rawType !== undefined ? Number(rawType) : null,
      };

      const games: ESPNGame[] = dayEvents.filter((e) => isUpcomingToday(e, today)).map((e: Record<string, unknown>) => {
        const comp = (e.competitions as Array<Record<string, unknown>>)?.[0];
        const competitors = comp?.competitors as Array<Record<string, unknown>> || [];
        const home = competitors.find((c: Record<string, unknown>) => c.homeAway === 'home') as Record<string, unknown> | undefined;
        const away = competitors.find((c: Record<string, unknown>) => c.homeAway === 'away') as Record<string, unknown> | undefined;
        const homeTeam = home?.team as Record<string, string> | undefined;
        const awayTeam = away?.team as Record<string, string> | undefined;
        const homeRecords = home?.records as Array<{ summary: string }> | undefined;
        const awayRecords = away?.records as Array<{ summary: string }> | undefined;
        return {
          name: e.shortName as string,
          status: ((comp?.status as Record<string, unknown>)?.type as Record<string, string>)?.name || '',
          homeTeam: homeTeam?.displayName || '',
          homeRecord: homeRecords?.[0]?.summary || '',
          awayTeam: awayTeam?.displayName || '',
          awayRecord: awayRecords?.[0]?.summary || '',
        };
      });
      return { key: sport.key, games, signal };
    })
  );
  const unread: TrackedSport[] = [];
  results.forEach((r, i) => {
    if (r.status !== 'fulfilled') {
      console.warn(`[daily-ai-picks] ${String(r.reason)}: using stored games`);
      unread.push(TRACKED_SPORTS[i].key);
      return;
    }
    signals[r.value.key] = r.value.signal;
    if (r.value.games.length > 0) schedule[r.value.key] = r.value.games;
  });
  if (unread.length > 0) {
    // Whatever goes wrong here, keep what ESPN did answer.
    const stored = collectStoredGames(unread, today).catch((e) => {
      console.warn(`[daily-ai-picks] stored games could not be read: ${String(e)}`);
      return {};
    });
    Object.assign(schedule, await withTimeout(stored, STORED_GAMES_TIMEOUT_MS, {}));
  }
  return { schedule, signals };
}

/** Our sport key → the odds feed's key in hb_games. */
const ODDS_FEED_SPORT: Partial<Record<TrackedSport, string>> = {
  nfl: 'americanfootball_nfl', ncaaf: 'americanfootball_ncaaf', nba: 'basketball_nba',
  ncaab: 'basketball_ncaab', nhl: 'icehockey_nhl', mlb: 'baseball_mlb',
};

/**
 * Today's games that have not started, from hb_games (odds feed), for sports ESPN did not answer for.
 * ESPN refuses the production server (403, seen 2026-12-28); without this the report gets no schedule at all.
 * The table can be incomplete at 10 AM (NBA often arrives at 1 PM): a missing game is left out, never guessed.
 */
async function collectStoredGames(sports: TrackedSport[], today: string): Promise<Record<string, ESPNGame[]>> {
  const now = Date.now();
  const { data, error } = await getSupabaseAdmin()
    .from('hb_games')
    .select('sport, home_team, away_team, commence_time, status, updated_at')
    .in('sport', sports.map((s) => ODDS_FEED_SPORT[s]).filter((s): s is string => !!s))
    .gt('commence_time', new Date(now).toISOString())
    .lt('commence_time', new Date(now + 30 * 3600_000).toISOString())
    .order('commence_time');
  if (error || !data) {
    console.warn(`[daily-ai-picks] stored games could not be read: ${error?.message ?? 'no data'}`);
    return {};
  }
  const schedule: Record<string, ESPNGame[]> = {};
  const games = withoutReplacedGames(data);
  for (const sport of sports) {
    const byName = new Map<string, ESPNGame>();
    for (const g of games) {
      if (g.sport !== ODDS_FEED_SPORT[sport] || g.status !== 'scheduled' || !g.home_team || !g.away_team || toEasternDate(g.commence_time) !== today) continue;
      const name = `${g.away_team} @ ${g.home_team}`;
      byName.set(name, { name, status: 'STATUS_SCHEDULED', homeTeam: g.home_team, homeRecord: '', awayTeam: g.away_team, awayRecord: '' });
    }
    if (byName.size > 0) schedule[sport] = [...byName.values()];
  }
  return schedule;
}

// ── Kalshi Sports Markets (player props, K's, NRFI, spreads) ─────────────────

interface KalshiMarket {
  ticker: string;
  title: string;
  yes_bid: number;
  yes_ask: number;
  volume: number;
  series: string;
}

const KALSHI_SERIES: Array<[string, TrackedSport]> = [
  ['KXMLBKS', 'mlb'],     // MLB strikeouts
  ['KXMLBHR', 'mlb'],     // MLB home runs
  ['KXMLBF5', 'mlb'],     // MLB first 5 innings
  ['KXMLBOU', 'mlb'],     // MLB over/under
  ['KXMLBNRFI', 'mlb'],   // NRFI
  ['KXMLBYRFI', 'mlb'],   // YRFI
  ['KXMLBRUNS', 'mlb'],   // MLB team total runs
  ['KXNBAPTS', 'nba'],    // NBA player points
  ['KXNBAAST', 'nba'],    // NBA assists
  ['KXNBAREB', 'nba'],    // NBA rebounds
  ['KXNBA3PT', 'nba'],    // NBA threes
  ['KXNBAGAME', 'nba'],   // NBA game winner
  ['KXNBASPREAD', 'nba'], // NBA spread
  ['KXNHLGAME', 'nhl'],   // NHL game winner
];

async function collectKalshi(sports: string[]): Promise<KalshiMarket[]> {
  const sportsSeries = KALSHI_SERIES.filter(([, sport]) => sports.includes(sport)).map(([series]) => series);
  if (sportsSeries.length === 0) return [];

  try {
    const allMarkets: KalshiMarket[] = [];

    // Fetch each series in parallel (public endpoint, no auth needed for reads)
    const results = await Promise.allSettled(
      sportsSeries.map(async (series) => {
        const res = await fetch(
          `https://api.elections.kalshi.com/trade-api/v2/markets?series_ticker=${series}&status=open&limit=50`,
          { headers: { 'Accept': 'application/json' }, cache: 'no-store' }
        );
        if (!res.ok) return [];
        const data = await res.json();
        return (data.markets || []).map((m: Record<string, unknown>) => ({
          ticker: m.ticker as string,
          title: m.title as string || m.subtitle as string || '',
          yes_bid: (m.yes_bid as number || 0) / 100,   // cents → probability
          yes_ask: (m.yes_ask as number || 0) / 100,
          volume: m.volume as number || 0,
          series,
        }));
      })
    );

    for (const r of results) {
      if (r.status === 'fulfilled') allMarkets.push(...r.value);
    }

    return allMarkets.filter(m => m.volume > 0);
  } catch {
    return [];
  }
}

// ── Polymarket Sports Odds ───────────────────────────────────────────────────

interface PolymarketOdds {
  question: string;
  probability: number;
  volume24hr: number;
}

async function collectPolymarket(): Promise<PolymarketOdds[]> {
  try {
    const res = await fetch(
      'https://gamma-api.polymarket.com/markets?closed=false&active=true&limit=100&order=volume24hr&ascending=false',
      { cache: 'no-store' }
    );
    if (!res.ok) return [];
    const markets = await res.json();

    // Filter to sports markets (team vs team outcomes)
    return (markets as Array<{ question: string; outcomePrices?: string; volume24hr?: number }>)
      .filter(m => {
        const q = (m.question || '').toLowerCase();
        return q.includes(' vs ') || q.includes('win on') || (q.includes('will') && q.includes('win'));
      })
      .map(m => {
        let prob = 0.5;
        if (m.outcomePrices) {
          try { prob = parseFloat(JSON.parse(m.outcomePrices)[0]) || 0.5; } catch { /* skip */ }
        }
        return {
          question: m.question,
          probability: prob,
          volume24hr: m.volume24hr || 0,
        };
      })
      .filter(m => m.volume24hr > 1000); // Only liquid markets
  } catch {
    return [];
  }
}

// ── Collect All ───────────────────────────────────────────────────────────────

/**
 * Bound a collector so one hung upstream API can't consume the whole maxDuration (120s).
 * Collectors already try/catch to safe defaults, so the fallback here only fires on a true hang.
 */
function withTimeout<T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise,
    new Promise<T>((resolve) => { timer = setTimeout(() => resolve(fallback), ms); }),
  ]).finally(() => clearTimeout(timer));
}

/** Today's shared consensus (no LLM, no paid API). Null when not in hb mode; [] when stale/unreadable. */
async function collectSharedConsensus(): Promise<SharedConsensusLite[] | null> {
  if (getConsensusSource() !== 'hb') return null;
  try {
    const rows = await withoutOffMarketRows(await fetchHbConsensus([getTodayET()], { minCappers: 2 }));
    return rows.map(toConsensusPick).map((c) => ({
      sport: c.sport, bet: c.bet, capperCount: c.capperCount, cappers: c.cappers, opposingCount: c.opposingCount, tier: c.tier,
    }));
  } catch {
    return []; // hb mode: unavailable = no consensus section, never a raw-pick fallback
  }
}

/**
 * Drop expert picks for games that are not today. The query window opens the previous afternoon, so
 * on Mondays it is full of Sunday's games. Teams are checked with the same schedule filter as the
 * consensus pages. A prop names a player, not a team, so it must have been posted today instead.
 */
async function keepTodaysPicks(expertPicks: ReportContext['expertPicks']): Promise<ReportContext['expertPicks']> {
  const today = getTodayET();
  const isProp = (p: { pick_type?: string | null }) => p.pick_type === 'prop';
  const { filtered } = await filterToTodaysGamesAsync(
    expertPicks.picks.filter((p) => !isProp(p)).map((p) => ({ team: p.team ?? '', sport: normalizeSport(p.sport), pick: p })),
  );
  const keep = new Set(filtered.map((f) => f.pick));
  const picks = expertPicks.picks.filter((p) => (isProp(p) ? toEasternDate(p.posted_at) === today : keep.has(p)));
  if (picks.length < expertPicks.picks.length) {
    console.log(`[daily-ai-picks] ${expertPicks.picks.length - picks.length} of ${expertPicks.picks.length} expert picks dropped: not for a game today`);
  }
  return { picks, capperCount: new Set(picks.map((p) => p.capper_name)).size };
}

/** "Luka Dončić" = "Luka Doncic", "Jabari Smith Jr." = "Jabari Smith", "S.Curry" = "S. Curry". */
const playerKey = (name: string) => name.normalize('NFD').replace(/\b([a-z])\.(?=[a-z]{2})/gi, '$1 ').replace(/[\u0300-\u036f.'’]/g, '').toLowerCase()
  .replace(/[^a-z0-9]+/g, ' ').replace(/ (jr|sr|ii|iii|iv)(?= |$)/g, '').trim();

/**
 * A player pick stays only when that player has a line for a game later today, or when it names a team
 * that plays (a team prop). A sport without any lines (no source, or the source failed) can't be checked: unchanged.
 */
export async function dropIdlePlayers(
  expertPicks: ReportContext['expertPicks'],
  lines: Array<Pick<PrizePicksProp, 'sport' | 'player'>>,
): Promise<ReportContext['expertPicks']> {
  const playing = new Map<string, string[]>();
  for (const { sport, player } of lines) {
    const key = playerKey(player);
    if (key) playing.set(sport, [...(playing.get(sport) ?? []), key]);
  }
  const listed = (p: ExpertPick) => {
    const pick = playerKey(p.team ?? '').split(' ');
    return playing.get(p.sport)!.some((key) => {
      const [first, ...rest] = key.split(' ');
      return ` ${pick.join(' ')} `.includes(` ${key} `)
        // "S. Curry". A last name alone proves nothing: "Paul George" is not Chris Paul.
        || (rest.length > 0 && pick.some((w, i) => w === first[0] && pick.slice(i + 1, i + 1 + rest.length).join(' ') === rest.join(' ')));
    });
  };
  const unlisted = expertPicks.picks.filter((p) => p.pick_type === 'prop' && playing.has(p.sport) && !listed(p));
  if (unlisted.length === 0) return expertPicks;
  const { filtered } = await filterToTodaysGamesAsync(unlisted.map((p) => ({ team: p.team ?? '', sport: p.sport, pick: p })));
  const keep = new Set(filtered.map((f) => f.pick).filter((p) => p.team));
  console.log(`[daily-ai-picks] ${unlisted.length - keep.size} player picks dropped: no line for a game today`);
  const picks = expertPicks.picks.filter((p) => !unlisted.includes(p) || keep.has(p));
  return { picks, capperCount: new Set(picks.map((p) => p.capper_name)).size };
}

/** Keep only picks for in-season sports; sport normalised to its hb_sport_type key. */
export function filterPicksToSeason(
  expertPicks: ReportContext['expertPicks'],
  inSeason: string[],
): ReportContext['expertPicks'] {
  const keep = new Set(inSeason);
  const picks = expertPicks.picks
    .map((p) => ({ ...p, sport: normalizeSport(p.sport) }))
    .filter((p) => keep.has(p.sport));
  return { picks, capperCount: new Set(picks.map((p) => p.capper_name)).size };
}

export function countPicksBySport(picks: Array<{ sport: string | null }>): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const p of picks) {
    const s = normalizeSport(p.sport);
    counts[s] = (counts[s] || 0) + 1;
  }
  return counts;
}

/** Market lines for the prompt and the check. Unreadable = none: our own picks are then held back (engine.ts). */
async function collectMarket(): Promise<MarketGame[]> {
  try { return await loadMarketGames(); } catch (e) { console.warn(`[daily-ai-picks] ${String(e)}`); return []; }
}

/**
 * 2026-12-30: an NFL player prop was in the report on a day without NFL games. Football is scheduled a week ahead,
 * so when other games are known for today and none is football, there is none. (Other sports can arrive late.)
 */
function dropFootballPropsWithoutGames(expertPicks: ReportContext['expertPicks'], schedule: Record<string, ESPNGame[]>, market: MarketGame[]): ReportContext['expertPicks'] {
  if (market.length === 0) return expertPicks;
  const idle = ['nfl', 'ncaaf'].filter((s) => !schedule[s]?.length && !market.some((g) => g.sport === s));
  const picks = expertPicks.picks.filter((p) => !(p.pick_type === 'prop' && idle.includes(p.sport)));
  return picks.length === expertPicks.picks.length ? expertPicks : { picks, capperCount: new Set(picks.map((p) => p.capper_name)).size };
}

/** An expert line far from the market is a reading mistake, not advice: it must not reach the model. */
function dropOffMarketPicks(expertPicks: ReportContext['expertPicks'], market: MarketGame[]): ReportContext['expertPicks'] {
  const { kept, held } = holdBackOffMarket(expertPicks.picks, market, { strict: false });
  return held.length ? { picks: kept, capperCount: new Set(kept.map((p) => p.capper_name)).size } : expertPicks;
}

export async function collectAllData(now: Date = new Date()): Promise<ReportContext> {
  // Phase 1: what decides the season (ESPN + today's picks), plus anything sport-agnostic.
  const [market, rawPicks, espn, polymarket, sharedConsensus] = await Promise.all([
    withTimeout(collectMarket(), 15000, []),
    withTimeout(collectExpertPicks().then(keepTodaysPicks), 30000, { picks: [], capperCount: 0 }),
    withTimeout(collectESPN(), 15000, { schedule: {}, signals: {} } as ESPNResult),
    withTimeout(collectPolymarket(), 15000, []),
    withTimeout(collectSharedConsensus(), 15000, null),
  ]);

  const season = decideInSeasonSports(espn.signals, countPicksBySport(rawPicks.picks), now);
  const inSeason = season.inSeason;

  // Phase 2: sport-specific sources, only for sports that are in season.
  const [{ lines: prizePicks, players }, mlbSchedule, kalshi] = await Promise.all([
    withTimeout(collectPrizePicks(inSeason), 15000, { lines: [], players: [] }),
    inSeason.includes('mlb') ? withTimeout(collectMLBSchedule(), 15000, []) : Promise.resolve([] as MLBGame[]),
    withTimeout(collectKalshi(inSeason), 20000, []),
  ]);

  const espnSchedule = Object.fromEntries(
    Object.entries(espn.schedule).filter(([sport]) => inSeason.includes(sport)),
  );

  return {
    date: now.toLocaleDateString('en-US', {
      weekday: 'long', month: 'long', day: 'numeric', year: 'numeric',
      timeZone: 'America/New_York',
    }),
    expertPicks: dropOffMarketPicks(dropFootballPropsWithoutGames(await dropIdlePlayers(filterPicksToSeason(rawPicks, inSeason), players), espnSchedule, market), market),
    market,
    sharedConsensus,
    prizePicks,
    mlbSchedule,
    espnSchedule,
    polymarket,
    kalshi,
    inSeasonSports: inSeason,
    seasonReasons: season.reasons,
  };
}
