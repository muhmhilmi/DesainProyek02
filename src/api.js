import { supabase, supabaseConfigured, functionUrl } from './supabase';

const API_BASE = import.meta.env.VITE_API_BASE_URL || 'http://localhost:3001';

async function localRequest(path, options = {}) {
  const r = await fetch(`${API_BASE}${path}`, { ...options, headers: { 'Content-Type': 'application/json', ...(options.headers || {}) } });
  const b = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(b.error || `HTTP ${r.status}`);
  return b;
}

const finite = v => typeof v === 'number' && Number.isFinite(v);
const statusFromScore = score => score == null ? 'belum_ada_data' : score <= 25 ? 'aman' : score <= 50 ? 'waspada' : score <= 75 ? 'siaga' : 'awas';
const deviceStatus = d => {
  if (!d?.last_seen) return { online: false, state: 'never_connected' };
  const age = (Date.now() - new Date(d.last_seen).getTime()) / 1000;
  const threshold = d.offline_after_sec || 20;
  return { online: age <= threshold, state: age <= threshold ? 'online' : age <= threshold * 3 ? 'degraded' : 'offline' };
};

function riskFromLatest(r) {
  if (!r) return { score: null, status: 'belum_ada_data', factors: {} };
  return { score: r.score ?? null, status: r.status || statusFromScore(r.score), factors: r.factors || {} };
}

async function supabaseDashboard(deviceId, hours) {
  const cutoff = new Date(Date.now() - hours * 3600e3).toISOString();
  const [dres, tres, ares, eres, auRes] = await Promise.all([
    supabase.from('devices').select('*').eq('device_id', deviceId).maybeSingle(),
    supabase.from('telemetry').select('*').eq('device_id', deviceId).gte('timestamp', cutoff).order('timestamp', { ascending: true }).limit(5000),
    supabase.from('alerts').select('*').eq('device_id', deviceId).neq('state', 'candidate').order('created_at', { ascending: false }).limit(100),
    supabase.from('events').select('*').eq('device_id', deviceId).order('timestamp', { ascending: false }).limit(100),
    supabase.from('audit_logs').select('*').order('timestamp', { ascending: false }).limit(100),
  ]);
  const failure = [dres, tres, ares, eres, auRes].find(x => x.error);
  if (failure) throw failure.error;
  const d = dres.data ? { ...dres.data, status: deviceStatus(dres.data) } : null;
  const readings = tres.data || [];
  const latest = readings.at(-1) || null;
  const complete = readings.filter(r => [r.tilt_deg, r.vibration_mps2].every(finite)).length;
  const audit = (auRes.data || []).filter(a => a.target?.device_id === deviceId);
  return {
    device: d,
    latest,
    readings,
    alerts: ares.data || [],
    events: eres.data || [],
    audit,
    config: {},
    risk: riskFromLatest(latest),
    telemetryCount: readings.length,
    dataQuality: { completePct: readings.length ? Math.round(complete / readings.length * 100) : null, total: readings.length, sequenceGaps: readings.filter(r => r.data_quality?.sequence_gap).length },
    server_time: new Date().toISOString(),
    backend: 'supabase',
  };
}

export const fetchDashboard = async (deviceId = 'LEWS-001', hours = 24) => supabaseConfigured ? supabaseDashboard(deviceId, hours) : localRequest(`/api/dashboard?device_id=${encodeURIComponent(deviceId)}&hours=${hours}`);

export const fetchDevices = async () => {
  if (!supabaseConfigured) return localRequest('/api/devices');
  const { data, error } = await supabase.from('devices').select('*').order('device_id');
  if (error) throw error;
  return (data || []).map(d => ({ ...d, status: deviceStatus(d) }));
};

export const updateAlert = async (id, state, user = 'operator') => {
  if (!supabaseConfigured) return localRequest(`/api/alerts/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify({ state, user }) });
  const { data: { session } } = await supabase.auth.getSession();
  if (!session?.access_token) throw new Error('Operator session tidak tersedia');
  const r = await fetch(`${functionUrl.replace(/\/ingest-telemetry\/?$/, '')}/operator-action`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${session.access_token}`, 'X-Request-ID': crypto.randomUUID() },
    body: JSON.stringify({ alert_id: id, state }),
  });
  const body = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(body.error || `HTTP ${r.status}`);
  return body.alert;
};

export const subscribeToDevice = (deviceId, onChange) => {
  if (!supabaseConfigured) return () => {};
  const channel = supabase.channel(`strata-device-${deviceId}`)
    .on('postgres_changes', { event: '*', schema: 'public', table: 'telemetry', filter: `device_id=eq.${deviceId}` }, onChange)
    .on('postgres_changes', { event: '*', schema: 'public', table: 'alerts', filter: `device_id=eq.${deviceId}` }, onChange)
    .on('postgres_changes', { event: '*', schema: 'public', table: 'events', filter: `device_id=eq.${deviceId}` }, onChange)
    .subscribe();
  return () => supabase.removeChannel(channel);
};

export const backendMode = supabaseConfigured ? 'SUPABASE CLOUD' : 'LOCAL DEVELOPMENT API';
