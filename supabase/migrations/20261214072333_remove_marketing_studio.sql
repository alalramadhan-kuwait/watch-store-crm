-- Marketing Studio (campaigns in the Inbox, phase 1 of 2026-10-09) removed: never used (0 campaigns, events, files,
-- notifications since it shipped). Owner's decision, 2026-12-14. The Meta ads pages and marketing_campaign_brands()
-- are a separate feature and stay. Removes its daily job, notification types, storage rules and empty bucket,
-- functions and tables (only the 4 default objective settings rows held data).
select cron.unschedule('marketing-campaign-daily');

delete from public.notification_settings where event_type in
  ('campaign_review', 'campaign_changes', 'campaign_approved', 'campaign_published', 'campaign_overdue', 'campaign_review_waiting');

drop policy if exists campaign_files_read on storage.objects;
drop policy if exists campaign_files_upload on storage.objects;

-- functions taking a campaign row, then the tables (their row rules use mkt_can_see), then the rest
drop function if exists public.mkt_allowed(public.marketing_campaigns, text);
drop function if exists public.mkt_assignee_user(public.marketing_campaigns);
drop function if exists public.mkt_next_actions(public.marketing_campaigns);
drop function if exists public.mkt_sync_task(public.marketing_campaigns);
drop function if exists public.campaign_act(uuid, text, jsonb);
drop function if exists public.campaign_create(jsonb);
drop function if exists public.campaign_daily();
drop function if exists public.campaign_detail(uuid);
drop function if exists public.campaign_form_options(text, text, text);
drop function if exists public.campaign_list();

drop table if exists public.marketing_campaign_results;
drop table if exists public.marketing_campaign_files;
drop table if exists public.marketing_campaign_events;
drop table if exists public.marketing_campaigns;
drop table if exists public.marketing_objective_settings;

drop function if exists public.mkt_append_only();
drop function if exists public.mkt_can_see(uuid);
drop function if exists public.mkt_can_upload(uuid);
drop function if exists public.mkt_is_owner();
drop function if exists public.mkt_kuwait_today();
drop function if exists public.mkt_log(uuid, text, text, text, text, text, jsonb);
drop function if exists public.mkt_my_employee_ids();
drop function if exists public.mkt_name(uuid);
drop function if exists public.mkt_path_campaign(text);
drop function if exists public.mkt_product_arrival(text, timestamp with time zone);
drop function if exists public.mkt_product_misfit(text, numeric, text, text, date);
drop function if exists public.mkt_products(text, text, text[]);
