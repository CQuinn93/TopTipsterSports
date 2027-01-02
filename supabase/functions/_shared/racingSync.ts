/**
 * Shared helpers for the two-API racing sync Edge Functions.
 * Tables: race_days, races, horses, competition_courses, competition_race_days, app_config.
 */
// @ts-nocheck
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

export const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type, x-cron-secret",
};

export const RAPIDAPI_DAILY_LIMIT = 50;
export const RAPIDAPI_MIN_INTERVAL_MS = 6_500;
export const RACING_API_BASE = "https://api.theracingapi.com/v1";
export const RAPIDAPI_BASE = "https://horse-racing.p.rapidapi.com";
export const RAPIDAPI_HOST = "horse-racing.p.rapidapi.com";

export function json(status: number, body: Record<string, unknown>) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

export function authorizeCron(req: Request): boolean {
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
  const cronSecret = Deno.env.get("CRON_SECRET") ?? "";
  const auth = req.headers.get("Authorization") ?? "";
  const headerSecret = req.headers.get("x-cron-secret") ?? "";
  const bearerToken = auth.toLowerCase().startsWith("bearer ") ? auth.slice(7).trim() : "";
  const isServiceRole =
    Boolean(serviceKey) && (auth === `Bearer ${serviceKey}` || bearerToken === serviceKey);
  const isCron = Boolean(cronSecret) && headerSecret === cronSecret;
  return isServiceRole || isCron;
}

export function adminClient() {
  const supabaseUrl = Deno.env.get("SUPABASE_URL") ?? "";
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
  if (!supabaseUrl || !serviceKey) {
    throw new Error("SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY must be set");
  }
  return createClient(supabaseUrl, serviceKey);
}

export function rapidApiKey(): string {
  return (
    Deno.env.get("RAPIDAPI_KEY") ||
    Deno.env.get("RAPIDAPI_KEY_PULL_RACES") ||
    Deno.env.get("RAPIDAPI_KEY_UPDATE_RESULTS") ||
    ""
  );
}

export function londonYmd(date = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/London",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(date);
}

export function addDaysYmd(ymd: string, days: number): string {
  const [y, m, d] = ymd.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + days));
  return dt.toISOString().slice(0, 10);
}

export function displayRacingCourseName(course: string | null | undefined): string {
  const raw = (course ?? "").trim();
  if (!raw) return "";
  if (/^great\s+yarmouth$/i.test(raw.replace(/\s*\([^)]*\)\s*$/g, "").trim())) return "Yarmouth";
  return raw.replace(/\s*\((IRE|GB|AW)\)\s*$/i, "").trim();
}

/** Lowercase, trim, strip (IRE)/(AW)/(GB) and collapse spaces. */
export function normalizeCourseName(course: string | null | undefined): string {
  return displayRacingCourseName(course)
    .toLowerCase()
    .replace(/\s*\([^)]*\)\s*/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function racingCoursesMatch(a: string, b: string): boolean {
  const left = normalizeCourseName(a);
  const right = normalizeCourseName(b);
  if (!left || !right) return false;
  return left === right || left.includes(right) || right.includes(left);
}

export function toUtcIso(value: unknown): string | null {
  if (value == null || value === "") return null;
  const raw = String(value).trim();
  const ms = Date.parse(raw);
  if (!Number.isFinite(ms)) return null;
  return new Date(ms).toISOString();
}

export function minutesApart(aIso: string, bIso: string): number {
  return Math.abs(Date.parse(aIso) - Date.parse(bIso)) / 60_000;
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function basicAuthHeader(username: string, password: string): string {
  return `Basic ${btoa(`${username}:${password}`)}`;
}

export async function racingApiGet(pathWithQuery: string): Promise<unknown> {
  const username = Deno.env.get("RACING_API_USERNAME") ?? "";
  const password = Deno.env.get("RACING_API_PASSWORD") ?? "";
  if (!username || !password) {
    throw new Error("RACING_API_USERNAME and RACING_API_PASSWORD must be set");
  }
  const res = await fetch(`${RACING_API_BASE}${pathWithQuery}`, {
    headers: {
      Authorization: basicAuthHeader(username, password),
      Accept: "application/json",
    },
  });
  const text = await res.text();
  let body: unknown = {};
  try {
    body = text ? JSON.parse(text) : {};
  } catch {
    body = { raw: text.slice(0, 300) };
  }
  if (!res.ok) {
    throw new Error(`The Racing API ${pathWithQuery}: ${res.status} ${JSON.stringify(body).slice(0, 300)}`);
  }
  return body;
}

export async function rapidApiGet(pathWithQuery: string): Promise<unknown> {
  const key = rapidApiKey();
  if (!key) throw new Error("RAPIDAPI_KEY must be set");
  const res = await fetch(`${RAPIDAPI_BASE}${pathWithQuery}`, {
    headers: {
      "x-rapidapi-key": key,
      "x-rapidapi-host": RAPIDAPI_HOST,
      Accept: "application/json",
    },
  });
  const text = await res.text();
  let body: unknown = {};
  try {
    body = text ? JSON.parse(text) : {};
  } catch {
    body = { raw: text.slice(0, 300) };
  }
  if (!res.ok) {
    throw new Error(`RapidAPI ${pathWithQuery}: ${res.status} ${JSON.stringify(body).slice(0, 300)}`);
  }
  return body;
}

export async function getRapidApiCallsToday(admin: ReturnType<typeof createClient>): Promise<number> {
  const usageDate = londonYmd();
  const { data, error } = await admin
    .from("rapidapi_racing_usage")
    .select("calls")
    .eq("usage_date", usageDate)
    .maybeSingle();
  if (error) throw error;
  return Number(data?.calls ?? 0);
}

export async function recordRapidApiCalls(
  admin: ReturnType<typeof createClient>,
  added: number,
): Promise<number> {
  if (added <= 0) return getRapidApiCallsToday(admin);
  const usageDate = londonYmd();
  const current = await getRapidApiCallsToday(admin);
  const next = current + added;
  const { error } = await admin.from("rapidapi_racing_usage").upsert(
    { usage_date: usageDate, calls: next, updated_at: new Date().toISOString() },
    { onConflict: "usage_date" },
  );
  if (error) throw error;
  return next;
}

export async function linkCompetitionsToRaceDays(
  admin: ReturnType<typeof createClient>,
  competitions: { competition_id: string; course: string }[],
  raceDays: { id: string; course: string }[],
): Promise<number> {
  const links = new Map<string, { competition_id: string; race_day_id: string }>();
  for (const c of competitions) {
    for (const day of raceDays) {
      if (!racingCoursesMatch(day.course, c.course)) continue;
      links.set(`${c.competition_id}:${day.id}`, {
        competition_id: c.competition_id,
        race_day_id: day.id,
      });
    }
  }
  if (links.size === 0) return 0;
  const { error } = await admin
    .from("competition_race_days")
    .upsert([...links.values()], { onConflict: "competition_id,race_day_id" });
  if (error) throw error;
  return links.size;
}

export function getPlacedPositions(isHandicap: boolean, totalRunners: number): number[] {
  if (isHandicap) {
    if (totalRunners >= 16) return [1, 2, 3, 4];
    if (totalRunners >= 8) return [1, 2, 3];
    if (totalRunners >= 5) return [1, 2];
    if (totalRunners >= 1) return [1];
    return [];
  }
  if (totalRunners >= 8) return [1, 2, 3];
  if (totalRunners >= 5) return [1, 2];
  if (totalRunners >= 1) return [1];
  return [];
}

export function lookupRangePoints(
  pointsRows: { min_decimal: string | number; max_decimal: string | number; points: number; type: string }[],
  sp: number,
  type: "standard_win" | "standard_place" | "bonus_win" | "bonus_place",
): number {
  const rows = pointsRows.filter((r) => r.type === type);
  for (const r of rows) {
    const min = Number(r.min_decimal);
    const max = Number(r.max_decimal);
    if (Number.isFinite(min) && Number.isFinite(max) && sp >= min && sp <= max) return Number(r.points);
  }
  return 0;
}
