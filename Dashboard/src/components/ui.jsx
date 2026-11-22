import { useEffect } from 'react';
import { X } from 'lucide-react';
import { LEVELS, LEVEL_KEYS, ACTION_DISCLAIMER, colorFor, normalizeLevel } from '../lib/strata';

export function LevelChip({ level, size = 'md', offline = false }) {
  const key = normalizeLevel(level);
  if (offline) return <span className={`chip chip-${size} chip-offline`}><i />Offline</span>;
  const c = colorFor(key);
  return <span className={`chip chip-${size}`} style={{ color: c.ink, background: c.tint, borderColor: c.line }}>
    <i style={{ background: c.solid }} />{key ? LEVELS[key].label : 'Belum ada data'}
  </span>;
}

export function Panel({ title, note, action, children, className = '' }) {
  return <section className={`panel ${className}`}>
    {(title || action) && <header className="panel-head">
      <div><h2>{title}</h2>{note && <p>{note}</p>}</div>
      {action}
    </header>}
    {children}
  </section>;
}

export function Empty({ title, children, action }) {
  return <div className="empty"><b>{title}</b>{children && <p>{children}</p>}{action}</div>;
}

export function Modal({ title, onClose, children, wide = false }) {
  useEffect(() => {
    const onKey = e => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  return <div className="modal-backdrop" onMouseDown={e => { if (e.target === e.currentTarget) onClose(); }}>
    <div className={`modal ${wide ? 'modal-wide' : ''}`} role="dialog" aria-modal="true" aria-label={title}>
      <header><h2>{title}</h2><button className="icon-btn" onClick={onClose} aria-label="Tutup"><X size={18} /></button></header>
      <div className="modal-body">{children}</div>
    </div>
  </div>;
}

// Skala 4 lapisan "strata": Longsor di atas, Normal di dasar.
export function StrataScale({ level, onClick }) {
  const active = normalizeLevel(level);
  const W = 150, H = 208, band = 50;
  const order = [...LEVEL_KEYS].reverse(); // longsor, siaga, waspada, normal
  const wave = y => `M0 ${y} Q 19 ${y - 7} 38 ${y} T 75 ${y} T 112 ${y} T 150 ${y} V ${H} H 0 Z`;
  return <button className="strata-scale" onClick={onClick} aria-label={`Skala status, saat ini ${active ? LEVELS[active].label : 'belum ada data'}. Buka panduan status.`}>
    <svg viewBox={`0 0 ${W} ${H}`} width="100%" height="100%" preserveAspectRatio="none" aria-hidden="true">
      {order.map((key, i) => {
        const c = colorFor(key);
        const on = key === active;
        return <path key={key} d={wave(6 + i * band)} fill={on ? c.solid : c.tint} stroke={on ? c.solid : c.line} strokeWidth="1" />;
      })}
    </svg>
    <span className="strata-labels">
      {order.map(key => <span key={key} className={key === active ? 'on' : ''}>{LEVELS[key].label}</span>)}
    </span>
  </button>;
}

export function LevelGuide({ onClose }) {
  return <Modal title="Panduan empat status STRATA" onClose={onClose} wide>
    <div className="guide">
      {LEVEL_KEYS.map(key => {
        const l = LEVELS[key], c = colorFor(key);
        return <article key={key} style={{ borderColor: c.solid }}>
          <h3 style={{ color: c.ink }}>{l.label}</h3>
          <p>{l.meaning}</p>
          <ul>{l.actions.map(a => <li key={a}>{a}</li>)}</ul>
        </article>;
      })}
    </div>
    <p className="fine">{ACTION_DISCLAIMER} Status Longsor hanya muncul jika kotak debris di hilir terisi material, atau pergerakan besar terjadi bersamaan dengan indikator kritis lain.</p>
  </Modal>;
}
