# Tablekart

Restaurant billing and management for Indian restaurants. PostgreSQL, Express, React, Node.

## Run it

Needs Node 22 or later. A local PostgreSQL comes with `npm install` and is started for you. Its data is in `.data/postgres`.

```
npm install
npm run setup     # creates server/.env with fresh secrets
npm run dev       # database, API on 4100, web on http://localhost:5174
npm run seed      # in a second terminal, once: demo restaurant
```

Sign in with the login ID `owner`. The password is `SEED_PASSWORD` in `server/.env`.
`manager`, `cashier`, `captain` and `kitchen` use the same one.

In development only this computer can open the API. To try it from another device, set `HOST=0.0.0.0` in `server/.env`, and only on a network you trust.

Run `npm test` for the tests.

### Sample meal plans in an outlet that has data

`npm run seed` fills only an empty database. This adds the two demo meal plans, their dishes and five made-up subscribers to an outlet that is already in use:

```
npm run seed:plans -- neem-indiranagar     # the last word is the outlet's slug, as in its web address
```

It uses `DATABASE_URL`, or the one in `server/.env` when that is not set, and never changes or deletes what is there. It first prints the outlet's name and whether the database is on this computer or hosted. If it stops half-way, run it again and it adds the rest. Once it has finished, running it again adds nothing.

- For a database on another computer, add `--live` after the slug. Without it the command refuses, and with it the command refuses a database on this computer. Use it only for a demo, back up first, and put the new version of the app online before you run it.
- Four of the subscribers have paid. Their bills carry the owner's name, take four real invoice numbers and count in the sales reports. They are recorded as UPI with the reference `SAMPLE`, so the cash drawer is not affected.

## Go live

You need a server with Docker, and a domain whose DNS points to it. Ports 80 and 443 must be open.

```
npm run setup:live -- pos.example.com            # makes live.env with fresh secrets
docker compose --env-file live.env up -d --build
docker compose --env-file live.env exec app node server/src/create-owner.js
```

The last command asks for your restaurant and a login ID, then prints your password once. HTTPS certificates are set up for you.

- Do not seed the demo restaurant on a live site.
- On a live site, a password under 10 letters only opens the screen that replaces it.
- `LOGIN_LIST=true` turns the login ID box into a list of all staff. Anyone who opens the sign-in page then sees their names and login IDs, so use it only for a demo.
- `ALLOW_SHORT_PASSWORDS=true` turns that rule off. Anyone could then guess their way in, so use it only for a demo with made-up data.
- Run one copy of the app. Live updates and rate limits are held in memory.
- The database password is `POSTGRES_PASSWORD` in `live.env`. The database is locked with it when it first starts, so changing the file later does not change the password. Do not open the database's port.

### Without Docker

Use any PostgreSQL 15 or later, your own or hosted. Set these, then run `npm run build` and `npm start` behind an HTTPS proxy. The tables are made on the first start. `npm run owner` makes the first account.

```
DATABASE_URL=postgres://user:password@host:5432/tablekart?sslmode=verify-full
JWT_SECRET=                          # 32 characters or more, random
NODE_ENV=production
COOKIE_SECURE=true
TRUST_PROXY=1
PUBLIC_URL=https://pos.example.com
```

- On Supabase or Neon, copy the direct or the session connection string. Do not use the transaction pooler (port 6543 on Supabase, `-pooler` in the host name on Neon).
- Without `sslmode` in the address the connection is not encrypted. That is fine only when the database is on the same computer or a private network.
- `sslmode=verify-full` encrypts and checks that it is really your database. Neon needs nothing more. Supabase signs with its own certificate: download it from the database settings and add `&sslrootcert=/path/to/the.crt`. `sslmode=require` does the same check here.
- Write special characters in the password in URL form, such as `%40` for `@`.

The offline till needs HTTPS (or localhost) and the built app, because browsers only allow service workers there.

## Reports to check with your accountant

- **Day close** locks a day's figures. A locked day cannot be unlocked; later changes are shown beside it.
- **GST working file** is a helper for your accountant, not a return ready to file.
- **Tally export** has not been tested against a live Tally install. Try it on a copy of your company data first.

## Install on phones and tills

Open the site in Chrome or Edge, then choose Install the app from the menu under your name. On an iPhone, use Share, Add to Home Screen. It is the same web app in its own window, not an app store app.

## Backups

The server saves the whole database once a day, after 4 in the morning, to `BACKUP_DIR` (`.data/backups` by default), and keeps the last 14. Settings, Backup lists them. The files hold guest phone numbers and password hashes and are not encrypted, so copy them only to private storage. Do copy them: a backup on the same disk is lost with the disk.

A restore saves everything or, if anything is wrong with the file, changes nothing. Stop the app first, then:

```
npm run restore -- path/to/tablekart-2026-01-31.ndjson.gz            # into an empty database
npm run restore -- path/to/tablekart-2026-01-31.ndjson.gz --replace  # saves the current data, then swaps it
```

With Docker:

```
docker compose --env-file live.env cp app:/backups ./backups         # copy backups off the server
docker compose --env-file live.env stop app
docker compose --env-file live.env run --rm app node server/src/restore.js /backups/tablekart-2026-01-31.ndjson.gz --replace
docker compose --env-file live.env start app
```

## Upgrade from the MongoDB version

Backups made by the MongoDB version can be restored into this one. That is how the data moves.

1. In the old version, stop taking orders, then choose Settings, Backup, Back up now. Copy the file somewhere safe.
2. Stop the app and get the new version. Run `npm install`, then `npm run setup` (or `npm run setup:live` with Docker). It adds the new database setting to your file and changes nothing else in it. On a live site without Docker, set `DATABASE_URL` yourself instead.
3. Restore the file into the new, empty database, before anyone uses it. In development, run `npm run db` in one terminal and `npm run restore -- path/to/the-backup.ndjson.gz` in another.
4. Start the app and check the last few bills.

With Docker, steps 2 to 4 are:

```
docker compose --env-file live.env stop app                          # before you get the new version
npm run setup:live
docker compose --env-file live.env build app
docker compose --env-file live.env run --rm app node server/src/restore.js /backups/tablekart-2026-01-31.ndjson.gz
docker compose --env-file live.env up -d --remove-orphans
```

Accounts that still sign in with an email get a login ID from the part before the @. The restore prints each one. Passwords stay the same.

The old MongoDB data is not touched. Delete it (`.data/mongo`, or the Docker volume ending in `_mongo`) once you are sure.

## Network printers

Settings, Printers. Kitchen tickets print by themselves at their station, and bills print on the bill printer. A web server cannot reach printers inside a restaurant, so `scripts/print-helper.js` runs on a computer there. Printers must accept plain ESC/POS on port 9100, as most 80 mm and 58 mm network printers do. They print English letters only: Hindi comes out as question marks. Copy the helper there again after an update.

A ticket or bill that does not print shows at the top of every staff screen until it prints or someone clears it. Clearing is recorded. A ticket that waits over 30 minutes is not printed until someone asks for it. The helper checks for paper first, but some printers do not answer that check, and then an empty printer can still count as printed.

Without a connection, a counter sale prints its kitchen ticket on the till's own printer. Table orders need a connection.

## Online payment (optional)

Uses Razorpay payment links. In the Razorpay Dashboard, make an API key and set `RAZORPAY_KEY_ID` and `RAZORPAY_KEY_SECRET` in `server/.env` (or `live.env`). Start with test keys.

Then add a webhook for the event `payment_link.paid` with the address `https://your-site/api/webhooks/razorpay`. Make up a long secret, and set the same one as `RAZORPAY_WEBHOOK_SECRET`. Without the webhook, the server asks Razorpay about open payments every 15 seconds.

One Razorpay account is used for every outlet. The bill closes only when the amount received is exactly its total. Any other payment is listed under Cash for a manager to send back or keep.

## WhatsApp Business (optional)

Uses Meta's WhatsApp Cloud API. Set `WHATSAPP_TOKEN` (a permanent token), `WHATSAPP_PHONE_ID`, `WHATSAPP_LANG` (the language code of your templates) and `PUBLIC_URL`. Have these two templates approved in WhatsApp Manager and set their names:

- `WHATSAPP_ORDER_TEMPLATE`, category Utility: `Hello {{1}}, your order from {{2}} {{3}}. See the details at {{4}} at any time.`
- `WHATSAPP_OFFER_TEMPLATE`, category Marketing: `A message from {{1}}: {{2}} To stop these offers, open {{3}} at any time.`

Order updates go only to website guests who tick the box. Staff can also send a bill from More, Send bill on WhatsApp: ask the guest first, because WhatsApp requires their agreement. Offers go only to customers who agreed to them. "Sent" means WhatsApp accepted the message, not that it was delivered. Meta charges for messages.

## Meal plan notifications (optional)

On the evening before, meal plan subscribers can get a browser notification about the next day's food. Make one pair of keys, once:

```
npx web-push generate-vapid-keys
```

Set the two keys as `PUSH_PUBLIC_KEY` and `PUSH_PRIVATE_KEY` in `server/.env` (or `live.env`), and `PUBLIC_URL` to your `https://` site address. Keep the private key secret and never commit it. Changing the keys later stops notices to phones that already turned them on, until they turn them on again.

Without all three, no notification is sent and the button for them is hidden. Everything else works, and the customer's dashboard still shows the next day's food and the notice.

On an iPhone, notifications work only after the dashboard is added to the home screen.

## Meal plans on a host that sleeps

While the server runs, it makes due meals and sends notices every minute. A host that sleeps between visits, such as Vercel, stops that. This command does the same work once and then ends:

```
node server/src/run-due.js
```

It makes the meals that are due, queues their kitchen tickets for the printers and sends the notices. It is safe to run while the server is running. It needs the same settings as the server (`DATABASE_URL`, `JWT_SECRET`, and the notification keys if you use them). It does these three one after the other. When one of them fails, the others still run and the command ends with 1. It also ends with 1 when it cannot reach the database, and then nothing is done. A failure for one outlet or one subscriber is only written to the log: the others still get theirs and the command ends with 0, so read the log too.

`vercel.json` runs it on Vercel every 15 minutes from 6 AM to 10:45 PM, Indian time. There is no run at night, so the database can sleep. On the free Hobby plan 15 minutes is the most often allowed, and a run can be up to 15 minutes late. So set each meal's creation time early enough for the kitchen. Leave time between a meal's creation start and end too: a short window can fall between two runs.

- Deploying it needs Vercel CLI 65.16 or later.
- It has not been tested on Vercel yet. In particular, it is not confirmed that the project's environment variables, such as `DATABASE_URL`, reach a scheduled command.
- The kitchen screen and the Tomorrow tab of Subscriptions load again every minute, so they show a meal made by this command within a minute. Other open screens may not show it until they are reloaded.

Hosting elsewhere with a server that never sleeps needs nothing more. If yours sleeps, run the command from cron or your host's scheduler.

### Going back to a version without meal plans

Nothing warns you, and customers who have paid are affected at once:

- No more plan meals are made and no more notices are sent. Staff must make every due meal by hand, as an ordinary order. Write down the active subscribers and their food before you go back.
- The customers' `/my-plan` links and the `/plans` page stop working.
- Plan meals that were already made count as food given free in the reports.
- A backup that holds any plans or subscribers cannot be restored into the old version. Keep one from before meal plans were used.

The plans and subscribers stay in the database, and are there again when you return to the new version. Meals that were due in between are not made, and stay in each plan. A meal that staff made by hand is not taken off the plan.

## Automatic campaign messages (optional)

Without these, campaigns give staff one WhatsApp link per customer. Set all three in `server/.env` to send through your own messaging service:

- `CAMPAIGN_WEBHOOK_URL`: https address that receives each message
- `CAMPAIGN_WEBHOOK_SECRET`: 16 characters or more. `X-Signature` is the hex HMAC-SHA256 of the raw body.
- `PUBLIC_URL`: your site address, used for the link that stops offers

The body is `{ id, to, outlet, text, sentAt }`. `id` stays the same on a retry, so ignore repeats. Only customers who agreed to offers are included.

## How it works

- Money is stored in integer paise. `shared/billing.js` is the only place totals are worked out.
- Orders, stock, invoice numbers, points and cash change together in one transaction (`server/src/services/orders.js`).
- Stock is used when a kitchen ticket is sent. Removing an item before cooking starts puts it back.
- GST on Zomato and Swiggy orders is reported apart, as paid by the platform. Ask your accountant to confirm your own setup.

## Delivery platform orders

`POST /api/partners/{zomato|swiggy}/{outlet-slug}/orders`, header `X-Signature`: hex HMAC-SHA256 of the platform name, a dot and the raw body (for example `zomato.{"externalId":...}`), using the secret from Settings.

```json
{ "externalId": "A1", "type": "delivery", "prepaid": true,
  "customer": { "name": "Guest" }, "items": [{ "code": "BR02", "qty": 2 }] }
```

## Guest pages

The table QR menu, ordering website, order tracking and waitlist share the styles in `web/src/guest.css`. Their look, and the category pictures in `web/src/pages/guest/photos`, come from https://github.com/Ashlnexe/no3-hangout (commit 5de94c8). That repository has no licence, so get its author's permission before publishing these pages.

Add dish photos under Menu, Items, Add photo. Each one is cropped to a square and stored in the database as a small JPEG. A dish without a photo shows a plain icon.

A guest who orders from a table QR gets a private link. It shows only their own items until staff accept that order, so an old photo of the code does not reveal the table's bill.

## Combos and thalis

Add an item and fill in "Combo or thali" with its dishes. The bill shows one line at one price and one tax rate, which must be at least the highest rate among the dishes. Each dish goes to its own kitchen station and uses its own recipe. The combo is sold out when any dish in it is. Items with VAT cannot be part of a combo.
