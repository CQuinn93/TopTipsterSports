/**
 * Fetch RapidAPI results for due races, with quota and retry protection.
 *
 * Cron: every 15 minutes, 11:30–22:00 Europe/London.
 * 0 RapidAPI calls when no race is due.
 * Auth: CRON_SECRET (x-cron-secret) or service role.
 * Secrets: RAPIDAPI_KEY, SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, CRON_SECRET.
 */
// @ts-nocheck
import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import {
  RAPIDAPI_DAILY_LIMIT,
  RAPIDAPI_MIN_INTERVAL_MS,
  adminClient,
  authorizeCron,
  corsHeaders,
  getPlacedPositions,
  getRapidApiCallsToday,
  json,
  lookupRangePoints,
  rapidApiGet,
  recordRapidApiCalls,
  sleep,
} from "../_shared/racingSync.ts";

type HorseResult = {
  id_horse?: string;
  horse?: string;
  number?: string | number;
  position?: string | number;
  finish?: string | number;
  sp?: string | number;
  non_runner?: string | number;
};

type RaceDetailResponse = {
  horses?: HorseResult[];
  title?: string;
};

type RaceRow = {
  id: string;
  name: string;
  rapidapi_race_id: string;
  retry_count: number;
  is_handicap: boolean;
};

function finishValue(h: HorseResult): string {
  const raw = h.finish ?? h.position;
  return raw == null ? "" : String(raw).trim();
}

function resultsReady(horses: HorseResult[]): boolean {
  const runners = horses.filter((h) => String(h.non_runner ?? "0") === "0");
  if (runners.length === 0) return false;
  const withFinish = runners.filter((h) => finishValue(h) !== "");
  const withSp = runners.filter((h) => h.sp != null && String(h.sp).trim() !== "");
  return withFinish.length > 0 && withSp.length > 0;
}

async function applyResults(
  admin: ReturnType<typeof adminClient>,
  race: RaceRow,
  detail: RaceDetailResponse,
  pointsRows: { min_decimal: string | number; max_decimal: string | number; points: number; type: string }[],
): Promise<void> {
  const horses = detail.horses ?? [];
  const validHorses = horses.filter((h) => String(h.non_runner ?? "0") === "0");
  const totalRunners = validHorses.length;

  const { data: horseRows } = await admin
    .from("horses")
    .select("id, api_horse_id, name, number")
    .eq("race_id", race.id);

  const byApiId = new Map<string, { id: string; number: string | null }>();
  const byName = new Map<string, { id: string; number: string | null }>();
  const byNumber = new Map<string, { id: string; number: string | null }>();
  for (const h of horseRows ?? []) {
    const entry = { id: h.id, number: h.number ?? null };
    byApiId.set(String(h.api_horse_id), entry);
    byName.set((h.name ?? "").trim().toLowerCase(), entry);
    if (h.number) byNumber.set(String(h.number).trim(), entry);
  }

  const getHorseId = (h: HorseResult): string | null => {
    if (h.id_horse != null) {
      const byId = byApiId.get(String(h.id_horse))?.id;
      if (byId) return byId;
    }
    if (h.number != null && String(h.number).trim()) {
      const byNum = byNumber.get(String(h.number).trim())?.id;
      if (byNum) return byNum;
    }
    return byName.get((h.horse ?? "").trim().toLowerCase())?.id ?? null;
  };

  const now = new Date().toISOString();
  for (const h of horses) {
    const horseId = getHorseId(h);
    if (!horseId) continue;
    const nr = String(h.non_runner ?? "0").trim() !== "0" ? "1" : "0";
    await admin.from("horses").update({ non_runner: nr, updated_at: now }).eq("id", horseId);
  }

  const favRowId = byApiId.get("FAV")?.id ?? null;
  const horsesToUpdate: {
    horseId: string;
    position: number | null;
    resultCode: string | null;
    sp: number;
    number: number;
  }[] = [];
  const spByHorseId = new Map<string, number>();
  const numberByHorseId = new Map<string, number>();

  for (const h of validHorses) {
    const posStr = finishValue(h).toLowerCase();
    if (!posStr) continue;
    const position = parseInt(posStr, 10);
    const isNumeric = Number.isFinite(position);
    const resultCode = isNumeric ? null : posStr;
    const sp = h.sp != null ? parseFloat(String(h.sp)) : 0;
    const horseId = getHorseId(h);
    if (!horseId || horseId === favRowId) continue;
    const num =
      h.number != null && Number.isFinite(parseFloat(String(h.number)))
        ? parseInt(String(h.number), 10)
        : Infinity;
    horsesToUpdate.push({
      horseId,
      position: isNumeric ? position : null,
      resultCode,
      sp: Number.isFinite(sp) ? sp : 0,
      number: Number.isFinite(num) ? num : Infinity,
    });
    spByHorseId.set(horseId, Number.isFinite(sp) ? sp : 0);
    numberByHorseId.set(horseId, Number.isFinite(num) ? num : Infinity);
  }

  const minSp = Math.min(...spByHorseId.values(), Infinity);
  const candidatesWithMinSp =
    minSp !== Infinity
      ? [...spByHorseId.entries()]
          .filter(([, s]) => s === minSp)
          .map(([id]) => ({ id, number: numberByHorseId.get(id) ?? Infinity }))
      : [];
  const favHorseIds =
    candidatesWithMinSp.length === 0
      ? []
      : [candidatesWithMinSp.sort((a, b) => a.number - b.number)[0].id];

  const title = (detail.title ?? race.name ?? "").toLowerCase();
  const isHandicap = race.is_handicap || title.includes("handicap");
  const placedPositions = getPlacedPositions(isHandicap, totalRunners);

  await admin.from("horses").update({ is_fav: false, updated_at: now }).eq("race_id", race.id);

  let favPayload: {
    sp: number;
    position: number | null;
    result_code: string | null;
    pos_points: number;
    sp_points: number;
  } | null = null;

  for (const { horseId, position, resultCode, sp } of horsesToUpdate) {
    const isFav = favHorseIds.includes(horseId);
    const isPlaced = position != null && placedPositions.includes(position);
    const payload: Record<string, unknown> = {
      position: position ?? null,
      result_code: resultCode ?? null,
      sp,
      is_fav: isFav,
      updated_at: now,
    };
    if (isPlaced && position != null) {
      const bonusType = position === 1 ? "bonus_win" : "bonus_place";
      const standardType = position === 1 ? "standard_win" : "standard_place";
      const standardPts = lookupRangePoints(pointsRows, 0, standardType);
      payload.pos_points = pointsRows.length === 0 ? (position === 1 ? 5 : 1) : standardPts > 0 ? standardPts : position === 1 ? 5 : 1;
      payload.sp_points = pointsRows.length === 0 ? 0 : lookupRangePoints(pointsRows, sp, bonusType);
    } else {
      payload.pos_points = 0;
      payload.sp_points = 0;
    }
    if (isFav) {
      favPayload = {
        sp,
        position: position ?? null,
        result_code: resultCode ?? null,
        pos_points: (payload.pos_points as number) ?? 0,
        sp_points: (payload.sp_points as number) ?? 0,
      };
    }
    await admin.from("horses").update(payload).eq("id", horseId);
  }

  if (favRowId && favPayload) {
    await admin
      .from("horses")
      .update({
        sp: favPayload.sp,
        position: favPayload.position,
        result_code: favPayload.result_code,
        pos_points: favPayload.pos_points,
        sp_points: favPayload.sp_points,
        updated_at: now,
      })
      .eq("id", favRowId);
  }

  await admin
    .from("races")
    .update({
      is_finished: true,
      is_completed: true,
      last_checked_at: now,
      updated_at: now,
    })
    .eq("id", race.id);

  const { data: replacedCount, error: rpcError } = await admin.rpc(
    "replace_non_runner_selections_with_fav",
    { p_race_id: race.id },
  );
  if (rpcError) console.warn("[fetch-race-results] non-runner RPC", rpcError.message);
  else if (typeof replacedCount === "number" && replacedCount > 0) {
    console.log(`[fetch-race-results] replaced ${replacedCount} non-runner selection(s) with FAV`);
  }
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST" && req.method !== "GET") {
    return json(405, { success: false, error: "method_not_allowed" });
  }
  if (!authorizeCron(req)) return json(401, { success: false, error: "unauthorized" });

  let rapidApiCalls = 0;
  try {
    const admin = adminClient();
    const now = new Date();
    const dueBefore = new Date(now.getTime() - 18 * 60 * 1000).toISOString();
    const recheckBefore = new Date(now.getTime() - 30 * 60 * 1000).toISOString();

    const { data: dueRows, error: dueErr } = await admin
      .from("races")
      .select("id, name, rapidapi_race_id, retry_count, is_handicap, off_time, scheduled_time_utc, last_checked_at")
      .eq("is_completed", false)
      .eq("is_finished", false)
      .not("rapidapi_race_id", "is", null)
      .lt("retry_count", 3)
      .order("scheduled_time_utc", { ascending: true });
    if (dueErr) throw dueErr;

    const due = ((dueRows ?? []) as Array<RaceRow & {
      last_checked_at: string | null;
      off_time: string | null;
      scheduled_time_utc: string;
    }>).filter((r) => {
      const off = r.off_time || r.scheduled_time_utc;
      if (!off || off > dueBefore) return false;
      return !r.last_checked_at || r.last_checked_at <= recheckBefore;
    });

    if (due.length === 0) {
      console.log("[fetch-race-results] No races due. RapidAPI calls: 0");
      return json(200, {
        success: true,
        rapidApiCalls: 0,
        due: 0,
        completed: 0,
        retried: 0,
        message: "No races due. No external API calls made.",
      });
    }

    let usedToday = await getRapidApiCallsToday(admin);
    if (usedToday >= RAPIDAPI_DAILY_LIMIT) {
      console.log(`[fetch-race-results] RapidAPI daily quota exhausted (${usedToday}/${RAPIDAPI_DAILY_LIMIT})`);
      return json(200, {
        success: true,
        skipped: true,
        reason: "quota_exhausted",
        rapidApiCalls: 0,
        rapidApiCallsToday: usedToday,
        due: due.length,
      });
    }

    const { data: pointsData } = await admin.from("points_system").select("min_decimal, max_decimal, points, type");
    const pointsRows = (pointsData ?? []) as {
      min_decimal: string | number;
      max_decimal: string | number;
      points: number;
      type: string;
    }[];

    let completed = 0;
    let retried = 0;
    const remainingQuota = RAPIDAPI_DAILY_LIMIT - usedToday;
    const batch = due.slice(0, remainingQuota);

    for (let i = 0; i < batch.length; i++) {
      if (i > 0) await sleep(RAPIDAPI_MIN_INTERVAL_MS);
      const race = batch[i];
      const checkedAt = new Date().toISOString();
      try {
        const detail = (await rapidApiGet(`/race/${race.rapidapi_race_id}`)) as RaceDetailResponse;
        rapidApiCalls += 1;
        usedToday = await recordRapidApiCalls(admin, 1);

        if (resultsReady(detail.horses ?? [])) {
          await applyResults(admin, race, detail, pointsRows);
          completed += 1;
          console.log(`[fetch-race-results] completed ${race.name} (${race.rapidapi_race_id})`);
        } else {
          await admin
            .from("races")
            .update({
              retry_count: (race.retry_count ?? 0) + 1,
              last_checked_at: checkedAt,
              updated_at: checkedAt,
            })
            .eq("id", race.id);
          retried += 1;
          console.log(`[fetch-race-results] results not ready for ${race.name}; retry_count=${(race.retry_count ?? 0) + 1}`);
        }
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        if (message.startsWith("RapidAPI ")) {
          rapidApiCalls += 1;
          usedToday = await recordRapidApiCalls(admin, 1);
        }
        await admin
          .from("races")
          .update({
            retry_count: (race.retry_count ?? 0) + 1,
            last_checked_at: checkedAt,
            updated_at: checkedAt,
          })
          .eq("id", race.id);
        retried += 1;
        console.error(`[fetch-race-results] ${race.rapidapi_race_id}`, e);
      }
    }

    console.log(
      `[fetch-race-results] RapidAPI calls this run: ${rapidApiCalls}; today: ${usedToday}/${RAPIDAPI_DAILY_LIMIT}; completed=${completed}; retried=${retried}`,
    );

    return json(200, {
      success: true,
      rapidApiCalls,
      rapidApiCallsToday: usedToday,
      due: due.length,
      attempted: batch.length,
      completed,
      retried,
      deferredForQuota: Math.max(0, due.length - batch.length),
    });
  } catch (e) {
    console.error("[fetch-race-results]", e);
    return json(500, {
      success: false,
      error: e instanceof Error ? e.message : String(e),
      rapidApiCalls,
    });
  }
});
