# STRATA LEWS — End-to-End Engineering Prototype Level 2

STRATA adalah prototype Landslide Early Warning System dengan jalur data end-to-end dari sensor fisik, ESP32 edge node, jaringan, API, persistent storage, rule/risk engine, alert lifecycle, sampai dashboard monitoring.

## Level 2 capabilities

### Edge / ESP32
- Actual telemetry only; no random/dummy sensor values.
- NTP timestamp.
- Monotonic sequence number + event ID.
- Local store-and-forward queue using LittleFS.
- Retry/replay after Wi-Fi/API recovery.
- Heartbeat endpoint.
- Buffered-record visibility.
- Explicit calibration boundaries for soil, rain, and battery.

### Backend / API
- Device registry and lifecycle: `online`, `degraded`, `offline`, `never_connected`.
- Payload validation and normalization.
- Duplicate protection using `event_id`.
- Sequence protection using device `last_sequence`.
- Persistent JSON store with atomic writes and per-file write locking.
- Trend calculation for tilt rate-of-change.
- Rule-based Risk Index with explicit weights/thresholds.
- Alert persistence: conditions must persist for configurable samples before activation.
- Alert lifecycle: `active` → `acknowledged` → `resolved`.
- Event/audit log.
- Optional API-key authentication for device write endpoints.

### Dashboard
- Live telemetry.
- Historical telemetry.
- Device health.
- Data quality.
- Buffered records.
- Tilt trend.
- Alert management.
- CSV export.
- Explicit offline/empty states; no fabricated numbers.

## Architecture

```text
Physical sensors
   │
   ▼
ESP32 Edge Node
   ├── calibration boundary
   ├── local processing
   ├── sequence/event ID
   ├── LittleFS queue
   └── NTP time
   │
   ├── Wi-Fi unavailable ──► local queue
   │
   ▼
HTTP API
   ├── authentication
   ├── validation
   ├── duplicate/sequence protection
   ├── normalization
   ├── trend calculation
   └── risk + alert engine
   │
   ▼
Persistent JSON store
   ├── readings
   ├── devices
   ├── alerts
   ├── events
   └── configs
   │
   ▼
React monitoring dashboard
```

## Run locally

Install dependencies:

```bash
npm install
```

Start API:

```bash
npm run server
```

Start frontend in another terminal:

```bash
npm run dev
```

Open the Vite URL shown in the terminal, normally `http://localhost:5173`.

## Optional API authentication

Copy `.env.example` to `.env` and set:

```text
LEWS_API_KEY=your-device-key
```

Then restart the API. ESP32 must send the same value through `X-Device-Key`.

## ESP32 commissioning

1. Set Wi-Fi SSID/password.
2. Set `API_URL` and `HEARTBEAT_URL` to the computer's LAN IP; never use `localhost` on ESP32.
3. Verify the computer firewall allows TCP port `3001` on the local network.
4. Upload firmware and open Serial Monitor at 115200 baud.
5. Confirm MPU6050 is detected and readings are physically plausible.
6. Confirm telemetry reaches `POST /api/telemetry`.
7. Temporarily disable Wi-Fi and verify queue records appear in LittleFS.
8. Re-enable Wi-Fi and verify queued records are replayed.
9. Only after calibration, enable soil moisture percentage/rain rate/battery voltage fields.

## API endpoints

- `GET /api/health`
- `GET /api/devices`
- `GET /api/dashboard?device_id=LEWS-001&hours=24`
- `GET /api/telemetry?device_id=LEWS-001&limit=200`
- `GET /api/alerts`
- `GET /api/events`
- `GET /api/config?device_id=LEWS-001`
- `POST /api/telemetry`
- `POST /api/heartbeat`
- `PATCH /api/alerts/:id`

## Integration smoke test

With the API running:

```bash
node scripts/smoke-test.mjs
```

The test verifies health, three telemetry writes, duplicate protection, dashboard retrieval, trend fields, and device registration.

## Important engineering boundaries

- Risk Index is a prototype rule-based indicator, not a validated probability of landslide occurrence.
- `vibration_mps2` is currently derived from acceleration magnitude deviation from gravity. It should not be presented as a fully validated vibration metric until filtering/windowing is implemented and tested.
- Soil moisture percentage requires actual dry/wet calibration.
- Rain rate in mm/h requires physical calibration of the installed rain sensor.
- Battery percentage requires verified ADC voltage-divider hardware.
- JSON persistence is appropriate for this self-contained prototype but should be migrated to PostgreSQL/TimescaleDB when telemetry volume or device count grows.

## Next Level 2 commissioning order

1. Validate physical sensor readings on ESP32.
2. Validate telemetry POST from ESP32 to the API.
3. Validate local queue/replay with intentional Wi-Fi interruption.
4. Calibrate soil moisture and battery measurement.
5. Calibrate rain sensor if it remains in the final hardware.
6. Validate alert persistence and acknowledgement/resolution.
7. Run end-to-end test scenarios on the acrylic test-bed.
8. Record actual test evidence before enabling any TinyML layer.
