/**
 * Totals and payouts of the report's parlays, always calculated here and never taken from the model.
 *
 * 2026-12-30, as published: "$10 bet pays ~$47.30" on a +273 parlay (it pays $37.26), ten legs worth 492x shown
 * as "~310x", and a five-leg parlay with a leg that had no price at all. parlay-math.ts corrects sums it can read;
 * this step runs after it and does not depend on how the model phrased the sum: it reads the legs' prices.
 *
 * A leg without one clear price means the total cannot be known: the total and payout lines are then left out.
 *
 * 2026-12-31: "Decimal odds: (120/100+1) × ... = 3.83" and "American: +283" (right: 3.19, +219) were published, because
 * only lines starting with a word like "Combined" were read as a total. So the last check goes the other way round:
 * a price or multiplier near the legs that is neither a leg's own price nor the calculated total does not stay.
 */
import { americanToDecimal, combineDecimal, decimalToAmerican } from './parlay-math';

/** unread: a parlay with priced legs where no total was found. Logged, so a new wording is noticed. */
export interface ParlayTotals { report: string; settled: number; removed: number; unread: number }

export const SECTION = /(?=^#{1,4} |^\*\*[^*\n]*parlay[^*\n]*\*\*)/im;
export const LEG = /^\s*(?:[-*]\s+)?\**\d{1,2}[.)]\**\s/;
/** "Combined decimal: 3.73", "Approx. total odds: +600", "≈ ~310x". Only at the start of a line: a note may say "combined" too. */
const TOTAL_START = /^\W*(?:(?:approx\w*|est\w*|parlay|total|american|decimal)\.?\s+)*(?:combined\b|total\b|parlay odds|american odds)|^\W*≈/i;
const TOTAL_NUMBER = /(?:odds|decimal)\D*\d|\d\s*[x×]|[+-]\s?\d[\d,]{2,}/i;
/** "Decimal odds: 3.83", "American: +283", "Parlay price: +283", "Payout odds +283". Not "Total Over 3 (-110)", a leg. */
const NAMED_TOTAL = /^\W*(?:(?:approx\w*|est\w*|final|fair|true|implied|calculated|payout|parlay|decimal|american)\.?\s+)*(?:(?:decimal|american|parlay|payout)(?:\s+(?:odds|price|line|total))?|price)\b\s*(?:\([^)\n]*\))?[\s*_]*[:=≈~+-]/i;
/** "1.833 × 1.741 = 3.19": the sum itself. */
const SUM = /\d\)?[\s*_]*[×x][\s*_~(]*\d[^\n]*[=≈→]/;
const isTotalText = (l: string) => !/^\W*total\s+(?:over|under)\b/i.test(l) && ((TOTAL_START.test(l) || NAMED_TOTAL.test(l)) && TOTAL_NUMBER.test(l) || SUM.test(l));
/** Words that make a figure a claim about the whole parlay, also in a longer sentence. */
const CLAIM = /\b(?:odds|american|decimal|parlay|payouts?|pays?|returns?|wins?|profits?|total)\b/i;
const PRICES = /(?<![\d.])[+-]\d[\d,]{2,}(?![\d.])(?!\s*(?:yards?|yds?|points?|pts|passing|rushing|receiving)\b)/g;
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

/** A price, multiplier or payout that belongs to no leg and is not the total either. NaN total: nothing can be checked, so any counts. */
function hasStrayFigure(l: string, legs: string[], total: number): boolean {
  const text = l.replace(/[−–]/g, '-').replace(/\bplus\s+(?=\d{3})/gi, '+');
  const known = new Set(legs.flatMap((x) => x.replace(/[−–]/g, '-').match(PRICES) ?? []));
  const near = (value: number, right: number) => Math.abs(value - right) <= Math.max(0.01, Math.abs(right) * 0.01);
  const num = (s: string) => Number(s.replace(/,/g, ''));
  const stray = (text.match(PRICES) ?? []).some((p) => !known.has(p) && !near(num(p), decimalToAmerican(total)))
    || [...text.matchAll(/(?<![\d.,$])(\d[\d,]*\.\d+)\s*(?:x(?![a-z\d])|times\b)/gi)].some((m) => !near(num(m[1]), total))
    || /\b(?:payouts?|pays?|returns?|profits?|to win)\b[^\n]*\$\s?\d/i.test(text);
  // A longer sentence without such a word is a remark ("combined for 150 points at +200 last week").
  return stray && (CLAIM.test(text) || (text.match(/[A-Za-z]{2,}/g) ?? []).length <= 5);
}

const group = (n: number, digits: number) => n.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits });
const money = (n: number) => `$${group(n, n < 1000 ? 2 : 0)}`;
const signed = (n: number) => `${n > 0 ? '+' : '-'}${group(Math.abs(n), 0)}`;

function settle(section: string): { text: string; result: 'settled' | 'removed' | 'unread' | 'none' } {
  const none = { text: section, result: 'none' as const };
  const lines = section.split('\n');
  if (!/^(?:#{1,4} |\*\*).*parlay/i.test(lines[0])) return none;
  const isTotal = (l: string) => !LEG.test(l) && isTotalText(l);
  const isPayout = (l: string) => !LEG.test(l) && PAYOUT.test(l);
  // PrizePicks entries pay a fixed multiple, not the product of the legs: a combined price there is made up, so it goes.
  // A line about that multiple stays ("3-pick Power Play pays ~5x stake"), as long as it shows no price of its own.
  if (/prize ?picks|power play|flex play/i.test(section)) {
    const legLines = lines.filter((l) => LEG.test(l));
    const madeUp = (l: string) => !LEG.test(l) && (hasStrayFigure(l, legLines, NaN) || isTotalText(l) || PAYOUT.test(l))
      && !(/power play|flex play/i.test(l) && !(l.replace(/[−–]/g, '-').match(PRICES)));
    const kept = lines.filter((l, i) => i === 0 || !madeUp(l));
    return kept.length === lines.length ? none : { text: kept.join('\n'), result: 'removed' };
  }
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
  const isLeg = (l: string) => LEG.test(l) || legs.some((leg) => l.includes(leg.trim()) || (ODDS_NOTE.test(l) && leg.endsWith(l)));
  // Without readable legs a leg can't be told from a claim: then only the lines above count.
  const isStray = (l: string) => legs.length > 1 && !isLeg(l) && !isTotal(l) && !isPayout(l) && hasStrayFigure(l, legs, total);
  // Between the first and the last leg a price is a note about a leg ("Odds moved from -110 to -120", "Price: -120").
  const legLines = lines.flatMap((l, i) => (l.trim() && legs.some((leg) => leg.startsWith(l) || l.includes(leg.trim())) ? [i] : []));
  const isLegNote = (l: string, i: number) => i > legLines[0] && i < legLines[legLines.length - 1] && (isStray(l) || (isTotal(l) && !TOTAL_START.test(l)));
  if (!lines.slice(1).some((l) => isTotal(l) || isPayout(l) || isStray(l))) return legs.length > 1 ? { text: section, result: 'unread' } : none;
  // Two parlays under one heading, a missing leg, or a price that is missing or unclear: no total is better than a wrong one.
  const numbered = lines.filter((l) => /^\s*(?:[-*]\s+)?\**1[.)]\**\s/.test(l)).length;
  if (!Number.isFinite(total) || total <= 1 || numbered > 1 || (legCount > 0 && legs.length !== legCount)) {
    const isSum = (l: string) => !LEG.test(l) && /\d\s*[×x]\s*~?\d/.test(l);
    return { text: lines.filter((l, i) => i === 0 || !(isTotal(l) || isPayout(l) || isSum(l) || isStray(l))).join('\n'), result: 'removed' };
  }
  let shown = false;
  const out: string[] = [lines[0]];
  for (const [i, l] of lines.entries()) {
    if (i === 0) continue;
    if (isLegNote(l, i)) out.push(l);
    else if (isPayout(l)) out.push(payoutLine(l, total));
    else if (!isTotal(l) && !isStray(l)) out.push(l);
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
  let settled = 0, removed = 0, unread = 0;
  const text = report.split(SECTION).map((section) => {
    const r = settle(section);
    if (r.result === 'settled') settled++; else if (r.result === 'removed') removed++; else if (r.result === 'unread') unread++;
    return r.text;
  }).join('');
  return { report: text, settled, removed, unread };
}
