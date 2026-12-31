-- "clock-out 18:17" did not say what it was. A request's line is now a sentence:
-- "asked to correct clock-out to 18:17 · Wed 30 Dec".
create or replace function public.request_headline(p_source text, p_id uuid)
returns text
language sql
stable security definer
set search_path to 'public', 'pg_temp'
as $function$
  select 'asked to ' || x.what || coalesce(' · ' || to_char(x.d1, 'Dy FMDD Mon')
           || case when x.d2 > x.d1 then ' to ' || to_char(x.d2, 'Dy FMDD Mon') else '' end, '')
    from (
      select case r.request_type
               when 'Attendance correction' then 'correct ' || coalesce(nullif(concat_ws(' and ',
                 'clock-in to '  || to_char(r.proposed_clock_in  at time zone 'Asia/Kuwait', 'HH24:MI'),
                 'clock-out to ' || to_char(r.proposed_clock_out at time zone 'Asia/Kuwait', 'HH24:MI')), ''),
                 'attendance')
               when 'Early leave' then 'leave early at ' || to_char(r.proposed_clock_out at time zone 'Asia/Kuwait', 'HH24:MI')
               when 'Finish from home' then 'finish the day from home'
               when 'Schedule change' then 'change working hours'
               when 'Leave change' then 'change leave dates'
               when 'Leave cancellation' then 'cancel a leave'
               else 'update HR details' end as what,
             case when r.request_type = 'Leave cancellation' then l.leave_start
                  else coalesce(r.attendance_date, r.proposed_from) end as d1,
             case when r.request_type = 'Leave cancellation' then l.leave_end
                  when r.request_type = 'Leave change' then r.proposed_until end as d2
        from employee_requests r
        left join leave_records l on l.id = r.leave_record_id
       where p_source = 'employee_requests' and r.id = p_id
      union all
      select case coalesce(l.leave_type, '')
               when '' then 'take leave'
               when 'WFH' then 'work from home'
               when 'Work trip' then 'go on a work trip'
               else 'take ' || lower(l.leave_type) || ' leave' end,
             l.leave_start, l.leave_end
        from leave_records l
       where p_source = 'leave_records' and l.id = p_id
    ) x
$function$;

-- The employee's own answer reads "Approved: you asked to ...".
do $do$
declare def text; out text;
begin
  def := pg_get_functiondef('public.trg_emp_req_notify()'::regprocedure);
  out := replace(def, $$new.status || ': ' || what$$, $$new.status || ': you ' || what$$);
  if out = def then raise exception 'trg_emp_req_notify: nothing to change'; end if;
  execute out;
  def := pg_get_functiondef('public.trg_leave_notify()'::regprocedure);
  out := replace(def, $$new.approval_status || ': ' || what$$, $$new.approval_status || ': you ' || what$$);
  if out = def then raise exception 'trg_leave_notify: nothing to change'; end if;
  execute out;
end $do$;

-- The notices already there, in the same words.
update public.notifications n
   set title = coalesce(v.employee_name, 'An employee') || ': ' || public.request_headline(v.source, v.id)
  from public.v_requests v
 where n.record_id = v.id::text
   and n.event_type in ('req_new','leave_new','req_stage','req_reminder','req_withdrawn');

update public.notifications n
   set title = split_part(n.dedupe_key, ':', 3) || ': you ' || public.request_headline(v.source, v.id)
  from public.v_requests v
 where n.record_id = case v.source when 'leave_records' then 'lv-' else 'rq-' end || v.id
   and n.event_type in ('req_decided','leave_decided')
   and split_part(n.dedupe_key, ':', 3) in ('Approved','Rejected');
