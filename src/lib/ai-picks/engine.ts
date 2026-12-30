/**
 * AI Pick Engine — generates structured, trackable picks from all data sources.
 *
 * Unlike the daily-ai-picks report (prose), this produces machine-readable picks
 * that get saved to `ai_picks` table and auto-graded against ESPN results.
 *
 * Data sources (in-season sports only, see daily-ai-picks/season.ts): expert
 * consensus, PrizePicks lines, MLB Stats API, ESPN schedule, Kalshi, Polymarket.
 * BallparkPal/Statcast were removed 2026-11-17.
 *
 * @created 2026-03-29
 */

import { collectAllData, type ReportContext } from '@/lib/daily-ai-picks/collect';
import { createServerSupabaseClient } from '@/lib/supabase/server';
import { getServiceRoleClient } from '@/lib/supabase/service';
import { getTodayET } from '@/lib/utils/date';
import { callModel } from '@/lib/utils/ai-model';
import { postToDiscordWebhook, type DiscordDelivery } from '@/lib/utils/discord';
import { filterToTodaysGamesAsync } from '@/lib/consensus/game-schedule';
import { holdBackOffMarket } from '@/lib/consensus/market-check';
import { marketNote } from '@/lib/daily-ai-picks/prompt';
import { consensusSection } from '@/lib/ai-picks/consensus-section';

// ── Types ────────────────────────────────────────────────────────────────────

export interface AIPick {
  sport: string;
  team: string;
  opponent: string;
  bet_type: string;
  line: string | null;
  confidence: number;       // 1-10
  reasoning: string;
  data_sources: Record<string, unknown>;
}

interface EngineResult {
  picks: AIPick[];
  generated: boolean;
  /** why nothing was generated (no paid call was made) */
  skipReason?: 'already_generated' | 'no_expert_picks';
  pickCount: number;
  /** set only when picks were generated */
  discord?: DiscordDelivery;
  dataStats: {
    expertPicks: number;
    mlbGames: number;
    hasBallparkPal: boolean;
    hasStatcast: boolean;
    espnSports: number;
  };
}

// ── Prompt ────────────────────────────────────────────────────────────────────

function buildPickSystemPrompt(): string {
  return `You are an AI sports betting analyst. Your job is to analyze data and output STRUCTURED PICKS as JSON.

RULES:
- Use ONLY the data provided. Never invent stats, odds, or games.
- Pick only teams that play in the schedule sections (today's games).
- A SPREAD, OVER or UNDER needs a game with a market line, and its line must be close to that market line.
- For PROP, team is the player's team, never the player.
- Output ONLY a JSON array. No markdown, no prose, no explanation outside the JSON.
- Each pick must have a clear, specific bet (team + line or prop + line).
- Confidence 1-10: 10 = near-lock (5+ cappers agree + market data confirms), 1 = speculative.
- Generate up to 15 picks total across all available sports and bet types. On a short slate give fewer, never filler.
- Prioritize picks where MULTIPLE signals align (consensus + market prices + stats).
- Include a mix: 3-5 high confidence (7-10), 3-5 medium (5-6), 2-3 value plays (3-4).
- Only pick sports that appear in the data. If MLB data is present: K props, NRFI/YRFI and game totals are allowed.
- bet_type must be one of: ML, SPREAD, OVER, UNDER, K_OVER, K_UNDER, NRFI, YRFI, PROP
- data_sources must list which signals fired (e.g. {"consensus": 5, "kalshi": 0.62})

OUTPUT FORMAT (JSON array only):
[
  {
    "sport": "NBA",
    "team": "Celtics",
    "opponent": "Knicks",
    "bet_type": "SPREAD",
    "line": "-4.5",
    "confidence": 7,
    "reasoning": "4 cappers on Celtics -4.5; Kalshi game market 64% Celtics.",
    "data_sources": {"consensus": 4, "kalshi": 0.64}
  }
]`;
}

function buildPickUserPrompt(data: ReportContext): string {
  const sections: string[] = [];
  sections.push(`# DATA FOR ${data.date}\n`);

  // Expert consensus: the SHARED consensus when CONSENSUS_SOURCE=hb (same counts
  // both sites show), else the legacy raw-pick grouping.
  sections.push(...consensusSection(data.sharedConsensus, data.expertPicks));

  // PrizePicks K props
  if (data.prizePicks?.length > 0) {
    const kProps = data.prizePicks.filter(p => p.stat.toLowerCase().includes('strikeout'));
    if (kProps.length > 0) {
      sections.push('\n## PRIZEPICKS K LINES');
      kProps.forEach(p => sections.push(`- ${p.player} (${p.team}): ${p.line} Ks`));
    }
  }

  // MLB schedule
  if (data.mlbSchedule?.length > 0) {
    sections.push('\n## MLB SCHEDULE');
    data.mlbSchedule.forEach(g => {
      sections.push(`- ${g.awayAbbr} (${g.awayRecord}) @ ${g.homeAbbr} (${g.homeRecord}) — ${g.awayPitcher} vs ${g.homePitcher}`);
    });
  }

  // ESPN multi-sport
  if (data.espnSchedule) {
    for (const [sport, games] of Object.entries(data.espnSchedule)) {
      if (games.length === 0) continue;
      sections.push(`\n## ${sport.toUpperCase()} (${games.length} games)`);
      games.forEach(g => sections.push(`- ${g.awayTeam} @ ${g.homeTeam}${marketNote(data.market, sport, g)}`));
    }
  }

  // Kalshi prediction market prices (player props, K's, NRFI, spreads, O/U)
  if (data.kalshi?.length > 0) {
    const bySeries: Record<string, typeof data.kalshi> = {};
    for (const m of data.kalshi) {
      if (!bySeries[m.series]) bySeries[m.series] = [];
      bySeries[m.series].push(m);
    }

    sections.push('\n## KALSHI MARKETS (real-money prediction market prices)');
    const seriesLabels: Record<string, string> = {
      KXMLBKS: 'MLB Strikeouts', KXMLBHR: 'MLB Home Runs', KXMLBF5: 'MLB First 5',
      KXMLBOU: 'MLB Over/Under', KXMLBNRFI: 'NRFI', KXMLBYRFI: 'YRFI',
      KXMLBRUNS: 'MLB Team Runs', KXNBAPTS: 'NBA Points', KXNBAAST: 'NBA Assists',
      KXNBAREB: 'NBA Rebounds', KXNBA3PT: 'NBA Threes', KXNBAGAME: 'NBA Game Winner',
      KXNBASPREAD: 'NBA Spread', KXNHLGAME: 'NHL Game Winner',
    };

    for (const [series, markets] of Object.entries(bySeries)) {
      const label = seriesLabels[series] || series;
      sections.push(`\n### ${label} (${markets.length} markets)`);
      for (const m of markets.slice(0, 10)) {
        const yesPct = Math.round(((m.yes_bid + m.yes_ask) / 2) * 100);
        sections.push(`- ${m.title}: ${yesPct}% (bid ${Math.round(m.yes_bid*100)}¢ / ask ${Math.round(m.yes_ask*100)}¢) vol:${m.volume}`);
      }
    }
    sections.push('Note: Kalshi prices reflect real-money prediction market odds. Compare against your model for edge detection.');
  }

  // Polymarket real-money odds (crowd-sourced probabilities)
  if (data.polymarket?.length > 0) {
    sections.push('\n## POLYMARKET ODDS (real-money markets)');
    for (const m of data.polymarket.slice(0, 20)) {
      const pct = Math.round(m.probability * 100);
      sections.push(`- ${m.question}: ${pct}% YES ($${Math.round(m.volume24hr).toLocaleString()} 24h vol)`);
    }
    sections.push('Note: Polymarket odds reflect where real money is placed. Use as confirmation/contradiction of other signals.');
  }

  sections.push('\n---\nGenerate up to 15 structured picks as a JSON array. Output ONLY valid JSON, no markdown fences.');

  return sections.join('\n');
}

// ── Parse + Validate ─────────────────────────────────────────────────────────

function parsePicks(raw: string): AIPick[] {
  // Strip markdown fences if present
  const cleaned = raw.replace(/^```(?:json)?\s*\n?/gm, '').replace(/\n?```\s*$/gm, '').trim();

  let parsed: unknown[];
  try {
    parsed = JSON.parse(cleaned);
  } catch {
    // Try to extract JSON array from response
    const match = cleaned.match(/\[[\s\S]*\]/);
    if (!match) throw new Error('No JSON array found in response');
    parsed = JSON.parse(match[0]);
  }

  if (!Array.isArray(parsed)) throw new Error('Response is not an array');

  const validBetTypes = ['ML', 'SPREAD', 'OVER', 'UNDER', 'K_OVER', 'K_UNDER', 'NRFI', 'YRFI', 'PROP'];

  return parsed
    .filter((p): p is Record<string, unknown> => typeof p === 'object' && p !== null)
    .map(p => ({
      sport: String(p.sport || '').toUpperCase().slice(0, 10),
      team: String(p.team || '').slice(0, 100),
      opponent: String(p.opponent || '').slice(0, 100),
      bet_type: validBetTypes.includes(String(p.bet_type || '').toUpperCase())
        ? String(p.bet_type).toUpperCase()
        : 'ML',
      line: p.line ? String(p.line).slice(0, 30) : null,
      confidence: Math.max(1, Math.min(10, Math.round(Number(p.confidence) || 5))),
      reasoning: String(p.reasoning || '').slice(0, 500),
      data_sources: (typeof p.data_sources === 'object' && p.data_sources !== null)
        ? p.data_sources as Record<string, unknown>
        : {},
    }))
    .filter(p => p.sport && p.team && p.reasoning);
}

// ── Save to Supabase ─────────────────────────────────────────────────────────

async function savePicks(picks: AIPick[]): Promise<number> {
  if (picks.length === 0) return 0;
  // ai_picks RLS allows writes by service_role only; a cron has no user session.
  const supabase = getServiceRoleClient();
  const today = getTodayET();

  const rows = picks.map(p => ({
    pick_date: today,
    sport: p.sport,
    team: p.team,
    opponent: p.opponent,
    bet_type: p.bet_type,
    line: p.line,
    confidence: p.confidence,
    reasoning: p.reasoning,
    data_sources: p.data_sources,
    result: 'PENDING',
    locked_at: new Date().toISOString(),
  }));

  const { data, error } = await supabase
    .from('ai_picks')
    .insert(rows)
    .select('id');

  if (error) throw new Error(`Failed to save picks: ${error.message}`);
  return data?.length || 0;
}

// ── Check if already generated today ─────────────────────────────────────────

async function alreadyGenerated(): Promise<boolean> {
  const supabase = getServiceRoleClient();
  const today = getTodayET();

  const { count, error } = await supabase
    .from('ai_picks')
    .select('id', { count: 'exact', head: true })
    .eq('pick_date', today);

  // Unknown = do not pay for a possible duplicate.
  if (error) throw new Error(`Could not check today's AI picks: ${error.message}`);
  return (count ?? 0) > 0;
}

// ── Discord Posting (Agent-OS server) ────────────────────────────────────────

const DISCORD_WEBHOOK = process.env.AI_PICKS_DISCORD_WEBHOOK || '';
const MOCK_BANKROLL = 1000; // $1000 starting bankroll, $10 flat bets

async function postToDiscord(picks: AIPick[]): Promise<DiscordDelivery> {
  if (!DISCORD_WEBHOOK) return 'not_configured';

  // Fetch current record from DB
  let record = { wins: 0, losses: 0, pushes: 0, winPct: 0 };
  try {
    const supabase = await createServerSupabaseClient();
    const { data } = await supabase.from('ai_picks_overall').select('*').single();
    if (data) record = { wins: data.wins, losses: data.losses, pushes: data.pushes, winPct: data.win_pct || 0 };
  } catch { /* first run */ }

  const bankroll = MOCK_BANKROLL + (record.wins * 9.09) - (record.losses * 10);
  const today = getTodayET();

  const highConf = picks.filter(p => p.confidence >= 7);
  const medConf = picks.filter(p => p.confidence >= 5 && p.confidence < 7);
  const lowConf = picks.filter(p => p.confidence < 5);

  let msg = `## 🤖 AI Pick Engine — ${today}\n`;
  msg += `**Bankroll:** $${bankroll.toFixed(2)} | **Record:** ${record.wins}W-${record.losses}L | **Win%:** ${record.winPct}%\n`;
  msg += `**Picks today:** ${picks.length} (${highConf.length} high, ${medConf.length} med, ${lowConf.length} value)\n\n`;

  if (highConf.length > 0) {
    msg += `### 🔥 High Confidence (7-10)\n`;
    for (const p of highConf) {
      msg += `**[${p.confidence}/10]** ${p.sport} | ${p.team} ${p.bet_type} ${p.line || ''} vs ${p.opponent}\n`;
      msg += `> ${p.reasoning.slice(0, 150)}\n`;
    }
    msg += '\n';
  }

  if (medConf.length > 0) {
    msg += `### 📊 Medium Confidence (5-6)\n`;
    for (const p of medConf) {
      msg += `**[${p.confidence}/10]** ${p.sport} | ${p.team} ${p.bet_type} ${p.line || ''} vs ${p.opponent}\n`;
    }
    msg += '\n';
  }

  if (lowConf.length > 0) {
    msg += `### 🎯 Value Plays (1-4)\n`;
    for (const p of lowConf) {
      msg += `**[${p.confidence}/10]** ${p.sport} | ${p.team} ${p.bet_type} ${p.line || ''}\n`;
    }
  }

  msg += `\n*$10 flat bets | Graded daily via ESPN | Locked at ${new Date().toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', timeZone: 'America/New_York' })} ET*`;

  return postToDiscordWebhook(DISCORD_WEBHOOK, [msg.slice(0, 2000)]);
}

// ── Main Entry Point ─────────────────────────────────────────────────────────

export async function generateAIPicks(force = false): Promise<EngineResult> {
  // Don't double-generate
  if (!force && await alreadyGenerated()) {
    return { picks: [], generated: false, skipReason: 'already_generated', pickCount: 0, dataStats: { expertPicks: 0, mlbGames: 0, hasBallparkPal: false, hasStatcast: false, espnSports: 0 } };
  }

  // Collect all data
  const context = await collectAllData();

  // No expert picks = nothing to analyse: do not pay for a model call.
  if (context.expertPicks.picks.length === 0) {
    return { picks: [], generated: false, skipReason: 'no_expert_picks', pickCount: 0, dataStats: { expertPicks: 0, mlbGames: context.mlbSchedule.length, hasBallparkPal: false, hasStatcast: false, espnSports: Object.keys(context.espnSchedule).length } };
  }

  // Build prompts and call Claude
  const system = buildPickSystemPrompt();
  const user = buildPickUserPrompt(context);
  // No temperature: the current API version rejects sampling parameters (2026-10-21).
  const raw = await callModel(system, user, { maxTokens: 6000 });

  // Parse and validate
  const parsed = parsePicks(raw);
  // Last gate before the site: the team must really play today.
  const { filtered: playing, rejected } = await filterToTodaysGamesAsync(parsed);
  if (rejected.length) {
    console.warn(`[ai-picks] ${rejected.length} pick(s) dropped, team not playing today: ${rejected.map((r) => `${r.sport} ${r.team}`).join(', ')}`);
  }
  // And a spread or total must fit the market. Without a market line it cannot be checked, so it is not published.
  const { kept: picks, held } = holdBackOffMarket(playing, context.market ?? [], { strict: true });
  if (picks.length === 0) throw new Error(`None of ${parsed.length} AI picks can be published: ${rejected.length} not for a game today, ${held.filter((h) => h.why === 'off').length} far from the market, ${held.filter((h) => h.why === 'unknown').length} without a market line to check`);

  // Save first: picks that did not reach the site must not go out on Discord (a retry would
  // post them twice). A Discord failure never fails the run; it is reported in `discord`.
  const saved = await savePicks(picks);
  const discord = await postToDiscord(picks);

  return {
    picks,
    generated: true,
    pickCount: saved,
    discord,
    dataStats: {
      expertPicks: context.expertPicks.picks.length,
      mlbGames: context.mlbSchedule.length,
      hasBallparkPal: false,
      hasStatcast: false,
      espnSports: Object.keys(context.espnSchedule).length,
    },
  };
}

/**
 * Fetch today's AI picks from DB (for display on the daily-bets page).
 */
export async function getTodayAIPicks(opts: { throwOnError?: boolean } = {}): Promise<AIPick[]> {
  const supabase = await createServerSupabaseClient();
  const today = getTodayET();

  const { data, error } = await supabase
    .from('ai_picks')
    .select('sport, team, opponent, bet_type, line, confidence, reasoning, data_sources, result')
    .eq('pick_date', today)
    .order('confidence', { ascending: false });

  // Default stays lenient for display; callers that must tell "none" from "unreadable" ask to throw.
  if (error && opts.throwOnError) throw new Error(`ai_picks read failed: ${error.code ?? 'unknown'}`);
  return (data || []) as AIPick[];
}
