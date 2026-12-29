-- A monthly buying budget for the Reorder tab (TK Online 4.9.0).
-- One setting, owners only: the month's budget at cost, the most one brand may
-- take (%), and the owned-stock-at-cost goal.
-- As applied, the seeded row and the defaults carried the owners' amounts.
-- They are written as 0 here so this public repo holds no amounts; the next
-- migration (buying_budget_amounts_in_row_only) set the database's defaults to
-- match. The amounts live only in the table's one row.
create table if not exists public.buying_budget (
  id boolean primary key default true check (id),
  monthly_kd numeric not null default 0 check (monthly_kd >= 0),
  brand_cap_pct numeric not null default 40 check (brand_cap_pct > 0 and brand_cap_pct <= 100),
  stock_goal_kd numeric not null default 0 check (stock_goal_kd >= 0),
  updated_at timestamptz not null default now(),
  updated_by uuid default auth.uid()
);
insert into public.buying_budget default values on conflict do nothing;
alter table public.buying_budget enable row level security;
drop policy if exists buying_budget_owner_read on public.buying_budget;
create policy buying_budget_owner_read on public.buying_budget for select to authenticated
  using ((select get_my_role()) = 'admin' or (select is_owner()));
drop policy if exists buying_budget_owner_update on public.buying_budget;
create policy buying_budget_owner_update on public.buying_budget for update to authenticated
  using ((select get_my_role()) = 'admin' or (select is_owner()))
  with check ((select get_my_role()) = 'admin' or (select is_owner()));
grant select, update on public.buying_budget to authenticated;

-- The month's buying plan across every brand. Reorder lines are brand_stock's
-- (every channel): Order now / Soon with a quantity, stock + open PO pieces
-- already netted off. Each line gets the 4.7.0 demand meter: a sold-out model
-- with a delivery on record uses days from that delivery to its last sale per
-- piece; any other line uses days per piece from its sales rate (7 / weekly
-- rate). Strong <= 7, medium <= 30, slow above. Slow lines suggest 0.
-- Strong lines then medium ones (Order now before Soon, fastest first) take
-- the month's budget left, at average cost, each brand up to the cap; what
-- does not fit stays on the line as over budget, for an owner to OK.
-- Consignment lines are not paid from the budget. Used this month = owned
-- (non-consignment) lines of POs created in the month, plus the unpaid part
-- of older open POs. Costs and KD only for owners; nothing for sales/staff.
create or replace function public.reorder_plan(p_month date default null, p_brand text default null)
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare
  v_role text := get_my_role();
  v_owner boolean := coalesce(v_role = 'admin', false) or is_owner();
  v_today date := kuwait_today();
  v_m date := date_trunc('month', coalesce(p_month, kuwait_today()))::date;
  v_next date := (date_trunc('month', coalesce(p_month, kuwait_today())) + interval '1 month')::date;
  s public.buying_budget;
  v_cap numeric; v_used numeric; v_left numeric; v_room numeric; v_brand_room numeric;
  v_fit numeric; v_planned numeric := 0; v_over_kd numeric := 0;
  v_bused jsonb := '{}'; v_bplan jsonb := '{}'; v_bover jsonb := '{}';
  v_lines jsonb := '[]'; v_status text; v_why text; b numeric;
  v_stock_cost numeric;
  rec record;
begin
  if auth.uid() is null then raise exception 'not signed in' using errcode = '42501'; end if;
  if coalesce(v_role, '') in ('sales', 'staff') then return jsonb_build_object('hidden', true); end if;
  select * into s from public.buying_budget where id;
  if not found then s.monthly_kd := 0; s.brand_cap_pct := 40; s.stock_goal_kd := 0; end if;
  v_cap := round(s.monthly_kd * s.brand_cap_pct / 100, 3);

  -- spent on the month already, by brand
  with l as (
    select coalesce(lp.brand, i.brand, po.brand, '—') brand,
           i.ordered_qty * coalesce(i.cost, 0)
             * case when po.created_date >= v_m then 1
                    else greatest(1 - coalesce(po.amount_paid, 0) / nullif(po.total_cost, 0), 0) end kd
      from purchase_orders po
      join purchase_order_items i on i.po_id = po.id
      left join lightspeed_products lp on lp.product_id = i.ls_product_id
     where po.merged_into is null and po.status <> 'Cancelled'
       and coalesce(lp.ownership, 'unknown') <> 'consignment'
       and ((po.created_date >= v_m and po.created_date < v_next)
            or (po.created_date < v_m and po.status in ('Ordered', 'Partially Received', 'Pending Approval')
                and coalesce(po.payment_status, 'Unpaid') <> 'Paid')))
  select coalesce(jsonb_object_agg(brand, kd), '{}'), coalesce(sum(kd), 0)
    into v_bused, v_used
    from (select brand, round(sum(kd), 3) kd from l group by brand) x;
  v_left := greatest(s.monthly_kd - v_used, 0);

  for rec in
    with p as materialized (
      select x.*, coalesce(lp.ownership, 'unknown') own
        from brand_stock_products(false) x
        left join lightspeed_products lp on lp.product_id = x.product_id),
    r as (
      select p.*, greatest(greatest(p.u30, 0) / 4.3, greatest(p.u90, 0) / 13.0) rate, p.stock + p.on_order avail,
             coalesce(lt.weeks, 8) lw
        from p left join brand_lead_times lt on lt.brand = p.brand
       where p.stock <> 0 or p.sold90 > 0 or p.on_order > 0),
    v as (
      select r.*,
             case when r.sold30 = 0 then 'wait' when r.avail < r.rate * r.lw then 'now'
                  when r.avail < r.rate * 12 then 'soon' else 'enough' end verdict,
             greatest(ceil(r.rate * greatest(12, r.lw) - r.avail), 0) need
        from r),
    c as materialized (select * from v where verdict in ('now', 'soon') and need > 0),
    sales as materialized (
      select i.product_id, s2.sale_day d, sum(i.quantity) q
        from lightspeed_sale_items i join lightspeed_sales s2 on s2.id = i.sale_id
       where s2.state = 'closed' and i.product_id in (select product_id from c where stock <= 0)
       group by 1, 2),
    dl as (
      select it.ls_product_id product_id, po.id,
             coalesce((po.ls_received_at at time zone 'Asia/Kuwait')::date, po.created_date) arrived,
             sum(it.received_qty) pcs
        from purchase_order_items it join purchase_orders po on po.id = it.po_id
       where po.merged_into is null and it.received_qty > 0
         and it.ls_product_id in (select product_id from c where stock <= 0)
       group by 1, 2, 3),
    rk as (
      select dl.*, row_number() over (partition by product_id order by arrived desc) rn,
             lead(arrived) over (partition by product_id order by arrived desc) prev_arrived
        from dl),
    so as (   -- 4.7.0 meter, for sold-out lines with a delivery
      select b2.product_id, b2.arrived, b2.pcs,
             (select max(x.d) from sales x where x.product_id = b2.product_id and x.q > 0) last_sale,
             (select coalesce(sum(x.q), 0) from sales x where x.product_id = b2.product_id
                 and x.d < b2.arrived and x.d >= greatest(coalesce(b2.prev_arrived, b2.arrived - 60), b2.arrived - 60)) pre_sold,
             (select coalesce(sum(x.q), 0) from sales x where x.product_id = b2.product_id and x.d >= b2.arrived) sold_since
        from rk b2 where b2.rn = 1),
    lastcost as (
      select distinct on (it.ls_product_id) it.ls_product_id product_id, it.cost
        from purchase_order_items it join purchase_orders po on po.id = it.po_id
       where it.cost > 0 and it.ls_product_id in (select product_id from c)
       order by it.ls_product_id, po.created_date desc),
    m as (
      select c.*, coalesce(c.cost, lc.cost) unit_cost,
             case when so.product_id is not null and so.last_sale is not null then
                    case when so.pre_sold * 2 >= so.pcs and so.sold_since <= so.pcs - so.pre_sold then 0
                         else round(greatest(so.last_sale - so.arrived, 0)::numeric / nullif(so.pcs, 0), 1) end
                  when c.rate > 0 then round(7 / c.rate, 1) end per_piece,
             (so.product_id is not null and so.last_sale is not null) from_delivery
        from c left join so on so.product_id = c.product_id left join lastcost lc on lc.product_id = c.product_id)
    select m.*,
           case when m.per_piece is null then 'slow' when m.per_piece <= 7 then 'strong'
                when m.per_piece <= 30 then 'medium' else 'slow' end meter
      from m
     order by case when m.per_piece is null then 2 when m.per_piece <= 7 then 0 when m.per_piece <= 30 then 1 else 2 end,
              case m.verdict when 'now' then 0 else 1 end, m.per_piece nulls last, m.u30 desc, m.brand, m.name
  loop
    v_fit := 0; v_why := null;
    if rec.meter = 'slow' then
      v_status := 'slow';
    elsif rec.own = 'consignment' then
      v_status := 'consignment'; v_fit := rec.need;
    elsif rec.unit_cost is null then
      v_status := 'no_cost';
    else
      b := coalesce((v_bused ->> rec.brand)::numeric, 0) + coalesce((v_bplan ->> rec.brand)::numeric, 0);
      v_room := v_left - v_planned;
      v_brand_room := greatest(v_cap - b, 0);
      v_fit := least(rec.need, greatest(floor(least(v_room, v_brand_room) / rec.unit_cost), 0));
      if v_fit > 0 then
        v_planned := v_planned + v_fit * rec.unit_cost;
        v_bplan := jsonb_set(v_bplan, array[rec.brand], to_jsonb(coalesce((v_bplan ->> rec.brand)::numeric, 0) + v_fit * rec.unit_cost));
      end if;
      if v_fit < rec.need then
        v_why := case when v_brand_room < v_room then 'brand' else 'budget' end;
        v_over_kd := v_over_kd + (rec.need - v_fit) * rec.unit_cost;
        v_bover := jsonb_set(v_bover, array[rec.brand], to_jsonb(coalesce((v_bover ->> rec.brand)::numeric, 0) + (rec.need - v_fit) * rec.unit_cost));
      end if;
      v_status := case when v_fit = rec.need then 'in' when v_fit = 0 then 'over' else 'part' end;
    end if;
    if p_brand is null or rec.brand = p_brand then
      v_lines := v_lines || jsonb_build_object(
        'product_id', rec.product_id, 'brand', rec.brand, 'name', rec.name, 'sku', rec.sku,
        'verdict', rec.verdict, 'need', rec.need, 'stock', rec.stock, 'on_order', rec.on_order, 'sold30', rec.u30,
        'meter', rec.meter, 'per_piece', rec.per_piece, 'from_delivery', rec.from_delivery,
        'status', v_status, 'why', v_why,
        'qty_in', case when v_status in ('in', 'part', 'consignment') then v_fit else 0 end,
        'qty_over', case when v_status in ('over', 'part', 'no_cost') then rec.need - v_fit else 0 end,
        'unit_cost', case when v_owner then round(rec.unit_cost, 3) end);
    end if;
  end loop;

  select round(sum(greatest(x.stock, 0) * x.cost), 3) into v_stock_cost
    from brand_stock_products(false) x left join lightspeed_products lp on lp.product_id = x.product_id
   where coalesce(lp.ownership, 'unknown') <> 'consignment';

  return jsonb_build_object(
    'month', v_m, 'today', v_today, 'is_owner', v_owner, 'brand', p_brand,
    'budget', case when v_owner then s.monthly_kd end,
    'cap_pct', s.brand_cap_pct,
    'cap_kd', case when v_owner then v_cap end,
    'used', case when v_owner then round(v_used, 3) end,
    'left', case when v_owner then round(s.monthly_kd - v_used, 3) end,
    'planned', case when v_owner then round(v_planned, 3) end,
    'over_kd', case when v_owner then round(v_over_kd, 3) end,
    'stock_cost', case when v_owner then v_stock_cost end,
    'stock_goal', case when v_owner then s.stock_goal_kd end,
    'brand_used', case when v_owner and p_brand is not null then round(coalesce((v_bused ->> p_brand)::numeric, 0), 3) end,
    'brand_planned', case when v_owner and p_brand is not null then round(coalesce((v_bplan ->> p_brand)::numeric, 0), 3) end,
    'brand_over', case when v_owner and p_brand is not null then round(coalesce((v_bover ->> p_brand)::numeric, 0), 3) end,
    'lines', v_lines);
end $$;
revoke all on function public.reorder_plan(date, text) from public, anon;
grant execute on function public.reorder_plan(date, text) to authenticated;
