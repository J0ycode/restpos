import QRCode from 'qrcode';
import { Fragment, useEffect } from 'react';
import { lineOff } from '../../shared/billing.js';
import { post } from './api.js';
import { clock, orderName, rupees, TYPES, when } from './ui.jsx';

export const upiLink = (outlet, amount, note) => `upi://pay?${new URLSearchParams({ pa: outlet.upiId, pn: outlet.name.slice(0, 40), am: (amount / 100).toFixed(2), cu: 'INR', tn: note })}`;
export const qrImage = (text) => QRCode.toDataURL(text, { margin: 1, width: 320 });

export function PrintArea({ jobs, done }) {
  useEffect(() => {
    if (!jobs.length) return undefined;
    const t = setTimeout(() => {
      window.print();
      done(jobs.length);
    }, 80);
    return () => clearTimeout(t);
  }, [jobs, done]);
  return <div className="print-area">{jobs.map((j) => <Fragment key={j.id}>{j.job}</Fragment>)}</div>;
}
const Pair = ({ a, b, strong }) => <div className={strong ? 'pair strong' : 'pair'}><span>{a}</span><span>{b}</span></div>;

export function Bill({ order: o, outlet, qr, slip, copy }) {
  const t = o.totals;
  const itemOff = t.itemOff || 0;
  const free = o.status === 'nocharge';
  return (
    <section className="slip">
      <h1>{outlet.name}</h1>
      <p>{outlet.address}<br />{outlet.phone}</p>
      {outlet.gstin && <p>GSTIN {outlet.gstin}</p>}{outlet.fssai && <p>FSSAI {outlet.fssai}</p>}
      <h2>{free ? 'No charge. Not a tax invoice.' : slip ? 'Sale slip. Tax invoice to follow.' : outlet.gstin ? 'Tax invoice' : 'Bill'}{copy && ' (duplicate)'}</h2>
      <Pair a={slip ? `Ref ${slip}` : o.invoiceNo} b={when(o.noCharge?.at || o.billedAt || o.paidAt || new Date())} />
      <Pair a={`${TYPES[o.type]} ${o.number ? orderName(o) : ''}`} b={o.customer?.name || o.customer?.phone || ''} />
      <table><thead><tr><th>Item</th><th>Qty</th><th>Amount</th></tr></thead><tbody>
        {o.lines.filter((l) => l.status !== 'void').map((l, i) => <tr key={i}><td>{l.name} {l.variant}{l.addons?.length > 0 && <small> + {l.addons.map((a) => a.name).join(', ')}</small>}{l.hsn && <small> ({l.hsn})</small>}{l.parts?.length > 0 && <small><br />{partNames(l)}</small>}{!free && lineOff(l) > 0 && <small><br />{l.off.kind === 'free' ? 'Complimentary' : `Discount -${(lineOff(l) / 100).toFixed(2)}`}</small>}</td><td>{l.qty}</td><td>{((l.unitPrice * l.qty) / 100).toFixed(2)}</td></tr>)}
      </tbody></table>
      <Pair a="Subtotal" b={rupees(t.subtotal, true)} />
      {itemOff > 0 && <Pair a="Item discounts" b={`-${rupees(itemOff, true)}`} />}
      {t.discount > itemOff && <Pair a={`Discount ${o.discount?.code || ''}`} b={`-${rupees(t.discount - itemOff, true)}`} />}
      {free && <Pair a={{ staff: 'Staff meal', plan: 'Meal plan' }[o.noCharge.kind] || 'With our compliments'} b={`-${rupees(t.waived, true)}`} />}
      {t.redeemed > 0 && <Pair a="Points used" b={`-${rupees(t.redeemed, true)}`} />}
      {t.service > 0 && <Pair a={`Service charge ${o.servicePct}% (optional)`} b={rupees(t.service, true)} />}
      {t.packaging > 0 && <Pair a="Packing" b={rupees(t.packaging, true)} />}
      {t.delivery > 0 && <Pair a="Delivery" b={rupees(t.delivery, true)} />}
      {t.taxes.filter((x) => x.tax).flatMap((x) => (x.taxType === 'GST' ? [<Pair key={`c${x.rate}`} a={`CGST ${x.rate / 2}%`} b={rupees(x.cgst, true)} />, <Pair key={`s${x.rate}`} a={`SGST ${x.rate / 2}%`} b={rupees(x.sgst, true)} />] : [<Pair key={`v${x.rate}`} a={`VAT ${x.rate}%`} b={rupees(x.tax, true)} />]))}
      {o.taxInclusive && <p>Prices include tax</p>}
      {t.roundOff !== 0 && <Pair a="Round off" b={rupees(t.roundOff, true)} />}
      <Pair strong a="Total" b={rupees(t.total, true)} />
      {o.payments?.map((p, i) => <Pair key={i} a={`Paid by ${p.mode === 'due' ? 'credit' : p.mode}`} b={rupees(p.amount, true)} />)}
      {o.tips?.map((p, i) => <Pair key={i} a={`Tip by ${p.mode}, not part of the bill`} b={rupees(p.amount, true)} />)}
      {o.refunds?.map((p, i) => <Pair key={i} a={`Refunded by ${p.mode}`} b={rupees(p.amount, true)} />)}
      {qr && <><img src={qr} alt="" /><p>Scan to pay by UPI</p></>}
      <p>{outlet.footer}</p>
    </section>
  );
}
export const partNames = (l) => l.parts.map((p) => `${p.qty} × ${[p.name, p.variant].filter(Boolean).join(' ')}`).join(', ');
export function Kots({ order, kotNo, copy, offline, skip = [] }) {
  const mine = order.lines.filter((l) => l.kotNo === kotNo && l.status !== 'void')
    .flatMap((l) => (l.parts?.length ? l.parts.map((p, i) => ({ ...p, _id: `${l._id}:${i}`, qty: p.qty * l.qty, combo: l.name, addons: l.addons, note: l.note, sentAt: l.sentAt })) : [l]))
    .filter((l) => l.station && !skip.includes(l.station));
  return [...new Set(mine.map((l) => l.station))].map((st) => (
    <section className="slip kot" key={st}>
      <h1>{st}</h1>{copy && <h2>Duplicate. Do not cook again.</h2>}{offline && <h2>No connection. Cook from this ticket.</h2>}<Pair strong a={`KOT ${kotNo}`} b={orderName(order)} /><Pair a={TYPES[order.type]} b={`Sent ${clock(mine[0].sentAt)}`} />
      {mine.filter((l) => l.station === st).map((l) => <div key={l._id} className="kot-line"><b>{l.qty} × {l.name} {l.variant}</b>{l.combo && <div>Part of {l.combo}</div>}{l.addons.length > 0 && <div>{l.addons.map((a) => a.name).join(', ')}</div>}{l.note && <div>Note: {l.note}</div>}</div>)}
    </section>
  ));
}
const stationsOf = (lines) => lines.filter((l) => l.status !== 'void').flatMap((l) => (l.parts?.length ? l.parts : [l])).map((l) => l.station).filter(Boolean);

/** Kitchen tickets that this change sent and nothing has printed yet, when this till prints them. Otherwise null. */
export async function newTickets(before, after, outlet) {
  if (localStorage.getItem('tk.autokot') !== '1') return null;
  const direct = (outlet.printers || []).map((p) => p.use);
  const had = new Set(before?.lines.map((l) => l.kotNo));
  const out = [];
  for (const kotNo of new Set(after.lines.map((l) => l.kotNo).filter((n) => n && !had.has(n)))) {
    if (stationsOf(after.lines.filter((l) => l.kotNo === kotNo)).every((s) => direct.includes(s))) continue;
    // The kitchen still needs its ticket if this check cannot be made.
    const { again } = await post(`/orders/${after._id}/kot-print`, { kotNo }).catch(() => ({ again: false }));
    if (!again) out.push(<Kots key={kotNo} order={after} kotNo={kotNo} skip={direct} />);
  }
  return out.length ? out : null;
}
/** The kitchen ticket for a sale made without a connection, or null when nothing needs cooking. */
export function offlineTicket({ lines, items, type, slip }) {
  const sentAt = new Date();
  const full = lines.map((l, i) => {
    const combo = items.find((x) => x._id === l.itemId)?.combo || [];
    const parts = combo.map((p) => ({ ...items.find((x) => x._id === p.itemId), ...p })).map((p) => ({ name: p.name, variant: p.variant, qty: p.qty, station: p.station }));
    return { ...l, _id: i, kotNo: slip, sentAt, parts };
  });
  if (!stationsOf(full).length) return null;
  return <Kots order={{ type, tableName: 'Offline sale', lines: full }} kotNo={slip} offline />;
}
export const TableCodes = ({ codes, outlet }) => codes.map((c) => <section className="slip code" key={c.name}><h1>{outlet.name}</h1><img src={c.qr} alt="" /><h1>{c.name}</h1><p>Scan to see the menu and order</p></section>);
