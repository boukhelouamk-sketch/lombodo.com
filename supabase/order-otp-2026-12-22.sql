-- Lombodo anti-fake-orders pack — 2026-12-22 (Mohammed approved the full
-- package: OTP verification + form hardening + blacklist + written
-- WhatsApp confirmation where the channel allows it).
-- Run once in the Supabase SQL Editor (Dashboard -> SQL Editor), project
-- ktnbihzblxlwmvihjsfc. Safe to re-run (idempotent).
--
-- What this creates:
--   1. public.lombodo_blocked_phones — numbers that told Nihed "I did not
--      order" (or any number Mohammed wants blocked). Checked server-side
--      by the order-otp Edge Function before any order is created.
--   2. public.lombodo_pending_orders — OTP staging rows. An unverified
--      attempt lives ONLY here; it is never a row in lombodo_orders, so
--      Nihed's list and the admin stats (confirmed/shipped/delivered)
--      never see it. On successful code verification the function copies
--      the payload into lombodo_orders with status 'new'.
--
-- After running this file:
--   supabase functions deploy order-otp --project-ref ktnbihzblxlwmvihjsfc --no-verify-jwt
--   (function source: supabase/functions/order-otp/index.ts in the repo)
-- Secrets (Dashboard -> Edge Functions -> Secrets), all optional until the
-- WhatsApp OTP template exists — the function runs in "direct" mode
-- (hardening + blacklist + duplicate checks, no OTP step) until BOTH are
-- set and OTP_ENABLED is flipped:
--   OTP_ENABLED              "true" only when the OTP template is APPROVED
--   SENDWO_OTP_TEMPLATE_ID   botTemplateID of the approved OTP template
--   SENDWO_OTP_VAR_PARAM     default "templateVariable-OTP-1"
--   (SENDWO_API_TOKEN and SENDWO_PHONE_NUMBER_ID are already set for
--    review-invite and are shared.)

-- ---------- 1. Blacklist ----------
create table if not exists public.lombodo_blocked_phones (
  phone text primary key check (phone ~ '^0[567][0-9]{8}$'),
  reason text,
  created_at timestamptz not null default now(),
  created_by text
);

alter table public.lombodo_blocked_phones enable row level security;

-- No anon access at all: customers never read or write the blacklist.
-- The order-otp Edge Function uses the service role (bypasses RLS).
-- Owner accounts manage the list from admin.html (authenticated role).
drop policy if exists "Owners manage blocked phones" on public.lombodo_blocked_phones;
create policy "Owners manage blocked phones"
  on public.lombodo_blocked_phones for all to authenticated
  using ((auth.jwt() ->> 'email') in ('el.lambada@gmail.com', 'boukheloua.mk@gmail.com'))
  with check ((auth.jwt() ->> 'email') in ('el.lambada@gmail.com', 'boukheloua.mk@gmail.com'));

grant select, insert, update, delete on public.lombodo_blocked_phones to authenticated;
grant select, insert, update, delete on public.lombodo_blocked_phones to service_role;

-- Seed: orders #16-#20 (19-22 Dec 2026). Nihed phoned each of them and
-- each said they had NOT placed an order (Mohammed's report, 22 Dec 2026).
insert into public.lombodo_blocked_phones (phone, reason, created_by) values
  ('0794837803', 'طلب #16 — قال لنيهد بلي ما دارش الطلب', 'seed-2026-12-22'),
  ('0556947191', 'طلب #17 — قال لنيهد بلي ما دارش الطلب', 'seed-2026-12-22'),
  ('0676932943', 'طلب #18 — قال لنيهد بلي ما دارش الطلب', 'seed-2026-12-22'),
  ('0540073033', 'طلب #19 — قال لنيهد بلي ما دارش الطلب', 'seed-2026-12-22'),
  ('0780330291', 'طلب #20 — قال لنيهد بلي ما دارش الطلب', 'seed-2026-12-22')
on conflict (phone) do nothing;

-- ---------- 2. OTP pending orders ----------
create table if not exists public.lombodo_pending_orders (
  id uuid primary key default gen_random_uuid(),
  created_at timestamptz not null default now(),
  phone text not null check (phone ~ '^0[567][0-9]{8}$'),
  payload jsonb not null,
  code_hash text not null,
  expires_at timestamptz not null,
  attempts int not null default 0,
  resends int not null default 0,
  last_sent_at timestamptz,
  send_status text not null default 'pending',   -- pending | sent | error
  send_detail text,
  status text not null default 'pending',        -- pending | verified | expired | failed
  order_id bigint references public.lombodo_orders(id)
);

create index if not exists lombodo_pending_phone_idx
  on public.lombodo_pending_orders (phone, created_at desc);
create index if not exists lombodo_pending_status_idx
  on public.lombodo_pending_orders (status, created_at desc);

alter table public.lombodo_pending_orders enable row level security;
-- No policies on purpose: anon and authenticated get nothing. Only the
-- service role (order-otp Edge Function) touches this table.
grant select, insert, update, delete on public.lombodo_pending_orders to service_role;

-- ---------- 3. FINAL LOCKDOWN (run ONLY after order-otp is deployed
-- and tested end-to-end) ----------
-- Today the landing inserts orders directly with the anon key. Once every
-- order flows through the order-otp function (which inserts with the
-- service role), the direct anon path can be closed so the blacklist /
-- OTP checks cannot be bypassed by calling the REST API directly:
--
--   drop policy if exists "Anyone can place an order" on public.lombodo_orders;
--   revoke insert on public.lombodo_orders from anon;
--
-- Do NOT run these two lines before the function is live and verified:
-- the landing falls back to the direct insert whenever the function is
-- unreachable, and closing the path early would break ordering entirely.
