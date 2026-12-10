/** Replaces src/lib/ai-picks/engine.ts: records the call instead of paying for a model call / posting to Discord. */
import { harness } from '../state.mjs';

export async function generateAIPicks(force) {
  harness().moduleCalls.push({ name: 'generateAIPicks', args: [force] });
  return { success: true, skipped: false, picks: [], fake: true };
}

export async function getTodayAIPicks(opts = {}) {
  harness().moduleCalls.push({ name: 'getTodayAIPicks', args: [] });
  // Tests set harness().aiPicksReadError to simulate an unreadable ai_picks table (real code throws only on request).
  if (harness().aiPicksReadError && opts.throwOnError) throw new Error('ai_picks read failed: simulated');
  return [];
}
