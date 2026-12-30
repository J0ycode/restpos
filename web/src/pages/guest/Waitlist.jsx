import { useEffect, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { post, useData } from '../../api.js';
import { EmptyPlate, GuestHead, PlatePage } from './look.jsx';
import { GuestLoading, useText } from './text.jsx';

export function useRefresh(reload, ms) {
  useEffect(() => { const timer = setInterval(reload, ms); return () => clearInterval(timer); }, [reload, ms]);
}

export function JoinWaitlist() {
  const { slug } = useParams();
  const nav = useNavigate();
  const [t, picker] = useText();
  const state = useData(`/public/waitlist/${encodeURIComponent(slug)}`);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  useRefresh(state.reload, 20000);
  const join = async (e) => {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    setBusy(true);
    setError('');
    try {
      const { place } = await post(`/public/waitlist/${encodeURIComponent(slug)}/join`, { name: f.get('name'), phone: f.get('phone'), covers: Number(f.get('covers')), marketing: f.has('marketing') });
      nav(`/guest/place/${place}`, { replace: true });
    } catch (x) {
      setError(x.message);
      setBusy(false);
    }
  };
  return <main className="guest"><GuestLoading state={state} t={t}>{(d) => <>
    <GuestHead title={d.outlet} sub={t.joinTitle}>{picker}</GuestHead>
    {!d.open ? <EmptyPlate title={t.joinClosed}><p className="about">{d.phone}</p></EmptyPlate> : <PlatePage>
      <h2 className="title">{t.groups}: <strong>{d.waiting}</strong></h2>
      <form className="form" onSubmit={join}>
        <label className="field"><span>{t.name}</span><input name="name" required maxLength={120} autoComplete="name" /></label>
        <label className="field"><span>{t.phone}</span><input name="phone" type="tel" required autoComplete="tel" /></label>
        <label className="field"><span>{t.guests}</span><input name="covers" type="number" inputMode="numeric" min="1" max="50" step="1" defaultValue="2" required /></label>
        <label className="check"><input type="checkbox" name="marketing" />{t.offers}</label>
        {error && <p className="bad-text" role="alert">{error}</p>}
        <button className="primary" disabled={busy}>{t.join}</button>
      </form>
    </PlatePage>}
  </>}</GuestLoading></main>;
}

export function WaitPlace() {
  const { token } = useParams();
  const [t, picker] = useText();
  const state = useData(`/public/place/${token}`);
  const [error, setError] = useState('');
  useRefresh(state.reload, 10000);
  const leave = async () => {
    if (!window.confirm(t.leaveSure)) return;
    try {
      await post(`/public/place/${token}/leave`);
      setError('');
    } catch (x) {
      setError(x.message);
    }
    state.reload();
  };
  return <main className="guest"><GuestLoading state={state} t={t}>{(d) => <>
    <GuestHead title={d.outlet} sub={d.phone}>{picker}</GuestHead>
    <PlatePage on={d.status === 'waiting' && <b className="on-plate" role="status"><span className="hear">{t.yourPlace}: </span>{d.position}</b>}>
      <div className="lines-in" role="status">
        <h2 className="title">{d.status === 'waiting' ? t.yourPlace : d.status === 'seated' ? t.seated : t.placeClosed}</h2>
        {d.status === 'waiting' && <p className="about">{t.placeNote}</p>}
      </div>
      {d.status === 'closed' && <Link className="button primary" to={`/guest/waitlist/${d.slug}`}>{t.joinAgain}</Link>}
      {error && <p className="bad-text" role="alert">{error}</p>}
      {d.status === 'waiting' && <button type="button" className="danger" onClick={leave}>{t.leave}</button>}
    </PlatePage>
  </>}</GuestLoading></main>;
}
