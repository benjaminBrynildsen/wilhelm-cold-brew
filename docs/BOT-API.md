# Bot API Guide — scoped admin access for an assistant (e.g. grokbot)

A limited token that lets an outside bot **read** the admin data and perform a
small set of **non-destructive writes**. It is separate from your own admin
login and from the full `ADMIN_API_KEY`, so you can revoke/rotate it on its own.

> **Live spec:** `GET /api/admin/bot/manifest` returns this same endpoint list,
> params, and write bodies as JSON — point the bot at it so it always has the
> current contract.

---

## Setup

1. Render → the service → **Environment** → add a secret:
   ```
   BOT_API_KEY = <a long random string>
   ```
   Until this is set, the bot path is completely off.
2. The bot sends that value in the `x-bot-key` header on **every** request.
3. Base URL: `https://wilhelmcoldbrew.com`

## Conventions

- **Money** is integer **cents**: `5000` = $50.00.
- **Timestamps** are **ISO-8601 UTC**: `2026-10-16T14:00:00Z`.
  9:00 AM Central = `14:00Z` (summer/CDT) or `15:00Z` (winter/CST).
- **Analytics windows:** `?win=today | d7 | d30 | all`, or
  `?win=custom&from=YYYY-MM-DD&to=YYYY-MM-DD`.
- Auth failure → `401`. Disallowed action → `403`. Rate limit → `429`
  (120 requests/minute).

---

## Reads — any `GET /api/admin/*`

The ones a bot will actually use:

| Endpoint | Returns |
|---|---|
| `GET /api/admin/overview` | Since-launch daily rollup: sessions, drink-page visits, signups per day + running totals |
| `GET /api/admin/signups-today` | Today's signups, SMS opt-ins, drink→signup conversion %, welcome replies (Central day) |
| `GET /api/admin/funnel?win=` | Funnel conversion for the window, with by-variant breakdown |
| `GET /api/admin/traffic?win=` | Page views + unique visitors |
| `GET /api/admin/orders?dropId=` | Paid count, revenue, order list with per-bottle line items (omit `dropId` = all-time) |
| `GET /api/admin/drops` | Every drop: name, status, `opens_at`, sold/cap, price, products, and its buy-page announcement (`banner_on`, `banner_text`) |
| `GET /api/admin/subscribers?limit=` | Subscriber list (email, variant, source, country, signup time). **No phone numbers** — those come from the SMS endpoints below |
| `GET /api/admin/sms/contacts` | **All** current SMS opt-ins as JSON. Add `?since=YYYY-MM-DD` for only **new** opt-ins on/after that date. Each call is logged (see `/sms/pulls`) |
| `GET /api/admin/sms/pulls?limit=` | **Records of SMS pulls** — when, by whom (bot/admin), all-vs-since, and how many returned |
| `GET /api/admin/sms-export` | The same SMS opt-ins as a Mailchimp-ready **CSV** (US-only, de-duped) |
| `GET /api/admin/shipping?dropId=` | Per-batch shipped/delivered rollup + per-shipment list |
| `GET /api/admin/botcatcher?win=` | Signups flagged as likely bots |
| `GET /api/admin/journeys` · `/journeys/:sessionId` | Visitor session list / single replay |
| `GET /api/admin/reviews` | Welcome-email replies |
| `GET /api/admin/email/history` · `/email/blasts` | Email send + open stats |
| `GET /api/admin/journal` · `/journal/:id` · `/journal/drops` | Ledger articles (list / one / linkable drops) |
| `GET /api/admin/orders/attribution` `?dropId=&from=YYYY-MM-DD&to=YYYY-MM-DD&by=signup\|order&daily=1` | **Buyer attribution by ad source.** Paid `orders`, unique `buyers`, `bottles` and `revenueCents`, grouped by where the buyer originally signed up: `sources[]` (`key` + `label`, e.g. `facebook`, `x`, `reddit`, `direct`, `no-signup`), each with `campaigns[]` (`campaign`, `adSet`) and their `ads[]`. Filter by `dropId` and/or a paid-date range (U.S. Central, both days included). `daily=1` adds `days[]` with per-day totals and per-source rows — for **daily cost per buyer**, call with `from` = `to` = that day and divide your spend by `buyers` for the source. `by=order` groups by the tags on the buy link instead (saved on new orders only). Aggregates only — no emails, names or addresses. Comp and fully refunded orders are excluded; revenue is net of partial refunds and includes shipping. A buyer with several orders counts once per group. |
| `GET /api/admin/sellthrough` | **Sell-through per drop**, newest first: `listSize` (email list size saved when the drop went live; `listSizeSource` is `saved`, `manual` or `estimate` for older drops), `bottles` and `orders` (paid orders only: refunded, canceled and comp orders left out; comps reported as `compBottles`), `sellThroughPct` (bottles ÷ list size, one decimal), `soldOut`, `cap`, `date`. Also `listSizeNow`. Counts only, no customer details. Changing a list size is admin-only. |
| `GET /api/admin/diag/db` | **Is the database keeping up?** Connection-pool state for the storefront (`site`) and the admin (`admin`): `open`, `idle`, `waiting`. `slow[]` lists recent queries over 1.5s, or that failed for want of a connection (`ms`, `pool`, SQL text only, no values). `running[]` is what the database is executing right now. Read this when the admin is slow or returns HTTP 500. |
| `GET /api/admin/orders/packing.html?dropId=` | Printable per-bottle packing list (HTML) |
| `GET /api/admin/orders/pirateship.csv` · `usps.csv` `?dropId=&scope=&split=` | Shipping label exports (CSV). USPS rows carry Length/Width/Height by boxes per parcel (1 box 14×6×6, 2 boxes 14×12×6 by default; read the current sizes at `GET /api/admin/settings/usps-dims`, changing them is admin-only). A single label covering 3+ boxes has no set size and is left blank. |

Other `GET /api/admin/*` endpoints are readable too; the above are the useful data ones.

---

## Writes — allowlist only

| Method & path | Body | Notes |
|---|---|---|
| `POST /api/admin/drops` | `{name, priceCents, bottleCap, opensAt?, tastingNotes?}` | Creates as **scheduled**; you go live manually |
| `POST /api/admin/drops/:id/rename` | `{name}` | |
| `POST /api/admin/drops/:id/banner` | `{on?, text?}` | **Buy-page announcement for one batch**, e.g. `{"on": true, "text": "Due to the holidays, all orders ship Tuesday the 5th."}`. Send either field or both: `{"on": false}` hides it and keeps the text; `{"text": "…"}` changes the wording and leaves the switch alone. Plain text, 240 characters max (longer is refused, not cut). Switching on with no text is refused. Shown only while on with text, on one- and two-bottle drops. **Allowed while the drop is live.** A duplicated drop starts with it off and blank. |
| `POST /api/admin/drops/:id/opens` | `{opensAt}` (empty clears) | Reschedule · not while live |
| `POST /api/admin/drops/:id/price` | `{priceCents}` | not while live |
| `POST /api/admin/drops/:id/cap` | `{bottleCap}` | not while live |
| `POST /api/admin/drops/:id/products` | `{products:[{name, priceCents, bottleCap, tastingNotes?, origin?, varietal?, elevation?, roast?, image?}]}` | max 6; replaces all bottles; `[]` = single-bottle · not while live |
| `POST /api/admin/drops/:id/notes` | `{tastingNotes, origin?, varietal?, elevation?, roast?}` | not while live |
| `POST /api/admin/journal` | `{id?, title, category?, summary?, dek?, body, refs?, drop_id?}` | Creates/edits a **draft** (omit `id` to create). Cannot edit a published article |
| `POST /api/admin/orders/manual` | `{dropId, name, email?, address:{line1, line2?, city, state, postal_code}, items?:[{productId, quantity}], quantity?, amountCents?, note?}` | **Add a comp order — no charge.** Creates a paid order on the batch (default `amountCents` 0) so it flows into the USPS export, label import & tracking email. For a two-bottle batch pass `items` (product ids from `GET /api/admin/drops`); else `quantity`. Marked manual (kept out of the speed race). |
| `POST /api/admin/orders/:id/move` | `{dropId}` | Move a **paid** order onto another batch so it ships with it (e.g. one that never went out). Un-ships it, clears stale tracking + the notified flag. Shifts its revenue/sold to the new batch. |
| `POST /api/admin/orders/import-labels` | raw PDF bytes, `Content-Type: application/pdf`; query `?dropId=` | Upload a USPS Click-N-Ship label PDF. The bot **always creates a DRAFT** for Ben to approve — it pulls each tracking # + `WCB-<order>` ref and matches to orders but **sends nothing**. Ben approves in the admin to record tracking + email buyers. |
| `POST /api/admin/orders/:id/shipping` | `{line1, line2?, city, state, postal_code, country?, name?}` | **Fix a paid order's shipping address** (e.g. a customer emailed a correction) before its label prints. Overwrites the stored address — `line1`, `city`, `state`, `postal_code` are all required; omit `name` to keep the current recipient. |
| `POST /api/admin/orders/:id/refund-request` | `{amountCents?, reason?}` | **Queue a refund for Ben to approve** — charges back **nothing** itself. Records the request on the order and pings Ben, who approves/rejects it in the admin. **`amountCents` is WHOLE CENTS** — `700` = $7.00 (not `7`, not `"7.00"`, not dollars). **Omit the field entirely for a full refund.** Must be ≤ the remaining balance. A dollars value or a mis-named field (`amount`, `dollars`, …) is **rejected with a 400**, never silently turned into a full refund. Comp orders (no Stripe charge) and already-refunded orders are rejected. **The bot cannot execute or approve refunds.** Examples: refund $7.00 → `{"amountCents":700}`; full refund → `{}`. |

To find an order id for `move`, `shipping` or `refund-request`, search first: `GET /api/admin/orders/search?q=<name|email|#>`.

## Never allowed (always `403`)

Go live or close a drop · publish a Ledger article · send a marketing SMS or
email blast · **send shipping emails directly** (the bot prepares a label-import
*draft*; only Ben approves it) · approve/discard a label-import draft · delete
anything · edit a drop **while it's live** · edit a **published** article ·
archive or modify subscribers · anything not in the writes table above.

---

## Examples

```bash
BASE=https://wilhelmcoldbrew.com
H="x-bot-key: $BOT_API_KEY"

# Today's numbers
curl -H "$H" "$BASE/api/admin/signups-today"

# This week's funnel
curl -H "$H" "$BASE/api/admin/funnel?win=d7"

# Orders for a specific drop
curl -H "$H" "$BASE/api/admin/orders?dropId=42"

# Schedule next week's batch (stays 'scheduled' until you go live)
curl -H "$H" -H "Content-Type: application/json" \
  -d '{"name":"Batch 80","priceCents":5000,"bottleCap":65,"opensAt":"2026-10-16T14:00:00Z"}' \
  "$BASE/api/admin/drops"

# Draft a Ledger article
curl -H "$H" -H "Content-Type: application/json" \
  -d '{"title":"How we pick a barrel","body":"## Draft\n\nText here."}' \
  "$BASE/api/admin/journal"
```

## SMS contacts — pull all / new, with records

```bash
# Pull EVERY current SMS opt-in
curl -H "$H" "$BASE/api/admin/sms/contacts"

# Pull only NEW opt-ins since a date (incremental)
curl -H "$H" "$BASE/api/admin/sms/contacts?since=2026-10-01"

# See the record of every pull (when, by whom, how many)
curl -H "$H" "$BASE/api/admin/sms/pulls"
```

`sms/contacts` returns:
```json
{
  "pulledAt": "2026-10-09T01:23:40Z",
  "scope": "all",            // or "since"
  "since": null,             // the ?since value when scope = "since"
  "count": 4,
  "contacts": [
    { "phone": "+13145550003", "email": "new2@fan.co", "optedInAt": "2026-10-08T00:00:00Z", "source": "email+sms" },
    { "phone": "+13145550004", "email": null,          "optedInAt": "2026-10-06T00:00:00Z", "source": "phone-only" }
  ]
}
```
Contacts are de-duped by phone (one row per number) and sorted newest opt-in
first. `source` is `email+sms` (opted in on the signup form) or `phone-only`
(the countdown "text me" form). Every call writes a row to `sms/pulls`, so to
pull "just what's new since last time" you can read the last pull's `pulledAt`
and pass it as `since`.
