# STRATA Supabase Backend

This directory moves STRATA from JSON-local persistence to Supabase Postgres + Edge Functions.

## Architecture

ESP32 -> Supabase Edge Function (`ingest-telemetry`) -> Postgres -> Realtime -> React Dashboard

The browser uses the publishable key only and reads through RLS. The Edge Function uses the server-side secret key. Never put a secret/service-role key in Vite/browser code.

## Setup

1. Create a Supabase project.
2. Run `migrations/001_strata_schema.sql` in SQL Editor (or apply it with the Supabase CLI).
3. Create an operator account under Authentication.
4. Insert a device. Generate a device key locally and store only its SHA-256 hash in `devices.api_key_hash`.
5. Deploy the function:

```bash
supabase functions deploy ingest-telemetry
```

6. Set the production function secret:

```bash
supabase secrets set SUPABASE_SECRET_KEY=YOUR_SECRET_KEY
```

7. Configure the Vite app:

```env
VITE_SUPABASE_URL=https://YOUR_PROJECT_REF.supabase.co
VITE_SUPABASE_PUBLISHABLE_KEY=YOUR_PUBLISHABLE_KEY
VITE_SUPABASE_FUNCTION_URL=https://YOUR_PROJECT_REF.supabase.co/functions/v1/ingest-telemetry
```

## Important security boundary

- Browser: publishable key + Supabase Auth + RLS.
- ESP32: device key -> Edge Function. The ESP32 never receives the Supabase secret key.
- Edge Function: validates device credential and forwards normalized telemetry to the database RPC.
- Postgres: atomic ingestion primitive, constraints, indexes, RLS.

## Local fallback

If `VITE_SUPABASE_URL` is absent, the dashboard continues using the existing local Node API. This is intentional for offline development and does not mean production data should remain in JSON.
