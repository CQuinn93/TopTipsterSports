/**
 * Fetch tomorrow's UK & Irish racecards from The Racing API (1 call) and upsert
 * race_days, races, and horses. RapidAPI is not used here.
 *
 * Cron: 18:30 Europe/London.
 * Auth: CRON_SECRET (x-cron-secret) or service role.
 * Secrets: RACING_API_USERNAME, RACING_API_PASSWORD, SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, CRON_SECRET.
 */
// @ts-nocheck
import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import {
  addDaysYmd,
  adminClient,
  authorizeCron,
  corsHeaders,
  displayRacingCourseName,
  json,
  linkCompetitionsToRaceDays,
  londonYmd,
  normalizeCourseName,
  racingApiGet,
  toUtcIso,
} from "../_shared/racingSync.ts";

type RacingRunner = {
  horse?: string;
  horse_id?: string;
  number?: string;
  jockey?: string;
  trainer?: string;
  form?: string | null;
  age?: string;
  lbs?: string;
  last_run?: string;
  owner?: string;
};

type RacingCard = {
  race_id?: string;
  course?: string;
  date?: string;
  off_dt?: string | null;
  race_name?: string;
  distance_f?: string;
  region?: string;
  rating_band?: string;
  runners?: RacingRunner[];
};

function toStr(v: unknown): string | null {
  if (v == null || v === "") return null;
  return String(v);
}

function isUkOrIre(region: string | undefined): boolean {
  const r = (region ?? "").trim().toUpperCase();
  return r === "GB" || r === "IRE" || r === "UK";
}

function isHandicap(card: RacingCard): boolean {
  const title = (card.race_name ?? "").toLowerCase();
  return title.includes("handicap") || Boolean((card.rating_band ?? "").trim());
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST" && req.method !== "GET") {
    return json(405, { success: false, error: "method_not_allowed" });
  }
  if (!authorizeCron(req)) return json(401, { success: false, error: "unauthorized" });

  const racingApiCalls = { count: 0 };
  try {
    const admin = adminClient();
    const targetDate = addDaysYmd(londonYmd(), 1);
    console.log("[fetch-tomorrow-racecards] targetDate", targetDate);

    const payload = await racingApiGet(
      `/racecards/free?day=tomorrow&region_codes=gb&region_codes=ire&limit=500`,
    );
    racingApiCalls.count = 1;

    const cards = Array.isArray((payload as { racecards?: RacingCard[] }).racecards)
      ? ((payload as { racecards: RacingCard[] }).racecards)
      : [];
    const total = Number((payload as { total?: number }).total ?? cards.length);
    if (total > cards.length) {
      console.warn(
        `[fetch-tomorrow-racecards] API total ${total} exceeded the single-page limit of ${cards.length}`,
      );
    }

    const ukIreCards = cards.filter((c) => isUkOrIre(c.region) && c.race_id && c.course);
    console.log(
      `[fetch-tomorrow-racecards] Racing API calls: ${racingApiCalls.count}; cards: ${ukIreCards.length}`,
    );

    if (ukIreCards.length === 0) {
      return json(200, {
        success: true,
        targetDate,
        racingApiCalls: racingApiCalls.count,
        rapidApiCalls: 0,
        meetings: 0,
        races: 0,
        horses: 0,
        message: "No UK/Irish racecards returned for tomorrow.",
      });
    }

    type Meeting = {
      course: string;
      firstRaceUtc: string;
      races: {
        apiRaceId: string;
        name: string;
        offTime: string;
        distance: string | null;
        isHandicap: boolean;
        normalizedCourse: string;
        runners: RacingRunner[];
      }[];
    };
    const meetings = new Map<string, Meeting>();

    for (const card of ukIreCards) {
      const course = displayRacingCourseName(card.course);
      const offTime = toUtcIso(card.off_dt) ?? toUtcIso(`${card.date ?? targetDate}T12:00:00Z`);
      if (!course || !offTime || !card.race_id) continue;
      if (!meetings.has(course)) {
        meetings.set(course, { course, firstRaceUtc: offTime, races: [] });
      }
      const meeting = meetings.get(course)!;
      if (offTime < meeting.firstRaceUtc) meeting.firstRaceUtc = offTime;
      meeting.races.push({
        apiRaceId: String(card.race_id),
        name: card.race_name ?? "",
        offTime,
        distance: toStr(card.distance_f),
        isHandicap: isHandicap(card),
        normalizedCourse: normalizeCourseName(course),
        runners: card.runners ?? [],
      });
    }

    const raceDaysToUpsert = [...meetings.values()].map((m) => ({
      course: m.course,
      race_date: targetDate,
      first_race_utc: m.firstRaceUtc,
      updated_at: new Date().toISOString(),
    }));

    const { data: upsertedRaceDays, error: raceDaysErr } = await admin
      .from("race_days")
      .upsert(raceDaysToUpsert, { onConflict: "course,race_date" })
      .select("id, course");
    if (raceDaysErr || !upsertedRaceDays?.length) {
      throw new Error(raceDaysErr?.message ?? "race_days upsert failed");
    }

    const courseToRaceDayId = new Map<string, string>();
    for (const row of upsertedRaceDays as { id: string; course: string }[]) {
      courseToRaceDayId.set(row.course, row.id);
    }

    let racesUpserted = 0;
    let horsesUpserted = 0;

    for (const meeting of meetings.values()) {
      const raceDayId = courseToRaceDayId.get(meeting.course);
      if (!raceDayId) continue;

      for (const race of meeting.races) {
        const { data: existingRace } = await admin
          .from("races")
          .select("id, rapidapi_race_id, retry_count, last_checked_at, is_completed, is_finished")
          .eq("race_day_id", raceDayId)
          .eq("api_race_id", race.apiRaceId)
          .maybeSingle();

        const racePayload: Record<string, unknown> = {
          race_day_id: raceDayId,
          api_race_id: race.apiRaceId,
          name: race.name,
          scheduled_time_utc: race.offTime,
          off_time: race.offTime,
          distance: race.distance,
          is_handicap: race.isHandicap,
          normalized_course: race.normalizedCourse,
          updated_at: new Date().toISOString(),
        };

        let raceId = existingRace?.id as string | undefined;
        if (raceId) {
          const { error } = await admin.from("races").update(racePayload).eq("id", raceId);
          if (error) throw error;
        } else {
          const { data: inserted, error } = await admin
            .from("races")
            .insert({
              ...racePayload,
              rapidapi_race_id: null,
              is_completed: false,
              is_finished: false,
              retry_count: 0,
              last_checked_at: null,
            })
            .select("id")
            .single();
          if (error || !inserted) throw new Error(error?.message ?? "race insert failed");
          raceId = inserted.id;
        }
        racesUpserted += 1;

        const horseRows = race.runners
          .filter((r) => (r.horse ?? "").trim())
          .map((r) => {
            const cloth = String(r.number ?? "").trim();
            const nonRunner = cloth.toUpperCase() === "NR" ? "1" : "0";
            return {
              race_id: raceId,
              api_horse_id: String(r.horse_id || `name:${(r.horse ?? "").trim().toLowerCase()}`),
              name: String(r.horse ?? "").trim(),
              jockey: toStr(r.jockey),
              trainer: toStr(r.trainer),
              age: toStr(r.age),
              weight: toStr(r.lbs),
              number: cloth && cloth.toUpperCase() !== "NR" ? cloth : null,
              last_ran_days_ago: toStr(r.last_run),
              non_runner: nonRunner,
              form: toStr(r.form),
              owner: toStr(r.owner),
              updated_at: new Date().toISOString(),
            };
          });

        if (horseRows.length > 0) {
          const { error } = await admin.from("horses").upsert(horseRows, {
            onConflict: "race_id,api_horse_id",
          });
          if (error) throw error;
          horsesUpserted += horseRows.length;
        }

        const { data: fav } = await admin
          .from("horses")
          .select("id")
          .eq("race_id", raceId)
          .eq("api_horse_id", "FAV")
          .maybeSingle();
        if (!fav) {
          const { error: favErr } = await admin.from("horses").insert({
            race_id: raceId,
            api_horse_id: "FAV",
            name: "FAV",
            non_runner: "0",
          });
          if (favErr) throw favErr;
        }
      }
    }

    const { data: comps } = await admin
      .from("competitions")
      .select("id")
      .lte("festival_start_date", targetDate)
      .gte("festival_end_date", targetDate);
    const compIds = (comps ?? []).map((c: { id: string }) => c.id);
    if (compIds.length > 0) {
      const { data: courseRows } = await admin
        .from("competition_courses")
        .select("competition_id, course")
        .in("competition_id", compIds);
      await linkCompetitionsToRaceDays(
        admin,
        (courseRows ?? []) as { competition_id: string; course: string }[],
        upsertedRaceDays as { id: string; course: string }[],
      );
    }

    const { data: dayRows } = await admin
      .from("race_days")
      .select("first_race_utc")
      .eq("race_date", targetDate);
    const firstTimes = (dayRows ?? [])
      .map((d: { first_race_utc: string | null }) => d.first_race_utc)
      .filter((v: string | null): v is string => Boolean(v));
    if (firstTimes.length > 0) {
      const earliest = firstTimes.reduce((a, b) => (Date.parse(a) <= Date.parse(b) ? a : b));
      const refreshAt = new Date(Date.parse(earliest) - 50 * 60 * 1000).toISOString();
      await admin.from("app_config").upsert(
        {
          key: "selections_refresh_after_utc",
          value: { utc: refreshAt },
          updated_at: new Date().toISOString(),
        },
        { onConflict: "key" },
      );
    }

    console.log(
      `[fetch-tomorrow-racecards] upserted meetings=${meetings.size} races=${racesUpserted} horses=${horsesUpserted}; RapidAPI calls: 0`,
    );

    return json(200, {
      success: true,
      targetDate,
      racingApiCalls: racingApiCalls.count,
      rapidApiCalls: 0,
      meetings: meetings.size,
      races: racesUpserted,
      horses: horsesUpserted,
    });
  } catch (e) {
    console.error("[fetch-tomorrow-racecards]", e);
    return json(500, {
      success: false,
      error: e instanceof Error ? e.message : String(e),
      racingApiCalls: racingApiCalls.count,
      rapidApiCalls: 0,
    });
  }
});
