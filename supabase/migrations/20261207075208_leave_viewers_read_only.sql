-- The owner asked that Eman (Operations Coordinator, HQ manager) sees every employee's leave,
-- including the shops', read-only. Approval stays with each workplace's manager (manager_scopes);
-- this only adds a SELECT path, never UPDATE.
create table if not exists public.leave_viewers (
  user_id uuid primary key references public.profiles(id) on delete cascade,
  note text,
  added_at timestamptz not null default now()
);
alter table public.leave_viewers enable row level security;

drop policy if exists leave_viewers_admin on public.leave_viewers;
create policy leave_viewers_admin on public.leave_viewers
  for all using (public.get_my_role() = 'admin') with check (public.get_my_role() = 'admin');
drop policy if exists leave_viewers_self on public.leave_viewers;
create policy leave_viewers_self on public.leave_viewers
  for select using (user_id = (select auth.uid()));

insert into public.leave_viewers (user_id, note)
select p.id, 'Operations Coordinator: sees all leave, read-only (owner, 7 Dec 2026)'
  from public.profiles p where p.full_name = 'Eman Salman'
on conflict (user_id) do nothing;

drop policy if exists lv_read_viewers on public.leave_records;
create policy lv_read_viewers on public.leave_records
  for select using (exists (select 1 from public.leave_viewers v where v.user_id = (select auth.uid())));
