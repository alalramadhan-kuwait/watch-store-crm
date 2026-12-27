create or replace function public.follow_up_stock_hints()
returns table(case_id uuid, items jsonb)
language sql stable security invoker set search_path = public as $$
  with stop as (
    select array['the','and','any','for','him','her','his','she','want','wants','wanted','watch','watches',
                 'strap','straps','color','colour','colors','colours','dial','dark','light','whenever','available',
                 'arrives','arrive','arrived','call','buy','new','collection','size','etc','with','when','from',
                 'that','this','like','looking','customer','please','one','plain','model','also','same','other',
                 'its','it’s','get','got','come','comes','back','stock','maybe','more','some','something'] words
  ),
  fu as (
    select c.id, marketing_norm(c.brand) bkey,
           array(select distinct w
                   from regexp_split_to_table(lower(coalesce(c.product, '') || ' ' || coalesce(c.notes, '')), '[^a-z0-9]+') w
                  where length(w) >= 3 and w !~ '^[0-9]+(mm)?$' and w <> all(stop.words)
                    and w <> all(regexp_split_to_array(lower(coalesce(c.brand, '')), '[^a-z0-9]+'))) kw
      from cases c, stop
     where c.case_type = 'Follow-up' and c.status = 'Open' and not c.deleted and c.brand is not null
  ),
  ls as (
    -- one line per item name: variants of one strap share a name
    select regexp_replace(trim(s.name), '\s+', ' ', 'g') name, min(s.brand) brand, sum(s.stock_on_hand) stock,
           string_agg(distinct s.outlet, ', ') outlets
      from lightspeed_stock s
     where s.stock_on_hand > 0 and s.name not ilike '%inactive%' and s.brand is not null
     group by 1
  ),
  m as (
    select fu.id, ls.name, ls.outlets, ls.stock, cardinality(fu.kw) nk,
           (select count(*) from unnest(fu.kw) k where lower(ls.name) like '%' || k || '%') hits
      from fu
      join ls on marketing_norm(ls.brand) = fu.bkey
             or (length(fu.bkey) >= 5 and left(marketing_norm(ls.brand), 5) = left(fu.bkey, 5))
     where cardinality(fu.kw) > 0
  ),
  ranked as (
    -- only the closest items: the most words in common, at least two (or all, when fewer)
    select *, row_number() over (partition by id order by stock desc, name) rn
      from (select *, max(hits) over (partition by id) best from m where hits >= least(2, nk)) b
     where hits = best
  )
  select id, jsonb_agg(jsonb_build_object('name', name, 'outlets', outlets, 'stock', stock) order by rn)
    from ranked where rn <= 3
   group by id;
$$;

comment on function public.follow_up_stock_hints() is
  'Open follow-ups whose wish (product + notes) shares words with an item in stock of the same brand. A hint to check, never a confirmed match: free text, strap widths are not in item names.';

revoke all on function public.follow_up_stock_hints() from public, anon;
grant execute on function public.follow_up_stock_hints() to authenticated;
