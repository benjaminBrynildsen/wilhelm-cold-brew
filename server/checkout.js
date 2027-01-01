// Stripe-powered Friday Drop storefront: drop inventory + Checkout + on-page
// PaymentIntent (Apple/Google Pay + card) + webhook.
// No card data ever touches our server (Stripe.js / hosted Checkout).
import Stripe from 'stripe';
import { q } from './db.js';
import { sendOrderConfirmation, sendOrderAlert } from './mailer.js';
import { pushToOwners } from './notify.js';
import { awardPurchase } from './points.js';
import { saveDropListSize } from './sellthrough.js';

const SITE = process.env.SITE_URL || 'https://wilhelmcoldbrew.com';
export const SHIP_CENTS = parseInt(process.env.SHIP_CENTS || '800', 10); // flat US shipping (per order)
const MAX_PER_ORDER = Math.max(1, parseInt(process.env.MAX_PER_ORDER || '6', 10)); // bottles per order cap
// Stripe Tax must be enabled + an origin address set in the Stripe dashboard before
// turning this on, otherwise Checkout creation errors. Flip STRIPE_TAX=1 once configured.
// NOTE: only the hosted /api/checkout path supports automatic_tax; the on-page
// PaymentIntent path charges a flat price (no itemized tax) by design.
const TAX_ENABLED = process.env.STRIPE_TAX === '1';

// TEST-ONLY seam: STRIPE_API_BASE points the SDK at a mock Stripe (local http)
// so the checkout + webhook flow can be exercised end-to-end without real keys or
// network. Never set in production, where this returns undefined (default Stripe).
function stripeClientOpts() {
  const base = process.env.STRIPE_API_BASE;
  if (!base) return undefined;
  try {
    const u = new URL(base);
    return { host: u.hostname, port: Number(u.port) || (u.protocol === 'https:' ? 443 : 80), protocol: u.protocol.replace(':', '') };
  } catch (e) { return undefined; }
}
const stripe = process.env.STRIPE_SECRET_KEY ? new Stripe(process.env.STRIPE_SECRET_KEY, stripeClientOpts()) : null;
if (stripe) console.log('[checkout] Stripe configured', TAX_ENABLED ? '(tax on)' : '(tax off)');
else console.warn('[checkout] STRIPE_SECRET_KEY missing — checkout disabled.');

export function stripeReady() { return !!stripe; }

// Refunds, behind a small object so the admin never touches Stripe directly (and
// so tests can stub it). `refund` issues a Stripe refund for a payment intent —
// full when amountCents is null, else that partial amount — with an idempotency
// key so a retried request can't double-refund.
export const payments = {
  ready() { return !!stripe; },
  async refund(paymentIntentId, amountCents) {
    if (!stripe) throw new Error('Stripe is not configured');
    const params = { payment_intent: paymentIntentId };
    if (amountCents != null) params.amount = amountCents;
    return stripe.refunds.create(params, { idempotencyKey: `refund_${paymentIntentId}_${amountCents ?? 'full'}` });
  },
};

// Pull the shipping block (name/phone/address) for a payment intent straight from
// Stripe. Used to backfill any paid order whose shipping wasn't captured by the
// webhook, so the Pirate Ship export is never missing an address.
export async function getShippingFromStripe(paymentIntentId) {
  if (!stripe || !paymentIntentId) return null;
  try {
    const full = await stripe.paymentIntents.retrieve(paymentIntentId, { expand: ['latest_charge'] });
    let ship = full.shipping || null;
    const charge = full.latest_charge && typeof full.latest_charge === 'object' ? full.latest_charge : null;
    if (!ship && charge?.shipping) ship = charge.shipping;
    const email = full.receipt_email || charge?.billing_details?.email || full.customer_details?.email || null;
    // Fall back to the billing name when the shipping block has none (common with
    // Apple Pay / Express checkout, where shipping.name comes back blank).
    const billingName = charge?.billing_details?.name || full.customer_details?.name || null;
    if (!ship) return { email, name: billingName };
    return { name: ship.name || billingName || null, phone: ship.phone || null, address: ship.address || null, email };
  } catch (e) { console.warn('[pirateship] stripe shipping fetch failed:', e?.message || e); return null; }
}

// Auto-open a scheduled drop once its opens_at has passed, so scheduling alone
// launches the drop (no manual "Go live" needed). Runs lazily on every storefront
// read. Guards: only when NOTHING is currently live (never clobbers an open drop),
// and only for a drop whose open time is within the last few days (a long-forgotten
// scheduled drop won't spontaneously resurrect). Picks the most-recently-scheduled
// due drop. No email/SMS is sent — going live just flips the storefront on.
const ACTIVATE_GRACE_HOURS = Math.max(1, parseInt(process.env.ACTIVATE_GRACE_HOURS || '72', 10));
// A scheduled drop goes live this many minutes BEFORE its "opens" time, so the
// storefront is already open when the early-access texts and the list email land.
const GO_LIVE_LEAD_MINUTES = Math.max(0, parseInt(process.env.GO_LIVE_LEAD_MINUTES || '30', 10));
export async function activateDueScheduledDrops() {
  try {
    const r = await q(
      `UPDATE drops SET status = 'live'
        WHERE id = (
          SELECT id FROM drops
           WHERE status = 'scheduled' AND opens_at IS NOT NULL
             AND opens_at <= now() + ($2 || ' minutes')::interval
             AND opens_at > now() - ($1 || ' hours')::interval
           ORDER BY opens_at DESC, id DESC LIMIT 1)
          AND NOT EXISTS (SELECT 1 FROM drops WHERE status = 'live')
        RETURNING id, name`,
      [String(ACTIVATE_GRACE_HOURS), String(GO_LIVE_LEAD_MINUTES)]);
    // The UPDATE is atomic, so only the caller that actually flipped the drop
    // gets a row back: exactly one push, however many requests race here.
    for (const d of (r && r.rows) || []) {
      // Freeze the email list size on the drop as it goes out (for sell-through).
      void saveDropListSize(d.id);
      notifyDropLive(d, 'schedule');
    }
  } catch (e) { console.error('[activateDueScheduledDrops]', e); }
}

// Tell the owners' phones a batch just became buyable, whether the schedule
// opened it or someone pressed "Go live". Fire-and-forget; never blocks or throws.
export function notifyDropLive(drop, how) {
  try {
    const name = (drop && drop.name) || ('Batch № ' + (drop && drop.id));
    pushToOwners({
      title: '🟢 Batch is live',
      body: how === 'schedule' ? `${name} just opened on schedule — it can be bought now.` : `${name} is live — it can be bought now.`,
      url: '/admin/', tag: 'drop-live',
    }).catch((e) => console.warn('[drop-live] push failed:', e?.message || e));
  } catch (e) { console.warn('[drop-live] push failed:', e?.message || e); }
}

// The currently-buyable drop (status='live') with its sold count + remaining.
// "sold" counts BOTTLES (sum of quantity), not orders.
async function currentDrop() {
  await activateDueScheduledDrops();   // open any scheduled drop whose time has come
  const r = await q(
    `SELECT d.*,
       (SELECT COALESCE(SUM(o.quantity),0)::int FROM orders o WHERE o.drop_id = d.id AND o.status = 'paid') AS sold
       FROM drops d WHERE d.status = 'live'
      ORDER BY d.opens_at DESC NULLS LAST, d.id DESC LIMIT 1`);
  if (!r.rows.length) return null;
  const d = r.rows[0];
  d.remaining = Math.max(0, d.bottle_cap - d.sold);
  await attachProducts(d);   // adds d.products[] (+ d.multi); recomputes remaining for multi
  return d;
}

// Bottles taken against a drop's cap: paid + recent-pending (soft reservation).
// Sums quantity so a multi-bottle pending order reserves all its bottles.
// The hold clock starts when the buyer taps Pay (intent creation), so a few
// minutes covers any real payment; an abandoned last bottle goes back on sale
// fast instead of sitting reserved for half an hour.
const HOLD_MINUTES = Math.max(1, parseInt(process.env.HOLD_MINUTES || '3', 10));
async function reservedBottles(dropId) {
  const r = await q(
    `SELECT COALESCE(SUM(quantity),0)::int n FROM orders
      WHERE drop_id = $1 AND (status = 'paid'
         OR (status = 'pending' AND created_at > now() - ($2 || ' minutes')::interval))`,
    [dropId, String(HOLD_MINUTES)]);
  return r.rows[0].n;
}

// ── Two-bottle drops (prototype) ──────────────────────────────────────────────
// A drop's products (one row per bottle). Empty = legacy single-product drop.
async function dropProducts(dropId) {
  return (await q(
    `SELECT id, sort, name, price_cents, bottle_cap, image, tasting_notes, origin, varietal, elevation, roast
       FROM drop_products WHERE drop_id = $1 ORDER BY sort, id`, [dropId])).rows;
}
// Per-product bottle counts from order_items: PAID (for remaining) and RESERVED
// (paid + recent-pending, for the pay-time cap check). Keyed by product_id.
async function paidByProduct(dropId) {
  const r = await q(
    `SELECT oi.product_id pid, COALESCE(SUM(oi.quantity),0)::int n
       FROM order_items oi JOIN orders o ON o.id = oi.order_id
      WHERE o.drop_id = $1 AND o.status = 'paid' GROUP BY oi.product_id`, [dropId]);
  return Object.fromEntries(r.rows.map((x) => [x.pid, x.n]));
}
async function reservedByProduct(dropId) {
  const r = await q(
    `SELECT oi.product_id pid, COALESCE(SUM(oi.quantity),0)::int n
       FROM order_items oi JOIN orders o ON o.id = oi.order_id
      WHERE o.drop_id = $1 AND (o.status = 'paid'
         OR (o.status = 'pending' AND o.created_at > now() - ($2 || ' minutes')::interval))
      GROUP BY oi.product_id`, [dropId, String(HOLD_MINUTES)]);
  return Object.fromEntries(r.rows.map((x) => [x.pid, x.n]));
}
// Attach a normalized `products` array to a drop (always ≥1 item). For a legacy
// drop it's a single synthesized product from the drops row, so the buy page and
// checkout use ONE code path whether a drop has one bottle or two.
async function attachProducts(d) {
  const rows = await dropProducts(d.id);
  if (rows.length) {
    const paid = await paidByProduct(d.id);
    d.multi = true;
    d.products = rows.map((p) => {
      const sold = paid[p.id] || 0;
      return { ...p, sold, remaining: Math.max(0, p.bottle_cap - sold) };
    });
    d.remaining = d.products.reduce((s, p) => s + p.remaining, 0);
  } else {
    d.multi = false;
    d.products = [{
      id: null, name: d.name, price_cents: d.price_cents, bottle_cap: d.bottle_cap, image: d.image || null,
      tasting_notes: d.tasting_notes, origin: d.origin, varietal: d.varietal, elevation: d.elevation,
      roast: d.roast, sold: d.sold, remaining: d.remaining,
    }];
  }
  return d;
}

// Reservation snapshot for cap checks: per-product for multi drops, a single
// number for legacy drops.
async function cartReservations(d) {
  return d.multi ? { byProduct: await reservedByProduct(d.id) } : { legacy: await reservedBottles(d.id) };
}
// Turn a request body into validated [{ product, qty }] lines, each clamped to
// what's left for that product. Pure (takes the reservation snapshot) so both the
// on-page intent and the hosted-checkout fallback share the exact same rules.
function buildLines(d, body, reserved) {
  const items = Array.isArray(body?.items) ? body.items : null;
  const lines = [];
  if (d.multi) {
    const byId = new Map(d.products.map((p) => [String(p.id), p]));
    for (const it of (items || [])) {
      const p = byId.get(String(it.productId));
      if (!p) continue;
      let qty = parseInt(it.qty, 10) || 0;
      if (qty <= 0) continue;
      const avail = Math.min(MAX_PER_ORDER, p.bottle_cap - (reserved.byProduct[p.id] || 0));
      qty = Math.min(qty, Math.max(0, avail));
      if (qty > 0) lines.push({ product: p, qty });
    }
  } else {
    const p = d.products[0];
    const available = Math.min(MAX_PER_ORDER, d.bottle_cap - (reserved.legacy || 0));
    if (available > 0) {
      let qty = parseInt((items && items[0] && items[0].qty) ?? body?.quantity, 10) || 1;
      qty = Math.max(1, Math.min(available, qty));
      lines.push({ product: p, qty });
    }
  }
  return lines;
}

// Soonest upcoming scheduled drop (for the sold-out page "next drop" line).
async function nextScheduledAt() {
  const r = await q(
    `SELECT opens_at FROM drops
      WHERE status = 'scheduled' AND (opens_at IS NULL OR opens_at > now())
      ORDER BY opens_at ASC NULLS LAST LIMIT 1`);
  return r.rows[0]?.opens_at || null;
}

// Drops go up Fridays at 9AM Central. The between-batches countdown shouldn't
// depend on a scheduled row existing — so when none is set, count to the next
// Friday 9AM Central. Computed as a real UTC instant (DST-correct via Intl).
function centralOffsetMs(date) {
  const dtf = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Chicago', hourCycle: 'h23',
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
  });
  const p = Object.fromEntries(dtf.formatToParts(date).map((x) => [x.type, x.value]));
  return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second) - date.getTime();
}
export function nextFridayNineCentral(now = new Date()) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Chicago', hourCycle: 'h23', weekday: 'short',
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit',
  }).formatToParts(now).map((x) => [x.type, x.value]));
  const wd = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(p.weekday);
  let add = (5 - wd + 7) % 7;
  if (add === 0 && +p.hour >= 9) add = 7; // it's Friday but past 9AM → next week
  let inst = new Date(Date.UTC(+p.year, +p.month - 1, +p.day + add, 9, 0, 0));
  inst = new Date(inst.getTime() - centralOffsetMs(inst)); // shift 9:00 UTC → 9:00 Central
  return inst;
}
// The next-drop target: a real scheduled drop if there is one, else next Friday.
async function nextDropTarget() {
  return (await nextScheduledAt()) || nextFridayNineCentral().toISOString();
}

// The next batch's label for the countdown hero. A scheduled drop's name wins;
// otherwise it's the highest existing "Batch N" plus one.
async function nextBatchLabel() {
  const sched = (await q(
    `SELECT name FROM drops WHERE status = 'scheduled' AND (opens_at IS NULL OR opens_at > now())
      ORDER BY opens_at ASC NULLS LAST LIMIT 1`)).rows[0];
  if (sched?.name) return sched.name;
  // Highest batch NUMBER across all names, +1. Extract each number token
  // separately so a two-bottle name like "Batch 68 & 69" yields 68 and 69
  // (max 69 → "Batch 70"), not the concatenation "6869" → "Batch 6870".
  const r = await q(
    `SELECT MAX(t.num) AS n
       FROM drops d,
            LATERAL (SELECT (m)[1]::int AS num
                       FROM regexp_matches(d.name, '\\d+', 'g') AS m) t
      WHERE d.name ~ '[0-9]'`);
  const n = r.rows[0]?.n;
  return n ? ('Batch ' + (n + 1)) : 'The next batch';
}

// The ad tags on the link this purchase came through, saved on the order at
// checkout. The buy page sends whatever utm_* / click ids were in its URL; the
// source also falls back to the cookie a vanity link (/buy-sms) drops, because
// that link's tag is gone from the URL by the time they pay. Everything is
// optional — an untagged purchase stores nulls. utm_source is kept short and
// lowercase (it is grouped on); the names are stored as written.
export function orderAttribution(body, cookies) {
  const b = body || {};
  const text = (v, n) => { const s = String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, n); return s || null; };
  const src = String(b.utm_source || (cookies && cookies.wcb_src) || '').toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 40);
  return {
    utm_source: src || null,
    utm_medium: text(b.utm_medium, 80),
    utm_campaign: text(b.utm_campaign, 200),
    utm_content: text(b.utm_content, 200),
    utm_term: text(b.utm_term, 200),
    twclid: text(b.twclid, 120),
    fbclid: text(b.fbclid, 400),
  };
}

// Create the pending order row for a checkout attempt, with its attribution.
export async function insertPendingOrder(dropId, totalQty, variant, a) {
  const r = await q(
    `INSERT INTO orders (drop_id, quantity, variant, twclid, utm_source, utm_medium, utm_campaign, utm_content, utm_term, fbclid, status)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'pending') RETURNING id`,
    [dropId, totalQty, variant, a.twclid, a.utm_source, a.utm_medium, a.utm_campaign, a.utm_content, a.utm_term, a.fbclid]);
  return r.rows[0].id;
}

// A batch's buy-page announcement, as plain text: control characters removed,
// runs of spaces collapsed, at most two line breaks in a row, and capped. It is
// always shown as text (never HTML), so nothing typed here can inject markup.
export const BANNER_MAX = 240;
export function tidyBannerText(v) {          // tidied, not yet capped (so "too long" can be reported)
  return String(v == null ? '' : v)
    .replace(/\r\n?/g, '\n').replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, ' ')
    .replace(/[^\S\n]+/g, ' ').replace(/ ?\n ?/g, '\n').replace(/\n{3,}/g, '\n\n')
    .trim();
}
export function cleanBannerText(v) { return tidyBannerText(v).slice(0, BANNER_MAX).trim(); }
// The text to show for a drop row, or null when the banner is off or empty.
export function dropBanner(d) {
  if (!d || d.banner_on !== true) return null;
  return cleanBannerText(d.banner_text) || null;
}

// What the buy page needs to render a purchasable drop. One shape for the real
// storefront (/api/drop/current) and the admin preview, so they can't drift.
function buyableShape(d, nextDropAt, nextBatch) {
  return {
    available: true, phase: 'live', dropId: d.id, name: d.name,
    // This batch's announcement ("all orders ship Tuesday the 5th"), or null.
    banner: dropBanner(d),
    priceCents: d.price_cents, remaining: d.remaining,
    maxPerOrder: Math.min(MAX_PER_ORDER, d.remaining),
    tastingNotes: d.tasting_notes || null,
    origin: d.origin || null, varietal: d.varietal || null,
    elevation: d.elevation || null, roast: d.roast || null,
    image: d.image || null,
    shipCents: SHIP_CENTS, nextDropAt, nextBatch,
    // Two-bottle prototype: the buy page renders one card per product. For a
    // legacy drop this is a single synthesized product, so the UI is identical.
    multi: d.multi,
    products: d.products.map((p) => ({
      id: p.id, name: p.name, priceCents: p.price_cents, remaining: p.remaining,
      maxPerOrder: Math.min(MAX_PER_ORDER, p.remaining), image: p.image || null,
      tastingNotes: p.tasting_notes || null, origin: p.origin || null,
      varietal: p.varietal || null, elevation: p.elevation || null, roast: p.roast || null,
    })),
  };
}

// Admin preview: the same payloads the storefront pages read, built for ONE
// chosen drop whatever its status, so a batch can be checked before it's live.
//   view 'buy'       → as if it were live with full stock (nothing sold)
//   view 'soldout'   → the sold-out page for this batch
//   view 'countdown' → the between-batches countdown to this batch
// Read-only. It never changes a drop and is never served to the public route.
export async function previewDropPayload(id, view = 'buy') {
  const d = (await q(`SELECT * FROM drops WHERE id = $1`, [id])).rows[0];
  if (!d) return null;
  const label = d.name || ('Batch № ' + d.id);
  const base = { preview: true, previewView: view, previewStatus: d.status, previewName: label };
  if (view === 'countdown') {
    const future = d.opens_at && new Date(d.opens_at).getTime() > Date.now();
    return {
      ...base, available: false, phase: 'countdown', soldOut: false, dropId: d.id,
      nextDropAt: future ? d.opens_at : nextFridayNineCentral().toISOString(),
      nextBatch: label, shipCents: SHIP_CENTS, missed: null,
    };
  }
  if (view === 'soldout') {
    return {
      ...base, available: false, phase: 'soldout', soldOut: true, dropId: d.id,
      nextDropAt: await nextDropTarget(), nextBatch: await nextBatchLabel(), shipCents: SHIP_CENTS,
      missed: {
        name: label, tastingNotes: d.tasting_notes || null,
        origin: d.origin || null, varietal: d.varietal || null,
        elevation: d.elevation || null, roast: d.roast || null, soldOutSeconds: null,
      },
    };
  }
  const rows = await dropProducts(d.id);
  if (rows.length) {
    d.multi = true;
    d.products = rows.map((p) => ({ ...p, sold: 0, remaining: p.bottle_cap }));
    d.remaining = d.products.reduce((sum, p) => sum + p.remaining, 0);
  } else {
    d.multi = false;
    d.remaining = d.bottle_cap;
    d.products = [{
      id: null, name: d.name, price_cents: d.price_cents, bottle_cap: d.bottle_cap, image: d.image || null,
      tasting_notes: d.tasting_notes, origin: d.origin, varietal: d.varietal, elevation: d.elevation,
      roast: d.roast, sold: 0, remaining: d.bottle_cap,
    }];
  }
  return { ...base, ...buyableShape(d, d.opens_at || null, label) };
}

export function mountCheckout(app, payLimit = (req, res, next) => next()) {
  // Publishable key for Stripe.js on the buy page (safe to expose).
  app.get('/api/config', (_req, res) => {
    res.json({ publishableKey: process.env.STRIPE_PUBLISHABLE_KEY || null });
  });

  // What the /buy and /sold-out pages read to decide buy vs sold-out.
  app.get('/api/drop/current', async (_req, res) => {
    try {
      const d = await currentDrop();
      const nextDropAt = await nextDropTarget();
      const nextBatch = await nextBatchLabel();
      if (d && d.remaining > 0) {
        return res.json(buyableShape(d, nextDropAt, nextBatch));
      }
      // Not buyable: the drop the visitor just missed is the most recent drop
      // that has actually OPENED — not the newest row, which is next week's
      // scheduled batch as soon as it's created, and that bug left sold-out
      // "would've bought" votes untagged (dropId null → invisible in the
      // admin's per-drop demand count).
      // The most recently-ACTIVE non-scheduled drop — ranked by its latest sale,
      // not by opens_at. opens_at is unreliable: going live doesn't stamp it, so a
      // batch keeps whatever open date it was created with (often months stale), and
      // ordering by it picked an old batch over the one that just sold out — leaving
      // /buy on the next-batch countdown instead of the sold-out page. Last paid
      // order is the true recency signal; fall back to opens_at/created_at for a
      // batch that never sold anything.
      const missedDrop = (d && d.remaining <= 0)
        ? d
        : (await q(
            `SELECT d.* FROM drops d
               LEFT JOIN (SELECT drop_id, MAX(paid_at) AS last_paid
                            FROM orders WHERE status = 'paid' GROUP BY drop_id) o ON o.drop_id = d.id
              WHERE d.status <> 'scheduled'
              ORDER BY COALESCE(o.last_paid, d.opens_at, d.created_at) DESC NULLS LAST, d.id DESC
              LIMIT 1`)).rows[0] || null;
      const soldOut = (d && d.remaining <= 0) || missedDrop?.status === 'soldout';
      const dropId = missedDrop?.id ?? null;

      // Identity + tasting card for the batch they missed, so repeat visitors see
      // a real, specific batch (name, how fast it went, its notes) rather than the
      // same static page every week. Deliberately NO bottle counts are exposed.
      let missed = null;
      if (missedDrop) {
        missed = {
          name: missedDrop.name || ('Batch № ' + missedDrop.id),
          tastingNotes: missedDrop.tasting_notes || null,
          origin: missedDrop.origin || null, varietal: missedDrop.varietal || null,
          elevation: missedDrop.elevation || null, roast: missedDrop.roast || null,
          soldOutSeconds: null,
        };
        // How fast it sold out: from the drop's open time to the paid order that
        // reached the cap. Best-effort — a timing hiccup must never break the page.
        try {
          const t = (await q(
            `WITH cum AS (
               SELECT o.paid_at, SUM(o.quantity) OVER (ORDER BY o.paid_at, o.id) AS running
                 FROM orders o
                WHERE o.drop_id = $1 AND o.status = 'paid' AND o.paid_at IS NOT NULL)
             SELECT (SELECT MIN(paid_at) FROM cum WHERE running >= $2) AS soldout_at,
                    (SELECT MIN(paid_at) FROM cum) AS first_paid`,
            [missedDrop.id, missedDrop.bottle_cap])).rows[0];
          if (t && t.soldout_at && t.first_paid) {
            // Anchor to the FIRST paid order, NOT the drop's scheduled opens_at:
            // going live doesn't stamp a real open time, so opens_at can be days
            // stale (it once read "14 days" for a batch that sold out in hours).
            // First sale → cap-reaching sale is the true "how long the bottles lasted".
            const secs = Math.round((new Date(t.soldout_at) - new Date(t.first_paid)) / 1000);
            if (secs > 0) missed.soldOutSeconds = secs;
          }
        } catch (e) { console.warn('[drop/current] sold-out timing:', e?.message || e); }
      }
      // Phase. For the first few days after a batch, the pages show the specific
      // batch that just sold out (its card, how fast it went, the demand vote).
      // After that window the batch is old news — switch to a clean countdown to
      // the NEXT batch, with no reference to the last one.
      const WINDOW_DAYS = 3;
      let phase = 'countdown';
      if (missedDrop) {
        const a = (await q(`SELECT MAX(paid_at) m FROM orders WHERE drop_id = $1 AND status = 'paid'`, [missedDrop.id])).rows[0]?.m;
        const anchor = a || missedDrop.opens_at || missedDrop.created_at;
        if (anchor && (Date.now() - new Date(anchor).getTime()) <= WINDOW_DAYS * 86400000) phase = 'soldout';
      }
      res.json({
        available: false, phase, soldOut, dropId, nextDropAt, nextBatch, shipCents: SHIP_CENTS,
        // Suppress the missed-batch details once we're in countdown mode.
        missed: phase === 'soldout' ? missed : null,
      });
    } catch (e) { console.error('[drop/current]', e); res.status(500).json({ error: e.message }); }
  });

  // On-page payment: reserve against the cap, create a PaymentIntent the buy page
  // confirms with Apple/Google Pay (Express Checkout Element) or card (Payment Element).
  // Attribution source for an order: an explicit utm_source sent from the buy
  // page if present, else the sticky first-party cookie a vanity link like
  // /buy-sms dropped on this device. Short, lowercased; null = untagged / direct.
  const orderSource = (req) => orderAttribution(req.body, req.cookies).utm_source;

  app.post('/api/pay/intent', payLimit, async (req, res) => {
    if (!stripe) return res.status(503).json({ error: 'payments not configured' });
    try {
      const d = await currentDrop();
      if (!d) return res.status(409).json({ error: 'no_live_drop' });

      const variant = req.body?.variant ? String(req.body.variant).slice(0, 40) : null;
      const twclid = req.body?.twclid ? String(req.body.twclid).slice(0, 120) : null;
      const utmSource = orderSource(req);

      // Build the cart. Multi-bottle drops take items:[{productId, qty}]; legacy
      // drops take a single quantity (or one item). Each line is clamped to what's
      // actually left for THAT product (paid + held).
      const lines = buildLines(d, req.body, await cartReservations(d));
      if (!lines.length) return res.status(409).json({ error: 'sold_out' });

      const totalQty = lines.reduce((s, l) => s + l.qty, 0);
      const amount = lines.reduce((s, l) => s + l.qty * l.product.price_cents, 0) + SHIP_CENTS;

      const orderId = await insertPendingOrder(d.id, totalQty, variant, orderAttribution(req.body, req.cookies));
      // Record line items for multi-product orders (legacy single lines have no id).
      for (const l of lines) {
        if (l.product.id == null) continue;
        await q(`INSERT INTO order_items (order_id, product_id, name, unit_price_cents, quantity)
                 VALUES ($1,$2,$3,$4,$5)`, [orderId, l.product.id, l.product.name, l.product.price_cents, l.qty]);
      }

      const desc = d.multi
        ? 'Wilhelm Cold Brew — ' + lines.map((l) => `${l.qty}× ${l.product.name}`).join(', ')
        : `Wilhelm Cold Brew — ${totalQty} × 750ml`;
      const pi = await stripe.paymentIntents.create({
        amount,
        currency: 'usd',
        // Account already has only card/Apple/Google/Link/Amazon enabled
        // (Cash App + US bank are off), so automatic shows exactly those.
        automatic_payment_methods: { enabled: true },
        description: desc,
        metadata: {
          order_id: String(orderId), drop_id: String(d.id),
          qty: String(totalQty), items: lines.map((l) => `${l.qty}x${l.product.id ?? 'legacy'}`).join(',').slice(0, 480),
          variant: variant || '', twclid: twclid || '', source: utmSource || '',
        },
      }, { idempotencyKey: `pi_order_${orderId}` });

      await q(`UPDATE orders SET stripe_payment_intent = $1 WHERE id = $2`, [pi.id, orderId]);
      res.json({
        clientSecret: pi.client_secret, paymentIntentId: pi.id,
        amount, qty: totalQty, shipCents: SHIP_CENTS,
      });
    } catch (e) {
      console.error('[pay/intent]', e);
      res.status(500).json({ error: e.message });
    }
  });

  // Emergency fallback: hosted Stripe Checkout (Apple/Google Pay on Stripe's page).
  app.post('/api/checkout', payLimit, async (req, res) => {
    if (!stripe) return res.status(503).json({ error: 'payments not configured' });
    try {
      const d = await currentDrop();
      if (!d) return res.status(409).json({ error: 'no_live_drop' });

      const lines = buildLines(d, req.body, await cartReservations(d));
      if (!lines.length) return res.status(409).json({ error: 'sold_out' });
      const totalQty = lines.reduce((s, l) => s + l.qty, 0);

      const variant = req.body?.variant ? String(req.body.variant).slice(0, 40) : null;
      const twclid = req.body?.twclid ? String(req.body.twclid).slice(0, 120) : null;
      const utmSource = orderSource(req);

      const orderId = await insertPendingOrder(d.id, totalQty, variant, orderAttribution(req.body, req.cookies));
      for (const l of lines) {
        if (l.product.id == null) continue;
        await q(`INSERT INTO order_items (order_id, product_id, name, unit_price_cents, quantity)
                 VALUES ($1,$2,$3,$4,$5)`, [orderId, l.product.id, l.product.name, l.product.price_cents, l.qty]);
      }

      const session = await stripe.checkout.sessions.create({
        mode: 'payment',
        line_items: lines.map((l) => ({
          quantity: l.qty,
          price_data: {
            currency: 'usd',
            unit_amount: l.product.price_cents,
            tax_behavior: 'exclusive',
            product_data: {
              name: d.multi ? l.product.name : 'Wilhelm Cold Brew — 750ml',
              description: (d.multi ? l.product.name : (d.name || 'Bourbon-barrel-aged cold brew. Small batch, non-alcoholic.')),
            },
          },
        })),
        shipping_address_collection: { allowed_countries: ['US'] },
        shipping_options: [{
          shipping_rate_data: {
            type: 'fixed_amount',
            display_name: 'Shipping',
            tax_behavior: 'exclusive',
            fixed_amount: { amount: SHIP_CENTS, currency: 'usd' },
          },
        }],
        automatic_tax: { enabled: TAX_ENABLED },
        phone_number_collection: { enabled: true },
        metadata: { order_id: String(orderId), drop_id: String(d.id), qty: String(totalQty), variant: variant || '', twclid: twclid || '', source: utmSource || '' },
        success_url: `${SITE}/thank-you?s={CHECKOUT_SESSION_ID}`,
        cancel_url: `${SITE}/buy`,
      });

      await q(`UPDATE orders SET stripe_session_id = $1 WHERE id = $2`, [session.id, orderId]);
      res.json({ url: session.url });
    } catch (e) {
      console.error('[checkout]', e);
      res.status(500).json({ error: e.message });
    }
  });

  // Thank-you page reads one of these to show the order summary.
  app.get('/api/order/:session', (req, res) => orderLookup(res, 'stripe_session_id', req.params.session));
  app.get('/api/order/by-intent/:pi', (req, res) => orderLookup(res, 'stripe_payment_intent', req.params.pi));
}

async function orderLookup(res, column, value) {
  try {
    const v = String(value || '').slice(0, 200);
    const r = await q(
      `SELECT o.id, o.email, o.amount_total_cents, o.status, o.shipping_name, o.quantity, d.name AS drop_name
         FROM orders o LEFT JOIN drops d ON d.id = o.drop_id
        WHERE o.${column} = $1 LIMIT 1`, [v]);
    if (!r.rows.length) return res.status(404).json({ error: 'not_found' });
    const order = r.rows[0];
    // Line items for a two-bottle order (empty for legacy single-product orders).
    order.items = (await q(
      `SELECT name, unit_price_cents, quantity FROM order_items WHERE order_id = $1 ORDER BY id`,
      [order.id])).rows;
    res.json(order);
  } catch (e) { console.error('[order]', e); res.status(500).json({ error: e.message }); }
}

// A drop is sold out when every one of its products is at/over its cap; a legacy
// drop when total paid bottles reach the single cap. Returns true if it closed.
// Returns true ONLY on the actual live→soldout transition (rowCount), so a
// caller can notify exactly once — a second call once it's already soldout is a
// no-op and returns false.
async function closeIfSoldOut(dropId) {
  const prods = await dropProducts(dropId);
  if (prods.length) {
    const paid = await paidByProduct(dropId);
    if (prods.every((p) => (paid[p.id] || 0) >= p.bottle_cap)) {
      const r = await q(`UPDATE drops SET status = 'soldout' WHERE id = $1 AND status = 'live'`, [dropId]).catch(() => null);
      return !!(r && r.rowCount);
    }
    return false;
  }
  const d = (await q(
    `SELECT bottle_cap,
       (SELECT COALESCE(SUM(o.quantity),0)::int FROM orders o WHERE o.drop_id = $1 AND o.status = 'paid') AS sold
       FROM drops WHERE id = $1`, [dropId])).rows[0];
  if (d && d.sold >= d.bottle_cap) {
    const r = await q(`UPDATE drops SET status = 'soldout' WHERE id = $1 AND status = 'live'`, [dropId]).catch(() => null);
    return !!(r && r.rowCount);
  }
  return false;
}

// Stripe webhook — MUST be mounted with express.raw() before express.json() so the
// signature can be verified against the exact bytes Stripe sent.
export async function stripeWebhook(req, res) {
  if (!stripe) return res.status(503).end();
  const secret = process.env.STRIPE_WEBHOOK_SECRET;
  // Fail CLOSED in production: without the signing secret we cannot tell a real
  // Stripe event from a forged one, so refuse rather than trust an unsigned body
  // (which would let anyone mark orders paid). The unsigned parse stays only as a
  // local-dev convenience when NODE_ENV isn't production.
  if (!secret && process.env.NODE_ENV === 'production') {
    console.error('[webhook] STRIPE_WEBHOOK_SECRET not set in production — rejecting unverifiable webhook.');
    return res.status(503).send('Webhook not configured');
  }
  let event;
  try {
    if (secret) {
      event = stripe.webhooks.constructEvent(req.body, req.headers['stripe-signature'], secret);
    } else {
      event = JSON.parse(req.body.toString('utf8')); // dev-only fallback (never reached in production)
    }
  } catch (e) {
    console.warn('[webhook] signature verification failed:', e?.message || e);
    return res.status(400).send(`Webhook Error: ${e.message}`);
  }

  try {
    if (event.type === 'checkout.session.completed') {
      const s = event.data.object;
      if (s.payment_status === 'paid' || s.payment_status === 'no_payment_required') {
        await markPaidBySession(s);
      }
    } else if (event.type === 'payment_intent.succeeded') {
      await markPaidByIntent(event.data.object);
    } else if (event.type === 'payment_intent.payment_failed') {
      await q(`UPDATE orders SET status = 'failed' WHERE stripe_payment_intent = $1 AND status = 'pending'`,
        [event.data.object.id]).catch(() => {});
    } else if (event.type === 'checkout.session.expired') {
      await q(`UPDATE orders SET status = 'failed' WHERE stripe_session_id = $1 AND status = 'pending'`,
        [event.data.object.id]).catch(() => {});
    } else if (event.type === 'charge.refunded') {
      const pi = event.data.object.payment_intent;
      if (pi) await q(`UPDATE orders SET status = 'refunded' WHERE stripe_payment_intent = $1`, [pi]).catch(() => {});
    }
  } catch (e) {
    console.error('[webhook] handler error:', e);
    // 200 anyway: Stripe retries on non-2xx, but a handler bug shouldn't loop forever.
  }
  res.json({ received: true });
}

// Hosted-Checkout path: pending order → paid, keyed on the session id.
async function markPaidBySession(s) {
  const ship = s.shipping_details || s.collected_information?.shipping_details || null;
  const email = s.customer_details?.email || s.customer_email || null;
  const shippingName = ship?.name || s.customer_details?.name || null;
  const upd = await q(
    `UPDATE orders SET status = 'paid', email = $2, amount_total_cents = $3,
            stripe_payment_intent = $4, shipping_name = $5, shipping_address = $6, paid_at = now()
      WHERE stripe_session_id = $1 AND status <> 'paid'
      RETURNING id, drop_id`,
    [s.id, email, s.amount_total ?? null, s.payment_intent ?? null,
     shippingName, ship?.address ? JSON.stringify(ship.address) : null]);
  if (!upd.rows.length) return; // already processed — skip duplicate emails
  await finalizePaidOrder({
    orderId: upd.rows[0].id, dropId: upd.rows[0].drop_id,
    email, amountCents: s.amount_total ?? null, shippingName,
  });
}

// Safety net for webhook-only fulfillment. An order becomes 'paid' only when its
// Stripe webhook lands; if a delivery ever fails (brief outage, signature hiccup),
// the payment still succeeds (customer charged) but the order is stuck 'pending'
// and the bottle never counts as sold — which surfaces as a drop frozen at "N left".
// This reconciles recent pending orders straight against Stripe and marks any that
// actually succeeded. Idempotent (markPaid* only touch not-yet-paid rows) and a
// no-op when nothing is pending.
export async function reconcilePendingOrders({ limit = 25 } = {}) {
  if (!stripe) return { checked: 0, fixed: 0 };
  let fixed = 0, checked = 0;
  try {
    const rows = (await q(
      `SELECT id, stripe_payment_intent AS pi, stripe_session_id AS sess FROM orders
        WHERE status = 'pending'
          AND (stripe_payment_intent IS NOT NULL OR stripe_session_id IS NOT NULL)
          AND created_at < now() - interval '2 minutes'
          AND created_at > now() - interval '3 days'
        ORDER BY created_at DESC LIMIT $1`, [limit])).rows;
    checked = rows.length;
    for (const o of rows) {
      try {
        if (o.pi) {
          const pi = await stripe.paymentIntents.retrieve(o.pi);
          if (pi && pi.status === 'succeeded') { await markPaidByIntent(pi); fixed++; }
        } else if (o.sess) {
          const s = await stripe.checkout.sessions.retrieve(o.sess);
          if (s && s.payment_status === 'paid') { await markPaidBySession(s); fixed++; }
        }
      } catch (e) { console.warn('[reconcile] order', o.id, 'check failed:', e?.message || e); }
    }
    if (fixed) console.log(`[reconcile] recovered ${fixed} stuck paid order(s) of ${checked} pending checked`);
  } catch (e) { console.warn('[reconcile] failed:', e?.message || e); }
  return { checked, fixed };
}

// On-page PaymentIntent path: pending order → paid, keyed on the payment intent id.
async function markPaidByIntent(pi) {
  let email = pi.receipt_email || pi.customer_details?.email || null;
  let ship = pi.shipping || null;
  let amountCents = pi.amount_received ?? pi.amount ?? null;
  // The Express/Payment element doesn't always put email/shipping on the bare
  // event object — backfill from the charge if needed (and the amount too, so the
  // order total is never left null even if the event was thin).
  if (!email || !ship || amountCents == null) {
    try {
      const full = await stripe.paymentIntents.retrieve(pi.id, { expand: ['latest_charge'] });
      ship = ship || full.shipping || null;
      const charge = full.latest_charge && typeof full.latest_charge === 'object' ? full.latest_charge : null;
      email = email || charge?.billing_details?.email || full.receipt_email || null;
      if (!ship && charge?.shipping) ship = charge.shipping;
      if (amountCents == null) amountCents = full.amount_received ?? full.amount ?? null;
    } catch (e) { console.warn('[webhook] PI retrieve failed:', e?.message || e); }
  }
  const upd = await q(
    `UPDATE orders SET status = 'paid', email = $2, amount_total_cents = $3,
            shipping_name = $4, shipping_address = $5, paid_at = now()
      WHERE stripe_payment_intent = $1 AND status <> 'paid'
      RETURNING id, drop_id`,
    [pi.id, email, amountCents, ship?.name || null, ship?.address ? JSON.stringify(ship.address) : null]);
  if (!upd.rows.length) return; // already processed — skip duplicate emails
  await finalizePaidOrder({
    orderId: upd.rows[0].id, dropId: upd.rows[0].drop_id,
    email, amountCents, shippingName: ship?.name || null,
  });
}

// Shared tail for both paid paths: close the drop at cap (by BOTTLES) + send emails.
async function finalizePaidOrder({ orderId, dropId, email, amountCents, shippingName }) {
  // Loyalty points, credited the moment the order is paid. Idempotent.
  if (orderId) awardPurchase(orderId).catch((e) => console.warn('[points] purchase award failed:', e?.message || e));
  let dropName = null;
  let soldOut = false;
  if (dropId) {
    dropName = (await q(`SELECT name FROM drops WHERE id = $1`, [dropId])).rows[0]?.name || null;
    soldOut = await closeIfSoldOut(dropId);   // per-product for two-bottle drops; single cap for legacy
  }
  // Line items (empty for legacy single-bottle orders) so the emails can list the
  // bottles when there's more than one.
  const items = orderId
    ? (await q(`SELECT name, quantity FROM order_items WHERE order_id = $1 ORDER BY id`, [orderId])).rows
    : [];
  if (email) {
    sendOrderConfirmation(email, { dropName, amountCents, shippingName, items })
      .catch((e) => console.warn('[webhook] confirmation email failed:', e?.message || e));
  }
  sendOrderAlert({ email, amountCents, dropName, shippingName, items })
    .catch((e) => console.warn('[webhook] order alert failed:', e?.message || e));

  // Push the owners' phones (admin PWA): one ping per new order, plus a sellout
  // ping the moment the batch flips. Fire-and-forget — never block fulfillment.
  const batch = dropName || 'a batch';
  const amount = Number.isFinite(amountCents) ? ` · $${(amountCents / 100).toFixed(2).replace(/\.00$/, '')}` : '';
  const what = items.length > 1
    ? items.map((i) => `${i.quantity}× ${i.name}`).join(', ')
    : (items[0]?.name || batch);
  pushToOwners({ title: '🫗 New order', body: `${what}${amount}`, url: '/admin/', tag: 'order' })
    .catch((e) => console.warn('[push] order alert failed:', e?.message || e));
  if (soldOut) {
    pushToOwners({ title: '🎉 Sold out', body: `${batch} just sold out.`, url: '/admin/', tag: 'soldout' })
      .catch((e) => console.warn('[push] soldout alert failed:', e?.message || e));
  }
}
