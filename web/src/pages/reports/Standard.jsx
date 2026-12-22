import { useState } from 'react';
import { useData } from '../../api.js';
import { Loading, today } from '../../ui.jsx';
import { saveCsv } from './csv.js';
import { DataTable, Dates } from './parts.jsx';

const LIST = { daily: 'Sales by day', hourly: 'Sales by hour', items: 'Items sold', categories: 'Categories', payments: 'Payment modes', channels: 'Order channels', staff: 'Staff sales', gst: 'GST and VAT', invoices: 'Invoices', discounts: 'Discounts', voids: 'Removed items', consumption: 'Stock use', profit: 'Profit' };

export default function Standard() {
  const [name, setName] = useState('daily');
  const [dates, setDates] = useState([`${today().slice(0, 8)}01`, today()]);
  const [from, to] = dates;
  const state = useData(`/reports/${name}?from=${from}&to=${to}`);
  return (
    <>
      <div className="row bar"><select style={{ width: 'auto' }} aria-label="Report" value={name} onChange={(e) => setName(e.target.value)}>{Object.entries(LIST).map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select>
        <Dates value={dates} onChange={setDates} /><button type="button" disabled={!state.data?.rows.length} onClick={() => saveCsv(state.data, `${name}-${from}-to-${to}`)}>Download CSV</button></div>
      <Loading state={state}>{(d) => <DataTable {...d} />}</Loading>
    </>
  );
}
