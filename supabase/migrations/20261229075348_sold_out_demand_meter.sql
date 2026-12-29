-- How fast a sold-out watch went, for the Reorder tab (TK Online 4.7.0).
-- For each watch of the brand that is sold out across all outlets (net stock
-- 0 or below) and sold in the last year: its last delivery, the days from that
-- delivery to its last sale, and those days per piece. Up to 7 days a piece is
-- strong, up to 30 medium, over 30 slow; a delivery mostly sold before it
-- arrived is strong. Only closed sales count. Arrival is
-- purchase_orders.ls_received_at; where that is empty (mostly before October
-- 2026) the PO's created_date stands in and the row says it is approximate.
-- A watch with no Shopify photo gets the photo of the Shopify product whose
-- name its own name starts with, marked as similar.
create or replace function public.sold_out_demand(p_brand text)
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare
  v_shops boolean := coalesce(get_my_role(), '') in ('sales', 'staff');
  v_today date := kuwait_today();
  res jsonb;
begin
  if auth.uid() is null then raise exception 'not signed in' using errcode = '42501'; end if;

  with p as materialized (
    select x.product_id, x.name, x.sku, x.stock, x.on_order, x.u90
      from brand_stock_products(v_shops) x
     where x.brand = p_brand and x.stock <= 0
       and x.product_type in ('Watches', 'Consignment Watches', 'Pre-owned Watches')),
  sales as materialized (
    select i.product_id, s.sale_day d, sum(i.quantity) q
      from lightspeed_sale_items i join lightspeed_sales s on s.id = i.sale_id
     where s.state = 'closed' and i.product_id in (select product_id from p)
     group by 1, 2),
  live as (
    select p.* from p
     where exists (select 1 from sales s where s.product_id = p.product_id and s.q > 0 and s.d > v_today - 365)),
  deliveries as (
    select it.ls_product_id product_id, po.id po_id,
           coalesce((po.ls_received_at at time zone 'Asia/Kuwait')::date, po.created_date) arrived,
           bool_or(po.ls_received_at is null) approx, sum(it.received_qty) pcs
      from purchase_order_items it join purchase_orders po on po.id = it.po_id
     where po.merged_into is null and it.received_qty > 0
       and it.ls_product_id in (select product_id from live)
     group by 1, 2, 3),
  ranked as (
    select d.*, row_number() over (partition by product_id order by arrived desc) rn,
           lead(arrived) over (partition by product_id order by arrived desc) prev_arrived
      from deliveries d),
  m as (
    select l.*, b.arrived, b.approx, b.pcs,
           (select max(s.d) from sales s where s.product_id = l.product_id and s.q > 0) last_sale,
           -- sold in the weeks before it came, since the delivery before it
           (select coalesce(sum(s.q), 0) from sales s where s.product_id = l.product_id
               and s.d < b.arrived and s.d >= greatest(coalesce(b.prev_arrived, b.arrived - 60), b.arrived - 60)) pre_sold,
           (select coalesce(sum(s.q), 0) from sales s where s.product_id = l.product_id and s.d >= b.arrived) sold_since
      from live l left join ranked b on b.product_id = l.product_id and b.rn = 1),
  r as (
    select m.*,
           coalesce(m.arrived is not null and m.pre_sold * 2 >= m.pcs and m.sold_since <= m.pcs - m.pre_sold, false) presold,
           case when m.arrived is not null then greatest(m.last_sale - m.arrived, 0) end days
      from m),
  r2 as (
    select r.*,
           case when r.arrived is null then null when r.presold then 0
                else round(r.days::numeric / nullif(r.pcs, 0), 1) end per_piece
      from r),
  r3 as (
    select r2.*,
           case when r2.per_piece is null then 'unknown' when r2.per_piece <= 7 then 'strong'
                when r2.per_piece <= 30 then 'medium' else 'slow' end meter
      from r2),
  sp as materialized (
    select image_url, photo_name_key(title, vendor) k
      from shopify_products
     where image_url is not null and tk_name_key(vendor) <> ''
       and (tk_name_key(vendor) like tk_name_key(p_brand) || '%' or tk_name_key(p_brand) like tk_name_key(vendor) || '%')),
  lookalike as (
    select distinct on (r3.product_id) r3.product_id, sp.image_url
      from r3 join lightspeed_products lp on lp.product_id = r3.product_id
      join sp on length(sp.k) >= 6 and left(photo_name_key(lp.name, lp.brand), length(sp.k)) = sp.k
     where not exists (select 1 from product_photos ph where ph.product_id = r3.product_id)
     order by r3.product_id, length(sp.k) desc)
  select jsonb_build_object(
    'brand', p_brand,
    'logo_url', (select logo_url from brand_logos where brand = p_brand),
    'today', v_today,
    'shops_only', v_shops,
    'items', coalesce(jsonb_agg(jsonb_build_object(
        'product_id', r3.product_id, 'name', r3.name, 'sku', r3.sku,
        'image_url', coalesce(ph.image_url, si.image_url), 'photo_similar', ph.image_url is null and si.image_url is not null,
        'stock', r3.stock, 'on_order', r3.on_order, 'sold90', r3.u90,
        'arrived', r3.arrived, 'approx', r3.approx, 'pcs', r3.pcs, 'last_sale', r3.last_sale,
        'days', r3.days, 'per_piece', r3.per_piece, 'presold', r3.presold, 'meter', r3.meter)
      order by case r3.meter when 'strong' then 0 when 'medium' then 1 when 'slow' then 2 else 3 end,
               r3.per_piece nulls last, r3.u90 desc, r3.last_sale desc), '[]'))
    into res
    from r3
    left join product_photos ph on ph.product_id = r3.product_id
    left join lookalike si on si.product_id = r3.product_id;
  return res;
end $$;
revoke all on function public.sold_out_demand(text) from public, anon;
grant execute on function public.sold_out_demand(text) to authenticated;
