# STRATA LEWS — Level 3

## Integrated Engineering & Research Prototype

Level 3 extends the STRATA prototype into an end-to-end system with explicit boundaries for device identity, telemetry integrity, operational state, alert lifecycle, auditability, and experiment-oriented data collection.

### Architecture

`Sensors → ESP32 Edge → Wi-Fi → Ingestion API → Persistent telemetry → Analytics/Risk → Alert lifecycle → Dashboard/Operator → Audit`

### Implemented controls

- Device authentication through `X-Device-Key` when `LEWS_API_KEY` is configured.
- Operator authentication for alert/config/audit operations through `X-Operator-Key` when `STRATA_OPERATOR_KEY` is configured.
- Request IDs for traceability.
- Request body size limit.
- Rate limiting.
- Security response headers.
- Telemetry schema normalization and basic numeric validation.
- Event ID duplicate protection.
- Monotonic sequence protection.
- Sequence-gap detection and persisted `sequence_gap_before` metadata.
- Device heartbeat and online/degraded/offline state.
- Store-and-forward queue in ESP32 firmware.
- Persistent ESP32 sequence number using Preferences so reboot does not reset the sequence.
- Alert candidate/persistence/active/acknowledged/resolved lifecycle.
- Operator audit trail in `data/audit.json`.
- Runtime configuration endpoint with operator authentication.
- Raw rain value support without pretending raw wetness is calibrated mm/h.
- Soil/battery/rain calibration boundaries remain explicit.

### API

- `GET /api/health`
- `POST /api/telemetry`
- `POST /api/heartbeat`
- `GET /api/devices`
- `GET /api/dashboard?device_id=LEWS-001&hours=24`
- `GET /api/telemetry?device_id=LEWS-001&limit=200`
- `GET /api/alerts`
- `PATCH /api/alerts/:id`
- `GET /api/config?device_id=LEWS-001`
- `PATCH /api/config`
- `GET /api/events`
- `GET /api/audit`

### Environment

```bash
PORT=3001
LEWS_API_KEY=replace-with-device-secret
STRATA_OPERATOR_KEY=replace-with-operator-secret
CORS_ORIGIN=http://localhost:5173
```

For a classroom/local prototype, the keys may be left empty. For any network-exposed deployment, configure authentication and use HTTPS/TLS at the deployment boundary.

### Run

```bash
npm install
npm run server
```

In another terminal:

```bash
npm run dev
```

### Level 3 smoke test

The smoke test uses transient synthetic telemetry only to verify software behavior. It does **not** constitute physical sensor validation.

```bash
API_BASE=http://localhost:3001 \
LEWS_API_KEY=replace-with-device-secret \
STRATA_OPERATOR_KEY=replace-with-operator-secret \
node scripts/smoke-test.mjs
```

Expected result:

```text
STRATA Level 3 smoke test: PASS
Duplicate: PASS
Sequence gap: 1
```

### Important engineering boundaries

1. `soil_moisture_pct` is only meaningful after calibration on the actual sensor and test medium.
2. The rain sensor currently provides `rain_raw`; `rain_rate_mm_h` must not be fabricated without physical calibration.
3. Battery percentage requires a verified voltage-divider/ADC path before enabling the firmware calculation.
4. `vibration_mps2` is a derived acceleration-magnitude deviation and is not yet a validated landslide feature.
5. Risk Index is a rule-based prototype indicator, not a validated probability of landslide occurrence.
6. JSON persistence is appropriate for a self-contained prototype; PostgreSQL/TimescaleDB should be considered for scale and long-duration experiments.
7. TinyML should be trained only after actual telemetry, controlled experiments, labeling, and validation data exist.

### Level 3 Definition of Done

A full Level 3 demonstration is complete when a real sensor packet can travel from the physical node to the API, survive duplicate/sequence validation, persist, appear in the dashboard, influence the rule-based risk engine, create an alert after persistence criteria, be acknowledged/resolved by an authorized operator, and leave an audit trail.
