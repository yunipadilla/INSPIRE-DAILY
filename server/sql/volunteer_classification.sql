-- Optional metadata on challenge entries. Totals and legacy hours are unchanged.
begin;

alter table public.summer_entries
  add column if not exists volunteer_details jsonb;

commit;
