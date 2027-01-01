/**
 * Takes out a parlay that backs both sides of one game.
 *
 * 2027-01-01, as published: Winthrop -5.5, Detroit -6.5, Orlando +5.5, "returns $69.58". Detroit and Orlando played
 * each other, so the parlay could not win. The prompt asks for one pick per game; this step makes sure.
 * It runs before the totals are calculated. Only what can be read is judged: a leg without a known team stays.
 */
import { findTeams, type MarketGame } from '@/lib/consensus/market-check';
import { LEG, SECTION } from './parlay-totals';

/** What a leg backs in a game: 'home' or 'away' (spread, moneyline), 'over' or 'under' (game total). */
type Side = 'home' | 'away' | 'over' | 'under';
const OTHER: Record<Side, Side> = { home: 'away', away: 'home', over: 'under', under: 'over' };
const BULLET = /^\s*[-*•]\s+/;
const TAKEN_OUT = '- No parlay here today: two of its legs were opposite sides of the same game.';

/** Every game and side the leg can mean, as "home name|away name|side". */
function sidesOf(leg: string, games: MarketGame[]): Set<string> {
  const text = leg.replace(LEG, '').replace(BULLET, '').replace(/[*_]/g, '').replace(/[−–]/g, '-').trim();
  const sports = [...new Set(games.map((g) => g.sport))];
  const key = (g: MarketGame, side: Side) => `${g.home}|${g.away}|${side}`;
  const total = /^([^|(]+?)\s+(over|under|o|u)\s*\d/i.exec(text);
  if (total) {
    // Only a game total names both teams; "Wembanyama over 10.5 reb" and a team total are other bets.
    const names = total[1].split(/\s*(?:\/|@|\bvs?\.?\s)\s*/i).filter(Boolean);
    if (names.length !== 2) return new Set();
    const side: Side = /^o/i.test(total[2]) ? 'over' : 'under';
    return new Set(sports.flatMap((s) => {
      const [a, b] = names.map((n) => new Set(findTeams(games, s, n).flat().map((r) => r.game)));
      return [...a].filter((g) => b.has(g)).map((g) => key(g, side));
    }));
  }
  const team = /^([^|(]+?)\s+(?:[+-]\d|pk\b|ml\b|moneyline\b|money line\b|to win\b)/i.exec(text)?.[1];
  if (!team) return new Set();
  return new Set(sports.flatMap((s) => findTeams(games, s, team).flat().map((r) => key(r.game, r.home ? 'home' : 'away'))));
}

export function backsBothSides(legs: string[], games: MarketGame[]): boolean {
  const sides = legs.map((l) => sidesOf(l, games));
  return sides.some((mine, i) => sides.slice(i + 1).some((others) => [...mine].some((k) => {
    const cut = k.lastIndexOf('|');
    return others.has(`${k.slice(0, cut)}|${OTHER[k.slice(cut + 1) as Side]}`);
  })));
}

export function dropBothSidesParlays(report: string, games: MarketGame[]): { report: string; dropped: number } {
  let dropped = 0;
  const text = report.split(SECTION).map((section) => {
    const lines = section.split('\n');
    if (!/^(?:#{1,4} |\*\*).*parlay/i.test(lines[0])) return section;
    // Two parlays under one heading are two bets: a new "1." starts the next one.
    const parlays: string[][] = [];
    const numbered = lines.filter((x) => LEG.test(x));
    for (const l of numbered.length ? numbered : lines.filter((x) => BULLET.test(x))) {
      if (parlays.length === 0 || /^\s*(?:[-*]\s+)?\**1[.)]/.test(l)) parlays.push([]);
      parlays[parlays.length - 1].push(l);
    }
    if (!parlays.some((legs) => backsBothSides(legs, games))) return section;
    dropped++;
    // The divider that closes the section stays, so the next heading looks as before.
    const end = /\n\s*---\s*$/.test(section) ? '\n---\n\n' : '';
    return `${lines[0]}\n\n${TAKEN_OUT}\n${end}${end ? '' : '\n'}`;
  }).join('');
  return { report: text, dropped };
}
