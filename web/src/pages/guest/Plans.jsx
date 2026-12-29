import { useRef, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { isOffline, post, useData } from '../../api.js';
import { EmptyPlate, faceOf, GuestHead, Plate, Price, Stage } from './look.jsx';
import { GuestDialog, Qty } from './parts.jsx';
import { clockText, dayText, GuestLoading, useText, weekdayText } from './text.jsx';

const MEALS = ['lunch', 'dinner'];
const addDays = (date, n) => new Date(Date.parse(date) + n * 86400000).toISOString().slice(0, 10);
/** Weeks are read from Monday. */
const fromMonday = (days) => [...days].sort((a, b) => ((a + 6) % 7) - ((b + 6) % 7));

/** Monday to Saturday, or each day by name when they do not follow each other. */
function daysText(t, weekdays) {
  const days = fromMonday(weekdays);
  if (days.length === 7) return t.everyDay;
  const run = days.every((d, i) => i === 0 || d === (days[i - 1] + 1) % 7);
  if (run && days.length > 2) return t.dayRange(weekdayText(t, days[0]), weekdayText(t, days.at(-1)));
  return days.map((d) => weekdayText(t, d)).join(', ');
}
const mealsText = (t, meals) => MEALS.filter((m) => meals.includes(m)).map((m) => t[m].toLowerCase()).join(` ${t.and} `);

export function Plans() {
  const { slug } = useParams();
  const [t, picker] = useText();
  const state = useData(`/public/store/${encodeURIComponent(slug)}/plans`);
  const gone = [400, 404].includes(state.error?.status);
  return <main className="guest plate-look">{gone
    ? <><GuestHead title={t.plans}>{picker}</GuestHead><EmptyPlate title={t.plansGone}><p className="about">{t.plansGoneNote}</p></EmptyPlate></>
    : <GuestLoading state={state} t={t}>{(d) => <PlanList d={d} slug={slug} t={t} picker={picker} />}</GuestLoading>}</main>;
}

function PlanList({ d, slug, t, picker }) {
  const [picked, setPicked] = useState(null);
  const [asking, setAsking] = useState(false);
  // Kept here, so closing the form by mistake loses nothing.
  const [form, setForm] = useState({ name: '', phone: '', address: '', type: 'pickup', portions: 1, startDate: d.startFrom });
  // The key of the request being sent. It outlives the form, so sending again after a lost reply never makes a second request.
  const request = useRef({});
  const { outlet, plans } = d;
  const head = <GuestHead title={outlet.name} sub={t.plans}>{picker}</GuestHead>;
  if (!plans.length) return <>{head}<EmptyPlate title={t.noPlans}><p className="about">{t.noPlansNote}</p>{outlet.phone && <a className="button primary" href={`tel:${outlet.phone}`}>{t.call} {outlet.phone}</a>}</EmptyPlate></>;
  const at = Math.max(0, plans.findIndex((p) => p._id === picked));
  const plan = plans[at];
  const tax = outlet.taxInclusive ? t.withTax : t.plusTax;
  // The plate shows one real dish of the plan, one with a photo when there is one.
  const shown = (p) => { const meals = p.menu.filter((m) => m.dishes.length); return meals.find((m) => m.dishes.some((x) => x.photo)) || meals[0]; };
  const meal = shown(plan);
  const dish = meal && faceOf(meal.dishes);
  return <>
    {head}
    <Stage t={t} label={t.plans} at={at} onPick={setPicked} dishes={dish ? [dish] : []}
      items={plans.map((p) => ({ key: p._id, name: p.name, note: <Price paise={p.price} />, dish: shown(p) && faceOf(shown(p).dishes) }))}>
      <div className="lines-in" key={plan._id}>
        <p className="eyebrow">{t[plan.period]}</p>
        <h2 className={plan.name.length > 28 ? 'title long' : 'title'}>{plan.name}</h2>
        <p className="about">{t.mealCount(plan.mealCount)}: {mealsText(t, plan.meals)}, {daysText(t, plan.weekdays)}{t.stop}</p>
      </div>
      <div className="buy"><p className="cost"><Price paise={plan.price} /><small>{t.onePortion}, {tax}</small></p><button type="button" className="primary" aria-haspopup="dialog" onClick={() => setAsking(true)}>{t.choosePlan}</button></div>
      {dish && <p className="hint">{t.onPlate}: {dish.name}, {weekdayText(t, meal.weekday)}</p>}
    </Stage>
    <WeekMenu plan={plan} t={t} />
    <footer>{[outlet.name, outlet.phone].filter(Boolean).join(' · ')}</footer>
    {asking && <RequestForm {...{ d, slug, plan, tax, form, setForm, request, t }} onClose={() => setAsking(false)} />}
  </>;
}

function WeekMenu({ plan, t }) {
  const days = fromMonday(plan.weekdays);
  return (
    <section className="week" aria-labelledby="week-menu">
      <header><h2 id="week-menu">{t.weekMenu}</h2><p>{t.menuNote}</p></header>
      <ol style={{ '--days': days.length, '--rows': plan.meals.length + 1 }}>{days.map((n) => <li key={n}>
        <h3>{weekdayText(t, n)}</h3>
        {MEALS.filter((m) => plan.meals.includes(m)).map((m) => {
          const dishes = plan.menu.find((x) => x.weekday === n && x.meal === m)?.dishes || [];
          return <div className="meal" key={m}><Plate dish={faceOf(dishes)} /><div>{plan.meals.length > 1 && <h4>{t[m]}</h4>}{dishes.length ? dishes.map((x) => <p key={`${x.name} ${x.variant}`}>{x.qty > 1 && `${x.qty} × `}{x.name}{x.variant && ` (${x.variant})`}</p>) : <p className="mute">{t.menuLater}</p>}</div></div>;
        })}
      </li>)}</ol>
    </section>
  );
}

function RequestForm({ d, slug, plan, tax, form, setForm, request, t, onClose }) {
  const nav = useNavigate();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const set = (name) => (e) => setForm((f) => ({ ...f, [name]: e.target.value }));
  const send = async (e) => {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    setError('');
    // The server ties a key to one plan and one phone number, spaces aside.
    const about = `${plan._id} ${form.phone.replace(/\s/g, '')}`;
    if (request.current.about !== about) request.current = { about, key: crypto.randomUUID() };
    try {
      const { address, ...rest } = form;
      const { token } = await post(`/public/store/${encodeURIComponent(slug)}/plans/${plan._id}/request`, { ...rest, ...(form.type === 'delivery' && { address }), key: request.current.key });
      request.current = {};
      nav(`/my-plan/${token}`, { replace: true });
    } catch (x) {
      setError(isOffline(x) ? t.offline : x.message);
      setBusy(false);
    }
  };
  return (
    <GuestDialog title={plan.name} sub={t[plan.period]} t={t} kind="drawer" onClose={onClose}>
      <form className="form" onSubmit={send}>
        <div className="line-row"><span id="portions">{t.portions}</span><Qty t={t} name={t.portions} qty={form.portions} onChange={(n) => setForm((f) => ({ ...f, portions: Math.min(20, Math.max(1, n)) }))} /></div>
        <div className="field"><span id="how">{t.howGet}</span><div className="picks" role="group" aria-labelledby="how">{['pickup', 'delivery'].map((k) => <button type="button" key={k} aria-pressed={form.type === k} onClick={() => setForm((f) => ({ ...f, type: k }))}>{t[k]}</button>)}</div></div>
        {form.type === 'delivery' && <label className="field"><span>{t.address}</span><textarea rows="2" required maxLength={300} autoComplete="street-address" value={form.address} onChange={set('address')} /></label>}
        <label className="field"><span>{t.startOn}</span><input type="date" required min={d.startFrom} max={addDays(d.startFrom, 58)} value={form.startDate} onChange={set('startDate')} /><small>{t.closedStart(dayText(t, d.startFrom), clockText(t, d.cutoff))}</small></label>
        <label className="field"><span>{t.name}</span><input required maxLength={120} autoComplete="name" value={form.name} onChange={set('name')} /></label>
        <label className="field"><span>{t.phone}</span><input type="tel" required autoComplete="tel" value={form.phone} onChange={set('phone')} /><small>{t.phoneHint}</small></label>
        <div className="end">
          <div className="sum-row"><span>{t.total}<small>{tax}</small></span><output><Price paise={plan.price * form.portions} /></output></div>
          {error && <p className="bad-text" role="alert">{error}</p>}
          <button className="primary" aria-busy={busy}>{t.sendRequest}</button>
          <p className="hint">{t.payLater}</p>
        </div>
      </form>
    </GuestDialog>
  );
}
