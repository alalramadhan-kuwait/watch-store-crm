-- Request notices that say who, what and which day, and clear themselves once the
-- request is finished; and a reminder to a person still clocked in after their shift.

-- 1. What a request asks for and for which day, in one line ("clock-out 18:00 · Wed 30 Dec").
create or replace function public.request_headline(p_source text, p_id uuid)
returns text
language sql
stable security definer
set search_path to 'public', 'pg_temp'
as $function$
  select x.what || coalesce(' · ' || to_char(x.d1, 'Dy FMDD Mon')
           || case when x.d2 > x.d1 then ' to ' || to_char(x.d2, 'Dy FMDD Mon') else '' end, '')
    from (
      select case r.request_type
               when 'Attendance correction' then coalesce(nullif(concat_ws(' and ',
                 'clock-in '  || to_char(r.proposed_clock_in  at time zone 'Asia/Kuwait', 'HH24:MI'),
                 'clock-out ' || to_char(r.proposed_clock_out at time zone 'Asia/Kuwait', 'HH24:MI')), ''),
                 'attendance correction')
               when 'Early leave' then 'leaving early at ' || to_char(r.proposed_clock_out at time zone 'Asia/Kuwait', 'HH24:MI')
               when 'Finish from home' then 'finishing the day from home'
               when 'Schedule change' then 'new working hours'
               when 'Leave change' then 'new leave dates'
               when 'Leave cancellation' then 'cancelling a leave'
               else r.request_type end as what,
             case when r.request_type = 'Leave cancellation' then l.leave_start
                  else coalesce(r.attendance_date, r.proposed_from) end as d1,
             case when r.request_type = 'Leave cancellation' then l.leave_end
                  when r.request_type = 'Leave change' then r.proposed_until end as d2
        from employee_requests r
        left join leave_records l on l.id = r.leave_record_id
       where p_source = 'employee_requests' and r.id = p_id
      union all
      select case coalesce(l.leave_type, '')
               when '' then 'leave'
               when 'WFH' then 'work from home'
               when 'Work trip' then 'work trip'
               else lower(l.leave_type) || ' leave' end,
             l.leave_start, l.leave_end
        from leave_records l
       where p_source = 'leave_records' and l.id = p_id
    ) x
$function$;
revoke all on function public.request_headline(text, uuid) from public, anon, authenticated;
grant execute on function public.request_headline(text, uuid) to service_role;

create or replace function public.trg_emp_req_notify()
returns trigger
language plpgsql
security definer
set search_path to 'public'
as $function$
declare
  who text := coalesce(
    (select full_name from employees where id = new.employee_id),
    (select full_name from profiles  where id = new.user_id),
    'An employee');
  site text := coalesce(
    (select location from employees where id = new.employee_id),
    (select e.location from employees e where e.user_id = new.user_id));
  what text := coalesce(request_headline('employee_requests', new.id), 'request');
begin
  if tg_op = 'INSERT' then
    perform notify_event('req_new', who || ': ' || what,
      'New request, waiting for a decision.',
      '#/inbox?focus=' || new.id, array['admin','manager','hr'], null, auth.uid(),
      'req_new:' || new.id, site);
    return null;
  end if;

  if new.status is distinct from old.status and new.status = 'Withdrawn' then
    perform notify_event('req_withdrawn', who || ': ' || what,
      'Request withdrawn. Nothing to do.',
      '#/inbox?focus=' || new.id, array['admin','manager','hr'], null, auth.uid(),
      'req_withdrawn:' || new.id, site);
    return null;
  end if;

  if new.manager_status is distinct from old.manager_status
     and new.manager_status = 'Approved' and new.status = 'Pending' then
    perform notify_event('req_stage', who || ': ' || what,
      'Approved by the store manager. Waiting for your approval.',
      '#/inbox?focus=' || new.id, array['admin'], null, auth.uid(),
      'req_stage:' || new.id, site);
    return null;
  end if;

  if new.status is distinct from old.status and new.status in ('Approved','Rejected') then
    perform notify_event('req_decided', new.status || ': ' || what,
      coalesce('Reply: ' || nullif(btrim(new.manager_remarks), ''),
               'Your request was ' || lower(new.status) || '.'),
      '#/me?req=rq-' || new.id, null, new.user_id, auth.uid(),
      'req_decided:' || new.id || ':' || new.status, site);
  end if;
  return null;
end $function$;

create or replace function public.trg_leave_notify()
returns trigger
language plpgsql
security definer
set search_path to 'public'
as $function$
declare
  who text := coalesce((select full_name from employees where id = new.employee_id), 'An employee');
  whose_uid uuid := (select user_id from employees where id = new.employee_id);
  site text := (select location from employees where id = new.employee_id);
  what text := coalesce(request_headline('leave_records', new.id), 'leave');
begin
  if tg_op = 'INSERT' and new.approval_status = 'Pending' then
    perform notify_event('leave_new', who || ': ' || what,
      'New request, waiting for a decision.',
      '#/inbox?focus=' || new.id, array['admin','manager','hr'], null, auth.uid(),
      'leave_new:' || new.id, site);
    return null;
  end if;

  if tg_op = 'UPDATE' then
    if new.approval_status is distinct from old.approval_status
       and new.approval_status in ('Cancelled','Withdrawn') then
      perform notify_event('req_withdrawn', who || ': ' || what,
        'Request withdrawn. Nothing to do.',
        '#/inbox?focus=' || new.id, array['admin','manager','hr'], null, auth.uid(),
        'req_withdrawn:' || new.id, site);
      return null;
    end if;

    if new.manager_status is distinct from old.manager_status
       and new.manager_status = 'Approved' and new.approval_status = 'Pending' then
      perform notify_event('req_stage', who || ': ' || what,
        'Approved by the store manager. Waiting for your approval.',
        '#/inbox?focus=' || new.id, array['admin'], null, auth.uid(),
        'req_stage:' || new.id, site);
      return null;
    end if;

    if new.approval_status is distinct from old.approval_status
       and new.approval_status in ('Approved','Rejected') then
      perform notify_event('leave_decided', new.approval_status || ': ' || what,
        'Your request was ' || lower(new.approval_status) || '.',
        '#/me?req=lv-' || new.id, null, whose_uid, auth.uid(),
        'leave_decided:' || new.id || ':' || new.approval_status, site);
    end if;
  end if;
  return null;
end $function$;

create or replace function public.remind_request(p_source text, p_request_id uuid, p_automatic boolean default false)
returns text
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $function$
declare
  r record;
  cooldown interval := case when p_automatic then interval '24 hours' else interval '4 hours' end;
  last_at timestamptz;
begin
  if not p_automatic and coalesce(get_my_role(),'') not in ('admin','hr','manager') then
    raise exception 'Only an approver can send a reminder';
  end if;

  select * into r from v_requests where source = p_source and id = p_request_id;
  if not found then return 'That request no longer exists.'; end if;
  if r.stage_owner = 'nobody' then return 'That request is already settled.'; end if;

  select max(sent_at) into last_at from request_reminders
   where source = p_source and request_id = p_request_id;
  if last_at is not null and now() - last_at < cooldown then
    return 'A reminder went out ' || to_char(now() - last_at, 'HH24"h" MI"m"') || ' ago. Give it a little longer.';
  end if;

  perform notify_event(
    'req_reminder',
    coalesce(r.employee_name,'An employee') || ': ' || coalesce(request_headline(p_source, p_request_id), lower(r.kind)),
    'Still waiting for your decision after ' || round(r.hours_pending)::text || ' hours.',
    '#/inbox?focus=' || r.id,
    null,
    case when r.stage_owner = 'manager' then r.first_approver_id else null end,
    null,
    'req_reminder:' || r.id || ':' || to_char(now(), 'YYYYMMDDHH24'),
    r.outlet);

  insert into request_reminders (source, request_id, sent_by, automatic)
  values (p_source, p_request_id, case when p_automatic then null else auth.uid() end, p_automatic);
  return null;
end $function$;

-- 2. A notice that asks for a decision is read once there is no decision left to make:
--    for everyone when the request is finished, and for the managers when it has moved
--    on to the owner. The employee's own "approved / rejected" notice is not touched.
create or replace function public.settle_request_notices(p_id uuid, p_stage text)
returns void
language sql
security definer
set search_path to 'public', 'pg_temp'
as $function$
  insert into notification_reads (user_id, notification_id)
  select p.id, n.id
    from notifications n
    join profiles p on p.id = n.person_user_id or p.role = any(n.audience_roles)
   where n.record_id = p_id::text
     and n.event_type in ('req_new','leave_new','req_stage','req_reminder')
     and (p_stage = 'nobody' or (p_stage = 'owner' and p.role <> 'admin'))
  on conflict do nothing;

  -- Still held by quiet hours: do not wake a phone in the morning about a finished request.
  update notifications n
     set delivered_at = now()
   where p_stage = 'nobody'
     and n.record_id = p_id::text
     and n.event_type in ('req_new','leave_new','req_stage','req_reminder')
     and n.delivered_at is null;
$function$;
revoke all on function public.settle_request_notices(uuid, text) from public, anon, authenticated;
grant execute on function public.settle_request_notices(uuid, text) to service_role;

create or replace function public.trg_request_notices_settle()
returns trigger
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $function$
declare
  v_new jsonb := to_jsonb(new);
  v_old jsonb := to_jsonb(old);
  v_stage text := stage_owner(coalesce(v_new->>'approval_status', v_new->>'status'), v_new->>'manager_status');
begin
  if v_stage is distinct from stage_owner(coalesce(v_old->>'approval_status', v_old->>'status'), v_old->>'manager_status') then
    perform settle_request_notices(new.id, v_stage);
  end if;
  return null;
exception when others then
  -- a notice must never be the reason a decision could not be saved
  raise warning 'request notices not settled: %', sqlerrm;
  return null;
end $function$;
revoke all on function public.trg_request_notices_settle() from public, anon, authenticated;

create or replace trigger request_notices_settle after update on public.employee_requests
  for each row execute function public.trg_request_notices_settle();
create or replace trigger request_notices_settle after update on public.leave_records
  for each row execute function public.trg_request_notices_settle();

-- Requests finished before today.
select public.settle_request_notices(v.id, 'nobody') from public.v_requests v where v.stage_owner = 'nobody';

-- 3. Still clocked in after the shift: one reminder, to that person only.
insert into public.notification_settings
  (event_type, label, category, enabled, person_target, audience_roles, sort, shop_floor, outlet_scoped, home_app)
values ('att_clock_out', 'Still clocked in after the shift → employee', 'Attendance', true, true, null, 73, true, false, 'dsr')
on conflict (event_type) do nothing;

-- Same function; the clock-out reminder joins the events that quiet hours do not hold:
-- a shift ending at 22:00 needs it at 22:30, not the next morning.
create or replace function public.notify_event(p_event text, p_title text, p_body text, p_url text, p_roles text[], p_person uuid, p_exclude uuid, p_dedupe text, p_outlet text default null::text)
returns void
language plpgsql
security definer
set search_path to 'public'
as $function$
declare
  s notification_settings; cfg notification_config;
  roles text[]; kh timestamp; h int;
  is_batch boolean := p_event like 'po_%';
  is_realtime boolean := p_event in ('att_in','att_out','att_clock_out');
  in_hours boolean; v_send timestamptz; v_local timestamp; v_rec text;
  v_id uuid := gen_random_uuid(); batch_sec int;
begin
  if p_dedupe is not null and exists (
    select 1 from notifications where dedupe_key = p_dedupe
     and created_at > now() - interval '10 minutes') then return; end if;

  select * into s from notification_settings where event_type = p_event;
  if found and not s.enabled then return; end if;
  if found and s.audience_roles is not null and p_person is null
    then roles := s.audience_roles; else roles := p_roles; end if;

  select * into cfg from notification_config where id = 1;
  kh := now() at time zone 'Asia/Kuwait'; h := extract(hour from kh);
  in_hours := is_realtime or (not cfg.quiet_enabled) or (h >= cfg.working_start and h < cfg.working_end);
  batch_sec := case when is_batch and cfg.bulk_summary_enabled then cfg.batch_seconds else 0 end;

  if in_hours then
    v_send := now() + make_interval(secs => batch_sec);
  else
    if h < cfg.working_start then v_local := date_trunc('day', kh) + make_interval(hours => cfg.working_start);
    else v_local := date_trunc('day', kh) + interval '1 day' + make_interval(hours => cfg.working_start); end if;
    v_send := v_local at time zone 'Asia/Kuwait';
  end if;

  v_rec := coalesce((regexp_match(p_url,'focus=([^&]+)'))[1],
                    (regexp_match(p_url,'req=([^&]+)'))[1],
                    (regexp_match(p_url,'geo=([^&]+)'))[1]);
  p_url := p_url || (case when position('?' in p_url) > 0 then '&' else '?' end) || 'n=' || v_id::text;

  insert into notifications (id, event_type, title, body, url, audience_roles,
                             person_user_id, exclude_user, dedupe_key, send_after,
                             record_id, audience_outlet)
  values (v_id, p_event, p_title, p_body, p_url, roles, p_person, p_exclude,
          p_dedupe, v_send, v_rec, p_outlet);
exception when others then return;
end $function$;

-- Due 30 minutes after that day's shift end. Where the hours vary, or the person came in
-- outside their shift, 9 hours after clocking in. Nothing when the day's leaving time has
-- already been asked for or approved, and nothing once the record counts as abandoned.
create or replace function public.attendance_clock_out_reminders()
returns integer
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $function$
declare r record; n int := 0;
begin
  for r in
    select a.id, a.user_id, a.clock_in
      from attendance_records a
      cross join lateral (select (a.clock_in at time zone 'Asia/Kuwait')::date as day) d
      join lateral (select e.id from employees e
                     where e.user_id = a.user_id and e.status = 'Active' limit 1) e on true
      left join lateral schedule_on(e.id, d.day) s on true
      cross join lateral (
        select ((d.day + s.shift_end)
                 + case when s.shift_end <= s.shift_start then interval '1 day' else interval '0' end)
               at time zone 'Asia/Kuwait' as ends) t
     where a.clock_out is null
       and a.clock_in > now() - make_interval(hours => attendance_abandon_hours()::int)
       and now() >= case
             when t.ends is not null
              and (s.working_days is null or extract(dow from d.day)::int = any(s.working_days))
              and a.clock_in < t.ends - interval '2 hours'
             then t.ends + interval '30 minutes'
             else a.clock_in + interval '9 hours' end
       and not exists (select 1 from notifications x where x.dedupe_key = 'att_clock_out:' || a.id)
       and not exists (select 1 from employee_requests q
                        where q.user_id = a.user_id and q.attendance_date = d.day
                          and q.proposed_clock_out is not null
                          and q.status in ('Pending','Approved'))
  loop
    perform notify_event('att_clock_out', 'Did you forget to clock out?',
      'You are still clocked in since ' || to_char(r.clock_in at time zone 'Asia/Kuwait', 'FMHH12:MI AM')
        || '. If your shift is over, tap to clock out.',
      '#/me?focus=' || r.id, null, r.user_id, null, 'att_clock_out:' || r.id, null);
    n := n + 1;
  end loop;
  return n;
end $function$;
revoke all on function public.attendance_clock_out_reminders() from public, anon, authenticated;
grant execute on function public.attendance_clock_out_reminders() to service_role;

-- Once they clock out, the reminder is read.
create or replace function public.trg_attendance_notice_settle()
returns trigger
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $function$
begin
  insert into notification_reads (user_id, notification_id)
  select n.person_user_id, n.id from notifications n where n.dedupe_key = 'att_clock_out:' || new.id
  on conflict do nothing;
  update notifications set delivered_at = now()
   where dedupe_key = 'att_clock_out:' || new.id and delivered_at is null;
  return null;
exception when others then
  raise warning 'clock-out reminder not settled: %', sqlerrm;
  return null;
end $function$;
revoke all on function public.trg_attendance_notice_settle() from public, anon, authenticated;

create or replace trigger attendance_notice_settle after update on public.attendance_records
  for each row when (old.clock_out is null and new.clock_out is not null)
  execute function public.trg_attendance_notice_settle();

select cron.schedule('attendance-clock-out-reminders', '*/10 * * * *', 'select public.attendance_clock_out_reminders()');
