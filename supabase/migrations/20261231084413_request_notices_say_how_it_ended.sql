-- A finished request's notice says how it ended ("Approved"), not that it is still waiting,
-- and the notices written before today get the same who / what / which day title.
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
     set delivered_at = coalesce(n.delivered_at, now()),
         body = v.status
    from v_requests v
   where p_stage = 'nobody'
     and v.id = p_id
     and n.record_id = p_id::text
     and n.event_type in ('req_new','leave_new','req_stage','req_reminder');
$function$;

update public.notifications n
   set title = coalesce(v.employee_name, 'An employee') || ': ' || public.request_headline(v.source, v.id),
       body  = case when n.event_type = 'req_withdrawn' then 'Request withdrawn. Nothing to do.'
                    when v.stage_owner = 'nobody' then v.status else n.body end
  from public.v_requests v
 where n.record_id = v.id::text
   and n.event_type in ('req_new','leave_new','req_stage','req_reminder','req_withdrawn')
   and public.request_headline(v.source, v.id) is not null;

update public.notifications n
   set title = split_part(n.dedupe_key, ':', 3) || ': ' || public.request_headline(v.source, v.id),
       body  = 'Your request was ' || lower(split_part(n.dedupe_key, ':', 3)) || '.'
  from public.v_requests v
 where n.record_id = case v.source when 'leave_records' then 'lv-' else 'rq-' end || v.id
   and n.event_type in ('req_decided','leave_decided')
   and n.title in ('Request Approved','Request Rejected','Leave Approved','Leave Rejected')
   and split_part(n.dedupe_key, ':', 3) in ('Approved','Rejected')
   and public.request_headline(v.source, v.id) is not null;
