import { useEffect, useState } from 'react';
import { LogIn, ShieldCheck } from 'lucide-react';
import { fetchHealth, hasOperatorSession, loginOperator, verifyOperatorSession } from './api';
import './auth.css';

export default function AuthGate({ children }) {
  const [busy, setBusy] = useState(true);
  const [requiresAuth, setRequiresAuth] = useState(false);
  const [authenticated, setAuthenticated] = useState(false);
  const [key, setKey] = useState('');
  const [error, setError] = useState('');

  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const health = await fetchHealth();
        const secured = health.security?.operator_auth === true;
        const valid = secured ? (hasOperatorSession() && await verifyOperatorSession()) : true;
        if (alive) {
          setRequiresAuth(secured);
          setAuthenticated(valid);
        }
      } catch {
        // Let the dashboard show its standard API-disconnected state.
        if (alive) { setRequiresAuth(false); setAuthenticated(true); }
      } finally {
        if (alive) setBusy(false);
      }
    })();
    return () => { alive = false; };
  }, []);

  const signIn = async event => {
    event.preventDefault();
    setBusy(true);
    setError('');
    try {
      await loginOperator(key);
      const valid = await verifyOperatorSession();
      if (!valid) throw new Error('Sesi operator tidak berhasil diverifikasi.');
      setAuthenticated(true);
      setKey('');
    } catch (err) {
      setError(err.message || 'Gagal masuk sebagai operator.');
    } finally {
      setBusy(false);
    }
  };

  if (busy && !authenticated) return <div className="auth-screen"><div className="auth-card"><div className="auth-mark"><ShieldCheck /></div><b>Connecting to STRATA</b><span>Memeriksa sesi operator…</span></div></div>;
  if (!requiresAuth || authenticated) return children;

  return <div className="auth-screen"><form className="auth-card auth-form" onSubmit={signIn}>
    <div className="auth-brand"><div className="auth-mark"><ShieldCheck /></div><div><b>STRATA</b><span>LEWS CONTROL CENTER</span></div></div>
    <h1>Operator Sign In</h1>
    <p>Masukkan kunci operator backend. Kunci tidak disimpan di frontend; browser hanya menyimpan sesi sementara.</p>
    <label>Kunci operator<input type="password" autoComplete="current-password" value={key} onChange={event => setKey(event.target.value)} required /></label>
    {error && <div className="auth-error">{error}</div>}
    <button disabled={busy}><LogIn size={16} />{busy ? 'Memverifikasi…' : 'Masuk'}</button>
    <small>Autentikasi dikelola oleh backend STRATA.</small>
  </form></div>;
}
