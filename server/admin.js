// Admin API: auth + funnel + traffic + subscribers + email.
// Ported/slimmed from theodore-web server/admin.ts + server/pageviews.ts.
import express from 'express';
import { createHash, timingSafeEqual } from 'node:crypto';
import { resolveSecret, safeEqual, rateLimit } from './security.js';
import { buildAttribution } from './attribution.js';
import { buildSellThrough, saveDropListSize, LIST_WHERE } from './sellthrough.js';
// Everything in the admin runs on the admin's own connection pool, so a slow
// report can never take connections away from the storefront (see db.js).
import { qAdmin as q, adminPool as pool, dbStats, q as qSite } from './db.js';
import { getBanditReport, bustBanditCache, BANDIT_DEFAULTS } from './bandit.js';
import { syncInbox, inboxSyncState } from './inbox.js';
import { mailReady, sendBulk, sendWelcome, sendShippingNotice, renderShippingEmail, renderShippingEmailWith, getShipTemplate, SHIP_EMAIL_DEFAULTS } from './mailer.js';
import { getShippingFromStripe, activateDueScheduledDrops, payments, SHIP_CENTS, previewDropPayload, notifyDropLive, nextFridayNineCentral, cleanBannerText, tidyBannerText, BANNER_MAX } from './checkout.js';
import { mcConfigured, mcKeyProblem, mcLists, mcListId, mcMembers, mcEnsureMember, mcMarkUnsubscribed, mcSubscribeSms, mcSubscribeSmsVerified, mcConfigSummary, mcGetMemberSms, mcPushSignup, mcPushUnsubscribe, isDropDayHold } from './mailchimp.js';
import { smsConfigured, smsCanSchedule, reachableNumbers, sendOne, broadcast, isUsMobile } from './sms.js';
import { normalizePhone } from './util.js';
import { deliveryEnabled, deliveryProvider, refreshDeliveryStatuses, deliveryProbe } from './delivery.js';
import { xadsEnabled, xadsSummary } from './xads.js';
import { getVapidPublicKey, saveSubscription, removeSubscription, countSubscriptions, pushToOwners } from './notify.js';
import {
  generateRegistrationOptions, verifyRegistrationResponse,
  generateAuthenticationOptions, verifyAuthenticationResponse,
} from '@simplewebauthn/server';

// Credentials fail CLOSED in production: if unset, resolveSecret substitutes an
// unguessable random value, so the committed dev defaults ('wilhelm-admin' etc.)
// are never live on prod. If ADMIN_PASSWORD was never set, password login simply
// can't succeed (nobody knows the random value) — configure it in Render.
const ADMIN_PASSWORD = resolveSecret('ADMIN_PASSWORD', 'wilhelm-admin');
const ADMIN_API_KEY = resolveSecret('ADMIN_API_KEY', 'wilhelm-admin-key');
const COOKIE = 'wilhelm_admin';
const DRINK_PAGES = ['/drink/', '/drink'];

// Exclude internal/test traffic (Ben's flagged devices) from all analytics.
const EXCL_JE = `AND ip_hash NOT IN (SELECT ip_hash FROM internal_ips) AND (data->>'is_internal') IS DISTINCT FROM 'true'`;
const EXCL_PV = `AND ip_hash NOT IN (SELECT ip_hash FROM internal_ips)`;
// Exclude internal/test addresses from email_sends metrics: flagged addresses
// (internal_emails) plus any address containing 'test' (Claude's proofing sends).
const EXCL_EM = `AND LOWER(email) NOT IN (SELECT email FROM internal_emails) AND LOWER(email) NOT LIKE '%test%'`;

// ───────── auth ─────────
// A separate, LIMITED "bot" token — e.g. for an assistant that reads the admin
// data and preps drops/articles. Unset by default (''), which turns the whole
// bot path off. When set, it grants read access to every admin endpoint PLUS a
// short allowlist of non-destructive writes (see the botGate in mountAdmin); it
// can never go live, publish, send SMS/email, delete, or touch subscribers.
// Read straight from the env and trim it, so (a) an unset var cleanly DISABLES
// the bot path (rather than resolving to a random secret in prod) and (b) a stray
// trailing space or newline pasted into the Render field can't break the match.
const BOT_API_KEY = (process.env.BOT_API_KEY || '').trim();
function isBot(req) { return !!BOT_API_KEY && safeEqual(String(req.headers['x-bot-key'] || '').trim(), BOT_API_KEY); }

export function isAdmin(req) {
  if (safeEqual(req.headers['x-admin-key'] || '', ADMIN_API_KEY)) return true;
  if (isBot(req)) return true;   // bot token — scoped further by botGate
  return req.signedCookies && req.signedCookies[COOKIE] === 'ok';
}
export function requireAdmin(req, res) {
  if (isAdmin(req)) return true;
  res.status(401).json({ error: 'unauthorized' });
  return false;
}
// The 30-day admin session cookie — set by password login AND passkey sign-in.
function setAdminCookie(res) {
  res.cookie(COOKIE, 'ok', {
    httpOnly: true, signed: true, sameSite: 'lax',
    secure: process.env.NODE_ENV === 'production',
    maxAge: 30 * 86400000,
  });
}

// ───────── WebAuthn / passkeys (Face ID / Touch ID) ─────────
// Relying-party info derived from the request host so it works on prod + localhost.
// rpID drops any leading www. so a passkey works on both apex and www.
function rpInfo(req) {
  const host = req.get('host') || 'wilhelmcoldbrew.com';
  const hostname = host.split(':')[0];
  const isLocal = hostname === 'localhost' || /^127\./.test(hostname);
  return { rpID: hostname.replace(/^www\./, ''), origin: `${isLocal ? 'http' : 'https'}://${host}`, rpName: 'Wilhelm Cold Brew' };
}
// Short-lived signed cookie holding the in-flight WebAuthn challenge.
function challengeCookieOpts() {
  return { httpOnly: true, signed: true, sameSite: 'lax', secure: process.env.NODE_ENV === 'production', maxAge: 5 * 60 * 1000, path: '/' };
}
function deviceLabel(req) {
  const ua = req.get('user-agent') || '';
  if (/iphone/i.test(ua)) return 'iPhone';
  if (/ipad/i.test(ua)) return 'iPad';
  if (/macintosh|mac os/i.test(ua)) return 'Mac';
  if (/android/i.test(ua)) return 'Android phone';
  if (/windows/i.test(ua)) return 'Windows PC';
  return 'This device';
}
const WA_USER_ID = new Uint8Array(Buffer.from('wilhelm-admin'));
const WA_USER_NAME = 'admin@wilhelmcoldbrew.com';

// ───────── time windows ─────────
// Reports use Central time (the business's timezone) for day boundaries — a
// report "day" runs Central midnight→midnight, not UTC (which would start the
// day at 7pm the evening before).
const REPORT_TZ = 'America/Chicago';

// The UTC instant for a wall-clock time in REPORT_TZ. (The local-string parsing
// cancels out in the subtraction, so this is correct regardless of the server's
// own timezone.)
function zonedToUtc(y, mo, d, h = 0, mi = 0, s = 0) {
  const guess = Date.UTC(y, mo - 1, d, h, mi, s);
  const tzView = new Date(new Date(guess).toLocaleString('en-US', { timeZone: REPORT_TZ }));
  const utcView = new Date(new Date(guess).toLocaleString('en-US', { timeZone: 'UTC' }));
  return new Date(guess - (tzView.getTime() - utcView.getTime()));
}
// Today's calendar date in REPORT_TZ, as [year, month, day].
function centralYMD(now = new Date()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: REPORT_TZ, year: 'numeric', month: '2-digit', day: '2-digit' })
    .format(now).split('-').map(Number);
}

function windows(req) {
  const now = new Date();
  const [ty, tm, td] = centralYMD(now);
  const todayStart = zonedToUtc(ty, tm, td, 0, 0, 0);
  const wins = [
    { key: 'h1', from: new Date(Date.now() - 3600000), to: now },
    { key: 'today', from: todayStart, to: now },
    { key: 'd7', from: new Date(Date.now() - 7 * 86400000), to: now },
    { key: 'd30', from: new Date(Date.now() - 30 * 86400000), to: now },
    { key: 'all', from: new Date('2020-01-01T00:00:00Z'), to: now },
  ];
  const from = req.query?.from, to = req.query?.to;
  if (from && to) {
    const [fy, fm, fd] = String(from).split('-').map(Number);
    const [oy, om, od] = String(to).split('-').map(Number);
    const f = (fy && fm && fd) ? zonedToUtc(fy, fm, fd, 0, 0, 0) : new Date(NaN);
    const t = (oy && om && od) ? zonedToUtc(oy, om, od, 23, 59, 59) : new Date(NaN);
    if (!isNaN(f) && !isNaN(t)) wins.push({ key: 'custom', from: f, to: t });
  }
  return wins;
}

// A SQL fragment (prefixed with " AND ...") restricting rows to an hour-of-day
// range in REPORT_TZ, e.g. hours='16-24' → 4pm through midnight Central. Returns
// '' if unset/invalid. REPORT_TZ is a constant and the bounds are clamped ints,
// so the interpolation is safe.
function hourOfDayFrag(hours) {
  const m = String(hours || '').match(/^(\d{1,2})-(\d{1,2})$/);
  if (!m) return '';
  const fromH = Math.max(0, Math.min(24, parseInt(m[1], 10)));
  const toH = Math.max(0, Math.min(24, parseInt(m[2], 10)));
  if (!(toH > fromH)) return '';
  const h = `EXTRACT(HOUR FROM (created_at AT TIME ZONE '${REPORT_TZ}'))`;
  return ` AND ${h} >= ${fromH} AND ${h} < ${toH}`;
}

// Fire a blast in the background and finalize its email_blasts row when done.
// Detaching the throttled send from the HTTP request means a slow run can't be
// cut short by a request timeout — the failure mode that left Batch 58 only
// Minimal RFC-4180-ish CSV parser: handles quoted fields, "" escapes, and
// newlines inside quotes. Returns rows as arrays of strings.
function parseCsv(text) {
  const rows = []; let row = []; let field = ''; let inQ = false;
  const s = String(text).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (inQ) {
      if (ch === '"') { if (s[i + 1] === '"') { field += '"'; i++; } else inQ = false; }
      else field += ch;
    } else if (ch === '"') inQ = true;
    else if (ch === ',') { row.push(field); field = ''; }
    else if (ch === '\n') { row.push(field); rows.push(row); row = []; field = ''; }
    else field += ch;
  }
  if (field.length || row.length) { row.push(field); rows.push(row); }
  return rows;
}

// ───────── Mailchimp unsubscribe sync helpers ─────────
// Some blasts go out through Mailchimp; people who unsubscribe THERE only exist
// in Mailchimp's records, so our own sends would still email them. These helpers
// funnel Mailchimp's unsubscribes into our marker (subscribers.unsubscribed_at),
// fed either by a pasted export or by the Mailchimp API (see the routes).

// Pull every email address out of arbitrary pasted text — a one-per-line list,
// a comma-separated paste, or Mailchimp's full CSV export all work.
function extractEmails(text) {
  const found = String(text || '').toLowerCase().match(/[a-z0-9._%+'-]+@[a-z0-9.-]+\.[a-z]{2,}/g) || [];
  return [...new Set(found)];
}

// Classify the given (lowercased) emails against subscribers and, when apply is
// true, stamp unsubscribed_at on the active ones. notFound = Mailchimp-only
// contacts we never had, so there's nothing to mark (we can't email them anyway).
async function markUnsubscribed(emails, apply) {
  const marked = [], already = [], notFound = [];
  if (emails.length) {
    const rows = (await q(
      `SELECT LOWER(email) email, unsubscribed_at FROM subscribers WHERE LOWER(email) = ANY($1)`, [emails])).rows;
    const byEmail = new Map(rows.map((r) => [r.email, r]));
    for (const e of emails) {
      const r = byEmail.get(e);
      if (!r) notFound.push(e);
      else if (r.unsubscribed_at) already.push(e);
      else marked.push(e);
    }
    if (apply && marked.length) {
      await q(
        `UPDATE subscribers SET unsubscribed_at = now()
          WHERE LOWER(email) = ANY($1) AND unsubscribed_at IS NULL AND archived_at IS NULL`, [marked]);
    }
  }
  return { given: emails.length, marked, already, notFound };
}

// Send shipping-notice emails in the background (counts can be large; don't block
// the import request). Marks ship_notified_at per success so re-uploads don't
// re-email. Tracking itself is already recorded synchronously by the caller.
async function runShipNotices(list) {
  for (const m of list) {
    try {
      await sendShippingNotice(m.email, { shippingName: m.name, trackings: m.trackings, tracking: m.tracking, carrier: m.carrier, dropName: m.dropName });
      await q(`UPDATE orders SET ship_notified_at = now() WHERE id = $1`, [m.orderId]);
    } catch (e) { console.warn('[ship-notice] failed for', m.email, e?.message || e); }
  }
}

// Pull (tracking #, WCB-order reference) pairs out of a USPS Click-N-Ship label
// PDF — one label per page. Each page's text carries "USPS TRACKING # 9434 …"
// and our "WCB-<orderId>" reference, so a batch of labels maps straight back to
// its orders with no shipment-history spreadsheet. Text-layer only (no OCR);
// Click-N-Ship labels have selectable text, so this is reliable.
export async function extractUspsLabels(buffer) {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const doc = await pdfjs.getDocument({ data: new Uint8Array(buffer), useSystemFonts: true, isEvalSupported: false }).promise;
  const out = [];
  try {
    for (let p = 1; p <= doc.numPages; p++) {
      const page = await doc.getPage(p);
      const tc = await page.getTextContent();
      const text = tc.items.map((i) => i.str).join(' ').replace(/\s+/g, ' ');
      // Tracking: the digits (grouped with spaces) printed after "USPS TRACKING #",
      // stopping at the WCB reference or the next word. Fall back to a looser grab.
      const tm = text.match(/USPS TRACKING #\s*([\d][\d ]{18,30}?)(?=\s+WCB|\s+[A-Z]{2,})/i)
              || text.match(/USPS TRACKING #\s*([\d ]{18,32})/i);
      const tracking = tm ? tm[1].replace(/\D/g, '') : null;
      const rm = text.match(/WCB[-\s]?(\d+)/i);
      const refId = rm ? rm[1] : null;
      if (tracking && tracking.length >= 20 && refId) out.push({ page: p, refId, tracking });
    }
  } finally { try { await doc.destroy(); } catch (e) { /* ignore */ } }
  return out;
}

// ───────── Poly-mailer packaging ─────────
// Each bottle ships in its own box; boxes travel two-to-a-poly-mailer, so one
// postage label covers two boxes. Pairing rule "A": pair same-bottle boxes
// first, then combine the odd leftovers across bottle types, leaving at most one
// single box. `boxes` is [{ bottle, sort }]; returns packages in pack order
// (same-type pairs, then mixed pairs, then the lone single), each
// { kind: 'poly'|'single', boxes:[...] }.
function pairBoxesA(boxes) {
  const byBottle = new Map();
  for (const b of boxes) {
    const key = b.bottle || 'Bottle';
    if (!byBottle.has(key)) byBottle.set(key, { sort: b.sort ?? 0, list: [] });
    byBottle.get(key).list.push({ bottle: key, sort: b.sort ?? 0 });
  }
  // Bottle groups in a stable order: admin sort, then name.
  const groups = [...byBottle.entries()].sort((a, b) =>
    (a[1].sort - b[1].sort) || String(a[0]).localeCompare(String(b[0])));
  const packages = [];
  const leftovers = [];
  for (const [, g] of groups) {
    let i = 0;
    for (; i + 1 < g.list.length; i += 2) packages.push({ kind: 'poly', boxes: [g.list[i], g.list[i + 1]] });
    if (i < g.list.length) leftovers.push(g.list[i]);   // one odd box for this bottle
  }
  let j = 0;
  for (; j + 1 < leftovers.length; j += 2) packages.push({ kind: 'poly', boxes: [leftovers[j], leftovers[j + 1]] });
  if (j < leftovers.length) packages.push({ kind: 'single', boxes: [leftovers[j]] });
  return packages;
}

// Turn a list of orders (each { id, created_at, boxes:[{bottle,sort}] }) into the
// flat, print-ordered list of shipping packages: every poly mailer first, then
// every single box, each group by purchase time then order id then the package's
// index within its order. The CSV export and the packing sheet both build from
// this, so a printed label and its sheet row line up one-to-one. Each package
// carries ref (WCB-<order>-<n>), a human comment, and its box count.
function orderPackages(orders) {
  const out = [];
  for (const o of orders) {
    const pkgs = pairBoxesA(o.boxes || []);
    pkgs.forEach((p, i) => {
      // Order the boxes inside the package by bottle sort, so a mixed mailer
      // always reads low-bottle-first ("Barrel + Coconut", never the reverse).
      const boxes = p.boxes.slice().sort((x, y) => (x.sort ?? 0) - (y.sort ?? 0));
      const names = boxes.map((b) => b.bottle);
      const sorts = boxes.map((b) => b.sort ?? 0);
      out.push({
        orderId: o.id, createdAt: o.created_at, seq: i + 1, kind: p.kind,
        bottles: names, boxCount: boxes.length,
        minSort: sorts[0], maxSort: sorts[sorts.length - 1],
        ref: 'WCB-' + o.id + '-' + (i + 1),
        comment: p.kind === 'poly' ? 'POLY MAILER · ' + names.join(' + ') : 'SINGLE BOX · ' + names[0],
      });
    });
  }
  // Every poly mailer before any single, then grouped by contents so you pack a
  // run of the same thing at a time: within the poly mailers, same-first-bottle
  // pairs lead (A+A, then the A+B mixes), so a two-bottle drop reads
  // Barrel+Barrel → Barrel+Coconut → Coconut+Coconut; the singles then run all
  // Barrel, then all Coconut. Purchase order breaks any remaining tie. The CSV
  // export uses this same list, so a printed label still lines up with its row.
  const t = (x) => new Date(x || 0).getTime();
  out.sort((a, b) =>
    ((a.kind === 'poly' ? 0 : 1) - (b.kind === 'poly' ? 0 : 1)) ||
    (a.minSort - b.minSort) || (a.maxSort - b.maxSort) ||
    (t(a.createdAt) - t(b.createdAt)) || (a.orderId - b.orderId) || (a.seq - b.seq));
  return out;
}

// ───────── Label "what's inside" line (Reference ID 2) ─────────
// A compact "what's in this box" string for the USPS label's Reference ID 2,
// which prints under the barcode — so a box can be packed without a lookup. E.g.
// "1x Buffalo Trace", "2x Buffalo Trace", "Buffalo Trace + Watermelon". Takes a
// flat list of bottle names (with repeats) and groups + counts them.
function contentsLabel(bottleNames) {
  const counts = new Map();
  for (const n of bottleNames) { const k = n || 'Bottle'; counts.set(k, (counts.get(k) || 0) + 1); }
  const entries = [...counts.entries()];
  if (!entries.length) return '';
  if (entries.length === 1) return `${entries[0][1]}x ${entries[0][0]}`;
  return entries.map(([n, c]) => (c > 1 ? `${c}x ${n}` : n)).join(' + ');
}
// Short batch tag for the label: "Batch 80" -> "B80"; falls back to the drop id.
function batchTag(dropName, dropId) {
  const m = String(dropName || '').match(/(\d+)/);
  return 'B' + (m ? m[1] : (dropId != null ? dropId : ''));
}
// A free-text "ship X instead" note means pack a DIFFERENT bottle than the one
// booked — return that substitute text so the label shows what really ships.
function shipOverride(note) {
  const m = String(note || '').match(/ship\s+(.+?)\s+instead\b/i);
  return m ? m[1].trim().replace(/\s+/g, ' ') : null;
}
// The label's Reference ID 2 value: "<tag>: <contents>", where a "ship X instead"
// note overrides the contents. Capped so it stays short under the barcode.
function ref2Label(dropName, dropId, bottleNames, note) {
  const body = shipOverride(note) || contentsLabel(bottleNames) || String(dropName || '');
  const s = `${batchTag(dropName, dropId)}: ${body}`;
  return s.length > 40 ? s.slice(0, 39) + '…' : s;
}

// Parse a USPS label PDF and match each label to its paid order by the
// WCB-<order> reference, scoped to a batch. No DB writes, no emails — just the
// plan: who gets notified, who's already been notified, and which labels didn't
// match an order. Several labels for one order (box-per-bottle) accumulate.
async function buildLabelImport(buffer, dropId) {
  const labels = await extractUspsLabels(buffer);
  const orders = (await q(
    `SELECT o.id, o.email, o.shipping_name, o.ship_notified_at, d.name AS drop_name
       FROM orders o LEFT JOIN drops d ON d.id = o.drop_id
      WHERE o.status='paid' AND ($1::int IS NULL OR o.drop_id = $1)`, [dropId])).rows;
  const byId = new Map(orders.map((o) => [String(o.id), o]));
  const acc = new Map();
  const unmatched = [];
  for (const lb of labels) {
    const order = byId.get(String(lb.refId));
    if (!order) { unmatched.push({ tracking: lb.tracking, orderId: lb.refId }); continue; }
    const e = acc.get(order.id) || acc.set(order.id, { order, trackings: [] }).get(order.id);
    if (!e.trackings.some((t) => t.tracking === lb.tracking)) e.trackings.push({ tracking: lb.tracking, carrier: 'USPS' });
  }
  const matched = [], skipped = [];
  for (const { order, trackings } of acc.values()) {
    const row = {
      orderId: order.id, email: order.email, name: order.shipping_name,
      tracking: trackings.map((t) => t.tracking).join(', '), carrier: 'USPS', trackings, dropName: order.drop_name,
    };
    (order.ship_notified_at ? skipped : matched).push(row);
  }
  return { labels: labels.length, matched, skipped, unmatched };
}

// Record tracking for every matched + already-notified order (so the numbers are
// on file), then email only the ones not yet notified. Re-checks ship_notified_at
// at send time so approving a stale draft can never double-email.
async function sendLabelImport({ matched, skipped }) {
  const all = (matched || []).concat(skipped || []);
  for (const m of all) {
    await q(`UPDATE orders SET tracking_number=$1, tracking_carrier=$2, tracking_numbers=$3, shipped_at=COALESCE(shipped_at, now()) WHERE id=$4`,
      [m.trackings[0].tracking, 'USPS', JSON.stringify(m.trackings), m.orderId])
      .catch((e) => console.warn('[labels] update failed:', e?.message));
  }
  const toEmail = [];
  for (const m of (matched || [])) {
    const already = (await q(`SELECT ship_notified_at FROM orders WHERE id=$1`, [m.orderId])).rows[0]?.ship_notified_at;
    if (!already) toEmail.push(m);
  }
  runShipNotices(toEmail);   // fire-and-forget; sets ship_notified_at per success
  return { recorded: all.length, emailing: toEmail.length, skipped: (skipped || []).length };
}

// partly delivered. Progress lands in the blast's sent/failed counts (visible in
// Blast history). Recipients are recorded to email_sends only on actual success.
async function runBlast(blastId, recipients, subject, bodyHtml) {
  try {
    const result = await sendBulk(recipients, subject, bodyHtml, {
      blastId,
      onProgress: ({ sent, failed, i, n }) => {
        // Live counter, throttled so we don't write on every single email.
        if (i % 20 === 0 || i === n) {
          q(`UPDATE email_blasts SET sent_count=$1, failed_count=$2 WHERE id=$3`,
            [sent, failed, blastId]).catch(() => {});
        }
      },
    });
    // If the provider locked us out we stopped early; everyone not sent (real
    // failures + never-attempted) is folded into failed_count so the row shows
    // who still needs it, and the status flags it as paused rather than complete.
    const notSent = result.failed + (result.unsent || 0);
    const status = result.stopped ? 'blocked' : 'sent';
    await q(`UPDATE email_blasts SET sent_count=$1, failed_count=$2, status=$3, sent_at=now() WHERE id=$4`,
      [result.sent, notSent, status, blastId]);
    console.log(`[blast ${blastId}] ${status}: sent ${result.sent}, not-sent ${notSent} of ${result.total}` +
      (result.stopped ? ` (provider block: ${result.stopped})` : ''));
  } catch (e) {
    console.error(`[blast ${blastId}] failed:`, e?.message || e);
    await q(`UPDATE email_blasts SET status='failed' WHERE id=$1`, [blastId]).catch(() => {});
  }
}

export function mountAdmin(app) {
  // ── Scoped bot-token gate ───────────────────────────────────────────────────
  // Applies ONLY to requests carrying a valid x-bot-key; every other request
  // passes straight through, so normal admin use is unchanged. A bot may READ any
  // admin endpoint (GET), and call the short write allowlist below. Guards keep it
  // off anything live/published, and everything not listed is refused. Registered
  // first so it runs before all admin + journal routes (journal is mounted after).
  const botLimiter = rateLimit({ windowMs: 60_000, max: 120 });
  const BOT_WRITES = [
    { method: 'POST', re: /^\/api\/admin\/drops$/ },                           // schedule a new drop (always 'scheduled')
    { method: 'POST', re: /^\/api\/admin\/drops\/\d+\/rename$/ },              // rename (safe on any status)
    { method: 'POST', re: /^\/api\/admin\/drops\/\d+\/banner$/ },              // buy-page announcement: on/off + text (any status)
    { method: 'POST', re: /^\/api\/admin\/drops\/\d+\/opens$/, noLive: true }, // reschedule
    { method: 'POST', re: /^\/api\/admin\/drops\/\d+\/price$/, noLive: true },
    { method: 'POST', re: /^\/api\/admin\/drops\/\d+\/cap$/, noLive: true },
    { method: 'POST', re: /^\/api\/admin\/drops\/\d+\/products$/, noLive: true },
    { method: 'POST', re: /^\/api\/admin\/drops\/\d+\/notes$/, noLive: true },
    { method: 'POST', re: /^\/api\/admin\/journal$/, journalDraftOnly: true }, // create / edit a Ledger DRAFT
    { method: 'POST', re: /^\/api\/admin\/orders\/import-labels$/ },           // upload a USPS label PDF → record tracking + email buyers
    { method: 'POST', re: /^\/api\/admin\/orders\/\d+\/move$/ },               // move a paid order onto a batch so it ships with it
    { method: 'POST', re: /^\/api\/admin\/orders\/manual$/ },                  // add a manual / comp order (no charge)
    { method: 'POST', re: /^\/api\/admin\/orders\/\d+\/shipping$/ },           // fix a paid order's shipping address before labels print
    { method: 'POST', re: /^\/api\/admin\/orders\/\d+\/refund-request$/ },     // QUEUE a refund for Ben to approve (never charges back itself)
  ];
  const dropIdFromPath = (p) => { const m = p.match(/\/drops\/(\d+)(?:\/|$)/); return m ? +m[1] : null; };
  app.use('/api/admin', (req, res, next) => {
    if (!isBot(req)) return next();                                 // not a bot request — normal flow
    botLimiter(req, res, async () => {
      if (req.method === 'GET' || req.method === 'HEAD') return next();   // reads: always allowed
      const path = req.originalUrl.split('?')[0];
      const rule = BOT_WRITES.find((r) => r.method === req.method && r.re.test(path));
      if (!rule) return res.status(403).json({ error: 'bot token: action not allowed (reads + a limited set of safe writes only).' });
      try {
        if (rule.noLive) {
          const id = dropIdFromPath(path);
          const st = id ? (await q(`SELECT status FROM drops WHERE id=$1`, [id])).rows[0]?.status : null;
          if (st === 'live') return res.status(403).json({ error: 'bot token: cannot edit a drop while it is live.' });
        }
        if (rule.journalDraftOnly && req.body?.id) {
          const st = (await q(`SELECT status FROM journal_articles WHERE id=$1`, [+req.body.id])).rows[0]?.status;
          if (st === 'published') return res.status(403).json({ error: 'bot token: cannot edit a published article (drafts only).' });
        }
      } catch (e) { return res.status(500).json({ error: 'bot guard failed' }); }
      console.log('[bot] write', req.method, path);
      next();
    });
  });

  // Capability manifest — a bot (or you) can GET this to learn exactly what the
  // token can do, with every endpoint, its params, and the write bodies. Keep it
  // in sync with docs/BOT-API.md.
  app.get('/api/admin/bot/manifest', (req, res) => {
    if (!requireAdmin(req, res)) return;
    res.json({
      baseUrl: 'https://wilhelmcoldbrew.com',
      auth: { header: 'x-bot-key', note: 'Send the bot token in this header on every request.' },
      conventions: {
        money: 'All prices are integer CENTS (5000 = $50.00).',
        time: 'All timestamps are ISO-8601 UTC (e.g. 2026-10-16T14:00:00Z). 9:00 AM Central = 14:00Z (CDT) / 15:00Z (CST).',
        window: "Analytics endpoints take ?win=today|d7|d30|all, or ?win=custom&from=YYYY-MM-DD&to=YYYY-MM-DD.",
      },
      reads: [
        { path: 'GET /api/admin/overview', desc: 'Since-launch daily rollup: sessions, drink-page visits, signups per day, plus running totals.' },
        { path: 'GET /api/admin/signups-today', desc: "Today's signups, SMS opt-ins, drink→signup conversion %, and welcome replies (Central day)." },
        { path: 'GET /api/admin/funnel?win=', desc: 'Funnel conversion for the window (views → signups → buyers), with by-variant breakdown.' },
        { path: 'GET /api/admin/traffic?win=', desc: 'Page views and unique visitors for the window.' },
        { path: 'GET /api/admin/orders?dropId=', desc: 'Paid count, revenue, and the order list (with per-bottle line items). Omit dropId for all-time.' },
        { path: 'GET /api/admin/drops', desc: 'Every drop: name, status, opens_at, sold/cap, price, and products (bottles).' },
        { path: 'GET /api/admin/subscribers?limit=', desc: 'Subscriber list (emails, variant, source, country, signup time). No phone numbers — those come from the SMS endpoints below.' },
        { path: 'GET /api/admin/sms/contacts', desc: 'All current SMS opt-ins as JSON: {phone, email, optedInAt, source}. Add ?since=YYYY-MM-DD for only new opt-ins on/after that date. Each call is logged to /api/admin/sms/pulls.' },
        { path: 'GET /api/admin/sms/pulls?limit=', desc: 'History/records of SMS-contact pulls: when, by whom (bot/admin), all vs since, and how many returned.' },
        { path: 'GET /api/admin/sms-export', desc: 'The same SMS opt-ins as a Mailchimp-ready CSV (US-only, de-duped).' },
        { path: 'GET /api/admin/shipping?dropId=', desc: 'Per-batch shipped/delivered rollup and per-shipment list.' },
        { path: 'GET /api/admin/botcatcher?win=', desc: 'Signups flagged as likely bots (honeypot/too-fast/etc.).' },
        { path: 'GET /api/admin/journeys  &  /api/admin/journeys/:sessionId', desc: 'Visitor session list and a single session replay.' },
        { path: 'GET /api/admin/reviews', desc: 'Welcome-email replies / review responses.' },
        { path: 'GET /api/admin/email/history  &  /api/admin/email/blasts', desc: 'Email send + open stats.' },
        { path: 'GET /api/admin/journal  &  /api/admin/journal/:id  &  /api/admin/journal/drops', desc: 'Ledger articles (list / one / linkable drops).' },
        { path: 'GET /api/admin/orders/attribution?dropId=&from=YYYY-MM-DD&to=YYYY-MM-DD&by=signup|order&daily=1', desc: 'Buyer attribution by ad source. Paid orders, unique buyers, bottles and revenueCents grouped by where the buyer originally signed up (sources[] with key + label, e.g. facebook / x / reddit / direct / no-signup), each with campaigns[] (campaign, adSet) and ads[]. Filter by dropId and/or a paid-date range (U.S. Central, inclusive). daily=1 adds days[] with per-day totals and per-source rows — use from=to=one day, or a range, for daily cost per buyer. by=order groups by the tags on the buy link instead. Aggregates only: no emails, names or addresses. Comp and fully refunded orders are excluded; revenue is net of partial refunds and includes shipping.' },
        { path: 'GET /api/admin/sellthrough', desc: 'Sell-through per drop, newest first: listSize (email list size saved when the drop went live), bottles + orders (paid only; refunded, canceled and comp left out), sellThroughPct (bottles / list size, one decimal), soldOut. Counts only.' },
        { path: 'GET /api/admin/orders/packing.html?dropId=', desc: 'Printable per-bottle packing list (HTML).' },
        { path: 'GET /api/admin/orders/pirateship.csv | usps.csv ?dropId=&scope=&split=', desc: 'Shipping label exports (CSV). USPS rows carry Length/Width/Height by boxes per parcel (sizes: GET /api/admin/settings/usps-dims; changing them is admin-only).' },
      ],
      writes: [
        { method: 'POST', path: '/api/admin/drops', body: { name: 'string', priceCents: 'int', bottleCap: 'int', opensAt: 'ISO UTC (optional)', tastingNotes: 'string (optional)' }, note: "Creates the drop as 'scheduled'. You go live manually." },
        { method: 'POST', path: '/api/admin/drops/:id/rename', body: { name: 'string' } },
        { method: 'POST', path: '/api/admin/drops/:id/banner', body: { on: 'boolean (optional)', text: 'string, plain text, max 240 chars (optional)' }, note: 'Buy-page announcement for this batch. Send either field or both. Shown only while on is true and text is not empty; allowed while the drop is live. Read the current value from GET /api/admin/drops (banner_on, banner_text).' },
        { method: 'POST', path: '/api/admin/drops/:id/opens', body: { opensAt: 'ISO UTC (empty clears)' }, note: 'Reschedule. Not allowed while the drop is live.' },
        { method: 'POST', path: '/api/admin/drops/:id/price', body: { priceCents: 'int' }, note: 'Not allowed while live.' },
        { method: 'POST', path: '/api/admin/drops/:id/cap', body: { bottleCap: 'int' }, note: 'Not allowed while live.' },
        { method: 'POST', path: '/api/admin/drops/:id/products', body: { products: '[{name, priceCents, bottleCap, tastingNotes?, origin?, varietal?, elevation?, roast?, image?}] (max 6; replaces all; [] = single-bottle)' }, note: 'Not allowed while live.' },
        { method: 'POST', path: '/api/admin/drops/:id/notes', body: { tastingNotes: 'string', origin: 'string?', varietal: 'string?', elevation: 'string?', roast: 'string?' }, note: 'Not allowed while live.' },
        { method: 'POST', path: '/api/admin/journal', body: { id: 'int (omit to create)', title: 'string', category: 'string?', summary: 'string?', dek: 'string?', body: 'markdown', refs: 'string?', drop_id: 'int?' }, note: 'Creates/edits a DRAFT. Cannot edit a published article. Publishing stays manual.' },
        { method: 'POST', path: '/api/admin/orders/import-labels', upload: 'raw PDF bytes, Content-Type: application/pdf', query: { dropId: 'int? — scope matching to that batch' }, note: 'Upload a USPS Click-N-Ship label PDF (one label/page). The bot ALWAYS creates a DRAFT for Ben to approve — it pulls each tracking # + WCB-<order> reference and matches to orders, but sends NOTHING. Returns {draftId, matched, skipped, unmatched}. Ben approves in the admin to actually record tracking and email buyers. Re-uploading is safe.' },
        { method: 'POST', path: '/api/admin/orders/:id/move', body: { dropId: 'int — the target batch' }, note: 'Move a PAID order onto another batch so it ships with it (e.g. a past order that never went out). Un-ships it, clears any stale tracking + the already-notified flag, so it re-enters that batch’s unshipped export and the buyer gets fresh tracking when shipped. Shifts the order’s revenue/sold from its old batch to the new one.' },
        { method: 'POST', path: '/api/admin/orders/manual', body: { dropId: 'int — the batch to add to', name: 'string — recipient (required)', email: 'string? — for the tracking email later', address: '{line1, line2?, city, state, postal_code}', items: '[{productId, quantity}] — for a two-bottle batch (GET /drops for product ids)', quantity: 'int? — bottle count when the batch has one bottle (default 1)', amountCents: 'int? — default 0 (a free comp; set it for a real amount)', note: 'string? — why it was added' }, note: 'Add a manual / COMP order with NO charge (no Stripe). Creates a paid order on the batch so it flows into the USPS export, label import and tracking email like any other. Marked manual (kept out of the sales-speed race). To search, read GET /api/admin/orders/search?q=.' },
        { method: 'POST', path: '/api/admin/orders/:id/shipping', body: { line1: 'string — street (required)', line2: 'string?', city: 'string (required)', state: 'string (required)', postal_code: 'string — zip (required)', country: 'string? — 2-letter, default US', name: 'string? — recipient; omit to keep the current name' }, note: 'Fix a paid order’s shipping address (e.g. a customer emailed a correction) before its label prints. Overwrites the stored address — street, city, state and zip are all required. Find the order id with GET /api/admin/orders/search?q=.' },
        { method: 'POST', path: '/api/admin/orders/:id/refund-request', body: { amountCents: 'int? in WHOLE CENTS — 700 means $7.00 (NOT 7, NOT "7.00", NOT dollars). OMIT the field entirely for a full refund. Must be ≤ the remaining balance. A dollars value or a mis-named field is rejected, never treated as a full refund.', reason: 'string? — why (shown to Ben on the approval card)' }, note: 'QUEUE a refund for Ben to approve — it charges back NOTHING itself; it records the request on the order and pings Ben, who approves (or rejects) it in the admin. The bot CANNOT execute refunds. Comp/manual orders (no Stripe charge) and already-refunded orders are rejected. Find the order id with GET /api/admin/orders/search?q=. Example: to refund $7.00 send {"amountCents":700}; for a full refund send {}.' },
      ],
      blocked: ['go live / close a drop', 'publish a Ledger article', 'send marketing SMS or email blasts', 'send shipping emails directly (the bot prepares a label-import DRAFT; only Ben approves it)', 'approve/discard a label-import draft', 'EXECUTE or approve a refund (the bot only QUEUES a refund-request; only Ben approves it)', 'delete anything', 'edit a drop or article while it is live/published', 'archive / modify subscribers', 'anything not listed under writes'],
      notes: 'The bot can PREPARE a shipping batch by uploading a USPS label PDF to /orders/import-labels, which saves a pending draft and pings Ben to approve. The bot cannot send any customer email itself — Ben approves the draft to send. MONEY IS ALWAYS IN WHOLE CENTS: every *Cents field (amountCents, priceCents, amountCents on a refund) is an integer number of cents — $7.00 is 700, never 7 and never "7.00". This manifest is the source of truth for request shapes; there are no doc pages served at a URL.',
      rateLimit: '120 requests per minute',
    });
  });

  // Unauthenticated diagnostic for wiring up the bot token. Reveals NOTHING about
  // the real key — only whether the server has one configured, whether the key you
  // sent matched, and how many chars you sent (to catch truncation/whitespace).
  // botConfigured:false  → BOT_API_KEY isn't loaded (redeploy, or wrong service/env).
  // botConfigured:true, matched:false → the Render value differs from what you sent.
  app.get('/api/admin/bot/ping', (req, res) => {
    const provided = String(req.headers['x-bot-key'] || '').trim();
    res.json({
      botConfigured: !!BOT_API_KEY,
      matched: !!BOT_API_KEY && safeEqual(provided, BOT_API_KEY),
      youSent: provided ? `a key (${provided.length} chars)` : 'no x-bot-key header',
    });
  });

  // Throttle password guesses per IP so the login can't be brute-forced.
  const loginLimit = rateLimit({ windowMs: 15 * 60_000, max: 10 });
  app.post('/api/admin/login', loginLimit, (req, res) => {
    const pw = String(req.body?.password || '');
    if (pw && safeEqual(pw, ADMIN_PASSWORD)) {
      setAdminCookie(res);
      return res.json({ ok: true });
    }
    res.status(401).json({ error: 'wrong password' });
  });

  app.post('/api/admin/logout', (req, res) => { res.clearCookie(COOKIE); res.json({ ok: true }); });
  app.get('/api/admin/me', (req, res) => res.json({ authed: isAdmin(req) }));

  // ───────── Web Push (admin PWA notifications) ─────────
  // Owners install the admin to their Home Screen and enable notifications per
  // device; the server pushes on a new order, a sellout, and a new signup.
  app.get('/api/admin/push/public-key', async (req, res) => {
    if (!requireAdmin(req, res)) return;
    try { res.json({ key: await getVapidPublicKey() }); }
    catch (e) { console.error('[push/key]', e); res.status(500).json({ error: e.message }); }
  });
  app.post('/api/admin/push/subscribe', async (req, res) => {
    if (!requireAdmin(req, res)) return;
    try {
      await saveSubscription(req.body?.subscription, req.get('user-agent') || '');
      res.json({ ok: true, devices: await countSubscriptions() });
    } catch (e) { res.status(400).json({ error: e.message }); }
  });
  app.post('/api/admin/push/unsubscribe', async (req, res) => {
    if (!requireAdmin(req, res)) return;
    try { await removeSubscription(req.body?.endpoint); res.json({ ok: true, devices: await countSubscriptions() }); }
    catch (e) { res.status(400).json({ error: e.message }); }
  });
  app.get('/api/admin/push/status', async (req, res) => {
    if (!requireAdmin(req, res)) return;
    try { res.json({ devices: await countSubscriptions() }); }
    catch (e) { res.status(500).json({ error: e.message }); }
  });
  app.post('/api/admin/push/test', async (req, res) => {
    if (!requireAdmin(req, res)) return;
    try {
      const r = await pushToOwners({ title: 'Wilhelm — test', body: 'Notifications are on for this device. ☕', tag: 'test' });
      res.json({ ok: true, ...r });
    } catch (e) { console.error('[push/test]', e); res.status(500).json({ error: e.message }); }
  });

  // Public: does the site have any passkeys registered? (login page shows the
  // Face ID button only if so). Never throws — worst case hide the button.
  app.get('/api/admin/webauthn/available', async (req, res) => {
    try { const r = await q(`SELECT COUNT(*)::int n FROM webauthn_credentials`); res.json({ available: r.rows[0].n > 0 }); }
    catch (e) { res.json({ available: false }); }
  });

  // Registering a new device requires being logged in already (password/passkey) —
  // only an authenticated admin can add a Face ID device.
  app.post('/api/admin/webauthn/register-options', async (req, res) => {
    if (!requireAdmin(req, res)) return;
    try {
      const { rpID, rpName } = rpInfo(req);
      const existing = (await q(`SELECT id, transports FROM webauthn_credentials`)).rows;
      const options = await generateRegistrationOptions({
        rpName, rpID, userID: WA_USER_ID, userName: WA_USER_NAME,
        attestationType: 'none',
        excludeCredentials: existing.map((c) => ({ id: c.id, transports: c.transports ? JSON.parse(c.transports) : undefined })),
        authenticatorSelection: { residentKey: 'preferred', userVerification: 'preferred' },
      });
      res.cookie('wilhelm_wa_reg', options.challenge, challengeCookieOpts());
      res.json(options);
    } catch (e) { console.error('[webauthn/register-options]', e); res.status(500).json({ error: e.message }); }
  });

  app.post('/api/admin/webauthn/register-verify', async (req, res) => {
    if (!requireAdmin(req, res)) return;
    try {
      const expectedChallenge = req.signedCookies['wilhelm_wa_reg'];
      if (!expectedChallenge) return res.status(400).json({ error: 'setup expired — try again' });
      const { rpID, origin } = rpInfo(req);
      const verification = await verifyRegistrationResponse({
        response: req.body?.att, expectedChallenge,
        expectedOrigin: origin, expectedRPID: rpID, requireUserVerification: false,
      });
      res.clearCookie('wilhelm_wa_reg');
      if (!verification.verified || !verification.registrationInfo) return res.status(400).json({ error: 'could not verify this device' });
      const { credential } = verification.registrationInfo;
      const label = String(req.body?.label || '').slice(0, 60) || deviceLabel(req);
      await q(`INSERT INTO webauthn_credentials (id, public_key, counter, transports, label, created_at)
               VALUES ($1,$2,$3,$4,$5, now())
               ON CONFLICT (id) DO UPDATE SET public_key=$2, counter=$3, transports=$4`,
        [credential.id, Buffer.from(credential.publicKey), credential.counter || 0,
         credential.transports ? JSON.stringify(credential.transports) : null, label]);
      res.json({ ok: true, label });
    } catch (e) { console.error('[webauthn/register-verify]', e); res.status(500).json({ error: e.message }); }
  });

  // Public: start a passkey sign-in.
  app.post('/api/admin/webauthn/auth-options', async (req, res) => {
    try {
      const { rpID } = rpInfo(req);
      const creds = (await q(`SELECT id, transports FROM webauthn_credentials`)).rows;
      const options = await generateAuthenticationOptions({
        rpID,
        allowCredentials: creds.map((c) => ({ id: c.id, transports: c.transports ? JSON.parse(c.transports) : undefined })),
        userVerification: 'preferred',
      });
      res.cookie('wilhelm_wa_auth', options.challenge, challengeCookieOpts());
      res.json(options);
    } catch (e) { console.error('[webauthn/auth-options]', e); res.status(500).json({ error: e.message }); }
  });

  // Public: finish a passkey sign-in → sets the admin session cookie.
  app.post('/api/admin/webauthn/auth-verify', async (req, res) => {
    try {
      const expectedChallenge = req.signedCookies['wilhelm_wa_auth'];
      if (!expectedChallenge) return res.status(400).json({ error: 'sign-in expired — try again' });
      const { rpID, origin } = rpInfo(req);
      const id = req.body?.asr?.id;
      const row = (await q(`SELECT * FROM webauthn_credentials WHERE id=$1`, [id])).rows[0];
      if (!row) { res.clearCookie('wilhelm_wa_auth'); return res.status(400).json({ error: 'this device isn’t registered' }); }
      const verification = await verifyAuthenticationResponse({
        response: req.body.asr, expectedChallenge, expectedOrigin: origin, expectedRPID: rpID,
        credential: {
          id: row.id, publicKey: row.public_key, counter: Number(row.counter),
          transports: row.transports ? JSON.parse(row.transports) : undefined,
        },
        requireUserVerification: false,
      });
      res.clearCookie('wilhelm_wa_auth');
      if (!verification.verified) return res.status(401).json({ error: 'verification failed' });
      await q(`UPDATE webauthn_credentials SET counter=$1, last_used_at=now() WHERE id=$2`,
        [verification.authenticationInfo.newCounter, row.id]);
      setAdminCookie(res);
      res.json({ ok: true });
    } catch (e) { console.error('[webauthn/auth-verify]', e); res.status(500).json({ error: e.message }); }
  });

  app.get('/api/admin/webauthn/credentials', async (req, res) => {
    if (!requireAdmin(req, res)) return;
    try {
      const r = await q(`SELECT id, label, created_at, last_used_at FROM webauthn_credentials ORDER BY created_at`);
      res.json({ credentials: r.rows });
    } catch (e) { console.error('[webauthn/credentials]', e); res.status(500).json({ error: e.message }); }
  });

  app.post('/api/admin/webauthn/delete', async (req, res) => {
    if (!requireAdmin(req, res)) return;
    try { await q(`DELETE FROM webauthn_credentials WHERE id=$1`, [String(req.body?.id || '')]); res.json({ ok: true }); }
    catch (e) { console.error('[webauthn/delete]', e); res.status(500).json({ error: e.message }); }
  });

  // Since-launch day-by-day rollup cache (see the overview route). `byDay` holds
  // every day's aggregates strictly BEFORE `boundary` (a Central-midnight
  // instant); today's row is always recomputed live, so the history is frozen and
  // cacheable. When the Central day rolls over, `boundary` moves and this goes
  // stale — but rather than block the first load of the new day on a full
  // since-launch rescan (the midnight stall), we serve the stale history and
  // rebuild it in the background. `refreshing` guards against a stampede of
  // midnight requests all kicking off the rebuild at once.
  let overviewDailyCache = { key: '', hourFrag: null, boundary: null, byDay: null };
  let overviewDailyRefreshing = false;
  let overviewDailyBuilding = null;   // { key, build } while the cold history build is running
  // The frozen history is also kept in the settings table, so a restart (every
  // deploy) picks it up instead of rescanning every event since launch — that
  // rescan on the first admin load after a deploy is what stalled the database.
  // Only the plain view is kept (no hour-of-day slice).
  const OVERVIEW_HISTORY_KEY = 'overview_daily_history';
  let overviewHistoryLoad = null;
  const loadOverviewHistory = () => (overviewHistoryLoad = overviewHistoryLoad || (async () => {
    try {
      const v = (await q(`SELECT value FROM settings WHERE key = $1`, [OVERVIEW_HISTORY_KEY])).rows[0]?.value;
      const boundary = v && v.boundary ? new Date(v.boundary) : null;
      if (v && v.byDay && boundary && !isNaN(boundary) && !overviewDailyCache.byDay) {
        overviewDailyCache = { key: '|' + boundary.toISOString(), hourFrag: '', boundary, byDay: v.byDay };
      }
    } catch (e) { console.warn('[overview] could not load the saved daily history:', e?.message || e); }
  })());
  const saveOverviewHistory = (c) => {
    if (!c || c.hourFrag !== '' || !c.byDay || !c.boundary) return;
    q(`INSERT INTO settings (key, value, updated_at) VALUES ($1, $2, now())
       ON CONFLICT (key) DO UPDATE SET value = $2, updated_at = now()`,
      [OVERVIEW_HISTORY_KEY, JSON.stringify({ boundary: new Date(c.boundary).toISOString(), byDay: c.byDay })])
      .catch((e) => console.warn('[overview] could not save the daily history:', e?.message || e));
  };
  // Traffic tab's fixed-window view/visitor cards (24h/7d/30d/all-time) scan the
  // whole page_views table; they move slowly, so a short cache keeps the tab
  // snappy without noticeably stale numbers.
  let trafficCountsCache = { at: 0, data: null };

  // Today's signup count (Central day) — feeds the always-visible header badge.
  app.get('/api/admin/signups-today', async (req, res) => {
    if (!requireAdmin(req, res)) return;
    try {
      // The corner badge is clickable: it cycles signups → SMS → drink conversion →
      // replies, all scoped to today (Central). Compute every metric here so a click
      // just re-renders from the same payload (no per-metric round-trip). Unique
      // signups today = one row per subscriber; SMS opt-in is a checkbox on that same
      // row (sms_consent), so signups is already the email+SMS union counted once.
      // One SQL round-trip (scalar subqueries) — this polls every 60s on every open
      // admin, so keep it to a single pooled connection rather than fanning out.
      const dayC  = `(created_at AT TIME ZONE '${REPORT_TZ}')::date = (now() AT TIME ZONE '${REPORT_TZ}')::date`;
      const sentC = `(sent_at    AT TIME ZONE '${REPORT_TZ}')::date = (now() AT TIME ZONE '${REPORT_TZ}')::date`;
      const row = (await q(`SELECT
          (SELECT COUNT(*)::int FROM subscribers WHERE ${dayC} ${EXCL_PV}) AS signups,
          ((SELECT COUNT(*)::int FROM subscribers WHERE ${dayC} AND sms_consent = TRUE ${EXCL_PV})
           + (SELECT COUNT(*)::int FROM sms_leads WHERE ${dayC} AND unsubscribed_at IS NULL)) AS sms,
          (SELECT COUNT(DISTINCT session_id)::int FROM journey_events WHERE page = ANY($1) AND ${dayC} ${EXCL_JE}) AS drink_sessions,
          -- Welcome-email replies ("one last step") that ARRIVED today, keyed off the
          -- reply's own timestamp — matches the Overview "Replied to welcome" card.
          (SELECT COUNT(*)::int FROM subscribers
             WHERE unsubscribed_at IS NULL AND archived_at IS NULL ${EXCL_PV}
               AND norm_email(email) IN (
                 SELECT norm_email(customer_email) FROM email_messages
                  WHERE direction = 'in' AND subject ILIKE '%one last step%' AND ${sentC})) AS replies,
          -- Bot Catcher unseen count, piggybacked on this minute-poll so the red tab
          -- badge stays live without a second timer. Includes hard-rejected bots.
          ((SELECT COUNT(*) FROM subscribers WHERE bot_flag IS NOT NULL AND bot_flag <> 'cleared' AND bot_seen_at IS NULL)
           + (SELECT COUNT(*) FROM bot_rejects WHERE seen_at IS NULL)) AS bot_unseen`,
        [DRINK_PAGES])).rows[0];
      const ds = row.drink_sessions;
      res.json({
        signups: row.signups,
        sms: row.sms,
        conversionPct: ds ? +((row.signups / ds) * 100).toFixed(1) : 0,
        replies: row.replies,
        botUnseen: Number(row.bot_unseen),
      });
    } catch (e) { console.error('[signups-today]', e); res.status(500).json({ error: e.message }); }
  });

  // ───────── Bot Catcher: flagged signups for review ─────────
  // Listing marks everything as seen (clears the red badge); rows keep a
  // was_new marker so just-arrived ones still stand out in the table.
  app.get('/api/admin/botcatcher', async (req, res) => {
    if (!requireAdmin(req, res)) return;
    try {
      // Window for the highlight cards + list (?win=today|d7|d30|all|custom via
      // ?from&to). Defaults to 30 days. Same windows() helper as the other tabs.
      const winKey = req.query?.win || 'd30';
      const wins = windows(req);
      const w = wins.find((x) => x.key === winKey) || wins.find((x) => x.key === 'd30');
      const p = [w.from, w.to];
      const isBot = `bot_flag IS NOT NULL AND bot_flag <> 'cleared'`;
      // Real vs bot for the window (internal/test excluded). "real" = never
      // flagged OR marked real; each reason counted independently (a row can trip
      // more than one, so the reasons don't sum to the bot total).
      // A flagged address that actually REPLIED to one of our emails is proof of
      // a human — subscription-bomb bots never write back. Match through
      // norm_email so alias forms (dots/+tags) still line up with the inbox.
      const repliedExpr = `EXISTS (SELECT 1 FROM email_messages m
                                    WHERE m.direction = 'in'
                                      AND norm_email(m.customer_email) = norm_email(s.email))`;
      const agg = (await q(
        `SELECT COUNT(*) FILTER (WHERE ${isBot})::int bots,
                COUNT(*) FILTER (WHERE bot_flag IS NULL OR bot_flag = 'cleared')::int real,
                COUNT(*) FILTER (WHERE ${isBot} AND bot_flag LIKE '%honeypot%')::int honeypot,
                COUNT(*) FILTER (WHERE ${isBot} AND bot_flag LIKE '%instant%')::int instant,
                COUNT(*) FILTER (WHERE ${isBot} AND bot_flag LIKE '%dotted%')::int dotted,
                COUNT(*) FILTER (WHERE ${isBot} AND bot_flag LIKE '%disposable%')::int disposable,
                COUNT(*) FILTER (WHERE ${isBot} AND bot_flag LIKE '%ip-burst%')::int ipburst,
                COUNT(*) FILTER (WHERE ${isBot} AND bot_flag LIKE '%retry%')::int retry,
                COUNT(*) FILTER (WHERE ${isBot} AND ${repliedExpr})::int replied,
                COUNT(*) FILTER (WHERE ${isBot} AND EXISTS (
                  SELECT 1 FROM orders o WHERE o.status = 'paid'
                    AND norm_email(o.email) = norm_email(s.email)))::int purchased
           FROM subscribers s WHERE created_at >= $1 AND created_at < $2 ${EXCL_PV}`, p)).rows[0];
      // Definitive bots auto-rejected in this window (never entered subscribers) —
      // so "bots caught" and the bot rate can include them, not just the flagged.
      const rejected = (await q(
        `SELECT COUNT(*)::int n FROM bot_rejects WHERE created_at >= $1 AND created_at < $2`, p)).rows[0].n;
      const window = {
        key: w.key, bots: agg.bots, rejected, real: agg.real, total: agg.bots + agg.real + rejected,
        replied: agg.replied, purchased: agg.purchased,
        byReason: { honeypot: agg.honeypot, instant: agg.instant, dotted: agg.dotted, disposable: agg.disposable, ipburst: agg.ipburst, retry: agg.retry },
      };
      // How long REAL humans actually take to sign up (elapsed_ms now logged on
      // every signup). Proves the sub-2s challenge sits well below the human
      // floor — the median real signup runs many seconds, the fastest rarely
      // near 2s. Only real (unflagged/cleared) rows with a recorded time.
      const timing = (await q(
        `SELECT COUNT(*)::int n,
                percentile_cont(0.5) WITHIN GROUP (ORDER BY elapsed_ms)::int median,
                MIN(elapsed_ms)::int fastest
           FROM subscribers s
          WHERE (bot_flag IS NULL OR bot_flag = 'cleared')
            AND elapsed_ms IS NOT NULL
            AND created_at >= $1 AND created_at < $2 ${EXCL_PV}`, p)).rows[0];
      // Challenge outcomes: who saw the "one more tap" modal and BAILED (never
      // confirmed) vs tapped through. Bailed rows are the deterred bots.
      const abandonedCount = (await q(
        `SELECT COUNT(*)::int n FROM challenge_attempts
          WHERE confirmed = FALSE AND created_at >= $1 AND created_at < $2`, p)).rows[0].n;
      const confirmedCount = (await q(
        `SELECT COUNT(*)::int n FROM challenge_attempts
          WHERE confirmed = TRUE AND created_at >= $1 AND created_at < $2`, p)).rows[0].n;
      const abandoned = (await q(
        `SELECT id, email, elapsed_ms, country, variant, created_at, session_id
           FROM challenge_attempts
          WHERE confirmed = FALSE AND created_at >= $1 AND created_at < $2
          ORDER BY created_at DESC LIMIT 200`, p)).rows;
      const rows = (await q(
        `SELECT s.id, s.email, s.created_at, s.bot_flag, s.variant, s.utm_source, s.utm_campaign, s.utm_content, s.country, s.elapsed_ms, s.session_id,
                (s.bot_seen_at IS NULL) AS was_new,
                ${repliedExpr} AS replied
           FROM subscribers s
          WHERE s.bot_flag IS NOT NULL AND s.bot_flag <> 'cleared'
            AND s.created_at >= $1 AND s.created_at < $2
          ORDER BY s.created_at DESC LIMIT 200`, p)).rows;
      // Opening the tab clears the red badge for ALL unseen (not just this window),
      // so a narrow window doesn't leave the badge stuck on out-of-window catches.
      await q(`UPDATE subscribers SET bot_seen_at = now()
                WHERE bot_flag IS NOT NULL AND bot_flag <> 'cleared' AND bot_seen_at IS NULL`);
      const cleared = (await q(
        `SELECT COUNT(*)::int n FROM subscribers WHERE bot_flag = 'cleared'`)).rows[0].n;
      const challenge = { abandoned: abandonedCount, confirmed: confirmedCount, rows: abandoned };
      // Hard-rejected bots (honeypot + under 7s) for this window — never on the
      // list, shown here only. was_new marks the just-arrived ones like the flagged
      // table; opening the tab clears their unseen state (all windows) too.
      const rejects = (await q(
        `SELECT id, email, bot_flag, elapsed_ms, country, variant, utm_source, utm_content, created_at, session_id,
                (seen_at IS NULL) AS was_new
           FROM bot_rejects
          WHERE created_at >= $1 AND created_at < $2
          ORDER BY created_at DESC LIMIT 200`, p)).rows;
      const rejectsTotal = (await q(`SELECT COUNT(*)::int n FROM bot_rejects`)).rows[0].n;
      await q(`UPDATE bot_rejects SET seen_at = now() WHERE seen_at IS NULL`);
      // The certainty check: did ANY caught bot in this window place a paid order?
      // Cross-checks every caught-bot email — flagged subscribers, auto-rejected,
      // and bailed-the-challenge — against paid orders (matched via norm_email). If
      // this is 0, no bot bought; if not, `emails` names them so a false positive
      // can be spotted (a real buyer wrongly flagged).
      const botsPurchased = (await q(
        `WITH caught AS (
             SELECT norm_email(email) e FROM subscribers
              WHERE bot_flag IS NOT NULL AND bot_flag <> 'cleared'
                AND created_at >= $1 AND created_at < $2 ${EXCL_PV}
             UNION SELECT norm_email(email) FROM bot_rejects
              WHERE created_at >= $1 AND created_at < $2
             UNION SELECT norm_email(email) FROM challenge_attempts
              WHERE confirmed = FALSE AND created_at >= $1 AND created_at < $2)
         SELECT COUNT(DISTINCT o.email)::int n,
                COALESCE(json_agg(DISTINCT o.email) FILTER (WHERE o.email IS NOT NULL), '[]') emails
           FROM caught c JOIN orders o ON o.status = 'paid' AND norm_email(o.email) = c.e`, p)).rows[0];
      res.json({ window, rows, cleared, timing, challenge, rejects, rejectsTotal, botsPurchased });
    } catch (e) { console.error('[botcatcher]', e); res.status(500).json({ error: e.message }); }
  });

  // "Looks real" — keep the subscriber, stop flagging them (survives reboots).
  app.post('/api/admin/botcatcher/:id/keep', async (req, res) => {
    if (!requireAdmin(req, res)) return;
    try {
      const r = await q(`UPDATE subscribers SET bot_flag = 'cleared' WHERE id = $1 AND bot_flag IS NOT NULL RETURNING id`,
        [parseInt(req.params.id, 10) || 0]);
      if (!r.rows.length) return res.status(404).json({ error: 'not found' });
      res.json({ ok: true });
    } catch (e) { console.error('[botcatcher]', e); res.status(500).json({ error: e.message }); }
  });

  // Confirmed bot — off the list entirely. Only deletable while flagged.
  app.post('/api/admin/botcatcher/:id/remove', async (req, res) => {
    if (!requireAdmin(req, res)) return;
    try {
      const r = await q(`DELETE FROM subscribers WHERE id = $1 AND bot_flag IS NOT NULL AND bot_flag <> 'cleared' RETURNING email`,
        [parseInt(req.params.id, 10) || 0]);
      if (!r.rows.length) return res.status(404).json({ error: 'not found' });
      res.json({ ok: true, removed: r.rows[0].email });
    } catch (e) { console.error('[botcatcher]', e); res.status(500).json({ error: e.message }); }
  });

  // Escape hatch: a hard-rejected bot was actually a real person. Promote it onto
  // the list (flagged 'cleared' so it never re-flags), send the welcome it never
  // got, and drop the reject record.
  app.post('/api/admin/botcatcher/reject/:id/restore', async (req, res) => {
    if (!requireAdmin(req, res)) return;
    try {
      const rej = (await q(`SELECT * FROM bot_rejects WHERE id = $1`, [parseInt(req.params.id, 10) || 0])).rows[0];
      if (!rej) return res.status(404).json({ error: 'not found' });
      await q(
        `INSERT INTO subscribers (email, variant, source, ip_hash, country, utm_source, utm_campaign, utm_content, bot_flag, elapsed_ms)
         VALUES ($1,$2,'friday_drop',$3,$4,$5,$6,$7,'cleared',$8)
         ON CONFLICT (email) DO UPDATE SET bot_flag = 'cleared'`,
        [rej.email, rej.variant, rej.ip_hash, rej.country, rej.utm_source, rej.utm_campaign, rej.utm_content, rej.elapsed_ms]);
      await q(`DELETE FROM bot_rejects WHERE id = $1`, [rej.id]);
      if (rej.email) {
        sendWelcome(rej.email).catch((e) => console.warn('[botcatcher/restore] welcome failed:', e?.message || e));
        mcPushSignup(rej.email);
      }
      res.json({ ok: true, restored: rej.email });
    } catch (e) { console.error('[botcatcher/restore]', e); res.status(500).json({ error: e.message }); }
  });

  // ───────── overview ─────────
  app.get('/api/admin/overview', async (req, res) => {
    if (!requireAdmin(req, res)) return;
    try {
      // Optional hour-of-day slice, e.g. ?hours=16-24 → only 4pm–midnight (Central).
      // Applies WITHIN whichever day/range window is selected. REPORT_TZ is a fixed
      // constant and the hours are validated ints, so this is not injectable.
      const hourFrag = hourOfDayFrag(req.query?.hours);
      const out = {};
      // Compute ONLY the requested window (?win=…) — the tab shows one at a
      // time and the all-time window is the expensive one. No ?win → every
      // window (back-compat). All counts for a window run concurrently.
      const allWins = windows(req);
      const requested = req.query?.win;
      const winList = requested ? allWins.filter((w) => w.key === requested) : allWins;
      const winJobs = (winList.length ? winList : allWins).map(async (w) => {
        const p = [w.from, w.to];
        const [sessions, drinkSessions, signups, welcomeReplies, joinPaths, pageTiming] = await Promise.all([
          q(`SELECT COUNT(DISTINCT session_id)::int n FROM journey_events WHERE created_at >= $1 AND created_at < $2 ${EXCL_JE}${hourFrag}`, p),
          q(`SELECT COUNT(DISTINCT session_id)::int n FROM journey_events WHERE page = ANY($3) AND created_at >= $1 AND created_at < $2 ${EXCL_JE}${hourFrag}`,
            [w.from, w.to, DRINK_PAGES]),
          // Email signups in-window, the SMS opt-ins among them (FILTER on the same
          // scan), and phone-only SMS leads in-window (scalar subquery) — one query,
          // no extra pooled connection. smsSignups = both kinds of SMS opt-in.
          q(`SELECT COUNT(*)::int n, COUNT(*) FILTER (WHERE sms_consent = TRUE)::int sms,
                    (SELECT COUNT(*)::int FROM sms_leads WHERE created_at >= $1 AND created_at < $2 AND unsubscribed_at IS NULL) AS sms_leads
               FROM subscribers WHERE created_at >= $1 AND created_at < $2 ${EXCL_PV}${hourFrag}`, p),
          // Subscribers whose welcome-email reply ("one last step") ARRIVED in this
          // window — counted by the reply's timestamp, so "today" means replies
          // received today (not people who signed up today). Follows the
          // today/7d/30d/all-time selector. The reply set is a NON-correlated
          // subquery, so the email table is scanned once (it's tiny — inbound
          // customer mail only) and hashed; subscribers just probe that set — no
          // per-subscriber rescan. 0 until the inbox sync has pulled the replies in.
          q(`SELECT COUNT(*)::int n FROM subscribers
               WHERE unsubscribed_at IS NULL AND archived_at IS NULL ${EXCL_PV}
                 AND norm_email(email) IN (
                   SELECT norm_email(customer_email) FROM email_messages
                    WHERE direction = 'in' AND subject ILIKE '%one last step%'
                      AND sent_at >= $1 AND sent_at < $2)`, p),
          // How each signup arrived. Tagged links classify by the UTM captured at
          // signup (drinkup = X profile bio link, join = the /join reply link,
          // referral = member link, anything else tagged = a paid ad link —
          // broken {{macro}} tags included). Untagged
          // signups fall back to the visitor's first-ever entry referrer (same
          // ip_hash), so organic search still gets credited even though the signup
          // itself carries no UTM. Untagged X clicks (t.co etc.) count as direct.
          q(`SELECT
               COUNT(*) FILTER (WHERE b = 'ad')::int       ad,
               COUNT(*) FILTER (WHERE b = 'profile')::int  profile,
               COUNT(*) FILTER (WHERE b = 'reply')::int    reply,
               COUNT(*) FILTER (WHERE b = 'referral')::int referral,
               COUNT(*) FILTER (WHERE b = 'search')::int   search,
               COUNT(*) FILTER (WHERE b = 'direct')::int   direct
             FROM (
               SELECT CASE
                 WHEN s.utm_source IN ('drinkup','fb_bio','ig_bio','drinkup_direct') THEN 'profile'
                 WHEN s.utm_source = 'join'     THEN 'reply'
                 WHEN s.utm_source = 'referral' THEN 'referral'
                 WHEN s.utm_source IS NOT NULL  THEN 'ad'
                 WHEN e.referrer_host IN ('google.com','www.google.com','bing.com','duckduckgo.com','search.brave.com','search.yahoo.com') THEN 'search'
                 ELSE 'direct' END b
               FROM subscribers s
               LEFT JOIN LATERAL (
                 SELECT pv.referrer_host FROM page_views pv
                  WHERE pv.ip_hash = s.ip_hash
                    AND pv.referrer_host IS DISTINCT FROM 'wilhelmcoldbrew.com'
                  ORDER BY pv.created_at ASC LIMIT 1
               ) e ON TRUE
               WHERE s.created_at >= $1 AND s.created_at < $2 ${EXCL_PV}${hourFrag}
             ) t`, p),
          // Real-user page timing (journey.js attaches data.perf to page_load,
          // ms). ttfb = how long the server took to serve the HTML — the number
          // that quietly climbed before the July flatline; p95 is the canary.
          q(`SELECT COUNT(*)::int n,
                    percentile_cont(0.5)  WITHIN GROUP (ORDER BY (data->'perf'->>'ttfb')::numeric)::int ttfb50,
                    percentile_cont(0.95) WITHIN GROUP (ORDER BY (data->'perf'->>'ttfb')::numeric)::int ttfb95,
                    percentile_cont(0.5)  WITHIN GROUP (ORDER BY (data->'perf'->>'fcp')::numeric)::int  fcp50
               FROM journey_events
              WHERE event = 'page_load' AND data->'perf'->>'ttfb' IS NOT NULL
                AND created_at >= $1 AND created_at < $2 ${EXCL_JE}${hourFrag}`, p),
        ]);
        const ds = drinkSessions.rows[0].n, su = signups.rows[0].n;
        out[w.key] = {
          sessions: sessions.rows[0].n,
          drinkSessions: ds,
          signups: su,
          smsSignups: signups.rows[0].sms + signups.rows[0].sms_leads,
          welcomeReplies: welcomeReplies.rows[0].n,
          conversionPct: ds ? +((su / ds) * 100).toFixed(1) : 0,
          joinPaths: joinPaths.rows[0],
          pageTiming: pageTiming.rows[0],
        };
      });

      // Per-Central-day snapshot since launch — the overview stats as one row per
      // day. Honors the same internal-traffic exclusions and hour slice as the
      // cards. History (days before today) can't change, so it's computed once
      // per Central day and held until midnight rolls it over; only today's row
      // — a cheap single-day index scan — is recomputed on each load. This keeps
      // the Overview from re-scanning every event since launch on every visit.
      const dailyJob = (async () => {
        const todayFrom = allWins.find((x) => x.key === 'today').from;
        const histKey = hourFrag + '|' + todayFrom.toISOString();
        const dayExpr = `TO_CHAR(created_at AT TIME ZONE '${REPORT_TZ}', 'YYYY-MM-DD')`;
        const fold = (byDay, rows, field) => rows.forEach((r) => { (byDay[r.day] = byDay[r.day] || {})[field] = r.n; });
        const slice = async (frag, params) => {
          const byDay = {};
          // Welcome replies per day are keyed off the REPLY's arrival (sent_at),
          // not signup date or the page-view hour slice — so reuse the same date
          // boundary on sent_at and skip hourFrag. Distinct sender per day.
          const sentFrag = frag.replaceAll('created_at', 'sent_at');
          const sentDayExpr = `TO_CHAR(sent_at AT TIME ZONE '${REPORT_TZ}', 'YYYY-MM-DD')`;
          const [s, d, j, org, rep, real] = await Promise.all([
            q(`SELECT ${dayExpr} AS day, COUNT(DISTINCT session_id)::int n FROM journey_events WHERE ${frag} ${EXCL_JE}${hourFrag} GROUP BY 1`, params),
            q(`SELECT ${dayExpr} AS day, COUNT(DISTINCT session_id)::int n FROM journey_events WHERE ${frag} AND page = ANY($${params.length + 1}) ${EXCL_JE}${hourFrag} GROUP BY 1`, [...params, DRINK_PAGES]),
            q(`SELECT ${dayExpr} AS day, COUNT(*)::int n FROM subscribers WHERE ${frag} ${EXCL_PV}${hourFrag} GROUP BY 1`, params),
            // Organic signups per day — same classification as the overview card:
            // tagged UTMs split ads out; untagged joins credit the visitor's first
            // entry referrer (search) or count as direct (incl. untagged X). The
            // 'join' tag is the /join vanity link dropped in X replies/posts — own
            // audience, so it counts organic, not ad.
            q(`SELECT day, COUNT(*) FILTER (WHERE b <> 'ad')::int n FROM (
                 SELECT TO_CHAR(s.created_at AT TIME ZONE '${REPORT_TZ}', 'YYYY-MM-DD') AS day,
                        CASE WHEN s.utm_source IN ('drinkup','fb_bio','ig_bio','drinkup_direct','referral','join') OR s.utm_source IS NULL THEN 'organic'
                             ELSE 'ad' END b
                   FROM subscribers s
                  WHERE ${frag.replaceAll('created_at', 's.created_at')} ${EXCL_PV}${hourFrag}
               ) t GROUP BY day`, params),
            q(`SELECT ${sentDayExpr} AS day, COUNT(DISTINCT norm_email(customer_email))::int n
                 FROM email_messages
                WHERE direction = 'in' AND subject ILIKE '%one last step%' AND ${sentFrag}
                GROUP BY 1`, params),
            // "Actual" real signups per day: those NOT flagged as a bot (never
            // flagged, or cleared as real). Hard-rejected bots aren't in
            // subscribers at all, so this drops the remaining soft-flagged ones.
            q(`SELECT ${dayExpr} AS day, COUNT(*)::int n FROM subscribers
                WHERE ${frag} AND (bot_flag IS NULL OR bot_flag = 'cleared') ${EXCL_PV}${hourFrag}
                GROUP BY 1`, params),
          ]);
          fold(byDay, s.rows, 'sessions'); fold(byDay, d.rows, 'drinkSessions');
          fold(byDay, j.rows, 'signups'); fold(byDay, org.rows, 'organic');
          fold(byDay, rep.rows, 'replies'); fold(byDay, real.rows, 'real');
          return byDay;
        };
        // Keep the expensive full-history rescan off the request path when all
        // that changed is the day boundary. `histByDay` is the frozen history we
        // merge today's live slice onto; `liveFrom` is where that live slice
        // starts (normally today's midnight).
        let liveFrom = todayFrom;
        let histByDay;
        // After a restart, pick up the history saved before it (plain view only).
        if (!overviewDailyCache.byDay && hourFrag === '') await loadOverviewHistory();
        if (overviewDailyCache.key === histKey) {
          histByDay = overviewDailyCache.byDay;                 // fresh cache hit
        } else {
          const stale = overviewDailyCache;
          if (stale.byDay && stale.hourFrag === hourFrag) {
            // Same hour slice, only the Central day rolled over: serve yesterday's
            // frozen history now and widen the live slice back to the stale
            // boundary so the just-rolled-over day(s) are still counted, then
            // rebuild the frozen history in the background and swap it in.
            histByDay = stale.byDay;
            liveFrom = stale.boundary || todayFrom;
            if (!overviewDailyRefreshing) {
              overviewDailyRefreshing = true;
              (async () => {
                try {
                  const fresh = await slice('created_at < $1', [todayFrom]);
                  overviewDailyCache = { key: histKey, hourFrag, boundary: todayFrom, byDay: fresh };
                  saveOverviewHistory(overviewDailyCache);
                } catch (e) { console.error('[overview] daily history refresh failed', e); }
                finally { overviewDailyRefreshing = false; }
              })();
            }
          } else {
            // Cold cache (process start) or an hour slice we've never computed —
            // nothing usable to serve, so build the history now. This is the
            // heaviest thing the admin does (every event since launch), so it is
            // built ONCE: requests that arrive while it is running wait for the
            // same build instead of each starting their own. Without this, every
            // reload or second device after a deploy started another full scan,
            // and a handful of them could stall the database for minutes.
            if (!overviewDailyBuilding || overviewDailyBuilding.key !== histKey) {
              const build = slice('created_at < $1', [todayFrom]).then((byDay) => {
                overviewDailyCache = { key: histKey, hourFrag, boundary: todayFrom, byDay };
                saveOverviewHistory(overviewDailyCache);
                return byDay;
              });
              const entry = { key: histKey, build };
              overviewDailyBuilding = entry;
              build.catch(() => {}).finally(() => { if (overviewDailyBuilding === entry) overviewDailyBuilding = null; });
            }
            histByDay = await overviewDailyBuilding.build;
          }
        }
        const byDay = { ...histByDay, ...(await slice('created_at >= $1', [liveFrom])) };
        return Object.entries(byDay)
          .map(([day, v]) => {
            const ds = v.drinkSessions || 0, su = v.signups || 0, og = v.organic || 0;
            return { day, sessions: v.sessions || 0, drinkSessions: ds, signups: su,
                     conversionPct: ds ? +((su / ds) * 100).toFixed(1) : 0,
                     organic: og, organicPct: su ? Math.round((100 * og) / su) : null,
                     replies: v.replies || 0, actual: v.real || 0 };
          })
          .sort((a, b) => (a.day < b.day ? 1 : -1));   // newest first
      })();

      const [totalSubs, welcomeRepliesTotal, daily] = await Promise.all([
        // Total list size + all-time SMS reachable (email subscribers who consented
        // PLUS phone-only leads) as one scan with a scalar subquery.
        q(`SELECT COUNT(*)::int n, COUNT(*) FILTER (WHERE sms_consent = TRUE)::int sms,
                  (SELECT COUNT(*)::int FROM sms_leads WHERE unsubscribed_at IS NULL) AS sms_leads
             FROM subscribers WHERE unsubscribed_at IS NULL AND archived_at IS NULL ${EXCL_PV}`),
        // All-time welcome-reply total (window-independent), for the card's subline.
        q(`SELECT COUNT(*)::int n FROM subscribers
             WHERE unsubscribed_at IS NULL AND archived_at IS NULL ${EXCL_PV}
               AND norm_email(email) IN (
                 SELECT norm_email(customer_email) FROM email_messages
                  WHERE direction = 'in' AND subject ILIKE '%one last step%')`),
        dailyJob,
        ...winJobs,
      ]);
      res.json({ windows: out, totalSubscribers: totalSubs.rows[0].n, smsSubscribers: totalSubs.rows[0].sms + totalSubs.rows[0].sms_leads, welcomeRepliesTotal: welcomeRepliesTotal.rows[0].n, daily });
    } catch (e) { console.error('[overview]', e); res.status(500).json({ error: e.message }); }
  });

  // ───────── /drink funnel (per-step distinct sessions + per-variant) ─────────
  app.get('/api/admin/funnel', async (req, res) => {
    if (!requireAdmin(req, res)) return;
    try {
      const out = {};
      // Compute ONLY the requested window (?win=h1|today|d7|d30|all|custom) — the
      // tabs show one at a time, and the all-time window is expensive. Falls back
      // to every window if no ?win is given (back-compat).
      const allWins = windows(req);
      const requested = req.query?.win;
      const wins = requested ? allWins.filter((w) => w.key === requested) : allWins;
      for (const w of (wins.length ? wins : allWins)) {
        const args = [w.from, w.to, DRINK_PAGES];
        const ev = await q(
          `SELECT event, COUNT(DISTINCT session_id)::int sessions
             FROM journey_events
            WHERE page = ANY($3) AND created_at >= $1 AND created_at < $2 ${EXCL_JE}
            GROUP BY event`, args);
        const events = {};
        for (const r of ev.rows) events[r.event] = r.sessions;

        const vr = await q(
          `SELECT variant, event, COUNT(DISTINCT session_id)::int sessions
             FROM journey_events
            WHERE page = ANY($3) AND created_at >= $1 AND created_at < $2 AND variant IS NOT NULL ${EXCL_JE}
            GROUP BY variant, event`, args);
        const byVariant = {};
        for (const r of vr.rows) {
          (byVariant[r.variant] = byVariant[r.variant] || {})[r.event] = r.sessions;
        }

        // distinct sessions that scrolled to each section
        const secRows = await q(
          `SELECT data->>'section' section, COUNT(DISTINCT session_id)::int sessions
             FROM journey_events
            WHERE page = ANY($3) AND event = 'section_reached'
              AND created_at >= $1 AND created_at < $2 ${EXCL_JE}
            GROUP BY data->>'section'`, args);
        const sections = {};
        for (const r of secRows.rows) if (r.section) sections[r.section] = r.sessions;

        // ONE session-level pass per window (base materialized + scanned once) powers
        // median time, the background test, and the reviews-conversion comparison.
        const agg = (await q(
          `WITH base AS (
             SELECT session_id,
                    EXTRACT(EPOCH FROM (MAX(created_at)-MIN(created_at)))::int dur,
                    MAX(variant) AS variant,
                    MAX(data->>'bg') AS bg,
                    MAX(data->>'hl') AS hl,
                    BOOL_OR(event='focus_email') AS focused,
                    BOOL_OR(event='submit_attempt') AS clicked,
                    BOOL_OR(event='subscribed') AS joined,
                    BOOL_OR(event='section_reached' AND data->>'section'='reviews') AS reached
               FROM journey_events
              WHERE page = ANY($3) AND created_at >= $1 AND created_at < $2 ${EXCL_JE}
              GROUP BY session_id)
           SELECT
             (SELECT COUNT(*)::int FROM base) AS total,
             (SELECT COALESCE(PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY dur),0)::int FROM base) AS median_s,
             (SELECT COUNT(*) FILTER (WHERE reached)::int FROM base) AS rev_reached,
             (SELECT COUNT(*) FILTER (WHERE reached AND joined)::int FROM base) AS rev_reached_sub,
             (SELECT COUNT(*) FILTER (WHERE NOT reached)::int FROM base) AS rev_notreached,
             (SELECT COUNT(*) FILTER (WHERE NOT reached AND joined)::int FROM base) AS rev_notreached_sub,
             (SELECT COALESCE(json_object_agg(bg, json_build_object(
                       'page_load', landed, 'focus_email', focused, 'submit_attempt', clicked, 'subscribed', joined)), '{}'::json)
                FROM (SELECT bg, COUNT(*)::int landed,
                             COUNT(*) FILTER (WHERE focused)::int focused,
                             COUNT(*) FILTER (WHERE clicked)::int clicked,
                             COUNT(*) FILTER (WHERE joined)::int joined
                        FROM base WHERE bg IS NOT NULL GROUP BY bg) g) AS bybg,
             (SELECT COALESCE(json_object_agg(hl, json_build_object(
                       'page_load', landed, 'focus_email', focused, 'submit_attempt', clicked, 'subscribed', joined)), '{}'::json)
                FROM (SELECT hl, COUNT(*)::int landed,
                             COUNT(*) FILTER (WHERE focused)::int focused,
                             COUNT(*) FILTER (WHERE clicked)::int clicked,
                             COUNT(*) FILTER (WHERE joined)::int joined
                        FROM base WHERE hl IS NOT NULL GROUP BY hl) g) AS byhl,
             (SELECT COALESCE(json_agg(json_build_object(
                       'variant', variant, 'bg', bg, 'hl', hl,
                       'page_load', landed, 'subscribed', joined)
                       ORDER BY joined DESC, landed DESC), '[]'::json)
                FROM (SELECT variant, bg, hl, COUNT(*)::int landed,
                             COUNT(*) FILTER (WHERE joined)::int joined
                        FROM base
                       WHERE variant IS NOT NULL OR bg IS NOT NULL OR hl IS NOT NULL
                       GROUP BY variant, bg, hl) g) AS bycombo`,
          args)).rows[0];
        const reviewsConv = {
          reached: agg.rev_reached, reachedSub: agg.rev_reached_sub,
          reachedPct: agg.rev_reached ? +((agg.rev_reached_sub / agg.rev_reached) * 100).toFixed(1) : 0,
          notReached: agg.rev_notreached, notReachedSub: agg.rev_notreached_sub,
          notReachedPct: agg.rev_notreached ? +((agg.rev_notreached_sub / agg.rev_notreached) * 100).toFixed(1) : 0,
        };
        const byBg = agg.bybg || {};
        const byHl = agg.byhl || {};
        const byCombo = agg.bycombo || [];

        out[w.key] = {
          sessionCount: agg.total,
          medianSeconds: agg.median_s,
          events,
          byVariant,
          byBg,
          byHl,
          byCombo,
          sections,
          reviewsConv,
        };
      }
      res.json({ windows: out });
    } catch (e) { console.error('[funnel]', e); res.status(500).json({ error: e.message }); }
  });

  // ───────── traffic ─────────
  app.get('/api/admin/traffic', async (req, res) => {
    if (!requireAdmin(req, res)) return;
    try {
      const day = new Date(Date.now() - 86400000);
      const week = new Date(Date.now() - 7 * 86400000);
      const month = new Date(Date.now() - 30 * 86400000);
      // Optional day/range picker (?from&to as Central-day bounds, via windows()).
      // When set, every table below covers exactly that span instead of its
      // default window; the summary cards keep their fixed windows regardless.
      const custom = windows(req).find((x) => x.key === 'custom') || null;
      const rF = custom ? custom.from : month;
      const rT = custom ? custom.to : new Date();
      const cnt = async (since) => (await q(
        since ? `SELECT COUNT(*)::int n FROM page_views WHERE created_at > $1 ${EXCL_PV}`
              : `SELECT COUNT(*)::int n FROM page_views WHERE TRUE ${EXCL_PV}`, since ? [since] : [])).rows[0].n;
      const uniq = async (since) => (await q(
        since ? `SELECT COUNT(DISTINCT ip_hash)::int n FROM page_views WHERE created_at > $1 ${EXCL_PV}`
              : `SELECT COUNT(DISTINCT ip_hash)::int n FROM page_views WHERE TRUE ${EXCL_PV}`, since ? [since] : [])).rows[0].n;

      let counts = Date.now() - trafficCountsCache.at < 300000 ? trafficCountsCache.data : null;
      if (!counts) {
        const [total, l24, l7, l30] = [await cnt(), await cnt(day), await cnt(week), await cnt(month)];
        const [ut, u24, u7, u30] = [await uniq(), await uniq(day), await uniq(week), await uniq(month)];
        counts = { total, l24, l7, l30, ut, u24, u7, u30 };
        trafficCountsCache = { at: Date.now(), data: counts };
      }
      const { total, l24, l7, l30, ut, u24, u7, u30 } = counts;
      const range = custom ? (await q(
        `SELECT COUNT(*)::int views, COUNT(DISTINCT ip_hash)::int visitors
           FROM page_views WHERE created_at >= $1 AND created_at <= $2 ${EXCL_PV}`, [rF, rT])).rows[0] : null;

      const top = async (col) => (await q(
        `SELECT ${col} k, COUNT(*)::int n FROM page_views
          WHERE created_at >= $1 AND created_at <= $2 AND ${col} IS NOT NULL ${EXCL_PV}
          GROUP BY ${col} ORDER BY n DESC LIMIT 10`, [rF, rT])).rows;
      const referrers = await top('referrer_host');
      const countries = await top('country');
      const paths = await top('path');
      const campaigns = (await q(
        `SELECT utm_source source, utm_medium medium, utm_campaign campaign, utm_content content, COUNT(*)::int n
           FROM page_views WHERE created_at >= $1 AND created_at <= $2 AND utm_source IS NOT NULL ${EXCL_PV}
          GROUP BY utm_source, utm_medium, utm_campaign, utm_content ORDER BY n DESC LIMIT 15`, [rF, rT])).rows;

      // Conversion by channel: classify each visitor by their ENTRY (first page
      // view) into a tagged ad (source/campaign/ad), or a bucket when there's no
      // UTM — "X (untagged)" for X referrers, "X (broken tags)" for unrendered
      // {{macros}}, "Search", "direct", etc. landed = visitors entering via that
      // channel; joined = those whose ip_hash later subscribed; conv = the rate.
      // Internal nav (self-referrals) is skipped so it can't masquerade as a
      // source. This is what X's CTR can't tell you: on-page conversion per ad,
      // and it keeps untagged X out of "direct". With a day/range picked,
      // entries are limited to those dates and "joined" only counts people who
      // subscribed ON OR AFTER the range start — an existing subscriber
      // re-clicking a link isn't a conversion for that day.
      const joinersByUtm = (await q(
        `WITH entry AS (
           SELECT DISTINCT ON (ip_hash) ip_hash, utm_source, utm_campaign, utm_content, referrer_host
             FROM page_views
            WHERE ip_hash NOT IN (SELECT ip_hash FROM internal_ips)
              AND referrer_host IS DISTINCT FROM 'wilhelmcoldbrew.com'
              AND created_at >= $1 AND created_at <= $2
            ORDER BY ip_hash, created_at ASC
         ),
         classified AS (
           SELECT ip_hash, CASE
             -- Meta ads: fold the common source spellings (facebook/fb/meta/instagram/ig,
             -- +_ads) into one "Facebook" channel so a FB ad never splits across lines,
             -- while keeping campaign/content detail for per-ad conversion.
             WHEN lower(utm_source) IN ('facebook','fb','meta','facebook_ads','meta_ads','fb_ads','instagram','ig','instagram_ads','ig_ads')
                  AND utm_source NOT LIKE '%{{%' AND COALESCE(utm_campaign,'') NOT LIKE '%{{%' AND COALESCE(utm_content,'') NOT LIKE '%{{%'
               THEN 'Facebook / '||COALESCE(NULLIF(utm_campaign,''),'-')||CASE WHEN COALESCE(utm_content,'')<>'' THEN ' / '||utm_content ELSE '' END
             WHEN utm_source IS NOT NULL AND utm_source NOT LIKE '%{{%' AND COALESCE(utm_campaign,'') NOT LIKE '%{{%' AND COALESCE(utm_content,'') NOT LIKE '%{{%'
               THEN utm_source||' / '||COALESCE(NULLIF(utm_campaign,''),'-')||CASE WHEN COALESCE(utm_content,'')<>'' THEN ' / '||utm_content ELSE '' END
             WHEN utm_source LIKE '%{{%' OR COALESCE(utm_campaign,'') LIKE '%{{%' OR COALESCE(utm_content,'') LIKE '%{{%' THEN 'X (broken tags)'
             WHEN referrer_host IN ('t.co','com.twitter.android','x.com','twitter.com','mobile.twitter.com') THEN 'X (untagged)'
             WHEN referrer_host IN ('google.com','www.google.com','bing.com','duckduckgo.com','search.brave.com','search.yahoo.com') THEN 'Search'
             WHEN referrer_host IN ('facebook.com','www.facebook.com','m.facebook.com','l.facebook.com','lm.facebook.com','web.facebook.com','fb.com') THEN 'Facebook (untagged)'
             WHEN referrer_host = 'instagram.com' THEN 'Instagram (untagged)'
             WHEN referrer_host IS NULL OR referrer_host = '' THEN 'direct'
             ELSE referrer_host END channel
           FROM entry
         ),
         joined_ips AS (SELECT DISTINCT ip_hash FROM subscribers WHERE ip_hash IS NOT NULL AND created_at >= $1)
         SELECT c.channel, COUNT(*)::int landed, COUNT(ji.ip_hash)::int joined,
                ROUND(100.0 * COUNT(ji.ip_hash) / NULLIF(COUNT(*),0), 1)::float conv
           FROM classified c LEFT JOIN joined_ips ji ON ji.ip_hash = c.ip_hash
          GROUP BY c.channel
          ORDER BY joined DESC, landed DESC
          LIMIT 200`, [custom ? rF : new Date(0), rT])).rows;
      const joinersTotalRow = (await q(
        `SELECT COUNT(*)::int n FROM subscribers WHERE TRUE ${EXCL_PV}`)).rows[0];
      const joinersAttributed = joinersByUtm.reduce((sum, r) => sum + r.joined, 0);
      const directJoined = (joinersByUtm.find((r) => r.channel === 'direct') || {}).joined || 0;
      const daily = (await q(
        custom
          ? `SELECT to_char(date_trunc('day', created_at AT TIME ZONE '${REPORT_TZ}'), 'YYYY-MM-DD') AS day,
                    COUNT(*)::int views, COUNT(DISTINCT ip_hash)::int visitors
               FROM page_views WHERE created_at >= $1 AND created_at <= $2 ${EXCL_PV}
              GROUP BY 1 ORDER BY 1 ASC`
          : `SELECT to_char(date_trunc('day', created_at AT TIME ZONE '${REPORT_TZ}'), 'YYYY-MM-DD') AS day,
                    COUNT(*)::int views, COUNT(DISTINCT ip_hash)::int visitors
               FROM page_views WHERE created_at > NOW() - INTERVAL '14 days' ${EXCL_PV}
              GROUP BY 1 ORDER BY 1 ASC`,
        custom ? [rF, rT] : [])).rows;

      // Top cities (from client-side geo on journey_events).
      const cities = (await q(
        `SELECT city, region, country, COUNT(DISTINCT session_id)::int n
           FROM journey_events
          WHERE created_at >= $1 AND created_at <= $2 AND city IS NOT NULL ${EXCL_JE}
          GROUP BY city, region, country ORDER BY n DESC LIMIT 12`, [rF, rT])).rows;

      res.json({
        views: { total, last24h: l24, last7d: l7, last30d: l30 },
        visitors: { total: ut, last24h: u24, last7d: u7, last30d: u30 },
        range: range ? { from: req.query.from, to: req.query.to, views: range.views, visitors: range.visitors } : null,
        topReferrers: referrers.map((r) => ({ host: r.k || 'direct', count: r.n })),
        topCountries: countries.map((r) => ({ country: r.k || '??', count: r.n })),
        topPaths: paths.map((r) => ({ path: r.k, count: r.n })),
        topCampaigns: campaigns.map((r) => ({ source: r.source, medium: r.medium, campaign: r.campaign, content: r.content, count: r.n })),
        joinersByUtm: joinersByUtm.map((r) => ({ channel: r.channel, landed: r.landed, joined: r.joined, conv: r.conv })),
        joiners: { total: joinersTotalRow.n, attributed: joinersAttributed, direct: directJoined },
        topCities: cities.map((r) => ({ city: r.city, region: r.region, country: r.country, count: r.n })),
        daily: daily.map((r) => ({ day: r.bucket, views: r.views, visitors: r.visitors })),
      });
    } catch (e) { console.error('[traffic]', e); res.status(500).json({ error: e.message }); }
  });

  // X (Twitter) Ads spend/performance for the Traffic tab. Pulls from the Ads API
  // (no-op with a clear reason until the X_ADS_* creds are set) and pairs X's own
  // numbers with our first-party twclid signups so cost-per-signup is real. Cached
  // a few minutes so the tab never waits on the Ads API twice in a row.
  let xadsCache = { at: 0, key: '', data: null };
  app.get('/api/admin/xads', async (req, res) => {
    if (!requireAdmin(req, res)) return;
    try {
      if (!xadsEnabled()) {
        return res.json({ enabled: false, reason: 'Add the X_ADS_* credentials in Render to pull X Ads spend and performance here.' });
      }
      const days = Math.min(90, Math.max(1, parseInt(req.query?.days, 10) || 30));
      const key = 'd' + days;
      let summary = (Date.now() - xadsCache.at < 5 * 60 * 1000 && xadsCache.key === key) ? xadsCache.data : null;
      if (!summary) {
        summary = await xadsSummary({ days });
        if (summary.ok) xadsCache = { at: Date.now(), key, data: summary };
      }
      if (!summary.ok) return res.json({ enabled: true, ok: false, error: summary.error || `X Ads API error${summary.status ? ' (HTTP ' + summary.status + ')' : ''}` });
      // First-party signups we can attribute to X in the same window (twclid present,
      // or utm_source flagged as an X source), excluding internal/test traffic.
      const signups = (await q(
        `SELECT COUNT(*)::int n FROM subscribers
          WHERE created_at >= now() - ($1::int || ' days')::interval
            AND (NULLIF(twclid,'') IS NOT NULL OR lower(utm_source) IN ('x','twitter','x_ads','twitter_ads'))
            ${EXCL_EM}`, [days])).rows[0].n;
      res.json({
        enabled: true, ok: true, days, window: summary.window, currency: summary.currency,
        spend: summary.spend, impressions: summary.impressions, clicks: summary.clicks,
        conversions: summary.conversions, ctr: summary.ctr, cpc: summary.cpc,
        signups, costPerSignup: signups ? summary.spend / signups : null,
        campaigns: summary.campaigns,
      });
    } catch (e) { console.error('[xads]', e); res.status(500).json({ error: e.message }); }
  });

  // ───────── subscribers (list / counts / CSV) ─────────
  app.get('/api/admin/subscribers', async (req, res) => {
    if (!requireAdmin(req, res)) return;
    try {
      if (req.query?.format === 'csv') {
        const rows = (await q(
          `SELECT email, variant, source, country, created_at FROM subscribers
            WHERE unsubscribed_at IS NULL AND archived_at IS NULL ${EXCL_PV} ORDER BY created_at DESC`)).rows;
        const esc = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
        const csv = ['email,variant,source,country,created_at']
          .concat(rows.map((r) => [r.email, r.variant, r.source, r.country, r.created_at?.toISOString?.() || r.created_at].map(esc).join(',')))
          .join('\n');
        res.setHeader('Content-Type', 'text/csv');
        res.setHeader('Content-Disposition', 'attachment; filename="wilhelm-friday-drop.csv"');
        return res.send(csv);
      }
      // Emails-only export for ad platforms (X / Meta tailored audiences): a single
      // 'email' column, one address per line, lowercased — the format they expect.
      if (req.query?.format === 'emails') {
        const rows = (await q(
          `SELECT LOWER(email) email FROM subscribers
            WHERE unsubscribed_at IS NULL AND archived_at IS NULL ${EXCL_PV} ORDER BY created_at DESC`)).rows;
        const csv = ['email'].concat(rows.map((r) => r.email)).join('\n');
        res.setHeader('Content-Type', 'text/csv');
        res.setHeader('Content-Disposition', 'attachment; filename="wilhelm-emails-for-ads.csv"');
        return res.send(csv);
      }
      const limit = Math.min(500, Math.max(1, parseInt(req.query?.limit) || 100));
      const rows = (await q(
        `SELECT id, email, variant, source, country, created_at FROM subscribers
          WHERE unsubscribed_at IS NULL AND archived_at IS NULL ${EXCL_PV} ORDER BY created_at DESC LIMIT $1`, [limit])).rows;
      const total = (await q(`SELECT COUNT(*)::int n FROM subscribers WHERE unsubscribed_at IS NULL AND archived_at IS NULL ${EXCL_PV}`)).rows[0].n;
      const last7 = (await q(`SELECT COUNT(*)::int n FROM subscribers WHERE created_at > NOW() - INTERVAL '7 days' ${EXCL_PV}`)).rows[0].n;
      const byVariant = (await q(
        `SELECT COALESCE(variant,'(none)') variant, COUNT(*)::int n FROM subscribers
          WHERE unsubscribed_at IS NULL AND archived_at IS NULL ${EXCL_PV} GROUP BY variant ORDER BY n DESC`)).rows;
      // First-party "signups by ad": which source/campaign/ad drove each subscriber.
      const byAd = (await q(
        `SELECT COALESCE(utm_source,'(direct)')   AS source,
                COALESCE(utm_campaign,'(none)')    AS campaign,
                COALESCE(utm_content,'(none)')     AS content,
                COUNT(*)::int n
           FROM subscribers
          WHERE unsubscribed_at IS NULL AND archived_at IS NULL ${EXCL_PV}
          GROUP BY 1,2,3 ORDER BY n DESC`)).rows;
      // Unsubscribe visibility — counts + who (internal/test addresses excluded).
      const unsubTotal = (await q(
        `SELECT COUNT(*)::int n FROM subscribers WHERE unsubscribed_at IS NOT NULL ${EXCL_PV} ${EXCL_EM}`)).rows[0].n;
      const unsubLast7 = (await q(
        `SELECT COUNT(*)::int n FROM subscribers
          WHERE unsubscribed_at > NOW() - INTERVAL '7 days' ${EXCL_PV} ${EXCL_EM}`)).rows[0].n;
      // Each unsubscriber's purchase history — a churned buyer matters more than
      // a churned browser, so the table shows whether (and when) they bought.
      const unsubRecent = (await q(
        `SELECT s.email, s.unsubscribed_at, o.order_count, o.last_paid_at, o.total_cents
           FROM subscribers s
           LEFT JOIN LATERAL (
             SELECT COUNT(*)::int order_count, MAX(paid_at) last_paid_at,
                    COALESCE(SUM(amount_total_cents), 0)::int total_cents
               FROM orders
              WHERE LOWER(orders.email) = LOWER(s.email) AND status = 'paid'
           ) o ON true
          WHERE s.unsubscribed_at IS NOT NULL ${EXCL_PV.replace('AND ip_hash', 'AND s.ip_hash')} ${EXCL_EM.replace(/LOWER\(email\)/g, 'LOWER(s.email)')}
          ORDER BY s.unsubscribed_at DESC LIMIT 30`)).rows;
      // Archived subscribers — manually removed from the list (not the same as an
      // opt-out). Kept for restore/audit, excluded from every active query above.
      const archived = (await q(
        `SELECT id, email, variant, country, created_at, archived_at FROM subscribers
          WHERE archived_at IS NOT NULL ${EXCL_PV} ORDER BY archived_at DESC LIMIT 200`)).rows;
      const archivedTotal = (await q(
        `SELECT COUNT(*)::int n FROM subscribers WHERE archived_at IS NOT NULL ${EXCL_PV}`)).rows[0].n;
      res.json({ total, last7, byVariant, byAd, recent: rows, unsubTotal, unsubLast7, unsubRecent, archived, archivedTotal });
    } catch (e) { console.error('[subscribers]', e); res.status(500).json({ error: e.message }); }
  });

  // Archive a subscriber — a soft delete. They move to the archive list, stop
  // counting, and never receive another send. Reversible via restore. The client
  // gates this behind three confirmations; the server just needs the id.
  app.post('/api/admin/subscribers/:id/archive', async (req, res) => {
    if (!requireAdmin(req, res)) return;
    try {
      const r = await q(
        `UPDATE subscribers SET archived_at = now()
          WHERE id = $1 AND archived_at IS NULL RETURNING email`, [parseInt(req.params.id, 10) || 0]);
      if (!r.rows.length) return res.status(404).json({ error: 'not found or already archived' });
      // Keep Mailchimp in step so a restore-less archive doesn't leave them
      // mailable there. Fire-and-forget + no-op without a key; never throws.
      mcPushUnsubscribe(r.rows[0].email);
      res.json({ ok: true, email: r.rows[0].email });
    } catch (e) { console.error('[subscribers/archive]', e); res.status(500).json({ error: e.message }); }
  });

  // Restore an archived subscriber back onto the active list.
  app.post('/api/admin/subscribers/:id/restore', async (req, res) => {
    if (!requireAdmin(req, res)) return;
    try {
      const r = await q(
        `UPDATE subscribers SET archived_at = NULL
          WHERE id = $1 AND archived_at IS NOT NULL RETURNING email`, [parseInt(req.params.id, 10) || 0]);
      if (!r.rows.length) return res.status(404).json({ error: 'not found or not archived' });
      res.json({ ok: true, email: r.rows[0].email });
    } catch (e) { console.error('[subscribers/restore]', e); res.status(500).json({ error: e.message }); }
  });

  // ───────── Mailchimp unsubscribe sync ─────────
  // Paste route: body { text, apply }. text is Mailchimp's unsubscribed-contacts
  // export (or any paste containing emails). apply=false (default) is a dry-run
  // preview; the UI shows what would change, then re-posts with apply=true.
  app.post('/api/admin/subscribers/unsubscribe-import', async (req, res) => {
    if (!requireAdmin(req, res)) return;
    try {
      const emails = extractEmails(req.body?.text);
      if (!emails.length) return res.status(400).json({ error: 'No email addresses found in the pasted text.' });
      const apply = req.body?.apply === true;
      const result = await markUnsubscribed(emails, apply);
      res.json({ ok: true, applied: apply, ...result });
    } catch (e) { console.error('[unsub-import]', e); res.status(500).json({ error: e.message }); }
  });

  // API route: full two-way reconcile. New signups and unsubscribes are already
  // pushed to Mailchimp live (ingest.js / index.js), so this is the catch-up
  // pass for anything that predates the key or slipped through:
  //   Pull — every unsubscribed + cleaned (hard-bounced) member from every
  //          audience is marked unsubscribed here. Applied immediately:
  //          Mailchimp is authoritative about its own opt-outs.
  //   Push — active subscribers missing from the target audience are added
  //          (status_if_new only — never resubscribes a Mailchimp opt-out),
  //          and our unsubscribes still 'subscribed' there are opted out.
  app.post('/api/admin/mailchimp/sync', async (req, res) => {
    if (!requireAdmin(req, res)) return;
    try {
      const problem = mcKeyProblem();
      if (problem) return res.status(400).json({ error: problem });
      const lists = await mcLists();
      if (!lists.length) return res.status(400).json({ error: 'The Mailchimp account has no audiences.' });

      // Pull phase.
      const optedOut = new Set();
      const audiences = [];
      for (const list of lists) {
        let fetched = 0;
        for (const status of ['unsubscribed', 'cleaned']) {
          for (const m of await mcMembers(list.id, status)) { optedOut.add(m.email); fetched++; }
        }
        audiences.push({ name: list.name, fetched });
      }
      const result = await markUnsubscribed([...optedOut], true);

      // Push phase — target audience state first, then our lists (queried AFTER
      // the pull so freshly marked people aren't re-added). Internal/test
      // addresses stay out of Mailchimp (same exclusions as email metrics).
      const listId = await mcListId();
      const listName = (lists.find((l) => l.id === listId) || {}).name || listId;
      const mcStatus = new Map((await mcMembers(listId)).map((m) => [m.email, m.status]));
      const ourActive = (await q(
        `SELECT LOWER(email) email FROM subscribers
          WHERE unsubscribed_at IS NULL AND archived_at IS NULL ${EXCL_PV} ${EXCL_EM} ORDER BY created_at ASC`)).rows.map((r) => r.email);
      const ourUnsubbed = (await q(
        `SELECT LOWER(email) email FROM subscribers
          WHERE unsubscribed_at IS NOT NULL ${EXCL_EM}`)).rows.map((r) => r.email);
      const toAdd = ourActive.filter((e) => !mcStatus.has(e));
      const toOptOut = ourUnsubbed.filter((e) => ['subscribed', 'pending'].includes(mcStatus.get(e)));
      let added = 0, optedOutInMc = 0;
      // Turn Mailchimp's verbose 400s into a one-word reason so the sync summary
      // reads as a clean list of rejected addresses, not a wall of API JSON.
      const mcReason = (err) => {
        const d = String(err?.mcDetail || err?.message || '').toLowerCase();
        if (/fake or invalid|looks fake|real email|valid email/.test(d)) return 'invalid / looks fake';
        if (/could not be validated|not be validated/.test(d)) return 'unverifiable';
        if (/compliance|permanently deleted|signed up to a lot|abuse/.test(d)) return 'blocked by Mailchimp';
        return err?.status ? `Mailchimp ${err.status}` : 'rejected';
      };
      const pushErrors = [];   // clean "email (reason)" strings
      for (const e of toAdd) {
        try { await mcEnsureMember(e); added++; }
        catch (err) { pushErrors.push(`${e} (${mcReason(err)})`); }
      }
      for (const e of toOptOut) {
        try { await mcMarkUnsubscribed(e); optedOutInMc++; }
        catch (err) { pushErrors.push(`${e} (${mcReason(err)})`); }
      }

      // SMS catch-up — any subscriber who opted into drop-alert texts but whose
      // opt-in never confirmed to Mailchimp (sms_synced_at NULL: predates the key,
      // Mailchimp was down, or the SMS add-on was off at the time). Re-push the
      // number so the "Signs up for SMS" journey fires, and stamp sms_synced_at on
      // success. Skips anyone who has since email-unsubscribed or been archived.
      const smsPending = (await q(
        `SELECT LOWER(email) email, phone FROM subscribers
          WHERE sms_consent = TRUE AND phone IS NOT NULL AND sms_synced_at IS NULL
            AND unsubscribed_at IS NULL AND archived_at IS NULL ${EXCL_EM}
          ORDER BY sms_consent_at ASC NULLS LAST`)).rows;
      let smsAdded = 0;
      for (const s of smsPending) {
        try {
          // Stamp only when the read-back confirms the SMS status (a bare 200 isn't proof).
          const v = await mcSubscribeSmsVerified(s.email, s.phone);
          if (v.ok) {
            await q(`UPDATE subscribers SET sms_synced_at = now() WHERE norm_email(email) = norm_email($1)`, [s.email]);
            smsAdded++;
          } else pushErrors.push(`${s.email} SMS (accepted, but SMS status is "${v.smsStatus}")`);
        } catch (err) { pushErrors.push(`${s.email} SMS (${mcReason(err)})`); }
      }
      if (pushErrors.length) console.warn('[mailchimp-sync] push errors:', pushErrors.slice(0, 10));

      // Stamp "last manual sync" so the admin can see when the catch-up last ran.
      await q(`INSERT INTO settings (key, value, updated_at) VALUES ('mc_sync_manual', $1, now())
                 ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
        [JSON.stringify({ added, optedOut: optedOutInMc, pulledOptOuts: optedOut.size })]).catch(() => {});

      res.json({
        ok: true, applied: true, audiences, ...result,
        push: { audience: listName, added, optedOut: optedOutInMc, smsAdded, errors: pushErrors.slice(0, 100), errorCount: pushErrors.length },
      });
    } catch (e) { console.error('[mailchimp-sync]', e); res.status(500).json({ error: e.message }); }
  });

  // When Mailchimp last synced — both the automatic per-signup push and the
  // manual catch-up — so the admin can see freshness at a glance.
  app.get('/api/admin/mailchimp/status', async (req, res) => {
    if (!requireAdmin(req, res)) return;
    try {
      const rows = (await q(`SELECT key, value, updated_at FROM settings WHERE key IN ('mc_sync_manual','mc_sync_auto')`)).rows;
      const byKey = Object.fromEntries(rows.map((r) => [r.key, r]));
      const fmt = (r) => (r ? { at: r.updated_at, ...(r.value || {}) } : null);
      res.json({ manual: fmt(byKey.mc_sync_manual), auto: fmt(byKey.mc_sync_auto), holdActive: isDropDayHold() });
    } catch (e) { console.error('[mailchimp-status]', e); res.status(500).json({ error: e.message }); }
  });

  // Push every not-yet-synced SMS opt-in to Mailchimp on demand, and — unlike the
  // full sync — return the RAW Mailchimp rejection per failure (not a collapsed
  // reason), plus the audience it targeted. This is the diagnostic when the SMS
  // contacts aren't showing up in Mailchimp: the detail string says exactly why
  // (audience not SMS-enabled, bad number format, etc.). GET reports the backlog
  // without pushing; POST does the push.
  const smsSyncState = async () => {
    const pend = (await q(`SELECT LOWER(email) email, phone FROM subscribers
       WHERE sms_consent = TRUE AND phone IS NOT NULL AND sms_synced_at IS NULL
         AND unsubscribed_at IS NULL AND archived_at IS NULL ${EXCL_EM}
       ORDER BY sms_consent_at ASC NULLS LAST`)).rows;
    const counts = (await q(`SELECT
        COUNT(*) FILTER (WHERE sms_consent = TRUE AND unsubscribed_at IS NULL AND archived_at IS NULL)::int consented,
        COUNT(*) FILTER (WHERE sms_consent = TRUE AND phone IS NULL)::int missing_phone,
        COUNT(*) FILTER (WHERE sms_consent = TRUE AND sms_synced_at IS NOT NULL)::int synced
      FROM subscribers WHERE TRUE ${EXCL_EM}`)).rows[0];
    return { pend, counts };
  };
  app.get('/api/admin/mailchimp/sms-sync', async (req, res) => {
    if (!requireAdmin(req, res)) return;
    try {
      const { pend, counts } = await smsSyncState();
      res.json({ configured: mcConfigured(), keyProblem: mcKeyProblem(), pending: pend.length, ...counts });
    } catch (e) { console.error('[sms-sync-status]', e); res.status(500).json({ error: e.message }); }
  });
  app.post('/api/admin/mailchimp/sms-sync', async (req, res) => {
    if (!requireAdmin(req, res)) return;
    try {
      const problem = mcKeyProblem();
      if (problem) return res.status(400).json({ error: problem });
      let audience = '';
      try { const id = await mcListId(); audience = ((await mcLists()).find((l) => l.id === id) || {}).name || id; }
      catch (e) { return res.status(400).json({ error: e.message }); }
      const { pend } = await smsSyncState();
      let pushed = 0; const errors = [];
      for (const s of pend) {
        try {
          // A 200 on the member PUT does NOT prove the SMS channel took — read the
          // member back and only stamp synced if the SMS status actually reads
          // subscribed; otherwise report the truth.
          const v = await mcSubscribeSmsVerified(s.email, s.phone);
          if (v.ok) {
            await q(`UPDATE subscribers SET sms_synced_at = now() WHERE norm_email(email) = norm_email($1)`, [s.email]);
            pushed++;
          } else {
            errors.push({ email: s.email, phone: s.phone, detail: v.smsStatus === 'unsubscribed'
              ? 'Mailchimp reports this number as unsubscribed from SMS (for example after a STOP reply), and the update did not change that.'
              : `Mailchimp accepted the update (200) but SMS status is "${v.smsStatus}" — this audience isn't accepting SMS opt-ins via the API. Use the CSV import instead.` });
          }
        } catch (err) { errors.push({ email: s.email, phone: s.phone, detail: err?.message || String(err) }); }
      }
      const after = await smsSyncState();
      res.json({ ok: true, audience, attempted: pend.length, pushed, failed: errors.length,
                 synced: after.counts.synced, stillPending: after.pend.length, errors: errors.slice(0, 50) });
    } catch (e) { console.error('[sms-sync]', e); res.status(500).json({ error: e.message }); }
  });

  // Read back what Mailchimp ACTUALLY stored for a sample of our SMS contacts —
  // the definitive check when "N synced" here disagrees with "0 subscribers" in
  // Mailchimp. If sms_subscription_status comes back absent/not-subscribed, the
  // member PUT silently ignored our SMS fields (audience/plan doesn't take SMS
  // opt-in via the API) and the CSV import is the way in.
  // Always answers 200 with a `config` block, so a missing key or a wrong audience
  // id shows up as a readable line in the admin instead of a bare HTTP error.
  // Each contact also carries OUR stamp (optedInAt / markedSyncedAt) next to what
  // Mailchimp really holds, and `mismatch` flags a contact we marked synced that
  // Mailchimp does not have as SMS-subscribed.
  app.get('/api/admin/mailchimp/sms-check', async (req, res) => {
    if (!requireAdmin(req, res)) return;
    try {
      const config = { ...mcConfigSummary(), audienceId: null, audienceName: null, problem: null };
      config.problem = config.keyProblem;
      if (!config.problem) {
        try {
          const id = await mcListId();
          config.audienceId = id;
          config.audienceName = ((await mcLists()).find((l) => l.id === id) || {}).name || null;
        } catch (e) { config.problem = e.message; }
      }
      const counts = (await smsSyncState()).counts;
      const phoneOnlyLeads = (await q(`SELECT COUNT(*)::int n FROM sms_leads WHERE unsubscribed_at IS NULL`)).rows[0].n;
      if (config.problem) return res.json({ config, audience: config.audienceName || '', checked: 0, anySmsSubscribed: false, results: [], counts, phoneOnlyLeads });
      const sample = (await q(
        `SELECT LOWER(email) email, phone, sms_consent_at, sms_synced_at FROM subscribers
          WHERE sms_consent = TRUE AND phone IS NOT NULL AND unsubscribed_at IS NULL AND archived_at IS NULL ${EXCL_EM}
          ORDER BY sms_consent_at DESC NULLS LAST LIMIT 12`)).rows;
      const results = [];
      for (const s of sample) {
        const ours = { email: s.email, ourPhone: s.phone, optedInAt: s.sms_consent_at, markedSyncedAt: s.sms_synced_at };
        try {
          const m = await mcGetMemberSms(s.email);
          const smsStatus = m ? (m.sms_subscription_status || '(field absent)') : null;
          results.push(m
            ? { ...ours, memberStatus: m.status, smsStatus, mcSmsPhone: m.sms_phone_number || null, mismatch: !!s.sms_synced_at && smsStatus !== 'subscribed' }
            : { ...ours, memberStatus: '(not in Mailchimp)', mismatch: !!s.sms_synced_at });
        } catch (err) { results.push({ ...ours, error: err?.message || String(err) }); }
      }
      const anySmsSubscribed = results.some((r) => r.smsStatus === 'subscribed');
      res.json({ config, audience: config.audienceName || config.audienceId || '', checked: results.length, anySmsSubscribed, results, counts, phoneOnlyLeads });
    } catch (e) { console.error('[sms-check]', e); res.status(500).json({ error: e.message }); }
  });

  // Clear the sms_synced_at stamps so a (now verified) re-sync re-attempts them —
  // used after discovering the old sync marked contacts "synced" on a bare 200.
  app.post('/api/admin/mailchimp/sms-reset', async (req, res) => {
    if (!requireAdmin(req, res)) return;
    try {
      const r = await q(`UPDATE subscribers SET sms_synced_at = NULL WHERE sms_consent = TRUE AND sms_synced_at IS NOT NULL RETURNING id`);
      res.json({ ok: true, cleared: r.rows.length });
    } catch (e) { console.error('[sms-reset]', e); res.status(500).json({ error: e.message }); }
  });

  // CSV of every SMS contact for Mailchimp's SMS import — the format Ben confirmed
  // works. Four columns in order: SMS Phone Number, Email Address, SMS Opt-in Date,
  // Tags. Every field quoted (so Excel/Mailchimp keep the leading +); trailing
  // newline. US only — +1 then 10 digits, valid NANP area code, Canadian codes
  // dropped. One row per unique phone (earliest opt-in wins when a number repeats).
  app.get('/api/admin/sms-export', async (req, res) => {
    if (!requireAdmin(req, res)) return;
    try {
      const subs = (await q(
        `SELECT LOWER(email) email, phone, sms_consent_at ts FROM subscribers
          WHERE sms_consent = TRUE AND phone IS NOT NULL AND unsubscribed_at IS NULL AND archived_at IS NULL ${EXCL_EM}`)).rows;
      const leads = (await q(
        `SELECT NULL email, phone, consent_at ts FROM sms_leads WHERE unsubscribed_at IS NULL`)).rows;
      // Canadian NANP area codes — shares the +1 country code but isn't US, so drop.
      const CA_AREA = new Set(['204','226','236','249','250','263','289','306','343','354','365','367','368','382','387','403','416','418','428','431','437','438','450','468','474','506','514','519','548','579','581','584','587','604','613','639','647','672','683','705','709','742','753','778','780','782','807','819','825','867','873','879','902','905']);
      const usPhone = (p) => {
        const c = String(p || '').replace(/[\s-]/g, '');           // strip spaces/dashes
        const m = /^\+1([2-9]\d\d)\d{7}$/.exec(c);                  // +1 + valid area code + 7 digits
        return (m && !CA_AREA.has(m[1])) ? c : null;
      };
      const all = subs.map((r) => ({ phone: r.phone, email: r.email || '', ts: r.ts, source: 'email+sms' }))
        .concat(leads.map((r) => ({ phone: r.phone, email: '', ts: r.ts, source: 'phone-only' })));
      // Earliest opt-in first, so "keep the first" for a shared number is the oldest.
      all.sort((a, b) => (a.ts ? +new Date(a.ts) : Infinity) - (b.ts ? +new Date(b.ts) : Infinity));
      const seen = new Set();
      // No opt-in-date column: Mailchimp has no field for it, and its auto-mapper
      // shoves the dates into the "Phone Number" field — an invalid phone that makes
      // Mailchimp reject the row. These three columns all map cleanly. (The consent
      // date is still kept in our DB for records.)
      const rows = [['SMS Phone Number', 'Email Address', 'Tags']];
      for (const r of all) {
        const p = usPhone(r.phone);
        if (!p || seen.has(p)) continue;                           // US only; one row per number
        seen.add(p);
        rows.push([p, r.email, 'sms-opt-in, ' + r.source]);
      }
      const qt = (v) => '"' + String(v == null ? '' : v).replace(/"/g, '""') + '"';   // every field quoted
      const csv = rows.map((r) => r.map(qt).join(',')).join('\r\n') + '\r\n';         // trailing newline
      res.set('Content-Type', 'text/csv; charset=utf-8');
      res.set('Content-Disposition', 'attachment; filename="wilhelm-sms-contacts.csv"');
      res.send(csv);
    } catch (e) { console.error('[sms-export]', e); res.status(500).json({ error: e.message }); }
  });

  // ───────── SMS contacts (JSON) — pull all, or just new since a date ─────────
  // GET /api/admin/sms/contacts            → every current SMS opt-in
  // GET /api/admin/sms/contacts?since=ISO  → only opt-ins on/after that date
  // Every call is logged to sms_pulls (readable at /api/admin/sms/pulls) so there
  // is a record of what was pulled, when, and by whom. Read-only.
  app.get('/api/admin/sms/contacts', async (req, res) => {
    if (!requireAdmin(req, res)) return;
    try {
      let since = null;
      if (req.query?.since) {
        since = new Date(String(req.query.since));
        if (isNaN(since)) return res.status(400).json({ error: 'bad "since" — use an ISO date, e.g. 2026-10-01 or 2026-10-01T00:00:00Z' });
      }
      const subs = (await q(
        `SELECT LOWER(email) email, phone, sms_consent_at ts FROM subscribers
          WHERE sms_consent = TRUE AND phone IS NOT NULL AND unsubscribed_at IS NULL AND archived_at IS NULL ${EXCL_EM}`)).rows;
      const leads = (await q(
        `SELECT NULL email, phone, consent_at ts FROM sms_leads WHERE unsubscribed_at IS NULL`)).rows;
      const all = subs.map((r) => ({ phone: r.phone, email: r.email || null, ts: r.ts, source: 'email+sms' }))
        .concat(leads.map((r) => ({ phone: r.phone, email: null, ts: r.ts, source: 'phone-only' })));
      all.sort((a, b) => (a.ts ? +new Date(a.ts) : Infinity) - (b.ts ? +new Date(b.ts) : Infinity)); // earliest first
      const seen = new Set();
      const contacts = [];
      for (const r of all) {
        if (!r.phone || seen.has(r.phone)) continue;               // one row per number (keep earliest opt-in)
        seen.add(r.phone);
        if (since && (!r.ts || new Date(r.ts) < since)) continue;  // incremental filter
        contacts.push({ phone: r.phone, email: r.email, optedInAt: r.ts ? new Date(r.ts).toISOString() : null, source: r.source });
      }
      contacts.sort((a, b) => (b.optedInAt || '').localeCompare(a.optedInAt || '')); // newest first for output
      // Record the pull.
      q(`INSERT INTO sms_pulls (actor, scope, since_ts, returned_count) VALUES ($1,$2,$3,$4)`,
        [isBot(req) ? 'bot' : 'admin', since ? 'since' : 'all', since ? since.toISOString() : null, contacts.length])
        .catch((e) => console.warn('[sms/contacts] pull-log failed:', e?.message || e));
      res.json({ pulledAt: new Date().toISOString(), scope: since ? 'since' : 'all', since: since ? since.toISOString() : null, count: contacts.length, contacts });
    } catch (e) { console.error('[sms/contacts]', e); res.status(500).json({ error: e.message }); }
  });

  // History of SMS-contact pulls (the audit records). Read-only.
  app.get('/api/admin/sms/pulls', async (req, res) => {
    if (!requireAdmin(req, res)) return;
    try {
      const limit = Math.min(500, Math.max(1, parseInt(req.query?.limit, 10) || 50));
      const rows = (await q(
        `SELECT id, pulled_at AS "pulledAt", actor, scope, since_ts AS "since", returned_count AS "count"
           FROM sms_pulls ORDER BY pulled_at DESC LIMIT $1`, [limit])).rows;
      res.json({ count: rows.length, pulls: rows });
    } catch (e) { console.error('[sms/pulls]', e); res.status(500).json({ error: e.message }); }
  });

  // ───────── Twilio SMS: send drop alerts + the "10 min early" link ─────────
  app.get('/api/admin/sms/status', async (req, res) => {
    if (!requireAdmin(req, res)) return;
    try {
      const configured = smsConfigured();
      const reachable = configured ? (await reachableNumbers()).length : 0;
      const recent = (await q(
        `SELECT phone, kind, status, scheduled_at, error, created_at
           FROM sms_sends ORDER BY created_at DESC LIMIT 20`)).rows;
      res.json({ configured, canSchedule: smsCanSchedule(), reachable, recent });
    } catch (e) { console.error('[sms-status]', e); res.status(500).json({ error: e.message }); }
  });
  // Send a single test text (to yourself) to confirm the Twilio setup end to end.
  app.post('/api/admin/sms/test', async (req, res) => {
    if (!requireAdmin(req, res)) return;
    try {
      if (!smsConfigured()) return res.status(400).json({ error: 'Twilio isn’t configured yet — set TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN and TWILIO_MESSAGING_SERVICE_SID in Render → Environment.' });
      const to = normalizePhone(req.body?.to);
      const body = String(req.body?.body || '').trim() || 'Wilhelm Cold Brew test ✓';
      if (!to || !isUsMobile(to)) return res.status(400).json({ error: 'Enter a valid US mobile number (E.164, e.g. +13145550123).' });
      const r = await sendOne(to, body, { kind: 'test' });
      if (!r.ok) return res.status(400).json({ error: r.error });
      res.json({ ok: true, sid: r.sid, status: r.status });
    } catch (e) { console.error('[sms-test]', e); res.status(500).json({ error: e.message }); }
  });
  // Broadcast a drop alert to the whole SMS audience. Optional sendAt (ISO) to
  // SCHEDULE it — that's the "10 minutes early" automation (set it to drop time
  // minus 10 minutes). Requires an explicit confirm from the client.
  app.post('/api/admin/sms/broadcast', async (req, res) => {
    if (!requireAdmin(req, res)) return;
    try {
      if (!smsConfigured()) return res.status(400).json({ error: 'Twilio isn’t configured yet.' });
      const body = String(req.body?.body || '').trim();
      if (!body) return res.status(400).json({ error: 'Message body is required.' });
      let sendAt = null;
      if (req.body?.sendAt) {
        const t = new Date(req.body.sendAt);
        if (isNaN(t.getTime())) return res.status(400).json({ error: 'Invalid schedule time.' });
        const mins = (t.getTime() - Date.now()) / 60000;
        if (mins < 15) return res.status(400).json({ error: 'Twilio needs a scheduled time at least 15 minutes out.' });
        if (mins > 7 * 24 * 60) return res.status(400).json({ error: 'Scheduled time can be at most 7 days out.' });
        sendAt = t.toISOString();
      }
      const r = await broadcast(body, { sendAt, kind: 'drop_alert' });
      if (!r.ok) return res.status(400).json({ error: r.error });
      res.json(r);
    } catch (e) { console.error('[sms-broadcast]', e); res.status(500).json({ error: e.message }); }
  });

  // ───────── split-test arm config (which versions are live) ─────────
  app.get('/api/admin/split-config', async (req, res) => {
    if (!requireAdmin(req, res)) return;
    try {
      const rows = (await q(`SELECT test_id, arm_key, enabled FROM split_arms ORDER BY test_id, sort, arm_key`)).rows;
      res.json({ arms: rows });
    } catch (e) { console.error('[split-config]', e); res.status(500).json({ error: e.message }); }
  });
  app.post('/api/admin/split-config', async (req, res) => {
    if (!requireAdmin(req, res)) return;
    try {
      const testId = String(req.body?.testId || 'image').slice(0, 40);
      const enabled = (req.body && req.body.enabled) || {};   // { armKey: bool }
      const keys = Object.keys(enabled);
      if (!keys.length) return res.status(400).json({ error: 'no arms provided' });
      if (!keys.some((k) => enabled[k])) return res.status(400).json({ error: 'keep at least one version live' });
      for (const k of keys) {
        // Manually (re-)enabling an arm clears any autopilot pause and stamps
        // revived_at: the kill rule only counts evidence gathered after that,
        // so a revived arm gets a genuine fresh shot instead of instantly
        // re-dying on its old losing history.
        await q(`UPDATE split_arms SET
                        auto_paused_at = CASE WHEN $1 THEN NULL ELSE auto_paused_at END,
                        auto_reason    = CASE WHEN $1 THEN NULL ELSE auto_reason END,
                        revived_at     = CASE WHEN $1 AND NOT enabled THEN now() ELSE revived_at END,
                        enabled        = $1
                  WHERE test_id=$2 AND arm_key=$3`,
          [!!enabled[k], testId, String(k).slice(0, 40)]);
      }
      bustBanditCache();
      res.json({ ok: true });
    } catch (e) { console.error('[split-config/save]', e); res.status(500).json({ error: e.message }); }
  });

  // ───────── pinned split-test combinations (full recipes) ─────────
  // Upsert with pinPct 1..100, or clear with pinPct null/0. Total pinned share
  // is capped at 100% of new-visitor traffic across all pins.
  app.post('/api/admin/split-combos', async (req, res) => {
    if (!requireAdmin(req, res)) return;
    try {
      const b = req.body || {};
      const image = String(b.image || '').slice(0, 40);
      const bg = String(b.bg || '').slice(0, 40);
      const hl = String(b.hl || '').slice(0, 40);
      if (!image || !bg || !hl) return res.status(400).json({ error: 'image, bg and hl are required' });
      const pct = parseInt(b.pinPct, 10);
      if (!pct || pct <= 0) {
        await q(`DELETE FROM split_combos WHERE image=$1 AND bg=$2 AND hl=$3`, [image, bg, hl]);
      } else {
        const pinPct = Math.max(1, Math.min(100, pct));
        const others = (await q(
          `SELECT COALESCE(SUM(pin_pct),0)::int total FROM split_combos WHERE NOT (image=$1 AND bg=$2 AND hl=$3)`,
          [image, bg, hl])).rows[0].total;
        if (others + pinPct > 100) {
          return res.status(400).json({ error: `pins already claim ${others}% — ${pinPct}% more would pass 100%` });
        }
        await q(`INSERT INTO split_combos (image, bg, hl, pin_pct) VALUES ($1,$2,$3,$4)
                 ON CONFLICT (image, bg, hl) DO UPDATE SET pin_pct=$4`, [image, bg, hl, pinPct]);
      }
      bustBanditCache();
      res.json({ ok: true });
    } catch (e) { console.error('[split-combos]', e); res.status(500).json({ error: e.message }); }
  });

  // ───────── read-only analytics SQL (proof-of-credential auth) ─────────
  // Direct Postgres egress is blocked from some analysis environments, so this
  // exposes SELECT-only SQL over HTTPS instead. The token is the hex SHA-256 of
  // the DATABASE PASSWORD (identical in Render's internal and external URLs):
  // presenting it proves the caller already holds the database credential, so
  // the route grants no new privilege — it's just a transport. Read-only is
  // enforced twice (statement whitelist + a READ ONLY transaction with a 10s
  // statement timeout); results cap at 2000 rows. Revoke by removing the route
  // or rotating the database password.
  app.post('/api/admin/rosql', async (req, res) => {
    try {
      const dbUrl = process.env.DATABASE_URL || '';
      let secret = dbUrl;
      try { secret = new URL(dbUrl).password || dbUrl; } catch {}
      const expect = createHash('sha256').update(secret).digest('hex');
      const got = String(req.headers['x-analytics-token'] || '');
      const a = createHash('sha256').update(got).digest();
      const b = createHash('sha256').update(expect).digest();
      if (!dbUrl || !timingSafeEqual(a, b)) return res.status(401).json({ error: 'unauthorized' });
      const sql = String((req.body && req.body.sql) || '');
      if (!/^\s*(select|with)\b/i.test(sql) || /;/.test(sql.replace(/;\s*$/, ''))) {
        return res.status(400).json({ error: 'a single SELECT/WITH statement only' });
      }
      const client = await pool.connect();
      try {
        await client.query('BEGIN TRANSACTION READ ONLY');
        await client.query(`SET LOCAL statement_timeout = '10s'`);
        const r = await client.query(sql, (req.body && req.body.params) || []);
        await client.query('ROLLBACK');
        res.json({ rowCount: r.rowCount, rows: (r.rows || []).slice(0, 2000), truncated: (r.rows || []).length > 2000 });
      } catch (e) {
        await client.query('ROLLBACK').catch(() => {});
        res.status(400).json({ error: e.message });
      } finally { client.release(); }
    } catch (e) { console.error('[rosql]', e); res.status(500).json({ error: e.message }); }
  });

  // ───────── thank-you cards: orders matched to email conversations ─────────
  app.get('/api/admin/thankyou', async (req, res) => {
    if (!requireAdmin(req, res)) return;
    try {
      // Refresh the inbox in the background when stale; answer with what we have.
      const st = inboxSyncState();
      if (st.configured && !st.syncing && Date.now() - st.lastSyncAt > 15 * 60000) void syncInbox();
      const orders = (await q(`
        SELECT o.id, o.email, o.quantity, o.amount_total_cents, o.shipping_name,
               o.shipping_address, o.paid_at, o.created_at, t.written_at
          FROM orders o LEFT JOIN thankyou_cards t ON t.order_id = o.id
         WHERE o.paid_at IS NOT NULL OR o.status = 'paid'
         ORDER BY COALESCE(o.paid_at, o.created_at) DESC
         LIMIT 200`)).rows;
      const emails = [...new Set(orders.map((o) => (o.email || '').toLowerCase()).filter(Boolean))];
      const conversations = {};
      let subscribedAt = {};
      if (emails.length) {
        (await q(`SELECT customer_email, direction, subject, body, sent_at
                    FROM email_messages WHERE customer_email = ANY($1) ORDER BY sent_at`, [emails]))
          .rows.forEach((m) => { (conversations[m.customer_email] = conversations[m.customer_email] || []).push(m); });
        subscribedAt = Object.fromEntries(
          (await q(`SELECT LOWER(email) e, MIN(created_at) c FROM subscribers WHERE LOWER(email) = ANY($1) GROUP BY 1`, [emails]))
            .rows.map((s) => [s.e, s.c]));
      }
      res.json({ orders, conversations, subscribedAt, sync: inboxSyncState() });
    } catch (e) { console.error('[thankyou]', e); res.status(500).json({ error: e.message }); }
  });
  app.post('/api/admin/thankyou/sync', async (req, res) => {
    if (!requireAdmin(req, res)) return;
    res.json(await syncInbox());
  });
  app.post('/api/admin/thankyou/card', async (req, res) => {
    if (!requireAdmin(req, res)) return;
    try {
      const orderId = parseInt(req.body?.orderId, 10);
      if (!orderId) return res.status(400).json({ error: 'orderId required' });
      if (req.body?.written) {
        await q(`INSERT INTO thankyou_cards (order_id) VALUES ($1) ON CONFLICT (order_id) DO NOTHING`, [orderId]);
      } else {
        await q(`DELETE FROM thankyou_cards WHERE order_id = $1`, [orderId]);
      }
      res.json({ ok: true });
    } catch (e) { console.error('[thankyou/card]', e); res.status(500).json({ error: e.message }); }
  });

  // ───────── split-test autopilot (bandit) ─────────
  app.get('/api/admin/bandit', async (req, res) => {
    if (!requireAdmin(req, res)) return;
    try { res.json(await getBanditReport()); }
    catch (e) { console.error('[bandit]', e); res.status(500).json({ error: e.message }); }
  });
  app.post('/api/admin/bandit/config', async (req, res) => {
    if (!requireAdmin(req, res)) return;
    try {
      const cur = (await q(`SELECT value FROM settings WHERE key = 'bandit_config'`)).rows[0]?.value || {};
      const b = req.body || {};
      const next = { ...BANDIT_DEFAULTS, ...cur };
      if (typeof b.enabled === 'boolean') next.enabled = b.enabled;
      if (typeof b.killEnabled === 'boolean') next.killEnabled = b.killEnabled;
      const clampInt = (v, lo, hi) => Math.max(lo, Math.min(hi, parseInt(v, 10)));
      if (b.floorPct != null && !isNaN(parseInt(b.floorPct, 10))) next.floorPct = clampInt(b.floorPct, 0, 40);
      if (b.halfLifeDays != null && !isNaN(parseInt(b.halfLifeDays, 10))) next.halfLifeDays = clampInt(b.halfLifeDays, 1, 30);
      if (b.killMinSessions != null && !isNaN(parseInt(b.killMinSessions, 10))) next.killMinSessions = clampInt(b.killMinSessions, 50, 100000);
      if (typeof b.comboEnabled === 'boolean') next.comboEnabled = b.comboEnabled;
      if (b.comboPct != null && !isNaN(parseInt(b.comboPct, 10))) next.comboPct = clampInt(b.comboPct, 5, 80);
      if (b.comboMinSessions != null && !isNaN(parseInt(b.comboMinSessions, 10))) next.comboMinSessions = clampInt(b.comboMinSessions, 25, 100000);
      if (b.comboMax != null && !isNaN(parseInt(b.comboMax, 10))) next.comboMax = clampInt(b.comboMax, 1, 12);
      await q(`INSERT INTO settings (key, value, updated_at) VALUES ('bandit_config', $1, now())
               ON CONFLICT (key) DO UPDATE SET value = $1, updated_at = now()`, [JSON.stringify(next)]);
      bustBanditCache();
      res.json({ ok: true, config: next });
    } catch (e) { console.error('[bandit/config]', e); res.status(500).json({ error: e.message }); }
  });

  // ───────── email tab (compose + history; sending deferred) ─────────
  app.get('/api/admin/email/blasts', async (req, res) => {
    if (!requireAdmin(req, res)) return;
    try {
      const rows = (await q(
        `SELECT b.id, b.subject, b.recipient_count, b.sent_count, b.failed_count, b.status, b.created_at, b.sent_at,
                COALESCE(s.opened, 0)::int opened
           FROM email_blasts b
           LEFT JOIN (SELECT blast_id, COUNT(first_open_at)::int opened FROM email_sends
                       WHERE blast_id IS NOT NULL ${EXCL_EM} GROUP BY blast_id) s ON s.blast_id = b.id
          ORDER BY b.created_at DESC LIMIT 50`)).rows;
      const wel = (await q(
        `SELECT COUNT(*)::int sent, COUNT(first_open_at)::int opened FROM email_sends WHERE kind='welcome' ${EXCL_EM}`)).rows[0];
      // Open-rate summary per email type (welcome / blast / order / …).
      const byKind = (await q(
        `SELECT kind, COUNT(*)::int sent, COUNT(first_open_at)::int opened
           FROM email_sends WHERE TRUE ${EXCL_EM} GROUP BY kind ORDER BY sent DESC`)).rows;
      // Per-blast unsubscribes: attribute each unsub to the most recent blast sent
      // before it — i.e. the window [this blast.sent_at, next blast.sent_at). No
      // blast_id is recorded on unsubscribe, so this timestamp window is the signal.
      const unsubByBlast = (await q(
        `WITH bs AS (
           SELECT id, sent_at, LEAD(sent_at) OVER (ORDER BY sent_at) AS next_at
             FROM email_blasts WHERE sent_at IS NOT NULL)
         SELECT bs.id,
                (SELECT COUNT(*)::int FROM subscribers s
                  WHERE s.unsubscribed_at >= bs.sent_at
                    AND (bs.next_at IS NULL OR s.unsubscribed_at < bs.next_at)
                    ${EXCL_PV} ${EXCL_EM}) AS unsubscribed
           FROM bs`)).rows;
      const unsubMap = Object.fromEntries(unsubByBlast.map((r) => [r.id, r.unsubscribed]));
      for (const b of rows) b.unsubscribed = unsubMap[b.id] || 0;
      res.json({ blasts: rows, welcome: wel, byKind });
    } catch (e) { console.error('[blasts]', e); res.status(500).json({ error: e.message }); }
  });

  // Per-send history (every email, opened or not) — filter by kind and/or blast.
  app.get('/api/admin/email/history', async (req, res) => {
    if (!requireAdmin(req, res)) return;
    try {
      const limit = Math.min(500, Math.max(1, parseInt(req.query?.limit) || 200));
      const conds = [];
      const args = [];
      if (req.query?.kind) { args.push(String(req.query.kind).slice(0, 40)); conds.push(`es.kind = $${args.length}`); }
      if (req.query?.blastId) { args.push(parseInt(req.query.blastId, 10)); conds.push(`es.blast_id = $${args.length}`); }
      const where = conds.length ? 'WHERE ' + conds.join(' AND ') : '';
      args.push(limit);
      const rows = (await q(
        `SELECT es.email, es.kind, es.sent_at, es.first_open_at, es.opens,
                CASE
                  WHEN es.kind = 'welcome' THEN 'You''re in…'
                  WHEN es.kind = 'order'   THEN 'Your Wilhelm order is confirmed'
                  ELSE b.subject
                END AS subject,
                EXTRACT(EPOCH FROM (es.first_open_at - es.sent_at))::int AS seconds_to_open
           FROM email_sends es
           LEFT JOIN email_blasts b ON b.id = es.blast_id
           ${where}
          ORDER BY es.sent_at DESC LIMIT $${args.length}`, args)).rows;
      res.json({ sends: rows });
    } catch (e) { console.error('[email/history]', e); res.status(500).json({ error: e.message }); }
  });

  app.post('/api/admin/email/draft', async (req, res) => {
    if (!requireAdmin(req, res)) return;
    try {
      const subject = String(req.body?.subject || '').slice(0, 300);
      const body = String(req.body?.bodyHtml || '').slice(0, 100000);
      const rc = (await q(`SELECT COUNT(*)::int n FROM subscribers WHERE unsubscribed_at IS NULL AND archived_at IS NULL`)).rows[0].n;
      const r = await q(
        `INSERT INTO email_blasts (subject, body_html, recipient_count, status)
         VALUES ($1,$2,$3,'draft') RETURNING id`, [subject, body, rc]);
      res.json({ ok: true, id: r.rows[0].id, recipientCount: rc });
    } catch (e) { console.error('[draft]', e); res.status(500).json({ error: e.message }); }
  });

  // Send the real welcome email to one address to proof its formatting.
  app.post('/api/admin/email/welcome-test', async (req, res) => {
    if (!requireAdmin(req, res)) return;
    if (!mailReady()) return res.status(501).json({ error: 'email not configured' });
    const to = String(req.body?.to || '').trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to)) return res.status(400).json({ error: 'valid to address required' });
    try { await sendWelcome(to, { record: false }); res.json({ ok: true, sent: to }); }
    catch (e) { console.error('[welcome-test]', e); res.status(500).json({ error: e.message }); }
  });

  app.post('/api/admin/email/send', async (req, res) => {
    if (!requireAdmin(req, res)) return;
    if (!mailReady()) return res.status(501).json({ error: 'email not configured — set SMTP creds first' });
    const subject = String(req.body?.subject || '').trim().slice(0, 300);
    const bodyHtml = String(req.body?.bodyHtml || '').trim().slice(0, 100000);
    const test = req.query?.test === '1' || req.body?.test === true;
    // Optional single-recipient override: send this exact email to one address
    // (e.g. a late signup who missed the blast) without re-blasting the list.
    const one = String(req.body?.to || '').trim().toLowerCase();
    if (!subject || !bodyHtml) return res.status(400).json({ error: 'subject and body required' });

    // Optional explicit recipient list — send to exactly these addresses
    // (e.g. a glitch/apology notice to a specific group). Accepts an array or a
    // string separated by commas / semicolons / whitespace / newlines.
    let customList = null;
    if (req.body?.recipients != null && req.body.recipients !== '' && !test && !one) {
      const raw = Array.isArray(req.body.recipients) ? req.body.recipients.join(',') : String(req.body.recipients);
      const seen = new Set();
      const bad = [];
      customList = [];
      raw.split(/[\s,;]+/).map((s) => s.trim().toLowerCase()).filter(Boolean).forEach((e) => {
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e)) { bad.push(e); return; }
        if (!seen.has(e)) { seen.add(e); customList.push(e); }
      });
      if (bad.length) return res.status(400).json({ error: `invalid address(es): ${bad.slice(0, 5).join(', ')}${bad.length > 5 ? '…' : ''}` });
      if (!customList.length) return res.status(400).json({ error: 'no valid addresses in the list' });
      if (customList.length > 2000) return res.status(400).json({ error: 'list too large (max 2000)' });
    }

    try {
      // One-off send to a single address; test → from-address; real → active list.
      let recipients;
      if (one) {
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(one)) return res.status(400).json({ error: 'invalid to address' });
        recipients = [one];
      } else if (test) {
        recipients = [(process.env.MAIL_FROM || 'ben@wilhelmcoldbrew.com').replace(/^.*<|>.*$/g, '')];
      } else if (customList) {
        recipients = customList;
      } else {
        // Optional variant targeting: send only to one split-test arm. The
        // '(none)' bucket maps to NULL variants (it's a COALESCE display label).
        const variant = req.body?.variant ? String(req.body.variant).slice(0, 40) : null;
        const params = [];
        let vfilter = '';
        if (variant === '(none)') { vfilter = ' AND variant IS NULL'; }
        else if (variant) { params.push(variant); vfilter = ` AND variant = $${params.length}`; }
        recipients = (await q(
          `SELECT email FROM subscribers WHERE unsubscribed_at IS NULL AND archived_at IS NULL ${EXCL_PV}${vfilter} ORDER BY created_at ASC`, params
        )).rows.map((r) => r.email);
      }
      if (!recipients.length) return res.status(400).json({ error: 'no recipients' });

      // One-off (single `to`) and test sends don't get recorded as list blasts.
      if (one || test) {
        const result = await sendBulk(recipients, subject, bodyHtml, { blastId: null });
        return res.json({ ok: true, test, one: !!one, ...result });
      }

      const blast = await q(
        `INSERT INTO email_blasts (subject, body_html, recipient_count, status)
         VALUES ($1,$2,$3,'sending') RETURNING id`, [subject, bodyHtml, recipients.length]);
      // Send in the background and return right away — the list is throttled
      // (~600ms/email), so a few hundred recipients would otherwise outlast the
      // request. Watch progress in Blast history.
      runBlast(blast.rows[0].id, recipients, subject, bodyHtml);
      res.json({ ok: true, started: true, recipientCount: recipients.length });
    } catch (e) {
      console.error('[email/send]', e);
      res.status(500).json({ error: e.message });
    }
  });

  // Re-send an existing blast (reuses its exact stored subject + body), so a
  // partly-delivered blast can be completed without rebuilding it.
  //   mode 'unsent' (default): send to exactly the people who never RECEIVED it —
  //                            active list minus anyone with a delivered send row
  //                            for this blast. Since failed/never-attempted sends
  //                            aren't recorded (only successes are), this targets
  //                            precisely who missed a blast that hit a provider
  //                            lockout, with zero duplicates to those who got it.
  //   mode 'missed':           skip anyone who PROVABLY got it (they opened it);
  //                            everyone else on the active list gets it. Wider net
  //                            than 'unsent' (re-sends to delivered-but-unopened).
  //   mode 'all':              re-send to the entire active list.
  app.post('/api/admin/email/blasts/:id/resend', async (req, res) => {
    if (!requireAdmin(req, res)) return;
    if (!mailReady()) return res.status(501).json({ error: 'email not configured — set SMTP creds first' });
    const id = parseInt(req.params.id, 10);
    if (!id) return res.status(400).json({ error: 'bad blast id' });
    const mode = ['all', 'missed', 'unsent'].includes(req.body?.mode) ? req.body.mode : 'unsent';
    try {
      const b = (await q(`SELECT id, subject, body_html FROM email_blasts WHERE id=$1`, [id])).rows[0];
      if (!b) return res.status(404).json({ error: 'blast not found' });
      if (!b.body_html) return res.status(400).json({ error: 'this blast has no stored body to resend' });

      let recipients;
      if (mode === 'unsent') {
        // Active list minus anyone with a recorded (delivered) send for this blast.
        // A send row only exists on success, so this is exactly who never got it.
        recipients = (await q(
          `SELECT email FROM subscribers
            WHERE unsubscribed_at IS NULL AND archived_at IS NULL ${EXCL_PV}
              AND LOWER(email) NOT IN (
                SELECT LOWER(email) FROM email_sends WHERE blast_id = $1)
            ORDER BY created_at ASC`, [id])).rows.map((r) => r.email);
      } else if (mode === 'missed') {
        // Exclude only addresses we can prove were delivered (an open = proof).
        // Phantom/failed history rows have no open, so those people are included.
        recipients = (await q(
          `SELECT email FROM subscribers
            WHERE unsubscribed_at IS NULL AND archived_at IS NULL ${EXCL_PV}
              AND LOWER(email) NOT IN (
                SELECT LOWER(email) FROM email_sends
                 WHERE blast_id = $1 AND first_open_at IS NOT NULL)
            ORDER BY created_at ASC`, [id])).rows.map((r) => r.email);
      } else {
        recipients = (await q(
          `SELECT email FROM subscribers WHERE unsubscribed_at IS NULL AND archived_at IS NULL ${EXCL_PV} ORDER BY created_at ASC`
        )).rows.map((r) => r.email);
      }
      if (!recipients.length) {
        const why = mode === 'unsent' ? 'everyone on the active list already received this blast'
                  : mode === 'missed' ? 'everyone has already opened this blast'
                  : 'no active subscribers';
        return res.status(400).json({ error: `no recipients match — ${why}` });
      }

      // Record the resend as its own blast row so its opens track separately and
      // the original blast's numbers stay intact.
      const subject = b.subject || '(no subject)';
      const blast = await q(
        `INSERT INTO email_blasts (subject, body_html, recipient_count, status)
         VALUES ($1,$2,$3,'sending') RETURNING id`, [subject, b.body_html, recipients.length]);
      runBlast(blast.rows[0].id, recipients, subject, b.body_html);
      res.json({ ok: true, started: true, mode, recipientCount: recipients.length, fromBlast: id, newBlast: blast.rows[0].id });
    } catch (e) {
      console.error('[email/resend]', e);
      res.status(500).json({ error: e.message });
    }
  });

  // ───────── journeys: per-session activity ─────────
  app.get('/api/admin/journeys', async (req, res) => {
    if (!requireAdmin(req, res)) return;
    try {
      const limit = Math.min(2000, Math.max(1, parseInt(req.query?.limit) || 1000));
      // Honor the dashboard time-window selector (?win=h1|today|d7|d30|all or
      // ?from&to). Defaults to 30 days so the list isn't truncated to a sliver.
      const wins = windows(req);
      const wkey = String(req.query?.win || 'd30');
      const w = wins.find((x) => x.key === wkey) || wins.find((x) => x.key === 'd30');
      const rows = (await q(
        `WITH s AS (
           SELECT session_id,
                  MIN(created_at) started_at, MAX(created_at) ended_at,
                  ROUND(EXTRACT(EPOCH FROM (MAX(created_at) - MIN(created_at))))::int duration_seconds,
                  COUNT(*)::int event_count,
                  MAX(city) city, MAX(region) region, MAX(country) country,
                  MAX(variant) variant,
                  BOOL_OR(event = 'subscribed') subscribed,
                  -- "On list already" = a repeat visit where the ONLY authoritative
                  -- (server-logged) subscribe was a duplicate, and no genuine fresh
                  -- join happened this session. Historically, opting into SMS after a
                  -- fresh join logged a second 'subscribed' dup:true, which wrongly
                  -- flipped real joiners to "on list already" — the AND NOT clause
                  -- undoes that by keeping anyone with a real dup:false server join as
                  -- Joined. (Client beacons carry no dup flag, so we judge on server
                  -- events only.)
                  (BOOL_OR(event = 'subscribed' AND data->>'server' = 'true' AND data->>'dup' = 'true')
                   AND NOT BOOL_OR(event = 'subscribed' AND data->>'server' = 'true' AND data->>'dup' = 'false')
                  ) already_sub,
                  MAX(CASE WHEN event = 'page_load' THEN page END) page,
                  MAX(CASE WHEN event = 'page_load' THEN (data->'perf'->>'ttfb')::int END) ttfb_ms,
                  MAX((data->>'depth_pct')::int) max_scroll,
                  MAX(ip_hash) ip_hash
             FROM journey_events
            WHERE created_at >= $1 AND created_at < $2 ${EXCL_JE}
            GROUP BY session_id
            ORDER BY MIN(created_at) DESC
            LIMIT $3
         )
         SELECT s.session_id, s.started_at, s.duration_seconds, s.event_count,
                s.city, s.region, s.country, s.variant, s.subscribed, s.already_sub, s.page, s.max_scroll, s.ttfb_ms,
                a.utm_source, a.utm_campaign, a.utm_content, a.referrer_host, a.path AS entry_path
           FROM s
           LEFT JOIN LATERAL (
             SELECT utm_source, utm_campaign, utm_content, referrer_host, path
               FROM page_views pv
              WHERE pv.ip_hash = s.ip_hash
                AND pv.created_at BETWEEN s.started_at - INTERVAL '2 minutes'
                                      AND s.ended_at + INTERVAL '2 minutes'
              ORDER BY (pv.utm_source IS NOT NULL) DESC, pv.created_at ASC
              LIMIT 1
           ) a ON true
          ORDER BY s.started_at DESC`, [w.from, w.to, limit])).rows;
      res.json({ sessions: rows, window: wkey });
    } catch (e) { console.error('[journeys]', e); res.status(500).json({ error: e.message }); }
  });

  app.get('/api/admin/journeys/:sessionId', async (req, res) => {
    if (!requireAdmin(req, res)) return;
    try {
      const sid = String(req.params.sessionId).slice(0, 80);
      const rows = (await q(
        `SELECT event, data, page, variant, city, region, country, user_agent, ip_hash, created_at
           FROM journey_events
          WHERE session_id = $1 ORDER BY created_at ASC`, [sid])).rows;
      if (!rows.length) return res.status(404).json({ error: 'not found' });
      const first = rows[0], last = rows[rows.length - 1];
      const duration = Math.round((new Date(last.created_at) - new Date(first.created_at)) / 1000);

      // Attribution for THIS session: journey_events carry no UTM, so match the
      // session's ip_hash to its landing page view (within the session window,
      // padded a little for clock/ordering). Prefer a UTM-tagged view; fall back
      // to the earliest view so at least the referrer shows.
      let attribution = null;
      if (first.ip_hash) {
        const pv = (await q(
          `SELECT utm_source, utm_medium, utm_campaign, utm_content, utm_term, referrer_host
             FROM page_views
            WHERE ip_hash = $1
              AND created_at BETWEEN $2::timestamptz - INTERVAL '2 minutes'
                                 AND $3::timestamptz + INTERVAL '2 minutes'
            ORDER BY (utm_source IS NOT NULL) DESC, created_at ASC
            LIMIT 1`, [first.ip_hash, first.created_at, last.created_at])).rows[0];
        if (pv) attribution = {
          source: pv.utm_source, medium: pv.utm_medium, campaign: pv.utm_campaign,
          content: pv.utm_content, term: pv.utm_term, referrer: pv.referrer_host,
        };
      }

      res.json({
        sessionId: sid,
        city: first.city, region: first.region, country: first.country,
        userAgent: first.user_agent, page: first.page, variant: first.variant,
        attribution,
        startedAt: first.created_at, durationSeconds: duration, eventCount: rows.length,
        events: rows.map((e) => ({
          event: e.event, data: e.data, page: e.page,
          at: e.created_at,
          t: Math.round((new Date(e.created_at) - new Date(first.created_at)) / 1000),
        })),
      });
    } catch (e) { console.error('[journey-detail]', e); res.status(500).json({ error: e.message }); }
  });

  // ───────── Ad Fit: creative registry + knowledge checklist + per-ad journey fit ─────────
  // The Ad Fit tab pairs one ad creative with the landing page it points at and
  // grades whether the combined journey teaches everything a person must know
  // before joining. Knowledge points are staged TOFU/MOFU/BOFU; each landing
  // section is mapped to the points it teaches. Defaults below mirror the live
  // /drink page copy; the admin can edit and the result persists in settings.
  const ADFIT_DEFAULT = {
    points: [
      { key: 'what-it-is',    stage: 'tofu', label: 'What it is — bourbon-barrel-aged cold brew coffee (not alcohol)' },
      { key: 'brand-world',   stage: 'tofu', label: 'The brand world — heritage, old-world craft, premium feel' },
      { key: 'why-special',   stage: 'mofu', label: 'Why it’s different — 90 nights in bourbon barrels, single-origin, small batch' },
      { key: 'social-proof',  stage: 'mofu', label: 'Other people love it — real reviews from real customers' },
      { key: 'maker-cred',    stage: 'mofu', label: 'Who makes it — 131,400 gallons of experience behind every batch' },
      { key: 'drop-mechanic', stage: 'mofu', label: 'How the Friday Drop works — under 100 bottles, Fridays 9AM, gone in minutes' },
      { key: 'price',         stage: 'bofu', label: 'The price — $49 / 750ml bottle' },
      { key: 'list-gate',     stage: 'bofu', label: 'To buy you must be on the list — signup is access, not payment' },
      { key: 'whats-next',    stage: 'bofu', label: 'What happens after signup — one email, Friday 9AM CT, no spam' },
      { key: 'urgency',       stage: 'bofu', label: 'Why join right now — countdown to the next drop, limited bottles' },
    ],
    // Landing sections → points they teach. ids match the page's <section id>s
    // (what journey.js reports as section_reached). 'hero' has no tracked event —
    // everyone who lands sees it, so it counts as 100% reach.
    sections: [
      { id: 'hero',    label: 'Hero (above the fold)', always: true, covers: ['what-it-is', 'price', 'drop-mechanic', 'list-gate', 'urgency'] },
      { id: 'family',  label: 'Wilhelm story (1897)',  covers: ['brand-world', 'why-special'] },
      { id: 'reviews', label: 'Reviews',               covers: ['social-proof'] },
      { id: 'proof',   label: '131,400 gallons',       covers: ['maker-cred'] },
      { id: 'bottles', label: 'The bottle gallery',    covers: ['what-it-is', 'why-special'] },
      { id: 'join',    label: 'Final CTA',             covers: ['whats-next', 'urgency'] },
    ],
  };

  app.get('/api/admin/adfit/config', async (req, res) => {
    if (!requireAdmin(req, res)) return;
    try {
      const row = (await q(`SELECT value FROM settings WHERE key = 'adfit_config'`)).rows[0];
      res.json({ config: row?.value || ADFIT_DEFAULT, isDefault: !row });
    } catch (e) { console.error('[adfit/config]', e); res.status(500).json({ error: e.message }); }
  });

  app.put('/api/admin/adfit/config', async (req, res) => {
    if (!requireAdmin(req, res)) return;
    try {
      const c = req.body?.config;
      if (!c || !Array.isArray(c.points) || !Array.isArray(c.sections)) {
        return res.status(400).json({ error: 'config needs points[] and sections[]' });
      }
      await q(`INSERT INTO settings (key, value, updated_at) VALUES ('adfit_config', $1, now())
               ON CONFLICT (key) DO UPDATE SET value = $1, updated_at = now()`, [JSON.stringify(c)]);
      res.json({ ok: true });
    } catch (e) { console.error('[adfit/config]', e); res.status(500).json({ error: e.message }); }
  });

  app.get('/api/admin/adfit/ads', async (req, res) => {
    if (!requireAdmin(req, res)) return;
    try {
      const rows = (await q(`SELECT id, name, post_text, image_data, covers, x_url, updated_at FROM ads ORDER BY name`)).rows;
      res.json({ ads: rows });
    } catch (e) { console.error('[adfit/ads]', e); res.status(500).json({ error: e.message }); }
  });

  // Upsert by name (= the ad URL's utm_content), so re-saving an ad updates it.
  app.post('/api/admin/adfit/ads', async (req, res) => {
    if (!requireAdmin(req, res)) return;
    try {
      const name = String(req.body?.name || '').trim().slice(0, 200);
      if (!name) return res.status(400).json({ error: 'name required (should match the ad URL\'s utm_content)' });
      const postText = req.body?.post_text ? String(req.body.post_text).slice(0, 5000) : null;
      const covers = Array.isArray(req.body?.covers) ? req.body.covers.map((k) => String(k).slice(0, 60)).slice(0, 50) : [];
      // Only accept small inline images (the admin downscales before upload).
      let image = req.body?.image_data != null ? String(req.body.image_data) : undefined;
      if (image !== undefined && image !== '' && !/^data:image\/(jpeg|png|webp|gif);base64,/.test(image)) {
        return res.status(400).json({ error: 'image must be a data: URL' });
      }
      // Link to the live ad on X (optional). Tolerate a missing scheme; only
      // touch the stored value when the field is actually sent.
      const xUrlProvided = req.body?.x_url !== undefined;
      let xUrl = xUrlProvided ? String(req.body.x_url).trim().slice(0, 500) : null;
      if (xUrl) {
        if (!/^https?:\/\//i.test(xUrl)) xUrl = 'https://' + xUrl;
        if (!/^https?:\/\/\S+$/i.test(xUrl)) return res.status(400).json({ error: 'X ad link must be a URL' });
      }
      const row = (await q(
        `INSERT INTO ads (name, post_text, image_data, covers, x_url, updated_at)
         VALUES ($1,$2,$3,$4,$5,now())
         ON CONFLICT (name) DO UPDATE SET
           post_text = EXCLUDED.post_text,
           image_data = CASE WHEN $6 THEN EXCLUDED.image_data ELSE ads.image_data END,
           covers = EXCLUDED.covers,
           x_url = CASE WHEN $7 THEN EXCLUDED.x_url ELSE ads.x_url END,
           updated_at = now()
         RETURNING id`,
        [name, postText, image || null, JSON.stringify(covers), xUrl || null, image !== undefined, xUrlProvided]
      )).rows[0];
      res.json({ ok: true, id: row.id });
    } catch (e) { console.error('[adfit/ads]', e); res.status(500).json({ error: e.message }); }
  });

  app.delete('/api/admin/adfit/ads/:id', async (req, res) => {
    if (!requireAdmin(req, res)) return;
    try {
      await q(`DELETE FROM ads WHERE id = $1`, [parseInt(req.params.id, 10) || 0]);
      res.json({ ok: true });
    } catch (e) { console.error('[adfit/ads]', e); res.status(500).json({ error: e.message }); }
  });

  // Per-ad journey outcomes on /drink: sessions attributed to each utm_content
  // (same ip_hash + time-window join the Journey tab uses), with how far into the
  // page each ad's sessions actually got (section_reached) and who joined. Also
  // returns the joined-vs-bounced section reach across ALL traffic, which is what
  // "what did the best journeys see" is computed from.
  app.get('/api/admin/adfit/analysis', async (req, res) => {
    if (!requireAdmin(req, res)) return;
    try {
      const wins = windows(req);
      const wkey = String(req.query?.win || 'd30');
      const w = wins.find((x) => x.key === wkey) || wins.find((x) => x.key === 'd30');
      // One row per (ad, section-or-'__landed'): '__landed' is appended to every
      // session's section list so per-ad landed/joined totals fall out of the
      // same aggregation as per-section reach.
      const rows = (await q(
        `WITH s AS (
           SELECT session_id, MIN(created_at) started_at, MAX(created_at) ended_at,
                  BOOL_OR(event = 'subscribed') joined, MAX(ip_hash) ip_hash,
                  ARRAY_REMOVE(ARRAY_AGG(DISTINCT CASE WHEN event = 'section_reached' THEN data->>'section' END), NULL) sections
             FROM journey_events
            WHERE page = ANY($3) AND created_at >= $1 AND created_at < $2 ${EXCL_JE}
            GROUP BY session_id
         ), attr AS (
           SELECT s.joined, s.sections,
                  COALESCE(a.utm_content,
                           CASE WHEN a.utm_source IS NOT NULL THEN '(' || a.utm_source || ', untagged)'
                                ELSE '(direct / untagged)' END) AS ad
             FROM s
             LEFT JOIN LATERAL (
               SELECT utm_content, utm_source
                 FROM page_views pv
                WHERE pv.ip_hash = s.ip_hash
                  AND pv.created_at BETWEEN s.started_at - INTERVAL '2 minutes'
                                        AND s.ended_at + INTERVAL '2 minutes'
                ORDER BY (pv.utm_content IS NOT NULL) DESC, (pv.utm_source IS NOT NULL) DESC, pv.created_at ASC
                LIMIT 1
             ) a ON true
         )
         SELECT ad, sec AS section, COUNT(*)::int n, COUNT(*) FILTER (WHERE joined)::int n_joined
           FROM attr, UNNEST(sections || ARRAY['__landed']) sec
          GROUP BY ad, sec`,
        [w.from, w.to, DRINK_PAGES]
      )).rows;

      const byAd = {};
      const outcome = { joined: { landed: 0, sections: {} }, bounced: { landed: 0, sections: {} } };
      for (const r of rows) {
        const a = (byAd[r.ad] = byAd[r.ad] || { ad: r.ad, landed: 0, joined: 0, sections: {} });
        if (r.section === '__landed') {
          a.landed = r.n; a.joined = r.n_joined;
          outcome.joined.landed += r.n_joined;
          outcome.bounced.landed += r.n - r.n_joined;
        } else {
          a.sections[r.section] = { n: r.n, joined: r.n_joined };
          outcome.joined.sections[r.section] = (outcome.joined.sections[r.section] || 0) + r.n_joined;
          outcome.bounced.sections[r.section] = (outcome.bounced.sections[r.section] || 0) + (r.n - r.n_joined);
        }
      }
      const ads = Object.values(byAd).sort((x, y) => y.landed - x.landed);

      // Every utm_content seen in the window (even with zero /drink journeys) so
      // the tab can offer real ad names when registering a creative.
      const contents = (await q(
        `SELECT DISTINCT utm_content FROM page_views
          WHERE utm_content IS NOT NULL AND utm_content NOT LIKE '%{{%'
            AND created_at >= $1 AND created_at < $2 ${EXCL_PV}
          ORDER BY utm_content`, [w.from, w.to]
      )).rows.map((r) => r.utm_content);

      res.json({ window: w.key, ads, outcome, contents });
    } catch (e) { console.error('[adfit/analysis]', e); res.status(500).json({ error: e.message }); }
  });

  // ───────── orders (real money — no internal-IP exclusion) ─────────
  app.get('/api/admin/orders', async (req, res) => {
    if (!requireAdmin(req, res)) return;
    try {
      await activateDueScheduledDrops();   // reflect any auto-opened scheduled drop in the admin view
      // Optional drop filter: scope the totals + order list to one drop.
      const dropId = parseInt(req.query?.dropId, 10) || null;
      const agg = (await q(
        `SELECT COUNT(*) FILTER (WHERE status='paid')::int paid,
                COALESCE(SUM(amount_total_cents) FILTER (WHERE status='paid'),0)::bigint revenue_cents,
                COUNT(*)::int total FROM orders
          WHERE ($1::int IS NULL OR drop_id = $1)`, [dropId])).rows[0];
      const orders = (await q(
        `SELECT o.id, o.email, o.quantity, o.amount_total_cents, o.status, o.shipping_name,
                o.shipping_address, o.variant, o.created_at, o.paid_at, o.shipped_at, o.manual,
                o.refund_cents, o.tracking_number, o.tracking_numbers, o.tracking_carrier, o.ship_notified_at, d.name AS drop_name,
                -- how many distinct batches this buyer has paid for (>1 = recurring)
                (SELECT COUNT(DISTINCT p.drop_id) FROM orders p
                  WHERE p.status='paid' AND p.email IS NOT NULL
                    AND norm_email(p.email) = norm_email(o.email))::int AS buyer_drops
           FROM orders o LEFT JOIN drops d ON d.id = o.drop_id
          WHERE ($1::int IS NULL OR o.drop_id = $1)
          ORDER BY o.created_at DESC LIMIT 100`, [dropId])).rows;
      // Line items for two-bottle orders, attached per order (empty for legacy).
      const oids = orders.map((o) => o.id);
      if (oids.length) {
        const items = (await q(
          `SELECT order_id, name, unit_price_cents, quantity FROM order_items
            WHERE order_id = ANY($1) ORDER BY id`, [oids])).rows;
        const byOrder = {};
        for (const it of items) (byOrder[it.order_id] = byOrder[it.order_id] || []).push(it);
        orders.forEach((o) => { o.items = byOrder[o.id] || []; });
      }
      // Paid orders still awaiting a shipping label (drives the Pirate Ship export).
      // Scoped to the selected batch so you ship one drop at a time; global on "All".
      const unshipped = (await q(
        `SELECT COUNT(*)::int n FROM orders
          WHERE status='paid' AND shipped_at IS NULL AND ($1::int IS NULL OR drop_id = $1)`, [dropId])).rows[0].n;
      // Flag paid orders whose shipping address looks incomplete/malformed, so
      // they can be fixed BEFORE a USPS/Pirate Ship export rejects them. Heuristic
      // (can't catch a valid-format-but-wrong address), but catches the common
      // misses: no street number, missing city/state/ZIP, bad ZIP format.
      const addrIssue = (o) => {
        if (o.status !== 'paid' || o.shipped_at) return null; // only orders still to ship
        const a = o.shipping_address;
        if (!a) return 'No shipping address';
        const miss = [['line1', 'street'], ['city', 'city'], ['state', 'state'], ['postal_code', 'ZIP']]
          .find(([k]) => !String(a[k] || '').trim());
        if (miss) return 'Missing ' + miss[1];
        if (!/[0-9]/.test(String(a.line1))) return 'No street number';
        if (!/^\d{5}(-\d{4})?$/.test(String(a.postal_code).trim())) return 'Check ZIP';
        return null;
      };
      for (const o of orders) o.addressIssue = addrIssue(o);
      const addrIssues = (await q(
        `SELECT COUNT(*)::int n FROM orders o
          WHERE o.status='paid' AND o.shipped_at IS NULL AND ($1::int IS NULL OR o.drop_id = $1)
            AND ( o.shipping_address IS NULL
               OR btrim(coalesce(o.shipping_address->>'line1','')) = ''
               OR btrim(coalesce(o.shipping_address->>'city','')) = ''
               OR btrim(coalesce(o.shipping_address->>'state','')) = ''
               OR btrim(coalesce(o.shipping_address->>'postal_code','')) = ''
               OR o.shipping_address->>'line1' !~ '[0-9]'
               OR o.shipping_address->>'postal_code' !~ '^[0-9]{5}(-[0-9]{4})?$' )`, [dropId])).rows[0].n;
      // Returning customers. Scoped: how many of this batch's distinct buyers had
      // already bought an EARLIER batch (matched by email, case-insensitive).
      // Unscoped: customers who have bought 2+ different batches, ever.
      const returning = dropId
        ? (await q(
            `WITH cur AS (SELECT COALESCE(opens_at, created_at) AS t FROM drops WHERE id = $1),
                  buyers AS (SELECT DISTINCT norm_email(email) e FROM orders
                              WHERE drop_id = $1 AND status = 'paid' AND email IS NOT NULL),
                  returning_buyers AS (
                    SELECT b.e FROM buyers b
                     WHERE EXISTS (SELECT 1 FROM orders p JOIN drops pd ON pd.id = p.drop_id, cur
                                    WHERE p.status = 'paid' AND norm_email(p.email) = b.e
                                      AND p.drop_id <> $1
                                      AND COALESCE(pd.opens_at, pd.created_at) < cur.t))
             SELECT (SELECT COUNT(*)::int FROM buyers) AS buyers,
                    (SELECT COUNT(*)::int FROM returning_buyers) AS returning,
                    -- bottles this batch, total vs. from returning buyers
                    (SELECT COALESCE(SUM(quantity),0)::int FROM orders
                      WHERE drop_id = $1 AND status = 'paid' AND email IS NOT NULL) AS bottles,
                    (SELECT COALESCE(SUM(quantity),0)::int FROM orders
                      WHERE drop_id = $1 AND status = 'paid' AND email IS NOT NULL
                        AND norm_email(email) IN (SELECT e FROM returning_buyers)) AS returning_bottles`,
            [dropId])).rows[0]
        : (await q(
            `WITH returning_buyers AS (
               SELECT norm_email(email) e FROM orders
                WHERE status = 'paid' AND email IS NOT NULL
                GROUP BY 1 HAVING COUNT(DISTINCT drop_id) >= 2)
             SELECT (SELECT COUNT(DISTINCT norm_email(email))::int FROM orders
                      WHERE status = 'paid' AND email IS NOT NULL) AS buyers,
                    (SELECT COUNT(*)::int FROM returning_buyers) AS returning,
                    (SELECT COALESCE(SUM(quantity),0)::int FROM orders
                      WHERE status = 'paid' AND email IS NOT NULL) AS bottles,
                    (SELECT COALESCE(SUM(quantity),0)::int FROM orders
                      WHERE status = 'paid' AND email IS NOT NULL
                        AND norm_email(email) IN (SELECT e FROM returning_buyers)) AS returning_bottles`)).rows[0];
      // Signup-cohort breakdown for a selected batch: each paid order's buyer is
      // bucketed by WHICH batch week they first joined the list during (their
      // signup's next-opening drop). Answers "the week-of signups bought X% —
      // where did the rest come from?": e.g. Batch 62's week, Batch 61's week…
      const buyerCohorts = dropId ? (await q(
        `WITH drop_opens AS (
            -- Anchor each drop to when it ACTUALLY sold (first paid order), not the
            -- scheduled opens_at, which "go live" never updates and is often days
            -- stale — that stale value was dumping pre-drop signups into the
            -- "joined after this drop opened" bucket and inflating it.
            SELECT d.name,
                   COALESCE((SELECT MIN(o.paid_at) FROM orders o WHERE o.drop_id = d.id AND o.status = 'paid'),
                            d.opens_at, d.created_at) AS t
              FROM drops d WHERE d.status <> 'scheduled'),
          ords AS (
            SELECT o.id, norm_email(o.email) e FROM orders o
             WHERE o.drop_id = $1 AND o.status = 'paid' AND o.email IS NOT NULL),
          joined AS (
            SELECT ords.id,
                   (SELECT MIN(s.created_at) FROM subscribers s WHERE norm_email(s.email) = ords.e) AS joined_at
              FROM ords)
         SELECT CASE WHEN j.joined_at IS NULL THEN 'no signup found for their checkout email'
                     WHEN d.name IS NULL THEN 'joined after this drop opened'
                     ELSE d.name END AS cohort,
                COUNT(*)::int n
           FROM joined j
           LEFT JOIN LATERAL (
             SELECT dp.name, dp.t
               FROM drop_opens dp
              WHERE dp.t >= j.joined_at
              ORDER BY dp.t ASC LIMIT 1) d ON TRUE
          GROUP BY 1
          ORDER BY MAX(COALESCE(d.t, CASE WHEN j.joined_at IS NULL THEN '-infinity'::timestamptz
                                          ELSE 'infinity'::timestamptz END)) DESC`, [dropId])).rows : null;
      // Fresh-signup buyers: paid orders whose buyer joined the list AFTER the
      // previous drop opened (and before they bought) — i.e. this drop's email
      // blast / week-of hype converted them on their first cycle. For a drop
      // with no predecessor, any signup before the purchase counts as fresh.
      const freshSignups = (await q(
        `SELECT COUNT(*)::int AS orders,
                COUNT(*) FILTER (WHERE EXISTS (
                  SELECT 1 FROM subscribers s
                   WHERE norm_email(s.email) = norm_email(o.email)
                     AND s.created_at <= o.created_at
                     AND (prev.t IS NULL OR s.created_at > prev.t)))::int AS fresh
           FROM orders o
           JOIN drops d ON d.id = o.drop_id
           LEFT JOIN LATERAL (
             SELECT MAX(COALESCE(p.opens_at, p.created_at)) AS t
               FROM drops p
              WHERE p.status <> 'scheduled' AND p.id <> d.id
                AND COALESCE(p.opens_at, p.created_at) < COALESCE(d.opens_at, d.created_at)) prev ON true
          WHERE o.status = 'paid' AND o.email IS NOT NULL
            AND ($1::int IS NULL OR o.drop_id = $1)`, [dropId])).rows[0];
      const live = (await q(
        `SELECT id, name, price_cents, bottle_cap, status,
                (SELECT COALESCE(SUM(o.quantity),0)::int FROM orders o WHERE o.drop_id = drops.id AND o.status='paid') AS sold
           FROM drops WHERE status='live' ORDER BY opens_at DESC NULLS LAST, id DESC LIMIT 1`)).rows[0] || null;
      if (live) live.remaining = Math.max(0, live.bottle_cap - live.sold);
      // When a specific drop is selected, also return its sold/cap for the cards.
      let selected = null;
      if (dropId) {
        selected = (await q(
          `SELECT id, name, price_cents, bottle_cap, status,
                  (SELECT COALESCE(SUM(o.quantity),0)::int FROM orders o WHERE o.drop_id = drops.id AND o.status='paid') AS sold
             FROM drops WHERE id = $1`, [dropId])).rows[0] || null;
        if (selected) {
          // Two-bottle drops have a cap PER bottle (e.g. 100 + 30), and the batch
          // keeps selling past the drop-level `bottle_cap` until EACH bottle hits
          // its own cap — this is what the buy page's sellout logic actually does.
          // So for the dashboard card, sum the per-bottle caps/paid/remaining
          // instead of showing the single-bottle `bottle_cap`. Legacy (one-bottle)
          // drops have no drop_products rows and fall through to the simple cap.
          const prods = (await q(
            `SELECT id, name, bottle_cap FROM drop_products WHERE drop_id = $1 ORDER BY sort, id`, [dropId])).rows;
          if (prods.length) {
            const paidRows = (await q(
              `SELECT oi.product_id pid, COALESCE(SUM(oi.quantity),0)::int n
                 FROM order_items oi JOIN orders o ON o.id = oi.order_id
                WHERE o.drop_id = $1 AND o.status = 'paid' GROUP BY oi.product_id`, [dropId])).rows;
            const paid = Object.fromEntries(paidRows.map((x) => [x.pid, x.n]));
            selected.products = prods.map((p) => {
              const sold = paid[p.id] || 0;
              return { ...p, sold, remaining: Math.max(0, p.bottle_cap - sold) };
            });
            selected.bottle_cap = selected.products.reduce((s, p) => s + p.bottle_cap, 0);
            selected.sold = selected.products.reduce((s, p) => s + p.sold, 0);
            selected.remaining = selected.products.reduce((s, p) => s + p.remaining, 0);
          } else {
            selected.remaining = Math.max(0, selected.bottle_cap - selected.sold);
          }
        }
      }
      // Missed-drop demand signal from the sold-out page (one vote per session).
      // Scoped to the selected drop when one is chosen; votes recorded before we
      // started tagging the drop (no dropId) only show under "All drops".
      const demandRows = (await q(
        `SELECT data->>'choice' AS choice, COUNT(DISTINCT session_id)::int n
           FROM journey_events
          WHERE event = 'soldout_demand' AND data->>'choice' IS NOT NULL ${EXCL_JE}
            AND ($1::int IS NULL OR data->>'dropId' = $1::text)
            -- Ignore votes tagged to a batch that's live right now: a live drop
            -- still has bottles, so any "would've bought" on it is a stale-link
            -- artifact, not real missed demand.
            AND COALESCE(data->>'dropId','') NOT IN (SELECT id::text FROM drops WHERE status = 'live')
          GROUP BY 1`, [dropId])).rows;
      const demand = { wouldBuy: 0, justLooking: 0 };
      for (const r of demandRows) {
        if (r.choice === 'would_buy') demand.wouldBuy = r.n;
        else if (r.choice === 'just_looking') demand.justLooking = r.n;
      }
      // ── Where the bottles are going — paid orders by shipping state (checkout
      // is US-only, so state is the 2-letter code). Powers the Orders-tab map. ──
      const shipRows = (await q(
        `SELECT NULLIF(UPPER(TRIM(shipping_address->>'state')),'') AS state,
                COALESCE(SUM(quantity),0)::int AS bottles, COUNT(*)::int AS orders
           FROM orders
          WHERE status='paid' AND ($1::int IS NULL OR drop_id = $1)
          GROUP BY 1`, [dropId])).rows;
      const byState = [];
      let noState = 0, mapBottles = 0, mapStates = 0;
      for (const r of shipRows) {
        if (!r.state) { noState += r.orders; continue; }   // address not saved yet
        byState.push({ state: r.state, bottles: r.bottles, orders: r.orders });
        mapBottles += r.bottles; mapStates += 1;
      }
      const topCities = (await q(
        `SELECT INITCAP(TRIM(shipping_address->>'city')) AS city,
                NULLIF(UPPER(TRIM(shipping_address->>'state')),'') AS state,
                COALESCE(SUM(quantity),0)::int AS bottles
           FROM orders
          WHERE status='paid' AND NULLIF(TRIM(shipping_address->>'city'),'') IS NOT NULL
            AND ($1::int IS NULL OR drop_id = $1)
          GROUP BY 1,2 ORDER BY bottles DESC, city ASC LIMIT 8`, [dropId])).rows;
      const shipMap = { byState, topCities, noState, totalBottles: mapBottles, statesCount: mapStates };

      const returningOut = returning
        ? { ...returning, returningBottles: returning.returning_bottles }
        : returning;
      res.json({ paid: agg.paid, total: agg.total, revenueCents: Number(agg.revenue_cents), orders, liveDrop: live, selected, demand, unshipped, addrIssues, returning: returningOut, freshSignups, buyerCohorts, shipMap, shipCents: SHIP_CENTS });
    } catch (e) { console.error('[orders]', e); res.status(500).json({ error: e.message }); }
  });

  // Paid orders broken down by attribution source (the utm_source captured at
  // checkout — e.g. 'sms' from the /buy-sms link). Null/empty reads as 'direct'.
  // Manual/comp orders are excluded (no real purchase, no source). Scoped to a
  // drop with ?dropId, else all-time. Powers the "From SMS" card on Orders.
  app.get('/api/admin/orders/by-source', async (req, res) => {
    if (!requireAdmin(req, res)) return;
    try {
      const dropId = req.query?.dropId ? parseInt(req.query.dropId, 10) : null;
      const SRC = `CASE WHEN COALESCE(utm_source, '') = '' THEN 'direct' ELSE LOWER(utm_source) END`;
      const rows = (await q(
        `SELECT ${SRC} AS source,
                COUNT(*)::int AS orders,
                COALESCE(SUM(quantity), 0)::int AS bottles,
                COALESCE(SUM(amount_total_cents), 0) AS revenue_cents
           FROM orders
          WHERE status = 'paid' AND manual IS NOT TRUE
            AND ($1::int IS NULL OR drop_id = $1)
          GROUP BY ${SRC} ORDER BY COUNT(*) DESC`, [dropId])).rows;
      res.json({ sources: rows.map((r) => ({ source: r.source, orders: r.orders, bottles: r.bottles, revenueCents: Number(r.revenue_cents) })) });
    } catch (e) { console.error('[orders/by-source]', e); res.status(500).json({ error: e.message }); }
  });

  // Buyer attribution by ad source: paid orders, unique buyers, bottles and revenue
  // grouped by where the buyer ORIGINALLY SIGNED UP (their subscriber record's ad
  // tags), drilling source → campaign / ad set → ad. See attribution.js.
  //   ?dropId=N              one drop          (omit for every drop)
  //   ?from=YYYY-MM-DD&to=…  a date range, by when the order was paid (U.S. Central,
  //                          both days included). Can be combined with dropId.
  //   ?by=order              group by the tags on the order's own buy link instead
  //   ?daily=1               add a per-day series (for daily cost per buyer)
  // Aggregates only — no emails, names or addresses — so the bot may read it.
  // Comp/manual orders and fully refunded orders are left out; revenue is what was
  // charged (shipping included) minus any partial refund.
  // Sell-through per drop: email list size when it went out, bottles sold, paid
  // orders and bottles ÷ list as a percentage, plus whether it sold out. One row
  // per drop that has gone out, newest first. "Sold" means paid: refunded,
  // failed and abandoned orders are left out, and so are comp orders (free
  // bottles are not sales), which are reported separately as compBottles.
  // Counts only — no customer details — so the bot may read it.
  app.get('/api/admin/sellthrough', async (req, res) => {
    if (!requireAdmin(req, res)) return;
    try {
      const drops = (await q(
        `SELECT id, name, status, bottle_cap, opens_at, created_at, list_size, list_size_at, list_size_manual
           FROM drops WHERE status <> 'scheduled'`)).rows;
      const [orderAgg, productCaps] = await Promise.all([
        q(`SELECT drop_id, (manual IS TRUE) AS comp, COUNT(*)::int AS orders,
                  COALESCE(SUM(quantity), 0)::int AS bottles, MIN(COALESCE(paid_at, created_at)) AS first_paid
             FROM orders WHERE status = 'paid' AND drop_id IS NOT NULL
            GROUP BY drop_id, (manual IS TRUE)`),
        q(`SELECT drop_id, COUNT(*)::int AS n, COALESCE(SUM(bottle_cap), 0)::int AS cap FROM drop_products GROUP BY drop_id`),
      ]);
      // Signup dates are only needed to estimate drops with no saved list size.
      const subscribers = drops.some((d) => d.list_size == null)
        ? (await q(`SELECT created_at, unsubscribed_at FROM subscribers
                     WHERE archived_at IS NULL AND ip_hash NOT IN (SELECT ip_hash FROM internal_ips)`)).rows
        : [];
      const listNow = (await q(`SELECT COUNT(*)::int AS n FROM subscribers WHERE ${LIST_WHERE}`)).rows[0].n;
      res.set('Cache-Control', 'no-store');
      res.json({ listSizeNow: listNow, drops: buildSellThrough({ drops, orderAgg: orderAgg.rows, productCaps: productCaps.rows, subscribers }) });
    } catch (e) { console.error('[sellthrough]', e); res.status(500).json({ error: e.message }); }
  });

  // Correct a drop's list size by hand (e.g. from the email tool's own send
  // count). An empty value clears it, which falls back to the estimate.
  app.post('/api/admin/drops/:id/list-size', async (req, res) => {
    if (!requireAdmin(req, res)) return;
    try {
      const id = parseInt(req.params.id, 10);
      if (!(id > 0)) return res.status(400).json({ error: 'bad drop id' });
      const raw = req.body?.listSize;
      const clear = raw == null || String(raw).trim() === '';
      const n = clear ? null : Number(String(raw).replace(/,/g, '').trim());
      if (!clear && (!Number.isInteger(n) || n <= 0 || n > 10_000_000)) return res.status(400).json({ error: 'list size must be a whole number above 0' });
      const r = await q(`UPDATE drops SET list_size = $1, list_size_manual = $2 WHERE id = $3 RETURNING id`, [n, !clear, id]);
      if (!r.rows.length) return res.status(404).json({ error: 'no such drop' });
      res.json({ ok: true, listSize: n });
    } catch (e) { console.error('[drops/list-size]', e); res.status(500).json({ error: e.message }); }
  });

  // Is the database keeping up? Connection-pool state, the queries that recently
  // ran slow (or failed for want of a connection), and what the database is
  // running right now. For diagnosing "the admin is slow / HTTP 500" — read-only,
  // SQL text only (values travel separately as $1, $2 … and are not shown).
  app.get('/api/admin/diag/db', async (req, res) => {
    if (!requireAdmin(req, res)) return;
    const out = dbStats();
    try {
      // Asked on the storefront pool so it still answers when the admin pool is busy.
      out.running = (await qSite(
        `SELECT state, wait_event_type AS waiting_on,
                COALESCE(EXTRACT(EPOCH FROM (now() - query_start)), 0)::int AS seconds,
                LEFT(regexp_replace(query, '\\s+', ' ', 'g'), 160) AS sql
           FROM pg_stat_activity
          WHERE datname = current_database() AND pid <> pg_backend_pid() AND state <> 'idle'
          ORDER BY query_start NULLS LAST LIMIT 40`)).rows;
    } catch (e) { out.running = null; out.runningError = e.message; }
    res.set('Cache-Control', 'no-store');
    res.json(out);
  });

  app.get('/api/admin/orders/attribution', async (req, res) => {
    if (!requireAdmin(req, res)) return;
    try {
      const where = [`status = 'paid'`, `manual IS NOT TRUE`];
      const params = [];
      const dropId = parseInt(req.query?.dropId, 10);
      if (dropId > 0) { params.push(dropId); where.push(`drop_id = $${params.length}`); }
      const ymd = (v) => { const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(v || '')); return m ? [+m[1], +m[2], +m[3]] : null; };
      const f = ymd(req.query?.from), t = ymd(req.query?.to);
      if ((req.query?.from && !f) || (req.query?.to && !t)) return res.status(400).json({ error: 'from / to must be dates like 2026-11-28' });
      if (f) { params.push(zonedToUtc(f[0], f[1], f[2], 0, 0, 0)); where.push(`COALESCE(paid_at, created_at) >= $${params.length}`); }
      if (t) { params.push(zonedToUtc(t[0], t[1], t[2], 23, 59, 59)); where.push(`COALESCE(paid_at, created_at) <= $${params.length}`); }
      const by = req.query?.by === 'order' ? 'order' : 'signup';
      const daily = req.query?.daily === '1' || req.query?.daily === 'true';
      const orders = (await q(
        `SELECT id, email, quantity, amount_total_cents, refund_cents, paid_at, created_at,
                utm_source, utm_medium, utm_campaign, utm_content, utm_term, twclid, fbclid
           FROM orders WHERE ${where.join(' AND ')}`, params)).rows;
      const subscribers = (by === 'signup' && orders.length) ? (await q(
        `SELECT email, utm_source, utm_medium, utm_campaign, utm_content, utm_term, twclid, fbclid, created_at
           FROM subscribers`)).rows : [];
      const out = buildAttribution({ orders, subscribers, by, daily, tz: REPORT_TZ });
      res.set('Cache-Control', 'no-store');
      res.json({
        scope: { dropId: dropId > 0 ? dropId : null, from: f ? req.query.from : null, to: t ? req.query.to : null, timezone: REPORT_TZ },
        ...out,
      });
    } catch (e) { console.error('[orders/attribution]', e); res.status(500).json({ error: e.message }); }
  });

  // Fix an order's shipping address after the fact (customer emailed a
  // correction). Stripe won't let a completed payment's shipping block be
  // edited in its dashboard, so the admin's stored copy is the source of
  // truth — and the Pirate Ship export prefers it, so a correction here
  // flows straight into the next label run.
  app.post('/api/admin/orders/:id/shipping', async (req, res) => {
    if (!requireAdmin(req, res)) return;
    const id = parseInt(req.params.id, 10);
    if (!id) return res.status(400).json({ error: 'bad order id' });
    const b = req.body || {};
    const t = (v, n) => { const s = v == null ? '' : String(v).trim(); return s ? s.slice(0, n) : null; };
    const name = t(b.name, 120);
    const address = {
      line1: t(b.line1, 200), line2: t(b.line2, 200), city: t(b.city, 120),
      state: t(b.state, 40), postal_code: t(b.postal_code, 20), country: t(b.country, 2) || 'US',
    };
    if (!address.line1 || !address.city || !address.state || !address.postal_code) {
      return res.status(400).json({ error: 'address needs street, city, state and zip' });
    }
    try {
      const r = await q(
        `UPDATE orders SET shipping_address = $1, shipping_name = COALESCE($2, shipping_name)
          WHERE id = $3 RETURNING id`, [JSON.stringify(address), name, id]);
      if (!r.rows.length) return res.status(404).json({ error: 'no such order' });
      res.json({ ok: true });
    } catch (e) { console.error('[orders] shipping update', e); res.status(500).json({ error: e.message }); }
  });

  // ───────── Refunds ─────────
  // Refunds run server-side through the existing Stripe key, so neither Ben nor
  // the bot ever holds Stripe credentials. The bot can only QUEUE a refund
  // (refund-request) for Ben to approve; executing one is admin-only.

  // Parse a refund amount from the request body. Returns the cents integer, or
  // null for a FULL refund (amountCents omitted). The amount is ALWAYS in whole
  // cents (700 = $7.00), matching priceCents/amountCents everywhere else. Throws a
  // 400 with a hint if a dollars value or a mis-named field is sent — so a "$7"
  // mistake can never silently fall through to a full refund (it did once: a $7
  // request came back as the full $57 because the field name didn't match).
  const refundAmountCents = (body) => {
    const b = body || {};
    if (b.amountCents == null) {
      const stray = ['amount', 'amountDollars', 'dollars', 'amount_cents', 'refundCents', 'refund_cents', 'cents', 'refundAmount'].find((k) => b[k] != null);
      if (stray) { const e = new Error(`send the refund amount as "amountCents" in whole cents (e.g. 700 for $7.00), not "${stray}". Omit it entirely for a full refund.`); e.code = 400; throw e; }
      return null;   // full refund
    }
    if (String(b.amountCents).includes('.')) { const e = new Error('amountCents must be WHOLE cents with no decimal — send 700 for $7.00 (a dollars value like 7.00 is not accepted)'); e.code = 400; throw e; }
    const n = Number(b.amountCents);
    if (!Number.isInteger(n) || n <= 0) { const e = new Error('amountCents must be a whole number of cents greater than 0 (e.g. 700 for $7.00)'); e.code = 400; throw e; }
    return n;
  };

  // Shared executor: issue the Stripe refund, record it on the order, clear any
  // pending request, and ping the owners. amountCents null = the full remaining.
  async function doRefund(order, amountCents, who) {
    const total = order.amount_total_cents || 0;
    const already = order.refund_cents || 0;
    const remaining = total - already;
    if (remaining <= 0) { const e = new Error('order is already fully refunded'); e.code = 400; throw e; }
    const amount = amountCents == null ? remaining : amountCents;
    if (!(amount > 0)) { const e = new Error('refund amount must be positive'); e.code = 400; throw e; }
    if (amount > remaining) { const e = new Error(`can't refund more than $${(remaining / 100).toFixed(2)} left on this order`); e.code = 400; throw e; }
    const refund = await payments.refund(order.stripe_payment_intent, amount);
    const newRefunded = already + amount;
    const fully = newRefunded >= total;
    await q(
      `UPDATE orders SET refund_cents = $1, refunded_at = now(),
              status = CASE WHEN $2 THEN 'refunded' ELSE status END,
              refund_requested_cents = NULL, refund_requested_reason = NULL,
              refund_requested_at = NULL, refund_requested_by = NULL
        WHERE id = $3`, [newRefunded, fully, order.id]);
    pushToOwners({
      title: '💸 Refund issued',
      body: `$${(amount / 100).toFixed(2)} to ${order.email || 'customer'}${who ? ' (' + who + ')' : ''}`,
      url: '/admin/', tag: 'refund',
    }).catch((e) => console.warn('[refund] push failed:', e?.message || e));
    return { refundId: refund?.id || null, refundedCents: amount, fully };
  }

  const loadOrderForRefund = async (id) =>
    (await q(`SELECT id, email, amount_total_cents, stripe_payment_intent, status, refund_cents FROM orders WHERE id = $1`, [id])).rows[0];

  // Execute a refund now (admin only — the bot is NOT allowlisted for this path,
  // so the bot gate 403s it). Body: { amountCents? } (omit = full remaining).
  app.post('/api/admin/orders/:id/refund', async (req, res) => {
    if (!requireAdmin(req, res)) return;
    try {
      if (!payments.ready()) return res.status(503).json({ error: 'Stripe is not configured' });
      const id = parseInt(req.params.id, 10);
      const o = await loadOrderForRefund(id);
      if (!o) return res.status(404).json({ error: 'no such order' });
      if (!o.stripe_payment_intent) return res.status(400).json({ error: 'no Stripe charge to refund (manual/comp order)' });
      const out = await doRefund(o, refundAmountCents(req.body), 'manual');
      res.json({ ok: true, ...out });
    } catch (e) {
      if (e.code === 400) return res.status(400).json({ error: e.message });
      console.error('[refund]', e); res.status(500).json({ error: e.message || 'refund failed' });
    }
  });

  // Bot-facing: QUEUE a refund for Ben to approve. Never touches Stripe — just
  // records the request on the order and pings the owners. Body: { amountCents?,
  // reason? }. (Admin can call it too, but normally uses the direct refund.)
  app.post('/api/admin/orders/:id/refund-request', async (req, res) => {
    if (!requireAdmin(req, res)) return;
    try {
      const id = parseInt(req.params.id, 10);
      const o = await loadOrderForRefund(id);
      if (!o) return res.status(404).json({ error: 'no such order' });
      if (!o.stripe_payment_intent) return res.status(400).json({ error: 'no Stripe charge to refund (manual/comp order)' });
      if (o.status === 'refunded') return res.status(400).json({ error: 'order is already refunded' });
      const remaining = (o.amount_total_cents || 0) - (o.refund_cents || 0);
      if (remaining <= 0) return res.status(400).json({ error: 'order is already fully refunded' });
      const parsed = refundAmountCents(req.body);           // throws 400 on a dollars / mis-named amount
      const amount = parsed == null ? remaining : parsed;   // null = full remaining
      if (amount > remaining) return res.status(400).json({ error: `refund amount can't exceed the $${(remaining / 100).toFixed(2)} left on this order (send amountCents in whole cents, e.g. 700 for $7.00)` });
      const reason = req.body?.reason ? String(req.body.reason).slice(0, 300) : null;
      const by = isBot(req) ? 'bot' : 'admin';
      await q(
        `UPDATE orders SET refund_requested_cents = $1, refund_requested_reason = $2,
                refund_requested_at = now(), refund_requested_by = $3 WHERE id = $4`,
        [amount, reason, by, id]);
      pushToOwners({
        title: '🧾 Refund requested',
        body: `$${(amount / 100).toFixed(2)} for ${o.email || 'customer'}${reason ? ' — ' + reason : ''} — approve in the admin`,
        url: '/admin/', tag: 'refund-req',
      }).catch((e) => console.warn('[refund-request] push failed:', e?.message || e));
      res.json({ ok: true, requestedCents: amount });
    } catch (e) {
      if (e.code === 400) return res.status(400).json({ error: e.message });
      console.error('[refund-request]', e); res.status(500).json({ error: e.message });
    }
  });

  // Approve a queued refund → executes it (admin only). Uses the amount Ben
  // requested unless overridden in the body.
  app.post('/api/admin/orders/:id/refund-approve', async (req, res) => {
    if (!requireAdmin(req, res)) return;
    try {
      if (!payments.ready()) return res.status(503).json({ error: 'Stripe is not configured' });
      const id = parseInt(req.params.id, 10);
      const o = (await q(`SELECT id, email, amount_total_cents, stripe_payment_intent, status, refund_cents, refund_requested_cents FROM orders WHERE id = $1`, [id])).rows[0];
      if (!o) return res.status(404).json({ error: 'no such order' });
      if (o.refund_requested_cents == null) return res.status(400).json({ error: 'no pending refund request on this order' });
      if (!o.stripe_payment_intent) return res.status(400).json({ error: 'no Stripe charge to refund (manual/comp order)' });
      const override = refundAmountCents(req.body);   // throws 400 on a dollars / mis-named amount
      const amount = override != null ? override : o.refund_requested_cents;
      const out = await doRefund(o, amount, 'approved');
      res.json({ ok: true, ...out });
    } catch (e) {
      if (e.code === 400) return res.status(400).json({ error: e.message });
      console.error('[refund-approve]', e); res.status(500).json({ error: e.message || 'refund failed' });
    }
  });

  // Reject / clear a queued refund request without refunding (admin only).
  app.post('/api/admin/orders/:id/refund-reject', async (req, res) => {
    if (!requireAdmin(req, res)) return;
    try {
      const id = parseInt(req.params.id, 10);
      const r = await q(
        `UPDATE orders SET refund_requested_cents = NULL, refund_requested_reason = NULL,
                refund_requested_at = NULL, refund_requested_by = NULL
          WHERE id = $1 AND refund_requested_at IS NOT NULL RETURNING id`, [id]);
      if (!r.rows.length) return res.status(404).json({ error: 'no pending refund request on this order' });
      res.json({ ok: true });
    } catch (e) { console.error('[refund-reject]', e); res.status(500).json({ error: e.message }); }
  });

  // Pending refund requests (the bot-prepared drafts awaiting Ben's approval).
  app.get('/api/admin/refund-requests', async (req, res) => {
    if (!requireAdmin(req, res)) return;
    try {
      const rows = (await q(
        `SELECT o.id, o.email, o.amount_total_cents, o.refund_cents,
                o.refund_requested_cents, o.refund_requested_reason,
                o.refund_requested_at, o.refund_requested_by,
                COALESCE(NULLIF(btrim(o.shipping_name),''), o.email) AS who, d.name AS drop_name
           FROM orders o LEFT JOIN drops d ON d.id = o.drop_id
          WHERE o.refund_requested_at IS NOT NULL
          ORDER BY o.refund_requested_at ASC`)).rows;
      res.json({ requests: rows });
    } catch (e) { console.error('[refund-requests]', e); res.status(500).json({ error: e.message }); }
  });

  // ── Demo data (for previewing the customer Cellar) ──────────────────────────
  // Load a few sample orders onto an email so /account shows a populated
  // dashboard, and clear them again. Demo rows are marked with
  // stripe_payment_intent = 'demo_seed' so clear only ever removes these — never
  // a real order. Admin-only.
  const DEMO_MARKER = 'demo_seed';
  app.post('/api/admin/demo/seed', async (req, res) => {
    if (!requireAdmin(req, res)) return;
    const email = String(req.body?.email || '').trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ error: 'enter a valid email' });
    try {
      // Attach to real recent drops so the batch names read naturally.
      const drops = (await q(`SELECT id, name FROM drops ORDER BY created_at DESC LIMIT 3`)).rows;
      const dropId = (i) => (drops[i] ? drops[i].id : null);
      const addr = JSON.stringify({ line1: '1200 Market St', line2: 'Apt 5B', city: 'St. Louis', state: 'MO', postal_code: '63103', country: 'US' });
      const name = 'Demo Customer';
      // clear any prior demo rows first so re-seeding doesn't stack
      await q(`DELETE FROM orders WHERE LOWER(email) = $1 AND stripe_payment_intent = $2`, [email, DEMO_MARKER]);
      const rows = [
        // editable (unshipped)
        { d: 0, qty: 2, cents: 4400, paid: '5 days', shipped: null, deliv: null, tn: null, ts: null },
        // in transit
        { d: 1, qty: 1, cents: 2200, paid: '12 days', shipped: '10 days', deliv: null, tn: '9400111899223197428491', ts: 'In transit' },
        // delivered
        { d: 2, qty: 4, cents: 8800, paid: '26 days', shipped: '24 days', deliv: '21 days', tn: '9400111899223197428490', ts: 'Delivered' },
      ];
      for (const r of rows) {
        await q(
          `INSERT INTO orders (drop_id, email, quantity, amount_total_cents, status, stripe_payment_intent,
                               shipping_name, shipping_address, created_at, paid_at, shipped_at, delivered_at,
                               tracking_number, tracking_carrier, tracking_status)
           VALUES ($1,$2,$3,$4,'demo',$5,$6,$7::jsonb,
                   now() - $8::interval, now() - $8::interval,
                   CASE WHEN $9::text IS NULL THEN NULL ELSE now() - $9::interval END,
                   CASE WHEN $10::text IS NULL THEN NULL ELSE now() - $10::interval END,
                   $11,$12,$13)`,
          [dropId(r.d), email, r.qty, r.cents, DEMO_MARKER, name, addr,
           r.paid, r.shipped, r.deliv, r.tn, r.tn ? 'USPS' : null, r.ts]);
      }
      res.json({ ok: true, added: rows.length, email });
    } catch (e) { console.error('[demo/seed]', e); res.status(500).json({ error: e.message }); }
  });
  app.post('/api/admin/demo/clear', async (req, res) => {
    if (!requireAdmin(req, res)) return;
    const email = String(req.body?.email || '').trim().toLowerCase();
    if (!email) return res.status(400).json({ error: 'enter an email' });
    try {
      const r = await q(`DELETE FROM orders WHERE LOWER(email) = $1 AND stripe_payment_intent = $2`, [email, DEMO_MARKER]);
      res.json({ ok: true, removed: r.rowCount, email });
    } catch (e) { console.error('[demo/clear]', e); res.status(500).json({ error: e.message }); }
  });

  // Customer batch reviews (private — admin eyes only), newest first.
  app.get('/api/admin/reviews', async (req, res) => {
    if (!requireAdmin(req, res)) return;
    try {
      const rows = (await q(
        `SELECT r.id, r.email, r.rating, r.body, r.flavors, r.created_at, d.name AS drop_name
           FROM reviews r LEFT JOIN drops d ON d.id = r.drop_id
          ORDER BY r.created_at DESC LIMIT 300`)).rows;
      const agg = (await q(
        `SELECT COUNT(*)::int n, COALESCE(ROUND(AVG(rating)::numeric,1),0) avg FROM reviews`)).rows[0];
      res.json({ reviews: rows, count: agg.n, avg: Number(agg.avg) });
    } catch (e) { console.error('[admin/reviews]', e); res.status(500).json({ error: e.message }); }
  });

  // Manually set/clear an order's tracking number(s) — one-off fixes (a refund
  // reship, a wrong number, a hand-created label). Accepts one or several numbers
  // (comma/space separated). Editing the number resets the delivery status so the
  // tracker re-checks the new one; clearing it marks the order un-shipped again.
  app.post('/api/admin/orders/:id/tracking', async (req, res) => {
    if (!requireAdmin(req, res)) return;
    const id = parseInt(req.params.id, 10);
    if (!id) return res.status(400).json({ error: 'bad order id' });
    const carrier = req.body?.carrier ? String(req.body.carrier).trim().slice(0, 40) : 'USPS';
    const nums = String(req.body?.tracking || '')
      .split(/[\s,]+/).map((s) => s.trim().replace(/[^A-Za-z0-9]/g, '')).filter(Boolean).slice(0, 20);
    try {
      if (!nums.length) {
        const r = await q(
          `UPDATE orders SET tracking_number=NULL, tracking_numbers=NULL, tracking_carrier=NULL,
                  tracking_status=NULL, delivered_at=NULL, tracking_checked_at=NULL, shipped_at=NULL
            WHERE id=$1 RETURNING id`, [id]);
        if (!r.rows.length) return res.status(404).json({ error: 'no such order' });
        return res.json({ ok: true, cleared: true });
      }
      const list = nums.map((t) => ({ tracking: t, carrier }));
      const r = await q(
        `UPDATE orders SET tracking_number=$1, tracking_carrier=$2, tracking_numbers=$3,
                shipped_at=COALESCE(shipped_at, now()),
                tracking_status=NULL, delivered_at=NULL, tracking_checked_at=NULL
          WHERE id=$4 RETURNING id`,
        [nums[0], carrier, JSON.stringify(list), id]);
      if (!r.rows.length) return res.status(404).json({ error: 'no such order' });
      res.json({ ok: true, count: nums.length });
    } catch (e) { console.error('[orders] tracking update', e); res.status(500).json({ error: e.message }); }
  });

  // Move a paid order onto a different batch — for a past order that never
  // shipped (e.g. a bad address) so it goes out with the chosen batch. Reassigns
  // the batch and resets fulfillment (un-ships, clears any stale tracking, and
  // clears the "already notified" flag) so it re-enters that batch's unshipped
  // export and the buyer gets the fresh tracking email when it's shipped. Note:
  // this shifts the order's revenue/sold count from its old batch to the new one.
  app.post('/api/admin/orders/:id/move', async (req, res) => {
    if (!requireAdmin(req, res)) return;
    const id = parseInt(req.params.id, 10);
    const dropId = parseInt(req.body?.dropId, 10);
    if (!id) return res.status(400).json({ error: 'bad order id' });
    if (!dropId) return res.status(400).json({ error: 'a target dropId is required' });
    try {
      const drop = (await q(`SELECT id, name FROM drops WHERE id=$1`, [dropId])).rows[0];
      if (!drop) return res.status(404).json({ error: 'no such batch' });
      const ord = (await q(
        `SELECT o.id, o.status, o.email, o.shipping_name, o.drop_id,
                d.name AS from_name
           FROM orders o LEFT JOIN drops d ON d.id = o.drop_id WHERE o.id=$1`, [id])).rows[0];
      if (!ord) return res.status(404).json({ error: 'no such order' });
      if (ord.status !== 'paid') return res.status(409).json({ error: `order #${id} is ${ord.status}, not paid — only paid orders can be moved to a batch` });
      await q(
        `UPDATE orders SET drop_id=$2, shipped_at=NULL, ship_notified_at=NULL,
                tracking_number=NULL, tracking_numbers=NULL, tracking_carrier=NULL,
                tracking_status=NULL, delivered_at=NULL, tracking_checked_at=NULL
          WHERE id=$1`, [id, dropId]);
      res.json({ ok: true, orderId: id, email: ord.email, name: ord.shipping_name,
        from: ord.from_name || (ord.drop_id ? 'Batch ' + ord.drop_id : 'no batch'), to: drop.name || ('Batch ' + drop.id), toDropId: drop.id });
    } catch (e) { console.error('[orders] move', e); res.status(500).json({ error: e.message }); }
  });

  // Search paid orders by name / email / order # — powers the "move an order
  // into this batch" type-ahead so you pick the right one instead of guessing an
  // id. Returns a short list across all batches. (GET → the bot can search too.)
  app.get('/api/admin/orders/search', async (req, res) => {
    if (!requireAdmin(req, res)) return;
    try {
      const qstr = String(req.query?.q || '').trim();
      if (qstr.length < 2) return res.json({ results: [] });
      const limit = Math.min(25, Math.max(1, parseInt(req.query?.limit, 10) || 12));
      const like = '%' + qstr.replace(/[%_]/g, (m) => '\\' + m) + '%';
      const asId = /^\d+$/.test(qstr) ? parseInt(qstr, 10) : -1;
      const rows = (await q(
        `SELECT o.id, o.email, o.shipping_name, o.status, o.created_at, o.drop_id,
                (o.shipped_at IS NOT NULL) AS shipped, d.name AS drop_name
           FROM orders o LEFT JOIN drops d ON d.id = o.drop_id
          WHERE o.status = 'paid'
            AND (o.shipping_name ILIKE $1 OR o.email ILIKE $1 OR o.id = $2)
          ORDER BY o.created_at DESC
          LIMIT $3`, [like, asId, limit])).rows;
      res.json({ results: rows.map((r) => ({
        id: r.id, email: r.email, name: r.shipping_name, status: r.status,
        createdAt: r.created_at, shipped: r.shipped,
        dropId: r.drop_id, dropName: r.drop_name || (r.drop_id ? 'Batch ' + r.drop_id : '—'),
      })) });
    } catch (e) { console.error('[orders] search', e); res.status(500).json({ error: e.message }); }
  });

  // Add a manual / comp order — put someone on a batch's shipping list WITHOUT
  // charging them (no Stripe). Creates a paid order (default $0) with the given
  // recipient + bottle(s), so it flows into the USPS export, label import and
  // tracking email like any other order. Marked manual so it stays out of the
  // sales-speed race. For a two-bottle batch, pass items:[{productId, quantity}];
  // otherwise quantity is the bottle count.
  app.post('/api/admin/orders/manual', async (req, res) => {
    if (!requireAdmin(req, res)) return;
    try {
      const dropId = parseInt(req.body?.dropId, 10);
      if (!dropId) return res.status(400).json({ error: 'dropId is required' });
      const drop = (await q(`SELECT id, name FROM drops WHERE id=$1`, [dropId])).rows[0];
      if (!drop) return res.status(404).json({ error: 'no such batch' });
      const name = String(req.body?.name || '').trim().slice(0, 200);
      if (!name) return res.status(400).json({ error: 'a recipient name is required' });
      const email = req.body?.email ? String(req.body.email).trim().toLowerCase().slice(0, 254) : null;
      const a = req.body?.address || {};
      const address = {
        line1: String(a.line1 || '').trim().slice(0, 200),
        line2: String(a.line2 || '').trim().slice(0, 200),
        city: String(a.city || '').trim().slice(0, 100),
        state: String(a.state || '').trim().slice(0, 40).toUpperCase(),
        postal_code: String(a.postal_code || a.zip || '').trim().slice(0, 20),
      };
      const amountCents = Math.max(0, parseInt(req.body?.amountCents, 10) || 0);
      const note = req.body?.note ? String(req.body.note).slice(0, 500) : null;

      // Resolve the batch's bottles so items can be validated + named/priced.
      const prods = (await q(`SELECT id, name, price_cents FROM drop_products WHERE drop_id=$1`, [dropId])).rows;
      const byPid = new Map(prods.map((p) => [String(p.id), p]));
      let items = Array.isArray(req.body?.items) ? req.body.items : [];
      items = items
        .map((it) => ({ productId: parseInt(it.productId, 10), quantity: Math.max(0, parseInt(it.quantity, 10) || 0) }))
        .filter((it) => it.productId && it.quantity > 0);
      for (const it of items) {
        if (!byPid.has(String(it.productId))) return res.status(400).json({ error: `product ${it.productId} is not a bottle in this batch` });
      }
      const quantity = items.length ? items.reduce((s, it) => s + it.quantity, 0) : Math.max(1, parseInt(req.body?.quantity, 10) || 1);
      if (quantity < 1) return res.status(400).json({ error: 'at least one bottle is required' });

      const ord = (await q(
        `INSERT INTO orders (drop_id, email, quantity, amount_total_cents, currency, status,
                             shipping_name, shipping_address, paid_at, created_at, manual, note)
         VALUES ($1,$2,$3,$4,'usd','paid',$5,$6::jsonb, now(), now(), TRUE, $7) RETURNING id`,
        [dropId, email, quantity, amountCents, name, JSON.stringify(address), note])).rows[0];
      for (const it of items) {
        const p = byPid.get(String(it.productId));
        await q(`INSERT INTO order_items (order_id, product_id, name, unit_price_cents, quantity) VALUES ($1,$2,$3,$4,$5)`,
          [ord.id, it.productId, p.name, p.price_cents, it.quantity]);
      }
      res.json({ ok: true, orderId: ord.id, dropId, dropName: drop.name || ('Batch ' + drop.id), quantity, amountCents, items: items.length });
    } catch (e) { console.error('[orders] manual', e); res.status(500).json({ error: e.message }); }
  });

  // ───────── Shipping tracker: per-batch delivery overview + per-shipment list ─────────
  app.get('/api/admin/shipping', async (req, res) => {
    if (!requireAdmin(req, res)) return;
    try {
      const dropId = parseInt(req.query?.dropId, 10) || null;
      // Per-batch rollup (packages = paid orders). Every batch that has any paid order.
      const batches = (await q(
        `SELECT d.id, d.name,
                COUNT(*)::int AS paid,
                COALESCE(SUM(o.quantity),0)::int AS bottles,
                COUNT(*) FILTER (WHERE o.shipped_at IS NOT NULL)::int AS shipped,
                COUNT(*) FILTER (WHERE o.delivered_at IS NOT NULL)::int AS delivered
           FROM orders o JOIN drops d ON d.id = o.drop_id
          WHERE o.status='paid'
          GROUP BY d.id, d.name
          ORDER BY MAX(o.paid_at) DESC NULLS LAST`)).rows;
      // Per-shipment list: unshipped first, then in-transit, delivered last.
      const shipments = (await q(
        `SELECT o.id, o.shipping_name, o.email, o.quantity, o.paid_at, o.shipped_at, o.delivered_at,
                o.tracking_number, o.tracking_carrier, o.tracking_status,
                o.shipping_address->>'city' AS city, UPPER(o.shipping_address->>'state') AS state,
                d.name AS drop_name
           FROM orders o LEFT JOIN drops d ON d.id = o.drop_id
          WHERE o.status='paid' AND ($1::int IS NULL OR o.drop_id = $1)
          ORDER BY (o.shipped_at IS NOT NULL), (o.delivered_at IS NOT NULL), o.paid_at DESC
          LIMIT 1000`, [dropId])).rows;
      const lastChecked = (await q(`SELECT MAX(tracking_checked_at) t FROM orders WHERE status='paid'`)).rows[0].t;
      res.json({ deliveryEnabled: deliveryEnabled(), lastChecked, batches, shipments });
    } catch (e) { console.error('[shipping]', e); res.status(500).json({ error: e.message }); }
  });

  // Poll USPS now for pending packages and write back delivery status.
  app.post('/api/admin/shipping/refresh', async (req, res) => {
    if (!requireAdmin(req, res)) return;
    try {
      if (!deliveryEnabled()) return res.json({ enabled: false, checked: 0, delivered: 0, updated: 0 });
      const force = req.body?.force === true;
      const result = await refreshDeliveryStatuses({ limit: force ? 80 : 40, force });
      res.json(result);
    } catch (e) { console.error('[shipping/refresh]', e); res.status(500).json({ error: e.message }); }
  });

  // Diagnostic: raw USPS response + our reading of it. With no ?tracking=, it
  // pulls a real, FULL tracking number from the DB (avoids on-screen truncation).
  app.get('/api/admin/shipping/probe', async (req, res) => {
    if (!requireAdmin(req, res)) return;
    try {
      let tracking = req.query?.tracking ? String(req.query.tracking).trim() : '';
      if (!tracking) {
        tracking = (await q(
          `SELECT tracking_number FROM orders
            WHERE status='paid' AND NULLIF(tracking_number,'') IS NOT NULL
            ORDER BY shipped_at DESC NULLS LAST LIMIT 1`)).rows[0]?.tracking_number || '';
      }
      res.json({ trackingUsed: tracking, trackingLength: tracking.length, ...(await deliveryProbe(tracking)) });
    } catch (e) { console.error('[shipping/probe]', e); res.status(500).json({ error: e.message }); }
  });

  // "Test connection" — runs the probe against a real tracking number and boils
  // the result down to one plain verdict for the Shipping tab, so nobody has to
  // read raw JSON to know whether live status actually works. level drives the
  // colour: ok (green) / idle · off (amber) / err · warn (red).
  app.get('/api/admin/shipping/test', async (req, res) => {
    if (!requireAdmin(req, res)) return;
    try {
      if (!deliveryEnabled()) {
        return res.json({ level: 'off', title: 'No delivery key detected',
          detail: 'Add USPS_CLIENT_ID + USPS_CLIENT_SECRET (or EASYPOST_API_KEY) in Render and redeploy. Until then, orders still show “Shipped” with the tracking number.' });
      }
      const provider = deliveryProvider();               // 'usps' | 'easypost'
      const pName = provider === 'easypost' ? 'EasyPost' : 'USPS';
      let tracking = req.query?.tracking ? String(req.query.tracking).trim() : '';
      if (!tracking) {
        tracking = (await q(
          `SELECT tracking_number FROM orders
            WHERE status='paid' AND NULLIF(tracking_number,'') IS NOT NULL
            ORDER BY shipped_at DESC NULLS LAST LIMIT 1`)).rows[0]?.tracking_number || '';
      }
      if (!tracking) {
        return res.json({ level: 'idle', provider, title: `${pName} key detected — nothing to test yet`,
          detail: `A ${pName} key is set. Import this batch’s tracking numbers first, then test again to confirm live status flows through.` });
      }
      let p;
      try { p = await deliveryProbe(tracking); }
      catch (probeErr) {
        return res.json({ level: 'warn', provider, tracking,
          title: `Couldn’t reach ${pName}`, detail: `The request to ${pName} failed before a reply: ${probeErr?.message || probeErr}. Try again in a moment.` });
      }
      const http = p.httpStatus;
      const status = p?.parsed?.status || '';
      const ok2xx = http >= 200 && http < 300;
      // Pull the carrier's own error wording out of whatever shape it returned,
      // so the 403 sub-reason (not subscribed / not approved / wrong env) is
      // visible instead of guessed.
      const carrierMsg = (raw) => {
        if (!raw) return '';
        if (typeof raw === 'string') return raw.replace(/\s+/g, ' ').trim().slice(0, 240);
        const m = raw.error?.message || raw.error_description || raw.errorDescription || raw.message
          || (Array.isArray(raw.errors) && raw.errors[0] && (raw.errors[0].detail || raw.errors[0].message || raw.errors[0].title))
          || raw.fault?.faultstring || raw.moreInfo || '';
        return String(m || '').replace(/\s+/g, ' ').trim().slice(0, 240);
      };
      const carrier = carrierMsg(p.raw);
      if (p.tokenError) {
        return res.json({ level: 'err', provider, tracking, carrier, title: 'Credentials rejected',
          detail: `${pName} refused the client id/secret (OAuth token failed): ${p.tokenError}` });
      }
      if (ok2xx && p.parsed) {
        return res.json({ level: 'ok', provider, tracking, status,
          title: 'Connected ✓', detail: `${pName} returned live data. Latest status for the newest shipment: ${status || 'received'}.` });
      }
      if (http === 404) {
        return res.json({ level: 'ok', provider, tracking,
          title: 'Connected ✓ — no scans yet', detail: `Authentication works; ${pName} just has no tracking events for this number yet. It fills in once the package is scanned.` });
      }
      if (http === 401 || http === 403) {
        const detail = provider === 'usps'
          ? `The keys work but this app can’t read tracking. At developer.usps.com: open your app, add the Tracking (3.0) API to it, and — because USPS gates tracking — request access if it isn’t already granted. Also confirm the keys are Production, not the test/CAT sandbox.`
          : `EasyPost rejected the request (${http}). Check that EASYPOST_API_KEY is your live key and is active.`;
        return res.json({ level: 'err', provider, tracking, carrier, title: `${pName} ${http} — tracking not authorized`, detail });
      }
      const snip = carrier || (typeof p.raw === 'string' ? p.raw.slice(0, 180) : (p.raw ? JSON.stringify(p.raw).slice(0, 180) : ''));
      return res.json({ level: 'warn', provider, tracking, status, carrier,
        title: `Unexpected response${http ? ` (HTTP ${http})` : ''}`, detail: snip || `${pName} returned something we didn’t recognize.` });
    } catch (e) { console.error('[shipping/test]', e); res.status(500).json({ error: e.message }); }
  });

  // ───────── Pirate Ship export: paid orders → bulk-import CSV ─────────
  // Builds a CSV in Pirate Ship's bulk-import shape from the shipping address we
  // saved at checkout, backfilling any missing address live from Stripe. By
  // default exports only unshipped paid orders; ?scope=all re-exports everything
  // paid; ?dropId=N limits to one drop. ?lbs= overrides the per-bottle weight.
  app.get('/api/admin/orders/pirateship.csv', async (req, res) => {
    if (!requireAdmin(req, res)) return;
    try {
      const scope = String(req.query?.scope || 'unshipped');
      const dropId = parseInt(req.query?.dropId, 10);
      const lbsPerBottle = Math.max(0.1, parseFloat(req.query?.lbs) || 3);
      // ?split=1 → one box per bottle: a 2-bottle order becomes two rows, each a
      // 1-bottle label at 1-bottle weight (Ben ships doubles as two packages).
      const split = req.query?.split === '1';
      const where = ["o.status = 'paid'"];
      const params = [];
      if (scope !== 'all') where.push('o.shipped_at IS NULL');
      if (dropId > 0) { params.push(dropId); where.push(`o.drop_id = $${params.length}`); }
      const rows = (await q(
        `SELECT o.id, o.email, o.quantity, o.shipping_name, o.shipping_address, o.stripe_payment_intent,
                d.name AS drop_name
           FROM orders o LEFT JOIN drops d ON d.id = o.drop_id
          WHERE ${where.join(' AND ')} ORDER BY o.id ASC`, params)).rows;

      const esc = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
      const header = ['Name', 'Address 1', 'Address 2', 'City', 'State', 'Zip', 'Country',
                      'Phone', 'Email', 'Weight (lbs)', 'Order ID', 'Quantity', 'Drop'];
      const lines = [header.join(',')];

      for (const r of rows) {
        let addr = r.shipping_address || null;
        let name = r.shipping_name || null;
        let phone = null;
        // Backfill any missing address straight from Stripe so no row is blank.
        if ((!addr || !addr.line1 || !name) && r.stripe_payment_intent) {
          const s = await getShippingFromStripe(r.stripe_payment_intent);
          if (s) { addr = (addr && addr.line1) ? addr : (s.address || addr); name = name || s.name; phone = s.phone || phone; }
        }
        addr = addr || {};
        const qty = r.quantity || 1;
        const boxes = split ? qty : 1;
        const perBox = split ? 1 : qty;
        const weight = (perBox * lbsPerBottle).toFixed(2);
        for (let b = 0; b < boxes; b++) {
          lines.push([
            name, addr.line1, addr.line2, addr.city, addr.state, addr.postal_code, addr.country || 'US',
            phone, r.email, weight, r.id, perBox, r.drop_name,
          ].map(esc).join(','));
        }
      }

      res.setHeader('Content-Type', 'text/csv');
      res.setHeader('Content-Disposition', 'attachment; filename="wilhelm-pirateship.csv"');
      res.send(lines.join('\n'));
    } catch (e) { console.error('[pirateship]', e); res.status(500).json({ error: e.message }); }
  });

  // ── Parcel dimensions for the USPS export ───────────────────────────────────
  // USPS bills a postage adjustment when a label is bought with no dimensions, so
  // every parcel row carries Length / Width / Height in whole inches, chosen by
  // how many shipper boxes are in that parcel. Editable in the admin (Shipping
  // tab) so a new box or mailer size needs no deploy. Stored as settings.usps_dims
  // = { one:[L,W,H], two:[L,W,H] }.
  const USPS_DIMS_DEFAULT = { one: [14, 6, 6], two: [14, 12, 6] };
  const cleanDims = (v) => {
    if (!Array.isArray(v) || v.length !== 3) return null;
    const out = v.map((x) => (typeof x === 'number' || /^\d+$/.test(String(x).trim()) ? Number(x) : NaN));
    return out.every((n) => Number.isInteger(n) && n >= 1 && n <= 108) ? out : null;
  };
  async function uspsDims() {
    try {
      const v = (await q(`SELECT value FROM settings WHERE key = 'usps_dims'`)).rows[0]?.value || {};
      return { one: cleanDims(v.one) || USPS_DIMS_DEFAULT.one, two: cleanDims(v.two) || USPS_DIMS_DEFAULT.two };
    } catch (e) { return USPS_DIMS_DEFAULT; }   // never let a settings hiccup block label printing
  }
  // [L, W, H] for a parcel holding `boxes` shipper boxes, or null when there is no
  // agreed size for that count (3+ boxes on one label) — those rows stay blank.
  const dimsForBoxes = (dims, boxes) => (boxes === 1 ? dims.one : boxes === 2 ? dims.two : null);
  const setRowDims = (row, d) => { if (d) { row['Length'] = String(d[0]); row['Width'] = String(d[1]); row['Height'] = String(d[2]); } };

  app.get('/api/admin/settings/usps-dims', async (req, res) => {
    if (!requireAdmin(req, res)) return;
    try { res.json({ dims: await uspsDims(), defaults: USPS_DIMS_DEFAULT }); }
    catch (e) { console.error('[usps-dims]', e); res.status(500).json({ error: e.message }); }
  });
  app.post('/api/admin/settings/usps-dims', async (req, res) => {
    if (!requireAdmin(req, res)) return;
    try {
      const one = cleanDims(req.body?.one), two = cleanDims(req.body?.two);
      if (!one || !two) return res.status(400).json({ error: 'Each size needs length, width and height as whole inches (1–108).' });
      await q(`INSERT INTO settings (key, value, updated_at) VALUES ('usps_dims', $1, now())
               ON CONFLICT (key) DO UPDATE SET value = $1, updated_at = now()`, [JSON.stringify({ one, two })]);
      res.json({ ok: true, dims: { one, two } });
    } catch (e) { console.error('[usps-dims/save]', e); res.status(500).json({ error: e.message }); }
  });

  // USPS Click-N-Ship bulk import. Same options as the Pirate Ship export
  // (?scope=all, ?dropId=N, ?split=1, ?lbs=, plus ?service=) but emits USPS's
  // exact bulk-file header and maps each order into the Recipient + Package
  // fields. Sender fields are left blank so Click-N-Ship uses the account's
  // saved return address. Domestic US only.
  const USPS_HEADER = [
    'Reference ID', 'Reference ID 2', 'Shipping Date', 'Item Description', 'Item Quantity',
    'Item Weight (lb)', 'Item Weight (oz)', 'Item Value', 'HS Tariff #', 'Country of Origin',
    'Sender First Name', 'Sender Middle Initial', 'Sender Last Name', 'Sender Company/Org Name',
    'Sender Address Line 1', 'Sender Address Line 2', 'Sender Address Line 3', 'Sender Address Town/City',
    'Sender State', 'Sender Country', 'Sender ZIP Code', 'Sender Urbanization Code', 'Ship From Another ZIP Code',
    'Sender Email', 'Sender Cell Phone', 'Recipient Country', 'Recipient First Name', 'Recipient Middle Initial',
    'Recipient Last Name', 'Recipient Company/Org Name', 'Recipient Address Line 1', 'Recipient Address Line 2',
    'Recipient Address Line 3', 'Recipient Address Town/City', 'Recipient Province', 'Recipient State',
    'Recipient ZIP Code', 'Recipient Urbanization Code', 'Recipient Phone', 'Recipient Email', 'Service Type',
    'Package Type', 'Package Weight (lb)', 'Package Weight (oz)', 'Length', 'Width', 'Height', 'Girth',
    'Insured Value', 'Contents', 'Contents Description', 'Package Comments', 'Customs Form Reference #',
    'License #', 'Certificate #', 'Invoice #', 'Customs Form Reference # Type', 'HAZMAT Type',
    'Live Animals and Perishable Goods Indicator',
  ];
  app.get('/api/admin/orders/usps.csv', async (req, res) => {
    if (!requireAdmin(req, res)) return;
    try {
      const scope = String(req.query?.scope || 'unshipped');
      const dropId = parseInt(req.query?.dropId, 10);
      const lbsPerBottle = Math.max(0.1, parseFloat(req.query?.lbs) || 3);
      // productId = export ONE bottle of a two-bottle batch, so each bottle type
      // can be imported into USPS as its own file. It implies per-bottle rows.
      const productId = parseInt(req.query?.productId, 10) || null;
      const split = req.query?.split === '1' || !!productId;
      const packPoly = req.query?.pack === 'poly';   // 2 boxes per poly mailer, one label per mailer
      const service = req.query?.service ? String(req.query.service).slice(0, 60) : 'USPS Ground Advantage';
      const pkgType = req.query?.package ? String(req.query.package).slice(0, 40) : 'Custom Packaging';
      const dims = await uspsDims();   // Length/Width/Height per parcel, by box count
      // Return address — USPS's bulk file requires the sender in-file (it doesn't
      // pull from the account). Env overrides let it change without a deploy.
      const SENDER = {
        company: process.env.SENDER_COMPANY || 'Wilhelm Cold Brew',
        line1: process.env.SENDER_ADDR1 || '400 Landmarks Blvd',
        line2: process.env.SENDER_ADDR2 || '',
        city: process.env.SENDER_CITY || 'Alton',
        state: (process.env.SENDER_STATE || 'IL').toUpperCase(),
        zip: process.env.SENDER_ZIP || '62002',
        email: process.env.SENDER_EMAIL || 'ben@wilhelmcoldbrew.com',
        phone: (process.env.SENDER_PHONE || '').replace(/\D/g, ''),
      };
      const where = ["o.status = 'paid'"];
      const params = [];
      if (scope !== 'all') where.push('o.shipped_at IS NULL');
      if (dropId > 0) { params.push(dropId); where.push(`o.drop_id = $${params.length}`); }
      const rows = (await q(
        `SELECT o.id, o.drop_id, o.email, o.quantity, o.shipping_name, o.shipping_address, o.stripe_payment_intent,
                o.note, o.created_at, d.name AS drop_name
           FROM orders o LEFT JOIN drops d ON d.id = o.drop_id
          WHERE ${where.join(' AND ')} ORDER BY o.created_at ASC, o.id ASC`, params)).rows;

      // ── "2 boxes per poly mailer": one postage label per PACKAGE ──────────────
      // Each bottle ships in its own box; boxes pair two-to-a-poly-mailer (rule A:
      // same bottle first, then mix the leftovers), so a 5-bottle order = 2 poly
      // mailers + 1 single box = 3 labels, not 5. Each label is weighted by its box
      // count (2 boxes = 2×lbs) and prints what's inside; all poly mailers sort
      // ahead of the singles, and packing-mailers.html prints in the same order.
      if (packPoly) {
        const esc = (v) => { const s = String(v ?? ''); return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
        const lines = [USPS_HEADER.join(',')];
        const items = (await q(
          `SELECT oi.order_id, COALESCE(NULLIF(btrim(oi.name),''), p.name, 'Bottle') AS bottle,
                  oi.quantity AS qty, COALESCE(p.sort, 0) AS sort
             FROM order_items oi JOIN orders o ON o.id = oi.order_id
             LEFT JOIN drop_products p ON p.id = oi.product_id
            WHERE ${where.join(' AND ')} AND oi.quantity > 0`, params)).rows;
        const boxesByOrder = new Map();
        for (const it of items) {
          const k = String(it.order_id);
          if (!boxesByOrder.has(k)) boxesByOrder.set(k, []);
          for (let b = 0; b < (it.qty || 0); b++) boxesByOrder.get(k).push({ bottle: it.bottle, sort: it.sort || 0 });
        }
        const recip = new Map();
        const ordersForPkg = [];
        for (const r of rows) {
          let addr = r.shipping_address || null, name = r.shipping_name || null, phone = null;
          if ((!addr || !addr.line1 || !name) && r.stripe_payment_intent) {
            const s = await getShippingFromStripe(r.stripe_payment_intent);
            if (s) { addr = (addr && addr.line1) ? addr : (s.address || addr); name = name || s.name; phone = s.phone || phone; }
          }
          addr = addr || {};
          const toks = String(name || '').trim().split(/\s+/).filter(Boolean);
          const first = toks.length >= 2 ? toks[0] : (toks[0] || '');
          const last = toks.length >= 2 ? toks.slice(1).join(' ') : (toks[0] || '');
          recip.set(String(r.id), { r, addr, first, last, phone });
          let boxes = boxesByOrder.get(String(r.id));
          if (!boxes || !boxes.length) {
            boxes = [];
            for (let b = 0; b < (r.quantity || 1); b++) boxes.push({ bottle: r.drop_name || '', sort: -1 });
          }
          ordersForPkg.push({ id: r.id, created_at: r.created_at, boxes });
        }
        for (const pkg of orderPackages(ordersForPkg)) {
          const rc = recip.get(String(pkg.orderId)); if (!rc) continue;
          const { r, addr, first, last, phone } = rc;
          let wl = Math.floor(pkg.boxCount * lbsPerBottle);
          let wo = Math.round((pkg.boxCount * lbsPerBottle - wl) * 16);
          if (wo >= 16) { wl += 1; wo -= 16; }
          const row = Object.fromEntries(USPS_HEADER.map((h) => [h, '']));
          row['Reference ID'] = pkg.ref;
          // Under-barcode line = what's actually in this mailer (or the note's
          // "ship X instead"), so the box packs without a lookup.
          row['Reference ID 2'] = ref2Label(r.drop_name, r.drop_id, pkg.bottles, r.note);
          row['Sender Company/Org Name'] = SENDER.company;
          row['Sender Address Line 1'] = SENDER.line1;
          row['Sender Address Line 2'] = SENDER.line2;
          row['Sender Address Town/City'] = SENDER.city;
          row['Sender State'] = SENDER.state;
          row['Sender Country'] = 'US';
          row['Sender ZIP Code'] = SENDER.zip;
          row['Sender Email'] = SENDER.email;
          row['Sender Cell Phone'] = SENDER.phone;
          row['Recipient Country'] = 'US';
          row['Recipient First Name'] = first;
          row['Recipient Last Name'] = last;
          row['Recipient Address Line 1'] = addr.line1 || '';
          row['Recipient Address Line 2'] = addr.line2 || '';
          row['Recipient Address Town/City'] = addr.city || '';
          row['Recipient State'] = String(addr.state || '').toUpperCase();
          row['Recipient ZIP Code'] = addr.postal_code || '';
          row['Recipient Phone'] = phone || '';
          row['Recipient Email'] = r.email || '';
          row['Service Type'] = service;
          row['Package Type'] = pkgType;
          row['Package Weight (lb)'] = String(wl);
          row['Package Weight (oz)'] = String(wo);
          setRowDims(row, dimsForBoxes(dims, pkg.boxCount));   // 2 boxes side by side in a mailer, or 1 single
          row['Package Comments'] = pkg.comment;
          lines.push(USPS_HEADER.map((h) => esc(row[h])).join(','));
        }
        res.setHeader('Content-Type', 'text/csv');
        res.setHeader('Content-Disposition', 'attachment; filename="wilhelm-usps-poly.csv"');
        return res.send(lines.join('\n'));
      }

      // When "one box per bottle" (split) is on, a two-bottle batch should come
      // out of the file grouped by bottle: every box of one bottle first, then
      // every box of the next, each group in purchase order — so the printed
      // USPS PDF is all of one bottle's labels, then all of the other's. We read
      // the per-bottle line items to know which bottle each box is, and sort by
      // the product's admin order (drop_products.sort), then bottle name, then
      // the order's purchase time. Orders with no line items (legacy
      // single-bottle drops) fall back to the flat quantity-based rows, and a
      // non-split export keeps its plain purchase order unchanged.
      const itemsByOrder = new Map(); // order_id -> [{ bottle, qty, sort }]
      if (split && rows.length) {
        // Same scope as the orders above (reuse the WHERE/params by joining the
        // order row), so this only pulls line items for orders in the export.
        // With productId set, restrict to that one bottle.
        const iparams = params.slice();
        let pfilter = '';
        if (productId) { iparams.push(productId); pfilter = ` AND oi.product_id = $${iparams.length}`; }
        const items = (await q(
          `SELECT oi.order_id,
                  COALESCE(NULLIF(btrim(oi.name),''), p.name, 'Bottle') AS bottle,
                  oi.quantity AS qty, COALESCE(p.sort, 0) AS sort
             FROM order_items oi
             JOIN orders o ON o.id = oi.order_id
             LEFT JOIN drop_products p ON p.id = oi.product_id
            WHERE ${where.join(' AND ')} AND oi.quantity > 0${pfilter}`, iparams)).rows;
        for (const it of items) {
          const key = String(it.order_id);
          if (!itemsByOrder.has(key)) itemsByOrder.set(key, []);
          itemsByOrder.get(key).push(it);
        }
      }

      // For one-label-per-order mode, the under-barcode line lists the WHOLE
      // order's bottles, so pull each order's items here (split mode instead uses
      // the single bottle already tagged on each box).
      const fullByOrder = new Map();
      if (!split && rows.length) {
        const fi = (await q(
          `SELECT oi.order_id, COALESCE(NULLIF(btrim(oi.name),''), p.name, 'Bottle') AS bottle, oi.quantity AS qty
             FROM order_items oi JOIN orders o ON o.id = oi.order_id
             LEFT JOIN drop_products p ON p.id = oi.product_id
            WHERE ${where.join(' AND ')} AND oi.quantity > 0`, params)).rows;
        for (const it of fi) {
          const k = String(it.order_id);
          if (!fullByOrder.has(k)) fullByOrder.set(k, []);
          for (let b = 0; b < (it.qty || 0); b++) fullByOrder.get(k).push(it.bottle);
        }
      }

      // Minimal CSV quoting — USPS's importer wants bare values (their own
      // template rows are unquoted); only quote a field that actually needs it.
      const esc = (v) => { const s = String(v ?? ''); return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
      const lines = [USPS_HEADER.join(',')]; // header names carry no commas → raw is exact + valid

      // Expand every order into its boxes first, tagging each with the bottle it
      // holds, then (for split) sort the whole file by bottle so same-bottle
      // labels print together. A stable sort keeps purchase order within a group.
      const boxesOut = [];
      let seq = 0;
      for (const r of rows) {
        let addr = r.shipping_address || null;
        let name = r.shipping_name || null;
        let phone = null;
        if ((!addr || !addr.line1 || !name) && r.stripe_payment_intent) {
          const s = await getShippingFromStripe(r.stripe_payment_intent);
          if (s) { addr = (addr && addr.line1) ? addr : (s.address || addr); name = name || s.name; phone = s.phone || phone; }
        }
        addr = addr || {};
        const toks = String(name || '').trim().split(/\s+/).filter(Boolean);
        // USPS's bulk import rejects a recipient with a blank first OR last name,
        // so a one-word name (e.g. "CJ") is duplicated into both fields ("CJ CJ")
        // to get through. Two-plus words split first / rest as usual.
        const first = toks.length >= 2 ? toks[0] : (toks[0] || '');
        const last = toks.length >= 2 ? toks.slice(1).join(' ') : (toks[0] || '');
        const common = { r, addr, first, last, phone, seq: seq++ };
        const items = split ? itemsByOrder.get(String(r.id)) : null;
        if (items && items.length) {
          // One box per bottle, tagged with that bottle's name and sort order.
          for (const it of items) {
            for (let b = 0; b < (it.qty || 0); b++) {
              boxesOut.push({ ...common, bottle: it.bottle, sort: it.sort || 0, perBox: 1 });
            }
          }
        } else if (productId) {
          // Per-bottle export: this order has no box of the requested bottle → skip it.
          continue;
        } else {
          const qty = r.quantity || 1;
          const boxes = split ? qty : 1;
          const perBox = split ? 1 : qty;
          for (let b = 0; b < boxes; b++) {
            boxesOut.push({ ...common, bottle: r.drop_name || '', sort: -1, perBox });
          }
        }
      }
      if (split) {
        boxesOut.sort((a, b) =>
          (a.sort - b.sort) ||
          String(a.bottle).localeCompare(String(b.bottle)) ||
          (a.seq - b.seq));
      }

      for (const box of boxesOut) {
        const { r, addr, first, last, phone, perBox } = box;
        let wl = Math.floor(perBox * lbsPerBottle);
        let wo = Math.round((perBox * lbsPerBottle - wl) * 16);
        if (wo >= 16) { wl += 1; wo -= 16; }
        {
          const row = Object.fromEntries(USPS_HEADER.map((h) => [h, '']));
          row['Reference ID'] = 'WCB-' + r.id;
          // Under-barcode line = what's actually in this box (or the note's "ship X
          // instead"): one bottle per box when split, else the whole order.
          row['Reference ID 2'] = ref2Label(r.drop_name, r.drop_id,
            split ? [box.bottle] : (fullByOrder.get(String(r.id)) || Array.from({ length: r.quantity || 1 }, () => r.drop_name || 'Bottle')),
            r.note);
          // Sender / return address (required in USPS's bulk file). Company alone
          // satisfies the name requirement.
          row['Sender Company/Org Name'] = SENDER.company;
          row['Sender Address Line 1'] = SENDER.line1;
          row['Sender Address Line 2'] = SENDER.line2;
          row['Sender Address Town/City'] = SENDER.city;
          row['Sender State'] = SENDER.state;
          row['Sender Country'] = 'US';
          row['Sender ZIP Code'] = SENDER.zip;
          row['Sender Email'] = SENDER.email;
          row['Sender Cell Phone'] = SENDER.phone;
          // Domestic package — DON'T itemize. Leaving the Item/customs fields
          // blank means USPS reads the weight from Package Weight (below) and
          // never asks for a customs Country of Origin. Country codes are the
          // 2-letter form per USPS's file spec.
          row['Recipient Country'] = 'US';
          row['Recipient First Name'] = first;
          row['Recipient Last Name'] = last;
          row['Recipient Address Line 1'] = addr.line1 || '';
          row['Recipient Address Line 2'] = addr.line2 || '';
          row['Recipient Address Town/City'] = addr.city || '';
          row['Recipient State'] = String(addr.state || '').toUpperCase();
          row['Recipient ZIP Code'] = addr.postal_code || '';
          row['Recipient Phone'] = phone || '';
          row['Recipient Email'] = r.email || '';
          row['Service Type'] = service;
          row['Package Type'] = pkgType;
          row['Package Weight (lb)'] = String(wl);
          row['Package Weight (oz)'] = String(wo);
          // perBox = bottles (one shipper box each) on this label: 1 when split,
          // the whole order's quantity otherwise.
          setRowDims(row, dimsForBoxes(dims, perBox));
          // The bottle this box holds — the product name on a split two-bottle
          // export, the batch name otherwise — so the printed label identifies it.
          row['Package Comments'] = box.bottle || r.drop_name || '';
          lines.push(USPS_HEADER.map((h) => esc(row[h])).join(','));
        }
      }

      // Name per-bottle files distinctly so two batch exports don't overwrite.
      let fname = 'wilhelm-usps.csv';
      if (productId) {
        const slug = String(boxesOut[0]?.bottle || ('bottle-' + productId))
          .toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || ('bottle-' + productId);
        fname = `wilhelm-usps-${slug}.csv`;
      }
      res.setHeader('Content-Type', 'text/csv');
      res.setHeader('Content-Disposition', `attachment; filename="${fname}"`);
      res.send(lines.join('\n'));
    } catch (e) { console.error('[usps-export]', e); res.status(500).json({ error: e.message }); }
  });

  // ───────── Batch speed leaderboard ─────────
  // How fast each batch sold — a friendly competition between drops. The "start
  // line" is the batch's FIRST paid sale (we don't reliably stamp go-live), so
  // every bucket is measured from there: bottles sold within the first
  // 10/20/30/45/60 minutes, and minutes to reach the cap (sellout). Records are
  // the batch holding each title, so the UI can celebrate a new best.
  app.get('/api/admin/orders/speed', async (req, res) => {
    if (!requireAdmin(req, res)) return;
    try {
      const rows = (await q(
        `SELECT o.drop_id, COALESCE(o.paid_at, o.created_at) AS t, o.quantity,
                d.name AS drop_name, d.bottle_cap, d.status
           FROM orders o JOIN drops d ON d.id = o.drop_id
          WHERE o.status = 'paid' AND o.manual IS NOT TRUE
          ORDER BY o.drop_id ASC, t ASC`)).rows;
      const THRESH = [10, 20, 30, 45, 60]; // minutes from first sale
      const byDrop = new Map();
      for (const r of rows) {
        if (!byDrop.has(r.drop_id)) byDrop.set(r.drop_id, {
          id: r.drop_id, name: r.drop_name, cap: r.bottle_cap || 0, status: r.status, sales: [],
        });
        byDrop.get(r.drop_id).sales.push({ t: new Date(r.t).getTime(), qty: r.quantity || 1 });
      }
      const batches = [];
      for (const d of byDrop.values()) {
        d.sales.sort((a, b) => a.t - b.t);
        const t0 = d.sales[0].t;
        const sold = d.sales.reduce((s, x) => s + x.qty, 0);
        const buckets = {};
        for (const m of THRESH) {
          const cut = t0 + m * 60000;
          buckets[m] = d.sales.reduce((s, x) => s + (x.t <= cut ? x.qty : 0), 0);
        }
        // Minutes from first sale to the sale that reached the cap.
        let selloutMin = null;
        if (d.cap > 0 && sold >= d.cap) {
          let run = 0;
          for (const x of d.sales) { run += x.qty; if (run >= d.cap) { selloutMin = (x.t - t0) / 60000; break; } }
        }
        batches.push({ id: d.id, name: d.name, cap: d.cap, status: d.status, sold, firstSale: new Date(t0).toISOString(), buckets, selloutMin });
      }
      batches.sort((a, b) => b.id - a.id); // newest batch first
      const bestMax = (val) => {
        let top = null;
        for (const b of batches) { const v = val(b); if (v == null) continue; if (!top || v > top.value) top = { id: b.id, name: b.name, value: v }; }
        return top;
      };
      const records = {
        m10: bestMax((b) => b.buckets[10]),
        m20: bestMax((b) => b.buckets[20]),
        m30: bestMax((b) => b.buckets[30]),
        m45: bestMax((b) => b.buckets[45]),
        m60: bestMax((b) => b.buckets[60]),
        fastestSellout: (() => {
          let top = null;
          for (const b of batches) { if (b.selloutMin == null) continue; if (!top || b.selloutMin < top.value) top = { id: b.id, name: b.name, value: b.selloutMin }; }
          return top;
        })(),
      };
      res.json({ thresholds: THRESH, batches, records });
    } catch (e) { console.error('[orders/speed]', e); res.status(500).json({ error: e.message }); }
  });

  // ───────── Packing list (by bottle) ─────────
  // A clear, printable "who gets which bottle" sheet for a two-bottle drop.
  // Groups every paid order by the bottle it contains (from order_items), so a
  // customer who bought both bottles appears once under EACH list — exactly what
  // you need to pack and hand off the right bottles. Falls back to a single list
  // for a legacy one-bottle drop. ?scope=unshipped (default all) limits to orders
  // still to ship. Returned as a self-contained printable HTML page.
  app.get('/api/admin/orders/packing.html', async (req, res) => {
    if (!requireAdmin(req, res)) return;
    try {
      const dropId = parseInt(req.query?.dropId, 10) || null;
      const unshippedOnly = String(req.query?.scope || 'all') === 'unshipped';
      const params = [];
      const where = ["o.status = 'paid'"];
      if (dropId) { params.push(dropId); where.push(`o.drop_id = $${params.length}`); }
      if (unshippedOnly) where.push('o.shipped_at IS NULL');

      const drop = dropId
        ? (await q(`SELECT id, name FROM drops WHERE id = $1`, [dropId])).rows[0]
        : null;
      const dropLabel = drop ? (drop.name || ('Batch № ' + drop.id)) : 'All batches';

      // Per-bottle lines from order_items, joined to the order for name/address.
      const itemRows = (await q(
        `SELECT oi.product_id, oi.name AS bottle, oi.quantity AS qty,
                o.id AS order_id,
                COALESCE(NULLIF(btrim(o.shipping_name),''), o.email) AS who,
                o.email,
                INITCAP(NULLIF(btrim(o.shipping_address->>'city'),'')) AS city,
                UPPER(NULLIF(btrim(o.shipping_address->>'state'),'')) AS state,
                (o.shipped_at IS NOT NULL) AS shipped
           FROM order_items oi JOIN orders o ON o.id = oi.order_id
          WHERE ${where.join(' AND ')} AND oi.quantity > 0
          ORDER BY oi.name ASC, LOWER(COALESCE(o.shipping_name, o.email)) ASC`, params)).rows;

      // Legacy one-bottle orders (no line items) — list them under the batch name.
      const legacyRows = (await q(
        `SELECT o.id AS order_id, o.quantity AS qty,
                COALESCE(NULLIF(btrim(o.shipping_name),''), o.email) AS who,
                o.email,
                INITCAP(NULLIF(btrim(o.shipping_address->>'city'),'')) AS city,
                UPPER(NULLIF(btrim(o.shipping_address->>'state'),'')) AS state,
                (o.shipped_at IS NOT NULL) AS shipped,
                d.name AS drop_name
           FROM orders o LEFT JOIN drops d ON d.id = o.drop_id
          WHERE ${where.join(' AND ')}
            AND NOT EXISTS (SELECT 1 FROM order_items x WHERE x.order_id = o.id)
          ORDER BY LOWER(COALESCE(o.shipping_name, o.email)) ASC`, params)).rows;

      // Group into { bottleName: [buyers] }, preserving alphabetical buyer order.
      const groups = new Map();
      const add = (bottle, r) => {
        if (!groups.has(bottle)) groups.set(bottle, []);
        groups.get(bottle).push(r);
      };
      for (const r of itemRows) add(r.bottle || 'Bottle', r);
      for (const r of legacyRows) add(r.drop_name || dropLabel, r);

      const esc = (s) => String(s == null ? '' : s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
      const place = (r) => [r.city, r.state].filter(Boolean).join(', ');
      const stamp = new Intl.DateTimeFormat('en-US', {
        timeZone: 'America/Chicago', dateStyle: 'medium', timeStyle: 'short',
      }).format(new Date());

      let sections = '';
      let grandBottles = 0;
      for (const [bottle, buyers] of groups) {
        const bottleCount = buyers.reduce((s, b) => s + (b.qty || 0), 0);
        grandBottles += bottleCount;
        const rows = buyers.map((b, i) => `
          <tr class="${b.shipped ? 'shipped' : ''}">
            <td class="chk">☐</td>
            <td class="n">${i + 1}</td>
            <td class="who">${esc(b.who)}${b.shipped ? ' <span class="tag">shipped</span>' : ''}</td>
            <td class="qty">${b.qty}</td>
            <td class="place">${esc(place(b))}</td>
            <td class="ord">#${b.order_id}</td>
          </tr>`).join('');
        sections += `
          <section class="bottle">
            <h2>${esc(bottle)} <span class="sum">${buyers.length} order${buyers.length === 1 ? '' : 's'} · ${bottleCount} bottle${bottleCount === 1 ? '' : 's'}</span></h2>
            <table>
              <thead><tr><th class="chk"></th><th class="n">#</th><th>Name</th><th class="qty">Qty</th><th>City</th><th>Order</th></tr></thead>
              <tbody>${rows || '<tr><td colspan="6" class="empty">No orders.</td></tr>'}</tbody>
            </table>
          </section>`;
      }
      if (!groups.size) sections = '<p class="empty">No paid orders' + (unshippedOnly ? ' left to ship' : '') + ' for this batch yet.</p>';

      const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"/>
<meta name="viewport" content="width=device-width, initial-scale=1"/>
<title>Packing list — ${esc(dropLabel)}</title>
<style>
  *{box-sizing:border-box}
  body{font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;
    color:#1c1a17;background:#f6f4ef;margin:0;padding:24px 20px 60px;-webkit-print-color-adjust:exact;print-color-adjust:exact}
  .wrap{max-width:760px;margin:0 auto}
  .top{display:flex;align-items:baseline;justify-content:space-between;gap:12px;flex-wrap:wrap;margin-bottom:4px}
  h1{font-size:22px;margin:0}
  .meta{color:#6b665e;font-size:12px}
  .note{background:#fff6da;border:1px solid #e6cf7a;border-radius:8px;padding:9px 12px;font-size:13px;color:#5a4a12;margin:12px 0 18px}
  .actions{margin:10px 0 4px}
  button{font:inherit;font-size:13px;padding:8px 16px;border:1px solid #b9832a;background:#e8c24a;color:#231a05;border-radius:8px;cursor:pointer}
  section.bottle{margin:0 0 26px;break-inside:avoid}
  h2{font-size:17px;margin:18px 0 8px;padding-bottom:6px;border-bottom:2px solid #231a05;display:flex;align-items:baseline;justify-content:space-between;gap:10px}
  h2 .sum{font-size:12px;font-weight:500;color:#6b665e}
  table{width:100%;border-collapse:collapse;font-size:14px}
  th,td{text-align:left;padding:7px 8px;border-bottom:1px solid #e2ded6}
  th{font-size:11px;text-transform:uppercase;letter-spacing:.6px;color:#8a847a;border-bottom:1px solid #cfc9bf}
  td.chk{font-size:16px;color:#8a847a;width:22px}
  td.n,th.n{width:30px;color:#8a847a}
  td.qty,th.qty{text-align:center;width:44px;font-variant-numeric:tabular-nums}
  td.who{font-weight:600}
  td.ord,th.ord{color:#8a847a;font-variant-numeric:tabular-nums}
  td.place{color:#4a453d}
  tr.shipped td{color:#a49e93}
  .tag{font-size:10px;text-transform:uppercase;letter-spacing:.5px;background:#e2ded6;color:#5a544a;padding:1px 6px;border-radius:999px;vertical-align:middle}
  .grand{margin-top:8px;font-size:13px;color:#4a453d}
  .empty{color:#8a847a;font-style:italic}
  @media print{ body{background:#fff;padding:0} .actions{display:none} .note{background:#fff;border-color:#ccc} }
</style></head><body><div class="wrap">
  <div class="top"><h1>Packing list — ${esc(dropLabel)}</h1><div class="meta">${esc(stamp)} CT${unshippedOnly ? ' · still to ship' : ''}</div></div>
  <div class="note">Each bottle has its own list. Someone who ordered <b>both</b> appears on <b>both</b> lists — pack a bottle for them from each.</div>
  <div class="actions"><button onclick="window.print()">Print this list</button></div>
  ${sections}
  <div class="grand">Total bottles to pack: <b>${grandBottles}</b></div>
</div></body></html>`;

      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.send(html);
    } catch (e) { console.error('[packing]', e); res.status(500).send('Error building packing list.'); }
  });

  // ───────── Packing list (poly mailers) ─────────
  // The pack-and-ship sheet for the "2 boxes per poly mailer" USPS export. It
  // lists every package in the SAME order as that file (all poly mailers first,
  // then the singles), so you print the labels, print this, and go straight down
  // both: each row shows the label's package id and the exact 1–2 bottles that go
  // into that mailer — even when the two bottles are different.
  app.get('/api/admin/orders/packing-mailers.html', async (req, res) => {
    if (!requireAdmin(req, res)) return;
    try {
      const dropId = parseInt(req.query?.dropId, 10) || null;
      const unshippedOnly = String(req.query?.scope || 'all') === 'unshipped';
      const params = [];
      const where = ["o.status = 'paid'"];
      if (dropId) { params.push(dropId); where.push(`o.drop_id = $${params.length}`); }
      if (unshippedOnly) where.push('o.shipped_at IS NULL');

      const drop = dropId ? (await q(`SELECT id, name FROM drops WHERE id = $1`, [dropId])).rows[0] : null;
      const dropLabel = drop ? (drop.name || ('Batch № ' + drop.id)) : 'All batches';

      const orderRows = (await q(
        `SELECT o.id, o.quantity, o.created_at, (o.shipped_at IS NOT NULL) AS shipped,
                COALESCE(NULLIF(btrim(o.shipping_name),''), o.email) AS who,
                INITCAP(NULLIF(btrim(o.shipping_address->>'city'),'')) AS city,
                UPPER(NULLIF(btrim(o.shipping_address->>'state'),'')) AS state,
                d.name AS drop_name
           FROM orders o LEFT JOIN drops d ON d.id = o.drop_id
          WHERE ${where.join(' AND ')}`, params)).rows;
      const itemRows = (await q(
        `SELECT oi.order_id, COALESCE(NULLIF(btrim(oi.name),''), p.name, 'Bottle') AS bottle,
                oi.quantity AS qty, COALESCE(p.sort, 0) AS sort
           FROM order_items oi JOIN orders o ON o.id = oi.order_id
           LEFT JOIN drop_products p ON p.id = oi.product_id
          WHERE ${where.join(' AND ')} AND oi.quantity > 0`, params)).rows;

      const boxesByOrder = new Map();
      for (const it of itemRows) {
        const k = String(it.order_id);
        if (!boxesByOrder.has(k)) boxesByOrder.set(k, []);
        for (let b = 0; b < (it.qty || 0); b++) boxesByOrder.get(k).push({ bottle: it.bottle, sort: it.sort || 0 });
      }
      const meta = new Map();
      const ordersForPkg = [];
      for (const r of orderRows) {
        meta.set(String(r.id), r);
        let boxes = boxesByOrder.get(String(r.id));
        if (!boxes || !boxes.length) {
          boxes = [];
          for (let b = 0; b < (r.quantity || 1); b++) boxes.push({ bottle: r.drop_name || dropLabel, sort: -1 });
        }
        ordersForPkg.push({ id: r.id, created_at: r.created_at, boxes });
      }
      const packages = orderPackages(ordersForPkg);
      const polys = packages.filter((p) => p.kind === 'poly');
      const singles = packages.filter((p) => p.kind === 'single');

      // Pick totals: how many boxes of each bottle to pull in all.
      const pick = new Map();
      for (const p of packages) for (const bn of p.bottles) pick.set(bn, (pick.get(bn) || 0) + 1);

      const esc = (s) => String(s == null ? '' : s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
      const stamp = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Chicago', dateStyle: 'medium', timeStyle: 'short' }).format(new Date());
      const place = (m) => [m && m.city, m && m.state].filter(Boolean).join(', ');
      const rowsHtml = (list, offset) => list.map((p, i) => {
        const m = meta.get(String(p.orderId)) || {};
        const contents = p.kind === 'poly'
          ? `<b>${esc(p.bottles[0])}</b> &nbsp;+&nbsp; <b>${esc(p.bottles[1])}</b>`
          : `<b>${esc(p.bottles[0])}</b>`;
        return `<tr class="${m.shipped ? 'shipped' : ''}">
            <td class="chk">☐</td><td class="n">${offset + i + 1}</td>
            <td class="ref">${esc(p.ref)}</td>
            <td class="contents">${contents}</td>
            <td class="who">${esc(m.who)}${m.shipped ? ' <span class="tag">shipped</span>' : ''}</td>
            <td class="place">${esc(place(m))}</td></tr>`;
      }).join('');
      const section = (title, hint, list, offset) => `
          <section>
            <h2>${title} <span class="sum">${list.length} ${list.length === 1 ? 'package' : 'packages'}</span></h2>
            <div class="hint">${hint}</div>
            <table>
              <thead><tr><th class="chk"></th><th class="n">#</th><th>Label</th><th>Put in the mailer</th><th>Ship to</th><th>City</th></tr></thead>
              <tbody>${list.length ? rowsHtml(list, offset) : '<tr><td colspan="6" class="empty">None.</td></tr>'}</tbody>
            </table>
          </section>`;
      const pickHtml = [...pick.entries()].sort((a, b) => String(a[0]).localeCompare(String(b[0])))
        .map(([bn, n]) => `${esc(bn)}: <b>${n}</b>`).join(' &nbsp;·&nbsp; ') || '—';
      const body = packages.length
        ? section('Poly mailers', 'Two boxes per mailer — put <b>both</b> bottles shown into one poly mailer, then stick the matching label.', polys, 0)
          + section('Single boxes', 'One box, ships on its own.', singles, polys.length)
        : `<p class="empty">No paid orders${unshippedOnly ? ' left to ship' : ''} for this batch yet.</p>`;

      const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"/>
<meta name="viewport" content="width=device-width, initial-scale=1"/>
<title>Poly-mailer packing — ${esc(dropLabel)}</title>
<style>
  *{box-sizing:border-box}
  body{font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;
    color:#1c1a17;background:#f6f4ef;margin:0;padding:24px 20px 60px;-webkit-print-color-adjust:exact;print-color-adjust:exact}
  .wrap{max-width:820px;margin:0 auto}
  .top{display:flex;align-items:baseline;justify-content:space-between;gap:12px;flex-wrap:wrap;margin-bottom:4px}
  h1{font-size:22px;margin:0}
  .meta{color:#6b665e;font-size:12px}
  .note{background:#fff6da;border:1px solid #e6cf7a;border-radius:8px;padding:9px 12px;font-size:13px;color:#5a4a12;margin:12px 0 14px}
  .pick{background:#eef4ff;border:1px solid #b9ccf0;border-radius:8px;padding:9px 12px;font-size:13px;color:#24406e;margin:0 0 18px}
  .actions{margin:10px 0 4px}
  button{font:inherit;font-size:13px;padding:8px 16px;border:1px solid #b9832a;background:#e8c24a;color:#231a05;border-radius:8px;cursor:pointer}
  section{margin:0 0 26px;break-inside:avoid}
  h2{font-size:17px;margin:18px 0 4px;padding-bottom:6px;border-bottom:2px solid #231a05;display:flex;align-items:baseline;justify-content:space-between;gap:10px}
  h2 .sum{font-size:12px;font-weight:500;color:#6b665e}
  .hint{font-size:12px;color:#6b665e;margin:0 0 8px}
  table{width:100%;border-collapse:collapse;font-size:14px}
  th,td{text-align:left;padding:7px 8px;border-bottom:1px solid #e2ded6;vertical-align:top}
  th{font-size:11px;text-transform:uppercase;letter-spacing:.6px;color:#8a847a;border-bottom:1px solid #cfc9bf}
  td.chk{font-size:16px;color:#8a847a;width:22px}
  td.n,th.n{width:30px;color:#8a847a;font-variant-numeric:tabular-nums}
  td.ref,th.ref{font-variant-numeric:tabular-nums;color:#4a453d;white-space:nowrap}
  td.contents{font-size:15px}
  td.who{font-weight:600}
  td.place{color:#4a453d}
  tr.shipped td{color:#a49e93}
  .tag{font-size:10px;text-transform:uppercase;letter-spacing:.5px;background:#e2ded6;color:#5a544a;padding:1px 6px;border-radius:999px;vertical-align:middle}
  .grand{margin-top:8px;font-size:13px;color:#4a453d}
  .empty{color:#8a847a;font-style:italic}
  @media print{ body{background:#fff;padding:0} .actions{display:none} .note,.pick{background:#fff;border-color:#ccc} }
</style></head><body><div class="wrap">
  <div class="top"><h1>Poly-mailer packing — ${esc(dropLabel)}</h1><div class="meta">${esc(stamp)} CT${unshippedOnly ? ' · still to ship' : ''}</div></div>
  <div class="note">Same order as the <b>2 boxes per poly mailer</b> USPS file: print the labels, print this, and work top-to-bottom down both. Each row's <b>Label</b> id matches the package id on its USPS label.</div>
  <div class="pick">Pull in all: ${pickHtml}</div>
  <div class="actions"><button onclick="window.print()">Print this list</button></div>
  ${body}
  <div class="grand">${polys.length} poly mailer${polys.length === 1 ? '' : 's'} · ${singles.length} single box${singles.length === 1 ? '' : 'es'} · ${packages.length} label${packages.length === 1 ? '' : 's'} total</div>
</div></body></html>`;

      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.send(html);
    } catch (e) { console.error('[packing-mailers]', e); res.status(500).send('Error building packing list.'); }
  });

  // Mark orders shipped so they drop off the export queue. Body: { ids: [..] } to
  // mark specific orders, or { all: true } to clear every currently-unshipped paid order.
  app.post('/api/admin/orders/mark-shipped', async (req, res) => {
    if (!requireAdmin(req, res)) return;
    try {
      const ids = Array.isArray(req.body?.ids) ? req.body.ids.map((n) => parseInt(n, 10)).filter((n) => n > 0) : [];
      const all = req.body?.all === true;
      const dropId = parseInt(req.body?.dropId, 10) || null;   // scope "all" to one batch
      if (!all && !ids.length) return res.status(400).json({ error: 'ids[] or all:true required' });
      const r = all
        ? await q(`UPDATE orders SET shipped_at = now() WHERE status='paid' AND shipped_at IS NULL AND ($1::int IS NULL OR drop_id = $1)`, [dropId])
        : await q(`UPDATE orders SET shipped_at = now() WHERE status='paid' AND id = ANY($1)`, [ids]);
      res.json({ ok: true, marked: r.rowCount });
    } catch (e) { console.error('[mark-shipped]', e); res.status(500).json({ error: e.message }); }
  });

  // Undo: clear shipped flag (in case of a mistaken mark). Body: { ids:[..] }.
  app.post('/api/admin/orders/unmark-shipped', async (req, res) => {
    if (!requireAdmin(req, res)) return;
    try {
      const ids = Array.isArray(req.body?.ids) ? req.body.ids.map((n) => parseInt(n, 10)).filter((n) => n > 0) : [];
      if (!ids.length) return res.status(400).json({ error: 'ids[] required' });
      const r = await q(`UPDATE orders SET shipped_at = NULL WHERE id = ANY($1)`, [ids]);
      res.json({ ok: true, cleared: r.rowCount });
    } catch (e) { console.error('[unmark-shipped]', e); res.status(500).json({ error: e.message }); }
  });

  // Import tracking numbers from a Pirate Ship export (.xlsx or .csv). Matches each
  // row to a paid order (by our 'Order ID' column, else by Email), records the
  // tracking number + marks shipped, and emails the purchaser. Two-phase:
  // commit:false previews the matches (no changes/sends); commit:true records +
  // sends, skipping anyone already notified so re-uploading the same file is safe.
  app.post('/api/admin/orders/import-tracking', async (req, res) => {
    if (!requireAdmin(req, res)) return;
    if (!mailReady()) return res.status(501).json({ error: 'email not configured' });
    try {
      const commit = req.body?.commit === true;
      // Committing edited preview rows: use the (possibly hand-corrected) list
      // directly instead of re-parsing the file, so one-off tracking fixes made in
      // the preview stick. The recipient (email/name) always comes from the DB by
      // order id — the admin can edit the tracking number/carrier, never who's
      // emailed. Editing resets delivery status so the tracker re-checks the number.
      if (commit && Array.isArray(req.body?.matched)) {
        const results = [];
        for (const m of req.body.matched.slice(0, 3000)) {
          const oid = parseInt(m.orderId, 10);
          if (!oid) continue;
          const nums = String(m.tracking || '').split(/[\s,]+/).map((s) => s.trim().replace(/[^A-Za-z0-9]/g, '')).filter(Boolean).slice(0, 20);
          if (!nums.length) continue;
          const carrier = m.carrier ? String(m.carrier).slice(0, 40) : 'USPS';
          const ord = (await q(
            `SELECT o.id, o.email, o.shipping_name, d.name AS drop_name
               FROM orders o LEFT JOIN drops d ON d.id = o.drop_id WHERE o.id = $1 AND o.status = 'paid'`, [oid])).rows[0];
          if (!ord) continue;
          const trackings = nums.map((t) => ({ tracking: t, carrier }));
          await q(`UPDATE orders SET tracking_number=$1, tracking_carrier=$2, tracking_numbers=$3,
                          shipped_at=COALESCE(shipped_at, now()),
                          tracking_status=NULL, delivered_at=NULL, tracking_checked_at=NULL
                     WHERE id=$4`,
            [nums[0], carrier, JSON.stringify(trackings), oid]).catch((e) => console.warn('[import-tracking] edited update failed:', e?.message));
          results.push({ orderId: oid, email: ord.email, name: ord.shipping_name, dropName: ord.drop_name, carrier, trackings });
        }
        runShipNotices(results);
        return res.json({ ok: true, recorded: results.length, emailing: results.length, skipped: 0, unmatched: 0 });
      }
      // Parse one file payload ({xlsx: base64} or {csv: text}) to an array-of-arrays.
      // raw:false keeps long tracking numbers as text (not scientific notation).
      const parseOne = async (payload) => {
        if (payload && payload.xlsx) {
          const XLSX = await import('xlsx');
          const wb = XLSX.read(Buffer.from(String(payload.xlsx), 'base64'), { type: 'buffer' });
          return XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { header: 1, raw: false, defval: '', blankrows: false });
        }
        return parseCsv(String((payload && payload.csv) || ''));
      };
      let rows;
      // Accept several files at once (the two per-bottle USPS exports) and merge
      // them by column NAME, so a multi-bottle order split across files still
      // lands under one order → one combined tracking email.
      const files = Array.isArray(req.body?.files) && req.body.files.length ? req.body.files : null;
      if (files) {
        const parsed = [];
        for (const f of files) {
          try { parsed.push(await parseOne(f)); }
          catch (e) { return res.status(400).json({ error: 'could not read one of the files: ' + (e?.message || e) }); }
        }
        const nonEmpty = parsed.map((r) => (r || []).filter((x) => Array.isArray(x) && x.some((c) => String(c).trim() !== ''))).filter((r) => r.length);
        if (!nonEmpty.length) return res.status(400).json({ error: 'no file provided' });
        const master = nonEmpty[0][0].map((h) => String(h));
        const masterLc = master.map((h) => h.trim().toLowerCase());
        rows = [master];
        for (const fr of nonEmpty) {
          const hdrLc = fr[0].map((h) => String(h).trim().toLowerCase());
          const map = hdrLc.map((h, ci) => { let idx = masterLc.indexOf(h); if (idx < 0) { master.push(String(fr[0][ci])); masterLc.push(h); idx = master.length - 1; } return idx; });
          for (let i = 1; i < fr.length; i++) { const dst = new Array(master.length).fill(''); fr[i].forEach((v, ci) => { dst[map[ci]] = v; }); rows.push(dst); }
        }
      } else if (req.body?.xlsx) {
        try { rows = await parseOne({ xlsx: req.body.xlsx }); }
        catch (e) { return res.status(400).json({ error: 'could not read the spreadsheet: ' + (e?.message || e) }); }
      } else {
        const csv = String(req.body?.csv || '');
        if (!csv.trim()) return res.status(400).json({ error: 'no file provided' });
        rows = parseCsv(csv);
      }
      rows = (rows || []).filter((r) => Array.isArray(r) && r.some((c) => String(c).trim() !== ''));
      if (rows.length < 2) return res.status(400).json({ error: 'file has no data rows' });
      const header = rows[0].map((h) => String(h).trim().toLowerCase());
      const col = (...preds) => { for (const p of preds) { const i = header.findIndex(p); if (i >= 0) return i; } return -1; };
      // Tracking column — Pirate Ship calls it "Tracking Number"; USPS Click-N-Ship
      // exports call it "Tracking #" or "Label #"/"Label Number". Exclude any URL/link
      // variant so we grab the number, not a hyperlink.
      const tcol = col(
        (h) => h.includes('tracking') && !/url|link/.test(h),
        (h) => h.includes('tracking'),
        (h) => h.includes('label') && /#|number|no\b/.test(h) && !/url|link/.test(h));
      const idcol = col((h) => h === 'order id' || h === 'order_id' || h === 'orderid', (h) => /order\s*id/.test(h));
      const ecol = col((h) => h === 'email', (h) => h.includes('email'));
      const ccol = col((h) => h.includes('carrier') || h.includes('provider') || h === 'service');
      // Reference column — the USPS bulk file we export stamps each label with
      // "Reference ID" = WCB-<orderId>, and Click-N-Ship echoes it back in its
      // shipping-history export. That's how a USPS file (which never carries our
      // Order ID or, usually, the customer email) matches back to an order. Skip
      // "Reference ID 2" (the batch name) and the customs "reference #" fields.
      const refcol = col(
        (h) => h === 'reference id' || h === 'reference number' || h === 'reference #' || h === 'reference no' || h === 'reference no.' || h === 'reference',
        (h) => h.includes('reference') && !h.includes('2') && !h.includes('customs') && !h.includes('type'));
      if (tcol < 0) return res.status(400).json({ error: 'no "Tracking Number" column found in the file' });
      if (idcol < 0 && ecol < 0 && refcol < 0) return res.status(400).json({ error: 'need an "Order ID", "Reference ID", or "Email" column to match orders' });

      // Scope matching to the batch being shipped (the Orders tab's selected drop)
      // so an email/Order-ID can't match an old order from a different batch.
      const dropId = parseInt(req.body?.dropId, 10) || null;
      const orders = (await q(
        `SELECT o.id, o.email, o.shipping_name, o.ship_notified_at, d.name AS drop_name
           FROM orders o LEFT JOIN drops d ON d.id = o.drop_id
          WHERE o.status='paid' AND ($1::int IS NULL OR o.drop_id = $1)`, [dropId])).rows;
      const byId = new Map(orders.map((o) => [String(o.id), o]));
      const byEmail = new Map();
      orders.forEach((o) => { const k = (o.email || '').toLowerCase(); if (k) { (byEmail.get(k) || byEmail.set(k, []).get(k)).push(o); } });

      // A split order (one box per bottle) appears as several file rows with the
      // same Order ID and different tracking numbers — accumulate ALL of them per
      // order so the customer's email carries every box, then notify once.
      const acc = new Map();   // orderId → { order, trackings: [{tracking, carrier}, …] }
      const unmatched = [];
      for (let i = 1; i < rows.length; i++) {
        const r = rows[i];
        const tracking = (r[tcol] || '').trim();
        if (!tracking) continue;                                   // no label bought for this row yet
        const carrier = ccol >= 0 ? (r[ccol] || '').trim() : '';
        const oid = idcol >= 0 ? (r[idcol] || '').trim() : '';
        const email = ecol >= 0 ? (r[ecol] || '').trim().toLowerCase() : '';
        // Recover our order id from the USPS Reference ID (WCB-<id>), tolerating a
        // bare number or extra text around it.
        let refId = '';
        if (refcol >= 0) { const m = String(r[refcol] || '').match(/(?:wcb[-\s]?)?(\d+)/i); if (m) refId = m[1]; }
        let order = (oid && byId.get(oid)) || (refId && byId.get(refId)) || null;
        if (!order && email && byEmail.has(email)) {
          const cands = byEmail.get(email);
          order = cands.find((o) => !acc.has(o.id)) || cands[0];   // multi-order email: take the next unmatched
        }
        if (!order) { unmatched.push({ tracking, orderId: oid || null, email: email || null }); continue; }
        const e = acc.get(order.id) || acc.set(order.id, { order, trackings: [] }).get(order.id);
        if (!e.trackings.some((t) => t.tracking === tracking)) e.trackings.push({ tracking, carrier });
      }
      const matched = [], skipped = [];
      for (const { order, trackings } of acc.values()) {
        const row = {
          orderId: order.id, email: order.email, name: order.shipping_name,
          tracking: trackings.map((t) => t.tracking).join(', '),   // display string
          carrier: trackings[0]?.carrier || '', trackings, dropName: order.drop_name,
        };
        (order.ship_notified_at ? skipped : matched).push(row);
      }

      if (!commit) {
        // Render a sample of the actual email (the first match) for the admin preview.
        let sampleEmail = null;
        if (matched.length) {
          const m = matched[0];
          const r = await renderShippingEmail({ shippingName: m.name, trackings: m.trackings, dropName: m.dropName });
          sampleEmail = { to: m.email, name: m.name, subject: r.subject, html: r.html };
        }
        return res.json({ preview: true, willEmail: matched.length, matched, skipped, unmatched, sampleEmail });
      }

      // Record tracking for everyone we matched (incl. already-notified, so the
      // numbers are on file), then email the not-yet-notified in the background.
      for (const m of matched.concat(skipped)) {
        await q(`UPDATE orders SET tracking_number=$1, tracking_carrier=$2, tracking_numbers=$3, shipped_at=COALESCE(shipped_at, now()) WHERE id=$4`,
          [m.trackings[0].tracking, m.trackings[0].carrier || null, JSON.stringify(m.trackings), m.orderId])
          .catch((e) => console.warn('[import-tracking] update failed:', e?.message));
      }
      runShipNotices(matched);   // fire-and-forget; sets ship_notified_at per success
      res.json({ ok: true, recorded: matched.length + skipped.length, emailing: matched.length, skipped: skipped.length, unmatched: unmatched.length });
    } catch (e) { console.error('[import-tracking]', e); res.status(500).json({ error: e.message }); }
  });

  // Import tracking straight from the USPS Click-N-Ship LABEL PDF (one label per
  // page), for when the shipment-history spreadsheet is too big to export. Reads
  // each label's "USPS TRACKING #" and our "WCB-<order>" reference and matches to
  // the order (scoped to the selected batch). POST the raw PDF bytes with
  // Content-Type application/pdf; ?dropId= scopes the match. Modes:
  //   (default)   PREVIEW — returns the plan + a sample email; no writes/sends.
  //   ?commit=1   SEND NOW — record tracking, mark shipped, email buyers (admin).
  //   ?draft=1    SAVE A DRAFT for approval — no sends; shows up under pending
  //               approvals until you approve it.
  // A bot token may ONLY create a draft (commit is ignored for bots), so the bot
  // prepares the batch and you approve before any customer email goes out.
  app.post('/api/admin/orders/import-labels',
    express.raw({ type: ['application/pdf', 'application/octet-stream'], limit: '40mb' }),
    async (req, res) => {
      if (!requireAdmin(req, res)) return;
      if (!mailReady()) return res.status(501).json({ error: 'email not configured' });
      try {
        const bot = isBot(req);
        const asDraft = bot || /^(1|true)$/i.test(String(req.query?.draft || ''));
        const commit = !bot && /^(1|true)$/i.test(String(req.query?.commit || ''));
        const dropId = parseInt(req.query?.dropId, 10) || null;
        const buf = Buffer.isBuffer(req.body) ? req.body : null;
        if (!buf || !buf.length) return res.status(400).json({ error: 'no PDF uploaded — POST the raw label PDF with Content-Type: application/pdf' });
        if (buf.slice(0, 5).toString('latin1') !== '%PDF-') return res.status(400).json({ error: 'that file is not a PDF' });

        let imp;
        try { imp = await buildLabelImport(buf, dropId); }
        catch (e) { return res.status(400).json({ error: 'could not read the label PDF: ' + (e?.message || e) }); }
        if (!imp.labels) return res.status(400).json({ error: 'no USPS labels found — expected "USPS TRACKING #" and a "WCB-<order>" reference on each page.' });

        if (asDraft) {
          const summary = { matched: imp.matched, skipped: imp.skipped, unmatched: imp.unmatched };
          const row = (await q(
            `INSERT INTO label_imports (drop_id, status, source, labels, summary)
             VALUES ($1, 'pending', $2, $3, $4) RETURNING id, created_at`,
            [dropId, bot ? 'bot' : 'admin', imp.labels, JSON.stringify(summary)])).rows[0];
          pushToOwners({
            title: '📦 Labels ready to approve',
            body: `${bot ? 'Grok' : 'You'} prepared ${imp.matched.length} shipping notice${imp.matched.length === 1 ? '' : 's'}` +
                  `${imp.unmatched.length ? ` · ${imp.unmatched.length} unmatched` : ''}. Tap to review.`,
            url: '/admin/', tag: 'labels',
          }).catch(() => {});
          return res.json({ draft: true, draftId: row.id, labels: imp.labels, willEmail: imp.matched.length,
            matched: imp.matched.length, skipped: imp.skipped.length, unmatched: imp.unmatched.length });
        }

        if (!commit) {
          let sampleEmail = null;
          if (imp.matched.length) {
            const m = imp.matched[0];
            const r = await renderShippingEmail({ shippingName: m.name, trackings: m.trackings, dropName: m.dropName });
            sampleEmail = { to: m.email, name: m.name, subject: r.subject, html: r.html };
          }
          return res.json({ preview: true, labels: imp.labels, willEmail: imp.matched.length,
            matched: imp.matched, skipped: imp.skipped, unmatched: imp.unmatched, sampleEmail });
        }

        const r = await sendLabelImport(imp);
        res.json({ ok: true, labels: imp.labels, ...r, unmatched: imp.unmatched.length });
      } catch (e) { console.error('[import-labels]', e); res.status(500).json({ error: e.message }); }
    });

  // ───────── Label-import drafts (bot prepares → you approve) ─────────
  // List pending drafts (and recent decided ones) so the admin can review and
  // approve/discard what the bot prepared.
  app.get('/api/admin/label-imports', async (req, res) => {
    if (!requireAdmin(req, res)) return;
    try {
      const rows = (await q(
        `SELECT li.id, li.drop_id, li.status, li.source, li.labels, li.created_at, li.decided_at,
                (li.summary->'matched') AS m, (li.summary->'skipped') AS s, (li.summary->'unmatched') AS u,
                d.name AS drop_name
           FROM label_imports li LEFT JOIN drops d ON d.id = li.drop_id
          ORDER BY (li.status='pending') DESC, li.created_at DESC
          LIMIT 50`)).rows;
      const list = rows.map((r) => ({
        id: r.id, dropId: r.drop_id, dropName: r.drop_name, status: r.status, source: r.source,
        labels: r.labels, createdAt: r.created_at, decidedAt: r.decided_at,
        willEmail: Array.isArray(r.m) ? r.m.length : 0,
        alreadyNotified: Array.isArray(r.s) ? r.s.length : 0,
        unmatched: Array.isArray(r.u) ? r.u.length : 0,
      }));
      res.json({ pending: list.filter((x) => x.status === 'pending'), recent: list.filter((x) => x.status !== 'pending') });
    } catch (e) { console.error('[label-imports]', e); res.status(500).json({ error: e.message }); }
  });

  // One draft in full, with a rendered sample email for review.
  app.get('/api/admin/label-imports/:id', async (req, res) => {
    if (!requireAdmin(req, res)) return;
    try {
      const row = (await q(
        `SELECT li.id, li.drop_id, li.status, li.source, li.labels, li.summary, li.created_at, li.decided_at,
                d.name AS drop_name
           FROM label_imports li LEFT JOIN drops d ON d.id = li.drop_id WHERE li.id=$1`, [parseInt(req.params.id, 10)])).rows[0];
      if (!row) return res.status(404).json({ error: 'not found' });
      const s = row.summary || {};
      let sampleEmail = null;
      if (Array.isArray(s.matched) && s.matched.length) {
        const m = s.matched[0];
        const r = await renderShippingEmail({ shippingName: m.name, trackings: m.trackings, dropName: m.dropName });
        sampleEmail = { to: m.email, name: m.name, subject: r.subject, html: r.html };
      }
      res.json({ id: row.id, dropId: row.drop_id, dropName: row.drop_name, status: row.status, source: row.source,
        labels: row.labels, createdAt: row.created_at, decidedAt: row.decided_at,
        matched: s.matched || [], skipped: s.skipped || [], unmatched: s.unmatched || [], sampleEmail });
    } catch (e) { console.error('[label-imports/:id]', e); res.status(500).json({ error: e.message }); }
  });

  // Approve a pending draft → record tracking + email buyers now. Admin only
  // (never in the bot allowlist), so the bot can prepare but only you send.
  app.post('/api/admin/label-imports/:id/approve', async (req, res) => {
    if (!requireAdmin(req, res)) return;
    if (!mailReady()) return res.status(501).json({ error: 'email not configured' });
    try {
      const id = parseInt(req.params.id, 10);
      // Claim the pending row so a double-tap can't send twice.
      const row = (await q(`UPDATE label_imports SET status='sent', decided_at=now() WHERE id=$1 AND status='pending' RETURNING summary`, [id])).rows[0];
      if (!row) return res.status(409).json({ error: 'draft is not pending (already approved, discarded, or missing)' });
      const s = row.summary || {};
      const r = await sendLabelImport({ matched: s.matched || [], skipped: s.skipped || [] });
      res.json({ ok: true, ...r, unmatched: (s.unmatched || []).length });
    } catch (e) { console.error('[label-imports/approve]', e); res.status(500).json({ error: e.message }); }
  });

  app.post('/api/admin/label-imports/:id/discard', async (req, res) => {
    if (!requireAdmin(req, res)) return;
    try {
      const n = (await q(`UPDATE label_imports SET status='discarded', decided_at=now() WHERE id=$1 AND status='pending'`, [parseInt(req.params.id, 10)])).rowCount;
      res.json({ ok: true, discarded: n });
    } catch (e) { console.error('[label-imports/discard]', e); res.status(500).json({ error: e.message }); }
  });

  // Send a single shipping email to Ben's own inbox (the from-address) using a
  // real match's tracking, so the formatting can be eyeballed before the real run.
  // Not recorded; not marked notified.
  app.post('/api/admin/orders/tracking-test-send', async (req, res) => {
    if (!requireAdmin(req, res)) return;
    if (!mailReady()) return res.status(501).json({ error: 'email not configured' });
    try {
      const to = (process.env.MAIL_FROM || 'ben@wilhelmcoldbrew.com').replace(/^.*<|>.*$/g, '').trim();
      const meta = {
        shippingName: req.body?.shippingName ? String(req.body.shippingName).slice(0, 120) : 'You',
        tracking: String(req.body?.tracking || '9400100000000000000000').slice(0, 60),
        carrier: req.body?.carrier ? String(req.body.carrier).slice(0, 40) : 'USPS',
        dropName: req.body?.dropName ? String(req.body.dropName).slice(0, 120) : null,
      };
      await sendShippingNotice(to, meta, { record: false });
      res.json({ ok: true, sentTo: to });
    } catch (e) { console.error('[tracking-test-send]', e); res.status(500).json({ error: e.message }); }
  });

  // ───────── editable shipping-email template ─────────
  // Sample order used to render the preview with realistic tokens.
  const SHIP_SAMPLE = { shippingName: 'Kaleb Anderson', tracking: '9400100000000000000000', carrier: 'USPS', dropName: 'Friday Drop' };
  const cleanTpl = (b) => ({
    subject: String(b?.subject ?? '').slice(0, 200),
    heading: String(b?.heading ?? '').slice(0, 200),
    body: String(b?.body ?? '').slice(0, 4000),
    signoff: String(b?.signoff ?? '').slice(0, 500),
  });

  app.get('/api/admin/ship-email', async (req, res) => {
    if (!requireAdmin(req, res)) return;
    try {
      const tpl = await getShipTemplate();
      res.json({ tpl, defaults: SHIP_EMAIL_DEFAULTS, sample: renderShippingEmailWith(SHIP_SAMPLE, tpl) });
    } catch (e) { console.error('[ship-email/get]', e); res.status(500).json({ error: e.message }); }
  });

  // save=false → just render the draft for live preview (no persist).
  // save=true  → upsert the template, then return the rendered sample.
  app.post('/api/admin/ship-email', async (req, res) => {
    if (!requireAdmin(req, res)) return;
    try {
      const tpl = cleanTpl(req.body);
      if (req.body?.save) {
        await q(`INSERT INTO settings (key, value, updated_at) VALUES ('ship_email', $1, now())
                 ON CONFLICT (key) DO UPDATE SET value = $1, updated_at = now()`, [JSON.stringify(tpl)]);
      }
      res.json({ ok: true, saved: !!req.body?.save, sample: renderShippingEmailWith(SHIP_SAMPLE, tpl) });
    } catch (e) { console.error('[ship-email/save]', e); res.status(500).json({ error: e.message }); }
  });

  // ───────── drops (inventory management) ─────────
  app.get('/api/admin/drops', async (req, res) => {
    if (!requireAdmin(req, res)) return;
    try {
      const rows = (await q(
        `SELECT d.id, d.name, d.price_cents, d.bottle_cap, d.opens_at, d.status, d.created_at,
                d.tasting_notes, d.origin, d.varietal, d.elevation, d.roast, d.image,
                d.banner_on, d.banner_text,
                (SELECT COALESCE(SUM(o.quantity),0)::int FROM orders o WHERE o.drop_id = d.id AND o.status='paid') AS sold
           FROM drops d ORDER BY d.created_at DESC LIMIT 50`)).rows;
      // Attach each drop's bottles (two-bottle prototype). Empty = single-product.
      const ids = rows.map((r) => r.id);
      const byDrop = {};
      if (ids.length) {
        const prods = (await q(
          `SELECT dp.id, dp.drop_id, dp.sort, dp.name, dp.price_cents, dp.bottle_cap, dp.image, dp.tasting_notes,
                  dp.origin, dp.varietal, dp.elevation, dp.roast,
                  (SELECT COALESCE(SUM(oi.quantity),0)::int FROM order_items oi JOIN orders o ON o.id=oi.order_id
                    WHERE oi.product_id = dp.id AND o.status='paid') AS sold
             FROM drop_products dp WHERE dp.drop_id = ANY($1) ORDER BY dp.sort, dp.id`, [ids])).rows;
        for (const p of prods) (byDrop[p.drop_id] = byDrop[p.drop_id] || []).push(p);
      }
      rows.forEach((r) => { r.products = byDrop[r.id] || []; });
      res.json({ drops: rows });
    } catch (e) { console.error('[drops]', e); res.status(500).json({ error: e.message }); }
  });

  app.post('/api/admin/drops', async (req, res) => {
    if (!requireAdmin(req, res)) return;
    try {
      const name = String(req.body?.name || '').slice(0, 200) || null;
      const priceCents = parseInt(req.body?.priceCents, 10);
      const bottleCap = parseInt(req.body?.bottleCap, 10);
      if (!(priceCents > 0) || !(bottleCap > 0)) return res.status(400).json({ error: 'priceCents and bottleCap must be positive' });
      let opensAt = null;
      if (req.body?.opensAt) { const d = new Date(req.body.opensAt); if (!isNaN(d)) opensAt = d.toISOString(); }
      const tastingNotes = req.body?.tastingNotes ? String(req.body.tastingNotes).slice(0, 4000) : null;
      const r = await q(
        `INSERT INTO drops (name, price_cents, bottle_cap, opens_at, status, tasting_notes)
         VALUES ($1,$2,$3,$4,'scheduled',$5) RETURNING id`, [name, priceCents, bottleCap, opensAt, tastingNotes]);
      res.json({ ok: true, id: r.rows[0].id });
    } catch (e) { console.error('[drops/create]', e); res.status(500).json({ error: e.message }); }
  });

  app.post('/api/admin/drops/:id/status', async (req, res) => {
    if (!requireAdmin(req, res)) return;
    try {
      const id = parseInt(req.params.id, 10);
      const status = String(req.body?.status || '');
      if (!['scheduled', 'live', 'soldout', 'closed'].includes(status)) return res.status(400).json({ error: 'bad status' });
      const before = (await q(`SELECT status, name FROM drops WHERE id=$1`, [id])).rows[0];
      // Only one drop is live at a time — close any other live drop first.
      if (status === 'live') await q(`UPDATE drops SET status='closed' WHERE status='live' AND id <> $1`, [id]);
      await q(`UPDATE drops SET status=$1 WHERE id=$2`, [status, id]);
      // Push the owners when a batch actually BECOMES live (not on a repeat tap).
      if (status === 'live' && before && before.status !== 'live') {
        // Freeze the email list size on the drop as it goes out (for sell-through).
        await saveDropListSize(id, q);
        notifyDropLive({ id, name: before.name }, 'manual');
      }
      res.json({ ok: true });
    } catch (e) { console.error('[drops/status]', e); res.status(500).json({ error: e.message }); }
  });

  // The buy-page announcement for one batch: a switch and a short message, e.g.
  // "Due to the holidays, all orders ship Tuesday the 5th." Shown on the buy page
  // (one- and two-bottle drops alike) only while it is on AND has text. Can be
  // changed at any time, including while the drop is live — that is the point of
  // an announcement. Send either field or both: { on: true|false, text: "…" }.
  app.post('/api/admin/drops/:id/banner', async (req, res) => {
    if (!requireAdmin(req, res)) return;
    try {
      const id = parseInt(req.params.id, 10);
      if (!(id > 0)) return res.status(400).json({ error: 'bad drop id' });
      const b = req.body || {};
      const hasOn = b.on !== undefined && b.on !== null, hasText = b.text !== undefined && b.text !== null;
      if (!hasOn && !hasText) return res.status(400).json({ error: 'send "on" (true/false), "text", or both' });
      if (hasOn && typeof b.on !== 'boolean') return res.status(400).json({ error: '"on" must be true or false' });
      if (hasText && typeof b.text !== 'string') return res.status(400).json({ error: '"text" must be a string' });
      // Too long is refused rather than silently cut off mid-sentence.
      if (hasText && tidyBannerText(b.text.slice(0, 5000)).length > BANNER_MAX) {
        return res.status(400).json({ error: `the announcement is too long — keep it to ${BANNER_MAX} characters or fewer` });
      }
      const cur = (await q(`SELECT banner_on, banner_text FROM drops WHERE id = $1`, [id])).rows[0];
      if (!cur) return res.status(404).json({ error: 'no such drop' });
      const text = cleanBannerText(hasText ? b.text : cur.banner_text);
      const on = hasOn ? b.on : cur.banner_on === true;
      if (on && !text) return res.status(400).json({ error: 'write the announcement before switching the banner on' });
      await q(`UPDATE drops SET banner_on = $1, banner_text = $2 WHERE id = $3`, [on, text || null, id]);
      res.json({ ok: true, banner: { on, text: text || '' } });
    } catch (e) { console.error('[drops/banner]', e); res.status(500).json({ error: e.message }); }
  });

  // Rename a drop at any time (incl. while live) — the buy page batch number
  // reads from this name, so it updates the storefront immediately.
  app.post('/api/admin/drops/:id/rename', async (req, res) => {
    if (!requireAdmin(req, res)) return;
    try {
      const id = parseInt(req.params.id, 10);
      const name = String(req.body?.name || '').slice(0, 200) || null;
      await q(`UPDATE drops SET name=$1 WHERE id=$2`, [name, id]);
      res.json({ ok: true });
    } catch (e) { console.error('[drops/rename]', e); res.status(500).json({ error: e.message }); }
  });

  // Adjust a drop's bottle cap (inventory). remaining = cap - bottlesSold, so to
  // leave N available right now, set cap = (bottles already sold) + N.
  app.post('/api/admin/drops/:id/cap', async (req, res) => {
    if (!requireAdmin(req, res)) return;
    try {
      const id = parseInt(req.params.id, 10);
      const cap = parseInt(req.body?.bottleCap, 10);
      if (!(cap >= 0)) return res.status(400).json({ error: 'bottleCap must be a non-negative integer' });
      await q(`UPDATE drops SET bottle_cap=$1 WHERE id=$2`, [cap, id]);
      const sold = (await q(
        `SELECT COALESCE(SUM(quantity),0)::int n FROM orders WHERE drop_id=$1 AND status='paid'`, [id])).rows[0].n;
      res.json({ ok: true, bottleCap: cap, sold, remaining: Math.max(0, cap - sold) });
    } catch (e) { console.error('[drops/cap]', e); res.status(500).json({ error: e.message }); }
  });

  // Edit a drop's price (no edit path existed — only set at create).
  app.post('/api/admin/drops/:id/price', async (req, res) => {
    if (!requireAdmin(req, res)) return;
    try {
      const id = parseInt(req.params.id, 10);
      const priceCents = parseInt(req.body?.priceCents, 10);
      if (!(priceCents > 0)) return res.status(400).json({ error: 'priceCents must be positive' });
      await q(`UPDATE drops SET price_cents=$1 WHERE id=$2`, [priceCents, id]);
      res.json({ ok: true, priceCents });
    } catch (e) { console.error('[drops/price]', e); res.status(500).json({ error: e.message }); }
  });

  // PROTOTYPE: set a drop's bottles. Replaces the drop's products with the given
  // array — 0 reverts it to a single-product drop (uses the drops row), 2 makes it
  // a two-bottle mixed-cart drop. Re-saving re-issues product ids; order_items keep
  // a name/price snapshot, so past orders stay readable even after an edit.
  app.post('/api/admin/drops/:id/products', async (req, res) => {
    if (!requireAdmin(req, res)) return;
    try {
      const id = parseInt(req.params.id, 10);
      const s = (v, n) => (v == null ? null : String(v).slice(0, n));
      const clean = [];
      for (const p of (Array.isArray(req.body?.products) ? req.body.products : [])) {
        const name = (s(p.name, 200) || '').trim();
        const priceCents = parseInt(p.priceCents, 10);
        const bottleCap = parseInt(p.bottleCap, 10);
        if (!name || !(priceCents > 0) || !(bottleCap > 0)) continue;
        clean.push({ name, priceCents, bottleCap, image: s(p.image, 300),
          tastingNotes: s(p.tastingNotes, 4000), origin: s(p.origin, 120),
          varietal: s(p.varietal, 120), elevation: s(p.elevation, 120), roast: s(p.roast, 120) });
      }
      if (clean.length > 6) clean.length = 6;   // sanity cap
      await q(`DELETE FROM drop_products WHERE drop_id = $1`, [id]);
      for (let i = 0; i < clean.length; i++) {
        const p = clean[i];
        await q(`INSERT INTO drop_products (drop_id, sort, name, price_cents, bottle_cap, image, tasting_notes, origin, varietal, elevation, roast)
                 VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
          [id, i, p.name, p.priceCents, p.bottleCap, p.image, p.tastingNotes, p.origin, p.varietal, p.elevation, p.roast]);
      }
      res.json({ ok: true, count: clean.length });
    } catch (e) { console.error('[drops/products]', e); res.status(500).json({ error: e.message }); }
  });

  // Set (or clear) a drop's batch-level photo. Accepts an /i/<id> upload URL, a
  // /path asset, or '' to clear.
  app.post('/api/admin/drops/:id/image', async (req, res) => {
    if (!requireAdmin(req, res)) return;
    try {
      const id = parseInt(req.params.id, 10);
      let image = req.body?.image != null ? String(req.body.image).slice(0, 400) : '';
      if (image && !/^\/(i\/\d+|[\w./-]+\.(jpg|jpeg|png|webp|gif))$/i.test(image)) {
        return res.status(400).json({ error: 'image must be an uploaded /i/… URL or an asset path' });
      }
      await q(`UPDATE drops SET image = $1 WHERE id = $2`, [image || null, id]);
      res.json({ ok: true, image: image || null });
    } catch (e) { console.error('[drops/image]', e); res.status(500).json({ error: e.message }); }
  });

  // Photo upload → Postgres (see images table). Raw image bytes in the body
  // (client downscales first); returns a short /i/<id> URL to store on the bottle
  // or batch. Admin-only.
  app.post('/api/admin/upload',
    express.raw({ type: (req) => String(req.headers['content-type'] || '').startsWith('image/'), limit: '8mb' }),
    async (req, res) => {
      if (!requireAdmin(req, res)) return;
      try {
        const ct = String(req.headers['content-type'] || '').split(';')[0].trim();
        if (!/^image\/(jpeg|png|webp|gif)$/.test(ct)) return res.status(400).json({ error: 'upload a JPEG, PNG, WebP or GIF image' });
        const buf = req.body;
        if (!buf || !buf.length) return res.status(400).json({ error: 'empty upload' });
        const row = (await q(`INSERT INTO images (content_type, bytes) VALUES ($1,$2) RETURNING id`, [ct, buf])).rows[0];
        res.json({ ok: true, url: '/i/' + row.id });
      } catch (e) { console.error('[upload]', e); res.status(500).json({ error: e.message }); }
    });

  // Serve an uploaded image (public — the buy page loads it). Immutable: an image
  // id never changes content, so cache it hard.
  app.get('/i/:id', async (req, res) => {
    try {
      const id = parseInt(req.params.id, 10);
      if (!(id > 0)) return res.status(404).end();
      const row = (await q(`SELECT content_type, bytes FROM images WHERE id = $1`, [id])).rows[0];
      if (!row) return res.status(404).end();
      res.set('Content-Type', row.content_type);
      res.set('Cache-Control', 'public, max-age=31536000, immutable');
      res.send(row.bytes);
    } catch (e) { console.error('[img]', e); res.status(500).end(); }
  });

  // Delete a drop. Refuse if it has paid orders (preserve revenue/history — close
  // it instead); otherwise remove it plus any abandoned/pending orders for it.
  app.post('/api/admin/drops/:id/delete', async (req, res) => {
    if (!requireAdmin(req, res)) return;
    try {
      const id = parseInt(req.params.id, 10);
      const paid = (await q(`SELECT COUNT(*)::int n FROM orders WHERE drop_id=$1 AND status='paid'`, [id])).rows[0].n;
      if (paid > 0) return res.status(400).json({ error: `can't delete — this drop has ${paid} paid order(s). Close it instead to keep the records.` });
      await q(`DELETE FROM orders WHERE drop_id=$1 AND status <> 'paid'`, [id]);
      await q(`DELETE FROM drops WHERE id=$1`, [id]);
      res.json({ ok: true });
    } catch (e) { console.error('[drops/delete]', e); res.status(500).json({ error: e.message }); }
  });

  // Edit a drop's tasting-card details any time — shown in the buy-page modal.
  app.post('/api/admin/drops/:id/notes', async (req, res) => {
    if (!requireAdmin(req, res)) return;
    try {
      const id = parseInt(req.params.id, 10);
      const clip = (v) => (v ? String(v).slice(0, 400) : null);
      const notes = req.body?.tastingNotes ? String(req.body.tastingNotes).slice(0, 4000) : null;
      await q(
        `UPDATE drops SET tasting_notes=$1, origin=$2, varietal=$3, elevation=$4, roast=$5 WHERE id=$6`,
        [notes, clip(req.body?.origin), clip(req.body?.varietal), clip(req.body?.elevation), clip(req.body?.roast), id]);
      res.json({ ok: true });
    } catch (e) { console.error('[drops/notes]', e); res.status(500).json({ error: e.message }); }
  });

  // Duplicate a drop: clone all its content (name, price, cap, photo, tasting card)
  // into a fresh 'scheduled' drop so a repeat batch doesn't have to be re-entered.
  // The copy is dated the NEXT Friday 9:00 AM Central. It used to be "source date
  // + 7 days", but a drop's date is never stamped when it goes live, so sources
  // were usually stale and the copy landed on a wrong (often past) date.
  // Sold/orders/stripe are NOT copied — those are derived from orders.
  app.post('/api/admin/drops/:id/duplicate', async (req, res) => {
    if (!requireAdmin(req, res)) return;
    try {
      const id = parseInt(req.params.id, 10);
      const src = (await q(`SELECT * FROM drops WHERE id=$1`, [id])).rows[0];
      if (!src) return res.status(404).json({ error: 'drop not found' });
      const r = await q(
        `INSERT INTO drops (name, price_cents, bottle_cap, opens_at, status,
                            tasting_notes, origin, varietal, elevation, roast, image)
         VALUES ($1,$2,$3,$4,'scheduled',$5,$6,$7,$8,$9,$10) RETURNING id`,
        [src.name, src.price_cents, src.bottle_cap,
         nextFridayNineCentral().toISOString(),
         src.tasting_notes, src.origin, src.varietal, src.elevation, src.roast, src.image || null]);
      const newId = r.rows[0].id;
      // Carry over the two-bottle setup too: copy every drop_products row (each
      // bottle's name/price/cap/photo/tasting card) into the new drop. Without
      // this, a duplicated two-bottle batch came back as a single-bottle drop.
      await q(
        `INSERT INTO drop_products (drop_id, sort, name, price_cents, bottle_cap, image, tasting_notes, origin, varietal, elevation, roast)
         SELECT $1::int, sort, name, price_cents, bottle_cap, image, tasting_notes, origin, varietal, elevation, roast
           FROM drop_products WHERE drop_id = $2::int ORDER BY sort, id`, [newId, id]);
      res.json({ ok: true, id: newId });
    } catch (e) { console.error('[drops/duplicate]', e); res.status(500).json({ error: e.message }); }
  });

  // Preview a drop on the real storefront pages before it's live. Returns the same
  // JSON the buy / sold-out pages read from /api/drop/current, for this one drop.
  app.get('/api/admin/drops/:id/preview', async (req, res) => {
    if (!requireAdmin(req, res)) return;
    try {
      const id = parseInt(req.params.id, 10);
      const view = ['buy', 'soldout', 'countdown'].includes(String(req.query?.view)) ? String(req.query.view) : 'buy';
      const out = await previewDropPayload(id, view);
      if (!out) return res.status(404).json({ error: 'drop not found' });
      res.set('Cache-Control', 'no-store');
      res.json(out);
    } catch (e) { console.error('[drops/preview]', e); res.status(500).json({ error: e.message }); }
  });

  // Reschedule a drop (set/clear opens_at) — the only field with no edit path until
  // now, needed so a duplicated drop's date can be adjusted off the +7-day default.
  app.post('/api/admin/drops/:id/opens', async (req, res) => {
    if (!requireAdmin(req, res)) return;
    try {
      const id = parseInt(req.params.id, 10);
      let opensAt = null;
      if (req.body?.opensAt) { const d = new Date(req.body.opensAt); if (!isNaN(d)) opensAt = d.toISOString(); }
      await q(`UPDATE drops SET opens_at=$1 WHERE id=$2`, [opensAt, id]);
      res.json({ ok: true, opensAt });
    } catch (e) { console.error('[drops/opens]', e); res.status(500).json({ error: e.message }); }
  });
}
