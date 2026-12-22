import { useState } from 'react';
import { post, useData } from '../../api.js';
import { Ask, Loading, rupees, Table, useApp } from '../../ui.jsx';

const label = (n) => (n < 0 ? 'Expired' : n === 0 ? 'Today' : n === 1 ? 'Tomorrow' : `${n} days`);
export default function Expiring() {
  const { toast } = useApp();
  const [days, setDays] = useState('7');
  const [lot, setLot] = useState(null);
  const state = useData(`/stock-lots?days=${days}`);
  return (
    <>
      <div className="row"><label className="row">Show the next <select style={{ width: 'auto' }} value={days} onChange={(e) => setDays(e.target.value)}>{[['0', 'Today and expired'], ['3', '3 days'], ['7', '7 days'], ['30', '30 days'], ['3650', 'All dated stock']].map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select></label></div>
      <p className="mute">We assume the stock that expires first is used first, so check the shelf before you throw anything out. Stock received without a date, or moved from another outlet, is not listed.</p>
      <Loading state={state}>{(rows) => <Table rows={rows} empty="No dated stock expires in this time." cols={[
        { label: 'Material', get: (l) => l.name }, { label: 'Expires', get: (l) => <>{l.expiry} <span className={`tag ${l.daysLeft < 0 ? 'bad' : l.daysLeft < 3 ? 'gold' : ''}`}>{label(l.daysLeft)}</span></> },
        { label: 'Left', num: true, get: (l) => `${l.left} ${l.unit}` }, { label: 'Value', num: true, get: (l) => rupees(l.value) }, { label: 'From', get: (l) => l.ref },
        { label: 'Actions', num: true, get: (l) => <button type="button" onClick={() => setLot(l)}>Waste</button> }]}
        foot={rows.length > 0 && <tfoot><tr><td colSpan="3">Total</td><td className="num">{rupees(rows.reduce((a, l) => a + l.value, 0))}</td><td colSpan="2" /></tr></tfoot>} />}</Loading>
      {lot && <Ask title={`Waste: ${lot.name}, expires ${lot.expiry}`} value={{ qty: lot.left }} submit="Record waste" onClose={() => setLot(null)}
        fields={[{ name: 'qty', label: `Quantity (${lot.unit})`, type: 'number', required: true }, { name: 'note', label: 'Reason' }]}
        onSubmit={async (v) => { await post(`/stock-lots/${lot._id}/waste`, v); toast('Saved'); state.reload(); }} />}
    </>
  );
}
