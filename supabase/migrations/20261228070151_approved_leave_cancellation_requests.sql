-- Cancelling an approved leave is a request to an owner too (TK Online and DSR).
-- The leave stays approved until an owner agrees. A pending leave is still
-- withdrawn directly, and owners still cancel directly.

alter table public.employee_requests drop constraint if exists employee_requests_request_type_check;
alter table public.employee_requests add constraint employee_requests_request_type_check
  check (request_type = any (array['HR update','Attendance correction','Schedule change','Early leave',
                                   'Finish from home','Leave change','Leave cancellation']));
alter table public.employee_requests add constraint employee_requests_leave_cancellation_names_the_leave
  check (request_type <> 'Leave cancellation' or leave_record_id is not null);

create or replace function public.request_leave_cancellation(p_leave_id uuid, p_note text default null)
returns text language plpgsql security definer set search_path = public as $$
declare lv leave_records; emp employees; caller text := get_my_role();
begin
  if auth.uid() is null then raise exception 'Sign in first'; end if;
  select * into lv from leave_records where id = p_leave_id;
  if not found then raise exception 'That leave was not found'; end if;
  select * into emp from employees where id = lv.employee_id;
  if not (emp.user_id = auth.uid() or caller in ('admin', 'hr')
          or (caller = 'manager' and request_in_my_scope(lv.employee_id))) then
    raise exception 'You can ask to cancel only your own leave or the leave of people you manage';
  end if;
  if lv.approval_status <> 'Approved' then raise exception 'This leave is not approved, so it can be withdrawn directly'; end if;
  if exists (select 1 from employee_requests where leave_record_id = p_leave_id
              and request_type in ('Leave change', 'Leave cancellation') and status = 'Pending') then
    raise exception 'A request about this leave is already waiting for an owner';
  end if;
  if caller = 'admin' then
    update leave_records set approval_status = 'Cancelled' where id = p_leave_id;
    return 'applied';
  end if;
  insert into employee_requests (user_id, employee_id, request_type, status, details, leave_record_id)
  values (coalesce(emp.user_id, auth.uid()), lv.employee_id, 'Leave cancellation', 'Pending',
          coalesce(nullif(btrim(p_note), ''), 'Cancel ' || coalesce(lv.leave_type, 'leave') || ' leave '
                   || lv.leave_start || ' to ' || lv.leave_end),
          p_leave_id);
  return 'requested';
end $$;
revoke all on function public.request_leave_cancellation(uuid, text) from public, anon;
grant execute on function public.request_leave_cancellation(uuid, text) to authenticated;

-- A change and a cancellation of the same leave cannot wait side by side.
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
              and request_type in ('Leave change', 'Leave cancellation') and status = 'Pending') then
    raise exception 'A request about this leave is already waiting for an owner';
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

-- Straight to the owners, as a leave change.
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
  if tg_op = 'INSERT' and new.request_type in ('Leave change', 'Leave cancellation') then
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

-- An owner's approval cancels the leave in the same transaction.
create or replace function public.trg_emp_req_apply_leave_change()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if new.status = 'Approved' and old.status is distinct from 'Approved' then
    if new.request_type = 'Leave change' then
      update leave_records set leave_start = new.proposed_from, leave_end = new.proposed_until,
             days = leave_working_days(new.proposed_from, new.proposed_until)
       where id = new.leave_record_id and approval_status = 'Approved';
      update employee_requests set applied_at = now(), applied_by = auth.uid() where id = new.id;
    elsif new.request_type = 'Leave cancellation' then
      update leave_records set approval_status = 'Cancelled'
       where id = new.leave_record_id and approval_status = 'Approved';
      update employee_requests set applied_at = now(), applied_by = auth.uid() where id = new.id;
    end if;
  end if;
  return null;
end $$;
