-- STRATA LEWS schema. Tables are accessed by the Node.js API using the
-- server-only SUPABASE_SERVICE_ROLE_KEY. Do not expose that key to browser/ESP32.
create table if not exists public.strata_readings (
  event_id text primary key,
  device_id text not null,
  "timestamp" timestamptz not null,
  data jsonb not null
);
create index if not exists strata_readings_device_timestamp_idx
  on public.strata_readings (device_id, "timestamp" desc);

create table if not exists public.strata_devices (
  device_id text primary key,
  data jsonb not null
);

create table if not exists public.strata_configs (
  device_id text primary key,
  data jsonb not null
);

create table if not exists public.strata_alerts (
  id text primary key,
  device_id text not null,
  rule_code text not null,
  state text not null,
  created_at timestamptz not null,
  data jsonb not null
);
create index if not exists strata_alerts_device_created_idx
  on public.strata_alerts (device_id, created_at desc);
create index if not exists strata_alerts_device_rule_state_idx
  on public.strata_alerts (device_id, rule_code, state);

create table if not exists public.strata_events (
  id text primary key,
  device_id text,
  "timestamp" timestamptz not null,
  data jsonb not null
);
create index if not exists strata_events_device_timestamp_idx
  on public.strata_events (device_id, "timestamp" desc);

create table if not exists public.strata_audit (
  id text primary key,
  "timestamp" timestamptz not null,
  target_device_id text,
  data jsonb not null
);
create index if not exists strata_audit_timestamp_idx
  on public.strata_audit ("timestamp" desc);

-- Block direct browser access. The Node API accesses these tables server-side.
alter table public.strata_readings enable row level security;
alter table public.strata_devices enable row level security;
alter table public.strata_configs enable row level security;
alter table public.strata_alerts enable row level security;
alter table public.strata_events enable row level security;
alter table public.strata_audit enable row level security;


-- Explicit server-role grants. RLS remains enabled for browser roles.
grant all on table public.strata_readings to service_role;
grant all on table public.strata_devices to service_role;
grant all on table public.strata_configs to service_role;
grant all on table public.strata_alerts to service_role;
grant all on table public.strata_events to service_role;
grant all on table public.strata_audit to service_role;
