import { useState } from 'react';
import { Copy } from 'lucide-react';
import { TAX_RATES } from '../../../shared/billing.js';
import { post, useData } from '../api.js';
import { Ask, Diet, Page, Records, rupees, Tabs, useAct, useApp } from '../ui.jsx';
import BulkEdit from './setup/BulkEdit.jsx';
import DishPhotoDialog from './setup/DishPhotoDialog.jsx';
import ImportExport from './setup/ImportExport.jsx';
import Schedules from './setup/Schedules.jsx';

export default function Menu() {
  const { may, outlet, outlets, user, toast } = useApp();
  const [tab, setTab] = useState('items');
  const [copy, setCopy] = useState(false);
  const [photo, setPhoto] = useState(null);
  const cats = useData('/categories');
  const addons = useData('/addons');
  const dishes = useData('/items');
  const manager = may('manager');
  const mats = useData(manager ? '/materials' : null);
  const [act, busy] = useAct();
  const pick = (s) => (s.data || []).map((x) => [x._id, x.unit ? `${x.name} (${x.unit})` : x.name]);
  const catName = (id) => cats.data?.find((c) => c._id === id)?.name;
  const views = {
    items: <Records path="/items" noun="item" canEdit={manager}
      cols={[{ label: 'Item', get: (i) => <><Diet diet={i.diet} />{i.name}{i.combo?.length > 0 && <> <span className="tag">Combo</span></>}</> }, { label: 'Code', get: (i) => i.code }, { label: 'Category', get: (i) => catName(i.categoryId) }, { label: 'Station', get: (i) => (i.combo?.length ? 'By dish' : i.station || 'Not cooked') }, { label: 'Tax', num: true, get: (i) => `${i.taxRate}%` }, { label: 'Price', num: true, get: (i) => (i.variants.length ? i.variants.map((v) => rupees(v.price)).join(' / ') : rupees(i.price)) }]}
      actions={(i, reload) => <>{manager && <button type="button" aria-label={`Photo: ${i.name}`} onClick={() => setPhoto({ item: i, reload })}>{i.photo ? 'Change photo' : 'Add photo'}</button>}<button type="button" disabled={busy} className={i.available ? '' : 'danger'} aria-pressed={i.available} onClick={() => act(async () => { await post(`/items/${i._id}/availability`, { available: !i.available }); reload(); })}>{i.available ? 'On sale' : 'Sold out'}</button></>}
      fields={[
        { name: 'name', label: 'Name', required: true }, { name: 'code', label: 'Short code', required: true, hint: 'Used for search and delivery platforms' },
        { name: 'categoryId', label: 'Category', type: 'select', required: true, options: pick(cats) }, { name: 'price', label: 'Price', type: 'money', required: true },
        { name: 'diet', label: 'Food type', type: 'select', required: true, initial: 'veg', options: [['veg', 'Vegetarian'], ['nonveg', 'Non-vegetarian'], ['egg', 'Contains egg']] },
        { name: 'station', label: 'Kitchen station', type: 'select', options: outlet.stations.map((s) => [s, s]), hint: 'Leave empty for things nobody cooks' },
        { name: 'taxRate', label: 'Tax rate', type: 'select', numeric: true, required: true, initial: outlet.defaultTaxRate, options: TAX_RATES.map((r) => [r, `${r}%`]) }, { name: 'taxType', label: 'Tax type', type: 'select', required: true, initial: 'GST', options: [['GST', 'GST'], ['VAT', 'VAT (alcohol)']] },
        { name: 'hsn', label: 'HSN or SAC code' }, { name: 'description', label: 'Description', type: 'area' },
        { name: 'available', label: 'On sale', type: 'check', initial: true }, { name: 'online', label: 'Show on table QR and website', type: 'check', initial: true },
        { name: 'variants', label: 'Sizes', type: 'rows', add: 'Add size', hint: 'A size price replaces the price above.', fields: [{ name: 'name', label: 'Size', required: true }, { name: 'price', label: 'Price ₹', type: 'money', required: true }] },
        { name: 'addonGroupIds', label: 'Add-on groups', type: 'multi', options: pick(addons) },
        { name: 'combo', label: 'Combo or thali', type: 'rows', add: 'Add dish', hint: 'Fill this in only when one price covers several dishes. Each dish goes to its own kitchen station and uses its own recipe. Choices such as spice level are not asked for these dishes, so add those add-on groups here.', fields: [{ name: 'itemId', label: 'Dish', type: 'select', required: true, options: (dishes.data || []).filter((i) => !i.combo?.length).map((i) => [i._id, i.name]) }, { name: 'variant', label: 'Size, if it has sizes' }, { name: 'qty', label: 'Quantity', type: 'number', required: true }] },
        { name: 'recipe', label: 'Recipe', type: 'rows', add: 'Add ingredient', hint: 'Taken from stock each time one portion goes to the kitchen. Name a size to use it for that size only.', fields: [{ name: 'materialId', label: 'Material', type: 'select', required: true, options: pick(mats) }, { name: 'qty', label: 'Quantity', type: 'number', required: true }, { name: 'variant', label: 'Size (all)' }] },
      ]} />,
    categories: <Records path="/categories" noun="category" cols={[{ label: 'Name', get: (c) => c.name }, { label: 'Order on screen', num: true, get: (c) => c.sort }]} fields={[{ name: 'name', label: 'Name', required: true }, { name: 'sort', label: 'Order on screen', type: 'number' }]} />,
    addons: <Records path="/addons" noun="add-on group" cols={[{ label: 'Name', get: (g) => g.name }, { label: 'Options', get: (g) => g.options.map((o) => o.name).join(', ') }, { label: 'Choose', get: (g) => `${g.min} to ${g.max || 'any'}` }]}
      fields={[{ name: 'name', label: 'Name', required: true }, { name: 'min', label: 'Guest must choose at least', type: 'number' }, { name: 'max', label: 'Guest can choose at most', type: 'number', hint: '0 means no limit' }, { name: 'options', label: 'Options', type: 'rows', keepId: true, add: 'Add option', fields: [{ name: 'name', label: 'Option', required: true }, { name: 'price', label: 'Extra ₹', type: 'money' }] }]} />,
    coupons: <Records path="/coupons" noun="coupon" toForm={(c) => ({ ...c, percent: c.value, flat: c.value })} fromForm={({ percent, flat, ...v }) => ({ ...v, value: v.kind === 'percent' ? percent : flat })} cols={[{ label: 'Code', get: (c) => c.code }, { label: 'Offer', get: (c) => (c.kind === 'percent' ? `${c.value}% off` : `${rupees(c.value)} off`) }, { label: 'Minimum order', num: true, get: (c) => rupees(c.minOrder) }, { label: 'Used', num: true, get: (c) => (c.usageLimit ? `${c.used} of ${c.usageLimit}` : c.used) }, { label: 'Active', get: (c) => (c.active ? 'Yes' : 'No') }]}
      fields={[{ name: 'code', label: 'Code', required: true }, { name: 'kind', label: 'Type', type: 'select', required: true, options: [['percent', 'Percent'], ['flat', 'Fixed amount']] }, { name: 'percent', label: 'Percent off', type: 'number', required: true, show: (v) => v.kind === 'percent' }, { name: 'flat', label: 'Amount off', type: 'money', required: true, show: (v) => v.kind === 'flat' }, { name: 'minOrder', label: 'Minimum order', type: 'money' }, { name: 'maxOff', label: 'Largest discount', type: 'money', hint: '0 means no limit' }, { name: 'usageLimit', label: 'Total uses', type: 'number', hint: '0 means no limit' }, { name: 'validFrom', label: 'From', type: 'date' }, { name: 'validTo', label: 'Until', type: 'date' }, { name: 'active', label: 'Active', type: 'check', initial: true }]} />,
    schedules: <Schedules />,
    bulk: <BulkEdit />,
    csv: <ImportExport />,
  };
  return (
    <Page title="Menu" actions={user.role === 'owner' && outlets.length > 1 && <button type="button" onClick={() => setCopy(true)}><Copy aria-hidden="true" />Copy menu to another outlet</button>}>
      {manager && <Tabs value={tab} onChange={setTab} tabs={[['items', 'Items'], ['categories', 'Categories'], ['addons', 'Add-ons'], ['coupons', 'Coupons'], ['schedules', 'Schedules'], ['bulk', 'Bulk edit'], ['csv', 'Import and export']]} />}
      <div key={tab} className="form">{views[tab]}</div>
      {photo && <DishPhotoDialog {...photo} onClose={() => setPhoto(null)} />}
      {copy && <Ask title="Copy menu" submit="Copy menu" onClose={() => setCopy(false)} fields={[{ name: 'toOutletId', label: 'To outlet', type: 'select', required: true, hint: 'Works only if that outlet has no items yet. Recipes are not copied.', options: outlets.filter((o) => o._id !== outlet._id).map((o) => [o._id, o.name]) }]} onSubmit={async (v) => toast(`Copied ${(await post('/menu/copy', v)).count} items`)} />}
    </Page>
  );
}
