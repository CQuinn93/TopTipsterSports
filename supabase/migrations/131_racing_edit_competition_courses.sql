-- Racing: let the organiser (or Owner) change a competition's courses after it is created.
-- Requires 130 (several courses per competition, racing_day_deadline).

-- When a meeting is added to a day that is still open, early lock-ins for that day are undone
-- so those players can pick the new races instead of being given FAV.
create or replace function public.racing_unlock_day_on_meeting_added()
returns trigger
language plpgsql
set search_path = public
as $$
declare
  v_date date;
begin
  -- Only for trusted writers (admin RPC, import script), never a direct client insert.
  if current_user in ('anon', 'authenticated') then
    return null;
  end if;

  select race_date into v_date from public.race_days where id = new.race_day_id;
  if public.racing_day_deadline(new.competition_id, v_date) > now() then
    perform set_config('app.allow_backfill', 'true', true);
    update public.daily_selections
    set locked_at = null, updated_at = now()
    where competition_id = new.competition_id
      and race_date = v_date
      and locked_at is not null;
    perform set_config('app.allow_backfill', '', true);
  end if;
  return null;
end;
$$;

drop trigger if exists racing_unlock_day_on_meeting_added on public.competition_race_days;
create trigger racing_unlock_day_on_meeting_added
  after insert on public.competition_race_days
  for each row execute function public.racing_unlock_day_on_meeting_added();

create or replace function public.racing_set_competition_courses(
  p_competition_id uuid,
  p_courses text[]
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_comp record;
  v_courses text[];
  v_removed text[];
  v_started text;
  v_day record;
begin
  if auth.uid() is null then
    return jsonb_build_object('success', false, 'error', 'not_authenticated');
  end if;
  if not public.racing_can_manage_competition(p_competition_id) then
    return jsonb_build_object('success', false, 'error', 'unauthorized');
  end if;

  select id, festival_start_date, festival_end_date into v_comp
  from public.competitions
  where id = p_competition_id
  for update;
  if not found then
    return jsonb_build_object('success', false, 'error', 'invalid_competition');
  end if;

  v_courses := array(
    select distinct trim(c) from unnest(p_courses) c where trim(c) <> ''
  );
  if cardinality(v_courses) = 0 then
    return jsonb_build_object('success', false, 'error', 'course_required');
  end if;

  v_removed := array(
    select course from public.competition_courses
    where competition_id = p_competition_id and course <> all (v_courses)
  );

  -- A meeting whose picks have closed counts towards the scores, so it has to stay.
  select rd.course into v_started
  from public.competition_race_days crd
  join public.race_days rd on rd.id = crd.race_day_id
  where crd.competition_id = p_competition_id
    and rd.course = any (v_removed)
    and public.racing_day_deadline(p_competition_id, rd.race_date) <= now()
  limit 1;
  if v_started is not null then
    return jsonb_build_object('success', false, 'error', 'meeting_started', 'course', v_started);
  end if;

  -- Removed courses: drop their picks, then the links.
  perform set_config('app.allow_backfill', 'true', true);
  for v_day in
    select rd.id, rd.race_date,
      array(
        select r.api_race_id from public.races r
        where r.race_day_id = rd.id and r.api_race_id is not null
      ) as race_ids
    from public.competition_race_days crd
    join public.race_days rd on rd.id = crd.race_day_id
    where crd.competition_id = p_competition_id
      and rd.course = any (v_removed)
  loop
    update public.daily_selections
    set selections = selections - v_day.race_ids, updated_at = now()
    where competition_id = p_competition_id
      and race_date = v_day.race_date
      and selections ?| v_day.race_ids;
    delete from public.competition_race_days
    where competition_id = p_competition_id and race_day_id = v_day.id;
  end loop;
  perform set_config('app.allow_backfill', '', true);

  delete from public.competition_courses
  where competition_id = p_competition_id and course = any (v_removed);

  insert into public.competition_courses (competition_id, course)
  select p_competition_id, c from unnest(v_courses) c
  on conflict (competition_id, course) do nothing;

  -- Link meetings already loaded for other competitions, but only where picks can still be made.
  -- Anything not loaded yet is linked by the nightly import.
  insert into public.competition_race_days (competition_id, race_day_id)
  select p_competition_id, rd.id
  from public.race_days rd
  where rd.course = any (v_courses)
    and rd.race_date between v_comp.festival_start_date and v_comp.festival_end_date
    and rd.first_race_utc - interval '1 hour' > now()
    and coalesce(public.racing_day_deadline(p_competition_id, rd.race_date) > now(), true)
  on conflict (competition_id, race_day_id) do nothing;

  return jsonb_build_object('success', true, 'courses', to_jsonb(v_courses));
end;
$$;

revoke all on function public.racing_set_competition_courses(uuid, text[]) from public;
grant execute on function public.racing_set_competition_courses(uuid, text[]) to authenticated;
