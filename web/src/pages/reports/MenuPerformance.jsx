import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useData } from '../../api.js';
import { Loading, rupees, Table, today } from '../../ui.jsx';
import { saveCsv } from './csv.js';
import { cell, col, Dates } from './parts.jsx';

const TAG = { star: 'ok', loss: 'bad', norecipe: 'gold', nocost: 'gold' };
const columns = [col('name', 'Item'), col('variant', 'Size'), col('qty', 'Sold', 'num'), col('sales', 'Sales without tax', 'money'), col('price', 'Average price', 'money'), col('unitCost', 'Recipe cost', 'money'), col('unitMargin', 'Margin each', 'money'), col('marginPercent', 'Margin %'), col('totalMargin', 'Total margin', 'money'), col('label', 'Group'), col('action', 'Suggestion')];

export default function MenuPerformance() {
  const [dates, setDates] = useState([`${today().slice(0, 8)}01`, today()]);
  const [group, setGroup] = useState('');
  const state = useData(`/insights/menu?from=${dates[0]}&to=${dates[1]}`);
  return (
    <>
      <div className="row bar"><Dates value={dates} onChange={setDates} /><button type="button" disabled={!state.data?.rows.length} onClick={() => saveCsv({ columns, rows: state.data.rows }, `menu-${dates[0]}-to-${dates[1]}`)}>Download CSV</button></div>
      <Loading state={state}>{({ rows, popularFrom, goodMarginFrom }) => {
        const groups = [...new Map(rows.map((r) => [r.group, r.label]))];
        const missing = rows.filter((r) => r.group === 'norecipe').length;
        const picked = groups.some(([k]) => k === group) ? group : '';
        return <>
          {missing > 0 && <div className="card"><p>{missing} {missing === 1 ? 'item has' : 'items have'} no recipe, so the margin is unknown. <Link to="/menu">Add recipes on the Menu page</Link>.</p></div>}
          {rows.length > 0 && <>
            <p className="mute">In these dates an item counts as popular from {popularFrom} sold, and has a good margin from {rupees(goodMarginFrom)} each.</p>
            <div className="row"><select style={{ width: 'auto' }} aria-label="Group" value={picked} onChange={(e) => setGroup(e.target.value)}><option value="">All groups</option>{groups.map(([k, l]) => <option key={k} value={k}>{l} ({rows.filter((r) => r.group === k).length})</option>)}</select></div>
          </>}
          <Table rows={rows.filter((r) => !picked || r.group === picked)} empty="Nothing sold in these dates." cols={[
            { label: 'Item', get: (r) => `${r.name} ${r.variant}` }, { label: 'Sold', num: true, get: (r) => r.qty }, { label: 'Price', num: true, get: (r) => cell('money', r.price) }, { label: 'Recipe cost', num: true, get: (r) => cell('money', r.unitCost) },
            { label: 'Margin each', num: true, get: (r) => (r.unitMargin === null ? 'Unknown' : `${rupees(r.unitMargin)} (${r.marginPercent ?? 0}%)`) }, { label: 'Group', get: (r) => <span className={`tag ${TAG[r.group] || ''}`}>{r.label}</span> }, { label: 'Suggestion', get: (r) => r.action },
          ]} />
        </>;
      }}</Loading>
      <p className="mute">Prices are after discounts and without tax. Recipe cost uses today’s average material cost. Add-ons raise the price but have no recipe cost, so items sold with many add-ons can look better than they are.</p>
    </>
  );
}
