const API_BASE = (import.meta.env.VITE_API_BASE_URL || '').replace(/\/$/, '');
const OPERATOR_SESSION_KEY = 'strata_operator_session';

const token = () => sessionStorage.getItem(OPERATOR_SESSION_KEY);
const authHeaders = () => (token() ? { Authorization: `Bearer ${token()}` } : {});

async function request(path, options = {}) {
  const response = await fetch(`${API_BASE}${path}`, {
    ...options,
    headers: {
      ...(options.body ? { 'Content-Type': 'application/json' } : {}),
      ...(options.headers || {}),
    },
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.error || `HTTP ${response.status}`);
  return body;
}
const operatorRequest = (path, method, payload) => request(path, {
  method, headers: authHeaders(), body: payload === undefined ? undefined : JSON.stringify(payload),
});

export const fetchHealth = () => request('/api/health');
export const fetchDashboard = (deviceId, hours = 24) =>
  request(`/api/dashboard?device_id=${encodeURIComponent(deviceId)}&hours=${encodeURIComponent(hours)}`);
export const fetchDevices = () => request('/api/devices');

export const loginOperator = async key => {
  const result = await request('/api/auth/login', { method: 'POST', body: JSON.stringify({ key }) });
  if (result.token) sessionStorage.setItem(OPERATOR_SESSION_KEY, result.token);
  return result;
};
export const hasOperatorSession = () => Boolean(token());
export const verifyOperatorSession = async () => {
  if (!token()) return false;
  try {
    const result = await request('/api/auth/session', { headers: authHeaders() });
    return result.authenticated === true;
  } catch {
    sessionStorage.removeItem(OPERATOR_SESSION_KEY);
    return false;
  }
};
export const logoutOperator = () => sessionStorage.removeItem(OPERATOR_SESSION_KEY);

export const updateAlert = (id, state, note) => operatorRequest(`/api/alerts/${encodeURIComponent(id)}`, 'PATCH', { state, note, user: 'operator' });
export const updateConfig = (deviceId, config) => operatorRequest('/api/config', 'PATCH', { device_id: deviceId, config, user: 'operator' });
export const updateDevice = (deviceId, patch) => operatorRequest(`/api/devices/${encodeURIComponent(deviceId)}`, 'PATCH', { ...patch, user: 'operator' });
export const setBaseline = (deviceId, mode = 'latest') => operatorRequest(`/api/devices/${encodeURIComponent(deviceId)}/baseline`, 'POST', { mode, user: 'operator' });
export const reloadModel = () => operatorRequest('/api/ml/reload', 'POST', {});

/**
 * Server-Sent Events. deviceId '*' = semua node (dipakai daftar node di sidebar).
 */
export const subscribe = (deviceId, onPacket, onStatus, { preview = false } = {}) => {
  const stream = new EventSource(`${API_BASE}/api/stream?device_id=${encodeURIComponent(deviceId)}`);
  const types = preview ? ['sensor-preview'] : ['telemetry', 'alert', 'event'];
  const handlers = types.map(type => {
    const handler = event => {
      try { onPacket({ type, ...JSON.parse(event.data) }); } catch { /* frame tidak lengkap */ }
    };
    stream.addEventListener(type, handler);
    return [type, handler];
  });
  const onConnected = () => onStatus?.('connected');
  stream.addEventListener('connected', onConnected);
  stream.onopen = onConnected;
  stream.onerror = () => onStatus?.('reconnecting');
  return () => {
    handlers.forEach(([type, handler]) => stream.removeEventListener(type, handler));
    stream.removeEventListener('connected', onConnected);
    stream.close();
  };
};
