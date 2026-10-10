create extension if not exists pgcrypto;

create table if not exists public.devices (
  id uuid primary key default gen_random_uuid(),
  device_id text not null unique,
  name text not null,
  location text,
  hardware_version text,
  firmware_version text,
  sampling_interval_sec integer not null default 5,
  offline_after_sec integer not null default 20,
  api_key_hash text not null,
  last_seen timestamptz,
  last_received_at timestamptz,
  last_sequence bigint,
  last_buffered_records integer default 0,
  ip_address inet,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.device_configs (
  device_id text primary key references public.devices(device_id) on delete cascade,
  config jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now()
);

create table if not exists public.telemetry (
  id uuid primary key default gen_random_uuid(),
  event_id text not null unique,
  device_id text not null references public.devices(device_id) on delete cascade,
  sequence bigint,
  timestamp timestamptz not null,
  received_at timestamptz not null default now(),
  accel_x_mps2 double precision,
  accel_y_mps2 double precision,
  accel_z_mps2 double precision,
  gyro_x_dps double precision,
  gyro_y_dps double precision,
  gyro_z_dps double precision,
  tilt_deg double precision,
  tilt_delta_deg double precision,
  tilt_slope_deg_per_min double precision,
  vibration_mps2 double precision,
  soil_moisture_raw double precision,
  soil_moisture_pct double precision,
  rain_raw double precision,
  rain_rate_mm_h double precision,
  battery_pct double precision,
  battery_voltage double precision,
  wifi_rssi_dbm integer,
  buffered_records integer default 0,
  score integer,
  status text,
  factors jsonb not null default '{}'::jsonb,
  data_quality jsonb not null default '{}'::jsonb,
  raw_payload jsonb not null default '{}'::jsonb
);

create index if not exists telemetry_device_time_idx on public.telemetry(device_id, timestamp desc);
create index if not exists telemetry_device_sequence_idx on public.telemetry(device_id, sequence desc);

create table if not exists public.alerts (
  id uuid primary key default gen_random_uuid(),
  device_id text not null references public.devices(device_id) on delete cascade,
  rule_code text not null,
  severity text not null,
  state text not null default 'active',
  message text not null,
  score integer,
  latest_value double precision,
  count integer not null default 1,
  created_at timestamptz not null default now(),
  last_seen timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  acknowledged_by text,
  acknowledged_at timestamptz,
  resolved_by text,
  resolved_at timestamptz
);
create unique index if not exists alerts_open_rule_idx on public.alerts(device_id, rule_code) where state in ('active','acknowledged');
create index if not exists alerts_device_time_idx on public.alerts(device_id, created_at desc);

create table if not exists public.events (
  id uuid primary key default gen_random_uuid(),
  type text not null,
  device_id text,
  event_id text,
  sequence bigint,
  rule_code text,
  payload jsonb not null default '{}'::jsonb,
  request_id text,
  timestamp timestamptz not null default now()
);
create index if not exists events_device_time_idx on public.events(device_id, timestamp desc);

create table if not exists public.audit_logs (
  id uuid primary key default gen_random_uuid(),
  actor text not null,
  action text not null,
  target jsonb not null default '{}'::jsonb,
  metadata jsonb not null default '{}'::jsonb,
  request_id text,
  timestamp timestamptz not null default now()
);
create index if not exists audit_time_idx on public.audit_logs(timestamp desc);

alter table public.devices enable row level security;
alter table public.device_configs enable row level security;
alter table public.telemetry enable row level security;
alter table public.alerts enable row level security;
alter table public.events enable row level security;
alter table public.audit_logs enable row level security;

drop policy if exists "authenticated read devices" on public.devices;
create policy "authenticated read devices" on public.devices for select to authenticated using (true);

drop policy if exists "authenticated read configs" on public.device_configs;
create policy "authenticated read configs" on public.device_configs for select to authenticated using (true);

drop policy if exists "authenticated read telemetry" on public.telemetry;
create policy "authenticated read telemetry" on public.telemetry for select to authenticated using (true);

drop policy if exists "authenticated read alerts" on public.alerts;
create policy "authenticated read alerts" on public.alerts for select to authenticated using (true);

drop policy if exists "authenticated update alerts" on public.alerts;
create policy "authenticated update alerts" on public.alerts for update to authenticated using (true) with check (true);

drop policy if exists "authenticated read events" on public.events;
create policy "authenticated read events" on public.events for select to authenticated using (true);

drop policy if exists "authenticated read audit" on public.audit_logs;
create policy "authenticated read audit" on public.audit_logs for select to authenticated using (true);

-- No browser role is granted INSERT/UPDATE access to telemetry, devices, events, or audit_logs.
-- The ingestion Edge Function uses the server-side secret key.

create or replace function public.set_updated_at()
returns trigger language plpgsql as $$
begin new.updated_at = now(); return new; end;
$$;

drop trigger if exists devices_updated_at on public.devices;
create trigger devices_updated_at before update on public.devices for each row execute function public.set_updated_at();

drop trigger if exists alerts_updated_at on public.alerts;
create trigger alerts_updated_at before update on public.alerts for each row execute function public.set_updated_at();

-- Realtime for the low-volume prototype dashboard.
alter publication supabase_realtime add table public.telemetry;
alter publication supabase_realtime add table public.alerts;
alter publication supabase_realtime add table public.events;

-- Atomic ingestion primitive. The Edge Function validates the device credential and derives analytics;
-- this function commits the telemetry/device/event write as one database transaction.
create or replace function public.ingest_telemetry(p_payload jsonb)
returns public.telemetry
language plpgsql
security definer
set search_path = public
as $$
declare
  v public.telemetry;
  d public.devices;
  p jsonb := p_payload;
  v_device text := p->>'device_id';
  v_event text := p->>'event_id';
  v_seq bigint := nullif(p->>'sequence','')::bigint;
begin
  select * into d from public.devices where device_id = v_device for update;
  if not found then raise exception 'device_not_registered'; end if;

  if v_event is not null and exists(select 1 from public.telemetry where event_id = v_event) then
    select * into v from public.telemetry where event_id = v_event limit 1;
    return v;
  end if;

  if d.last_sequence is not null and v_seq is not null and v_seq <= d.last_sequence then
    raise exception 'sequence_rejected:%', d.last_sequence;
  end if;

  insert into public.telemetry(
    event_id, device_id, sequence, timestamp, received_at,
    accel_x_mps2, accel_y_mps2, accel_z_mps2, gyro_x_dps, gyro_y_dps, gyro_z_dps,
    tilt_deg, tilt_delta_deg, tilt_slope_deg_per_min, vibration_mps2,
    soil_moisture_raw, soil_moisture_pct, rain_raw, rain_rate_mm_h,
    battery_pct, battery_voltage, wifi_rssi_dbm, buffered_records,
    score, status, factors, data_quality, raw_payload
  ) values (
    v_event, v_device, v_seq, coalesce((p->>'timestamp')::timestamptz, now()), now(),
    (p->>'accel_x_mps2')::double precision, (p->>'accel_y_mps2')::double precision, (p->>'accel_z_mps2')::double precision,
    (p->>'gyro_x_dps')::double precision, (p->>'gyro_y_dps')::double precision, (p->>'gyro_z_dps')::double precision,
    (p->>'tilt_deg')::double precision, (p->>'tilt_delta_deg')::double precision, (p->>'tilt_slope_deg_per_min')::double precision,
    (p->>'vibration_mps2')::double precision, (p->>'soil_moisture_raw')::double precision, (p->>'soil_moisture_pct')::double precision,
    (p->>'rain_raw')::double precision, (p->>'rain_rate_mm_h')::double precision, (p->>'battery_pct')::double precision,
    (p->>'battery_voltage')::double precision, (p->>'wifi_rssi_dbm')::integer, coalesce((p->>'buffered_records')::integer,0),
    (p->>'score')::integer, p->>'status', coalesce(p->'factors','{}'::jsonb), coalesce(p->'data_quality','{}'::jsonb), p
  ) returning * into v;

  update public.devices set
    last_seen = v.timestamp, last_received_at = v.received_at, last_sequence = coalesce(v.sequence,last_sequence),
    last_buffered_records = coalesce(v.buffered_records,0), ip_address = nullif(p->>'ip_address','')::inet,
    firmware_version = coalesce(nullif(p->>'firmware_version',''), firmware_version)
  where device_id = v_device;

  insert into public.events(type, device_id, event_id, sequence, payload)
  values ('telemetry.accepted', v_device, v.event_id, v.sequence,
          jsonb_build_object('score',v.score,'status',v.status));

  return v;
end;
$$;

revoke all on function public.ingest_telemetry(jsonb) from public, anon, authenticated;
grant execute on function public.ingest_telemetry(jsonb) to service_role;

create table if not exists public.operator_roles (
  user_id uuid primary key references auth.users(id) on delete cascade,
  role text not null default 'operator' check (role in ('viewer','operator','admin')),
  created_at timestamptz not null default now()
);
alter table public.operator_roles enable row level security;

drop policy if exists "users read own role" on public.operator_roles;
create policy "users read own role" on public.operator_roles for select to authenticated using (user_id = auth.uid());

-- Revoke browser-side mutation paths. Operator actions go through Edge Functions so
-- authorization, audit logging and state transition are evaluated server-side.
drop policy if exists "authenticated update alerts" on public.alerts;

create or replace function public.is_operator()
returns boolean language sql stable security definer set search_path=public as $$
  select exists(select 1 from public.operator_roles where user_id = auth.uid() and role in ('operator','admin'));
$$;
revoke all on function public.is_operator() from public;
grant execute on function public.is_operator() to authenticated;
