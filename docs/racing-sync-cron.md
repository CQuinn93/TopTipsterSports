# Racing sync cron (Edge Functions)

Tomorrow’s UK & Irish racecards come from **The Racing API** (free plan). RapidAPI Horse Racing is used only to map race IDs in the morning and to fetch results, and stays inside the **50 calls/day** free tier.

Pause the old cron-job.org jobs that dispatch `pull-races.yml` and `update-race-results.yml` so they do not spend the same RapidAPI quota.

Apply migration `132_racing_two_api_sync.sql` before the first run, then deploy the three functions.

## Secrets (Supabase Edge Function secrets)

| Secret | Used by |
| --- | --- |
| `RACING_API_USERNAME` | `fetch-tomorrow-racecards` |
| `RACING_API_PASSWORD` | `fetch-tomorrow-racecards` |
| `RAPIDAPI_KEY` | `map-rapidapi-race-ids`, `fetch-race-results` |
| `CRON_SECRET` | all three (header `x-cron-secret`) |

`SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` are provided automatically to Edge Functions.

`RAPIDAPI_KEY_PULL_RACES` or `RAPIDAPI_KEY_UPDATE_RESULTS` are accepted if `RAPIDAPI_KEY` is unset.

## cron-job.org jobs

Project URL: `https://ezmciufmtrooabnzcgok.supabase.co`

For every job:

- Method: **POST**
- Headers:
  - `Authorization` = `Bearer <SUPABASE_ANON_KEY>`
  - `apikey` = `<SUPABASE_ANON_KEY>`
  - `x-cron-secret` = `<CRON_SECRET>`
  - `Content-Type` = `application/json`
- Body: `{}`
- Timezone: **Europe/London** (covers GMT and IST)

| Title | URL | Schedule |
| --- | --- | --- |
| Fetch tomorrow racecards | `https://ezmciufmtrooabnzcgok.supabase.co/functions/v1/fetch-tomorrow-racecards` | Daily **18:30** |
| Map RapidAPI race IDs | `https://ezmciufmtrooabnzcgok.supabase.co/functions/v1/map-rapidapi-race-ids` | Daily **09:00** |
| Fetch race results | `https://ezmciufmtrooabnzcgok.supabase.co/functions/v1/fetch-race-results` | Every **15 minutes**, **11:30–22:00** |

GET is also accepted for a manual test, with the same headers.

Each function logs RapidAPI calls used on that run. Mapping uses **1** call. Results use **0** calls when no race is due.

## What each job writes

1. **fetch-tomorrow-racecards** — one `GET /v1/racecards/free?day=tomorrow&region_codes=gb&region_codes=ire`. Upserts `race_days`, `races`, and `horses`. Sets `normalized_course`, `off_time` / `scheduled_time_utc`, `rapidapi_race_id = null`, `is_completed = false`, `retry_count = 0`, `last_checked_at = null`. `api_race_id` stores The Racing API `race_id` (`rac_…`) so selections stay stable.
2. **map-rapidapi-race-ids** — one `GET /racecards?date=YYYY-MM-DD`. Matches on normalised course and off time (±5 minutes) and writes `rapidapi_race_id`.
3. **fetch-race-results** — local query first. Calls `GET /race/{rapidapi_race_id}` only for races that are unfinished, mapped, under 3 retries, at least 18 minutes past the off, and not checked in the last 30 minutes. Writes finishing position / SP / points and sets `is_completed` and `is_finished`.
