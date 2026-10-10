# STRATA — Supabase Cloud Backend

STRATA now supports two backend modes:

1. **Supabase Cloud (recommended):** Postgres + Edge Functions + Auth + RLS + Realtime.
2. **Local Development:** existing Node.js JSON API for offline development.

When `VITE_SUPABASE_URL` and `VITE_SUPABASE_PUBLISHABLE_KEY` are configured, the dashboard automatically uses Supabase.

## Cloud architecture

```text
ESP32
  │ HTTPS + X-Device-Key
  ▼
Supabase Edge Function
  │ validate device + derive metrics
  ▼
Postgres RPC / transaction
  ├── telemetry
  ├── devices
  └── events
       │
       ├── Risk / Alert state
       └── Realtime
             ▼
       STRATA Dashboard
             │
       Supabase Auth + RLS
```

The browser never receives the Supabase secret/service-role key. Operator alert actions are server-side Edge Function operations and create audit records.

See `supabase/SETUP_CHECKLIST.md` for commissioning.
