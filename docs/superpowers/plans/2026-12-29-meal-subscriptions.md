# Meal Subscriptions Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Customers order a weekly or monthly meal plan and manage each day's food from a private dashboard, while each due meal reaches the kitchen by itself.

**Architecture:** Date rules are pure functions in one file. A service holds the tables and every state change, and creates real orders through the existing order service. Thin route and page files sit on top. A one-minute job creates meals and notices, and a hosted schedule runs the same job while the server sleeps.

**Tech Stack:** Node 22+, Express 5, PostgreSQL through the app's own `db.js`, zod 4, React 19, Vite 8, `node:test`, `web-push` 4.

**Spec:** `docs/superpowers/specs/2026-12-29-meal-subscriptions-design.md`

## Global Constraints

- All dates and times are Indian time. Dates are `YYYY-MM-DD` and times are `HH:MM` strings. Money is integer paise.
- Defaults: `notifyAt` 17:00, `cutoff` 20:00, lunch 09:00 to 15:00, dinner 16:00 to 22:00. Every setting lies between 06:00 and 23:00.
- `notifyAt` is at least one hour before `cutoff`. Each `createAt` is before its `createUntil`.
- No WhatsApp, SMS or email. The only new dependency is `web-push`, in `server`.
- The server decides every cutoff. Pages only display it.
- Public replies never contain a phone number, an address or another subscription's data.
- Service functions that depend on time take `now` as their last argument, defaulting to `new Date()`.
- Customer pages have English and Hindi text in `web/src/pages/guest/text.jsx`. Staff pages are in English.
- `server/src/lib.js`, `server/src/routes/admin.js` and `server/test/limits.test.js` hold the user's own unfinished edits. Do not change, stage or commit them. Always `git add` named files.
- Work on branch `meal-subscriptions`. Do not push or deploy unless the user asks.

## Review Focus

1. The last meal is due at lunch and dinner at the same moment: only one is made, never more than `mealCount`. (Task 3)
2. The iPhone home-screen icon opens the dashboard, not the staff sign-in, although the app's manifest starts at `/`. (Task 5)
3. A plan's bill must not print an empty kitchen ticket or show on the kitchen screen. (Task 2)
4. A menu size is renamed after the menu was set: that subscriber's meal is not used and staff see a warning, while other subscribers still get theirs. (Task 3)
5. The customer double-taps "Send request" on a slow phone: one subscription, and both replies open the same dashboard. (Task 4)

## Files

| File | Responsibility |
|---|---|
| `server/src/services/meal-dates.js` | Pure rules: slots, cutoff, windows, expected end |
| `server/src/services/subscriptions.js` | Tables, selling, skipping, extras, creating meals and notices |
| `server/src/services/push.js` | Browser notifications |
| `server/src/modules/subscriptions.js` | Staff router and `publicRouter` |
| `server/src/run-due.js` | One run of the job, for the hosted schedule |
| `web/src/features/subscriptions.jsx` | Staff page, and the guest routes under `/plans` |
| `web/src/features/my-plan.jsx` | Guest route `/my-plan/:token` |
| `web/src/pages/guest/Plans.jsx`, `MealPlan.jsx` | Plan page and dashboard |
| `server/test/meal-dates.test.js`, `subscriptions.test.js` | Tests |

Tests in `subscriptions.test.js` copy the `before`/`after` setup, `call` and `ok` helpers from `server/test/guests.test.js`. Time rules are tested by passing `now` to service functions. Route tests set `cutoff` directly in the table: `23:59` means open and `00:00` means closed.

---

### Task 1: Date rules

**Files:** Create `server/src/services/meal-dates.js`; Test `server/test/meal-dates.test.js`

**Interfaces — Produces:**
- `MEALS = ['lunch', 'dinner']`
- `addDays(date, n): string`
- `weekdayOf(date): number`, where 0 is Sunday
- `at(date, time): Date`, reading both as Indian time
- `isOpen(settings, date, now): boolean`, true before `cutoff` on the day before `date`
- `windowOf(settings, date, meal): { from: Date, until: Date }`
- `isDue(sub, date, meal): boolean`, checking weekday, meal and `startDate` only
- `upcoming(sub, slots, from, now, settings): { date, meal }[]`, the remaining due slots in order, at most the meals left. It leaves out skipped and made slots, and slots whose window has ended
- `endDate(sub, slots, from, now, settings): string | null`, the date of the last upcoming slot
- `suggestCount(period, weekdays, meals): number`, for one week or four weeks

`settings` is `{ notifyAt, cutoff, lunch: { createAt, createUntil }, dinner: { createAt, createUntil } }`. `slots` is a list of `{ date, meal, status }`.

- [ ] **Step 1: Create the branch and install.** Run `git switch -c meal-subscriptions`, `npm install`, then `npm test`. Expected: all existing tests pass. If any fail, stop and report them before writing code.
- [ ] **Step 2: Write the failing tests**

```js
const S = { notifyAt: '17:00', cutoff: '20:00', lunch: { createAt: '09:00', createUntil: '15:00' }, dinner: { createAt: '16:00', createUntil: '22:00' } };
const sub = { startDate: '2030-01-07', weekdays: [1, 2, 3, 4, 5, 6], meals: ['lunch'], mealCount: 6 }; // Starts on a Monday.

test('the cutoff is 8 PM in India on the day before', () => {
  assert.equal(isOpen(S, '2030-01-08', new Date('2030-01-07T14:29:00Z')), true);  // 19:59
  assert.equal(isOpen(S, '2030-01-08', new Date('2030-01-07T14:30:00Z')), false); // 20:00
});
test('a skipped meal moves to the end, and Sundays are left out', () => {
  const now = new Date('2030-01-06T06:00:00Z');
  assert.equal(endDate(sub, [], '2030-01-07', now, S), '2030-01-12');
  assert.equal(endDate(sub, [{ date: '2030-01-08', meal: 'lunch', status: 'skipped' }], '2030-01-07', now, S), '2030-01-14');
});
test('made meals are used up', () => {
  const made = [{ date: '2030-01-07', meal: 'lunch', status: 'made' }];
  assert.equal(upcoming(sub, made, '2030-01-08', new Date('2030-01-07T12:00:00Z'), S).length, 5);
});
test('suggested lengths', () => {
  assert.equal(suggestCount('weekly', [1, 2, 3, 4, 5, 6], ['lunch', 'dinner']), 12);
  assert.equal(suggestCount('monthly', [1, 2, 3, 4, 5, 6], ['lunch']), 24);
});
```

- [ ] **Step 3: Run `node --test server/test/meal-dates.test.js`.** Expected: FAIL, module not found.
- [ ] **Step 4: Implement the functions above.** `upcoming` walks at most 400 days, so an empty `weekdays` cannot loop forever.
- [ ] **Step 5: Run the tests again.** Expected: PASS.
- [ ] **Step 6: Commit** the two files and both documents in `docs/superpowers`: `Add the date rules for meal subscriptions`.

---

### Task 2: Plans, menus and selling

**Files:** Create `server/src/services/subscriptions.js`, `server/src/modules/subscriptions.js`; Modify `server/src/models.js:94` (add `plan` to `noCharge.kind`); Test `server/test/subscriptions.test.js`

**Interfaces**
- Consumes: Task 1; `newOrder`, `settle`, `orderChanged`, `logIn` from `services/orders.js`; `tx`, `token` from `lib.js`.
- Produces: models `SubscriptionSetting`, `Plan`, `PlanMenu`, `Subscription`, `MealSlot`, `MealExtra`, `PushDevice`, `MealNotice`, with the spec's fields and unique indexes, and:
  - `settingsOf(outletId)`, which returns the saved row or creates it with the defaults
  - `sell(outlet, sub, { mode, ref }, user, now)`, which returns the active subscription. `sub` is an unsaved or `requested` one
  - `menuFor(planId, date, meal): dishes[] | null`, where a dated menu wins over the weekday one

Details the spec leaves to the code:
- The `token` and `requestKey` indexes are partial (`$type: 'string'`), as in `models.js:44`, because backups drop tokens.
- `PushDevice` names its key fields `authKey` and `publicKey`, so that `withoutSecrets` keeps them out of backups.
- The plan's order uses channel `pos` when staff add the subscriber and `web` when they accept a request. With `web`, `findCustomer` never overwrites a saved customer. Pass `packaging: 0, delivery: 0, stage: 'delivered'`.
- `mode` is `cash`, `upi` or `card`.
- `Subscription.touchedAt` is written first in every transaction that changes slots or status, as `newOrder` does for tables, so two changes to one subscription wait for each other.

Routes: `GET`/`PATCH /subscriptions/settings`; `GET`/`POST /subscriptions/plans`; `PATCH /subscriptions/plans/:id`; `GET`/`PUT /subscriptions/plans/:id/menu`; `GET`/`POST /subscriptions`; `POST /subscriptions/:id/accept`, `/reject`, `/end`; `GET`/`POST /subscriptions/:id/link`. Roles are as in the spec. The `/end` reply is `{ mealsLeft, share, orderId }`, where `share` is `Math.round(order.totals.total * mealsLeft / mealCount)`. `GET /subscriptions` returns `mealsLeft` and `endDate` with each row, and never `token`.

- [ ] **Step 1: Write failing tests** with these names and assertions:
  - `selling a plan makes one paid bill`: plan price 150000, tax 5, 2 portions, outlet prices without tax. Order `status === 'paid'`, `stage === 'delivered'`, `totals.total === 315000`, `invoiceNo` set, `lines.length === 1`, and there is one matching cash movement of 315000.
  - `the bill never reaches the kitchen`: `GET /kitchen` does not contain the order, and the order has no kitchen print job. Look up how `services/printing.js` picks tickets and assert on that.
  - `changing a plan leaves sold subscriptions alone`: PATCH the price and `mealCount`; the subscription keeps both old values.
  - `a dated menu wins over the weekday menu`: `menuFor` returns the dated dishes on that date and the weekday dishes a week later.
  - `a menu can only use this outlet's dishes`: PUT with an item from the outlet `JN`, or with an unknown size, gives 400.
  - `settings must make sense`: `notifyAt` 19:30 with `cutoff` 20:00 gives 400; `cutoff` 23:30 gives 400.
  - `ending early shows what is left and refunds nothing`: `mealsLeft` and `share` are correct, and the order has no refunds.
  - `roles`: a table of route, role and status covering manager, cashier, captain and kitchen for every route above.
- [ ] **Step 2: Run `node --test server/test/subscriptions.test.js`.** Expected: FAIL.
- [ ] **Step 3: Implement the models, `settingsOf`, `menuFor`, `sell` and the routes.** Selling, ending, rejecting and replacing a link call `logIn` in the same transaction.
- [ ] **Step 4: Run it again.** Expected: PASS.
- [ ] **Step 5: Commit** `Sell meal plans and set their daily menu`.

---

### Task 3: Creating the day's meals

**Files:** Modify `server/src/services/subscriptions.js`, `server/src/modules/subscriptions.js`, `server/src/jobs.js`, `server/src/modules/insights.js:46`, `server/src/services/reports.js:398`; Test `server/test/subscriptions.test.js`

**Interfaces**
- Consumes: `buildLines`, `newOrder`, `closeFree`, `cancelOrder`, `fireKot`, `orderChanged`.
- Produces:
  - `createDueMeals(now)`, for all outlets
  - `cancelMade(outlet, slotId, user)`
  - `dayView(outletId, date, now): { dishes: [{ name, variant, qty }], skipped, extras, warnings: [{ kind, planName, meal, detail }], ending }`, where `kind` is `noMenu`, `badDish`, `soldOut` or `missed`

How one meal is made, in one `tx`: write `Subscription.touchedAt`; stop if the subscription is not `active`, has a slot for this date and meal, or has no meals left; add the `made` slot; build the lines with `alreadySold: true`; `closeFree` with `kind: 'plan'` and the plan name as the reason, by `Meal plan`; set `finished` if that was the last meal. Call `orderChanged` after the transaction. An error in one subscription is logged and the loop goes on.

`cancelMade` runs `cancelOrder` on the `nocharge` order, changes the slot to `skipped`, and changes `finished` back to `active`.

Routes: `GET /subscriptions/day?date=`, which runs `createDueMeals` first; `POST /subscriptions/slots/:id/cancel` (manager, cashier; `cancelOrder` itself demands a manager for food already sent to the kitchen).

- [ ] **Step 1: Write failing tests**
  - `each due meal is made once`: call `createDueMeals(NINE)` twice, then twice inside one `Promise.all`; one `made` slot and one order with `status === 'nocharge'`, `noCharge.kind === 'plan'`, `totals.total === 0`, and quantity equal to dish quantity × portions. The order is in `GET /kitchen`.
  - `nothing before 9 AM, catch-up at 2 PM, nothing from 3 PM`: assert slot counts 0, 1 and 0 on three separate days. On the third, `dayView` has a `missed` warning and the meals left are unchanged.
  - `the last meal is made only once`: one meal left with lunch and dinner windows set to overlap; `Promise.all` of two runs; exactly one `made` slot and status `finished`.
  - `no menu keeps the meal`: no slot and a `noMenu` warning; after adding the menu, the next run makes it.
  - `a renamed size stops only its own plan`: `badDish` warning, and the other plan's meal is made.
  - `a sold-out dish is still cooked`: order made, `soldOut` warning.
  - `plan meals are not giveaways`: the free-order count and value in the day-close summary and the activity report are the same before and after the run, and so are sales and tax.
  - `cancelling a made meal gives it back`: a cashier gets 403; a manager gets 200, the slot is `skipped`, and a `finished` subscription is `active` again.
- [ ] **Step 2: Run them.** Expected: FAIL.
- [ ] **Step 3: Implement.** Add `every(60000, createDueMeals)` to `jobs.js`. `startJobs` calls `fn()` with no arguments, so the default `now` applies.
- [ ] **Step 4: Run `npm test`.** Expected: all PASS, including the existing report tests.
- [ ] **Step 5: Commit** `Send each day's plan meals to the kitchen`.

---

### Task 4: Customer requests, skips and extras

**Files:** Modify `server/src/services/subscriptions.js`, `server/src/modules/subscriptions.js`; Test `server/test/subscriptions.test.js`

**Interfaces — Produces:**
- `skip(sub, { date, meal }, by, now)`, `unskip(sub, { date, meal }, by, now)`
- `pause(sub, { from, to }, now): { skipped: Slot[], late: Slot[] }`
- `askExtra(sub, { date, meal, itemId, variant, qty }, now)`
- `answerExtra(outlet, id, accepted, user, now)`

`by` is `'customer'` or a staff name. Customers are held to `isOpen`; staff may skip until the slot's `from`. `createDueMeals` gains a second pass: for each made slot in its window, `requested` extras become `expired`, and `accepted` ones without an `orderId` become one open, unpaid order (channel `web`, no fees) sent to the kitchen, with each line's `unitPrice` set to the saved price. If its item was deleted, the extra becomes `expired` and the meal is untouched.

Public routes, in `publicRouter`:
- `GET /public/store/:slug/plans` gives active plans with their weekly menu. It gives 404 when `webOrdering` is off.
- `POST /public/store/:slug/plans/:id/request` takes `{ name, phone, address, portions (1 to 20), type, startDate, key }` and replies 201 `{ token }`. Delivery needs an address. `startDate` must pass `isOpen`. It calls `publish(outletId, 'call', { label })`, so staff hear the existing alert.
- `GET /public/plan/:token` replies `{ outlet: { name, phone }, name, plan, status, mealsLeft, endDate, cutoff, days, extras, items }`. `days` covers the next 14 days as `{ date, meal, dishes, state, open }`, and `state` is `due`, `skipped` or `made`. `items` holds online items without add-ons. `outlet.phone` is the restaurant's own number.
- `POST /public/plan/:token/skip`, `/unskip`, `/pause`, `/extras`, `/extras/:id/cancel`.

Rate limits: requests 10 per 10 minutes per network; other changes 60 per 10 minutes per token.

Staff routes: `POST /subscriptions/:id/skip`, `/unskip`; `POST /subscriptions/extras/:id/accept`, `/reject`.

- [ ] **Step 1: Write failing tests**
  - `a request cooks and bills nothing until accepted`: no order after `createDueMeals`; accepting makes the paid bill; accepting twice gives 409 and one bill.
  - `the same request twice is one subscription`: two parallel posts with one `key`; both reply 201 with the same `token`, and there is one row.
  - `a request with a known phone number shows none of that customer's plans`: the reply has only `token`, and the dashboard JSON contains neither the phone number nor the address.
  - `accepting after the start date's cutoff needs a later date`: 409, then 200 with a new `startDate`.
  - `skip and undo stop at the cutoff`: allowed at 19:59 and refused with 409 at 20:00, for both.
  - `a skipped meal is not made and the end date moves`.
  - `a pause skips what it still can`: from tomorrow to three days ahead at 20:30; `late` holds tomorrow and `skipped` holds the rest. A range past 60 days gives 400.
  - `an accepted extra is charged at the price shown`: raise the menu price after asking; the order is `open` with the old `unitPrice` and no fees.
  - `an unanswered extra expires`, and `skipping cancels its extras`.
  - `an item with add-ons, or one not online, cannot be asked for`: 400.
  - `links open only their own subscription`: another subscription's extra id gives 404; a made-up token gives 404; the old token gives 404 after `POST /subscriptions/:id/link`.
- [ ] **Step 2: Run them.** Expected: FAIL.
- [ ] **Step 3: Implement.** Every public handler loads the subscription by token first, and queries slots and extras by its `_id`.
- [ ] **Step 4: Run `npm test`.** Expected: PASS.
- [ ] **Step 5: Commit** `Let customers request plans, skip meals and ask for more`.

---

### Task 5: Day-before notices

**Files:** Create `server/src/services/push.js`; Modify `server/package.json`, `server/src/services/subscriptions.js`, `server/src/modules/subscriptions.js`, `server/src/jobs.js`, `web/public/sw.js`, `README.md`; Test `server/test/subscriptions.test.js`

**Interfaces — Produces:**
- `pushReady(): boolean`, true when `PUSH_PUBLIC_KEY`, `PUSH_PRIVATE_KEY` and an HTTPS `PUBLIC_URL` are set
- `knownPushHost(endpoint): boolean`
- `sendPush(device, payload): Promise<'sent' | 'gone' | 'failed'>`
- `setTransport(fn)`, for tests only
- `sendNotices(now)`

Allowed hosts, HTTPS only: `fcm.googleapis.com`, `web.push.apple.com`, and any host ending in `.push.apple.com`, `.push.services.mozilla.com` or `.notify.windows.com`.

Text: title is the restaurant's name. Body is `Tomorrow: Lunch: Veg thali. Dinner: Dal, Rice. Cancel before 8 PM.`, with the meals and cutoff filled in. The payload is `{ title, body, url: '/my-plan/<token>' }`.

Routes: `POST`, `DELETE /public/plan/:token/device` (at most 5 devices for each subscription; the oldest is dropped); `POST /public/plan/:token/seen`; `GET /public/plan/:token/manifest.webmanifest`, which returns the normal manifest with `id` and `start_url` set to `/my-plan/<token>`. `GET /public/plan/:token` gains `notice: { date, text, seen } | null` and `pushKey` (`null` when not ready). `dayView` gains `withoutPush`, a list of names.

- [ ] **Step 1: Write failing tests**, using `setTransport` to record calls:
  - `one notice for tomorrow`: two parallel runs at 17:00 give one `MealNotice` and one push for each device; the text lists only meals that are due, and leaves out a skipped dinner.
  - `no notice before 5 PM, from 8 PM, or with nothing due`.
  - `a failed push changes nothing else`: the slot state is the same, the notice is saved, and the next subscription is still notified. A `gone` device is deleted.
  - `push addresses must belong to a browser's push service`: `https://127.0.0.1/x`, `http://fcm.googleapis.com/x` and `https://fcm.googleapis.com.evil.test/x` give 400.
  - `the home-screen icon opens the dashboard`: the manifest's `start_url` is the dashboard path.
- [ ] **Step 2: Run them.** Expected: FAIL.
- [ ] **Step 3: Run `npm install web-push@^4.0.0 -w server`**, then read its README for the current `sendNotification` signature and for how it reports a 404 or 410 from the push service. Those two mean `gone`.
- [ ] **Step 4: Implement.** Add `every(60000, sendNotices)` to `jobs.js`. In `sw.js`, add a `push` handler that shows the notification with `tag: 'meal-plan'`, and a `notificationclick` handler that focuses an open dashboard or opens `data.url`.
- [ ] **Step 5: Add a short README section** on creating keys with `npx web-push generate-vapid-keys` and setting the two variables. Never commit real keys.
- [ ] **Step 6: Run `npm test`.** Expected: PASS. **Commit** `Notify subscribers of tomorrow's food`.

---

### Task 6: Customer pages

**Customer look.** The user chose https://restaurant-ordering-site-build-guid.vercel.app/ as the model. Follow its style, not its content: never copy its name, text or photos. The reference screenshots are named in the dispatch.
- Colours: ground `#0f1512`, raised surface `#18201c`, line `#2c3731`, text `#f3f1e8`, soft text `#a9b3aa`, accent `#c5dc84`, text on accent `#161e0c`. A soft green radial glow (`#26362c` to transparent) sits behind the plate.
- Type: Bodoni Moda 400 for dish names, prices and page titles, about 58 px on desktop and 32 to 40 px on phones, tight tracking. Instrument Sans for everything else. Install both with `@fontsource-variable`, as the app does with its other fonts. Devanagari text falls back to a system font and must stay readable.
- Shape: pill buttons (`99px`), one filled accent button for the main action, outlined pills for the rest, cards with a 14 px radius and a 1 px line.
- Layout on desktop: text and action on the left, one large round plate in the middle, a rail of small round thumbnails on the right, previous and next below. On phones: plate first, thumbnails in a row, then text and action.
- Food photos come from the existing `DishPhoto`, cropped to a circle on a dark plate.
- Forms and dialogs: a rounded drawer from the right on desktop, a bottom sheet on phones, over a blurred page.
- Motion: short rise and fade with `cubic-bezier(.16, 1, .3, 1)`; none when `prefers-reduced-motion` is set.
- Text contrast is at least 4.5:1, focus rings use the accent colour, and touch targets are at least 44 px.

For `Plans`, the stage shows the selected plan with one of its dishes on the plate, and the rail lists the plans. For `MealPlan`, the stage shows tomorrow's food, and the rail lists the coming days.

In this task, scope the theme to a class used only by these two pages, such as `.plate-look`. Task 9 widens it.

**Files:** Create `web/src/pages/guest/Plans.jsx`, `web/src/pages/guest/MealPlan.jsx`, `web/src/features/my-plan.jsx`; Modify `web/src/pages/guest/text.jsx`, `web/src/guest.css`, `web/src/pages/Guest.jsx`

**Interfaces:** Consumes the public routes from Tasks 4 and 5, and `GuestHead`, `GuestLoading`, `useText`, `GuestDialog`, `Qty`, `useData`, `post`. Produces `Plans` at `/plans/:slug` and `MealPlan` at `/my-plan/:token`.

- [ ] **Step 1: Build `Plans`.** Plan cards show price (with "plus tax" when the outlet's prices exclude it), days, meals and the weekly menu. The request form follows `JoinWaitlist`. Make the `key` with `crypto.randomUUID()` once per form. On success, go to `/my-plan/<token>` with `replace`.
- [ ] **Step 2: Build `MealPlan`.** From top to bottom: "Waiting for the restaurant" when `requested`; the Tomorrow card with Cancel or Undo and Request more; meals left and end date; the 14 days; Pause dates; the notification button. When a day is closed, show the cutoff note and the restaurant's phone number. Refresh every 60 seconds and after each action. Post `/seen` when a new notice is shown.
- [ ] **Step 3: Handle notifications.** While the page is open, point `<link rel="manifest">` at the token's manifest. Show the button only when `pushKey` is set and `navigator.serviceWorker.getRegistration()` finds a worker. On an iPhone that is not running from the home screen, show the "Add to Home Screen" steps instead.
- [ ] **Step 4: Add English and Hindi text** for every new string, and link to `/plans/:slug` from the store page when the outlet has active plans.
- [ ] **Step 5: Run `npm run build`.** Expected: no errors.
- [ ] **Step 6: Check in a browser** at 390 px and 1280 px, in both languages: request, waiting state, cancel, undo, pause, request more. There must be no console errors.
- [ ] **Step 7: Commit** `Add the plan page and customer dashboard`.

---

### Task 7: Staff page

**Files:** Create `web/src/features/subscriptions.jsx`; Modify `web/src/main.jsx` (icon and `GROUPS` entry under Manage), `web/src/pages/Sell.jsx:369`, `web/src/print.jsx:41`, `server/src/services/escpos.js:98`; Test `server/test/subscriptions.test.js`

**Interfaces:** Consumes the staff routes from Tasks 2 to 5. Produces `nav = { path: '/subscriptions', label: 'Subscriptions', roles: ['manager', 'cashier'] }` and `guest = { path: '/plans/:slug', Page: Plans }`.

- [ ] **Step 1: Write the failing test** `the receipt says Meal plan`: the printed bytes for a plan meal contain `Meal plan` and not `With our compliments`.
- [ ] **Step 2: Implement the label** in `escpos.js`, `print.jsx` and `Sell.jsx`. Leave the manual "No charge" choices as they are. Run the test. Expected: PASS.
- [ ] **Step 3: Build the tabs** with `Tabs`, `Table`, `Form` and `Dialog` from `ui.jsx`:
  - Tomorrow: date picker, new requests with Accept (payment mode, start date) and Reject, dish counts, extras to answer, skips, warnings, plans ending soon, notifications off.
  - Subscribers: add, skip, end, cancel a made meal, QR code of the dashboard link (`qrcode`, as in `print.jsx`), copy link, replace link after a confirmation.
  - Plans, Menu (a grid of weekday by meal, plus dated changes) and Settings, for managers only.
- [ ] **Step 4: Run `npm test` and `npm run build`.** Expected: both pass.
- [ ] **Step 5: Check in a browser** as manager and as cashier: create a plan, set its menu, accept a request, scan or open the QR link, answer an extra, and see the meal arrive in Kitchen.
- [ ] **Step 6: Commit** `Add the Subscriptions page for staff`.

---

### Task 8: Hosted schedule

**Files:** Create `server/src/run-due.js`; Modify `vercel.json`, `README.md`; Test `server/test/subscriptions.test.js`

`run-due.js` connects, runs `init`, `createDueMeals` and `sendNotices`, then disconnects. It exits 0, or 1 after logging an error.

The app is one Dockerfile, so it has no Vercel function to schedule. A command schedule is private and needs no secret:

```json
"schedules": {
  "meal-plans": { "schedule": "*/15 6-22 * * *", "timezone": "Asia/Kolkata", "root": ".", "entrypoint": "Dockerfile", "run": ["node", "server/src/run-due.js"] }
}
```

Every 15 minutes is the most often the free Hobby plan allows, and there each run can be up to 15 minutes late. The night is left out so the database can sleep.

**Not confirmed by Vercel's documentation:** that project environment variables such as `DATABASE_URL` reach a command schedule, and that one works beside `"framework": "container"`. Step 4 settles both.

- [ ] **Step 1: Write the failing test** `one run from the command line makes the meals`: start `run-due.js` as a child process against the test database, with the lunch window covering the current time; exit code 0 and one `made` slot. Expected: FAIL, then PASS once implemented.
- [ ] **Step 2: Add the schedule to `vercel.json`** and describe it in the README.
- [ ] **Step 3: Commit** `Run the meal plan jobs on a schedule`.
- [ ] **Step 4: Ask the user before deploying.** The `run` property needs Vercel CLI 65.16 or later, and this computer has 65.8.0. After a deployment they approve, run `vercel schedules invoke meal-plans` and `vercel schedules executions list meal-plans`. Expected: one successful run.
- [ ] **Step 5: If the run cannot reach the database,** report it and propose the fallback: a `path` schedule calling a route that checks `CRON_SECRET`. That route is public, so the user must agree to it first.

---

### Task 9: The same look on the existing customer pages

**Files:** Modify `web/src/guest.css`, `web/src/pages/Guest.jsx`, `web/src/pages/guest/look.jsx`, `parts.jsx`, `Waitlist.jsx`, `StopOffers.jsx`

**Interfaces:** Consumes the `Customer look` section and the theme that Task 6 adds to `guest.css`.

The user asked for this look across the customer frontend, so the store, table order, tracking, waitlist and stop-offers pages use it too. Only the look changes: every feature, text, language, link and request stays. The shared token screen (`/screen/:token`) and all staff pages are not touched.

- [ ] **Step 1:** List every feature of `Guest.jsx` first (search, veg filter, categories, saved dishes, sizes and add-ons, cart, tax lines, call staff, UPI and online payment, tracking, review), as a checklist for Step 4.
- [ ] **Step 2:** Move the theme's scope to all `.guest` pages, and restyle the store: one featured dish on the round plate stage with the dish rail, then the full menu below it. A menu of 100 dishes must stay quick to browse, so the search and categories remain.
- [ ] **Step 3:** Restyle the cart as the side drawer (bottom sheet on phones), then tracking, waitlist and stop-offers.
- [ ] **Step 4:** Run `npm run build`, then check the list from Step 1 in a browser at 390 px and 1280 px, in both languages. Compare staff pages before and after: they must look the same.
- [ ] **Step 5: Commit** `Give the customer pages the dark plate look`.

---

### Task 10: Whole-feature check

- [ ] **Step 1:** Run `npm test` and `npm run build`. Expected: both pass.
- [ ] **Step 2:** Walk through the spec's success criteria in a running app, and report each with what was seen.
- [ ] **Step 3:** Test a real browser notification on HTTPS or `localhost` with a production build. If no phone is available, say that iPhone and Android were not tested.
- [ ] **Step 4:** Run `git diff main..HEAD --stat`. Expected: none of the user's three unfinished files appear in the branch's commits.

---

### Task 11: Seafood demo menu and plans

Run this after Task 5 and before Task 6, so the customer pages are built and checked against the right food.

**Files:** Modify `server/src/seed.js`, `web/src/pages/guest/look.jsx` (icon for seafood categories only); Test `server/test/subscriptions.test.js`

The user's restaurant serves seafood meals, biryani, fish fry and similar food. Keep every existing dish and code, because other tests use them. Add:
- Category `Seafood`, placed after `Starters`. Materials: Seer fish, Prawns, Squid and Crab, in kg, group `Seafood`.
- Dishes, all `nonveg`, tax 5, station `Kitchen`, no add-ons, with example prices in paise: `SF01` Fish fry 22000; `SF02` Prawn fry 28000; `SF03` Squid roast 26000; `SF04` Fish curry 24000; `SF05` Prawn masala 30000; `SF06` Crab roast 38000; `SF07` Seafood meal 26000, described as "Rice, fish curry, fish fry, thoran and pickle"; in `Rice`, `RC04` Fish biryani 30000 and `RC05` Prawn biryani 34000.
- Plan `Weekly seafood lunch`: weekly, Monday to Saturday, lunch, 6 meals, 120000.
- Plan `Monthly seafood lunch and dinner`: monthly, Monday to Saturday, both meals, 48 meals, 880000.
- Lunch from Monday to Saturday for both plans: Seafood meal, Fish biryani, Fish curry with Jeera rice, Chicken biryani, Seafood meal, Prawn biryani. Dinner for the monthly plan: Fish curry with 3 Tandoori roti, Fish fry with Jeera rice, Prawn masala with 3 Tandoori roti, Fish biryani, Squid roast with Jeera rice, Fish fry with 3 Tandoori roti.

- [ ] **Step 1: Write the failing test** `the demo has seafood plans with a full week of food`: both plans are in `GET /public/store/neem-indiranagar/plans`, and `menuFor` gives dishes for each of their days and meals.
- [ ] **Step 2: Implement, then run `npm test`.** Expected: PASS. Existing tests that count dishes or categories may need their number changed, and nothing else.
- [ ] **Step 3: Commit** `Add seafood dishes and meal plans to the demo`.

Never show a picture of a different dish. A dish without its own photo keeps the plain icon.
