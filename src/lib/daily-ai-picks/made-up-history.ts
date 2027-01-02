/**
 * Takes out claims about past results that the report cannot know.
 *
 * 2027-01-02, as published: "covered in 7 of their last 10 such spots", "14 of his last 18 games when facing NYK",
 * "historically hit at 56%". The model gets picks, lines, schedules and season records, never past results, so each
 * of these was made up. The prompt no longer asks for them; this step makes sure.
 * A pick is never taken out: everything up to a price such as (-110) stays, and so does every numbered pick.
 */
import { LEG } from './parlay-totals';

const NUM = '(?:\\d+|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)';
const GAMES = '(?:games|starts|meetings|matchups|spots|outings|contests)';
/** Counted past results. */
const COUNTED = new RegExp([
  `\\b(?:of|in|over)\\s+(?:(?:his|her|their|its|the)\\s+)?(?:last|past|previous)\\s+${NUM}\\b`,
  `\\b(?:last|past|previous)\\s+${NUM}\\s+${GAMES}\\b`,
  `\\b${NUM}\\s+(?:of|out of)\\s+${NUM}\\s+(?:[a-z]+\\s+)?${GAMES}\\b`,
  `\\b(?:won|lost|covered|cashed|hit)\\s+${NUM}\\s+(?:straight|in a row)\\b`,
  '\\b\\d+-\\d+(?:-\\d+)?\\s+(?:[a-z]+\\s+)?(?:ATS\\b|against the spread)',
  '\\bL\\d{1,2}\\b\\s*:?\\s*\\d+-\\d+',
].join('|'), 'i');
/** Past rates. The report also works out its own break-even and expected value: those are not claims about the past. */
const RATE = new RegExp([
  '\\d%\\+?\\s+(?:(?:cover|hit|win|success|over|under)\\s+rate|clip)\\b',
  '\\b(?:hit|hits|hitting|cover|covers|covered|covering|cash|cashes|cashed)\\s+(?:at\\s+)?(?:an?\\s+)?\\d+(?:\\.\\d+)?%',
  `\\d%\\s+of\\s+(?:(?:his|her|their|its|the|such)\\s+)?(?:[a-z]+\\s+)?${GAMES}\\b`,
].join('|'), 'i');
const ARITHMETIC = /break-?\s?even|\bEV\b|\bexpected\b|\bimplied\b|\bestimated?\b|\bif\b/i;

const DASH = /\s+[—–]\s+/g;
/** Where a reason can start in a numbered pick without a price. */
const ANY_CUT = /\s+[—–|-]\s+|[,:;]\s+|\s+\(/g;
const PRICE = /\([+-]\d{3,}\)(?:\*\*)?/g;
const MARK = /^\s*(?:[-*•]\s+)?(?:\**\d{1,2}[.)]\**\s+)?/;
const isEmpty = (s: string) => !/[a-z0-9]/i.test(s);

export function claimsHistory(text: string): boolean {
  const plain = text.replace(/\*\*/g, '').replace(/\s?\bpercent\b/gi, '%');
  return COUNTED.test(plain) || (RATE.test(plain) && !ARITHMETIC.test(plain));
}

/** The longest part before one of the cuts that makes no claim, or nothing. */
function beforeClaim(text: string, cuts: RegExp): string {
  const at = [...text.matchAll(cuts)].map((m) => m.index).reverse()
    .find((i) => !claimsHistory(text.slice(0, i)) && !isEmpty(text.slice(0, i)));
  return at === undefined ? '' : text.slice(0, at);
}

/** Closes a bold marker that lost its other half. */
const closeBold = (s: string) => ((s.match(/\*\*/g) ?? []).length % 2 ? `${s.trimEnd()}**` : s);

/** The line without its claims, or null when nothing is left of it. */
function cleanLine(line: string): string | null {
  const mark = MARK.exec(line)?.[0] ?? '';
  const prices = [...line.matchAll(PRICE)].map((m) => m.index + m[0].length);
  const end = prices.filter((i) => !claimsHistory(line.slice(0, i))).pop();
  // The claim stands before the price: the pick cannot be told apart from it, so the line stays as it is.
  if (prices.length && end === undefined) return line;
  const pick = line.slice(0, end ?? mark.length);

  let lost = false;
  const kept = line.slice(pick.length).split(/(?<=[.!?])\s+(?=\S)/).flatMap((s, i) => {
    if (!claimsHistory(s)) return [lost && i === 1 && end !== undefined ? `. ${s}` : s];
    const head = beforeClaim(s, DASH);
    if (!head && i === 0) lost = true;
    return head ? [/[.!?]$/.test(s) ? `${head}.` : head] : [];
  });
  if (end !== undefined) {
    const rest = kept.join(' ');
    return rest ? `${closeBold(pick)}${rest}` : closeBold(pick);
  }
  if (!isEmpty(kept.join(' '))) return closeBold(pick + kept.join(' '));
  if (!LEG.test(line)) return null;
  // A numbered pick without a price: only the reason goes; without a clear cut the line stays.
  const head = beforeClaim(line.slice(mark.length), ANY_CUT);
  return head ? closeBold(mark + head) : line;
}

export function dropMadeUpHistory(report: string): { report: string; dropped: number } {
  let dropped = 0;
  const text = report.split(/(?=^#{1,4} )/m).map((section) => {
    let here = 0;
    const lines = section.split('\n').flatMap((l) => {
      if (!claimsHistory(l)) return [l];
      const clean = cleanLine(l);
      if (clean !== l) here++;
      return clean === null ? [] : [clean];
    });
    if (!here) return section;
    dropped += here;
    // A heading with nothing left under it goes too, with its divider; the closing note after the divider stays.
    const end = lines.findIndex((l) => /^\s*---\s*$/.test(l));
    const body = lines.slice(1, end === -1 ? undefined : end);
    if (!/^#{1,4} /.test(lines[0]) || body.some((l) => l.trim())) return lines.join('\n');
    return end === -1 ? '' : lines.slice(end + 1).join('\n').replace(/^\n+/, '');
  }).join('');
  return { report: text, dropped };
}
