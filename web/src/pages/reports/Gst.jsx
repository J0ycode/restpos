import { useState } from 'react';
import { useData } from '../../api.js';
import { Loading, rupees, today } from '../../ui.jsx';
import { saveCsv } from './csv.js';
import { channelName, DataTable } from './parts.jsx';

const FILES = [['invoices', 'By invoice'], ['rates', 'By rate'], ['hsn', 'By HSN'], ['refunds', 'Refunds']];
const SIDES = [['restaurant', 'Tax the restaurant pays'], ['platform', 'Tax delivery platforms pay']];
const add = (rows, k) => rows.reduce((a, r) => a + r[k], 0);

export default function Gst() {
  const [month, setMonth] = useState(today().slice(0, 7));
  const state = useData(`/insights/gst?month=${month}`);
  return (
    <>
      <div className="row bar"><input type="month" aria-label="Month" value={month} max={today().slice(0, 7)} onChange={(e) => e.target.value && setMonth(e.target.value)} /></div>
      <div className="card"><p><b>A working file for your accountant.</b> It is not an official return and is not ready to file. Every sale is treated as within the state, and no customer GSTINs are recorded.</p></div>
      <Loading state={state}>{(d) => <>
        {SIDES.map(([side, title]) => {
          const s = d[side];
          return (
            <section className="card" key={side}>
              <h2>{title}</h2>
              <div className="row">{FILES.map(([k, label]) => <button type="button" key={k} disabled={!s[k].rows.length} onClick={() => saveCsv({ ...s[k], rows: s[k].rows.map((r) => (r.channel ? { ...r, channel: channelName(r.channel) } : r)) }, `gst-working-file-${month}-${side}-${k}`)}>{label} CSV</button>)}</div>
              {s.count > 0 || s.refunds.rows.length > 0 ? <>
                <p>{s.count} {s.count === 1 ? 'invoice' : 'invoices'}. Tax before refunds is {rupees(add(s.rates.rows, 'cgst') + add(s.rates.rows, 'sgst'))}. Refunds are {rupees(add(s.refunds.rows, 'amount'))}, with a tax share of {rupees(add(s.refunds.rows, 'cgst') + add(s.refunds.rows, 'sgst'))}. Refunds are not taken off the tables here.</p>
                <h3>By rate</h3><DataTable {...s.rates} />
                <h3>By HSN</h3><DataTable {...s.hsn} />
                {s.refunds.rows.length > 0 && <><h3>Refunds made this month</h3><DataTable {...s.refunds} rows={s.refunds.rows.map((r) => ({ ...r, channel: channelName(r.channel) }))} /></>}
              </> : <p className="mute">Nothing in this month.</p>}
            </section>
          );
        })}
        {d.vat.tax + d.vat.taxable > 0 && <p>VAT items are left out of these files: {rupees(d.vat.taxable)} of sales with {rupees(d.vat.tax)} VAT.</p>}
      </>}</Loading>
      <p className="mute">The tax share of a refund is worked out in proportion to the original bill. Ask your accountant how to treat it.</p>
    </>
  );
}
