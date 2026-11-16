import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity, AlertTriangle, Battery, Bell, CheckCircle2, ChevronRight, CircleGauge,
  CloudRain, Database, Download, Droplets, Gauge, History, Menu, Mountain,
  RefreshCw, Search, Server, Settings2, ShieldCheck, Signal, Timer, Wifi, WifiOff,
  Waves, X, Zap, ArrowUpRight, Clock3, Layers3, Radio, ClipboardCheck
} from 'lucide-react';
import { ResponsiveContainer, LineChart, Line, AreaChart, Area, XAxis, YAxis, CartesianGrid, Tooltip } from 'recharts';
import { fetchDashboard, fetchDevices, fetchHealth, updateAlert, subscribeToDevice, backendMode } from './api';
import './App.css';

const eventTs = r => r?.recorded_at || r?.timestamp;

const STATUS = {
  aman: { label: 'Aman', fg: '#13865a', bg: '#eaf8f1', line: '#bfe8d3' },
  waspada: { label: 'Waspada', fg: '#966600', bg: '#fff7dd', line: '#f0d99a' },
  siaga: { label: 'Siaga', fg: '#b35a00', bg: '#fff0e3', line: '#f2c49d' },
  awas: { label: 'Awas', fg: '#b42333', bg: '#ffedef', line: '#f0c1c8' },
  belum_terkalibrasi: { label: 'Belum terkalibrasi', fg: '#667585', bg: '#f1f4f7', line: '#dbe2e8' },
  belum_ada_data: { label: 'Menunggu data', fg: '#667585', bg: '#f1f4f7', line: '#dbe2e8' },
};

const fmt = ts => ts ? new Date(ts).toLocaleString('id-ID', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit', second: '2-digit' }) : '—';
const clock = ts => ts ? new Date(ts).toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit', second: '2-digit' }) : '—';
const relative = ts => {
  if (!ts) return '—';
  const seconds = Math.max(0, (Date.now() - new Date(ts).getTime()) / 1000);
  if (seconds < 60) return `${Math.round(seconds)} dtk`;
  if (seconds < 3600) return `${Math.round(seconds / 60)} mnt`;
  return `${Math.round(seconds / 3600)} jam`;
};
const num = (v, digits = 1) => typeof v === 'number' && Number.isFinite(v) ? v.toFixed(digits) : '—';
const metricStatus = (value, score, rawValue) => {
  if (value == null) return rawValue != null ? 'belum_terkalibrasi' : 'belum_ada_data';
  if (score == null) return 'belum_ada_data';
  return score > 75 ? 'siaga' : score > 50 ? 'waspada' : 'aman';
};

function StatusPill({ status, online }) {
  const c = online === false ? { label: 'Offline', fg: '#b42333', bg: '#ffedef', line: '#f0c1c8' } : (STATUS[status] || STATUS.belum_ada_data);
  return <span className="status-pill" style={{ color: c.fg, background: c.bg, borderColor: c.line }}><i style={{ background: c.fg }} />{c.label}</span>;
}

function Empty({ title = 'Menunggu telemetri aktual', copy = 'Belum ada data perangkat yang tersimpan. STRATA tidak menampilkan angka simulasi.' }) {
  return <div className="empty-state"><div className="empty-mark"><Radio size={21} /></div><h3>{title}</h3><p>{copy}</p></div>;
}

function MetricCard({ icon: Icon, label, value, unit, status = 'belum_ada_data', sub, series = [], onClick }) {
  const c = STATUS[status] || STATUS.belum_ada_data;
  return <article className={`metric-card ${onClick ? 'interactive' : ''}`} onClick={onClick}>
    <div className="metric-head"><span className="metric-icon"><Icon size={17} /></span><span className="metric-label">{label}</span><span className="metric-state" style={{ color: c.fg, background: c.bg }}>{c.label}</span></div>
    <div className="metric-number">{value}<small>{unit}</small></div>
    {series.length > 1 ? <div className="metric-spark"><ResponsiveContainer width="100%" height={44}><LineChart data={series}><Line dataKey="v" type="monotone" dot={false} stroke={c.fg} strokeWidth={2} /></LineChart></ResponsiveContainer></div> : <div className="spark-placeholder">Belum cukup sampel</div>}
    <div className="metric-sub">{sub}</div>
  </article>;
}

function HealthBar({ icon: Icon, label, value, unit = '', percent, tone = 'normal' }) {
  const width = Number.isFinite(Number(percent)) ? Math.max(0, Math.min(100, Number(percent))) : 0;
  return <div className="health-row"><div className="health-label"><span><Icon size={14} />{label}</span><b>{value ?? '—'}{value != null ? unit : ''}</b></div><div className="health-track"><i className={tone} style={{ width: `${width}%` }} /></div></div>;
}

function App() {
  const [deviceId, setDeviceId] = useState('LEWS-001');
  const [data, setData] = useState(null);
  const [devices, setDevices] = useState([]);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [now, setNow] = useState(new Date());
  const [range, setRange] = useState(24);
  const [tab, setTab] = useState('overview');
  const [mobile, setMobile] = useState(false);
  const [selectedMetric, setSelectedMetric] = useState('tilt');
  const [selectedAlert, setSelectedAlert] = useState(null);
  const [search, setSearch] = useState('');
  const [lastRealtime, setLastRealtime] = useState(null);
  const [streamStatus, setStreamStatus] = useState('connecting');
  const [backendLabel, setBackendLabel] = useState(backendMode);
  const dashboardContextRef = useRef({ deviceId: null, range: null });
  const liveReadingsRef = useRef([]);

  const load = useCallback(async () => {
    try {
      setError('');
      const [dashboard, deviceList, health] = await Promise.all([fetchDashboard(deviceId, range), fetchDevices(), fetchHealth()]);
      const cutoff = Date.now() - range * 3600e3;
      const buffered = liveReadingsRef.current.filter(row => row.device_id === deviceId && new Date(eventTs(row)).getTime() >= cutoff);
      const knownIds = new Set((dashboard.readings || []).flatMap(row => [row.id, row.event_id]).filter(Boolean));
      const readings = [...(dashboard.readings || []), ...buffered.filter(row => !knownIds.has(row.id) && !knownIds.has(row.event_id))]
        .sort((a, b) => new Date(eventTs(a)).getTime() - new Date(eventTs(b)).getTime()).slice(-5000);
      const latest = readings.at(-1) || dashboard.latest;
      const result = {
        ...dashboard,
        readings,
        latest,
        telemetryCount: Math.max(dashboard.telemetryCount || 0, readings.length),
        risk: latest ? { score: latest.score ?? null, status: latest.status || 'belum_ada_data', factors: latest.factors || {} } : dashboard.risk,
      };
      setData(result);
      dashboardContextRef.current = { deviceId, range };
      setDevices(deviceList);
      setBackendLabel(health.storage === 'mongodb-atlas' ? 'MONGODB ATLAS + SSE' : 'JSON LOCAL + SSE');
    } catch (e) {
      setError(e.message || 'Gagal mengambil data');
    } finally {
      setLoading(false);
    }
  }, [deviceId, range]);

  useEffect(() => {
    load();
    const unsubscribe = subscribeToDevice(deviceId, (packet) => {
      setLastRealtime(new Date());
      if (packet.type === 'telemetry' && packet.reading) {
        const incoming = packet.reading;
        liveReadingsRef.current = [...liveReadingsRef.current.filter(row => row.id !== incoming.id && row.event_id !== incoming.event_id), incoming].slice(-500);
        if (dashboardContextRef.current.deviceId !== deviceId || dashboardContextRef.current.range !== range) {
          load();
          return;
        }
        setData(previous => {
          if (!previous) return previous;
          const currentRows = previous.readings || [];
          const known = currentRows.some(row => row.id === incoming.id || row.event_id === incoming.event_id);
          const cutoff = Date.now() - range * 3600e3;
          const readings = known ? currentRows : [...currentRows, incoming]
            .filter(row => new Date(eventTs(row)).getTime() >= cutoff)
            .sort((a, b) => new Date(eventTs(a)).getTime() - new Date(eventTs(b)).getTime())
            .slice(-5000);
          const isNew = !known;
          const isAtLeastAsRecent = !previous.latest || new Date(eventTs(incoming)).getTime() >= new Date(eventTs(previous.latest)).getTime();
          const latest = isAtLeastAsRecent ? incoming : previous.latest;
          return {
            ...previous,
            latest,
            readings,
            telemetryCount: isNew ? previous.telemetryCount + 1 : previous.telemetryCount,
            risk: latest ? { score: latest.score ?? null, status: latest.status || 'belum_ada_data', factors: latest.factors || {} } : previous.risk,
            dataQuality: {
              ...previous.dataQuality,
              total: readings.length,
              sequenceGaps: readings.filter(row => row.data_quality?.sequence_gap || row.sequence_gap_before > 0).length,
              latestIngestLatencyMs: latest?.ingest_latency_ms ?? previous.dataQuality?.latestIngestLatencyMs,
            },
            device: previous.device ? {
              ...previous.device,
              last_seen: incoming.timestamp,
              last_received_at: incoming.received_at,
              last_sequence: incoming.sequence ?? previous.device.last_sequence,
              last_buffered_records: incoming.buffered_records ?? previous.device.last_buffered_records,
              status: { state: 'online', online: true, age_sec: 0 },
            } : previous.device,
          };
        });
      } else if (packet.type === 'alert' && packet.alert) {
        const incomingAlert = packet.alert;
        setData(previous => previous ? {
          ...previous,
          alerts: [incomingAlert, ...(previous.alerts || []).filter(alert => alert.id !== incomingAlert.id)],
        } : previous);
      } else if (packet.type === 'event' && packet.event) {
        const incomingEvent = packet.event;
        setData(previous => previous ? {
          ...previous,
          events: [incomingEvent, ...(previous.events || []).filter(event => event.id !== incomingEvent.id)].slice(0, 100),
        } : previous);
      }
    }, setStreamStatus);
    const poll = setInterval(load, 60000);
    const tick = setInterval(() => setNow(new Date()), 1000);
    return () => { unsubscribe(); clearInterval(poll); clearInterval(tick); };
  }, [deviceId, range, load]);

  const latest = data?.latest;
  const risk = data?.risk || {};
  const riskStatus = STATUS[risk.status] || STATUS.belum_ada_data;
  const online = data?.device?.status?.online === true;
  const healthState = data?.device?.status?.state || 'never_connected';
  const alerts = data?.alerts || [];
  const activeAlerts = alerts.filter(a => a.state !== 'resolved');
  const chart = useMemo(() => (data?.readings || []).slice(-180).map(r => ({
    t: new Date(eventTs(r)).getTime(),
    tilt: r.tilt_deg,
    moisture: r.soil_moisture_pct,
    moistureRaw: r.soil_moisture_raw,
    vibration: r.vibration_mps2,
    rain: r.rain_rate_mm_h,
    rainRaw: r.rain_raw,
  })), [data]);

  const chartConfig = {
    tilt: { label: 'Kemiringan', unit: '°', key: 'tilt', icon: Mountain, digits: 2 },
    moisture: { label: 'Kelembapan tanah', unit: latest?.soil_moisture_pct != null ? '%' : 'ADC', key: latest?.soil_moisture_pct != null ? 'moisture' : 'moistureRaw', icon: Droplets, digits: latest?.soil_moisture_pct != null ? 1 : 0 },
    vibration: { label: 'Perubahan percepatan', unit: 'm/s²', key: 'vibration', icon: Waves, digits: 3 },
    rain: { label: 'Hujan', unit: latest?.rain_rate_mm_h != null ? 'mm/j' : 'ADC', key: latest?.rain_rate_mm_h != null ? 'rain' : 'rainRaw', icon: CloudRain, digits: latest?.rain_rate_mm_h != null ? 1 : 0 },
  };
  const activeChart = chartConfig[selectedMetric];
  const chartData = chart.filter(x => x[activeChart.key] != null);

  const filteredDevices = devices.filter(d => `${d.device_id} ${d.name || ''} ${d.location || ''}`.toLowerCase().includes(search.toLowerCase()));

  const acknowledge = async (id, state) => {
    await updateAlert(id, state);
    await load();
    setSelectedAlert(null);
  };

  const exportCsv = () => {
    const rows = data?.readings || [];
    if (!rows.length) return;
    const headers = ['recorded_at', 'device_id', 'sequence', 'tilt_deg', 'soil_moisture_pct', 'soil_moisture_raw', 'rain_rate_mm_h', 'rain_raw', 'vibration_mps2', 'battery_pct', 'wifi_rssi_dbm', 'score', 'status'];
    const csv = [headers.join(','), ...rows.map(r => headers.map(k => JSON.stringify(r[k] ?? '')).join(','))].join('\n');
    const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv' }));
    const a = document.createElement('a'); a.href = url; a.download = `STRATA-${deviceId}-telemetry.csv`; a.click(); URL.revokeObjectURL(url);
  };

  const nav = [
    ['overview', 'Overview', CircleGauge], ['telemetry', 'Live Telemetry', Activity], ['alerts', 'Alerts', Bell],
    ['device', 'Device Health', Server], ['audit', 'Audit Trail', History],
  ];

  return <div className="app-shell">
    <aside className={`sidebar ${mobile ? 'open' : ''}`}>
      <div className="brand"><div className="brand-mark"><Mountain size={19} /></div><div><b>STRATA</b><span>LEWS CONTROL CENTER</span></div><button className="mobile-close" onClick={() => setMobile(false)}><X size={18} /></button></div>
      <div className="side-section-label">MONITORING NODE</div>
      <div className="node-selector"><div className="node-select-head"><span>ACTIVE NODE</span><span className="node-live"><i />{online ? 'ONLINE' : 'OFFLINE'}</span></div><select value={deviceId} onChange={e => setDeviceId(e.target.value)}>{devices.length ? devices.map(d => <option key={d.device_id} value={d.device_id}>{d.device_id}</option>) : <option value="LEWS-001">LEWS-001</option>}</select><small>{data?.device?.location || 'Lokasi belum ditetapkan'}</small></div>
      <div className="side-section-label nav-label">CONTROL ROOM</div>
      <nav>{nav.map(([id, label, Icon]) => <button key={id} className={tab === id ? 'active' : ''} onClick={() => { setTab(id); setMobile(false); }}><Icon size={17} /><span>{label}</span>{id === 'alerts' && activeAlerts.length > 0 ? <em>{activeAlerts.length}</em> : null}</button>)}</nav>
      <div className="side-bottom"><div className="api-status"><span>BACKEND</span><b className={error ? 'bad' : 'good'}><i />{error ? 'Disconnected' : backendLabel}</b></div><div className="side-meta"><ShieldCheck size={14} /><span>Device telemetry<br />Stream {streamStatus}{lastRealtime ? ` · ${clock(lastRealtime)}` : ''}</span></div><div className="side-version">STRATA / LEWS · Level 3</div></div>
    </aside>

    <main>
      <header className="topbar"><div className="crumb"><button className="mobile-menu" onClick={() => setMobile(true)}><Menu size={20} /></button><div><span>STRATA / {nav.find(n => n[0] === tab)?.[1]}</span><b>{deviceId}</b></div></div><div className="top-actions"><div className="global-search"><Search size={15} /><input value={search} onChange={e => setSearch(e.target.value)} placeholder="Search device..." /></div><div className="server-time"><Clock3 size={14} />{now.toLocaleTimeString('id-ID')}</div><StatusPill status={risk.status} online={online} /></div></header>

      <div className="content">
        {error && <div className="error-banner"><WifiOff size={17} /><div><b>Ingestion API tidak dapat diakses</b><span>{error}. Data terakhir yang sudah termuat tetap dapat ditinjau.</span></div><button onClick={load}><RefreshCw size={14} /> Retry</button></div>}
        {loading && !data ? <Loading /> : null}

        {tab === 'overview' && <Overview data={data} latest={latest} risk={risk} riskStatus={riskStatus} online={online} healthState={healthState} chart={chart} activeAlerts={activeAlerts} range={range} setRange={setRange} selectedMetric={selectedMetric} setSelectedMetric={setSelectedMetric} chartConfig={chartConfig} chartData={chartData} load={load} exportCsv={exportCsv} setTab={setTab} setSelectedAlert={setSelectedAlert} />}
        {tab === 'telemetry' && <TelemetryPage data={data} exportCsv={exportCsv} />}
        {tab === 'alerts' && <AlertsPage alerts={alerts} onAction={acknowledge} onSelect={setSelectedAlert} />}
        {tab === 'device' && <DevicePage data={data} latest={latest} />}
        {tab === 'audit' && <AuditPage data={data} />}
      </div>
    </main>
    {selectedAlert && <AlertModal alert={selectedAlert} close={() => setSelectedAlert(null)} onAction={acknowledge} />}
  </div>;
}

function Overview({ data, latest, risk, riskStatus, online, healthState, chart, activeAlerts, range, setRange, selectedMetric, setSelectedMetric, chartConfig, chartData, load, exportCsv, setTab, setSelectedAlert }) {
  const quality = data?.dataQuality?.completePct;
  const sequenceGaps = data?.dataQuality?.sequenceGaps ?? 0;
  const latestLatency = data?.dataQuality?.latestIngestLatencyMs;
  const buffered = latest?.buffered_records ?? data?.device?.last_buffered_records;
  const riskFactors = Object.entries(risk.factors || {});
  const trend = latest?.tilt_slope_deg_per_min;
  return <>
    <section className="page-header"><div><span className="eyebrow">LANDSLIDE EARLY WARNING SYSTEM</span><h1>Situational Overview</h1><p>Command center untuk membaca kondisi lereng, integritas telemetri, dan respons operasional node secara end-to-end.</p></div><div className="header-actions"><button onClick={load}><RefreshCw size={14} /> Refresh</button><button className="primary" onClick={exportCsv} disabled={!data?.readings?.length}><Download size={14} /> Export data</button></div></section>

    <section className="command-hero"><div className="hero-main"><div className="live-strip"><span className="live-dot" /> LIVE MONITORING <span>/</span> {data?.device?.name || data?.device?.device_id || 'NODE'}</div><div className="hero-title-row"><div><h2>Kondisi Lereng Saat Ini</h2><div className="hero-context"><span><Mountain size={14} />{data?.device?.location || 'Lokasi belum ditetapkan'}</span><span><Radio size={14} />{online ? 'Telemetry aktif' : 'Koneksi belum aktif'}</span><span><Clock3 size={14} />{latest ? `${relative(eventTs(latest))} lalu` : 'Belum ada data'}</span></div></div><div className="risk-block"><span>RISK INDEX</span><strong style={{ color: riskStatus.fg }}>{risk.score ?? '—'}<small>/100</small></strong><StatusPill status={risk.status} online={risk.score == null ? undefined : true} /></div></div></div><div className="hero-side"><div className="hero-side-title"><span>OPERATIONAL STATE</span><StatusPill status={risk.status} online={online} /></div><div className="state-name">{healthState.replace('_', ' ')}</div><div className="hero-stats"><div><span>Last telemetry</span><b>{clock(eventTs(latest))}</b></div><div><span>Data quality</span><b>{quality != null ? `${quality}%` : '—'}</b></div><div><span>API pre-write</span><b>{latestLatency != null ? `${latestLatency} ms` : '—'}</b></div><div><span>Sequence gaps</span><b className={sequenceGaps > 0 ? 'warn-text' : ''}>{sequenceGaps}</b></div></div></div></section>

    <section className="observability-strip">
      <ObservabilityCard icon={Clock3} label="Telemetry freshness" value={latest ? relative(eventTs(latest)) + ' ago' : 'No telemetry'} tone={latest && (Date.now() - new Date(eventTs(latest)).getTime()) / 1000 <= (data?.device?.offline_after_sec || 20) * 2 ? 'good' : 'warn'} />
      <ObservabilityCard icon={Timer} label="Ingestion latency" value={latestLatency != null ? `${latestLatency} ms` : '—'} tone={latestLatency == null || latestLatency < 1000 ? 'good' : 'warn'} />
      <ObservabilityCard icon={ClipboardCheck} label="Data completeness" value={quality != null ? `${quality}%` : '—'} tone={quality == null || quality >= 95 ? 'good' : 'warn'} />
      <ObservabilityCard icon={Layers3} label="Store-and-forward" value={buffered != null ? `${buffered} buffered` : '—'} tone={buffered > 0 ? 'warn' : 'good'} />
      <ObservabilityCard icon={ShieldCheck} label="Sequence integrity" value={sequenceGaps ? `${sequenceGaps} gap(s)` : 'Continuous'} tone={sequenceGaps ? 'warn' : 'good'} />
    </section>

    <section className="kpi-grid">
      <MetricCard icon={Mountain} label="Kemiringan" value={num(latest?.tilt_deg, 2)} unit="°" status={metricStatus(latest?.tilt_deg, risk.factors?.tilt_deg?.score)} sub={latest?.tilt_deg == null ? 'Data accelerometer belum tersedia' : trend != null ? `trend ${trend >= 0 ? '+' : ''}${num(trend, 3)}°/mnt` : 'trend belum tersedia'} series={chart.map(x => ({ v: x.tilt })).filter(x => x.v != null)} onClick={() => { setSelectedMetric('tilt'); }} />
      <MetricCard icon={Droplets} label="Kelembapan tanah" value={num(latest?.soil_moisture_pct ?? latest?.soil_moisture_raw, chartConfig.moisture.digits)} unit={chartConfig.moisture.unit} status={metricStatus(latest?.soil_moisture_pct, risk.factors?.soil_moisture_pct?.score, latest?.soil_moisture_raw)} sub={latest?.soil_moisture_pct != null ? (latest?.soil_moisture_raw != null ? `raw ADC ${latest.soil_moisture_raw}` : 'Kelembapan terkalibrasi') : latest?.soil_moisture_raw != null ? 'Pembacaan mentah · belum terkalibrasi' : 'Data sensor belum tersedia'} series={chart.map(x => ({ v: x[chartConfig.moisture.key] })).filter(x => x.v != null)} onClick={() => setSelectedMetric('moisture')} />
      <MetricCard icon={CloudRain} label="Hujan" value={num(latest?.rain_rate_mm_h ?? latest?.rain_raw, chartConfig.rain.digits)} unit={chartConfig.rain.unit} status={metricStatus(latest?.rain_rate_mm_h, risk.factors?.rain_rate_mm_h?.score, latest?.rain_raw)} sub={latest?.rain_rate_mm_h != null ? 'telemetri terukur' : latest?.rain_raw != null ? 'Pembacaan mentah · belum terkalibrasi' : 'Data sensor belum tersedia'} series={chart.map(x => ({ v: x[chartConfig.rain.key] })).filter(x => x.v != null)} onClick={() => setSelectedMetric('rain')} />
      <MetricCard icon={Waves} label="Perubahan percepatan" value={num(latest?.vibration_mps2, 3)} unit="m/s²" status={metricStatus(latest?.vibration_mps2, risk.factors?.vibration_mps2?.score)} sub={latest?.vibration_mps2 != null ? 'derived dari accelerometer' : 'Data accelerometer belum tersedia'} series={chart.map(x => ({ v: x.vibration })).filter(x => x.v != null)} onClick={() => setSelectedMetric('vibration')} />
    </section>

    <div className="section-toolbar"><div><span className="section-kicker">TELEMETRY ANALYTICS</span><h2>Trend & signal context</h2></div><div className="toolbar-right"><div className="range-control">{[1, 6, 24, 168].map(h => <button key={h} className={range === h ? 'selected' : ''} onClick={() => setRange(h)}>{h === 1 ? '1H' : h === 6 ? '6H' : h === 24 ? '24H' : '7D'}</button>)}</div></div></div>

    <section className="analytics-grid"><div className="panel analytics-panel"><div className="panel-head"><div><span>SELECTED SIGNAL</span><h3>{chartConfig[selectedMetric].label} ({chartConfig[selectedMetric].unit})</h3><p>{chartConfig[selectedMetric].unit === 'ADC' ? 'Pembacaan ADC mentah · belum terkalibrasi.' : 'Nilai yang benar-benar diterima backend dalam periode terpilih.'}</p></div><div className="signal-selector">{Object.entries(chartConfig).map(([key, cfg]) => <button key={key} className={selectedMetric === key ? 'selected' : ''} onClick={() => setSelectedMetric(key)}>{cfg.label}</button>)}</div></div>{chartData.length > 1 ? <ResponsiveContainer width="100%" height={300}><AreaChart data={chartData} margin={{ top: 10, right: 10, left: -20, bottom: 0 }}><defs><linearGradient id="strataSignal" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stopOpacity={0.18} /><stop offset="100%" stopOpacity={0.01} /></linearGradient></defs><CartesianGrid stroke="#e9eef3" vertical={false} /><XAxis dataKey="t" type="number" domain={['dataMin', 'dataMax']} tickFormatter={v => new Date(v).toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit' })} stroke="#8b98a5" fontSize={10} axisLine={false} tickLine={false} /><YAxis stroke="#8b98a5" fontSize={10} axisLine={false} tickLine={false} /><Tooltip labelFormatter={v => new Date(v).toLocaleString('id-ID')} formatter={(v) => [`${num(v, chartConfig[selectedMetric].digits)} ${chartConfig[selectedMetric].unit}`, chartConfig[selectedMetric].label]} contentStyle={{ border: '1px solid #dfe6ed', borderRadius: 10, boxShadow: '0 10px 30px rgba(20,35,50,.08)', fontSize: 11 }} /><Area dataKey={chartConfig[selectedMetric].key} type="monotone" stroke="#1769d2" strokeWidth={2.3} fill="url(#strataSignal)" connectNulls /></AreaChart></ResponsiveContainer> : <Empty title="Belum cukup data untuk trend" copy="Minimal dua sampel aktual diperlukan agar perubahan parameter dapat divisualisasikan." />}</div>
      <div className="panel"><div className="panel-head"><div><span>RISK COMPOSITION</span><h3>Kontributor indeks</h3><p>Bobot mengikuti konfigurasi rule engine saat ini.</p></div><Gauge size={18} /></div><div className="risk-factors">{riskFactors.length ? riskFactors.map(([key, f]) => <div className="risk-factor" key={key}><div><span>{labelFor(key)}</span><b>{f.score}/100</b></div><div className="factor-track"><i style={{ width: `${Math.max(0, Math.min(100, f.score))}%` }} /></div><small>weight {Math.round((f.weight || 0) * 100)}% · value {num(f.value, key === 'vibration_mps2' ? 3 : 1)}</small></div>) : <Empty title="Risk index belum tersedia" />}</div></div>
    </section>

    <section className="three-grid"><div className="panel"><PanelTitle kicker="DEVICE HEALTH" title="Operational readiness" icon={Server} /><div className="health-list"><HealthBar icon={Battery} label="Battery" value={latest?.battery_pct != null ? num(latest.battery_pct, 0) : null} unit="%" percent={latest?.battery_pct} /><HealthBar icon={Signal} label="Wi-Fi RSSI" value={latest?.wifi_rssi_dbm != null ? num(latest.wifi_rssi_dbm, 0) : null} unit=" dBm" percent={latest?.wifi_rssi_dbm != null ? Math.max(0, Math.min(100, 2 * (latest.wifi_rssi_dbm + 100))) : null} /><HealthBar icon={Database} label="Data quality" value={quality} unit="%" percent={quality} /><HealthBar icon={Layers3} label="Buffered" value={buffered} unit=" records" percent={buffered != null ? Math.max(0, 100 - Math.min(100, buffered * 10)) : null} tone={buffered > 0 ? 'warn' : 'normal'} /></div><div className="facts"><Fact label="Firmware" value={latest?.firmware_version || data?.device?.firmware_version} /><Fact label="Sampling" value={data?.device?.sampling_interval_sec ? `${data.device.sampling_interval_sec}s` : null} /><Fact label="Last received" value={fmt(latest?.received_at)} /></div></div>
      <div className="panel"><PanelTitle kicker="ALERT CENTER" title="Active events" icon={Bell} action={<button className="text-button" onClick={() => setTab('alerts')}>View all <ChevronRight size={13} /></button>} />{activeAlerts.length ? <div className="event-list">{activeAlerts.slice(0, 5).map(a => <button className="event-item" key={a.id} onClick={() => setSelectedAlert(a)}><span className={`event-dot ${a.severity}`} /><div><b>{a.message}</b><small>{fmt(a.created_at)} · {a.state} · {a.count || 1} detection(s)</small></div><ChevronRight size={14} /></button>)}</div> : <Empty title="Tidak ada alert aktif" copy="Alert akan muncul ketika rule engine memenuhi kondisi persistensi yang dikonfigurasi." />}</div>
      <div className="panel"><PanelTitle kicker="SYSTEM INTEGRITY" title="End-to-end path" icon={ShieldCheck} /><Pipeline online={online} hasData={!!latest} api={!data ? false : !false} buffered={buffered} /><div className="integrity-summary"><div><span>Telemetry</span><b>{data?.telemetryCount ?? 0} records</b></div><div><span>Server time</span><b>{clock(data?.server_time)}</b></div><div><span>Buffered</span><b className={buffered > 0 ? 'warn-text' : ''}>{buffered ?? 0}</b></div></div></div></section>

    <section className="panel event-stream"><PanelTitle kicker="EVENT STREAM" title="Latest system activity" icon={Activity} action={<button className="text-button" onClick={() => setTab('audit')}>Open audit trail <ChevronRight size={13} /></button>} />{(data?.events || []).length ? <div className="timeline">{data.events.slice(0, 8).map(e => <div className="timeline-row" key={e.id}><span className="timeline-dot" /><div><b>{eventLabel(e.type)}</b><p>{e.device_id}{e.sequence != null ? ` · sequence ${e.sequence}` : ''}{e.rule_code ? ` · ${e.rule_code}` : ''}</p></div><time>{relative(e.timestamp)}</time></div>)}</div> : <Empty title="Belum ada event" copy="Event ingestion, heartbeat, alert, dan lifecycle akan muncul di sini." />}</section>
  </>;
}

function ObservabilityCard({ icon: Icon, label, value, tone = 'good' }) {
  return <article className={`observability-card ${tone}`}>
    <div className="obs-icon"><Icon size={15} /></div>
    <div><span>{label}</span><b>{value}</b></div>
    <i className="obs-indicator" />
  </article>;
}

function PanelTitle({ kicker, title, icon: Icon, action }) { return <div className="panel-head"><div><span>{kicker}</span><h3>{title}</h3></div><div className="panel-head-right">{action || (Icon ? <Icon size={18} /> : null)}</div></div>; }
function Fact({ label, value }) { return <div><span>{label}</span><b>{value || '—'}</b></div>; }
function labelFor(key) { return ({ tilt_deg: 'Kemiringan', soil_moisture_pct: 'Kelembapan tanah', rain_rate_mm_h: 'Hujan', vibration_mps2: 'Perubahan percepatan' }[key] || key); }
function eventLabel(type) { return ({ 'telemetry.accepted': 'Telemetry diterima', 'device.heartbeat': 'Heartbeat perangkat', 'alert.created': 'Alert dibuat', 'alert.acknowledged': 'Alert di-acknowledge', 'alert.resolved': 'Alert diselesaikan', 'telemetry.duplicate': 'Duplikasi ditolak' }[type] || type); }

function Pipeline({ online, hasData, api, buffered }) {
  const steps = [['SENSOR', hasData, 'Physical signal'], ['ESP32', online, 'Edge acquisition'], ['API', api, 'Authenticated ingest'], ['STORAGE', hasData, 'Persistent record'], ['ANALYTICS', hasData, 'Risk engine'], ['DASHBOARD', hasData, 'Operator view']];
  return <div className="pipeline">{steps.map(([name, ok, desc], i) => <React.Fragment key={name}><div className={`pipe-node ${ok ? 'ok' : ''}`}><span>{ok ? <CheckCircle2 size={15} /> : <span>—</span>}</span><b>{name}</b><small>{desc}</small></div>{i < steps.length - 1 && <div className={`pipe-connector ${steps[i + 1][1] ? 'ok' : ''}`} />}</React.Fragment>)}</div>;
}

function TelemetryPage({ data, exportCsv }) {
  const rows = data?.readings || [];
  return <section className="page"><section className="page-header"><div><span className="eyebrow">OBSERVABILITY</span><h1>Live Telemetry</h1><p>Riwayat dibaca dari backend; sampel terbaru juga masuk melalui stream real-time.</p></div><button className="primary" onClick={exportCsv} disabled={!rows.length}><Download size={14} /> Export CSV</button></section><div className="panel table-panel"><div className="table-toolbar"><div><b>{rows.length}</b><span> records pada window aktif</span></div><span className="data-note"><ShieldCheck size={13} /> No synthetic telemetry</span></div><div className="table-scroll"><table><thead><tr><th>Timestamp</th><th>Seq</th><th>Tilt</th><th>Moisture</th><th>Rain</th><th>Vibration</th><th>Battery</th><th>RSSI</th><th>Risk</th></tr></thead><tbody>{rows.slice().reverse().map(r => <tr key={r.id}><td>{fmt(eventTs(r))}</td><td className="mono">{r.sequence ?? '—'}</td><td>{r.tilt_deg != null ? `${num(r.tilt_deg, 2)}°` : '—'}</td><td>{r.soil_moisture_pct != null ? `${num(r.soil_moisture_pct, 1)}%` : r.soil_moisture_raw != null ? `${num(r.soil_moisture_raw, 0)} ADC` : '—'}</td><td>{r.rain_rate_mm_h != null ? `${num(r.rain_rate_mm_h, 1)} mm/j` : r.rain_raw != null ? `${num(r.rain_raw, 0)} ADC` : '—'}</td><td>{r.vibration_mps2 != null ? num(r.vibration_mps2, 3) : '—'}</td><td>{r.battery_pct != null ? `${num(r.battery_pct, 0)}%` : '—'}</td><td>{r.wifi_rssi_dbm ?? '—'}</td><td><StatusPill status={r.status} online /></td></tr>)}</tbody></table>{!rows.length && <Empty />}</div></div></section>;
}

function AlertsPage({ alerts, onAction, onSelect }) {
  const open = alerts.filter(a => a.state !== 'resolved').length;
  return <section className="page"><section className="page-header"><div><span className="eyebrow">EVENT MANAGEMENT</span><h1>Alerts & Events</h1><p>Lifecycle alert terkontrol dari candidate hingga resolved.</p></div><div className="page-summary"><b>{open}</b><span>open alert</span></div></section><div className="panel table-panel"><div className="table-scroll"><table><thead><tr><th>Waktu</th><th>Severity</th><th>Rule</th><th>Message</th><th>State</th><th>Action</th></tr></thead><tbody>{alerts.map(a => <tr key={a.id} onClick={() => onSelect(a)}><td>{fmt(a.created_at)}</td><td><span className={`severity ${a.severity}`}>{a.severity}</span></td><td className="mono">{a.rule_code}</td><td>{a.message}</td><td><span className={`state-chip ${a.state}`}>{a.state}</span></td><td><div className="row-actions">{a.state === 'active' && <button onClick={e => { e.stopPropagation(); onAction(a.id, 'acknowledged'); }}>Acknowledge</button>}{a.state !== 'resolved' && <button className="resolve" onClick={e => { e.stopPropagation(); onAction(a.id, 'resolved'); }}>Resolve</button>}</div></td></tr>)}</tbody></table>{!alerts.length && <Empty title="Belum ada alert" />}</div></div></section>;
}

function DevicePage({ data, latest }) {
  const d = data?.device;
  return <section className="page"><section className="page-header"><div><span className="eyebrow">DEVICE MANAGEMENT</span><h1>{d?.device_id || 'LEWS-001'}</h1><p>Identity, connectivity, firmware, configuration, dan telemetry health.</p></div><StatusPill status={data?.risk?.status} online={d?.status?.online === true} /></section><div className="device-overview"><div className="panel device-primary"><div className="device-id-row"><div className="device-avatar"><Server size={21} /></div><div><span>DEVICE ID</span><h2>{d?.device_id || '—'}</h2></div></div><div className="device-state"><CheckCircle2 size={17} /><div><b>{d?.status?.state || 'never_connected'}</b><span>last seen {relative(d?.last_seen)}</span></div></div><div className="facts device-facts-large"><Fact label="Location" value={d?.location} /><Fact label="Firmware" value={d?.firmware_version || latest?.firmware_version} /><Fact label="Hardware" value={d?.hardware_version} /><Fact label="Sampling" value={d?.sampling_interval_sec ? `${d.sampling_interval_sec} sec` : null} /><Fact label="Offline threshold" value={d?.offline_after_sec ? `${d.offline_after_sec} sec` : null} /><Fact label="IP address" value={d?.ip_address} /></div></div><div className="panel"><PanelTitle kicker="LATEST DEVICE TELEMETRY" title="Edge snapshot" icon={Activity} /><div className="snapshot-grid"><Snapshot label="Battery" value={latest?.battery_pct != null ? `${num(latest.battery_pct, 0)}%` : '—'} icon={Battery} /><Snapshot label="RSSI" value={latest?.wifi_rssi_dbm != null ? `${latest.wifi_rssi_dbm} dBm` : '—'} icon={Signal} /><Snapshot label="Buffered" value={latest?.buffered_records ?? '—'} icon={Layers3} /><Snapshot label="Received" value={clock(latest?.received_at)} icon={Clock3} /></div><div className="device-note"><Settings2 size={15} /><span>Konfigurasi threshold dibaca dari backend. Perubahan konfigurasi operator dilakukan melalui API yang terautentikasi.</span></div></div></div></section>;
}
function Snapshot({ label, value, icon: Icon }) { return <div className="snapshot"><span><Icon size={14} />{label}</span><b>{value}</b></div>; }

function AuditPage({ data }) { const rows = data?.audit || []; return <section className="page"><section className="page-header"><div><span className="eyebrow">GOVERNANCE & TRACEABILITY</span><h1>Audit Trail</h1><p>Jejak perubahan dan aktivitas operator/perangkat yang dikirim oleh backend.</p></div><div className="page-summary"><b>{rows.length}</b><span>records</span></div></section><div className="panel table-panel"><div className="table-scroll"><table><thead><tr><th>Timestamp</th><th>Actor</th><th>Action</th><th>Target</th><th>Request ID</th></tr></thead><tbody>{rows.map(a => <tr key={a.id}><td>{fmt(a.timestamp)}</td><td>{a.actor || '—'}</td><td><span className="audit-action">{a.action}</span></td><td className="mono">{a.target?.device_id || a.target?.id || '—'}</td><td className="mono">{a.request_id || '—'}</td></tr>)}</tbody></table>{!rows.length && <Empty title="Belum ada audit record" copy="Audit trail akan terisi saat ada perubahan state alert atau konfigurasi operator." />}</div></div></section>; }

function AlertModal({ alert, close, onAction }) { return <div className="modal-backdrop"><div className="modal"><div className="modal-head"><div><span className="eyebrow">ALERT DETAIL</span><h2>{alert.rule_code}</h2></div><button onClick={close}><X size={18} /></button></div><div className={`modal-severity ${alert.severity}`}>{alert.severity}</div><p>{alert.message}</p><dl><div><dt>Created</dt><dd>{fmt(alert.created_at)}</dd></div><div><dt>Last seen</dt><dd>{fmt(alert.last_seen)}</dd></div><div><dt>State</dt><dd>{alert.state}</dd></div><div><dt>Detections</dt><dd>{alert.count || 1}</dd></div></dl><div className="modal-actions">{alert.state === 'active' && <button onClick={() => onAction(alert.id, 'acknowledged')}>Acknowledge</button>}{alert.state !== 'resolved' && <button className="primary" onClick={() => onAction(alert.id, 'resolved')}>Resolve</button>}</div></div></div>; }

function Loading() { return <div className="loading-card"><div className="loading-spinner" /><b>Connecting to STRATA telemetry service…</b><span>Menunggu respons ingestion API.</span></div>; }

export default App;
