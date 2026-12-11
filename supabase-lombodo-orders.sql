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
