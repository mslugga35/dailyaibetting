/**
 * Totals and payouts of the report's parlays, always calculated here and never taken from the model.
 *
 * 2026-12-30, as published: "$10 bet pays ~$47.30" on a +273 parlay (it pays $37.26), ten legs worth 492x shown
 * as "~310x", and a five-leg parlay with a leg that had no price at all. parlay-math.ts corrects sums it can read;
 * this step runs after it and does not depend on how the model phrased the sum: it reads the legs' prices.
 *
 * A leg without one clear price means the total cannot be known: the total and payout lines are then left out.
 */
import { americanToDecimal, combineDecimal, decimalToAmerican } from './parlay-math';

export interface ParlayTotals { report: string; settled: number; removed: number }

const SECTION = /(?=^#{1,4} |^\*\*[^*\n]*parlay[^*\n]*\*\*)/im;
const LEG = /^\s*(?:[-*]\s+)?\**\d{1,2}[.)]\**\s/;
const TOTAL_LINE = /combined|total odds|american odds|^\W*≈/i;
const PAYOUT = /(\$\s?(\d+(?:\.\d+)?)[^$\n]*?(?:pays|pay|returns?|wins?|→|=)[^$\n]*?~?)\$\s?[\d,]+(?:\.\d+)?/i;

/** The one price a leg shows, as decimal odds. Two different prices, or none, is NaN. */
export function legPrice(text: string): number {
  const american = [...new Set([...text.replace(/[−–]/g, '-').matchAll(/(?<![\d.])[+-]\d{3,4}(?![\d.])/g)].map((m) => m[0]))];
  if (american.length > 1) return NaN;
  if (american.length === 1) return americanToDecimal(american[0]);
  const listed = /(?:→|decimal:?)\s*\**(\d+\.\d+)\**x?\s*$/i.exec(text.trim())?.[1];
  const value = listed ? Number(listed) : NaN;
  return value > 1 ? value : NaN;
}

const group = (n: number, digits: number) => n.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits });
const money = (n: number) => `$${group(n, n < 1000 ? 2 : 0)}`;
const signed = (n: number) => `${n > 0 ? '+' : '-'}${group(Math.abs(n), 0)}`;

function settle(section: string): { text: string; result: 'settled' | 'removed' | 'none' } {
  const none = { text: section, result: 'none' as const };
  const lines = section.split('\n');
  if (!/^(?:#{1,4} |\*\*).*parlay/i.test(lines[0])) return none;
  // PrizePicks entries pay a fixed multiple, not the product of the legs.
  if (/prize ?picks|power play|flex play/i.test(section)) return none;

  let legs = lines.slice(1).filter((l) => LEG.test(l));
  if (legs.length === 0) {
    const joined = lines.slice(1).find((l) => /^\W*[^|]+\s\+\s+[^\d\s]/.test(l) && !TOTAL_LINE.test(l));
    legs = joined ? joined.split(/\s\+\s+(?=[^\d\s])/) : [];
  }
  if (legs.length < 2) return none;
  const isTotal = (l: string) => !legs.includes(l) && !LEG.test(l) && TOTAL_LINE.test(l) && /\d/.test(l);
  const isPayout = (l: string) => !legs.includes(l) && !LEG.test(l) && PAYOUT.test(l);
  if (!lines.slice(1).some((l) => isTotal(l) || isPayout(l))) return none;

  const total = combineDecimal(legs.map(legPrice));
  // Two parlays under one heading, or a price that is missing or unclear: no total is better than a wrong one.
  const numbered = lines.filter((l) => /^\s*(?:[-*]\s+)?\**1[.)]\**\s/.test(l)).length;
  if (!Number.isFinite(total) || total <= 1 || numbered > 1) {
    const isSum = (l: string) => !LEG.test(l) && /\d\s*[×x]\s*~?\d/.test(l);
    return { text: lines.filter((l, i) => i === 0 || !(isTotal(l) || isPayout(l) || isSum(l))).join('\n'), result: 'removed' };
  }
  let shown = false;
  const out: string[] = [lines[0]];
  for (const l of lines.slice(1)) {
    if (isPayout(l)) out.push(l.replace(PAYOUT, (_, lead: string, stake: string) => `${lead.replace(/~$/, '')}${money(Number(stake) * total)}`));
    else if (!isTotal(l)) out.push(l);
    else if (!shown) { shown = true; out.push(`- **Combined odds: ${group(total, total < 100 ? 2 : 0)}x (${signed(decimalToAmerican(total))})**`); }
  }
  return { text: out.join('\n'), result: 'settled' };
}

export function settleParlays(report: string): ParlayTotals {
  let settled = 0, removed = 0;
  const text = report.split(SECTION).map((section) => {
    const r = settle(section);
    if (r.result === 'settled') settled++; else if (r.result === 'removed') removed++;
    return r.text;
  }).join('');
  return { report: text, settled, removed };
}
