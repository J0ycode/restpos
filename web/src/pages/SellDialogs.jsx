import { useEffect, useState } from 'react';
import { equalParts } from '../../../shared/billing.js';
import { patch, post, useData } from '../api.js';
import { qrImage, upiLink } from '../print.jsx';
import { clock, Dialog, Empty, orderName, rupees, toPaise, TYPES, useAct } from '../ui.jsx';
import { Stepper } from './Choose.jsx';

const MODES = [['cash', 'Cash'], ['upi', 'UPI'], ['card', 'Card'], ['due', 'Credit']];

export function Pay({ total, covers, outlet, customer, onPay, onClose }) {
  const [rows, setRows] = useState([{ mode: 'cash', amount: String(total / 100) }]);
  const [given, setGiven] = useState('');
  const [qr, setQr] = useState('');
  const [codeFor, setCodeFor] = useState(0);
  const [people, setPeople] = useState(String(covers > 1 ? Math.min(covers, 20) : 2));
  const [tip, setTip] = useState('');
  const [tipMode, setTipMode] = useState('');
  const [act, busy] = useAct();
  const paise = rows.map((r) => ({ mode: r.mode, amount: toPaise(r.amount) }));
  const left = total - paise.reduce((a, r) => a + r.amount, 0);
  const tipBy = tipMode || (rows[0].mode === 'due' ? 'cash' : rows[0].mode);
  const tipPaise = Math.max(0, toPaise(tip));
  // Each UPI payer scans a code for their own share. A UPI tip is added to the first one.
  const scans = paise.flatMap((r, i) => (r.mode === 'upi' && r.amount > 0 ? [i] : []));
  const code = scans.includes(codeFor) ? codeFor : scans[0];
  const upi = (paise[code]?.amount || 0) + (tipBy === 'upi' && code === scans[0] ? tipPaise : 0);
  const cash = paise.filter((r) => r.mode === 'cash').reduce((a, r) => a + r.amount, 0) + (tipBy === 'cash' ? tipPaise : 0);
  const n = Number(people);
  useEffect(() => {
    let live = true;
    if (upi && outlet.upiId) qrImage(upiLink(outlet, upi, 'Restaurant bill')).then((x) => live && setQr(x));
    else setQr('');
    return () => { live = false; };
  }, [upi, outlet]);
  const set = (i, k, v) => setRows((rs) => rs.map((r, j) => (j === i ? { ...r, [k]: v } : r)));
  const change = toPaise(given) - cash;
  const drawer = useData(cash > 0 ? '/register' : null);
  return (
    <Dialog title={`Pay ${rupees(total)}`} onClose={onClose}>
      {rows.map((r, i) => (
        <div key={i} className={rows.length > 1 ? 'part' : 'form'}><div className="seg" role="group" aria-label={rows.length > 1 ? `Payment ${i + 1}` : 'Payment'}>{MODES.filter(([m]) => m !== 'due' || customer?.phone).map(([m, l]) => <button type="button" key={m} aria-pressed={r.mode === m} onClick={() => set(i, 'mode', m)}>{l}</button>)}</div>
          {rows.length > 1 && <><input type="number" step="0.01" min="0" aria-label={`Amount of payment ${i + 1}`} value={r.amount} onChange={(e) => set(i, 'amount', e.target.value)} /><button type="button" onClick={() => setRows((rs) => (rs.length === 2 ? [{ ...rs[1 - i], amount: String(total / 100) }] : rs.filter((_, j) => j !== i)))}>Remove</button></>}</div>
      ))}
      <button type="button" onClick={() => setRows((rs) => [...rs, { mode: 'upi', amount: String(Math.max(left, 0) / 100) }])}>Split between payments</button>
      <div className="pair-fields">
        <label className="field"><span>People sharing</span><input type="number" min="2" max="20" value={people} onChange={(e) => setPeople(e.target.value)} /></label>
        <button type="button" disabled={!total || !Number.isInteger(n) || n < 2 || n > 20} onClick={() => setRows((rs) => equalParts(total, n).map((a, i) => ({ mode: rs[i]?.mode || rs[0].mode, amount: String(a / 100) })))}>Split equally</button>
      </div>
      <div className="pair-fields">
        <label className="field"><span>Tip (optional) ₹</span><input type="number" min="0" step="0.01" value={tip} onChange={(e) => setTip(e.target.value)} /></label>
        <label className="field"><span>Tip paid by</span><select value={tipBy} onChange={(e) => setTipMode(e.target.value)}>{MODES.filter(([m]) => m !== 'due').map(([m, l]) => <option key={m} value={m}>{l}</option>)}</select></label>
      </div>
      {cash > 0 && <label className="field"><span>Cash received (optional) ₹</span><input type="number" min="0" value={given} onChange={(e) => setGiven(e.target.value)} />{given && <strong>{change >= 0 ? `Give back ${rupees(change)}` : `${rupees(-change)} short`}</strong>}</label>}
      {qr && scans.length > 1 && <div className="row" role="group" aria-label="Show the code for">{scans.map((i) => <button type="button" key={i} aria-pressed={i === code} className={i === code ? 'primary' : ''} onClick={() => setCodeFor(i)}>Payment {i + 1}</button>)}</div>}
      {qr && <><img className="pay-qr" src={qr} alt={`UPI payment code for ${rupees(upi)}`} /><p className="mute">This code asks for {rupees(upi)}.</p><p className="mute">Check that the money has arrived before you confirm.</p></>}
      {cash > 0 && drawer.data && !drawer.data.current && <p className="bad-text">The cash drawer is closed, so this cash will not count in any shift. Open it under Cash.</p>}
      {left !== 0 && <p className="bad-text">{left > 0 ? `${rupees(left)} left to pay` : `${rupees(-left)} too much`}</p>}
      <button type="button" className="primary" disabled={busy || left !== 0 || (cash > 0 && given !== '' && change < 0)} onClick={() => act(() => onPay(paise.filter((p) => p.amount > 0).length ? paise.filter((p) => p.amount > 0) : [{ mode: 'cash', amount: 0 }], tipPaise ? { mode: tipBy, amount: tipPaise } : undefined))}>Confirm payment</button>
    </Dialog>
  );
}

const KEYS = [
  ['F2', 'Search the menu'], ['Enter', 'Add the first match, or the exact code'], ['3*code', 'Add 3 of a dish by its code'], ['Arrow keys', 'Move between dishes. Enter adds the one in focus'],
  ['F4', 'Send to the kitchen'], ['F8', 'Print the bill'], ['F9', 'Take payment'], ['Esc', 'Close a dialog'], ['?', 'Show this list'],
];
export const KeysDialog = ({ onClose }) => <Dialog title="Keyboard shortcuts" onClose={onClose}><dl className="keys">{KEYS.map(([k, what]) => [<dt key={k}><kbd>{k}</kbd></dt>, <dd key={what}>{what}</dd>])}</dl></Dialog>;

export function HeldDialog({ orders, onPick, onClose }) {
  return (
    <Dialog title="Held orders" onClose={onClose}>
      {!orders.length && <Empty>No orders on hold.</Empty>}
      {orders.map((o) => (
        <button type="button" className="held" key={o._id} onClick={() => onPick(o)}>
          <span>{TYPES[o.type]} {orderName(o)}{o.customer?.name && ` · ${o.customer.name}`}<small>{o.lines.filter((l) => l.status === 'new').map((l) => `${l.qty} × ${l.name}`).join(', ')}</small><small>{[clock(o.createdAt), o.staffName].filter(Boolean).join(' · ')}</small></span>
          <strong>{rupees(o.totals.total)}</strong>
        </button>
      ))}
    </Dialog>
  );
}

export function MoveDialog({ mode, order, tables, onClose, onDone }) {
  const orders = useData('/orders');
  const [act, busy] = useAct();
  const live = (orders.data || []).filter((o) => ['open', 'billed'].includes(o.status));
  const free = tables.filter((t) => !live.some((o) => o.tableId === t._id));
  const others = live.filter((o) => o._id !== order._id && o.status === 'open' && !o.needsAccept);
  const go = (path, body, done) => act(async () => { await post(`/orders/${order._id}/${path}`, body); onDone(); }, done);
  return (
    <Dialog title={mode === 'move' ? 'Move to a free table' : 'Merge another order into this one'} onClose={onClose}>
      <div className="grid">{mode === 'move'
        ? free.map((t) => <button type="button" key={t._id} disabled={busy} onClick={() => go('move', { tableId: t._id }, `Moved to ${t.name}`)}>{t.name}</button>)
        : others.map((o) => <button type="button" key={o._id} disabled={busy} onClick={() => go('merge', { fromId: o._id }, 'Orders merged')}>{orderName(o)} · {rupees(o.totals.total)}</button>)}</div>
      {orders.data && !(mode === 'move' ? free : others).length && <Empty>{mode === 'move' ? 'Every table is taken.' : 'No other open orders.'}</Empty>}
    </Dialog>
  );
}

export function SplitDialog({ order, onClose, onDone }) {
  const [qty, setQty] = useState({});
  const [act, busy] = useAct();
  const lines = order.lines.filter((l) => !['void', 'requested'].includes(l.status));
  const picked = Object.entries(qty).filter(([, n]) => n > 0).map(([lineId, n]) => ({ lineId, qty: n }));
  return (
    <Dialog title="Move items to a second bill" onClose={onClose}>
      {lines.map((l) => <div className="spread" key={l._id}><span>{l.name} {l.variant} <span className="mute">of {l.qty}</span></span><Stepper name={l.name} qty={qty[l._id] || 0} onChange={(n) => setQty((s) => ({ ...s, [l._id]: Math.min(l.qty, Math.max(0, n)) }))} /></div>)}
      <button type="button" className="primary" disabled={busy || !picked.length} onClick={() => act(async () => { await post(`/orders/${order._id}/split`, { lines: picked }); onDone(); }, 'Second bill created. Find it under Orders.')}>Create second bill</button>
    </Dialog>
  );
}

export function More({ order: o, editable, cashier, onOrder, onHold, onRepeat, printKot, setOpen, may, online, onWhatsApp }) {
  const manager = may('manager');
  const live = o && ['open', 'billed'].includes(o.status);
  const list = [
    [editable && cashier, 'Discount', () => setOpen('discount')], [editable && cashier, 'Coupon', () => setOpen('coupon')], [editable && cashier && o?.customerId, 'Use points', () => setOpen('points')],
    [editable && cashier && o && o.type !== 'dinein', 'Packing and delivery', () => setOpen('charges')],
    [editable && cashier && o?.type === 'dinein' && o.servicePct > 0, 'Remove service charge', () => onOrder((x) => patchService(x, true), 'Service charge removed')],
    [onHold, 'Hold without sending', onHold], [onRepeat, 'Repeat last round', onRepeat],
    [(editable || live) && manager && !o?.needsAccept, 'No charge', () => setOpen('nocharge')],
    [live && o.type === 'dinein', 'Move table', () => setOpen('move')], [o && editable, 'Merge orders', () => setOpen('merge')], [o && editable && cashier, 'Split bill', () => setOpen('split')],
    [online && cashier && o?.status === 'billed', 'Pay online', () => setOpen('online')], [cashier && o?.invoiceNo && o.customer?.phone && ['billed', 'paid'].includes(o.status), 'Send bill on WhatsApp', onWhatsApp],
    [o?.lines.some((l) => l.kotNo), 'Print last KOT', () => { setOpen(null); printKot(o, true); }],
    [o?.status === 'billed' && manager, 'Reopen bill', () => onOrder((x) => post(`/orders/${x._id}/reopen`), 'Bill reopened')],
    [o?.status === 'paid' && manager, 'Refund', () => setOpen('refund')], [live && (manager || (o.status === 'open' && o.lines.every((l) => ['new', 'requested', 'void'].includes(l.status)))), 'Cancel order', () => setOpen('cancel')],
  ];
  return <Dialog title="More" onClose={() => setOpen(null)}><div className="grid">{list.filter(([show]) => show).map(([, label, fn]) => <button type="button" key={label} className={label === 'Cancel order' ? 'danger' : ''} onClick={fn}>{label}</button>)}</div></Dialog>;
}
const patchService = (o, waiveService) => patch(`/orders/${o._id}`, { waiveService });
