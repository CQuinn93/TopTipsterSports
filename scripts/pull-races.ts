/**
 * Pull race data from RapidAPI Horse Racing into Supabase.
 * Uses RAPIDAPI_KEY_PULL_RACES (separate key from update-race-results).
 *
 * Schedule: run at 5pm and 6pm UK (17:00, 18:00 UTC = 5/6 GMT; 6/7 BST). Racecards are well released by then; the 6pm run is backup.
 *
 * Rule: Competitions for the following day can only be created before 8pm UK; any later and they will not
 * get race data until the next day (enforced in admin UI).
 *
 * Flow:
 * 1) DB: Find competitions where tomorrow is in [festival_start_date, festival_end_date]; get their course(s).
 * 2) DB: Link competitions to race_days already loaded for target date, then – if every course already has a meeting for that day, exit (no API calls).
 * 3) API: One call GET /racecards?date=tomorrow; filter by courses that still need data.
 * 4) API: One call per race GET /race/{id} for runner details (with delay).
 * 5) DB: Upsert race_days, insert races, insert horses, upsert competition_race_days, set app_config.
 *
 * Rate limit: 10 requests/min, 50/day (free tier). Delay 6s = 10/min (fastest safe); override RACE_FETCH_DELAY_MS.
 */

import 'dotenv/config';
import type { SupabaseClient } from '@supabase/supabase-js';
import { displayRacingCourseName, racingCoursesMatch } from '../lib/racingCourses';

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_KEY = process.env.SUPABASE_SERVICE_KEY;
const RAPIDAPI_KEY = process.env.RAPIDAPI_KEY_PULL_RACES;
const RESEND_API_KEY = process.env.RESEND_API_KEY;
const PULL_RACES_NOTIFICATION_EMAIL = process.env.PULL_RACES_NOTIFICATION_EMAIL;

/** Delay in ms between each GET /race/{id} call. 10/min limit → 6s min spacing; 6s = fastest within limit. */
const DEFAULT_RACE_FETCH_DELAY_MS = 6_000;
const RACE_FETCH_DELAY_MS = Number(process.env.RACE_FETCH_DELAY_MS) || DEFAULT_RACE_FETCH_DELAY_MS;

/** Hard cap so we never exceed 50 API calls per run (1 racecards + up to 49 race details). */
const MAX_API_CALLS = 50;
const MAX_RACE_DETAIL_CALLS = MAX_API_CALLS - 1;

const API_BASE = 'https://horse-racing.p.rapidapi.com';
const API_HEADERS: Record<string, string> = {
  'x-rapidapi-key': RAPIDAPI_KEY ?? '',
  'x-rapidapi-host': 'horse-racing.p.rapidapi.com',
};

type RacecardItem = {
  id_race: string;
  title: string;
  course: string;
  date: string;
  distance?: string;
  going?: string;
  finished?: string;
};

type HorseItem = {
  id_horse?: string;
  horse: string;
  number?: number | string;
  odds?: Array<{ odd: string }>;
  sp?: string;
  jockey?: string;
  trainer?: string;
  age?: string;
  weight?: string;
  last_ran_days_ago?: string;
  non_runner?: string;
  form?: string;
  owner?: string;
};

type RaceDetailResponse = {
  horses?: HorseItem[];
  title?: string;
  date?: string;
};

function toStr(v: unknown): string | null {
  if (v == null) return null;
  return String(v);
}

async function fetchRacecards(date: string): Promise<RacecardItem[]> {
  const url = `${API_BASE}/racecards?date=${date}`;
  const res = await fetch(url, { headers: API_HEADERS });
  if (!res.ok) throw new Error(`racecards ${date}: ${res.status}`);
  const data = await res.json();
  return Array.isArray(data) ? data : [];
}

async function fetchRaceDetail(idRace: string): Promise<RaceDetailResponse> {
  const url = `${API_BASE}/race/${idRace}`;
  const res = await fetch(url, { headers: API_HEADERS });
  if (!res.ok) throw new Error(`race/${idRace}: ${res.status}`);
  return res.json();
}

function courseMatches(apiCourse: string, filter: string): boolean {
  return racingCoursesMatch(apiCourse ?? '', filter);
}

function delay(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function getTargetDate(): string {
  const d = new Date();
  d.setDate(d.getDate() + 1);
  return d.toISOString().slice(0, 10);
}

type PullRacesReport = {
  targetDate: string;
  status: 'no_comps' | 'no_courses' | 'skipped_already_have_data' | 'api_error' | 'db_error' | 'success';
  message: string;
  apiCallsMade?: number;
  coursesAdded?: string[];
  racesAdded?: { course: string; name: string; time: string }[];
  error?: string;
};

function reportToText(report: PullRacesReport): string {
  const lines: string[] = [
    `Pull Races Report – ${report.targetDate}`,
    '',
    `Status: ${report.status}`,
    report.message,
    '',
  ];
  if (report.apiCallsMade !== undefined) {
    lines.push(`API calls made: ${report.apiCallsMade} (limit ${MAX_API_CALLS} per run)`);
    lines.push('');
  }
  if (report.coursesAdded?.length) {
    lines.push('Courses added: ' + report.coursesAdded.join(', '));
    lines.push('');
  }
  if (report.racesAdded?.length) {
    lines.push('Races added:');
    let lastCourse = '';
    for (const r of report.racesAdded) {
      if (r.course !== lastCourse) {
        lines.push(`  ${r.course}:`);
        lastCourse = r.course;
      }
      lines.push(`    - ${r.time} ${r.name}`);
    }
    lines.push('');
  }
  if (report.error) {
    lines.push('Error: ' + report.error);
  }
  return lines.join('\n');
}

async function sendReportEmail(report: PullRacesReport): Promise<void> {
  if (!RESEND_API_KEY || !PULL_RACES_NOTIFICATION_EMAIL) return;
  const subject = `[Pull Races] ${report.targetDate} – ${report.status}`;
  const text = reportToText(report);
  try {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${RESEND_API_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        from: 'Pull Races <onboarding@resend.dev>',
        to: [PULL_RACES_NOTIFICATION_EMAIL],
        subject,
        text,
      }),
    });
    if (!res.ok) {
      const err = await res.text();
      console.warn('[pull-races] Email send failed:', res.status, err);
    } else {
      console.log('[pull-races] Report sent to', PULL_RACES_NOTIFICATION_EMAIL);
    }
  } catch (e) {
    console.warn('[pull-races] Email send error:', e);
  }
}

/** Link each competition to every race day (for the target date) at one of its courses. */
async function linkCompetitionsToRaceDays(
  supabase: SupabaseClient,
  competitions: { competition_id: string; course: string }[],
  raceDays: { id: string; course: string }[]
): Promise<void> {
  const links = new Map<string, { competition_id: string; race_day_id: string }>();
  for (const c of competitions) {
    for (const day of raceDays) {
      if (!courseMatches(day.course, c.course)) continue;
      links.set(`${c.competition_id}:${day.id}`, { competition_id: c.competition_id, race_day_id: day.id });
    }
  }
  if (links.size === 0) return;
  const { error } = await supabase
    .from('competition_race_days')
    .upsert([...links.values()], { onConflict: 'competition_id,race_day_id' });
  if (error) console.error('competition_race_days upsert', error);
}

async function main() {
  // Debug: log env presence (never log secret values)
  console.log('[pull-races] Env check:', {
    SUPABASE_URL: SUPABASE_URL ? `set (${SUPABASE_URL.length} chars)` : 'MISSING',
    SUPABASE_SERVICE_KEY: SUPABASE_KEY ? 'set' : 'MISSING',
    RAPIDAPI_KEY_PULL_RACES: RAPIDAPI_KEY ? 'set' : 'MISSING',
  });

  if (!SUPABASE_URL || !SUPABASE_KEY) {
    console.error('Set SUPABASE_URL and SUPABASE_SERVICE_KEY');
    process.exit(1);
  }
  if (!RAPIDAPI_KEY) {
    console.error('Set RAPIDAPI_KEY_PULL_RACES for horse-racing.p.rapidapi.com');
    process.exit(1);
  }

  const { createClient } = await import('@supabase/supabase-js');
  const supabase = createClient(SUPABASE_URL, SUPABASE_KEY);

  const targetDate = getTargetDate();
  console.log('[pull-races] Target date:', targetDate);

  // 1) DB: Competitions where target date is in [festival_start_date, festival_end_date]; get their course(s)
  const { data: comps } = await supabase
    .from('competitions')
    .select('id')
    .lte('festival_start_date', targetDate)
    .gte('festival_end_date', targetDate);

  if (!comps?.length) {
    console.log('No competitions active for', targetDate);
    await sendReportEmail({
      targetDate,
      status: 'no_comps',
      message: 'No competitions active for this date.',
      apiCallsMade: 0,
    });
    return;
  }

  const compIds = comps.map((c: { id: string }) => c.id);
  const { data: courseRows } = await supabase
    .from('competition_courses')
    .select('competition_id, course')
    .in('competition_id', compIds);

  const activeCompetitions = (courseRows ?? []) as { competition_id: string; course: string }[];
  const courses = [...new Set(activeCompetitions.map((r) => r.course.trim()).filter(Boolean))];
  if (courses.length === 0) {
    console.log('No courses configured for active competitions');
    await sendReportEmail({
      targetDate,
      status: 'no_courses',
      message: 'No courses configured for active competitions.',
      apiCallsMade: 0,
    });
    return;
  }

  console.log('Target date:', targetDate);
  console.log('Courses from DB:', courses.join(', '));

  // 2) DB: Check which courses already have a race_day for target date (same matching as API filter)
  const { data: existingRaceDays } = await supabase
    .from('race_days')
    .select('id, course, first_race_utc')
    .eq('race_date', targetDate);

  const existingList = (existingRaceDays ?? []) as { id: string; course: string; first_race_utc: string | null }[];
  // A course may already be loaded for another competition; link it here because it won't be fetched below.
  await linkCompetitionsToRaceDays(supabase, activeCompetitions, existingList);

  const hasDataForCourse = (compCourse: string): boolean =>
    existingList.some((r) => courseMatches(r.course ?? '', compCourse));

  const coursesToFetch = courses.filter((c) => !hasDataForCourse(c));
  if (coursesToFetch.length === 0) {
    console.log('All courses already have race data for', targetDate, '- skipping API.');
    await sendReportEmail({
      targetDate,
      status: 'skipped_already_have_data',
      message: `All courses (${courses.join(', ')}) already have race data for ${targetDate}. No API calls made.`,
      apiCallsMade: 0,
    });
    return;
  }
  console.log('Courses needing data:', coursesToFetch.join(', '));

  // 3) API: One call for racecards
  let racecards: RacecardItem[];
  try {
    racecards = await fetchRacecards(targetDate);
  } catch (e) {
    console.error('fetchRacecards', targetDate, e);
    await sendReportEmail({
      targetDate,
      status: 'api_error',
      message: 'Failed to fetch racecards from API.',
      apiCallsMade: 1,
      error: e instanceof Error ? e.message : String(e),
    });
    return;
  }

  // Filter to races we care about (only courses that still need data)
  // Whole meetings only: a part-loaded meeting would count as "already have data" and never be completed.
  const toFetch: { course: string; card: RacecardItem }[] = [];
  const skippedCourses: string[] = [];
  for (const course of coursesToFetch) {
    const cards = racecards.filter((card) => courseMatches(card.course, course));
    if (toFetch.length + cards.length > MAX_RACE_DETAIL_CALLS) {
      skippedCourses.push(course);
      continue;
    }
    // Store catalog/competition course name (e.g. Yarmouth) not API alias (Great Yarmouth).
    for (const card of cards) toFetch.push({ course: displayRacingCourseName(course) || course, card });
  }

  // Cap so we never exceed 50 API calls per run (1 racecards already used; rest are race details)
  if (skippedCourses.length > 0) {
    console.warn(`  Capping at ${MAX_RACE_DETAIL_CALLS} race-detail calls. Skipped this run: ${skippedCourses.join(', ')}`);
  }

  // 3) Collect data: by course -> { racesForDb, firstRaceUtc }
  type CourseData = {
    racesForDb: Array<{
      api_race_id: string;
      name: string;
      scheduledTimeUtc: string;
      distance?: string;
      is_handicap: boolean;
      horses: Array<{
        api_horse_id: string;
        name: string;
        jockey: string | null;
        trainer: string | null;
        age: string | null;
        weight: string | null;
        number: string | null;
        last_ran_days_ago: string | null;
        non_runner: string;
        form: string | null;
        owner: string | null;
        odds_decimal: number | null;
      }>;
    }>;
    firstRaceUtc: string;
  };
  const byCourse = new Map<string, CourseData>();

  for (let i = 0; i < toFetch.length; i++) {
    if (i > 0) await delay(RACE_FETCH_DELAY_MS);
    const { course: courseName, card } = toFetch[i];
    console.log(`  Getting race #${i + 1} of ${toFetch.length} (${card.id_race})`);
    try {
      const detail = await fetchRaceDetail(card.id_race);
      const horses = detail?.horses ?? [];
      const scheduledTimeUtc = detail?.date ?? card.date ?? `${targetDate}T12:00:00.000Z`;
      const title = (card.title ?? detail?.title ?? '').toLowerCase();
      const is_handicap = title.includes('handicap');

      if (!byCourse.has(courseName)) {
        byCourse.set(courseName, { racesForDb: [], firstRaceUtc: '' });
      }
      const data = byCourse.get(courseName)!;
      if (!data.firstRaceUtc || scheduledTimeUtc < data.firstRaceUtc) data.firstRaceUtc = scheduledTimeUtc;

      data.racesForDb.push({
        api_race_id: String(card.id_race),
        name: card.title ?? detail?.title ?? '',
        scheduledTimeUtc,
        distance: card.distance,
        is_handicap,
        horses: horses.map((h) => {
          const oddsStr = h.odds?.[0]?.odd ?? h.sp;
          const oddsDecimal = oddsStr != null ? parseFloat(String(oddsStr)) : null;
          return {
            api_horse_id: String(h.id_horse ?? ''),
            name: h.horse ?? '',
            jockey: toStr(h.jockey),
            trainer: toStr(h.trainer),
            age: toStr(h.age),
            weight: toStr(h.weight),
            number: toStr(h.number),
            last_ran_days_ago: toStr(h.last_ran_days_ago),
            non_runner: h.non_runner != null ? String(h.non_runner) : '0',
            form: toStr(h.form),
            owner: toStr(h.owner),
            odds_decimal: oddsDecimal != null && Number.isFinite(oddsDecimal) ? oddsDecimal : null,
          };
        }),
      });
    } catch (e) {
      console.error(`  race ${card.id_race}`, e);
    }
  }

  const apiCallsMade = 1 + toFetch.length;

  // 4) Bulk upload – race_days (course, date, first_race_utc); races + horses tables store full data
  const raceDaysToUpsert: { course: string; race_date: string; first_race_utc: string; updated_at: string }[] = [];
  for (const [courseName, data] of byCourse.entries()) {
    if (data.racesForDb.length === 0) continue;
    const firstUtc = data.firstRaceUtc || `${targetDate}T12:00:00.000Z`;
    raceDaysToUpsert.push({
      course: courseName,
      race_date: targetDate,
      first_race_utc: firstUtc,
      updated_at: new Date().toISOString(),
    });
  }

  if (raceDaysToUpsert.length === 0) {
    console.log('No race data to upload');
    await sendReportEmail({
      targetDate,
      status: 'api_error',
      message: 'API returned no matching races for the requested courses.',
      apiCallsMade,
    });
    return;
  }

  const { data: upsertedRaceDays, error: raceDaysErr } = await supabase
    .from('race_days')
    .upsert(raceDaysToUpsert, { onConflict: 'course,race_date' })
    .select('id, course');

  if (raceDaysErr || !upsertedRaceDays?.length) {
    console.error('race_days upsert', raceDaysErr);
    await sendReportEmail({
      targetDate,
      status: 'db_error',
      message: 'Failed to upsert race_days.',
      apiCallsMade,
      error: raceDaysErr?.message ?? String(raceDaysErr),
    });
    return;
  }

  const courseToRaceDayId = new Map<string, string>();
  const raceDayIdToCourse = new Map<string, string>();
  for (const row of upsertedRaceDays as { id: string; course: string }[]) {
    courseToRaceDayId.set(row.course, row.id);
    raceDayIdToCourse.set(row.id, row.course);
  }

  const raceDayIds = upsertedRaceDays.map((r: { id: string }) => r.id);

  // Delete existing races (and horses via cascade or explicit)
  const { data: existingRaces } = await supabase.from('races').select('id').in('race_day_id', raceDayIds);
  const existingRaceIds = (existingRaces ?? []).map((r: { id: string }) => r.id);
  if (existingRaceIds.length > 0) {
    await supabase.from('horses').delete().in('race_id', existingRaceIds);
    await supabase.from('races').delete().in('race_day_id', raceDayIds);
  }

  const racesToInsert: { race_day_id: string; api_race_id: string; name: string; scheduled_time_utc: string; distance: string | null; is_handicap: boolean }[] = [];
  for (const [courseName, data] of byCourse.entries()) {
    const raceDayId = courseToRaceDayId.get(courseName);
    if (!raceDayId || data.racesForDb.length === 0) continue;
    for (const r of data.racesForDb) {
      racesToInsert.push({
        race_day_id: raceDayId,
        api_race_id: r.api_race_id,
        name: r.name,
        scheduled_time_utc: r.scheduledTimeUtc,
        distance: r.distance ?? null,
        is_handicap: r.is_handicap,
      });
    }
  }

  const { data: insertedRaces, error: racesErr } = await supabase
    .from('races')
    .insert(racesToInsert)
    .select('id, api_race_id, race_day_id');

  if (racesErr || !insertedRaces?.length) {
    console.error('races insert', racesErr);
    await sendReportEmail({
      targetDate,
      status: 'db_error',
      message: 'Failed to insert races.',
      apiCallsMade,
      error: racesErr?.message ?? String(racesErr),
    });
    return;
  }

  const horsesToInsert: Array<{
    race_id: string;
    api_horse_id: string;
    name: string;
    jockey: string | null;
    trainer: string | null;
    age: string | null;
    weight: string | null;
    number: string | null;
    last_ran_days_ago: string | null;
    non_runner: string;
    form: string | null;
    owner: string | null;
    odds_decimal: number | null;
  }> = [];

  for (const row of insertedRaces as { id: string; api_race_id: string; race_day_id: string }[]) {
    const courseName = raceDayIdToCourse.get(row.race_day_id);
    if (!courseName) continue;
    const data = byCourse.get(courseName);
    if (!data) continue;
    const raceData = data.racesForDb.find((r) => r.api_race_id === row.api_race_id);
    if (!raceData) continue;
    for (const h of raceData.horses) {
      horsesToInsert.push({
        race_id: row.id,
        api_horse_id: h.api_horse_id || `gen-${row.id}-${h.name}`,
        name: h.name,
        jockey: h.jockey,
        trainer: h.trainer,
        age: h.age,
        weight: h.weight,
        number: h.number,
        last_ran_days_ago: h.last_ran_days_ago,
        non_runner: h.non_runner,
        form: h.form,
        owner: h.owner,
        odds_decimal: h.odds_decimal,
      });
    }
  }

  if (horsesToInsert.length > 0) {
    const { error: horsesErr } = await supabase.from('horses').insert(horsesToInsert);
    if (horsesErr) console.error('horses insert', horsesErr);
  }

  // Insert one FAV row per race so update-race-results can assign the favourite's result to it
  const favHorsesToInsert = (insertedRaces as { id: string }[]).map((row) => ({
    race_id: row.id,
    api_horse_id: 'FAV',
    name: 'FAV',
    jockey: null,
    trainer: null,
    age: null,
    weight: null,
    number: null,
    last_ran_days_ago: null,
    non_runner: '0',
    form: null,
    owner: null,
    odds_decimal: null,
  }));
  if (favHorsesToInsert.length > 0) {
    const { error: favErr } = await supabase.from('horses').insert(favHorsesToInsert);
    if (favErr) console.error('FAV horses insert', favErr);
    else console.log(`  Inserted ${favHorsesToInsert.length} FAV row(s) (one per race)`);
  }

  await linkCompetitionsToRaceDays(
    supabase,
    activeCompetitions,
    upsertedRaceDays as { id: string; course: string }[]
  );

  // Set app_config: 50 min before first race (for selections bulk refresh)
  const allFirstRaceUtc = [
    ...[...byCourse.values()].map((d) => d.firstRaceUtc),
    ...existingList.map((d) => d.first_race_utc),
  ].filter((utc): utc is string => !!utc);
  const earliestFirst = allFirstRaceUtc.length
    ? allFirstRaceUtc.reduce((a, b) => (Date.parse(a) <= Date.parse(b) ? a : b))
    : null;
  if (earliestFirst) {
    const refreshAt = new Date(new Date(earliestFirst).getTime() - 50 * 60 * 1000).toISOString();
    const { error } = await supabase.from('app_config').upsert(
      { key: 'selections_refresh_after_utc', value: { utc: refreshAt }, updated_at: new Date().toISOString() },
      { onConflict: 'key' }
    );
    if (error) {
      console.warn('  app_config update skipped (run migration 023 if needed):', error.message);
    } else {
      console.log('  selections_refresh_after_utc:', refreshAt);
    }
  }

  const totalRaces = racesToInsert.length;
  console.log(`  Upserted ${upsertedRaceDays.length} race day(s), ${totalRaces} races, ${horsesToInsert.length} horses`);
  const racesAdded: { course: string; name: string; time: string }[] = [];
  for (const [courseName, data] of byCourse.entries()) {
    for (const r of data.racesForDb) {
      const time = r.scheduledTimeUtc
        ? new Date(r.scheduledTimeUtc).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', hour12: false })
        : '—';
      racesAdded.push({ course: courseName, name: r.name || 'Race', time });
    }
  }
  await sendReportEmail({
    targetDate,
    status: 'success',
    message: `Added ${upsertedRaceDays.length} race day(s), ${totalRaces} races, ${horsesToInsert.length} horses.${skippedCourses.length ? ` NOT loaded (API call limit): ${skippedCourses.join(', ')}.` : ''}`,
    apiCallsMade,
    coursesAdded: raceDaysToUpsert.map((r) => r.course),
    racesAdded,
  });
  console.log('Done.');
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
