/**
 * DailyAI's only paid model client: the Claude API with a dedicated DailyAI key (ANTHROPIC_API_KEY)
 * from a Claude Console organization that is funded ONLY by the monthly API credit included with the
 * owner's Max plan (no purchased credits, no auto-reload). Replaces OpenRouter (2026-11-24).
 *
 * Cost protection, all fail closed:
 * 1. Monthly cap in the app (AI_MONTHLY_BUDGET_USD, 0 < cap <= 100). Before every call the worst-case
 *    cost of that call is reserved against this billing period's ledger (UTC calendar month, or from AI_BUDGET_RESET_DAY); the call is refused if it could
 *    exceed the cap. After the call the reservation is replaced by the real cost from `usage`.
 *    The ledger is a JSON file (AI_SPEND_LEDGER_PATH, outside the app directory) so restarts and
 *    deploys keep the month's spend. It must be created once at setup: a MISSING ledger refuses the
 *    call (a deleted file must never read as "$0 spent"). Unset cap, unset ledger path, missing,
 *    unreadable or corrupt ledger, or unknown model price = no call.
 *    One request per call (no SDK retries), so one reservation always covers what can be billed.
 * 2. The Console organization itself: with no payment method and no auto-reload, Anthropic stops
 *    serving requests when the included credit runs out. That answer is treated as a budget stop.
 * 3. No fallback to any other provider, ever. A refused or failed call simply produces no content.
 */
import Anthropic from '@anthropic-ai/sdk';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export const DEFAULT_MODEL = 'claude-sonnet-4-6';

/**
 * PRICE TABLE: first-party Claude API, USD per MILLION tokens (MTok). Read 2026-12-02 from the official docs:
 *   models + IDs : https://platform.claude.com/docs/en/about-claude/models/overview
 *   prices       : https://platform.claude.com/docs/en/about-claude/pricing  (model pricing + long context sections)
 * Re-verify against those pages before adding a model; an unlisted model is REFUSED (fail closed).
 * Columns: in / out = base input / output; w5m / w1h = 5-minute / 1-hour cache write; read = cache hit.
 * Batch API (50% off) and fast mode are not used by DailyAI and are not priced here: never route those through this client.
 * `tokenizerFactor`: Claude 4.7+ tokenizers emit ~30% more tokens for the same text (pricing page), so the
 * chars-to-tokens worst-case estimate is divided by 3 / 1.3 for those models.
 * `longPrompt`: Haiku 5.5 is tiered; a request whose prompt (input + cache read + cache write tokens) exceeds
 * `longPromptTokens` pays the higher rates. Reservations ALWAYS use the higher tier.
 */
interface Rates { in: number; out: number; w5m: number; w1h: number; read: number }
interface ModelPrice extends Rates { tokenizerFactor: number; longPrompt?: Rates }
const LONG_PROMPT_TOKENS = 100_000;
const SONNET_4_6: ModelPrice = { in: 3, out: 15, w5m: 3.75, w1h: 6, read: 0.3, tokenizerFactor: 1 };
const HAIKU_4_5: ModelPrice = { in: 1, out: 5, w5m: 1.25, w1h: 2, read: 0.1, tokenizerFactor: 1 };
export const PRICE_TABLE_VERIFIED_ON = '2026-12-02';
const PRICES: Record<string, ModelPrice> = {
  'claude-sonnet-4-6': SONNET_4_6,
  'claude-haiku-4-5': HAIKU_4_5,
  'claude-haiku-4-5-20251001': HAIKU_4_5, // dated snapshot id of the same model
  // Haiku 5.5: tiered. <=100K prompt $0.10/$0.50; >100K prompt $0.50/$2.50 (cache read 0.01 / 0.05).
  'claude-haiku-5-5': {
    in: 0.1, out: 0.5, w5m: 0.125, w1h: 0.2, read: 0.01, tokenizerFactor: 1.3,
    longPrompt: { in: 0.5, out: 2.5, w5m: 0.625, w1h: 1, read: 0.05 },
  },
  'claude-sonnet-5-5': { in: 2, out: 10, w5m: 2.5, w1h: 4, read: 0.1, tokenizerFactor: 1.3 },
  'claude-opus-5-5': { in: 4, out: 20, w5m: 5, w1h: 8, read: 0.2, tokenizerFactor: 1.3 },
};

const perTok = (usdPerMTok: number) => usdPerMTok / 1e6;

/** Highest-tier rates for a model (what a reservation must assume). Throws for an unpriced model. */
function reserveRates(model: string): { r: Rates; tokenizerFactor: number } {
  const p = Object.prototype.hasOwnProperty.call(PRICES, model) ? PRICES[model] : undefined;
  if (!p) throw new AiBudgetError(`No price on file for ${model}: refusing paid call`);
  return { r: p.longPrompt ?? p, tokenizerFactor: p.tokenizerFactor };
}

/** One request, no retries; must stay below the scheduler's per-job timeout minus data collection. */
export const MODEL_TIMEOUT_MS = 240_000;

/** Sanity ceiling on the configured cap (a typo such as 2000 must not lift it). */
const MAX_CONFIGURED_BUDGET_USD = 100;

export class AiBudgetError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AiBudgetError';
  }
}

export interface BudgetStatus {
  budgetUsd: number;
  /** This period's recorded spend, including open reservations */
  usedMonthUsd: number;
  pct: number;
  month: string;
}

interface Ledger { month: string; spentUsd: number; calls: number }

const MAX_RESET_DAY = 28;

/**
 * AI_BUDGET_RESET_DAY: day of the month (1-28, UTC) on which the plan's API credit resets. Unset/empty = 1
 * (UTC calendar month). Anything else that is not an integer 1-28 refuses paid calls (fail closed).
 */
export function budgetResetDay(): number {
  const raw = (process.env.AI_BUDGET_RESET_DAY ?? '').trim();
  if (!raw) return 1;
  const n = /^\d{1,2}$/.test(raw) ? Number(raw) : NaN;
  if (!Number.isInteger(n) || n < 1 || n > MAX_RESET_DAY) {
    throw new AiBudgetError('AI_BUDGET_RESET_DAY must be an integer 1-28: paid AI calls are disabled');
  }
  return n;
}

/**
 * Ledger period key (UTC). Reset day 1 = 'YYYY-MM' (the original calendar-month key). Reset day d>1 = the
 * start date 'YYYY-MM-DD' of the period containing `now`: this month's d on/after d, else last month's d.
 */
export function periodKey(now = new Date(), resetDay = 1): string {
  const y = now.getUTCFullYear();
  const m = now.getUTCMonth(); // 0-based
  if (resetDay <= 1) return `${y}-${String(m + 1).padStart(2, '0')}`;
  let py = y;
  let pm = m;
  if (now.getUTCDate() < resetDay) { pm -= 1; if (pm < 0) { pm = 11; py -= 1; } }
  return `${py}-${String(pm + 1).padStart(2, '0')}-${String(resetDay).padStart(2, '0')}`;
}

/** Period start as a sortable date string ('YYYY-MM' keys start on the 1st). */
const periodStart = (key: string) => (key.length === 7 ? `${key}-01` : key);

function monthlyBudgetUsd(): number {
  const raw = (process.env.AI_MONTHLY_BUDGET_USD ?? '').trim();
  const n = Number(raw);
  if (!raw || !Number.isFinite(n) || n <= 0 || n > MAX_CONFIGURED_BUDGET_USD) {
    throw new AiBudgetError('AI_MONTHLY_BUDGET_USD is not configured (0 < budget <= 100): paid AI calls are disabled');
  }
  return n;
}

function ledgerPath(): string {
  const p = (process.env.AI_SPEND_LEDGER_PATH ?? '').trim();
  if (!p) throw new AiBudgetError('AI_SPEND_LEDGER_PATH is not configured: paid AI calls are disabled');
  return p;
}

/** Reads this month's ledger. Missing, unreadable or corrupt refuses the call (fail closed). */
function readLedger(now = new Date()): Ledger {
  const month = periodKey(now, budgetResetDay());
  let raw: string;
  try {
    raw = readFileSync(ledgerPath(), 'utf8');
  } catch (e) {
    if (e instanceof AiBudgetError) throw e;
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new AiBudgetError('AI spend ledger missing (create it once at setup): refusing paid call');
    }
    throw new AiBudgetError('AI spend ledger unreadable: refusing paid call');
  }
  let j: Partial<Ledger>;
  try { j = JSON.parse(raw); } catch { throw new AiBudgetError('AI spend ledger corrupt: refusing paid call'); }
  if (typeof j.month !== 'string' || typeof j.spentUsd !== 'number' || !Number.isFinite(j.spentUsd) || j.spentUsd < 0) {
    throw new AiBudgetError('AI spend ledger corrupt: refusing paid call');
  }
  if (j.month !== month) {
    // Only an OLDER period starts from zero. A stored period that is not older (e.g. the reset day was
    // changed mid-period) keeps its spend: the cap can never be loosened by editing the env.
    const known = /^\d{4}-\d{2}(-\d{2})?$/.test(j.month);
    if (known && periodStart(j.month) < periodStart(month)) return { month, spentUsd: 0, calls: 0 };
    if (!known) throw new AiBudgetError('AI spend ledger corrupt: refusing paid call');
  }
  return { month: j.month, spentUsd: j.spentUsd, calls: typeof j.calls === 'number' ? j.calls : 0 };
}

/** Atomic write (temp file + rename) so a crash never leaves a half-written ledger. */
function writeLedger(l: Ledger): void {
  const p = ledgerPath();
  mkdirSync(dirname(p), { recursive: true });
  const tmp = `${p}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(l), { mode: 0o600 });
  renameSync(tmp, p);
}

export async function getBudgetStatus(now = new Date()): Promise<BudgetStatus> {
  const budgetUsd = monthlyBudgetUsd();
  const l = readLedger(now);
  return { budgetUsd, usedMonthUsd: l.spentUsd, pct: Math.round((l.spentUsd / budgetUsd) * 1000) / 10, month: l.month };
}

/** Upper bound on one call's cost: ~3 chars/token (high for English/JSON; ~2.3 on 4.7+ tokenizers) in, full max_tokens out, highest price tier. */
export function worstCaseCostUsd(model: string, inputChars: number, maxTokens: number): number {
  const { r, tokenizerFactor } = reserveRates(model);
  return Math.ceil((inputChars / 3) * tokenizerFactor) * perTok(r.in) + maxTokens * perTok(r.out);
}

export function actualCostUsd(model: string, usage: { input_tokens?: number | null; output_tokens?: number | null; cache_creation_input_tokens?: number | null; cache_read_input_tokens?: number | null }): number {
  const p = Object.prototype.hasOwnProperty.call(PRICES, model) ? PRICES[model] : undefined;
  if (!p) throw new AiBudgetError(`No price on file for ${model}`);
  const n = (v: number | null | undefined) => (typeof v === 'number' && v > 0 ? v : 0);
  const prompt = n(usage.input_tokens) + n(usage.cache_creation_input_tokens) + n(usage.cache_read_input_tokens);
  const r = p.longPrompt && prompt > LONG_PROMPT_TOKENS ? p.longPrompt : p;
  // Cache writes are billed at the 1-hour rate here (>= the 5-minute rate): never under-count.
  return n(usage.input_tokens) * perTok(r.in) + n(usage.cache_creation_input_tokens) * perTok(r.w1h)
    + n(usage.cache_read_input_tokens) * perTok(r.read) + n(usage.output_tokens) * perTok(r.out);
}

// Paid calls run one at a time in this process, so two can never both pass the same check.
let queue: Promise<unknown> = Promise.resolve();
function serialized<T>(fn: () => Promise<T>): Promise<T> {
  const run = queue.then(fn, fn);
  queue = run.catch(() => undefined);
  return run;
}

/** Anthropic's answer when the organization has no credit left or hit a usage/spend limit. */
function isCreditExhausted(err: unknown): boolean {
  if (!(err instanceof Anthropic.APIError)) return false;
  const type = String((err as { type?: string | null }).type ?? '');
  if (type === 'billing_error' || err.status === 402) return true;
  const msg = String((err as { message?: string }).message ?? '').toLowerCase();
  return (err.status === 400 || err.status === 403 || err.status === 429)
    && /credit|billing|balance|usage limit|spend limit|api usage limits/.test(msg);
}

/**
 * True when Anthropic answered with an HTTP error status: the request was rejected, so nothing was
 * generated or billed. Timeouts and connection errors have no status: billing is unknown, so the
 * worst case stays counted.
 */
function rejectedWithStatus(err: unknown): boolean {
  return err instanceof Anthropic.APIError
    && !(err instanceof Anthropic.APIConnectionError)
    && typeof err.status === 'number';
}

let client: Anthropic | null = null;
/** Test hook: inject a client (fake transport) or reset. */
export function _setClientForTests(c: Anthropic | null): void { client = c; }

export interface CallOptions { maxTokens?: number; model?: string }

/**
 * One single-turn call. Returns the text of the reply. Throws AiBudgetError when the call is refused
 * by the cap or the credit ran out; throws Error for anything else. Never retries on another provider.
 */
export async function callModel(system: string, user: string, opts: CallOptions = {}): Promise<string> {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) throw new AiBudgetError('ANTHROPIC_API_KEY not configured: paid AI calls are disabled');
  const model = opts.model || DEFAULT_MODEL;
  const maxTokens = opts.maxTokens || 8000;

  return serialized(async () => {
    const budget = monthlyBudgetUsd();
    const reserve = worstCaseCostUsd(model, system.length + user.length, maxTokens);
    const before = readLedger();
    if (before.spentUsd + reserve > budget) {
      throw new AiBudgetError(
        `Monthly AI budget reached: $${before.spentUsd.toFixed(2)} of $${budget.toFixed(2)} used; this call could cost up to $${reserve.toFixed(3)}`,
      );
    }
    // Reserve first: if the process dies mid-call, the worst case stays counted.
    writeLedger({ ...before, spentUsd: before.spentUsd + reserve, calls: before.calls + 1 });

    // maxRetries 0: a retry could bill a second request the reservation does not cover. The timers
    // run once a day and the next run is the retry. 240 s for the model; the scheduler allows the
    // daily report 420 s in total (data collection ~60-120 s + this call).
    const c = client ?? (client = new Anthropic({ apiKey, timeout: MODEL_TIMEOUT_MS, maxRetries: 0 }));
    let charged = reserve;
    try {
      // Non-streaming: max_tokens here is at most ~8k, well inside the request timeout.
      const msg = await c.messages.create({
        model,
        max_tokens: maxTokens,
        system,
        messages: [{ role: 'user', content: user }],
      });
      charged = actualCostUsd(model, msg.usage);
      if (msg.stop_reason === 'refusal') throw new Error('Model declined the request');
      return msg.content.map((b) => (b.type === 'text' ? b.text : '')).join('');
    } catch (err) {
      if (rejectedWithStatus(err)) charged = 0;
      if (isCreditExhausted(err)) {
        throw new AiBudgetError('Included API credit exhausted for this billing cycle: paid AI calls stop until it refreshes');
      }
      throw err;
    } finally {
      // Replace the reservation by the real cost (or keep the worst case when it is unknown).
      // A ledger failure here must not hide the call's own result; the reservation then stays counted.
      try {
        const now = readLedger();
        writeLedger({ ...now, spentUsd: Math.max(0, now.spentUsd - reserve + charged) });
      } catch (e) {
        console.error('[ai-model] ledger settle failed; worst case stays counted:', e instanceof Error ? e.message : 'error');
      }
    }
  });
}
