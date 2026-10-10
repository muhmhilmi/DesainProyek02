import React, { useEffect, useState } from 'react';
import { LogIn, ShieldCheck } from 'lucide-react';
import { supabase, supabaseConfigured } from './supabase';
import { backendMode } from './api';
import './auth.css';

export default function AuthGate({ children }) {
  if (!supabaseConfigured) return children;
  return <Authenticated>{children}</Authenticated>;
}

function Authenticated({ children }) {
  const [session, setSession] = useState(null);
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState('');

  useEffect(() => {
    supabase.auth.getSession().then(({ data }) => { setSession(data.session); setBusy(false); });
    const { data: listener } = supabase.auth.onAuthStateChange((_event, next) => setSession(next));
    return () => listener.subscription.unsubscribe();
  }, []);

  const signIn = async e => {
    e.preventDefault(); setBusy(true); setError('');
    const { data, error: err } = await supabase.auth.signInWithPassword({ email, password });
    if (err) setError(err.message); else setSession(data.session);
    setBusy(false);
  };

  if (busy && !session) return <div className="auth-screen"><div className="auth-card"><div className="auth-mark"><ShieldCheck /></div><b>Connecting to STRATA</b><span>Memverifikasi operator session…</span></div></div>;
  if (!session) return <div className="auth-screen"><form className="auth-card auth-form" onSubmit={signIn}><div className="auth-brand"><div className="auth-mark"><ShieldCheck /></div><div><b>STRATA</b><span>LEWS CONTROL CENTER</span></div></div><h1>Operator Sign In</h1><p>Dashboard menggunakan Supabase Auth dan Row Level Security untuk akses data monitoring.</p><label>Email<input type="email" value={email} onChange={e=>setEmail(e.target.value)} required /></label><label>Password<input type="password" value={password} onChange={e=>setPassword(e.target.value)} required /></label>{error && <div className="auth-error">{error}</div>}<button disabled={busy}><LogIn size={16}/>{busy ? 'Signing in…' : 'Sign in'}</button><small>Backend: {backendMode}</small></form></div>;
  return children;
}
