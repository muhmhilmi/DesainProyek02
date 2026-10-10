# STRATA + Supabase commissioning checklist

## A. Supabase project

- [ ] Create project
- [ ] Run `migrations/001_strata_schema.sql`
- [ ] Create operator in Authentication > Users
- [ ] Insert operator role:

```sql
insert into public.operator_roles(user_id, role)
values ('AUTH_USER_UUID', 'admin');
```

## B. Register the ESP32 node

Generate a device key locally:

```bash
node scripts/hash-device-key.mjs STRATA-DEVICE-SECRET
```

Copy the SHA-256 output into:

```sql
insert into public.devices(device_id, name, location, api_key_hash, hardware_version)
values (
  'LEWS-001',
  'STRATA Prototype Node 01',
  'Prototype Test Bed',
  'PASTE_SHA256_HASH_HERE',
  'ESP32 + MPU6050 + Capacitive Soil + Rain Sensor'
);
```

**The plaintext device key is stored only in the ESP32 firmware. The Supabase database stores the hash.**

## C. Deploy functions

```bash
supabase functions deploy ingest-telemetry
supabase functions deploy device-heartbeat
supabase functions deploy operator-action
```

Set the server-side secret:

```bash
supabase secrets set SUPABASE_SECRET_KEY=YOUR_SUPABASE_SECRET_KEY
```

Never put that secret in `.env` variables prefixed with `VITE_`, browser code, Git, or ESP32 firmware.

## D. Frontend

Copy `.env.example` to `.env.local` and fill:

```env
VITE_SUPABASE_URL=https://YOUR_PROJECT_REF.supabase.co
VITE_SUPABASE_PUBLISHABLE_KEY=YOUR_PUBLISHABLE_KEY
VITE_SUPABASE_FUNCTION_URL=https://YOUR_PROJECT_REF.supabase.co/functions/v1/ingest-telemetry
```

Then:

```bash
npm install
npm run dev
```

The presence of the Supabase variables automatically switches the dashboard from local JSON mode to Supabase mode.

## E. ESP32

Set in `firmware_esp32_telemetry.ino`:

- Wi-Fi SSID/password
- Supabase function URLs
- device key
- confirmed GPIO mapping
- verified battery ADC divider (if used)
- actual soil calibration only after measurement

Do not place the Supabase publishable/secret key in firmware. Only the per-device telemetry credential belongs there.

## F. Golden packet test

Send exactly one physical telemetry event and trace:

`Sensor -> ESP32 -> Edge Function -> Postgres telemetry -> Risk -> Dashboard -> Realtime`

Record the same `event_id` at every layer.

## G. Offline/replay test

1. Generate sequences N, N+1, N+2.
2. Disconnect Wi-Fi.
3. Confirm the ESP32 queue grows.
4. Reconnect Wi-Fi.
5. Confirm replay is accepted once.
6. Confirm duplicate event IDs are not inserted twice.
7. Confirm sequence integrity remains visible.
