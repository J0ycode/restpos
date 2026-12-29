import { useEffect, useMemo, useRef, useState } from 'react';
import { useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { computeTotals, lastRound, lineOff, marked, priceLine, quickAdd } from '../../../shared/billing.js';
import { get, isOffline, patch, post, queueSale, useData } from '../api.js';
import { waLink } from './guest/links.js';
import { PayOnline } from './PayOnline.jsx';
import { Bill, Kots, newTickets, offlineTicket, partNames, qrImage, upiLink } from '../print.jsx';
import { Ask, Diet, Empty, orderName, rupees, toPaise, TYPES, useAct, useApp } from '../ui.jsx';
import { addDraft, Choose, minusDraft, needsChoice, Stepper, toChoices } from './Choose.jsx';
import { HeldDialog, KeysDialog, More, MoveDialog, Pay, SplitDialog } from './SellDialogs.jsx';
import '../till.css';

const STATE = { requested: 'Waiting', new: 'On hold', queued: 'Sent', preparing: 'Cooking', ready: 'Ready', served: 'Served', void: 'Removed' };
const offLabel = (l) => (l.off?.kind === 'free' ? 'Complimentary' : `Discount −${rupees(lineOff(l))}`);

// Items not sent yet, kept for each table or order while staff look at another screen.
const parked = new Map();
// What was in a send whose reply never came, by its id.
const tries = new Map();
// Orders as they were before a change whose reply never came. Its kitchen ticket may still have to print.
const owed = new Map();

export default function Sell() {
  const { outlet, toast, may, print, connections = {} } = useApp();
  const nav = useNavigate();
  const { state: seated } = useLocation();
  const [params] = useSearchParams();
  const orderId = params.get('order');
  const items = useData('/items');
  const cats = useData('/categories');
  const addons = useData('/addons');
  const tables = useData('/tables');
  const loaded = useData(orderId ? `/orders/${orderId}` : null);
  const order = orderId ? loaded.data : null;
  const active = useData('/orders');
  const favs = useData('/favourites');
  const hours = useData('/menu-schedules/open');
  const { reload: checkHours } = hours;
  useEffect(() => {
    const timer = setInterval(checkHours, 60000);
    return () => clearInterval(timer);
  }, [checkHours]);
  // Without a connection the serving hours may be out of date, so show the whole menu.
  const offHours = (!hours.error && hours.data?.closed) || [];
  const [draft, setDraft] = useState([]);
  const [type, setType] = useState(params.get('table') ? 'dinein' : 'pickup');
  const [tableId, setTableId] = useState(params.get('table') || '');
  const [guest, setGuest] = useState(null);
  const [cat, setCat] = useState('');
  const [q, setQ] = useState('');
  const [open, setOpen] = useState(null);
  const [choosing, setChoosing] = useState(null);
  const [mobile, setMobile] = useState(false);
  const [clientId, setClientId] = useState(() => crypto.randomUUID());
  const [act, busy] = useAct();
  const [covers, setCovers] = useState(1);
  const search = useRef();
  const grid = useRef();
  const opener = useRef();

  const key = params.toString();
  const reset = () => { setType('pickup'); setTableId(''); setDraft([]); setCovers(1); setGuest(null); setClientId(crypto.randomUUID()); setOpen(null); setMobile(false); };
  useEffect(() => {
    const kept = parked.get(key);
    reset();
    setTableId(params.get('table') || '');
    setType(params.get('table') ? 'dinein' : 'pickup');
    // A booking being seated brings its guest along.
    if (seated?.guest) { setGuest(seated.guest); setCovers(seated.covers); }
    if (!kept) return;
    setDraft(kept.draft); setType(kept.type); setTableId(kept.tableId); setGuest(kept.guest); setCovers(kept.covers); setClientId(kept.clientId);
    toast('These items are not sent yet');
  }, [key]);
  useEffect(() => {
    if (draft.length) parked.set(key, { draft, type, tableId, guest, covers, clientId });
    else parked.delete(key);
  }, [key, draft, type, tableId, guest, covers, clientId]);
  const ready = !orderId || !!order;
  useEffect(() => {
    // On a touch screen this would open the on-screen keyboard, so only do it where there is a mouse.
    if (ready && window.matchMedia('(pointer: fine)').matches) search.current?.focus();
  }, [ready, clientId]);

  const kind = order?.type || type;
  const markup = outlet.markup?.[kind] || 0;
  // Prices can change with the order type, so price the draft again each time.
  const lines = useMemo(() => draft.map((l) => {
    const item = items.data?.find((i) => i._id === l.choice.itemId);
    try { return { ...l, ...priceLine(item, { ...l.choice, qty: l.qty }, addons.data || [], markup) }; } catch { return l; }
  }), [draft, items.data, addons.data, markup]);
  const base = order || { type, servicePct: outlet.servicePct, packaging: type === 'dinein' ? 0 : outlet.packagingFee, delivery: type === 'delivery' ? outlet.deliveryFee : 0, taxInclusive: outlet.taxInclusive, defaultTaxRate: outlet.defaultTaxRate };
  const totals = computeTotals({ ...base, discount: order?.discount?.value ? order.discount : null, redeemValue: (order?.redeemPoints || 0) * (order?.pointValue || 0), lines: [...(order?.lines || []), ...(!order || order.status === 'open' ? lines : [])] });

  const editable = !order || order.status === 'open';
  const cashier = may('manager', 'cashier');
  const typed = quickAdd(q);
  const find = typed.text.toLowerCase();
  // A combo is sold out when any dish in it is.
  const all = (items.data || []).filter((i) => !offHours.includes(i.categoryId)).map((i) => (i.combo?.some((p) => !items.data.find((x) => x._id === p.itemId)?.available) ? { ...i, available: false } : i));
  const best = (favs.data || []).map((id) => all.find((i) => i._id === id)).filter(Boolean);
  const shown = find ? all.filter((i) => `${i.name} ${i.code}`.toLowerCase().includes(find)) : cat === 'best' ? best : all.filter((i) => !cat || i.categoryId === cat);
  const add = (line) => setDraft((d) => addDraft(d, line));
  /** A slip like 400 for 40 is caught here, before anything is cooked or charged. */
  const checkBig = () => {
    const big = draft.filter((l) => l.qty > 50).map((l) => `${l.qty} × ${l.name}`);
    if (big.length && !window.confirm(`Send ${big.join(', ')}?`)) throw new Error('Nothing was sent. Check the quantity.');
  };
  const tap = (item, qty = 1) => {
    if (needsChoice(item)) {
      opener.current = document.activeElement;
      setChoosing({ item, qty });
      return;
    }
    const choice = { itemId: item._id, addons: [], qty };
    add({ ...priceLine(item, choice, addons.data || [], markup), choice });
  };
  const doneChoosing = () => { setChoosing(null); opener.current?.focus(); };
  const enter = () => {
    if (!find || !editable) return;
    const item = all.find((i) => i.code?.toLowerCase() === find) || shown[0];
    if (!item) toast(`No dish matches “${typed.text}”`, true);
    else if (!item.available) toast(`${item.name} is sold out`, true);
    else { tap(item, typed.qty); setQ(''); }
  };
  /** Arrow keys move real focus over the dishes, so Enter and screen readers work as usual. */
  const walk = (e) => {
    const goods = [...grid.current.querySelectorAll('button:not(:disabled)')];
    const at = goods.indexOf(document.activeElement);
    if (at < 0 || !goods.length) return;
    const near = (list) => list.reduce((a, b) => (!a || Math.abs(b.offsetLeft - goods[at].offsetLeft) < Math.abs(a.offsetLeft - goods[at].offsetLeft) ? b : a), null);
    const row = (step) => {
      const rest = goods.filter((b) => (b.offsetTop - goods[at].offsetTop) * step > 0);
      const top = rest.length && (step > 0 ? rest[0] : rest.at(-1)).offsetTop;
      return near(rest.filter((b) => b.offsetTop === top));
    };
    const to = { ArrowRight: () => goods[at + 1], ArrowLeft: () => goods[at - 1], ArrowDown: () => row(1), ArrowUp: () => row(-1) || search.current }[e.key];
    if (!to) return;
    e.preventDefault();
    to()?.focus();
  };
  const body = (more) => {
    if (type === 'dinein' && !tableId) throw new Error('Choose a table');
    return { type, tableId: type === 'dinein' ? tableId : null, customer: guest?.phone ? guest : null, lines: toChoices(draft), clientId, ...(type === 'dinein' ? { covers } : {}), ...more };
  };
  // Stations with their own network printer get each ticket from the server.
  const direct = (outlet.printers || []).map((p) => p.use);
  const printKot = async (o, repeat) => {
    const kotNo = Math.max(0, ...o.lines.map((l) => l.kotNo || 0));
    const stations = o.lines.filter((l) => l.kotNo === kotNo && l.status !== 'void').flatMap((l) => (l.parts?.length ? l.parts : [l])).map((l) => l.station).filter(Boolean);
    if (!stations.length) return;
    if (repeat && stations.some((s) => direct.includes(s))) await act(() => post(`/orders/${o._id}/print-kot`, { kotNo }), 'Sent to the kitchen printer');
    if (stations.every((s) => direct.includes(s))) return;
    // The kitchen still needs its ticket if this check cannot be made.
    const { again } = await post(`/orders/${o._id}/kot-print`, { kotNo }).catch(() => ({ again: false }));
    print(<Kots order={o} kotNo={kotNo} copy={again} skip={direct} />);
  };
  const printBill = async (o, copy) => {
    if (direct.includes('*bills')) {
      await post(`/orders/${o._id}/print-bill`, { copy }).catch((e) => toast(`The bill did not print. ${e.message}`, true));
      return;
    }
    const qr = outlet.upiId && o.status === 'billed' ? await qrImage(upiLink(outlet, o.totals.total, o.invoiceNo)) : null;
    print(<Bill order={o} outlet={outlet} qr={qr} copy={copy} />);
  };
  /** This till prints what a change sent to the kitchen, whichever button sent it. */
  const ticket = async (before, after) => {
    const kots = await newTickets(owed.get(after._id) || before, after, outlet);
    owed.delete(after._id);
    if (kots) print(kots);
  };
  /** Runs a change to the open order. When its reply is lost, the order is remembered until its ticket is out. */
  const change = async (fn) => {
    try {
      return await fn();
    } catch (e) {
      if (isOffline(e) && order && !owed.has(order._id)) {
        owed.set(order._id, order);
        loaded.reload();
      }
      throw e;
    }
  };
  // The change did arrive after all, so print what it sent.
  useEffect(() => {
    const before = order && owed.get(order._id);
    if (before && order.lines.some((l) => l.kotNo && !before.lines.some((x) => x.kotNo === l.kotNo))) ticket(before, order);
  }, [order]);
  /** An earlier try did arrive, but its reply was lost and the items changed since. Show what arrived and keep only the rest. */
  const carryOn = async (e) => {
    if (e.status !== 412) {
      // The server refused it, so nothing of this try is on the order.
      if (!isOffline(e)) tries.delete(clientId);
      throw e;
    }
    const got = order || (await get('/orders')).find((x) => x.clientId === clientId);
    if (!got) throw e;
    if (!order) await ticket(null, got);
    const rest = minusDraft(draft, tries.get(clientId) || []);
    tries.delete(clientId);
    const next = crypto.randomUUID();
    if (order) {
      setDraft(rest);
      setClientId(next);
      loaded.reload();
    } else {
      if (rest.length) parked.set(`order=${got._id}`, { draft: rest, type, tableId, guest, covers, clientId: next });
      setDraft([]);
      nav(`/sell?order=${got._id}`, { replace: true });
    }
    throw new Error('Part of this order had already reached the kitchen. Check the order, then send what is left.');
  };
  /** Save what is on the ticket and return the stored order. */
  const save = async (fire) => {
    if (fire) checkBig();
    let o = order;
    if (draft.length && !tries.has(clientId)) tries.set(clientId, draft);
    if (!order) {
      try {
        o = await post('/orders', body({ fire }));
      } catch (e) {
        // Someone else opened this table first. Carry the items over to their order.
        if (e.status === 412) await carryOn(e);
        if (!isOffline(e)) tries.delete(clientId);
        const theirs = e.status === 409 && type === 'dinein' && (await get('/orders')).find((x) => x.tableId === tableId && x.status === 'open');
        if (!theirs) throw e;
        parked.set(`order=${theirs._id}`, { draft, type, tableId, guest, covers, clientId: crypto.randomUUID() });
        setDraft([]);
        nav(`/sell?order=${theirs._id}`, { replace: true });
        throw new Error('This table was just opened by someone else. Your items are on that order now. Check them and send again.');
      }
    }
    else if (draft.length) o = await post(`/orders/${order._id}/lines`, { lines: toChoices(draft), fire, key: clientId }).catch(carryOn);
    else if (fire) o = await post(`/orders/${order._id}/fire`);
    tries.delete(clientId);
    setDraft([]);
    if (!order) nav(`/sell?order=${o._id}`, { replace: true });
    else {
      setClientId(crypto.randomUUID());
      loaded.reload();
    }
    if (fire) await ticket(order, o);
    return o;
  };
  const send = () => act(async () => {
    const o = await change(() => save(true));
    if (o.type === 'dinein') nav('/floor');
  }, 'Sent to the kitchen');
  const hold = () => act(async () => { await save(false); setOpen(null); nav('/sell'); }, 'Order on hold');
  const repeat = () => {
    const missed = [];
    let next = draft;
    for (const { name, choice } of lastRound(order.lines)) {
      const item = items.data?.find((i) => i._id === choice.itemId);
      try {
        if (!item?.available) throw new Error('Sold out');
        next = addDraft(next, { ...priceLine(item, choice, addons.data || [], markup), choice });
      } catch { missed.push(name); }
    }
    setDraft(next);
    setOpen(null);
    toast(missed.length ? `Not available now: ${missed.join(', ')}` : 'Last round added. Send it when you are ready.', missed.length > 0);
  };
  const onWhatsApp = (o) => {
    if (connections.whatsapp) return act(async () => { await post(`/orders/${o._id}/whatsapp`); setOpen(null); }, 'Bill sent on WhatsApp');
    window.open(waLink(o.customer.phone, `Your bill ${o.invoiceNo} from ${outlet.name} is ${rupees(o.totals.total)}. See it here: ${window.location.origin}/track/${o.trackToken}`), '_blank', 'noopener');
    return setOpen(null);
  };
  const recall = (o) => {
    setOpen(null);
    nav(`/sell?order=${o._id}`);
  };
  const onOrder = (fn, done) => act(async () => { const o = order && !draft.length ? order : await save(false); await fn(o); setOpen(null); loaded.reload(); }, done);
  const bill = () => act(() => change(async () => { const o = draft.length || !order ? await save(true) : order; const b = await post(`/orders/${o._id}/bill`); loaded.reload(); await ticket(o, b); await printBill(b); }));

  const pay = async (payments, tip) => {
    const total = totals.total;
    if (order) {
      const [o, paid] = await change(async () => {
        const saved = draft.length ? await save(true) : order;
        return [saved, await post(`/orders/${saved._id}/settle`, { payments, tip })];
      });
      toast(`Paid ${rupees(paid.totals.total)}`);
      await ticket(o, paid);
      await printBill(paid);
      nav(paid.type === 'dinein' ? '/floor' : '/sell');
      return;
    }
    checkBig();
    const sale = body({ fire: true, payments, tip });
    if (!tries.has(clientId)) tries.set(clientId, draft);
    try {
      const paid = await post('/orders', sale);
      toast(`Paid ${rupees(paid.totals.total)}`);
      await ticket(null, paid);
      await printBill(paid);
    } catch (e) {
      if (!isOffline(e)) await carryOn(e);
      if (type === 'dinein') throw new Error('Table orders need a connection. Ring it up as pickup instead.');
      const slip = clientId.slice(0, 8).toUpperCase();
      // Nothing else can tell the kitchen now, so this till always prints the ticket.
      const kot = offlineTicket({ lines, items: items.data || [], type, slip });
      queueSale({ ...sale, paperTicket: !!kot }, total);
      toast(kot ? 'Saved on this till. Take the printed ticket to the kitchen.' : 'Saved on this till. It will be sent when you are back online.', false, 10000);
      if (kot) print(kot);
      print(<Bill slip={slip} outlet={outlet} order={{ ...base, lines, totals, payments, tips: tip ? [tip] : [], customer: guest }} />);
    }
    tries.delete(clientId);
    reset();
  };

  const has = lines.length > 0 || order?.lines.some((l) => l.status !== 'void');
  const unsent = draft.length > 0 || order?.lines.some((l) => l.status === 'new');
  const calm = editable && !order?.needsAccept;
  const billed = order?.status === 'billed';
  const canSend = calm && unsent && !busy;
  const canBill = cashier && has && !busy && (calm || billed);
  const reprint = () => act(async () => { await post(`/orders/${order._id}/reprint`); await printBill(order, true); });
  useEffect(() => {
    const keys = {
      F2: () => { setMobile(false); search.current?.focus(); search.current?.select(); },
      F4: () => canSend && send(),
      F8: () => canBill && (billed ? reprint() : bill()),
      F9: () => canBill && setOpen('pay'),
      '?': () => setOpen('keys'),
    };
    const on = (e) => {
      if (!keys[e.key] || e.ctrlKey || e.altKey || e.metaKey || document.querySelector('dialog[open]')) return;
      const typing = e.target.closest?.('input, textarea, select') && !(e.target === search.current && !e.target.value);
      if (e.key === '?' && typing) return;
      e.preventDefault();
      if (!e.repeat) keys[e.key]();
    };
    window.addEventListener('keydown', on);
    return () => window.removeEventListener('keydown', on);
  });

  if (orderId && !order) return <Empty>{loaded.error?.message || 'Loading…'}</Empty>;
  const customer = order?.customer?.phone ? order.customer : guest;
  const held = (active.data || []).filter((o) => o.status === 'open' && o._id !== orderId && o.lines.some((l) => l.status === 'new'));
  const guests = order?.covers || covers;
  const itemOff = totals.itemOff || 0;
  const closed = order && ['paid', 'refunded', 'cancelled', 'nocharge'].includes(order.status);
  const custFields = [{ name: 'phone', label: 'Phone', type: 'tel', required: true }, { name: 'name', label: 'Name' }, { name: 'address', label: 'Address', type: 'area' }];

  return (
    <div role="main" className={mobile ? 'pos ticketed' : 'pos'}>
      <div className="cats"><button type="button" aria-pressed={!cat} onClick={() => setCat('')}>All</button><button type="button" aria-pressed={cat === 'best'} onClick={() => { setCat('best'); setQ(''); }}>Favourites</button>{cats.data?.filter((c) => !offHours.includes(c._id)).map((c) => <button type="button" key={c._id} aria-pressed={cat === c._id} onClick={() => { setCat(c._id); setQ(''); }}>{c.name}</button>)}</div>
      <div className="goods">
        <div className="till-bar">
          <input ref={search} type="search" placeholder="Name or code, or 3*code" aria-label="Search the menu" value={q} onChange={(e) => setQ(e.target.value)} onKeyDown={(e) => {
            if (e.key === 'Enter') enter();
            if (e.key === 'ArrowDown') { e.preventDefault(); grid.current.querySelector('button:not(:disabled)')?.focus(); }
          }} />
          <button type="button" onClick={() => setOpen('held')}>Held{held.length > 0 && ` (${held.length})`}</button>
          <button type="button" className="keys-button" aria-label="Keyboard shortcuts" onClick={() => setOpen('keys')}>?</button>
        </div>
        <div className="grid" ref={grid} onKeyDown={walk}>{shown.map((i) => <button type="button" key={i._id} className={i.available ? 'good' : 'good out'} disabled={!i.available || !editable} onClick={() => { tap(i, typed.qty); if (typed.qty > 1) setQ(''); }}><span><Diet diet={i.diet} />{i.name}</span><span>{i.available ? rupees(marked(i.variants?.[0]?.price ?? i.price, markup)) : 'Sold out'}</span></button>)}</div>
        {items.data && !shown.length && <Empty>{find || cat !== 'best' ? 'No dish matches.' : favs.error?.message || (favs.data ? 'Your best sellers will show here after a few orders.' : 'Loading…')}</Empty>}
      </div>
      <button type="button" className="primary show-ticket" onClick={() => setMobile(true)}><span>View order</span><span>{rupees(totals.total)}</span></button>

      <aside className="ticket" aria-label="Order">
        <header>
          <div className="spread"><h2>{order ? `${TYPES[order.type]} ${orderName(order)}` : 'New order'}</h2><span className="row">{order && <span className="tag">{order.status === 'nocharge' ? 'no charge' : order.status}</span>}{mobile && <button type="button" onClick={() => setMobile(false)}>Menu</button>}</span></div>
          {!order && <div className="seg">{Object.entries(TYPES).map(([k, l]) => <button type="button" key={k} aria-pressed={type === k} onClick={() => setType(k)}>{l}</button>)}</div>}
          {!order && type === 'dinein' && <select aria-label="Table" value={tableId} onChange={(e) => setTableId(e.target.value)}><option value="">Choose a table</option>{tables.data?.map((t) => <option key={t._id} value={t._id}>{t.name} · {t.area}{active.data?.some((o) => o.tableId === t._id && ['open', 'billed'].includes(o.status)) && ' · occupied'}</option>)}</select>}
          {editable && <button type="button" onClick={() => setOpen('customer')}>{customer?.phone ? `${customer.name || 'Guest'} · ${customer.phone}` : 'Add customer'}</button>}
          {editable && kind === 'dinein' && <button type="button" onClick={() => setOpen('covers')}>{guests} {guests === 1 ? 'guest' : 'guests'}</button>}
          {order?.noCharge?.kind && <p className="mute">{{ staff: 'Staff meal', plan: 'Meal plan' }[order.noCharge.kind] || 'Guest of the house'}: {order.noCharge.reason}{order.noCharge.kind !== 'plan' && ` (${order.noCharge.by})`}</p>}
        </header>
        <div className="lines">
          {!has && <Empty>Tap a dish to add it.</Empty>}
          {order?.lines.map((l) => (
            <div key={l._id} className={l.status === 'void' ? 'line void' : 'line'}><span>{l.qty} × {l.name} {l.variant}{l.parts?.length > 0 && <small>{partNames(l)}</small>}<small>{[...l.addons.map((a) => a.name), l.note].filter(Boolean).join(', ')}</small><small>{STATE[l.status]}{l.voidReason && `: ${l.voidReason}`}</small>{l.off?.kind && l.status !== 'void' && <small>{offLabel(l)}: {l.off.reason}</small>}</span>
              <span>{rupees(l.unitPrice * l.qty)}{editable && l.status !== 'void' && <><br />{may('manager') && l.status !== 'requested' && <button type="button" className="ghost" onClick={() => setOpen({ off: l })}>Discount</button>}{(l.status === 'new' || may('manager')) && <button type="button" className="ghost bad-text" onClick={() => setOpen({ void: l })}>Remove</button>}</>}</span></div>
          ))}
          {order && !editable && lines.length > 0 && <div className="card hot"><p>These items were not sent, and they are not on the bill. Ask a manager to reopen the bill to add them.</p><button type="button" onClick={() => setDraft([])}>Clear them</button></div>}
          {lines.map((l, i) => <div className="line" key={i}><span>{l.name} {l.variant}<small>{[...l.addons.map((a) => a.name), l.note].filter(Boolean).join(', ')}</small></span><span>{rupees(l.unitPrice * l.qty)}</span><Stepper qty={l.qty} name={l.name} onChange={(n) => setDraft((d) => (n < 1 ? d.filter((_, j) => j !== i) : d.map((x, j) => (j === i ? { ...x, qty: n } : x))))} />{may('manager') && <button type="button" className="ghost" onClick={() => setOpen({ off: l, draftAt: i })}>Discount</button>}</div>)}
        </div>
        <div className="sums">
          <div className="spread"><span>Subtotal</span><span>{rupees(totals.subtotal)}</span></div>
          {itemOff > 0 && <div className="spread"><span>Item discounts</span><span>−{rupees(itemOff)}</span></div>}
          {totals.discount > itemOff && <div className="spread"><span>Discount {order?.discount?.code}</span><span>−{rupees(totals.discount - itemOff)}</span></div>}
          {totals.waived > 0 && <div className="spread"><span>No charge</span><span>−{rupees(totals.waived)}</span></div>}
          {totals.redeemed > 0 && <div className="spread"><span>Points</span><span>−{rupees(totals.redeemed)}</span></div>}
          {totals.service + totals.packaging + totals.delivery > 0 && <div className="spread"><span>Charges</span><span>{rupees(totals.service + totals.packaging + totals.delivery)}</span></div>}
          <div className="spread"><span>Tax</span><span>{rupees(totals.tax)}</span></div>
          <div className="spread total"><span>Total</span><span>{rupees(totals.total)}</span></div>
          {order?.refunds?.map((t, i) => <div className="spread" key={`r${i}`}><span>Refunded by {t.mode}</span><span>−{rupees(t.amount)}</span></div>)}
          {order?.tips?.map((t, i) => <div className="spread" key={i}><span>Tip by {t.mode}</span><span>{rupees(t.amount)}</span></div>)}
        </div>
        <div className="acts">
          {order?.needsAccept && <><button type="button" className="primary" disabled={busy} onClick={() => act(async () => { await ticket(order, await change(() => post(`/orders/${order._id}/accept`))); loaded.reload(); }, 'Accepted')}>Accept items</button><button type="button" className="danger" onClick={() => setOpen('reject')}>Reject</button></>}
          {calm && <>
            <button type="button" className="primary full" disabled={!canSend} onClick={send}>Send to kitchen</button>
            {cashier && <button type="button" disabled={busy || !has} onClick={bill}>Print bill</button>}
            {cashier && <button type="button" disabled={busy || !has} onClick={() => setOpen('pay')}>Pay</button>}
          </>}
          {billed && cashier && <><button type="button" className="primary" onClick={() => setOpen('pay')}>Pay</button><button type="button" onClick={reprint}>Print again</button></>}
          {closed && order.status !== 'cancelled' && <button type="button" onClick={reprint}>Print bill</button>}
          {!(closed && order.status === 'cancelled') && (order || has) && <button type="button" className={cashier && editable ? 'full' : ''} onClick={() => setOpen('more')}>More</button>}
        </div>
      </aside>

      {choosing && <Choose item={choosing.item} start={choosing.qty} addons={addons.data || []} markup={markup} onAdd={(line) => { add(line); doneChoosing(); }} onClose={doneChoosing} />}
      {open === 'keys' && <KeysDialog onClose={() => setOpen(null)} />}
      {open === 'held' && <HeldDialog orders={held} onPick={recall} onClose={() => setOpen(null)} />}
      {open === 'covers' && <Ask title="Guests at the table" value={{ covers: guests }} fields={[{ name: 'covers', label: 'How many', type: 'number', required: true }]} onClose={() => setOpen(null)} onSubmit={async (v) => {
        if (!Number.isInteger(v.covers) || v.covers < 1 || v.covers > 200) throw new Error('Enter 1 to 200 guests');
        if (!order) { setCovers(v.covers); return; }
        await patch(`/orders/${order._id}`, v);
        loaded.reload();
      }} />}
      {open?.off && <Ask title={`Discount ${open.off.name}`} submit="Apply" onClose={() => setOpen(null)} value={{ kind: open.off.off?.kind || 'free', value: open.off.off?.kind === 'flat' ? open.off.off.value / 100 : open.off.off?.value, qty: open.off.qty, reason: open.off.off?.reason }} fields={offFields(open.off)} onSubmit={async ({ value, ...v }) => {
        // A dish that is not saved yet has no id, so save first and take the matching line from the end.
        const o = draft.length ? await save(false) : order;
        const line = open.draftAt === undefined ? open.off : o.lines.at(open.draftAt - draft.length);
        await post(`/orders/${o._id}/lines/${line._id}/discount`, { ...v, ...(value === undefined ? {} : { value: v.kind === 'flat' ? toPaise(value) : value }) });
        loaded.reload();
      }} />}
      {open === 'pay' && <Pay total={totals.total} covers={guests} outlet={outlet} customer={customer} onClose={() => setOpen(null)} onPay={pay} />}
      {open === 'customer' && <Ask title="Customer" fields={custFields} value={customer || {}} onClose={() => setOpen(null)} onSubmit={async (v) => { if (order) { await patch(`/orders/${order._id}`, { customer: v }); loaded.reload(); } else setGuest(v); }} />}
      {open?.void && <Ask title={`Remove ${open.void.name}`} submit="Remove" onClose={() => setOpen(null)} value={{ qty: open.void.qty }} fields={[{ name: 'qty', label: 'How many', type: 'number', required: true }, { name: 'reason', label: 'Reason', required: true }]} onSubmit={async (v) => { await post(`/orders/${order._id}/lines/${open.void._id}/void`, v); loaded.reload(); }} />}
      {open === 'reject' && <Ask title="Reject items" submit="Reject" onClose={() => setOpen(null)} fields={[{ name: 'reason', label: 'Reason', required: true }]} onSubmit={async (v) => { await post(`/orders/${order._id}/reject`, v); loaded.reload(); }} />}
      {open === 'more' && <More {...{ order, editable, cashier, onOrder, printKot, setOpen, may, online: connections.pay, onWhatsApp: () => onWhatsApp(order) }} onHold={calm && unsent && hold} onRepeat={calm && order?.lines.some((l) => l.sentAt && l.status !== 'void') && repeat} />}
      {['move', 'merge'].includes(open) && <MoveDialog mode={open} order={order} tables={tables.data || []} onClose={() => setOpen(null)} onDone={() => { setOpen(null); loaded.reload(); }} />}
      {open === 'online' && order && <PayOnline order={order} onClose={() => { setOpen(null); if (order.status === 'paid') nav(order.type === 'dinein' ? '/floor' : '/sell'); }} />}
      {open === 'split' && <SplitDialog order={order} onClose={() => setOpen(null)} onDone={() => { setOpen(null); loaded.reload(); }} />}
      {ASKS[open] && <Ask {...ASKS[open]} fields={open === 'refund' && order?.payments?.some((p) => p.gateway) ? ASKS.refund.fields.map((f) => (f.name === 'mode' ? { ...f, options: [['gateway', 'Back to the online payment'], ...f.options] } : f)) : ASKS[open].fields} value={open === 'charges' ? { packaging: base.packaging, delivery: base.delivery } : ASKS[open].value} onClose={() => setOpen(null)} onSubmit={async (v) => {
        const o = order && !draft.length ? order : await save(false);
        const after = await change(() => ASKS[open].run(o, v));
        if (after?.lines) await ticket(o, after);
        loaded.reload();
      }} />}
    </div>
  );
}

const reason = { name: 'reason', label: 'Reason', required: true };
const offFields = (l) => [
  { name: 'kind', label: 'Type', type: 'select', required: true, options: [['free', 'Complimentary'], ['percent', 'Percent off'], ['flat', 'Rupees off each'], ...(l.off?.kind ? [['none', 'Remove the discount']] : [])] },
  { name: 'value', label: 'Amount', type: 'number', required: true, show: (v) => ['percent', 'flat'].includes(v.kind) },
  { name: 'qty', label: 'How many of them', type: 'number', required: true }, { ...reason, show: (v) => v.kind !== 'none' },
];
const ASKS = {
  discount: {
    title: 'Discount', submit: 'Apply', value: { kind: 'percent' },
    fields: [{ name: 'kind', label: 'Type', type: 'select', required: true, options: [['percent', 'Percent'], ['flat', 'Rupees']] }, { name: 'value', label: 'Amount', type: 'number', required: true, hint: 'Enter 0 to remove the discount' }, { name: 'reason', label: 'Reason' }],
    run: (o, v) => patch(`/orders/${o._id}`, { discount: { ...v, value: v.kind === 'flat' ? toPaise(v.value) : v.value } }),
  },
  coupon: { title: 'Coupon', submit: 'Apply', fields: [{ name: 'couponCode', label: 'Code', required: true }], run: (o, v) => patch(`/orders/${o._id}`, v) },
  points: { title: 'Use points', submit: 'Apply', fields: [{ name: 'redeemPoints', label: 'Points to use', type: 'number', required: true }], run: (o, v) => patch(`/orders/${o._id}`, v) },
  charges: { title: 'Packing and delivery', fields: [{ name: 'packaging', label: 'Packing', type: 'money' }, { name: 'delivery', label: 'Delivery', type: 'money' }], run: (o, v) => patch(`/orders/${o._id}`, v) },
  nocharge: { title: 'No charge', submit: 'Close without charge', value: { kind: 'staff' }, fields: [{ name: 'kind', label: 'For', type: 'select', required: true, options: [['staff', 'Staff meal'], ['guest', 'Guest of the house']], hint: 'This closes the order and cannot be undone. Stock is still used.' }, reason], run: (o, v) => post(`/orders/${o._id}/no-charge`, v) },
  cancel: { title: 'Cancel order', submit: 'Cancel order', fields: [reason], run: (o, v) => post(`/orders/${o._id}/cancel`, v) },
  refund: { title: 'Refund', submit: 'Refund', fields: [{ name: 'amount', label: 'Amount', type: 'money', required: true }, { name: 'mode', label: 'Paid back by', type: 'select', required: true, options: [['cash', 'Cash'], ['upi', 'UPI'], ['card', 'Card'], ['online', 'Online']] }, reason], run: (o, v) => post(`/orders/${o._id}/refund`, v) },
};
