import { useCallback, useEffect, useRef, useState } from 'react';
import { Bell, BellRing, CalendarOff } from 'lucide-react';
import { Link, useParams } from 'react-router-dom';
import { api, isOffline, post, useData } from '../../api.js';
import { Diet } from '../../ui.jsx';
import { DishPhoto, EmptyPlate, faceOf, GuestHead, Price, Stage } from './look.jsx';
import { GuestDialog, Qty } from './parts.jsx';
import { clockText, dayText, GuestLoading, useText } from './text.jsx';
import { useRefresh } from './Waitlist.jsx';

const addDays = (date, n) => new Date(Date.parse(date) + n * 86400000).toISOString().slice(0, 10);
// A short name stays on one line.
const titleOf = (dishes) => dishes.map((x) => (x.name.length < 12 ? x.name.replaceAll(' ', '\u00a0') : x.name)).join(' & ');
const isWanted = (extra) => ['requested', 'accepted'].includes(extra.status);
/** What a meal that is not coming is called, or nothing for one that is. */
const offText = (t, { state }) => ({ skipped: t.mealCancelled, missed: t.notMade })[state];
const namesOf = (dishes) => dishes.map((x) => x.name).join(', ');

export function MealPlan() {
  const { token } = useParams();
  const base = `/public/plan/${encodeURIComponent(token)}`;
  const [t, picker] = useText();
  const state = useData(base);
  useRefresh(state.reload, 60000);
  // A link can also stop working while the page is open, when the restaurant replaces it.
  const gone = [400, 404].includes(state.error?.status);
  return <main className="guest">{gone
    ? <><GuestHead title={t.myPlan}>{picker}</GuestHead><EmptyPlate title={t.linkGone}><p className="about">{t.linkGoneNote}</p></EmptyPlate></>
    : <GuestLoading state={state} t={t}>{(d) => <Dashboard {...{ d, base, token, t, picker }} stale={state.error && (isOffline(state.error) ? t.offline : state.error.message)} reload={state.reload} />}</GuestLoading>}</main>;
}

/** The home-screen icon made from this page opens this plan, not the staff sign-in. */
function useManifest(base) {
  useEffect(() => {
    const link = document.querySelector('link[rel=manifest]');
    const before = link.getAttribute('href');
    link.setAttribute('href', `/api${base}/manifest.webmanifest`);
    return () => link.setAttribute('href', before);
  }, [base]);
}

/** Tells the restaurant that the notice for this date was seen, once somebody is looking at the page. No date means no notice is on screen. */
function useSeen(date, base) {
  useEffect(() => {
    if (!date) return undefined;
    const tell = () => {
      if (document.visibilityState !== 'visible') return;
      document.removeEventListener('visibilitychange', tell);
      // When this fails the notice stays unseen, and the next visit tells again.
      post(`${base}/seen`).catch(() => {});
    };
    document.addEventListener('visibilitychange', tell);
    tell();
    return () => document.removeEventListener('visibilitychange', tell);
  }, [date, base]);
}

function Dashboard({ d, base, token, t, picker, stale, reload }) {
  const [picked, setPicked] = useState({});
  const [open, setOpen] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const lock = useRef(false);
  // The date of the newest notice that was unseen when it arrived. It stays, so the banner does too after the server says it is seen.
  const [fresh, setFresh] = useState(null);
  const unseen = d.notice && !d.notice.seen ? d.notice.date : null;
  if (unseen && unseen !== fresh) setFresh(unseen);
  const act = async (fn) => {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    setError('');
    try { await fn(); } catch (x) { setError(isOffline(x) ? t.offline : x.message); }
    // Also after a refusal: the page was out of date.
    await reload();
    lock.current = false;
    setBusy(false);
  };
  const tomorrow = addDays(d.today, 1);
  const cutoff = clockText(t, d.cutoff);
  const dayName = (date) => (date === d.today ? t.today : date === tomorrow ? t.tomorrow : dayText(t, date));
  const running = ['requested', 'active'].includes(d.status);
  const asked = d.status === 'requested';
  const dates = [...new Set(d.days.map((x) => x.date))].map((date) => ({ date, meals: d.days.filter((x) => x.date === date) }));
  const at = Math.max(0, dates.findIndex((x) => x.date === (dates.some((y) => y.date === picked.date) ? picked.date : dates.find((y) => y.date >= tomorrow)?.date)));
  const day = dates[at];
  const meal = day?.meals.find((m) => m.meal === picked.meal) || day?.meals[0];
  const news = running ? d.days.filter((x) => x.date === fresh && fresh === tomorrow && x.state === 'due' && x.dishes.length) : [];
  useManifest(base);
  useSeen(news.length ? unseen : null, base);
  const call = d.outlet.phone && <a href={`tel:${d.outlet.phone}`}>{t.call} {d.outlet.phone}</a>;
  const pick = (next) => { setError(''); setPicked((p) => ({ ...p, ...next })); };
  const head = <GuestHead title={d.outlet.name} sub={d.plan.name}>{picker}</GuestHead>;
  const footer = <footer>{[d.name, d.outlet.name].join(' · ')}{call && <> · {call}</>}</footer>;

  if (!running) {
    const plans = d.outlet.slug && <Link className="button primary" to={`/plans/${d.outlet.slug}`}>{t.seePlans}</Link>;
    return <>{head}<EmptyPlate title={t[`${d.status}Title`]}><p className="about">{t[`${d.status}Note`]}</p><div className="acts-in">{plans}{call && <a className="button" href={`tel:${d.outlet.phone}`}>{t.call} {d.outlet.phone}</a>}</div></EmptyPlate></>;
  }
  return <>
    {head}
    {stale && <p className="note bad" role="alert">{stale}</p>}
    {asked && <div className="note"><strong>{t.waitTitle}</strong><p>{t.waitNote}</p></div>}
    <div role="status">{news.length > 0 && <div className="note"><strong>{t.tomorrow}: {news.map((x) => (d.plan.meals.length > 1 ? `${t[x.meal]}: ${namesOf(x.dishes)}` : namesOf(x.dishes))).join('. ')}</strong>{news.some((x) => x.open) && <p>{t.cancelUntil(cutoff)}</p>}</div>}</div>
    {!meal ? <EmptyPlate title={t.noDays}><p className="about">{t.noDaysNote}</p></EmptyPlate> : <Stage t={t} label={t.comingDays} at={at} onPick={(date) => pick({ date })} dishes={meal.dishes} off={!!offText(t, meal)}
      items={dates.map(({ date, meals }) => {
        const on = meals.filter((m) => !offText(t, m));
        const dishes = (on.length ? on : meals).flatMap((m) => m.dishes);
        return { key: date, name: dayName(date), note: !on.length ? offText(t, meals[0]) : namesOf(dishes) || t.menuLater, dish: faceOf(dishes), off: !on.length };
      })}>
      {day.meals.length > 1 && <div className="picks" role="group" aria-label={dayName(day.date)}>{day.meals.map((m) => <button type="button" key={m.meal} aria-pressed={m === meal} onClick={() => pick({ date: day.date, meal: m.meal })}>{t[m.meal]}{offText(t, m) && <small>{offText(t, m)}</small>}</button>)}</div>}
      <div className="lines-in" key={`${day.date} ${meal.meal}`}>
        <p className="eyebrow">{dayName(day.date)}{day.meals.length < 2 && `, ${t[meal.meal].toLowerCase()}`}</p>
        <h2 className={`title${namesOf(meal.dishes).length > 28 ? ' long' : ''}${offText(t, meal) ? ' off' : ''}`}>{titleOf(meal.dishes) || t.menuLater}</h2>
        {meal.dishes.length > 0 ? <ul className="served-with">{meal.dishes.map((x) => <li key={`${x.name} ${x.variant}`}>{x.diet && <Diet diet={x.diet} names={t.diets} />}{x.qty} × {x.name}{x.variant && ` (${x.variant})`}</li>)}</ul> : <p className="about">{t.noMenuNote}</p>}
      </div>
      <MealActions {...{ d, base, meal, t, act, busy, error, cutoff, call }} dayBefore={dayName(addDays(day.date, -1)).replace(/^To/, 'to')} onMore={() => setOpen('more')} />
      {!picked.date && day.date > tomorrow && <p className="hint">{t.noneTomorrow}</p>}
    </Stage>}
    <dl className="facts">
      <div><dt>{t.mealsLeft}</dt><dd>{d.mealsLeft} <small>{t.ofAll(d.plan.mealCount)}</small></dd></div>
      {d.plan.startDate > d.today && <div><dt>{t.startsOn}</dt><dd>{dayText(t, d.plan.startDate, { day: 'numeric', month: 'short' })}</dd></div>}
      {d.endDate && <div><dt>{t.endsOn}</dt><dd>{dayText(t, d.endDate, { day: 'numeric', month: 'short' })}</dd></div>}
      <div><dt>{t.portions}</dt><dd>{d.plan.portions}</dd></div>
      <div><dt>{t.getBy}</dt><dd>{t[d.plan.type]}</dd></div>
      {asked && <div><dt>{t.total}</dt><dd><Price paise={d.plan.price * d.plan.portions} /> <small>{d.outlet.taxInclusive ? t.withTax : t.plusTax}</small></dd></div>}
    </dl>
    <div className="more">
      {d.status === 'active' && <section><CalendarOff aria-hidden="true" /><h2>{t.pause}</h2><p>{t.pauseNote}</p><button type="button" aria-haspopup="dialog" onClick={() => setOpen('pause')}>{t.pause}</button></section>}
      <Notify pushKey={d.pushKey} base={base} token={token} t={t} />
    </div>
    {footer}
    {open === 'more' && meal && <MoreForm {...{ d, base, meal, t, reload }} when={`${dayName(meal.date)}, ${t[meal.meal].toLowerCase()}`} onClose={() => setOpen('')} />}
    {open === 'pause' && <PauseForm {...{ d, base, t, reload }} onClose={() => setOpen('')} />}
  </>;
}

/** What can be done with one meal. The server's open field decides, never the clock of the phone. */
function MealActions({ d, base, meal, t, act, busy, error, cutoff, dayBefore, call, onMore }) {
  const slot = { date: meal.date, meal: meal.meal };
  const skipped = meal.state === 'skipped';
  const all = d.extras.filter((x) => x.date === meal.date && x.meal === meal.meal);
  const extras = all.filter((x) => x.status !== 'cancelled');
  // Skipping a meal cancels its extras on the server for good.
  const lost = skipped ? all.filter((x) => x.status === 'cancelled') : [];
  const warn = meal.open && !skipped && extras.some(isWanted);
  return <>
    <p role="status" className="state">{d.status === 'requested' ? t.waitDay : meal.state === 'missed' ? t.notMadeNote : skipped ? [meal.byRestaurant ? t.stoppedNote : t.skippedNote, lost.length && t.alsoCancelled(lost.map((x) => `${x.qty} × ${x.name}`).join(', ')), lost.length && meal.open && t.undoNoExtras].filter(Boolean).join(' ') : meal.state === 'made' ? t.madeNote : meal.open ? t.openUntil(cutoff, dayBefore) : ''}</p>
    {meal.open && <div className="acts-in">
      {!skipped && <button type="button" key="more" className="primary" aria-haspopup="dialog" onClick={onMore}>{t.askMore}</button>}
      {/* One button that changes its words, so keyboard focus stays on it. */}
      <button type="button" key="skip" className={skipped ? 'primary' : ''} aria-describedby={warn ? 'drops-extras' : undefined} aria-busy={busy} onClick={() => act(() => post(`${base}/${skipped ? 'unskip' : 'skip'}`, slot))}>{skipped ? t.undo : t.cancelMeal}</button>
    </div>}
    {warn && <p className="hint" id="drops-extras">{t.dropsExtras}</p>}
    {/* The time limit is not why these cannot be changed. */}
    {d.status === 'active' && !meal.open && <p className="closed">{!['made', 'missed'].includes(meal.state) && !meal.byRestaurant && t.closedNote(cutoff)} {call}</p>}
    {error && <p className="bad-text" role="alert">{error}</p>}
    {extras.length > 0 && <section className="asked"><h3>{t.yourExtras}</h3><ul>{extras.map((x) => <li key={x._id}>
      <span>{x.qty} × {x.name}{x.variant && ` (${x.variant})`}<small className={x.status}>{t.extraStatus[x.status]}</small></span>
      <Price paise={x.unitPrice * x.qty} />
      {meal.open && isWanted(x) && <button type="button" aria-label={`${t.takeBack}: ${x.name}`} aria-busy={busy} onClick={() => act(() => post(`${base}/extras/${x._id}/cancel`))}>{t.takeBack}</button>}
    </li>)}</ul></section>}
  </>;
}

function MoreForm({ d, base, meal, when, t, reload, onClose }) {
  // The id and not the item, so a new price or a dish that has gone shows after a refresh.
  const [itemId, setItemId] = useState(null);
  const [variant, setVariant] = useState('');
  const [qty, setQty] = useState(1);
  const [q, setQ] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const tax = d.outlet.taxInclusive ? t.withTax : t.plusTax;
  const find = q.trim().toLowerCase();
  const item = d.items.find((i) => i._id === itemId);
  const size = item?.variants.find((v) => v.name === variant);
  const ready = !!item && (!item.variants.length || !!size);
  const shown = d.items.filter((i) => i === item || !find || i.name.toLowerCase().includes(find));
  const choose = (i) => { setItemId(i._id); setVariant(i.variants[0]?.name || ''); };
  const send = async (e) => {
    e.preventDefault();
    if (busy || !ready) return;
    setBusy(true);
    setError('');
    try {
      await post(`${base}/extras`, { date: meal.date, meal: meal.meal, itemId: item._id, variant: size?.name, qty });
      await reload();
      onClose();
    } catch (x) {
      setError(isOffline(x) ? t.offline : x.message);
      setBusy(false);
      reload();
    }
  };
  return (
    <GuestDialog title={t.askMore} sub={`${t.extraFor}: ${when}`} t={t} onClose={onClose}>
      {!d.items.length ? <p className="empty">{t.noExtras}</p> : <form className="form" onSubmit={send}>
        {d.items.length > 8 && <input type="search" aria-label={t.search} placeholder={t.search} value={q} onChange={(e) => setQ(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && e.preventDefault()} />}
        <fieldset className="pick-dish"><legend className="hear">{t.chooseDish}</legend>
          {shown.map((i) => <div key={i._id}>
            <label><input type="radio" name="dish" required checked={item?._id === i._id} onChange={() => choose(i)} /><DishPhoto item={i} category={i.category} /><span>{i.diet && <Diet diet={i.diet} names={t.diets} />}{i.name}{!i.available && <small>{t.soldToday}</small>}</span><span><Price paise={i.price ?? i.variants[0].price} /></span></label>
            {item?._id === i._id && i.variants.length > 0 && <div className="picks" role="group" aria-label={t.size}>{i.variants.map((v) => <button type="button" key={v.name} aria-pressed={v.name === variant} onClick={() => setVariant(v.name)}>{v.name} <Price paise={v.price} /></button>)}</div>}
          </div>)}
          {!shown.length && <p className="mute">{t.noMatch}</p>}
        </fieldset>
        <div className="end">
          {itemId && !item && <p className="bad-text" role="alert">{t.dishGone}</p>}
          {ready && <><div className="line-row"><span>{item.name}{size && ` (${size.name})`}</span><Qty t={t} name={item.name} qty={qty} onChange={(n) => setQty(Math.min(20, Math.max(1, n)))} /></div>
            <div className="sum-row"><span>{t.total}<small>{tax}</small></span><output><Price paise={(size?.price ?? item.price) * qty} /></output></div></>}
          {error && <p className="bad-text" role="alert">{error}</p>}
          <button className="primary" disabled={!ready} aria-busy={busy}>{ready ? t.sendRequest : item ? t.chooseFirst : t.chooseDish}</button>
          <p className="hint">{t.extraNote}</p>
        </div>
      </form>}
    </GuestDialog>
  );
}

function PauseForm({ d, base, t, reload, onClose }) {
  const first = d.days.find((x) => x.open)?.date || addDays(d.today, 1);
  const [from, setFrom] = useState(first);
  const [to, setTo] = useState(first);
  const [out, setOut] = useState(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const last = addDays(d.today, 60);
  const warn = !out && d.extras.some((x) => x.date >= from && x.date <= to && isWanted(x));
  const send = async (e) => {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      setOut(await post(`${base}/pause`, { from, to }));
      reload();
    } catch (x) {
      setError(isOffline(x) ? t.offline : x.message);
    }
    setBusy(false);
  };
  const list = (rows) => <ul className="dates">{rows.map((x) => <li key={`${x.date} ${x.meal}`}>{dayText(t, x.date)}, {t[x.meal].toLowerCase()}</li>)}</ul>;
  return (
    <GuestDialog title={t.pause} sub={d.plan.name} t={t} onClose={onClose}>
      <form className="form" onSubmit={send}>
        <label className="field"><span>{t.pauseFrom}</span><input type="date" required min={d.today} max={last} value={from} onChange={(e) => { setFrom(e.target.value); if (e.target.value > to) setTo(e.target.value); setOut(null); }} /></label>
        <label className="field"><span>{t.pauseTo}</span><input type="date" required min={from || d.today} max={last} value={to} onChange={(e) => { setTo(e.target.value); setOut(null); }} /></label>
        <div role="status" className="result">{out && <>
          {out.skipped.length > 0 ? <><strong>{t.pauseDone(out.skipped.length)}</strong>{list(out.skipped)}</> : !out.late.length && <strong>{t.pauseNone}</strong>}
          {out.late.length > 0 && <><strong className="bad-text">{t.pauseLate}</strong>{list(out.late)}</>}
        </>}</div>
        <div className="end">
          {warn && <p className="hint">{t.pauseDropsExtras}</p>}
          {error && <p className="bad-text" role="alert">{error}</p>}
          {out ? <button type="button" key="go" className="primary" onClick={(e) => { e.preventDefault(); onClose(); }}>{t.done}</button> : <button type="submit" key="go" className="primary" aria-busy={busy}>{t.pauseDo}</button>}
          <p className="hint">{t.pauseBack}</p>
        </div>
      </form>
    </GuestDialog>
  );
}

const standalone = () => window.matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
/** An iPad says it is a Mac, but no Mac has a touch screen. */
const onIos = () => /iPhone|iPad|iPod/.test(navigator.userAgent) || (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1);

/** Turns the day-before notification on or off for this browser. Shows nothing when it cannot work here. */
function Notify({ pushKey, base, token, t }) {
  // null (cannot), ios, blocked, off or on
  const [mode, setMode] = useState(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  // One browser subscription serves every plan opened here, so each plan remembers whether it uses it.
  const mark = `tk.push.${token}`;
  const look = useCallback(async () => {
    if (!pushKey) return null;
    if (onIos() && !standalone()) return 'ios';
    if (!('serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window)) return null;
    // On the first visit the worker is still being installed, so wait for it. Without one this never answers.
    const worker = (await navigator.serviceWorker.getRegistration()) || (await navigator.serviceWorker.ready);
    if (Notification.permission === 'denied') return 'blocked';
    const device = await worker.pushManager.getSubscription();
    return device && localStorage.getItem(mark) === device.endpoint ? 'on' : 'off';
  }, [pushKey, mark]);
  useEffect(() => {
    let live = true;
    look().then((m) => live && setMode(m), () => live && setMode(null));
    return () => { live = false; };
  }, [look]);
  const change = async (on) => {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      if (on && (await Notification.requestPermission()) !== 'granted') setMode(await look());
      else {
        const { pushManager } = await navigator.serviceWorker.ready;
        let device = await pushManager.getSubscription();
        if (on) {
          const options = { userVisibleOnly: true, applicationServerKey: pushKey };
          // A subscription made with an older key of this site is refused, and has to be made again.
          device = await pushManager.subscribe(options).catch(async (e) => {
            if (!device) throw e;
            await device.unsubscribe();
            return pushManager.subscribe(options);
          });
          await post(`${base}/device`, device.toJSON());
          localStorage.setItem(mark, device.endpoint);
        } else {
          if (device) await api('DELETE', `${base}/device`, { endpoint: device.endpoint });
          localStorage.removeItem(mark);
        }
        setMode(on ? 'on' : 'off');
      }
    } catch (x) {
      setError(isOffline(x) ? t.offline : x.status ? x.message : t.notifyFail);
    }
    setBusy(false);
  };
  if (!mode) return null;
  return (
    <section>{mode === 'on' ? <BellRing aria-hidden="true" /> : <Bell aria-hidden="true" />}<h2>{t.notify}</h2>
      {mode === 'ios' ? <><p>{t.iosNote}</p><ol>{t.iosSteps.map((x) => <li key={x}>{x}</li>)}</ol></> : <>
        <p role="status">{{ on: t.notifyIsOn, off: t.notifyNote, blocked: t.notifyBlocked }[mode]}</p>
        {mode !== 'blocked' && <button type="button" aria-busy={busy} onClick={() => change(mode === 'off')}>{mode === 'on' ? t.notifyOff : t.notifyOn}</button>}
      </>}
      {error && <p className="bad-text" role="alert">{error}</p>}
    </section>
  );
}
