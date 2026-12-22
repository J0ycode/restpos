import { useState } from 'react';
import { post, useData } from '../../api.js';
import { day, Dialog, Form, Loading, rupees, Table, today, useApp } from '../../ui.jsx';

export default function Purchases() {
  const state = useData('/purchases');
  const sup = useData('/suppliers');
  const mats = useData('/materials');
  const { toast } = useApp();
  const [adding, setAdding] = useState(false);
  return (
    <>
      <div className="row"><button type="button" className="primary" disabled={!sup.data?.length || !mats.data?.length} onClick={() => setAdding(true)}>Record purchase</button>{sup.data && !sup.data.length && <span className="mute">Add a supplier first.</span>}</div>
      <Loading state={state}>{(rows) => <Table rows={rows} empty="No purchases yet." cols={[{ label: 'Date', get: (p) => day(p.date) }, { label: 'Supplier', get: (p) => p.supplierId?.name }, { label: 'Bill', get: (p) => p.billNo }, { label: 'Items', get: (p) => p.lines.map((l) => `${l.name} ${l.qty}`).join(', ') }, { label: 'Paid', num: true, get: (p) => rupees(p.paid) }, { label: 'Total', num: true, get: (p) => rupees(p.total) }]} />}</Loading>
      {adding && <Dialog wide title="Record a purchase" onClose={() => setAdding(false)}>
        <Form value={{ date: today() }} onSubmit={async (v) => { await post('/stock-receipts', v); toast('Saved'); setAdding(false); state.reload(); }} fields={[
          { name: 'supplierId', label: 'Supplier', type: 'select', required: true, options: sup.data.map((s) => [s._id, s.name]) }, { name: 'date', label: 'Date', type: 'date', required: true },
          { name: 'billNo', label: 'Bill number' },
          { name: 'lines', label: 'Items', type: 'rows', add: 'Add item', hint: 'Material, quantity, price per unit and, if it has one, the expiry date', initial: [{ materialId: '', qty: '', rate: '', expiry: '' }], fields: [
            { name: 'materialId', label: 'Material', type: 'select', required: true, options: mats.data.map((m) => [m._id, `${m.name} (${m.unit})`]) },
            { name: 'qty', label: 'Quantity', type: 'number', required: true }, { name: 'rate', label: 'Price per unit ₹', type: 'money', required: true }, { name: 'expiry', label: 'Expiry date', type: 'date' }] },
          { name: 'tax', label: 'Tax', type: 'money' }, { name: 'paid', label: 'Paid now', type: 'money', hint: 'The rest is added to what you owe' },
        ]} />
      </Dialog>}
    </>
  );
}
