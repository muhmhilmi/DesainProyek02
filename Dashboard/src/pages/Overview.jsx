import { useEffect, useState } from 'react';
import { subscribe } from '../api';
import { Activity, AlertTriangle, Clock3, RadioTower, ShieldCheck, Waves, ArrowUpRight, Database } from 'lucide-react';
import { StatusBand, DataNotes, SensorStrip, SignalChart, LevelTimeline, MlPanel } from '../components/status';
import { Panel } from '../components/ui';
import { AlertList } from './Alerts';
import { ago, levelOf, LEVELS } from '../lib/strata';

function MetricCard({ icon: Icon, label, value, detail, tone = 'neutral' }) {
  return <article className={`cc-metric tone-${tone}`}>
    <div className="cc-metric-top"><span>{label}</span><span className="cc-metric-icon"><Icon size={16} /></span></div>
    <strong>{value}</strong>
    <small>{detail}</small>
  </article>;
}

function SensorTelemetry({ deviceId, clockNow, reading, config, metric, onPick }) {
  const [last, setLast] = useState(null);
  useEffect(() => {
    if (!deviceId) return undefined;
    return subscribe(deviceId, ({ preview }) => {
      if (preview?.device_id === deviceId) setLast({ ...preview, arrivedAt: Date.now() });
    }, undefined, { preview: true });
  }, [deviceId]);

  const current = last?.device_id === deviceId ? last : null;
  const preview = current && clockNow - current.arrivedAt <= 2500 ? current : null;
  const timing = preview && [preview.sample_age_ms, preview.server_latency_ms]
    .map(value => value == null ? '—' : `${value} ms`).join(' / ');

  return <>
    <SensorStrip reading={reading} config={config} picked={metric} onPick={onPick} preview={preview} />
    <div className="sensor-preview-meta">
      <span role="status" className={preview ? 'sensor-preview-online' : ''}>
        <RadioTower size={13} aria-hidden="true" />
        {preview ? 'Pembacaan langsung aktif' : current ? 'Pembacaan langsung terputus' : 'Menunggu pembacaan langsung'}
      </span>
      {timing && <span>Usia sampel saat dikirim / proses API <b>{timing}</b></span>}
    </div>
  </>;
}

export default function Overview({ data, stream, lastTelemetryAt, clockNow, range, setRange, onGuide, onSelectAlert, goAlerts }) {
  const [metric, setMetric] = useState('tilt_change_deg');
  const latest = data?.latest;
  const readings = data?.readings || [];
  const open = (data?.alerts || []).filter(a => a.state !== 'resolved');
  const level = levelOf(latest);
  const offline = data?.device?.status?.online === false;
  const telemetryStamp = lastTelemetryAt || (latest?.received_at && !latest.backfill ? new Date(latest.received_at) : null);
  const freshness = telemetryStamp ? ago(telemetryStamp) : 'Belum ada telemetry';
  const streamConnected = stream === 'connected';
  const telemetryAgeSec = telemetryStamp ? Math.max(0, Math.floor((clockNow - telemetryStamp.getTime()) / 1000)) : null;
  const telemetryFresh = telemetryAgeSec != null && telemetryAgeSec <= 45;
  const latestStamp = latest?.timestamp || latest?.recorded_at;
  const sampleCount = readings.length;
  const nodeName = data?.device?.name && data.device.name !== data.device.device_id ? data.device.name : data?.device?.device_id;
  if (!data) return null;

  return <div className="page command-page">
    <div className="command-heading">
      <div>
        <div className="eyebrow"><span className="eyebrow-dot" /> OBSERVABILITY / LANDSLIDE MONITORING</div>
        <h1>Command center</h1>
        <p>Ringkasan operasional dan kondisi telemetri <b>{nodeName || 'node pemantauan'}</b>.</p>
      </div>
      <div className="command-context">
        <span className={`live-state ${offline ? 'is-offline' : 'is-online'}`}><i />{offline ? 'NODE OFFLINE' : latest ? 'MONITORING ACTIVE' : 'WAITING FOR DATA'}</span>
        <span className="context-time"><RadioTower size={14} /> Stream {streamConnected ? 'connected' : 'reconnecting'}</span>
        <span className="context-time"><Clock3 size={14} /> Telemetry {telemetryFresh ? 'fresh' : telemetryStamp ? 'stale' : 'not received'} · {freshness}</span>
      </div>
    </div>

    <div className="cc-metrics">
      <MetricCard icon={ShieldCheck} label="STATUS LERENG" value={level ? LEVELS[level].label : 'Menunggu'} detail={latest?.assessment?.source ? `Sumber: ${latest.assessment.source}` : 'Menunggu penilaian sensor'} tone={level || 'neutral'} />
      <MetricCard icon={RadioTower} label="KONEKTIVITAS NODE" value={offline ? 'Offline' : latest ? 'Terhubung' : 'Belum aktif'} detail={data.device?.last_seen ? `Sinyal terakhir ${ago(data.device.last_seen)}` : 'Belum ada heartbeat'} tone={offline ? 'bad' : latest ? 'good' : 'neutral'} />
      <MetricCard icon={AlertTriangle} label="PERINGATAN TERBUKA" value={open.length} detail={open.length ? 'Perlu ditinjau operator' : 'Tidak ada peringatan aktif'} tone={open.length ? 'warn' : 'good'} />
      <MetricCard icon={Activity} label="SAMPLE DALAM RENTANG" value={sampleCount.toLocaleString('id-ID')} detail={`${range === 168 ? '7 hari' : `${range} jam`} terakhir`} />
    </div>

    <div className="section-label"><span>01</span><div><b>Situational awareness</b><small>Status terkini, alasan penilaian, dan respons yang disarankan</small></div></div>
    <StatusBand reading={latest} device={data.device} onGuide={onGuide} />
    <DataNotes warnings={latest?.assessment?.warnings} />

    <div className="section-label section-label-spaced"><span>02</span><div><b>Sensor telemetry</b><small>Hasil penilaian terakhir dan pembacaan langsung</small></div></div>
    <SensorTelemetry key={data.device?.device_id} deviceId={data.device?.device_id} clockNow={clockNow}
      reading={latest} config={data.config} metric={metric} onPick={setMetric} />

    <div className="cc-toolbar">
      <div><h2>Telemetry explorer</h2><p>Analisis perubahan indikator berdasarkan rentang waktu.</p></div>
      <div className="range-row"><span>Time range</span><div className="seg">{[[1, '1h'], [6, '6h'], [24, '24h'], [168, '7d']].map(([h, l]) => <button key={h} className={range === h ? 'on' : ''} onClick={() => setRange(h)}>{l}</button>)}</div></div>
    </div>
    <div className="grid-main">
      <div className="stack">
        <SignalChart readings={readings} config={data.config} metric={metric} setMetric={setMetric} />
        <LevelTimeline readings={readings} range={range} />
      </div>
      <div className="stack">
        <MlPanel reading={latest} model={data.ml} config={data.config} />
        <Panel title="Ingestion status" note="Ringkasan penerimaan data pada pembacaan terakhir.">
          <div className="ingestion-list">
            <div><span><Database size={15}/> Data tersimpan</span><b>{latest ? 'Tersedia' : 'Belum tersedia'}</b></div>
            <div><span><Waves size={15}/> Buffered records</span><b>{latest?.buffered_records ?? '—'}</b></div>
            <div><span><Clock3 size={15}/> Timestamp telemetry</span><b>{latestStamp ? new Date(latestStamp).toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit', second: '2-digit' }) : '—'}</b></div>
          </div>
          <p className="ingestion-foot"><i /> Data ditampilkan berdasarkan record terakhir yang diterima backend.</p>
        </Panel>
      </div>
    </div>

    <div className="section-label section-label-spaced"><span>03</span><div><b>Incident management</b><small>Peringatan yang masih membutuhkan tindak lanjut</small></div></div>
    <Panel title="Peringatan terbuka" note="Peringatan tetap terbuka sampai operator menandainya selesai." action={open.length > 3 ? <button className="link-btn" onClick={goAlerts}>Lihat semua ({open.length}) <ArrowUpRight size={14}/></button> : null}>
      <AlertList alerts={open} onSelect={onSelectAlert} limit={5} />
    </Panel>
  </div>;
}
