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
/** "Combined decimal: 3.73", "Approx. total odds: +600", "≈ ~310x". Only at the start of a line: a note may say "combined" too. */
const TOTAL_START = /^\W*(?:(?:approx\w*|est\w*|parlay|total|american|decimal)\.?\s+)*(?:combined\b|total\b|parlay odds|american odds)|^\W*≈/i;
const TOTAL_NUMBER = /(?:odds|decimal)\D*\d|\d\s*[x×]|[+-]\s?\d[\d,]{2,}/i;
const isTotalText = (l: string) => TOTAL_START.test(l) && TOTAL_NUMBER.test(l);
/** A leg's price on its own line below the leg: "- Odds: -150". */
const ODDS_NOTE = /^\s*(?:[-*•]\s+)?\**odds\**:/i;
const PAYOUT = /(\$\s?(\d+(?:\.\d+)?)[^$\n]*?(?:pays|pay|returns?|wins?|profits?|→|=)[^$\n]*?~?)\$\s?[\d,]+(?:\.\d+)?/i;

/** The one price a leg shows, as decimal odds. Two different prices, or none, is NaN. */
export function legPrice(text: string): number {
  const american = [...new Set([...text.replace(/[−–]/g, '-').matchAll(/(?<![\d.])[+-]\d{3,4}(?![\d.])(?!\s*(?:yards?|yds?|points?|pts|passing|rushing|receiving)\b)/g)].map((m) => m[0]))];
  if (american.length > 1) return NaN;
  if (american.length === 1) return americanToDecimal(american[0]);
  if (/\(\s*(?:EVEN|EV)\s*\)|\bodds\**:?\**\s*(?:EVEN|EV)\b/i.test(text)) return 2;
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

  const isTotal = (l: string) => !LEG.test(l) && isTotalText(l);
  const isPayout = (l: string) => !LEG.test(l) && PAYOUT.test(l);
  if (!lines.slice(1).some((l) => isTotal(l) || isPayout(l))) return none;

  const legCount = Number(/\b(\d{1,2})(?:[\s-]*leg|-team)\b/i.exec(lines[0])?.[1] ?? 0);
  let legs = lines.map((l, i) => {
    if (!LEG.test(l)) return '';
    const next = lines.slice(i + 1).findIndex((x) => LEG.test(x) || isTotal(x));
    const note = lines.slice(i + 1, next < 0 ? undefined : i + 1 + next).find((x) => ODDS_NOTE.test(x));
    return note && Number.isNaN(legPrice(l)) ? `${l} ${note}` : l;
  }).filter(Boolean);
  // Numbered notes after the legs are not legs.
  if (legCount && legs.length > legCount) legs = legs.slice(0, legCount);
  if (legs.length === 0) {
    const joined = lines.slice(1).find((l) => /^\W*[^|]+\s\+\s+[^\d\s]/.test(l) && !isTotal(l));
    legs = joined ? joined.split(/\s\+\s+(?=[^\d\s])/) : [];
  }
  // Legs as plain bullets: only when the heading says how many there are, so a missed one is noticed.
  if (legs.length === 0 && legCount) legs = lines.slice(1).filter((l) => /^\s*[-*•]\s/.test(l) && !isTotal(l) && !isPayout(l) && !ODDS_NOTE.test(l) && Number.isFinite(legPrice(l)));

  const total = legs.length < 2 ? NaN : combineDecimal(legs.map(legPrice));
  // Two parlays under one heading, a missing leg, or a price that is missing or unclear: no total is better than a wrong one.
  const numbered = lines.filter((l) => /^\s*(?:[-*]\s+)?\**1[.)]\**\s/.test(l)).length;
  if (!Number.isFinite(total) || total <= 1 || numbered > 1 || (legCount > 0 && legs.length !== legCount)) {
    const isSum = (l: string) => !LEG.test(l) && /\d\s*[×x]\s*~?\d/.test(l);
    return { text: lines.filter((l, i) => i === 0 || !(isTotal(l) || isPayout(l) || isSum(l))).join('\n'), result: 'removed' };
  }
  let shown = false;
  const out: string[] = [lines[0]];
  for (const l of lines.slice(1)) {
    if (isPayout(l)) out.push(payoutLine(l, total));
    else if (!isTotal(l)) out.push(l);
    else if (!shown) { shown = true; out.push(`- **Combined odds: ${group(total, total < 100 ? 2 : 0)}x (${signed(decimalToAmerican(total))})**${advice(l)}`); }
  }
  return { text: out.join('\n'), result: 'settled' };
}

/** "pays $37.27" is the stake plus the winnings; "wins $27.27" and "$27.27 profit" are the winnings alone. */
function payoutLine(l: string, total: number): string {
  const stake = Number(PAYOUT.exec(l)![2]);
  // More than stake and payout ("pays $37 for a $27 profit"): write the line anew.
  if ((l.match(/\$\s?\d/g) ?? []).length > 2) return `*$${stake} bet pays ${money(stake * total)}*`;
  const profit = /profit/i.test(l) || (/\bwins?\b/i.test(l) && !/\b(?:pays?|returns?|total|payout)\b/i.test(l));
  return l.replace(PAYOUT, (_, lead: string) => `${lead.replace(/~$/, '')}${money(stake * (profit ? total - 1 : total))}`);
}

/** What follows the total on its line ("... Bet small."), unless it has numbers of its own. */
function advice(l: string): string {
  const rest = /\d[^.]*?(?:\.\s+|\s[—–]\s+)([A-Za-z][^\d]*)$/.exec(l)?.[1]?.replace(/[*_\s]+$/, '');
  return rest ? ` ${rest}` : '';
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
