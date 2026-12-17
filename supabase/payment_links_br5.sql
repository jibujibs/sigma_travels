-- Sigma Travels · BR5 (Pay for an existing PNR): customer email and "Something is wrong".
-- Run once in Supabase → SQL Editor. Adds columns only; nothing is dropped or deleted.
alter table public.payment_links
  add column if not exists emailed_at timestamptz,  -- when Sunny pressed "Send email" (BR-PNR-09)
  add column if not exists paused_at timestamptz,   -- set when the customer pressed "Send to Sunny" (BR-PNR-23)
  add column if not exists issue jsonb;             -- { kind, message, at }: what the customer reported (BR-PNR-22)

create index if not exists payment_links_paused_idx on public.payment_links (paused_at desc) where paused_at is not null;
