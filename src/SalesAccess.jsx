import React, { lazy, Suspense, useEffect, useState } from 'react';
import { Eye, EyeOff, ArrowLeft, LockKeyhole, Mail, ShieldCheck } from 'lucide-react';
import { login, logout, recheckAccess, whenLocked } from './supabase';
import './access.css';

const Sales = lazy(() => import('./App.jsx'));
const idle = 30 * 60_000;

export default function SalesAccess() {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [show, setShow] = useState(false);
  useEffect(() => whenLocked(reason => {
    setOpen(false);
    setShow(false);
    setMessage(reason);
  }), []);
  useEffect(() => {
    if (!open) return;
    let last = Date.now();
    const expire = () => logout('انتهت الجلسة لعدم النشاط. سجّل الدخول مرة ثانية.');
    const active = () => {
      if (Date.now() - last >= idle) expire();
      else last = Date.now();
    };
    const check = () => {
      if (Date.now() - last >= idle) expire();
      else if (!document.hidden) recheckAccess();
    };
    const leave = () => logout();
    const events = ['keydown', 'pointerdown', 'wheel', 'touchstart'];
    events.forEach(type => window.addEventListener(type, active, { passive:true }));
    const timer = setInterval(check, 60_000);
    document.addEventListener('visibilitychange', check);
    window.addEventListener('pagehide', leave);
    window.addEventListener('pageshow', check);
    return () => {
      clearInterval(timer);
      events.forEach(type => window.removeEventListener(type, active));
      document.removeEventListener('visibilitychange', check);
      window.removeEventListener('pagehide', leave);
      window.removeEventListener('pageshow', check);
    };
  }, [open]);
  async function submit(event) {
    event.preventDefault();
    if (busy) return;
    const { username, password } = event.currentTarget.elements;
    setMessage('');
    setBusy(true);
    setShow(false);
    try {
      await login(username.value, password.value);
      password.value = '';
      setOpen(true);
    } catch (error) {
      password.value = '';
      setMessage(error.message);
      password.focus();
    } finally {
      setBusy(false);
    }
  }
  if (open) return (
    <Suspense fallback={<div role="status" className="sales-entry">جارٍ فتح المبيعات…</div>}>
      <Sales onLogout={() => logout()} />
    </Suspense>
  );
  return (
    <main className="sales-entry" dir="rtl">
      <section aria-labelledby="login-title">
        <header><span aria-hidden="true">L</span><strong dir="ltr">LCare</strong><em>المبيعات</em></header>
        <h1 id="login-title">تسجيل الدخول</h1>
        <p>استخدم بريد لوحة الإدارة وكلمة المرور نفسها.</p>
        <form onSubmit={submit} aria-busy={busy}>
          <label htmlFor="sales-username">البريد الإلكتروني</label>
          <div className="sales-input">
            <Mail aria-hidden="true" size={19} />
            <input id="sales-username" name="username" autoComplete="username" type="email" dir="ltr" required
              autoCapitalize="none" spellCheck="false" maxLength={254} placeholder="name@example.com" readOnly={busy} />
          </div>
          <label htmlFor="sales-password">كلمة المرور</label>
          <div className="sales-input">
            <LockKeyhole aria-hidden="true" size={19}/>
            <input id="sales-password" name="password" autoComplete="current-password" type={show?'text':'password'}
              dir="ltr" required readOnly={busy} maxLength={512} />
            <button type="button" aria-label={show?'إخفاء كلمة المرور':'إظهار كلمة المرور'} aria-pressed={show}
              onClick={() => setShow(!show)}>{show?<EyeOff size={20}/>:<Eye size={20}/>}</button>
          </div>
          {message && <p role="alert">{message}</p>}
          <button type="submit" disabled={busy}>{busy?'جارٍ التحقّق…':'دخول'}<ArrowLeft size={20} aria-hidden="true"/></button>
        </form>
        <footer><ShieldCheck size={18} aria-hidden="true"/>تنتهي الجلسة بعد ٣٠ دقيقة من عدم النشاط.</footer>
      </section>
    </main>
  );
}
