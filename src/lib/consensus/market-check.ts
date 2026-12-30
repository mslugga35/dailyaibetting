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

/** Today's games with the market line. Throws when they cannot be read: the caller decides what that means. */
export async function loadMarketGames(): Promise<MarketGame[]> {
  const today = getTodayET();
  const start = new Date(`${today}T00:00:00Z`).getTime();
  const { data, error } = await getSupabaseAdmin()
    .from('hb_games')
    .select('id, sport, home_team, away_team, commence_time, opening_spread, closing_spread, opening_total, closing_total')
    .in('sport', Object.keys(ODDS_FEED_SPORT))
    // An Eastern day lies between 4 hours after and 30 hours after midnight UTC.
    .gte('commence_time', new Date(start + 4 * 3600_000).toISOString())
    .lt('commence_time', new Date(start + 30 * 3600_000).toISOString())
    .order('commence_time');
  if (error || !data) throw new Error(`market lines could not be read: ${error?.message ?? 'no data'}`);
  return data
    .filter((g) => g.home_team && g.away_team && toEasternDate(g.commence_time) === today)
    .map((g) => ({
      id: g.id, sport: ODDS_FEED_SPORT[g.sport] ?? g.sport, home: g.home_team, away: g.away_team,
      spread: num(g.closing_spread) ?? num(g.opening_spread), total: num(g.closing_total) ?? num(g.opening_total),
    }));
}

/** The side a team name means, only when exactly one team fits ("Oregon" fits Ducks and State: none). */
function findSide(games: MarketGame[], sport: string, team: string): { game: MarketGame; home: boolean }[] {
  const words = teamWords(team);
  if (words.length === 0) return [];
  const hits: { game: MarketGame; home: boolean; exact: boolean }[] = [];
  for (const game of games) {
    if (game.sport !== sport) continue;
    for (const home of [true, false]) {
      const name = teamWords(home ? game.home : game.away);
      if (words.every((w) => name.includes(w))) hits.push({ game, home, exact: words.length === name.length });
    }
  }
  const exact = hits.filter((h) => h.exact);
  const best = exact.length ? exact : hits;
  // The same game can be stored twice (ESPN row and odds row); two different teams are ambiguous.
  return new Set(best.map((h) => (h.home ? h.game.home : h.game.away))).size === 1 ? best : [];
}

export interface CheckablePick { sport?: string | null; team?: string | null; bet_type?: string | null; pick_type?: string | null; line?: string | number | null }

/** Compares one pick with today's market. Only spreads and totals have a line to compare: anything else is ok. */
export function judgePick(pick: CheckablePick, games: MarketGame[]): MarketVerdict {
  const type = String(pick.bet_type ?? pick.pick_type ?? '').toLowerCase();
  const sport = String(pick.sport ?? '').toLowerCase();
  const line = lineNumber(pick.line);
  if (type === 'spread') {
    const sides = findSide(games, sport, pick.team ?? '');
    const withLine = sides.find((s) => s.game.spread !== null);
    if (!withLine) return 'unknown';
    // `|| 0`: a pick'em is 0, not -0.
    return judgeSpread(sport, line, (withLine.home ? withLine.game.spread! : -withLine.game.spread!) || 0);
  }
  if (type === 'over' || type === 'under') {
    const teams = String(pick.team ?? '').split(/\s*(?:\/|@|\bvs?\.?\s)\s*/i).filter(Boolean);
    const market = teams.flatMap((t) => findSide(games, sport, t)).find((s) => s.game.total !== null)?.game.total ?? null;
    return judgeTotal(sport, line, market);
  }
  return 'ok';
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
    } else if (r.market === 'total' && own) verdict = judgeTotal(sport, r.consensus_line, own.total);
    if (verdict === 'off') console.warn(`[market-check] consensus held back: ${sport.toUpperCase()} ${r.team ?? r.side} ${r.consensus_line}`);
    return verdict !== 'off';
  });
}

/**
 * For the boards visitors see. Market lines unreadable = the board stays as it is (it worked without this check
 * before, and an outage must not empty the site); the AI picks use the strict form instead.
 */
export async function withoutOffMarketRows<T extends ConsensusRowLike>(rows: T[]): Promise<T[]> {
  if (rows.length === 0) return rows;
  try {
    return dropOffMarketRows(rows, await loadMarketGames());
  } catch (e) {
    console.warn(`[market-check] ${String(e)}: board not checked`);
    return rows;
  }
}
