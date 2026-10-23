const API_BASE = (import.meta.env.VITE_API_BASE_URL || '').replace(/\/$/, '');
const OPERATOR_SESSION_KEY = 'strata_operator_session';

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

export const fetchHealth = () => request('/api/health');
export const fetchDashboard = (deviceId = 'LEWS-001', hours = 24) =>
  request(`/api/dashboard?device_id=${encodeURIComponent(deviceId)}&hours=${encodeURIComponent(hours)}`);
export const fetchDevices = async () => request('/api/devices');

export const loginOperator = async key => {
  const result = await request('/api/auth/login', { method: 'POST', body: JSON.stringify({ key }) });
  if (result.token) sessionStorage.setItem(OPERATOR_SESSION_KEY, result.token);
  return result;
};
export const hasOperatorSession = () => Boolean(sessionStorage.getItem(OPERATOR_SESSION_KEY));
export const verifyOperatorSession = async () => {
  const token = sessionStorage.getItem(OPERATOR_SESSION_KEY);
  if (!token) return false;
  try {
    const result = await request('/api/auth/session', { headers: { Authorization: `Bearer ${token}` } });
    return result.authenticated === true;
  } catch {
    sessionStorage.removeItem(OPERATOR_SESSION_KEY);
    return false;
  }
};
export const logoutOperator = () => sessionStorage.removeItem(OPERATOR_SESSION_KEY);

export const updateAlert = async (id, state, user = 'operator') => {
  const token = sessionStorage.getItem(OPERATOR_SESSION_KEY);
  return request(`/api/alerts/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    headers: token ? { Authorization: `Bearer ${token}` } : {},
    body: JSON.stringify({ state, user }),
  });
};

/**
 * Server-Sent Events: one persistent server -> browser stream. The ESP32 only
 * talks to the API; secrets never need to be placed in frontend JavaScript.
 */
export const subscribeToDevice = (deviceId, onChange, onStatus) => {
  const url = `${API_BASE}/api/stream?device_id=${encodeURIComponent(deviceId)}`;
  const stream = new EventSource(url);
  const eventTypes = ['telemetry', 'alert', 'event'];
  const handlers = eventTypes.map(type => {
    const handler = event => {
      try { onChange({ type, ...JSON.parse(event.data) }); }
      catch { /* ignore an incomplete or malformed SSE frame */ }
    };
    stream.addEventListener(type, handler);
    return [type, handler];
  });
  stream.addEventListener('connected', () => onStatus?.('connected'));
  stream.onopen = () => onStatus?.('connected');
  stream.onerror = () => onStatus?.('reconnecting');
  return () => {
    handlers.forEach(([type, handler]) => stream.removeEventListener(type, handler));
    stream.close();
  };
};

export const backendMode = 'API REALTIME / SSE';
