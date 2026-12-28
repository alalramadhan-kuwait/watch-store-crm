-- A change to an approved leave is a request to an owner (TK Online and DSR).
-- The approved dates stay in force until an owner approves the new ones, and
-- that applies to managers' own leave too. Owners (role admin) still edit
-- directly.

-- 1. The request kind.
alter table public.employee_requests
  add column if not exists leave_record_id uuid references public.leave_records(id) on delete cascade;
alter table public.employee_requests drop constraint if exists employee_requests_request_type_check;
alter table public.employee_requests add constraint employee_requests_request_type_check
  check (request_type = any (array['HR update','Attendance correction','Schedule change','Early leave','Finish from home','Leave change']));
alter table public.employee_requests add constraint employee_requests_leave_change_has_dates
  check (request_type <> 'Leave change' or (leave_record_id is not null and proposed_from is not null
         and proposed_until is not null and proposed_until >= proposed_from));
create index if not exists employee_requests_leave_record_idx
  on public.employee_requests (leave_record_id) where leave_record_id is not null;

-- 2. Working days the way the apps count them (kuwaitTime.workingDaysBetween): Fridays off.
create or replace function public.leave_working_days(p_start date, p_end date)
returns int language sql immutable set search_path = public as $$
  select count(*)::int from generate_series(p_start, p_end, interval '1 day') d
   where extract(isodow from d) <> 5
$$;

-- 3. Nobody but an owner moves an approved leave. Before this a manager could
--    edit one on the Leave page and it stayed Approved with nobody asked.
create or replace function public.leave_approved_dates_guard()
returns trigger language plpgsql set search_path = public as $$
begin
  if auth.uid() is not null and get_my_role() is distinct from 'admin'
     and old.approval_status = 'Approved'
     and (new.leave_start, new.leave_end, new.days, new.leave_type, new.employee_id)
         is distinct from (old.leave_start, old.leave_end, old.days, old.leave_type, old.employee_id) then
    raise exception 'This leave is already approved, so it changes only when an owner approves. Use "Change dates" to send the new dates as a request.';
  end if;
  return new;
end $$;
drop trigger if exists leave_approved_dates_guard on public.leave_records;
create trigger leave_approved_dates_guard before update on public.leave_records
  for each row execute function public.leave_approved_dates_guard();

-- 4. Asking. The employee for their own leave, a manager for people in their
--    scope, HR for anyone. An owner's ask is applied at once.
create or replace function public.request_leave_change(p_leave_id uuid, p_start date, p_end date, p_note text default null)
returns text language plpgsql security definer set search_path = public as $$
declare lv leave_records; emp employees; caller text := get_my_role();
begin
  if auth.uid() is null then raise exception 'Sign in first'; end if;
  select * into lv from leave_records where id = p_leave_id;
  if not found then raise exception 'That leave was not found'; end if;
  select * into emp from employees where id = lv.employee_id;
  if not (emp.user_id = auth.uid() or caller in ('admin', 'hr')
          or (caller = 'manager' and request_in_my_scope(lv.employee_id))) then
    raise exception 'You can ask to change only your own leave or the leave of people you manage';
  end if;
  if p_start is null or p_end is null or p_end < p_start then raise exception 'Pick a valid start and end date'; end if;
  if lv.approval_status <> 'Approved' then raise exception 'This leave is not approved yet, so its dates can be edited directly'; end if;
  if p_start = lv.leave_start and p_end = lv.leave_end then raise exception 'Those are already the dates of this leave'; end if;
  if exists (select 1 from employee_requests where leave_record_id = p_leave_id
              and request_type = 'Leave change' and status = 'Pending') then
    raise exception 'A change to this leave is already waiting for an owner';
  end if;
  if caller = 'admin' then
    update leave_records set leave_start = p_start, leave_end = p_end, days = leave_working_days(p_start, p_end)
     where id = p_leave_id;
    return 'applied';
  end if;
  insert into employee_requests (user_id, employee_id, request_type, status, details,
                                 proposed_from, proposed_until, leave_record_id)
  values (coalesce(emp.user_id, auth.uid()), lv.employee_id, 'Leave change', 'Pending',
          coalesce(nullif(btrim(p_note), ''), 'Change ' || coalesce(lv.leave_type, 'leave') || ' leave dates'),
          p_start, p_end, p_leave_id);
  return 'requested';
end $$;
revoke all on function public.request_leave_change(uuid, date, date, text) from public, anon;
grant execute on function public.request_leave_change(uuid, date, date, text) to authenticated;

-- 5. Straight to the owners: no store-manager step for a leave change.
create or replace function public.emp_request_two_step_guard()
returns trigger language plpgsql as $$
declare g record;
begin
  select * into g from workflow_guard(
    tg_op, new.employee_id, coalesce(old.user_id, new.user_id),
    case when tg_op = 'UPDATE' then old.manager_status end, new.manager_status,
    case when tg_op = 'UPDATE' then old.status end, new.status,
    new.override_reason);
  new.manager_status := g.o_manager;
  new.status         := g.o_final;
  if tg_op = 'INSERT' and new.request_type = 'Leave change' then
    new.manager_status := 'Not required';
  end if;
  if g.o_mgr_by is not null then new.manager_decided_by := g.o_mgr_by; new.manager_decided_at := g.o_mgr_at; end if;
  if g.o_fin_by is not null then new.final_decided_by := g.o_fin_by; new.final_decided_at := g.o_fin_at; end if;
  if g.o_ovr_by is not null then
    new.override_by := g.o_ovr_by; new.override_at := g.o_ovr_at; new.override_stage := g.o_ovr_stage;
  end if;
  if tg_op = 'INSERT' and auth.uid() is not null and new.user_id is distinct from auth.uid() then
    new.on_behalf_by := auth.uid();
  end if;
  if new.status = 'Withdrawn' and new.withdrawn_at is null then
    new.withdrawn_at := now();
  end if;
  return new;
end $$;

-- 6. Approving it moves the leave, in the same transaction, so "Approved"
--    never sits beside the old dates. Only an owner can give that approval.
create or replace function public.trg_emp_req_apply_leave_change()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if new.request_type = 'Leave change' and new.status = 'Approved' and old.status is distinct from 'Approved' then
    update leave_records set leave_start = new.proposed_from, leave_end = new.proposed_until,
           days = leave_working_days(new.proposed_from, new.proposed_until)
     where id = new.leave_record_id and approval_status = 'Approved';
    update employee_requests set applied_at = now(), applied_by = auth.uid() where id = new.id;
  end if;
  return null;
end $$;
drop trigger if exists emp_req_apply_leave_change on public.employee_requests;
create trigger emp_req_apply_leave_change after update on public.employee_requests
  for each row execute function public.trg_emp_req_apply_leave_change();

-- 7. The queue shows the dates in force beside the dates asked for.
create or replace view public.v_requests with (security_invoker = true) as
 SELECT q.source, q.id, q.kind, q.employee_id, q.employee_name, q.employee_user_id, q.outlet, q.details,
    CASE WHEN (POSITION((': '::text) IN (q.details)) > 0) THEN "left"(q.details, (POSITION((': '::text) IN (q.details)) - 1))
         ELSE q.details END AS reason,
    q.attendance_date, q.attendance_record_id, q.proposed_clock_in, q.proposed_clock_out, q.proposed_from, q.proposed_until,
    q.proposed_days, q.proposed_shift_start, q.proposed_shift_end,
    cur.clock_in AS current_clock_in, cur.clock_out AS current_clock_out, COALESCE(cur.shifts, 0) AS current_shifts,
    sch.shift_start AS current_shift_start, sch.shift_end AS current_shift_end, sch.working_days AS current_working_days,
    CASE WHEN (q.kind <> 'Attendance correction'::text) THEN false
         ELSE COALESCE((((q.proposed_clock_in IS NULL) OR (to_char((q.proposed_clock_in AT TIME ZONE 'Asia/Kuwait'::text), 'HH24:MI'::text) = to_char((cur.clock_in AT TIME ZONE 'Asia/Kuwait'::text), 'HH24:MI'::text)))
           AND ((q.proposed_clock_out IS NULL) OR (to_char((q.proposed_clock_out AT TIME ZONE 'Asia/Kuwait'::text), 'HH24:MI'::text) = to_char((cur.clock_out AT TIME ZONE 'Asia/Kuwait'::text), 'HH24:MI'::text)))), false)
    END AS changes_nothing,
    q.status, q.manager_status, stage_owner(q.status, q.manager_status) AS stage_owner,
    round((EXTRACT(epoch FROM (now() - q.submitted_at)) / 3600.0), 1) AS hours_pending,
    ((stage_owner(q.status, q.manager_status) <> 'nobody'::text) AND ((now() - q.submitted_at) > '24:00:00'::interval)) AS is_overdue,
    rem.last_at AS last_reminder_at, COALESCE(rem.n, 0) AS reminder_count,
    q.submitted_at, q.on_behalf_by, ob.full_name AS on_behalf_name,
    fa.manager_id AS first_approver_id, fa.full_name AS first_approver_name,
    q.manager_remarks, q.manager_decided_by, md.full_name AS manager_decided_name, q.manager_decided_at,
    q.final_decided_by, fd.full_name AS final_decided_name, q.final_decided_at, q.withdrawn_at,
    q.override_by, ov.full_name AS override_name, q.override_at, q.override_reason, q.override_stage,
    q.leave_record_id, lv.leave_start AS current_leave_start, lv.leave_end AS current_leave_end,
    lv.days AS current_leave_days, lv.leave_type AS current_leave_type
   FROM (((((((((( SELECT 'employee_requests'::text AS source, r.id, r.request_type AS kind, r.employee_id,
            e.full_name AS employee_name, r.user_id AS employee_user_id, e.location AS outlet, r.details,
            r.attendance_date, r.attendance_record_id, r.proposed_clock_in, r.proposed_clock_out,
            r.proposed_from, r.proposed_until, r.proposed_days, r.proposed_shift_start, r.proposed_shift_end,
            r.status, COALESCE(r.manager_status, 'Not required'::text) AS manager_status, r.created_at AS submitted_at,
            r.on_behalf_by, r.manager_remarks, r.manager_decided_by, r.manager_decided_at,
            r.final_decided_by, r.final_decided_at, r.withdrawn_at,
            r.override_by, r.override_at, r.override_reason, r.override_stage, r.leave_record_id
           FROM (employee_requests r LEFT JOIN employees e ON ((e.id = r.employee_id)))
        UNION ALL
         SELECT 'leave_records'::text, l.id, 'Leave'::text, l.employee_id, e.full_name, e.user_id, e.location,
            (((((COALESCE(l.leave_type, 'Leave'::text) || ' - '::text) || l.leave_start) || ' to '::text) || l.leave_end) || COALESCE((' - '::text || l.notes), ''::text)),
            NULL::date, NULL::uuid, NULL::timestamp with time zone, NULL::timestamp with time zone,
            l.leave_start, l.leave_end, NULL::smallint[], NULL::time without time zone, NULL::time without time zone,
            l.approval_status, COALESCE(l.manager_status, 'Not required'::text), l.created_at,
            l.on_behalf_by, NULL::text, l.manager_decided_by, l.manager_decided_at,
            l.final_decided_by, l.final_decided_at, l.withdrawn_at,
            l.override_by, l.override_at, l.override_reason, l.override_stage, NULL::uuid
           FROM (leave_records l LEFT JOIN employees e ON ((e.id = l.employee_id)))) q
     LEFT JOIN LATERAL attendance_on_day(q.employee_user_id, q.attendance_date) cur(clock_in, clock_out, shifts) ON (true))
     LEFT JOIN LATERAL schedule_on(q.employee_id, COALESCE(q.proposed_from, CURRENT_DATE)) sch(working_days, shift_start, shift_end, grace_minutes, dated) ON (true))
     LEFT JOIN LATERAL ( SELECT max(rr.sent_at) AS last_at, (count(*))::integer AS n
           FROM request_reminders rr WHERE ((rr.source = q.source) AND (rr.request_id = q.id))) rem ON (true))
     LEFT JOIN LATERAL ( SELECT ms.manager_id, pr.full_name FROM (manager_scopes ms JOIN profiles pr ON ((pr.id = ms.manager_id)))
          WHERE (ms.location = q.outlet) LIMIT 1) fa ON (true))
     LEFT JOIN profiles ob ON ((ob.id = q.on_behalf_by)))
     LEFT JOIN profiles md ON ((md.id = q.manager_decided_by)))
     LEFT JOIN profiles fd ON ((fd.id = q.final_decided_by)))
     LEFT JOIN profiles ov ON ((ov.id = q.override_by)))
     LEFT JOIN leave_records lv ON ((lv.id = q.leave_record_id)));
