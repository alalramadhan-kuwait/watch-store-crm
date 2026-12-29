-- The budget amounts live only in buying_budget's one row (owners only), not in
-- schema defaults or code, so the migration files in the public repos hold no
-- amounts. No change to the row itself.
alter table public.buying_budget alter column monthly_kd set default 0;
alter table public.buying_budget alter column stock_goal_kd set default 0;
-- As applied, this migration also rewrote reorder_plan()'s fallback (used only
-- when the row is missing) to 0 budget / 0 goal, by text replacement of the
-- amounts. The previous file already shows the function in that final form.
