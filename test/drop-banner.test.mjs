// Per-batch buy-page announcement: the switch + text, what the buy page receives
// (one- and two-bottle drops), bot access, and that a duplicate starts with it off.
//   node --import ./test/register.mjs test/drop-banner.test.mjs
import { readFileSync } from 'node:fs';
import http from 'node:http';
import express from 'express';
import cookieParser from 'cookie-parser';
import webpush from 'web-push';

process.env.ADMIN_API_KEY = 'testkey';
process.env.BOT_API_KEY = 'botkey';

let pass = 0, fail = 0;
const ok = (n, c, d) => { if (c) { pass++; console.log(`  PASS  ${n}`); } else { fail++; console.log(`  FAIL  ${n}${d ? ' -> ' + d : ''}`); } };

const dbSrc = readFileSync(new URL('../server/db.js', import.meta.url), 'utf8');
const { q } = await import('../server/db.js');
for (const t of ['drops', 'drop_products', 'orders', 'order_items', 'settings', 'push_subscriptions'])
  await q(dbSrc.match(new RegExp(`CREATE TABLE IF NOT EXISTS ${t} \\([\\s\\S]*?\\);`))[0]);
for (const m of dbSrc.matchAll(/ALTER TABLE drops ADD COLUMN IF NOT EXISTS[^\n;]*/g)) { try { await q(m[0]); } catch (e) {} }

webpush.setVapidDetails = () => {};
webpush.sendNotification = async () => ({ statusCode: 201 });
const checkout = await import('../server/checkout.js');
const { cleanBannerText, dropBanner, BANNER_MAX, previewDropPayload } = checkout;
const { mountAdmin } = await import('../server/admin.js');
const app = express(); app.use(express.json()); app.use(cookieParser('s')); mountAdmin(app);
const server = http.createServer(app); await new Promise((res) => server.listen(0, res));
const base = `http://127.0.0.1:${server.address().port}`;
const call = async (method, p, body, headers = { 'x-admin-key': 'testkey' }) => {
  const x = await fetch(base + p, { method, headers: { 'content-type': 'application/json', ...headers }, body: body ? JSON.stringify(body) : undefined });
  const text = await x.text(); let j = null; try { j = JSON.parse(text); } catch (e) {}
  return { status: x.status, body: j, text };
};
const row = async (id) => (await q(`SELECT banner_on, banner_text, status FROM drops WHERE id=$1`, [id])).rows[0];
const MSG = 'Due to the holidays, all orders will be shipped out Tuesday the 5th.';

console.log('\nThe text');
ok('kept as written', cleanBannerText(MSG) === MSG);
ok('extra spaces and stray control characters are tidied; a line break is kept', cleanBannerText('  Ships  Tuesday\u0000 the 5th.\r\n\r\n\r\n\r\nThanks!  ') === 'Ships Tuesday the 5th.\n\nThanks!', JSON.stringify(cleanBannerText('  Ships  Tuesday\u0000 the 5th.\r\n\r\n\r\n\r\nThanks!  ')));
ok('shown only when on AND there is text', dropBanner({ banner_on: true, banner_text: MSG }) === MSG && dropBanner({ banner_on: false, banner_text: MSG }) === null && dropBanner({ banner_on: true, banner_text: '   ' }) === null && dropBanner({}) === null);

await q(`INSERT INTO drops (id,name,price_cents,bottle_cap,status) VALUES (30,'Batch 30',5000,50,'scheduled'),(31,'Batch 31',5000,50,'live')`);
await q(`INSERT INTO drop_products (drop_id, sort, name, price_cents, bottle_cap) VALUES (31,0,'Batch 31 (Barrel-Aged)',5000,40),(31,1,'Batch 31 (Watermelon)',5500,10)`);

console.log('\nSaving it');
let r = await call('POST', '/api/admin/drops/30/banner', { on: true, text: MSG });
ok('switch on with a message → saved', r.status === 200 && r.body.banner.on === true && r.body.banner.text === MSG && (await row(30)).banner_on === true, r.text);
r = await call('POST', '/api/admin/drops/30/banner', { on: false });
ok('switch off alone keeps the text for next time', r.status === 200 && r.body.banner.on === false && (await row(30)).banner_text === MSG && (await row(30)).banner_on === false, r.text);
r = await call('POST', '/api/admin/drops/30/banner', { on: true });
ok('switch back on alone reuses the saved text', r.status === 200 && r.body.banner.on === true && r.body.banner.text === MSG);
r = await call('POST', '/api/admin/drops/30/banner', { text: 'Ships Monday.' });
ok('changing only the text leaves the switch where it was (on)', r.status === 200 && r.body.banner.on === true && (await row(30)).banner_text === 'Ships Monday.');
r = await call('POST', '/api/admin/drops/30/banner', { on: true, text: '   ' });
ok('switching on with no message is refused, and nothing changes', r.status === 400 && /write the announcement/i.test(r.body.error) && (await row(30)).banner_text === 'Ships Monday.', r.text);
r = await call('POST', '/api/admin/drops/30/banner', { on: false, text: '' });
ok('off + empty clears it', r.status === 200 && (await row(30)).banner_text === null && (await row(30)).banner_on === false);
r = await call('POST', '/api/admin/drops/30/banner', { on: true, text: 'x'.repeat(BANNER_MAX + 1) });
ok(`over ${BANNER_MAX} characters is refused, not cut off`, r.status === 400 && /too long/i.test(r.body.error) && (await row(30)).banner_text === null, r.text);
r = await call('POST', '/api/admin/drops/30/banner', { on: true, text: 'y'.repeat(BANNER_MAX) });
ok(`exactly ${BANNER_MAX} is accepted`, r.status === 200 && (await row(30)).banner_text.length === BANNER_MAX);
for (const [label, body] of [['nothing sent', {}], ['on is not true/false', { on: 'yes' }], ['text is not a string', { text: 5 }]]) {
  r = await call('POST', '/api/admin/drops/30/banner', body);
  ok(`${label} → 400`, r.status === 400, r.text);
}
r = await call('POST', '/api/admin/drops/999/banner', { on: false });
ok('unknown drop → 404', r.status === 404);
r = await call('POST', '/api/admin/drops/30/banner', { on: false }, {});
ok('no login → 401', r.status === 401);

console.log('\nWhile the drop is live, and on a two-bottle drop');
r = await call('POST', '/api/admin/drops/31/banner', { on: true, text: MSG });
ok('a LIVE two-bottle drop can be given a banner', r.status === 200 && (await row(31)).status === 'live' && (await row(31)).banner_on === true, r.text);
let pv = await previewDropPayload(31, 'buy');
ok('the buy page receives it, alongside both bottles', pv.banner === MSG && pv.multi === true && pv.products.length === 2, JSON.stringify({ b: pv.banner, m: pv.multi }));
await call('POST', '/api/admin/drops/31/banner', { on: false });
pv = await previewDropPayload(31, 'buy');
ok('switched off → the buy page gets no banner', pv.banner === null);
await call('POST', '/api/admin/drops/30/banner', { on: true, text: '<b>Sale</b> <script>alert(1)</script>' });
pv = await previewDropPayload(30, 'buy');
ok('a one-bottle drop gets it too; markup is passed through as plain text for the page to show literally', pv.multi === false && pv.banner === '<b>Sale</b> <script>alert(1)</script>', JSON.stringify(pv.banner));
const buyJs = readFileSync(new URL('../public/buy/buy.js', import.meta.url), 'utf8');
ok('the buy page writes it with textContent (never innerHTML)', /bt\.textContent = d\.banner/.test(buyJs) && !/innerHTML[^;\n]*d\.banner/.test(buyJs));
pv = await previewDropPayload(30, 'countdown');
ok('the countdown view carries no banner', pv.banner === undefined);

console.log('\nAdmin list and the bot');
// (The drops list itself uses a query the in-memory test database cannot run; it
// is exercised against real Postgres by hand. Here: the list selects both fields.)
const adminSrc = readFileSync(new URL('../server/admin.js', import.meta.url), 'utf8');
ok('GET /api/admin/drops selects each batch’s switch and text', /d\.image,\s+d\.banner_on, d\.banner_text,/.test(adminSrc));
r = await call('POST', '/api/admin/drops/31/banner', { on: true, text: 'Orders ship Jan 5.' }, { 'x-bot-key': 'botkey' });
ok('the bot can set it, even on the live drop', r.status === 200 && (await row(31)).banner_text === 'Orders ship Jan 5.' && (await row(31)).banner_on === true, r.text);
r = await call('GET', '/api/admin/bot/manifest', null, { 'x-bot-key': 'botkey' });
ok('it is listed in the bot manifest', r.status === 200 && /drops\/:id\/banner/.test(r.text));

console.log('\nDuplicating a batch');
r = await call('POST', '/api/admin/drops/31/duplicate');
const copy = await row(r.body.id);
ok('the copy starts with the banner off and blank, even though the original has it on', r.status === 200 && copy.banner_on === false && copy.banner_text === null && (await row(31)).banner_on === true, JSON.stringify(copy));
const copied = (await q(`SELECT COUNT(*)::int n FROM drop_products WHERE drop_id = $1`, [r.body.id])).rows[0].n;
ok('and still copies both bottles', copied === 2, String(copied));

console.log(`\n${pass} passed, ${fail} failed\n`);
server.close(() => process.exit(fail ? 1 : 0));
