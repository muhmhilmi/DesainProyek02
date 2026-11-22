import { useEffect, useState } from 'react';
import { LogIn } from 'lucide-react';
import '@fontsource/atkinson-hyperlegible/400.css';
import '@fontsource/atkinson-hyperlegible/700.css';
import '@fontsource/barlow-condensed/700.css';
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

  if (busy && !authenticated) return <div className="auth-screen"><div className="auth-card"><div className="auth-brand"><svg viewBox="0 0 32 32" width="34" height="34" aria-hidden="true"><path d="M2 12 Q9 8 16 12 T30 12 V30 H2Z" fill="#B8901A" /><path d="M2 18 Q9 14 16 18 T30 18 V30 H2Z" fill="#D2621C" /><path d="M2 24 Q9 20 16 24 T30 24 V30 H2Z" fill="#2F7D4F" /></svg><div><b>STRATA</b><span>Memeriksa sesi operator…</span></div></div></div></div>;
  if (!requiresAuth || authenticated) return children;

  return <div className="auth-screen"><form className="auth-card auth-form" onSubmit={signIn}>
    <div className="auth-brand"><svg viewBox="0 0 32 32" width="34" height="34" aria-hidden="true"><path d="M2 12 Q9 8 16 12 T30 12 V30 H2Z" fill="#B8901A" /><path d="M2 18 Q9 14 16 18 T30 18 V30 H2Z" fill="#D2621C" /><path d="M2 24 Q9 20 16 24 T30 24 V30 H2Z" fill="#2F7D4F" /></svg><div><b>STRATA</b><span>Peringatan dini longsor</span></div></div>
    <h1>Masuk sebagai operator</h1>
    <p>Masukkan kunci operator yang diberikan pengelola server. Browser hanya menyimpan sesi selama 8 jam, bukan kuncinya.</p>
    <label>Kunci operator<input type="password" autoComplete="current-password" value={key} onChange={event => setKey(event.target.value)} required /></label>
    {error && <div className="auth-error">{error}</div>}
    <button disabled={busy}><LogIn size={16} />{busy ? 'Memeriksa kunci…' : 'Masuk'}</button>
    
  </form></div>;
}
