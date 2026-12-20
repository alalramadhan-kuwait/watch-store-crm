-- Leaving early, or finishing the day from home, asked for and approved in the
-- app instead of on WhatsApp. Two new request types on employee_requests:
--   'Early leave'      attendance_date = the day, proposed_clock_out = when they leave
--   'Finish from home' attendance_date = the day, proposed_clock_out = when the day ends (their shift end)
-- Once the owner approves and that time has passed, a still-open shift that day
-- is closed at the approved time, so the day is recorded without anyone chasing it.

alter table public.employee_requests drop constraint employee_requests_request_type_check;
alter table public.employee_requests add constraint employee_requests_request_type_check
  check (request_type = any (array['HR update','Attendance correction','Schedule change','Early leave','Finish from home']));

alter table public.employee_requests add constraint employee_requests_away_has_day_and_time
  check (request_type not in ('Early leave','Finish from home')
         or (attendance_date is not null and proposed_clock_out is not null));

-- Close open shifts covered by an approved early leave / finish-from-home whose time has come.
create or replace function public.apply_approved_early_leaves()
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare n integer;
begin
  with due as (
    select r.id as req_id, a.id as att_id, r.proposed_clock_out, r.request_type
      from employee_requests r
      join attendance_records a
        on a.user_id = r.user_id
       and a.clock_out is null
       and (a.clock_in at time zone 'Asia/Kuwait')::date = r.attendance_date
       and a.clock_in < r.proposed_clock_out
     where r.request_type in ('Early leave','Finish from home')
       and r.status = 'Approved'
       and r.applied_at is null
       and r.proposed_clock_out <= now()
  ), closed as (
    update attendance_records a
       set clock_out = d.proposed_clock_out,
           correction_reason = case d.request_type
             when 'Early leave' then '[early leave approved] left at '
             else '[finished from home, approved] day ends at ' end
             || to_char(d.proposed_clock_out at time zone 'Asia/Kuwait', 'HH24:MI')
      from due d
     where a.id = d.att_id
    returning d.req_id
  )
  update employee_requests r
     set applied_at = now(), applied_by = coalesce(r.final_decided_by, r.applied_by)
   where r.id in (select req_id from closed);
  get diagnostics n = row_count;
  return n;
end $$;

revoke all on function public.apply_approved_early_leaves() from public, anon, authenticated;

-- Apply straight away when the approval lands after the time already passed.
create or replace function public.trg_emp_req_apply_away()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if new.request_type in ('Early leave','Finish from home')
     and new.status = 'Approved' and old.status is distinct from 'Approved'
     and new.proposed_clock_out <= now() then
    perform public.apply_approved_early_leaves();
  end if;
  return null;
end $$;

drop trigger if exists emp_req_apply_away on public.employee_requests;
create trigger emp_req_apply_away
  after update of status on public.employee_requests
  for each row execute function public.trg_emp_req_apply_away();

-- And for approvals given in advance, close the day when the time arrives.
select cron.schedule('apply-approved-early-leaves', '*/15 * * * *',
  $c$select public.apply_approved_early_leaves()$c$);

-- Time away in a month, for the request form and the approver.
-- Runs as the caller, so it only ever counts requests they are allowed to read.
create or replace function public.time_away_month(p_employee uuid, p_day date default current_date)
returns json
language sql
stable
security invoker
set search_path = public
as $$
  with m as (
    select r.request_type, r.status, r.attendance_date,
           (r.proposed_clock_out at time zone 'Asia/Kuwait')::time as at_time,
           coalesce(
             (select s.shift_end from schedule_on(r.employee_id, r.attendance_date) s limit 1),
             (select nullif(st.work_end_time::text, '')::time from settings st limit 1),
             time '17:00') as shift_end
      from employee_requests r
     where r.employee_id = p_employee
       and r.request_type in ('Early leave','Finish from home')
       and r.status in ('Approved','Pending')
       and date_trunc('month', r.attendance_date) = date_trunc('month', p_day)
  )
  select json_build_object(
    'early_count', count(*) filter (where request_type = 'Early leave' and status = 'Approved'),
    'early_minutes', coalesce(sum(greatest(0, extract(epoch from (shift_end - at_time)) / 60))
                       filter (where request_type = 'Early leave' and status = 'Approved'), 0)::int,
    'home_count', count(*) filter (where request_type = 'Finish from home' and status = 'Approved'),
    'pending', count(*) filter (where status = 'Pending'))
  from m
$$;

grant execute on function public.time_away_month(uuid, date) to authenticated;
