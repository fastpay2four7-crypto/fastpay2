-- Fastpay Referral System (2-level) schema + triggers
-- Run in Supabase SQL editor.
--
-- Features:
-- - Auto referral code generation on users insert (if referral_code is NULL/empty)
-- - Store inviter code in users.referred_by (referral_code of inviter)
-- - Optional referral_relations (direct/indirect pointers)
-- - referral_commissions table to ensure commissions are idempotent
-- - Trigger on orders status change to PAID to:
--   1) credit buyer wallet (amount + reward) and write transaction history
--   2) credit direct (1%) + indirect (0.5%) referrers and write transaction history

create extension if not exists pgcrypto;

-- USERS (migration-friendly)
create table if not exists users (
  id uuid primary key default gen_random_uuid()
);

alter table users add column if not exists name text;
alter table users add column if not exists email text;
alter table users add column if not exists phone text;
alter table users add column if not exists password text;
alter table users add column if not exists wallet_balance numeric not null default 0;
alter table users add column if not exists referral_code text;
alter table users add column if not exists referred_by text;
alter table users add column if not exists created_at timestamptz not null default now();

-- Unique indexes (safe to run repeatedly)
create unique index if not exists uq_users_email on users(email);
create unique index if not exists uq_users_phone on users(phone);
create unique index if not exists uq_users_referral_code on users(referral_code);

-- Self-referential FK on referral_code (optional but recommended)
do $$
begin
  if not exists (
    select 1 from pg_constraint where conname = 'users_referred_by_fk'
  ) then
    alter table users
      add constraint users_referred_by_fk
      foreign key (referred_by) references users(referral_code)
      on update cascade on delete set null;
  end if;
end $$;

create index if not exists idx_users_referral_code on users(referral_code);
create index if not exists idx_users_referred_by on users(referred_by);

-- WALLETS (canonical table name; app supports wallet/wallets)
create table if not exists wallets (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null unique references users(id) on delete cascade,
  balance numeric not null default 0,
  created_at timestamptz not null default now()
);

-- TRANSACTIONS (canonical table name; app supports transactions/wallet_transactions)
create table if not exists transactions (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references users(id) on delete cascade,
  order_id uuid null,
  amount numeric not null default 0,
  type text not null,
  status text not null default 'paid',
  description text,
  created_at timestamptz not null default now()
);

create index if not exists idx_transactions_user on transactions(user_id, created_at desc);
create index if not exists idx_transactions_type on transactions(type);

-- ORDERS (minimal columns required by app; if your table already exists, this won't modify it)
create table if not exists orders (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references users(id) on delete cascade,
  order_item_id uuid null,
  amount numeric not null default 0,
  reward numeric not null default 0,
  quota numeric not null default 0,
  currency text not null default 'INR',
  type text not null default 'buy',
  status text not null default 'pending',
  created_at timestamptz not null default now()
);

create index if not exists idx_orders_user on orders(user_id, created_at desc);
create index if not exists idx_orders_status on orders(status);

-- REFERRAL RELATIONS (optional, derived from users.referred_by)
create table if not exists referral_relations (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null unique references users(id) on delete cascade,
  direct_referrer_id uuid null references users(id) on delete set null,
  indirect_referrer_id uuid null references users(id) on delete set null,
  created_at timestamptz not null default now()
);

create index if not exists idx_ref_rel_direct on referral_relations(direct_referrer_id);
create index if not exists idx_ref_rel_indirect on referral_relations(indirect_referrer_id);

-- REFERRAL COMMISSIONS (idempotent)
create table if not exists referral_commissions (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references users(id) on delete cascade,           -- receiver
  source_user_id uuid not null references users(id) on delete cascade,    -- buyer
  level int not null check (level in (1,2)),
  rate numeric not null,
  base_amount numeric not null,
  amount numeric not null,
  source_type text not null, -- 'order'
  source_id text not null,   -- order id as text
  order_id uuid null,
  status text not null default 'credited', -- credited
  created_at timestamptz not null default now()
);

create unique index if not exists uq_ref_commission_once
on referral_commissions(user_id, source_type, source_id, level);

create index if not exists idx_ref_comm_receiver on referral_commissions(user_id, created_at desc);

-- AUTO referral_code generator
create or replace function fastpay_generate_referral_code() returns text
language plpgsql as $$
declare
  code text;
  chars text := 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  token text;
  b bytea;
  i int;
  tries int := 0;
begin
  loop
    tries := tries + 1;
    -- FP + 8 chars (no 0/O/1/I, no symbols)
    token := '';
    b := gen_random_bytes(16);
    for i in 0..7 loop
      token := token || substr(chars, (get_byte(b, i) % length(chars)) + 1, 1);
    end loop;
    code := 'FP' || token;
    if not exists (select 1 from users where referral_code = code) then
      return code;
    end if;
    if tries >= 20 then
      raise exception 'Unable to generate unique referral code';
    end if;
  end loop;
end $$;

create or replace function fastpay_users_before_insert() returns trigger
language plpgsql as $$
begin
  if new.referral_code is null or length(trim(new.referral_code)) = 0 then
    new.referral_code := fastpay_generate_referral_code();
  else
    new.referral_code := upper(trim(new.referral_code));
  end if;
  if new.referred_by is not null then
    new.referred_by := upper(trim(new.referred_by));
  end if;
  return new;
end $$;

drop trigger if exists trg_users_before_insert on users;
create trigger trg_users_before_insert
before insert on users
for each row execute function fastpay_users_before_insert();

-- Sync referral_relations from users table
create or replace function fastpay_sync_referral_relations() returns trigger
language plpgsql as $$
declare
  direct_id uuid;
  indirect_id uuid;
  direct_code text;
begin
  direct_id := null;
  indirect_id := null;

  if new.referred_by is not null then
    select id, referred_by into direct_id, direct_code
      from users where referral_code = new.referred_by limit 1;
    if direct_code is not null then
      select id into indirect_id from users where referral_code = direct_code limit 1;
    end if;
  end if;

  insert into referral_relations(user_id, direct_referrer_id, indirect_referrer_id)
  values(new.id, direct_id, indirect_id)
  on conflict (user_id) do update
    set direct_referrer_id = excluded.direct_referrer_id,
        indirect_referrer_id = excluded.indirect_referrer_id;

  return new;
end $$;

drop trigger if exists trg_users_sync_relations on users;
create trigger trg_users_sync_relations
after insert or update of referred_by on users
for each row execute function fastpay_sync_referral_relations();

-- Ensure a wallet row exists for a user_id
create or replace function fastpay_ensure_wallet(p_user uuid) returns void
language plpgsql as $$
begin
  insert into wallets(user_id, balance) values(p_user, 0)
  on conflict (user_id) do nothing;
end $$;

-- Trigger: when an order becomes PAID, credit buyer + referral commissions.
create or replace function fastpay_on_order_paid() returns trigger
language plpgsql as $$
declare
  buyer uuid;
  base numeric;
  reward numeric;
  direct_code text;
  direct_id uuid;
  indirect_code text;
  indirect_id uuid;
  direct_amt numeric;
  indirect_amt numeric;
begin
  if (tg_op <> 'UPDATE') then
    return new;
  end if;

  if lower(coalesce(old.status,'')) = 'paid' or lower(coalesce(new.status,'')) <> 'paid' then
    return new;
  end if;

  if lower(coalesce(new.type,'')) <> 'buy' then
    return new;
  end if;

  buyer := new.user_id;
  base := coalesce(new.amount, 0);
  reward := coalesce(new.reward, 0);

  -- buyer wallet credit (amount + reward) idempotent via transactions check
  perform fastpay_ensure_wallet(buyer);
  if not exists (select 1 from transactions where user_id = buyer and order_id = new.id and type = 'order_payment') then
    update wallets set balance = balance + (base + reward) where user_id = buyer;
    insert into transactions(user_id, order_id, amount, type, status, description)
    values(buyer, new.id, (base + reward), 'order_payment', 'paid', 'Order + reward credited');
  end if;

  -- direct/indirect lookup
  select referred_by into direct_code from users where id = buyer limit 1;
  if direct_code is null then
    return new;
  end if;

  select id, referred_by into direct_id, indirect_code from users where referral_code = direct_code limit 1;
  if direct_id is null then
    return new;
  end if;

  if indirect_code is not null then
    select id into indirect_id from users where referral_code = indirect_code limit 1;
  end if;

  direct_amt := round(base * 0.01, 2);
  indirect_amt := round(base * 0.005, 2);

  -- direct commission
  if direct_amt > 0 then
    insert into referral_commissions(user_id, source_user_id, level, rate, base_amount, amount, source_type, source_id, order_id, status)
    values(direct_id, buyer, 1, 0.01, base, direct_amt, 'order', new.id::text, new.id, 'credited')
    on conflict (user_id, source_type, source_id, level) do nothing;

    if found then
      perform fastpay_ensure_wallet(direct_id);
      update wallets set balance = balance + direct_amt where user_id = direct_id;
      insert into transactions(user_id, order_id, amount, type, status, description)
      values(direct_id, new.id, direct_amt, 'referral_commission', 'paid', 'Referral L1 commission (1%) from ' || new.id::text);
    end if;
  end if;

  -- indirect commission
  if indirect_id is not null and indirect_amt > 0 then
    insert into referral_commissions(user_id, source_user_id, level, rate, base_amount, amount, source_type, source_id, order_id, status)
    values(indirect_id, buyer, 2, 0.005, base, indirect_amt, 'order', new.id::text, new.id, 'credited')
    on conflict (user_id, source_type, source_id, level) do nothing;

    if found then
      perform fastpay_ensure_wallet(indirect_id);
      update wallets set balance = balance + indirect_amt where user_id = indirect_id;
      insert into transactions(user_id, order_id, amount, type, status, description)
      values(indirect_id, new.id, indirect_amt, 'referral_commission', 'paid', 'Referral L2 commission (0.5%) from ' || new.id::text);
    end if;
  end if;

  return new;
end $$;

drop trigger if exists trg_orders_on_paid on orders;
create trigger trg_orders_on_paid
after update of status on orders
for each row execute function fastpay_on_order_paid();

-- RLS (simple permissive policies for anon-key apps; tighten for production)
alter table users enable row level security;
alter table wallets enable row level security;
alter table transactions enable row level security;
alter table orders enable row level security;
alter table referral_relations enable row level security;
alter table referral_commissions enable row level security;

drop policy if exists "users_all" on users;
create policy "users_all" on users for all using (true) with check (true);

drop policy if exists "wallets_all" on wallets;
create policy "wallets_all" on wallets for all using (true) with check (true);

drop policy if exists "transactions_all" on transactions;
create policy "transactions_all" on transactions for all using (true) with check (true);

drop policy if exists "orders_all" on orders;
create policy "orders_all" on orders for all using (true) with check (true);

drop policy if exists "ref_rel_all" on referral_relations;
create policy "ref_rel_all" on referral_relations for all using (true) with check (true);

drop policy if exists "ref_comm_all" on referral_commissions;
create policy "ref_comm_all" on referral_commissions for all using (true) with check (true);
