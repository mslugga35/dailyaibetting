/** Outcome of one Discord delivery, reported by the cron routes so the runner can alert on it. */
export type DiscordDelivery = 'posted' | 'failed' | 'not_configured';

/**
 * Post messages to a Discord webhook, in order. Never throws. 'posted' means Discord
 * accepted every message; the first refusal stops the rest. The webhook URL is never logged.
 */
export async function postToDiscordWebhook(
  webhook: string | undefined,
  messages: string[],
  pauseMs = 1000,
): Promise<DiscordDelivery> {
  if (!webhook) return 'not_configured';
  for (const [i, content] of messages.entries()) {
    if (i > 0) await new Promise(r => setTimeout(r, pauseMs)); // Discord rate limit
    try {
      const res = await fetch(webhook, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content }),
      });
      if (!res.ok) {
        console.error(`[Discord] Failed (${res.status})`);
        return 'failed';
      }
    } catch (e) {
      console.error(`[Discord] Error: ${e instanceof Error ? e.name : 'unknown'}`);
      return 'failed';
    }
  }
  return 'posted';
}
