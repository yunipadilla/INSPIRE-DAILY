-- Internal identity mapping. Populate only after a Daily account and its HQ
-- counterpart have been matched through verified account control.
begin;
create schema if not exists inspire_hq_private;
revoke all on schema inspire_hq_private from public, anon, authenticated;
create table if not exists inspire_hq_private.account_links (
  hq_user_id uuid primary key,
  daily_user_id uuid unique not null references public.users(id) on delete cascade,
  linked_at timestamptz not null default now()
);
alter table inspire_hq_private.account_links enable row level security;
revoke all on table inspire_hq_private.account_links from public, anon, authenticated;
commit;
