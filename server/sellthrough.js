// Sell-through: how much of the email list a drop converted.
//   sell-through % = bottles sold ÷ email list size when the drop went out
//
// The list size is saved on the drop the moment it goes live (drops.list_size),
// so the figure does not drift as the list keeps growing. Drops that went out
// before that was recorded have no saved number; for those the list size is
// worked out from the signup dates (who was on the list, and not unsubscribed,
// at the time) and marked as an estimate. Either can be overridden by hand.
import { q } from './db.js';

// Who counts as "on the list" — the SAME rule as the Overview's "Total list
// size" card (active, not archived, not one of the owner's own test devices),
// so the number saved on a drop matches the one the admin already shows.
export const LIST_WHERE = `unsubscribed_at IS NULL AND archived_at IS NULL AND ip_hash NOT IN (SELECT ip_hash FROM internal_ips)`;

// Save the current list size on a drop that has just gone live. Only the first
// time: a drop that is closed and re-opened keeps its original number. Never
// throws — going live must not fail because a statistic could not be saved.
export async function saveDropListSize(dropId, run = q) {
  try {
    const n = (await run(`SELECT COUNT(*)::int AS n FROM subscribers WHERE ${LIST_WHERE}`)).rows[0].n;
    await run(`UPDATE drops SET list_size = $1, list_size_at = now() WHERE id = $2 AND list_size IS NULL`, [n, dropId]);
    return n;
  } catch (e) {
    console.error('[sellthrough] could not save the list size for drop', dropId, e?.message || e);
    return null;
  }
}

const ms = (v) => { const t = v ? new Date(v).getTime() : NaN; return Number.isFinite(t) ? t : null; };

// drops:       [{ id, name, status, bottle_cap, opens_at, created_at, list_size, list_size_at, list_size_manual }]
// orderAgg:    [{ drop_id, comp, orders, bottles, first_paid }]  paid orders only, one row per drop × comp/not
// productCaps: [{ drop_id, n, cap }]                              bottles-per-drop for multi-bottle drops
// subscribers: [{ created_at, unsubscribed_at }]                  not archived, not internal — for estimates
// Returns one row per drop, newest first. Counts only: no customer details.
export function buildSellThrough({ drops = [], orderAgg = [], productCaps = [], subscribers = [] } = {}) {
  const sales = new Map();
  for (const r of orderAgg) {
    const k = String(r.drop_id);
    const s = sales.get(k) || { orders: 0, bottles: 0, compBottles: 0, firstPaid: null };
    if (r.comp) s.compBottles += Number(r.bottles) || 0;
    else {
      s.orders += Number(r.orders) || 0;
      s.bottles += Number(r.bottles) || 0;
      const t = ms(r.first_paid);
      if (t != null && (s.firstPaid == null || t < s.firstPaid)) s.firstPaid = t;
    }
    sales.set(k, s);
  }
  const caps = new Map(productCaps.map((r) => [String(r.drop_id), r]));

  // Signup / unsubscribe times, for "how many were on the list at time T".
  const subs = subscribers.map((s) => [ms(s.created_at), ms(s.unsubscribed_at)]).filter((s) => s[0] != null);
  const listAt = (t) => subs.reduce((n, [joined, left]) => n + (joined <= t && (left == null || left > t) ? 1 : 0), 0);

  const rows = drops.map((d) => {
    const s = sales.get(String(d.id)) || { orders: 0, bottles: 0, compBottles: 0, firstPaid: null };
    // A two-bottle drop's cap is the sum of its bottles' caps (same rule as the buy page).
    const pc = caps.get(String(d.id));
    const cap = pc && Number(pc.n) > 1 ? (Number(pc.cap) || 0) : (Number(d.bottle_cap) || 0);
    // When it went out: the first real sale, else when it went live, else its set date.
    const when = s.firstPaid ?? ms(d.list_size_at) ?? ms(d.opens_at) ?? ms(d.created_at);

    let listSize = d.list_size == null ? null : Number(d.list_size);
    let listSizeSource = listSize == null ? null : (d.list_size_manual ? 'manual' : 'saved');
    if (listSize == null && when != null && subs.length) {
      const est = listAt(when);
      if (est > 0) { listSize = est; listSizeSource = 'estimate'; }
    }
    const soldOut = d.status === 'soldout' || (cap > 0 && s.bottles + s.compBottles >= cap);
    return {
      id: d.id, name: d.name || null, status: d.status,
      date: when != null ? new Date(when).toISOString() : null,
      listSize, listSizeSource,
      bottles: s.bottles, orders: s.orders, compBottles: s.compBottles,
      cap, soldOut,
      sellThroughPct: listSize > 0 ? Math.round((s.bottles / listSize) * 1000) / 10 : null,
      _t: when ?? 0,
    };
  });
  rows.sort((a, b) => (b._t - a._t) || (Number(b.id) - Number(a.id)));
  rows.forEach((r) => { delete r._t; });
  return rows;
}
