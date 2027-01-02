/**
 * Takes out claims about past results that the report cannot know.
 *
 * 2027-01-02, as published: "covered in 7 of their last 10 such spots", "14 of his last 18 games when facing NYK",
 * "historically hit at 56%". The model gets picks, lines, schedules and season records, never past results, so each
 * of these was made up. The prompt no longer asks for them; this step makes sure. A pick itself is never taken out:
 * only the sentence, or the reason after the dash, goes.
 */
import { LEG } from './parlay-totals';

const CLAIM = new RegExp([
  String.raw`\b\d+\s*(?:of|out of)\s*(?:(?:his|her|their|its|the)\s+)?(?:last|past|previous)\s+\d+`,
  String.raw`\b(?:last|past|previous)\s+\d+\s+(?:games|starts|meetings|matchups|spots|outings)\b`,
  String.raw`\b\d+(?:\.\d+)?%\+?\s+(?:(?:cover|hit|win|success|over|under)\s+rate|clip)\b`,
  String.raw`\b(?:hit|hits|hitting|cover|covers|covered|covering|cash|cashes|cashed)\s+(?:at\s+)?(?:an?\s+)?\d+(?:\.\d+)?%`,
  String.raw`\b\d+-\d+(?:-\d+)?\s+ATS\b`,
].join('|'), 'i');
const DASH = /\s+[—–]\s+/g;
const MARK = /^\s*(?:[-*•]\s+)?/;
/** Nothing but a bullet, a bold marker or an emoji is left. */
const isEmpty = (s: string) => !/[a-z0-9]/i.test(s.replace(MARK, ''));

export const claimsHistory = (text: string): boolean => CLAIM.test(text.replace(/\*\*/g, ''));

/** The part of a sentence before the dash that leads to the claim, or nothing. */
function beforeClaim(sentence: string): string {
  const cuts = [...sentence.matchAll(DASH)].map((m) => m.index).reverse();
  for (const at of cuts) {
    const head = sentence.slice(0, at);
    if (!claimsHistory(head) && !isEmpty(head)) return head;
  }
  return '';
}

/** The line without its claims, or null when nothing is left of it. */
function cleanLine(line: string): string | null {
  const kept = line.split(/(?<=[.!?])\s+(?=\S)/).map((s) => (claimsHistory(s) ? beforeClaim(s) : s)).filter((s) => s !== '');
  const text = kept.join(' ');
  if (!isEmpty(text)) return text;
  // A parlay leg is a pick: it stays as it was, so the parlay keeps its legs and its price.
  return LEG.test(line) ? line : null;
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
