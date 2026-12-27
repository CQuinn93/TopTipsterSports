/**
 * Fetch race_days for a competition via competition_race_days bridge.
 * Races are derived from races + horses tables (single source of truth).
 *
 * A competition can include several meetings on the same date. Selections, locking and
 * points are all per (competition, date), so those meetings are returned as ONE race day.
 */
import type { Race } from '@/types/races';
import { buildRacesForRaceDays } from './buildRacesFromTables';
import { displayRacingCourseName, formatCourseList } from './racingCourses';

/** Earliest first race per date: the time the day's shared deadline is based on. */
export function earliestFirstRaceByDate(
  rows: { race_date: string; first_race_utc?: string | null }[]
): Map<string, string> {
  const out = new Map<string, string>();
  for (const { race_date, first_race_utc } of rows) {
    if (!first_race_utc) continue;
    const current = out.get(race_date);
    if (!current || Date.parse(first_race_utc) < Date.parse(current)) out.set(race_date, first_race_utc);
  }
  return out;
}

/**
 * Merge same-date meetings: races combined in time order, first_race_utc = earliest,
 * course = "Ascot & Cork". Only touches columns that were selected.
 */
export function mergeRaceDaysByDate(rows: Record<string, unknown>[]): Record<string, unknown>[] {
  const firstRaceByDate = earliestFirstRaceByDate(
    rows as { race_date: string; first_race_utc?: string | null }[]
  );
  const byDate = new Map<string, Record<string, unknown>[]>();
  for (const row of rows) {
    const date = row.race_date as string;
    const list = byDate.get(date);
    if (list) list.push(row);
    else byDate.set(date, [row]);
  }
  return [...byDate].map(([date, group]) => {
    if (group.length === 1) return group[0];
    const merged: Record<string, unknown> = { ...group[0] };
    if ('course' in merged) merged.course = formatCourseList(group.map((r) => r.course as string));
    if ('first_race_utc' in merged) {
      merged.first_race_utc = firstRaceByDate.get(date) ?? merged.first_race_utc;
    }
    if ('races' in merged) {
      merged.races = group
        .flatMap((r) => (r.races ?? []) as Race[])
        .sort((a, b) => a.scheduledTimeUtc.localeCompare(b.scheduledTimeUtc));
    }
    return merged;
  });
}

export async function fetchRaceDaysForCompetition<T = { id: string; race_date: string; races: unknown }>(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any,
  competitionId: string,
  selectCols = 'id, race_date, races'
): Promise<T[]> {
  const { data: links } = await supabase
    .from('competition_race_days')
    .select('race_day_id')
    .eq('competition_id', competitionId);
  const ids = (links ?? []).map((l) => l.race_day_id).filter(Boolean);
  if (ids.length === 0) return [];

  const needsRaces = selectCols.includes('races');
  const dbCols = needsRaces ? 'id, race_date, course, first_race_utc' : selectCols;

  const { data } = await supabase
    .from('race_days')
    .select(dbCols)
    .in('id', ids)
    .order('race_date')
    .order('course');

  const rows = (data ?? []) as Record<string, unknown>[];
  if (!needsRaces) return mergeRaceDaysByDate(rows) as T[];

  try {
    const racesMap = await buildRacesForRaceDays(supabase, ids);
    for (const row of rows) {
      const id = row.id as string;
      const course = displayRacingCourseName(row.course as string) || undefined;
      row.races = (racesMap.get(id) ?? []).map((race) => ({ ...race, course }));
    }
  } catch (e) {
    console.error('buildRacesForRaceDays failed:', e);
    for (const row of rows) {
      row.races = [];
    }
  }
  return mergeRaceDaysByDate(rows) as T[];
}
