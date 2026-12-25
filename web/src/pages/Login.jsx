import { CircleAlert, Eye, EyeOff, LoaderCircle } from 'lucide-react';
import { useState } from 'react';
import { post, useData } from '../api.js';

// The same table-and-chairs drawing used on the floor screen. [x, y, seats per side, state]
const PLAN = [[60, 70, 2, ''], [250, 70, 3, 'open'], [500, 70, 2, ''], [60, 270, 4, ''], [360, 270, 2, 'open'], [550, 270, 1, ''], [60, 470, 1, 'open'], [200, 470, 2, ''], [390, 470, 4, ''], [60, 670, 3, ''], [310, 670, 3, 'open'], [560, 670, 1, '']];
const Plan = () => (
  <svg viewBox="0 0 700 840" preserveAspectRatio="xMidYMid slice" aria-hidden="true">{PLAN.map(([x, y, n, state]) => {
    const w = 56 + n * 50;
    const open = state === 'open';
    return <g key={`${x}-${y}`} fill={open ? '#f6a81a' : '#1e4d3c'}><rect x={x} y={y} width={w} height="104" rx="16" />{Array.from({ length: n }, (_, i) => { const cx = x + (w / n) * (i + 0.5) - 14; return <g key={i} fill={open ? '#c98308' : '#2f6550'}><rect x={cx} y={y - 20} width="28" height="12" rx="6" /><rect x={cx} y={y + 112} width="28" height="12" rx="6" /></g>; })}</g>;
  })}</svg>
);

/** Shown on a live site to anyone whose password is too short. Nothing else opens until it is changed. */
export function NewPassword({ onDone, onSignOut }) {
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const submit = async (e) => {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    if (f.get('next') !== f.get('again')) return setError('The two new passwords are different');
    setBusy(true);
    setError('');
    try {
      await post('/me/password', { current: f.get('current'), next: f.get('next') });
      return onDone();
    } catch (err) {
      setError(err.message);
      return setBusy(false);
    }
  };
  return (
    <div className="login">
      <aside><Plan /></aside>
      <main>
        <div className="mark"><img src="/icon.svg" alt="" />Tablekart</div>
        <h1>Choose a longer password</h1>
        <p>Your password is too easy to guess for a live restaurant.</p>
        <form className="form" onSubmit={submit}>
          <label className="field"><span>Current password</span><input name="current" type="password" required autoFocus autoComplete="current-password" /></label>
          <label className="field"><span>New password</span><input name="next" type="password" required minLength={10} autoComplete="new-password" /><small>At least 10 characters</small></label>
          <label className="field"><span>New password again</span><input name="again" type="password" required minLength={10} autoComplete="new-password" /></label>
          {error && <p className="notice" role="alert"><CircleAlert aria-hidden="true" />{error}</p>}
          <button className="primary" disabled={busy}>{busy && <LoaderCircle className="spin" aria-hidden="true" />}Save and continue</button>
          <button type="button" className="ghost" onClick={onSignOut}>Sign out</button>
        </form>
      </main>
    </div>
  );
}

export default function Login({ onDone }) {
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [shown, setShown] = useState(false);
  const { data: people, error: noList } = useData('/public/logins');
  const submit = async (e) => {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    setBusy(true);
    setError('');
    try {
      onDone(await post('/login', { loginId: f.get('loginId'), password: f.get('password') }));
    } catch (err) {
      setError(err.message);
      setBusy(false);
    }
  };
  return (
    <div className="login">
      <aside><Plan /></aside>
      <main>
        <div className="mark"><img src="/icon.svg" alt="" />Tablekart</div>
        <h1>Sign in to your restaurant</h1>
        <form className="form" onSubmit={submit}>
          {people?.length
            ? <label className="field"><span>User</span><select name="loginId" required autoFocus defaultValue="" autoComplete="username"><option value="" disabled>Choose a user</option>{people.map((p) => <option key={p.loginId} value={p.loginId}>{p.name} ({p.role})</option>)}</select></label>
            : <label className="field" key={people || noList ? 'ready' : 'waiting'}><span>Login ID</span><input name="loginId" required autoFocus disabled={!people && !noList} autoComplete="username" autoCapitalize="none" spellCheck={false} /></label>}
          <div className="field"><label htmlFor="password"><strong>Password</strong></label><span className="reveal"><input id="password" name="password" type={shown ? 'text' : 'password'} required autoComplete="current-password" /><button type="button" className="ghost icon" aria-label={shown ? 'Hide password' : 'Show password'} onClick={() => setShown(!shown)}>{shown ? <EyeOff aria-hidden="true" /> : <Eye aria-hidden="true" />}</button></span></div>
          {error && <p className="notice" role="alert"><CircleAlert aria-hidden="true" />{error}</p>}
          <button className="primary" disabled={busy}>{busy && <LoaderCircle className="spin" aria-hidden="true" />}Sign in</button>
          <p className="mute">Forgot your password? Ask your manager to set a new one.</p>
        </form>
      </main>
    </div>
  );
}
