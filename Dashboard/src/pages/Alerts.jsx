import { useState } from 'react';
import { LEVELS, colorFor, dateTime, ago, normalizeLevel } from '../lib/strata';
import { LevelChip, Panel, Empty, Modal } from '../components/ui';

const STATE = { active: 'Belum ditangani', acknowledged: 'Sedang ditangani', resolved: 'Selesai' };
const severityLevel = a => normalizeLevel(a.level || a.severity) || (a.severity === 'critical' ? 'longsor' : a.severity === 'warning' ? 'waspada' : null);
const titleOf = a => (a.rule_code === 'SENSOR_MPU_FAULT' ? 'Gangguan sensor MPU' : severityLevel(a) ? `Status ${LEVELS[severityLevel(a)].label}` : a.rule_code);

export function AlertList({ alerts, onSelect, limit }) {
  const rows = limit ? alerts.slice(0, limit) : alerts;
  if (!rows.length) return <Empty title="Tidak ada peringatan terbuka">Peringatan dibuat bila status Waspada atau Siaga bertahan beberapa pembacaan berturut-turut, atau langsung saat Longsor terdeteksi.</Empty>;
  return <ul className="alert-list">
    {rows.map(a => {
      const lv = severityLevel(a);
      return <li key={a.id}>
        <button onClick={() => onSelect(a)} style={{ '--lv': colorFor(lv).solid }}>
          <span className="alert-title">{titleOf(a)}<em className={`state state-${a.state}`}>{STATE[a.state] || a.state}</em></span>
          <span className="alert-msg">{a.message}</span>
          <span className="alert-meta">Mulai {dateTime(a.created_at)}, terakhir {ago(a.last_seen)}, {a.count || 1} pembacaan</span>
        </button>
      </li>;
    })}
  </ul>;
}

export function AlertDetail({ alert, onClose, onAction }) {
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const act = async state => {
    setBusy(true); setError('');
    try { await onAction(alert.id, state, note); onClose(); } catch (e) { setError(e.message); } finally { setBusy(false); }
  };
  return <Modal title={titleOf(alert)} onClose={onClose}>
    <div className="alert-detail">
      <LevelChip level={severityLevel(alert)} />
      <p className="lead">{alert.message}</p>
      {alert.reasons?.length > 0 && <><h3 className="sub-h">Alasan saat peringatan terakhir diperbarui</h3><ul className="reasons">{alert.reasons.map(r => <li key={r}>{r}</li>)}</ul></>}
      <dl className="facts compact">
        <div><dt>Status penanganan</dt><dd>{STATE[alert.state] || alert.state}</dd></div>
        <div><dt>Mulai</dt><dd>{dateTime(alert.created_at)}</dd></div>
        <div><dt>Terakhir terdeteksi</dt><dd>{dateTime(alert.last_seen)}</dd></div>
        <div><dt>Jumlah pembacaan</dt><dd>{alert.count || 1}</dd></div>
        {alert.note && <div><dt>Catatan</dt><dd>{alert.note}</dd></div>}
      </dl>
      {alert.state !== 'resolved' && <>
        <label className="field">Catatan tindakan (opsional)<textarea rows={2} value={note} onChange={e => setNote(e.target.value)} placeholder="Mis. tim sudah cek lokasi, warga RT 03 diinformasikan" /></label>
        {error && <p className="form-error">{error}</p>}
        <div className="btn-row">
          {alert.state === 'active' && <button disabled={busy} onClick={() => act('acknowledged')}>Tandai sedang ditangani</button>}
          <button className="primary" disabled={busy} onClick={() => act('resolved')}>Tandai selesai</button>
        </div>
      </>}
    </div>
  </Modal>;
}

export default function AlertsPage({ alerts, onSelect }) {
  const [filter, setFilter] = useState('open');
  const rows = alerts.filter(a => (filter === 'open' ? a.state !== 'resolved' : filter === 'resolved' ? a.state === 'resolved' : true));
  return <div className="page">
    <header className="page-head"><h1>Peringatan</h1><p>Peringatan tetap terbuka sampai operator menandainya selesai, walaupun status sudah kembali normal.</p></header>
    <Panel action={<div className="seg">{[['open', 'Terbuka'], ['resolved', 'Selesai'], ['all', 'Semua']].map(([k, l]) => <button key={k} className={filter === k ? 'on' : ''} onClick={() => setFilter(k)}>{l} ({alerts.filter(a => (k === 'open' ? a.state !== 'resolved' : k === 'resolved' ? a.state === 'resolved' : true)).length})</button>)}</div>} title={`${rows.length} peringatan`}>
      <AlertList alerts={rows} onSelect={onSelect} />
    </Panel>
  </div>;
}
