import { useState } from 'react';
import { Download } from 'lucide-react';
import { LEVELS, LEVEL_KEYS, levelOf, num, dateTime, ts } from '../lib/strata';
import { LevelChip, Panel, Empty } from '../components/ui';

const FEATURES = ['soil_moisture_pct', 'tilt_change_deg', 'tilt_rate_deg_per_h', 'vibration_rms_g', 'vibration_p2p_g'];

function download(name, rows) {
  const csv = rows.map(r => r.map(v => (v == null ? '' : typeof v === 'string' && /[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v)).join(',')).join('\n');
  const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
  const a = document.createElement('a');
  a.href = url; a.download = name; a.click();
  URL.revokeObjectURL(url);
}

export default function DataPage({ data, deviceId }) {
  const [filter, setFilter] = useState('all');
  const readings = data?.readings || [];
  const rows = readings.filter(r => filter === 'all' || levelOf(r) === filter).slice().reverse();
  const stamp = new Date().toISOString().slice(0, 10);

  const exportAll = () => download(`STRATA-${deviceId}-${stamp}.csv`, [
    ['timestamp', 'device_id', 'sequence', 'status', 'dasar_penilaian', 'prediksi_ml', 'keyakinan_ml', ...FEATURES, 'soil_moisture_raw', 'distance_cm', 'debris_detected', 'tilt_deg', 'wifi_rssi_dbm', 'ringkasan'],
    ...readings.map(r => [ts(r), r.device_id, r.sequence, levelOf(r), r.assessment?.source, r.assessment?.ml?.level, r.assessment?.ml?.confidence, ...FEATURES.map(f => r[f]), r.soil_moisture_raw, r.distance_cm, r.debris_detected, r.tilt_deg, r.wifi_rssi_dbm, r.assessment?.summary]),
  ]);
  // Data latih: kolom fitur persis seperti train_model.py. Label hanya diisi
  // otomatis bila kotak debris terisi (bukti fisik); sisanya diisi petugas
  // berdasarkan pengamatan lapangan, bukan dari prediksi sistem.
  const exportTraining = () => download(`STRATA-${deviceId}-data-latih-${stamp}.csv`, [
    [...FEATURES, 'label', 'timestamp', 'device_id', 'status_sistem', 'debris_detected'],
    ...readings.filter(r => FEATURES.every(f => typeof r[f] === 'number')).map(r => [...FEATURES.map(f => r[f]), r.debris_detected ? 'longsor' : '', ts(r), r.device_id, levelOf(r), r.debris_detected]),
  ]);

  return <div className="page">
    <header className="page-head with-actions">
      <div><h1>Data sensor</h1><p>Seluruh pembacaan dalam rentang waktu aktif. Data terbaru masuk otomatis tanpa memuat ulang halaman.</p></div>
      <div className="btn-row">
        <button onClick={exportTraining} disabled={!readings.length}><Download size={15} /> Unduh data latih ML</button>
        <button className="primary" onClick={exportAll} disabled={!readings.length}><Download size={15} /> Unduh semua data</button>
      </div>
    </header>
    <Panel title={`${rows.length} pembacaan`} note="Data latih ML berisi kolom label kosong untuk diisi petugas (normal, waspada, siaga, longsor) sesuai kondisi lapangan." action={<div className="seg">
      <button className={filter === 'all' ? 'on' : ''} onClick={() => setFilter('all')}>Semua</button>
      {LEVEL_KEYS.map(k => <button key={k} className={filter === k ? 'on' : ''} onClick={() => setFilter(k)}>{LEVELS[k].label}</button>)}
    </div>}>
      {rows.length ? <div className="table-wrap"><table>
        <thead><tr><th>Waktu</th><th>Status</th><th className="r">Tanah</th><th className="r">Δ kemiringan</th><th className="r">Laju</th><th className="r">Getaran</th><th>Kotak debris</th><th>Prediksi ML</th></tr></thead>
        <tbody>{rows.slice(0, 500).map(r => <tr key={r.id || r.event_id}>
          <td>{dateTime(ts(r))}</td>
          <td><LevelChip level={levelOf(r)} size="sm" /></td>
          <td className="r">{r.soil_moisture_pct != null ? `${num(r.soil_moisture_pct, 0)}%` : r.soil_moisture_raw != null ? `${r.soil_moisture_raw} mentah` : '—'}</td>
          <td className="r">{r.tilt_change_deg != null ? `${num(r.tilt_change_deg, 2)}°` : '—'}</td>
          <td className="r">{r.tilt_rate_deg_per_h != null ? `${num(r.tilt_rate_deg_per_h, 2)}°/j` : '—'}</td>
          <td className="r">{r.vibration_rms_g != null ? `${num(r.vibration_rms_g, 3)} g` : '—'}</td>
          <td>{r.debris_detected ? <b className="txt-longsor">Terisi</b> : r.distance_cm != null ? `Kosong (${num(r.distance_cm, 1)} cm)` : '—'}</td>
          <td>{r.assessment?.ml?.level ? `${LEVELS[r.assessment.ml.level].label} ${Math.round(r.assessment.ml.confidence * 100)}%` : '—'}</td>
        </tr>)}</tbody>
      </table>{rows.length > 500 && <p className="fine">Menampilkan 500 pembacaan terbaru. Unduh CSV untuk data lengkap.</p>}</div> : <Empty title="Tidak ada pembacaan">Tidak ada data dengan filter ini pada rentang waktu aktif.</Empty>}
    </Panel>
  </div>;
}
