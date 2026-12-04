/**
 * Cron route for DailyAI Picks — force-refreshes the report + posts to Discord.
 * Runs 3x/day via Vercel cron: 10 AM, 2 PM, 6 PM ET.
 *
 * Posts the full report to #consensus Discord channel in chunked messages.
 * No site links — just pure picks data.
 */

import { NextRequest, NextResponse } from 'next/server';
import { cronAuthGuard } from '@/lib/api-helpers';
import { generateFreshReport } from '@/lib/daily-ai-picks/generate';
import { postToDiscordWebhook, type DiscordDelivery } from '@/lib/utils/discord';

export const dynamic = 'force-dynamic';
export const maxDuration = 120;

const DISCORD_WEBHOOK = process.env.DISCORD_CONSENSUS_WEBHOOK_URL;

// ── Discord Posting ─────────────────────────────────────────────────────────

async function postToDiscord(report: string): Promise<DiscordDelivery> {

  const now = new Date().toLocaleTimeString('en-US', {
    hour: 'numeric', minute: '2-digit', timeZone: 'America/New_York',
  });
  const today = new Date().toLocaleDateString('en-US', {
    weekday: 'long', month: 'short', day: 'numeric',
    timeZone: 'America/New_York',
  });

  // Build header
  const header = `## 🧠 DailyAI Picks — ${today} (${now} ET)\n\n`;

  // Full content = header + report
  const fullContent = header + report;

  // Discord limit is 2000 chars per message — split into chunks
  const chunks = splitIntoChunks(fullContent, 1950);

  return postToDiscordWebhook(DISCORD_WEBHOOK, chunks);
}

/**
 * Split text into chunks at line boundaries, respecting Discord's char limit.
 */
function splitIntoChunks(text: string, maxLen: number): string[] {
  const chunks: string[] = [];
  const lines = text.split('\n');
  let current = '';

  for (const line of lines) {
    if (current.length + line.length + 1 > maxLen) {
      if (current) chunks.push(current.trim());
      current = line + '\n';
    } else {
      current += line + '\n';
    }
  }
  if (current.trim()) chunks.push(current.trim());

  return chunks;
}

// ── Cron Handler ────────────────────────────────────────────────────────────

export async function GET(req: NextRequest) {
  const denied = cronAuthGuard(req);
  if (denied) return denied;

  try {
    const result = await generateFreshReport();

    if (result.skipReason) {
      // Nothing new was generated (no paid call): do not re-post to Discord.
      return NextResponse.json({ success: true, skipped: true, reason: result.skipReason });
    }

    // Post to Discord consensus channel
    const discord = await postToDiscord(result.report);

    return NextResponse.json({
      success: true,
      generatedAt: result.generatedAt,
      reportLength: result.report.length,
      discord,
      stats: result.dataStats,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown error';
    return NextResponse.json({ success: false, error: message }, { status: 500 });
  }
}
