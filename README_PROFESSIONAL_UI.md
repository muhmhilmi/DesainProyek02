# STRATA Professional Monitoring UI

Versi ini menyusun ulang antarmuka STRATA menjadi dashboard monitoring bergaya enterprise/digital product:

- light neutral canvas
- white surfaces with subtle borders and shadows
- restrained blue accent
- green/yellow/red reserved for operational states
- dense but readable monitoring cards
- clear hierarchy between navigation, system status, telemetry and alerts
- no simulated telemetry values
- explicit connection state when backend is unavailable

Data tetap berasal dari backend aktual melalui endpoint telemetri. UI tidak membuat angka sensor palsu.

## Run

```bash
npm install
npm run server
npm run dev
```

Frontend: http://localhost:5173
Backend: http://localhost:3001

## Backend modes

The dashboard now supports Supabase Cloud as the primary backend. When Supabase environment variables are configured, the UI reads from Postgres through Supabase Auth/RLS and subscribes to telemetry/alert/event changes with Realtime. The local Node/JSON service remains available as a development fallback.
