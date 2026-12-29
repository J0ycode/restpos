# Meal subscriptions: design

Date: 2026-12-29. Status: approved.

## Goal

A restaurant sells weekly and monthly meal plans. The restaurant sets the plans and the food for each day, and customers order one of those plans. The day before each delivery, the web app notifies the customer to confirm tomorrow's food. Each subscriber has a private dashboard where they can cancel tomorrow's meal, pause dates or request more food. Staff and the kitchen keep using the screens they already know.

## Success criteria

- A subscriber can cancel tomorrow's meal before the cutoff without calling the restaurant, and does not lose the meal they paid for.
- Each due meal reaches the kitchen exactly once, with no staff action.
- Every subscriber with food tomorrow is told what is coming, once, early enough to cancel it.
- Plan income is counted once, on one invoice.
- One subscriber can never see or change another subscriber's plan.

## Not in this version

- Paying for a plan online, automatic renewal, and buying a plan on credit.
- Customers choosing their own dishes. Extra requests are the only choice they have.
- WhatsApp, SMS or email. Everything happens in the web app.
- Customer accounts with passwords. The private link is the sign-in.

## Terms

- **Plan**: what the restaurant sells.
- **Subscription**: one customer's purchase of a plan.
- **Slot**: one date plus one meal, either `lunch` or `dinner`.
- **Cutoff**: the time on the day before a slot after which the customer can no longer change it.
- **Creation time**: the time on the day of a slot when its orders are created.

All dates and times are Indian time, using the existing `istDate`, `dayStart` and `dayEnd` helpers. Money is in paise.

## Data

New tables, defined in `server/src/services/subscriptions.js`. Every table has `outletId`.

| Table | Fields | Unique |
|---|---|---|
| `SubscriptionSetting` | `notifyAt` (default `17:00`, must be at least one hour before `cutoff`); `cutoff` (default `20:00`); for lunch, `createAt` `09:00` and `createUntil` `15:00`; for dinner, `createAt` `16:00` and `createUntil` `22:00` | outlet |
| `Plan` | `name`, `period` (`weekly` or `monthly`), `price`, `taxRate`, `weekdays`, `meals`, `mealCount`, `active` | outlet and name |
| `PlanMenu` | `planId`, `meal`, `weekday` or `date`, `dishes` (item, size, quantity) | plan, meal and weekday; plan, meal and date |
| `Subscription` | `customerId`, copies of name, phone and address, `planId`, copies of the plan's name, period, price, weekdays, meals and `mealCount`, `portions`, `type` (`pickup` or `delivery`), `startDate`, `status` (`requested`, `active`, `finished`, `ended` or `rejected`), `token` (the dashboard link), `requestKey`, `orderId` of the plan's bill | outlet and `requestKey`; token |
| `PushDevice` | `subscriptionId`, `endpoint`, `keys` (needed to send a browser notification) | subscription and endpoint |
| `MealSlot` | `subscriptionId`, `date`, `meal`, `status` (`skipped` or `made`), `by` (`customer` or a staff name), `orderId` | subscription, date and meal |
| `MealExtra` | `subscriptionId`, `date`, `meal`, `itemId`, `variant`, `qty`, `name`, `unitPrice`, `status` (`requested`, `accepted`, `rejected`, `cancelled` or `expired`), `orderId` | |
| `MealNotice` | `subscriptionId`, `date` (the delivery date), `text`, `seenAt` | subscription and date |

The subscription copies the plan, so later changes to a plan affect new sales only. The menu is always read live from the plan.

`period` is a label for the customer and for reports. The length is set by `mealCount`. The form suggests one week or four weeks of meals from the chosen weekdays and meals, and the manager can change it.

## Rules

**Meals left** is `mealCount` minus the number of `made` slots. A slot uses one meal however many portions the subscription has. A skipped slot uses nothing, so the plan runs longer. The expected end date is found by walking forward over the weekdays and meals, leaving out skipped slots. A subscription becomes `finished` when no meals are left. If staff then cancel its last meal, it becomes `active` again.

**Skipping.** A customer can skip or undo a slot until the cutoff on the day before. The server checks the time; the page only displays it. A pause is a range of dates, at most 60 days ahead, saved as one skip per slot. If part of the range is already past the cutoff, those slots are left alone and the customer is told which ones. Staff can skip a slot at any time before its order is created.

**After an order is created**, staff can cancel that meal under the existing rules for cancelling orders: a manager is needed once it has been sent to the kitchen. The slot changes to `skipped`, so the customer gets the meal back.

**Requesting more.** Before the cutoff, a customer can ask for another item from the online menu, or for extra portions of that day's dishes. Only items without add-ons are offered. The price at the time of asking is saved and shown, and that price is charged. Staff accept or reject the request until the creation time. A request nobody answered by then becomes `expired`, and the dashboard says it was not accepted. Skipping a slot cancels its requests.

**Ending early.** A manager ends a subscription and sees the meals left and their share of the price. Any money back goes through the existing refund on the plan's bill. Nothing is refunded automatically.

## Ordering a plan

1. The customer opens the restaurant's plan page, linked from its online ordering page. It shows each active plan with its price, days, meals and weekly menu.
2. They choose a plan, portions, start date, and pickup or delivery, and enter their name, phone and address.
3. This saves a subscription with status `requested`. Nothing is cooked or billed yet, and staff get an alert.
4. Staff take the payment and accept it, which bills the plan as described below and makes it `active`. If the start date has passed the cutoff, staff must choose a later one. Staff can also reject it.
5. The customer's dashboard opens as soon as they send the request, and shows "Waiting for the restaurant" until it is accepted. The link opens only this one subscription. Typing someone else's phone number therefore reveals nothing about that person's plans.
6. If a customer loses the link or changes phone, staff show a QR code for it on their own screen, or replace it.

Staff can also add a subscriber directly, for customers who come to the counter or call.

## Day-before notification

At `notifyAt`, each active subscription with food due tomorrow gets one notice listing its meals for that day. **No reply is needed: the food comes unless the customer cancels before the cutoff.**

The customer sees it in two places:

- **On the dashboard.** A "Tomorrow" card at the top shows the food, and buttons to cancel or request more. It is worked out from the plan when the page opens, so it is always there, even if a notice was never sent. New notices are marked until they are seen.
- **As a browser notification**, when the dashboard is closed. The customer turns this on with a button on the dashboard. Tapping the notification opens the dashboard. It uses standard Web Push through the app's existing service worker (`web/public/sw.js`).

Rules:

- `sendNotices` runs every minute between `notifyAt` and `cutoff`. It saves the `MealNotice` before sending, so nobody is notified twice. Nothing is sent after the cutoff, when it would be too late to cancel.
- Skipped meals are left out. A subscription with nothing due gets no notice.
- If no menu is set for tomorrow, that meal is left out and staff see a warning at `notifyAt`.
- A failed notification never affects the meal. A device that the browser reports as gone is removed.
- The Tomorrow tab shows which subscribers have browser notifications off.

Limits: on an iPhone, browser notifications work only after the customer adds the page to the home screen, and the dashboard explains how. Web Push needs a pair of keys, stored as server settings. Without them the notification button is hidden and everything else works.

The hosted server can sleep, and a notification missed at that time cannot be caught up the next morning. On the hosted site, a Vercel schedule therefore runs `createDueMeals` and `sendNotices` every 15 minutes from 6 AM to 11 PM. There, notices and orders can come up to about 30 minutes after their set time.

## Billing

Accepting a request or adding a subscriber, in one transaction:

1. Create the customer if needed, and the subscription with its link if it is new.
2. Create an order of type `pickup` with one line: the plan's name, its price and tax rate, and quantity equal to `portions`. The line has no menu item and no station. Packaging and delivery fees are zero, and the stage is `delivered`, so it never appears as waiting work.
3. Settle it with the existing `settle`, in cash, UPI or card. This gives the invoice number and the cash drawer entry.

The outlet's existing setting decides whether the price includes tax.

Daily meals are orders with status `nocharge` and a new `noCharge.kind`, `plan`. They use stock and reach the kitchen, but add no income or tax. Reports of food given free (`insights.js` and `reports.js`) must leave out `plan`, or every subscriber meal would look like a giveaway. Receipts and the order screen show "Meal plan" for this kind. Staff cannot choose it by hand.

## Creating the day's orders

`createDueMeals` runs every minute from `startJobs`, and when staff open the Subscriptions page. The hosted server can sleep, so it also catches up at its next start.

For each slot of today between `createAt` and `createUntil`, and each active subscription due that slot:

1. In one transaction, add the `made` slot. The unique index makes a second attempt fail, so an order is never created twice.
2. Create the no-charge order from the slot's dishes multiplied by `portions`, and send it to the kitchen.
3. If there are accepted extras, create one normal unpaid order for them with no packaging or delivery fee. It is paid on pickup or delivery.

One failing subscription is logged and does not stop the others.

- **No menu for the slot**: nothing is created, the meal is not used, and staff see a warning. If the menu is added before `createUntil`, orders follow within a minute.
- **A dish is marked sold out**: the order is still created, because the meal is already paid for, and staff see a warning.
- **A dish was deleted from the menu**: treated as no menu.
- **The server was asleep past `createUntil`**: nothing is created, the meal is not used, and staff see which meals were missed.

## API

Staff, signed in, for the current outlet:

- `GET`, `PATCH /subscriptions/settings` (manager)
- `GET`, `POST /subscriptions/plans`, `PATCH /subscriptions/plans/:id` (manager; cashiers can read)
- `GET`, `PUT /subscriptions/plans/:id/menu` (manager)
- `GET`, `POST /subscriptions` (manager, cashier)
- `POST /subscriptions/:id/accept`, `/reject` (manager, cashier)
- `POST /subscriptions/:id/skip`, `/unskip` (manager, cashier); `/end` (manager)
- `GET /subscriptions/:id/link` for the QR code (manager, cashier); `POST /subscriptions/:id/link`, which replaces it (manager)
- `POST /subscriptions/slots/:id/cancel`, for a meal already created (manager, cashier)
- `POST /subscriptions/extras/:id/accept`, `/reject` (manager, cashier)
- `GET /subscriptions/day?date=`: count of each dish, skips, extras and warnings (manager, cashier)

Customer, without a link:

- `GET /public/store/:slug/plans`
- `POST /public/store/:slug/plans/:id/request`

Customer, using the link:

- `GET /public/plan/:token`
- `POST /public/plan/:token/skip`, `/unskip`, `/pause`
- `POST`, `DELETE /public/plan/:token/device`, `POST /public/plan/:token/seen`
- `POST /public/plan/:token/extras`, `POST /public/plan/:token/extras/:id/cancel`

## Security

- The token is 18 random bytes from the existing `token()` helper. Each subscription has its own link, which shows nothing else.
- Every customer request finds the subscription from the token first, then looks for slots and extras within that subscription only. An id from someone else gives 404.
- Public routes are rate limited like the existing ones.
- The dashboard shows the customer's name but never their phone number or address, because links get forwarded.
- Anyone who has the link can skip meals and request extras. Extras need staff to accept them, and staff can replace a leaked link, which stops the old one at once and removes its devices.
- A push address comes from the customer's browser, so the server only accepts HTTPS addresses of known browser push services. Otherwise it could be used to make the server call internal addresses.
- Selling, ending, cancelling and replacing a link are written to the audit log.

## Screens

- **Subscriptions** (`web/src/features/subscriptions.jsx`, for managers and cashiers) with tabs: Tomorrow, Subscribers, Plans, Menu, Settings. Tomorrow shows dish counts, plan requests, subscribers with notifications off, skips, extras waiting, warnings and plans with three meals or fewer left. Cashiers see only the first two.
- **Plan page** (`web/src/pages/guest/Plans.jsx` at `/plans/:slug`), where customers choose and request a plan.
- **Dashboard** (`web/src/pages/guest/MealPlan.jsx` at `/my-plan/:token`), in the same languages as the other guest pages. It shows meals left, expected end date, and the next 14 days with their food. Each day has Cancel or Undo, and Request more. Past the cutoff the buttons are replaced by a note with the restaurant's phone number.

All customer pages, old and new, take the dark look of the site the user chose: one large round plate, elegant serif titles and a single light green action. The plan's Task 6 lists the exact values. Staff pages and the shared token screen keep their look.

## Tests

`server/test/subscriptions.test.js`, using the existing test database helpers and a fixed clock:

- Skip and undo one minute before and one minute after the cutoff, in Indian time.
- A skip extends the plan by one meal; a pause across the cutoff skips only the allowed slots.
- Running the job twice, and twice at the same moment, creates one order.
- Catch-up inside the time window, and no order after it.
- No menu, sold-out dish and deleted dish.
- Selling creates one paid invoice; daily meals add nothing to sales, tax or free-food reports.
- Extras: accept, reject, expire, saved price, and cancelled by a skip.
- Another subscription's extra id, a replaced link and a made-up link are all refused.
- A plan request bills nothing and cooks nothing until accepted; the same request sent twice is saved once; a request with another customer's phone number shows none of their plans.
- Day-before notice: sent once when the job runs twice, lists only meals still due, not sent after the cutoff, and a failure leaves the meal unchanged. Push addresses outside the known services are refused.
- Role checks on each staff route.

The dashboard and staff screens are checked by hand in a browser.
