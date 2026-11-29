// SMS opt-in end to end on the server: consent is required, proof of consent is
// stored, and a subscriber is only marked "synced to Mailchimp" after a read-back
// shows Mailchimp really has them as SMS-subscribed. Mailchimp is a fetch stub.
//   node --import ./test/register.mjs test/sms-consent-mailchimp.test.mjs
import { readFileSync } from 'node:fs';
import webpush from 'web-push';

process.env.MAILCHIMP_API_KEY = 'testkey-us21';
process.env.MAILCHIMP_LIST_ID = '492102';            // the numeric WEB id from Mailchimp's URL
process.env.SIGNUP_ALERT_DELAY_MS = '50';

// ── Mailchimp stub ──────────────────────────────────────────────────────────
// members: email-hash → what Mailchimp "stored". mode decides what a member PUT
// that carries sms_* fields does:  take = stores them · ignore = 200 but drops
// them (the silent failure) · reject = 400.
const mc = { calls: [], members: new Map(), mode: 'take' };
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, opts = {}) => {
  const u = String(url);
  if (!u.includes('api.mailchimp.com')) return realFetch(url, opts);
  const method = (opts.method || 'GET').toUpperCase();
  const path = u.split('/3.0')[1];
  const body = opts.body ? JSON.parse(opts.body) : null;
  mc.calls.push({ method, path, body });
  const json = (status, obj) => ({ ok: status < 400, status, json: async () => obj, text: async () => JSON.stringify(obj) });
  if (path.startsWith('/lists?')) return json(200, { lists: [{ id: 'a1b2c3d4e5', web_id: 492102, name: 'Wilhelm Cold Brew' }, { id: 'ffffffffff', web_id: 111, name: 'Other' }] });
  const m = path.match(/^\/lists\/([^/]+)\/members\/([a-f0-9]{32})/);
  if (!m) return json(404, { title: 'Resource Not Found' });
  if (m[1] !== 'a1b2c3d4e5') return json(404, { title: 'Resource Not Found', detail: 'The requested resource could not be found.' });
  const key = m[2];
  if (method === 'PUT') {
    const cur = mc.members.get(key) || { email_address: body.email_address, status: body.status_if_new || 'subscribed' };
    if (body.sms_phone_number) {
      if (mc.mode === 'reject') return json(400, { title: 'Invalid Resource', detail: 'SMS is not enabled for this audience.' });
      if (mc.mode === 'take') { cur.sms_phone_number = body.sms_phone_number; cur.sms_subscription_status = body.sms_subscription_status; }
    }
    mc.members.set(key, cur);
    return json(200, cur);
  }
  const cur = mc.members.get(key);
  return cur ? json(200, cur) : json(404, { title: 'Resource Not Found' });
};
const smsPuts = () => mc.calls.filter((c) => c.method === 'PUT' && c.body && c.body.sms_phone_number);

const { memDb } = await import('./pg-mem-shim.mjs');
memDb.public.registerFunction({ name: 'norm_email', args: ['text'], returns: 'text', implementation: (s) => (s == null ? s : String(s).trim().toLowerCase()) });
const dbSrc = readFileSync(new URL('../server/db.js', import.meta.url), 'utf8');
const { q } = await import('../server/db.js');
for (const t of ['subscribers', 'settings', 'push_subscriptions'])
  await q(dbSrc.match(new RegExp(`CREATE TABLE IF NOT EXISTS ${t} \\([\\s\\S]*?\\);`))[0]);
for (const m of dbSrc.matchAll(/ALTER TABLE subscribers ADD COLUMN IF NOT EXISTS[^\n;]*/g)) { try { await q(m[0]); } catch (e) {} }
webpush.setVapidDetails = () => {}; webpush.sendNotification = async () => ({ statusCode: 201 });

const mailchimp = await import('../server/mailchimp.js');
const { subscribe } = await import('../server/ingest.js');

let pass = 0, fail = 0;
const ok = (n, c, d) => { if (c) { pass++; console.log(`  PASS  ${n}`); } else { fail++; console.log(`  FAIL  ${n}${d ? ' -> ' + d : ''}`); } };
const settle = (ms = 250) => new Promise((r) => setTimeout(r, ms));
const go = (body) => new Promise((resolve) => {
  const req = { body, headers: { 'user-agent': 'Mozilla/5.0 (iPhone)', 'x-forwarded-for': '203.0.113.9' }, ip: '203.0.113.9', socket: { remoteAddress: '203.0.113.9' }, cookies: {}, get: () => '' };
  const res = { statusCode: 200, status(c) { this.statusCode = c; return this; }, json(j) { resolve({ status: this.statusCode, body: j }); } };
  subscribe(req, res);
});
const row = async (email) => (await q(`SELECT phone, sms_consent, sms_consent_at, sms_synced_at, sms_consent_ip_hash, sms_consent_method FROM subscribers WHERE email=$1`, [email])).rows[0];
// Quiet the expected "[mailchimp] push SMS opt-in failed" warnings but keep them to assert on.
const warns = []; const realWarn = console.warn; console.warn = (...a) => { warns.push(a.join(' ')); };

console.log('\nAudience id: a numeric MAILCHIMP_LIST_ID (the web id) resolves to the API id');
ok('492102 → a1b2c3d4e5', (await mailchimp.mcListId()) === 'a1b2c3d4e5');
ok('config summary never exposes the key', (() => { const c = mailchimp.mcConfigSummary(); return c.keySet === true && c.datacenter === 'us21' && c.listIdEnv === '492102' && !JSON.stringify(c).includes('testkey'); })());

console.log('\nEmail-only signup: no SMS subscription');
mc.calls.length = 0;
let r = await go({ email: 'only-email@gmail.com', elapsed_ms: 9000 }); await settle();
let s = await row('only-email@gmail.com');
ok('signup accepted', r.status === 200 && r.body.ok);
ok('no phone, no SMS consent stored', s.phone == null && s.sms_consent === false && s.sms_consent_at == null && s.sms_synced_at == null, JSON.stringify(s));
ok('nothing SMS sent to Mailchimp', smsPuts().length === 0, JSON.stringify(smsPuts()));

console.log('\nA phone number WITHOUT consent is never an opt-in');
mc.calls.length = 0;
r = await go({ email: 'phone-no-consent@gmail.com', phone: '(314) 555-0101', elapsed_ms: 9000 }); await settle();
s = await row('phone-no-consent@gmail.com');
ok('phone not stored, consent false', s.phone == null && s.sms_consent === false, JSON.stringify(s));
ok('nothing SMS sent to Mailchimp', smsPuts().length === 0);
r = await go({ email: 'consent-string@gmail.com', phone: '3145550102', smsConsent: 'true', elapsed_ms: 9000 }); await settle();
ok('consent must be a real true, not the text "true"', (await row('consent-string@gmail.com')).sms_consent === false);

console.log('\nBox checked, Mailchimp takes it → synced only after the read-back');
mc.calls.length = 0; mc.mode = 'take';
r = await go({ email: 'box@gmail.com', phone: '(314) 555-0103', smsConsent: true, smsConsentBox: true, elapsed_ms: 9000 }); await settle();
s = await row('box@gmail.com');
ok('phone stored in +1 format, consent + timestamp set', s.phone === '+13145550103' && s.sms_consent === true && !!s.sms_consent_at, JSON.stringify(s));
ok('proof of consent: method "checkbox" and a hashed IP (not the raw IP)', s.sms_consent_method === 'checkbox' && !!s.sms_consent_ip_hash && !String(s.sms_consent_ip_hash).includes('203.0.113'), JSON.stringify(s));
const put = smsPuts()[0];
ok('Mailchimp got the number with status "subscribed" on the right audience', !!put && put.body.sms_phone_number === '+13145550103' && put.body.sms_subscription_status === 'subscribed' && put.path.startsWith('/lists/a1b2c3d4e5/members/'), JSON.stringify(put));
ok('a read-back followed the push', mc.calls.some((c) => c.method === 'GET' && /sms_subscription_status/.test(c.path)));
ok('marked synced', !!s.sms_synced_at);

console.log('\nBox checked, but Mailchimp answers 200 and silently drops the SMS fields');
mc.calls.length = 0; mc.mode = 'ignore'; warns.length = 0;
r = await go({ email: 'ignored@gmail.com', phone: '3145550104', smsConsent: true, smsConsentBox: true, elapsed_ms: 9000 }); await settle();
s = await row('ignored@gmail.com');
ok('consent still recorded on the site', s.sms_consent === true && s.phone === '+13145550104');
ok('NOT marked synced', s.sms_synced_at == null, String(s.sms_synced_at));
ok('logged with the searchable prefix', warns.some((w) => w.includes('[mailchimp] push SMS opt-in failed') && w.includes('ignored@gmail.com')), warns.join(' | '));

console.log('\nMailchimp rejects the SMS fields outright');
mc.mode = 'reject'; warns.length = 0;
r = await go({ email: 'rejected@gmail.com', phone: '3145550105', smsConsent: true, smsConsentBox: true, elapsed_ms: 9000 }); await settle();
s = await row('rejected@gmail.com');
ok('signup itself still succeeds', r.status === 200 && r.body.ok);
ok('NOT marked synced, failure logged with Mailchimp’s reason', s.sms_synced_at == null && warns.some((w) => w.includes('push SMS opt-in failed') && w.includes('SMS is not enabled')), warns.join(' | '));

console.log('\nAn existing email subscriber adds SMS later');
mc.mode = 'take';
r = await go({ email: 'only-email@gmail.com', phone: '3145550106', smsConsent: true, smsConsentBox: true, smsOnly: true, elapsed_ms: 9000 }); await settle();
s = await row('only-email@gmail.com');
ok('number + consent attached to the same subscriber and synced', s.phone === '+13145550106' && s.sms_consent === true && s.sms_consent_method === 'checkbox' && !!s.sms_synced_at, JSON.stringify(s));

console.log('\nOlder page (no box flag) is recorded as such');
r = await go({ email: 'legacy@gmail.com', phone: '3145550107', smsConsent: true, elapsed_ms: 9000 }); await settle();
ok('method recorded as "button", not "checkbox"', (await row('legacy@gmail.com')).sms_consent_method === 'button');

console.warn = realWarn;
console.log(`\n${pass} passed, ${fail} failed\n`);
process.exit(fail ? 1 : 0);
