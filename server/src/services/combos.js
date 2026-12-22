import { fail } from '../lib.js';
import { Item } from '../models.js';

const same = (a, b) => String(a) === String(b);
const partItem = (part, items) => items.find((i) => same(i._id, part.itemId));

/** Why a combo cannot be sold as it is set up, or an empty string. */
export function comboProblem(combo, items) {
  for (const part of combo.combo || []) {
    const item = partItem(part, items);
    if (!item) return `${combo.name}: a dish in it is no longer on the menu`;
    if (same(item._id, combo._id) || item.combo?.length) return `${combo.name}: a combo cannot contain another combo`;
    if (item.variants?.length && !item.variants.some((v) => v.name === part.variant)) return `${combo.name}: use one of these sizes for ${item.name}: ${item.variants.map((v) => v.name).join(', ')}`;
    if (!item.variants?.length && part.variant) return `${combo.name}: ${item.name} has no sizes`;
    if ((item.taxType || 'GST') !== 'GST' || (combo.taxType || 'GST') !== 'GST') return `${combo.name}: items with VAT cannot be part of a combo`;
    // One price for dishes with different rates is taxed at the highest of them.
    if (item.taxRate > combo.taxRate) return `${combo.name}: ${item.name} is taxed at ${item.taxRate}%, so the combo needs at least that rate`;
  }
  return '';
}

/** Checks a new or edited item, and every combo that contains it. */
export async function checkCombos(outletId, changed) {
  const items = (await Item.find({ outletId }).lean()).filter((i) => !same(i._id, changed._id));
  const all = [...items, changed];
  for (const c of all.filter((i) => i.combo?.length && (i === changed || i.combo.some((p) => same(p.itemId, changed._id))))) {
    const problem = comboProblem(c, all);
    if (problem) fail(400, problem);
  }
}

/** A dish in the combo that is sold out, or undefined. */
export const missingPart = (combo, items) => (combo.combo || []).map((p) => partItem(p, items)).find((i) => !i?.available);
export const contents = (combo, items) => (combo.combo || []).map((p) => `${p.qty} × ${[partItem(p, items)?.name, p.variant].filter(Boolean).join(' ')}`);
/** What goes on the order line, so a later menu change never alters an order. */
export const comboParts = (combo, items) => combo.combo.map((p) => {
  const item = partItem(p, items);
  return { itemId: item._id, name: item.name, variant: p.variant || '', qty: p.qty, station: item.station || '', status: 'new' };
});

/** One status for the whole combo. It counts as untouched only while no dish in it has been started. */
export function comboStatus(parts) {
  const all = (...s) => parts.every((p) => s.includes(p.status));
  if (all('served')) return 'served';
  if (all('ready', 'served')) return 'ready';
  return parts.filter((p) => p.station).every((p) => p.status === 'queued') ? 'queued' : 'preparing';
}

/** Everything one portion uses. complete is false when a dish in a combo has no recipe, so its cost is unknown. */
export function recipeFor(item, variant, items) {
  const own = (i, v) => (i?.recipe || []).filter((r) => !r.variant || r.variant === v);
  const rows = own(item, variant).map((r) => ({ materialId: r.materialId, qty: r.qty }));
  let complete = true;
  for (const p of item.combo || []) {
    const mine = own(partItem(p, items), p.variant);
    if (!mine.length) complete = false;
    rows.push(...mine.map((r) => ({ materialId: r.materialId, qty: r.qty * p.qty })));
  }
  return { rows, complete };
}
