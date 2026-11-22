import { useEffect, useRef, useState } from 'react';
import { Bell, BellOff, Gauge, Siren, Database, Cpu, ScrollText, Menu, X, RefreshCw, LogOut, WifiOff } from 'lucide-react';
import { useStrata } from './lib/useStrata';
import { LEVELS, colorFor, normalizeLevel, levelOf, ago, DEVICE_STATE } from './lib/strata';
import { unlockAudio, playAlarm } from './lib/alarm';
import { updateAlert, logoutOperator, hasOperatorSession } from './api';
import { LevelGuide } from './components/ui';
import Overview from './pages/Overview';
import AlertsPage, { AlertDetail } from './pages/Alerts';
import DataPage from './pages/Data';
import DevicePage from './pages/Device';
import LogPage from './pages/Log';
import './styles.css';

const store = {
  get: (k, d) => { try { return localStorage.getItem(k) ?? d; } catch { return d; } },
  set: (k, v) => { try { localStorage.setItem(k, v); } catch { /* storage tidak tersedia */ } },
};

const NAV = [
  ['overview', 'Ringkasan', Gauge],
  ['alerts', 'Peringatan', Siren],
  ['data', 'Data sensor', Database],
  ['device', 'Perangkat & kalibrasi', Cpu],
  ['log', 'Log aktivitas', ScrollText],
];

function NodeList({ devices, active, onPick }) {
  if (!devices.length) return <p className="side-empty">Belum ada node yang mengirim data.</p>;
  const sorted = [...devices].sort((a, b) => (LEVELS[normalizeLevel(b.last_level)]?.index ?? -1) - (LEVELS[normalizeLevel(a.last_level)]?.index ?? -1) || a.device_id.localeCompare(b.device_id));
  return <ul className="node-list">
    {sorted.map(d => {
      const lv = normalizeLevel(d.last_level);
      const offline = d.status?.online === false;
      return <li key={d.device_id}>
        <button className={d.device_id === active ? 'on' : ''} onClick={() => onPick(d.device_id)} aria-current={d.device_id === active}>
          <i className="node-dot" style={{ background: offline ? '#9AA6A4' : colorFor(lv).solid }} />
          <span className="node-name">{d.name && d.name !== d.device_id ? d.name : d.device_id}</span>
          <span className="node-sub">{offline ? `${DEVICE_STATE[d.status.state]?.label}, ${ago(d.last_seen)}` : `${lv ? LEVELS[lv].label : 'Belum dinilai'}${d.village ? `, ${d.village}` : ''}`}</span>
        </button>
      </li>;
    })}
  </ul>;
}

export default function StrataDashboard() {
  const [chosenId, setDeviceId] = useState(() => store.get('strata_device', ''));
  const [range, setRange] = useState(24);
  const [tab, setTab] = useState('overview');
  const [menu, setMenu] = useState(false);
  const [guide, setGuide] = useState(false);
  const [alertOpen, setAlertOpen] = useState(null);
  const [alarmOn, setAlarmOn] = useState(false);
  const [escalation, setEscalation] = useState(null);
  const [knownFirst, setKnownFirst] = useState(null);
  // Node aktif: pilihan operator, atau node pertama yang dikenal server.
  const deviceId = chosenId || knownFirst || 'LEWS-001';
  const { data, devices, health, error, loading, stream, lastTelemetryAt, clockNow, reload } = useStrata(deviceId, range);
  if (!chosenId && !knownFirst && devices.length) setKnownFirst(devices[0].device_id);
  useEffect(() => { if (chosenId) store.set('strata_device', chosenId); }, [chosenId]);

  // Deteksi kenaikan status di node mana pun -> banner + alarm.
  const prevLevels = useRef(null);
  useEffect(() => {
    if (!devices.length) return;
    const now = Object.fromEntries(devices.map(d => [d.device_id, normalizeLevel(d.last_level)]));
    const prev = prevLevels.current;
    prevLevels.current = now;
    if (!prev) return; // daftar pertama hanya dijadikan acuan, bukan dianggap kenaikan
    for (const d of devices) {
      const before = LEVELS[prev[d.device_id]]?.index ?? -1;
      const after = LEVELS[now[d.device_id]]?.index ?? -1;
      if (after >= 2 && after > before) {
        setEscalation({ device: d, level: now[d.device_id], at: new Date() });
        if (alarmOn) playAlarm(now[d.device_id]);
      }
    }
  }, [devices, alarmOn]);

  const latest = data?.latest;
  const level = levelOf(latest);
  const openAlerts = (data?.alerts || []).filter(a => a.state !== 'resolved');
  const device = data?.device;
  const nodeName = device?.name && device.name !== device.device_id ? device.name : deviceId;

  useEffect(() => {
    document.title = `${level ? `[${LEVELS[level].label.toUpperCase()}] ` : ''}${nodeName || 'STRATA'} | STRATA LEWS`;
  }, [level, nodeName]);

  const toggleAlarm = () => {
    if (!alarmOn && unlockAudio()) { setAlarmOn(true); playAlarm('siaga'); } else setAlarmOn(false);
  };
  const pickNode = id => { setDeviceId(id); setMenu(false); setTab('overview'); };
  const onAlertAction = async (id, state, note) => { await updateAlert(id, state, note); await reload(); };

  return <div className="shell">
    <aside className={`side ${menu ? 'open' : ''}`}>
      <div className="brand">
        <svg viewBox="0 0 32 32" width="30" height="30" aria-hidden="true"><path d="M2 12 Q9 8 16 12 T30 12 V30 H2Z" fill="#B8901A" /><path d="M2 18 Q9 14 16 18 T30 18 V30 H2Z" fill="#D2621C" /><path d="M2 24 Q9 20 16 24 T30 24 V30 H2Z" fill="#2F7D4F" /></svg>
        <div><b>STRATA</b><span>Peringatan dini longsor</span></div>
        <button className="icon-btn side-close" onClick={() => setMenu(false)} aria-label="Tutup menu"><X size={18} /></button>
      </div>
      <h2 className="side-h">Node pemantauan</h2>
      <NodeList devices={devices} active={deviceId} onPick={pickNode} />
      <h2 className="side-h">Menu</h2>
      <nav>{NAV.map(([id, label, Icon]) => <button key={id} className={tab === id ? 'on' : ''} onClick={() => { setTab(id); setMenu(false); }}>
        <Icon size={17} /><span>{label}</span>{id === 'alerts' && openAlerts.length > 0 && <em>{openAlerts.length}</em>}
      </button>)}</nav>
      <div className="side-foot">
        <p className={`conn ${error ? 'bad' : stream === 'connected' ? 'good' : 'warn'}`}><i />{error ? 'Server tidak terjangkau' : stream === 'connected' ? 'Terhubung langsung ke server' : 'Menyambung ulang…'}</p>
        <p className="fine">{health?.storage === 'supabase-postgres' ? 'Database Supabase' : health ? 'Penyimpanan lokal (JSON)' : ''}{health ? `, ML ${health.ml ? 'aktif' : 'tidak aktif'}` : ''}</p>
      </div>
    </aside>
    {menu && <div className="side-scrim" onClick={() => setMenu(false)} />}

    <main>
      <header className="top">
        <button className="icon-btn menu-btn" onClick={() => setMenu(true)} aria-label="Buka menu"><Menu size={20} /></button>
        <div className="top-node">
          <b>{nodeName}</b>
          <span>{[device?.village, device?.district].filter(Boolean).join(', ') || device?.location || 'Lokasi belum diisi'}</span>
        </div>
        <div className="top-actions">
          <button className={`alarm-btn ${alarmOn ? 'on' : ''}`} onClick={toggleAlarm} aria-pressed={alarmOn} title="Bunyikan alarm di browser saat ada node naik ke Siaga atau Longsor">
            {alarmOn ? <Bell size={16} /> : <BellOff size={16} />}{alarmOn ? 'Alarm aktif' : 'Alarm mati'}
          </button>
          <button className="icon-btn" onClick={reload} aria-label="Muat ulang data" title="Muat ulang data"><RefreshCw size={17} /></button>
          {hasOperatorSession() && health?.security?.operator_auth && <button className="icon-btn" onClick={() => { logoutOperator(); window.location.reload(); }} aria-label="Keluar" title="Keluar"><LogOut size={17} /></button>}
        </div>
      </header>

      {escalation && <div className="escalation" style={{ '--lv': colorFor(escalation.level).solid }} role="alert">
        <Siren size={18} />
        <p><b>{escalation.device.name && escalation.device.name !== escalation.device.device_id ? escalation.device.name : escalation.device.device_id} naik ke {LEVELS[escalation.level].label}</b> {escalation.device.last_summary || ''}</p>
        {escalation.device.device_id !== deviceId && <button onClick={() => { pickNode(escalation.device.device_id); setEscalation(null); }}>Buka node</button>}
        <button className="icon-btn" onClick={() => setEscalation(null)} aria-label="Tutup pemberitahuan"><X size={16} /></button>
      </div>}

      {error && <div className="error-bar"><WifiOff size={17} /><p><b>Server STRATA tidak dapat dihubungi.</b> {error}. Data yang tampil adalah data terakhir yang berhasil dimuat. Periksa apakah <code>npm run server</code> masih berjalan.</p><button onClick={reload}>Coba lagi</button></div>}

      <div className="content">
        {loading && !data ? <div className="loading"><span className="spinner" />Memuat data node…</div> : <>
          {tab === 'overview' && <Overview data={data} stream={stream} lastTelemetryAt={lastTelemetryAt} clockNow={clockNow} range={range} setRange={setRange} onGuide={() => setGuide(true)} onSelectAlert={setAlertOpen} goAlerts={() => setTab('alerts')} />}
          {tab === 'alerts' && <AlertsPage alerts={data?.alerts || []} onSelect={setAlertOpen} />}
          {tab === 'data' && <DataPage data={data} deviceId={deviceId} />}
          {tab === 'device' && <DevicePage data={data} deviceId={deviceId} reload={reload} />}
          {tab === 'log' && <LogPage data={data} />}
        </>}
      </div>
    </main>
    {guide && <LevelGuide onClose={() => setGuide(false)} />}
    {alertOpen && <AlertDetail alert={alertOpen} onClose={() => setAlertOpen(null)} onAction={onAlertAction} />}
  </div>;
}
