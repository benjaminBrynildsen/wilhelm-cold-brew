// Buyer attribution by ad source: the calculation, the admin/bot endpoint, and the
// ad tags saved on orders at checkout.
//   node --import ./test/register.mjs test/attribution.test.mjs
import { readFileSync } from 'node:fs';
import http from 'node:http';
import express from 'express';
import cookieParser from 'cookie-parser';

process.env.ADMIN_API_KEY = 'testkey';
process.env.BOT_API_KEY = 'botkey';

let pass = 0, fail = 0;
const ok = (n, c, d) => { if (c) { pass++; console.log(`  PASS  ${n}`); } else { fail++; console.log(`  FAIL  ${n}${d ? ' -> ' + d : ''}`); } };

const { buildAttribution, normEmail } = await import('../server/attribution.js');

// ── the calculation ─────────────────────────────────────────────────────────
console.log('\nMatching buyers to signups');
ok('gmail dots and +tags are the same person', normEmail(' J.Doe+promo@GMail.com ') === 'jdoe@gmail.com' && normEmail('jdoe@googlemail.com') === 'jdoe@gmail.com');
ok('other domains keep their dots', normEmail('j.doe+x@proton.me') === 'j.doe@proton.me');

const subs = [
  { email: 'amy@gmail.com', utm_source: 'meta', utm_campaign: 'Launch', utm_term: 'Lookalike 1%', utm_content: 'Barrel video', created_at: '2026-10-01T12:00:00Z' },
  { email: 'ben.b@gmail.com', utm_source: 'facebook', utm_campaign: 'Launch', utm_term: 'Lookalike 1%', utm_content: 'Cigar still', created_at: '2026-10-02T12:00:00Z' },
  { email: 'cat@x.com', utm_source: 'x', utm_campaign: 'V13', utm_content: 'ad-7', created_at: '2026-10-03T12:00:00Z' },
  { email: 'dan@x.com', utm_source: 'x', utm_campaign: 'V13', utm_content: 'ad-9', created_at: '2026-10-03T12:00:00Z' },
  { email: 'eve@y.com', utm_source: null, fbclid: 'IwAR1', created_at: '2026-10-04T12:00:00Z' },        // untagged FB click
  { email: 'fay@y.com', utm_source: null, created_at: '2026-10-05T12:00:00Z' },                         // direct
  { email: 'gus@y.com', utm_source: 'drinkup', created_at: '2026-10-06T12:00:00Z' },                    // X profile link
  // Same person signed up twice — the EARLIER record (reddit) is the first touch.
  { email: 'hal@gmail.com', utm_source: 'x', utm_campaign: 'late', created_at: '2026-11-01T12:00:00Z' },
  { email: 'h.a.l@gmail.com', utm_source: 'reddit', utm_campaign: 'r-coffee', created_at: '2026-10-07T12:00:00Z' },
];
const O = (id, email, quantity, amount, paid_at, extra = {}) => ({ id, email, quantity, amount_total_cents: amount, refund_cents: null, paid_at, created_at: paid_at, ...extra });
const orders = [
  O(1, 'amy@gmail.com', 2, 10800, '2026-11-27T15:00:00Z'),
  O(2, 'A.M.Y+shop@gmail.com', 1, 5800, '2026-11-28T15:00:00Z'),                 // amy again → 1 buyer, 2 orders
  O(3, 'benb@gmail.com', 1, 5800, '2026-11-27T15:10:00Z'),
  O(4, 'cat@x.com', 3, 15800, '2026-11-27T15:20:00Z', { refund_cents: 800 }),    // partial refund
  O(5, 'dan@x.com', 1, 5800, '2026-11-28T04:30:00Z'),                            // 10:30pm Nov 27 Central
  O(6, 'eve@y.com', 1, 5800, '2026-11-27T16:00:00Z'),
  O(7, 'fay@y.com', 1, 5800, '2026-11-27T16:10:00Z'),
  O(8, 'gus@y.com', 1, 5800, '2026-11-27T16:20:00Z'),
  O(9, 'hal@gmail.com', 1, 5800, '2026-11-27T16:30:00Z'),
  O(10, 'stranger@z.com', 2, 10800, '2026-11-27T16:40:00Z'),                     // never signed up
];
let r = buildAttribution({ orders, subscribers: subs });
const src = (k) => r.sources.find((s) => s.key === k);

console.log('\nBy where the buyer signed up');
ok('totals: 10 orders, 9 buyers, 14 bottles, revenue net of the partial refund', r.totals.orders === 10 && r.totals.buyers === 9 && r.totals.bottles === 14 && r.totals.revenueCents === 78000 - 800, JSON.stringify(r.totals));
ok('"meta", "facebook" and a bare Facebook click id are one Facebook row: 4 orders, 3 buyers', src('facebook').orders === 4 && src('facebook').buyers === 3 && src('facebook').bottles === 5 && src('facebook').revenueCents === 28200 && src('facebook').label === 'Facebook' && r.sources.filter((x) => x.label === 'Facebook').length === 1, JSON.stringify(src('facebook')));
ok('the click-id-only signup sits under Facebook with no campaign tag', src('facebook').campaigns.some((c) => c.campaign === null && c.orders === 1));
ok('X: 2 orders, 2 buyers, revenue 15800-800+5800', src('x').orders === 2 && src('x').buyers === 2 && src('x').revenueCents === 20800, JSON.stringify(src('x')));
ok('X profile link stays separate from X ads', src('x-profile-link') && src('x-profile-link').orders === 1 && src('x-profile-link').label === 'X profile link');
ok('first touch wins for a double signup (Reddit, not the later X)', src('reddit') && src('reddit').orders === 1 && src('reddit').campaigns[0].campaign === 'r-coffee', JSON.stringify(src('reddit')));
ok('untagged signup → Direct / untagged', src('direct') && src('direct').orders === 1 && src('direct').label === 'Direct / untagged');
ok('buyer with no signup record → Not on the list', src('no-signup') && src('no-signup').orders === 1 && src('no-signup').bottles === 2 && src('no-signup').label === 'Not on the list');
ok('every order lands in exactly one source', r.sources.reduce((n, s) => n + s.orders, 0) === 10 && r.sources.reduce((n, s) => n + s.revenueCents, 0) === r.totals.revenueCents);
ok('sorted by revenue, biggest first', r.sources.every((s, i) => i === 0 || r.sources[i - 1].revenueCents >= s.revenueCents));

console.log('\nDrill-down: source → campaign / ad set → ad');
const fb = src('facebook');
const launch = fb.campaigns.find((c) => c.campaign === 'Launch');
ok('Facebook › Launch › Lookalike 1%: 3 orders, 2 buyers', launch && launch.adSet === 'Lookalike 1%' && launch.orders === 3 && launch.buyers === 2, JSON.stringify(fb.campaigns));
ok('its two ads split the orders (Barrel video 2, Cigar still 1)', launch.ads.length === 2 && launch.ads.find((a) => a.ad === 'Barrel video').orders === 2 && launch.ads.find((a) => a.ad === 'Barrel video').buyers === 1 && launch.ads.find((a) => a.ad === 'Cigar still').orders === 1, JSON.stringify(launch.ads));
ok('campaign rows add up to their source', fb.campaigns.reduce((n, c) => n + c.orders, 0) === fb.orders);
const v13 = src('x').campaigns[0];
ok('X › V13 has both ads', v13.campaign === 'V13' && v13.adSet === null && v13.ads.map((a) => a.ad).sort().join() === 'ad-7,ad-9');
ok('no emails anywhere in the result', !JSON.stringify(r).includes('@'));

console.log('\nPer-day series (Central time)');
r = buildAttribution({ orders, subscribers: subs, daily: true });
const d27 = r.days.find((d) => d.day === '2026-11-27'), d28 = r.days.find((d) => d.day === '2026-11-28');
ok('two days', r.days.length === 2, JSON.stringify(r.days.map((d) => d.day)));
ok('an order paid 10:30pm Central on the 27th counts on the 27th', d27.orders === 9 && d28.orders === 1, `${d27.orders}/${d28.orders}`);
ok('each day carries per-source buyers', d27.sources.find((s) => s.key === 'x').buyers === 2 && d28.sources.find((s) => s.key === 'facebook').buyers === 1, JSON.stringify(d28.sources));

console.log('\nBy the link they bought through');
r = buildAttribution({ by: 'order', orders: [
  O(1, 'a@a.com', 1, 5800, '2026-11-27T15:00:00Z', { utm_source: 'sms' }),
  O(2, 'b@a.com', 1, 5800, '2026-11-27T15:00:00Z', { utm_source: 'meta', utm_campaign: 'Retarget', utm_content: 'Last call' }),
  O(3, 'c@a.com', 1, 5800, '2026-11-27T15:00:00Z'),
] });
ok('grouped by the order’s own tags', r.sources.find((s) => s.key === 'sms').orders === 1 && r.sources.find((s) => s.key === 'facebook').campaigns[0].ads[0].ad === 'Last call' && r.sources.find((s) => s.key === 'direct').label === 'No link tag', JSON.stringify(r.sources.map((s) => [s.key, s.label])));

// ── the endpoint ────────────────────────────────────────────────────────────
const dbSrc = readFileSync(new URL('../server/db.js', import.meta.url), 'utf8');
const { q } = await import('../server/db.js');
for (const t of ['drops', 'orders', 'subscribers', 'settings'])
  await q(dbSrc.match(new RegExp(`CREATE TABLE IF NOT EXISTS ${t} \\([\\s\\S]*?\\);`))[0]);
for (const t of ['orders', 'subscribers'])
  for (const m of dbSrc.matchAll(new RegExp(`ALTER TABLE ${t} ADD COLUMN IF NOT EXISTS[^\\n;]*`, 'g'))) { try { await q(m[0]); } catch (e) {} }
await q(`INSERT INTO drops (id,name,price_cents,bottle_cap,status) VALUES (90,'Batch 90',5000,100,'closed'),(91,'Batch 91',5000,100,'live')`);
for (const s of subs) await q(`INSERT INTO subscribers (email, utm_source, utm_campaign, utm_term, utm_content, fbclid, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
  [s.email, s.utm_source || null, s.utm_campaign || null, s.utm_term || null, s.utm_content || null, s.fbclid || null, s.created_at]);
for (const o of orders) await q(`INSERT INTO orders (id, drop_id, email, quantity, amount_total_cents, refund_cents, status, paid_at, created_at) VALUES ($1,$2,$3,$4,$5,$6,'paid',$7,$7)`,
  [o.id + 100, o.id === 2 || o.id === 5 ? 91 : 90, o.email, o.quantity, o.amount_total_cents, o.refund_cents, o.paid_at]);   // ids 101+ so new rows can take 1, 2, …
// Rows that must NOT count: a comp order, a pending one, a fully refunded one.
await q(`INSERT INTO orders (id, drop_id, email, quantity, amount_total_cents, status, manual, paid_at, created_at) VALUES (50,90,'cat@x.com',5,0,'paid',true,'2026-11-27T15:00:00Z','2026-11-27T15:00:00Z')`);
await q(`INSERT INTO orders (id, drop_id, email, quantity, amount_total_cents, status, created_at) VALUES (51,90,'cat@x.com',1,5800,'pending','2026-11-27T15:00:00Z')`);
await q(`INSERT INTO orders (id, drop_id, email, quantity, amount_total_cents, status, paid_at, created_at) VALUES (52,90,'cat@x.com',1,5800,'refunded','2026-11-27T15:00:00Z','2026-11-27T15:00:00Z')`);

const { mountAdmin } = await import('../server/admin.js');
const app = express(); app.use(express.json()); app.use(cookieParser('s')); mountAdmin(app);
const server = http.createServer(app); await new Promise((res) => server.listen(0, res));
const base = `http://127.0.0.1:${server.address().port}`;
const get = async (qs, headers = { 'x-admin-key': 'testkey' }) => { const x = await fetch(base + '/api/admin/orders/attribution' + qs, { headers }); const text = await x.text(); let j = null; try { j = JSON.parse(text); } catch (e) {} return { status: x.status, body: j, text }; };

console.log('\nEndpoint');
let e = await get('');
ok('all drops: 10 paid orders (comp, pending and refunded left out)', e.status === 200 && e.body.totals.orders === 10 && e.body.totals.buyers === 9, JSON.stringify(e.body && e.body.totals));
e = await get('?dropId=91');
ok('one drop: only its 2 orders', e.body.totals.orders === 2 && e.body.scope.dropId === 91 && e.body.sources.map((s) => s.key).sort().join() === 'facebook,x', JSON.stringify(e.body.sources.map((s) => [s.key, s.orders])));
e = await get('?from=2026-11-28&to=2026-11-28');
ok('date range uses Central days: only the 1 order of Nov 28', e.body.totals.orders === 1 && e.body.sources[0].key === 'facebook', JSON.stringify(e.body.totals));
e = await get('?from=2026-11-27&to=2026-11-27&daily=1');
ok('Nov 27 + daily: 9 orders in one day row', e.body.totals.orders === 9 && e.body.days.length === 1 && e.body.days[0].day === '2026-11-27' && e.body.days[0].sources.length >= 5, JSON.stringify(e.body.days && e.body.days.map((d) => [d.day, d.orders])));
e = await get('?from=2026-11-27&to=2026-11-27&dropId=91');
ok('drop and dates combine', e.body.totals.orders === 1 && e.body.sources[0].key === 'x', JSON.stringify(e.body.totals));
e = await get('?from=nov-27');
ok('a malformed date is refused, not ignored', e.status === 400, String(e.status));
e = await get('', {});
ok('no login → 401', e.status === 401);
e = await get('?daily=1', { 'x-bot-key': 'botkey' });
ok('the bot key can read it', e.status === 200 && e.body.totals.orders === 10);
ok('and gets no personal info: no emails or names in the response', !e.text.includes('@') && !/shipping|email|phone/i.test(e.text), e.text.slice(0, 200));

// ── saving the buy link's tags on the order ─────────────────────────────────
console.log('\nAd tags saved on orders at checkout');
const { orderAttribution, insertPendingOrder } = await import('../server/checkout.js');
let a = orderAttribution({ utm_source: 'Meta', utm_medium: 'paid', utm_campaign: 'Retarget – Nov', utm_content: 'Last call 🥃', utm_term: 'Buyers 30d', fbclid: 'IwAR-abc', twclid: '2-xyz' }, {});
ok('tags kept as written, source lowercased', a.utm_source === 'meta' && a.utm_medium === 'paid' && a.utm_campaign === 'Retarget – Nov' && a.utm_content === 'Last call 🥃' && a.utm_term === 'Buyers 30d' && a.fbclid === 'IwAR-abc' && a.twclid === '2-xyz', JSON.stringify(a));
a = orderAttribution({}, { wcb_src: 'sms' });
ok('the /buy-sms cookie still tags an order with no tags in its URL', a.utm_source === 'sms' && a.utm_campaign === null && a.fbclid === null, JSON.stringify(a));
a = orderAttribution({ utm_campaign: 'x'.repeat(900), utm_content: 'line\nbreak\u0000' }, {});
ok('over-long and control characters are trimmed', a.utm_campaign.length === 200 && a.utm_content === 'linebreak' && a.utm_source === null, JSON.stringify({ l: a.utm_campaign.length, c: a.utm_content }));
ok('nothing sent → everything null', Object.values(orderAttribution(undefined, undefined)).every((v) => v === null));
const oid = await insertPendingOrder(91, 2, 'cigars', orderAttribution({ utm_source: 'meta', utm_campaign: 'Retarget', utm_content: 'Last call', utm_term: 'Buyers 30d', fbclid: 'IwAR-abc' }, {}));
const row = (await q(`SELECT status, quantity, variant, utm_source, utm_medium, utm_campaign, utm_content, utm_term, fbclid, twclid FROM orders WHERE id=$1`, [oid])).rows[0];
ok('pending order row carries the tags', row.status === 'pending' && row.quantity === 2 && row.variant === 'cigars' && row.utm_source === 'meta' && row.utm_campaign === 'Retarget' && row.utm_content === 'Last call' && row.utm_term === 'Buyers 30d' && row.fbclid === 'IwAR-abc' && row.twclid === null, JSON.stringify(row));
await q(`UPDATE orders SET status='paid', email='new@buyer.com', amount_total_cents=10800, paid_at=now() WHERE id=$1`, [oid]);
e = await get('?by=order&dropId=91');
ok('and it shows up under "bought through" → Facebook › Retarget › Last call', (() => { const f = e.body.sources.find((s) => s.key === 'facebook'); return f && f.campaigns[0].campaign === 'Retarget' && f.campaigns[0].adSet === 'Buyers 30d' && f.campaigns[0].ads[0].ad === 'Last call'; })(), JSON.stringify(e.body.sources));

console.log(`\n${pass} passed, ${fail} failed\n`);
server.close(() => process.exit(fail ? 1 : 0));
