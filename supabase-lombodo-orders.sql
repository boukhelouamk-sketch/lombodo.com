-- Lombodo orders table — run once in the Supabase SQL Editor
-- Project: ktnbihzblxlwmvihjsfc (new "lombodo" project, org "Lombodo")
-- Dashboard → SQL Editor → New query → paste → Run

create table if not exists public.lombodo_orders (
  id bigint generated always as identity primary key,
  created_at timestamptz not null default now(),
  customer_name text not null,
  phone text not null,
  wilaya text not null,
  address text not null,
  delivery_method text not null,
  product text not null default 'أونسوبل رجالي مخملي مضلع — LOMBODO',
  color text not null,
  size text not null,
  quantity int not null default 1,
  total_dzd int not null,
  status text not null default 'new'
);

alter table public.lombodo_orders enable row level security;

-- Anyone (the shop) can place an order, but cannot read or change orders.
create policy "Anyone can place an order"
  on public.lombodo_orders for insert to anon with check (true);

-- Only logged-in users (you, with your Lombodo admin account) can read orders.
create policy "Logged-in users can read orders"
  on public.lombodo_orders for select to authenticated using (true);

-- Only logged-in users can change an order's status.
create policy "Logged-in users can update orders"
  on public.lombodo_orders for update to authenticated using (true) with check (true);

-- Table-level grants (required in addition to RLS policies).
-- Note: anon needs SELECT too, because the shop's insert returns the created row;
-- RLS has no select policy for anon, so anonymous users still cannot read any order.
grant select, insert on public.lombodo_orders to anon;
grant select, update on public.lombodo_orders to authenticated;

-- Added 2026-12-11: the service role (used by Muse's order-notification check)
-- can read and delete orders. service_role bypasses RLS but still needs
-- table-level grants, otherwise reads fail with "permission denied".
grant select, delete on public.lombodo_orders to service_role;

-- Added 2026-12-11: the delete button in admin.html.
-- Only the Lombodo admin account (el.lambada@gmail.com) can delete an order,
-- so no other logged-in account can delete orders.
grant delete on public.lombodo_orders to authenticated;
create policy "Admin can delete orders"
  on public.lombodo_orders for delete to authenticated using (auth.uid() = 'fc427346-2817-455a-b4de-3854396f788d');

-- Added 2026-12-11: Easy and Speed delivery tracking.
-- Run this block once in the Supabase SQL Editor (Dashboard → SQL Editor).
-- tracking_number is filled in admin.html when the parcel is created;
-- delivery_status / delivery_updated_at are written by the future
-- Easy and Speed status sync (service_role), which then also moves
-- the order status (Expédié / Livré / Retour) automatically.
alter table public.lombodo_orders
  add column if not exists tracking_number text,
  add column if not exists delivery_status text,
  add column if not exists delivery_updated_at timestamptz;

grant update on public.lombodo_orders to service_role;

-- Added 2026-12-11: computed stock (works from any admin browser, e.g. Nihed).
-- Run this block once in the Supabase SQL Editor (Dashboard -> SQL Editor).
-- products.json holds the BASE stock. The shop displays base minus reserved,
-- where reserved = quantities of confirmed/shipped/delivered orders.
-- Cancelled/returned/new orders reserve nothing, so a return restores stock.
-- This function returns ONLY aggregate quantities per color/size:
-- no customer names, phones or addresses are exposed to anonymous visitors.
create or replace function public.lombodo_reserved_stock()
returns table (color text, size text, reserved bigint)
language sql
stable
security definer
set search_path = public
as $$
  select color, size, sum(quantity)::bigint
  from public.lombodo_orders
  where status in ('confirmed', 'shipped', 'delivered')
  group by color, size;
$$;

revoke all on function public.lombodo_reserved_stock() from public;
grant execute on function public.lombodo_reserved_stock() to anon, authenticated;

-- Added 2026-12-11: Nihed = suivi des commandes uniquement.
-- Run this block once in the Supabase SQL Editor (Dashboard -> SQL Editor),
-- together with the lombodo_reserved_stock block above if not done yet.
-- Owner (el.lambada@gmail.com / boukheloua.mk@gmail.com): full access.
-- Nihed (hamiminihad06@gmail.com): read orders, change status and tracking
-- number only. No delete (already owner-UID only), no product/price/photo/
-- text editing (that lives in products.json on GitHub, she has no key).
-- Also disable public sign-ups: Dashboard -> Authentication -> Sign In /
-- Providers -> turn OFF "Allow new users to sign up".
drop policy if exists "Logged-in users can read orders" on public.lombodo_orders;
create policy "Owner and suivi can read orders"
  on public.lombodo_orders for select to authenticated
  using ((auth.jwt() ->> 'email') in ('el.lambada@gmail.com', 'boukheloua.mk@gmail.com', 'hamiminihad06@gmail.com'));

drop policy if exists "Logged-in users can update orders" on public.lombodo_orders;
create policy "Owner and suivi can update orders"
  on public.lombodo_orders for update to authenticated
  using ((auth.jwt() ->> 'email') in ('el.lambada@gmail.com', 'boukheloua.mk@gmail.com', 'hamiminihad06@gmail.com'))
  with check ((auth.jwt() ->> 'email') in ('el.lambada@gmail.com', 'boukheloua.mk@gmail.com', 'hamiminihad06@gmail.com'));

-- Column guard: non-owner accounts may only change status / tracking fields.
create or replace function public.lombodo_guard_order_update()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if coalesce(auth.jwt() ->> 'email', '') not in ('el.lambada@gmail.com', 'boukheloua.mk@gmail.com') then
    if new.customer_name is distinct from old.customer_name
       or new.phone is distinct from old.phone
       or new.wilaya is distinct from old.wilaya
       or new.address is distinct from old.address
       or new.delivery_method is distinct from old.delivery_method
       or new.product is distinct from old.product
       or new.color is distinct from old.color
       or new.size is distinct from old.size
       or new.quantity is distinct from old.quantity
       or new.total_dzd is distinct from old.total_dzd
       or new.created_at is distinct from old.created_at then
      raise exception 'Suivi uniquement : seuls le statut et le numero de suivi peuvent etre modifies';
    end if;
  end if;
  return new;
end;
$$;

drop trigger if exists lombodo_guard_order_update on public.lombodo_orders;
create trigger lombodo_guard_order_update
  before update on public.lombodo_orders
  for each row execute function public.lombodo_guard_order_update();

-- Added 2026-12-11: anonymous behaviour tracking (landing + boutique).
-- Run this block once in the Supabase SQL Editor (Dashboard -> SQL Editor).
-- Events are anonymous: random session id, page, event name and small props
-- (colour/size/quantity, wilaya NUMBER, delivery type, scroll depth, time,
-- form field NAMES only). No names, phones, addresses or typed values.
-- Until this block is run, the site silently drops events (insert 404)
-- and only the Meta Pixel custom events (Lombodo_<event>) are recorded.
create table if not exists public.lombodo_events (
  id bigint generated always as identity primary key,
  created_at timestamptz not null default now(),
  session_id text not null check (char_length(session_id) between 4 and 64),
  page text not null check (page in ('landing', 'boutique')),
  event text not null check (event in (
    'page_view', 'view_color', 'click_color', 'select_size',
    'select_quantity', 'select_wilaya', 'select_delivery', 'scroll_depth',
    'time_on_page', 'form_start', 'field_focus', 'submit_attempt',
    'submit_error', 'submit_success', 'sticky_click'
  )),
  color text check (color is null or char_length(color) <= 40),
  size text check (size is null or size in ('S', 'M', 'L')),
  wilaya int check (wilaya is null or wilaya between 1 and 58),
  props jsonb not null default '{}'::jsonb check (pg_column_size(props) < 2000)
);

create index if not exists lombodo_events_created_idx
  on public.lombodo_events (created_at desc);
create index if not exists lombodo_events_event_created_idx
  on public.lombodo_events (event, created_at desc);
create index if not exists lombodo_events_session_idx
  on public.lombodo_events (session_id, created_at);

alter table public.lombodo_events enable row level security;

-- Anyone (the shop pages) can insert anonymous events, nobody anonymous
-- can read them back.
drop policy if exists "Anyone can insert anonymous events" on public.lombodo_events;
create policy "Anyone can insert anonymous events"
  on public.lombodo_events for insert to anon with check (true);

-- Only the owner accounts can read the events (reports). Nihed (suivi)
-- does not need behaviour data.
drop policy if exists "Owner can read events" on public.lombodo_events;
create policy "Owner can read events"
  on public.lombodo_events for select to authenticated
  using ((auth.jwt() ->> 'email') in ('el.lambada@gmail.com', 'boukheloua.mk@gmail.com'));

grant insert on public.lombodo_events to anon;
grant select on public.lombodo_events to authenticated;
grant select, delete on public.lombodo_events to service_role;

-- ===== How to read the reports (run in the SQL Editor) =====
-- Funnel today (sessions per step):
--   select event, count(distinct session_id) as sessions, count(*) as events
--   from public.lombodo_events
--   where created_at >= date_trunc('day', now())
--   group by event order by sessions desc;
-- Most viewed / clicked colours:
--   select color, count(*) from public.lombodo_events
--   where event in ('view_color', 'click_color') and created_at > now() - interval '7 days'
--   group by color order by count desc;
-- Scroll depth reached:
--   select props->>'depth' as depth, count(distinct session_id) as sessions
--   from public.lombodo_events where event = 'scroll_depth'
--   group by depth order by depth;
-- Where the form loses people (last field focused per session):
--   select props->>'field' as field, count(distinct session_id) as sessions
--   from public.lombodo_events where event = 'field_focus'
--   group by field order by sessions desc;
-- Wilayas / sizes / delivery chosen:
--   select wilaya, count(*) from public.lombodo_events
--   where event = 'select_wilaya' group by wilaya order by count desc;
-- Average time on page (max per session):
--   select round(avg(mx)) as avg_seconds from (
--     select session_id, max((props->>'seconds')::int) as mx
--     from public.lombodo_events where event = 'time_on_page'
--     group by session_id) s;
-- One session's full journey:
--   select created_at, page, event, color, size, wilaya, props
--   from public.lombodo_events where session_id = '<id>' order by created_at;
