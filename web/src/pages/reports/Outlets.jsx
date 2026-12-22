import { useState } from 'react';
import { useData } from '../../api.js';
import { Loading, today } from '../../ui.jsx';
import { saveCsv } from './csv.js';
import { col, DataTable, Dates } from './parts.jsx';

const columns = [col('name', 'Outlet'), col('sales', 'Sales', 'money'), col('orders', 'Orders', 'num'), col('average', 'Average bill', 'money'), col('discounts', 'Discounts', 'money'), col('refunds', 'Refunds', 'money'), col('foodCost', 'Food cost', 'money'), col('foodPercent', 'Food cost %', 'num')];

export default function Outlets() {
  const [dates, setDates] = useState([`${today().slice(0, 8)}01`, today()]);
  const state = useData(`/insights/outlets?from=${dates[0]}&to=${dates[1]}`);
  return (
    <>
      <div className="row bar"><Dates value={dates} onChange={setDates} /><button type="button" disabled={!state.data?.length} onClick={() => saveCsv({ columns, rows: state.data }, `outlets-${dates[0]}-to-${dates[1]}`)}>Download CSV</button></div>
      <Loading state={state}>{(rows) => {
        const all = (k) => rows.reduce((a, r) => a + r[k], 0);
        const orders = all('orders');
        const net = all('net');
        const total = { _id: 'all', name: 'All outlets', sales: all('sales'), orders, average: orders ? Math.round(all('sales') / orders) : 0, discounts: all('discounts'), refunds: all('refunds'), foodCost: all('foodCost'), foodPercent: net ? Math.round((all('foodCost') / net) * 1000) / 10 : null };
        return <DataTable noTotals columns={columns} rows={rows.length > 1 ? [...rows, total] : rows} />;
      }}</Loading>
      <p className="mute">Food cost is stock used by recipes, including free meals, plus recorded wastage. Items without a recipe add nothing to it. The percentage is against sales without tax. Discounts include points used.</p>
    </>
  );
}
