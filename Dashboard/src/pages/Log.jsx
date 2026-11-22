import { useState } from 'react';
import { EVENT_LABEL, LEVELS, dateTime, colorFor } from '../lib/strata';
import { Panel, Empty } from '../components/ui';

function describe(e) {
  if (e.type === 'level.changed') return `${e.from ? LEVELS[e.from]?.label || e.from : 'Awal'} menjadi ${LEVELS[e.to]?.label || e.to}. ${e.summary || ''}`;
  if (e.type === 'alert.created') return e.message;
  if (e.kind === 'audit') return `Oleh ${e.actor || 'operator'}${e.detail?.note ? `: ${e.detail.note}` : ''}`;
  if (e.type === 'telemetry.accepted') return `Urutan ${e.sequence ?? '—'}${e.level ? `, status ${LEVELS[e.level]?.label}` : ''}${e.sequence_gap ? `, ${e.sequence_gap} data terlewat` : ''}`;
  return '';
}

export default function LogPage({ data }) {
  const [showRoutine, setShowRoutine] = useState(false);
  const routine = new Set(['telemetry.accepted', 'device.heartbeat', 'telemetry.duplicate']);
  const rows = [
    ...(data?.events || []).map(e => ({ ...e, kind: 'event' })),
    ...(data?.audit || []).map(a => ({ ...a, kind: 'audit', type: a.action })),
  ].filter(e => showRoutine || !routine.has(e.type)).sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp));
  return <div className="page">
    <header className="page-head"><h1>Log aktivitas</h1><p>Perubahan status, peringatan, dan tindakan operator. Berguna sebagai bahan laporan kejadian.</p></header>
    <Panel title={`${rows.length} catatan`} action={<label className="field check inline-check"><input type="checkbox" checked={showRoutine} onChange={e => setShowRoutine(e.target.checked)} /> Tampilkan data rutin</label>}>
      {rows.length ? <ol className="log">{rows.map(e => {
        const lv = e.type === 'level.changed' ? e.to : e.type === 'alert.created' ? e.severity : null;
        return <li key={`${e.kind}-${e.id}`} style={{ '--lv': lv ? colorFor(lv).solid : '#9AA6A4' }}>
          <time>{dateTime(e.timestamp)}</time>
          <div><b>{EVENT_LABEL[e.type] || e.type}</b>{e.kind === 'audit' && <em>operator</em>}<p>{describe(e)}</p></div>
        </li>;
      })}</ol> : <Empty title="Belum ada aktivitas penting">Perubahan status dan tindakan operator akan tercatat di sini.</Empty>}
    </Panel>
  </div>;
}
