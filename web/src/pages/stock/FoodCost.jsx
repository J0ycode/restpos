import { useState } from 'react';
import { useData } from '../../api.js';
import { Loading, rupees, Table, today, useApp, when } from '../../ui.jsx';

const FLAG = { ok: ['Healthy', 'ok'], thin: ['Thin margin', 'bad'], uncosted: ['Cost incomplete', 'gold'], 'no-recipe': ['No recipe', ''] };
export function FoodCost() {
  const { outlet } = useApp();
  const [min, setMin] = useState('60');
  const [thin, setThin] = useState(false);
  const state = useData(`/food-cost?min=${min}`);
  return (
    <>
      <div className="row"><label className="row">Flag margins below <select style={{ width: 'auto' }} value={min} onChange={(e) => setMin(e.target.value)}>{[40, 50, 55, 60, 65, 70, 75].map((n) => <option key={n} value={n}>{n}%</option>)}</select></label>
        <label className="check"><input type="checkbox" checked={thin} onChange={(e) => setThin(e.target.checked)} />Only flagged items</label></div>
      <p className="mute">Cost is the recipe at today’s average material cost. Prices are menu prices {outlet.taxInclusive ? 'with tax taken out' : 'before tax'}, without add-ons, discounts or platform fees.</p>
      <Loading state={state}>{(rows) => <Table rows={rows.filter((x) => !thin || x.flag === 'thin')} empty={thin ? 'No item is below this margin.' : 'No menu items yet.'} cols={[
        { label: 'Item', get: (x) => `${x.name} ${x.variant}` }, { label: 'Price', num: true, get: (x) => rupees(x.price) }, { label: 'Food cost', num: true, get: (x) => (x.margin === null ? '' : rupees(x.cost)) },
        { label: 'Left over', num: true, get: (x) => (x.margin === null ? '' : rupees(x.profit)) }, { label: 'Margin', num: true, get: (x) => (x.margin === null ? '' : `${x.margin}%`) },
        { label: 'Check', get: (x) => <><span className={`tag ${FLAG[x.flag][1]}`}>{FLAG[x.flag][0]}</span>{x.uncosted.length > 0 && <><br /><small className="mute">No cost for {x.uncosted.join(', ')}</small></>}</> }]} />}</Loading>
    </>
  );
}
export function Variance() {
  const [from, setFrom] = useState(() => today(new Date(Date.now() - 29 * 86400000)));
  const [to, setTo] = useState(() => today());
  const state = useData(from && to ? `/stock-variance?from=${from}&to=${to}` : null);
  return (
    <>
      <div className="row bar"><input type="date" aria-label="From" value={from} max={to} onChange={(e) => setFrom(e.target.value)} /><input type="date" aria-label="To" value={to} min={from} onChange={(e) => setTo(e.target.value)} /></div>
      <p className="mute">Expected is what recipes, purchases and recorded waste say should have been there at the last count. A minus means stock went missing, portions ran large or waste was not recorded.</p>
      <Loading state={state}>{({ rows, value }) => <Table rows={rows} empty="No stock was counted in these dates." cols={[
        { label: 'Material', get: (x) => x.name }, { label: 'Last count', get: (x) => when(x.last) }, { label: 'Expected', num: true, get: (x) => `${x.expected} ${x.unit}` }, { label: 'Counted', num: true, get: (x) => `${x.counted} ${x.unit}` },
        { label: 'Difference', num: true, get: (x) => <span className={x.diff < 0 ? 'bad-text' : ''}>{x.diff > 0 ? '+' : ''}{x.diff} {x.unit}</span> }, { label: 'Share of use', num: true, get: (x) => (x.pct === null ? '' : `${x.pct}%`) }, { label: 'Value', num: true, get: (x) => rupees(x.value) }]}
        foot={<tfoot><tr><td colSpan="6">Total</td><td className="num">{rupees(value)}</td></tr></tfoot>} />}</Loading>
    </>
  );
}
