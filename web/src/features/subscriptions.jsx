import { useEffect, useState } from 'react';
import { Copy, ExternalLink, LoaderCircle, Plus, QrCode, Share2, Trash2, TriangleAlert } from 'lucide-react';
import { Link } from 'react-router-dom';
import { computeTotals, TAX_RATES } from '../../../shared/billing.js';
import { dropPlanSale, isOffline, keepPlanSale, keptPlanSale, patch, post, put, useData } from '../api.js';
import { qrImage } from '../print.jsx';
import { day, Dialog, Empty, Loading, Page, rupees, SearchBox, Table, Tabs, today, toPaise, useAct, useApp } from '../ui.jsx';

export const nav = { path: '/subscriptions', label: 'Subscriptions', roles: ['manager', 'cashier'] };

const MEALS = { lunch: 'Lunch', dinner: 'Dinner' };
const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const WEEK = [1, 2, 3, 4, 5, 6, 0];
const PERIODS = { weekly: 'Weekly', monthly: 'Monthly' };
const GETS = { pickup: 'Pickup', delivery: 'Delivery' };
const MODES = { cash: 'Cash', upi: 'UPI', card: 'Card' };
const STATUS = { requested: ['Waiting', 'tag gold'], active: ['Active', 'tag ok'], finished: ['Finished', 'tag'], ended: ['Ended early', 'tag'], rejected: ['Rejected', 'tag'] };
const EXTRA = { requested: 'Waiting', accepted: 'Accepted', rejected: 'Rejected', cancelled: 'Cancelled', expired: 'Not cooked, time ran out' };

const addDays = (date, n) => new Date(Date.parse(date) + n * 86400000).toISOString().slice(0, 10);
const weekdayOf = (date) => new Date(date).getUTCDay();
const longDay = (date) => `${WEEKDAYS[weekdayOf(date)]}, ${day(date)}`;
const count = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const sized = (d) => (d.variant ? `${d.name} (${d.variant})` : d.name);
const mealNames = (meals) => Object.keys(MEALS).filter((m) => meals.includes(m)).map((m) => MEALS[m]).join(' and ');
const dayNames = (days) => (days.length === 7 ? 'Every day' : WEEK.filter((d) => days.includes(d)).map((d) => WEEKDAYS[d].slice(0, 3)).join(', '));
const startPath = (now) => `/subscriptions/day?date=${addDays(now, 1)}`;

/** Runs an action and keeps the reason it was refused, so it can stay on the form. */
function useSave() {
  const { toast } = useApp();
  const [act, busy] = useAct();
  const [error, setError] = useState(null);
  const save = (fn, done) => act(async () => {
    setError(null);
    try {
      await fn();
      if (done) toast(done);
    } catch (e) {
      setError(e);
    }
  });
  return { save, busy, error };
}
const Refused = ({ error }) => <div role="alert" style={{ gridColumn: '1 / -1' }}>{error && <p className="notice">{error.message}</p>}</div>;
/** The list on screen stays when a refresh fails, so staff must be told that it is old. */
const Stale = ({ state }) => state.data && state.error && <p className="notice" role="alert">This list could not be refreshed and may be old. {state.error.message}</p>;
const Call = ({ phone }) => <a className="button" href={`tel:${phone}`}>Call {phone}</a>;
const Send = ({ busy, disabled, children, className = 'primary' }) => <button className={className} disabled={busy || disabled} aria-busy={busy}>{busy && <LoaderCircle className="spin" aria-hidden="true" />}{children}</button>;

export default function Subscriptions() {
  const { may } = useApp();
  const manager = may('manager');
  const [tab, setTab] = useState('tomorrow');
  const [now, setNow] = useState(today);
  const [planId, setPlanId] = useState('');
  const [sharing, setSharing] = useState(false);
  const subs = useData('/subscriptions');
  const plans = useData('/subscriptions/plans');
  // The page can stay open past midnight.
  useEffect(() => {
    const timer = setInterval(() => setNow(today()), 30000);
    return () => clearInterval(timer);
  }, []);
  // The list starts with the newest, and whoever asked first is answered first.
  const waiting = (subs.data || []).filter((s) => s.status === 'requested').reverse();
  const openMenu = (id) => {
    setPlanId(id);
    setTab('menu');
  };
  const tabs = [['tomorrow', waiting.length ? `Tomorrow (${waiting.length} new)` : 'Tomorrow'], ['subscribers', 'Subscribers'], ...(manager ? [['plans', 'Plans'], ['menu', 'Menu'], ['settings', 'Settings']] : [])];
  return (
    <Page title="Subscriptions" actions={<button type="button" onClick={() => setSharing(true)}><Share2 aria-hidden="true" />Share plans page</button>}>
      <Tabs tabs={tabs} value={tab} onChange={setTab} />
      {tab === 'tomorrow' && <DayTab {...{ now, manager, subs, waiting, openMenu }} />}
      {tab === 'subscribers' && <Subscribers {...{ now, manager, subs, plans }} />}
      {tab === 'plans' && <PlansTab plans={plans} />}
      {tab === 'menu' && <MenuTab {...{ now, plans, planId, setPlanId }} />}
      {tab === 'settings' && <SettingsTab />}
      {sharing && <SharePlans onClose={() => setSharing(false)} />}
    </Page>
  );
}

/* ---- links ---- */
function LinkBox({ url, label }) {
  const [qr, setQr] = useState(null);
  const [act] = useAct();
  useEffect(() => {
    let live = true;
    setQr(null);
    qrImage(url).then((x) => live && setQr(x), () => {});
    return () => { live = false; };
  }, [url]);
  return <>
    {qr && <img className="pay-qr" src={qr} alt={`QR code: ${label}`} />}
    <label className="field"><span>{label}</span><input readOnly value={url} onFocus={(e) => e.target.select()} /></label>
    <div className="row"><button type="button" className="primary" onClick={() => act(() => navigator.clipboard.writeText(url), 'Link copied')}><Copy aria-hidden="true" />Copy link</button><a className="button" href={url} target="_blank" rel="noreferrer"><ExternalLink aria-hidden="true" />Open</a></div>
  </>;
}
function SharePlans({ onClose }) {
  const { outlet } = useApp();
  return <Dialog title="Share plans page" onClose={onClose}>
    <p>Anyone can open this page to see the plans on sale and ask for one. Requests appear under Tomorrow.</p>
    {!outlet.webOrdering && <p className="notice">Online ordering is off for this outlet, so customers cannot open this page. A manager can turn it on in Settings.</p>}
    <LinkBox url={`${window.location.origin}/plans/${outlet.slug}`} label="Plans page" />
  </Dialog>;
}
function PlanLink({ sub, manager, onClose }) {
  const state = useData(`/subscriptions/${sub._id}/link`);
  const { save, busy, error } = useSave();
  // The link this page made. The one loaded before it is dead.
  const [made, setMade] = useState(null);
  const make = () => save(async () => {
    try {
      setMade(await post(`/subscriptions/${sub._id}/link`));
    } catch (e) {
      if (isOffline(e)) setMade({ unknown: true });
      throw e;
    }
  }, 'New link ready. Send it to the customer.');
  return <Dialog title={`Private page of ${sub.name}`} onClose={onClose}>
    {made?.unknown ? <><Refused error={error} /><p>The old link may have stopped working. Close this and open it again to see the current one.</p></> : <Loading state={state}>{(loaded) => { const { path } = made ?? loaded; return <>
      {path
        ? <><p>Let {sub.name} scan this, or send them the link. Anyone who has it can cancel meals on this plan, so share it with nobody else.</p><LinkBox url={window.location.origin + path} label="Private page" /></>
        : <p>This plan has no link{manager ? '. Make one and send it to the customer.' : '. Ask a manager to make one.'}</p>}
      {manager && <div className="row">{path
        ? <button type="button" className="danger" disabled={busy} onClick={() => window.confirm(`Replace the link of ${sub.name}? The old link stops working. ${sub.name} must open the new one and turn on phone notifications again.`) && make()}>Replace link</button>
        : <button type="button" className="primary" disabled={busy} onClick={make}>Make a link</button>}</div>}
      <Refused error={error} />
    </>; }}</Loading>}
  </Dialog>;
}

/* ---- the day ---- */
/** What each warning means and what to do about it. */
function warningText({ kind, planName, meal, detail }, manager) {
  const what = `${meal}, ${planName}`;
  if (kind === 'noMenu') return [`No food set: ${what}`, `Nothing is cooked for this meal until food is set. ${manager ? 'Set it now.' : 'Ask a manager to set it.'}`, true];
  if (kind === 'badDish') return [`Problem with a dish: ${what}`, `${detail}. This meal cannot be cooked. ${manager ? 'Choose the dish again, or another one.' : 'Ask a manager to change the dish.'}`, true];
  if (kind === 'soldOut') return [`${detail} is sold out: ${what}`, `The meal is paid for, so it still goes to the kitchen. Get the dish in time, or ${manager ? 'choose another one.' : 'ask a manager to choose another one.'}`, true];
  if (kind === 'refunded') return [`Bill refunded in full, but the plan goes on: ${detail}`, `${planName} is still cooked for ${detail}. ${manager ? 'End the plan under Subscribers' : 'Ask a manager to end the plan'}, or do nothing if you agreed to carry on.`, false];
  const at = detail.lastIndexOf(', ');
  return [`Missed meal: ${detail.slice(0, at)}, ${meal} on ${day(detail.slice(at + 2))}`, `This meal of ${planName} was never sent to the kitchen. It is not used up. Call the customer.`, false];
}
const askCancel = (m, extras) => window.confirm(`Cancel ${m.meal} for ${m.name}? The kitchen is told to stop, and the meal goes back to the plan.${extras.some((e) => e.subscriptionId === m.subscriptionId && e.meal === m.meal && e.orderId) ? ' Their extra food is a separate order. Cancel it under Orders.' : ''}`);
const byWhom = (by) => (by === 'customer' ? 'the customer' : by);

function DayTab({ now, manager, subs, waiting, openMenu }) {
  const { outlet } = useApp();
  const [pick, setPick] = useState('tomorrow');
  const [accepting, setAccepting] = useState(null);
  const [act, busy] = useAct();
  const date = { today: now, tomorrow: addDays(now, 1) }[pick] || pick;
  const state = useData(`/subscriptions/day?date=${date}`);
  const { reload } = state;
  // Meals are also missed or made because time passes, not only because someone changed something.
  useEffect(() => {
    const timer = setInterval(reload, 60000);
    return () => clearInterval(timer);
  }, [reload]);
  const send = (path, done, body) => act(async () => { await post(path, body); reload(); subs.reload(); }, done);
  return <>
    <div className="row bar">
      <div className="seg">{[['today', 'Today', now], ['tomorrow', 'Tomorrow', addDays(now, 1)]].map(([k, l, d]) => <button type="button" key={k} style={{ paddingInline: 16 }} aria-pressed={date === d} onClick={() => setPick(k)}>{l}</button>)}</div>
      <input type="date" aria-label="Date" value={date} onChange={(e) => setPick(e.target.value || 'tomorrow')} />
      <strong>{longDay(date)}</strong>
    </div>
    {!subs.data && subs.error && <p className="notice" role="alert">New requests could not be loaded. {subs.error.message} <button type="button" onClick={subs.reload}>Try again</button></p>}
    {!state.error && <Stale state={subs} />}
    {waiting.length > 0 && <section aria-labelledby="new-requests" className="form"><h2 id="new-requests">New requests</h2><div className="cards">{waiting.map((s) => (
      <article className="card" key={s._id}>
        <h3>{s.name}</h3>
        <p>{s.planName}, {count(s.portions, 'portion')}<br />{GETS[s.type]}{s.address && s.type === 'delivery' && `: ${s.address}`}<br />Wants to start {longDay(s.startDate)}</p>
        <p><strong>{rupees(totalOf(outlet, s).total)}</strong> to pay, with tax</p>
        <div className="row"><button type="button" className="primary" disabled={busy} onClick={() => setAccepting(s)}>Accept</button><button type="button" className="danger" disabled={busy} onClick={() => window.confirm(`Reject the request from ${s.name}? This cannot be undone.`) && send(`/subscriptions/${s._id}/reject`, 'Request rejected')}>Reject</button><Call phone={s.phone} /></div>
      </article>
    ))}</div></section>}
    <Stale state={state} />
    <Loading state={state}>{(d) => <DayView {...{ d, date, now, manager, outlet, busy, send, openMenu }} />}</Loading>
    {accepting && <Accept sub={accepting} now={now} onClose={() => setAccepting(null)} onDone={() => { reload(); subs.reload(); }} />}
  </>;
}

function DayView({ d, date, now, manager, outlet, busy, send, openMenu }) {
  const extraText = (e) => `${e.qty} × ${sized(e)}, ${e.meal}`;
  const asked = d.extras.filter((e) => e.status === 'requested');
  const answered = d.extras.filter((e) => e.status !== 'requested');
  return <>
    {asked.length > 0 && <section aria-labelledby="extras-asked" className="form"><h2 id="extras-asked">Extra food to answer</h2><div className="cards">{asked.map((e) => (
      <article className="card" key={e._id}>
        <div><h3>{e.subscriberName}</h3><p>{extraText(e)}</p></div>
        <p><strong>{rupees(e.unitPrice * e.qty)}</strong> {outlet.taxInclusive ? 'with tax' : 'plus tax'}, on a separate unpaid order</p>
        <div className="row"><button type="button" className="primary" disabled={busy} onClick={() => send(`/subscriptions/extras/${e._id}/accept`, 'Extra food accepted')}>Accept</button><button type="button" className="danger" disabled={busy} onClick={() => window.confirm(`Reject ${extraText(e)} for ${e.subscriberName}?`) && send(`/subscriptions/extras/${e._id}/reject`, 'Extra food rejected')}>Reject</button></div>
      </article>
    ))}</div></section>}
    {d.warnings.length > 0 && <section aria-labelledby="problems" className="card hot"><h2 id="problems">Needs attention</h2>{d.warnings.map((w) => {
      const [title, todo, food] = warningText(w, manager);
      return <div className="spread" style={{ alignItems: 'center' }} key={`${w.kind} ${w.planId} ${w.meal} ${w.detail}`}><div><h3><TriangleAlert className="lucide bad-text" style={{ verticalAlign: '-3px', marginRight: 6 }} aria-hidden="true" />{title}</h3><p>{todo}</p></div>{food && manager && <button type="button" onClick={() => openMenu(w.planId)}>Set food</button>}</div>;
    })}</section>}
    <div className="two">
      <section className="form" aria-labelledby="to-cook"><h2 id="to-cook">Food to cook</h2>
        <Table rows={d.dishes} empty="No plan meals to cook on this day." cols={[{ label: 'Dish', get: sized }, { label: 'Quantity', num: true, get: (x) => <strong>{x.qty}</strong> }]} />
      </section>
      <section className="form" aria-labelledby="changes"><h2 id="changes">Subscribers on this day</h2>
        {d.made.length > 0 && <div className="card"><h3>Sent to the kitchen ({d.made.length})</h3>{d.made.map((m) => <div className="spread" key={m._id}><span>{m.name}<small className="mute" style={{ display: 'block' }}>{MEALS[m.meal]}, {m.planName}</small></span>{date === now && manager && <button type="button" className="danger" disabled={busy} onClick={() => askCancel(m, d.extras) && send(`/subscriptions/slots/${m._id}/cancel`, 'Meal cancelled and given back')}>Cancel meal</button>}</div>)}{date === now && !manager && <p className="mute">A manager can cancel a meal that was sent.</p>}</div>}
        {d.skipped.length > 0 && <div className="card"><h3>Skipped or cancelled ({d.skipped.length})</h3>{d.skipped.map((s) => <div className="spread" key={s._id}><span>{s.name}<small className="mute" style={{ display: 'block' }}>{MEALS[s.meal]}, {s.planName}. {s.orderId ? 'Stopped in the kitchen' : 'Skipped'} by {byWhom(s.by)}</small></span></div>)}</div>}
        {answered.length > 0 && <div className="card"><h3>Extra food</h3>{answered.map((e) => <div className="spread" key={e._id}><span>{e.subscriberName}<small className="mute" style={{ display: 'block' }}>{extraText(e)}</small></span>{e.orderId ? <Link to={`/sell?order=${e.orderId}`}>Open order</Link> : <span className={e.status === 'accepted' ? 'tag ok' : 'tag'}>{EXTRA[e.status]}</span>}</div>)}</div>}
        {!d.made.length && !d.skipped.length && !answered.length && <p className="mute">Nothing sent to the kitchen, skipped or added yet.</p>}
      </section>
    </div>
    {d.ending.length + d.withoutPush.length > 0 && <div className="two">
      {d.ending.length > 0 && <section className="card"><h2>Plans ending soon</h2><p>Ask if they want to buy again.</p>{d.ending.map((s) => <div className="spread" key={s._id}><span>{s.name}<small className="mute" style={{ display: 'block' }}>{s.planName}</small></span><span className="tag gold">{count(s.mealsLeft, 'meal')} left</span></div>)}</section>}
      {d.withoutPush.length > 0 && <section className="card"><h2>Phone notifications off</h2><p>These subscribers see tomorrow’s food only when they open their private page: {d.withoutPush.join(', ')}.</p></section>}
    </div>}
  </>;
}

/* ---- taking payment ---- */
/** The same sum the server puts on the plan's bill. */
const totalOf = (outlet, { price, portions, taxRate }) => computeTotals({
  lines: [{ unitPrice: price, qty: portions, taxRate, taxType: 'GST' }], type: 'pickup', taxInclusive: outlet.taxInclusive, defaultTaxRate: outlet.defaultTaxRate,
});
function Sum({ price, portions, taxRate }) {
  const { outlet } = useApp();
  const t = totalOf(outlet, { price, portions, taxRate });
  return <div className="sums" style={{ gridColumn: '1 / -1', paddingInline: 0 }}>
    <div className="spread"><span>{count(portions, 'portion')} × {rupees(price)}</span><span>{rupees(t.subtotal)}</span></div>
    <div className="spread"><span>Tax {taxRate}%{outlet.taxInclusive && ', already in the price'}</span><span>{rupees(t.tax)}</span></div>
    {t.roundOff !== 0 && <div className="spread"><span>Round off</span><span>{rupees(t.roundOff)}</span></div>}
    <div className="spread total"><span>Total</span><span>{rupees(t.total)}</span></div>
  </div>;
}
function PayFields({ v, set, now, focus }) {
  return <>
    <label className="field"><span>First day</span><input type="date" required autoFocus={focus} min={addDays(now, 1)} max={addDays(now, 60)} value={v.startDate} onChange={set('startDate')} /></label>
    <label className="field"><span>Paid by</span><select required value={v.mode} onChange={set('mode')}><option value="" disabled>Choose</option>{Object.entries(MODES).map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select></label>
    {v.mode && v.mode !== 'cash' && <label className="field"><span>Payment reference (optional)</span><input maxLength={60} value={v.ref} onChange={set('ref')} /></label>}
  </>;
}
const payBody = ({ mode, ref, startDate }) => ({ mode, startDate, ...(mode !== 'cash' && ref && { ref }) });

function Accept({ sub, now, onClose, onDone }) {
  const { outlet } = useApp();
  const first = useData(startPath(now));
  const [v, setV] = useState({ startDate: '', mode: '', ref: '' });
  const [sold, setSold] = useState(null);
  const { save, busy, error } = useSave();
  const set = (k) => (e) => setV((x) => ({ ...x, [k]: e.target.value }));
  if (sold) return <Sold sub={sold} onClose={onClose} />;
  return <Dialog title={`Accept ${sub.name}`} onClose={() => busy || onClose()}><Loading state={first}>{({ startFrom }) => {
    const late = sub.startDate < startFrom;
    const chosen = { ...v, startDate: v.startDate || (late ? startFrom : sub.startDate) };
    return <form className="form" onSubmit={(e) => { e.preventDefault(); save(async () => { const s = await post(`/subscriptions/${sub._id}/accept`, { ...payBody(chosen), total: totalOf(outlet, sub).total }); onDone(); setSold(s); }); }}>
      <p>{sub.planName}, {count(sub.portions, 'portion')}, {GETS[sub.type].toLowerCase()}. Take the payment before you accept.</p>
      {late && <p className="notice info">{sub.name} asked to start on {day(sub.startDate)}. It is too late for that day, so check the new first day with them.</p>}
      <PayFields v={chosen} set={set} now={now} focus />
      <Sum {...sub} />
      <Refused error={error} />
      <div className="row end"><Send busy={busy}>Accept, {rupees(totalOf(outlet, sub).total)} paid</Send></div>
    </form>;
  }}</Loading></Dialog>;
}

/** Shown once a plan is paid for. The private link is only fetched when staff ask for it. */
function Sold({ sub, onClose }) {
  const { may } = useApp();
  const [link, setLink] = useState(false);
  if (link) return <PlanLink sub={sub} manager={may('manager')} onClose={onClose} />;
  return <Dialog title="Plan is active" onClose={onClose}>
    <p>{sub.name} has {count(sub.mealsLeft, 'meal')} from {longDay(sub.startDate)}. Show them the QR code of their private page, where they can cancel a meal or ask for more.</p>
    <div className="row"><button type="button" className="primary" onClick={() => setLink(true)}><QrCode aria-hidden="true" />Show QR code</button><Link className="button" to={`/sell?order=${sub.orderId}`}>Open bill</Link></div>
  </Dialog>;
}

const newSale = () => ({ key: crypto.randomUUID(), lost: false, v: { planId: '', name: '', phone: '', address: '', portions: 1, type: 'pickup', startDate: '', mode: '', ref: '' } });
function AddSubscriber({ plans, now, onClose, onDone }) {
  const { outlet, user } = useApp();
  const first = useData(startPath(now));
  // One key for this form, however often it is sent. A sale whose reply never came is still kept, with its key.
  const [sale, setSale] = useState(() => { const kept = keptPlanSale(); return kept ? { ...kept, lost: true } : newSale(); });
  const [sold, setSold] = useState(null);
  const { save, busy, error } = useSave();
  const { v } = sale;
  const change = (k, x) => setSale((s) => ({ ...s, v: { ...s.v, [k]: x } }));
  const set = (k) => (e) => change(k, e.target.value);
  const plan = plans.find((p) => p._id === v.planId);
  const portions = Math.max(1, Number(v.portions) || 1);
  // A form that may have been saved is sent again with the total it had.
  const total = sale.lost ? sale.total : plan && totalOf(outlet, { ...plan, portions }).total;
  if (sold) return <Sold sub={sold} onClose={onClose} />;
  const send = (startFrom) => save(async () => {
    const { planId, name, phone, type, address } = v;
    const pay = payBody({ ...v, startDate: v.startDate || startFrom });
    // Saved first: this page may be closed before the reply comes.
    keepPlanSale({ key: sale.key, v: { ...v, startDate: pay.startDate }, total, userId: user._id });
    try {
      const s = await post('/subscriptions', { key: sale.key, planId, name, phone, type, portions, ...(type === 'delivery' && { address }), ...pay, total });
      dropPlanSale();
      onDone();
      setSold(s);
    } catch (e) {
      // Only these say that nothing was sold. After a fault on the server or on the way, nobody knows.
      const refused = [400, 404, 409].includes(e.status) || (!sale.lost && e.status > 0 && e.status < 500);
      if (refused) dropPlanSale();
      setSale((s) => ({ ...s, total, lost: !refused, v: { ...s.v, startDate: refused ? s.v.startDate : pay.startDate } }));
      throw e;
    }
  });
  const again = () => { dropPlanSale(); setSale(newSale()); };
  return <Dialog wide title="Add subscriber" onClose={() => busy || onClose()}><Loading state={first}>{({ startFrom }) => (
    <form className="form" onSubmit={(e) => { e.preventDefault(); send(startFrom); }}>
      {sale.lost && <div className="notice info" style={{ gridColumn: '1 / -1' }}><span>The server did not answer, so this plan may already be sold. Send it again: it is never charged twice.</span><button type="button" disabled={busy} onClick={() => window.confirm('Start an empty form? First check the list, because this plan may already be sold.') && again()}>Start again</button></div>}
      {/* The server would answer a changed form with the first sale, so a form that may have been saved is locked. */}
      <fieldset disabled={sale.lost} style={{ display: 'contents' }}>
      <label className="field"><span>Plan</span><select required autoFocus value={v.planId} onChange={set('planId')}><option value="" disabled>Choose</option>{plans.map((p) => <option key={p._id} value={p._id}>{p.name}, {rupees(p.price)}</option>)}</select>{plan && <small>{count(plan.mealCount, 'meal')}: {mealNames(plan.meals)}, {dayNames(plan.weekdays)}</small>}</label>
      <label className="field"><span>Portions of each meal</span><input type="number" required min="1" max="20" step="1" value={v.portions} onChange={set('portions')} /></label>
      <label className="field"><span>Name</span><input required maxLength={120} autoComplete="off" value={v.name} onChange={set('name')} /></label>
      <label className="field"><span>Phone</span><input type="tel" required autoComplete="off" value={v.phone} onChange={set('phone')} /></label>
      <label className="field"><span>Pickup or delivery</span><select value={v.type} onChange={set('type')}>{Object.entries(GETS).map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select></label>
      {v.type === 'delivery' && <label className="field"><span>Delivery address</span><textarea rows="2" required maxLength={300} value={v.address} onChange={set('address')} /></label>}
      <PayFields v={{ ...v, startDate: v.startDate || startFrom }} set={set} now={now} />
      </fieldset>
      {sale.lost ? <p style={{ gridColumn: '1 / -1' }}>The total of this sale is <strong>{rupees(total)}</strong>, with tax.</p> : plan ? <Sum price={plan.price} taxRate={plan.taxRate} portions={portions} /> : <p className="mute" style={{ gridColumn: '1 / -1' }}>Choose a plan to see the total.</p>}
      <Refused error={error} />
      <div className="row end"><Send busy={busy} disabled={!plan && !sale.lost}>{total === undefined ? 'Add' : `Add, ${rupees(total)} paid`}</Send></div>
    </form>
  )}</Loading></Dialog>;
}

/* ---- subscribers ---- */
const SHOW = { now: ['Active and waiting', ['active', 'requested']], over: ['Finished, ended or rejected', ['finished', 'ended', 'rejected']], all: ['Everyone', Object.keys(STATUS)] };
const Refunded = ({ manager }) => <small className="bad-text" style={{ display: 'block' }}>Bill refunded in full. {manager ? 'End the plan early' : 'Ask a manager to end the plan'}, or carry on if you agreed to.</small>;
function Subscribers({ now, manager, subs, plans }) {
  const [q, setQ] = useState('');
  const [show, setShow] = useState('now');
  const [open, setOpen] = useState(null);
  const [act, busy] = useAct();
  const onSale = (plans.data || []).filter((p) => p.active);
  const find = q.trim().toLowerCase();
  const rows = (subs.data || []).filter((s) => SHOW[show][1].includes(s.status) && (!find || `${s.name} ${s.phone} ${s.planName}`.toLowerCase().includes(find) || (/\d/.test(find) && s.phone.replace(/\s/g, '').includes(find.replace(/\s/g, '')))));
  // Read again from the list, so an open dialog follows changes made elsewhere.
  const sub = open?.id && subs.data?.find((s) => s._id === open.id);
  const actions = (s) => {
    const go = (kind) => () => setOpen({ kind, id: s._id });
    return <span className="row end">
      {s.status === 'requested' && <><button type="button" onClick={go('accept')}>Accept</button><button type="button" className="danger" disabled={busy} onClick={() => window.confirm(`Reject the request from ${s.name}? This cannot be undone.`) && act(async () => { await post(`/subscriptions/${s._id}/reject`); subs.reload(); }, 'Request rejected')}>Reject</button></>}
      {['requested', 'active'].includes(s.status) && <button type="button" onClick={go('edit')}>Edit details</button>}
      {['active', 'finished'].includes(s.status) && <button type="button" onClick={go('meals')}>Meals</button>}
      {s.status !== 'rejected' && <button type="button" onClick={go('link')}>QR and link</button>}
      {s.status === 'active' && manager && <button type="button" className="danger" onClick={go('end')}>End early</button>}
    </span>;
  };
  const close = () => setOpen(null);
  const none = q ? `Nobody matches “${q}”.` : 'Nobody to show here.';
  // On a phone the table's buttons would be off the screen.
  const cards = window.matchMedia('(max-width: 820px)').matches;
  return <>
    <div className="row bar"><SearchBox label="Search name, phone or plan" value={q} onChange={(e) => setQ(e.target.value)} />
      <select style={{ width: 'auto' }} aria-label="Show" value={show} onChange={(e) => setShow(e.target.value)}>{Object.entries(SHOW).map(([k, [l]]) => <option key={k} value={k}>{l}</option>)}</select>
      <button type="button" className="primary" disabled={!onSale.length && !keptPlanSale()} onClick={() => setOpen({ kind: 'add' })}><Plus aria-hidden="true" />Add subscriber</button></div>
    {plans.data && !onSale.length && <p className="mute">No plan is on sale, so nobody can be added yet. {manager ? 'Add one under Plans.' : 'Ask a manager to add one.'}</p>}
    {!plans.data && plans.error && <p className="notice" role="alert">Plans could not be loaded. {plans.error.message} <button type="button" onClick={plans.reload}>Try again</button></p>}
    <Stale state={subs} />
    <Loading state={subs}>{() => (cards ? <div className="cards">{rows.length ? rows.map((s) => (
      <article className="card" key={s._id}>
        <div className="spread"><h3>{s.name}</h3><span className={STATUS[s.status][1]}>{STATUS[s.status][0]}</span></div>
        <p>{s.planName}, {count(s.portions, 'portion')}, {GETS[s.type].toLowerCase()}<br /><strong>{s.mealsLeft} of {count(s.mealCount, 'meal')} left</strong>{s.endDate && `, the last on ${day(s.endDate)}`}{s.refunded && <Refunded manager={manager} />}</p>
        <div className="row"><Call phone={s.phone} />{actions(s)}</div>
      </article>
    )) : <Empty>{none}</Empty>}</div> : <Table rows={rows} empty={none} cols={[
      { label: 'Name', get: (s) => <>{s.name}<small className="mute" style={{ display: 'block' }}>{s.phone}</small></> },
      { label: 'Plan', get: (s) => <>{s.planName}<small className="mute" style={{ display: 'block' }}>{count(s.portions, 'portion')}, {GETS[s.type].toLowerCase()}</small></> },
      { label: 'Status', get: (s) => <><span className={STATUS[s.status][1]}>{STATUS[s.status][0]}</span>{s.refunded && <Refunded manager={manager} />}</> },
      { label: 'Meals left', num: true, get: (s) => `${s.mealsLeft} of ${s.mealCount}` },
      { label: 'Last meal', get: (s) => <span style={{ whiteSpace: 'nowrap' }}>{day(s.endDate)}</span> },
      { label: 'Actions', num: true, get: actions },
    ]} />)}</Loading>
    {open?.kind === 'add' && <AddSubscriber {...{ plans: onSale, now }} onClose={close} onDone={subs.reload} />}
    {sub && open.kind === 'accept' && <Accept sub={sub} now={now} onClose={close} onDone={subs.reload} />}
    {sub && open.kind === 'edit' && <EditDetails sub={sub} onClose={close} onDone={subs.reload} />}
    {sub && open.kind === 'meals' && <Meals {...{ sub, now, manager }} onClose={close} onDone={subs.reload} />}
    {sub && open.kind === 'link' && <PlanLink sub={sub} manager={manager} onClose={close} />}
    {sub && open.kind === 'end' && <EndEarly sub={sub} onClose={close} onDone={subs.reload} />}
  </>;
}

function EditDetails({ sub, onClose, onDone }) {
  const [v, setV] = useState({ name: sub.name, phone: sub.phone, type: sub.type, address: sub.address || '' });
  const { save, busy, error } = useSave();
  const set = (k) => (e) => setV((x) => ({ ...x, [k]: e.target.value }));
  const send = () => save(async () => {
    const { address, ...rest } = v;
    await patch(`/subscriptions/${sub._id}`, { ...rest, ...(v.type === 'delivery' && { address }) });
    onDone();
    onClose();
  }, 'Details saved');
  return <Dialog wide title={`Details of ${sub.name}`} onClose={() => busy || onClose()}>
    <form className="form" onSubmit={(e) => { e.preventDefault(); send(); }}>
      <p className="mute" style={{ gridColumn: '1 / -1' }}>For meals from now on. Meals already sent to the kitchen keep the old address, so tell the kitchen or the rider yourself. The bill and the customer list do not change.</p>
      <label className="field"><span>Name</span><input required maxLength={120} autoComplete="off" value={v.name} onChange={set('name')} /></label>
      <label className="field"><span>Phone</span><input type="tel" required autoComplete="off" value={v.phone} onChange={set('phone')} /></label>
      <label className="field"><span>Pickup or delivery</span><select value={v.type} onChange={set('type')}>{Object.entries(GETS).map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select></label>
      {v.type === 'delivery' && <label className="field"><span>Delivery address</span><textarea rows="2" required maxLength={300} value={v.address} onChange={set('address')} /></label>}
      <Refused error={error} />
      <div className="row end"><Send busy={busy}>Save</Send></div>
    </form>
  </Dialog>;
}

/** One subscriber's meals on one day: skip, bring back, or cancel one that was sent. */
function Meals({ sub, now, manager, onClose, onDone }) {
  const [date, setDate] = useState(addDays(now, 1) < sub.startDate ? sub.startDate : addDays(now, 1));
  const state = useData(`/subscriptions/day?date=${date}`);
  const { save, busy, error } = useSave();
  const active = sub.status === 'active';
  const run = (path, done, body) => save(async () => {
    try {
      await post(path, body);
    } finally {
      state.reload();
      onDone();
    }
  }, done);
  return <Dialog title={`Meals of ${sub.name}`} onClose={onClose}>
    <p>{sub.planName}: {mealNames(sub.meals)}, {dayNames(sub.weekdays)}. {count(sub.mealsLeft, 'meal')} left{sub.endDate && `, the last on ${day(sub.endDate)}`}.</p>
    <label className="field"><span>Day</span><input type="date" required min={now} max={addDays(now, 60)} value={date} onChange={(e) => e.target.value && setDate(e.target.value)} /></label>
    <Loading state={state}>{(d) => <div className="form"><h3>{longDay(date)}</h3>{Object.keys(MEALS).filter((m) => sub.meals.includes(m)).map((meal) => {
      const mine = (x) => x.subscriptionId === sub._id && x.meal === meal;
      const made = d.made.find(mine);
      const skipped = d.skipped.find(mine);
      const extras = d.extras.filter((e) => mine(e) && ['requested', 'accepted'].includes(e.status) && !e.orderId);
      const due = date >= sub.startDate && sub.weekdays.includes(weekdayOf(date));
      const body = { date, meal };
      let text = active ? 'No meal on this day' : 'The plan is finished';
      let button = null;
      if (made) {
        text = `Sent to the kitchen${date === now && !manager ? '. A manager can cancel it.' : ''}`;
        button = date === now && manager && <button type="button" className="danger" disabled={busy} onClick={() => askCancel(made, d.extras) && run(`/subscriptions/slots/${made._id}/cancel`, 'Meal cancelled and given back')}>Cancel meal</button>;
      } else if (skipped?.orderId) text = `Stopped in the kitchen by ${byWhom(skipped.by)}. The meal went back to the plan.`;
      else if (skipped) {
        text = `Skipped by ${byWhom(skipped.by)}`;
        button = active && <button type="button" disabled={busy} onClick={() => run(`/subscriptions/${sub._id}/unskip`, 'Meal is back', body)}>Bring back</button>;
      } else if (active && due && sub.endDate && date > sub.endDate) text = 'The plan runs out of meals before this day';
      else if (active && due) {
        text = `Planned${extras.length ? `. Skipping also cancels their extra food: ${extras.map((e) => `${e.qty} × ${sized(e)}`).join(', ')}.` : ''}`;
        button = <button type="button" disabled={busy} onClick={() => run(`/subscriptions/${sub._id}/skip`, 'Meal skipped', body)}>Skip</button>;
      }
      return <div className="spread" style={{ alignItems: 'center' }} key={meal}><span><strong>{MEALS[meal]}</strong><br />{text}</span>{button}</div>;
    })}</div>}</Loading>
    <p className="mute">A skipped or cancelled meal is not lost. It moves to the end of the plan.</p>
    <Refused error={error} />
  </Dialog>;
}

function EndEarly({ sub, onClose, onDone }) {
  const bill = useData(`/orders/${sub.orderId}`);
  const [ended, setEnded] = useState(null);
  const { save, busy, error } = useSave();
  const how = <>No money is returned automatically. To return some, open the bill, press More, then Refund.</>;
  const worth = (n, share) => <p><strong>{count(n, 'meal')} left of {sub.mealCount}.</strong> Their share of the original price is <strong>{rupees(share)}</strong>, with tax.</p>;
  return <Dialog title={ended ? 'Plan ended' : `End the plan of ${sub.name}?`} onClose={() => busy || onClose()}>{ended
    ? <>{worth(ended.mealsLeft, ended.share)}<p>{how}</p><div className="row"><Link className="button primary" to={`/sell?order=${ended.orderId}`}>Open the bill</Link><button type="button" onClick={onClose}>Close</button></div></>
    : <Loading state={bill}>{(o) => {
      const back = (o.refunds || []).reduce((a, r) => a + r.amount, 0);
      return <>
        {worth(sub.mealsLeft, Math.round((o.totals.total * sub.mealsLeft) / sub.mealCount))}
        {back > 0 && <p className="notice info">{rupees(back)} was already refunded on this bill. The share above does not take that off.</p>}
        <p>No more meals of {sub.planName} are cooked, and extra food that was not sent yet is cancelled. This cannot be undone.</p>
        <p>{how}</p>
        <Refused error={error} />
        <div className="row end"><button type="button" disabled={busy} onClick={onClose}>Keep the plan</button><button type="button" className="danger" disabled={busy} onClick={() => save(async () => { setEnded(await post(`/subscriptions/${sub._id}/end`)); onDone(); })}>End the plan</button></div>
      </>;
    }}</Loading>}</Dialog>;
}

/* ---- plans ---- */
function PlansTab({ plans }) {
  const { outlet } = useApp();
  const [edit, setEdit] = useState(null);
  return <>
    <div className="row bar"><p style={{ flex: 1 }}>What customers can buy. Set the food of each plan under Menu.</p><button type="button" className="primary" onClick={() => setEdit({})}><Plus aria-hidden="true" />Add plan</button></div>
    <Loading state={plans}>{(rows) => <Table rows={rows} empty="No plans yet. Add the first one, then set its food under Menu." cols={[
      { label: 'Plan', get: (p) => p.name }, { label: 'Period', get: (p) => PERIODS[p.period] },
      { label: 'Days and meals', get: (p) => <>{dayNames(p.weekdays)}<small className="mute" style={{ display: 'block' }}>{mealNames(p.meals)}</small></> },
      { label: 'Meals', num: true, get: (p) => p.mealCount },
      { label: outlet.taxInclusive ? 'Price with tax' : 'Price before tax', num: true, get: (p) => rupees(p.price) }, { label: 'Tax', num: true, get: (p) => `${p.taxRate}%` },
      { label: 'On sale', get: (p) => <span className={p.active ? 'tag ok' : 'tag'}>{p.active ? 'On sale' : 'Hidden'}</span> },
      { label: 'Actions', num: true, get: (p) => <span className="row end"><button type="button" onClick={() => setEdit(p)}>Edit</button></span> },
    ]} />}</Loading>
    {edit && <PlanForm plan={edit} onClose={() => setEdit(null)} onDone={plans.reload} />}
  </>;
}
function PlanForm({ plan, onClose, onDone }) {
  const { outlet } = useApp();
  const isNew = !plan._id;
  const [v, setV] = useState({ name: '', period: 'weekly', taxRate: outlet.defaultTaxRate, weekdays: [1, 2, 3, 4, 5, 6], meals: ['lunch'], active: true, ...plan, price: isNew ? '' : plan.price / 100, mealCount: plan.mealCount ?? '' });
  const { save, busy, error } = useSave();
  const change = (k, x) => setV((s) => ({ ...s, [k]: x }));
  const set = (k) => (e) => change(k, e.target.value);
  const usual = v.weekdays.length * v.meals.length * (v.period === 'weekly' ? 1 : 4);
  const mealCount = Number(v.mealCount || usual);
  const picks = (k, options) => <fieldset><legend>{k === 'meals' ? 'Meals' : 'Days'}</legend><div className="row" style={{ columnGap: 18 }}>{options.map(([x, l]) => <label className="check" key={x}><input type="checkbox" checked={v[k].includes(x)} onChange={(e) => change(k, e.target.checked ? [...v[k], x] : v[k].filter((y) => y !== x))} />{l}</label>)}</div></fieldset>;
  const send = () => save(async () => {
    const body = { name: v.name, period: v.period, price: toPaise(v.price), taxRate: Number(v.taxRate), weekdays: v.weekdays, meals: v.meals, mealCount, active: v.active };
    if (isNew) await post('/subscriptions/plans', body);
    else await patch(`/subscriptions/plans/${plan._id}`, body);
    onDone();
    onClose();
  }, isNew ? 'Plan added. Now set its food under Menu.' : 'Plan saved');
  return <Dialog wide title={isNew ? 'Add plan' : 'Edit plan'} onClose={() => busy || onClose()}>
    <form className="form" onSubmit={(e) => { e.preventDefault(); send(); }}>
      {!isNew && <p className="mute" style={{ gridColumn: '1 / -1' }}>Changes are for new subscribers. People who already bought this plan keep their price, days and number of meals.</p>}
      <label className="field"><span>Name</span><input required maxLength={120} value={v.name} onChange={set('name')} /></label>
      <label className="field"><span>Period</span><select value={v.period} onChange={set('period')}>{Object.entries(PERIODS).map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select></label>
      <label className="field"><span>Price for one portion ₹</span><input type="number" required min="0.01" step="0.01" value={v.price} onChange={set('price')} /><small>{outlet.taxInclusive ? 'Tax is already in this price.' : 'Tax is added to this price.'}</small></label>
      <label className="field"><span>Tax rate</span><select value={v.taxRate} onChange={set('taxRate')}>{TAX_RATES.map((r) => <option key={r} value={r}>{r}%</option>)}</select></label>
      {picks('weekdays', WEEK.map((d) => [d, WEEKDAYS[d]]))}
      {picks('meals', Object.entries(MEALS))}
      <label className="field"><span>Number of meals</span><input type="number" min="1" step="1" placeholder={usual} value={v.mealCount} onChange={set('mealCount')} /><small>{usual ? `These days give ${count(usual, 'meal')} in ${v.period === 'weekly' ? 'one week' : 'four weeks'}. Leave empty to use that.` : 'Choose at least one day and one meal.'}</small></label>
      <label className="check"><input type="checkbox" checked={v.active} onChange={(e) => change('active', e.target.checked)} />On sale</label>
      <Refused error={error} />
      <div className="row end"><Send busy={busy} disabled={!usual}>Save</Send></div>
    </form>
  </Dialog>;
}

/* ---- menu ---- */
function MenuTab({ now, plans, planId, setPlanId }) {
  const items = useData('/items');
  const list = plans.data || [];
  const plan = list.find((p) => p._id === planId) || list.find((p) => p.active) || list[0];
  const menu = useData(plan ? `/subscriptions/plans/${plan._id}/menu` : null);
  const [edit, setEdit] = useState(null);
  if (plans.data && !plan) return <Empty>Add a plan first. Then you can set its food here.</Empty>;
  return <Loading state={plans}>{() => <>
    <div className="row bar"><select style={{ width: 'auto', maxWidth: '100%' }} aria-label="Plan" value={plan._id} onChange={(e) => setPlanId(e.target.value)}>{list.map((p) => <option key={p._id} value={p._id}>{p.name}{!p.active && ' (hidden)'}</option>)}</select>
      <button type="button" disabled={!menu.data || !items.data} onClick={() => setEdit({ date: addDays(now, 1), meal: plan.meals[0] })}>Change one date</button></div>
    <Stale state={menu} />
    <Loading state={items}>{(all) => <Loading state={menu}>{(sets) => {
      const find = (meal, on) => sets.find((m) => m.meal === meal && Object.entries(on).every(([k, x]) => m[k] === x));
      const days = WEEK.filter((d) => plan.weekdays.includes(d));
      const meals = Object.keys(MEALS).filter((m) => plan.meals.includes(m));
      const empty = days.flatMap((d) => meals.filter((m) => !find(m, { weekday: d })).map((m) => `${WEEKDAYS[d]} ${m}`));
      const dated = sets.filter((m) => m.date >= now);
      return <>
        {empty.length > 0 && <p className="notice">No food set for {empty.length > 3 ? count(empty.length, 'meal') : empty.join(', ')}. Nothing is cooked until you add food.</p>}
        <Table rows={days.map((d) => ({ _id: d, d }))} cols={[{ label: 'Every week', get: ({ d }) => <strong>{WEEKDAYS[d]}</strong> }, ...meals.map((meal) => ({ label: MEALS[meal], get: ({ d }) => {
          const set = find(meal, { weekday: d });
          return <button type="button" aria-label={`${set ? 'Change' : 'Add'} food: ${WEEKDAYS[d]} ${meal}`} className={set ? '' : 'danger'} style={{ width: '100%', justifyContent: 'flex-start', textAlign: 'left', whiteSpace: 'normal' }} onClick={() => setEdit({ weekday: d, meal })}>{set ? <Dishes dishes={set.dishes} items={all} /> : <><Plus aria-hidden="true" />Add food</>}</button>;
        } }))]} />
        <section className="form" aria-labelledby="dated"><h2 id="dated">Changes for one date</h2>
          <Table rows={dated} empty="No changes. Every week uses the food above." cols={[{ label: 'Date', get: (m) => longDay(m.date) }, { label: 'Meal', get: (m) => MEALS[m.meal] }, { label: 'Food', get: (m) => <Dishes dishes={m.dishes} items={all} /> }, { label: 'Actions', num: true, get: (m) => <span className="row end"><button type="button" aria-label={`Change food: ${longDay(m.date)} ${m.meal}`} onClick={() => setEdit({ date: m.date, meal: m.meal })}>Change</button></span> }]} />
        </section>
        {edit && <FoodDialog {...{ plan, edit, setEdit, find, now }} items={all} onDone={menu.reload} />}
      </>;
    }}</Loading>}</Loading>
  </>}</Loading>;
}
/** Why a dish on a menu can no longer be cooked, as the server sees it, or an empty text. */
const problem = (d, item) => (!item ? 'Deleted dish' : item.variants.length ? !item.variants.some((v) => v.name === d.variant) && `${item.name}: choose the size again` : d.variant && `${item.name}: it no longer has sizes`) || '';
const Dishes = ({ dishes, items }) => <span>{dishes.map((d, i) => {
  const item = items.find((x) => x._id === d.itemId);
  const bad = problem(d, item);
  return <span key={i} style={{ display: 'block' }} className={bad ? 'bad-text' : ''}>{bad || <>{d.qty > 1 && `${d.qty} × `}{sized({ name: item.name, variant: d.variant })}{!item.available && <span className="bad-text"> (sold out)</span>}</>}</span>;
})}</span>;

/** The size a row really has, or an empty text when the dish has no sizes or no longer has that one. */
const sizeOf = (variant, item) => (item?.variants.some((v) => v.name === variant) ? variant : '');

function FoodDialog({ plan, edit, setEdit, find, now, items, onDone }) {
  const { date, weekday, meal } = edit;
  const own = find(meal, date ? { date } : { weekday });
  const weekly = date && find(meal, { weekday: weekdayOf(date) });
  const close = () => setEdit(null);
  const sold = !date || (plan.weekdays.includes(weekdayOf(date)) && plan.meals.includes(meal));
  return <Dialog wide title={date ? 'Food for one date' : `${WEEKDAYS[weekday]} ${meal}, every week`} onClose={close}>
    {date && <div className="form">
      <label className="field"><span>Date</span><input type="date" min={now} value={date} onChange={(e) => e.target.value && setEdit({ ...edit, date: e.target.value })} /><small>{longDay(date)}</small></label>
      <label className="field"><span>Meal</span><select value={meal} onChange={(e) => setEdit({ ...edit, meal: e.target.value })}>{Object.entries(MEALS).map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select></label>
    </div>}
    {!sold && <p className="notice info">{plan.name} has no {meal} on {WEEKDAYS[weekdayOf(date)]}s now. Only people who bought it earlier with that meal get this food.</p>}
    {date && <p className="mute">{own ? 'This date already has its own food.' : weekly ? 'Starts from the weekly food. Your change is only for this date.' : 'There is no weekly food for this meal.'}</p>}
    <FoodForm key={`${date ?? weekday} ${meal}`} {...{ plan, items, close, onDone }} on={date ? { date, meal } : { weekday, meal }} saved={!!own} dated={!!date} start={(own || weekly)?.dishes} />
  </Dialog>;
}
function FoodForm({ plan, items, on, saved, dated, start, close, onDone }) {
  const [rows, setRows] = useState(() => (start?.length ? start : [{ itemId: '', variant: '', qty: 1 }]).map(({ itemId, variant, qty }) => ({ id: crypto.randomUUID(), itemId, variant: variant || '', qty })));
  const { save, busy, error } = useSave();
  const set = (id, more) => setRows((l) => l.map((r) => (r.id === id ? { ...r, ...more } : r)));
  const send = (dishes, done) => save(async () => { await put(`/subscriptions/plans/${plan._id}/menu`, { ...on, dishes }); onDone(); close(); }, done);
  const sorted = [...items].sort((a, b) => a.name.localeCompare(b.name));
  return <form className="form" onSubmit={(e) => { e.preventDefault(); send(rows.map(({ itemId, variant, qty }) => ({ itemId, variant: sizeOf(variant, items.find((x) => x._id === itemId)), qty: Number(qty) })), 'Food saved'); }}>
    <fieldset><legend>Food for one portion</legend>{rows.map((r, i) => {
      const item = items.find((x) => x._id === r.itemId);
      return <div className="form-row" key={r.id}>
        <select required aria-label={`Dish ${i + 1}`} style={{ flex: '3 1 180px' }} value={item ? r.itemId : ''} onChange={(e) => set(r.id, { itemId: e.target.value, variant: '' })}><option value="" disabled>{r.itemId && !item ? 'Deleted dish, choose another' : 'Choose a dish'}</option>{sorted.map((x) => <option key={x._id} value={x._id}>{x.name}{!x.available && ' (sold out)'}</option>)}</select>
        {item?.variants.length > 0 && <select required aria-label={`Size of dish ${i + 1}`} style={{ flex: '2 1 110px' }} value={sizeOf(r.variant, item)} onChange={(e) => set(r.id, { variant: e.target.value })}><option value="" disabled>Size</option>{item.variants.map((x) => <option key={x.name}>{x.name}</option>)}</select>}
        <input type="number" required min="1" max="20" step="1" aria-label={`Quantity of dish ${i + 1}`} style={{ flex: '0 0 76px' }} value={r.qty} onChange={(e) => set(r.id, { qty: e.target.value })} />
        <button type="button" className="ghost icon" aria-label={`Remove dish ${i + 1}`} disabled={rows.length === 1} onClick={() => setRows((l) => l.filter((x) => x.id !== r.id))}><Trash2 aria-hidden="true" /></button>
      </div>;
    })}<button type="button" disabled={rows.length >= 20} onClick={() => setRows((l) => [...l, { id: crypto.randomUUID(), itemId: '', variant: '', qty: 1 }])}><Plus aria-hidden="true" />Add dish</button></fieldset>
    <Refused error={error} />
    <div className="row end">{saved && <button type="button" className="danger" disabled={busy} onClick={() => window.confirm(dated ? 'Remove this change and use the weekly food again?' : 'Remove the food of this meal? Nothing is cooked for it until you add food again.') && send([], dated ? 'Back to the weekly food' : 'Food removed')}>{dated ? 'Use the weekly food' : 'Remove food'}</button>}<Send busy={busy}>Save</Send></div>
  </form>;
}

/* ---- settings ---- */
function SettingsTab() {
  const state = useData('/subscriptions/settings');
  return <Loading state={state}>{(s) => <SettingsForm s={s} />}</Loading>;
}
function SettingsForm({ s }) {
  const [v, setV] = useState(s);
  const { save, busy, error } = useSave();
  const time = (label, value, onChange, hint) => <label className="field"><span>{label}</span><input type="time" required min="06:00" max="23:00" value={value} onChange={(e) => onChange(e.target.value)} />{hint && <small>{hint}</small>}</label>;
  const meal = (m) => <section className="card"><h2>{MEALS[m]}</h2><p>Plan meals go to the kitchen between these times. One that could not be sent by the end is missed, and the subscriber keeps it.</p>
    <div className="pair-fields">{time('Send from', v[m].createAt, (x) => setV({ ...v, [m]: { ...v[m], createAt: x } }))}{time('Stop at', v[m].createUntil, (x) => setV({ ...v, [m]: { ...v[m], createUntil: x } }))}</div></section>;
  return <form className="form" onSubmit={(e) => { e.preventDefault(); save(async () => setV(await patch('/subscriptions/settings', v)), 'Settings saved'); }}>
    <div className="two">
      <section className="card"><h2>The day before</h2>
        {time('Tell subscribers about tomorrow’s food at', v.notifyAt, (x) => setV({ ...v, notifyAt: x }), 'At least one hour before the time below.')}
        {time('Subscribers can change tomorrow until', v.cutoff, (x) => setV({ ...v, cutoff: x }), 'After this they must call you. Staff can still skip a meal until it is sent to the kitchen.')}</section>
      {meal('lunch')}{meal('dinner')}
    </div>
    <Refused error={error} />
    <div className="row"><Send busy={busy}>Save</Send></div>
  </form>;
}
