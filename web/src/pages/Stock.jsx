import { useState } from 'react';
import { post, useData } from '../api.js';
import { Ask, Loading, Page, Records, rupees, Table, Tabs, useApp, when } from '../ui.jsx';
import CountSheet from './stock/CountSheet.jsx';
import Expiring from './stock/Expiring.jsx';
import { FoodCost, Variance } from './stock/FoodCost.jsx';
import SupplierOrders from './stock/Orders.jsx';
import Prepared from './stock/Prepared.jsx';
import Purchases from './stock/Purchases.jsx';

const KIND = { purchase: 'Bought', sale: 'Used in order', 'sale-return': 'Returned from order', wastage: 'Wasted', count: 'Stock count', 'transfer-in': 'Transfer in', 'transfer-out': 'Transfer out' };
const what = (m) => (m.ref?.startsWith('Batch: ') ? (m.qty < 0 ? 'Used in batch' : 'Made in batch') : KIND[m.kind]);
const KITCHEN_TABS = [['materials', 'Materials'], ['prepared', 'Prepared items'], ['expiring', 'Expiring']];
const GROUPS = [
  ['materials', 'Materials', [['materials', 'All materials'], ['prepared', 'Prepared items'], ['expiring', 'Expiring'], ['moves', 'History']]],
  ['orders', 'Buying', [['orders', 'Supplier orders'], ['purchases', 'Purchases'], ['suppliers', 'Suppliers']]],
  ['count', 'Counting', [['count', 'Count sheet'], ['variance', 'Differences']]],
  ['cost', 'Food cost', []],
];
export default function Stock() {
  const { may, user, outlets, outlet, toast } = useApp();
  const manager = may('manager');
  const [tab, setTab] = useState('materials');
  const [ask, setAsk] = useState(null);
  const group = GROUPS.find(([key, , views]) => key === tab || views.some(([k]) => k === tab));
  return (
    <Page title="Stock">
      <Tabs value={manager ? group[0] : tab} onChange={setTab} tabs={manager ? GROUPS : KITCHEN_TABS} />
      {manager && group[2].length > 0 && <div className="seg views">{group[2].map(([k, label]) => <button type="button" key={k} aria-pressed={k === tab} onClick={() => setTab(k)}>{label}</button>)}</div>}
      <div key={tab} className="form">
        {tab === 'materials' && <Records path="/materials" noun="material" canEdit={manager}
          cols={[{ label: 'Material', get: (m) => m.name }, { label: 'Group', get: (m) => m.group }, { label: 'In stock', num: true, get: (m) => <>{m.stock <= m.minStock && <span className="tag bad">Low</span>} {m.stock} {m.unit}</> }, { label: 'Reorder at', num: true, get: (m) => `${m.minStock} ${m.unit}` }, { label: 'Average cost', num: true, get: (m) => rupees(m.avgCost) }, { label: 'Value', num: true, get: (m) => rupees(Math.max(0, Math.round(m.stock * m.avgCost))) }]}
          actions={(m, reload) => <>
            <button type="button" onClick={() => setAsk({ title: `Waste: ${m.name}`, fields: [{ name: 'qty', label: `Quantity (${m.unit})`, type: 'number', required: true }, { name: 'note', label: 'Reason', required: true }], run: (v) => post(`/materials/${m._id}/adjust`, { ...v, kind: 'wastage' }).then(reload) })}>Waste</button>
            {manager && <button type="button" onClick={() => setAsk({ title: `Count: ${m.name}`, fields: [{ name: 'qty', label: `Counted stock (${m.unit})`, type: 'number', required: true }, { name: 'note', label: 'Note' }], run: (v) => post(`/materials/${m._id}/adjust`, { ...v, kind: 'count' }).then(reload) })}>Count</button>}
            {user.role === 'owner' && outlets.length > 1 && <button type="button" onClick={() => setAsk({ title: `Transfer: ${m.name}`, fields: [{ name: 'toOutletId', label: 'To outlet', type: 'select', required: true, options: outlets.filter((o) => o._id !== outlet._id).map((o) => [o._id, o.name]) }, { name: 'qty', label: `Quantity (${m.unit})`, type: 'number', required: true }], run: (v) => post(`/materials/${m._id}/transfer`, v).then(reload) })}>Transfer</button>}
          </>}
          fields={[{ name: 'name', label: 'Name', required: true }, { name: 'unit', label: 'Unit', type: 'select', required: true, options: ['kg', 'g', 'l', 'ml', 'pc'].map((u) => [u, u]) }, { name: 'group', label: 'Group' }, { name: 'minStock', label: 'Reorder at', type: 'number' }]} />}
        {tab === 'orders' && <SupplierOrders />}
        {tab === 'purchases' && <Purchases />}
        {tab === 'prepared' && <Prepared />}
        {tab === 'expiring' && <Expiring />}
        {tab === 'count' && <CountSheet />}
        {tab === 'cost' && <FoodCost />}
        {tab === 'variance' && <Variance />}
        {tab === 'suppliers' && <Records path="/suppliers" noun="supplier" cols={[{ label: 'Name', get: (s) => s.name }, { label: 'Phone', get: (s) => s.phone }, { label: 'GSTIN', get: (s) => s.gstin }, { label: 'You owe', num: true, get: (s) => rupees(s.due) }]}
          actions={(s, reload) => s.due > 0 && <button type="button" onClick={() => setAsk({ title: `Pay ${s.name}`, value: { amount: s.due, mode: 'bank' }, fields: [{ name: 'amount', label: 'Amount', type: 'money', required: true }, { name: 'mode', label: 'Paid by', type: 'select', required: true, options: [['bank', 'Bank transfer'], ['upi', 'UPI'], ['cash', 'Cash from the drawer']] }], run: (v) => post(`/suppliers/${s._id}/pay`, v).then(reload) })}>Pay</button>}
          fields={[{ name: 'name', label: 'Name', required: true }, { name: 'phone', label: 'Phone', type: 'tel' }, { name: 'gstin', label: 'GSTIN' }, { name: 'address', label: 'Address', type: 'area' }]} />}
        {tab === 'moves' && <Moves />}
      </div>
      {ask && <Ask title={ask.title} fields={ask.fields} value={ask.value} onClose={() => setAsk(null)} onSubmit={async (v) => { await ask.run(v); toast('Saved'); }} />}
    </Page>
  );
}
function Moves() {
  return <Loading state={useData('/stock-moves')}>{(rows) => <Table rows={rows} cols={[{ label: 'When', get: (m) => when(m.createdAt) }, { label: 'Material', get: (m) => m.materialId?.name || 'Deleted' }, { label: 'What', get: what }, { label: 'Change', num: true, get: (m) => `${m.qty > 0 ? '+' : ''}${Math.round(m.qty * 1000) / 1000} ${m.materialId?.unit || ''}` }, { label: 'For', get: (m) => m.ref || m.note }, { label: 'By', get: (m) => m.by }]} />}</Loading>;
}
