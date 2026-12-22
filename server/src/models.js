import mongoose from 'mongoose';

const { Schema, model } = mongoose;
const Id = Schema.Types.ObjectId;
const outletId = { type: Id, ref: 'Outlet', required: true, index: true };
const S = (def, indexes = []) => {
  const s = new Schema(def, { timestamps: true });
  indexes.forEach(([keys, opts]) => s.index(keys, opts));
  return s;
};
const uniq = (field) => [[{ outletId: 1, [field]: 1 }, { unique: true }]];

export const Outlet = model('Outlet', S({
  name: { type: String, required: true },
  code: { type: String, required: true, unique: true },
  slug: { type: String, required: true, unique: true },
  address: String, phone: String, gstin: String, fssai: String, upiId: String, footer: String,
  taxInclusive: { type: Boolean, default: false },
  defaultTaxRate: { type: Number, default: 5 },
  servicePct: { type: Number, default: 0 },
  packagingFee: { type: Number, default: 0 },
  deliveryFee: { type: Number, default: 0 },
  markup: { pickup: { type: Number, default: 0 }, delivery: { type: Number, default: 0 }, aggregator: { type: Number, default: 0 } },
  maxCashierDiscount: { type: Number, default: 10 },
  pointsPer100: { type: Number, default: 1 },
  pointValue: { type: Number, default: 100 },
  webOrdering: { type: Boolean, default: true },
  stations: { type: [String], default: ['Kitchen'] },
  integrationSecret: { type: String, select: false },
  // A printer on the restaurant's network. use is a kitchen station, or *bills.
  printers: [{ name: String, host: String, use: String, width: { type: Number, default: 48 } }],
  printToken: { type: String, select: false, index: true },
}));

export const User = model('User', S({
  name: { type: String, required: true },
  loginId: { type: String, required: true },
  passwordHash: { type: String, required: true, select: false },
  role: { type: String, enum: ['owner', 'manager', 'cashier', 'captain', 'kitchen'], required: true },
  outletIds: [{ type: Id, ref: 'Outlet' }],
  phone: String,
  salary: { type: Number, default: 0 },
  active: { type: Boolean, default: true },
  tokenVersion: { type: Number, default: 0 },
}, [[{ loginId: 1 }, { unique: true, partialFilterExpression: { loginId: { $type: 'string' } } }]]));
/** Sign-ins ended early by signing out. Each one is dropped once its cookie would have expired anyway. */
export const EndedSession = model('EndedSession', new Schema({ _id: String, expiresAt: { type: Date, index: { expireAfterSeconds: 0 } } }));

export const Category = model('Category', S({ outletId, name: String, sort: { type: Number, default: 0 } }, uniq('name')));
export const AddonGroup = model('AddonGroup', S({
  outletId, name: String, min: { type: Number, default: 0 }, max: { type: Number, default: 0 },
  options: [{ name: String, price: Number }],
}));
export const Item = model('Item', S({
  outletId, name: String, code: String, categoryId: { type: Id, ref: 'Category' }, description: String,
  diet: { type: String, enum: ['veg', 'nonveg', 'egg'], default: 'veg' },
  price: Number, variants: [{ _id: false, name: String, price: Number }],
  addonGroupIds: [Id], taxRate: Number, taxType: { type: String, enum: ['GST', 'VAT'], default: 'GST' },
  hsn: String, station: String,
  available: { type: Boolean, default: true }, online: { type: Boolean, default: true },
  recipe: [{ _id: false, materialId: Id, qty: Number, variant: String }],
  // A combo or thali: one price for several dishes.
  combo: [{ _id: false, itemId: Id, variant: String, qty: Number }],
  photo: Id,
}, uniq('code')));
/** A dish photo for the guest pages. A new photo gets a new id, so browsers can keep each one for good. */
export const ItemPhoto = model('ItemPhoto', S({ outletId, itemId: { type: Id, required: true, index: true }, data: { type: Buffer, required: true } }));

export const Table = model('Table', S({
  outletId, name: String, area: String, seats: Number,
  token: { type: String, unique: true }, touchedAt: Date,
}, uniq('name')));

const Line = new Schema({
  itemId: Id, name: String, variant: String, addons: [{ _id: false, optionId: String, name: String, price: Number }],
  qty: Number, note: String, unitPrice: Number, taxRate: Number, taxType: String, hsn: String, station: String,
  status: { type: String, enum: ['requested', 'new', 'queued', 'preparing', 'ready', 'served', 'void'], default: 'new' },
  kotNo: Number, sentAt: Date, readyAt: Date, voidReason: String, voidBy: String, voidedAt: Date,
  off: { kind: { type: String, enum: ['percent', 'flat', 'free'] }, value: Number, reason: String, by: String },
  // The dishes in one combo. Each is cooked at its own station, and qty is for one combo.
  parts: { type: [{ _id: false, itemId: Id, name: String, variant: String, qty: Number, station: String, status: String }], default: undefined },
  // The guest link that asked for this item.
  via: String,
});
const orderSchema = S({
  outletId, clientId: String, guestKeys: { type: [String], default: undefined }, externalId: String, trackToken: { type: String, unique: true },
  // One link for each guest phone at a table. It shows the whole bill only once staff have accepted an order from it.
  guestLinks: [{ _id: false, token: String, keys: [String], trusted: Boolean, customer: { name: String, phone: String, address: String } }],
  number: Number,
  type: { type: String, enum: ['dinein', 'pickup', 'delivery'] },
  channel: { type: String, enum: ['pos', 'qr', 'web', 'zomato', 'swiggy'], default: 'pos' },
  tableId: { type: Id, index: true }, tableName: String, covers: { type: Number, default: 1 },
  customerId: { type: Id, index: true }, customer: { name: String, phone: String, address: String },
  status: { type: String, enum: ['open', 'billed', 'paid', 'refunded', 'cancelled', 'nocharge'], default: 'open' },
  noCharge: { kind: { type: String, enum: ['staff', 'guest'] }, reason: String, by: String, at: Date },
  needsAccept: { type: Boolean, default: false }, prepaid: { type: Boolean, default: false },
  stage: { type: String, enum: ['preparing', 'ready', 'dispatched', 'delivered'], default: 'preparing' }, rider: String,
  lines: [Line],
  discount: { kind: String, value: Number, reason: String, by: String, approvedOff: Number, couponId: Id, code: String, minOrder: Number, maxOff: Number },
  redeemPoints: { type: Number, default: 0 }, earnedPoints: { type: Number, default: 0 }, pointValue: Number,
  servicePct: Number, packaging: Number, delivery: Number, taxInclusive: Boolean, defaultTaxRate: Number,
  totals: { type: Schema.Types.Mixed, default: {} },
  payments: [{ _id: false, mode: String, amount: Number, ref: String, gateway: String, at: Date, by: String }],
  tips: [{ _id: false, mode: String, amount: Number, at: Date, by: String }],
  refunds: [{ _id: false, mode: String, amount: Number, ref: String, reason: String, at: Date, by: String }],
  // How a counter sale made without a connection reached the kitchen: on paper from the till, or unknown.
  offline: { type: String, enum: ['paper', 'check'] },
  // What each send contained, so a repeat after a lost reply is told apart from a changed one.
  sentAs: String, rounds: { type: [{ _id: false, key: String, sentAs: String }], default: undefined },
  kotPrints: { type: [Number], default: undefined }, billPrints: { type: [String], default: undefined },
  // The guest asked for WhatsApp updates about this order.
  updates: Boolean,
  invoiceNo: String, billedAt: Date, paidAt: Date, cancelReason: String,
  createdBy: { type: Id, ref: 'User' }, staffName: String,
}, [
  [{ outletId: 1, status: 1, createdAt: -1 }],
  [{ outletId: 1, paidAt: -1 }],
  [{ outletId: 1, 'refunds.at': 1 }],
  [{ outletId: 1, 'lines.voidedAt': 1 }],
  [{ outletId: 1, 'lines.status': 1 }],
  [{ outletId: 1, clientId: 1 }, { unique: true, partialFilterExpression: { clientId: { $type: 'string' } } }],
  // One guest request can never be saved twice, on this order or another.
  [{ outletId: 1, guestKeys: 1 }, { unique: true, partialFilterExpression: { guestKeys: { $exists: true } } }],
  [{ 'guestLinks.token': 1 }],
  [{ outletId: 1, channel: 1, externalId: 1 }, { unique: true, partialFilterExpression: { externalId: { $type: 'string' } } }],
  [{ outletId: 1, invoiceNo: 1 }, { unique: true, partialFilterExpression: { invoiceNo: { $type: 'string' } } }],
]);
export const Order = model('Order', orderSchema);
export const Counter = model('Counter', new Schema({ _id: String, seq: { type: Number, default: 0 } }));

export const Customer = model('Customer', S({
  outletId, name: String, phone: String, email: String, address: String, birthday: String, notes: String,
  points: { type: Number, default: 0 }, due: { type: Number, default: 0 },
  visits: { type: Number, default: 0 }, spent: { type: Number, default: 0 }, lastVisit: Date,
}, uniq('phone')));
export const Coupon = model('Coupon', S({
  outletId, code: String, kind: { type: String, enum: ['percent', 'flat'] }, value: Number,
  minOrder: { type: Number, default: 0 }, maxOff: { type: Number, default: 0 },
  validFrom: String, validTo: String, usageLimit: { type: Number, default: 0 },
  used: { type: Number, default: 0 }, active: { type: Boolean, default: true },
}, uniq('code')));
export const Feedback = model('Feedback', S({ outletId, orderId: { type: Id, unique: true }, rating: Number, comment: String, name: String, phone: String }));
export const Reservation = model('Reservation', S({
  outletId, kind: { type: String, enum: ['booking', 'waitlist'], default: 'booking' }, name: String, phone: String,
  covers: Number, at: Date, tableId: Id, notes: String,
  status: { type: String, enum: ['booked', 'seated', 'cancelled', 'noshow'], default: 'booked' },
}, [[{ outletId: 1, at: 1 }]]));

export const Material = model('Material', S({
  outletId, name: String, unit: String, group: String,
  stock: { type: Number, default: 0 }, minStock: { type: Number, default: 0 }, avgCost: { type: Number, default: 0 },
}, uniq('name')));
export const StockMove = model('StockMove', S({
  outletId, materialId: { type: Id, ref: 'Material', index: true }, qty: Number, cost: Number,
  kind: { type: String, enum: ['purchase', 'sale', 'sale-return', 'wastage', 'count', 'transfer-in', 'transfer-out'] },
  ref: String, note: String, by: String,
}, [[{ outletId: 1, createdAt: -1 }]]));
export const Supplier = model('Supplier', S({ outletId, name: String, phone: String, gstin: String, address: String, due: { type: Number, default: 0 } }));
export const Purchase = model('Purchase', S({
  outletId, supplierId: { type: Id, ref: 'Supplier' }, billNo: String, date: String,
  lines: [{ _id: false, materialId: Id, name: String, qty: Number, rate: Number }],
  tax: Number, total: Number, paid: Number, by: String,
}));

export const Register = model('Register', S({
  outletId, openedBy: String, openingCash: Number, closedAt: Date, closedBy: String, countedCash: Number, expectedCash: Number, note: String, open: Boolean,
  notes: { type: [{ _id: false, value: Number, count: Number }], default: undefined }, coins: Number,
}, [[{ outletId: 1, open: 1 }, { unique: true, partialFilterExpression: { open: true } }]]));
export const CashMove = model('CashMove', S({ outletId, registerId: { type: Id, index: true }, kind: String, amount: Number, ref: String, by: String }));
export const Expense = model('Expense', S({ outletId, date: String, category: String, amount: Number, mode: String, note: String, by: String }, [[{ outletId: 1, date: 1 }]]));

export const Attendance = model('Attendance', S({
  outletId, userId: { type: Id, ref: 'User' }, date: String,
  status: { type: String, enum: ['present', 'half', 'leave', 'off', 'absent'], default: 'present' },
  // First time in and last time out. Breaks are the gaps between a lunch and a dinner shift.
  inAt: Date, outAt: Date, breaks: { type: [{ _id: false, from: Date, to: Date }], default: undefined },
}, [[{ outletId: 1, userId: 1, date: 1 }, { unique: true }]]));
export const Payslip = model('Payslip', S({
  outletId, userId: Id, name: String, month: String, salary: Number, days: Number, payable: Number,
  bonus: { type: Number, default: 0 }, deduction: { type: Number, default: 0 }, net: Number, paidAt: Date,
}, [[{ outletId: 1, userId: 1, month: 1 }, { unique: true }]]));
export const AuditLog = model('AuditLog', S({ outletId, by: String, action: String, detail: String }, [[{ outletId: 1, createdAt: -1 }]]));
