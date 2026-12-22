import { useState } from 'react';
import { post, useData } from '../../api.js';
import { Ask, Loading, Records, rupees, today, useApp } from '../../ui.jsx';

export default function Prepared() {
  const { may, toast } = useApp();
  const mats = useData('/materials');
  const [making, setMaking] = useState(null);
  const options = (mats.data || []).map((m) => [m._id, `${m.name} (${m.unit})`]);
  return (
    <>
      <p className="mute">Gravies, doughs and marinades you make in batches. Making a batch uses the raw materials and carries their cost into the prepared item. Add the prepared item under Materials first.</p>
      <Loading state={mats}>{() => <Records path="/preps" noun="batch recipe" canEdit={may('manager')} empty="No batch recipes yet."
        cols={[
          { label: 'Prepared item', get: (p) => p.name }, { label: 'One batch makes', num: true, get: (p) => `${p.yieldQty} ${p.unit}` }, { label: 'From', get: (p) => p.inputs.map((i) => `${i.name} ${i.qty} ${i.unit}`).join(', ') },
          { label: 'Batch cost', num: true, get: (p) => rupees(p.cost) }, { label: 'Cost per unit', num: true, get: (p) => rupees(Math.round(p.cost / p.yieldQty)) }, { label: 'In stock', num: true, get: (p) => `${p.stock} ${p.unit}` }]}
        actions={(p, reload) => <button type="button" className="primary" onClick={() => setMaking({ p, reload })}>Make</button>}
        fields={[
          { name: 'materialId', label: 'Prepared item', type: 'select', required: true, options }, { name: 'yieldQty', label: 'One batch makes', type: 'number', required: true, hint: 'In the unit of the prepared item, after cooking' },
          { name: 'inputs', label: 'Raw materials for one batch', type: 'rows', add: 'Add material', initial: [{ materialId: '', qty: '' }], fields: [{ name: 'materialId', label: 'Material', type: 'select', required: true, options }, { name: 'qty', label: 'Quantity', type: 'number', required: true }] },
          { name: 'shelfDays', label: 'Keeps for (days)', type: 'number', hint: 'Fills in the expiry date when you make a batch' }]} />}</Loading>
      {making && <Ask title={`Make ${making.p.name}`} submit="Make batch" onClose={() => setMaking(null)}
        value={{ times: 1, expiry: making.p.shelfDays ? today(new Date(Date.now() + making.p.shelfDays * 86400000)) : '' }}
        fields={[
          { name: 'times', label: 'Number of batches', type: 'number', required: true, hint: `One batch makes ${making.p.yieldQty} ${making.p.unit}` },
          { name: 'made', label: `Amount you got (${making.p.unit})`, type: 'number', keepEmpty: false, hint: 'Leave empty if it matched the recipe' },
          { name: 'expiry', label: 'Expiry date', type: 'date' }, { name: 'allowShort', label: 'Make it even if stock shows too little', type: 'check' }]}
        onSubmit={async (v) => {
          const out = await post(`/preps/${making.p._id}/make`, v);
          toast(`Made ${out.made} ${out.unit} of ${out.name} at ${rupees(out.unitCost)} per ${out.unit}`);
          making.reload();
        }} />}
    </>
  );
}
