import { useEffect, useRef, useState } from 'react';
import { ArrowRight, Heart, Search, ShoppingBag } from 'lucide-react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { computeTotals, marked, priceLine } from '../../../shared/billing.js';
import { post, useData } from '../api.js';
import { Empty, rupees } from '../ui.jsx';
import { addDraft, needsChoice, toChoices } from './Choose.jsx';
import { CallButtons, GuestChoose, GuestDialog, PayByUpi, PayOnlineCard, Qty } from './guest/parts.jsx';
import { CategoryRow, DishPhoto, DishRow, DishWords, featuredDishes, GuestHead, lowest, Plate, Price, Stage } from './guest/look.jsx';
import { GuestLoading, useText } from './guest/text.jsx';

const saved = (store, key) => { try { return JSON.parse(store.getItem(key)); } catch { return null; } };
const LAST = 'tk.lastTable';
const HEARTS = 'tk.saved';

/** Ordering page for guests: from a table QR code, or the outlet's website. */
export function Store() {
  const { token, slug } = useParams();
  const base = token ? `/public/table/${token}` : `/public/store/${slug}`;
  const state = useData(base);
  const [t, picker] = useText();
  return <main className="guest"><GuestLoading state={state} t={t}>{(d) => <Shop d={d} base={base} atTable={!!token} t={t} picker={picker} reload={state.reload} />}</GuestLoading></main>;
}
function Shop({ d, base, atTable, t, picker, reload }) {
  const nav = useNavigate();
  const [type, setType] = useState(atTable ? 'dinein' : 'pickup');
  const [draft, setDraft] = useState(() => saved(sessionStorage, base) || []);
  useEffect(() => sessionStorage.setItem(base, JSON.stringify(draft)), [base, draft]);
  const [choosing, setChoosing] = useState(null);
  const [cart, setCart] = useState(false);
  const [veg, setVeg] = useState(false);
  const [q, setQ] = useState('');
  const [cat, setCat] = useState('');
  const [sort, setSort] = useState('');
  const [onlySaved, setOnlySaved] = useState(false);
  const [hearts, setHearts] = useState(() => saved(localStorage, HEARTS) || []);
  useEffect(() => localStorage.setItem(HEARTS, JSON.stringify(hearts)), [hearts]);
  const [picked, setPicked] = useState('');
  // Somebody who has already ordered from this table comes back for more, so the menu comes first.
  const [again] = useState(() => atTable && saved(localStorage, LAST)?.path === window.location.pathname);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const sending = useRef(false);
  const who = useRef({});
  const request = useRef({});
  const o = d.outlet;
  const markup = o.markup?.[type] || 0;
  // A dish can leave the menu while it is in the order.
  const lines = draft.flatMap((l, i) => {
    const item = d.items.find((x) => x._id === l.choice.itemId);
    try { return [{ ...l, ...priceLine(item, { ...l.choice, qty: l.qty }, d.addons, markup), i, out: !item.available }]; } catch { return []; }
  });
  const sum = computeTotals({ lines, type, servicePct: o.servicePct, packaging: type === 'dinein' ? 0 : o.packagingFee, delivery: type === 'delivery' ? o.deliveryFee : 0, taxInclusive: o.taxInclusive, defaultTaxRate: o.defaultTaxRate });
  const add = (l) => { setDraft((x) => addDraft(x, l).map((y) => ({ ...y, qty: Math.min(50, y.qty) }))); setChoosing(null); };
  const setQty = (i, n) => setDraft((x) => (n < 1 ? x.filter((_, j) => j !== i) : x.map((l, j) => (j === i ? { ...l, qty: Math.min(50, n) } : l))));
  const tap = (i) => { if (needsChoice(i)) return setChoosing(i); const choice = { itemId: i._id, addons: [], qty: 1 }; return add({ ...priceLine(i, choice, d.addons, markup), choice }); };
  const place = async (e) => {
    e.preventDefault();
    if (sending.current) return;
    const f = new FormData(e.currentTarget);
    if (atTable && !f.get('phone') && (f.get('name') || f.has('marketing'))) return setError(t.needPhone);
    sending.current = true;
    setBusy(true);
    setError('');
    try {
      const customer = atTable ? (f.get('phone') ? { phone: f.get('phone'), name: f.get('name') || undefined } : null) : { name: f.get('name'), phone: f.get('phone'), address: f.get('address') || undefined };
      const body = { lines: toChoices(lines), customer, marketing: f.has('marketing'), ...(atTable ? {} : { type, updates: f.has('updates') }) };
      // The same order sent again keeps its key, so a lost reply never makes a second order.
      const text = JSON.stringify(body);
      if (request.current.text !== text) request.current = { text, key: crypto.randomUUID() };
      // The same phone ordering again keeps its link to the table's order.
      const last = atTable && saved(localStorage, LAST);
      const link = last?.path === window.location.pathname ? last.track : undefined;
      const r = await post(`${base}/orders`, { ...body, key: request.current.key, ...(link && { link }) });
      sessionStorage.removeItem(base);
      if (atTable) localStorage.setItem(LAST, JSON.stringify({ track: r.track, path: window.location.pathname }));
      nav(`/track/${r.track}`);
    } catch (err) {
      setError(err.message);
      setBusy(false);
      sending.current = false;
      reload();
    }
    return undefined;
  };
  const find = q.trim().toLowerCase();
  const priceOf = (i) => i.variants?.[0]?.price ?? i.price;
  const shown = d.items.filter((i) => (!veg || i.diet === 'veg') && (!onlySaved || hearts.includes(i._id)) && (!find || `${i.name} ${i.description || ''} ${i.contains || ''}`.toLowerCase().includes(find)));
  // A sorted menu is one list, because prices are compared across categories.
  const groups = sort
    ? [{ _id: 'sorted', name: d.categories.find((c) => c._id === cat)?.name || t.menu, list: shown.filter((i) => !cat || i.categoryId === cat).sort((a, b) => (priceOf(a) - priceOf(b)) * (sort === 'low' ? 1 : -1)) }]
    : d.categories.filter((c) => !cat || c._id === cat).map((c) => ({ ...c, list: shown.filter((i) => i.categoryId === c._id) }));
  const filled = groups.filter((g) => g.list.length);
  // The large plate follows the same filters as the menu. With no match it stays, empty, so the controls below it do not move.
  const featured = featuredDishes(shown.filter((i) => !cat || i.categoryId === cat), d.categories);
  const at = Math.max(0, featured.findIndex((i) => i._id === picked));
  const onStage = featured[at];
  const catName = (i) => d.categories.find((c) => c._id === i.categoryId)?.name;
  const itemOf = (l) => d.items.find((x) => x._id === l.choice.itemId);
  const best = cat || find || veg || onlySaved ? [] : d.popular.map((id) => d.items.find((i) => i._id === id)).filter((i) => i?.available);
  const count = lines.reduce((a, l) => a + l.qty, 0);
  const countOf = (i) => lines.reduce((a, l) => a + (l.choice.itemId === i._id ? l.qty : 0), 0);
  const plain = !d.items.some((i) => i.photo);
  const onPlate = (i) => ({ ...i, category: catName(i) });
  const heart = (id) => setHearts((h) => (h.includes(id) ? h.filter((x) => x !== id) : [...h, id]));
  return <>
    <GuestHead title={o.name} sub={atTable ? `${t.table} ${d.table}` : o.address}>{picker}</GuestHead>
    {!again && d.items.some((i) => i.available) && <Stage t={t} label={t.menu} at={at} onPick={setPicked} dishes={onStage ? [onPlate(onStage)] : []} items={featured.map((i) => ({ key: i._id, name: i.name, note: `${i.variants?.length > 1 ? `${t.from} ` : ''}${rupees(marked(lowest(i), markup))}`, dish: onPlate(i) }))}>
      {onStage && <DishWords item={onStage} category={catName(onStage)} markup={markup} count={countOf(onStage)} t={t} onAdd={() => tap(onStage)} />}
    </Stage>}
    <div className="browse">
      <p className="hello"><strong>{t.hungry}</strong> {t.orderEat}</p>
      <label className="find"><Search aria-hidden="true" /><input type="search" aria-label={t.search} placeholder={t.search} value={q} onChange={(e) => setQ(e.target.value)} /></label>
      {atTable ? <CallButtons base={base} t={t} /> : <div className="picks">{['pickup', 'delivery'].map((k) => <button type="button" key={k} aria-pressed={type === k} onClick={() => setType(k)}>{t[k]}</button>)}</div>}
      {!atTable && d.plans && <Link className="button to-plans" to={`/plans/${o.slug}`}>{t.seePlans}<ArrowRight aria-hidden="true" /></Link>}
    </div>
    {d.categories.length > 1 && <CategoryRow categories={d.categories} items={d.items} value={cat} onPick={setCat} t={t} />}
    {best.length > 2 && <section className="popular" aria-label={t.popular}><h2>{t.popular}</h2><div className="chips">{best.map((i) => <button type="button" key={i._id} aria-haspopup="dialog" onClick={() => setChoosing(i)}><DishPhoto item={i} category={catName(i)} />{i.name}<span>{rupees(marked(priceOf(i), markup))}</span></button>)}</div></section>}
    <div className="filters">
      <button type="button" aria-pressed={veg} onClick={() => setVeg(!veg)}>{t.veg}</button>
      <button type="button" aria-pressed={onlySaved} onClick={() => setOnlySaved(!onlySaved)}><Heart aria-hidden="true" />{t.saved}</button>
      <select aria-label={t.sort} value={sort} onChange={(e) => setSort(e.target.value)}><option value="">{t.sortMenu}</option><option value="low">{t.sortLow}</option><option value="high">{t.sortHigh}</option></select>
    </div>
    {!filled.length && <Empty>{!d.items.length ? t.noMenu : onlySaved && !hearts.length ? t.noSaved : t.noMatch}</Empty>}
    {filled.map((g) => <section className="course" key={g._id}><h2>{g.name}</h2><div>{g.list.map((i) => <DishRow key={i._id} item={i} category={catName(i)} markup={markup} plain={plain} t={t} count={countOf(i)} saved={hearts.includes(i._id)} onOpen={() => setChoosing(i)} onAdd={() => tap(i)} onSave={() => heart(i._id)} />)}</div></section>)}
    <footer className="mute">{[o.address, o.phone, o.fssai && `FSSAI ${o.fssai}`].filter(Boolean).join(' · ')}</footer>
    {lines.length > 0 && <div className="guest-bar"><button type="button" onClick={() => setCart(true)}><ShoppingBag aria-hidden="true" /><span>{t.viewOrder} ({count})</span><strong>{rupees(sum.total)}</strong></button></div>}
    {choosing && <GuestChoose t={t} item={choosing} category={catName(choosing)} addons={d.addons} markup={markup} onAdd={add} onClose={() => setChoosing(null)} />}
    {cart && lines.length > 0 && <GuestDialog t={t} title={t.yourOrder} sub={atTable ? `${t.table} ${d.table}` : t[type]} onClose={() => setCart(false)}>
      <form className="form" onSubmit={place} onChange={(e) => { who.current[e.target.name] = e.target.type === 'checkbox' ? e.target.checked : e.target.value; }}>
        <div className="cart-lines">{lines.map((l) => <div className="cart-line" key={l.i}><Plate dish={onPlate(itemOf(l))} /><span><strong>{l.name} {l.variant}</strong><small className="mute">{[...l.addons.map((a) => a.name), l.note].filter(Boolean).join(', ')}</small>{l.out && <strong className="bad-text">{t.soldOut}</strong>}<span>{rupees(l.unitPrice * l.qty)}</span></span><Qty t={t} qty={l.qty} name={l.name} onChange={(n) => setQty(l.i, n)} /></div>)}</div>
        <label className="field"><span>{t.name}{atTable && ` (${t.optional})`}</span><input name="name" defaultValue={who.current.name} required={!atTable} autoComplete="name" /></label>
        <label className="field"><span>{atTable ? t.phonePoints : t.phone}</span><input name="phone" defaultValue={who.current.phone} type="tel" required={!atTable} autoComplete="tel" /></label>
        {type === 'delivery' && <label className="field"><span>{t.address}</span><textarea name="address" defaultValue={who.current.address} required rows="2" autoComplete="street-address" /></label>}
        {d.updates && !atTable && <label className="check"><input type="checkbox" name="updates" defaultChecked={who.current.updates} />{t.updates}</label>}
        <label className="check"><input type="checkbox" name="marketing" defaultChecked={who.current.marketing} />{t.offers}</label>
        <div className="end">
          <div className="sums-up">{sum.service + sum.packaging + sum.delivery > 0 && <div className="spread"><span>{type === 'dinein' ? t.service : t.packing}</span><span>{rupees(sum.service + sum.packaging + sum.delivery)}</span></div>}<div className="spread"><span>{t.tax}</span><span>{rupees(sum.tax)}</span></div></div>
          <div className="sum-row"><span>{t.total}</span><strong><Price paise={sum.total} /></strong></div>
          {error && <p className="bad-text" role="alert">{error}</p>}
          <button className="primary" disabled={busy} aria-busy={busy}>{t.place}</button>
          <p className="hint">{atTable ? t.payTable : type === 'pickup' ? t.payCollect : t.payReceive}</p>
        </div>
      </form>
    </GuestDialog>}
  </>;
}

export function Track() {
  const { token } = useParams();
  const [t, picker] = useText();
  const state = useData(`/public/track/${token}`);
  const [rating, setRating] = useState(0);
  const [comment, setComment] = useState('');
  const [error, setError] = useState('');
  const { reload } = state;
  useEffect(() => { const timer = setInterval(reload, 10000); return () => clearInterval(timer); }, [reload]);
  return <main className="guest"><GuestLoading state={state} t={t}>{(o) => {
    const dine = o.type === 'dinein';
    const live = o.lines.filter((l) => l.status !== 'void');
    const taken = live.filter((l) => l.status !== 'requested');
    const refused = o.status === 'cancelled' ? [] : o.lines.filter((l) => l.refused !== undefined);
    const again = dine && saved(localStorage, LAST);
    const cooked = taken.length > 0 && taken.every((l) => ['ready', 'served'].includes(l.status));
    const at = ['preparing', 'ready', 'dispatched', 'delivered'].indexOf(o.stage);
    const steps = [[t.received, true], [t.accepted, !o.needsAccept || taken.length > 0], [t.foodReady, cooked || (!o.needsAccept && at >= 1)], ...(o.type === 'delivery' ? [[t.onWay, at >= 2]] : []), dine ? (o.status === 'nocharge' ? [t.noCharge, true] : [t.paid, ['paid', 'refunded'].includes(o.status)]) : [o.type === 'pickup' ? t.collected : t.delivered, at >= 3]];
    const now = steps.findLastIndex(([, done]) => done);
    return <>
      <GuestHead title={o.outlet.name} sub={[o.tableName ? `${t.table} ${o.tableName}` : `${t.order} #${o.number}`, o.outlet.phone].filter(Boolean).join(' · ')}>{picker}</GuestHead>
      {state.error && <p className="note bad" role="alert">{t.offline}</p>}
      <div className="follow"><div>
      {refused.length > 0 && <div className="card hot" role="status"><h2>{t.refused}</h2>{refused.map((l) => <p key={l._id}>{l.qty} × {[l.name, l.variant].filter(Boolean).join(' ')}{l.refused && `: ${l.refused}`}</p>)}</div>}
      {o.status === 'cancelled' ? <><h2 className="title">{t.cancelled}</h2><p className="about">{o.cancelReason}</p></> : <ol className="steps">{steps.map(([l, done], i) => <li key={l} className={i === now ? 'done now' : done ? 'done' : ''}>{l}</li>)}</ol>}
      </div><div>
      <section className="card bill">{live.map((l) => <div className="spread" key={l._id}><span>{l.qty} × {l.name} {l.variant}{l.contains && <><br /><small className="mute">{l.contains.join(', ')}</small></>}{l.addons.length > 0 && <><br /><small className="mute">{l.addons.map((a) => a.name).join(', ')}</small></>}{l.status === 'requested' && taken.length > 0 && <><br /><small className="tag">{t.waiting}</small></>}</span><span>{rupees(l.unitPrice * l.qty)}</span></div>)}<div className="spread"><span>{t.charges}</span><span>{rupees(o.totals.total - o.totals.subtotal + o.totals.discount + o.totals.redeemed)}</span></div>{o.totals.discount + o.totals.redeemed > 0 && <div className="spread"><span>{t.discount}</span><span>−{rupees(o.totals.discount + o.totals.redeemed)}</span></div>}<div className="sum-row"><span>{t.total}</span><strong><Price paise={o.totals.total} /></strong></div>{o.invoiceNo && <p className="mute">{t.invoice} {o.invoiceNo}</p>}</section>
      {o.online && <PayOnlineCard token={token} total={o.totals.total} t={t} />}
      {o.pay && <PayByUpi pay={o.pay} name={o.outlet.name} t={t} />}
      {dine && ['open', 'billed'].includes(o.status) && <CallButtons base={`/public/track/${token}`} t={t} />}
      {o.status === 'paid' && !o.reviewed && <form className="card" onSubmit={async (e) => { e.preventDefault(); try { await post(`/public/track/${token}/feedback`, { rating, comment }); reload(); } catch (x) { setError(x.message); } }}><h2>{t.how}</h2><div className="row stars">{[1, 2, 3, 4, 5].map((n) => <button type="button" key={n} aria-pressed={rating === n} aria-label={`${n} ${t.outOf5}`} onClick={() => setRating(n)}>{n}</button>)}</div><label className="field"><span>{t.comment} ({t.optional})</span><textarea rows="2" maxLength={1000} value={comment} onChange={(e) => setComment(e.target.value)} /></label>{error && <p className="bad-text">{error}</p>}<button className="primary" disabled={!rating}>{t.sendReview}</button></form>}
      {o.reviewed && <p className="about">{t.thanks}</p>}
      {again?.track === token && o.status === 'open' && <Link className="button" to={again.path}>{t.orderMore}</Link>}
      </div></div>
    </>;
  }}</GuestLoading></main>;
}
