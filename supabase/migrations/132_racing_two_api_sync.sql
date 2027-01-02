-- Racing sync: The Racing API for tomorrow's cards, RapidAPI only for ID mapping and results.
-- Keeps existing columns the app already reads (api_race_id, scheduled_time_utc, is_finished)
-- and adds the fields the new cron jobs need.

alter table public.races
  add column if not exists rapidapi_race_id text,
  add column if not exists normalized_course text,
  add column if not exists off_time timestamptz,
  add column if not exists is_completed boolean not null default false,
  add column if not exists retry_count integer not null default 0,
  add column if not exists last_checked_at timestamptz;

comment on column public.races.api_race_id is
  'Stable race id used by selections. New cards store The Racing API race_id (rac_…). Older rows may still hold a RapidAPI id.';
comment on column public.races.rapidapi_race_id is
  'RapidAPI Horse Racing id_race, filled by the morning mapping job.';
comment on column public.races.normalized_course is
  'Lowercase course name used to match RapidAPI racecards (suffixes such as (IRE)/(AW) stripped).';
comment on column public.races.off_time is
  'Scheduled off time in UTC. Kept in sync with scheduled_time_utc.';
comment on column public.races.is_completed is
  'True when finishing positions and starting prices have been applied. Kept in sync with is_finished.';

-- Existing RapidAPI-sourced rows: api_race_id is already the RapidAPI id.
update public.races
set rapidapi_race_id = api_race_id
where rapidapi_race_id is null
  and api_race_id is not null
  and api_race_id <> ''
  and api_race_id not like 'rac_%';

update public.races
set off_time = scheduled_time_utc
where off_time is null
  and scheduled_time_utc is not null;

update public.races r
set normalized_course = lower(trim(rd.course))
from public.race_days rd
where r.race_day_id = rd.id
  and (r.normalized_course is null or r.normalized_course = '');

update public.races
set is_completed = true
where is_finished = true
  and is_completed = false;

create index if not exists idx_races_rapidapi_race_id
  on public.races (rapidapi_race_id)
  where rapidapi_race_id is not null;

create index if not exists idx_races_results_due
  on public.races (is_completed, retry_count, off_time)
  where is_completed = false and rapidapi_race_id is not null;

create index if not exists idx_races_normalized_course_off_time
  on public.races (normalized_course, off_time);

-- Daily RapidAPI call counter so mapping + results stay under the 50/day free-tier cap.
create table if not exists public.rapidapi_racing_usage (
  usage_date date primary key,
  calls integer not null default 0,
  updated_at timestamptz not null default now()
);

alter table public.rapidapi_racing_usage enable row level security;
-- No public policies: only the service role (Edge Functions) reads/writes this table.
