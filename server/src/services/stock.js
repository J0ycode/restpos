import { Item, Material, StockMove } from '../models.js';
import { LotUse, StockLot } from '../modules/stock-plus.js';

export const round4 = (n) => Math.round(n * 10000) / 10000;

/** Move stock for sold lines. direction -1 consumes, +1 puts back. */
export async function moveForLines(order, sold, direction, by, session) {
  const lines = sold.flatMap((l) => [l, ...(l.parts || []).map((p) => ({ itemId: p.itemId, variant: p.variant, qty: p.qty * l.qty }))]);
  const items = await Item.find({ _id: { $in: lines.map((l) => l.itemId) } }, 'recipe').session(session);
  const need = new Map();
  for (const l of lines) {
    const item = items.find((i) => String(i._id) === String(l.itemId));
    for (const r of item?.recipe || []) {
      if (r.variant && r.variant !== l.variant) continue;
      const k = String(r.materialId);
      need.set(k, (need.get(k) || 0) + r.qty * l.qty);
    }
  }
  // Fixed order, so two kitchens tickets never lock the same materials in opposite order.
  for (const [id, qty] of [...need].sort()) {
    await moveStock({
      outletId: order.outletId, materialId: id, qty: direction * qty,
      kind: direction < 0 ? 'sale' : 'sale-return', ref: `Order ${order.number}`, by, orderId: order._id,
    }, session);
  }
}

/**
 * Dated stock is kept in lots. Stock going out is taken from the lot that expires first, then from undated stock.
 * This is an assumption about what the kitchen picked up, not a record of it. Pass lotId to take from one lot.
 */
async function takeFromLots({ outletId, materialId, qty, lotId, orderId }, session) {
  let need = qty;
  const lots = await StockLot.find({ outletId, materialId, left: { $gt: 0 }, ...(lotId && { _id: lotId }) }).sort({ expiry: 1, _id: 1 }).session(session);
  for (const lot of lots) {
    if (need <= 0) break;
    const take = Math.min(lot.left, need);
    lot.left = round4(lot.left - take);
    need = round4(need - take);
    await lot.save({ session });
    if (orderId) await LotUse.create([{ outletId, materialId, lotId: lot._id, orderId, qty: take }], { session });
  }
}
/** Undo takeFromLots for one order. Lots never hold more than the stock on hand. */
async function returnToLots({ outletId, materialId, qty, orderId, stock }, session) {
  const uses = await LotUse.find({ outletId, materialId, orderId, qty: { $gt: 0 } }).sort({ _id: -1 }).session(session);
  if (!uses.length) return;
  const held = await StockLot.find({ outletId, materialId, left: { $gt: 0 } }, 'left').session(session).lean();
  let back = Math.min(qty, Math.max(0, stock - held.reduce((a, l) => a + l.left, 0)));
  for (const use of uses) {
    if (back <= 0) break;
    const n = Math.min(use.qty, back);
    const lot = await StockLot.findOne({ _id: use.lotId, outletId }).session(session);
    lot.left = round4(lot.left + n);
    use.qty = round4(use.qty - n);
    back = round4(back - n);
    await lot.save({ session });
    await use.save({ session });
  }
}

export async function moveStock({ outletId, materialId, qty, kind, ref = '', note = '', by, rate, expiry, lotId, orderId }, session) {
  const m = await Material.findOne({ _id: materialId, outletId }).session(session);
  if (!m) return null;
  if (rate !== undefined && qty > 0) {
    // Weighted average cost. Negative stock carries no value.
    const held = Math.max(m.stock, 0);
    // Kept to a fraction of a paisa, because a gram of flour costs less than one.
    m.avgCost = round4((held * m.avgCost + qty * rate) / (held + qty));
  }
  m.stock = round4(m.stock + qty);
  await m.save({ session });
  await StockMove.create([{ outletId, materialId, qty, cost: rate ?? m.avgCost, kind, ref, note, by }], { session });
  if (qty < 0) await takeFromLots({ outletId, materialId, qty: -qty, lotId, orderId }, session);
  else if (qty > 0 && expiry) {
    // Anything that only covers negative stock has been used already.
    await StockLot.create([{ outletId, materialId, qty, left: Math.min(qty, Math.max(0, m.stock)), rate: rate ?? m.avgCost, expiry, ref }], { session });
  } else if (qty > 0 && kind === 'sale-return' && orderId) await returnToLots({ outletId, materialId, qty, orderId, stock: m.stock }, session);
  return m;
}
