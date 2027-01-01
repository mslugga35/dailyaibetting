/**
 * Holds back a spread or total that is far from the betting market.
 *
 * 2026-12-30: "Oregon -4.5" (market: Oregon +9.5) and "Duke +10.5" (market: Duke -20.5) reached the site as
 * confidence-8 picks and the report built its parlays on Oregon. The numbers were already wrong in the shared
 * expert consensus, and nothing compared them with the market.
 *
 * The market line is the one HiddenBag's line tracker keeps on the game row (hb_games): `closing_*` is the latest
 * line until the game starts, `opening_*` the first one. Spreads are stored from the home team's side.
 */
import { getSupabaseAdmin } from '@/lib/api-helpers';
import { teamWords } from '@/lib/consensus/game-schedule';
import { withoutReplacedGames } from '@/lib/consensus/replaced-games';
import { getTodayET, toEasternDate } from '@/lib/utils/date';

export interface MarketGame {
  id: string;
  /** our sport key: nba, ncaab, ... */
  sport: string;
  home: string;
  away: string;
  /** from the home team's side; null = not known */
  spread: number | null;
  total: number | null;
}

export type MarketVerdict = 'ok' | 'off' | 'unknown';

const ODDS_FEED_SPORT: Record<string, string> = {
  americanfootball_nfl: 'nfl', americanfootball_ncaaf: 'ncaaf', basketball_nba: 'nba',
  basketball_ncaab: 'ncaab', icehockey_nhl: 'nhl', baseball_mlb: 'mlb', basketball_wnba: 'wnba',
};

/** Largest distance from the market that a real bet can have (line moves, bought points). */
const LIMIT: Record<string, { spread: number; total: number }> = {
  nba: { spread: 6, total: 15 }, wnba: { spread: 6, total: 12 }, ncaab: { spread: 6, total: 12 },
  nfl: { spread: 5, total: 8 }, ncaaf: { spread: 7, total: 10 },
  nhl: { spread: 3, total: 1.5 }, mlb: { spread: 3, total: 2.5 },
};
/** In basketball and football a real pick does not turn a clear favorite into a clear underdog. */
const CLEAR_SIDE = 2;
const POINT_SPREAD_SPORTS = new Set(['nba', 'wnba', 'ncaab', 'nfl', 'ncaaf']);

const num = (v: unknown): number | null => {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

/** "+10.5", "-4½", "PK", "O 45.5" → number; null when there is none. */
export function lineNumber(line: string | number | null | undefined): number | null {
  if (typeof line === 'number') return Number.isFinite(line) ? line : null;
  const s = String(line ?? '').replace(/½/g, '.5').replace(/[−–]/g, '-');
  if (/^\s*(pk|pick ?em|even)\b/i.test(s)) return 0;
  const m = /[+-]?\d+(?:\.\d+)?/.exec(s);
  return m ? Number(m[0]) : null;
}

/** Is `spread` (from the picked team's side) believable next to the market's? */
export function judgeSpread(sport: string, spread: number | null, market: number | null): MarketVerdict {
  const limit = LIMIT[sport]?.spread;
  if (limit === undefined || spread === null || market === null) return 'unknown';
  if (Math.abs(spread - market) > limit) return 'off';
  const flipped = spread * market < 0 && Math.min(Math.abs(spread), Math.abs(market)) >= CLEAR_SIDE;
  return flipped && POINT_SPREAD_SPORTS.has(sport) ? 'off' : 'ok';
}

export function judgeTotal(sport: string, total: number | null, market: number | null): MarketVerdict {
  const limit = LIMIT[sport]?.total;
  if (limit === undefined || total === null || market === null) return 'unknown';
  return Math.abs(total - market) > limit ? 'off' : 'ok';
}

/** The games of one Eastern day (default: today) with the market line. Throws when they cannot be read: the caller decides what that means. */
export async function loadMarketGames(date: string = getTodayET()): Promise<MarketGame[]> {
  const start = new Date(`${date}T00:00:00Z`).getTime();
  const { data, error } = await getSupabaseAdmin()
    .from('hb_games')
    .select('id, sport, home_team, away_team, commence_time, updated_at, opening_spread, closing_spread, opening_total, closing_total')
    .in('sport', Object.keys(ODDS_FEED_SPORT))
    // An Eastern day lies between 4 hours after and 30 hours after midnight UTC.
    .gte('commence_time', new Date(start + 4 * 3600_000).toISOString())
    .lt('commence_time', new Date(start + 30 * 3600_000).toISOString())
    .order('commence_time');
  if (error || !data) throw new Error(`market lines could not be read: ${error?.message ?? 'no data'}`);
  return withoutReplacedGames(data)
    .filter((g) => g.home_team && g.away_team && toEasternDate(g.commence_time) === date)
    .map((g) => ({
      id: g.id, sport: ODDS_FEED_SPORT[g.sport] ?? g.sport, home: g.home_team, away: g.away_team,
      spread: num(g.closing_spread) ?? num(g.opening_spread), total: num(g.closing_total) ?? num(g.opening_total),
    }));
}

/** "Oregon" is not "Oregon State": a school name followed by one of these is a different school. */
const OTHER_SCHOOL = new Set(('state st tech central southern northern eastern western southeastern atlantic international gulf a am m college '
  + 'university christian baptist valley monroe lafayette martin chattanooga birmingham huntsville arlington rio little pine chicago '
  + 'marymount maryland commonwealth wesleyan poly oh fl pa utah illinois indiana miss mississippi asheville greensboro wilmington '
  + 'charlotte omaha kansas springfield upstate york green fort').split(' '));

export interface Side { game: MarketGame; home: boolean }

/**
 * The teams a name can mean, one entry per team: the full name, its beginning ("Duke", "Ohio State") or its end
 * ("Blue Devils"). The same game can be stored twice (ESPN row and odds row), so a team can have several rows.
 */
export function findTeams(games: MarketGame[], sport: string, team: string): Side[][] {
  const wordsOf = (name: string) => teamWords(name.replace(/[()]/g, ' '));
  const words = wordsOf(team);
  if (words.length === 0) return [];
  const exact = new Map<string, Side[]>(), partial = new Map<string, Side[]>();
  for (const game of games) {
    if (game.sport !== sport) continue;
    for (const home of [true, false]) {
      const name = wordsOf(home ? game.home : game.away);
      const begins = words.every((w, i) => name[i] === w) && !OTHER_SCHOOL.has(name[words.length] ?? '');
      const ends = words.length < name.length && words.every((w, i) => name[name.length - words.length + i] === w);
      if (!begins && !ends) continue;
      const map = words.length === name.length ? exact : partial;
      const key = name.join(' ');
      map.set(key, [...(map.get(key) ?? []), { game, home }]);
    }
  }
  return [...(exact.size ? exact : partial).values()];
}

/** One possible reading = its verdict. Several ("Tigers"): off only when the line is wrong for every one of them. */
function combine(verdicts: MarketVerdict[]): MarketVerdict {
  if (verdicts.length === 1) return verdicts[0];
  return verdicts.length > 1 && verdicts.every((v) => v === 'off') ? 'off' : 'unknown';
}

export interface CheckablePick {
  sport?: string | null; team?: string | null; line?: string | number | null;
  bet_type?: string | null; pick_type?: string | null; betType?: string | null;
  /** hb_picks: "spread", "first_half_spread", "team_total", ... */
  bet_category?: string | null;
}

/** 'game' is the database default: no category was given. */
const FULL_GAME = new Set(['', 'game', 'spread', 'game_total', 'total']);

/** Compares one pick with the market. Only full-game spreads and totals have a line to compare: anything else is ok. */
export function judgePick(pick: CheckablePick, games: MarketGame[]): MarketVerdict {
  const type = String(pick.bet_type ?? pick.pick_type ?? pick.betType ?? '').toLowerCase();
  const sport = String(pick.sport ?? '').toLowerCase();
  const line = lineNumber(pick.line);
  if (type !== 'spread' && type !== 'over' && type !== 'under') return 'ok';
  // A first-half line or a team total is a different market, and we have no line for it.
  if (!FULL_GAME.has(String(pick.bet_category ?? '').toLowerCase())) return 'unknown';
  if (type === 'spread') {
    return combine(findTeams(games, sport, pick.team ?? '').map((rows) => {
      const row = rows.find((s) => s.game.spread !== null);
      // `|| 0`: a pick'em is 0, not -0.
      return row ? judgeSpread(sport, line, (row.home ? row.game.spread! : -row.game.spread!) || 0) : 'unknown';
    }));
  }
  const names = String(pick.team ?? '').split(/\s*(?:\/|@|\bvs?\.?\s)\s*/i).filter(Boolean);
  const found = names.map((t) => findTeams(games, sport, t));
  const judge = (rows: Side[]): MarketVerdict => {
    const market = rows.find((r) => r.game.total !== null)?.game.total ?? null;
    // One team and a number far below the game total: that is the team's own total.
    if (names.length === 1 && line !== null && market !== null && line < market * 0.75) return 'unknown';
    return judgeTotal(sport, line, market);
  };
  if (names.length < 2) return combine(found.flat().map(judge));
  // Two names, one game: "Tigers/Pirates" is the game where both play.
  const id = (r: Side) => [r.game.home, r.game.away].join('|');
  const shared = found[0].map((rows) => rows.filter((r) => found[1].some((o) => o.some((x) => id(x) === id(r))))).filter((rows) => rows.length > 0);
  return combine((shared.length ? shared : found.flat()).map(judge));
}

const label = (p: CheckablePick) => `${String(p.sport ?? '').toUpperCase()} ${p.team} ${p.line ?? ''}`.trim();

/**
 * The picks that may be shown. `strict`: a spread or total without a market line is held back as well
 * (our own picks: what cannot be checked is not published). Otherwise only what is clearly wrong goes.
 */
export function holdBackOffMarket<T extends CheckablePick>(picks: T[], games: MarketGame[], opts: { strict: boolean }): { kept: T[]; held: { pick: T; why: MarketVerdict }[] } {
  const kept: T[] = [], held: { pick: T; why: MarketVerdict }[] = [];
  for (const pick of picks) {
    const why = judgePick(pick, games);
    if (why === 'off' || (why === 'unknown' && opts.strict)) held.push({ pick, why }); else kept.push(pick);
  }
  if (held.length) console.warn(`[market-check] held back ${held.length}: ${held.map((h) => `${label(h.pick)} (${h.why === 'off' ? 'far from the market' : 'no market line'})`).join(', ')}`);
  return { kept, held };
}

export interface ConsensusRowLike { game_id: string; sport: string; market: string; side: string; team: string | null; consensus_line: number | null }

/** Shared consensus rows without the ones that contradict the market. The row names its game, so nothing is guessed. */
export function dropOffMarketRows<T extends ConsensusRowLike>(rows: T[], games: MarketGame[]): T[] {
  const byId = new Map(games.map((g) => [g.id, g]));
  return rows.filter((r) => {
    const own = byId.get(r.game_id);
    const sport = r.sport.toLowerCase();
    let verdict: MarketVerdict = 'ok';
    if (r.market === 'spread') {
      verdict = own && own.spread !== null
        ? judgeSpread(sport, r.consensus_line, (r.side === 'home' ? own.spread : -own.spread) || 0)
        : judgePick({ sport, team: r.team, bet_type: 'spread', line: r.consensus_line }, games);
    } else if (r.market === 'total' && own) {
      const row = own.total !== null ? own : games.find((g) => g.sport === own.sport && g.home === own.home && g.away === own.away && g.total !== null);
      verdict = judgeTotal(sport, r.consensus_line, row?.total ?? null);
    }
    if (verdict === 'off') console.warn(`[market-check] consensus held back: ${sport.toUpperCase()} ${r.team ?? r.side} ${r.consensus_line}`);
    return verdict !== 'off';
  });
}

/**
 * For the boards visitors see. Market lines unreadable = the board stays as it is (it worked without this check
 * before, and an outage must not empty the site); the AI picks use the strict form instead.
 */
export async function withoutOffMarketRows<T extends ConsensusRowLike>(rows: T[], date?: string): Promise<T[]> {
  if (rows.length === 0) return rows;
  try {
    return dropOffMarketRows(rows, await loadMarketGames(date));
  } catch (e) {
    console.warn(`[market-check] ${String(e)}: board not checked`);
    return rows;
  }
}

/** The same for lists of single expert picks: only today's picks can be compared with today's lines. */
export async function withoutOffMarketPicks<T extends { sport: string; team: string; standardizedTeam: string; betType: string; line?: string; date: string; originalPick: string; betCategory?: string }>(picks: T[]): Promise<T[]> {
  const today = getTodayET();
  const partOfGame = /\b(?:1h|2h|1q|f5|tt|1st|first|half|quarter|team total)\b/i;
  const checkable = picks.filter((p) => p.date === today && !partOfGame.test(p.originalPick));
  if (checkable.length === 0) return picks;
  try {
    const { held } = holdBackOffMarket(
      checkable.map((pick) => ({ pick, sport: pick.sport, team: pick.standardizedTeam || pick.team, betType: pick.betType, line: pick.line, bet_category: pick.betCategory })),
      await loadMarketGames(), { strict: false });
    const off = new Set(held.map((h) => h.pick.pick));
    return picks.filter((p) => !off.has(p));
  } catch (e) {
    console.warn(`[market-check] ${String(e)}: picks not checked`);
    return picks;
  }
}
