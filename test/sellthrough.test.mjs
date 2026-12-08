// Sell-through per drop: the calculation, the list size saved when a drop goes
// live (scheduled or by hand), the admin/bot endpoint and the hand correction.
//   node --import ./test/register.mjs test/sellthrough.test.mjs
import { readFileSync } from 'node:fs';
import http from 'node:http';
import express from 'express';
import cookieParser from 'cookie-parser';
import webpush from 'web-push';

process.env.ADMIN_API_KEY = 'testkey';
process.env.BOT_API_KEY = 'botkey';

let pass = 0, fail = 0;
const ok = (n, c, d) => { if (c) { pass++; console.log(`  PASS  ${n}`); } else { fail++; console.log(`  FAIL  ${n}${d ? ' -> ' + d : ''}`); } };
const settle = () => new Promise((r) => setTimeout(r, 80));

const { buildSellThrough } = await import('../server/sellthrough.js');

// ── the calculation ─────────────────────────────────────────────────────────
console.log('\nThe four numbers');
let rows = buildSellThrough({
  drops: [{ id: 1, name: 'Batch 1', status: 'closed', bottle_cap: 20, list_size: 100, list_size_at: '2026-11-06T15:00:00Z' }],
  orderAgg: [{ drop_id: 1, comp: false, orders: 4, bottles: 5, first_paid: '2026-11-06T15:01:00Z' }],
});
ok('100 on the list and 5 bottles sold shows 5.0%', rows[0].sellThroughPct === 5 && rows[0].sellThroughPct.toFixed(1) === '5.0' && rows[0].listSize === 100 && rows[0].bottles === 5 && rows[0].orders === 4, JSON.stringify(rows[0]));
ok('a saved list size is marked as saved', rows[0].listSizeSource === 'saved');
ok('5 of 20 bottles: did not sell out', rows[0].soldOut === false && rows[0].cap === 20);

rows = buildSellThrough({
  drops: [{ id: 2, name: 'Batch 82', status: 'closed', bottle_cap: 200, list_size: 4290, list_size_manual: true }],
  orderAgg: [{ drop_id: 2, comp: false, orders: 116, bottles: 163, first_paid: '2026-12-04T15:00:00Z' }],
});
ok('163 bottles ÷ 4,290 = 3.8% (one decimal)', rows[0].sellThroughPct === 3.8 && rows[0].listSizeSource === 'manual', JSON.stringify(rows[0]));

rows = buildSellThrough({
  drops: [{ id: 3, name: 'B', status: 'closed', bottle_cap: 10, list_size: 200 }],
  orderAgg: [
    { drop_id: 3, comp: false, orders: 6, bottles: 8, first_paid: '2026-11-13T15:00:00Z' },
    { drop_id: 3, comp: true, orders: 2, bottles: 2, first_paid: '2026-11-10T15:00:00Z' },
  ],
});
ok('comp bottles are not sales: 8 bottles, 6 orders, 2 comps reported apart', rows[0].bottles === 8 && rows[0].orders === 6 && rows[0].compBottles === 2 && rows[0].sellThroughPct === 4, JSON.stringify(rows[0]));
ok('but they do use up stock: 8 sold + 2 comp of 10 = sold out', rows[0].soldOut === true);
ok('the drop date is the first real sale, not the comp', rows[0].date === '2026-11-13T15:00:00.000Z', rows[0].date);

rows = buildSellThrough({ drops: [{ id: 4, name: 'B', status: 'soldout', bottle_cap: 50, list_size: 0 }], orderAgg: [] });
ok('no list size → no percentage (never divides by zero)', rows[0].sellThroughPct === null && rows[0].bottles === 0 && rows[0].soldOut === true, JSON.stringify(rows[0]));

rows = buildSellThrough({
  drops: [{ id: 5, name: 'Two bottles', status: 'closed', bottle_cap: 1, list_size: 100 }],
  orderAgg: [{ drop_id: 5, comp: false, orders: 30, bottles: 40, first_paid: '2026-11-20T15:00:00Z' }],
  productCaps: [{ drop_id: 5, n: 2, cap: 40 }],
});
ok('a two-bottle drop uses the sum of its bottle caps', rows[0].cap === 40 && rows[0].soldOut === true, JSON.stringify(rows[0]));

console.log('\nEstimate for drops that went out before list sizes were saved');
const subsAt = [
  { created_at: '2026-10-01T00:00:00Z', unsubscribed_at: null },
  { created_at: '2026-10-02T00:00:00Z', unsubscribed_at: null },
  { created_at: '2026-10-03T00:00:00Z', unsubscribed_at: '2026-10-20T00:00:00Z' },   // left AFTER drop A, before drop B
  { created_at: '2026-10-25T00:00:00Z', unsubscribed_at: null },                      // joined after drop A
  { created_at: '2026-12-01T00:00:00Z', unsubscribed_at: null },                      // joined after both
];
rows = buildSellThrough({
  drops: [
    { id: 10, name: 'A', status: 'soldout', bottle_cap: 3, list_size: null },
    { id: 11, name: 'B', status: 'closed', bottle_cap: 9, list_size: null },
  ],
  orderAgg: [
    { drop_id: 10, comp: false, orders: 3, bottles: 3, first_paid: '2026-10-10T15:00:00Z' },
    { drop_id: 11, comp: false, orders: 1, bottles: 1, first_paid: '2026-11-01T15:00:00Z' },
  ],
  subscribers: subsAt,
});
const A = rows.find((r) => r.id === 10), B = rows.find((r) => r.id === 11);
ok('drop A: the 3 people on the list that day (a later unsubscribe still counted then)', A.listSize === 3 && A.listSizeSource === 'estimate' && A.sellThroughPct === 100, JSON.stringify(A));
ok('drop B: 3 again (one had left, one had joined; the December signup is not counted)', B.listSize === 3 && B.listSizeSource === 'estimate' && B.sellThroughPct === 33.3, JSON.stringify(B));
ok('newest first', rows[0].id === 11 && rows[1].id === 10);

// ── saving the list size + the endpoint ─────────────────────────────────────
const dbSrc = readFileSync(new URL('../server/db.js', import.meta.url), 'utf8');
const { q } = await import('../server/db.js');
for (const t of ['drops', 'drop_products', 'orders', 'order_items', 'subscribers', 'internal_ips', 'settings', 'push_subscriptions'])
  await q(dbSrc.match(new RegExp(`CREATE TABLE IF NOT EXISTS ${t} \\([\\s\\S]*?\\);`))[0]);
for (const t of ['drops', 'orders', 'subscribers'])
  for (const m of dbSrc.matchAll(new RegExp(`ALTER TABLE ${t} ADD COLUMN IF NOT EXISTS[^\\n;]*`, 'g'))) { try { await q(m[0]); } catch (e) {} }

webpush.setVapidDetails = () => {};
webpush.sendNotification = async () => ({ statusCode: 201 });
const checkout = await import('../server/checkout.js');
const { mountAdmin } = await import('../server/admin.js');
const app = express(); app.use(express.json()); app.use(cookieParser('s')); mountAdmin(app);
const server = http.createServer(app); await new Promise((res) => server.listen(0, res));
const base = `http://127.0.0.1:${server.address().port}`;
const call = async (method, p, body, headers = { 'x-admin-key': 'testkey' }) => {
  const x = await fetch(base + p, { method, headers: { 'content-type': 'application/json', ...headers }, body: body ? JSON.stringify(body) : undefined });
  const text = await x.text(); let j = null; try { j = JSON.parse(text); } catch (e) {}
  return { status: x.status, body: j, text };
};
const drop = async (id) => (await q(`SELECT status, list_size, list_size_at, list_size_manual FROM drops WHERE id=$1`, [id])).rows[0];

// The list: 6 active, 1 unsubscribed, 1 archived, 1 on the owner's own device.
await q(`INSERT INTO internal_ips (ip_hash) VALUES ('me')`);
const sub = (email, ip, extra = '') => q(`INSERT INTO subscribers (email, ip_hash${extra ? ', ' + extra.split('=')[0] : ''}) VALUES ($1, $2${extra ? ', now()' : ''})`, [email, ip]);
for (let i = 1; i <= 6; i++) await sub(`s${i}@list.test`, 'ip' + i);
await sub('gone@list.test', 'ip7', 'unsubscribed_at=now');
await sub('bot@list.test', 'ip8', 'archived_at=now');
await sub('owner@list.test', 'me');

console.log('\nSaved when the drop goes live');
await q(`INSERT INTO drops (id,name,price_cents,bottle_cap,status,opens_at) VALUES (20,'Batch 20',5000,10,'scheduled', now() + interval '10 minutes')`);
await checkout.activateDueScheduledDrops(); await settle();
let d = await drop(20);
ok('a scheduled drop that opens saves the list size: 6 (unsubscribed, archived and own devices left out)', d.status === 'live' && d.list_size === 6 && !!d.list_size_at && d.list_size_manual === false, JSON.stringify(d));

for (let i = 7; i <= 9; i++) await sub(`s${i}@list.test`, 'ipx' + i);   // the list grows to 9
await call('POST', '/api/admin/drops/20/status', { status: 'closed' });
await call('POST', '/api/admin/drops/20/status', { status: 'live' });
d = await drop(20);
ok('closing and re-opening keeps the original number as the list grows', d.status === 'live' && d.list_size === 6, JSON.stringify(d));

await q(`INSERT INTO drops (id,name,price_cents,bottle_cap,status) VALUES (21,'Batch 21',5000,10,'scheduled')`);
let r = await call('POST', '/api/admin/drops/21/status', { status: 'live' });
d = await drop(21);
ok('pressing Go live saves it too: 9 now', r.status === 200 && d.status === 'live' && d.list_size === 9, JSON.stringify(d));
ok('the drop it replaced is closed and keeps its own 6', (await drop(20)).status === 'closed' && (await drop(20)).list_size === 6);

await q(`INSERT INTO drops (id,name,price_cents,bottle_cap,status) VALUES (22,'Batch 22',5000,10,'scheduled')`);
r = await call('POST', '/api/admin/drops/22/status', { status: 'closed' });
ok('a drop that never went live gets no saved list size', (await drop(22)).list_size === null);

console.log('\nEndpoint');
const ord = (id, dropId, qty, status, extra = {}) => q(
  `INSERT INTO orders (id, drop_id, email, quantity, amount_total_cents, status, manual, paid_at, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$8)`,
  [id, dropId, `b${id}@buyer.test`, qty, qty * 5000, status, !!extra.manual, extra.at || '2026-12-04T15:00:00Z']);
await ord(201, 20, 2, 'paid', { at: '2026-11-27T15:00:00Z' });
await ord(202, 20, 1, 'paid', { at: '2026-11-27T15:05:00Z' });
await ord(203, 20, 4, 'refunded', { at: '2026-11-27T15:06:00Z' });   // refunded: out
await ord(204, 20, 3, 'pending', { at: '2026-11-27T15:07:00Z' });    // abandoned: out
await ord(205, 20, 1, 'failed', { at: '2026-11-27T15:08:00Z' });     // failed: out
await ord(206, 20, 2, 'paid', { at: '2026-11-26T15:00:00Z', manual: true });   // comp: out
await ord(211, 21, 10, 'paid', { at: '2026-12-04T15:00:00Z' });
let e = await call('GET', '/api/admin/sellthrough');
const b20 = e.body.drops.find((x) => String(x.id) === '20'), b21 = e.body.drops.find((x) => String(x.id) === '21');
ok('Batch 20: list 6, 3 bottles on 2 paid orders, 50.0% (refunded, pending, failed and comp left out)', e.status === 200 && b20.listSize === 6 && b20.bottles === 3 && b20.orders === 2 && b20.sellThroughPct === 50 && b20.compBottles === 2 && b20.listSizeSource === 'saved', JSON.stringify(b20));
ok('Batch 20 did not sell out (3 + 2 comp of 10)', b20.soldOut === false && b20.cap === 10);
ok('Batch 21: list 9, 10 bottles, 111.1%, sold out', b21.listSize === 9 && b21.bottles === 10 && b21.sellThroughPct === 111.1 && b21.soldOut === true, JSON.stringify(b21));
ok('newest first: Batch 21 above Batch 20', e.body.drops.findIndex((x) => String(x.id) === '21') < e.body.drops.findIndex((x) => String(x.id) === '20'), JSON.stringify(e.body.drops.map((x) => x.id)));
ok('a drop still scheduled is not listed', await (async () => { await q(`INSERT INTO drops (id,name,price_cents,bottle_cap,status) VALUES (23,'Next week',5000,10,'scheduled')`); const x = await call('GET', '/api/admin/sellthrough'); return !x.body.drops.some((y) => String(y.id) === '23'); })());
ok('Batch 22 (closed, never live, no sales) falls back to an estimate from signup dates', (() => { const x = e.body.drops.find((y) => String(y.id) === '22'); return x && x.listSizeSource === 'estimate' && x.listSize === 9 && x.bottles === 0 && x.sellThroughPct === 0; })(), JSON.stringify(e.body.drops.find((y) => String(y.id) === '22')));
ok('the list size right now is reported (9)', e.body.listSizeNow === 9, String(e.body.listSizeNow));
e = await call('GET', '/api/admin/sellthrough', null, {});
ok('no login → 401', e.status === 401);
e = await call('GET', '/api/admin/sellthrough', null, { 'x-bot-key': 'botkey' });
ok('the bot can read it, and it holds no customer details', e.status === 200 && e.body.drops.length >= 2 && !e.text.includes('@') && !/email|shipping|phone/i.test(e.text), e.text.slice(0, 160));

console.log('\nCorrecting a list size by hand');
r = await call('POST', '/api/admin/drops/20/list-size', { listSize: '4,290' });
e = await call('GET', '/api/admin/sellthrough');
let x20 = e.body.drops.find((x) => String(x.id) === '20');
ok('typed 4,290 → saved, marked as entered by hand, percentage follows (3 ÷ 4290 = 0.1%)', r.status === 200 && x20.listSize === 4290 && x20.listSizeSource === 'manual' && x20.sellThroughPct === 0.1, JSON.stringify(x20));
await call('POST', '/api/admin/drops/20/status', { status: 'live' });
ok('going live again does not overwrite a hand-entered number', (await drop(20)).list_size === 4290);
r = await call('POST', '/api/admin/drops/20/list-size', { listSize: '' });
e = await call('GET', '/api/admin/sellthrough');
x20 = e.body.drops.find((x) => String(x.id) === '20');
// (Its estimate is empty here: nobody in this test's list had signed up by its Nov 27 sale date.)
ok('emptied → the hand-entered number is gone and it is no longer marked manual', r.status === 200 && x20.listSizeSource !== 'manual' && x20.listSize !== 4290 && (await drop(20)).list_size === null && (await drop(20)).list_size_manual === false, JSON.stringify(x20));
for (const bad of ['abc', '-5', '0', '12.5']) {
  r = await call('POST', '/api/admin/drops/20/list-size', { listSize: bad });
  ok(`"${bad}" is refused`, r.status === 400, String(r.status));
}
r = await call('POST', '/api/admin/drops/999/list-size', { listSize: 10 });
ok('unknown drop → 404', r.status === 404, String(r.status));
r = await call('POST', '/api/admin/drops/21/list-size', { listSize: 5 }, { 'x-bot-key': 'botkey' });
ok('the bot cannot change a list size', r.status === 403 && (await drop(21)).list_size === 9, String(r.status));

console.log(`\n${pass} passed, ${fail} failed\n`);
server.close(() => process.exit(fail ? 1 : 0));
