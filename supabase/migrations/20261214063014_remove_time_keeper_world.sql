-- Time Keeper World removed (owner's decision, 2026-12-14). It was switched off in the app on 18 Nov (3.24.2).
-- Removes: the daily job, the receiving triggers it put on purchase_orders / purchase_order_items, the public
-- world_* RPCs, and the whole `world` schema with its data (brand values, receipt log, mall places, events).
-- The marketing studio's new-arrival date no longer has the receipt log as a middle step: Lightspeed's receiving
-- time, else the product's creation date (labelled as an estimate), as before.
select cron.unschedule('world-mall-daily');

drop trigger if exists world_line_received on public.purchase_order_items;
drop trigger if exists world_line_first_seen on public.purchase_order_items;
drop trigger if exists world_po_received on public.purchase_orders;
drop trigger if exists world_po_first_seen on public.purchase_orders;

create or replace function public.mkt_product_arrival(p_product text, p_created timestamp with time zone)
 returns table(arrived_on date, arrival_basis text)
 language sql stable security definer
 set search_path to 'public'
as $function$
  with ls as (
    select min(po.ls_received_at) at time zone 'Asia/Kuwait' t
      from purchase_order_items i join purchase_orders po on po.id = i.po_id
     where i.ls_product_id = p_product and i.received_qty > 0 and po.ls_received_at is not null
  )
  select case when (select t from ls) is not null then (select t from ls)::date
              else (p_created at time zone 'Asia/Kuwait')::date end,
         case when (select t from ls) is not null then 'lightspeed_receiving'
              when p_created is not null then 'estimated_from_creation' end
$function$;

drop function if exists public.world_guard() cascade;
drop function if exists public.world_mall();
drop function if exists public.world_mall_act(text, jsonb);
drop function if exists public.world_mission_act(text, text, date, text, text);
drop function if exists public.world_mission_history(text);
drop function if exists public.world_po_detail(uuid);
drop function if exists public.world_po_expected();
drop function if exists public.world_po_expected_set(uuid, date, text);
drop function if exists public.world_po_search(text, text, text, text, date, date, integer, integer);
drop function if exists public.world_po_status_log();
drop function if exists public.world_snapshot(text);

drop schema world cascade;
