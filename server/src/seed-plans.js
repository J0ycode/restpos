// npm run seed:plans -- <outlet-slug>    Adds sample meal plans and subscribers to an outlet that already has data. It only adds.
import { fileURLToPath } from 'node:url';
import { priceLine } from '../../shared/billing.js';
import { config } from './config.js';
import { connect, disconnect, init, sql } from './db.js';
import { fail, istDate, token } from './lib.js';
import * as M from './models.js';
import { DISHES, itemFrom, MATERIALS, PLANS } from './seed.js';
import { addDays, isOpen, upcoming, weekdayOf } from './services/meal-dates.js';
import { logIn } from './services/orders.js';
import {
  askExtra, checkStart, copyPlan, firstStart, MealExtra, MealSlot, oncePerKey, pause, Plan, PlanMenu, sell, settingsOf, skip, Subscription,
} from './services/subscriptions.js';

const [WEEKLY, MONTHLY] = PLANS.map((p) => p.terms.name);
const EXTRA = 'Fish fry';
// Written to the outlet's activity log at the very end. A later run sees it and leaves everything as staff have it by then.
const DONE = 'Sample meal plans added';

/* ---- what each subscriber does after paying ---- */
// Each step first looks for its own result, because an earlier run may have stopped right after it.
const nextMeal = async (sub, { settings, now }) => {
  const slots = await MealSlot.find({ subscriptionId: sub._id }).lean();
  const open = upcoming(sub, slots, istDate(now), now, settings).filter((m) => isOpen(settings, m.date, now));
  return open.find((m) => m.meal === 'lunch') ?? open[0];
};
const hasSkipped = (sub) => MealSlot.exists({ subscriptionId: sub._id, status: 'skipped' });

async function cancelLunch(sub, run) {
  if (await hasSkipped(sub)) return;
  const meal = await nextMeal(sub, run);
  if (!meal) return;
  await skip(sub, meal, 'customer', run.now);
  run.added['cancelled meals'] += 1;
}
async function askForFish(sub, run) {
  if (await MealExtra.exists({ subscriptionId: sub._id })) return;
  const fish = run.itemOf(EXTRA);
  // The same rule as askExtra. Without this check, one hidden dish would stop every run at this point.
  if (!fish.online || fish.addonGroupIds.length) {
    run.notes.push(`${sub.name} has no extra waiting, because ${EXTRA} cannot be asked for here.`);
    return;
  }
  const meal = await nextMeal(sub, run);
  if (!meal) return;
  await askExtra(sub, { ...meal, itemId: String(fish._id), variant: sizeOf(fish), qty: 1 }, run.now);
  run.added['extras waiting'] += 1;
}
async function pauseNextWeek(sub, run) {
  if (await hasSkipped(sub)) return;
  const today = istDate(run.now);
  // Tuesday to Thursday. Late on a Sunday it is already too late for Monday.
  const from = addDays(today, ((8 - weekdayOf(today)) % 7 || 7) + 1);
  run.added['cancelled meals'] += (await pause(sub, { from, to: addDays(from, 2) }, run.now)).skipped.length;
}

const SUBSCRIBERS = [
  { key: 'sample-1', planName: WEEKLY, name: 'Anita Nair', phone: '9800000011', portions: 1, type: 'pickup' },
  { key: 'sample-2', planName: MONTHLY, name: 'Rahul Menon', phone: '9800000012', portions: 2, type: 'delivery', address: '27 Gulmohar Street, Indiranagar, Bengaluru', next: cancelLunch },
  { key: 'sample-3', planName: WEEKLY, name: 'Fathima Sheikh', phone: '9800000013', portions: 1, type: 'delivery', address: '8 Jacaranda Lane, Domlur, Bengaluru', next: askForFish },
  { key: 'sample-4', planName: MONTHLY, name: 'Joseph Mathew', phone: '9800000014', portions: 1, type: 'pickup', next: pauseNextWeek },
  { key: 'sample-5', planName: WEEKLY, name: 'Meera Iyer', phone: '9800000015', portions: 1, type: 'pickup', request: true },
];

/* ---- the menu ---- */
const plain = (name) => (name ?? '').trim().toLowerCase();
const byName = (list, name) => list.find((x) => plain(x.name) === plain(name));
/** A plan meal names one size of a dish that has sizes. */
const sizeOf = (item) => item.variants[0]?.name ?? '';

/** The dish's own code, or the next number after it that neither the outlet nor another demo dish uses. */
function freeCode(code, items) {
  const used = new Set(items.map((i) => plain(i.code)));
  if (!used.has(plain(code))) return code;
  for (const d of DISHES) used.add(plain(d.code));
  const letters = code.replace(/\d+$/, '');
  for (let n = 1; ; n++) {
    const next = `${letters}${String(n).padStart(2, '0')}`;
    if (!used.has(plain(next))) return next;
  }
}

/** Adds the materials, categories and dishes that are missing. items gets the new dishes. */
async function addMenu(outlet, missing, items, added) {
  const outletId = outlet._id;
  const [materials, categories] = await Promise.all([M.Material.find({ outletId }), M.Category.find({ outletId }).sort({ sort: 1 })]);
  const needed = new Set(missing.flatMap((d) => Object.keys(d.recipe)));
  for (const m of MATERIALS.filter((x) => (x.group === 'Seafood' || needed.has(x.name)) && !byName(materials, x.name))) {
    materials.push(await M.Material.create({ outletId, ...m }));
    added.materials += 1;
  }
  for (const name of new Set(['Seafood', ...missing.map((d) => d.category)])) {
    if (byName(categories, name)) continue;
    categories.push(await M.Category.create({ outletId, name, sort: (categories.at(-1)?.sort ?? -1) + 1 }));
    added.categories += 1;
  }
  // The outlet may count a material in another unit, and then the demo's quantity would be wrong.
  const sameUnit = (name) => byName(materials, name).unit === MATERIALS.find((m) => m.name === name).unit;
  for (const d of missing) {
    const recipe = Object.fromEntries(Object.entries(d.recipe).filter(([name]) => sameUnit(name)));
    items.push(await M.Item.create({
      ...itemFrom({ ...d, recipe }, outletId, (name) => byName(categories, name)._id, (name) => byName(materials, name)._id),
      code: freeCode(d.code, items),
      // A station the outlet does not have would show on no kitchen screen.
      station: outlet.stations.includes(d.station) ? d.station : outlet.stations[0] ?? '',
    }));
    added.dishes += 1;
  }
}

/** Adds the plans and the weekly menus that are missing. plans gets the new ones. */
async function addPlans(outletId, plans, itemOf, added) {
  for (const { terms, menus } of PLANS) {
    let plan = byName(plans, terms.name);
    if (!plan) {
      plan = await Plan.create({ outletId, ...terms });
      plans.push(plan);
      added.plans += 1;
    }
    const have = await PlanMenu.find({ planId: plan._id }).lean();
    for (const { meal, weekday, dishes } of menus.filter((m) => !have.some((h) => h.meal === m.meal && h.weekday === m.weekday))) {
      const list = dishes.map(({ code, qty }) => {
        const item = itemOf(DISHES.find((d) => d.code === code).name);
        return { itemId: item._id, variant: sizeOf(item), qty };
      });
      await PlanMenu.create({ outletId, planId: plan._id, meal, weekday, dishes: list });
      added['menu slots'] += 1;
    }
  }
}

/* ---- the subscribers ---- */
async function addSubscriber({ key, planName, request, next, ...details }, run) {
  const { outlet, owner, settings, now, added } = run;
  const outletId = outlet._id;
  const { name, phone } = details;
  // The key is the guard against a second bill. Replacing a link removes it, so name and phone are looked at too.
  let sub = await Subscription.findOne({ outletId, $or: [{ requestKey: key }, { name, phone }] });
  if (!sub) {
    // A sale at the counter updates the customer who has this number, and that would be a real one.
    if (!request && await M.Customer.exists({ outletId, phone })) {
      run.notes.push(`${name} was left out, because a customer of this outlet already has that phone number.`);
      return;
    }
    const plan = byName(run.plans, planName);
    const fresh = { ...details, ...copyPlan(plan), outletId, requestKey: key, startDate: firstStart(settings, now) };
    sub = await oncePerKey(outletId, key, String(plan._id), phone, async () => {
      if (!request) return sell(outlet, new Subscription(fresh), { mode: 'cash' }, owner, now);
      checkStart(settings, fresh.startDate, now);
      return Subscription.create({ ...fresh, token: token() });
    });
    added[request ? 'waiting requests' : 'paid subscriptions'] += 1;
  }
  if (sub.status === 'active') await next?.(sub, run);
}

/** Adds what is missing and says what that was. Every rule about time uses now. */
export async function addSamplePlans(slug, now = new Date()) {
  if (!slug) throw new Error('Name the outlet: npm run seed:plans -- <outlet-slug>');
  // Looked up before init, so a wrong slug writes nothing at all. The slug is not repeated: it could be a pasted address.
  const [known] = await sql('SELECT "_id" FROM outlets WHERE "slug" = $1', [slug]);
  if (!known) throw new Error('No outlet has this slug. Nothing was added.');
  await init();
  const outlet = await M.Outlet.findById(known._id);
  const outletId = outlet._id;
  const added = {
    materials: 0, categories: 0, dishes: 0, plans: 0, 'menu slots': 0, 'paid subscriptions': 0, 'waiting requests': 0, 'cancelled meals': 0, 'extras waiting': 0,
  };
  const notes = [];
  if (await M.AuditLog.exists({ outletId, action: DONE })) return { added, notes, before: true };

  // Everything that could stop the sales is checked before the first write.
  const [owner, items, plans, groups] = await Promise.all([
    // Every owner reaches every outlet.
    M.User.findOne({ role: 'owner', active: true }).sort({ createdAt: 1 }),
    M.Item.find({ outletId }).sort({ createdAt: 1 }), Plan.find({ outletId }), M.AddonGroup.find({ outletId }),
  ]);
  if (!owner) fail(409, 'There is no owner account to bill the plans. Nothing was added.');
  const codes = new Set(PLANS.flatMap((p) => p.menus.flatMap((m) => m.dishes.map((d) => d.code))));
  const wanted = DISHES.filter((d) => codes.has(d.code));
  for (const { terms } of PLANS) if (byName(plans, terms.name)?.active === false) fail(409, `The plan ${terms.name} is not on sale. Put it on sale and run this again.`);
  for (const item of wanted.map((d) => byName(items, d.name)).filter(Boolean)) {
    // A plan meal picks no add-ons, so this refuses a dish that needs one, as the menu page does.
    priceLine(item, { variant: sizeOf(item), qty: 1 }, groups);
  }

  const itemOf = (name) => byName(items, name);
  await addMenu(outlet, wanted.filter((d) => !itemOf(d.name)), items, added);
  await addPlans(outletId, plans, itemOf, added);
  const run = { outlet, owner, settings: await settingsOf(outletId), now, plans, itemOf, added, notes };
  for (const s of SUBSCRIBERS) await addSubscriber(s, run);
  await logIn(null, outletId, { name: 'Sample data' }, DONE, `${WEEKLY}, ${MONTHLY}`);
  return { added, notes, before: false };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  let connected = false;
  try {
    // A hosted database that sleeps takes a while to answer the first time.
    await connect(config.databaseUrl, { timeout: 15000 });
    connected = true;
    const { added, notes, before } = await addSamplePlans(process.argv[2]);
    if (before) console.log('The sample meal plans were already added to this outlet. Nothing was added.');
    else console.log(['Sample meal plans added:', ...Object.entries(added).map(([what, n]) => `  ${what}: ${n}`), ...notes].join('\n'));
  } catch (e) {
    // The message of a connection error can hold the database's address, so only its code is shown.
    console.error('Sample meal plans:', connected && !e.syscall ? e.message : `The database could not be reached (${e.code ?? 'no answer'}). Check DATABASE_URL.`);
    process.exitCode = 1;
  }
  await disconnect();
}
