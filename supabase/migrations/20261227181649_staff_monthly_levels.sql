-- Monthly points for the shop staff's levels (Sales → Closer → Dealmaker → Sales Legend).
-- Points: browsing visitor 1 (at most 10 a day per person), lost opportunity with a reason 3,
-- new follow-up 5, follow-up contacted by its promised call-back date 5 (once per follow-up a day),
-- follow-up that became a sale 10. Names are the roster names (employees.dsr_staff_name).
-- An owner or manager sees everyone; anyone else only their own rows; the shared shop login nobody.
create or replace function public.staff_points(p_from date, p_to date)
returns table(month date, staff text, points int, browsing int, lost int, interested int, contacted int, converted int)
language sql stable security definer set search_path = public as $$
  with me as (
    select get_my_role() role,
           (select e.dsr_staff_name from employees e where e.user_id = auth.uid() and e.dsr_staff_name is not null limit 1) name
  ),
  rng as (select greatest(p_from, p_to - 731) f, p_to t),
  c as (
    select x.* from cases x, rng where not x.deleted and x.date_logged between rng.f and rng.t
  ),
  contacts as (
    -- "due YYYY-MM-DD" is written on each contact from DSR 3.11.0; earlier contacts carry no
    -- due date and are counted as on time.
    select x.staff, ((a->>'timestamp')::timestamptz at time zone 'Asia/Kuwait')::date d,
           bool_or(substring(a->>'note' from 'due ([0-9]{4}-[0-9]{2}-[0-9]{2})') is null
                   or ((a->>'timestamp')::timestamptz at time zone 'Asia/Kuwait')::date
                      <= substring(a->>'note' from 'due ([0-9]{4}-[0-9]{2}-[0-9]{2})')::date) on_time
      from cases x, jsonb_array_elements(x.audit_log) a
     where x.case_type = 'Follow-up' and not x.deleted and a->>'action' = 'contacted'
     group by x.id, x.staff, 2
  ),
  wins as (
    -- a follow-up counts once, on the first day it turned into a sale
    select f.staff, min(w.d) d from cases f
      join (
        select s.linked_case_id cid, null::uuid fid, s.date_logged d from cases s
         where s.case_type = 'Sale' and not s.deleted and s.linked_case_id is not null
        union all
        select null, k.case_id, (k.answered_at at time zone 'Asia/Kuwait')::date from follow_up_sale_checks k where k.bought
      ) w on (w.cid = f.case_id or w.fid = f.id)
     where f.case_type = 'Follow-up' and not f.deleted
     group by f.id, f.staff
  ),
  ev as (
    select staff, d, kind, n from (
      select staff, date_logged d, 'browsing' kind, least(10, sum(coalesce(visitor_count, 1)))::int n
        from c where case_type = 'No Interaction' group by staff, date_logged
      union all select staff, date_logged, 'lost', 3 from c where case_type = 'Lost Sale' and nullif(trim(lost_reason), '') is not null
      union all select staff, date_logged, 'interested', 5 from c where case_type = 'Follow-up'
      union all select staff, d, 'contacted', 5 from contacts where on_time
      union all select staff, d, 'converted', 10 from wins
    ) e, rng where e.d between rng.f and rng.t and e.staff is not null
  )
  select date_trunc('month', d)::date, ev.staff, sum(n)::int,
         coalesce(sum(n) filter (where kind = 'browsing'), 0)::int,
         coalesce(sum(n) filter (where kind = 'lost'), 0)::int,
         coalesce(sum(n) filter (where kind = 'interested'), 0)::int,
         coalesce(sum(n) filter (where kind = 'contacted'), 0)::int,
         coalesce(sum(n) filter (where kind = 'converted'), 0)::int
    from ev, me
   where me.role in ('admin', 'manager') or (me.name is not null and ev.staff = me.name)
   group by 1, 2;
$$;

comment on function public.staff_points(date, date) is
  'Monthly level points per roster name. Owners and managers see everyone; anyone else only themselves.';
revoke all on function public.staff_points(date, date) from public, anon;
grant execute on function public.staff_points(date, date) to authenticated;
