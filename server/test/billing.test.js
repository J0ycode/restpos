import assert from 'node:assert/strict';
import { test } from 'node:test';
import { allocate, computeTotals, priceLine } from '../../shared/billing.js';

const line = (unitPrice, qty = 1, taxRate = 5, more = {}) => ({ unitPrice, qty, taxRate, taxType: 'GST', status: 'new', ...more });

test('allocate never loses a paisa', () => {
  for (const total of [1, 2, 100, 9999]) {
    const out = allocate(total, [3333, 3333, 3334, 1]);
    assert.equal(out.reduce((a, b) => a + b), total);
  }
});
test('tax on top of the price, rounded to a rupee', () => {
  const t = computeTotals({ lines: [line(10000, 2), line(5050, 1, 18)], type: 'pickup' });
  assert.equal(t.subtotal, 25050);
  assert.deepEqual(t.taxes.map((x) => [x.rate, x.taxable, x.cgst, x.sgst]), [[5, 20000, 500, 500], [18, 5050, 455, 455]]);
  assert.equal(t.total, 27000);
  assert.equal(t.taxable + t.tax + t.roundOff, t.total);
});
test('tax inside the price keeps the total', () => {
  const t = computeTotals({ lines: [line(10500)], type: 'pickup', taxInclusive: true });
  assert.equal(t.total, 10500);
  assert.equal(t.taxable, 10000);
});
test('discount lowers taxable value, respects cap and minimum', () => {
  const lines = [line(100000)];
  assert.equal(computeTotals({ lines, type: 'pickup', discount: { kind: 'percent', value: 50, maxOff: 10000 } }).taxable, 90000);
  assert.equal(computeTotals({ lines, type: 'pickup', discount: { kind: 'flat', value: 5000, minOrder: 200000 } }).discount, 0);
  assert.equal(computeTotals({ lines, type: 'pickup', discount: { kind: 'flat', value: 500000 }, redeemValue: 900 }).total, 0);
});
test('void lines are free and service charge is dine-in only', () => {
  const lines = [line(10000), line(99900, 1, 5, { status: 'void' })];
  assert.equal(computeTotals({ lines, type: 'pickup', servicePct: 10 }).total, 10500);
  assert.equal(computeTotals({ lines, type: 'dinein', servicePct: 10 }).service, 1000);
});
test('priceLine checks sizes and add-on limits', () => {
  const item = { _id: 'i', name: 'Dal', price: 100, variants: [{ name: 'Full', price: 20000 }], addonGroupIds: ['g'], taxRate: 5 };
  const groups = [{ _id: 'g', name: 'Spice', min: 1, max: 1, options: [{ _id: 'a', name: 'Hot', price: 1000 }, { _id: 'b', name: 'Mild', price: 0 }] }];
  assert.equal(priceLine(item, { variant: 'Full', addons: ['a'], qty: 1 }, groups, 10).unitPrice, 23100);
  assert.throws(() => priceLine(item, { variant: 'Big', addons: ['a'], qty: 1 }, groups), /size/);
  assert.throws(() => priceLine(item, { variant: 'Full', qty: 1 }, groups), /at least 1/);
  assert.throws(() => priceLine(item, { variant: 'Full', addons: ['a', 'b'], qty: 1 }, groups), /at most 1/);
  assert.throws(() => priceLine(item, { variant: 'Full', addons: ['a', 'zz'], qty: 1 }, groups), /not available/);
});
