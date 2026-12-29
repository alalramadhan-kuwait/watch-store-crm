-- Stock > Brands by action (TK 4.11.0). Each brand card gains what the page
-- needs to say what to do: models running out with nothing on order, cover
-- counting what is on order, stock that came in during the last 60 days
-- ("new", never called slow or overlooked), stock with no sale in 90 days
-- leaving new stock out, consignment pieces, and a group:
--   order      a model that sold 3+ in 30 days has 2 or fewer left and nothing
--              on order to cover it, or stock + on order covers < 8 weeks;
--   overlooked stock (not all new) and no sale at all in 90 days;
--   slow       40%+ of the stock value (retail) had no sale in 90 days, or
--              stock (new left out) + on order covers > 26 weeks, or no sale
--              in 30 days with older stock;
--   good       none of these.
-- A brand in order can also be slow (both actions shown). New = the product
-- was created in Lightspeed, or last received on a PO, in the last 60 days.
create or replace function public.brand_stock(p_brand text default null::text)
 returns jsonb
 language plpgsql
 stable security definer
 set search_path to 'public'
as $function$
declare
  v_role text := get_my_role();
  v_owner boolean := coalesce(get_my_role() = 'admin', false) or is_owner();
  v_shops boolean := coalesce(get_my_role(), '') in ('sales', 'staff');
  v_today date := kuwait_today();
  res jsonb;
begin
  if auth.uid() is null then raise exception 'not signed in' using errcode = '42501'; end if;

  with rcv as materialized (
    select it.ls_product_id product_id,
           max(coalesce((po.ls_received_at at time zone 'Asia/Kuwait')::date, po.created_date)) last_rcv
      from purchase_order_items it join purchase_orders po on po.id = it.po_id
     where it.received_qty > 0 and po.merged_into is null
     group by 1),
  p as materialized (
    select x.*,
           case when x.product_type in ('Watches', 'Consignment Watches', 'Pre-owned Watches') then 'watches'
                when x.product_type = 'Straps' then 'straps'
                when x.product_type in ('Accessories', 'Consignment Accessories', 'Pre-Owned Accessories') then 'acc'
                else 'other' end kind,
           coalesce(lp.ownership, 'unknown') own,
           coalesce(greatest((lp.ls_created_at at time zone 'Asia/Kuwait')::date, rcv.last_rcv) >= v_today - 60, false) is_new
      from brand_stock_products(v_shops) x
      left join lightspeed_products lp on lp.product_id = x.product_id
      left join rcv on rcv.product_id = x.product_id
     where p_brand is null or x.brand = p_brand),
  b as (
    select p.brand,
           sum(greatest(stock, 0)) stock_pcs,
           round(sum(greatest(stock, 0) * coalesce(price, 0)), 3) stock_kd,
           sum(u30) sold30, round(sum(kd30), 3) kd30,
           sum(up30) sold_prev30, round(sum(kdp30), 3) kd_prev30,
           sum(u90) sold90,
           sum(-least(stock, 0)) oversold_pcs,
           count(*) filter (where stock < 0) oversold_models,
           count(*) filter (where stock < 0 and on_order > 0) oversold_on_order,
           count(*) filter (where u30 >= 3 and stock <= 2) running_out,
           count(*) filter (where u30 >= 3 and stock <= 2 and stock + on_order <= 2) run_need,
           count(*) filter (where u30 >= 3 and stock <= 2 and on_order > 0) run_on_order,
           coalesce(sum(greatest(stock, 0)) filter (where kind = 'watches'), 0) t_watches,
           coalesce(sum(greatest(stock, 0)) filter (where kind = 'straps'), 0) t_straps,
           coalesce(sum(greatest(stock, 0)) filter (where kind = 'acc'), 0) t_acc,
           coalesce(sum(greatest(stock, 0)) filter (where kind = 'other'), 0) t_other,
           coalesce(sum(stock) filter (where stock > 0 and sold90 = 0), 0) dead_pcs,
           coalesce(round(sum(stock * coalesce(price, 0)) filter (where stock > 0 and sold90 = 0), 3), 0) dead_kd,
           coalesce(sum(stock) filter (where stock > 0 and sold90 = 0 and not is_new), 0) dead_old_pcs,
           coalesce(round(sum(stock * coalesce(price, 0)) filter (where stock > 0 and sold90 = 0 and not is_new), 3), 0) dead_old_kd,
           coalesce(sum(greatest(stock, 0)) filter (where is_new), 0) new_pcs,
           coalesce(sum(greatest(stock, 0)) filter (where own = 'consignment'), 0) consign_pcs,
           sum(on_order) on_order_pcs
      from p group by p.brand),
  cards0 as (
    select b.*, l.logo_url,
           case when b.sold30 > 0 then round(b.stock_pcs / (b.sold30 / 4.3), 1) end cover_weeks,
           case when b.sold30 > 0 then round((b.stock_pcs + b.on_order_pcs) / (b.sold30 / 4.3), 1) end cover_all,
           case when b.sold30 > 0 then round((b.stock_pcs - b.new_pcs + b.on_order_pcs) / (b.sold30 / 4.3), 1) end cover_old
      from b left join brand_logos l on l.brand = b.brand
     where b.stock_pcs > 0 or b.sold30 > 0 or b.oversold_pcs > 0),
  cards1 as (
    select c.*,
           (c.run_need > 0 or (c.cover_all is not null and c.cover_all < 8)) is_order,
           (c.stock_pcs > 0 and c.sold90 = 0 and c.new_pcs < c.stock_pcs) is_overlooked,
           ((c.stock_kd > 0 and c.dead_old_kd >= 0.4 * c.stock_kd)
             or coalesce(c.cover_old, 0) > 26
             or (c.sold30 = 0 and c.stock_pcs > c.new_pcs)) is_slow
      from cards0 c),
  cards as (
    select c.*,
           case when c.is_order then 'order' when c.is_overlooked then 'overlooked'
                when c.is_slow then 'slow' else 'good' end grp
      from cards1 c),
  lead as (select coalesce((select weeks from brand_lead_times where brand = p_brand), 8) w),
  r as (
    select p.*, greatest(greatest(p.u30, 0) / 4.3, greatest(p.u90, 0) / 13.0) rate, p.stock + p.on_order avail
      from p
     where p.stock <> 0 or p.sold90 > 0 or p.on_order > 0),
  v as (
    select r.*,
           case when r.sold30 = 0 then 'wait'
                when r.avail < r.rate * lead.w then 'now'
                when r.avail < r.rate * 12 then 'soon'
                else 'enough' end verdict,
           greatest(ceil(r.rate * greatest(12, lead.w) - r.avail), 0) need,
           case when r.rate > 0 then round(r.avail / r.rate, 1) end weeks_left
      from r, lead)
  select jsonb_build_object(
    'as_of', (select max(synced_at) from lightspeed_stock),
    'sales_through', (select max(sale_date) from lightspeed_sales),
    'today', v_today,
    'shops_only', v_shops,
    'is_owner', v_owner,
    'cards', coalesce((select jsonb_agg(to_jsonb(c) order by c.kd30 desc, c.stock_kd desc, c.brand) from cards c), '[]'))
  || case when p_brand is null then '{}'::jsonb else jsonb_build_object(
    'brand', p_brand,
    'lead_weeks', (select w from lead),
    'lead_set', exists (select 1 from brand_lead_times where brand = p_brand),
    'can_edit_lead', coalesce(v_role = 'admin', false),
    'margin30', case when v_owner then (
        select round(100 * (1 - sum(u30 * cost) / nullif(sum(kd30), 0)), 1)
          from p where cost is not null and u30 > 0) end,
    'channels', jsonb_build_object(
        'online', (select coalesce(sum(u30_online), 0) from p), 'avenues', (select coalesce(sum(u30_avenues), 0) from p),
        'time_gallery', (select coalesce(sum(u30_time_gallery), 0) from p), 'other', (select coalesce(sum(u30_other), 0) from p)),
    'running_out', coalesce((select jsonb_agg(jsonb_build_object('product_id', product_id, 'name', name, 'sku', sku,
                               'sold30', u30, 'stock', stock, 'on_order', on_order) order by stock, u30 desc)
                               from p where u30 >= 3 and stock <= 2), '[]'),
    'top90', coalesce((select jsonb_agg(x order by x.sold90 desc) from (
               select product_id, name, sku, u90 sold90 from p where u90 > 0 order by u90 desc, kd90 desc limit 3) x), '[]'),
    'on_order', jsonb_build_object(
        'pcs', (select coalesce(sum(on_order), 0) from p),
        'pos', (select count(distinct x) from p, unnest(po_ids) x),
        'oldest', (select min(po_oldest) from p),
        'old_pcs', (select coalesce(sum(on_order), 0) from p where po_oldest < v_today - 90)),
    'lost90', (select count(*) from cases c
                where c.case_type = 'Lost Sale' and not c.deleted and c.date_logged > v_today - 90
                  and tk_name_key(c.brand) = tk_name_key(p_brand)),
    'reorder', coalesce((select jsonb_agg(jsonb_build_object(
                  'product_id', v.product_id, 'name', v.name, 'sku', v.sku, 'image_url', ph.image_url,
                  'sold30', v.u30, 'sold90', v.u90, 'stock', v.stock, 'on_order', v.on_order,
                  'rate', round(v.rate, 2), 'weeks_left', v.weeks_left, 'verdict', v.verdict,
                  'qty', case when v.verdict in ('now', 'soon') and v.need > 0 then v.need end)
                order by case v.verdict when 'now' then 0 when 'soon' then 1 when 'enough' then 2 else 3 end,
                         case when v.verdict in ('now', 'soon') then v.need else 0 end desc, v.u30 desc, v.stock desc, v.name)
                from v left join product_photos ph on ph.product_id = v.product_id), '[]')) end
  into res;
  return res;
end $function$;
