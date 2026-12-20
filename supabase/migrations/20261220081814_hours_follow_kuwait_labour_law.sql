-- Hours and leave follow Kuwait Labour Law No. 6/2010 and the owner's rules
-- (see src/shared/labourLaw.ts):
--  1. Head office works Sunday to Thursday (40 h/week). The HQ schedules said
--     Saturday too, which nobody works (0 Saturdays in 120 days for three of
--     four; Eman 7 of 66 days), so Saturday comes off them.
--  2. The scoreboard counts approved paid leave only on scheduled working days
--     (never Friday), and stops counting sick days past the 45th of the year,
--     which Art. 69 leaves unpaid.

update public.employee_schedules s
   set working_days = array[0,1,2,3,4]::smallint[]
  from public.employees e
 where e.id = s.employee_id
   and e.location = 'Timekeeper HQ'
   and s.effective_to is null
   and s.working_days = array[0,1,2,3,4,6]::smallint[];

CREATE OR REPLACE FUNCTION public.employee_scoreboard(since timestamp with time zone)
 RETURNS TABLE(user_id uuid, days_present integer, late_count integer, full_days integer, overtime_days integer, short_days integer, active_days integer, views integer, created integer, updated integer)
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  since_k date := (since at time zone 'Asia/Kuwait')::date;
  year_start date := date_trunc('year', (since at time zone 'Asia/Kuwait'))::date;
  today_k date := (now() at time zone 'Asia/Kuwait')::date;
begin
  if get_my_role() not in ('admin','manager') then
    raise exception 'not authorized';
  end if;
  return query
  with att as (
    select a.user_id,
      count(distinct (a.clock_in at time zone 'Asia/Kuwait')::date)::int as days_present,
      count(*) filter (where a.is_late and not a.justified)::int as late_count
    from attendance_records a where a.clock_in >= since group by a.user_id
  ), day_hours as (
    select a.user_id, (a.clock_in at time zone 'Asia/Kuwait')::date as d,
      sum(extract(epoch from (a.clock_out - a.clock_in)) / 3600.0) as h
    from attendance_records a
    where a.clock_in >= since and a.clock_out is not null
    group by a.user_id, (a.clock_in at time zone 'Asia/Kuwait')::date
  ), shift as (
    select day_hours.user_id,
      count(*) filter (where h >= 7.9)::int as full_days,
      count(*) filter (where h > 8.1667)::int as overtime_days,
      count(*) filter (where h < 6)::int as short_days
    from day_hours group by day_hours.user_id
  ), leave_day as (
    -- each approved leave day on a scheduled working day, never a Friday (Art. 66),
    -- from the start of the year so sick days can be numbered (Art. 69)
    select distinct on (e.user_id, g.d::date)
      e.user_id, g.d::date as d, coalesce(lr.leave_type, 'Annual') as kind
    from leave_records lr
    join employees e on e.id = lr.employee_id and e.user_id is not null
    cross join lateral generate_series(
      greatest(lr.leave_start, year_start), least(lr.leave_end, today_k), interval '1 day') g(d)
    left join lateral schedule_on(lr.employee_id, g.d::date) sch on true
    where lr.approval_status = 'Approved'
      and extract(dow from g.d) <> 5
      and (sch.working_days is null or extract(dow from g.d)::smallint = any (sch.working_days))
    order by e.user_id, g.d::date, lr.created_at
  ), numbered as (
    select ld.*,
      case when ld.kind = 'Sick' then row_number() over (
        partition by ld.user_id, extract(year from ld.d), ld.kind = 'Sick' order by ld.d) end as sick_nth
    from leave_day ld
  ), lv as (
    -- paid leave (Annual, paid Sick, Work trip) = full present day; WFH = present only
    select n.user_id,
      count(*) filter (where n.d >= since_k and n.kind <> 'WFH' and coalesce(n.sick_nth, 0) <= 45)::int as paid_days,
      count(*) filter (where n.d >= since_k and n.kind = 'WFH')::int as wfh_days
    from numbered n group by n.user_id
  ), act as (
    select ua.user_id,
      count(distinct (ua.occurred_at at time zone 'Asia/Kuwait')::date)::int as active_days,
      count(*)::int as views
    from user_activity ua where ua.occurred_at >= since group by ua.user_id
  ), ed as (
    select al.changed_by as user_id,
      count(*) filter (where al.action='INSERT')::int as created,
      count(*) filter (where al.action='UPDATE')::int as updated
    from audit_log al where al.changed_at >= since and al.changed_by is not null group by al.changed_by
  )
  select p.id,
    coalesce(att.days_present,0) + coalesce(lv.paid_days,0) + coalesce(lv.wfh_days,0),
    coalesce(att.late_count,0),
    coalesce(shift.full_days,0) + coalesce(lv.paid_days,0),
    coalesce(shift.overtime_days,0), coalesce(shift.short_days,0),
    coalesce(act.active_days,0), coalesce(act.views,0),
    coalesce(ed.created,0), coalesce(ed.updated,0)
  from profiles p
  left join att on att.user_id = p.id
  left join shift on shift.user_id = p.id
  left join lv on lv.user_id = p.id
  left join act on act.user_id = p.id
  left join ed on ed.user_id = p.id;
end $function$;
