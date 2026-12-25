import { useEffect, useState } from 'react';
import { useParams } from 'react-router-dom';
import { patch, post, useData } from '../api.js';
import { qrImage } from '../print.jsx';
import { Form, Loading, Page, useAct, useApp } from '../ui.jsx';

export const nav = { path: '/guest-pages', label: 'Guest pages', roles: ['manager'] };
export const guest = { path: '/screen/:token', Page: Screen };

/** Full-screen page for a TV. It only ever receives order numbers. */
function Screen() {
  const { token } = useParams();
  const { data, error, reload } = useData(`/public/screen/${token}`);
  useEffect(() => { const timer = setInterval(reload, 5000); return () => clearInterval(timer); }, [reload]);
  if (!data) return <div className="kitchen"><p className="empty" role="status">{error ? error.message : 'Loading…'}</p></div>;
  const column = (title, list, tag) => (
    <section style={{ display: 'grid', gap: '2vh', alignContent: 'start' }}>
      <h2 style={{ fontSize: 'clamp(1.4rem, 3.5vw, 3.5rem)' }}>{title}</h2>
      {list.length ? <ul style={{ listStyle: 'none', margin: 0, padding: 0, display: 'flex', flexWrap: 'wrap', gap: '1.2vw' }}>{list.map((n, i) => <li key={`${n}-${i}`} className={tag} style={{ fontSize: 'clamp(2rem, 6vw, 6.5rem)', fontWeight: 700, lineHeight: 1.1, color: 'var(--ink)', padding: '.1em .35em', borderRadius: '.15em', fontVariantNumeric: 'tabular-nums' }}>{n}</li>)}</ul> : <p>No orders right now</p>}
    </section>
  );
  return (
    <main className="kitchen" style={{ padding: '3vh 3vw' }}>
      <div className="page-head"><h1 style={{ fontSize: 'clamp(1.2rem, 2.4vw, 2.4rem)' }}>{data.outlet}</h1>{error ? <span className="tag bad" role="status">Not updating. Check the connection.</span> : document.fullscreenEnabled && <button type="button" className="ghost" onClick={() => (document.fullscreenElement ? document.exitFullscreen() : document.documentElement.requestFullscreen()).catch(() => {})}>Full screen</button>}</div>
      <div className="two" aria-live="polite" style={{ gap: '4vw' }}>{column('Being prepared', data.preparing, 'tag')}{column('Ready to collect', data.ready, 'tag gold')}</div>
    </main>
  );
}

function PageLink({ title, text, path, children }) {
  const url = `${window.location.origin}${path}`;
  const [qr, setQr] = useState(null);
  const [act] = useAct();
  useEffect(() => {
    let live = true;
    qrImage(url).then((x) => live && setQr(x), () => live && setQr(null));
    return () => { live = false; };
  }, [url]);
  return <section className="card"><h2>{title}</h2><p>{text}</p>{qr && <img className="pay-qr" src={qr} alt={`QR code for: ${title}`} />}<label className="field"><span>Link</span><input readOnly value={url} onFocus={(e) => e.target.select()} /></label><div className="row"><a className="button" href={path} target="_blank" rel="noreferrer">Open</a><button type="button" onClick={() => act(() => navigator.clipboard.writeText(url), 'Link copied')}>Copy link</button>{children}</div></section>;
}
export default function GuestPages() {
  const { outlet } = useApp();
  const state = useData('/guests/settings');
  const [act, busy] = useAct();
  const run = (fn, done) => act(async () => { await fn(); await state.reload(); }, done);
  return (
    <Page title="Guest pages"><Loading state={state}>{(s) => <div className="two">
      <PageLink title="Online ordering" text={outlet.webOrdering ? 'Share this link so guests can order pickup or delivery from their phone.' : 'Online ordering is turned off for this outlet. Turn it on in Settings.'} path={`/store/${s.slug}`} />
      <PageLink title="Order screen" text="Open this link on a TV near the counter. It shows pickup order numbers, never names or phone numbers." path={`/screen/${s.screenToken}`}>
        <button type="button" className="danger" disabled={busy} onClick={() => window.confirm('Replace the link? Screens using the old link will stop working.') && run(() => post('/guests/screen-token'), 'Link replaced')}>Replace link</button>
      </PageLink>
      <PageLink title="Waitlist" text={s.waitlistOpen ? 'Guests can join the waitlist now. They appear under Guests.' : 'The waitlist is closed. Guests who open the page are asked to speak to staff.'} path={`/guest/waitlist/${s.slug}`}>
        <button type="button" className={s.waitlistOpen ? '' : 'primary'} disabled={busy} onClick={() => run(() => patch('/guests/settings', { waitlistOpen: !s.waitlistOpen }), s.waitlistOpen ? 'Waitlist closed' : 'Waitlist open')}>{s.waitlistOpen ? 'Close waitlist' : 'Open waitlist'}</button>
      </PageLink>
      <section className="card"><h2>Loyalty tiers</h2><p>A customer’s tier comes from what they spent here in the last 12 months, less refunds.</p>
        <Form value={s} submit="Save tiers" fields={[{ name: 'tiers', label: 'Tiers', type: 'rows', add: 'Add tier', fields: [{ name: 'name', label: 'Name', required: true }, { name: 'minSpend', label: 'Spend from ₹', type: 'money', required: true }] }]} onSubmit={(v) => run(() => patch('/guests/settings', v), 'Tiers saved')} />
      </section>
    </div>}</Loading></Page>
  );
}
