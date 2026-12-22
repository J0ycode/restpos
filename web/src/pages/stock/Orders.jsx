import { useState } from 'react';
import { patch, post, useData } from '../../api.js';
import { Dialog, Form, Loading, rupees, Table, toPaise, today, useAct, useApp, when } from '../../ui.jsx';

const STATUS = { draft: ['Draft', 'gold'], sent: ['Sent', 'gold'], part: ['Part received', 'gold'], received: ['Received', 'ok'], cancelled: ['Cancelled', ''] };
const Status = ({ po }) => <span className={`tag ${STATUS[po.status][1]}`}>{STATUS[po.status][0]}</span>;
const left = (l) => Math.max(0, Math.round((l.qty - l.received) * 10000) / 10000);
const worth = (po) => po.lines.reduce((a, l) => a + Math.round(l.qty * l.rate), 0);

function chatLink(po, outlet) {
  const digits = (po.supplierId?.phone || '').replace(/\D/g, '').replace(/^0+/, '');
  const text = [
    `Order PO ${po.number} from ${outlet.name}`, '', ...po.lines.map((l) => `${l.name}: ${l.qty} ${l.unit}`), '',
    po.expectedOn && `Needed by ${po.expectedOn}`, po.note, outlet.address && `Deliver to: ${outlet.address}`, outlet.phone && `Phone: ${outlet.phone}`,
  ].filter((x) => x || x === '').join('\n');
  return `https://wa.me/${digits.length === 10 ? `91${digits}` : digits}?text=${encodeURIComponent(text)}`;
}
const Slip = ({ po, outlet }) => (
  <section className="slip">
    <h1>{outlet.name}</h1><p>{outlet.address}<br />{outlet.phone}</p>
    <h2>Purchase order {po.number}</h2>
    <p>To {po.supplierId?.name}<br />{when(po.createdAt, { day: 'numeric', month: 'short', year: 'numeric' })}{po.expectedOn && <><br />Needed by {po.expectedOn}</>}</p>
    <table><thead><tr><th>Item</th><th>Quantity</th></tr></thead><tbody>{po.lines.map((l) => <tr key={l._id}><td>{l.name}</td><td>{l.qty} {l.unit}</td></tr>)}</tbody></table>
    {po.note && <p>{po.note}</p>}
  </section>
);

export default function SupplierOrders() {
  const state = useData('/purchase-orders');
  const sup = useData('/suppliers');
  const mats = useData('/materials');
  const { toast } = useApp();
  const [act, busy] = useAct();
  const [openId, setOpenId] = useState(null);
  const [form, setForm] = useState(null);
  const [low, setLow] = useState(null);
  const open = state.data?.find((p) => p._id === openId);
  const ready = sup.data?.length > 0 && mats.data?.length > 0;
  const fields = ready && [
    { name: 'supplierId', label: 'Supplier', type: 'select', required: true, options: sup.data.map((s) => [s._id, s.name]) },
    { name: 'expectedOn', label: 'Needed by', type: 'date' },
    { name: 'lines', label: 'Items', type: 'rows', add: 'Add item', initial: [{ materialId: '', qty: '', rate: '' }], fields: [
      { name: 'materialId', label: 'Material', type: 'select', required: true, options: mats.data.map((m) => [m._id, `${m.name} (${m.unit})`]) },
      { name: 'qty', label: 'Quantity', type: 'number', required: true }, { name: 'rate', label: 'Expected price per unit ₹', type: 'money' }] },
    { name: 'note', label: 'Note to supplier', type: 'area' },
  ];
  const orderLow = () => act(async () => {
    setLow(await post('/purchase-orders/from-low'));
    await state.reload();
  });
  return (
    <>
      <div className="row">
        <button type="button" className="primary" disabled={busy} onClick={orderLow}>Order what is low</button>
        <button type="button" disabled={!ready} onClick={() => setForm({})}>New order</button>
        {sup.data && !sup.data.length && <span className="mute">Add a supplier first.</span>}
        {mats.data && !mats.data.length && <span className="mute">Add a material first.</span>}
      </div>
      <Loading state={state}>{(rows) => <Table rows={rows} empty="No supplier orders yet." cols={[
        { label: 'Order', get: (p) => `PO ${p.number}` }, { label: 'Supplier', get: (p) => p.supplierId?.name || 'Deleted supplier' }, { label: 'Status', get: (p) => <Status po={p} /> },
        { label: 'Items', get: (p) => p.lines.map((l) => `${l.name} ${l.qty} ${l.unit}`).join(', ') }, { label: 'Needed by', get: (p) => p.expectedOn }, { label: 'Expected cost', num: true, get: (p) => rupees(worth(p)) },
        { label: 'Actions', num: true, get: (p) => <button type="button" onClick={() => setOpenId(p._id)}>Open</button> }]} />}</Loading>
      {form && <Dialog wide title={form._id ? `Edit PO ${form.number}` : 'New supplier order'} onClose={() => setForm(null)}>
        <Form fields={fields} value={{ ...form, supplierId: form.supplierId?._id }} onSubmit={async (v) => {
          await (form._id ? patch(`/purchase-orders/${form._id}`, v) : post('/purchase-orders', v));
          toast('Saved as a draft');
          setForm(null);
          state.reload();
        }} />
      </Dialog>}
      {low && <LowResult result={low} onClose={() => setLow(null)} />}
      {open && <OrderDialog key={`${open._id}${open.receipts.length}`} po={open} reload={state.reload} canEdit={ready} onEdit={() => { setOpenId(null); setForm(open); }} onClose={() => setOpenId(null)} />}
    </>
  );
}

function LowResult({ result: { orders, noSupplier, onOrder, toMake }, onClose }) {
  const nothing = !orders.length && !noSupplier.length && !onOrder.length && !toMake.length;
  return (
    <Dialog title="Order what is low" onClose={onClose}>
      {nothing && <p>Nothing is at or below its reorder level.</p>}
      {orders.length > 0 && <p>{orders.length === 1 ? '1 draft order is' : `${orders.length} draft orders are`} ready: {orders.map((o) => `PO ${o.number}`).join(', ')}. Check the quantities before you send.</p>}
      {orders.length > 0 && <p className="mute">Quantities bring each material to twice its reorder level, or cover a week of recent use if that is more. Supplier and price come from the last purchase.</p>}
      {noSupplier.length > 0 && <p>Never bought from a current supplier, so order these yourself: {noSupplier.join(', ')}.</p>}
      {onOrder.length > 0 && <p>Already on order: {onOrder.join(', ')}.</p>}
      {toMake.length > 0 && <p>Made in your kitchen: {toMake.join(', ')}.</p>}
    </Dialog>
  );
}

function OrderDialog({ po, reload, canEdit, onEdit, onClose }) {
  const { outlet, print } = useApp();
  const [act, busy] = useAct();
  const [receiving, setReceiving] = useState(false);
  const step = (name, done) => act(async () => { await post(`/purchase-orders/${po._id}/${name}`); await reload(); }, done);
  const live = ['draft', 'sent', 'part'].includes(po.status);
  if (receiving) return <Dialog wide title={`Receive PO ${po.number}`} onClose={onClose}><Receive po={po} onDone={async () => { await reload(); setReceiving(false); }} /></Dialog>;
  return (
    <Dialog wide title={`PO ${po.number}: ${po.supplierId?.name || 'Deleted supplier'}`} onClose={onClose}>
      <div className="row"><Status po={po} />{po.expectedOn && <span>Needed by {po.expectedOn}</span>}<span className="mute">By {po.by}, {when(po.createdAt)}</span></div>
      <Table rows={po.lines} cols={[{ label: 'Item', get: (l) => l.name }, { label: 'Ordered', num: true, get: (l) => `${l.qty} ${l.unit}` }, { label: 'Received', num: true, get: (l) => `${l.received} ${l.unit}` }, { label: 'Expected price', num: true, get: (l) => rupees(l.rate) }]} />
      {po.note && <p>{po.note}</p>}
      {po.receipts.map((x) => <p key={x.purchaseId} className="spread"><span>Received {x.date}, bill {x.billNo}</span><span>{rupees(x.total)}</span></p>)}
      <div className="row end">
        {['draft', 'sent'].includes(po.status) && <button type="button" className="danger" disabled={busy} onClick={() => window.confirm(`Cancel PO ${po.number}?`) && step('cancel', 'Order cancelled')}>Cancel order</button>}
        {po.status === 'part' && <button type="button" disabled={busy} onClick={() => window.confirm('Close this order? Items not received will no longer be expected.') && step('close', 'Order closed')}>Nothing more is coming</button>}
        <button type="button" onClick={() => print(<Slip po={po} outlet={outlet} />)}>Print</button>
        {live && <a className="button" href={chatLink(po, outlet)} target="_blank" rel="noreferrer" onClick={() => po.status === 'draft' && step('send', 'Marked as sent')}>Send on WhatsApp</a>}
        {po.status === 'draft' && <><button type="button" disabled={!canEdit} onClick={onEdit}>Edit</button><button type="button" className="primary" disabled={busy} onClick={() => step('send', 'Marked as sent')}>Mark as sent</button></>}
        {['sent', 'part'].includes(po.status) && <button type="button" className="primary" onClick={() => setReceiving(true)}>Receive goods</button>}
      </div>
    </Dialog>
  );
}

function Receive({ po, onDone }) {
  const [rows, setRows] = useState(() => po.lines.filter((l) => left(l) > 0).map((l) => ({ ...l, got: String(left(l)), price: String(l.rate / 100), expiry: '' })));
  const [head, setHead] = useState({ date: today(), billNo: '', tax: '', paid: '' });
  const [act, busy] = useAct();
  const set = (id, k) => (e) => setRows((all) => all.map((x) => (x._id === id ? { ...x, [k]: e.target.value } : x)));
  const setH = (k) => (e) => setHead((h) => ({ ...h, [k]: e.target.value }));
  const lines = rows.filter((x) => Number(x.got) > 0).map((x) => ({ lineId: x._id, qty: Number(x.got), rate: toPaise(x.price), expiry: x.expiry }));
  const total = lines.reduce((a, l) => a + Math.round(l.qty * l.rate), 0) + toPaise(head.tax);
  return (
    <form className="form" onSubmit={(e) => {
      e.preventDefault();
      act(async () => {
        await post(`/purchase-orders/${po._id}/receive`, { ...head, tax: toPaise(head.tax), paid: toPaise(head.paid), seen: po.receipts.length, lines });
        await onDone();
      }, 'Stock updated');
    }}>
      <fieldset><legend>What arrived</legend>
        <p className="mute">Leave a quantity empty if the item did not come.</p>
        <Table rows={rows} cols={[
          { label: 'Item', get: (l) => <>{l.name}<br /><small className="mute">{left(l)} {l.unit} to come</small></> },
          { label: 'Received', get: (l) => <input type="number" min="0" step="any" aria-label={`${l.name} received, ${l.unit}`} value={l.got} onChange={set(l._id, 'got')} /> },
          { label: 'Price per unit ₹', get: (l) => <input type="number" min="0" step="0.01" required={Number(l.got) > 0} aria-label={`${l.name} price per ${l.unit}`} value={l.price} onChange={set(l._id, 'price')} /> },
          { label: 'Expiry (optional)', get: (l) => <input type="date" min={head.date} aria-label={`${l.name} expiry`} value={l.expiry} onChange={set(l._id, 'expiry')} /> }]} />
      </fieldset>
      <label className="field"><span>Date received</span><input type="date" required value={head.date} onChange={setH('date')} /></label>
      <label className="field"><span>Bill number (optional)</span><input value={head.billNo} maxLength="40" onChange={setH('billNo')} /></label>
      <label className="field"><span>Tax (optional) ₹</span><input type="number" min="0" step="0.01" value={head.tax} onChange={setH('tax')} /></label>
      <label className="field"><span>Paid now (optional) ₹</span><input type="number" min="0" step="0.01" value={head.paid} onChange={setH('paid')} /><small>The rest is added to what you owe</small></label>
      <div className="row end"><b>Bill total {rupees(total)}</b><button className="primary" disabled={busy || !lines.length}>Add to stock</button></div>
    </form>
  );
}
