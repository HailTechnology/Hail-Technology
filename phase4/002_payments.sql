-- Hail Technology – Phase 4: payments. Run after 001_schema.sql.

-- One Razorpay payment can cover two tracks, so payment_id can no longer be unique on its own.
alter table public.enrollments drop constraint if exists enrollments_payment_id_key;
alter table public.enrollments add constraint enrollments_payment_track_key unique (payment_id, track_id);

create table public.orders (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  track_ids uuid[] not null,
  amount_paise integer not null check (amount_paise > 0),
  currency text not null default 'INR',
  razorpay_order_id text not null unique,
  razorpay_payment_id text,
  signature_verified boolean not null default false,   -- set by verify-payment (browser checkout callback, HMAC checked on server)
  webhook_captured boolean not null default false,     -- set by razorpay-webhook (payment.captured, HMAC checked on server)
  status text not null default 'created'
    check (status in ('created','failed','completed','duplicate','mismatch')),
  created_at timestamptz not null default now(),
  completed_at timestamptz
);

-- Razorpay may send the same event more than once; this table makes handling idempotent.
create table public.webhook_events (
  event_id text primary key,
  event text,
  received_at timestamptz not null default now()
);

alter table public.orders enable row level security;
alter table public.webhook_events enable row level security;

-- Students can read (to see payment status) but never write orders. webhook_events has no policies: service role only.
create policy "own orders read" on public.orders for select to authenticated
  using (user_id = auth.uid() or public.is_admin());

-- Creates enrollments ONLY when BOTH the signature check and the webhook capture are recorded.
-- Safe to call repeatedly and from either function; whichever confirmation arrives second completes the order.
create function public.finalize_order(p_razorpay_order_id text) returns text
language plpgsql security definer set search_path = public as $$
declare o public.orders; t uuid; n int; total int := 0;
begin
  select * into o from public.orders where razorpay_order_id = p_razorpay_order_id for update;
  if not found then return 'not_found'; end if;
  if o.status in ('completed','duplicate') then return o.status; end if;
  if not (o.signature_verified and o.webhook_captured and o.razorpay_payment_id is not null) then
    return 'pending';
  end if;
  foreach t in array o.track_ids loop
    insert into public.enrollments (user_id, track_id, status, payment_id)
    values (o.user_id, t, 'active', o.razorpay_payment_id)
    on conflict (user_id, track_id) do update
      set status = 'active', payment_id = excluded.payment_id
      where public.enrollments.status <> 'active';
    get diagnostics n = row_count;
    total := total + n;
  end loop;
  if total = 0 then   -- every track was already active: a duplicate payment, needs a manual refund
    update public.orders set status = 'duplicate' where id = o.id;
    return 'duplicate';
  end if;
  update public.orders set status = 'completed', completed_at = now() where id = o.id;
  return 'completed';
end $$;

revoke all on function public.finalize_order(text) from public, anon, authenticated;
grant execute on function public.finalize_order(text) to service_role;
