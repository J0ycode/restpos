import { useState } from 'react';
import { Ban, Check, CircleCheck } from 'lucide-react';
import { post, useData } from '../../api.js';
import { Diet, Empty, Form, Loading, rupees, Table, useAct, useApp } from '../../ui.jsx';

const show = (p) => (p.variants.length ? p.variants.map((v) => `${v.name} ${rupees(v.price)}`).join(', ') : rupees(p.price));

export default function BulkEdit() {
  const cats = useData('/categories');
  return <Loading state={cats}>{(list) => (list.length ? <div className="two"><Prices cats={list} /><Availability cats={list} /></div> : <Empty>Add a category and some items first.</Empty>)}</Loading>;
}
function Prices({ cats }) {
  const { toast } = useApp();
  const [plan, setPlan] = useState(null);
  const [act, busy] = useAct();
  const preview = async ({ categoryId, way, kind, percent, flat, round }) => {
    const size = kind === 'percent' ? percent : flat;
    const body = { categoryId: categoryId === 'all' ? null : categoryId, kind, change: way === 'down' ? -size : size, round };
    setPlan(null);
    setPlan({ body, ...(await post('/menu/prices/preview', body)) });
  };
  const save = () => act(async () => {
    const { count } = await post('/menu/prices', { ...plan.body, check: plan.check });
    toast(`${count} ${count === 1 ? 'price' : 'prices'} changed`);
    setPlan(null);
  });
  return (
    <section className="card">
      <h2>Change prices</h2>
      <Form submit="Preview" onSubmit={preview} fields={[
        { name: 'categoryId', label: 'Items in', type: 'select', required: true, initial: 'all', options: [['all', 'All categories'], ...cats.map((c) => [c._id, c.name])] },
        { name: 'way', label: 'Change', type: 'select', required: true, initial: 'up', options: [['up', 'Raise prices'], ['down', 'Lower prices']] },
        { name: 'kind', label: 'By', type: 'select', required: true, initial: 'percent', options: [['percent', 'Percent'], ['flat', 'Rupees']] },
        { name: 'percent', label: 'Percent', type: 'number', required: true, show: (v) => v.kind === 'percent' },
        { name: 'flat', label: 'Amount', type: 'money', required: true, show: (v) => v.kind === 'flat' },
        { name: 'round', label: 'Round to the nearest', type: 'select', numeric: true, required: true, initial: 100, options: [[0, 'No rounding'], [100, '₹1'], [500, '₹5'], [1000, '₹10']] },
      ]} />
      {plan && (plan.rows.length ? (
        <>
          <Table rows={plan.rows} cols={[{ label: 'Item', get: (r) => r.name }, { label: 'Now', num: true, get: (r) => show(r.before) }, { label: 'New', num: true, get: (r) => <strong>{show(r.after)}</strong> }]} />
          <div className="row end"><button type="button" onClick={() => setPlan(null)}>Cancel</button><button type="button" className="primary" disabled={busy} onClick={save}><Check aria-hidden="true" />Change {plan.rows.length} {plan.rows.length === 1 ? 'item' : 'items'}</button></div>
        </>
      ) : <Empty>No price would change.</Empty>)}
    </section>
  );
}
function Availability({ cats }) {
  const { toast } = useApp();
  const items = useData('/items');
  const [cat, setCat] = useState(cats[0]._id);
  const [off, setOff] = useState(() => new Set());
  const [act, busy] = useAct();
  const pickCat = (id) => {
    setCat(id);
    setOff(new Set());
  };
  const toggle = (id) => setOff((s) => {
    const next = new Set(s);
    if (!next.delete(id)) next.add(id);
    return next;
  });
  return (
    <section className="card">
      <h2>On sale or sold out</h2>
      <label className="field"><span>Category</span><select value={cat} onChange={(e) => pickCat(e.target.value)}>{cats.map((c) => <option key={c._id} value={c._id}>{c.name}</option>)}</select></label>
      <Loading state={items}>{(all) => {
        const mine = all.filter((i) => i.categoryId === cat);
        const chosen = mine.filter((i) => !off.has(i._id));
        const set = (available) => act(async () => {
          const { count } = await post('/menu/availability', { itemIds: chosen.map((i) => i._id), available });
          toast(`${count} ${count === 1 ? 'item' : 'items'} ${available ? 'put on sale' : 'marked sold out'}`);
          await items.reload();
        });
        if (!mine.length) return <Empty>No items in this category.</Empty>;
        return (
          <>
            <fieldset><legend>Items</legend>{mine.map((i) => <label key={i._id} className="check"><input type="checkbox" checked={!off.has(i._id)} onChange={() => toggle(i._id)} /><span><Diet diet={i.diet} />{i.name}</span>{!i.available && <span className="tag bad">Sold out</span>}</label>)}</fieldset>
            <div className="row end"><button type="button" disabled={busy || !chosen.length} onClick={() => set(true)}><CircleCheck aria-hidden="true" />Put on sale</button><button type="button" className="danger" disabled={busy || !chosen.length} onClick={() => set(false)}><Ban aria-hidden="true" />Mark sold out</button></div>
          </>
        );
      }}</Loading>
    </section>
  );
}
