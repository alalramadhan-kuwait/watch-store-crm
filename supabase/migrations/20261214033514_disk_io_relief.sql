-- Disk IO relief (Supabase warned the project was depleting its Disk IO budget, 2026-12-14).
-- 1. The stock analyst is not in use: its hourly cache rebuild (the heaviest writer in the database) is stopped.
--    stock_analyst_metrics_cache keeps its last rows; world_snapshot and the marketing forms still read them.
-- 2. notify-flush still runs every 30 s, but calls the edge function only when a notification is due, so the
--    empty runs no longer write an HTTP request and its stored reply twice a minute. The function already
--    returned at once when nothing was due, so delivery is unchanged.
select cron.unschedule('stock-analyst-cache');

create index if not exists notifications_due_idx on public.notifications (send_after) where delivered_at is null;

select cron.schedule('notify-flush', '30 seconds', $$
  select net.http_post(
    url := 'https://ttshgrujnycapugrmyxs.supabase.co/functions/v1/notify-flush',
    headers := jsonb_build_object('Content-Type','application/json','x-notify-key',(select value from app_config where id='notify_key')),
    body := '{}'::jsonb
  )
  where exists (select 1 from public.notifications where delivered_at is null and send_after <= now());
$$);
