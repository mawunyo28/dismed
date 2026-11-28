-- Dismed schema for Neon Postgres.
-- Safe to run more than once: every statement is idempotent.
-- Apply with:  pnpm db:setup   (reads DATABASE_URL from .env.local)

create extension if not exists pgcrypto;

-- ── Auth ────────────────────────────────────────────────────────────────────

create table if not exists app_users (
  id            uuid primary key default gen_random_uuid(),
  email         text not null unique,
  password_hash text not null,
  created_at    timestamptz not null default now()
);

create table if not exists app_sessions (
  token_hash text primary key,          -- sha256 of the cookie value
  user_id    uuid not null references app_users(id) on delete cascade,
  expires_at timestamptz not null,
  created_at timestamptz not null default now()
);
create index if not exists app_sessions_user_idx on app_sessions(user_id);

-- ── App data ────────────────────────────────────────────────────────────────

create table if not exists profiles (
  id         uuid primary key references app_users(id) on delete cascade,
  full_name  text,
  created_at timestamptz not null default now()
);

create table if not exists devices (
  id           uuid primary key default gen_random_uuid(),
  owner_id     uuid not null references app_users(id) on delete cascade,
  label        text,
  device_key   text not null unique,
  firmware     text,
  is_online    boolean not null default false,
  last_seen_at timestamptz,
  created_at   timestamptz not null default now()
);
create index if not exists devices_owner_idx on devices(owner_id);

create table if not exists compartments (
  id              uuid primary key default gen_random_uuid(),
  device_id       uuid not null references devices(id) on delete cascade,
  slot            integer not null,
  medication_name text,
  dosage_mg       double precision,
  pill_count      integer not null default 0,
  capacity        integer not null default 30,
  updated_at      timestamptz not null default now(),
  unique (device_id, slot)
);

create table if not exists schedules (
  id             uuid primary key default gen_random_uuid(),
  device_id      uuid not null references devices(id) on delete cascade,
  compartment_id uuid not null references compartments(id) on delete cascade,
  dispense_time  time not null,
  days_of_week   integer[] not null default '{0,1,2,3,4,5,6}',
  pills_per_dose integer not null default 1,
  active         boolean not null default true,
  created_at     timestamptz not null default now()
);
create index if not exists schedules_device_idx on schedules(device_id);

create table if not exists dispense_events (
  id             uuid primary key default gen_random_uuid(),
  device_id      uuid not null references devices(id) on delete cascade,
  compartment_id uuid references compartments(id) on delete set null,
  slot           integer,
  status         text not null,
  triggered_by   text not null default 'schedule',
  dispensed_at   timestamptz not null default now()
);
create index if not exists dispense_events_device_idx on dispense_events(device_id, dispensed_at desc);

create table if not exists dispense_commands (
  id          uuid primary key default gen_random_uuid(),
  device_id   uuid not null references devices(id) on delete cascade,
  slot        integer not null,
  status      text not null default 'pending',
  demo        boolean not null default false,
  created_at  timestamptz not null default now(),
  executed_at timestamptz
);
create index if not exists dispense_commands_device_idx on dispense_commands(device_id, status, created_at);

create table if not exists notifications (
  id         uuid primary key default gen_random_uuid(),
  owner_id   uuid not null references app_users(id) on delete cascade,
  title      text not null,
  body       text,
  category   text default 'general',
  read       boolean not null default false,
  created_at timestamptz not null default now()
);
create index if not exists notifications_owner_idx on notifications(owner_id, created_at desc);

-- Environmental readings posted by the device (temperature / humidity).
create table if not exists medibot (
  id          uuid primary key default gen_random_uuid(),
  temperature double precision,
  humidity    double precision,
  created_at  timestamptz not null default now()
);

-- Every new device gets compartments 1–3 (the setup wizard updates them).
create or replace function create_default_compartments() returns trigger
language plpgsql as $$
begin
  insert into compartments (device_id, slot)
  select new.id, s from generate_series(1, 3) as s
  on conflict (device_id, slot) do nothing;
  return new;
end $$;

drop trigger if exists devices_default_compartments on devices;
create trigger devices_default_compartments
  after insert on devices
  for each row execute function create_default_compartments();
