-- Owner approved (2026-12-14): the stock analyst cache keeps only its newest row per outlet. The hourly rebuild was
-- stopped in 20261214033514; the only reader of the cache that still matters is the marketing campaign form, which
-- reads the newest 'all' row. stock_analyst_metrics() computes live when no row matches today's stock sync.
delete from public.stock_analyst_metrics_cache c
 where exists (
   select 1 from public.stock_analyst_metrics_cache n
    where n.outlet_key = c.outlet_key
      and (n.as_of, n.computed_at) > (c.as_of, c.computed_at)
 );
