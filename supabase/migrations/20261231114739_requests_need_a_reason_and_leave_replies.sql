-- A reason has to say something, and a reply to a leave request is kept.
create or replace function public.is_reason(p_text text)
returns boolean
language sql
immutable
set search_path to 'public', 'pg_temp'
as $function$
  select length(w) >= 3 and w <> repeat(left(w, 1), length(w))
    from (select lower(regexp_replace(coalesce(p_text, ''), '[^[:alpha:]]', '', 'g')) as w) x
$function$;

create or replace function public.employee_request_needs_reason()
returns trigger
language plpgsql
set search_path to 'public', 'pg_temp'
as $function$
begin
  if new.request_type in ('Attendance correction', 'Early leave', 'Finish from home', 'Schedule change')
     and not is_reason(case when new.request_type <> 'Schedule change' and position(': ' in new.details) > 0
                            then substr(new.details, position(': ' in new.details) + 2)
                            else new.details end) then
    raise exception 'Write what happened, in a few words. A dot is not a reason.' using errcode = 'P0001';
  end if;
  return new;
end $function$;

drop trigger if exists employee_request_reason_new on public.employee_requests;
create trigger employee_request_reason_new before insert on public.employee_requests
  for each row execute function public.employee_request_needs_reason();
drop trigger if exists employee_request_reason_edit on public.employee_requests;
create trigger employee_request_reason_edit before update of details on public.employee_requests
  for each row when (new.details is distinct from old.details)
  execute function public.employee_request_needs_reason();

alter table public.leave_records add column if not exists manager_remarks text;

do $do$
declare def text; out text;
begin
  def := pg_get_viewdef('public.v_requests'::regclass, true);
  out := regexp_replace(def, 'l\.on_behalf_by,\s+NULL::text AS text,', 'l.on_behalf_by, l.manager_remarks,');
  if out = def then raise exception 'v_requests: nothing to change'; end if;
  execute 'create or replace view public.v_requests with (security_invoker = true) as ' || out;

  def := pg_get_functiondef('public.trg_leave_notify()'::regprocedure);
  out := replace(def, $$        'Your request was ' || lower(new.approval_status) || '.',$$,
    $$        coalesce('Reply: ' || nullif(btrim(new.manager_remarks), ''),
                 'Your request was ' || lower(new.approval_status) || '.'),$$);
  if out = def then raise exception 'trg_leave_notify: nothing to change'; end if;
  execute out;
end $do$;
