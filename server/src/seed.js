// Fills an EMPTY database with a demo restaurant. Refuses to touch one that already has data.
import { fileURLToPath } from 'node:url';
import { config } from './config.js';
import { connect, disconnect, init } from './db.js';
import { hashPassword, istDate, token } from './lib.js';
import * as M from './models.js';
// Importing these also registers the subscription tables, so init() creates them.
import { Plan, PlanMenu } from './services/subscriptions.js';

/* ---- the demo menu and plans, which seed-plans.js uses too ---- */
const CATEGORIES = ['Starters', 'Seafood', 'Tandoor', 'Mains', 'Breads', 'Rice', 'Desserts', 'Drinks'];
export const MATERIALS = [
  ['Paneer', 'kg', 12, 3, 38000, 'Dairy'], ['Chicken', 'kg', 18, 5, 24000, 'Meat'], ['Basmati rice', 'kg', 40, 10, 11000, 'Dry goods'], ['Wheat flour', 'kg', 30, 8, 4200, 'Dry goods'],
  ['Butter', 'kg', 5, 2, 52000, 'Dairy'], ['Tomato', 'kg', 15, 5, 3500, 'Vegetables'], ['Onion', 'kg', 20, 5, 3000, 'Vegetables'], ['Milk', 'l', 14, 6, 5600, 'Dairy'], ['Black lentils', 'kg', 8, 2, 13000, 'Dry goods'],
  ['Potato', 'kg', 3, 5, 2800, 'Vegetables'], ['Lime', 'pc', 90, 30, 400, 'Vegetables'], ['Water bottle', 'pc', 96, 24, 1200, 'Drinks'],
  ['Seer fish', 'kg', 10, 3, 70000, 'Seafood'], ['Prawns', 'kg', 8, 2, 55000, 'Seafood'], ['Squid', 'kg', 6, 2, 40000, 'Seafood'], ['Crab', 'kg', 6, 2, 45000, 'Seafood'],
].map(([name, unit, stock, minStock, avgCost, group]) => ({ name, unit, stock, minStock, avgCost, group }));
const dish = (code, name, category, price, diet, station, recipe, more = {}) => ({ code, name, category, price, diet, station, recipe, more });
const half = (a, b) => ({ variants: [{ name: 'Half', price: a }, { name: 'Full', price: b }] });
export const DISHES = [
  dish('ST01', 'Crisp corn kernels', 'Starters', 19000, 'veg', 'Kitchen', {}),
  dish('ST02', 'Potato cumin bites', 'Starters', 17000, 'veg', 'Kitchen', { Potato: 0.2 }),
  dish('ST03', 'Pepper chicken fry', 'Starters', 28000, 'nonveg', 'Kitchen', { Chicken: 0.2, Onion: 0.05 }),
  dish('ST04', 'Masala omelette', 'Starters', 12000, 'egg', 'Kitchen', { Onion: 0.04 }),
  dish('SF01', 'Fish fry', 'Seafood', 22000, 'nonveg', 'Kitchen', { 'Seer fish': 0.2 }),
  dish('SF02', 'Prawn fry', 'Seafood', 28000, 'nonveg', 'Kitchen', { Prawns: 0.2, Onion: 0.05 }),
  dish('SF03', 'Squid roast', 'Seafood', 26000, 'nonveg', 'Kitchen', { Squid: 0.2, Onion: 0.08 }),
  dish('SF04', 'Fish curry', 'Seafood', 24000, 'nonveg', 'Kitchen', { 'Seer fish': 0.18, Tomato: 0.1, Onion: 0.05 }),
  dish('SF05', 'Prawn masala', 'Seafood', 30000, 'nonveg', 'Kitchen', { Prawns: 0.2, Tomato: 0.12, Onion: 0.08 }),
  dish('SF06', 'Crab roast', 'Seafood', 38000, 'nonveg', 'Kitchen', { Crab: 0.35, Onion: 0.08, Tomato: 0.08 }),
  dish('SF07', 'Seafood meal', 'Seafood', 26000, 'nonveg', 'Kitchen', { 'Basmati rice': 0.15, 'Seer fish': 0.2 }, { description: 'Rice, fish curry, fish fry, thoran and pickle' }),
  dish('TN01', 'Paneer tikka', 'Tandoor', 27000, 'veg', 'Tandoor', { Paneer: 0.18, Onion: 0.05 }),
  dish('TN02', 'Tandoori chicken', 'Tandoor', 26000, 'nonveg', 'Tandoor', { Chicken: 0.4 }, half(26000, 46000)),
  dish('TN03', 'Charred broccoli', 'Tandoor', 25000, 'veg', 'Tandoor', {}),
  dish('MN01', 'Paneer butter masala', 'Mains', 29000, 'veg', 'Kitchen', { Paneer: 0.16, Butter: 0.03, Tomato: 0.15 }, { addons: true }),
  dish('MN02', 'Butter chicken', 'Mains', 36000, 'nonveg', 'Kitchen', { Chicken: 0.22, Butter: 0.04, Tomato: 0.15 }, { addons: true }),
  dish('MN03', 'Slow-cooked black dal', 'Mains', 24000, 'veg', 'Kitchen', { 'Black lentils': 0.08, Butter: 0.02 }),
  dish('MN04', 'Home-style egg curry', 'Mains', 22000, 'egg', 'Kitchen', { Tomato: 0.1, Onion: 0.08 }),
  dish('BR01', 'Tandoori roti', 'Breads', 3000, 'veg', 'Tandoor', { 'Wheat flour': 0.06 }),
  dish('BR02', 'Butter naan', 'Breads', 6000, 'veg', 'Tandoor', { 'Wheat flour': 0.09, Butter: 0.01 }),
  dish('BR03', 'Garlic naan', 'Breads', 7000, 'veg', 'Tandoor', { 'Wheat flour': 0.09 }),
  dish('RC01', 'Vegetable biryani', 'Rice', 24000, 'veg', 'Kitchen', { 'Basmati rice': 0.15 }),
  dish('RC02', 'Chicken biryani', 'Rice', 32000, 'nonveg', 'Kitchen', { 'Basmati rice': 0.15, Chicken: 0.2 }),
  dish('RC03', 'Jeera rice', 'Rice', 16000, 'veg', 'Kitchen', { 'Basmati rice': 0.14 }),
  dish('RC04', 'Fish biryani', 'Rice', 30000, 'nonveg', 'Kitchen', { 'Basmati rice': 0.15, 'Seer fish': 0.18 }),
  dish('RC05', 'Prawn biryani', 'Rice', 34000, 'nonveg', 'Kitchen', { 'Basmati rice': 0.15, Prawns: 0.18 }),
  dish('DS01', 'Warm gulab jamun', 'Desserts', 11000, 'veg', 'Kitchen', { Milk: 0.1 }),
  dish('DS02', 'Saffron kulfi', 'Desserts', 13000, 'veg', '', { Milk: 0.15 }),
  dish('DR01', 'Fresh lime soda', 'Drinks', 9000, 'veg', 'Bar', { Lime: 1 }),
  dish('DR02', 'Masala chai', 'Drinks', 5000, 'veg', 'Bar', { Milk: 0.1 }),
  dish('DR03', 'Water bottle', 'Drinks', 3000, 'veg', '', { 'Water bottle': 1 }),
];
// Monday to Saturday, in order. Each dish is its code and how many, if more than one.
const lunch = [[['SF07']], [['RC04']], [['SF04'], ['RC03']], [['RC02']], [['SF07']], [['RC05']]];
const dinner = [[['SF04'], ['BR01', 3]], [['SF01'], ['RC03']], [['SF05'], ['BR01', 3]], [['RC04']], [['SF03'], ['RC03']], [['SF01'], ['BR01', 3]]];
/** The demo meal plans, with the same food every week. */
export const PLANS = [
  ['Weekly seafood lunch', 'weekly', 6, 120000, { lunch }],
  ['Monthly seafood lunch and dinner', 'monthly', 48, 880000, { lunch, dinner }],
].map(([name, period, mealCount, price, week]) => ({
  terms: { name, period, price, taxRate: 5, weekdays: [1, 2, 3, 4, 5, 6], meals: Object.keys(week), mealCount },
  menus: Object.entries(week).flatMap(([meal, days]) => days.map((dishes, i) => ({ meal, weekday: i + 1, dishes: dishes.map(([code, qty = 1]) => ({ code, qty })) }))),
}));
/** One dish of the list as a menu item. categoryId and materialId give the outlet's own id for a name. */
export const itemFrom = ({ category, recipe, more: { addons, ...more }, ...d }, outletId, categoryId, materialId) => ({
  ...d, outletId, categoryId: categoryId(category), taxRate: 5, hsn: '996331', ...more,
  recipe: Object.entries(recipe).map(([name, qty]) => ({ materialId: materialId(name), qty, variant: '' })),
});

export async function seed(password) {
  await init();
  if (await M.Outlet.exists({})) throw new Error('The database already has data. Seed skipped.');
  const [main, second] = await M.Outlet.create([
    { name: 'Neem Street Kitchen, Indiranagar', code: 'IN', slug: 'neem-indiranagar', address: '12 Neem Street, Indiranagar, Bengaluru', phone: '080 4000 1000', upiId: 'demo@example', footer: 'Thank you. See you again soon.', servicePct: 5, packagingFee: 2000, deliveryFee: 4000, markup: { pickup: 0, delivery: 5, aggregator: 20 }, stations: ['Kitchen', 'Tandoor', 'Bar'] },
    { name: 'Neem Street Kitchen, Jayanagar', code: 'JN', slug: 'neem-jayanagar', address: '4 Lake Road, Jayanagar, Bengaluru', phone: '080 4000 2000', stations: ['Kitchen'] },
  ]);
  const outletId = main._id;
  const passwordHash = await hashPassword(password);
  await M.User.create([
    ['Asha Rao', 'owner', 0, [main._id, second._id]], ['Dev Menon', 'manager', 4500000], ['Farah Khan', 'cashier', 2400000], ['Kiran Das', 'captain', 2000000], ['Tenzin Lama', 'kitchen', 2800000],
  ].map(([name, role, salary, outletIds]) => ({ name, loginId: role, role, salary, outletIds: outletIds || [main._id], passwordHash })));

  const cats = await M.Category.create(CATEGORIES.map((name, sort) => ({ outletId, name, sort })));
  const mats = await M.Material.create(MATERIALS.map((m) => ({ outletId, ...m })));
  const [spice, extras] = await M.AddonGroup.create([
    { outletId, name: 'Spice level', min: 1, max: 1, options: [{ name: 'Mild', price: 0 }, { name: 'Medium', price: 0 }, { name: 'Hot', price: 0 }] },
    { outletId, name: 'Extras', min: 0, max: 3, options: [{ name: 'Extra butter', price: 3000 }, { name: 'Extra gravy', price: 5000 }, { name: 'Onion salad', price: 2000 }] },
  ]);
  const idIn = (list) => (name) => list.find((x) => x.name === name)._id;
  const items = await M.Item.create(DISHES.map((d) => ({
    ...itemFrom(d, outletId, idIn(cats), idIn(mats)), ...(d.more.addons && { addonGroupIds: [spice._id, extras._id] }),
  })));
  for (const { terms, menus } of PLANS) {
    const plan = await Plan.create({ outletId, ...terms });
    await PlanMenu.create(menus.map((m) => ({
      ...m, outletId, planId: plan._id, dishes: m.dishes.map(({ code, qty }) => ({ itemId: items.find((i) => i.code === code)._id, variant: '', qty })),
    })));
  }
  const t = (area, list) => list.map(([name, seats]) => ({ outletId, area, name, seats, token: token() }));
  await M.Table.create([
    ...t('Main hall', [['T1', 2], ['T2', 2], ['T3', 4], ['T4', 4], ['T5', 4], ['T6', 6], ['T7', 6], ['T8', 8]]),
    ...t('Terrace', [['R1', 2], ['R2', 2], ['R3', 4], ['R4', 4]]), ...t('Family room', [['F1', 8], ['F2', 10]]),
  ]);
  await M.Coupon.create([{ outletId, code: 'WELCOME10', kind: 'percent', value: 10, minOrder: 50000, maxOff: 15000 }, { outletId, code: 'FLAT75', kind: 'flat', value: 7500, minOrder: 60000 }]);
  await M.Supplier.create([{ outletId, name: 'City Dairy Supplies', phone: '9800000001' }, { outletId, name: 'Morning Market Vegetables', phone: '9800000002' }]);
  await M.Customer.create({ outletId, name: 'Sample Guest', phone: '9800000010', points: 120 });
  await M.Expense.create({ outletId, date: istDate(), category: 'Gas', amount: 180000, mode: 'upi', by: 'Dev Menon' });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (!process.env.SEED_PASSWORD) throw new Error('SEED_PASSWORD is not set. Run "npm run setup" first.');
  await connect(config.databaseUrl, { timeout: 5000 });
  try {
    await seed(process.env.SEED_PASSWORD);
    console.log('Demo data added. Sign in as owner with SEED_PASSWORD from server/.env');
  } catch (e) {
    console.error(e.message);
    process.exitCode = 1;
  }
  await disconnect();
}
