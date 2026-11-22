import { useState } from 'react';
import { Check } from 'lucide-react';
import { DEVICE_STATE, METRICS, LEVELS, num, dateTime, ago } from '../lib/strata';
import { Panel } from '../components/ui';
import { updateConfig, updateDevice, setBaseline, reloadModel } from '../api';

function useSaver(reload) {
  const [state, setState] = useState({ busy: false, error: '', ok: '' });
  const run = async (fn, okText) => {
    setState({ busy: true, error: '', ok: '' });
    try { await fn(); await reload(); setState({ busy: false, error: '', ok: okText }); }
    catch (e) { setState({ busy: false, error: e.message, ok: '' }); }
  };
  const Feedback = () => (state.error ? <p className="form-error">{state.error}</p> : state.ok ? <p className="form-ok"><Check size={14} /> {state.ok}</p> : null);
  return [run, state.busy, Feedback];
}

const Field = ({ label, hint, ...props }) => <label className="field">{label}<input {...props} />{hint && <small>{hint}</small>}</label>;

function HealthPanel({ data }) {
  const d = data.device;
  const r = data.latest;
  const st = DEVICE_STATE[d?.status?.state || 'never_connected'];
  const q = r?.data_quality || {};
  const sensors = [
    ['Akselerometer MPU', q.mpu_valid === false ? 'Gagal dibaca' : r?.accel_x_mps2 != null ? `Normal, ${r.window_samples ?? 1} sampel per jendela` : 'Tidak ada data', q.mpu_valid === false ? 'bad' : r?.accel_x_mps2 != null ? 'good' : 'muted'],
    ['Sensor kelembapan', r?.soil_moisture_raw != null ? `Nilai mentah ${r.soil_moisture_raw}` : 'Tidak ada data', r?.soil_moisture_raw != null ? 'good' : 'muted'],
    ['Ultrasonik kotak debris', r?.distance_cm != null ? `Jarak ${num(r.distance_cm, 1)} cm` : 'Tidak ada echo', r?.distance_cm != null ? 'good' : 'warn'],
  ];
  return <Panel title="Kondisi perangkat" note={`Terakhir mengirim data ${ago(d?.last_seen)}.`}>
    <p className={`dev-state tone-${st.tone}`}><i />{st.label}</p>
    <ul className="sensor-health">{sensors.map(([n, v, tone]) => <li key={n} className={`tone-${tone}`}><i /><span>{n}</span><b>{v}</b></li>)}</ul>
    <dl className="facts">
      <div><dt>ID perangkat</dt><dd>{d?.device_id || '—'}</dd></div>
      <div><dt>Firmware</dt><dd>{d?.firmware_version || r?.firmware_version || '—'}</dd></div>
      <div><dt>Sinyal Wi-Fi</dt><dd>{r?.wifi_rssi_dbm != null ? `${r.wifi_rssi_dbm} dBm` : '—'}</dd></div>
      <div><dt>Antrean di perangkat</dt><dd>{d?.last_buffered_records ?? 0} data</dd></div>
      <div><dt>Data hilang (celah urutan)</dt><dd>{data.dataQuality?.sequenceGaps ?? 0}</dd></div>
      <div><dt>Waktu proses server</dt><dd>{data.dataQuality?.latestIngestLatencyMs != null ? `${data.dataQuality.latestIngestLatencyMs} ms` : '—'}</dd></div>
    </dl>
  </Panel>;
}

function IdentityPanel({ data, deviceId, reload }) {
  const d = data.device || {};
  const [f, setF] = useState(() => ({ name: d.name || '', village: d.village || '', district: d.district || '', location: d.location || '', latitude: d.latitude ?? '', longitude: d.longitude ?? '' }));
  const [run, busy, Feedback] = useSaver(reload);
  const set = k => e => setF({ ...f, [k]: e.target.value });
  return <Panel title="Identitas node" note="Nama dan lokasi yang dilihat petugas di daftar node dan peringatan.">
    <form className="form-grid" onSubmit={e => { e.preventDefault(); run(() => updateDevice(deviceId, f), 'Identitas node disimpan'); }}>
      <Field label="Nama node" value={f.name || ''} onChange={set('name')} placeholder="Lereng Dusun Ngablak" />
      <Field label="Desa/kelurahan" value={f.village || ''} onChange={set('village')} />
      <Field label="Kecamatan" value={f.district || ''} onChange={set('district')} />
      <Field label="Keterangan lokasi" value={f.location || ''} onChange={set('location')} placeholder="Tebing di atas jalan desa, ±200 m dari masjid" />
      <Field label="Lintang" value={f.latitude} onChange={set('latitude')} inputMode="decimal" placeholder="-7.8012" />
      <Field label="Bujur" value={f.longitude} onChange={set('longitude')} inputMode="decimal" placeholder="110.3647" />
      <div className="form-foot"><Feedback /><button className="primary" disabled={busy}>Simpan identitas</button></div>
    </form>
  </Panel>;
}

function CalibrationPanel({ data, deviceId, reload }) {
  const cal = data.config?.soil_calibration || {};
  const raw = data.latest?.soil_moisture_raw;
  const [f, setF] = useState(() => ({ dry_raw: cal.dry_raw ?? '', wet_raw: cal.wet_raw ?? '' }));
  const [run, busy, Feedback] = useSaver(reload);
  return <Panel title="Kalibrasi kelembapan tanah" note={cal.source === 'default' ? 'Masih memakai nilai bawaan. Kalibrasi dengan tanah di lokasi agar persentase akurat.' : 'Terkalibrasi oleh operator.'}>
    <ol className="steps">
      <li>Tancapkan sensor ke tanah lokasi yang kering, tunggu satu pembacaan, lalu tekan <b>Pakai nilai sekarang</b> pada kolom kering.</li>
      <li>Siram tanah sampai jenuh, tunggu, lalu lakukan hal yang sama pada kolom basah.</li>
    </ol>
    <p className="now-raw">Nilai mentah sekarang: <b>{raw ?? '—'}</b></p>
    <form className="form-grid" onSubmit={e => { e.preventDefault(); run(() => updateConfig(deviceId, { soil_calibration: { enabled: true, dry_raw: f.dry_raw, wet_raw: f.wet_raw } }), 'Kalibrasi disimpan. Berlaku untuk pembacaan berikutnya.'); }}>
      <label className="field">Nilai mentah tanah kering (0%)<span className="inline"><input value={f.dry_raw} onChange={e => setF({ ...f, dry_raw: e.target.value })} inputMode="numeric" /><button type="button" disabled={raw == null} onClick={() => setF({ ...f, dry_raw: raw })}>Pakai nilai sekarang</button></span></label>
      <label className="field">Nilai mentah tanah jenuh (100%)<span className="inline"><input value={f.wet_raw} onChange={e => setF({ ...f, wet_raw: e.target.value })} inputMode="numeric" /><button type="button" disabled={raw == null} onClick={() => setF({ ...f, wet_raw: raw })}>Pakai nilai sekarang</button></span></label>
      <div className="form-foot"><Feedback /><button className="primary" disabled={busy}>Simpan kalibrasi</button></div>
    </form>
  </Panel>;
}

function BaselinePanel({ data, deviceId, reload }) {
  const b = data.config?.tilt_baseline;
  const [run, busy, Feedback] = useSaver(reload);
  const confirmSet = () => {
    if (window.confirm('Jadikan posisi sensor saat ini sebagai posisi awal? Perubahan kemiringan akan dihitung ulang dari nol.')) run(() => setBaseline(deviceId, 'latest'), 'Posisi awal diperbarui');
  };
  return <Panel title="Posisi awal kemiringan" note="Perubahan kemiringan dihitung terhadap posisi ini. Atur ulang setelah alat terpasang kokoh, atau setelah alat dipindah.">
    <dl className="facts">
      <div><dt>Ditetapkan</dt><dd>{b ? dateTime(b.set_at) : 'Belum ada'}</dd></div>
      <div><dt>Cara</dt><dd>{b ? (b.source === 'auto' ? 'Otomatis dari pembacaan pertama' : 'Oleh operator') : '—'}</dd></div>
      <div><dt>Perubahan sekarang</dt><dd>{data.latest?.tilt_change_deg != null ? `${num(data.latest.tilt_change_deg, 2)}°` : '—'}</dd></div>
    </dl>
    <div className="form-foot"><Feedback /><button className="primary" disabled={busy || data.latest?.accel_x_mps2 == null} onClick={confirmSet}>Jadikan posisi sekarang sebagai posisi awal</button></div>
  </Panel>;
}

function ThresholdPanel({ data, deviceId, reload }) {
  const cfg = data.config || {};
  const [t, setT] = useState(() => ({ thresholds: structuredClone(cfg.thresholds || {}), debris: cfg.debris?.distance_cm ?? 5, persist: cfg.alert_persistence_samples ?? 2 }));
  const [run, busy, Feedback] = useSaver(reload);
  const set = (m, k) => e => setT({ ...t, thresholds: { ...t.thresholds, [m]: { ...t.thresholds[m], [k]: e.target.value } } });
  return <Panel title="Ambang status" note="Nilai bawaan adalah ambang awal prototipe. Sesuaikan dengan kajian geoteknik lereng setempat.">
    <form onSubmit={e => { e.preventDefault(); run(() => updateConfig(deviceId, { thresholds: t.thresholds, debris: { distance_cm: t.debris }, alert_persistence_samples: t.persist }), 'Ambang disimpan'); }}>
      <div className="table-wrap"><table className="th-table">
        <thead><tr><th>Indikator</th>{['waspada', 'siaga', 'longsor'].map(k => <th key={k}>{LEVELS[k].label} mulai</th>)}</tr></thead>
        <tbody>{Object.entries(METRICS).map(([m, meta]) => <tr key={m}>
          <td>{meta.label} <small>({meta.unit})</small></td>
          {['waspada', 'siaga', 'longsor'].map(k => <td key={k}>{t.thresholds[m]?.[k] != null ? <input aria-label={`${meta.label} ${LEVELS[k].label}`} value={t.thresholds[m][k]} onChange={set(m, k)} inputMode="decimal" /> : <span className="muted">tidak dipakai</span>}</td>)}
        </tr>)}</tbody>
      </table></div>
      <div className="form-grid">
        <Field label="Kotak debris dianggap terisi jika jarak ≤ (cm)" value={t.debris} onChange={e => setT({ ...t, debris: e.target.value })} inputMode="decimal" hint="Samakan dengan DEBRIS_DISTANCE_CM di firmware." />
        <Field label="Pembacaan berturut-turut sebelum peringatan dibuat" value={t.persist} onChange={e => setT({ ...t, persist: e.target.value })} inputMode="numeric" hint="Berlaku untuk Waspada dan Siaga. Longsor selalu langsung." />
      </div>
      <div className="form-foot"><Feedback /><button className="primary" disabled={busy}>Simpan ambang</button></div>
    </form>
  </Panel>;
}

function MlSettingsPanel({ data, deviceId, reload }) {
  const ml = data.config?.ml || {};
  const model = data.ml || {};
  const [f, setF] = useState(() => ({ enabled: ml.enabled !== false, mode: ml.mode || 'hybrid', min_confidence: ml.min_confidence ?? 0.6 }));
  const [run, busy, Feedback] = useSaver(reload);
  return <Panel title="Machine learning" note={model.available ? `${model.model_name} versi ${model.version}, dilatih ${dateTime(model.trained_at)}${model.synthetic_data ? ' dengan data sintetis' : ''}.` : `Model tidak aktif: ${model.error || 'model.json tidak ditemukan'}.`}>
    <form className="form-grid" onSubmit={e => { e.preventDefault(); run(() => updateConfig(deviceId, { ml: { ...f, min_confidence: Number(f.min_confidence) } }), 'Pengaturan ML disimpan'); }}>
      <label className="field check"><input type="checkbox" checked={!!f.enabled} onChange={e => setF({ ...f, enabled: e.target.checked })} /> Jalankan prediksi ML untuk setiap data masuk</label>
      <label className="field">Peran ML<select value={f.mode} onChange={e => setF({ ...f, mode: e.target.value })}>
        <option value="hybrid">Hybrid: boleh menaikkan status sampai Siaga</option>
        <option value="advisory">Pendamping: hanya ditampilkan</option>
      </select></label>
      <Field label="Keyakinan minimum agar ML dipakai (0,3–0,99)" value={f.min_confidence ?? ''} onChange={e => setF({ ...f, min_confidence: e.target.value })} inputMode="decimal" />
      <div className="form-foot"><Feedback />
        <button type="button" disabled={busy} onClick={() => run(reloadModel, 'Model dimuat ulang dari server/ml/model.json')}>Muat ulang model</button>
        <button className="primary" disabled={busy}>Simpan pengaturan ML</button>
      </div>
    </form>
  </Panel>;
}

export default function DevicePage({ data, deviceId, reload }) {
  if (!data) return null;
  return <div className="page">
    <header className="page-head"><h1>Perangkat & kalibrasi</h1><p>Kesehatan alat, identitas lokasi, kalibrasi sensor, ambang status, dan pengaturan ML untuk node {deviceId}. Perubahan dicatat di log aktivitas.</p></header>
    <div className="grid-two">
      <HealthPanel data={data} />
      <IdentityPanel key={`id-${deviceId}-${data.device?.name}-${data.device?.village}-${data.device?.latitude}`} data={data} deviceId={deviceId} reload={reload} />
      <CalibrationPanel key={`cal-${deviceId}-${data.config?.soil_calibration?.dry_raw}-${data.config?.soil_calibration?.wet_raw}`} data={data} deviceId={deviceId} reload={reload} />
      <BaselinePanel data={data} deviceId={deviceId} reload={reload} />
    </div>
    <ThresholdPanel key={`th-${deviceId}-${JSON.stringify([data.config?.thresholds, data.config?.debris, data.config?.alert_persistence_samples])}`} data={data} deviceId={deviceId} reload={reload} />
    <MlSettingsPanel key={`ml-${deviceId}-${JSON.stringify(data.config?.ml)}`} data={data} deviceId={deviceId} reload={reload} />
  </div>;
}
