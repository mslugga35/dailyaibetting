// Cron Endpoint: Auto-Grade Picks
// Triggered by Vercel Cron or external scheduler.
// Grades pending consensus picks using ESPN scores.
// Schedule: Hetzner systemd timer dailyai-grade-picks, 03:15 ET (ops/hetzner-cron)

import { NextResponse } from 'next/server';
import { cronAuthGuard } from '@/lib/api-helpers';
import { createClient, SupabaseClient } from '@supabase/supabase-js';
import { SERVER_AUTH } from '@/lib/supabase/server-auth';
import { collegeKey, collegeWithoutMascot, pickCollegeKey, standardizeTeamName as canonicalTeamName } from '@/lib/consensus/team-mappings';
import { toEasternDate } from '@/lib/utils/date';

// Force dynamic rendering
export const dynamic = 'force-dynamic';
export const maxDuration = 60; // 60 seconds max for Vercel

// ============ CONFIG ============

const ESPN_ENDPOINTS: Record<string, string> = {
  NFL: 'https://site.api.espn.com/apis/site/v2/sports/football/nfl/scoreboard',
  NBA: 'https://site.api.espn.com/apis/site/v2/sports/basketball/nba/scoreboard',
  MLB: 'https://site.api.espn.com/apis/site/v2/sports/baseball/mlb/scoreboard',
  NHL: 'https://site.api.espn.com/apis/site/v2/sports/hockey/nhl/scoreboard',
  NCAAF: 'https://site.api.espn.com/apis/site/v2/sports/football/college-football/scoreboard',
  NCAAB: 'https://site.api.espn.com/apis/site/v2/sports/basketball/mens-college-basketball/scoreboard',
};

// ============ TYPES ============

interface PendingPick {
  id: string;
  date: string;
  sport: string;
  pick: string;        // The pick text (e.g., "Lakers -5.5")
  game: string;        // Matchup (e.g., "Lakers vs Celtics")
  pick_type: string;   // ML, spread, over, under
  capper_count: number;
  avg_odds?: string;
}

interface GameScore {
  homeTeam: string;
  homeScore: number;
  awayTeam: string;
  awayScore: number;
  completed: boolean;
  total: number;
}

type GradeResult = 'WIN' | 'LOSS' | 'PUSH' | 'PENDING';

// ============ SUPABASE ============

function getSupabase(): SupabaseClient | null {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!key) {
    console.warn('SUPABASE_SERVICE_ROLE_KEY not set, grading may fail with insufficient permissions');
  }
  const finalKey = key || process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;

  if (!url || !finalKey) {
    console.warn('Supabase not configured');
    return null;
  }

  return createClient(url, finalKey, { auth: SERVER_AUTH });
}

// ============ TEAM STANDARDIZATION (simplified) ============

// Canonical key from the shared, sport-aware mapping, so "Lakers", "Los Angeles Lakers"
// and "LAL" are the same team. (The old local version only lower-cased and stripped
// "Los/La", so a pick on "Lakers" never matched ESPN's "Los Angeles Lakers".)
function standardizeTeamName(team: string, sport: string): string {
  return canonicalTeamName(team, sport).trim().toLowerCase();
}

// Extract team name from pick text like "Lakers -5.5" or "Over 220.5"
function extractTeamFromPick(pickText: string): string {
  if (!pickText) return '';
  
  // Handle Over/Under picks - extract from matchup instead
  if (/^(over|under|o|u)\s/i.test(pickText)) {
    return '';
  }
  
  // Remove spread/ML indicators to get team name
  // "Lakers -5.5" -> "Lakers"
  // "Celtics +3" -> "Celtics"
  // "Yankees ML" -> "Yankees"
  const cleaned = pickText
    .replace(/\s*[+-]?\d+\.?\d*\s*$/i, '') // Remove spread numbers
    .replace(/\s*(ML|PK)\s*$/i, '')         // Remove ML/PK
    .replace(/\s*\([^)]+\)\s*/g, '')        // Remove parentheses content
    .trim();
  
  return cleaned;
}

// Extract line from pick text
function extractLineFromPick(pickText: string): string | undefined {
  if (!pickText) return undefined;
  
  // Match spread: "-5.5", "+3"
  const spreadMatch = pickText.match(/([+-]\d+\.?\d*)\s*$/);
  if (spreadMatch) return spreadMatch[1];
  
  // Match O/U: "Over 220.5", "o220.5"
  const ouMatch = pickText.match(/(over|under|o|u)\s*(\d+\.?\d*)/i);
  if (ouMatch) return `${ouMatch[1].toLowerCase().startsWith('o') ? 'o' : 'u'}${ouMatch[2]}`;
  
  return undefined;
}

// ============ ESPN API ============

async function fetchCompletedGames(sport: string, date?: string): Promise<Map<string, GameScore>> {
  const endpoint = ESPN_ENDPOINTS[sport];
  if (!endpoint) return new Map();

  try {
    const dateParam = date ? date.replace(/-/g, '') : undefined;
    const url = dateParam ? `${endpoint}?dates=${dateParam}` : endpoint;

    const response = await fetch(url, {
      headers: { 'Accept': 'application/json' },
    });

    if (!response.ok) return new Map();

    const data = await response.json();
    const games = new Map<string, GameScore>();

    for (const event of data.events || []) {
      const competition = event.competitions?.[0];
      if (!competition || !event.status?.type?.completed) continue;

      const homeComp = competition.competitors.find((c: any) => c.homeAway === 'home');
      const awayComp = competition.competitors.find((c: any) => c.homeAway === 'away');

      if (!homeComp || !awayComp) continue;

      const homeScore = parseInt(homeComp.score) || 0;
      const awayScore = parseInt(awayComp.score) || 0;

      const gameScore: GameScore = {
        homeTeam: homeComp.team.displayName,
        homeScore,
        awayTeam: awayComp.team.displayName,
        awayScore,
        completed: true,
        total: homeScore + awayScore,
      };

      // Store by multiple keys
      games.set(standardizeTeamName(homeComp.team.displayName, sport), gameScore);
      games.set(standardizeTeamName(awayComp.team.displayName, sport), gameScore);
      games.set(homeComp.team.abbreviation.toLowerCase(), gameScore);
      games.set(awayComp.team.abbreviation.toLowerCase(), gameScore);
    }

    return games;
  } catch (error) {
    console.error(`ESPN ${sport} fetch error:`, error);
    return new Map();
  }
}

// ============ GRADING LOGIC ============

function parseLine(line: string | undefined): { value: number; isOver: boolean } | null {
  if (!line) return null;
  
  const ouMatch = line.match(/^[ou](\d+\.?\d*)/i) || line.match(/O\/U\s*(\d+\.?\d*)/i);
  if (ouMatch) {
    return { value: parseFloat(ouMatch[1]), isOver: line.toLowerCase().startsWith('o') };
  }
  
  if (line === 'PK' || line === 'pk') return { value: 0, isOver: false };
  
  const spreadMatch = line.match(/^([+-]?\d+\.?\d*)$/);
  if (spreadMatch) {
    return { value: parseFloat(spreadMatch[1]), isOver: false };
  }
  
  return null;
}

function gradeMoneyline(pickTeam: string, sport: string, game: GameScore): GradeResult {
  const teamStd = standardizeTeamName(pickTeam, sport);
  const homeStd = standardizeTeamName(game.homeTeam, sport);
  const awayStd = standardizeTeamName(game.awayTeam, sport);
  
  const isPickHome = teamStd === homeStd || pickTeam.toLowerCase().includes(game.homeTeam.toLowerCase().slice(0, 4));
  const isPickAway = teamStd === awayStd || pickTeam.toLowerCase().includes(game.awayTeam.toLowerCase().slice(0, 4));
  
  if (!isPickHome && !isPickAway) return 'PENDING';
  
  const pickedTeamWon = isPickHome ? (game.homeScore > game.awayScore) : (game.awayScore > game.homeScore);
  const isTie = game.homeScore === game.awayScore;
  
  if (isTie) return 'PUSH';
  return pickedTeamWon ? 'WIN' : 'LOSS';
}

function gradeSpread(pickTeam: string, line: string | undefined, sport: string, game: GameScore): GradeResult {
  const parsed = parseLine(line);
  if (!parsed) return 'PENDING';
  
  const spread = parsed.value;
  const teamStd = standardizeTeamName(pickTeam, sport);
  const homeStd = standardizeTeamName(game.homeTeam, sport);
  
  const isPickHome = teamStd === homeStd || pickTeam.toLowerCase().includes(game.homeTeam.toLowerCase().slice(0, 4));
  
  const pickedScore = isPickHome ? game.homeScore : game.awayScore;
  const opponentScore = isPickHome ? game.awayScore : game.homeScore;
  const margin = pickedScore - opponentScore;
  const adjustedMargin = margin + spread;
  
  if (adjustedMargin === 0) return 'PUSH';
  return adjustedMargin > 0 ? 'WIN' : 'LOSS';
}

function gradeOverUnder(line: string | undefined, betType: string, game: GameScore): GradeResult {
  const parsed = parseLine(line);
  if (!parsed) return 'PENDING';
  
  const total = game.total;
  const lineValue = parsed.value;
  const isOver = betType.toUpperCase() === 'OVER' || parsed.isOver;
  
  if (total === lineValue) return 'PUSH';
  
  const wentOver = total > lineValue;
  return (isOver && wentOver) || (!isOver && !wentOver) ? 'WIN' : 'LOSS';
}

// ============ AI PICKS ============

/** hb_games (odds feed) key per sport. */
const ODDS_FEED_SPORT: Record<string, string> = {
  NFL: 'americanfootball_nfl', NCAAF: 'americanfootball_ncaaf', NBA: 'basketball_nba',
  NCAAB: 'basketball_ncaab', NHL: 'icehockey_nhl', MLB: 'baseball_mlb',
};

/** Final scores of one Eastern date from hb_games; null when it could not be read. ESPN refuses the production server (403, seen 2026-12-28). */
async function fetchStoredFinals(db: SupabaseClient, sport: string, date: string): Promise<GameScore[] | null> {
  const day = Date.parse(`${date}T00:00:00Z`);
  if (!ODDS_FEED_SPORT[sport] || !Number.isFinite(day)) return [];
  const { data, error } = await db
    .from('hb_games')
    .select('home_team, away_team, home_score, away_score, commence_time')
    .eq('sport', ODDS_FEED_SPORT[sport])
    .eq('completed', true)
    .gte('commence_time', new Date(day).toISOString())
    .lt('commence_time', new Date(day + 30 * 3600_000).toISOString());
  if (error || !data) {
    console.error(`Stored ${sport} scores could not be read:`, error?.message);
    return null;
  }
  return data
    .filter((g) => typeof g.home_score === 'number' && typeof g.away_score === 'number' && toEasternDate(g.commence_time) === date
      && g.home_score + g.away_score > 0) // 0-0 is a game without a score in every sport here
    .map((g) => ({
      homeTeam: g.home_team, homeScore: g.home_score, awayTeam: g.away_team, awayScore: g.away_score,
      completed: true, total: g.home_score + g.away_score,
    }));
}

/** Is the team a pick names this team of the game? Exact, so Texas is not Texas Southern. */
function isTeam(pickName: string, gameName: string, sport: string): boolean {
  if (sport === 'NCAAB' || sport === 'NCAAF') {
    const key = pickCollegeKey(pickName);
    return key !== '' && (key === collegeKey(gameName) || key === collegeKey(collegeWithoutMascot(gameName)));
  }
  return standardizeTeamName(pickName, sport) === standardizeTeamName(gameName, sport);
}

/**
 * The games a pick is about, and the picked side. BOTH teams must match: picks written from an old schedule
 * (every one from Nov 24 to Dec 28, 2026) name a team that played that day, but against someone else.
 */
function findPickedGames(
  pick: { team?: string | null; opponent?: string | null; sport: string }, games: GameScore[],
): Array<{ game: GameScore; isHome: boolean }> {
  const { team, opponent, sport } = pick;
  if (!team || !opponent) return [];
  return games.flatMap((game): Array<{ game: GameScore; isHome: boolean }> => {
    if (isTeam(team, game.homeTeam, sport) && isTeam(opponent, game.awayTeam, sport)) return [{ game, isHome: true }];
    if (isTeam(team, game.awayTeam, sport) && isTeam(opponent, game.homeTeam, sport)) return [{ game, isHome: false }];
    return [];
  });
}

/** Grade from the bet type and a plain line. The model writes the line as text: odds or anything unclear stay pending. */
function gradeAIPick(betType: string, line: string | null | undefined, isHome: boolean, game: GameScore): GradeResult {
  const text = (line ?? '').trim();
  let margin: number;
  if (betType === 'OVER' || betType === 'UNDER') {
    const total = Number(text.match(/^(?:o\/u|over|under|o|u)?\s*(\d+(?:\.\d+)?)$/i)?.[1]);
    if (!(total > 0)) return 'PENDING';
    margin = betType === 'OVER' ? game.total - total : total - game.total;
  } else if (betType === 'ML' || betType === 'SPREAD') {
    const spread = betType === 'ML' || /^(?:pk|pick)$/i.test(text) ? 0 : /^[+-]?\d+(?:\.\d+)?$/.test(text) ? Number(text) : NaN;
    if (!(Math.abs(spread) < 100)) return 'PENDING';
    margin = (isHome ? game.homeScore - game.awayScore : game.awayScore - game.homeScore) + spread;
  } else {
    return 'PENDING'; // NRFI/YRFI, K props and player props need more than the final score
  }
  return margin === 0 ? 'PUSH' : margin > 0 ? 'WIN' : 'LOSS';
}

function gradePick(pick: PendingPick, game: GameScore): GradeResult {
  const betType = (pick.pick_type || '').toUpperCase();
  const pickTeam = extractTeamFromPick(pick.pick);
  const line = extractLineFromPick(pick.pick);
  
  switch (betType) {
    case 'ML':
    case 'MONEYLINE':
    case 'F5_ML':
      return gradeMoneyline(pickTeam, pick.sport, game);
    case 'SPREAD':
    case 'ATS':
      return gradeSpread(pickTeam, line, pick.sport, game);
    case 'OVER':
    case 'UNDER':
    case 'TOTAL':
    case 'O/U':
      return gradeOverUnder(line, betType, game);
    default:
      // Try to infer from pick text
      if (/^(over|under|o|u)\s/i.test(pick.pick)) {
        return gradeOverUnder(line, pick.pick.toLowerCase().startsWith('o') ? 'OVER' : 'UNDER', game);
      }
      if (/[+-]\d/.test(pick.pick)) {
        return gradeSpread(pickTeam, line, pick.sport, game);
      }
      return gradeMoneyline(pickTeam, pick.sport, game);
  }
}

// ============ MAIN HANDLER ============

export async function GET(request: Request) {
  const startTime = Date.now();
  
  try {
    // Verify cron secret (optional security)
    const denied = cronAuthGuard(request);
    if (denied) return denied;
    
    const db = getSupabase();
    if (!db) {
      return NextResponse.json({ 
        success: false, 
        error: 'Database not configured' 
      }, { status: 503 });
    }
    
    // 1. Fetch pending picks (last 7 days)
    const cutoffDate = new Date();
    cutoffDate.setDate(cutoffDate.getDate() - 7);
    
    const { data: pendingPicks, error: fetchError } = await db
      .from('consensus')
      .select('*')
      .eq('result', 'pending')
      .gte('date', cutoffDate.toISOString().split('T')[0])
      .order('date', { ascending: false });
    
    // The legacy `consensus` table does not exist in production (the verified track
    // record lives in consensus_results and is graded daily by the Hetzner
    // `dailyai-track-record` job). A missing table must not abort the run, or the
    // AI-pick grading below never happens.
    let legacyConsensus = 'graded';
    if (fetchError) {
      // Only "the table itself is missing". A missing column (42703) is schema drift and must fail.
      const missing = fetchError.code !== '42703' && (fetchError.code === 'PGRST205' || fetchError.code === '42P01' || /could not find the table|relation .* does not exist/i.test(fetchError.message));
      if (!missing) throw new Error(`Failed to fetch picks: ${fetchError.message}`);
      legacyConsensus = 'skipped: legacy consensus table not present (consensus_results is graded by dailyai-track-record)';
    }
    
    // 2. Group by sport/date and fetch games
    const uniqueKeys = new Set((pendingPicks || []).map(p => `${p.sport}:${p.date}`));
    const gamesByKey = new Map<string, Map<string, GameScore>>();
    
    await Promise.all([...uniqueKeys].map(async (key) => {
      const [sport, date] = key.split(':');
      gamesByKey.set(key, await fetchCompletedGames(sport, date));
    }));
    
    // 3. Grade picks
    let graded = 0;
    let wins = 0;
    let losses = 0;
    let pushes = 0;
    const gradedPicks: any[] = [];
    
    for (const pick of (pendingPicks || [])) {
      const key = `${pick.sport}:${pick.date}`;
      const games = gamesByKey.get(key) || new Map();
      
      // Extract team from pick text (e.g., "Lakers -5.5" -> "Lakers")
      const pickTeam = extractTeamFromPick(pick.pick);
      const teamStd = standardizeTeamName(pickTeam, pick.sport);
      const game = games.get(teamStd) || games.get(pickTeam.toLowerCase());
      
      if (!game) continue;
      
      const result = gradePick(pick, game);
      if (result === 'PENDING') continue;
      
      const finalScore = `${game.awayTeam} ${game.awayScore} @ ${game.homeTeam} ${game.homeScore}`;
      
      // Update database (use lowercase result to match schema)
      const resultLower = result.toLowerCase();
      const { error: updateError } = await db
        .from('consensus')
        .update({
          result: resultLower,
          updated_at: new Date().toISOString(),
        })
        .eq('id', pick.id);
      
      if (!updateError) {
        graded++;
        if (result === 'WIN') wins++;
        else if (result === 'LOSS') losses++;
        else pushes++;
        
        gradedPicks.push({
          id: pick.id,
          pick: pick.pick,
          result,
          score: finalScore,
        });
      }
    }
    
    const winPct = wins + losses > 0
      ? Math.round((wins / (wins + losses)) * 1000) / 10
      : 0;

    // 4. Grade AI picks (ai_picks table — structured fields, no text parsing needed)
    let aiGraded = 0;
    let aiWins = 0;
    let aiLosses = 0;
    let scoreReadErrors = 0;

    const { data: pendingAI } = await db
      .from('ai_picks')
      .select('id, pick_date, sport, team, opponent, bet_type, line')
      .eq('result', 'PENDING')
      .gte('pick_date', cutoffDate.toISOString().split('T')[0]);

    if (pendingAI && pendingAI.length > 0) {
      const finals = new Map<string, GameScore[]>();
      for (const pick of pendingAI) {
        const key = `${pick.sport}:${pick.pick_date}`;
        if (!finals.has(key)) {
          const [espn, stored] = await Promise.all([
            fetchCompletedGames(pick.sport, pick.pick_date), fetchStoredFinals(db, pick.sport, pick.pick_date),
          ]);
          if (!stored) scoreReadErrors++;
          finals.set(key, [...new Set(espn.values()), ...(stored ?? [])]);
        }
        // Two games of the same teams on one date (or one game from both sources): only a result they share counts.
        const matches = findPickedGames(pick, finals.get(key) ?? []);
        const results = new Set(matches.map((m) => gradeAIPick((pick.bet_type || '').toUpperCase(), pick.line, m.isHome, m.game)));
        const [result] = results;
        if (results.size !== 1 || result === 'PENDING') continue;
        const { game } = matches[0];

        const finalScore = `${game.awayTeam} ${game.awayScore} @ ${game.homeTeam} ${game.homeScore}`;

        const { error: aiUpdateError } = await db
          .from('ai_picks')
          .update({
            result,
            final_score: finalScore,
            graded_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
          })
          .eq('id', pick.id);

        if (!aiUpdateError) {
          aiGraded++;
          if (result === 'WIN') aiWins++;
          else if (result === 'LOSS') aiLosses++;
        }
      }
    }

    // Post AI grading results to Discord (fire-and-forget)
    if (aiGraded > 0) {
      const aiWebhook = process.env.AI_PICKS_DISCORD_WEBHOOK;
      if (aiWebhook) {
        // Query lifetime record for accurate bankroll
        const { data: record } = await db.from('ai_picks_overall').select('*').single();
        const totalW = record?.wins || 0;
        const totalL = record?.losses || 0;
        const bankroll = 1000 + (totalW * 9.09) - (totalL * 10);
        const lifetimeWinPct = record?.win_pct || 0;
        const msg = `## 📊 AI Pick Grading — ${new Date().toLocaleDateString('en-US', { timeZone: 'America/New_York', month: 'short', day: 'numeric' })}\n` +
          `**Today:** ${aiWins}W - ${aiLosses}L | **Lifetime:** ${totalW}W - ${totalL}L (${lifetimeWinPct}%)\n` +
          `**Bankroll:** $${bankroll.toFixed(2)}\n` +
          `*$10 flat bets from $1,000 start*`;
        fetch(aiWebhook, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ content: msg }),
        }).catch(() => {}); // fire-and-forget
      }
    }

    return NextResponse.json({
      success: true,
      message: `Graded ${graded} consensus + ${aiGraded} AI picks`,
      consensus: {
        status: legacyConsensus,
        pending: pendingPicks?.length || 0,
        graded,
        wins,
        losses,
        pushes,
        winPct,
      },
      aiPicks: {
        pending: pendingAI?.length || 0,
        graded: aiGraded,
        wins: aiWins,
        losses: aiLosses,
        scoreReadErrors, // above 0: hb_games could not be read, so "graded 0" proves nothing
      },
      picks: gradedPicks,
      duration: Date.now() - startTime,
    });
    
  } catch (error) {
    console.error('Auto-grader error:', error);
    return NextResponse.json({
      success: false,
      error: error instanceof Error ? error.message : 'Unknown error',
      duration: Date.now() - startTime,
    }, { status: 500 });
  }
}
