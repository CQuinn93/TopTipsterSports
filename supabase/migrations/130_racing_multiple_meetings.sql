-- Racing: a competition can include several meetings (courses), including on the same date.
-- Selections stay one row per (competition, user, date), so all of a date's meetings share
-- one deadline: 1 hour before the earliest first race. Existing competitions are unaffected.

-- 1) Several courses per competition (reverses 017)
alter table public.competition_courses
  drop constraint if exists competition_courses_one_per_competition;
alter table public.competition_courses
  drop constraint if exists competition_courses_competition_id_course_key;
alter table public.competition_courses
  add constraint competition_courses_competition_id_course_key unique (competition_id, course);

-- 2) Create competition: keep every course passed in (otherwise as 107)
create or replace function public.admin_create_competition(
  p_code text,
  p_name text,
  p_festival_start_date date,
  p_festival_end_date date,
  p_selection_open_utc time default '10:00'::time,
  p_selection_close_minutes_before_first_race int default 60,
  p_access_code text default null,
  p_courses text[] default array['Newcastle']
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_id uuid;
  v_code char(6);
  v_course text;
  v_admin uuid;
  v_display text;
  v_check jsonb;
  v_max_participants int;
begin
  v_admin := public.tablet_code_admin_user_id(p_code);
  if v_admin is null then
    return jsonb_build_object('success', false, 'error', 'unauthorized');
  end if;

  v_check := public.subscription_check_can_create(v_admin, 'racing');
  if not (v_check->>'ok')::boolean then
    return jsonb_build_object('success', false, 'error', v_check->>'error', 'details', v_check);
  end if;
  v_max_participants := (v_check->>'max_participants_per_competition')::int;

  if trim(p_name) is null or trim(p_name) = '' then
    return jsonb_build_object('success', false, 'error', 'name_required');
  end if;
  p_courses := array(select c from unnest(p_courses) c where trim(c) <> '');
  if cardinality(p_courses) = 0 then
    p_courses := array['Newcastle'];
  end if;
  v_code := case when p_access_code is null or trim(p_access_code) = '' then null else trim(p_access_code)::char(6) end;
  insert into public.competitions (
    name,
    festival_start_date,
    festival_end_date,
    selection_open_utc,
    selection_close_minutes_before_first_race,
    access_code,
    created_by_user_id,
    sport_category,
    max_participants
  ) values (
    trim(p_name),
    p_festival_start_date,
    p_festival_end_date,
    coalesce(p_selection_open_utc, '10:00'::time),
    coalesce(p_selection_close_minutes_before_first_race, 60),
    v_code,
    v_admin,
    'racing',
    v_max_participants
  )
  returning id into v_id;

  foreach v_course in array p_courses loop
    insert into public.competition_courses (competition_id, course)
    values (v_id, trim(v_course))
    on conflict (competition_id, course) do nothing;
  end loop;

  select coalesce(nullif(trim(username), ''), 'Admin')
  into v_display
  from public.profiles
  where id = v_admin;

  insert into public.competition_participants (competition_id, user_id, display_name)
  values (v_id, v_admin, coalesce(v_display, 'Admin'))
  on conflict (competition_id, user_id) do nothing;

  return jsonb_build_object('success', true, 'id', v_id, 'max_participants', v_max_participants);
end;
$$;

-- 3) Shared deadline for a competition's race date
create or replace function public.racing_day_deadline(p_competition_id uuid, p_race_date date)
returns timestamptz
language sql
stable
set search_path = public
as $$
  select min(rd.first_race_utc) - interval '1 hour'
  from public.competition_race_days crd
  join public.race_days rd on rd.id = crd.race_day_id
  where crd.competition_id = p_competition_id
    and rd.race_date = p_race_date;
$$;

-- 4) Lock trigger: earliest first race of the date (otherwise as 030)
create or replace function public.check_selections_not_locked()
returns trigger
language plpgsql
as $$
declare
  v_first_race_utc timestamptz;
  v_deadline timestamptz;
begin
  if current_setting('app.allow_backfill', true) = 'true' then
    return new;
  end if;

  if tg_op = 'UPDATE' and old.locked_at is not null then
    raise exception 'Selections are locked - you locked them in early'
      using errcode = 'check_violation';
  end if;

  select min(rd.first_race_utc) into v_first_race_utc
  from public.race_days rd
  join public.competition_race_days crd on crd.race_day_id = rd.id
  where crd.competition_id = new.competition_id
    and rd.race_date = new.race_date;

  if v_first_race_utc is null then
    return new;
  end if;

  v_deadline := v_first_race_utc - interval '1 hour';
  if now() >= v_deadline then
    if tg_op = 'INSERT' or (tg_op = 'UPDATE' and new.selections is distinct from old.selections) then
      raise exception 'Selections are locked - less than 1 hour until the first race of the day'
        using errcode = 'check_violation';
    end if;
  end if;

  return new;
end;
$$;

-- 5) Early lock-in: earliest first race of the date (otherwise as 039)
create or replace function public.lock_selections(
  p_competition_id uuid,
  p_race_date date
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_first_race_utc timestamptz;
  v_deadline timestamptz;
  v_locked_at timestamptz;
begin
  select min(rd.first_race_utc) into v_first_race_utc
  from public.race_days rd
  join public.competition_race_days crd on crd.race_day_id = rd.id
  where crd.competition_id = p_competition_id
    and rd.race_date = p_race_date;

  if v_first_race_utc is null then
    return jsonb_build_object('success', false, 'error', 'race_day_not_found');
  end if;

  v_deadline := v_first_race_utc - interval '1 hour';
  if now() >= v_deadline then
    return jsonb_build_object('success', false, 'error', 'deadline_passed');
  end if;

  select locked_at into v_locked_at
  from public.daily_selections
  where competition_id = p_competition_id
    and race_date = p_race_date
    and user_id = auth.uid()
  limit 1;

  if not found then
    return jsonb_build_object('success', false, 'error', 'selection_not_found');
  end if;

  if v_locked_at is not null then
    return jsonb_build_object('success', false, 'error', 'already_locked');
  end if;

  update public.daily_selections
  set locked_at = now(), updated_at = now()
  where competition_id = p_competition_id
    and race_date = p_race_date
    and user_id = auth.uid();

  return jsonb_build_object('success', true);
end;
$$;

grant execute on function public.lock_selections(uuid, date) to authenticated;

-- 6) FAV backfill: a competition's later meetings are filled once its shared deadline passes
create or replace function public.backfill_fav_selections_for_today()
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  rd record;
  r record;
  v_race_ids text[];
  v_comp_id uuid;
  v_user_id uuid;
  v_race_date date;
  v_current jsonb;
  v_new jsonb;
  v_fav jsonb := '{"runnerId":"FAV","runnerName":"FAV","oddsDecimal":0}'::jsonb;
  v_changed boolean;
  v_updated int;
  v_race_id text;
begin
  perform set_config('app.allow_backfill', 'true', true);

  for rd in
    select d.id, d.race_date, d.first_race_utc,
      (d.first_race_utc - interval '1 hour') <= now() as own_deadline_passed
    from public.race_days d
    where coalesce(d.is_backfilled, false) = false
      and (
        (d.first_race_utc - interval '1 hour') <= now()
        or exists (
          select 1 from public.competition_race_days crd
          where crd.race_day_id = d.id
            and public.racing_day_deadline(crd.competition_id, d.race_date) <= now()
        )
      )
  loop
    select array_agg(api_race_id) into v_race_ids
    from public.races
    where race_day_id = rd.id and api_race_id is not null and api_race_id <> '';

    if v_race_ids is null or array_length(v_race_ids, 1) is null then
      if rd.own_deadline_passed then
        update public.race_days set is_backfilled = true, backfilled_at = now() where id = rd.id;
      end if;
      continue;
    end if;

    v_race_date := rd.race_date;
    v_updated := 0;

    for r in
      select distinct crd.competition_id, cp.user_id
      from public.competition_race_days crd
      join public.competition_participants cp on cp.competition_id = crd.competition_id
      where crd.race_day_id = rd.id
        and public.racing_day_deadline(crd.competition_id, rd.race_date) <= now()
    loop
      v_comp_id := r.competition_id;
      v_user_id := r.user_id;

      select coalesce(selections, '{}'::jsonb) into v_current
      from public.daily_selections
      where competition_id = v_comp_id and user_id = v_user_id and race_date = v_race_date;

      v_new := coalesce(v_current, '{}'::jsonb);
      v_changed := false;

      foreach v_race_id in array v_race_ids loop
        if not (v_new ? v_race_id) then
          v_new := v_new || jsonb_build_object(v_race_id, v_fav);
          v_changed := true;
        end if;
      end loop;

      if v_changed then
        insert into public.daily_selections (competition_id, user_id, race_date, selections, updated_at)
        values (v_comp_id, v_user_id, v_race_date, v_new, now())
        on conflict (competition_id, user_id, race_date)
        do update set selections = excluded.selections, updated_at = excluded.updated_at;
        v_updated := v_updated + 1;
      end if;
    end loop;

    -- Until this meeting's own deadline, other competitions using it may still be open.
    if rd.own_deadline_passed then
      update public.race_days set is_backfilled = true, backfilled_at = now() where id = rd.id;
    end if;
    if v_updated > 0 then
      raise notice 'backfill_fav: race_day % (%) - % selection row(s) backfilled', rd.race_date, rd.id, v_updated;
    end if;
  end loop;

  perform set_config('app.allow_backfill', '', true);
end;
$$;
