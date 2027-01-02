/**
 * Map RapidAPI race IDs onto today's races using one GET /racecards call.
 *
 * Cron: 09:00 Europe/London.
 * Match: normalized_course + off_time within ±5 minutes.
 * Auth: CRON_SECRET (x-cron-secret) or service role.
 * Secrets: RAPIDAPI_KEY, SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, CRON_SECRET.
 */
// @ts-nocheck
import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import {
  RAPIDAPI_DAILY_LIMIT,
  adminClient,
  authorizeCron,
  corsHeaders,
  getRapidApiCallsToday,
  json,
  londonYmd,
  minutesApart,
  normalizeCourseName,
  racingCoursesMatch,
  rapidApiGet,
  recordRapidApiCalls,
  toUtcIso,
} from "../_shared/racingSync.ts";

type RacecardItem = {
  id_race?: string | number;
  course?: string;
  date?: string;
  title?: string;
};

type RaceRow = {
  id: string;
  race_day_id: string;
  normalized_course: string | null;
  off_time: string | null;
  scheduled_time_utc: string;
  rapidapi_race_id: string | null;
};

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST" && req.method !== "GET") {
    return json(405, { success: false, error: "method_not_allowed" });
  }
  if (!authorizeCron(req)) return json(401, { success: false, error: "unauthorized" });

  let rapidApiCalls = 0;
  try {
    const admin = adminClient();
    const today = londonYmd();
    const usedToday = await getRapidApiCallsToday(admin);
    if (usedToday >= RAPIDAPI_DAILY_LIMIT) {
      console.log(`[map-rapidapi-race-ids] RapidAPI daily quota exhausted (${usedToday}/${RAPIDAPI_DAILY_LIMIT})`);
      return json(200, {
        success: true,
        skipped: true,
        reason: "quota_exhausted",
        rapidApiCalls: 0,
        rapidApiCallsToday: usedToday,
      });
    }

    const { data: raceDays, error: daysErr } = await admin
      .from("race_days")
      .select("id, course")
      .eq("race_date", today);
    if (daysErr) throw daysErr;
    const dayIds = (raceDays ?? []).map((d: { id: string }) => d.id);
    if (dayIds.length === 0) {
      console.log("[map-rapidapi-race-ids] No race_days for today; RapidAPI calls: 0");
      return json(200, {
        success: true,
        date: today,
        rapidApiCalls: 0,
        mapped: 0,
        unmatched: 0,
        message: "No local meetings for today.",
      });
    }

    const { data: raceRows, error: racesErr } = await admin
      .from("races")
      .select("id, race_day_id, normalized_course, off_time, scheduled_time_utc, rapidapi_race_id")
      .in("race_day_id", dayIds);
    if (racesErr) throw racesErr;
    const races = (raceRows ?? []) as RaceRow[];
    const courseByDay = new Map(
      (raceDays ?? []).map((d: { id: string; course: string }) => [d.id, d.course]),
    );

    const cardsRaw = await rapidApiGet(`/racecards?date=${today}`);
    rapidApiCalls = 1;
    const callsToday = await recordRapidApiCalls(admin, 1);
    const cards = Array.isArray(cardsRaw) ? (cardsRaw as RacecardItem[]) : [];
    console.log(
      `[map-rapidapi-race-ids] RapidAPI calls this run: ${rapidApiCalls}; today: ${callsToday}/${RAPIDAPI_DAILY_LIMIT}; cards: ${cards.length}`,
    );

    const usedRaceIds = new Set<string>();
    let mapped = 0;
    const unmatchedCards: string[] = [];

    for (const card of cards) {
      const rapidId = card.id_race != null ? String(card.id_race) : "";
      const cardCourse = card.course ?? "";
      const cardOff = toUtcIso(card.date);
      if (!rapidId || !cardCourse || !cardOff) {
        unmatchedCards.push(rapidId || card.title || "unknown");
        continue;
      }

      const candidates = races.filter((race) => {
        if (usedRaceIds.has(race.id)) return false;
        const localCourse = race.normalized_course || courseByDay.get(race.race_day_id) || "";
        const courseOk =
          normalizeCourseName(localCourse) === normalizeCourseName(cardCourse) ||
          racingCoursesMatch(localCourse, cardCourse);
        if (!courseOk) return false;
        const localOff = race.off_time || race.scheduled_time_utc;
        return minutesApart(localOff, cardOff) <= 5;
      });

      candidates.sort((a, b) => {
        const aOff = a.off_time || a.scheduled_time_utc;
        const bOff = b.off_time || b.scheduled_time_utc;
        return minutesApart(aOff, cardOff) - minutesApart(bOff, cardOff);
      });

      const match = candidates[0];
      if (!match) {
        unmatchedCards.push(`${cardCourse} ${cardOff} ${rapidId}`);
        continue;
      }

      const { error } = await admin
        .from("races")
        .update({
          rapidapi_race_id: rapidId,
          updated_at: new Date().toISOString(),
        })
        .eq("id", match.id);
      if (error) throw error;
      usedRaceIds.add(match.id);
      mapped += 1;
    }

    const unmatchedLocal = races.filter((r) => !usedRaceIds.has(r.id) && !r.rapidapi_race_id).length;
    console.log(
      `[map-rapidapi-race-ids] mapped=${mapped} unmatchedCards=${unmatchedCards.length} unmatchedLocal=${unmatchedLocal}`,
    );

    return json(200, {
      success: true,
      date: today,
      rapidApiCalls,
      rapidApiCallsToday: callsToday,
      cards: cards.length,
      mapped,
      unmatchedCards: unmatchedCards.slice(0, 30),
      unmatchedLocal,
    });
  } catch (e) {
    console.error("[map-rapidapi-race-ids]", e);
    return json(500, {
      success: false,
      error: e instanceof Error ? e.message : String(e),
      rapidApiCalls,
    });
  }
});
