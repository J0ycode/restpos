import { useState } from 'react';
import { get, post, useData } from '../../api.js';
import { Ask, Loading, Table, today, useAct } from '../../ui.jsx';
import { saveFile } from './csv.js';
import { Dates } from './parts.jsx';

const NAMES = [
  ['sales', 'Sales without tax'], ['cgst', 'CGST collected'], ['sgst', 'SGST collected'], ['vat', 'VAT collected'], ['platformTax', 'Tax paid by delivery platforms'], ['roundOff', 'Round off'],
  ['clearing', 'Daily sales clearing'], ['cash', 'Cash'], ['card', 'Card'], ['upi', 'UPI'], ['online', 'Online orders to be received'], ['due', 'Customer credit'], ['refunds', 'Refunds'],
];
export default function Accounts() {
  const [dates, setDates] = useState([`${today().slice(0, 8)}01`, today()]);
  const [edit, setEdit] = useState(false);
  const [act, busy] = useAct();
  const state = useData('/insights/ledgers');
  const save = () => act(async () => {
    const d = await get(`/insights/tally?from=${dates[0]}&to=${dates[1]}`);
    if (!d.vouchers) throw new Error('No sales or refunds in these dates');
    saveFile(d.xml, `tally-${dates[0]}-to-${dates[1]}.xml`, 'application/xml');
  }, 'File downloaded');
  return (
    <>
      <div className="row bar"><Dates value={dates} onChange={setDates} /><button type="button" className="primary" disabled={busy} onClick={save}>Download Tally XML</button></div>
      <div className="card"><p><b>Try it on a copy of your company first.</b> This file follows the Tally voucher import layout, but it was not tested against a live Tally install. Import each day only once, because importing again can add the entries twice.</p>
        <p>Each day has one sales voucher, one receipt voucher for money collected, and one voucher for refunds in each payment mode. Refunds are the full amount with tax. Tips, expenses and customer credit collected later are not included.</p></div>
      <Loading state={state}>{(names) => <>
        <div className="spread"><h2>Ledger names</h2><button type="button" onClick={() => setEdit(true)}>Edit names</button></div>
        <p className="mute">These must match the ledgers in Tally exactly. Create any that are missing before you import.</p>
        <Table rows={[{ _id: 'company', label: 'Company in Tally', name: names.company || 'The company open in Tally' }, ...NAMES.map(([k, label]) => ({ _id: k, label, name: names[k] }))]} cols={[{ label: 'Used for', get: (r) => r.label }, { label: 'Name in Tally', get: (r) => r.name }]} />
        {edit && <Ask title="Ledger names" submit="Save names" value={names} onClose={() => setEdit(false)} onSubmit={async (v) => { await post('/insights/ledgers', v); state.reload(); }}
          fields={[{ name: 'company', label: 'Company in Tally' }, ...NAMES.map(([name, label]) => ({ name, label, required: true }))]} />}
      </>}</Loading>
    </>
  );
}
