import { useMemo, useState } from 'react';
import { ResponsiveContainer, ComposedChart, Line, XAxis, YAxis, CartesianGrid, Tooltip, ReferenceArea } from 'recharts';
import { AlertTriangle, Info } from 'lucide-react';
import { LEVELS, LEVEL_KEYS, ACTION_DISCLAIMER, METRICS, colorFor, levelOf, num, clock, dateTime, ago, ts } from '../lib/strata';
import { LevelChip, Panel, Empty, StrataScale } from './ui';

const SOURCE_TEXT = {
  debris: 'Dikonfirmasi sensor kotak debris',
  rule: 'Berdasarkan aturan ambang',
  'rule+ml': 'Aturan ambang, sejalan dengan model ML',
  ml: 'Dinaikkan oleh model ML',
};

export function StatusBand({ reading, device, onGuide }) {
  const a = reading?.assessment;
  const level = levelOf(reading);
  const c = colorFor(level);
  const offline = device?.status?.online === false && device?.status?.state !== 'never_connected';
  const meta = level ? LEVELS[level] : null;
  const assessedAt = a?.evaluated_at || reading?.received_at || ts(reading);
  return <section className="status-band" style={{ '--lv': c.solid, '--lv-ink': c.ink, '--lv-tint': c.tint, '--lv-line': c.line }}>
    <StrataScale level={level} onClick={onGuide} />
    <div className="status-main">
      <p className="status-kicker">Status lereng {device?.name && device.name !== device.device_id ? device.name : device?.device_id || ''}</p>
      <h1 className="status-word">{meta ? meta.label : 'Menunggu'}</h1>
      <p className="status-short">{meta ? meta.short : 'Belum ada pembacaan sensor yang dapat dinilai.'}</p>
      <dl className="status-meta">
        <div><dt>Terakhir dinilai</dt><dd>{assessedAt ? <time dateTime={assessedAt}>{dateTime(assessedAt)}</time> : '—'}</dd></div>
        <div><dt>Dasar penilaian</dt><dd>{a ? SOURCE_TEXT[a.source] || '—' : '—'}</dd></div>
      </dl>
      {offline && <p className="status-offline"><AlertTriangle size={15} /> Perangkat offline sejak {ago(device.last_seen)}. Status di atas adalah kondisi terakhir yang diketahui.</p>}
    </div>
    <div className="status-why">
      <h2>Mengapa {meta ? meta.label : 'belum ada status'}?</h2>
      {a?.reasons?.length ? <ul>{a.reasons.slice(0, 5).map(r => <li key={r}>{r}</li>)}</ul> : <p>Status akan dijelaskan di sini setelah data sensor pertama diterima.</p>}
      {a?.ml_note && <p className="status-ml-note">{a.ml_note}</p>}
    </div>
    <div className="status-do">
      <h2>Yang perlu dilakukan</h2>
      {meta ? <ol>{meta.actions.map(x => <li key={x}>{x}</li>)}</ol> : <p>Pastikan perangkat menyala dan terhubung ke Wi-Fi.</p>}
      <button className="link-btn" onClick={onGuide}>Lihat panduan keempat status</button>
    </div>
  </section>;
}

export function DataNotes({ warnings = [] }) {
  if (!warnings.length) return null;
  return <div className="data-notes" role="note">
    <Info size={16} />
    <div><b>Catatan kualitas data</b><ul>{warnings.map(w => <li key={w}>{w}</li>)}</ul></div>
  </div>;
}

function Gauge({ value, thresholds, max }) {
  const keys = ['waspada', 'siaga', 'longsor'].filter(k => thresholds?.[k] != null);
  const top = max || Math.max(thresholds?.[keys.at(-1)] * 1.5 || 1, (value || 0) * 1.05);
  const stops = [0, ...keys.map(k => thresholds[k]), top].map(v => Math.min(100, (v / top) * 100));
  const levels = ['normal', ...keys];
  return <div className="gauge" aria-hidden="true">
    {levels.map((lv, i) => <span key={lv} style={{ left: `${stops[i]}%`, width: `${stops[i + 1] - stops[i]}%`, background: colorFor(lv).line }} />)}
    {typeof value === 'number' && <b style={{ left: `${Math.min(100, (value / top) * 100)}%` }} />}
  </div>;
}

const LIVE_FIELDS = {
  soil_moisture_pct: { label: 'ADC langsung', field: 'soil_moisture_raw', digits: 0 },
  tilt_change_deg: { label: 'Sudut sesaat', field: 'tilt_deg', digits: 1, unit: '°', title: 'Sudut sesaat dari horizontal' },
  debris: { label: 'Jarak sesaat', field: 'distance_cm', digits: 1, unit: ' cm' },
};

function LiveSensorValue({ metric, preview }) {
  const spec = LIVE_FIELDS[metric];
  if (!spec) return null;
  const value = preview?.[spec.field];
  return <span className="sensor-live-value" title={spec.title}>
    <span>{spec.label}</span>
    <b>{Number.isFinite(value) ? `${num(value, spec.digits)}${spec.unit || ''}` : '—'}</b>
  </span>;
}

export function SensorStrip({ reading, config, onPick, picked, preview }) {
  const factors = Object.fromEntries((reading?.assessment?.factors || []).map(f => [f.key, f]));
  const debris = factors.debris;
  return <section className="sensor-strip" aria-label="Pembacaan sensor terakhir">
    {Object.entries(METRICS).map(([key, m]) => {
      const f = factors[key];
      const value = reading?.[key] ?? f?.value;
      const lv = f?.level;
      return <button key={key} className={`sensor ${picked === key ? 'picked' : ''}`} onClick={() => onPick(key)} title={m.help}>
        <span className="sensor-label">{m.label}</span>
        <span className="sensor-value">{num(value, m.digits)}<small>{m.unit}</small></span>
        <Gauge value={value} thresholds={config?.thresholds?.[key]} max={key === 'soil_moisture_pct' ? 100 : null} />
        <span className="sensor-level" style={{ color: colorFor(lv).ink }}>{lv ? LEVELS[lv].label : 'Tidak ada data'}</span>
        <LiveSensorValue metric={key} preview={preview} />
      </button>;
    })}
    <div className={`sensor sensor-debris ${debris?.level === 'longsor' ? 'hit' : ''}`}>
      <span className="sensor-label">Kotak debris hilir</span>
      <span className="sensor-value">{debris?.level === 'longsor' ? 'Terisi' : debris?.level === 'normal' ? 'Kosong' : '—'}</span>
      <span className="sensor-sub">{reading?.distance_cm != null ? `Jarak dinilai ${num(reading.distance_cm, 1)} cm · ambang ≤ ${num(config?.debris?.distance_cm, 0)} cm` : 'Jarak belum tersedia'}</span>
      <span className="sensor-level" style={{ color: colorFor(debris?.level).ink }}>{debris?.level === 'longsor' ? 'Longsor terkonfirmasi' : debris?.level === 'normal' ? 'Belum ada material turun' : 'Tidak ada data'}</span>
      <LiveSensorValue metric="debris" preview={preview} />
    </div>
  </section>;
}

export function SignalChart({ readings, config, metric, setMetric }) {
  const m = METRICS[metric];
  const t = config?.thresholds?.[metric] || {};
  const data = useMemo(() => readings.filter(r => typeof r[metric] === 'number').map(r => ({ t: new Date(ts(r)).getTime(), v: r[metric], level: levelOf(r) })), [readings, metric]);
  const keys = ['waspada', 'siaga', 'longsor'].filter(k => t[k] != null);
  const dataMax = data.reduce((mx, d) => Math.max(mx, d.v), 0);
  const top = metric === 'soil_moisture_pct' ? 100 : Math.max(dataMax * 1.1, (t[keys.at(-1)] || 1) * 1.25);
  const bands = keys.map((k, i) => ({ k, from: t[k], to: i < keys.length - 1 ? t[keys[i + 1]] : top }));
  return <Panel
    title="Perkembangan indikator"
    note={`${m.label} (${m.unit}). Area berwarna menandai rentang Waspada, Siaga${keys.includes('longsor') ? ', dan Longsor' : ''}.`}
    action={<div className="seg" role="tablist" aria-label="Pilih indikator">{Object.entries(METRICS).map(([k, x]) => <button key={k} role="tab" aria-selected={metric === k} className={metric === k ? 'on' : ''} onClick={() => setMetric(k)}>{x.label}</button>)}</div>}
  >
    {data.length > 1 ? <div className="chart-box"><ResponsiveContainer width="100%" height={280}>
      <ComposedChart data={data} margin={{ top: 8, right: 12, left: -8, bottom: 0 }}>
        <CartesianGrid stroke="#E2E7E3" vertical={false} />
        {bands.map(b => <ReferenceArea key={b.k} y1={b.from} y2={b.to} fill={colorFor(b.k).tint} fillOpacity={0.85} ifOverflow="hidden" />)}
        <XAxis dataKey="t" type="number" scale="time" domain={['dataMin', 'dataMax']} tickFormatter={v => clock(v)} stroke="#6A7876" fontSize={11} tickLine={false} axisLine={{ stroke: '#D2D9D4' }} minTickGap={40} />
        <YAxis domain={[0, top]} stroke="#6A7876" fontSize={11} tickLine={false} axisLine={false} width={44} tickFormatter={v => num(v, m.digits > 1 ? 1 : 0)} />
        <Tooltip labelFormatter={v => dateTime(v)} formatter={v => [`${num(v, m.digits)} ${m.unit}`, m.label]} contentStyle={{ border: '1px solid #D2D9D4', borderRadius: 8, fontSize: 12, fontFamily: 'inherit' }} />
        <Line dataKey="v" type="monotone" stroke="#1D2E30" strokeWidth={2} dot={false} isAnimationActive={false} />
      </ComposedChart>
    </ResponsiveContainer></div> : <Empty title="Belum cukup data untuk grafik">Grafik muncul setelah minimal dua pembacaan {m.label.toLowerCase()} diterima.</Empty>}
  </Panel>;
}

const duration = ms => {
  const min = Math.round(ms / 60000);
  if (min < 60) return `${min} mnt`;
  const h = Math.floor(min / 60), r = min % 60;
  return r ? `${h} j ${r} mnt` : `${h} j`;
};

export function LevelTimeline({ readings, range }) {
  const segs = useMemo(() => {
    const rows = readings.filter(r => levelOf(r));
    const out = [];
    rows.forEach((r, i) => {
      const start = new Date(ts(r)).getTime();
      const end = i < rows.length - 1 ? new Date(ts(rows[i + 1])).getTime() : start + 15000;
      const lv = levelOf(r);
      const last = out.at(-1);
      if (last && last.level === lv && start - last.end < 10 * 60000) last.end = end;
      else out.push({ level: lv, start, end });
    });
    return out;
  }, [readings]);
  if (!segs.length) return null;
  const t0 = segs[0].start, t1 = segs.at(-1).end, span = Math.max(1, t1 - t0);
  const totals = Object.fromEntries(LEVEL_KEYS.map(k => [k, segs.filter(s => s.level === k).reduce((sum, s) => sum + (s.end - s.start), 0)]));
  return <Panel title="Riwayat status" note={`Perubahan status dalam ${range >= 168 ? '7 hari' : `${range} jam`} terakhir.`}>
    <div className="timeline-bar" role="img" aria-label="Riwayat status">
      {segs.map(s => <span key={s.start} title={`${LEVELS[s.level].label}: ${dateTime(s.start)} sampai ${dateTime(s.end)}`} style={{ left: `${((s.start - t0) / span) * 100}%`, width: `${Math.max(0.4, ((s.end - s.start) / span) * 100)}%`, background: colorFor(s.level).solid }} />)}
    </div>
    <div className="timeline-axis"><span>{dateTime(t0)}</span><span>{dateTime(t1)}</span></div>
    <ul className="timeline-legend">
      {LEVEL_KEYS.map(k => <li key={k}><i style={{ background: colorFor(k).solid }} />{LEVELS[k].label}<b>{totals[k] ? duration(totals[k]) : '–'}</b></li>)}
    </ul>
  </Panel>;
}

export function MlPanel({ reading, model, config }) {
  const ml = reading?.assessment?.ml;
  const [open, setOpen] = useState(false);
  if (!model?.available) {
    return <Panel title="Prediksi machine learning"><Empty title="Model belum aktif">{model?.error || 'Letakkan model.json hasil training di server/ml lalu muat ulang dari halaman Perangkat.'}</Empty></Panel>;
  }
  const maxImpact = Math.max(0.01, ...(ml?.contributions || []).map(c => Math.abs(c.impact)));
  return <Panel title="Prediksi machine learning" note={config?.ml?.mode === 'advisory' ? 'Mode pendamping: hanya ditampilkan, tidak mengubah status.' : 'Mode hybrid: boleh menaikkan status sampai Siaga.'}>
    {model.synthetic_data && <p className="ml-warning"><AlertTriangle size={14} /> Model masih dilatih dengan data sintetis. Gunakan sebagai pembanding, bukan dasar keputusan, sampai dilatih ulang dengan data lapangan.</p>}
    {!ml?.level ? <Empty title="Belum ada prediksi">{ml?.reason || 'Prediksi muncul setelah semua fitur sensor tersedia.'}</Empty> : <>
      <div className="ml-head">
        <LevelChip level={ml.level} size="lg" />
        <span>keyakinan <b>{Math.round(ml.confidence * 100)}%</b></span>
      </div>
      <div className="ml-probs">
        {LEVEL_KEYS.map(k => <div key={k}><span>{LEVELS[k].label}</span><span className="bar"><i style={{ width: `${(ml.probabilities?.[k] || 0) * 100}%`, background: colorFor(k).solid }} /></span><b>{Math.round((ml.probabilities?.[k] || 0) * 100)}%</b></div>)}
      </div>
      <h3 className="sub-h">Pengaruh tiap indikator terhadap prediksi {LEVELS[ml.level].label}</h3>
      <div className="ml-contrib">
        {ml.contributions.map(c => <div key={c.feature}>
          <span>{c.label}</span>
          <span className="diverge"><i className={c.impact >= 0 ? 'pos' : 'neg'} style={{ width: `${(Math.abs(c.impact) / maxImpact) * 50}%` }} /></span>
          <b>{c.impact >= 0 ? 'mendorong' : 'menahan'}</b>
        </div>)}
      </div>
      {ml.out_of_range?.length > 0 && <p className="fine">Sebagian nilai di luar rentang data latih; prediksi kurang dapat diandalkan.</p>}
    </>}
    <button className="link-btn" onClick={() => setOpen(v => !v)} aria-expanded={open}>{open ? 'Sembunyikan' : 'Tampilkan'} detail model</button>
    {open && <dl className="facts compact">
      <div><dt>Algoritme</dt><dd>{model.model_name} ({model.n_trees} pohon)</dd></div>
      <div><dt>Versi</dt><dd>{model.version}</dd></div>
      <div><dt>Data latih</dt><dd>{model.n_training_rows} baris{model.synthetic_data ? ', sintetis' : ''}</dd></div>
      <div><dt>F1 makro (uji)</dt><dd>{num(model.metrics?.f1_macro, 2)}</dd></div>
      <div><dt>Recall kondisi bahaya</dt><dd>{model.metrics?.danger_recall != null ? `${Math.round(model.metrics.danger_recall * 100)}%` : '—'}</dd></div>
      <div><dt>Ambang keyakinan</dt><dd>{Math.round((config?.ml?.min_confidence ?? 0.6) * 100)}%</dd></div>
    </dl>}
  </Panel>;
}

export function ActionsNote() {
  return <p className="fine">{ACTION_DISCLAIMER}</p>;
}
