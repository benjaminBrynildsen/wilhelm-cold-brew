// Buyer attribution: which ad source the people who BOUGHT came from.
//
// Orders don't carry the ad that found the customer — the ad tags (utm_*) are
// saved when someone joins the list. So each paid order is matched to its
// buyer's subscriber record by email, and the order is credited to that signup's
// source → campaign / ad set → ad. Pure functions over plain rows (no database
// here), so the numbers are easy to test and the admin and the bot read exactly
// the same thing. The output holds counts and money only: no emails, no names.
import { signupSourceLabel, sourceKey } from './source-label.js';

// Same rule as the database's norm_email(): lowercase, drop "+tag", and for Gmail
// drop the dots — so a buyer who signed up as j.doe+x@gmail.com and paid as
// jdoe@gmail.com is still one person.
export function normEmail(e) {
  const s = String(e || '').trim().toLowerCase();
  const at = s.lastIndexOf('@');
  if (at < 1) return s;
  let local = s.slice(0, at).split('+')[0];
  let domain = s.slice(at + 1);
  if (domain === 'gmail.com' || domain === 'googlemail.com') { local = local.replace(/\./g, ''); domain = 'gmail.com'; }
  return local + '@' + domain;
}

const clean = (v) => { const s = String(v == null ? '' : v).trim(); return s || null; };

// Where one order is credited. `tags` is the row carrying the ad tags: the
// buyer's subscriber record (by:'signup') or the order itself (by:'order').
function creditOf(tags, by, hasSubscriber) {
  if (by === 'signup' && !hasSubscriber) return { key: 'no-signup', label: 'Not on the list', campaign: null, adSet: null, ad: null };
  const label = signupSourceLabel({ utmSource: tags.utm_source, fbclid: tags.fbclid, twclid: tags.twclid });
  return {
    key: label ? sourceKey(label) : 'direct',
    label: label || (by === 'signup' ? 'Direct / untagged' : 'No link tag'),
    campaign: clean(tags.utm_campaign), adSet: clean(tags.utm_term), ad: clean(tags.utm_content),
  };
}

const blank = () => ({ orders: 0, bottles: 0, revenueCents: 0, _buyers: new Set() });
const add = (node, o, buyer) => { node.orders += 1; node.bottles += o.bottles; node.revenueCents += o.revenueCents; node._buyers.add(buyer); };
const done = (node) => { node.buyers = node._buyers.size; delete node._buyers; return node; };
const rank = (a, b) => (b.revenueCents - a.revenueCents) || (b.orders - a.orders) || String(a.label || a.campaign || a.ad || '').localeCompare(String(b.label || b.campaign || b.ad || ''));

// orders:      [{ id, email, quantity, amount_total_cents, refund_cents, paid_at, created_at, utm_*, twclid, fbclid }]
//              — already limited to the paid, non-comp orders in scope.
// subscribers: [{ email, utm_source, utm_medium, utm_campaign, utm_content, utm_term, twclid, fbclid, created_at }]
// by:          'signup' (where the buyer first joined the list) | 'order' (the link they bought from)
// daily:       also return a per-day series (days in `tz`), for cost-per-buyer by day
export function buildAttribution({ orders, subscribers = [], by = 'signup', daily = false, tz = 'America/Chicago' } = {}) {
  // One subscriber per person: the EARLIEST record wins (first touch).
  const subs = new Map();
  if (by === 'signup') {
    for (const s of subscribers) {
      const k = normEmail(s.email); if (!k) continue;
      const cur = subs.get(k);
      if (!cur || new Date(s.created_at || 0) < new Date(cur.created_at || 0)) subs.set(k, s);
    }
  }
  const dayFmt = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' });

  const totals = blank();
  const bySource = new Map();   // key → source node (+ campaigns map)
  const byDay = new Map();      // 'YYYY-MM-DD' → { totals node, sources map }

  for (const row of orders || []) {
    const o = {
      bottles: Number(row.quantity) || 0,
      revenueCents: Math.max(0, (Number(row.amount_total_cents) || 0) - (Number(row.refund_cents) || 0)),
    };
    const email = normEmail(row.email);
    const buyer = email || ('order:' + row.id);          // a paid order with no email is still one buyer
    const sub = by === 'signup' ? subs.get(email) : null;
    const c = creditOf(by === 'signup' ? (sub || {}) : row, by, !!sub);

    add(totals, o, buyer);

    let src = bySource.get(c.key);
    if (!src) { src = Object.assign(blank(), { key: c.key, label: c.label, _campaigns: new Map() }); bySource.set(c.key, src); }
    add(src, o, buyer);

    const ck = (c.campaign || '') + '\u0000' + (c.adSet || '');
    let camp = src._campaigns.get(ck);
    if (!camp) { camp = Object.assign(blank(), { campaign: c.campaign, adSet: c.adSet, _ads: new Map() }); src._campaigns.set(ck, camp); }
    add(camp, o, buyer);

    const ak = c.ad || '';
    let ad = camp._ads.get(ak);
    if (!ad) { ad = Object.assign(blank(), { ad: c.ad }); camp._ads.set(ak, ad); }
    add(ad, o, buyer);

    if (daily) {
      const when = row.paid_at || row.created_at;
      const day = when ? dayFmt.format(new Date(when)) : 'unknown';
      let d = byDay.get(day);
      if (!d) { d = { node: blank(), sources: new Map() }; byDay.set(day, d); }
      add(d.node, o, buyer);
      let ds = d.sources.get(c.key);
      if (!ds) { ds = Object.assign(blank(), { key: c.key, label: c.label }); d.sources.set(c.key, ds); }
      add(ds, o, buyer);
    }
  }

  const sources = [...bySource.values()].map((src) => {
    const campaigns = [...src._campaigns.values()].map((camp) => {
      const ads = [...camp._ads.values()].map(done).sort(rank);
      delete camp._ads;
      return Object.assign(done(camp), { ads });
    }).sort(rank);
    delete src._campaigns;
    return Object.assign(done(src), { campaigns });
  }).sort(rank);

  const out = { by, totals: done(totals), sources };
  if (daily) {
    out.days = [...byDay.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([day, d]) => ({
      day, ...done(d.node), sources: [...d.sources.values()].map(done).sort(rank),
    }));
  }
  return out;
}
