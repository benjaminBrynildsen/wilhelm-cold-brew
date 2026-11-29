// Wilhelm — thank-you page. Reads the order by Stripe session id (?s=) or
// payment-intent id (?pi=, on-page checkout) and personalizes the confirmation.
// Fires the internal `purchased` event and the X purchase pixel (once, on paid).
(function () {
  var line = document.getElementById('line');
  var meta = document.getElementById('meta');
  var params = new URLSearchParams(location.search);
  var sid = params.get('s');
  var pid = params.get('pi');

  // X (Twitter) purchase conversion event tag. Create a "Purchase" event in X
  // Events Manager (pixel rcsfa) and paste its id here, e.g. 'tw-rcsfa-xxxxx'.
  // Until set, the X purchase pixel stays dark so we never fire a broken event.
  var TW_PURCHASE_EVENT = null;

  function money(c) { return c == null ? null : '$' + (c / 100).toFixed(2); }
  function fund(ev, data) { try { if (window.wilhelmTrack) window.wilhelmTrack(ev, data || {}); } catch (e) {} }
  // Fire the purchase conversion to every ad platform present. Guarded so each is
  // a no-op until that platform's base pixel is installed / event id is set.
  function pixel(amountCents, orderId, o) {
    if (amountCents == null) return;
    // Once per order per browser: reloading or re-opening the confirmation must
    // not report the sale to the ad platforms a second time.
    var onceKey = 'wilhelm_purchase_' + (orderId || '');
    try { if (orderId && localStorage.getItem(onceKey)) return; if (orderId) localStorage.setItem(onceKey, '1'); } catch (e) {}
    var value = (amountCents / 100).toFixed(2);
    try {
      if (TW_PURCHASE_EVENT && window.twq) {
        window.twq('event', TW_PURCHASE_EVENT, { value: value, currency: 'USD' });
      }
    } catch (e) {}
    try {
      // Meta Purchase is a standard event (no custom id needed) — fires once the
      // Meta base pixel is added to the page. eventID dedupes against any CAPI.
      if (window.fbq) {
        // Advanced matching: give Meta the buyer's email (it hashes it in the
        // browser) so the sale can be matched to the ad click that led to it.
        if (window.__META_PIXEL_ID && o && o.email) window.fbq('init', window.__META_PIXEL_ID, { em: String(o.email).trim().toLowerCase() });
        var data = { value: Number(value), currency: 'USD' };
        if (o && o.quantity) data.num_items = o.quantity;
        window.fbq('track', 'Purchase', data, orderId ? { eventID: 'order-' + orderId } : undefined);
      }
    } catch (e) {}
  }

  var url = pid ? '/api/order/by-intent/' + encodeURIComponent(pid)
          : sid ? '/api/order/' + encodeURIComponent(sid) : null;
  if (!url) { fund('purchased', {}); return; }

  // The payment confirms in the browser a moment before Stripe's webhook marks the
  // order paid, so the first look can still say "pending". Check again a few
  // times (2s, 5s, 10s) — otherwise the confirmation, and the purchase pixels that
  // hang off it, would be missed whenever the webhook is a beat behind.
  var RETRY_MS = [2000, 5000, 10000];
  var counted = false;
  function show(o, attempt) {
    var name = o.shipping_name ? o.shipping_name.split(' ')[0] : null;
    var total = money(o.amount_total_cents);
    var qty = o.quantity && o.quantity > 1 ? o.quantity + ' bottles' : 'bottle';
    if (o.status === 'paid') {
      line.innerHTML = (name ? 'Thank you, <strong>' + name + '</strong>. ' : 'Thank you. ')
        + 'Your ' + qty + ' of Wilhelm Cold Brew '
        + (o.quantity > 1 ? 'are' : 'is') + ' reserved'
        + (o.drop_name ? ' from <strong>' + o.drop_name + '</strong>' : '') + '.';
      if (total) meta.textContent = 'CHARGED ' + total + ' · SMALL BATCH · ST. LOUIS, MO';
      pixel(o.amount_total_cents, o.id, o); // single source of truth for the purchase pixel
    } else {
      // Webhook may not have landed yet — reassure rather than alarm.
      line.textContent = 'Thank you. We’re finalizing your order — a confirmation email is on its way.';
      if (attempt < RETRY_MS.length) setTimeout(function () { load(attempt + 1); }, RETRY_MS[attempt]);
    }
    // The internal "purchased" event is counted once per page view, whatever the status.
    if (!counted) { counted = true; fund('purchased', { amount: o.amount_total_cents, status: o.status }); }
  }
  function load(attempt) {
    fetch(url, { headers: { Accept: 'application/json' } })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (o) {
        if (!o) { if (!counted) { counted = true; fund('purchased', {}); } return; }
        show(o, attempt);
      })
      .catch(function () { if (!counted) { counted = true; fund('purchased', {}); } });
  }
  load(0);
})();
