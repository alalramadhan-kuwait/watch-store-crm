-- Brand cards and reorder: count only completed sales (TK Online 4.2.0, same feature as
-- 20261218172013_brand_cards_and_reorder).
--
-- 20261218172013 counted every status lightspeed_sale_counts() treats as a sale, which
-- includes open on-account and lay-by sales. On the Expo register two open on-account
-- sales of 6 and 8 Dec carry 118 Dennison pieces (37.3k KD): stock sent out on account,
-- not shoppers buying. Counted as demand they more than doubled Dennison's 30 days
-- (92 -> 210 pcs) and every reorder quantity with it. Now only completed sales count
-- (state 'closed': CLOSED and the *_CLOSED statuses), net of returns. brand_stock()
-- is unchanged.

create or replace function public.brand_stock_products(p_shops_only boolean)
 returns table (
   product_id text, brand text, name text, sku text, product_type text, price numeric, cost numeric,
   stock numeric, u30 numeric, up30 numeric, u90 numeric, kd30 numeric, kdp30 numeric, kd90 numeric,
   sold30 int, sold90 int, last_sold date,
   u30_avenues numeric, u30_time_gallery numeric, u30_online numeric, u30_other numeric,
   on_order numeric, po_ids uuid[], po_oldest date)
 language sql
 stable security definer
 set search_path to 'public'
as $function$
  with t as (select kuwait_today() d),
  st as (
    select s.product_id, sum(s.stock_on_hand) q, max(s.price) price, min(s.name) name, min(s.sku) sku, min(s.brand) brand
      from lightspeed_stock s group by 1),
  sl as (
    select i.product_id, min(i.brand) brand, min(i.name) name, min(i.sku) sku,
           sum(i.quantity) filter (where s.sale_day > t.d - 30) u30,
           sum(i.quantity) filter (where s.sale_day <= t.d - 30 and s.sale_day > t.d - 60) up30,
           sum(i.quantity) u90,
           sum(i.price_total) filter (where s.sale_day > t.d - 30) kd30,
           sum(i.price_total) filter (where s.sale_day <= t.d - 30 and s.sale_day > t.d - 60) kdp30,
           sum(i.price_total) kd90,
           count(*) filter (where i.quantity > 0 and s.sale_day > t.d - 30)::int sold30,
           count(*) filter (where i.quantity > 0)::int sold90,
           max(s.sale_day) filter (where i.quantity > 0) last_sold,
           sum(i.quantity) filter (where s.sale_day > t.d - 30 and s.scope_code = 'avenues') u30_avenues,
           sum(i.quantity) filter (where s.sale_day > t.d - 30 and s.scope_code = 'time_gallery') u30_time_gallery,
           sum(i.quantity) filter (where s.sale_day > t.d - 30 and s.scope_code in ('online', 'whatsapp')) u30_online,
           sum(i.quantity) filter (where s.sale_day > t.d - 30
                                     and coalesce(s.scope_code, '') not in ('avenues', 'time_gallery', 'online', 'whatsapp')) u30_other
      from lightspeed_sale_items i
      join lightspeed_sales s on s.id = i.sale_id
      cross join t
     where s.state = 'closed' and s.sale_day > t.d - 90 and i.product_id is not null
       and (not p_shops_only
            or exists (select 1 from outlets o where o.code = s.scope_code and o.kind = 'physical'))
     group by 1),
  po as (
    select it.ls_product_id product_id, min(it.brand) brand, min(it.name) name, min(it.sku) sku,
           sum(greatest(it.ordered_qty - it.received_qty, 0)) on_order,
           array_agg(distinct p.id) po_ids, min(p.created_date) po_oldest
      from purchase_order_items it
      join purchase_orders p on p.id = it.po_id
     where p.merged_into is null and p.status in ('Ordered', 'Partially Received', 'Pending Approval')
       and it.ls_product_id is not null and it.ordered_qty > it.received_qty
     group by 1),
  ids as (select st.product_id from st union select sl.product_id from sl union select po.product_id from po),
  cost as (
    select c.product_id, avg(c.cost) filter (where c.cost > 0) cost from lightspeed_stock_cost c group by 1)
  select ids.product_id,
         coalesce(lp.brand, st.brand, sl.brand, po.brand),
         coalesce(st.name, lp.name, sl.name, po.name),
         coalesce(st.sku, lp.sku, sl.sku, po.sku),
         lp.product_type, st.price, cost.cost,
         coalesce(st.q, 0), coalesce(sl.u30, 0), coalesce(sl.up30, 0), coalesce(sl.u90, 0),
         coalesce(sl.kd30, 0), coalesce(sl.kdp30, 0), coalesce(sl.kd90, 0),
         coalesce(sl.sold30, 0), coalesce(sl.sold90, 0), sl.last_sold,
         coalesce(sl.u30_avenues, 0), coalesce(sl.u30_time_gallery, 0), coalesce(sl.u30_online, 0), coalesce(sl.u30_other, 0),
         coalesce(po.on_order, 0), coalesce(po.po_ids, '{}'), po.po_oldest
    from ids
    left join lightspeed_products lp on lp.product_id = ids.product_id
    left join st on st.product_id = ids.product_id
    left join sl on sl.product_id = ids.product_id
    left join po on po.product_id = ids.product_id
    left join cost on cost.product_id = ids.product_id
   where coalesce(lp.ownership, 'unknown') <> 'service'
     and coalesce(lp.brand, st.brand, sl.brand, po.brand) is not null
$function$;
revoke all on function public.brand_stock_products(boolean) from public, anon, authenticated;
grant execute on function public.brand_stock_products(boolean) to service_role;
