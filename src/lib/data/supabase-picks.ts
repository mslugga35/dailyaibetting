/**
 * Supabase Picks Data Fetching — Single Source of Truth
 *
 * Fetches today's picks from hb_picks (joined with hb_cappers for names)
 * and converts them to RawPick format for the consensus builder.
 *
 * All picks now flow through hb_picks regardless of origin:
 *   - Discord cappers: bot → parse-worker → hb_picks (source = 'discord')
 *   - Website scrapers: dailyai-picks-local → hb_picks (source = 'scrape')
 *   - Legacy sheets:   sheets-to-supabase → parse-worker → hb_picks (source = 'sheets')
 *
 * The `source` column on each pick determines the site label shown on the website.
 *
 * @module lib/data/supabase-picks
 */

import { RawPick } from '../consensus/consensus-builder';
import { identifySport } from '../consensus/team-mappings';
import { getTodayET, getYesterdayET } from '../utils/date';
import { logger } from '../utils/logger';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { SERVER_AUTH } from '@/lib/supabase/server-auth';

// Supabase configuration
const SUPABASE_URL = process.env.NEXT_PUBLIC_SUPABASE_URL || '';
const SUPABASE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || '';

/** Map hb_picks sport values to consensus-builder standard format */
const HB_SPORT_MAP: Record<string, string> = {
  'nba': 'NBA', 'nfl': 'NFL', 'nhl': 'NHL', 'mlb': 'MLB',
  'ncaab': 'NCAAB', 'ncaaf': 'NCAAF', 'wnba': 'WNBA',
  'soccer': 'SOCCER', 'tennis': 'TENNIS', 'mma': 'MMA',
  'golf': 'GOLF', 'boxing': 'BOXING', 'other': 'OTHER',
};

/** Map hb_picks.source to display site label */
const SOURCE_SITE_MAP: Record<string, string> = {
  'scrape': 'Scraper',
  'discord': 'FreeCappers',
  'sheets': 'FreeCappers',
  'manual': 'Manual',
  'telegram': 'FreeCappers',
};

/** Reverse map: hb_games.sport (Odds API format) → consensus display sport */
const GAME_SPORT_MAP: Record<string, string> = {
  'basketball_nba': 'NBA', 'basketball_ncaab': 'NCAAB', 'basketball_wnba': 'WNBA',
  'americanfootball_nfl': 'NFL', 'americanfootball_ncaaf': 'NCAAF',
  'icehockey_nhl': 'NHL', 'baseball_mlb': 'MLB',
  'soccer_epl': 'SOCCER', 'soccer_spain_la_liga': 'SOCCER', 'soccer_italy_serie_a': 'SOCCER',
  'soccer_germany_bundesliga': 'SOCCER', 'soccer_france_ligue_one': 'SOCCER',
  'soccer_usa_mls': 'SOCCER', 'soccer_mexico_ligamx': 'SOCCER',
  'soccer_uefa_champs_league': 'SOCCER',
  'tennis_atp': 'TENNIS', 'tennis_wta': 'TENNIS',
  'mma_mixed_martial_arts': 'MMA',
};

interface GameRecord {
  id: string;
  home_team: string;
  away_team: string;
  sport: string;
}

/**
 * Resolve which canonical team name a pick is for (home or away).
 * Uses substring + mascot matching against the game's actual team names.
 */
function resolveCanonicalTeam(pickTeam: string, game: GameRecord): string | null {
  const pick = pickTeam.toLowerCase().replace(/[^a-z]/g, '');
  const home = game.home_team.toLowerCase().replace(/[^a-z]/g, '');
  const away = game.away_team.toLowerCase().replace(/[^a-z]/g, '');

  if (!pick || pick.length < 2) return null;

  // Substring match (handles "LAL" in "losangeleslakers", "Lakers" in "losangeleslakers")
  if (home.includes(pick) || pick.includes(home)) return game.home_team;
  if (away.includes(pick) || pick.includes(away)) return game.away_team;

  // Mascot match (last word: "Lakers", "Warriors", etc.)
  const pickWords = pickTeam.trim().split(/\s+/);
  const pickMascot = (pickWords[pickWords.length - 1] || '').toLowerCase().replace(/[^a-z]/g, '');
  const homeMascot = (game.home_team.split(/\s+/).pop() || '').toLowerCase().replace(/[^a-z]/g, '');
  const awayMascot = (game.away_team.split(/\s+/).pop() || '').toLowerCase().replace(/[^a-z]/g, '');

  if (pickMascot.length >= 3 && pickMascot === homeMascot) return game.home_team;
  if (pickMascot.length >= 3 && pickMascot === awayMascot) return game.away_team;

  return null;
}

/** Convert an hb_picks row into a RawPick for the consensus builder */
function hbPickToRawPick(pick: any, dateStr: string, gameMap?: Map<string, GameRecord>): RawPick {
  const capperName = pick.capper?.name || 'Unknown';
  let teamName = pick.team || '';
  const opponentName = pick.opponent || '';

  // Canonicalize team name from matched game (if available)
  // This collapses "LAL", "Lakers", "Los Angeles Lakers" into one canonical name
  if (pick.matched_game_id && gameMap?.has(pick.matched_game_id)) {
    const game = gameMap.get(pick.matched_game_id)!;
    const canonical = resolveCanonicalTeam(teamName, game);
    if (canonical) {
      teamName = canonical;
    }
  }

  // For over/under with "Total" as team, use opponent for game context
  const displayTeam = (teamName === 'Total' && opponentName) ? opponentName : teamName;

  let pickText = displayTeam;
  if (pick.line) {
    const line = parseFloat(pick.line);
    if (!isNaN(line)) {
      if (pick.pick_type === 'spread') {
        pickText = `${displayTeam} ${line > 0 ? '+' : ''}${line}`;
      } else if (pick.pick_type === 'over' || pick.pick_type === 'under') {
        pickText = `${displayTeam} ${pick.pick_type} ${Math.abs(line)}`;
      }
    }
  }
  if (pick.pick_type === 'moneyline' || pick.pick_type === 'ml') {
    pickText = `${displayTeam} ML`;
  }

  let sport = HB_SPORT_MAP[(pick.sport || '').toLowerCase()] || 'OTHER';

  // Use game's sport as authoritative source when available
  if (pick.matched_game_id && gameMap?.has(pick.matched_game_id)) {
    const game = gameMap.get(pick.matched_game_id)!;
    const gameSport = GAME_SPORT_MAP[game.sport];
    if (gameSport) {
      sport = gameSport;
    }
  }

  // Fallback: detect sport from team name for picks without game ID
  // 1. DB has no sport info (OTHER) — always try to detect
  // 2. DB has a non-team sport (TENNIS/MMA/GOLF/BOXING/SOCCER) but team name
  //    resolves to a real team sport — these are misclassified picks from
  //    parse-worker (e.g. "Murray State" stored as sport='tennis')
  const MISCLASSIFIABLE_SPORTS = new Set(['OTHER', 'TENNIS', 'MMA', 'GOLF', 'BOXING', 'SOCCER']);
  const TEAM_SPORTS = new Set(['NBA', 'NCAAB', 'NFL', 'NCAAF', 'MLB', 'NHL', 'WNBA']);

  if (MISCLASSIFIABLE_SPORTS.has(sport) && displayTeam) {
    const detected = identifySport(displayTeam);
    if (detected && TEAM_SPORTS.has(detected)) {
      sport = detected;
    }
  }

  const site = SOURCE_SITE_MAP[pick.source] || 'FreeCappers';

  return {
    site,
    league: sport,
    date: dateStr,
    matchup: displayTeam,
    service: capperName,
    pick: pickText,
    runDate: dateStr,
    betCategory: pick.bet_category ?? undefined,
  };
}

const PICK_SELECT = `
  id, sport, team, opponent, pick_type, line, odds, units, source, posted_at, created_at, matched_game_id, bet_category,
  capper:hb_cappers(name)
`;

/**
 * Every hb_picks row created in [utcStart, utcEnd], paged with a stable order.
 * PostgREST silently caps an unpaginated select at 1000 rows; busy days exceed it,
 * which used to drop picks (and cappers) from consensus without any error.
 * Advances by rows received and stops only on an empty page.
 */
export async function fetchAllPicksInWindow(
  supabase: SupabaseClient,
  utcStart: string,
  utcEnd: string,
): Promise<{ data: Record<string, unknown>[] | null; error: { message: string } | null }> {
  const rows: Record<string, unknown>[] = [];
  for (let from = 0; from < 50_000;) {
    const { data, error } = await supabase
      .from('hb_picks')
      .select(PICK_SELECT)
      .gte('created_at', utcStart)
      .lte('created_at', utcEnd)
      .order('created_at', { ascending: true })
      .order('id', { ascending: true })
      .range(from, from + 999);
    if (error) return { data: null, error };
    if (!data || data.length === 0) break;
    rows.push(...data);
    from += data.length;
  }
  return { data: rows, error: null };
}

/**
 * Fetch picks from Supabase hb_picks table
 * Returns picks in RawPick format for consensus builder
 */
export async function fetchPicksFromSupabase(): Promise<RawPick[]> {
  if (!SUPABASE_URL || !SUPABASE_KEY) {
    logger.warn('Supabase', 'Supabase credentials not configured, skipping');
    return [];
  }

  try {
    const supabase = createClient(SUPABASE_URL, SUPABASE_KEY, { auth: SERVER_AUTH });
    const todayStr = getTodayET();
    
    // Calculate tomorrow for wide range
    const todayDate = new Date(todayStr + 'T12:00:00Z');
    const tomorrowDate = new Date(todayDate);
    tomorrowDate.setDate(tomorrowDate.getDate() + 1);
    const tomorrowStr = tomorrowDate.toISOString().split('T')[0];
    
    // Wide range: midnight UTC today to 5am UTC tomorrow
    // Picks for today's games may be posted the night before (ET evening = UTC early morning)
    // The consensus builder handles dedup, so slightly wider is better than missing picks
    const utcStart = `${todayStr}T00:00:00Z`;
    const utcEnd = `${tomorrowStr}T04:59:59Z`;
    
    logger.debug('Supabase', `Fetching picks for ET day ${todayStr}: ${utcStart} to ${utcEnd}`);
    
    // Fetch today's picks with capper names + game ID (paged past the 1000-row cap)
    const { data: picks, error } = await fetchAllPicksInWindow(supabase, utcStart, utcEnd);

    if (error) {
      logger.error('Supabase', `Failed to fetch picks: ${error.message}`);
      return [];
    }

    if (!picks || picks.length === 0) {
      logger.debug('Supabase', 'No picks found for today');
      return [];
    }

    logger.info('Supabase', `Fetched ${picks.length} picks from hb_picks`);

    // Fetch matched games for canonical team name resolution
    const gameIds = [...new Set(picks.filter((p: any) => p.matched_game_id).map((p: any) => p.matched_game_id))];
    let gameMap = new Map<string, GameRecord>();

    if (gameIds.length > 0) {
      const { data: games } = await supabase
        .from('hb_games')
        .select('id, home_team, away_team, sport')
        .in('id', gameIds);

      if (games) {
        gameMap = new Map(games.map((g: any) => [g.id, g]));
        logger.debug('Supabase', `Loaded ${gameMap.size} games for team name canonicalization`);
      }
    }

    const rawPicks: RawPick[] = picks.map((pick: any) => hbPickToRawPick(pick, todayStr, gameMap));

    // Log sport breakdown
    const sportCounts: Record<string, number> = {};
    for (const p of rawPicks) {
      sportCounts[p.league] = (sportCounts[p.league] || 0) + 1;
    }
    logger.debug('Supabase', 'Sport breakdown:', sportCounts);

    return rawPicks;
  } catch (error) {
    logger.error('Supabase', `Exception fetching picks: ${error}`);
    return [];
  }
}

/**
 * Fetch yesterday's picks from Supabase hb_picks table
 */
export async function fetchYesterdayPicksFromSupabase(): Promise<RawPick[]> {
  if (!SUPABASE_URL || !SUPABASE_KEY) return [];

  try {
    const supabase = createClient(SUPABASE_URL, SUPABASE_KEY, { auth: SERVER_AUTH });
    const yesterdayStr = getYesterdayET();

    const yesterdayDate = new Date(yesterdayStr + 'T12:00:00Z');
    const nextDay = new Date(yesterdayDate);
    nextDay.setDate(nextDay.getDate() + 1);

    const utcStart = `${yesterdayStr}T00:00:00Z`;
    const utcEnd = `${nextDay.toISOString().split('T')[0]}T04:59:59Z`;

    const { data: picks, error } = await fetchAllPicksInWindow(supabase, utcStart, utcEnd);

    if (error || !picks || picks.length === 0) return [];

    logger.info('Supabase', `Fetched ${picks.length} yesterday picks from hb_picks`);

    // Fetch matched games for canonical team name resolution
    const gameIds = [...new Set(picks.filter((p: any) => p.matched_game_id).map((p: any) => p.matched_game_id))];
    let gameMap = new Map<string, GameRecord>();

    if (gameIds.length > 0) {
      const { data: games } = await supabase
        .from('hb_games')
        .select('id, home_team, away_team, sport')
        .in('id', gameIds);

      if (games) {
        gameMap = new Map(games.map((g: any) => [g.id, g]));
      }
    }

    return picks.map((pick: any) => hbPickToRawPick(pick, yesterdayStr, gameMap));
  } catch (error) {
    logger.error('Supabase', `Exception fetching yesterday picks: ${error}`);
    return [];
  }
}
