// Wilhelm — sold-out page. Everyone here came from the drop email, so they're
// already subscribed. Instead of capturing email, we capture DEMAND: "would
// you have bought?" — which tells us how big to make the next batch. The choice
// is recorded as a journey event (soldout_demand) so it's queryable.
(function () {
  var missed = document.getElementById('missed');
  var joined = document.getElementById('joined');
  var nextDate = document.getElementById('next-date');
  var fbH = document.getElementById('fb-h');
  var fbP = document.getElementById('fb-p');
  var eyebrow = document.getElementById('so-eyebrow');
  var h1 = document.getElementById('so-h1');
  var notesCard = document.getElementById('so-notes-card');
  var notesTitle = document.getElementById('notes-title');
  var notesList = document.getElementById('notes-list');
  var notesSpec = document.getElementById('notes-spec');

  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]; }); }
  function variant() { try { return localStorage.getItem('wilhelm_drink_hl') || localStorage.getItem('wilhelm_drink_variant') || null; } catch (e) { return null; } }
  function fund(ev, data) { try { if (window.wilhelmTrack) window.wilhelmTrack(ev, data || {}); } catch (e) {} }

  // ── Admin batch preview (/sold-out/?preview=1&drop=<id>[&view=countdown]) ──
  // Shows this page for one chosen batch. Data comes from the admin-only preview
  // endpoint; analytics and pixels are off (?preview=1) and the SMS signup is
  // stopped, so nothing here reaches the list or the stats.
  var PV = (function () {
    try {
      var q = new URLSearchParams(location.search), id = q.get('drop') || '';
      if (q.get('preview') === '1' && /^\d+$/.test(id)) return { drop: id, view: q.get('view') === 'countdown' ? 'countdown' : 'soldout' };
    } catch (e) {}
    return null;
  })();
  var DROP_URL = PV ? '/api/admin/drops/' + PV.drop + '/preview?view=' + PV.view : '/api/drop/current';
  var pvStatus = 0;
  function previewBar(info) {
    info.drop = PV.drop; info.view = PV.view;
    if (window.wilhelmPreviewBar) return window.wilhelmPreviewBar(info);
    var sc = document.createElement('script'); sc.src = '/preview-bar.js';
    sc.onload = function () { if (window.wilhelmPreviewBar) window.wilhelmPreviewBar(info); };
    document.head.appendChild(sc);
  }

  fund('soldout_view', { variant: variant() });

  // The batch this visitor just missed — powers the demand vote + the batch card.
  var soldOutDropId = null;
  var dropSettled = false;
  var notes = { name: null, notes: null, origin: null, varietal: null, elevation: null, roast: null };

  // Exact sell-out speed, hours + minutes: "4h 40m", "12m", "1h", "1d 3h".
  function speedPhrase(secs) {
    if (!secs || secs < 60) return 'under a minute';
    var totalMin = Math.round(secs / 60);
    var d = Math.floor(totalMin / 1440);
    var h = Math.floor((totalMin % 1440) / 60);
    var m = totalMin % 60;
    if (d > 0) return d + 'd' + (h > 0 ? ' ' + h + 'h' : '');
    if (h > 0) return h + 'h' + (m > 0 ? ' ' + m + 'm' : '');
    return m + 'm';
  }

  // ── Between-batches countdown (phase 'countdown') ──
  var cdTimer = null;
  function startCountdown(nextAt, batchLabel) {
    var view = document.getElementById('countdown-view');
    var missedEl = document.getElementById('missed');
    if (missedEl) missedEl.hidden = true;
    if (view) view.hidden = false;
    document.body.classList.add('cd-mode');
    var be = document.getElementById('cd-batch'); if (be && batchLabel) be.textContent = batchLabel;
    fund('soldout_countdown_view', { variant: variant() });
    var grid = document.getElementById('cd-grid');
    var soon = document.getElementById('cd-soon');
    var whenWrap = document.getElementById('cd-when-wrap');
    if (!nextAt) { if (soon) soon.hidden = false; return; }
    var target = new Date(nextAt).getTime();
    if (isNaN(target)) { if (soon) soon.hidden = false; return; }
    var when = document.getElementById('cd-when');
    if (when) {
      var dt = new Date(nextAt);
      // Day only — the drop may open early for text subscribers, so don't
      // advertise the exact open time here.
      when.textContent = dt.toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric' });
    }
    if (whenWrap) whenWrap.hidden = false;
    if (grid) grid.hidden = false;
    var cd = { d: document.getElementById('cd-d'), h: document.getElementById('cd-h'), m: document.getElementById('cd-m'), s: document.getElementById('cd-s') };
    function bump(el) { if (!el) return; el.classList.remove('bump'); void el.offsetWidth; el.classList.add('bump'); }
    function setCell(el, val) { if (!el) return; var s = String(val); if (el.textContent !== s) { el.textContent = s; bump(el); } }
    function tick() {
      var left = Math.max(0, Math.floor((target - Date.now()) / 1000));
      var d = Math.floor(left / 86400); left -= d * 86400;
      var h = Math.floor(left / 3600); left -= h * 3600;
      var m = Math.floor(left / 60); var s = left - m * 60;
      if (!cd.d) { clearInterval(cdTimer); return; }
      setCell(cd.d, d); setCell(cd.h, h); setCell(cd.m, m); setCell(cd.s, s);
    }
    tick();
    cdTimer = setInterval(tick, 1000);
  }

  // Show the real batch identity + how fast it went, and the next-drop date.
  var dropFetch = fetch(DROP_URL, { headers: { Accept: 'application/json' }, credentials: 'same-origin' })
    .then(function (r) { if (PV && !r.ok) { pvStatus = r.status; throw new Error('preview ' + r.status); } return r.json(); })
    .then(function (d) {
      if (PV) previewBar({ name: d.previewName, status: d.previewStatus });
      // A batch is LIVE right now — they followed a stale /sold-out link (an old
      // drop email, a bookmark). Send them to the order page instead of showing a
      // sold-out prompt and recording a bogus "would've bought" vote on a live drop.
      if (d && d.available) { location.replace(PV ? '/buy/?preview=1&drop=' + PV.drop : '/buy'); return; }
      if (d && d.dropId != null) soldOutDropId = d.dropId;
      // Between batches: no last-batch talk — just a countdown to the next one.
      if (d && d.phase === 'countdown') { startCountdown(d.nextDropAt, d.nextBatch); return; }
      var m = d && d.missed;
      if (m) {
        notes = { name: m.name, notes: m.tastingNotes, origin: m.origin, varietal: m.varietal, elevation: m.elevation, roast: m.roast };
        if (m.name && eyebrow) eyebrow.innerHTML = '✦&nbsp;&nbsp;' + esc(m.name).toUpperCase() + ' — SOLD OUT';
        if (h1) {
          if (m.soldOutSeconds) h1.innerHTML = 'Gone in <em>' + esc(speedPhrase(m.soldOutSeconds)) + '.</em>';
          else h1.innerHTML = 'Gone in <em>minutes.</em>';
        }
        // Show the inline tasting card once we know there's something to show.
        if (notesCard && (m.tastingNotes || m.origin || m.varietal || m.elevation || m.roast)) {
          renderNotes();
          notesCard.hidden = false;
          fund('soldout_tasting_shown', { dropId: soldOutDropId });
        }
      }
      if (d && d.nextDropAt && nextDate) {
        var dt = new Date(d.nextDropAt);
        // Day only — don't advertise the exact open time (early access for texts).
        nextDate.textContent = dt.toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric' });
      }
    })
    .catch(function () { if (PV) previewBar({ error: pvStatus === 401 ? 'login' : 'load' }); })
    .then(function () { dropSettled = true; });

  // ── Tasting notes modal (same gold card as the buy page) ──
  var DEFAULT_NOTES = [
    'Vanilla Bean — soft, the first thing you meet on the tongue',
    'Charred Oak — a whisper of smoke, the cask saying hello',
    'Dark Cherry — stone fruit, not sweet; almost grown-up',
    'Cocoa Nib — bittersweet, dry, lingering long after the sip',
  ].join('\n');
  function renderSpec() {
    if (!notesSpec) return;
    var items = [['Origin & Region', notes.origin], ['Varietal', notes.varietal], ['Elevation', notes.elevation], ['Roast', notes.roast]]
      .filter(function (x) { return x[1]; });
    notesSpec.innerHTML = items.map(function (x) {
      return '<div class="spec-item"><span class="spec-k">' + esc(x[0]) + '</span><span class="spec-v">' + esc(x[1]) + '</span></div>';
    }).join('');
    notesSpec.hidden = items.length === 0;
  }
  function renderNotes() {
    if (notesTitle) notesTitle.textContent = notes.name || 'Wilhelm Cold Brew';
    renderSpec();
    var lines = String(notes.notes || DEFAULT_NOTES).split('\n').map(function (s) { return s.trim(); }).filter(Boolean);
    if (notesList) notesList.innerHTML = lines.map(function (l) {
      var parts = l.split(/\s*[—–-]\s+/);
      if (parts.length >= 2) return '<li><b>' + esc(parts[0].trim()) + '</b><span>' + esc(parts.slice(1).join(' — ').trim()) + '</span></li>';
      return '<li><span>' + esc(l) + '</span></li>';
    }).join('');
  }

  // A fast tap can beat the drop lookup — hold the vote until the batch id is
  // known (2s cap so a hung request can never lose the vote entirely).
  function fundVote(choice) {
    var send = function () { fund('soldout_demand', { choice: choice, variant: variant(), dropId: soldOutDropId }); };
    if (dropSettled) return send();
    var sent = false;
    var once = function () { if (!sent) { sent = true; send(); } };
    dropFetch.then(once);
    setTimeout(once, 2000);
  }

  var MSG = {
    would_buy: {
      h: 'We hear you.',
      p: 'That’s exactly the signal we need — we’ll barrel more for the next batch. Watch your inbox Friday; you get the link first.',
    },
    just_looking: {
      h: 'Glad you stopped by.',
      p: 'The next drop’s link is yours Friday morning. Come thirsty.',
    },
  };

  var done = false;
  Array.prototype.forEach.call(document.querySelectorAll('[data-fb]'), function (btn) {
    btn.addEventListener('click', function () {
      if (done) return;
      done = true;
      var choice = btn.getAttribute('data-fb');
      fundVote(choice);
      // High-intent "would have bought" is a strong lead — fire the X pixel too.
      if (choice === 'would_buy') { try { if (window.twq) window.twq('event', 'tw-rcsfa-rcsk1', {}); } catch (e) {} }
      var m = MSG[choice] || MSG.just_looking;
      if (fbH) fbH.textContent = m.h;
      if (fbP) fbP.textContent = m.p;
      missed.hidden = true;
      joined.hidden = false;
    });
  });

  // ── Early-access SMS opt-in cards (thanks state + between-batches countdown) ──
  // Same concept as /drink: text the buy link 15 min before the email list. This
  // page has no email in hand (unlike /drink's post-signup card), so the card
  // takes email + number and posts to /api/subscribe — attaching SMS to an
  // existing subscriber, or adding them if they weren't on the list yet.
  var EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
  function wireSmsCards() {
    Array.prototype.forEach.call(document.querySelectorAll('[data-sms-card]'), function (card) {
      if (card.getAttribute('data-wired') === '1') return;
      card.setAttribute('data-wired', '1');
      var form = card.querySelector('.sms-card-form');
      var emailEl = card.querySelector('.sms-email');
      var phoneEl = card.querySelector('.sms-phone');
      var consentEl = card.querySelector('.sms-consent-box');
      var consentLabel = card.querySelector('.sms-consent');
      if (consentEl) consentEl.addEventListener('change', function () { if (consentLabel) consentLabel.classList.remove('need'); });
      var btn = card.querySelector('[data-sms-submit]');
      var errEl = card.querySelector('[data-sms-error]');
      var doneEl = card.querySelector('[data-sms-done]');
      if (!form || !phoneEl || !emailEl) return;
      var BTN = btn ? btn.textContent : '';
      function showErr(msg) { if (errEl) { errEl.textContent = msg; errEl.hidden = false; } }
      function clearErr() { if (errEl) { errEl.hidden = true; errEl.textContent = ''; } }
      emailEl.addEventListener('input', clearErr);
      phoneEl.addEventListener('input', clearErr);
      form.addEventListener('submit', function (e) {
        e.preventDefault();
        var email = (emailEl.value || '').trim();
        var raw = (phoneEl.value || '').trim();
        var digits = raw.replace(/\D/g, '');
        // 10 US digits, 11 starting with 1, or an 8–15 digit international +number.
        var phoneOk = raw.charAt(0) === '+' ? (digits.length >= 8 && digits.length <= 15)
                                            : (digits.length === 10 || (digits.length === 11 && digits.charAt(0) === '1'));
        if (!EMAIL_RE.test(email)) { showErr('Enter a valid email.'); emailEl.focus(); return; }
        if (!phoneOk) { showErr(raw ? 'That mobile number doesn’t look right.' : 'Enter your mobile number.'); phoneEl.focus(); return; }
        // Texts need an explicit yes: the box starts unchecked; no tick, no consent sent.
        if (!consentEl || !consentEl.checked) { if (consentLabel) consentLabel.classList.add('need'); showErr('Check the box above to agree to drop texts.'); return; }
        if (PV) { showErr('Preview — signup is disabled here.'); return; }
        clearErr();
        if (btn) { btn.disabled = true; btn.textContent = 'Saving…'; }
        // Shared conversion id + Reddit click id (if this visitor ever came via a
        // Reddit ad) so the pixel + server CAPI SignUp dedup to one conversion.
        var rdtEventId;
        try { rdtEventId = (window.crypto && crypto.randomUUID) ? crypto.randomUUID() : ('e' + Date.now().toString(36) + Math.random().toString(16).slice(2, 10)); }
        catch (e3) { rdtEventId = 'e' + Date.now().toString(36); }
        var rdtCid = null;
        try {
          rdtCid = new URLSearchParams(location.search).get('rdt_cid');
          if (!rdtCid) { var a = JSON.parse(localStorage.getItem('wilhelm_attrib') || '{}'); rdtCid = a && a.rdt_cid || null; }
        } catch (e4) {}
        fetch('/api/subscribe', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email: email, phone: raw, smsConsent: true, smsConsentBox: true, variant: variant(), rdtEventId: rdtEventId, rdt_cid: rdtCid })
        }).then(function (res) {
          if (!res.ok) throw new Error('sms ' + res.status);
          fund('soldout_sms_optin', { variant: variant() });
          try { if (window.twq) window.twq('event', 'tw-rcsfa-rcsk1', {}); } catch (e2) {}
          try {
            if (window.rdt) {
              if (window.__RDT_PIXEL_ID) window.rdt('init', window.__RDT_PIXEL_ID, { email: email });
              window.rdt('track', 'SignUp', { conversionId: rdtEventId });
            }
          } catch (e2) {}
          form.hidden = true;
          var fine = card.querySelector('.sms-fine'); if (fine) fine.hidden = true;
          var badge = card.querySelector('.sms-badge'); if (badge) badge.hidden = true;
          if (doneEl) doneEl.hidden = false;
        }).catch(function () {
          if (btn) { btn.disabled = false; btn.textContent = BTN; }
          showErr('Something went wrong — try again.');
        });
      });
    });
  }
  wireSmsCards();
})();
