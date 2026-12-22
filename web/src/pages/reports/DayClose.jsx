import { useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { post, useData } from '../../api.js';
import { Dialog, Loading, rupees, Table, today, useAct, useApp, when } from '../../ui.jsx';
import { cell, MODES, signed } from './parts.jsx';

const dayName = (d) => when(`${d}T12:00:00+05:30`, { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' });
/** One list feeds both the screen and the printed slip, so they can never disagree. */
const sections = (d) => [
  ['Sales', [
    ['Orders', d.sales.orders], ['Item sales', rupees(d.sales.items)], ['Discounts', rupees(-d.sales.discounts)], ['Points used', rupees(-d.sales.points)], ['Service charge', rupees(d.sales.service)], ['Packing and delivery', rupees(d.sales.fees)],
    ['Sales without tax', rupees(d.sales.taxable)], ['CGST', rupees(d.taxes.cgst)], ['SGST', rupees(d.taxes.sgst)], ['VAT', rupees(d.taxes.vat)], ['Tax paid by delivery platforms', rupees(d.taxes.platform)], ['Round off', rupees(d.sales.roundOff)], ['Total sales', rupees(d.sales.total)],
  ]],
  ['Payments', [...d.payments.map((p) => [`${MODES[p.mode] || p.mode} (${p.count})`, rupees(p.amount)]), ['Tips for staff, not in sales', rupees(d.tips)]]],
  ['Refunds and removed items', [...d.refunds.modes.map((p) => [`Refunded by ${(MODES[p.mode] || p.mode).toLowerCase()} (${p.count})`, rupees(p.amount)]), ['Total refunds', rupees(d.refunds.amount)], [`Removed items (${d.removed.count})`, rupees(d.removed.value)], ...(d.noCharge ? [[`Orders given free (${d.noCharge.count})`, rupees(d.noCharge.value)]] : [])]],
  ['Cash', [
    ...d.cash.shifts.map((s) => [`Counted by ${s.closedBy}`, `${rupees(s.counted)} of ${rupees(s.expected)}`]),
    ['Expected at close', rupees(d.cash.expected)], ['Counted', rupees(d.cash.counted)], ['Difference', rupees(d.cash.counted - d.cash.expected)],
    ...(d.cash.loose ? [['Cash moved with no drawer open', rupees(d.cash.loose)]] : []), ...(d.cash.drawer ? [[`Drawer still open (${d.cash.drawer.openedBy})`, rupees(d.cash.drawer.expected)]] : []),
  ]],
  ['Still open', [[`Orders not paid (${d.open.count})`, rupees(d.open.total)]]],
];
const lockText = (l) => (l ? `Locked by ${l.by}, ${when(l.at)}` : `Not locked. Printed ${when(new Date())}`);

function Slip({ outlet, data }) {
  return (
    <section className="slip">
      <h1>{outlet.name}</h1><h2>Day close, {dayName(data.date)}</h2><p>{lockText(data.locked)}</p>
      {sections(data.day).map(([title, rows]) => <div key={title}><h2>{title}</h2>{rows.map(([a, b]) => <div className="pair" key={a}><span>{a}</span><span>{b}</span></div>)}</div>)}
      {data.changes.length > 0 && <div><h2>Changed since locking</h2>{data.changes.map((c) => <div className="pair" key={c.label}><span>{c.label}</span><span>{cell(c.type, c.locked)}, now {cell(c.type, c.now)}</span></div>)}</div>}
      {data.locked?.note && <p>Note: {data.locked.note}</p>}
      <p>Signature</p><p>________________________</p>
    </section>
  );
}
function LockForm({ data, onClose, onDone }) {
  const [note, setNote] = useState('');
  const [act, busy] = useAct();
  const { open, cash } = data.day;
  const lock = async (e) => {
    e.preventDefault();
    await act(() => post('/insights/day-close', { date: data.date, stamp: data.stamp, note }), 'Day locked');
    onDone();
  };
  return (
    <Dialog title={`Lock ${dayName(data.date)}`} onClose={onClose}>
      <form className="form" onSubmit={lock}>
        <p>These figures are kept as they are now and cannot be unlocked. Later changes will be shown next to them.</p>
        {data.date === today() && <p className="bad-text">Today is not over. Sales made after locking will show as changes.</p>}
        {open.count > 0 && <p className="bad-text">{open.count} {open.count === 1 ? 'order is' : 'orders are'} still not paid.</p>}
        {cash.drawer && <p className="bad-text">The cash drawer is still open, so its cash is not counted here yet.</p>}
        <label className="field"><span>Note (optional)</span><textarea rows="2" maxLength={300} value={note} onChange={(e) => setNote(e.target.value)} /></label>
        <div className="row end"><button className="primary" disabled={busy}>Lock the day</button></div>
      </form>
    </Dialog>
  );
}
export default function DayClose() {
  const { outlet, print } = useApp();
  const [params, setParams] = useSearchParams();
  const asked = params.get('date') || '';
  const date = /^\d{4}-\d{2}-\d{2}$/.test(asked) ? asked : today();
  const setDate = (d) => setParams({ view: 'close', date: d }, { replace: true });
  const [asking, setAsking] = useState(false);
  const state = useData(`/insights/day-close?date=${date}`);
  const month = useData(`/insights/day-closes?month=${date.slice(0, 7)}`);
  const reload = () => { state.reload(); month.reload(); };
  return (
    <>
      <div className="row bar"><input type="date" aria-label="Business date" value={date} max={today()} onChange={(e) => e.target.value && setDate(e.target.value)} />
        <button type="button" onClick={reload}>Refresh</button><button type="button" disabled={!state.data} onClick={() => print(<Slip outlet={outlet} data={state.data} />)}>Print</button>
        {state.data && !state.data.locked && <button type="button" className="primary" onClick={() => setAsking(true)}>Lock the day</button>}</div>
      <Loading state={state}>{(d) => <>
        <p>{d.locked ? <><span className="tag ok">Locked</span> {lockText(d.locked)}{d.locked.note && `. Note: ${d.locked.note}`}</> : <><span className="tag gold">Not locked</span> Figures can still change.</>}</p>
        {d.locked && (d.changes.length > 0 ? <section className="card hot"><h2>Changed since locking</h2><p>The locked figures below are unchanged. This is what the records say now.</p>
          <Table rows={d.changes} cols={[{ label: 'Figure', get: (c) => c.label }, { label: 'Locked', num: true, get: (c) => cell(c.type, c.locked) }, { label: 'Now', num: true, get: (c) => cell(c.type, c.now) }, { label: 'Difference', num: true, get: (c) => signed(c.type, c.now - c.locked) }]} /></section>
          : <p className="mute">Nothing has changed since this day was locked.</p>)}
        <div className="two">{sections(d.day).map(([title, rows]) => <section className="card" key={title}><h2>{title}</h2>{rows.map(([a, b]) => <div className="spread" key={a}><span>{a}</span><b>{b}</b></div>)}</section>)}</div>
      </>}</Loading>
      <h2>Days this month</h2>
      <Loading state={month}>{(rows) => <Table rows={rows} empty="No sales in this month yet." cols={[
        { label: 'Date', get: (r) => dayName(r.date) }, { label: 'Status', get: (r) => (r.locked === null ? 'Not locked' : `Locked by ${r.lockedBy}`) }, { label: 'Locked sales', num: true, get: (r) => cell('money', r.locked) }, { label: 'Sales now', num: true, get: (r) => rupees(r.now) },
        { label: 'Difference', num: true, get: (r) => (r.locked === null ? '–' : <span className={r.now === r.locked ? '' : 'bad-text'}>{rupees(r.now - r.locked)}</span>) }, { label: 'Open', num: true, get: (r) => <button type="button" onClick={() => setDate(r.date)}>View</button> },
      ]} />}</Loading>
      {asking && state.data && <LockForm data={state.data} onClose={() => setAsking(false)} onDone={() => { setAsking(false); reload(); }} />}
    </>
  );
}
