/**
 * Leaves out stored games that were replaced by another one.
 *
 * 2027-01-01: the report offered "Boise State @ Wake Forest". hb_games still held that possible bowl pairing (odds
 * last updated Dec 19) next to the real Texas at Wake Forest (updated that morning). Both said "scheduled". The same
 * day had "Indiana at Georgia" next to BYU and "Tennessee at Notre Dame" next to Iowa.
 *
 * A team plays once a day. When two rows give it different opponents on one Eastern day and one row's odds are a day
 * or more older, the older one is the pairing that never happened. Baseball is left alone: double headers.
 */
import { teamWords } from './game-schedule';
import { toEasternDate } from '@/lib/utils/date';

export interface StoredGame { sport: string; home_team: string | null; away_team: string | null; commence_time: string; updated_at?: string | null }

const DAY_MS = 24 * 3600_000;
const SAME_WORD: Record<string, string> = { st: 'state', la: 'los angeles', ny: 'new york' };
const wordsOf = (name: string) => teamWords(name.replace(/[()]/g, ' ')).flatMap((w) => (SAME_WORD[w] ?? w).split(' '));

/**
 * Two spellings of one team: "Kansas St Jayhawks" and "Kansas State Jayhawks", "UConn Huskies" and "Connecticut Huskies".
 * The last word (the mascot) is enough: a row is only left out when its opponent is clearly another team.
 */
function sameTeam(a: string[], b: string[]): boolean {
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  return a[a.length - 1] === b[b.length - 1] || short.every((w, i) => long[i] === w);
}

export function withoutReplacedGames<T extends StoredGame>(rows: T[]): T[] {
  const info = rows.map((row) => ({
    row, day: `${row.sport}|${toEasternDate(row.commence_time)}`, updated: Date.parse(row.updated_at ?? ''),
    teams: [row.home_team, row.away_team].map((t) => wordsOf(t ?? '')),
  }));
  const replaced = new Set<T>();
  for (const old of info) {
    if (old.row.sport === 'baseball_mlb' || !Number.isFinite(old.updated) || old.teams.some((t) => t.length === 0)) continue;
    const by = info.find((now) => now !== old && now.day === old.day && now.updated - old.updated >= DAY_MS
      && now.teams.every((t) => t.length > 0)
      && old.teams.some((team, i) => now.teams.some((t, k) => t.join(' ') === team.join(' ') && !sameTeam(old.teams[1 - i], now.teams[1 - k]))));
    if (by) {
      replaced.add(old.row);
      console.warn(`[replaced-games] left out: ${old.row.away_team} @ ${old.row.home_team}, replaced by ${by.row.away_team} @ ${by.row.home_team}`);
    }
  }
  return replaced.size ? rows.filter((r) => !replaced.has(r)) : rows;
}
