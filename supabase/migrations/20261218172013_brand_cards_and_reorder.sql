-- Brand cards and reorder (TK Online 4.2.0).
--
-- The Stock page's brand view becomes one card per brand (stock, sold in 30 days with its
-- trend, cover in weeks, models running out, not selling, oversold), a brand page with an
-- Overview and a Reorder list with product photos. All figures come from brand_stock(),
-- so the page makes one read per screen.
--
-- Sales are counted from the till itself (lightspeed_sale_items joined to lightspeed_sales
-- whose status counts as a sale, lightspeed_sale_counts(): closed, on account and lay-by,
-- the same rule the till totals use; net of returns, by Kuwait sale day), not from
-- lightspeed_product_sales, which disagrees with the real sales (it counts voided and
-- parked sales, and a West End model sold on 1 Nov showed 0 in 90 days).
--
-- 1. shopify_products.image_url: the product's featured image, filled by shopify-sync.
-- 2. product_photos: Lightspeed product -> photo, rebuilt after every Shopify sync by
--    product_photos_refresh(): the sync's own link first, else an exact name match that is
--    unique on both sides. No match, no photo: a wrong photo is worse than none.
-- 3. brand_logos: brand -> logo, seeded from the shop's brand collections (checked by eye;
--    Kross Studio and Rec Watches use a product photo there, so they are left out).
-- 4. brand_lead_times: weeks from order to arrival per brand; 8 when not set. Owners edit.
-- 5. brand_stock_products(shops_only): one row per product, internal.
-- 6. brand_stock(brand): the cards (brand null) or one brand's page.
--    Cost and margin only for an owner (admin, or on stock_ai_access). Salespeople
--    (sales, staff) get shop sales only: Online and WhatsApp are not theirs to read
--    (20261004101910), so for them every sold figure is the two shops.

-- 1 ---------------------------------------------------------------------------------------
alter table public.shopify_products add column if not exists image_url text;

create or replace function public.shopify_products_upsert(p_rows jsonb)
 returns integer
 language sql
 set search_path to 'public'
as $function$
  with r as (
    insert into shopify_products as t (shopify_id, handle, title, vendor, status, product_type, tags, skus, price,
           dial_color, case_material, strap_material, movement, case_shape, crystal, series, case_diameter_mm,
           water_resistance_m, attributes, image_url, shopify_updated_at, synced_at)
    select x.shopify_id, x.handle, x.title, x.vendor, x.status, x.product_type, coalesce(x.tags, '{}'), coalesce(x.skus, '{}'),
           x.price, x.dial_color, x.case_material, x.strap_material, x.movement, x.case_shape, x.crystal, x.series,
           x.case_diameter_mm, x.water_resistance_m, coalesce(x.attributes, '{}'), x.image_url, x.shopify_updated_at, now()
      from jsonb_to_recordset(p_rows) x(shopify_id text, handle text, title text, vendor text, status text, product_type text,
           tags text[], skus text[], price numeric, dial_color text, case_material text, strap_material text, movement text,
           case_shape text, crystal text, series text, case_diameter_mm numeric, water_resistance_m integer,
           attributes jsonb, image_url text, shopify_updated_at timestamptz)
    on conflict (shopify_id) do update set handle = excluded.handle, title = excluded.title, vendor = excluded.vendor,
           status = excluded.status, product_type = excluded.product_type, tags = excluded.tags, skus = excluded.skus,
           price = excluded.price, dial_color = excluded.dial_color, case_material = excluded.case_material,
           strap_material = excluded.strap_material, movement = excluded.movement, case_shape = excluded.case_shape,
           crystal = excluded.crystal, series = excluded.series, case_diameter_mm = excluded.case_diameter_mm,
           water_resistance_m = excluded.water_resistance_m, attributes = excluded.attributes,
           image_url = excluded.image_url,
           shopify_updated_at = excluded.shopify_updated_at, synced_at = now()
    returning 1)
  select count(*)::int from r
$function$;

-- 2 ---------------------------------------------------------------------------------------
create table if not exists public.product_photos (
  product_id text primary key,
  image_url text not null,
  shopify_id text,
  matched_by text not null check (matched_by in ('shopify_link', 'name')),
  matched_at timestamptz not null default now()
);
alter table public.product_photos enable row level security;
create policy product_photos_read on public.product_photos for select to authenticated using (true);
comment on table public.product_photos is
  'Lightspeed product -> Shopify featured image. Rebuilt by product_photos_refresh() after each Shopify sync. shopify_link = the sync''s own link; name = exact normalised name, unique on both sides.';

-- name without the brand, "bracelet", punctuation or spaces
create or replace function public.photo_name_key(p_name text, p_brand text)
 returns text
 language sql
 immutable parallel safe
 set search_path to ''
as $function$
  select public.tk_name_key(regexp_replace(
           replace(lower(coalesce(p_name, '')), coalesce(nullif(lower(p_brand), ''), chr(1)), ' '),
           '\mbracelets?\M', ' ', 'g'))
$function$;

create or replace function public.product_photos_refresh()
 returns jsonb
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
declare n_link int; n_name int;
begin
  delete from product_photos where true;

  insert into product_photos (product_id, image_url, shopify_id, matched_by)
  select distinct on (sp.lightspeed_product_id) sp.lightspeed_product_id, sp.image_url, sp.shopify_id, 'shopify_link'
    from shopify_products sp
   where sp.lightspeed_product_id is not null and sp.image_url is not null
   order by sp.lightspeed_product_id, (sp.status = 'ACTIVE') desc, sp.shopify_updated_at desc nulls last;
  get diagnostics n_link = row_count;

  with ls as (
    select lp.product_id, tk_name_key(lp.brand) bk, photo_name_key(lp.name, lp.brand) k
      from lightspeed_products lp
     where coalesce(lp.ownership, 'unknown') <> 'service' and lp.brand is not null
       and not exists (select 1 from shopify_products x where x.lightspeed_product_id = lp.product_id)),
  ls_u as (   -- the name is unique within its brand
    select * from (select ls.*, count(*) over (partition by bk, k) c from ls) x
     where c = 1 and length(k) >= 4 and bk <> ''),
  sp as (
    select shopify_id, image_url, tk_name_key(vendor) vk, photo_name_key(title, vendor) k
      from shopify_products where image_url is not null and tk_name_key(vendor) <> ''),
  pair as (
    select ls_u.product_id, sp.shopify_id, sp.image_url,
           count(*) over (partition by ls_u.product_id) n, count(*) over (partition by sp.shopify_id) m
      from ls_u join sp on sp.k = ls_u.k and (sp.vk like ls_u.bk || '%' or ls_u.bk like sp.vk || '%'))
  insert into product_photos (product_id, image_url, shopify_id, matched_by)
  select product_id, image_url, shopify_id, 'name' from pair where n = 1 and m = 1
  on conflict (product_id) do nothing;
  get diagnostics n_name = row_count;

  return jsonb_build_object('shopify_link', n_link, 'name', n_name);
end $function$;
revoke all on function public.product_photos_refresh() from public, anon, authenticated;
grant execute on function public.product_photos_refresh() to service_role;

-- the Shopify sync rebuilds the photos once its links are made
do $$
declare d text; n text;
begin
  d := pg_get_functiondef('public.shopify_products_finish(timestamptz)'::regprocedure);
  n := replace(d, E'  return jsonb_build_object(''removed'', removed,',
       E'  perform product_photos_refresh();\n\n  return jsonb_build_object(''removed'', removed,\n    ''photos'', (select count(*) from product_photos),');
  if n = d then raise exception 'shopify_products_finish: pattern not found'; end if;
  execute n;
end $$;

-- 3 ---------------------------------------------------------------------------------------
create table if not exists public.brand_logos (
  brand text primary key,          -- as Lightspeed spells it
  logo_url text not null,
  source text,
  updated_at timestamptz not null default now()
);
alter table public.brand_logos enable row level security;
create policy brand_logos_read on public.brand_logos for select to authenticated using (true);
create policy brand_logos_owner_write on public.brand_logos for all to authenticated
  using ((select get_my_role()) = 'admin') with check ((select get_my_role()) = 'admin');

insert into public.brand_logos (brand, logo_url, source) values
  ('DVO - Italia', 'https://cdn.shopify.com/s/files/1/0650/9684/3483/collections/Untitled-1_72d596b7-4a0e-4813-ae4e-897ff757468b_300x.png?v=1782126225', 'Shopify collection: DVO Italia'),
  ('Dennison', 'https://cdn.shopify.com/s/files/1/0650/9684/3483/collections/dennisonlogo1_300x.jpg?v=1770714084', 'Shopify collection: Dennison'),
  ('Delugs', 'https://cdn.shopify.com/s/files/1/0650/9684/3483/collections/delugs_300x.jpg?v=1738565336', 'Shopify collection: Delugs'),
  ('West End', 'https://cdn.shopify.com/s/files/1/0650/9684/3483/collections/a08e3eaaf753df9141fa176947e370ee_300x.jpg?v=1734956676', 'Shopify collection: West End'),
  ('Naval Watch Co', 'https://cdn.shopify.com/s/files/1/0650/9684/3483/collections/naval-logo_300x.png?v=1794030118', 'Shopify collection: Naval Watch Co.'),
  ('WMT', 'https://cdn.shopify.com/s/files/1/0650/9684/3483/collections/wmt_300x.png?v=1782634732', 'Shopify collection: WMT'),
  ('Beda’a', 'https://cdn.shopify.com/s/files/1/0650/9684/3483/collections/1-Maroon_Alligator_300x.jpg?v=1783415622', 'Shopify collection: Beda’a'),
  ('Citizen', 'https://cdn.shopify.com/s/files/1/0650/9684/3483/collections/Citizen-collection_300x.jpg?v=1734955070', 'Shopify collection: Citizen'),
  ('Baltic', 'https://cdn.shopify.com/s/files/1/0650/9684/3483/collections/Baltic_300x.jpg?v=1756020130', 'Shopify collection: Baltic'),
  ('Wolf', 'https://cdn.shopify.com/s/files/1/0650/9684/3483/collections/wolf_300x.png?v=1782634642', 'Shopify collection: Wolf'),
  ('AlBidaa', 'https://cdn.shopify.com/s/files/1/0650/9684/3483/collections/albidaa_word_logo_300x.jpg?v=1780483417', 'Shopify collection: Albidaa'),
  ('Venezianico', 'https://cdn.shopify.com/s/files/1/0650/9684/3483/collections/vemezianico_300x.png?v=1760366780', 'Shopify collection: Venezianico'),
  ('Kiwame Tokyo', 'https://cdn.shopify.com/s/files/1/0650/9684/3483/collections/kiwami_logo_300x.jpg?v=1783933098', 'Shopify collection: Kiwame Tokyo'),
  ('Nivada Grenchen', 'https://cdn.shopify.com/s/files/1/0650/9684/3483/collections/nivada_300x.png?v=1760365250', 'Shopify collection: Nivada Grenchen'),
  ('Luminox', 'https://cdn.shopify.com/s/files/1/0650/9684/3483/collections/luminox_300x.png?v=1760366136', 'Shopify collection: Luminox'),
  ('Raketa', 'https://cdn.shopify.com/s/files/1/0650/9684/3483/collections/raketaLogo_300x.jpg?v=1767688547', 'Shopify collection: Raketa'),
  ('TimeThis', 'https://cdn.shopify.com/s/files/1/0650/9684/3483/collections/ChatGPT_Image_Aug_11_2026_at_10_27_46_AM_300x.png?v=1792313708', 'Shopify collection: TimeThis'),
  ('Hoffman', 'https://cdn.shopify.com/s/files/1/0650/9684/3483/collections/hoffman_300x.jpg?v=1783933216', 'Shopify collection: Hoffman'),
  ('Swatch', 'https://cdn.shopify.com/s/files/1/0650/9684/3483/collections/swatch_71c723cc-ca7d-4652-b73d-413d09542097_300x.png?v=1760366838', 'Shopify collection: Swatch'),
  ('Unimatic', 'https://cdn.shopify.com/s/files/1/0650/9684/3483/collections/unimatic_65350f17-69e2-42b3-a384-c78a8e6a0d11_300x.png?v=1782634530', 'Shopify collection: Unimatic'),
  ('Warden', 'https://cdn.shopify.com/s/files/1/0650/9684/3483/collections/warden_logo_300x.jpg?v=1783935274', 'Shopify collection: Warden'),
  ('Atelier Wen', 'https://cdn.shopify.com/s/files/1/0650/9684/3483/collections/logo_fdc3aa9b-7588-40a5-a10b-36cda8027825_300x.jpg?v=1769583450', 'Shopify collection: Atelier Wen'),
  ('Victorinox', 'https://cdn.shopify.com/s/files/1/0650/9684/3483/collections/victorinox_300x.png?v=1782634511', 'Shopify collection: Victorinox'),
  ('Gerald Charles', 'https://cdn.shopify.com/s/files/1/0650/9684/3483/collections/iws-gerald-charles-maestro-gc-8-squelette-front-side-1-scaled_300x.jpg?v=1741267709', 'Shopify collection: Gerald Charles'),
  ('Forstner', 'https://cdn.shopify.com/s/files/1/0650/9684/3483/collections/forstner_300x.png?v=1760367237', 'Shopify collection: Forstner'),
  ('Behrens Original', 'https://cdn.shopify.com/s/files/1/0650/9684/3483/collections/A56_copy_16_300x.jpg?v=1734955001', 'Shopify collection: Behrens'),
  ('Graf Von Faber Castell', 'https://cdn.shopify.com/s/files/1/0650/9684/3483/collections/27_53d3087b-0a04-4672-96e5-107167aceab3_300x.jpg?v=1734960947', 'Shopify collection: Graf Von Faber Castell'),
  ('Anoma', 'https://cdn.shopify.com/s/files/1/0650/9684/3483/collections/anoma_e100a729-978b-46f6-99b4-9de8cb641981_300x.png?v=1782633871', 'Shopify collection: Anoma'),
  ('Exaequo', 'https://cdn.shopify.com/s/files/1/0650/9684/3483/collections/exaequo_300x.png?v=1760365577', 'Shopify collection: Exaequo'),
  ('Seven Friday', 'https://cdn.shopify.com/s/files/1/0650/9684/3483/collections/SEVENFRIDAY-FREE-D-2-01_300x.jpg?v=1734958601', 'Shopify collection: SevenFriday'),
  ('Craighill', 'https://cdn.shopify.com/s/files/1/0650/9684/3483/collections/NOCTURN_WALNUT_STYLE_1_1024x1024_jpg_300x.webp?v=1734959437', 'Shopify collection: Craighill'),
  ('Gaga Laboratorio', 'https://cdn.shopify.com/s/files/1/0650/9684/3483/collections/gaga_300x.png?v=1760365856', 'Shopify collection: Gagà Laboratorio'),
  ('Assouline', 'https://cdn.shopify.com/s/files/1/0650/9684/3483/collections/3D-IMPOSSIBLECOLLECTIONOFWATCHES_817d1a28-9fe7-4b8f-9f76-d1aef850142c_300x.jpg?v=1734959011', 'Shopify collection: Assouline'),
  ('Kollokium', 'https://cdn.shopify.com/s/files/1/0650/9684/3483/collections/kol_300x.jpg?v=1752058977', 'Shopify collection: Kollokium'),
  ('Earthen Co', 'https://cdn.shopify.com/s/files/1/0650/9684/3483/collections/earthen_300x.png?v=1782634247', 'Shopify collection: Earthen Co'),
  ('Arsène Lippens', 'https://cdn.shopify.com/s/files/1/0650/9684/3483/collections/arsen_logo_300x.jpg?v=1777194414', 'Shopify collection: Arsène Lippens'),
  ('Minase', 'https://cdn.shopify.com/s/files/1/0650/9684/3483/collections/Screenshot_2024-08-28_114130_300x.png?v=1734956628', 'Shopify collection: Minase'),
  ('Airain', 'https://cdn.shopify.com/s/files/1/0650/9684/3483/collections/Airain_300x.jpg?v=1734956546', 'Shopify collection: Airain'),
  ('Nuun', 'https://cdn.shopify.com/s/files/1/0650/9684/3483/collections/Snapinsta.app_433934537_920740566720729_8387793895017764083_n_1080_300x.jpg?v=1794127310', 'Shopify collection: Nuncier'),
  ('Lebois & Co', 'https://cdn.shopify.com/s/files/1/0650/9684/3483/collections/LeBois_Co_2022.09.041_300x.jpg?v=1734952502', 'Shopify collection: Lebois & Co'),
  ('Casio Gshock', 'https://cdn.shopify.com/s/files/1/0650/9684/3483/collections/51815_300x.jpg?v=1734958698', 'Shopify collection: G-Shock'),
  ('Holme and Hadfield', 'https://cdn.shopify.com/s/files/1/0650/9684/3483/collections/20_cc053a13-c075-4190-b9d6-0bc7fec6f99f_300x.jpg?v=1734959127', 'Shopify collection: Holme and Hadfield'),
  ('Louis Erard', 'https://cdn.shopify.com/s/files/1/0650/9684/3483/collections/Screenshot_12_300x.png?v=1734956310', 'Shopify collection: Louis Erard'),
  ('Time Keeper', 'https://cdn.shopify.com/s/files/1/0650/9684/3483/collections/TK_Logo_-_Text_Only_300x.png?v=1683630131', 'Shopify collection: Featured Products')
on conflict (brand) do nothing;

-- 4 ---------------------------------------------------------------------------------------
create table if not exists public.brand_lead_times (
  brand text primary key,
  weeks smallint not null check (weeks between 1 and 52),
  updated_by uuid default auth.uid(),
  updated_at timestamptz not null default now()
);
alter table public.brand_lead_times enable row level security;
create policy brand_lead_times_read on public.brand_lead_times for select to authenticated using (true);
create policy brand_lead_times_owner_write on public.brand_lead_times for all to authenticated
  using ((select get_my_role()) = 'admin') with check ((select get_my_role()) = 'admin');
comment on table public.brand_lead_times is 'Weeks from order to arrival per brand (Reorder). No row = 8 weeks.';

-- 5 ---------------------------------------------------------------------------------------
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
     where s.status = any (lightspeed_sale_counts()) and s.sale_day > t.d - 90 and i.product_id is not null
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

-- 6 ---------------------------------------------------------------------------------------
create or replace function public.brand_stock(p_brand text default null)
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

  with p as materialized (
    select x.*,
           case when x.product_type in ('Watches', 'Consignment Watches', 'Pre-owned Watches') then 'watches'
                when x.product_type = 'Straps' then 'straps'
                when x.product_type in ('Accessories', 'Consignment Accessories', 'Pre-Owned Accessories') then 'acc'
                else 'other' end kind
      from brand_stock_products(v_shops) x
     where p_brand is null or x.brand = p_brand),
  b as (
    select p.brand,
           sum(greatest(stock, 0)) stock_pcs,
           round(sum(greatest(stock, 0) * coalesce(price, 0)), 3) stock_kd,
           sum(u30) sold30, round(sum(kd30), 3) kd30,
           sum(up30) sold_prev30, round(sum(kdp30), 3) kd_prev30,
           sum(-least(stock, 0)) oversold_pcs,
           count(*) filter (where stock < 0) oversold_models,
           count(*) filter (where stock < 0 and on_order > 0) oversold_on_order,
           count(*) filter (where u30 >= 3 and stock <= 2) running_out,
           coalesce(sum(greatest(stock, 0)) filter (where kind = 'watches'), 0) t_watches,
           coalesce(sum(greatest(stock, 0)) filter (where kind = 'straps'), 0) t_straps,
           coalesce(sum(greatest(stock, 0)) filter (where kind = 'acc'), 0) t_acc,
           coalesce(sum(greatest(stock, 0)) filter (where kind = 'other'), 0) t_other,
           coalesce(sum(stock) filter (where stock > 0 and sold90 = 0), 0) dead_pcs,
           coalesce(round(sum(stock * coalesce(price, 0)) filter (where stock > 0 and sold90 = 0), 3), 0) dead_kd,
           sum(on_order) on_order_pcs
      from p group by p.brand),
  cards as (
    select b.*, l.logo_url,
           case when b.sold30 > 0 then round(b.stock_pcs / (b.sold30 / 4.3), 1) end cover_weeks
      from b left join brand_logos l on l.brand = b.brand
     where b.stock_pcs > 0 or b.sold30 > 0 or b.oversold_pcs > 0),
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
revoke all on function public.brand_stock(text) from public, anon;
grant execute on function public.brand_stock(text) to authenticated;
comment on function public.brand_stock(text) is
  'Stock page brand cards (p_brand null) or one brand''s Overview and Reorder. Sales from the till (lightspeed_sale_counts()), net of returns. Cost and margin only for owners (admin or stock_ai_access); sales/staff see shop sales only.';
