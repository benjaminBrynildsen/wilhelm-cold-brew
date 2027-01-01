// Wilhelm admin dashboard — vanilla JS SPA. Tabs: Overview / Funnel / Traffic / Email.
'use strict';
const app = document.getElementById('app');

const STEPS = [
  { key: 'page_load', label: 'Landed on the page' },
  { key: 'focus_email', label: 'Focused the email field' },
  { key: 'submit_attempt', label: 'Clicked “Join the List”' },
  { key: 'subscribed', label: 'Joined the list ✓', conversion: true },
];
// Scroll-depth funnel (in page order, after the hero).
const SECTIONS = [
  { key: 'reviews', label: 'Scrolled to the reviews' },
  { key: 'family', label: 'Scrolled to the story' },
  { key: 'proof', label: 'Scrolled to the proof' },
  { key: 'bottles', label: 'Scrolled to the bottles' },
];
const VARIANTS = ['on-the-list', 'sells-out'];
const WINS = [['h1', '1 hour'], ['today', 'Today'], ['d7', '7 days'], ['d30', '30 days'], ['all', 'All time']];

const state = { authed: false, tab: 'overview', win: 'today', journeyWin: 'today', splitWin: 'today', botWin: 'today', trafficRange: null, customFrom: '', customTo: '', ovHours: '', ovView: 'list', ovMetrics: ['signups', 'conversionPct'], ovSpan: '30', journeySid: null, emailKind: '', emailBlast: '', ordersDrop: null, shipDrop: null, editDrop: '', ordersSub: 'summary' };

// Known split tests → arms + preview links. The chosen arm is tracked as the
// journey/subscriber `variant`, so the funnel byVariant data keys off these.
const SPLIT_TESTS = [
  { id: 'image', name: 'Hero image', sub: '/drink hero photo (live)', param: 'img', base: '/drink/', source: 'byVariant', arms: [
    { key: 'cigars', label: 'Cigars (control)' },
    { key: 'barrel', label: 'Barrel / flag render' },
    { key: 'bottles', label: 'Real bottles photo' },
    { key: 'reviews', label: 'Review screenshots (two-up)' },
    { key: 'minimal', label: 'No bullets — big countdown' },
    { key: 'video', label: 'Pour video (muted loop)' },
  ] },
  { id: 'background', name: 'Background', sub: 'above the fold — light vs dark (live)', param: 'v', base: '/drink/', source: 'byBg', arms: [
    { key: 'dark', label: 'Dark (current default)' },
    { key: 'light', label: 'Light / parchment' },
  ] },
  { id: 'headline', name: 'Headline', sub: 'hero headline (live)', param: 'h', base: '/drink/', source: 'byHl', arms: [
    { key: 'on-the-list', label: '"…on the list." (control)' },
    { key: 'sold-out-13', label: '"…sold out in 13 minutes."' },
    { key: 'sold-out-5', label: '"…sold out in 5 minutes."' },
    { key: 'sold-out-list', label: '"…sold out to our list in 13 minutes."' },
  ] },
];

const money = (c) => (c == null ? '—' : '$' + (c / 100).toFixed(2));

// Friendly display names for utm_source tags (the raw tag stays in the data;
// only how it reads on the dashboard changes).
const SOURCE_NAMES = { drinkup: 'Drink Up • X Profile link', join: 'Join • X replies', fb_bio: 'Drink Up • Facebook Profile link', ig_bio: 'Drink Up • Instagram Profile link', drinkup_direct: 'Drink Up • typed or unknown' };
const srcName = (s) => SOURCE_NAMES[String(s || '').toLowerCase()] || s;

const BANNER_MAX = 240;   // buy-page announcement length cap (matches the server)

async function api(path, opts) {
  const r = await fetch(path, Object.assign({ credentials: 'include' }, opts || {}));
  if (r.status === 401) { state.authed = false; renderLogin(); throw new Error('unauthorized'); }
  if (!r.ok) {
    // Say what the server said went wrong, not just the status number.
    let why = '';
    try { const j = await r.json(); why = (j && j.error) ? String(j.error).slice(0, 160) : ''; } catch (e) {}
    throw new Error('HTTP ' + r.status + (why ? ' (' + why + ')' : ''));
  }
  const ct = r.headers.get('content-type') || '';
  return ct.includes('json') ? r.json() : r.text();
}

const esc = (s) => String(s == null ? '' : s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const num = (n) => (n || 0).toLocaleString();

// Downscale a chosen photo in the browser (canvas → JPEG) so uploads stay small,
// then POST the bytes to /api/admin/upload. Returns the stored /i/<id> URL.
function downscaleImage(file, maxDim, quality) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      let w = img.width, h = img.height;
      if (Math.max(w, h) > maxDim) { const s = maxDim / Math.max(w, h); w = Math.round(w * s); h = Math.round(h * s); }
      const c = document.createElement('canvas'); c.width = w; c.height = h;
      c.getContext('2d').drawImage(img, 0, 0, w, h);
      c.toBlob((b) => (b ? resolve(b) : reject(new Error('could not encode image'))), 'image/jpeg', quality || 0.85);
    };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('that file is not a readable image')); };
    img.src = url;
  });
}
async function uploadImage(file) {
  const blob = await downscaleImage(file, 1200, 0.85);
  const r = await fetch('/api/admin/upload', { method: 'POST', credentials: 'include', headers: { 'Content-Type': 'image/jpeg' }, body: blob });
  if (r.status === 401) { state.authed = false; renderLogin(); throw new Error('unauthorized'); }
  if (!r.ok) { const j = await r.json().catch(() => ({})); throw new Error(j.error || ('upload failed (' + r.status + ')')); }
  return (await r.json()).url;
}
const pct = (a, b) => (b ? ((a / b) * 100).toFixed(1) : '0.0') + '%';

// ───────── boot ─────────
(async function init() {
  try {
    const me = await api('/api/admin/me');
    state.authed = !!me.authed;
  } catch (e) { /* api() already handled 401 */ }
  state.authed ? renderApp() : renderLogin();
})();

// SimpleWebAuthn browser lib (vendored). null if the bundle failed to load.
const WA = () => window.SimpleWebAuthnBrowser;
const waSupported = () => { const w = WA(); return !!(w && w.browserSupportsWebAuthn && w.browserSupportsWebAuthn()); };

function renderLogin() {
  app.innerHTML = `
    <div class="login">
      <h1>Wilhelm</h1>
      <div class="sub">Admin</div>
      <button type="button" id="faceid" style="display:none;width:100%;margin-bottom:10px;padding:11px;border-radius:8px;border:1px solid var(--gold,#c8a24a);background:transparent;color:var(--gold,#c8a24a);font:inherit;font-weight:600;cursor:pointer">Sign in with Face ID / Touch ID</button>
      <form id="lf">
        <input type="password" id="pw" placeholder="password" autocomplete="current-password"/>
        <div class="err" id="le"></div>
        <button type="submit">Enter</button>
      </form>
    </div>`;
  document.getElementById('lf').addEventListener('submit', async (e) => {
    e.preventDefault();
    const pw = document.getElementById('pw').value;
    try {
      const r = await fetch('/api/admin/login', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        credentials: 'include', body: JSON.stringify({ password: pw }),
      });
      if (!r.ok) { document.getElementById('le').textContent = 'Wrong password.'; return; }
      state.authed = true; renderApp();
    } catch (err) { document.getElementById('le').textContent = 'Error — try again.'; }
  });
  // Show the Face ID button only if this browser supports it AND a device is registered.
  const fbtn = document.getElementById('faceid');
  fbtn.addEventListener('click', faceIdLogin);
  if (waSupported()) {
    fetch('/api/admin/webauthn/available').then((r) => r.json())
      .then((d) => { if (d.available) fbtn.style.display = ''; }).catch(() => {});
  }
}

async function faceIdLogin() {
  const le = document.getElementById('le');
  le.textContent = '';
  try {
    const opts = await (await fetch('/api/admin/webauthn/auth-options', {
      method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' }, body: '{}',
    })).json();
    if (opts.error) { le.textContent = opts.error; return; }
    const asr = await WA().startAuthentication({ optionsJSON: opts });
    const r = await fetch('/api/admin/webauthn/auth-verify', {
      method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ asr }),
    });
    if (!r.ok) { const j = await r.json().catch(() => ({})); le.textContent = j.error || 'Face ID sign-in failed.'; return; }
    state.authed = true; renderApp();
  } catch (e) {
    le.textContent = (e && e.name === 'NotAllowedError') ? 'Face ID canceled.' : 'Face ID unavailable — use your password.';
  }
}

// The corner "Today" badge cycles through these on tap. Each renders from the
// single /signups-today payload (all metrics today/Central). sbIndex is module
// state so it survives tab switches but resets to 0 (signups) on a page reload.
const SB_METRICS = [
  { key: 'signups',    lab: 'signups',     val: (d) => num(d.signups || 0) },
  { key: 'sms',        lab: 'SMS',         val: (d) => num(d.sms || 0) },
  { key: 'conversion', lab: 'drink conv.', val: (d) => (d.conversionPct != null ? d.conversionPct + '%' : '–') },
  { key: 'replies',    lab: 'replies',     val: (d) => num(d.replies || 0) },
];
let sbIndex = 0;      // which metric is showing; 0 = signups (default on reload)
let sbData = null;    // latest /signups-today payload
function paintSignupsBadge() {
  const m = SB_METRICS[sbIndex];
  const v = document.querySelector('#signups-badge .sb-v');
  const l = document.querySelector('#signups-badge .sb-lab');
  if (v) v.textContent = sbData ? m.val(sbData) : '–';
  if (l) l.textContent = m.lab;
}

function renderApp() {
  app.innerHTML = `
    <div class="pagebar"><span id="pagetitle"></span></div>
    <div class="signups-badge" id="signups-badge" style="cursor:pointer" title="Today (Central) — tap to cycle: signups · SMS · drink conversion · replies">
      <span class="sb-k">Today</span><b class="sb-v">–</b><span class="sb-k sb-lab">signups</span>
      <div id="sb-tour" hidden style="position:absolute;top:calc(100% + 8px);right:0;z-index:70;width:200px;background:#f4c542;color:#241a05;padding:10px 12px;border-radius:10px;box-shadow:0 8px 24px rgba(0,0,0,.45);font-size:12.5px;line-height:1.4;text-align:left;font-weight:500;cursor:default">
        <div style="position:absolute;top:-6px;right:22px;width:12px;height:12px;background:#f4c542;transform:rotate(45deg)"></div>
        Tap this box to cycle through <b>SMS sign-ups</b>, <b>drink conversion</b> &amp; <b>replies</b>.
        <button id="sb-tour-x" style="margin-top:8px;display:block;margin-left:auto;background:#241a05;color:#f4c542;border:0;border-radius:6px;padding:4px 10px;font-size:12px;font-weight:700;cursor:pointer">Got it</button>
      </div>
    </div>
    <div class="masthead">
      <img class="mark" src="/drink/assets/wilhelm-circle.png" alt="Wilhelm Cold Brew" width="96" height="96"/>
    </div>
    <div id="faceid-panel" style="display:none"></div>
    <div class="tabs" id="tabs"></div>
    <div id="content"></div>
    <nav class="bottomnav" id="bottomnav" aria-label="Sections"></nav>
    <div class="more-sheet" id="more-sheet" hidden><div class="ms-panel"></div></div>`;
  const moreSheet = document.getElementById('more-sheet');
  moreSheet.addEventListener('click', (e) => { if (e.target === moreSheet) moreSheet.hidden = true; });
  // Live "Today" badge (Central): refresh on load and every minute (cheap COUNTs).
  // It's clickable — each tap advances through signups → SMS → drink conversion →
  // replies. The choice lives in memory only, so a page refresh resets to signups.
  const refreshSignups = async () => {
    try {
      sbData = await api('/api/admin/signups-today');
      paintSignupsBadge();
      // While the Bot Catcher tab is open everything is seen by definition —
      // don't let a poll computed just before the mark-seen repaint stale.
      if (state.tab !== 'botcatcher') { state.botUnseen = sbData.botUnseen || 0; paintBotBadges(); }
    } catch {}
  };
  const badgeEl = document.getElementById('signups-badge');
  // One-time tour: point out that the badge is clickable. Shown once per device
  // (remembered in localStorage), then never again. Dismissed by "Got it", by the
  // first tap on the badge, or automatically after a few seconds.
  const tourEl = document.getElementById('sb-tour');
  let sbTourSeen = true;
  try { sbTourSeen = localStorage.getItem('sbTourSeen') === '1'; } catch {}
  const dismissTour = () => {
    if (!tourEl || tourEl.hidden) return;
    tourEl.hidden = true;
    try { localStorage.setItem('sbTourSeen', '1'); } catch {}
  };
  if (tourEl && !sbTourSeen) {
    tourEl.hidden = false;
    setTimeout(dismissTour, 9000);
    const x = document.getElementById('sb-tour-x');
    if (x) x.addEventListener('click', (e) => { e.stopPropagation(); dismissTour(); });
  }
  if (badgeEl) badgeEl.addEventListener('click', () => {
    dismissTour();
    sbIndex = (sbIndex + 1) % SB_METRICS.length;
    paintSignupsBadge();
  });
  refreshSignups();
  if (window.__sbTimer) clearInterval(window.__sbTimer);
  window.__sbTimer = setInterval(refreshSignups, 60000);
  // Stat tiles: size each value to fill its square — start near the tile width,
  // shrink until the text fits. Re-runs on every tab render and on resize.
  const fitCards = () => document.querySelectorAll('.card .v').forEach((v) => {
    const card = v.closest('.card'); if (!card || !card.clientWidth) return;
    let size = Math.round(card.clientWidth * 0.36);
    const max = card.clientWidth - 32;
    v.style.fontSize = size + 'px';
    while (size > 24 && v.scrollWidth > max) { size -= 2; v.style.fontSize = size + 'px'; }
  });
  new MutationObserver((muts) => {
    fitCards();
    // new content arrived → the pending load is done
    if (muts.some((m) => m.type === 'childList')) loadingDone();
  }).observe(document.getElementById('content'), { childList: true, subtree: true });
  window.addEventListener('resize', fitCards);
  renderTabs();
  show(state.tab);
}

// Face ID / Log out live at the right end of the desktop tab bar and at the
// bottom of the phone More sheet — same handlers, wired per render via classes.
function wireActions(scope) {
  scope.querySelectorAll('.act-logout').forEach((b) => b.addEventListener('click', async () => {
    await fetch('/api/admin/logout', { method: 'POST', credentials: 'include' });
    state.authed = false; renderLogin();
  }));
  scope.querySelectorAll('.act-faceid').forEach((b) => b.addEventListener('click', () => {
    const ms = document.getElementById('more-sheet');
    if (ms) ms.hidden = true;
    const p = document.getElementById('faceid-panel');
    if (p.style.display === 'none') { p.style.display = ''; renderFaceIdPanel(); window.scrollTo({ top: 0 }); }
    else { p.style.display = 'none'; }
  }));
  // Push notifications live in push-client.js (it owns the modal + state); here
  // we just open it. The button is hidden when the browser can't do push.
  scope.querySelectorAll('.act-notify').forEach((b) => {
    if (!(window.WilhelmPush && window.WilhelmPush.supported)) { b.hidden = true; return; }
    b.hidden = false;
    b.addEventListener('click', () => {
      const ms = document.getElementById('more-sheet');
      if (ms) ms.hidden = true;
      window.WilhelmPush.openModal();
    });
  });
  scope.querySelectorAll('.act-sendtest').forEach((b) => {
    if (!(window.WilhelmPush && window.WilhelmPush.supported)) { b.hidden = true; return; }
    b.hidden = false;
    b.addEventListener('click', () => {
      const ms = document.getElementById('more-sheet');
      if (ms) ms.hidden = true;
      window.WilhelmPush.sendTest();
    });
  });
}

async function renderFaceIdPanel() {
  const panel = document.getElementById('faceid-panel');
  panel.innerHTML = '<div class="note" style="margin:10px 0">Loading…</div>';
  try {
    const d = await api('/api/admin/webauthn/credentials');
    const ok = waSupported();
    panel.innerHTML = `
      <div style="border:1px solid rgba(232,217,181,0.2);border-radius:8px;padding:14px;margin:10px 0;background:rgba(0,0,0,0.15)">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap">
          <b>Face ID / Touch ID sign-in</b>
          <button class="btn" id="fa-add" ${ok ? '' : 'disabled'}>Set up on this device</button>
        </div>
        <div class="note" style="margin:6px 0 10px">Register this phone or computer so you (or your brother) can sign in with Face ID / Touch ID instead of the password. The password always works as a backup.${ok ? '' : ' <span style="color:var(--bad)">This browser doesn’t support it.</span>'}</div>
        ${(d.credentials || []).length ? `<table><thead><tr><th>Device</th><th>Added</th><th>Last used</th><th></th></tr></thead><tbody>
          ${d.credentials.map((c) => `<tr><td>${esc(c.label || 'Device')}</td><td>${c.created_at ? ago(c.created_at) : '—'}</td><td>${c.last_used_at ? ago(c.last_used_at) : 'never'}</td><td><button class="btn ghost fa-del" data-id="${esc(c.id)}">Remove</button></td></tr>`).join('')}
        </tbody></table>` : '<div class="note">No devices registered yet.</div>'}
        <div class="note" id="fa-msg" style="margin-top:8px"></div>
      </div>`;
    const add = document.getElementById('fa-add');
    if (add) add.addEventListener('click', registerFaceId);
    panel.querySelectorAll('.fa-del').forEach((b) => b.addEventListener('click', async () => {
      if (!confirm('Remove this device? It will no longer be able to sign in with Face ID.')) return;
      try { await api('/api/admin/webauthn/delete', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: b.dataset.id }) }); renderFaceIdPanel(); }
      catch (e) { document.getElementById('fa-msg').textContent = 'Failed: ' + e.message; }
    }));
  } catch (e) { panel.innerHTML = `<div class="err">${esc(e.message)}</div>`; }
}

async function registerFaceId() {
  const msg = document.getElementById('fa-msg');
  msg.textContent = 'Follow the prompt on your device…';
  try {
    const opts = await (await fetch('/api/admin/webauthn/register-options', {
      method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' }, body: '{}',
    })).json();
    if (opts.error) { msg.textContent = opts.error; return; }
    const att = await WA().startRegistration({ optionsJSON: opts });
    await api('/api/admin/webauthn/register-verify', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ att }) });
    msg.textContent = 'Done — you can now sign in with Face ID / Touch ID on this device.';
    renderFaceIdPanel();
  } catch (e) {
    msg.textContent = (e && e.name === 'NotAllowedError') ? 'Canceled.' : ('Error: ' + (e.message || e));
  }
}

const TAB_LIST = [['overview', 'Overview'], ['funnel', 'Funnel'], ['split', 'Split test'], ['traffic', 'Traffic'], ['journey', 'Journey'], ['orders', 'Orders'], ['shipping', 'Shipping'], ['email', 'Email'], ['journal', 'The Ledger'], ['botcatcher', 'Bot Catcher'], ['thankyou', 'Thank you']];
// Phone bottom bar: Journey · Split test · [logo → Overview] · Orders · More.
// Everything else lives behind More; when a More tab is active, the More slot
// shows its name in gold.
const BN_LEFT = ['journey', 'split'];
const BN_RIGHT = ['orders'];
const BN_DIRECT = [...BN_LEFT, 'overview', ...BN_RIGHT];

// Line icons (inline SVG, stroke follows text color) so the bar reads like an app.
const ICON = (() => {
  const svg = (body) => `<svg class="ico" viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;
  return {
    overview: svg('<rect x="3" y="3" width="7.5" height="7.5"/><rect x="13.5" y="3" width="7.5" height="7.5"/><rect x="3" y="13.5" width="7.5" height="7.5"/><rect x="13.5" y="13.5" width="7.5" height="7.5"/>'),
    funnel: svg('<path d="M3 4h18l-7 8v6l-4 2v-8L3 4z"/>'),
    split: svg('<path d="M12 3v18"/><path d="M12 7c-2.5 0-3.5-2-7-2v9c3.5 0 4.5 2 7 2"/><path d="M12 7c2.5 0 3.5-2 7-2v9c-3.5 0-4.5 2-7 2"/>'),
    traffic: svg('<path d="M4 20V10"/><path d="M10 20V4"/><path d="M16 20v-7"/><path d="M22 20H2"/>'),
    journey: svg('<circle cx="5" cy="6" r="2.2"/><circle cx="19" cy="18" r="2.2"/><path d="M7 6h7a4 4 0 0 1 0 8H9a4 4 0 0 0 0 8h7" transform="translate(0,-2)"/>'),
    orders: svg('<path d="M21 8l-9-5-9 5v8l9 5 9-5V8z"/><path d="M3 8l9 5 9-5"/><path d="M12 13v8"/>'),
    shipping: svg('<path d="M1 4h13v11H1z"/><path d="M14 8h4l3 3v4h-7z"/><circle cx="5.5" cy="18" r="1.8"/><circle cx="17.5" cy="18" r="1.8"/>'),
    email: svg('<rect x="3" y="5" width="18" height="14" rx="1"/><path d="M3 7l9 6 9-6"/>'),
    journal: svg('<path d="M4 4.5A1.5 1.5 0 0 1 5.5 3H19v18H5.5A1.5 1.5 0 0 1 4 19.5z"/><path d="M8 7.5h7M8 11h7M8 14.5h4"/>'),
    botcatcher: svg('<path d="M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6l8-3z"/><path d="M9 12l2 2 4-4"/>'),
    thankyou: svg('<path d="M12 20.5C6.5 16.5 3.5 13.4 3.5 9.9 3.5 7.4 5.4 5.5 7.8 5.5c1.6 0 3.1.8 4.2 2.3 1.1-1.5 2.6-2.3 4.2-2.3 2.4 0 4.3 1.9 4.3 4.4 0 3.5-3 6.6-8.5 10.6z"/>'),
    more: svg('<circle cx="5" cy="12" r="1.6"/><circle cx="12" cy="12" r="1.6"/><circle cx="19" cy="12" r="1.6"/>'),
  };
})();

// Red unseen-count chips on the Bot Catcher tab (desktop tab, phone More dot,
// More-sheet row). Repainted after every poll and every tab re-render.
function paintBotBadges() {
  const n = state.botUnseen || 0;
  document.querySelectorAll('[data-botbadge]').forEach((el) => {
    el.textContent = n > 99 ? '99+' : String(n);
    el.hidden = n === 0;
  });
}

function switchTab(k) {
  state.tab = k;
  // Leaving the Ledger drops any open editor, so coming back lands on the list
  // rather than reopening whatever was last being written.
  if (k !== 'journal') state.journalId = undefined;
  const ms = document.getElementById('more-sheet');
  if (ms) ms.hidden = true;
  renderTabs();
  show(k);
  window.scrollTo({ top: 0 });
}

function renderTabs() {
  document.getElementById('tabs').innerHTML = TAB_LIST.map(
    ([k, l]) => `<div class="tab ${state.tab === k ? 'active' : ''}" data-tab="${k}">${l}${k === 'botcatcher' ? '<span class="redbadge" data-botbadge hidden></span>' : ''}</div>`).join('')
    + `<span class="tab-actions">
        <button class="btn ghost sm act-notify" hidden>🔔 Notifications</button>
        <button class="btn ghost sm act-sendtest" hidden>Send test</button>
        <button class="btn ghost sm act-faceid">Face ID</button>
        <button class="btn ghost sm act-logout">Log out</button>
      </span>`;
  document.querySelectorAll('.tab').forEach((t) =>
    t.addEventListener('click', () => switchTab(t.dataset.tab)));
  wireActions(document.getElementById('tabs'));

  // Phone top bar: the current tab's name, centered.
  const pt = document.getElementById('pagetitle');
  if (pt) pt.textContent = (TAB_LIST.find((t) => t[0] === state.tab) || [, ''])[1];

  const bn = document.getElementById('bottomnav');
  if (!bn) return;
  const label = (k) => (k === 'split' ? 'Split' : (TAB_LIST.find((t) => t[0] === k) || [, k])[1]);   // short bar labels
  const item = (k) =>
    `<button class="bn-item ${state.tab === k ? 'active' : ''}" data-tab="${k}">${ICON[k] || ''}<span>${esc(label(k))}</span></button>`;
  const inMore = !BN_DIRECT.includes(state.tab);
  bn.innerHTML = BN_LEFT.map(item).join('')
    + `<button class="bn-item bn-logo ${state.tab === 'overview' ? 'active' : ''}" data-tab="overview" aria-label="Overview">
        <img src="/drink/assets/wilhelm-circle.png" alt=""/></button>`
    + BN_RIGHT.map(item).join('')
    + `<button class="bn-item ${inMore ? 'active' : ''}" id="bn-more">${inMore ? (ICON[state.tab] || ICON.more) : ICON.more}<span>${inMore ? esc(label(state.tab)) : 'More'}</span><span class="redbadge bn-dot" data-botbadge hidden></span></button>`;
  bn.querySelectorAll('[data-tab]').forEach((b) => b.addEventListener('click', () => switchTab(b.dataset.tab)));
  bn.querySelector('#bn-more').addEventListener('click', () => {
    const ms = document.getElementById('more-sheet');
    ms.querySelector('.ms-panel').innerHTML = TAB_LIST.filter(([k]) => !BN_DIRECT.includes(k)).map(
      ([k, l]) => `<button class="ms-item ${state.tab === k ? 'active' : ''}" data-tab="${k}">${ICON[k] || ''}<span>${l}</span>${k === 'botcatcher' ? '<span class="redbadge" data-botbadge hidden></span>' : ''}</button>`).join('')
      + `<div class="ms-actions">
          <button class="btn ghost act-notify" hidden>🔔 Notifications</button>
          <button class="btn ghost act-sendtest" hidden>Send test</button>
          <button class="btn ghost act-faceid">Face ID</button>
          <button class="btn ghost act-logout">Log out</button>
        </div>`;
    ms.hidden = false;
    ms.querySelectorAll('.ms-item').forEach((b) => b.addEventListener('click', () => switchTab(b.dataset.tab)));
    wireActions(ms);
    paintBotBadges();
  });
  paintBotBadges();
}

// "Today" per Central time (the report timezone), so the day picker + its max
// match the server's Central day boundaries rather than the viewer's/UTC date.
function todayStr() { return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Chicago', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date()); }
// True when the active window is a single calendar day (from === to).
function isSingleDay(key = 'win') { return state[key] === 'custom' && state.customFrom && state.customFrom === state.customTo; }
function winbar(key = 'win', opts = {}) {
  const sel = state[key];
  const btns = WINS.map(([k, l]) =>
    `<div class="win ${sel === k ? 'active' : ''}" data-win="${k}">${l}</div>`).join('');
  // The day navigator shows the active single day, or today as a starting point.
  const day = isSingleDay(key) ? state.customFrom : (state.customFrom || todayStr());
  const dayActive = isSingleDay(key) ? ' active' : '';
  const rangeActive = (sel === 'custom' && !isSingleDay(key)) ? ' active' : '';
  // Range (and any tab extras, e.g. the overview's hour slice) fold behind one
  // Filters button — gold when a hidden filter is shaping the numbers.
  const filtersOn = !!rangeActive || !!opts.extraActive;
  const open = !!state.winMore;
  return `<div class="winbar">${btns}</div>
    <div class="winbar">
      <span class="winlabel">DAY</span>
      <button class="daystep" id="dprev" aria-label="Previous day">‹</button>
      <input type="date" id="cday" class="dateinput${dayActive}" value="${esc(day)}" max="${todayStr()}"/>
      <button class="daystep" id="dnext" aria-label="Next day">›</button>
      <button class="win${filtersOn ? ' active' : ''}" id="winmore-toggle">Filters ${open ? '▴' : '▾'}</button>
    </div>
    <div id="winmore"${open ? '' : ' hidden'}>
    <div class="winbar">
      <span class="winlabel">RANGE</span>
      <input type="date" id="cfrom" class="dateinput" value="${esc(state.customFrom)}"/>
      <span class="winlabel" style="min-width:0">to</span>
      <input type="date" id="cto" class="dateinput" value="${esc(state.customTo)}"/>
      <button class="win${rangeActive}" id="capply">Apply</button>
    </div>
    ${opts.extra || ''}
    </div>`;
}
function winQuery(key = 'win') {
  return (state[key] === 'custom' && state.customFrom && state.customTo)
    ? `?from=${state.customFrom}&to=${state.customTo}` : '';
}
// Like winQuery, but also tells the server which single window to compute (?win=)
// so it doesn't recompute the all-time window every time. For the funnel endpoint.
function funnelQuery(key = 'win') {
  const w = state[key];
  let qs = '?win=' + encodeURIComponent(w);
  if (w === 'custom' && state.customFrom && state.customTo) qs += `&from=${state.customFrom}&to=${state.customTo}`;
  return qs;
}
function wireWinbar(reload, key = 'win') {
  document.querySelectorAll('.win[data-win]').forEach((w) =>
    w.addEventListener('click', () => { state[key] = w.dataset.win; reload(); }));
  // Filters fold: toggle in place (no rerender) so open state survives typing.
  const wt = document.getElementById('winmore-toggle');
  if (wt) wt.addEventListener('click', () => {
    state.winMore = !state.winMore;
    const m = document.getElementById('winmore');
    if (m) m.hidden = !state.winMore;
    wt.innerHTML = wt.innerHTML.replace(state.winMore ? '▾' : '▴', state.winMore ? '▴' : '▾');
  });
  // Day navigator: jump to / step a single day. from === to → server covers the
  // whole UTC day (00:00:00–23:59:59), so one tap shows exactly that day.
  const setDay = (d) => { if (!d) return; state.customFrom = d; state.customTo = d; state[key] = 'custom'; reload(); };
  const cday = document.getElementById('cday');
  const stepDay = (delta) => {
    const base = (cday && cday.value) || todayStr();
    const d = new Date(base + 'T12:00:00Z'); // noon avoids any DST/boundary slip
    d.setUTCDate(d.getUTCDate() + delta);
    const next = d.toISOString().slice(0, 10);
    if (next > todayStr()) return; // don't step into the future
    setDay(next);
  };
  const dprev = document.getElementById('dprev'); if (dprev) dprev.addEventListener('click', () => stepDay(-1));
  const dnext = document.getElementById('dnext'); if (dnext) dnext.addEventListener('click', () => stepDay(1));
  if (cday) cday.addEventListener('change', () => setDay(cday.value));
  const apply = document.getElementById('capply');
  if (apply) apply.addEventListener('click', () => {
    const f = document.getElementById('cfrom').value, t = document.getElementById('cto').value;
    if (f && t) { state.customFrom = f; state.customTo = t; state[key] = 'custom'; reload(); }
  });
}

const content = () => document.getElementById('content');
// Loading state: keep whatever's on screen and spin the brand logo (bottom-bar
// circle on phones, masthead circle on desktop). When the fresh content lands
// (the #content observer sees it), the spin stops and the logo pulses once —
// the "it refreshed" tell. No blank screen between tabs.
const spinners = () => document.querySelectorAll('.bn-logo img, .masthead .mark');
const loading = () => spinners().forEach((el) => { el.classList.remove('navflash'); el.classList.add('navspin'); });
const loadingDone = () => spinners().forEach((el) => {
  if (!el.classList.contains('navspin')) return;
  el.classList.remove('navspin');
  el.classList.add('navflash');
  setTimeout(() => el.classList.remove('navflash'), 800);
});

// ───────── Click-to-sort for every admin table ─────────
// Delegated on document so it covers every current + future table without
// per-view wiring. Parses common cell formats so columns sort sensibly:
// plain numbers, $ amounts, %, "3m ago" relative times, and "1m 0s" durations.
function cellSortValue(raw) {
  const t = (raw || '').trim();
  if (t === '' || t === '—' || t === '-') return { n: NaN, s: '' };
  let m = t.match(/^(\d+)\s*([smhd])\b[\s\S]*ago/i); // "3m ago", "2h ago"
  if (m) { const u = { s: 1, m: 60, h: 3600, d: 86400 }[m[2].toLowerCase()]; return { n: +m[1] * u, s: t.toLowerCase() }; }
  m = t.match(/^(?:(\d+)\s*m\s*)?(\d+)\s*s$/i); // "1m 0s", "30s"
  if (m) return { n: (+(m[1] || 0)) * 60 + +m[2], s: t.toLowerCase() };
  const cleaned = t.replace(/[$,%\s]/g, '');
  if (cleaned !== '' && !isNaN(Number(cleaned))) return { n: Number(cleaned), s: t.toLowerCase() };
  return { n: NaN, s: t.toLowerCase() };
}

document.addEventListener('click', (e) => {
  const th = e.target.closest('th');
  if (!th) return;
  const table = th.closest('table');
  const root = content();
  if (!table || !root || !root.contains(table) || !table.tHead) return;
  const ths = [...th.parentElement.children];
  const col = ths.indexOf(th);
  const tbody = table.tBodies[0];
  if (col < 0 || !tbody) return;

  const dir = (+table.dataset.sortCol === col && table.dataset.sortDir === 'asc') ? 'desc' : 'asc';
  table.dataset.sortCol = col;
  table.dataset.sortDir = dir;
  const mul = dir === 'asc' ? 1 : -1;

  const rows = [...tbody.rows];
  const sortable = rows.filter((r) => r.cells.length === ths.length); // skip colspan placeholders
  const fixed = rows.filter((r) => r.cells.length !== ths.length);
  const vals = new Map(sortable.map((r) => [r, cellSortValue(r.cells[col].textContent)]));
  const numeric = sortable.filter((r) => !isNaN(vals.get(r).n)).length >= Math.ceil(sortable.length / 2);
  sortable.sort((a, b) => {
    const va = vals.get(a), vb = vals.get(b);
    let c;
    if (numeric) {
      const na = isNaN(va.n) ? -Infinity : va.n, nb = isNaN(vb.n) ? -Infinity : vb.n;
      c = na === nb ? (va.s < vb.s ? -1 : va.s > vb.s ? 1 : 0) : na - nb;
    } else {
      c = va.s < vb.s ? -1 : va.s > vb.s ? 1 : 0;
    }
    return c * mul;
  });
  sortable.forEach((r) => tbody.appendChild(r)); // appendChild MOVES rows, keeping their click handlers
  fixed.forEach((r) => tbody.appendChild(r));

  ths.forEach((h) => { const a = h.querySelector('.sort-arrow'); if (a) a.remove(); });
  const arrow = document.createElement('span');
  arrow.className = 'sort-arrow';
  arrow.textContent = dir === 'asc' ? ' ▲' : ' ▼';
  th.appendChild(arrow);
});

(function injectSortStyles() {
  const s = document.createElement('style');
  s.textContent = '#content table th{cursor:pointer;user-select:none}#content table th:hover{color:var(--gold,#e8c24a)}.sort-arrow{opacity:.7;font-size:.8em}';
  document.head.appendChild(s);
})();

function show(tab) {
  if (tab === 'overview') return showOverview();
  if (tab === 'funnel') return showFunnel();
  if (tab === 'split') return showSplit();
  if (tab === 'traffic') return showTraffic();
  if (tab === 'journey') return state.journeySid ? showJourneyDetail(state.journeySid) : showJourney();
  if (tab === 'orders') return showOrders();
  if (tab === 'shipping') return showShipping();
  if (tab === 'email') return showEmail();
  if (tab === 'journal') return state.journalId !== undefined ? showJournalEditor(state.journalId) : showJournal();
  if (tab === 'botcatcher') return showBotCatcher();
  if (tab === 'thankyou') return showThankyou();
}

// ───────── The Ledger ─────────
// Write, edit and publish research articles without a deploy. Publishing
// writes a row; the public page is rendered server-side from that row, so a
// piece is live (and in the sitemap) the moment it's published.

// The body format is a small Markdown subset — see server/journal.js. Kept
// deliberately narrow so there's no HTML to get wrong and nothing that can
// break the page's design.
const LEDGER_HELP = [
  ['## Heading', 'a section heading (these build the contents rail)'],
  ['### Smaller heading', 'a sub-heading inside a section'],
  ['**bold**  *italic*', 'emphasis'],
  ['&gt; A line on its own', 'a large pull quote'],
  [':::fact … :::', 'the highlighted "short answer" box'],
  ['| a | b |', 'a table — first row is the header'],
  ['^ Caption text', 'a caption, on the line after a table'],
  ['[^1]', 'a reference marker, linking to the list below'],
  ['- item', 'a bullet list'],
];

async function showJournal() {
  loading();
  try {
    const d = await api('/api/admin/journal');
    const row = (a) => {
      const live = a.status === 'published';
      const when = a.published_at ? new Date(a.published_at).toLocaleDateString() : '—';
      return `<div class="panel jr-row" style="margin-bottom:10px">
        <div class="row-actions" style="justify-content:space-between;align-items:flex-start;gap:12px;flex-wrap:wrap">
          <div style="min-width:0;flex:1">
            <div class="note" style="margin-bottom:4px">${esc(a.category || 'Notes')} · ${live ? `published ${esc(when)}` : 'draft'}</div>
            <div style="font-size:16px;line-height:1.35">${esc(a.title)}</div>
            <div class="note" style="margin-top:4px">/journal/${esc(a.slug)}/</div>
          </div>
          <div class="row-actions" style="gap:6px;flex:none">
            <button class="btn ghost sm jr-edit" data-id="${a.id}">Edit</button>
            <button class="btn ghost sm jr-prev" data-id="${a.id}">Preview</button>
            <button class="btn sm jr-pub" data-id="${a.id}" data-live="${live ? 1 : 0}">${live ? 'Unpublish' : 'Publish'}</button>
            <button class="btn ghost sm jr-del" data-id="${a.id}" data-title="${esc(a.title)}">Delete</button>
          </div>
        </div>
      </div>`;
    };
    const pub = d.articles.filter((a) => a.status === 'published');
    const dr = d.articles.filter((a) => a.status !== 'published');
    content().innerHTML = `
      <div class="row-actions" style="margin:6px 0 14px">
        <button class="btn sm" id="jr-new">+ New article</button>
        <a class="btn ghost sm" href="/journal/" target="_blank" rel="noopener">View The Ledger</a>
      </div>
      <div class="note" style="margin-bottom:16px">Publishing puts an article live immediately and adds it to the sitemap — no deploy. Drafts with a summary show on the index under “In the works”, as a roadmap; their text stays private until published.</div>
      <h3 style="margin:0 0 8px">Published${pub.length ? ` <span class="note">(${pub.length})</span>` : ''}</h3>
      ${pub.map(row).join('') || '<div class="note" style="margin-bottom:18px">Nothing published yet.</div>'}
      <h3 style="margin:22px 0 8px">Drafts${dr.length ? ` <span class="note">(${dr.length})</span>` : ''}</h3>
      ${dr.map(row).join('') || '<div class="note">No drafts.</div>'}`;

    document.getElementById('jr-new').addEventListener('click', () => { state.journalId = 0; showJournalEditor(0); });
    document.querySelectorAll('.jr-edit').forEach((b) => b.addEventListener('click', () => {
      state.journalId = +b.dataset.id; showJournalEditor(+b.dataset.id);
    }));
    document.querySelectorAll('.jr-prev').forEach((b) => b.addEventListener('click', () => {
      window.open(`/api/admin/journal/${b.dataset.id}/preview`, '_blank', 'noopener');
    }));
    document.querySelectorAll('.jr-pub').forEach((b) => b.addEventListener('click', async () => {
      b.disabled = true;
      try {
        await api(`/api/admin/journal/${b.dataset.id}/status`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ publish: b.dataset.live !== '1' }),
        });
        showJournal();
      } catch (e) { b.disabled = false; alert(e.message); }
    }));
    document.querySelectorAll('.jr-del').forEach((b) => b.addEventListener('click', async () => {
      if (!confirm(`Delete “${b.dataset.title}”? This cannot be undone.`)) return;
      try { await api(`/api/admin/journal/${b.dataset.id}`, { method: 'DELETE' }); showJournal(); }
      catch (e) { alert(e.message); }
    }));
  } catch (e) { content().innerHTML = `<div class="err">${esc(e.message)}</div>`; }
}

async function showJournalEditor(id) {
  loading();
  let a = { id: 0, title: '', category: '', summary: '', dek: '', body: '', refs: '', read_minutes: '', drop_id: null };
  let drops = [];
  try {
    if (id) a = (await api(`/api/admin/journal/${id}`)).article;
    drops = (await api('/api/admin/journal/drops')).drops || [];
  } catch (e) { content().innerHTML = `<div class="err">${esc(e.message)}</div>`; return; }

  const dropLabel = (d) => {
    const when = d.opens_at ? new Date(d.opens_at).toLocaleDateString() : 'no date';
    return `${d.name || 'Untitled drop'} · ${when}${d.barrel ? ' · ' + d.barrel : ''} (${d.status})`;
  };
  const dropOptions = `<option value="">Not about a drop — a research piece</option>` +
    drops.map((d) => `<option value="${d.id}"${String(a.drop_id) === String(d.id) ? ' selected' : ''}>${esc(dropLabel(d))}</option>`).join('');

  const field = (key, label, hint, value, tag, rows) => `
    <label class="jr-f" style="display:block;margin-bottom:14px">
      <div style="font-size:13px;margin-bottom:4px">${label}</div>
      ${hint ? `<div class="note" style="margin-bottom:6px">${hint}</div>` : ''}
      ${tag === 'textarea'
        ? `<textarea id="jr-${key}" rows="${rows || 4}" style="width:100%;font-family:inherit;font-size:14px;line-height:1.6;padding:10px;border-radius:6px">${esc(value || '')}</textarea>`
        : `<input id="jr-${key}" type="text" value="${esc(value || '')}" style="width:100%;font-size:14px;padding:10px;border-radius:6px"/>`}
    </label>`;

  content().innerHTML = `
    <div class="row-actions" style="margin:6px 0 16px;justify-content:space-between">
      <button class="btn ghost sm" id="jr-back">← All articles</button>
      <div class="row-actions" style="gap:6px">
        ${id ? `<button class="btn ghost sm" id="jr-preview">Preview</button>` : ''}
        <button class="btn sm" id="jr-save">Save</button>
      </div>
    </div>
    <div class="panel">
      <label class="jr-f" style="display:block;margin-bottom:14px">
        <div style="font-size:13px;margin-bottom:4px">Drop</div>
        <div class="note" style="margin-bottom:6px">Link this to a drop and the article shows that batch's barrel, origin, varietal, elevation and roast automatically — no retyping, and it can't drift out of step with the bottle. It also files under “This week's drop” on the index while the batch is open.</div>
        <select id="jr-drop_id" style="width:100%;font-size:14px;padding:10px;border-radius:6px">${dropOptions}</select>
      </label>
      ${field('title', 'Title', 'Shown as the headline and used to build the web address.', a.title)}
      ${field('category', 'Category', 'The small kicker above the headline — e.g. Barrel Aging, Extraction.', a.category)}
      ${field('summary', 'Summary', 'One or two sentences. Used on the index card, as the search-result description, and as the roadmap line while it is a draft.', a.summary, 'textarea', 3)}
      ${field('dek', 'Standfirst', 'The larger paragraph directly under the headline. Optional.', a.dek, 'textarea', 3)}
      ${field('body', 'Article', `Formatting: ${LEDGER_HELP.map(([m, w]) => `<code>${m}</code> ${w}`).join(' · ')}`, a.body, 'textarea', 26)}
      ${field('refs', 'References', 'One per line. They are numbered in order, and [^1] in the article links to the first.', a.refs, 'textarea', 6)}
      ${field('read_minutes', 'Read time (minutes)', 'Leave blank to estimate it from the length.', a.read_minutes)}
      <div class="note" id="jr-msg"></div>
    </div>`;

  document.getElementById('jr-back').addEventListener('click', () => { state.journalId = undefined; showJournal(); });
  const prev = document.getElementById('jr-preview');
  if (prev) prev.addEventListener('click', () => window.open(`/api/admin/journal/${id}/preview`, '_blank', 'noopener'));

  document.getElementById('jr-save').addEventListener('click', async () => {
    const msg = document.getElementById('jr-msg');
    const val = (k) => document.getElementById('jr-' + k).value;
    const payload = {
      id: id || undefined, title: val('title'), category: val('category'),
      summary: val('summary'), dek: val('dek'), body: val('body'),
      refs: val('refs'), read_minutes: val('read_minutes') || null,
      drop_id: val('drop_id') || null,
    };
    // An existing article keeps its slug — changing a published address breaks
    // inbound links and discards whatever ranking the piece has earned.
    if (id) payload.slug = a.slug;
    msg.textContent = 'Saving…';
    try {
      const r = await api('/api/admin/journal', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      msg.textContent = 'Saved.';
      if (!id) { state.journalId = r.id; showJournalEditor(r.id); }
    } catch (e) { msg.textContent = 'Could not save: ' + e.message; }
  });
}

// ───────── Thank-you cards ─────────
// One card per paid order, matched by email to the customer's conversation —
// their replies (favorite coffees, first-coffee memories) sit right next to the
// name and address you're writing the card to.
async function showThankyou() {
  loading();
  try {
    const d = await api('/api/admin/thankyou');
    const conv = d.conversations || {};
    const fmtD = (t) => new Date(t).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
    const cards = (d.orders || []).map((o) => {
      const em = (o.email || '').toLowerCase();
      const msgs = conv[em] || [];
      const addr = o.shipping_address || {};
      // City/state are buyer-entered at Stripe checkout — escape before they
      // land in innerHTML (the rest of `facts` is numeric/date, already safe).
      const place = [addr.city, addr.state].filter(Boolean).map(esc).join(', ');
      const facts = [
        `${o.quantity || 1}× bottle`, money(o.amount_total_cents),
        fmtD(o.paid_at || o.created_at),
        place,
        d.subscribedAt[em] ? `on the list since ${fmtD(d.subscribedAt[em])}` : '',
      ].filter(Boolean).join(' · ');
      const thread = msgs.length
        ? msgs.map((m) => `
          <div class="msg ${m.direction}">
            <div class="msg-meta">${m.direction === 'in' ? esc(o.shipping_name || em) : 'You'} · ${fmtD(m.sent_at)}${m.subject ? ' · ' + esc(m.subject) : ''}</div>
            <div class="msg-body">${esc((m.body || '').slice(0, 1500))}</div>
          </div>`).join('')
        : '<div class="note" style="margin:8px 0 2px">No emails with this customer yet.</div>';
      return `<div class="panel ty-card${o.written_at ? ' done' : ''}">
        <div class="ty-head">
          <div>
            <b>${esc(o.shipping_name || em)}</b> <span class="note">${esc(em)}</span>
            <div class="note">${facts}</div>
          </div>
          <button class="btn ${o.written_at ? 'ghost' : ''} sm ty-toggle" data-id="${o.id}" data-written="${o.written_at ? 1 : 0}">${o.written_at ? 'Card written ✓' : 'Mark card written'}</button>
        </div>
        ${thread}
      </div>`;
    }).join('');
    const syncNote = d.sync.configured
      ? (d.sync.lastSyncAt ? `Inbox synced ${ago(new Date(d.sync.lastSyncAt).toISOString())}` : 'Inbox not synced yet — tap Sync.')
      : 'Inbox not connected — set IMAP_USER / IMAP_PASS on the server (your Gmail address + app password; the SMTP ones work).';
    content().innerHTML = `
      <div class="row-actions" style="margin:6px 0 10px">
        <button class="btn ghost sm" id="ty-sync" ${d.sync.configured ? '' : 'disabled'}>Sync inbox</button>
        <span class="note" id="ty-msg">${syncNote}</span>
      </div>
      <div class="note" style="margin-bottom:16px">One card per paid order. Their emails — favorite coffees, first-coffee memories — sit next to the name you're writing to. Mark each card as you finish it.</div>
      ${cards || '<div class="note">No paid orders yet — cards appear here as orders come in.</div>'}`;
    const sync = document.getElementById('ty-sync');
    if (sync) sync.addEventListener('click', async () => {
      const m = document.getElementById('ty-msg');
      m.textContent = 'Syncing…';
      try {
        const r = await api('/api/admin/thankyou/sync', { method: 'POST' });
        if (r.ok) { showThankyou(); } else { m.textContent = 'Sync failed: ' + (r.error || 'unknown'); }
      } catch (e) { m.textContent = 'Sync failed: ' + e.message; }
    });
    document.querySelectorAll('.ty-toggle').forEach((b) => b.addEventListener('click', async () => {
      await api('/api/admin/thankyou/card', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ orderId: +b.dataset.id, written: b.dataset.written !== '1' }),
      }).catch(() => {});
      showThankyou();
    }));
  } catch (e) { content().innerHTML = `<div class="err">${esc(e.message)}</div>`; }
}

// ───────── Journey ─────────
const dur = (s) => (s == null ? '—' : s >= 60 ? `${Math.floor(s / 60)}m ${s % 60}s` : `${s}s`);
const loc = (r) => [r.city, r.region, r.country].filter(Boolean).join(', ') || 'Unknown';
// Full local date+time WITH timezone abbreviation, e.g. "Jun 13, 9:00 AM CDT".
const fmtWhen = (iso) => {
  if (!iso) return '—';
  const d = new Date(iso);
  return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' }) + ', '
    + d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', timeZoneName: 'short' });
};
const tzAbbr = () => { try { return new Date().toLocaleTimeString('en-US', { timeZoneName: 'short' }).split(' ').pop(); } catch (e) { return 'local'; } };
// ── Drop scheduling is always U.S. Central (CT), regardless of this device's
// timezone, so "Friday 9 AM" is unambiguous. These convert between a
// datetime-local wall-clock value (read as Central) and a real UTC instant. ──
const CENTRAL_TZ = 'America/Chicago';
const centralOffsetMs = (date) => {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone: CENTRAL_TZ, hourCycle: 'h23',
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
  }).formatToParts(date).map((x) => [x.type, x.value]));
  return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second) - date.getTime();
};
// "YYYY-MM-DD HH:MM" (or with a T) typed as Central wall time → UTC ISO string.
const centralWallToUtcISO = (wall) => {
  const m = /^\s*(\d{4})-(\d{2})-(\d{2})[ T](\d{1,2}):(\d{2})/.exec(wall || '');
  if (!m) return null;
  const [, y, mo, d, h, mi] = m.map(Number);
  const guess = Date.UTC(y, mo - 1, d, h, mi);
  let inst = new Date(guess - centralOffsetMs(new Date(guess)));
  const off2 = centralOffsetMs(inst);            // re-resolve across a DST edge
  if (off2 !== centralOffsetMs(new Date(guess))) inst = new Date(guess - off2);
  return inst.toISOString();
};
// UTC ISO → "YYYY-MM-DDTHH:MM" Central wall time (prefills a datetime-local input).
const utcToCentralWall = (iso) => {
  if (!iso) return '';
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone: CENTRAL_TZ, hourCycle: 'h23',
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
  }).formatToParts(new Date(iso)).map((x) => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}`;
};
// Display a stored UTC instant in Central with a CT label.
const fmtWhenCT = (iso) => {
  if (!iso) return '—';
  return new Date(iso).toLocaleString('en-US', {
    timeZone: CENTRAL_TZ, month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit',
  }) + ' CT';
};
// Next Friday 9:00 AM Central, as a datetime-local wall value — the default for a new drop.
const nextFridayNineCentralWall = () => {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone: CENTRAL_TZ, hourCycle: 'h23', weekday: 'short',
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit',
  }).formatToParts(new Date()).map((x) => [x.type, x.value]));
  const wd = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(p.weekday);
  let add = (5 - wd + 7) % 7;
  if (add === 0 && +p.hour >= 9) add = 7;        // it's Friday but past 9 AM → next week
  const base = new Date(Date.UTC(+p.year, +p.month - 1, +p.day + add));
  const b = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone: 'UTC', year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(base).map((x) => [x.type, x.value]));
  return `${b.year}-${b.month}-${b.day}T09:00`;
};
const ago = (iso) => {
  const s = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 1000));
  if (s < 5) return 'just now';
  if (s < 60) return s + 's ago';
  if (s < 3600) return Math.floor(s / 60) + 'm ago';
  if (s < 86400) return Math.floor(s / 3600) + 'h ago';
  return Math.floor(s / 86400) + 'd ago';
};
function eventLabel(e) {
  const d = e.data || {};
  switch (e.event) {
    case 'page_load': {
      // Real-user timing captured by journey.js (ms): server = TTFB, paint = FCP.
      const pf = d.perf;
      if (!pf) return 'Landed on the page';
      const s = (ms) => (ms / 1000).toFixed(ms < 9950 ? 1 : 0) + 's';
      const bits = [];
      if (pf.ttfb != null) bits.push(`server ${s(pf.ttfb)}`);
      if (pf.fcp != null) bits.push(`paint ${s(pf.fcp)}`);
      if (pf.load != null) bits.push(`loaded ${s(pf.load)}`);
      return `Landed on the page${bits.length ? ` (${bits.join(' · ')})` : ''}`;
    }
    case 'geo': return 'Location resolved';
    case 'focus_email': return 'Focused the email field';
    case 'scroll': return `Scrolled to ${d.depth_pct || '?'}%`;
    case 'section_reached': return `Reached the “${d.section || '?'}” section`;
    case 'engaged': return `Still here at ${d.seconds || '?'}s`;
    case 'click': return `Clicked: ${d.element || '?'}`;
    case 'submit_attempt': return 'Clicked “Join the List”';
    case 'submit_invalid': return `Entered an invalid email${d.reason ? ` (${d.reason === 'empty' ? 'field was empty' : d.reason}${d.reason !== 'empty' && d.len ? ', ' + d.len + ' chars' : ''})` : ''}`;
    case 'subscribed': return d.dup ? 'Re-entered their email — already on the list' : 'Joined the list ✓';
    case 'sms_card_shown': return 'Saw the SMS opt-in card';
    case 'sms_subscribed': return 'Added SMS alerts 📱';
    case 'sticky_click': return 'Tapped the sticky “Join” button';
    case 'nudge_shown': return 'Saw the timed nudge';
    case 'nudge_join': return 'Tapped “Join” on the nudge';
    case 'exit': return `Left — ${d.time_on_page ?? '?'}s on page, ${d.max_scroll || 0}% scrolled`;
    case 'drink_exposure': return `Exposure (${d.variant || ''})`;
    default: return e.event;
  }
}

async function showJourney() {
  state.journeySid = null;
  loading();
  try {
    const wq = (state.journeyWin === 'custom' && state.customFrom && state.customTo)
      ? `?win=custom&from=${state.customFrom}&to=${state.customTo}`
      : `?win=${state.journeyWin}`;
    const d = await api('/api/admin/journeys' + wq);
    const utmCell = (s) => {
      if (s.utm_source) return `${esc(srcName(s.utm_source))}${s.utm_campaign ? ' / ' + esc(s.utm_campaign) : ''}${s.utm_content ? ' / <b>' + esc(s.utm_content) + '</b>' : ''}`;
      if (s.referrer_host) return `<span class="note">${esc(s.referrer_host)}</span>`;
      // Direct = no tag, no referrer — the entry path at least says WHERE they
      // landed (typed/bookmarked /drink/ vs the buy page vs the old root, etc.).
      return `<span class="note">direct${s.entry_path ? ' (' + esc(s.entry_path) + ')' : ''}</span>`;
    };
    const rows = d.sessions.map((s) => `
      <tr data-sid="${esc(s.session_id)}" style="cursor:pointer">
        <td>${esc(ago(s.started_at))}</td>
        <td>${esc(loc(s))}</td>
        <td class="num">${s.ttfb_ms != null ? (s.ttfb_ms / 1000).toFixed(1) + 's' : '—'}</td>
        <td class="num">${esc(dur(s.duration_seconds))}</td>
        <td class="num">${num(s.event_count)}</td>
        <td>${esc(s.max_scroll != null ? s.max_scroll + '%' : '—')}</td>
        <td>${esc(s.variant || '—')}</td>
        <td style="font-size:12px">${utmCell(s)}</td>
        <td>${s.already_sub ? '<span class="note">on list already</span>' : (s.subscribed ? '<span style="color:var(--good);font-weight:700">Joined ✓</span>' : '')}</td>
      </tr>`).join('');
    // Session-quality rollup for the listed window: a ghost is a click that
    // landed and vanished (≤2 events, no scroll, under 5s) — the signature of
    // bot/junk ad clicks. Real people scroll or linger. Ghost concentration by
    // source names the campaign to look at when quality tanks.
    const isGhost = (s) => !s.subscribed && !s.already_sub && (s.event_count || 0) <= 2 && s.max_scroll == null && (s.duration_seconds || 0) < 5;
    const isEngaged = (s) => !isGhost(s) && ((s.max_scroll || 0) >= 50 || (s.duration_seconds || 0) >= 30);
    const ss = d.sessions;
    const gh = ss.filter(isGhost), eng = ss.filter(isEngaged);
    const joined = ss.filter((s) => s.subscribed && !s.already_sub).length;
    const onList = ss.filter((s) => s.already_sub).length;
    const srcKey = (s) => s.utm_source ? srcName(s.utm_source) + (s.utm_content ? ' / ' + s.utm_content : '') : (s.referrer_host || 'direct');
    const ghostBySrc = {};
    gh.forEach((s) => { const k = srcKey(s); ghostBySrc[k] = (ghostBySrc[k] || 0) + 1; });
    const topGhost = Object.entries(ghostBySrc).sort((a, b) => b[1] - a[1]).slice(0, 2)
      .map(([k, n]) => `${esc(k)} ${n}`).join(' · ');
    const pctOf = (n) => (ss.length ? Math.round((100 * n) / ss.length) : 0);
    const quality = ss.length ? `
      <div class="cards">
        <div class="card"><div class="k">Ghost clicks</div>
          <div class="v">${num(gh.length)}<small> ${pctOf(gh.length)}%</small></div>
          <div class="k2">${gh.length ? `landed &amp; gone in 5s — ${topGhost}` : 'none — clean traffic'}</div></div>
        <div class="card"><div class="k">Engaged</div>
          <div class="v">${num(eng.length)}<small> ${pctOf(eng.length)}%</small></div>
          <div class="k2">scrolled 50%+ or stayed 30s+</div></div>
        <div class="card"><div class="k">Joined</div>
          <div class="v"${joined ? ' style="color:var(--good)"' : ''}>${num(joined)}</div>
          <div class="k2">new signups this window</div></div>
        <div class="card"><div class="k">Already on list</div>
          <div class="v">${num(onList)}</div>
          <div class="k2">members clicking back in</div></div>
      </div>` : '';
    content().innerHTML = winbar('journeyWin') + `
      ${quality}
      <div class="note" style="margin:8px 0 6px">${num(d.sessions.length)} visitor session${d.sessions.length === 1 ? '' : 's'} in this window (your test traffic excluded). Click a header to sort, or a row to replay what they did. Load = how fast the page was served to them.</div>
      <table><thead><tr><th>When</th><th>From</th><th class="num">Load</th><th class="num">Time</th><th class="num">Events</th><th>Scroll</th><th>Variant</th><th>UTM / Source</th><th></th></tr></thead>
        <tbody>${rows || '<tr><td class="note" colspan="9">No sessions in this window.</td></tr>'}</tbody></table>`;
    wireWinbar(showJourney, 'journeyWin');
    document.querySelectorAll('tr[data-sid]').forEach((tr) =>
      tr.addEventListener('click', () => { state.journeySid = tr.dataset.sid; showJourneyDetail(tr.dataset.sid); }));
  } catch (e) { content().innerHTML = `<div class="err">${esc(e.message)}</div>`; }
}

async function showJourneyDetail(sid) {
  loading();
  try {
    const d = await api('/api/admin/journeys/' + encodeURIComponent(sid));
    const timeline = d.events.map((e) => `
      <div class="step" style="margin:6px 0">
        <div class="lbl"><span><span class="pct">+${e.t}s</span> &nbsp; ${esc(eventLabel(e))}</span></div>
      </div>`).join('');
    const device = /Mobi|Android|iPhone|iPad/i.test(d.userAgent || '') ? 'Mobile' : 'Desktop';
    const a = d.attribution;
    const utmStr = a
      ? (a.source
          ? `${esc(a.source)}${a.campaign ? ' / ' + esc(a.campaign) : ''}${a.content ? ' / <b>' + esc(a.content) + '</b>' : ''}`
          : (a.referrer ? `${esc(a.referrer)} <span class="note">(no utm)</span>` : '<span class="note">direct</span>'))
      : '<span class="note">—</span>';
    content().innerHTML = `
      <div class="row-actions"><button class="btn ghost" id="jback">← All sessions</button></div>
      <div class="cards">
        <div class="card"><div class="k">From</div><div class="v" style="font-size:20px">${esc(loc(d))}</div></div>
        <div class="card"><div class="k">Time on site</div><div class="v">${esc(dur(d.durationSeconds))}</div></div>
        <div class="card"><div class="k">Events</div><div class="v">${num(d.eventCount)}</div></div>
        <div class="card"><div class="k">Device</div><div class="v" style="font-size:20px">${device}</div></div>
        <div class="card"><div class="k">Variant</div><div class="v" style="font-size:20px">${esc(d.variant || '—')}</div></div>
        <div class="card" style="grid-column:1/-1"><div class="k">Source / UTM</div><div class="v" style="font-size:16px;line-height:1.4">${utmStr}</div></div>
      </div>
      <h3>Activity</h3>
      ${timeline}`;
    document.getElementById('jback').addEventListener('click', () => { state.journeySid = null; showJourney(); });
  } catch (e) { content().innerHTML = `<div class="err">${esc(e.message)}</div>`; }
}

// ───────── Overview ─────────
// Hour-of-day presets for the overview (Central time). '' = whole day.
const OV_HOURS = [['', 'All day'], ['16-24', '4pm–midnight'], ['0-12', 'Midnight–noon'], ['9-17', '9am–5pm']];

// Day-by-day dot-plot view. Counts and percentages never share a y-axis —
// each picked metric gets its own small panel with its own scale. Hue per
// metric is FIXED (validated for CVD separation + contrast on --panel), so
// toggling metrics never repaints the survivors.
const OV_METRICS = [
  ['sessions', 'Sessions', '#3987e5', 0],
  ['drinkSessions', 'Drink visits', '#199e70', 0],
  ['signups', 'Signups', '#c98500', 0],
  ['replies', 'Replies', '#2fa39a', 0],
  ['conversionPct', 'Conv. %', '#9085e9', 1],
  ['organicPct', 'Organic %', '#d55181', 1],
];
const OV_SPANS = [['7', '7 days'], ['30', '30 days'], ['all', 'All']];
const niceCeil = (v) => {
  const p = Math.pow(10, Math.floor(Math.log10(v || 1)));
  for (const m of [1, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10]) if (m * p >= v) return m * p;
  return 10 * p;
};
function ovDotPanel(rows, key, label, color, isPct, W, line) {
  const fmtV = (v) => (isPct ? +(+v).toFixed(1) + '%' : num(Math.round(v)));
  const head = `<div class="ovg-t"><span class="sw" style="background:${color}"></span>${esc(label)}</div>`;
  const pts = rows.map((r, i) => ({ i, day: r.day, v: r[key] })).filter((p) => p.v != null && p.v !== undefined);
  if (!pts.length) return `<div class="ovg-panel">${head}<div class="note">No data in this range.</div></div>`;
  const H = 170, padL = 46, padR = 18, padT = 18, padB = 30;
  const iw = W - padL - padR, ih = H - padT - padB, n = rows.length;
  const top = niceCeil(Math.max(...pts.map((p) => p.v)));
  const X = (i) => padL + (n <= 1 ? iw / 2 : (i * iw) / (n - 1));
  const Y = (v) => padT + ih - (v / top) * ih;
  const md = (day) => { const [, m, dd] = day.split('-'); return +m + '/' + +dd; };
  // recessive grid: baseline + two hairlines, ticks in muted ink
  let svg = '';
  [0, 0.5, 1].forEach((f) => {
    const y = Y(top * f);
    svg += `<line x1="${padL}" y1="${y}" x2="${W - padR}" y2="${y}" stroke="${f === 0 ? 'rgba(241,230,200,.28)' : 'rgba(241,230,200,.10)'}" stroke-width="1"/>
      <text x="${padL - 8}" y="${y + 3.5}" text-anchor="end" fill="rgba(241,230,200,.55)" font-family="'DM Mono',monospace" font-size="10">${fmtV(top * f)}</text>`;
  });
  // ≤6 x labels, anchored so the most recent day is always labeled
  const step = Math.max(1, Math.ceil(n / 6));
  for (let i = n - 1; i >= 0; i -= step) {
    svg += `<text x="${X(i)}" y="${H - 8}" text-anchor="middle" fill="rgba(241,230,200,.55)" font-family="'DM Mono',monospace" font-size="10">${md(rows[i].day)}</text>`;
  }
  // Today's Central day is still filling in — its point renders hollow and its
  // line segment dashed so a mid-day dip never reads as a real drop.
  const todayC = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Chicago' });
  if (line) {
    // 2px line broken at gaps (days with no value), small markers on top.
    // The segment INTO today is drawn separately, dashed.
    const solid = pts.filter((p) => p.day !== todayC);
    const segs = [];
    solid.forEach((p) => {
      const seg = segs[segs.length - 1];
      if (seg && p.i === seg.last + 1) { seg.d += ` L${X(p.i)},${Y(p.v)}`; seg.last = p.i; }
      else segs.push({ d: `M${X(p.i)},${Y(p.v)}`, last: p.i });
    });
    segs.forEach((s) => {
      svg += `<path d="${s.d}" fill="none" stroke="${color}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>`;
    });
    const ti = pts.findIndex((p) => p.day === todayC);
    if (ti > 0) {
      const prev = pts[ti - 1], tp = pts[ti];
      svg += `<path d="M${X(prev.i)},${Y(prev.v)} L${X(tp.i)},${Y(tp.v)}" fill="none" stroke="${color}" stroke-width="2" stroke-dasharray="3 5" stroke-linecap="round"/>`;
    }
  }
  pts.forEach((p) => {
    const isToday = p.day === todayC;
    svg += isToday
      ? `<circle cx="${X(p.i)}" cy="${Y(p.v)}" r="${line ? 3.5 : 4.5}" fill="#1a140d" stroke="${color}" stroke-width="2"/>`
      : `<circle cx="${X(p.i)}" cy="${Y(p.v)}" r="${line ? 3 : 4.5}" fill="${color}"/>`;
    svg += `<circle class="ovg-hit" data-tip="${esc(p.day)}${isToday ? ' (today — still counting)' : ''} — ${esc(label)}: ${fmtV(p.v)}" cx="${X(p.i)}" cy="${Y(p.v)}" r="13" fill="transparent"/>`;
  });
  // direct label on the latest point only
  const last = pts[pts.length - 1];
  const ly = Y(last.v), above = ly > padT + 16;
  svg += `<text x="${X(last.i) + 2}" y="${above ? ly - 10 : ly + 20}" text-anchor="end" fill="var(--parch)" font-family="'DM Mono',monospace" font-size="11.5" font-weight="500">${fmtV(last.v)}</text>`;
  return `<div class="ovg-panel">${head}<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(label)} by day">${svg}</svg></div>`;
}
async function showOverview() {
  loading();
  try {
    // funnelQuery (not winQuery) so the server computes just the visible window.
    let path = '/api/admin/overview' + funnelQuery();
    if (state.ovHours) path += (path.includes('?') ? '&' : '?') + 'hours=' + encodeURIComponent(state.ovHours);
    const d = await api(path);
    const w = d.windows[state.win] || {};
    const hoursBar = `<div class="winbar">
      <span class="winlabel">HOURS</span>
      ${OV_HOURS.map(([k, l]) => `<div class="win ${state.ovHours === k ? 'active' : ''}" data-hours="${k}">${l}</div>`).join('')}
    </div>`;
    const hoursNote = state.ovHours
      ? ` Showing only ${esc((OV_HOURS.find((h) => h[0] === state.ovHours) || [, state.ovHours])[1])} (Central) within that window.`
      : '';
    // Day-by-day snapshot since launch (same exclusions + hour slice as the cards).
    // Click a header to sort; dates are ISO so the Day column sorts chronologically.
    const wd = (day) => new Date(day + 'T12:00:00').toLocaleDateString('en-US', { weekday: 'short' });
    const dailyRows = (d.daily || []).map((r) => `<tr>
        <td>${esc(r.day)} <span class="note">${wd(r.day)}</span></td>
        <td class="num">${num(r.sessions)}</td>
        <td class="num">${num(r.drinkSessions)}</td>
        <td class="num">${num(r.signups)}</td>
        <td class="num"${r.actual != null && r.signups && r.actual < r.signups ? ' title="' + (r.signups - r.actual) + ' flagged as bots this day"' : ''}>${num(r.actual != null ? r.actual : r.signups)}</td>
        <td class="num">${num(r.replies || 0)}</td>
        <td class="num">${r.conversionPct}%</td>
        <td class="num">${r.organicPct === null || r.organicPct === undefined ? '—' : r.organicPct + '%'}</td></tr>`).join('');
    const dailyTable = dailyRows ? `
      <table><thead><tr><th>Day</th><th class="num">Sessions</th><th class="num">Drink visits</th>
        <th class="num">Signups</th><th class="num" title="Actual = signups that were NOT flagged as bots (real people). It drops the soft-flagged ones still on the list (invisible-field, too-fast, gmail-alias, throwaway-domain, etc.); the definitive bots were auto-rejected and never counted as signups in the first place." style="cursor:help">Actual&nbsp;ⓘ</th><th class="num">Replies</th><th class="num">Conv.</th><th class="num">Organic</th></tr></thead>
        <tbody>${dailyRows}</tbody></table>` : '';

    // List ⇄ Dots ⇄ Line toggle. Both graph modes render one small panel per
    // picked metric (own y-scale each, so counts and percentages never share
    // an axis), over the picked span of days. List stays the default.
    const graph = state.ovView === 'dots' || state.ovView === 'line';
    let dailyBody = dailyTable;
    if (graph && (d.daily || []).length) {
      const chrono = (state.ovSpan === 'all' ? d.daily.slice() : d.daily.slice(0, +state.ovSpan)).reverse();
      const W = Math.max(320, Math.min((content().clientWidth || 720) - 32, 940));
      const picked = OV_METRICS.filter(([k]) => state.ovMetrics.includes(k));
      dailyBody = `
        <div class="ovg-ctl">${OV_METRICS.map(([k, l, c]) =>
          `<button class="mchip ${state.ovMetrics.includes(k) ? 'active' : ''}" data-ovmetric="${k}"><span class="sw" style="background:${c}"></span>${l}</button>`).join('')}</div>
        <div class="winbar" style="margin-bottom:14px"><span class="winlabel">SHOW</span>${OV_SPANS.map(([k, l]) =>
          `<div class="win ${state.ovSpan === k ? 'active' : ''}" data-ovspan="${k}">${l}</div>`).join('')}</div>
        ${picked.length
          ? picked.map(([k, l, c, isPct]) => ovDotPanel(chrono, k, l, c, isPct, W, state.ovView === 'line')).join('')
          : '<div class="note">Pick at least one metric above.</div>'}`;
    }
    const dailySection = dailyRows ? `
      <div class="ovd-head"><h3>Day by day <span class="note">— ${graph ? 'hover or tap a point for the value · hollow point = today, still counting' : 'since launch; click a column to sort'}</span></h3>
        <div class="winbar" style="margin:0">${[['list', 'List'], ['dots', 'Dots'], ['line', 'Line']].map(([k, l]) =>
          `<div class="win ${state.ovView === k ? 'active' : ''}" data-ovview="${k}">${l}</div>`).join('')}</div>
      </div>${dailyBody}` : '';

    // Organic vs ad-link signups — how the window's joins arrived. Organic =
    // direct + X profile link + search (+ member referrals); the rest came in
    // through tagged ad links.
    const jp = w.joinPaths || {};
    const jpOrganic = (jp.direct || 0) + (jp.profile || 0) + (jp.reply || 0) + (jp.search || 0) + (jp.referral || 0);
    const jpTotal = jpOrganic + (jp.ad || 0);
    const jpParts = [['direct', jp.direct], ['profile', jp.profile], ['reply link', jp.reply], ['search', jp.search], ['referral', jp.referral], ['ads', jp.ad]]
      .filter(([, n]) => n > 0).map(([l, n]) => `${l} ${num(n)}`).join(' · ');
    const organicCard = `<div class="card"><div class="k">Organic signups</div>
        <div class="v">${jpTotal ? Math.round((100 * jpOrganic) / jpTotal) + '<small>%</small>' : '—'}</div>
        <div class="k2">${jpTotal ? esc(jpParts) : 'no signups in window'}</div></div>`;

    // Real-user serve time (median TTFB from visitors' own browsers). The p95
    // sub-line is the canary — it climbs first when the server starts straining.
    const pt = w.pageTiming || {};
    const sec1 = (ms) => (ms == null ? '—' : (ms / 1000).toFixed(1));
    const timingCard = `<div class="card"><div class="k">Page serve time</div>
        <div class="v">${pt.n ? sec1(pt.ttfb50) + '<small>s</small>' : '—'}</div>
        <div class="k2">${pt.n ? `p95 ${sec1(pt.ttfb95)}s · paint ${sec1(pt.fcp50)}s · ${num(pt.n)} loads` : 'no timing data yet'}</div></div>`;

    content().innerHTML = winbar('win', { extra: hoursBar, extraActive: !!state.ovHours }) + `
      <div class="cards">
        <div class="card"><div class="k">Signups</div><div class="v">${num(w.signups)}</div></div>
        <div class="card"><div class="k">SMS sign-ups</div>
          <div class="v">${num(w.smsSignups || 0)}</div>
          <div class="k2">opted in to texts this window${d.smsSubscribers ? ' · ' + num(d.smsSubscribers) + ' all-time' : ''}</div></div>
        <div class="card"><div class="k">Drink conversion</div><div class="v">${w.conversionPct}<small>%</small></div></div>
        <div class="card"><div class="k">Total list size</div><div class="v">${num(d.totalSubscribers)}</div></div>
        <div class="card"><div class="k">Replied to welcome</div>
          <div class="v">${num(w.welcomeReplies || 0)}</div>
          <div class="k2">replies received this window${d.welcomeRepliesTotal ? ' · ' + num(d.welcomeRepliesTotal) + ' all-time' : ''}</div></div>
        ${organicCard}
        ${timingCard}
        <div class="card"><div class="k">Sessions (all pages)</div><div class="v">${num(w.sessions)}</div></div>
        <div class="card"><div class="k">Drink-page sessions</div><div class="v">${num(w.drinkSessions)}</div></div>
      </div>
      <div class="note">Conversion = signups ÷ drink-page sessions for the selected window.
        Organic = direct + X profile link + search signups; the rest came from tagged ad links (untagged X clicks count as direct).${hoursNote}</div>
      ${dailySection}`;
    wireWinbar(showOverview);
    document.querySelectorAll('[data-hours]').forEach((el) =>
      el.addEventListener('click', () => { state.ovHours = el.dataset.hours; showOverview(); }));
    document.querySelectorAll('[data-ovview]').forEach((el) =>
      el.addEventListener('click', () => { state.ovView = el.dataset.ovview; showOverview(); }));
    document.querySelectorAll('[data-ovspan]').forEach((el) =>
      el.addEventListener('click', () => { state.ovSpan = el.dataset.ovspan; showOverview(); }));
    document.querySelectorAll('[data-ovmetric]').forEach((el) =>
      el.addEventListener('click', () => {
        const k = el.dataset.ovmetric;
        state.ovMetrics = state.ovMetrics.includes(k) ? state.ovMetrics.filter((m) => m !== k) : [...state.ovMetrics, k];
        showOverview();
      }));
    // one shared tooltip for the dot plots (hover on desktop, tap on phone)
    let tip = document.getElementById('ovg-tip');
    if (!tip) {
      tip = document.createElement('div');
      tip.id = 'ovg-tip'; tip.className = 'ovg-tip'; tip.hidden = true;
      document.body.appendChild(tip);
    }
    tip.hidden = true;
    document.querySelectorAll('.ovg-hit').forEach((c) => {
      const show = () => {
        tip.textContent = c.dataset.tip; tip.hidden = false;
        const r = c.getBoundingClientRect(), tw = tip.offsetWidth, th = tip.offsetHeight;
        tip.style.left = Math.min(Math.max(8, r.left + r.width / 2 - tw / 2), window.innerWidth - tw - 8) + 'px';
        tip.style.top = (r.top - th - 8 > 0 ? r.top - th - 8 : r.bottom + 8) + 'px';
      };
      c.addEventListener('pointerenter', show);
      c.addEventListener('click', show);
      c.addEventListener('pointerleave', () => { tip.hidden = true; });
    });
  } catch (e) { content().innerHTML = `<div class="err">${esc(e.message)}</div>`; }
}

// ───────── Funnel ─────────
async function showFunnel() {
  loading();
  try {
    const d = await api('/api/admin/funnel' + funnelQuery());
    const w = d.windows[state.win] || { events: {}, byVariant: {} };
    const ev = w.events || {};
    const landed = ev.page_load || 0;

    let steps = '';
    let prev = landed;
    STEPS.forEach((s, i) => {
      const c = ev[s.key] || 0;
      const width = landed ? Math.round((c / landed) * 100) : 0;
      const stepConv = i === 0 ? 100 : (prev ? (c / prev) * 100 : 0);
      steps += `
        <div class="step">
          <div class="lbl"><span>${esc(s.label)}</span>
            <span><b>${num(c)}</b> &nbsp;<span class="pct">${landed ? pct(c, landed) : '—'}</span>
            ${i > 0 ? `&nbsp;<span class="drop">(${stepConv.toFixed(0)}% of prev)</span>` : ''}</span></div>
          <div class="bar"><div class="fill" style="width:${width}%"></div></div>
        </div>`;
      prev = c;
    });

    // scroll-depth funnel (sections reached)
    const sec = w.sections || {};
    let scrollSteps = '';
    let sprev = landed;
    SECTIONS.forEach((s) => {
      const c = sec[s.key] || 0;
      const width = landed ? Math.round((c / landed) * 100) : 0;
      const stepConv = sprev ? (c / sprev) * 100 : 0;
      scrollSteps += `
        <div class="step">
          <div class="lbl"><span>${esc(s.label)}</span>
            <span><b>${num(c)}</b> &nbsp;<span class="pct">${landed ? pct(c, landed) : '—'}</span>
            &nbsp;<span class="drop">(${stepConv.toFixed(0)}% of prev)</span></span></div>
          <div class="bar"><div class="fill" style="width:${width}%"></div></div>
        </div>`;
      sprev = c;
    });

    // per-variant split test table
    const bv = w.byVariant || {};
    const variantKeys = Object.keys(bv).length ? Object.keys(bv).sort() : VARIANTS;
    let best = { v: null, rate: -1 };
    variantKeys.forEach((v) => {
      const e = bv[v] || {};
      const rate = (e.page_load ? (e.subscribed || 0) / e.page_load : 0);
      if (rate > best.rate && (e.page_load || 0) > 0) best = { v, rate };
    });
    const rows = variantKeys.map((v) => {
      const e = bv[v] || {};
      const ld = e.page_load || 0, sub = e.subscribed || 0;
      const cr = pct(sub, ld);
      const win = v === best.v ? ' style="color:var(--good);font-weight:700"' : '';
      return `<tr${win}><td>${esc(v)}${v === best.v ? ' ★' : ''}</td>
        <td class="num">${num(ld)}</td><td class="num">${num(e.focus_email || 0)}</td>
        <td class="num">${num(e.submit_attempt || 0)}</td><td class="num">${num(sub)}</td>
        <td class="num">${cr}</td></tr>`;
    }).join('');

    const rc = w.reviewsConv || {};
    content().innerHTML = winbar() + `
      <div class="cards">
        <div class="card"><div class="k">Drink sessions</div><div class="v">${num(w.sessionCount)}</div></div>
        <div class="card"><div class="k">Median time on page</div><div class="v">${num(w.medianSeconds)}<small>s</small></div></div>
        <div class="card"><div class="k">Overall conversion</div><div class="v">${landed ? pct(ev.subscribed || 0, landed) : '0%'}</div></div>
      </div>
      <h3>Funnel</h3>${steps}
      <h3>How far they scroll</h3>
      <div class="note" style="margin-bottom:10px">Of everyone who landed, how many scrolled down to each section.</div>
      ${scrollSteps}
      <h3>Reviews → signups</h3>
      <div class="cards">
        <div class="card"><div class="k">Saw reviews · signed up</div><div class="v" style="color:var(--good)">${pct(rc.reachedSub || 0, rc.reached || 0)}<small> · ${num(rc.reachedSub || 0)}/${num(rc.reached || 0)}</small></div></div>
        <div class="card"><div class="k">Didn't reach reviews · signed up</div><div class="v">${pct(rc.notReachedSub || 0, rc.notReached || 0)}<small> · ${num(rc.notReachedSub || 0)}/${num(rc.notReached || 0)}</small></div></div>
      </div>
      <div class="note" style="margin-top:6px">Signup rate of sessions that scrolled to the reviews section vs those that didn't. Directional — some sign up at the hero before scrolling down.</div>
      <h3>Split test — by variant</h3>
      <table><thead><tr><th>Variant</th><th class="num">Landed</th><th class="num">Focused</th>
        <th class="num">Clicked</th><th class="num">Joined</th><th class="num">Conv.</th></tr></thead>
        <tbody>${rows}</tbody></table>
      <div class="note">★ = highest signup rate (min 1 session). Conv. = Joined ÷ Landed.</div>`;
    wireWinbar(showFunnel);
  } catch (e) { content().innerHTML = `<div class="err">${esc(e.message)}</div>`; }
}

// ───────── Split test ─────────
async function showSplit() {
  loading();
  try {
    const [d, cfg, bandit] = await Promise.all([
      api('/api/admin/funnel' + funnelQuery('splitWin')),
      api('/api/admin/split-config'),
      api('/api/admin/bandit').catch(() => null),
    ]);
    const w = d.windows[state.splitWin] || { byVariant: {} };
    const bv = w.byVariant || {};
    const rc = w.reviewsConv || {};
    const origin = location.origin;
    const known = new Set();
    // enabled state per arm, by test ("image" arms are toggleable). Default on.
    const en = {};
    (cfg.arms || []).forEach((a) => { en[a.test_id + ':' + a.arm_key] = a.enabled; });

    const sections = SPLIT_TESTS.map((t) => {
      const toggleable = true;   // every live test (image / background / headline) is server-backed and toggleable
      const src = t.source === 'byBg' ? (w.byBg || {}) : t.source === 'byHl' ? (w.byHl || {}) : bv;   // each test reads its own dimension
      // Winner = highest signup rate (Joined ÷ Landed) among arms with ≥1 session.
      let best = { key: null, rate: -1 };
      let totalLanded = 0;
      t.arms.forEach((a) => {
        const e = src[a.key] || {}; const ld = e.page_load || 0; totalLanded += ld;
        const r = ld ? (e.subscribed || 0) / ld : -1;
        if (ld > 0 && r > best.rate) best = { key: a.key, rate: r };
      });
      const liveCount = toggleable ? t.arms.filter((a) => en[t.id + ':' + a.key] !== false).length : 0;
      const rows = t.arms.map((a) => {
        if (t.source !== 'byBg') known.add(a.key);   // don't let bg arms (e.g. "dark") shadow a legacy variant
        const e = src[a.key] || {};
        const ld = e.page_load || 0, su = e.subscribed || 0;
        const winner = a.key === best.key;
        const isLive = en[t.id + ':' + a.key] !== false;
        const link = `${origin}${t.base}?${t.param}=${a.key}`;
        // Don't let the last live arm be unchecked (would leave nothing to show).
        const lockOff = toggleable && isLive && liveCount <= 1;
        const ctrl = toggleable ? `<td style="white-space:nowrap">
            <label class="note"><input type="checkbox" class="arm-active" data-test="${t.id}" data-arm="${a.key}" ${isLive ? 'checked' : ''} ${lockOff ? 'disabled' : ''}/> live</label>
            <button class="btn ghost arm-iso" data-test="${t.id}" data-arm="${a.key}" style="padding:2px 8px;margin-left:4px">Isolate</button></td>` : '';
        return `<tr${winner ? ' style="color:var(--good);font-weight:700"' : ''}>
          <td>${esc(a.label)}${winner ? ' ★' : ''}${toggleable && !isLive ? ' <span class="note">(paused)</span>' : ''}</td>
          <td class="num">${num(ld)}</td><td class="num">${num(e.focus_email || 0)}</td>
          <td class="num">${num(e.submit_attempt || 0)}</td><td class="num">${num(su)}</td>
          <td class="num">${pct(su, ld)}</td>
          <td><a href="${esc(link)}" target="_blank" rel="noopener">View ↗</a></td>${ctrl}</tr>`;
      }).join('');
      return `<h3>${esc(t.name)} <span class="note">${esc(t.sub)}</span></h3>
        <table><thead><tr><th>Version</th><th class="num">Landed</th><th class="num">Focused</th>
          <th class="num">Clicked</th><th class="num">Joined</th><th class="num">Conv.</th><th>Preview</th>${toggleable ? '<th>Live</th>' : ''}</tr></thead>
          <tbody>${rows}</tbody></table>
        <div class="note">${totalLanded ? '★ = highest signup rate (Joined ÷ Landed), min 1 session.' : 'No traffic on these versions in this date range yet.'}</div>
        ${toggleable ? `<div class="row-actions" style="margin-top:8px">
          <button class="btn arms-save" data-test="${t.id}">Save live versions</button>
          <span class="note">Uncheck a version to pause it, or "Isolate" to run one at 100%. New visitors split across the live ones only.</span>
          <span class="note arms-msg" data-test="${t.id}"></span></div>` : ''}`;
    }).join('');

    // ── Best combinations: image × background × headline together ──
    // Each session is tagged with all three arms, so we can see which full
    // recipe converts best (not just one dimension at a time).
    const MIN_COMBO = 8;   // min Landed before a combo can claim the ★ winner
    const labelFor = (source, key) => {
      if (key == null) return '<span class="note">any</span>';
      const t = SPLIT_TESTS.find((x) => x.source === source);
      const arm = t && t.arms.find((a) => a.key === key);
      return esc(arm ? arm.label : key);
    };
    const combos = (w.byCombo || [])
      .map((c) => {
        const ld = c.page_load || 0, su = c.subscribed || 0;
        return { variant: c.variant, bg: c.bg, hl: c.hl, ld, su, rate: ld ? su / ld : -1 };
      })
      .sort((a, b) => (b.rate - a.rate) || (b.ld - a.ld));
    const bestCombo = combos.find((c) => c.ld >= MIN_COMBO);
    // Pin/pool serving state per recipe, from the autopilot report.
    const comboState = {};
    ((bandit && bandit.combos && bandit.combos.entries) || []).forEach((e) => {
      comboState[`${e.image}|${e.bg}|${e.hl}`] = e;
    });
    let comboBlock = '';
    if (combos.length) {
      const rows = combos.map((c) => {
        const winner = bestCombo && c === bestCombo;
        const low = c.ld < MIN_COMBO;
        const full = c.variant != null && c.bg != null && c.hl != null;
        const st = full ? comboState[`${c.variant}|${c.bg}|${c.hl}`] : null;
        const pinned = st && st.source === 'pin';
        const chip = pinned ? `<span class="chip good">pinned ${Math.round(st.weight * 100)}%</span>`
          : st ? `<span class="chip warn">pool ${Math.round(st.weight * 100)}%</span>` : '';
        const dataAttrs = full ? `data-image="${esc(c.variant)}" data-bg="${esc(c.bg)}" data-hl="${esc(c.hl)}"` : '';
        const ctl = full ? `<td style="white-space:nowrap">${chip}
            <input class="combo-pct" type="number" min="1" max="100" placeholder="%" value="${pinned ? Math.round(st.weight * 100) : ''}" style="width:56px;background:rgba(232,217,181,.06);border:1px solid var(--line);color:var(--parch);padding:4px 6px"/>
            <button class="btn ghost combo-pin" ${dataAttrs} style="padding:2px 8px">Pin</button>
            ${pinned ? `<button class="btn ghost combo-clear" ${dataAttrs} style="padding:2px 8px">Unpin</button>` : ''}</td>`
          : '<td class="note">—</td>';
        return `<tr${winner ? ' style="color:var(--good);font-weight:700"' : low ? ' style="opacity:.6"' : ''}>
          <td>${labelFor('byVariant', c.variant)}</td>
          <td>${labelFor('byBg', c.bg)}</td>
          <td>${labelFor('byHl', c.hl)}</td>
          <td class="num">${num(c.ld)}</td><td class="num">${num(c.su)}</td>
          <td class="num">${pct(c.su, c.ld)}${winner ? ' ★' : ''}${low ? ' <span class="note">(low)</span>' : ''}</td>${ctl}</tr>`;
      }).join('');
      comboBlock = `<h3>Best combinations <span class="note">— image × background × headline together</span> <span class="note" id="combo-msg"></span></h3>
        <table><thead><tr><th>Image</th><th>Background</th><th>Headline</th>
          <th class="num">Landed</th><th class="num">Joined</th><th class="num">Conv.</th><th>Serve</th></tr></thead>
          <tbody>${rows}</tbody></table>
        <div class="note">Every session is bucketed into one recipe of all three tests; this ranks the full recipes by signup rate (Joined ÷ Landed). ★ = best recipe with at least ${MIN_COMBO} sessions. Dim rows are still low-sample — treat as early signal. "any" means that dimension wasn't recorded for that session (older traffic).
          <b>Pin</b> a recipe to serve it as a unit to exactly that % of new visitors (100% = everyone); the autopilot's champion pool handles the rest automatically.</div>`;
    }

    // Any variants seen in the data that aren't part of a known test.
    const otherKeys = Object.keys(bv).filter((v) => !known.has(v)).sort();
    let other = '';
    if (otherKeys.length) {
      const rows = otherKeys.map((v) => {
        const e = bv[v] || {}; const ld = e.page_load || 0;
        return `<tr><td>${esc(v)}</td><td class="num">${num(ld)}</td><td class="num">${num(e.focus_email || 0)}</td>
          <td class="num">${num(e.submit_attempt || 0)}</td><td class="num">${num(e.subscribed || 0)}</td>
          <td class="num">${pct(e.subscribed || 0, ld)}</td><td class="note">—</td></tr>`;
      }).join('');
      other = `<h3>Other variants <span class="note">(not part of a defined test)</span></h3>
        <table><thead><tr><th>Variant</th><th class="num">Landed</th><th class="num">Focused</th>
          <th class="num">Clicked</th><th class="num">Joined</th><th class="num">Conv.</th><th></th></tr></thead>
          <tbody>${rows}</tbody></table>`;
    }

    // ── Autopilot panel: live traffic weights per test + the daily decision log ──
    let autopilot = '';
    if (bandit && bandit.tests) {
      const bc = bandit.config || {};
      const armLabel = (testId, key) => {
        const t = SPLIT_TESTS.find((x) => x.id === testId);
        const a = t && t.arms.find((x) => x.key === key);
        return a ? a.label : (testId === 'proof' ? { off: 'No proof (control)', a: 'Quote', b: 'Stat strip', c: 'Avatars' }[key] || key : key);
      };
      const days = [...new Set((bandit.log || []).map((r) => r.day))].sort().slice(-7);
      const logBy = {};
      (bandit.log || []).forEach((r) => { logBy[r.test_id + ':' + r.arm_key + ':' + r.day] = r; });
      const dayHdr = days.map((dy) => `<th class="num" title="${dy}">${+dy.slice(5, 7)}/${+dy.slice(8)}</th>`).join('');

      const testBlocks = Object.entries(bandit.tests).map(([testId, t]) => {
        if (!t.arms || t.arms.length < 2) return '';
        const tName = (SPLIT_TESTS.find((x) => x.id === testId) || { name: testId === 'proof' ? 'Social proof' : testId }).name;
        const rows = t.arms.map((a) => {
          const wPct = a.enabled ? Math.round((a.weight || 0) * 100) : 0;
          const conv = a.landed ? ((a.joined / a.landed) * 100).toFixed(1) + '%' : '—';
          const status = a.enabled
            ? (a.revived_at ? '<span class="chip warn" title="Recently re-enabled — the kill rule only counts evidence from here on">live · fresh trial</span>' : '<span class="chip good">live</span>')
            : (a.auto_paused_at ? `<span class="chip bad" title="${esc(a.auto_reason || '')}">auto-paused ⓘ</span>` : '<span class="chip na">paused</span>');
          const cells = days.map((dy) => {
            const r = logBy[testId + ':' + a.key + ':' + dy];
            if (!r || !r.landed) return '<td class="num note">—</td>';
            return `<td class="num" title="that day: ${r.joined} joined / ${r.landed} landed · weight ${Math.round((r.weight || 0) * 100)}%">${((r.joined / r.landed) * 100).toFixed(0)}%<small class="note"> ${r.joined}/${r.landed}</small></td>`;
          }).join('');
          return `<tr${a.enabled ? '' : ' style="opacity:.55"'}>
            <td>${esc(armLabel(testId, a.key))}</td>
            <td style="min-width:110px"><div class="bar" style="height:14px"><div class="fill" style="width:${wPct}%"></div></div></td>
            <td class="num"><b>${wPct}%</b></td>
            <td class="num">${num(a.landed)}</td><td class="num">${num(a.joined)}</td><td class="num">${conv}</td>
            ${cells}<td>${status}</td></tr>`;
        }).join('');
        return `<h3 style="margin:16px 0 4px;font-size:17px">${esc(tName)}</h3>
          <table><thead><tr><th>Version</th><th>Traffic share</th><th class="num">%</th>
            <th class="num">Landed ${bc.lookbackDays || 28}d</th><th class="num">Joined</th><th class="num">Conv.</th>${dayHdr}<th>Status</th></tr></thead>
            <tbody>${rows}</tbody></table>`;
      }).join('');

      // ── Recipes: pinned combos + the champion pool, served as full combinations ──
      const cEntries = (bandit.combos && bandit.combos.entries) || [];
      const comboRows = cEntries.map((e) => {
        const wPct = Math.round((e.weight || 0) * 100);
        // Show TODAY's numbers (like the daily columns above), not the lookback total.
        const t = (e.days && e.days[bandit.today]) || { landed: 0, joined: 0 };
        const conv = t.landed ? ((t.joined / t.landed) * 100).toFixed(1) + '%' : '—';
        const dataAttrs = `data-image="${esc(e.image)}" data-bg="${esc(e.bg)}" data-hl="${esc(e.hl)}"`;
        return `<tr>
          <td>${esc(armLabel('image', e.image))}</td><td>${esc(armLabel('background', e.bg))}</td><td>${esc(armLabel('headline', e.hl))}</td>
          <td style="white-space:nowrap">${e.source === 'pin'
            ? `<span class="chip good">pinned</span> <button class="btn ghost combo-clear" ${dataAttrs} style="padding:2px 8px">Unpin</button>`
            : '<span class="chip warn">pool</span>'}</td>
          <td style="min-width:90px"><div class="bar" style="height:14px"><div class="fill" style="width:${wPct}%"></div></div></td>
          <td class="num"><b>${wPct}%</b></td>
          <td class="num">${num(t.landed)}</td><td class="num">${num(t.joined)}</td><td class="num">${conv}</td></tr>`;
      }).join('');
      const comboPanel = `
        <h3 style="margin:16px 0 4px;font-size:17px">Recipes <span class="note">— full combinations served as a unit (image + background + headline together)</span></h3>
        <div class="row-actions" style="margin:6px 0 2px">
          <label class="note" style="cursor:pointer"><input type="checkbox" id="bp-combo" ${bc.comboEnabled ? 'checked' : ''}/> <b>champion pool on</b></label>
          <span class="note">pool gets <input id="bp-combo-pct" type="number" min="5" max="80" value="${bc.comboPct ?? 25}" style="width:52px;background:rgba(232,217,181,.06);border:1px solid var(--line);color:var(--parch);padding:4px 6px"/>% of new visitors</span>
          <span class="note">a recipe qualifies at <input id="bp-combo-min" type="number" min="25" max="100000" value="${bc.comboMinSessions ?? 150}" style="width:64px;background:rgba(232,217,181,.06);border:1px solid var(--line);color:var(--parch);padding:4px 6px"/> sessions</span>
          <span class="note">pool size ≤ <input id="bp-combo-max" type="number" min="1" max="12" value="${bc.comboMax ?? 4}" style="width:44px;background:rgba(232,217,181,.06);border:1px solid var(--line);color:var(--parch);padding:4px 6px"/></span>
        </div>
        ${cEntries.length
          ? `<table><thead><tr><th>Image</th><th>Background</th><th>Headline</th><th>How</th><th>Traffic share</th><th class="num">%</th>
              <th class="num">Landed today</th><th class="num">Joined</th><th class="num">Conv.</th></tr></thead><tbody>${comboRows}</tbody></table>`
          : '<div class="note" style="margin:8px 0">No recipes serving yet — pin one from Best combinations below, or the pool will pick up combinations automatically once they clear the session bar.</div>'}
        <details class="how"><summary>How recipes are served</summary>
          <div class="note">Pinned recipes serve at exactly their share even with Autopilot off. The champion pool Thompson-samples the best <b>proven</b> recipes (enough sessions, every arm still live) against each other for its share — it catches pairings that only work together, which the per-test splits above can't see. All remaining traffic flows through the per-test splits. Settings save with the Save button above.</div>
        </details>`;

      autopilot = `<div class="panel">
        <h3 style="margin:0 0 6px">Autopilot <span class="note">— pushes new visitors toward what's converting; re-assessed all day, logged daily</span></h3>
        <div class="row-actions" style="margin:10px 0 2px">
          <label style="cursor:pointer"><input type="checkbox" id="bp-on" ${bc.enabled ? 'checked' : ''}/> <b>Autopilot on</b></label>
          <label class="note" style="cursor:pointer"><input type="checkbox" id="bp-kill" ${bc.killEnabled ? 'checked' : ''}/> auto-pause proven losers</label>
          <span class="note">every version keeps ≥ <input id="bp-floor" type="number" min="0" max="40" value="${bc.floorPct ?? 10}" style="width:52px;background:rgba(232,217,181,.06);border:1px solid var(--line);color:var(--parch);padding:4px 6px"/>% of traffic</span>
          <span class="note">recency half-life <input id="bp-hl" type="number" min="1" max="30" value="${bc.halfLifeDays ?? 3}" style="width:52px;background:rgba(232,217,181,.06);border:1px solid var(--line);color:var(--parch);padding:4px 6px"/> days</span>
          <span class="note">pause needs <input id="bp-kill-min" type="number" min="50" max="100000" value="${bc.killMinSessions ?? 300}" style="width:72px;background:rgba(232,217,181,.06);border:1px solid var(--line);color:var(--parch);padding:4px 6px"/> sessions of proof</span>
          <button class="btn" id="bp-save">Save</button><span class="note" id="bp-msg"></span>
        </div>
        <details class="how"><summary>How the autopilot decides</summary>
          <div class="note">Today's traffic counts full; older days fade by the half-life — so the split adjusts daily but still respects the overall record. Wide-open uncertainty = near-even split; a clear winner soaks up traffic; a loser is only <b>turned off completely</b> once it has real volume and is losing with 95% confidence (revive it any time below). Daily columns show that day's conversion (joined/landed); hover for the traffic weight it was given.</div>
        </details>
        ${bc.enabled ? testBlocks : '<div class="note" style="margin-top:10px">Autopilot is off — live versions split evenly. Flip it on and Save.</div>'}
        ${comboPanel}
      </div>`;
    }

    content().innerHTML = winbar('splitWin') + `
      <div class="note" style="margin:6px 0 14px">Signup conversion by split-test version for the selected date range.
        <b>Landed</b> = sessions that saw it · <b>Joined</b> = signed up · <b>Conv.</b> = Joined ÷ Landed.
        Open a <b>Preview</b> link to view that version (it pins your browser to that arm).</div>
      ${autopilot}
      ${sections}
      <h3>Reviews <span class="note">— social proof below the fold</span></h3>
      <table><thead><tr><th>Visitor</th><th class="num">Sessions</th><th class="num">Joined</th><th class="num">Conv.</th></tr></thead>
        <tbody>
          <tr style="color:var(--good);font-weight:700"><td>Scrolled to the reviews ★</td><td class="num">${num(rc.reached || 0)}</td><td class="num">${num(rc.reachedSub || 0)}</td><td class="num">${pct(rc.reachedSub || 0, rc.reached || 0)}</td></tr>
          <tr><td>Didn't reach the reviews</td><td class="num">${num(rc.notReached || 0)}</td><td class="num">${num(rc.notReachedSub || 0)}</td><td class="num">${pct(rc.notReachedSub || 0, rc.notReached || 0)}</td></tr>
        </tbody></table>
      <div class="note">Directional, not a clean A/B — reviews are always on and below the fold, so deep scrollers are inherently more engaged. To truly isolate the reviews' effect we'd run a reviews on/off test.</div>
      ${comboBlock}
      ${other}`;
    wireWinbar(showSplit, 'splitWin');

    const bpSave = document.getElementById('bp-save');
    if (bpSave) bpSave.addEventListener('click', async () => {
      const msg = document.getElementById('bp-msg');
      msg.textContent = 'Saving…';
      try {
        await api('/api/admin/bandit/config', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            enabled: document.getElementById('bp-on').checked,
            killEnabled: document.getElementById('bp-kill').checked,
            floorPct: document.getElementById('bp-floor').value,
            halfLifeDays: document.getElementById('bp-hl').value,
            killMinSessions: document.getElementById('bp-kill-min').value,
            comboEnabled: document.getElementById('bp-combo').checked,
            comboPct: document.getElementById('bp-combo-pct').value,
            comboMinSessions: document.getElementById('bp-combo-min').value,
            comboMax: document.getElementById('bp-combo-max').value,
          }),
        });
        showSplit();
      } catch (e) { msg.textContent = 'Save failed: ' + e.message; }
    });

    const msgFor = (testId) => document.querySelector(`.arms-msg[data-test="${testId}"]`);
    const saveArms = async (testId, enabled) => {
      const msg = msgFor(testId);
      try {
        await api('/api/admin/split-config', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ testId, enabled }),
        });
        if (msg) msg.textContent = 'Saved ✓';
        showSplit();
      } catch (e) { if (msg) msg.textContent = 'Failed: ' + e.message; }
    };
    // collect the checkbox state for one test's arms
    const armState = (testId) => {
      const enabled = {};
      document.querySelectorAll(`.arm-active[data-test="${testId}"]`).forEach((c) => { enabled[c.dataset.arm] = c.checked; });
      return enabled;
    };
    document.querySelectorAll('.arms-save').forEach((btn) => btn.addEventListener('click', () => {
      const testId = btn.dataset.test;
      const enabled = armState(testId);
      if (!Object.values(enabled).some(Boolean)) { const m = msgFor(testId); if (m) m.textContent = 'Keep at least one version live.'; return; }
      saveArms(testId, enabled);
    }));
    document.querySelectorAll('.arm-iso').forEach((b) => b.addEventListener('click', () => {
      const testId = b.dataset.test;
      const enabled = {};
      document.querySelectorAll(`.arm-active[data-test="${testId}"]`).forEach((c) => { enabled[c.dataset.arm] = (c.dataset.arm === b.dataset.arm); });
      saveArms(testId, enabled);
    }));

    // Recipe pins (Best combinations table + the Recipes panel's Unpin buttons).
    const comboMsg = (t) => { const m = document.getElementById('combo-msg'); if (m) m.textContent = t; };
    const saveComboPin = async (btn, pinPct) => {
      comboMsg('Saving…');
      try {
        await api('/api/admin/split-combos', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ image: btn.dataset.image, bg: btn.dataset.bg, hl: btn.dataset.hl, pinPct }),
        });
        showSplit();
      } catch (e) { comboMsg('Failed: ' + e.message); }
    };
    document.querySelectorAll('.combo-pin').forEach((b) => b.addEventListener('click', () => {
      const inp = b.parentElement.querySelector('.combo-pct');
      const v = parseInt(inp && inp.value, 10);
      if (!v || v < 1) return comboMsg('Enter a % share first (100 = every new visitor).');
      saveComboPin(b, Math.min(100, v));
    }));
    document.querySelectorAll('.combo-clear').forEach((b) => b.addEventListener('click', () => saveComboPin(b, 0)));
  } catch (e) { content().innerHTML = `<div class="err">${esc(e.message)}</div>`; }
}

// ───────── Traffic ─────────
// X Ads spend/performance card on the Traffic tab. Loads from /api/admin/xads
// independently of the traffic data so a slow or unconfigured Ads API can't hold
// up (or error out) the rest of the tab. Its own 7/30/90-day toggle.
async function loadXAds(days) {
  const el = document.getElementById('xads-panel');
  if (!el) return;
  days = days || state.xadsDays || 30;
  state.xadsDays = days;
  const usd = (n) => '$' + (Number(n) || 0).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const pctf = (n) => ((Number(n) || 0) * 100).toFixed(2) + '%';
  el.innerHTML = '<h3 style="margin-bottom:2px">𝕏 Ads <span class="note">— loading…</span></h3>';
  try {
    const x = await api('/api/admin/xads?days=' + days);
    if (!x.enabled) { el.innerHTML = `<h3 style="margin-bottom:2px">𝕏 Ads</h3><div class="note">${esc(x.reason || 'Not configured.')}</div>`; return; }
    if (!x.ok) { el.innerHTML = `<h3 style="margin-bottom:2px">𝕏 Ads</h3><div class="note" style="color:#c0642a">Couldn’t load X Ads: ${esc(x.error || 'error')}</div>`; return; }
    const daysSel = [7, 30, 90].map((dd) => `<button class="win${days === dd ? ' active' : ''}" data-xd="${dd}">${dd}d</button>`).join('');
    const rows = (x.campaigns || []).map((c) =>
      `<tr><td>${esc(c.name)}</td><td class="num">${usd(c.spend)}</td><td class="num">${num(c.impressions)}</td><td class="num">${num(c.clicks)}</td></tr>`).join('')
      || '<tr><td class="note">No campaigns in this window</td><td></td><td></td><td></td></tr>';
    el.innerHTML = `
      <h3 style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;margin-bottom:8px">𝕏 Ads <span class="winbar" style="margin:0">${daysSel}</span></h3>
      <div class="cards">
        <div class="card" style="border-color:var(--gold)"><div class="k">Spend (${days}d)</div><div class="v">${usd(x.spend)}</div></div>
        <div class="card"><div class="k">Impressions</div><div class="v">${num(x.impressions)}</div></div>
        <div class="card"><div class="k">Clicks</div><div class="v">${num(x.clicks)}</div></div>
        <div class="card"><div class="k">CTR</div><div class="v">${pctf(x.ctr)}</div></div>
        <div class="card"><div class="k">Avg CPC</div><div class="v">${usd(x.cpc)}</div></div>
        <div class="card"><div class="k">Signups (X)</div><div class="v">${num(x.signups)}</div></div>
        <div class="card" style="border-color:var(--gold)"><div class="k">Cost / signup</div><div class="v">${x.costPerSignup != null ? usd(x.costPerSignup) : '—'}</div></div>
      </div>
      <table style="margin-top:6px"><thead><tr><th>Campaign</th><th class="num">Spend</th><th class="num">Impr.</th><th class="num">Clicks</th></tr></thead><tbody>${rows}</tbody></table>
      <div class="note" style="margin-top:6px">Spend, impressions & clicks are X's own numbers; “Signups (X)” and “Cost / signup” pair them with our first-party twclid signups in the same window.</div>`;
    el.querySelectorAll('[data-xd]').forEach((b) => b.addEventListener('click', () => loadXAds(parseInt(b.dataset.xd, 10))));
  } catch (e) { el.innerHTML = `<h3 style="margin-bottom:2px">𝕏 Ads</h3><div class="note" style="color:#c0392b">Failed to load: ${esc(e.message)}</div>`; }
}

async function showTraffic() {
  loading();
  try {
    // First visit defaults the picker to today so the tab opens on a cheap
    // single-day slice; "Default" still loads the full 30d/all-time view.
    if (!state.trafficSeen) { state.trafficSeen = true; state.trafficRange = { from: todayStr(), to: todayStr() }; }
    const tr = state.trafficRange;
    const d = await api('/api/admin/traffic' + (tr ? `?from=${tr.from}&to=${tr.to}` : ''));
    const v = d.views, vis = d.visitors;
    // Day/range picker — when set, every table (and the spark) covers exactly
    // that span; "Default" restores the usual 30d/14d/all-time windows.
    const isDay = tr && tr.from === tr.to;
    const rangeBar = `
      <div class="winbar">
        <div class="win ${!tr ? 'active' : ''}" id="tr-reset">Default</div>
        <span class="winlabel">DAY</span>
        <button class="daystep" id="tdprev" aria-label="Previous day">‹</button>
        <input type="date" id="tday" class="dateinput${isDay ? ' active' : ''}" value="${esc(isDay ? tr.from : todayStr())}" max="${todayStr()}"/>
        <button class="daystep" id="tdnext" aria-label="Next day">›</button>
      </div>
      <div class="winbar">
        <span class="winlabel">RANGE</span>
        <input type="date" id="tfrom" class="dateinput" value="${esc(tr ? tr.from : '')}"/>
        <span class="winlabel" style="min-width:0">to</span>
        <input type="date" id="tto" class="dateinput" value="${esc(tr ? tr.to : '')}"/>
        <button class="win${tr && !isDay ? ' active' : ''}" id="tapply">Apply</button>
      </div>`;
    const rlab = tr ? (isDay ? tr.from : `${tr.from} → ${tr.to}`) : null;
    const maxDaily = Math.max(1, ...d.daily.map((x) => x.views));
    const spark = d.daily.map((x) =>
      `<div class="b" title="${esc(x.day)}: ${x.views} views / ${x.visitors} visitors" style="height:${Math.round((x.views / maxDaily) * 100)}%"></div>`).join('');
    const tbl = (title, rows, cols) => `<h3>${title}</h3><table><thead><tr>${cols.map((c) => `<th class="${c.num ? 'num' : ''}">${c.h}</th>`).join('')}</tr></thead><tbody>${rows}</tbody></table>`;
    // Totals row for the channel-conversion table (sum of the columns shown).
    const ju = d.joinersByUtm || [];
    const juLanded = ju.reduce((s, r) => s + (r.landed || 0), 0);
    const juJoined = ju.reduce((s, r) => s + (r.joined || 0), 0);
    const juTotalRow = ju.length
      ? `<tr style="font-weight:700;border-bottom:2px solid var(--gold)"><td>All channels</td><td class="num">${num(juLanded)}</td><td class="num">${num(juJoined)}</td><td class="num"><b>${juLanded ? pct(juJoined, juLanded) : '—'}</b></td></tr>`
      : '';
    const w = (dflt) => rlab || dflt;   // table-title window label
    // Channel-conversion rows — first 25 visible, the rest revealed 25 at a
    // time by the button under the table.
    const JU_PAGE = 25;
    const juBody = juTotalRow + (ju.map((r, i) => {
      const ch = String(r.channel || '').split(' / '); ch[0] = srcName(ch[0]);
      return `<tr class="ju-row"${i >= JU_PAGE ? ' style="display:none"' : ''}><td>${esc(ch.join(' / '))}</td><td class="num">${num(r.landed)}</td><td class="num">${num(r.joined)}</td><td class="num"><b>${r.conv != null ? r.conv + '%' : '—'}</b></td></tr>`;
    }).join('') || '<tr><td class="note">—</td><td></td><td></td><td></td></tr>');
    content().innerHTML = rangeBar + `
      <div class="cards">
        ${d.range ? `<div class="card" style="border-color:var(--gold)"><div class="k">Views (${esc(rlab)})</div><div class="v">${num(d.range.views)}</div></div>
        <div class="card" style="border-color:var(--gold)"><div class="k">Visitors (${esc(rlab)})</div><div class="v">${num(d.range.visitors)}</div></div>` : ''}
        <div class="card"><div class="k">Views (24h)</div><div class="v">${num(v.last24h)}</div></div>
        <div class="card"><div class="k">Views (7d)</div><div class="v">${num(v.last7d)}</div></div>
        <div class="card"><div class="k">Views (30d)</div><div class="v">${num(v.last30d)}</div></div>
        <div class="card"><div class="k">Visitors (30d)</div><div class="v">${num(vis.last30d)}</div></div>
        <div class="card"><div class="k">Views (total)</div><div class="v">${num(v.total)}</div></div>
      </div>
      <div id="xads-panel" style="margin:2px 0 6px"></div>
      <div class="grid2">
        <div class="chanconv" style="grid-column:1/-1">${tbl(`Conversion by channel — landed → joined (${esc(w('all-time'))})`, juBody, [{ h: 'channel (source / campaign / ad)' }, { h: 'Landed', num: 1 }, { h: 'Joined', num: 1 }, { h: 'Conv.', num: 1 }])}
          ${ju.length > JU_PAGE ? `<button class="btn ghost sm" id="ju-more" style="margin-top:8px">Show 25 more (${ju.length - JU_PAGE} hidden)</button>` : ''}
          ${d.joiners ? `<div class="note" style="margin-top:6px">${num(d.joiners.attributed)} of ${num(d.joiners.total)} joiners matched to an entry channel · ${num(d.joiners.direct)} came in as "direct" (no referrer). "X (untagged)" = X clicks with no UTM; conv. = joined ÷ landed, first-touch by entry page view${rlab ? ' · entries limited to the selected dates; "joined" = subscribed on/after the range start (already-subscribed visitors don’t count)' : ''}.</div>` : ''}</div>
        <div>${tbl(`Top paths (${esc(w('30d'))})`, d.topPaths.map((r) => `<tr><td>${esc(r.path)}</td><td class="num">${num(r.count)}</td></tr>`).join('') || '<tr><td class="note">—</td><td></td></tr>', [{ h: 'Path' }, { h: 'Views', num: 1 }])}</div>
        <div>${tbl(`Top referrers (${esc(w('30d'))})`, d.topReferrers.map((r) => `<tr><td>${esc(r.host)}</td><td class="num">${num(r.count)}</td></tr>`).join('') || '<tr><td class="note">—</td><td></td></tr>', [{ h: 'Referrer' }, { h: 'Views', num: 1 }])}</div>
        <div>${tbl(`Top countries (${esc(w('30d'))})`, d.topCountries.map((r) => `<tr><td>${esc(r.country)}</td><td class="num">${num(r.count)}</td></tr>`).join('') || '<tr><td class="note">—</td><td></td></tr>', [{ h: 'Country' }, { h: 'Views', num: 1 }])}</div>
        <div>${tbl(`UTM campaigns (${esc(w('30d'))} views)`, d.topCampaigns.map((r) => `<tr><td>${esc(srcName(r.source))}${r.campaign ? ' / ' + esc(r.campaign) : ''}${r.content ? ' / <b>' + esc(r.content) + '</b>' : ''}</td><td class="num">${num(r.count)}</td></tr>`).join('') || '<tr><td class="note">—</td><td></td></tr>', [{ h: 'source / campaign / ad' }, { h: 'Views', num: 1 }])}</div>
        <div>${tbl(`Top cities (${esc(w('30d'))})`, (d.topCities || []).map((r) => `<tr><td>${esc(r.city)}${r.region ? ', ' + esc(r.region) : ''}${r.country ? ' (' + esc(r.country) + ')' : ''}</td><td class="num">${num(r.count)}</td></tr>`).join('') || '<tr><td class="note">no city data yet</td><td></td></tr>', [{ h: 'City' }, { h: 'Visitors', num: 1 }])}</div>
      </div>
      <h3>${rlab ? esc(rlab) : 'Last 14 days'}</h3><div class="spark">${spark || '<span class="note">no data yet</span>'}</div>`;

    // X Ads spend/performance — loaded async so it never blocks or breaks the tab.
    loadXAds();

    // reveal hidden channel rows 25 at a time
    const juMore = document.getElementById('ju-more');
    if (juMore) juMore.addEventListener('click', () => {
      const hidden = [...document.querySelectorAll('.ju-row')].filter((r) => r.style.display === 'none');
      hidden.slice(0, JU_PAGE).forEach((r) => { r.style.display = ''; });
      const left = Math.max(0, hidden.length - JU_PAGE);
      if (left) juMore.textContent = `Show 25 more (${left} hidden)`;
      else juMore.remove();
    });

    // wire the picker
    const setRange = (from, to) => { state.trafficRange = from && to ? { from, to } : null; showTraffic(); };
    document.getElementById('tr-reset').addEventListener('click', () => setRange(null));
    const tday = document.getElementById('tday');
    const stepDay = (delta) => {
      const base = (tday && tday.value) || todayStr();
      const dd = new Date(base + 'T12:00:00Z');
      dd.setUTCDate(dd.getUTCDate() + delta);
      const next = dd.toISOString().slice(0, 10);
      if (next > todayStr()) return;
      setRange(next, next);
    };
    document.getElementById('tdprev').addEventListener('click', () => stepDay(-1));
    document.getElementById('tdnext').addEventListener('click', () => stepDay(1));
    if (tday) tday.addEventListener('change', () => setRange(tday.value, tday.value));
    document.getElementById('tapply').addEventListener('click', () => {
      const f = document.getElementById('tfrom').value, t = document.getElementById('tto').value;
      if (f && t) setRange(f <= t ? f : t, f <= t ? t : f);
    });
  } catch (e) { content().innerHTML = `<div class="err">${esc(e.message)}</div>`; }
}

// ───────── Orders ─────────
const FLD_DARK = 'background:rgba(232,217,181,.06);border:1px solid var(--line);color:var(--parch);font-family:inherit;padding:7px 9px;color-scheme:dark';

// Twilio SMS panel on the Email tab: setup note until connected, then a test-send
// + a broadcast/schedule box + the recent-send log.
function smsPanel(s) {
  if (!s || !s.configured) {
    return `<div class="note">Not connected yet. In Render → Environment set <b>TWILIO_ACCOUNT_SID</b>, <b>TWILIO_AUTH_TOKEN</b>, and <b>TWILIO_MESSAGING_SERVICE_SID</b> (the Messaging Service handles STOP opt-outs + scheduling). In Twilio, point the Messaging Service's inbound webhook at <b>/api/sms/inbound</b>. Reload this page once the keys are set.</div>`;
  }
  const logRows = (s.recent || []).length
    ? s.recent.map((r) => `<tr><td>${esc(ago(r.created_at))}</td><td>${esc(r.phone || '')}</td><td>${esc(r.kind || '')}</td><td>${r.status === 'failed' ? '<span style="color:var(--bad)">failed</span>' + (r.error ? ' — ' + esc(r.error) : '') : esc(r.status || '')}${r.scheduled_at ? ' · for ' + esc(String(r.scheduled_at).slice(0, 16).replace('T', ' ')) : ''}</td></tr>`).join('')
    : '<tr><td class="note" colspan="4">No texts sent yet.</td></tr>';
  return `
    <div class="note">Connected ✓ · <b>${num(s.reachable)}</b> reachable SMS ${s.reachable === 1 ? 'number' : 'numbers'}${s.canSchedule ? ' · scheduling on' : ' · scheduling off (add a Messaging Service SID)'}.</div>
    <div class="row-actions" style="margin-top:10px;align-items:center;flex-wrap:wrap;gap:8px">
      <input id="sms-test-to" placeholder="+1 your mobile" style="${FLD_DARK};max-width:180px"/>
      <input id="sms-test-body" placeholder="Test message (optional)" style="${FLD_DARK};max-width:280px"/>
      <button class="btn ghost" id="sms-test-btn">Send test</button>
    </div>
    <textarea id="sms-body" rows="3" placeholder="Drop-alert text — include the buy link, e.g. Batch 68 is live: https://wilhelmcoldbrew.com/buy" style="${FLD_DARK};width:100%;max-width:680px;margin-top:12px;display:block"></textarea>
    <div class="row-actions" style="margin-top:8px;align-items:center;flex-wrap:wrap;gap:10px">
      <label class="note">Schedule (optional, your local time) <input type="datetime-local" id="sms-when" style="${FLD_DARK}" ${s.canSchedule ? '' : 'disabled'}/></label>
      <button class="btn" id="sms-send-btn">Send to all ${num(s.reachable)} →</button>
    </div>
    <table style="margin-top:12px"><thead><tr><th>When</th><th>To</th><th>Kind</th><th>Status</th></tr></thead><tbody>${logRows}</tbody></table>`;
}

// US tile-grid layout [row, col] — an abstract map (each state a square in a
// roughly geographic grid) so the shipping map needs no geodata or projection.
const STATE_GRID = {
  AK: [0, 0], ME: [0, 10],
  VT: [1, 9], NH: [1, 10],
  WA: [2, 0], ID: [2, 1], MT: [2, 2], ND: [2, 3], MN: [2, 4], WI: [2, 5], MI: [2, 7], NY: [2, 9], MA: [2, 10],
  OR: [3, 0], NV: [3, 1], WY: [3, 2], SD: [3, 3], IA: [3, 4], IL: [3, 5], IN: [3, 6], OH: [3, 7], PA: [3, 8], NJ: [3, 9], CT: [3, 10],
  CA: [4, 0], UT: [4, 1], CO: [4, 2], NE: [4, 3], MO: [4, 4], KY: [4, 5], WV: [4, 6], VA: [4, 7], MD: [4, 8], DE: [4, 9], RI: [4, 10],
  AZ: [5, 1], NM: [5, 2], KS: [5, 3], AR: [5, 4], TN: [5, 5], NC: [5, 6], SC: [5, 7], DC: [5, 8],
  OK: [6, 3], LA: [6, 4], MS: [6, 5], AL: [6, 6], GA: [6, 7],
  HI: [7, 0], TX: [7, 3], FL: [7, 7],
};

// Renders the shipping map for the Orders tab from o.shipMap.
function renderShipMap(sm, scoped) {
  if (!sm) return '';
  const counts = {};
  (sm.byState || []).forEach((s) => { counts[s.state] = s; });
  const max = Math.max(1, ...(sm.byState || []).map((s) => s.bottles));
  const cells = Object.keys(STATE_GRID).map((ab) => {
    const rc = STATE_GRID[ab];
    const pos = `grid-row:${rc[0] + 1};grid-column:${rc[1] + 1};`;
    const s = counts[ab];
    if (!s) return `<div class="ship-cell empty" style="${pos}"><span class="ab">${ab}</span></div>`;
    const t = 0.18 + 0.82 * Math.sqrt(s.bottles / max);
    const col = t > 0.52 ? '#1a1206' : 'var(--parch)';
    const title = `${ab} — ${num(s.bottles)} bottle${s.bottles === 1 ? '' : 's'} · ${num(s.orders)} order${s.orders === 1 ? '' : 's'}`;
    return `<div class="ship-cell" style="${pos}background:rgba(232,194,74,${t.toFixed(3)});color:${col}" title="${title}"><span class="ab">${ab}</span><span class="ct">${num(s.bottles)}</span></div>`;
  }).join('');
  const cities = (sm.topCities || []).filter((c) => c.city).map((c) =>
    `<span class="ship-city"><b>${num(c.bottles)}</b> ${esc(c.city)}${c.state ? ', ' + esc(c.state) : ''}</span>`).join('');
  const sub = sm.totalBottles
    ? `${num(sm.totalBottles)} bottle${sm.totalBottles === 1 ? '' : 's'} to ${num(sm.statesCount)} state${sm.statesCount === 1 ? '' : 's'}`
    : 'No shipping destinations yet';
  return `
    <h3 style="margin-bottom:2px">Where the bottles are going${scoped ? ' <span class="note">— this drop</span>' : ' <span class="note">— all drops</span>'}</h3>
    <div class="note" style="margin-bottom:12px">${sub}${sm.noState ? ` · ${num(sm.noState)} order${sm.noState === 1 ? '' : 's'} pending an address` : ''}</div>
    <div class="ship-map-wrap">
      <div class="ship-grid">${cells}</div>
      <div class="ship-legend"><span>fewer</span><span class="bar"></span><span>more</span></div>
      ${cities ? `<div class="ship-cities">${cities}</div>` : ''}
    </div>`;
}
// ArrayBuffer -> base64 (chunked so big files don't blow the call stack).
function abToBase64(buf) {
  const bytes = new Uint8Array(buf); let bin = ''; const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  return btoa(bin);
}
// Carrier tracking URL (mirrors server/mailer.js trackingUrl). Default USPS.
function trackUrl(num, carrier) {
  const n = String(num || '').replace(/\s+/g, ''); const c = String(carrier || '').toLowerCase();
  if (c.includes('ups') || /^1z/i.test(n)) return 'https://www.ups.com/track?tracknum=' + encodeURIComponent(n);
  if (c.includes('fedex')) return 'https://www.fedex.com/fedextrack/?trknbr=' + encodeURIComponent(n);
  if (c.includes('dhl')) return 'https://www.dhl.com/us-en/home/tracking.html?tracking-id=' + encodeURIComponent(n);
  return 'https://tools.usps.com/go/TrackConfirmAction?tLabels=' + encodeURIComponent(n);
}
function orderStatusBadge(s) {
  const color = s === 'paid' ? 'var(--good)' : s === 'pending' ? 'rgba(246,239,218,.6)' : '#e0833f';
  return `<span style="color:${color};font-weight:600">${esc(s)}</span>`;
}
function dropActions(d) {
  const rename = `<button class="btn ghost drename" data-id="${d.id}" data-name="${esc(d.name || '')}">Rename</button>`;
  let status;
  if (d.status === 'live') status = `<button class="btn ghost dstatus" data-id="${d.id}" data-status="closed">Close</button>`;
  else if (d.status === 'soldout' || d.status === 'closed') status = `<button class="btn ghost dstatus" data-id="${d.id}" data-status="live">Re-open</button>`;
  else status = `<button class="btn dstatus" data-id="${d.id}" data-status="live">Go live</button>`;
  const dup = `<button class="btn ghost ddup" data-id="${d.id}">Duplicate</button>`;
  const resched = `<button class="btn ghost dopens" data-id="${d.id}" data-opens="${esc(d.opens_at || '')}">Reschedule</button>`;
  const del = `<button class="btn ghost ddelete" data-id="${d.id}" data-name="${esc(d.name || '')}" style="color:var(--bad)">Delete</button>`;
  // Opens the real buy page filled with this batch (admin login required; checkout disabled).
  const preview = `<a class="btn ghost" href="/buy-preview?drop=${d.id}" target="_blank" rel="noopener" style="display:inline-flex;align-items:center;text-decoration:none">Preview</a>`;
  return status + ' ' + preview + ' ' + rename + ' ' + dup + ' ' + resched + ' ' + del;
}

// ───────── Shipping ─────────
function shipStatus(s) {
  if (s.delivered_at) return { label: 'Delivered', cls: 'sb-del' };
  if (s.shipped_at) {
    if ((s.tracking_status || '').toLowerCase().includes('out for delivery')) return { label: 'Out for delivery', cls: 'sb-out' };
    return { label: s.tracking_status || 'In transit', cls: 'sb-tr' };
  }
  return { label: 'To ship', cls: 'sb-toship' };
}

async function showShipping() {
  loading();
  try {
    const d = await api('/api/admin/shipping' + (state.shipDrop ? '?dropId=' + encodeURIComponent(state.shipDrop) : ''));
    const batches = d.batches || [];
    // First open: focus the list on the most recent batch that actually has
    // shipments (so tracking shows), instead of "All batches" where the newest
    // un-shipped batch buries everything. '' = the user explicitly picked All.
    if (state.shipDrop === null) {
      const def = batches.find((b) => b.shipped > 0) || batches[0];
      if (def) { state.shipDrop = String(def.id); return showShipping(); }
      state.shipDrop = '';
    }
    const cards = batches.length ? batches.map((b) => {
      const p = b.paid ? Math.round((100 * b.delivered) / b.paid) : 0;
      const inTransit = Math.max(0, b.shipped - b.delivered);
      const toShip = Math.max(0, b.paid - b.shipped);
      return `<div class="ship-b">
        <div class="bn">${esc(b.name || 'Batch ' + b.id)}</div>
        <div class="bd">${num(b.bottles)} bottle${b.bottles === 1 ? '' : 's'} · ${num(b.paid)} package${b.paid === 1 ? '' : 's'}</div>
        <div class="big">${num(b.delivered)}<small>/${num(b.paid)} delivered</small></div>
        <div class="ship-bar" title="${p}% delivered"><i style="width:${p}%"></i></div>
        <div class="ship-legend2"><span>✓ ${num(b.delivered)} delivered</span><span>🚚 ${num(inTransit)} in transit</span><span>📦 ${num(toShip)} to ship</span></div>
      </div>`;
    }).join('') : '<div class="note">No paid orders yet.</div>';

    const opts = `<option value="" ${state.shipDrop === '' ? 'selected' : ''}>All batches</option>` + batches.map((b) =>
      `<option value="${b.id}" ${String(state.shipDrop) === String(b.id) ? 'selected' : ''}>${esc(b.name || 'Batch ' + b.id)}</option>`).join('');

    const rows = (d.shipments || []).map((s) => {
      const st = shipStatus(s);
      const dest = [s.city, s.state].filter(Boolean).join(', ') || '—';
      const track = s.tracking_number
        ? `<a href="${esc(trackUrl(s.tracking_number, s.tracking_carrier))}" target="_blank" rel="noopener">${esc(String(s.tracking_number).slice(0, 14))}${String(s.tracking_number).length > 14 ? '…' : ''}</a>`
        : '<span class="note">—</span>';
      const when = s.delivered_at ? esc(fmtWhen(s.delivered_at)) : (s.shipped_at ? esc(fmtWhen(s.shipped_at)) : '<span class="note">—</span>');
      return `<tr>
        <td>${esc(s.shipping_name || s.email || '—')}</td>
        <td>${esc(dest)}</td>
        <td>${esc(s.drop_name || '—')}</td>
        <td class="num">${num(s.quantity)}</td>
        <td><span class="sb ${st.cls}">${esc(st.label)}</span></td>
        <td>${track}</td>
        <td>${when}</td></tr>`;
    }).join('') || '<tr><td class="note" colspan="7">No shipments here yet.</td></tr>';

    const refreshCtrl = d.deliveryEnabled
      ? `<button class="btn" id="ship-refresh">Refresh delivery status</button><span class="note" id="ship-refresh-msg">${d.lastChecked ? 'Last checked ' + esc(ago(d.lastChecked)) : 'Not checked yet'}</span>`
      : `<span class="note">⚠️ Delivery status is off — add <code>USPS_CLIENT_ID</code>/<code>USPS_CLIENT_SECRET</code> (or <code>EASYPOST_API_KEY</code>) in Render to turn on automatic tracking. Everything else here works now.</span>`;

    content().innerHTML = `
      <h3 style="margin-top:0">Delivery by batch</h3>
      <div class="ship-batches">${cards}</div>
      <div class="row-actions" style="align-items:center;margin-bottom:6px">${refreshCtrl}</div>
      <div class="row-actions" style="align-items:center;margin-bottom:14px">
        <button class="btn ghost" id="ship-test">Test USPS connection</button>
        <span class="note" id="ship-test-msg"></span>
      </div>
      <div id="ship-test-result" style="margin:-4px 0 14px"></div>
      <h3>Shipments <span class="note">— <select id="shipDrop" style="${FLD_DARK}">${opts}</select></span></h3>
      <table><thead><tr><th>Customer</th><th>Destination</th><th>Batch</th><th class="num">Qty</th><th>Status</th><th>Tracking</th><th>Updated</th></tr></thead>
        <tbody>${rows}</tbody></table>`;

    const sel = document.getElementById('shipDrop');
    if (sel) sel.addEventListener('change', () => { state.shipDrop = sel.value; showShipping(); });
    const rf = document.getElementById('ship-refresh');
    if (rf) rf.addEventListener('click', async () => {
      const msg = document.getElementById('ship-refresh-msg');
      rf.disabled = true; if (msg) msg.textContent = 'Checking USPS…';
      try {
        const r = await api('/api/admin/shipping/refresh', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ force: true }) });
        if (msg) msg.textContent = `Checked ${num(r.checked)} · ${num(r.delivered)} newly delivered`;
        setTimeout(showShipping, 800);
      } catch (e) { if (msg) msg.textContent = 'Refresh failed: ' + e.message; rf.disabled = false; }
    });
    // "Test USPS connection" — one-tap plain-language verdict from the probe.
    const tb = document.getElementById('ship-test');
    if (tb) tb.addEventListener('click', async () => {
      const out = document.getElementById('ship-test-result');
      const tmsg = document.getElementById('ship-test-msg');
      tb.disabled = true; if (tmsg) tmsg.textContent = 'Checking…'; if (out) out.innerHTML = '';
      try {
        const r = await api('/api/admin/shipping/test');
        const tone = { ok: '#2f7d46', idle: '#b8922f', off: '#b8922f', warn: '#c0642a', err: '#c0392b' }[r.level] || '#b8922f';
        const bg = { ok: 'rgba(47,125,70,.08)', idle: 'rgba(184,146,47,.08)', off: 'rgba(184,146,47,.08)', warn: 'rgba(192,100,42,.08)', err: 'rgba(192,57,43,.08)' }[r.level] || 'rgba(184,146,47,.08)';
        if (tmsg) tmsg.textContent = '';
        if (out) out.innerHTML = `<div style="border:1px solid ${tone}55;background:${bg};border-radius:10px;padding:11px 14px">
          <div style="font-weight:600;color:${tone}">${esc(r.title || '')}</div>
          ${r.detail ? `<div class="note" style="margin-top:4px">${esc(r.detail)}</div>` : ''}
          ${r.carrier ? `<div class="note" style="margin-top:6px">USPS said: <span style="font-family:var(--mono,monospace);font-size:11.5px;color:var(--parchment,#f6efda)">“${esc(r.carrier)}”</span></div>` : ''}
          ${r.tracking ? `<div class="note" style="margin-top:4px;font-family:var(--mono,monospace);font-size:11px">tested against ${esc(String(r.tracking).slice(0, 22))}${String(r.tracking).length > 22 ? '…' : ''}</div>` : ''}
        </div>`;
      } catch (e) { if (tmsg) tmsg.textContent = ''; if (out) out.innerHTML = `<div class="note" style="color:#c0392b">Test failed: ${esc(e.message)}</div>`; }
      tb.disabled = false;
    });
  } catch (e) { content().innerHTML = `<div class="note">Failed to load shipping: ${esc(e.message)}</div>`; }
}

// Minutes → a short human duration for the race board.
function fmtMins(m) {
  if (m == null) return '—';
  if (m < 1) return '<1 min';
  if (m < 60) return Math.round(m) + ' min';
  const h = Math.floor(m / 60), mm = Math.round(m % 60);
  return mm ? `${h}h ${mm}m` : `${h}h`;
}
// The 🏁 Races sub-tab: a friendly leaderboard of how fast each batch sold,
// timed from its first sale, with record-holders crowned so a new best stands out.
function renderRaces(speed) {
  if (!speed || !speed.batches || !speed.batches.length) {
    return `<h3>🏁 Batch races</h3><div class="note">No paid orders yet. Once batches start selling, this board ranks them by how fast they went — bottles sold in the first 10 / 20 / 30 / 45 / 60 minutes, and time to sell out. New speed records get crowned here. 🏆</div>`;
  }
  const { batches, records, thresholds } = speed;
  const rec = records || {};
  const recId = (m) => rec['m' + m] && rec['m' + m].id;
  const newest = batches[0];
  const held = [];
  thresholds.forEach((m) => { if (recId(m) === newest.id) held.push(`most in the first ${m === 60 ? 'hour' : m + ' min'}`); });
  if (rec.fastestSellout && rec.fastestSellout.id === newest.id) held.push('fastest sellout');
  const banner = held.length
    ? `<div style="border:1px solid var(--gold);background:rgba(232,194,74,0.08);padding:12px 14px;margin-bottom:14px">
         <div style="font-family:var(--display);font-size:18px;color:var(--parch)">🏆 ${esc(newest.name || 'Latest batch')} set a record!</div>
         <div class="k2" style="margin-top:3px">${esc(held.join(' · '))}</div>
       </div>`
    : '';
  const recCard = (label, r, fmt) => `<div class="card"><div class="k">${label}</div>${r ? `<div class="v" style="font-size:20px">${fmt(r.value)}</div><div class="k2">${esc(r.name || '—')}</div>` : '<div class="v">—</div>'}</div>`;
  const hero = `<div class="cards" style="margin-bottom:16px">
    ${recCard('Fastest sellout', rec.fastestSellout, (v) => fmtMins(v))}
    ${recCard('Most · first 10 min', rec.m10, (v) => num(v) + ' <small>bottles</small>')}
    ${recCard('Most · first 30 min', rec.m30, (v) => num(v) + ' <small>bottles</small>')}
    ${recCard('Most · first hour', rec.m60, (v) => num(v) + ' <small>bottles</small>')}
  </div>`;
  // Leaderboard order: sold-out batches first (fastest sellout wins), then the
  // rest by most sold in the first hour.
  const ranked = batches.slice().sort((a, b) => {
    const aa = a.selloutMin != null, bb = b.selloutMin != null;
    if (aa && bb) return a.selloutMin - b.selloutMin;
    if (aa !== bb) return aa ? -1 : 1;
    return (b.buckets[60] || 0) - (a.buckets[60] || 0);
  });
  const medal = (i) => ['🥇', '🥈', '🥉'][i] || (i + 1) + '.';
  const cell = (b, m) => `<td class="num"${recId(m) === b.id ? ' style="color:var(--gold);font-weight:700"' : ''}>${num(b.buckets[m] || 0)}${recId(m) === b.id ? ' 🏅' : ''}</td>`;
  const soldCls = (b) => b.status === 'live' ? ' <span class="chip warn">live</span>' : (b.status === 'soldout' ? ' <span class="chip good">sold out</span>' : '');
  const rows = ranked.map((b, i) => `<tr>
    <td>${medal(i)} ${esc(b.name || '(unnamed)')}${soldCls(b)}</td>
    ${thresholds.map((m) => cell(b, m)).join('')}
    <td class="num"${rec.fastestSellout && rec.fastestSellout.id === b.id ? ' style="color:var(--gold);font-weight:700"' : ''}>${fmtMins(b.selloutMin)}${rec.fastestSellout && rec.fastestSellout.id === b.id ? ' 🏅' : ''}</td>
    <td class="num">${num(b.sold)}/${num(b.cap)}</td>
  </tr>`).join('');
  return `<h3>🏁 Batch races <span class="note">— how fast each batch sold, timed from its first sale</span></h3>
    ${banner}${hero}
    <table><thead><tr><th>Batch</th>${thresholds.map((m) => `<th class="num">${m === 60 ? '1 hr' : m + ' min'}</th>`).join('')}<th class="num">Sellout</th><th class="num">Sold</th></tr></thead>
      <tbody>${rows}</tbody></table>
    <div class="note" style="margin-top:8px">Each batch is timed from its <b>first paid sale</b> (the start line) — go-live isn't separately recorded, and the rush starts at the first order anyway. The minute columns are bottles sold within that long after the first sale; <b>Sellout</b> is how long it took to reach the cap. 🏅 marks the current record-holder in each column.</div>`;
}

// Shared render for a USPS-label import result (used by the manual preview and
// the "Review" of a bot-prepared draft). opts.frameId names the sample-email
// iframe; opts.showSend adds the "Send now" button (preview only).
function labelPreviewHtml(r, opts) {
  opts = opts || {};
  const frameId = opts.frameId || 'lblframe';
  const names = (r.matched || []).slice(0, 60).map((m) =>
    `<li>${esc(m.name || m.email || '—')} <span class="note">— order ${esc(m.orderId)}${m.trackings && m.trackings.length > 1 ? ' · ' + m.trackings.length + ' boxes' : ''}</span></li>`).join('');
  const um = (r.unmatched || []).slice(0, 15).map((u) =>
    `<li>${esc(u.tracking)} <span class="note">— WCB-${esc(u.orderId || '?')} (no paid order in this batch)</span></li>`).join('');
  return `<div class="note" style="margin:6px 0"><b>${num(r.labels || 0)}</b> labels read · <b style="color:var(--good)">${num(r.willEmail || 0)}</b> will be emailed`
    + `${(r.skipped && r.skipped.length) ? ` · ${num(r.skipped.length)} already notified (skipped)` : ''}`
    + `${(r.unmatched && r.unmatched.length) ? ` · <span style="color:var(--bad)">${num(r.unmatched.length)} unmatched</span>` : ''}.</div>`
    + `${(r.matched && r.matched.length) ? `<h4 style="margin:12px 0 4px">Who will be emailed</h4><ul style="margin:4px 0;columns:2;column-gap:28px">${names}${r.matched.length > 60 ? '<li>…</li>' : ''}</ul>` : ''}`
    + `${(r.unmatched && r.unmatched.length) ? `<div class="note" style="color:var(--bad)">Unmatched (won't be emailed):<ul style="margin:4px 0 0">${um}${r.unmatched.length > 15 ? '<li>…</li>' : ''}</ul></div>` : ''}`
    + `${r.sampleEmail ? `<h4 style="margin:16px 0 4px">Email preview <span class="note">— subject: "${esc(r.sampleEmail.subject)}"</span></h4><iframe id="${frameId}" title="shipping email preview" style="width:100%;max-width:600px;height:520px;border:1px solid rgba(232,217,181,0.2);border-radius:6px;background:#fff"></iframe>` : ''}`
    + `${opts.showSend ? `<div class="row-actions" style="margin-top:14px;border-top:1px solid rgba(232,217,181,0.15);padding-top:12px">${r.willEmail ? `<button class="btn" id="lblsend">Send ${num(r.willEmail)} tracking email${r.willEmail === 1 ? '' : 's'} now</button>` : '<span class="note">Nothing to send.</span>'}<span class="note" id="lblsendmsg"></span></div>` : ''}`;
}

async function showOrders() {
  loading();
  try {
    const dd = await api('/api/admin/drops');
    // Default the view to the current batch (live, else most recent opened, else
    // newest) rather than All. null = not yet chosen; '' = user picked "All drops";
    // an id = a specific drop. Also re-default if the viewed drop was deleted.
    const currentBatch = () => {
      const def = dd.drops.find((d) => d.status === 'live')
               || dd.drops.find((d) => d.status !== 'scheduled')
               || dd.drops[0];
      return def ? String(def.id) : '';
    };
    if (state.ordersDrop === null) state.ordersDrop = currentBatch();
    else if (state.ordersDrop && !dd.drops.some((d) => String(d.id) === String(state.ordersDrop))) state.ordersDrop = currentBatch();
    const dropQ = state.ordersDrop ? ('?dropId=' + encodeURIComponent(state.ordersDrop)) : '';
    const [o, shipTpl, speed, bySource, sellThrough] = await Promise.all([
      api('/api/admin/orders' + dropQ),
      api('/api/admin/ship-email').catch(() => null),
      api('/api/admin/orders/speed').catch(() => null),
      api('/api/admin/orders/by-source' + dropQ).catch(() => null),
      api('/api/admin/sellthrough').catch(() => null),
    ]);
    // Purchases attributed to the SMS buy link (/buy-sms) vs everything else.
    const srcList = (bySource && bySource.sources) || [];
    const smsSrc = srcList.find((s) => s.source === 'sms') || { orders: 0, bottles: 0, revenueCents: 0 };
    const nonSmsOrders = srcList.reduce((n, s) => n + (s.source === 'sms' ? 0 : s.orders), 0);
    // Card stats follow the selected drop (or the live one when viewing all).
    const shown = o.selected || o.liveDrop;
    const scoped = !!state.ordersDrop;
    const fs = o.freshSignups || { orders: 0, fresh: 0 };
    const dropOpts = `<option value="">All drops</option>` + dd.drops.map((d) =>
      `<option value="${d.id}" ${String(state.ordersDrop) === String(d.id) ? 'selected' : ''}>${esc(d.name || '(unnamed)')}</option>`).join('');
    const orderRows = o.orders.length
      ? o.orders.map((r) => `<tr>
          <td>${esc((r.created_at || '').slice(0, 10))}</td>
          <td>${esc(r.email || '—')}${r.buyer_drops > 1 ? ` <span title="Repeat customer — bought ${r.buyer_drops} batches" style="color:var(--gold);font-weight:700;cursor:default">↻${r.buyer_drops > 2 ? '<sup style="font-size:.7em">' + num(r.buyer_drops) + '</sup>' : ''}</span>` : ''}</td>
          <td>${esc(r.drop_name || '—')}${(r.items && r.items.length)
            ? `<div class="note" style="margin-top:2px">${r.items.map((it) => `${num(it.quantity)}× ${esc(it.name)}`).join(' · ')}</div>`
            : (r.quantity > 1 ? ` <span class="note">×${num(r.quantity)}</span>` : '')}</td>
          <td>${r.addressIssue ? `<span title="${esc(r.addressIssue)} — fix before exporting" style="color:#e0902a;cursor:default">⚠</span> ` : ''}${esc(r.shipping_name || '—')}${r.status === 'paid' ? ` <button class="btn ghost oaddr" data-id="${r.id}" style="padding:0 7px" title="Edit shipping address">✎</button>` : ''}</td>
          <td class="num">${money(r.amount_total_cents)}</td>
          <td>${orderStatusBadge(r.status)}${r.manual ? ' <span class="chip" title="Manually added — no charge">comp</span>' : ''}${r.status === 'paid' && r.shipped_at ? ' <span class="note">· shipped</span>' : ''}${r.status === 'paid' && !r.manual ? ` <button class="btn ghost orefund" data-id="${r.id}" data-amt="${r.amount_total_cents || 0}" data-email="${esc(r.email || '')}" style="padding:0 7px" title="Refund this order">↩</button>` : ''}</td>
          <td>${r.tracking_number
            ? `<a href="${esc(trackUrl(r.tracking_number, r.tracking_carrier))}" target="_blank" rel="noopener">${esc(String(r.tracking_number).slice(0, 14))}${String(r.tracking_number).length > 14 ? '…' : ''}</a>${r.ship_notified_at ? ' <span style="color:var(--good)" title="purchaser emailed">✓</span>' : ' <span class="note" title="tracking on file, not yet emailed">·</span>'}`
            : '<span class="note">—</span>'}${r.status === 'paid' ? ` <button class="btn ghost otrack" data-id="${r.id}" style="padding:0 7px" title="Edit tracking number">✎</button>` : ''}</td></tr>`).join('')
      : '<tr><td class="note" colspan="7">No orders yet.</td></tr>';
    // For a two-bottle drop the cap is the SUM of the per-bottle caps (and sold
    // the sum of per-bottle sales), not the drop-level bottle_cap — same as the
    // buy page's sellout logic. Legacy single-bottle drops use the drop's own cap.
    const dropCap = (d) => (d.products && d.products.length > 1) ? d.products.reduce((s, p) => s + (p.bottle_cap || 0), 0) : d.bottle_cap;
    const dropSold = (d) => (d.products && d.products.length > 1) ? d.products.reduce((s, p) => s + (p.sold || 0), 0) : d.sold;
    const dropRows = dd.drops.length
      ? dd.drops.map((d) => `<tr>
          <td>${esc(d.name || '(unnamed)')}</td>
          <td class="num">${money(d.price_cents)}</td>
          <td class="num">${num(dropSold(d))}/${num(dropCap(d))}</td>
          <td>${esc(d.status)}<div class="note" id="dbn-ind-${d.id}" style="white-space:nowrap;color:var(--gold)"${d.banner_on && d.banner_text ? '' : ' hidden'} title="This batch has a buy-page announcement switched on">✦ announcement on</div></td>
          <td>${esc(fmtWhenCT(d.opens_at))}${d.status === 'scheduled' ? `<div class="note">${d.opens_at && new Date(d.opens_at) > new Date() ? 'goes live by itself 30 min earlier' : (d.opens_at ? 'date has passed' : 'draft — no date, stays hidden')}</div>` : ''}</td>
          <td>${dropActions(d)}</td></tr>`).join('')
      : '<tr><td class="note" colspan="6">No drops yet — create one below.</td></tr>';

    // ── Sell-through ─────────────────────────────────────────────────────────
    // Bottles sold ÷ the email list size when the drop went out. Four numbers for
    // the drop being viewed, then every drop side by side, newest first. Lives in
    // its own "Sell-through" sub-tab, the last one on the Orders page.
    const stHtml = (() => {
      const all = (sellThrough && sellThrough.drops) || [];
      if (!sellThrough) return '<h3 style="margin-top:0">Sell-through</h3><div class="note" style="margin-bottom:22px">Couldn’t load sell-through.</div>';
      const pct = (r) => (r.sellThroughPct == null ? '—' : r.sellThroughPct.toFixed(1) + '%');
      const day = (iso) => (iso ? new Date(iso).toLocaleDateString('en-US', { timeZone: 'America/Chicago', month: 'short', day: 'numeric', year: 'numeric' }) : '—');
      const est = (r) => r.listSizeSource === 'estimate';
      const list = (r) => (r.listSize == null ? '—' : (est(r) ? '<span title="Estimate — worked out from signup dates, not saved at the time">≈</span>' : '') + num(r.listSize));
      // plain = a bare pencil that sits inside a line of text (phone rows) instead of a boxed button.
      const edit = (r, plain) => `<button class="${plain ? '' : 'btn ghost '}st-edit" data-id="${r.id}" data-name="${esc(r.name || 'this drop')}" data-cur="${r.listSize == null ? '' : r.listSize}" style="${plain ? 'background:none;border:0;padding:0 2px;color:var(--gold);font:inherit;cursor:pointer' : 'padding:0 7px'}" title="Correct the list size for this drop">✎</button>`;
      const outcome = (r) => (r.soldOut
        ? '<span style="color:var(--good);font-weight:600">Sold out</span>'
        : (r.status === 'live'
          ? `<span style="color:var(--gold)">Live</span> <span class="note">· ${num(Math.max(0, r.cap - r.bottles - r.compBottles))} left</span>`
          : `No <span class="note">· ${num(Math.max(0, r.cap - r.bottles - r.compBottles))} left</span>`));
      const source = (r) => (r.listSizeSource === 'saved' ? 'saved when the drop went live'
        : r.listSizeSource === 'manual' ? 'entered by hand'
        : r.listSizeSource === 'estimate' ? 'estimate from signup dates'
        : 'not known for this drop');

      // The four numbers for the drop being viewed.
      const cur = scoped ? all.find((r) => String(r.id) === String(state.ordersDrop)) : null;
      let top = '';
      if (cur) {
        top = `<div class="cards">
          <div class="card"><div class="k">Email list size</div><div class="v">${list(cur)} ${edit(cur)}</div><div class="k2">${source(cur)}</div></div>
          <div class="card"><div class="k">Bottles sold</div><div class="v">${num(cur.bottles)}</div><div class="k2">on paid orders${cur.compBottles ? ` · ${num(cur.compBottles)} comp bottle${cur.compBottles === 1 ? '' : 's'} not counted` : ''}</div></div>
          <div class="card"><div class="k">Orders</div><div class="v">${num(cur.orders)}</div><div class="k2">paid · refunded and canceled left out</div></div>
          <div class="card"><div class="k">Sell-through</div><div class="v">${pct(cur)}</div><div class="k2">${cur.listSize ? `${num(cur.bottles)} bottle${cur.bottles === 1 ? '' : 's'} ÷ ${num(cur.listSize)} on the list` : 'needs a list size'}</div></div>
        </div>`;
      } else if (scoped) {
        top = `<div class="note" style="margin-bottom:14px">This drop hasn’t gone out yet. Its list size is saved the moment it goes live${sellThrough.listSizeNow != null ? ` (the list is ${num(sellThrough.listSizeNow)} right now)` : ''}.</div>`;
      }

      // Every drop, newest first.
      const LIMIT = 8;
      const rows = state.stAll ? all : all.slice(0, LIMIT);
      const isCur = (r) => cur && String(r.id) === String(cur.id);
      const narrow = window.matchMedia && window.matchMedia('(max-width: 700px)').matches;
      let table;
      if (!all.length) table = '<div class="note">No drops have gone out yet.</div>';
      else if (narrow) {
        table = rows.map((r) => `<div style="padding:10px 8px;border-bottom:1px solid var(--line);${isCur(r) ? 'background:rgba(232,194,74,.07);' : ''}">
            <div style="display:flex;gap:10px;align-items:baseline"><div style="flex:1;min-width:0"><b>${esc(r.name || '(unnamed)')}</b> <span class="note">· ${day(r.date)}</span></div><div style="white-space:nowrap;font-weight:700;font-variant-numeric:tabular-nums">${pct(r)}</div></div>
            <div class="note" style="margin-top:3px">${list(r)} on list ${edit(r, true)} · ${num(r.bottles)} bottle${r.bottles === 1 ? '' : 's'} · ${num(r.orders)} order${r.orders === 1 ? '' : 's'} · ${outcome(r)}</div></div>`).join('');
      } else {
        table = `<div style="overflow-x:auto"><table class="chanconv" style="min-width:560px">
          <thead><tr><th>Batch</th><th>Drop date</th><th class="num">List size</th><th class="num">Bottles</th><th class="num">Orders</th><th class="num">Sell-through</th><th>Sold out?</th></tr></thead>
          <tbody>${rows.map((r) => `<tr style="${isCur(r) ? 'background:rgba(232,194,74,.07)' : ''}">
            <td>${esc(r.name || '(unnamed)')}</td><td>${day(r.date)}</td>
            <td class="num">${list(r)} ${edit(r)}</td><td class="num">${num(r.bottles)}</td><td class="num">${num(r.orders)}</td>
            <td class="num" style="font-weight:700">${pct(r)}</td><td>${outcome(r)}</td></tr>`).join('')}</tbody></table></div>`;
      }
      const more = all.length > LIMIT ? `<button class="btn ghost sm" id="st-more" style="margin-top:8px">${state.stAll ? 'Show fewer' : `Show all ${num(all.length)} drops`}</button>` : '';
      const anyEst = all.some(est);
      return `<h3 style="margin-top:0">Sell-through <span class="note">— bottles sold ÷ email list size when the drop went out</span></h3>
        ${top}
        <h3 style="margin-top:4px;font-size:15px">Every drop, newest first</h3>
        ${table}${more}
        <div class="note" style="margin:8px 0 22px">Bottles and orders count paid orders only: refunded, canceled and comp orders are left out. The list size is saved on the drop when it goes live, so it doesn’t change as the list grows.${anyEst ? ' ≈ marks an estimate for a drop that went out before that was saved, worked out from who was signed up at the time; tap ✎ to enter the real number.' : ''}</div>`;
    })();

    // Sub-tabs — the Orders page is long, so split it into sections you can jump
    // to. Toggled by show/hide (below), so every section stays wired.
    const SUBS = [['summary', 'Summary'], ['orders', 'Orders'], ['refunds', 'Refunds'], ['shipping', 'Shipping'], ['batches', 'Batches'], ['races', '🏁 Races'], ['sellthrough', 'Sell-through']];
    if (!SUBS.some(([k]) => k === state.ordersSub)) state.ordersSub = 'summary';
    const dsp = (k) => (state.ordersSub === k ? '' : 'none');
    const subBar = `<div class="winbar osubbar" style="margin:2px 0 16px">${SUBS.map(([k, l]) =>
      `<div class="win osub ${state.ordersSub === k ? 'active' : ''}" data-sec="${k}">${l}</div>`).join('')}</div>`;

    // Shipping export mode (dropdown): one label per order, one box per bottle, or
    // two boxes per poly mailer (one label per mailer). Builds the export + packing
    // hrefs so the links and the on-change handler stay in sync.
    const shipMode = state.shipMode || 'order';
    const _dq = state.ordersDrop ? 'dropId=' + encodeURIComponent(state.ordersDrop) : '';
    const shipQ = (extra) => { const p = [_dq, extra].filter(Boolean); return p.length ? '?' + p.join('&') : ''; };
    const uspsExtra = shipMode === 'poly' ? 'pack=poly' : (shipMode === 'bottle' ? 'split=1' : '');
    const psExtra = shipMode === 'bottle' ? 'split=1' : '';   // Pirate Ship has no poly-mailer concept
    const packHref = '/api/admin/orders/' + (shipMode === 'poly' ? 'packing-mailers.html' : 'packing.html') + shipQ('');

    content().innerHTML = `
      <div class="row-actions" style="margin-bottom:14px;align-items:center">
        <label class="note">Viewing <select id="ordersDrop" style="${FLD_DARK}">${dropOpts}</select></label>
        ${scoped ? '<span class="note">Paid orders &amp; revenue below are for this drop only.</span>' : '<span class="note">Paid orders &amp; revenue below are all-time across every drop.</span>'}
        <span style="margin-left:auto;display:inline-flex;gap:6px">
          <button class="btn ghost" id="demo-seed" title="Load sample orders onto an email so the customer Cellar (/account) shows populated">＋ Demo data</button>
          <button class="btn ghost" id="demo-clear" title="Remove the sample orders from an email">Clear demo</button>
        </span>
      </div>
      ${subBar}
      <div class="osec" data-sec="summary" style="display:${dsp('summary')}">
      <div class="cards">
        <div class="card"><div class="k">Paid orders${scoped ? ' (this drop)' : ''}</div><div class="v">${num(o.paid)}</div></div>
        <div class="card"><div class="k">Revenue${scoped ? ' (this drop)' : ''}</div><div class="v">${money(o.revenueCents)}</div></div>
        <div class="card"><div class="k">From SMS${scoped ? ' (this drop)' : ''}</div><div class="v" style="font-size:22px">${num(smsSrc.orders)}<small> ${smsSrc.orders === 1 ? 'order' : 'orders'} · ${money(smsSrc.revenueCents)}</small></div><div class="k2">via the /buy-sms link${nonSmsOrders ? ` · ${num(nonSmsOrders)} from other sources` : ''}</div></div>
        <div class="card"><div class="k">${scoped && shown ? esc(shown.name || 'Selected drop') : 'This drop'}</div><div class="v" style="font-size:22px">${shown ? num(shown.sold) + '<small>/' + num(shown.bottle_cap) + ' sold</small>' : (scoped ? '—' : 'none live')}</div>${shown && shown.products && shown.products.length > 1 ? `<div class="k2">${shown.products.map((p) => `${esc(p.name || 'Bottle')}: ${num(p.sold)}/${num(p.bottle_cap)}`).join(' · ')}</div>` : ''}</div>
        <div class="card"><div class="k">Remaining</div><div class="v">${shown ? num(shown.remaining) : '—'}</div></div>
        <div class="card"><div class="k">Missed-drop demand${scoped ? ' (this drop)' : ''}</div><div class="v" style="font-size:22px">${o.demand ? num(o.demand.wouldBuy) : 0}<small> would've bought · ${o.demand ? num(o.demand.justLooking) : 0} just looking</small></div></div>
        <div class="card"><div class="k">${scoped ? 'Returning customers (this drop)' : 'Repeat customers'}</div><div class="v">${o.returning && o.returning.buyers ? Math.round((100 * o.returning.returning) / o.returning.buyers) + '<small>%</small>' : '—'}</div><div class="k2">${o.returning && o.returning.buyers ? `${num(o.returning.returning)} of ${num(o.returning.buyers)} ${scoped ? 'buyers' : 'customers'}${o.returning.bottles ? ` · ${num(o.returning.returningBottles)} of ${num(o.returning.bottles)} bottles` : ''} ${scoped ? 'bought an earlier batch' : 'bought 2+ batches'}` : 'no buyers yet'}</div></div>
        <div class="card"><div class="k">Week-of signups who bought${scoped ? ' (this drop)' : ''}</div><div class="v">${fs.orders ? Math.round((100 * fs.fresh) / fs.orders) + '<small>%</small>' : '—'}</div><div class="k2">${fs.orders ? `${num(fs.fresh)} of ${num(fs.orders)} paid orders · joined after the previous drop` : 'no paid orders yet'}</div></div>
      </div>

      <h3 style="margin-top:6px">Buyers by ad source <span class="note" id="attr-sub">— where each paying customer first joined the list</span></h3>
      <div class="row-actions" style="flex-wrap:wrap;align-items:center;gap:8px;margin-bottom:8px">
        <div class="winbar" style="margin:0">
          <div class="win attr-by ${(state.attr && state.attr.by) === 'order' ? '' : 'active'}" data-by="signup" title="Credit each order to the ad the buyer originally signed up from">Signed up from</div>
          <div class="win attr-by ${(state.attr && state.attr.by) === 'order' ? 'active' : ''}" data-by="order" title="Credit each order to the tags on the link they bought through (saved on new orders only)">Bought through</div>
        </div>
        <label class="note" style="white-space:nowrap">From <input type="date" id="attr-from" value="${esc((state.attr && state.attr.from) || '')}" style="${FLD_DARK}"/></label>
        <label class="note" style="white-space:nowrap">to <input type="date" id="attr-to" value="${esc((state.attr && state.attr.to) || '')}" style="${FLD_DARK}"/></label>
        <button class="btn ghost sm" id="attr-apply">Use dates</button>
        <button class="btn ghost sm" id="attr-clear">Back to ${scoped ? 'this drop' : 'all drops'}</button>
      </div>
      <div id="attr-body" style="margin-bottom:22px"><div class="note">Loading…</div></div>

      ${renderShipMap(o.shipMap, scoped)}

      ${scoped && o.buyerCohorts && o.buyerCohorts.length ? `
      <h3 style="margin-top:0">When this batch's buyers joined the list <span class="note">— which drop week each paid order's customer originally signed up during</span></h3>
      <table style="max-width:560px;margin-bottom:22px"><thead><tr><th>Joined during</th><th class="num">Orders</th><th class="num">Share</th></tr></thead>
        <tbody>${o.buyerCohorts.map((c) => `<tr>
          <td>${esc(c.cohort)}${shown && c.cohort === shown.name ? ' <span class="note">← this batch’s week</span>' : ''}</td>
          <td class="num">${num(c.n)}</td>
          <td class="num">${fs.orders ? Math.round((100 * c.n) / fs.orders) : 0}%</td></tr>`).join('')}</tbody></table>` : ''}

      </div>
      <div class="osec" data-sec="shipping" style="display:${dsp('shipping')}">
      <h3>Ship the orders${scoped && shown ? ` <span class="note">— ${esc(shown.name || 'this batch')}</span>` : ' <span class="note">— all batches</span>'}</h3>
      <div class="row-actions" style="flex-wrap:wrap;align-items:center;gap:10px">
        <label class="note" style="white-space:nowrap">Packaging <select id="ship-mode" style="${FLD_DARK}">
          <option value="order" ${shipMode === 'order' ? 'selected' : ''}>One label per order</option>
          <option value="bottle" ${shipMode === 'bottle' ? 'selected' : ''}>One box per bottle</option>
          <option value="poly" ${shipMode === 'poly' ? 'selected' : ''}>2 boxes per poly mailer</option>
        </select></label>
        <a class="btn ghost" id="usps-export" href="/api/admin/orders/usps.csv${shipQ(uspsExtra)}">Export for USPS${o.unshipped ? ` (${num(o.unshipped)})` : ''}</a>
        <a class="btn ${shipMode === 'poly' ? 'ghost disabled' : ''}" id="ps-export" ${shipMode === 'poly' ? 'title="Pirate Ship can’t bundle a poly mailer — use the USPS export for 2-per-mailer"' : ''} href="/api/admin/orders/pirateship.csv${shipQ(psExtra)}">Export for Pirate Ship${o.unshipped ? ` (${num(o.unshipped)})` : ''}</a>
        <a class="btn ghost" id="packing-list" target="_blank" rel="noopener" href="${packHref}">${shipMode === 'poly' ? 'Poly-mailer packing sheet' : 'Packing list by bottle'}</a>
        <button class="btn ghost" id="markshipped">Mark ${scoped ? 'this batch' : 'all'} as shipped</button>
        <span class="note">${o.unshipped ? num(o.unshipped) + ' order' + (o.unshipped === 1 ? '' : 's') + ' still to ship' + (scoped ? ' in this batch' : '') + '.' : (scoped ? 'This batch is fully shipped.' : 'All paid orders shipped.')}</span>
        <span class="note" id="shipmsg"></span>
        ${o.addrIssues ? `<span class="note" style="color:#e0902a;font-weight:600;white-space:nowrap">⚠ ${num(o.addrIssues)} order${o.addrIssues === 1 ? '' : 's'} with an incomplete address — fix (⚠ / ✎ below) before exporting.</span>` : ''}
      </div>
      ${(() => {
        // Two-bottle batch: offer a separate USPS file per bottle, so each can be
        // imported into Click-N-Ship on its own (one box per bottle, that bottle only).
        const sd = dd.drops.find((d) => String(d.id) === String(state.ordersDrop));
        const prods = (sd && sd.products) || [];
        if (!state.ordersDrop || prods.length < 2) return '';
        const base = '/api/admin/orders/usps.csv?dropId=' + encodeURIComponent(state.ordersDrop);
        return `<div class="row-actions" style="flex-wrap:wrap;align-items:center;gap:10px;margin-top:2px">
          <span class="note">Or one USPS file per bottle (import each separately):</span>
          ${prods.map((p) => `<a class="btn ghost" href="${base}&productId=${p.id}">USPS — ${esc(p.name || 'Bottle')}</a>`).join('')}
        </div>`;
      })()}
      <div class="row-actions" id="usps-dims" style="flex-wrap:wrap;align-items:center;gap:8px;margin-top:2px">
        <span class="note" title="Written to the Length / Width / Height columns of the USPS file">USPS parcel size (in):</span>
        <label class="note" style="white-space:nowrap">1 box
          <input data-dim="one0" type="number" min="1" max="108" step="1" inputmode="numeric" aria-label="1 box length" style="width:54px;${FLD_DARK}"/> ×
          <input data-dim="one1" type="number" min="1" max="108" step="1" inputmode="numeric" aria-label="1 box width" style="width:54px;${FLD_DARK}"/> ×
          <input data-dim="one2" type="number" min="1" max="108" step="1" inputmode="numeric" aria-label="1 box height" style="width:54px;${FLD_DARK}"/></label>
        <label class="note" style="white-space:nowrap">2 boxes
          <input data-dim="two0" type="number" min="1" max="108" step="1" inputmode="numeric" aria-label="2 boxes length" style="width:54px;${FLD_DARK}"/> ×
          <input data-dim="two1" type="number" min="1" max="108" step="1" inputmode="numeric" aria-label="2 boxes width" style="width:54px;${FLD_DARK}"/> ×
          <input data-dim="two2" type="number" min="1" max="108" step="1" inputmode="numeric" aria-label="2 boxes height" style="width:54px;${FLD_DARK}"/></label>
        <button class="btn ghost sm" id="usps-dims-save">Save size</button>
        <span class="note" id="usps-dims-msg"></span>
      </div>
      <div class="note">Exports the unshipped paid orders ${scoped ? 'for the selected batch' : 'across all batches'}. <b>Pirate Ship</b>: upload at pirateship.com → Ship → Import a Spreadsheet. <b>USPS</b>: upload at Click-N-Ship → Bulk / Import a File (uses USPS's template; your saved return address fills the sender, and you pick the mail service during import). Assumes 3 lbs/bottle — override with <code>?lbs=</code> if that's off. Each row also carries the parcel size above (length × width × height), by how many boxes are in that parcel; a single label covering 3 or more boxes has no set size and is left blank.
      <br><b>Packaging:</b> <b>One label per order</b> = whole order on one label. <b>One box per bottle</b> = a label per bottle. <b>2 boxes per poly mailer</b> = each bottle in its own box, boxes bundled two-to-a-poly-mailer so one label covers two boxes (a 5-bottle order → 2 mailers + 1 single = 3 labels); the label prints what's inside (e.g. "POLY MAILER · Barrel + Coconut"). Pairing keeps same bottles together, then mixes the leftovers. <i>(Poly mailers are a USPS-postage trick — Pirate Ship doesn't bundle, so that mode exports to USPS.)</i>
      <br>The <b>packing sheet</b> opens in the same order as the file: by bottle for the first two modes, or — in poly mode — every mailer with the two bottles to put in it, so you pack straight down the list. (Switch the "Viewing" drop at the top to change which batch this covers.)</div>

      ${scoped && shown ? `
      <h4 style="margin:18px 0 4px">Move a past order into this batch</h4>
      <div class="row-actions" style="flex-wrap:wrap;align-items:center;gap:10px">
        <input id="moveorder-q" placeholder="Search by name, email, or order #…" autocomplete="off" style="${FLD_DARK};width:min(340px,100%)"/>
        <span class="note" id="moveorder-msg"></span>
      </div>
      <div id="moveorder-results" style="margin-top:6px"></div>
      <div class="note">For a paid order from a previous week that never shipped (e.g. a bad address). Search for it, then "Move here" reassigns it to <b>${esc(shown.name || 'this batch')}</b>, un-marks it shipped, and clears any old tracking — so it shows in this batch's export above and the buyer gets fresh tracking when it goes out. After moving, it appears in <b>Recent orders</b> (Orders tab), where you can fix the address (✎) before exporting. Note: this shifts that order's revenue into this batch.</div>

      ${(() => {
        const sd = dd.drops.find((d) => String(d.id) === String(state.ordersDrop));
        const prods = (sd && sd.products) || [];
        const bottleInputs = prods.length >= 2
          ? prods.map((p) => `<label class="note">${esc(p.name || 'Bottle')} <input class="mo-qty" data-pid="${p.id}" type="number" min="0" step="1" value="0" style="${FLD_DARK};width:58px"/></label>`).join('')
          : `<label class="note">Bottles <input id="mo-qty1" type="number" min="1" step="1" value="1" style="${FLD_DARK};width:58px"/></label>`;
        return `
      <h4 style="margin:18px 0 4px">Add an order manually <span class="note">— no charge (comp)</span></h4>
      <div class="row-actions" style="flex-wrap:wrap;gap:8px;align-items:center">
        <input id="mo-name" placeholder="Recipient name" style="${FLD_DARK};width:180px"/>
        <input id="mo-email" placeholder="Email (for the tracking notice)" style="${FLD_DARK};width:230px"/>
      </div>
      <div class="row-actions" style="flex-wrap:wrap;gap:8px;align-items:center;margin-top:6px">
        <input id="mo-l1" placeholder="Street address" style="${FLD_DARK};width:210px"/>
        <input id="mo-l2" placeholder="Apt / unit" style="${FLD_DARK};width:110px"/>
        <input id="mo-city" placeholder="City" style="${FLD_DARK};width:130px"/>
        <input id="mo-state" placeholder="State" style="${FLD_DARK};width:58px"/>
        <input id="mo-zip" placeholder="Zip" style="${FLD_DARK};width:90px"/>
      </div>
      <div class="row-actions" style="flex-wrap:wrap;gap:10px;align-items:center;margin-top:6px">
        ${bottleInputs}
        <label class="note">Amount $ <input id="mo-amount" type="number" min="0" step="0.01" value="0" style="${FLD_DARK};width:80px"/></label>
        <input id="mo-note" placeholder="Note (optional)" style="${FLD_DARK};width:180px"/>
        <button class="btn" id="mo-add">Add to ${esc(shown.name || 'this batch')}</button>
        <span class="note" id="mo-msg"></span>
      </div>
      <div class="note">Adds someone to this batch's shipping list <b>without charging them</b> (a comp). It appears in Recent orders (tagged "comp") and in this batch's USPS export, and gets the tracking email when you ship it. Leave Amount at 0 for a free comp. ${prods.length >= 2 ? 'Set a quantity for each bottle you’re sending.' : ''}</div>
        `;
      })()}
      ` : ''}

      ${(() => {
        const t = (shipTpl && shipTpl.tpl) || {};
        return `<h3>Shipping email <span class="note">— the tracking email each purchaser receives</span></h3>
      <div class="note" style="margin-bottom:8px">Edit the copy below. The Wilhelm header, the <b>Track your package</b> button and the tracking-number line are always included automatically. Tokens you can use: <code>{{first_name}}</code>, <code>{{drop}}</code> (e.g. " from Friday Drop"), <code>{{tracking}}</code>, <code>{{carrier}}</code>.</div>
      <label class="note">Subject<input id="se-subject" value="${esc(t.subject || '')}" style="width:100%;${FLD_DARK};margin-top:4px"/></label>
      <label class="note" style="display:block;margin-top:8px">Heading (the big gold line)<input id="se-heading" value="${esc(t.heading || '')}" style="width:100%;${FLD_DARK};margin-top:4px"/></label>
      <label class="note" style="display:block;margin-top:8px">Body (blank line = new paragraph)<textarea id="se-body" rows="4" style="width:100%;${FLD_DARK};resize:vertical;line-height:1.5;margin-top:4px">${esc(t.body || '')}</textarea></label>
      <label class="note" style="display:block;margin-top:8px">Sign-off (one line each)<textarea id="se-signoff" rows="3" style="width:100%;${FLD_DARK};resize:vertical;line-height:1.5;margin-top:4px">${esc(t.signoff || '')}</textarea></label>
      <div class="row-actions" style="margin-top:8px;flex-wrap:wrap;align-items:center;gap:8px">
        <button class="btn" id="se-save">Save</button>
        <button class="btn ghost" id="se-preview">Update preview</button>
        <button class="btn ghost" id="se-test">Send test to me</button>
        <button class="btn ghost" id="se-reset">Reset to default</button>
        <span class="note" id="se-msg"></span>
      </div>
      <div class="note" style="margin:8px 0 4px">Preview <span class="note">— sample order (Kaleb · Friday Drop)</span></div>
      <iframe id="se-frame" title="shipping email preview" style="width:100%;max-width:600px;height:520px;border:1px solid rgba(232,217,181,0.2);border-radius:6px;background:#fff"></iframe>

      <h3 style="margin-top:26px">Import tracking <span class="note">— Pirate Ship or USPS Click-N-Ship</span></h3>`;
      })()}
      <div class="row-actions" style="flex-wrap:wrap;align-items:center;gap:10px">
        <input type="file" id="trackfile" multiple accept=".xlsx,.xls,.csv,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,application/vnd.ms-excel" style="${FLD_DARK};padding:6px;max-width:320px"/>
        <button class="btn ghost" id="trackpreview">Preview matches</button>
        <span class="note" id="trackmsg"></span>
      </div>
      <div class="note">After you buy labels, upload the shipments file(s) here (.xlsx or .csv). <b>You can select both per-bottle files at once</b> — they're merged so a customer who ordered more than one bottle gets a single tracking email with all their boxes. <b>Pirate Ship</b>: export the shipments. <b>USPS Click-N-Ship</b>: export your shipping history / label report — our export stamps each label with <code>WCB-&lt;order&gt;</code> in the Reference ID, which USPS echoes back, so it matches even though USPS's file has no Order ID or email. It records each tracking number, marks the order shipped, emails the purchaser their link, and the status then shows on their account page. Preview first, then send — re-uploading won't email anyone twice.</div>
      <div id="trackresult" style="margin-top:8px"></div>

      <h3 style="margin-top:26px">Import from USPS labels (PDF) <span class="note">— when the shipment-history export is too big</span></h3>
      <div id="label-approvals"></div>
      <div class="row-actions" style="flex-wrap:wrap;align-items:center;gap:10px">
        <input type="file" id="labelfile" accept="application/pdf,.pdf" style="${FLD_DARK};padding:6px;max-width:320px"/>
        <button class="btn ghost" id="labelpreview">Preview labels</button>
        <span class="note" id="labelmsg"></span>
      </div>
      <div class="note">Upload the USPS Click-N-Ship <b>label PDF</b> itself (one label per page) when the shipment-history spreadsheet is too big to export. We read each label's tracking # and the <code>WCB-&lt;order&gt;</code> reference, match it to the order in the selected batch, then record tracking + email the buyer their link. Preview first; re-uploading is safe (never double-emails). Your bot can upload here too — it prepares a <b>draft for your approval</b> that appears above.</div>
      <div id="labelresult" style="margin-top:8px"></div>

      </div>
      <div class="osec" data-sec="orders" style="display:${dsp('orders')}">
      <h3>Recent orders</h3>
      <table><thead><tr><th>Date</th><th>Email</th><th>Drop</th><th>Ship to</th><th class="num">Total</th><th>Status</th><th>Tracking</th></tr></thead>
        <tbody>${orderRows}</tbody></table>
      </div>

      <div class="osec" data-sec="refunds" style="display:${dsp('refunds')}">
      <h3>Refunds</h3>
      <div class="note" style="margin-bottom:10px">Refund requests your bot queues show up here to <b>approve or reject</b> — nothing is charged back until you approve. You can also refund any paid order yourself with the <b>↩</b> button in <b>Recent orders</b> (full amount, or type a smaller one for a partial).</div>
      <div id="refund-approvals"><div class="note">Loading…</div></div>
      ${(() => {
        const refunded = (o.orders || []).filter((r) => r.status === 'refunded');
        if (!refunded.length) return '';
        return `<h4 style="margin:20px 0 6px">Recently refunded <span class="note">— in view</span></h4>
          <table><thead><tr><th>Date</th><th>Email</th><th>Drop</th><th class="num">Order total</th></tr></thead>
          <tbody>${refunded.map((r) => `<tr><td>${esc((r.created_at || '').slice(0, 10))}</td><td>${esc(r.email || '—')}</td><td>${esc(r.drop_name || '—')}</td><td class="num">${money(r.amount_total_cents)}</td></tr>`).join('')}</tbody></table>`;
      })()}
      </div>
      <div class="osec" data-sec="races" style="display:${dsp('races')}">
      ${renderRaces(speed)}
      </div>

      <div class="osec" data-sec="sellthrough" style="display:${dsp('sellthrough')}">
      ${stHtml}
      </div>

      <div class="osec" data-sec="batches" style="display:${dsp('batches')}">
      <h3>Drops</h3>
      <table><thead><tr><th>Name</th><th class="num">Price</th><th class="num">Sold</th><th>Status</th><th>Opens</th><th></th></tr></thead>
        <tbody>${dropRows}</tbody></table>
      <div class="note">Only one drop is "live" at a time — going live closes any other. A drop auto-closes to "soldout" when it hits its cap.</div>
      ${(() => {
        const nd = dd.drops.find((d) => String(d.id) === String(state.editDrop))
                || dd.drops.find((d) => d.status === 'live') || dd.drops[0];
        if (!nd) return '';
        const editOpts = dd.drops.map((d) =>
          `<option value="${d.id}" ${String(nd.id) === String(d.id) ? 'selected' : ''}>${esc(d.name || '(unnamed)')} — ${esc(d.status)}</option>`).join('');
        // A two-bottle drop is driven entirely by its per-bottle rows below, so the
        // drop-level price/bottles/tasting card don't apply — grey them out.
        const twoBottle = (nd.products || []).length > 1;
        return `
      <h3>Edit drop</h3>
      <div class="row-actions" style="margin-bottom:8px;align-items:center">
        <label class="note">Editing <select id="editDropSel" style="${FLD_DARK}">${editOpts}</select></label>
        <span class="note">Pick any drop (including a duplicated one) to edit its price, bottles, and tasting card.</span>
      </div>
      <div class="bn-box" id="dbanner" data-id="${nd.id}" data-status="${esc(nd.status)}">
        <div class="bn-head">
          <div><b>Buy page announcement</b><div class="note">${esc(nd.name || 'This batch')} · <span id="dbanner-state"></span></div></div>
          <label class="sw" title="Show this announcement on the buy page"><input type="checkbox" id="dbanner-on" ${nd.banner_on && nd.banner_text ? 'checked' : ''}/><span class="sw-track" aria-hidden="true"></span><span class="sw-lbl" id="dbanner-lbl"></span></label>
        </div>
        <textarea id="dbanner-text" rows="2" maxlength="${BANNER_MAX}" placeholder="Due to the holidays, all orders will ship Tuesday the 5th." style="width:100%;${FLD_DARK};resize:vertical;line-height:1.45;margin:8px 0 0">${esc(nd.banner_text || '')}</textarea>
        <div class="row-actions" style="margin-top:8px;align-items:center;gap:8px;flex-wrap:wrap">
          <button class="btn" id="dbanner-save">Save announcement</button>
          <a class="btn ghost" href="/buy-preview?drop=${nd.id}" target="_blank" rel="noopener" style="display:inline-flex;align-items:center;text-decoration:none">Preview</a>
          <span class="note" id="dbanner-count"></span>
          <span class="note" id="dbanner-msg"></span>
        </div>
        <div class="note" style="margin-top:6px">Shows as a thin bar across the very top of the buy page, for this batch only, whether it sells one bottle or two. Plain text. New and duplicated batches start with it off.</div>
      </div>
      ${twoBottle ? `<div class="note" style="margin:0 0 8px;color:var(--gold)">This is a two-bottle drop — these drop-level fields don’t apply. Edit each bottle in the <b>Two bottles</b> section below.</div>` : ''}
      <fieldset style="border:0;padding:0;margin:0;min-width:0${twoBottle ? ';opacity:.4' : ''}"${twoBottle ? ' disabled' : ''}>
      <div class="row-actions" style="flex-wrap:wrap;gap:10px;align-items:center">
        <label class="note">Price $<input id="dedit-price" type="number" min="1" step="0.01" value="${(nd.price_cents / 100).toFixed(2)}" style="width:90px;${FLD_DARK}"/></label>
        <label class="note">Bottles <input id="dedit-cap" type="number" min="1" step="1" value="${esc(nd.bottle_cap)}" style="width:80px;${FLD_DARK}"/></label>
        <label class="note">Origin &amp; region <input id="dorigin" value="${esc(nd.origin || '')}" placeholder="Ethiopia · Yirgacheffe" style="width:190px;${FLD_DARK}"/></label>
        <label class="note">Varietal <input id="dvarietal" value="${esc(nd.varietal || '')}" placeholder="Heirloom" style="width:150px;${FLD_DARK}"/></label>
        <label class="note">Elevation <input id="delevation" value="${esc(nd.elevation || '')}" placeholder="1,950 m" style="width:120px;${FLD_DARK}"/></label>
        <label class="note">Roast <input id="droast" value="${esc(nd.roast || '')}" placeholder="Medium" style="width:120px;${FLD_DARK}"/></label>
      </div>
      <textarea id="dnotes" rows="5" placeholder="Tasting notes — one per line, e.g.&#10;Vanilla Bean — soft, the first thing you meet on the tongue&#10;Charred Oak — a whisper of smoke, the cask saying hello" style="width:100%;${FLD_DARK};resize:vertical;line-height:1.5;margin-top:8px">${esc(nd.tasting_notes || '')}</textarea>
      <div class="row-actions" style="margin-top:8px;align-items:center;gap:8px">
        <button class="btn" id="dnotes-save" data-id="${nd.id}">Save drop</button><span class="note" id="dnotes-msg"></span>
        <span style="flex:1"></span>
        <img id="dbatch-prev" src="${esc(nd.image || '')}" alt="" style="width:44px;height:44px;object-fit:cover;border-radius:6px;border:1px solid var(--line);${nd.image ? '' : 'display:none'}"/>
        <label class="note">Batch photo <input type="file" id="dbatch-file" accept="image/*" data-id="${nd.id}" style="max-width:180px;${FLD_DARK};padding:5px"/></label>
        <span class="note" id="dbatch-msg"></span>
      </div>
      <div class="note" style="margin-top:4px">Price/bottles/tasting card for the selected drop. Name and date are edited with the Rename / Reschedule buttons in the table above. Notes: one per line; text before a "—" is emphasized; blank fields fall back to the defaults.</div>
      </fieldset>
      ${(() => {
        // Two-bottle prototype editor. Bottle A pre-fills from the drop's products
        // (or, for a legacy single drop, from the drop's own fields); Bottle B is
        // the second bottle. Fill both to make it a two-bottle mixed-cart drop.
        const P = nd.products || [];
        const A = P[0] || { name: nd.name || '', price_cents: nd.price_cents, bottle_cap: nd.bottle_cap, image: '', tasting_notes: nd.tasting_notes || '',
          origin: nd.origin, varietal: nd.varietal, elevation: nd.elevation, roast: nd.roast };
        const B = P[1] || { name: '', price_cents: '', bottle_cap: '', image: '', tasting_notes: '' };
        const pv = (c) => (c === '' || c == null ? '' : (Number(c) / 100).toFixed(2));
        const slot = (k, s, ph) => `
        <div style="border:1px solid var(--line);border-radius:8px;padding:10px;margin-top:8px">
          <div class="note" style="margin-bottom:6px">Bottle ${k}</div>
          <div class="row-actions" style="flex-wrap:wrap;gap:8px;align-items:center">
            <label class="note">Name <input id="dp${k}-name" value="${esc(s.name || '')}" placeholder="${ph}" style="width:170px;${FLD_DARK}"/></label>
            <label class="note">Price $<input id="dp${k}-price" type="number" min="1" step="0.01" value="${pv(s.price_cents)}" style="width:90px;${FLD_DARK}"/></label>
            <label class="note">Bottles <input id="dp${k}-cap" type="number" min="1" step="1" value="${s.bottle_cap != null ? esc(s.bottle_cap) : ''}" style="width:80px;${FLD_DARK}"/></label>
            <img id="dp${k}-prev" src="${esc(s.image || '')}" alt="" style="width:44px;height:44px;object-fit:cover;border-radius:6px;border:1px solid var(--line);${s.image ? '' : 'display:none'}"/>
            <label class="note">Photo <input type="file" id="dp${k}-file" accept="image/*" style="max-width:180px;${FLD_DARK};padding:5px"/></label>
            <span class="note" id="dp${k}-imgmsg"></span>
            <input type="hidden" id="dp${k}-img" value="${esc(s.image || '')}"/>
          </div>
          <div class="row-actions" style="flex-wrap:wrap;gap:8px;align-items:center;margin-top:6px">
            <label class="note">Origin &amp; region <input id="dp${k}-origin" value="${esc(s.origin || '')}" placeholder="Ethiopia · Yirgacheffe" style="width:180px;${FLD_DARK}"/></label>
            <label class="note">Varietal <input id="dp${k}-varietal" value="${esc(s.varietal || '')}" placeholder="Heirloom" style="width:140px;${FLD_DARK}"/></label>
            <label class="note">Elevation <input id="dp${k}-elevation" value="${esc(s.elevation || '')}" placeholder="1,950 m" style="width:110px;${FLD_DARK}"/></label>
            <label class="note">Roast <input id="dp${k}-roast" value="${esc(s.roast || '')}" placeholder="Medium" style="width:110px;${FLD_DARK}"/></label>
          </div>
          <textarea id="dp${k}-notes" rows="2" placeholder="Tasting notes (one per line)" style="width:100%;${FLD_DARK};margin-top:6px;line-height:1.4">${esc(s.tasting_notes || '')}</textarea>
        </div>`;
        const statusMsg = P.length > 1 ? '● Two-bottle drop is set' : (P.length === 1 ? '● One bottle set via products' : 'Currently a single-bottle drop');
        return `
      <h4 style="margin:20px 0 2px">Two bottles at once <span class="note">— prototype · fill Bottle B to sell two, clear it for one</span></h4>
      ${slot('A', A, 'Barrel Batch')}
      ${slot('B', B, 'Cigar Batch (leave blank for one bottle)')}
      <div class="row-actions" style="margin-top:8px"><button class="btn" id="dprods-save" data-id="${nd.id}">Save bottles</button><button class="btn ghost" id="dprods-clear" data-id="${nd.id}">Revert to one bottle</button><span class="note" id="dprods-msg">${statusMsg}</span></div>`;
      })()}`;
      })()}

      <h3>Schedule a drop</h3>
      <input class="fld" id="dname" placeholder="Name (e.g. Friday Drop — Jun 13)"/>
      <div class="row-actions" style="align-items:center;flex-wrap:wrap">
        <label class="note">Price $<input id="dprice" type="number" min="1" step="0.01" value="49" style="width:90px;${FLD_DARK}"/></label>
        <label class="note">Bottles <input id="dcap" type="number" min="1" step="1" value="100" style="width:80px;${FLD_DARK}"/></label>
        <label class="note">Opens (CT) <input id="dopens" type="datetime-local" value="${nextFridayNineCentralWall()}" style="${FLD_DARK}"/></label>
        <button class="btn" id="dcreate">Create drop</button>
        <span class="note" id="dmsg"></span>
      </div>
      <div class="note" style="margin-top:6px">Times are U.S. Central (CT) — pick any date &amp; time; defaults to the next Friday 9:00 AM. A scheduled drop goes live by itself 30 minutes before its "Opens" time (as long as no other drop is live), and you get a push when it does. To keep a drop as a draft, clear its date with Reschedule — it then stays hidden until you hit "Go live". Use Preview to see any drop on the real buy page first.</div>
      </div>`;

    const odSel = document.getElementById('ordersDrop');
    if (odSel) odSel.addEventListener('change', (e) => { state.ordersDrop = e.target.value; showOrders(); });
    // Sell-through: show all drops / correct a drop's list size by hand.
    const stMore = document.getElementById('st-more');
    if (stMore) stMore.addEventListener('click', () => { state.stAll = !state.stAll; showOrders(); });
    document.querySelectorAll('.st-edit').forEach((btn) => btn.addEventListener('click', async () => {
      const v = prompt(`Email list size when ${btn.dataset.name} went out.\nLeave it empty to go back to the estimate.`, btn.dataset.cur || '');
      if (v === null) return;
      try {
        await api('/api/admin/drops/' + encodeURIComponent(btn.dataset.id) + '/list-size', {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ listSize: v.trim() }),
        });
        showOrders();
      } catch (e) { alert('Couldn’t save the list size: ' + e.message); }
    }));

    // ── Buyers by ad source ──────────────────────────────────────────────────
    // Paid orders credited to the ad the buyer first signed up from (or, on the
    // other toggle, the link they bought through). Follows the "Viewing" drop,
    // or a date range when one is set. Rows open to campaign / ad set, then ad.
    (() => {
      const body = document.getElementById('attr-body'); if (!body) return;
      state.attr = state.attr || { by: 'signup', from: '', to: '', open: {} };
      const A = state.attr;
      const dropName = () => { const d = dd.drops.find((x) => String(x.id) === String(state.ordersDrop)); return d ? (d.name || 'this drop') : 'all drops'; };
      const dayLabel = (v) => { const [y, m, d] = v.split('-').map(Number); return new Date(y, m - 1, d).toLocaleDateString('en-US', { month: 'short', day: 'numeric' }); };
      const cells = (n) => `<td class="num">${num(n.orders)}</td><td class="num">${num(n.buyers)}</td><td class="num">${num(n.bottles)}</td><td class="num">${money(n.revenueCents)}</td><td class="num">${n.buyers ? money(Math.round(n.revenueCents / n.buyers)) : '—'}</td>`;
      const tog = (open) => `<span style="display:inline-block;width:14px;color:var(--gold)">${open ? '▾' : '▸'}</span>`;
      const draw = (r) => {
        const ranged = !!(r.scope.from || r.scope.to);
        const scopeTxt = ranged ? `${dayLabel(r.scope.from)} – ${dayLabel(r.scope.to)}, all drops` : dropName();
        if (!r.sources.length) { body.innerHTML = `<div class="note">No paid orders for ${esc(scopeTxt)} yet.</div>`; return; }
        // Flatten the open tree into display rows once, then draw it as a table
        // (wide screens) or as stacked rows (phones — no sideways scrolling).
        const items = [];
        r.sources.forEach((src) => {
          // Worth opening only when there is at least one campaign or ad tag under it.
          const deep = src.campaigns.some((c) => c.campaign || c.adSet || c.ads.some((a) => a.ad));
          const sOpen = deep && A.open[src.key];
          items.push({ lvl: 0, k: src.key, deep, open: sOpen, name: `<b>${esc(src.label)}</b>`, n: src });
          if (!sOpen) return;
          src.campaigns.forEach((c, ci) => {
            const ck = src.key + '|' + ci;
            const cName = c.campaign ? esc(c.campaign) + (c.adSet ? ' <span class="note">› ' + esc(c.adSet) + '</span>' : '') : (c.adSet ? esc(c.adSet) : '<span class="note">(no campaign tag)</span>');
            const cDeep = c.ads.some((a) => a.ad);
            const cOpen = cDeep && A.open[ck];
            items.push({ lvl: 1, k: ck, deep: cDeep, open: cOpen, name: cName, n: c });
            if (!cOpen) return;
            c.ads.forEach((a) => items.push({ lvl: 2, k: '', deep: false, open: false, name: a.ad ? esc(a.ad) : '<span class="note">(no ad tag)</span>', n: a }));
          });
        });
        const BG = ['', 'background:rgba(232,194,74,.04);', 'background:rgba(232,194,74,.08);'];
        const arrow = (it) => (it.deep ? tog(it.open) : '<span style="display:inline-block;width:14px"></span>');
        const head = `${A.by === 'order' ? 'Link they bought through' : 'Signed up from'} <span class="note">· ${esc(scopeTxt)}</span>`;
        const narrow = window.matchMedia && window.matchMedia('(max-width: 700px)').matches;
        let table;
        if (narrow) {
          const line = (n) => `${num(n.orders)} order${n.orders === 1 ? '' : 's'} · ${num(n.buyers)} buyer${n.buyers === 1 ? '' : 's'} · ${num(n.bottles)} bottle${n.bottles === 1 ? '' : 's'}${n.buyers ? ' · ' + money(Math.round(n.revenueCents / n.buyers)) + ' each' : ''}`;
          const mrow = (it, extra) => `<div class="${it.deep ? 'attr-row' : ''}" data-k="${esc(it.k)}" style="${BG[it.lvl]}${it.deep ? 'cursor:pointer;' : ''}padding:10px 8px 10px ${8 + it.lvl * 18}px;border-bottom:1px solid var(--line);${extra || ''}">
              <div style="display:flex;gap:10px;align-items:baseline"><div style="flex:1;min-width:0;display:flex">${arrow(it)}<span style="min-width:0">${it.name}</span></div><div style="white-space:nowrap;font-variant-numeric:tabular-nums">${money(it.n.revenueCents)}</div></div>
              <div class="note" style="margin:2px 0 0 14px">${line(it.n)}</div></div>`;
          table = `<div class="note" style="text-transform:uppercase;letter-spacing:1.5px;font-size:11px;padding:0 8px 8px;border-bottom:1px solid var(--line)">${head}</div>`
            + items.map((it) => mrow(it)).join('')
            + mrow({ lvl: 0, k: '', deep: false, name: '<b>All sources</b>', n: r.totals }, 'border-top:2px solid var(--gold);font-weight:700;');
        } else {
          table = `<div style="overflow-x:auto"><table class="chanconv" style="min-width:520px">
            <thead><tr><th>${head}</th><th class="num">Orders</th><th class="num">Buyers</th><th class="num">Bottles</th><th class="num">Revenue</th><th class="num">Per buyer</th></tr></thead>
            <tbody>${items.map((it) => `<tr class="${it.deep ? 'attr-row' : ''}" data-k="${esc(it.k)}" style="${BG[it.lvl]}${it.deep ? 'cursor:pointer' : ''}"><td style="padding-left:${12 + it.lvl * 26}px">${arrow(it)}${it.name}</td>${cells(it.n)}</tr>`).join('')}
              <tr style="font-weight:700;border-top:2px solid var(--gold)"><td><span style="display:inline-block;width:14px"></span>All sources</td>${cells(r.totals)}</tr></tbody></table></div>`;
        }
        body.innerHTML = `
          ${table}
          <div class="note" style="margin-top:8px">${A.by === 'order'
            ? 'Credited to the tags on the link the order was placed through. These are saved on new orders only, so older orders show as “No link tag”.'
            : 'Each paid order is matched by email to the buyer’s signup and credited to the ad they first came in through. “Not on the list” = bought with an email that never signed up. “Direct / untagged” = signed up with no ad tag.'}
            Tap a row with ▸ to open its campaigns, then its ads. Revenue is what was charged (shipping included) minus partial refunds; comp and fully refunded orders are left out. A buyer with two orders counts once.</div>`;
        body.querySelectorAll('.attr-row').forEach((tr) => tr.addEventListener('click', () => { const k = tr.dataset.k; A.open[k] = !A.open[k]; draw(r); }));
      };
      const load = async () => {
        body.innerHTML = '<div class="note">Loading…</div>';
        const qs = [];
        if (A.from && A.to) { qs.push('from=' + encodeURIComponent(A.from), 'to=' + encodeURIComponent(A.to)); }
        else if (state.ordersDrop) qs.push('dropId=' + encodeURIComponent(state.ordersDrop));
        if (A.by === 'order') qs.push('by=order');
        try { draw(await api('/api/admin/orders/attribution' + (qs.length ? '?' + qs.join('&') : ''))); }
        catch (e) { body.innerHTML = `<div class="note">Couldn’t load the breakdown: ${esc(e.message)}</div>`; }
      };
      document.querySelectorAll('.attr-by').forEach((el) => el.addEventListener('click', () => {
        A.by = el.dataset.by; A.open = {};
        document.querySelectorAll('.attr-by').forEach((x) => x.classList.toggle('active', x === el));
        load();
      }));
      document.getElementById('attr-apply').addEventListener('click', () => {
        const f = document.getElementById('attr-from').value, t = document.getElementById('attr-to').value;
        if (!f || !t) { body.innerHTML = '<div class="note">Pick both a start and an end date.</div>'; return; }
        if (f > t) { body.innerHTML = '<div class="note">The start date is after the end date.</div>'; return; }
        A.from = f; A.to = t; A.open = {}; load();
      });
      document.getElementById('attr-clear').addEventListener('click', () => {
        A.from = ''; A.to = ''; A.open = {};
        document.getElementById('attr-from').value = ''; document.getElementById('attr-to').value = '';
        load();
      });
      load();
    })();

    // Sub-tabs: show one section at a time (pure show/hide — all sections stay in
    // the DOM so their handlers below keep working regardless of which is active).
    document.querySelectorAll('.osub[data-sec]').forEach((b) => b.addEventListener('click', () => {
      state.ordersSub = b.dataset.sec;
      document.querySelectorAll('.osub[data-sec]').forEach((x) => x.classList.toggle('active', x.dataset.sec === state.ordersSub));
      document.querySelectorAll('.osec[data-sec]').forEach((s) => { s.style.display = s.dataset.sec === state.ordersSub ? '' : 'none'; });
      window.scrollTo({ top: 0 });
    }));

    // Demo data: populate/clear the customer Cellar for an email (preview tool).
    const seedBtn = document.getElementById('demo-seed');
    if (seedBtn) seedBtn.addEventListener('click', async () => {
      const email = prompt('Load demo orders onto which email?\nThese are sample rows — use "Clear demo" to remove them anytime.');
      if (!email || !email.trim()) return;
      try {
        const r = await api('/api/admin/demo/seed', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: email.trim() }) });
        alert(`Added ${r.added} demo orders to ${r.email}.\nOpen /account and sign in as that email to see the populated Cellar.`);
      } catch (e) { alert('Could not load demo data — ' + e.message); }
    });
    const clearBtn = document.getElementById('demo-clear');
    if (clearBtn) clearBtn.addEventListener('click', async () => {
      const email = prompt('Clear demo orders from which email?');
      if (!email || !email.trim()) return;
      try {
        const r = await api('/api/admin/demo/clear', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: email.trim() }) });
        alert(`Removed ${r.removed} demo orders from ${r.email}.`);
      } catch (e) { alert('Could not clear demo data — ' + e.message); }
    });

    // Shipping-email editor: live preview, save, test, reset.
    (() => {
      const frame = document.getElementById('se-frame');
      const seMsg = document.getElementById('se-msg');
      if (!frame) return;
      if (shipTpl && shipTpl.sample) frame.srcdoc = shipTpl.sample.html;
      const readDraft = () => ({
        subject: (document.getElementById('se-subject') || {}).value || '',
        heading: (document.getElementById('se-heading') || {}).value || '',
        body: (document.getElementById('se-body') || {}).value || '',
        signoff: (document.getElementById('se-signoff') || {}).value || '',
      });
      const render = async (save) => {
        const r = await api('/api/admin/ship-email', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ...readDraft(), save }),
        });
        if (r.sample) frame.srcdoc = r.sample.html;
        return r;
      };
      const prev = document.getElementById('se-preview');
      if (prev) prev.addEventListener('click', async () => { seMsg.textContent = 'Rendering…'; try { await render(false); seMsg.textContent = 'Preview updated'; } catch (e) { seMsg.textContent = 'Failed: ' + e.message; } });
      const save = document.getElementById('se-save');
      if (save) save.addEventListener('click', async () => { seMsg.textContent = 'Saving…'; try { await render(true); seMsg.textContent = 'Saved ✓ — new purchasers get this version.'; } catch (e) { seMsg.textContent = 'Failed: ' + e.message; } });
      const reset = document.getElementById('se-reset');
      if (reset) reset.addEventListener('click', () => {
        const def = (shipTpl && shipTpl.defaults) || {};
        const set = (id, v) => { const el = document.getElementById(id); if (el) el.value = v || ''; };
        set('se-subject', def.subject); set('se-heading', def.heading); set('se-body', def.body); set('se-signoff', def.signoff);
        seMsg.textContent = 'Reset to default — click Save to keep it.';
        render(false).catch(() => {});
      });
      const test = document.getElementById('se-test');
      if (test) test.addEventListener('click', async () => {
        seMsg.textContent = 'Saving + sending test…';
        try {
          await render(true);   // save first so the test matches the editor
          const rr = await api('/api/admin/orders/tracking-test-send', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ shippingName: 'Kaleb Anderson', tracking: '9400100000000000000000', carrier: 'USPS', dropName: 'Friday Drop' }),
          });
          seMsg.textContent = `Saved + test sent to ${rr.sentTo}.`;
        } catch (e) { seMsg.textContent = 'Failed: ' + e.message; }
      });
    })();

    // USPS parcel size: load the saved Length × Width × Height and let it be edited.
    (() => {
      const wrap = document.getElementById('usps-dims'); if (!wrap) return;
      const msg = document.getElementById('usps-dims-msg');
      const inp = (k) => wrap.querySelector(`[data-dim="${k}"]`);
      const fill = (d) => ['one', 'two'].forEach((k) => [0, 1, 2].forEach((i) => { const el = inp(k + i); if (el && d && d[k]) el.value = d[k][i]; }));
      api('/api/admin/settings/usps-dims').then((r) => fill(r.dims)).catch(() => { if (msg) msg.textContent = 'Could not load the saved size.'; });
      document.getElementById('usps-dims-save').addEventListener('click', async () => {
        const read = (k) => [0, 1, 2].map((i) => (inp(k + i).value || '').trim());
        const body = { one: read('one'), two: read('two') };
        const bad = [...body.one, ...body.two].some((v) => !/^\d+$/.test(v) || +v < 1 || +v > 108);
        if (bad) { msg.textContent = 'Use whole inches, 1–108, in every box.'; return; }
        msg.textContent = 'Saving…';
        try {
          const r = await api('/api/admin/settings/usps-dims', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
          fill(r.dims); msg.textContent = 'Saved — the next USPS export uses it.';
        } catch (e) { msg.textContent = 'Save failed: ' + e.message; }
      });
    })();

    // Packaging dropdown rewrites the export + packing links in place (no reload).
    const shipModeSel = document.getElementById('ship-mode');
    if (shipModeSel) shipModeSel.addEventListener('change', () => {
      state.shipMode = shipModeSel.value;
      const m = state.shipMode;
      const dq = state.ordersDrop ? 'dropId=' + encodeURIComponent(state.ordersDrop) : '';
      const q = (extra) => { const p = [dq, extra].filter(Boolean); return p.length ? '?' + p.join('&') : ''; };
      const u = document.getElementById('usps-export');
      if (u) u.href = `/api/admin/orders/usps.csv${q(m === 'poly' ? 'pack=poly' : (m === 'bottle' ? 'split=1' : ''))}`;
      const a = document.getElementById('ps-export');
      if (a) {
        a.href = `/api/admin/orders/pirateship.csv${q(m === 'bottle' ? 'split=1' : '')}`;
        a.classList.toggle('disabled', m === 'poly');
        a.title = m === 'poly' ? 'Pirate Ship can’t bundle a poly mailer — use the USPS export for 2-per-mailer' : '';
      }
      const pk = document.getElementById('packing-list');
      if (pk) {
        pk.href = `/api/admin/orders/${m === 'poly' ? 'packing-mailers.html' : 'packing.html'}${q('')}`;
        pk.textContent = m === 'poly' ? 'Poly-mailer packing sheet' : 'Packing list by bottle';
      }
    });
    const markShipped = document.getElementById('markshipped');
    if (markShipped) markShipped.addEventListener('click', async () => {
      if (!o.unshipped) { document.getElementById('shipmsg').textContent = 'Nothing to mark.'; return; }
      if (!confirm(`Mark ${o.unshipped} unshipped order(s)${scoped ? ' in this batch' : ' across all batches'} as shipped? They'll drop off the export list.`)) return;
      try {
        const r = await api('/api/admin/orders/mark-shipped', {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ all: true, dropId: state.ordersDrop || null }),
        });
        document.getElementById('shipmsg').textContent = `Marked ${r.marked} shipped.`;
        showOrders();
      } catch (e) { document.getElementById('shipmsg').textContent = 'Failed: ' + e.message; }
    });

    // Move a past order into the selected batch: search by name/email/#, then
    // pick the match to reassign it here (un-shipped, so it exports with this batch).
    const mvQ = document.getElementById('moveorder-q');
    if (mvQ) {
      const msg = document.getElementById('moveorder-msg');
      const out = document.getElementById('moveorder-results');
      const fmtDate = (s) => { try { return new Date(s).toLocaleDateString(); } catch (e) { return ''; } };
      const doMove = async (oid, name) => {
        if (!confirm(`Move ${name ? name + ' (#' + oid + ')' : 'order #' + oid} into this batch? It will ship with this batch, and the buyer gets fresh tracking when it goes out.`)) return;
        msg.textContent = ' Moving…';
        try {
          const r = await api(`/api/admin/orders/${oid}/move`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ dropId: state.ordersDrop }),
          });
          out.innerHTML = '';
          msg.textContent = ` Moved #${r.orderId} (${r.name || r.email || 'order'}) from ${r.from} → ${r.to}. Fix its address in Recent orders if needed.`;
          setTimeout(showOrders, 1800);
        } catch (e) { msg.textContent = ' Failed: ' + e.message; }
      };
      let mvSeq = 0;
      const render = (results) => {
        if (!results.length) { out.innerHTML = '<div class="note">No matching paid orders.</div>'; return; }
        out.innerHTML = results.map((o) => `<div class="row-actions" style="align-items:center;gap:10px;padding:6px 0;border-top:1px solid rgba(232,217,181,0.12)">
          <span>${esc(o.name || '—')} <span class="note">— ${esc(o.email || 'no email')} · ${esc(o.dropName)} · ${esc(fmtDate(o.createdAt))} · #${esc(o.id)}${o.shipped ? ' · <span style="color:var(--good)">shipped</span>' : ''}</span></span>
          <span style="flex:1;min-width:8px"></span>
          <button class="btn ghost sm mv-pick" data-id="${esc(o.id)}" data-name="${esc(o.name || '')}">Move here</button>
        </div>`).join('');
        out.querySelectorAll('.mv-pick').forEach((b) => b.addEventListener('click', () => doMove(b.dataset.id, b.dataset.name)));
      };
      let tmr = null;
      mvQ.addEventListener('input', () => {
        msg.textContent = '';
        const term = mvQ.value.trim();
        clearTimeout(tmr);
        if (term.length < 2) { out.innerHTML = ''; return; }
        const mine = ++mvSeq;
        tmr = setTimeout(async () => {
          try {
            const r = await api('/api/admin/orders/search?q=' + encodeURIComponent(term));
            if (mine !== mvSeq) return;   // a newer keystroke won
            render(r.results || []);
          } catch (e) { if (mine === mvSeq) out.innerHTML = '<div class="note">Search failed: ' + esc(e.message) + '</div>'; }
        }, 250);
      });
    }

    // Add a manual / comp order (no charge) to the selected batch.
    const moAdd = document.getElementById('mo-add');
    if (moAdd) moAdd.addEventListener('click', async () => {
      const msg = document.getElementById('mo-msg');
      const val = (id) => (document.getElementById(id) ? document.getElementById(id).value : '').trim();
      const name = val('mo-name');
      if (!name) { msg.textContent = ' Enter a recipient name.'; return; }
      const qtyInputs = [...document.querySelectorAll('.mo-qty')];
      const items = qtyInputs.map((el) => ({ productId: el.dataset.pid, quantity: parseInt(el.value, 10) || 0 })).filter((x) => x.quantity > 0);
      if (qtyInputs.length && !items.length) { msg.textContent = ' Set a quantity for at least one bottle.'; return; }
      const body = {
        dropId: state.ordersDrop, name, email: val('mo-email') || null,
        address: { line1: val('mo-l1'), line2: val('mo-l2'), city: val('mo-city'), state: val('mo-state'), postal_code: val('mo-zip') },
        amountCents: Math.max(0, Math.round((parseFloat(val('mo-amount')) || 0) * 100)),
        note: val('mo-note') || null,
      };
      if (items.length) body.items = items;
      else { const q1 = document.getElementById('mo-qty1'); body.quantity = q1 ? (parseInt(q1.value, 10) || 1) : 1; }
      moAdd.disabled = true; msg.textContent = ' Adding…';
      try {
        const r = await api('/api/admin/orders/manual', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
        msg.textContent = ` Added order #${r.orderId} (${r.quantity} bottle${r.quantity === 1 ? '' : 's'}) to ${r.dropName}.`;
        setTimeout(showOrders, 1500);
      } catch (e) { moAdd.disabled = false; msg.textContent = ' Failed: ' + e.message; }
    });

    // Import tracking from a Pirate Ship export (.xlsx or .csv): preview, then send.
    let trackPayload = null;   // { xlsx: base64 } or { csv: text }
    const tfile = document.getElementById('trackfile');
    const tprev = document.getElementById('trackpreview');
    if (tprev) tprev.addEventListener('click', async () => {
      const tmsg = document.getElementById('trackmsg'), tres = document.getElementById('trackresult');
      if (!tfile.files || !tfile.files.length) { tmsg.textContent = 'Choose your shipments file(s) first.'; return; }
      tmsg.textContent = 'Reading…';
      // Read every selected file — a customer's two bottles can be split across
      // the two per-bottle USPS files; sending them together merges those into a
      // single tracking email per order.
      const files = [];
      for (const f of tfile.files) {
        if (/\.xlsx?$/i.test(f.name)) files.push({ xlsx: abToBase64(await f.arrayBuffer()) });
        else files.push({ csv: await f.text() });
      }
      trackPayload = { files };
      try {
        const r = await api('/api/admin/orders/import-tracking', {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...trackPayload, dropId: state.ordersDrop || null, commit: false }),
        });
        tmsg.textContent = '';
        const matchRows = (r.matched || []).map((m) => `<tr data-oid="${esc(m.orderId)}">
            <td>${esc(m.orderId)}</td><td>${esc(m.name || '—')}</td><td>${esc(m.email)}</td>
            <td>${esc(m.dropName || '—')}</td>
            <td><input class="tk-carrier" value="${esc(m.carrier || 'USPS')}" style="${FLD_DARK};width:64px"/></td>
            <td><input class="tk-num" value="${esc(m.tracking)}" spellcheck="false" style="${FLD_DARK};width:300px"/></td></tr>`).join('');
        const um = (r.unmatched || []).slice(0, 12).map((u) =>
          `<li>${esc(u.tracking)} — ${esc(u.orderId ? 'Order ' + u.orderId : (u.email || 'no id/email'))}</li>`).join('');
        tres.innerHTML = `
          <div class="note" style="margin:6px 0">
            <b style="color:var(--good)">${num(r.willEmail)}</b> will be emailed${r.skipped.length ? ` · ${num(r.skipped.length)} already notified (skipped)` : ''}${r.unmatched.length ? ` · <span style="color:var(--bad)">${num(r.unmatched.length)} unmatched</span>` : ''}.
          </div>
          ${r.willEmail ? `<h4 style="margin:12px 0 4px">Who will be emailed <span class="note">— verify these before sending; edit a tracking number to fix a one-off</span></h4>
            <table id="tkmatch"><thead><tr><th>Order</th><th>Name</th><th>Email</th><th>Drop</th><th>Carrier</th><th>Tracking</th></tr></thead><tbody>${matchRows}</tbody></table>` : ''}
          ${r.unmatched.length ? `<div class="note" style="margin-top:8px;color:var(--bad)">Unmatched (won't be emailed — fix the Order ID/email in the export, or these orders aren't paid):<ul style="margin:4px 0 0">${um}${r.unmatched.length > 12 ? '<li>…</li>' : ''}</ul></div>` : ''}
          ${r.sampleEmail ? `<h4 style="margin:16px 0 4px">Email preview <span class="note">— exactly what ${esc(r.sampleEmail.name || r.sampleEmail.to)} receives · subject: "${esc(r.sampleEmail.subject)}"</span></h4>
            <iframe id="trackemailframe" title="shipping email preview" style="width:100%;max-width:600px;height:540px;border:1px solid rgba(232,217,181,0.2);border-radius:6px;background:#fff"></iframe>
            <div class="row-actions" style="margin-top:8px">
              <button class="btn ghost" id="tracktest">Send test to me</button>
              <span class="note">Sends this exact email (with a real tracking number) to your own inbox — not recorded, recipient not notified.</span>
              <span class="note" id="tracktestmsg"></span>
            </div>` : ''}
          <div class="row-actions" style="margin-top:16px;border-top:1px solid rgba(232,217,181,0.15);padding-top:12px">
            ${r.willEmail ? `<button class="btn" id="tracksend">Send ${num(r.willEmail)} tracking email${r.willEmail === 1 ? '' : 's'}</button>` : '<span class="note">Nothing to send.</span>'}
            <span class="note" id="tracksendmsg"></span>
          </div>`;
        if (r.sampleEmail) { const fr = document.getElementById('trackemailframe'); if (fr) fr.srcdoc = r.sampleEmail.html; }
        const ttest = document.getElementById('tracktest');
        if (ttest) ttest.addEventListener('click', async () => {
          const m = r.matched[0]; ttest.disabled = true; document.getElementById('tracktestmsg').textContent = ' Sending…';
          try {
            const rr = await api('/api/admin/orders/tracking-test-send', {
              method: 'POST', headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ shippingName: m.name, tracking: document.querySelector('#tkmatch .tk-num')?.value || m.tracking, carrier: document.querySelector('#tkmatch .tk-carrier')?.value || m.carrier, dropName: m.dropName }),
            });
            document.getElementById('tracktestmsg').textContent = ` Sent to ${rr.sentTo} — check your inbox.`;
          } catch (e) { document.getElementById('tracktestmsg').textContent = ' Failed: ' + e.message; }
          ttest.disabled = false;
        });
        const tsend = document.getElementById('tracksend');
        if (tsend) tsend.addEventListener('click', async () => {
          // Send the (possibly edited) rows from the preview, not the raw file.
          const edited = [...document.querySelectorAll('#tkmatch tr[data-oid]')].map((tr) => ({
            orderId: tr.dataset.oid,
            tracking: (tr.querySelector('.tk-num')?.value || '').trim(),
            carrier: (tr.querySelector('.tk-carrier')?.value || 'USPS').trim(),
          })).filter((x) => x.tracking);
          if (!edited.length) { document.getElementById('tracksendmsg').textContent = ' No tracking numbers to send.'; return; }
          if (!confirm(`Send tracking emails to ${edited.length} purchaser(s) now?`)) return;
          tsend.disabled = true; document.getElementById('tracksendmsg').textContent = ' Sending…';
          try {
            const rr = await api('/api/admin/orders/import-tracking', {
              method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ matched: edited, commit: true }),
            });
            document.getElementById('tracksendmsg').textContent = ` Recorded ${rr.recorded}, emailing ${rr.emailing} in the background — refresh shortly to see who's notified.`;
            setTimeout(showOrders, 2500);
          } catch (e) { tsend.disabled = false; document.getElementById('tracksendmsg').textContent = ' Failed: ' + e.message; }
        });
      } catch (e) { tmsg.textContent = 'Failed: ' + e.message; }
    });

    // ── USPS label PDF: manual preview/send + bot-prepared approvals ──
    const uploadLabels = async (extraQs) => {
      const lf = document.getElementById('labelfile');
      if (!lf || !lf.files || !lf.files[0]) throw new Error('Choose your USPS label PDF first.');
      const parts = [];
      if (state.ordersDrop) parts.push('dropId=' + encodeURIComponent(state.ordersDrop));
      if (extraQs) parts.push(extraQs);
      const r = await fetch('/api/admin/orders/import-labels' + (parts.length ? '?' + parts.join('&') : ''), {
        method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/pdf' }, body: lf.files[0],
      });
      const j = await r.json().catch(() => ({})); if (!r.ok) throw new Error(j.error || ('HTTP ' + r.status)); return j;
    };
    const lprev = document.getElementById('labelpreview');
    if (lprev) lprev.addEventListener('click', async () => {
      const msg = document.getElementById('labelmsg'), out = document.getElementById('labelresult');
      msg.textContent = 'Reading labels…'; out.innerHTML = '';
      try {
        const r = await uploadLabels(null);                     // preview (no commit)
        msg.textContent = '';
        out.innerHTML = labelPreviewHtml(r, { showSend: true, frameId: 'lblframe' });
        if (r.sampleEmail) { const fr = document.getElementById('lblframe'); if (fr) fr.srcdoc = r.sampleEmail.html; }
        const send = document.getElementById('lblsend');
        if (send) send.addEventListener('click', async () => {
          if (!confirm(`Send tracking emails to ${r.willEmail} buyer(s) now?`)) return;
          send.disabled = true; document.getElementById('lblsendmsg').textContent = ' Sending…';
          try {
            const rr = await uploadLabels('commit=1');
            document.getElementById('lblsendmsg').textContent = ` Recorded ${rr.recorded}, emailing ${rr.emailing} in the background.`;
            setTimeout(showOrders, 2500);
          } catch (e) { send.disabled = false; document.getElementById('lblsendmsg').textContent = ' Failed: ' + e.message; }
        });
      } catch (e) { msg.textContent = 'Failed: ' + e.message; out.innerHTML = ''; }
    });

    // Pending label-import drafts (what the bot — or you — prepared for approval).
    (async function loadApprovals() {
      const box = document.getElementById('label-approvals'); if (!box) return;
      let data; try { data = await api('/api/admin/label-imports'); } catch (e) { return; }
      const p = (data && data.pending) || [];
      if (!p.length) { box.innerHTML = ''; return; }
      box.innerHTML = `<div style="border:1px solid var(--gold);border-radius:8px;padding:12px 14px;margin:6px 0 14px;background:rgba(232,194,74,0.06)">
        <div style="font-weight:700;color:var(--gold);margin-bottom:6px">📦 Label batches awaiting your approval (${p.length})</div>
        ${p.map((d) => `<div data-draft="${d.id}" style="padding:8px 0;border-top:1px solid rgba(232,194,74,0.15)">
          <div class="row-actions" style="align-items:center;gap:10px;flex-wrap:wrap">
            <span>${esc(d.dropName || ('Batch ' + (d.dropId || '?')))} <span class="note">— ${d.source === 'bot' ? 'prepared by your bot' : 'prepared by you'} · ${num(d.labels)} labels</span></span>
            <span class="note"><b style="color:var(--good)">${num(d.willEmail)}</b> to email${d.alreadyNotified ? ` · ${num(d.alreadyNotified)} already` : ''}${d.unmatched ? ` · <span style="color:var(--bad)">${num(d.unmatched)} unmatched</span>` : ''}</span>
            <span style="flex:1;min-width:10px"></span>
            <button class="btn ghost sm lbl-review" data-id="${d.id}">Review</button>
            <button class="btn sm lbl-approve" data-id="${d.id}">Approve &amp; send</button>
            <button class="btn ghost sm lbl-discard" data-id="${d.id}">Discard</button>
          </div>
          <div class="lbl-detail" id="lbl-detail-${d.id}" style="margin-top:8px"></div>
        </div>`).join('')}
      </div>`;
      box.querySelectorAll('.lbl-approve').forEach((b) => b.addEventListener('click', async () => {
        if (!confirm('Approve and send these tracking emails to buyers now?')) return;
        b.disabled = true; b.textContent = 'Sending…';
        try { const rr = await api(`/api/admin/label-imports/${b.dataset.id}/approve`, { method: 'POST' });
          alert(`Recorded ${rr.recorded}, emailing ${rr.emailing} in the background.`); showOrders();
        } catch (e) { b.disabled = false; b.textContent = 'Approve & send'; alert('Failed: ' + e.message); }
      }));
      box.querySelectorAll('.lbl-discard').forEach((b) => b.addEventListener('click', async () => {
        if (!confirm('Discard this prepared batch? No emails are sent.')) return;
        try { await api(`/api/admin/label-imports/${b.dataset.id}/discard`, { method: 'POST' }); loadApprovals(); }
        catch (e) { alert('Failed: ' + e.message); }
      }));
      box.querySelectorAll('.lbl-review').forEach((b) => b.addEventListener('click', async () => {
        const det = document.getElementById('lbl-detail-' + b.dataset.id);
        if (det.innerHTML) { det.innerHTML = ''; return; }
        det.innerHTML = '<div class="note">Loading…</div>';
        try { const d = await api(`/api/admin/label-imports/${b.dataset.id}`);
          det.innerHTML = labelPreviewHtml(
            { labels: d.labels, willEmail: (d.matched || []).length, matched: d.matched, skipped: d.skipped, unmatched: d.unmatched, sampleEmail: d.sampleEmail },
            { showSend: false, frameId: 'lblframe-' + b.dataset.id });
          if (d.sampleEmail) { const fr = document.getElementById('lblframe-' + b.dataset.id); if (fr) fr.srcdoc = d.sampleEmail.html; }
        } catch (e) { det.innerHTML = '<div class="note">Failed: ' + esc(e.message) + '</div>'; }
      }));
    })();

    // Pending refund requests — the bot (or you) queued these; nothing is charged
    // back until you approve. Same approve/reject pattern as the label drafts.
    (async function loadRefundApprovals() {
      const box = document.getElementById('refund-approvals'); if (!box) return;
      // Badge the Refunds sub-tab with the pending count, so it's noticeable from
      // any Orders sub-tab.
      const setBadge = (n) => {
        const tab = document.querySelector('.osub[data-sec="refunds"]'); if (!tab) return;
        let b = tab.querySelector('.refund-badge');
        if (n > 0) { if (!b) { b = document.createElement('span'); b.className = 'refund-badge'; b.style.cssText = 'color:var(--ink);background:var(--gold);border-radius:999px;padding:0 6px;margin-left:6px;font-size:11px;font-weight:700'; tab.appendChild(b); } b.textContent = n; }
        else if (b) b.remove();
      };
      let data; try { data = await api('/api/admin/refund-requests'); } catch (e) { box.innerHTML = '<div class="note">Couldn’t load refund requests.</div>'; return; }
      const p = (data && data.requests) || [];
      setBadge(p.length);
      if (!p.length) { box.innerHTML = '<div class="note">No refund requests waiting. When your bot queues one, it shows here to approve.</div>'; return; }
      box.innerHTML = `<div style="border:1px solid var(--gold);border-radius:8px;padding:12px 14px;margin:6px 0 16px;background:rgba(232,194,74,0.06)">
        <div style="font-weight:700;color:var(--gold);margin-bottom:6px">💸 Refunds awaiting your approval (${p.length})</div>
        ${p.map((d) => `<div style="padding:8px 0;border-top:1px solid rgba(232,194,74,0.15)">
          <div class="row-actions" style="align-items:center;gap:10px;flex-wrap:wrap">
            <span><b>${money(d.refund_requested_cents)}</b> to ${esc(d.who || d.email || 'customer')} <span class="note">— #${d.id}${d.amount_total_cents ? ' of ' + money(d.amount_total_cents) : ''} · ${esc(d.drop_name || '')}${d.refund_requested_by === 'bot' ? ' · requested by your bot' : ''}</span></span>
            ${d.refund_requested_reason ? `<span class="note" style="flex-basis:100%">“${esc(d.refund_requested_reason)}”</span>` : ''}
            <span style="flex:1;min-width:10px"></span>
            <button class="btn sm rf-approve" data-id="${d.id}" data-amt="${d.refund_requested_cents}" data-email="${esc(d.email || '')}">Approve refund</button>
            <button class="btn ghost sm rf-reject" data-id="${d.id}">Reject</button>
          </div>
        </div>`).join('')}
      </div>`;
      box.querySelectorAll('.rf-approve').forEach((b) => b.addEventListener('click', async () => {
        if (!confirm(`Refund ${money(Number(b.dataset.amt))} to ${b.dataset.email || 'this customer'}? This sends the money back and can't be undone.`)) return;
        b.disabled = true; b.textContent = 'Refunding…';
        try { await api(`/api/admin/orders/${b.dataset.id}/refund-approve`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }); showOrders(); }
        catch (e) { b.disabled = false; b.textContent = 'Approve refund'; alert('Refund failed: ' + e.message); }
      }));
      box.querySelectorAll('.rf-reject').forEach((b) => b.addEventListener('click', async () => {
        if (!confirm('Reject this refund request? No money is sent back.')) return;
        try { await api(`/api/admin/orders/${b.dataset.id}/refund-reject`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }); loadRefundApprovals(); }
        catch (e) { alert('Failed: ' + e.message); }
      }));
    })();

    // Direct refund from an order row — a small dialog with quick-pick amounts
    // (full, shipping, one of a bottle, etc.) so a partial refund takes no math.
    const openRefundModal = (order) => {
      const total = order.amount_total_cents || 0;
      const already = order.refund_cents || 0;
      const remaining = total - already;
      const email = order.email || 'this customer';
      const items = order.items || [];
      const bottlesTotal = items.reduce((s, it) => s + (it.unit_price_cents || 0) * (it.quantity || 0), 0);
      const shipping = items.length ? Math.max(0, total - bottlesTotal) : (o.shipCents || 0);
      const d = (c) => '$' + (c / 100).toFixed(2);
      // Quick-pick presets, each capped to the remaining balance.
      const presets = [{ label: `Full ${already ? 'remaining' : ''} (${d(remaining)})`, cents: remaining }];
      if (shipping > 0 && shipping <= remaining) presets.push({ label: `Shipping (${d(shipping)})`, cents: shipping });
      if (items.length) {
        items.forEach((it) => {
          const p = it.unit_price_cents || 0;
          if (p > 0 && p <= remaining) presets.push({ label: `1× ${it.name} (${d(p)})`, cents: p });
          if ((it.quantity || 0) > 1 && p * it.quantity <= remaining) presets.push({ label: `${it.quantity}× ${it.name} (${d(p * it.quantity)})`, cents: p * it.quantity });
        });
      } else if (total - shipping > 0 && total - shipping <= remaining) {
        presets.push({ label: `Bottle only (${d(total - shipping)})`, cents: total - shipping });
      }
      const overlay = document.createElement('div');
      overlay.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,.6);z-index:100;display:flex;align-items:center;justify-content:center;padding:16px';
      overlay.innerHTML = `<div style="background:var(--panel,#1a140a);border:1px solid var(--line);border-radius:12px;padding:18px 20px;max-width:440px;width:100%;color:var(--parch)">
        <div style="font-weight:700;color:var(--gold);font-size:16px;margin-bottom:4px">Refund #${order.id}</div>
        <div class="note" style="margin-bottom:12px">${esc(email)} · paid ${d(total)}${already ? ` · ${d(already)} already refunded · ${d(remaining)} left` : ''}</div>
        <div class="note" style="margin-bottom:6px">Quick pick:</div>
        <div id="rf-presets" style="display:flex;flex-wrap:wrap;gap:8px;margin-bottom:12px">
          ${presets.map((p, i) => `<button class="btn ghost sm rf-preset" data-cents="${p.cents}" data-i="${i}">${esc(p.label)}</button>`).join('')}
        </div>
        <label class="note" style="display:block">Amount to refund $
          <input id="rf-amount" type="number" min="0.01" step="0.01" max="${(remaining / 100).toFixed(2)}" value="${(remaining / 100).toFixed(2)}" style="${FLD_DARK};width:110px"/>
        </label>
        <div class="row-actions" style="margin-top:16px;justify-content:flex-end;gap:10px">
          <button class="btn ghost" id="rf-cancel">Cancel</button>
          <button class="btn" id="rf-go">Refund</button>
        </div>
      </div>`;
      document.body.appendChild(overlay);
      const amtInput = overlay.querySelector('#rf-amount');
      const close = () => overlay.remove();
      overlay.addEventListener('click', (e) => { if (e.target === overlay) close(); });
      overlay.querySelector('#rf-cancel').addEventListener('click', close);
      overlay.querySelectorAll('.rf-preset').forEach((b) => b.addEventListener('click', () => {
        amtInput.value = (Number(b.dataset.cents) / 100).toFixed(2);
        overlay.querySelectorAll('.rf-preset').forEach((x) => x.classList.toggle('active', x === b));
      }));
      overlay.querySelector('#rf-go').addEventListener('click', async () => {
        const dollars = parseFloat(amtInput.value);
        if (!(dollars > 0)) { alert('Enter a positive amount.'); return; }
        const cents = Math.round(dollars * 100);
        if (cents > remaining) { alert(`Can't refund more than ${d(remaining)}.`); return; }
        if (!confirm(`Refund ${d(cents)} to ${email}? This can't be undone.`)) return;
        const go = overlay.querySelector('#rf-go'); go.disabled = true; go.textContent = 'Refunding…';
        try {
          await api(`/api/admin/orders/${order.id}/refund`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(cents >= remaining ? {} : { amountCents: cents }) });
          close(); showOrders();
        } catch (e) { go.disabled = false; go.textContent = 'Refund'; alert('Refund failed: ' + e.message); }
      });
    };
    document.querySelectorAll('.orefund').forEach((b) => b.addEventListener('click', () => {
      const order = (o.orders || []).find((x) => String(x.id) === b.dataset.id);
      if (order) openRefundModal(order);
    }));

    document.querySelectorAll('.dstatus').forEach((b) => b.addEventListener('click', async () => {
      try {
        await api(`/api/admin/drops/${b.dataset.id}/status`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ status: b.dataset.status }),
        });
        showOrders();
      } catch (e) { document.getElementById('dmsg').textContent = 'Failed: ' + e.message; }
    }));
    const editSel = document.getElementById('editDropSel');
    if (editSel) editSel.addEventListener('change', (e) => { state.editDrop = e.target.value; showOrders(); });
    // Buy page announcement for the drop being edited: a switch + a short message.
    // Saved in place (no page reload), so the switch answers straight away.
    (() => {
      const box = document.getElementById('dbanner'); if (!box) return;
      const id = box.dataset.id, live = box.dataset.status === 'live';
      const on = document.getElementById('dbanner-on'), txt = document.getElementById('dbanner-text');
      const msg = document.getElementById('dbanner-msg'), cnt = document.getElementById('dbanner-count');
      const stateEl = document.getElementById('dbanner-state'), lbl = document.getElementById('dbanner-lbl');
      const drop = dd.drops.find((d) => String(d.id) === String(id)) || {};
      let saved = { on: !!(drop.banner_on && drop.banner_text), text: drop.banner_text || '' };
      const paint = () => {
        lbl.textContent = on.checked ? 'On' : 'Off';
        cnt.textContent = `${txt.value.length}/${BANNER_MAX}`;
        const dirty = txt.value.trim() !== saved.text.trim();
        stateEl.innerHTML = saved.on
          ? (live ? '<span style="color:var(--good)">● Showing on the buy page now</span>' : 'On — will show as soon as this batch is live')
          : 'Off — not shown';
        if (dirty) stateEl.innerHTML += ' <span style="color:var(--gold)">· unsaved changes</span>';
        const ind = document.getElementById('dbn-ind-' + id); if (ind) ind.hidden = !saved.on;
      };
      const save = async (wantOn) => {
        msg.textContent = 'Saving…';
        try {
          const r = await api(`/api/admin/drops/${id}/banner`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ on: wantOn, text: txt.value }),
          });
          saved = { on: !!r.banner.on, text: r.banner.text || '' };
          drop.banner_on = saved.on; drop.banner_text = saved.text;
          txt.value = saved.text; on.checked = saved.on;
          msg.textContent = saved.on ? (live ? 'Saved ✓ — it’s on the buy page' : 'Saved ✓') : 'Saved ✓ — banner is off';
        } catch (e) {
          on.checked = saved.on;   // put the switch back where it really is
          msg.textContent = 'Not saved: ' + String(e.message || e).replace(/^HTTP \d+ \((.*)\)$/, '$1');
        }
        paint();
      };
      on.addEventListener('change', () => {
        if (on.checked && !txt.value.trim()) { on.checked = false; msg.textContent = 'Write the announcement first, then switch it on.'; txt.focus(); paint(); return; }
        save(on.checked);
      });
      document.getElementById('dbanner-save').addEventListener('click', () => {
        // Clearing the text also switches the banner off (there is nothing to show).
        save(on.checked && !!txt.value.trim());
      });
      txt.addEventListener('input', () => { msg.textContent = ''; paint(); });
      paint();
    })();
    const notesSave = document.getElementById('dnotes-save');
    if (notesSave) notesSave.addEventListener('click', async () => {
      const msg = document.getElementById('dnotes-msg');
      const id = notesSave.dataset.id;
      const J = (body) => ({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      try {
        const priceCents = Math.round(parseFloat(document.getElementById('dedit-price').value) * 100);
        const bottleCap = parseInt(document.getElementById('dedit-cap').value, 10);
        if (priceCents > 0) await api(`/api/admin/drops/${id}/price`, J({ priceCents }));
        if (bottleCap >= 0) await api(`/api/admin/drops/${id}/cap`, J({ bottleCap }));
        await api(`/api/admin/drops/${id}/notes`, J({
          tastingNotes: document.getElementById('dnotes').value,
          origin: document.getElementById('dorigin').value,
          varietal: document.getElementById('dvarietal').value,
          elevation: document.getElementById('delevation').value,
          roast: document.getElementById('droast').value,
        }));
        state.editDrop = id; // stay on this drop after refresh
        msg.textContent = 'Saved ✓';
        showOrders();
      } catch (e) { msg.textContent = 'Failed: ' + e.message; }
    });
    // Two-bottle prototype: save / clear a drop's bottles.
    const prodsSave = document.getElementById('dprods-save');
    const prodsClear = document.getElementById('dprods-clear');
    const readSlot = (k) => {
      const name = (document.getElementById('dp' + k + '-name').value || '').trim();
      const priceCents = Math.round(parseFloat(document.getElementById('dp' + k + '-price').value) * 100);
      const bottleCap = parseInt(document.getElementById('dp' + k + '-cap').value, 10);
      if (!name || !(priceCents > 0) || !(bottleCap > 0)) return null;
      const val = (suffix) => { const el = document.getElementById('dp' + k + '-' + suffix); return el && el.value.trim() ? el.value.trim() : null; };
      return { name, priceCents, bottleCap,
        image: (document.getElementById('dp' + k + '-img').value || '').trim() || null,
        tastingNotes: document.getElementById('dp' + k + '-notes').value || null,
        origin: val('origin'), varietal: val('varietal'), elevation: val('elevation'), roast: val('roast') };
    };
    const postProducts = async (id, products, msgEl) => {
      const J = { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ products }) };
      try { const r = await api(`/api/admin/drops/${id}/products`, J); state.editDrop = id;
        msgEl.textContent = r.count > 1 ? `Saved — ${r.count} bottles ✓` : (r.count === 1 ? 'Saved — one bottle ✓' : 'Reverted to a single-bottle drop ✓');
        showOrders();
      } catch (e) { msgEl.textContent = 'Failed: ' + e.message; }
    };
    if (prodsSave) prodsSave.addEventListener('click', () => {
      const msg = document.getElementById('dprods-msg');
      const list = [readSlot('A'), readSlot('B')].filter(Boolean);
      if (!list.length) { msg.textContent = 'Fill Bottle A (name, price, bottles) first.'; return; }
      postProducts(prodsSave.dataset.id, list, msg);
    });
    if (prodsClear) prodsClear.addEventListener('click', () => {
      postProducts(prodsClear.dataset.id, [], document.getElementById('dprods-msg'));
    });
    // Per-bottle photo upload → fills that bottle's hidden image field + preview
    // (saved when you click "Save bottles").
    ['A', 'B'].forEach((k) => {
      const f = document.getElementById('dp' + k + '-file');
      if (!f) return;
      f.addEventListener('change', async () => {
        const file = f.files && f.files[0]; if (!file) return;
        const m = document.getElementById('dp' + k + '-imgmsg'); if (m) m.textContent = 'Uploading…';
        try {
          const url = await uploadImage(file);
          document.getElementById('dp' + k + '-img').value = url;
          const prev = document.getElementById('dp' + k + '-prev'); if (prev) { prev.src = url; prev.style.display = ''; }
          if (m) m.textContent = 'Uploaded ✓ — click Save bottles';
        } catch (e) { if (m) m.textContent = 'Upload failed: ' + e.message; }
      });
    });
    // Batch photo upload → saves to the drop immediately.
    const batchFile = document.getElementById('dbatch-file');
    if (batchFile) batchFile.addEventListener('change', async () => {
      const file = batchFile.files && batchFile.files[0]; if (!file) return;
      const m = document.getElementById('dbatch-msg'); if (m) m.textContent = 'Uploading…';
      try {
        const url = await uploadImage(file);
        await api(`/api/admin/drops/${batchFile.dataset.id}/image`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ image: url }) });
        const prev = document.getElementById('dbatch-prev'); if (prev) { prev.src = url; prev.style.display = ''; }
        if (m) m.textContent = 'Saved ✓';
      } catch (e) { if (m) m.textContent = 'Upload failed: ' + e.message; }
    });
    // Inline shipping-address editor: ✎ on a paid order opens a one-row form
    // under it. Saved corrections are what the Pirate Ship export prints.
    document.querySelectorAll('.oaddr').forEach((b) => b.addEventListener('click', () => {
      const open = document.getElementById('addr-editor');
      const wasMine = open && open.dataset.for === b.dataset.id;
      if (open) open.remove();
      if (wasMine) return; // second click on the same ✎ just closes it
      const ord = o.orders.find((x) => String(x.id) === b.dataset.id) || {};
      const a = ord.shipping_address || {};
      const f = (id, ph, val, w) => `<input id="${id}" placeholder="${ph}" value="${esc(val || '')}" style="${FLD_DARK};width:${w}px"/>`;
      const ed = document.createElement('tr');
      ed.id = 'addr-editor';
      ed.dataset.for = b.dataset.id;
      // Show the detected issue (if any) right where it's fixed, so you don't
      // have to hover the ⚠ to learn what's wrong.
      const issueHint = {
        'No shipping address': 'This order has no address at all — enter it below.',
        'No street number': 'Line 1 has no house/street number. Put the numbered street in “Street address” (e.g. "1881 N. Nash St") and the building/unit in “Apt / unit”.',
        'Missing street': 'The street address (line 1) is blank.',
        'Missing city': 'The city is blank.',
        'Missing state': 'The state is blank.',
        'Missing ZIP': 'The ZIP code is blank.',
        'Check ZIP': 'The ZIP doesn’t look like 5 digits (or ZIP+4) — check it.',
      };
      const banner = ord.addressIssue
        ? `<div style="color:#e0902a;font-weight:600;margin:4px 0 6px">⚠ ${esc(ord.addressIssue)}<span class="note" style="color:#e0902a;font-weight:400"> — ${esc(issueHint[ord.addressIssue] || 'fix the fields below before exporting')}</span></div>`
        : '';
      ed.innerHTML = `<td colspan="7">${banner}<div class="row-actions" style="flex-wrap:wrap;gap:8px;align-items:center;margin:4px 0">
          ${f('oa-name', 'Name', ord.shipping_name, 150)}
          ${f('oa-l1', 'Street address', a.line1, 210)}
          ${f('oa-l2', 'Apt / unit', a.line2, 110)}
          ${f('oa-city', 'City', a.city, 130)}
          ${f('oa-state', 'State', a.state, 60)}
          ${f('oa-zip', 'Zip', a.postal_code, 90)}
          <button class="btn" id="oa-save">Save address</button>
          <span class="note" id="oa-msg"></span></div></td>`;
      b.closest('tr').after(ed);
      document.getElementById('oa-save').addEventListener('click', async () => {
        const v = (id) => document.getElementById(id).value.trim();
        const msg = document.getElementById('oa-msg');
        msg.textContent = 'Saving…';
        try {
          await api(`/api/admin/orders/${b.dataset.id}/shipping`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ name: v('oa-name'), line1: v('oa-l1'), line2: v('oa-l2'),
                                   city: v('oa-city'), state: v('oa-state'), postal_code: v('oa-zip') }),
          });
          showOrders();
        } catch (e) { msg.textContent = 'Failed: ' + e.message; }
      });
    }));
    // Inline tracking editor: ✎ in the Tracking cell opens a one-row form to set,
    // fix, or clear an order's tracking number(s) for one-off cases (refund reship,
    // wrong number). Multiple numbers (split shipment) can be comma-separated.
    document.querySelectorAll('.otrack').forEach((b) => b.addEventListener('click', () => {
      const open = document.getElementById('track-editor');
      const wasMine = open && open.dataset.for === b.dataset.id;
      if (open) open.remove();
      if (wasMine) return;
      const ord = o.orders.find((x) => String(x.id) === b.dataset.id) || {};
      const nums = Array.isArray(ord.tracking_numbers) && ord.tracking_numbers.length
        ? ord.tracking_numbers.map((t) => t.tracking).filter(Boolean).join(', ')
        : (ord.tracking_number || '');
      const cur = ord.tracking_number
        ? `<a href="${esc(trackUrl(ord.tracking_number, ord.tracking_carrier))}" target="_blank" rel="noopener" style="margin-left:4px">open on ${esc(ord.tracking_carrier || 'USPS')} ↗</a>` : '';
      const ed = document.createElement('tr');
      ed.id = 'track-editor';
      ed.dataset.for = b.dataset.id;
      ed.innerHTML = `<td colspan="7"><div class="row-actions" style="flex-wrap:wrap;gap:8px;align-items:center;margin:4px 0">
          <input id="ot-num" placeholder="Tracking number(s) — comma-separate split shipments" value="${esc(nums)}" style="${FLD_DARK};width:360px"/>
          <input id="ot-carrier" placeholder="Carrier" value="${esc(ord.tracking_carrier || 'USPS')}" style="${FLD_DARK};width:80px"/>
          <button class="btn" id="ot-save">Save tracking</button>
          <span class="note">${cur} · empty = clear (marks un-shipped)</span>
          <span class="note" id="ot-msg"></span></div></td>`;
      b.closest('tr').after(ed);
      document.getElementById('ot-save').addEventListener('click', async () => {
        const msg = document.getElementById('ot-msg');
        msg.textContent = 'Saving…';
        try {
          await api(`/api/admin/orders/${b.dataset.id}/tracking`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ tracking: document.getElementById('ot-num').value, carrier: document.getElementById('ot-carrier').value.trim() }),
          });
          showOrders();
        } catch (e) { msg.textContent = 'Failed: ' + e.message; }
      });
    }));
    document.querySelectorAll('.drename').forEach((b) => b.addEventListener('click', async () => {
      const name = window.prompt('Batch name (this is the title shown on the buy page):', b.dataset.name || '');
      if (name === null) return; // cancelled
      try {
        await api(`/api/admin/drops/${b.dataset.id}/rename`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: name.trim() }),
        });
        showOrders();
      } catch (e) { document.getElementById('dmsg').textContent = 'Rename failed: ' + e.message; }
    }));
    document.querySelectorAll('.ddup').forEach((b) => b.addEventListener('click', async () => {
      if (!confirm('Duplicate this drop?\n\nCreates a new SCHEDULED copy — same name, price, bottles, photo and tasting card — dated the next Friday 9:00 AM Central. Sold/orders are not copied.\n\nA scheduled drop goes live by itself 30 minutes before that time. Use Reschedule to move the date, or clear it to keep the copy as a draft.')) return;
      try {
        await api(`/api/admin/drops/${b.dataset.id}/duplicate`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
        });
        showOrders();
      } catch (e) { document.getElementById('dmsg').textContent = 'Duplicate failed: ' + e.message; }
    }));
    document.querySelectorAll('.dopens').forEach((b) => b.addEventListener('click', async () => {
      const cur = b.dataset.opens ? utcToCentralWall(b.dataset.opens).replace('T', ' ') : nextFridayNineCentralWall().replace('T', ' ');
      const raw = window.prompt('New "opens" date & time in U.S. Central (CT), format YYYY-MM-DD HH:MM (24-hour), e.g. "2026-06-26 09:00". Change the date to move the day. Leave blank to clear.', cur);
      if (raw === null) return; // cancelled
      let opensAt = null;
      if (raw.trim()) {
        opensAt = centralWallToUtcISO(raw.trim());
        if (!opensAt) { document.getElementById('dmsg').textContent = 'Could not read that — use YYYY-MM-DD HH:MM (24-hour), e.g. 2026-06-26 09:00'; return; }
      }
      try {
        await api(`/api/admin/drops/${b.dataset.id}/opens`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ opensAt }),
        });
        showOrders();
      } catch (e) { document.getElementById('dmsg').textContent = 'Reschedule failed: ' + e.message; }
    }));
    document.querySelectorAll('.ddelete').forEach((b) => b.addEventListener('click', async () => {
      if (!confirm(`Delete the drop "${b.dataset.name || '(unnamed)'}"?\n\nThis can't be undone. (A drop with paid orders can't be deleted — close it instead.)`)) return;
      try {
        await api(`/api/admin/drops/${b.dataset.id}/delete`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
        });
        showOrders();
      } catch (e) { document.getElementById('dmsg').textContent = 'Delete failed: ' + e.message; }
    }));
    document.getElementById('dcreate').addEventListener('click', async () => {
      const name = document.getElementById('dname').value.trim();
      const priceCents = Math.round(parseFloat(document.getElementById('dprice').value) * 100);
      const bottleCap = parseInt(document.getElementById('dcap').value, 10);
      const opensRaw = document.getElementById('dopens').value;
      const opensAt = opensRaw ? centralWallToUtcISO(opensRaw) : null;
      const msg = document.getElementById('dmsg');
      if (!(priceCents > 0) || !(bottleCap > 0)) { msg.textContent = 'Set a price and bottle count.'; return; }
      try {
        await api('/api/admin/drops', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name, priceCents, bottleCap, opensAt }),
        });
        msg.textContent = 'Drop created (scheduled). It goes live by itself 30 min before its Opens time — or hit "Go live".';
        showOrders();
      } catch (e) { msg.textContent = 'Create failed: ' + e.message; }
    });
  } catch (e) { content().innerHTML = `<div class="err">${esc(e.message)}</div>`; }
}

// ───────── Email ─────────
const KIND_LABEL = { welcome: 'Welcome', blast: 'Blast', order: 'Order', shipping: 'Shipping' };
function toOpen(sec) {
  if (sec == null) return '';
  if (sec < 60) return sec + 's';
  if (sec < 3600) return Math.round(sec / 60) + 'm';
  if (sec < 86400) return Math.round(sec / 3600) + 'h';
  return Math.round(sec / 86400) + 'd';
}
function historyQuery() {
  const p = [];
  if (state.emailKind) p.push('kind=' + encodeURIComponent(state.emailKind));
  if (state.emailBlast) p.push('blastId=' + encodeURIComponent(state.emailBlast));
  return p.length ? '?' + p.join('&') : '';
}

// ───────── Email composer: visual blocks → email HTML + live preview ─────────
const CBLOCKS = [
  { type: 'headline', label: 'Headline' },
  { type: 'paragraph', label: 'Paragraph' },
  { type: 'button', label: 'Button' },
  { type: 'image', label: 'Image' },
  { type: 'divider', label: 'Divider' },
];
function cNewBlock(type) {
  if (type === 'headline') return { type, text: 'Headline' };
  if (type === 'paragraph') return { type, text: 'Write something…' };
  if (type === 'button') return { type, label: 'Shop the drop', url: 'https://wilhelmcoldbrew.com/buy' };
  if (type === 'image') return { type, url: '', link: '' };
  return { type: 'divider' };
}
// One block → the cream/serif email HTML we send. Mirrors the hand-built drops.
function cBlockHtml(b) {
  if (b.type === 'headline') return `<p style="margin:0 0 24px;font:italic 26px/1.3 Georgia,serif;color:#241a08;">${esc(b.text || '')}</p>`;
  if (b.type === 'paragraph') return `<p style="margin:0 0 24px;font:18px/1.55 Georgia,serif;color:#241a08;">${esc(b.text || '').replace(/\n/g, '<br/>')}</p>`;
  if (b.type === 'button') return `<p style="margin:0 0 26px;"><a href="${esc(b.url || '#')}" style="display:inline-block;background:#241a08;color:#f6efda;padding:13px 26px;border-radius:6px;text-decoration:none;font:600 16px Georgia,serif;">${esc(b.label || 'Shop the drop')}</a></p>`;
  if (b.type === 'image') { const im = `<img src="${esc(b.url || '')}" alt="" style="display:block;width:100%;max-width:472px;border-radius:6px;margin:0 auto 24px;"/>`; return b.link ? `<a href="${esc(b.link)}">${im}</a>` : im; }
  if (b.type === 'divider') return `<div style="margin:0 0 24px;border-top:1px solid rgba(36,26,8,0.18);"></div>`;
  return '';
}
// withFooter=true shows a faux unsubscribe line in the PREVIEW only; the real
// send leaves it off because sendBulk appends the live footer + tracking pixel.
function cBlocksToHtml(blocks, withFooter) {
  const inner = (blocks || []).map(cBlockHtml).join('\n');
  const footer = withFooter
    ? `<p style="margin:30px 0 0;font:12px Georgia,serif;color:rgba(36,26,8,0.5);">You’re on the Wilhelm list. <a href="#" style="color:rgba(36,26,8,0.6);">Unsubscribe</a></p>` : '';
  return `<!doctype html><html><head><meta charset="utf-8"/><meta name="viewport" content="width=device-width,initial-scale=1"/></head>`
    + `<body style="margin:0;padding:0;background:#f6efda;">`
    + `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f6efda;"><tr>`
    + `<td align="center" style="padding:40px 24px;"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:520px;">`
    + `<tr><td style="text-align:left;">${inner}${footer}</td></tr></table></td></tr></table></body></html>`;
}
function cBlockEditor(b, i) {
  const label = (CBLOCKS.find((x) => x.type === b.type) || {}).label || b.type;
  const head = `<div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:6px">`
    + `<span class="note">${esc(label)}</span>`
    + `<span><button class="btn ghost" data-act="up" title="Move up">↑</button> <button class="btn ghost" data-act="down" title="Move down">↓</button> <button class="btn ghost" data-act="del" title="Remove">✕</button></span></div>`;
  let fields = '';
  if (b.type === 'headline') fields = `<input class="fld" data-f="text" value="${esc(b.text || '')}"/>`;
  else if (b.type === 'paragraph') fields = `<textarea class="fld" rows="3" data-f="text">${esc(b.text || '')}</textarea>`;
  else if (b.type === 'button') fields = `<input class="fld" data-f="label" placeholder="Button text" value="${esc(b.label || '')}"/><input class="fld" data-f="url" placeholder="Link URL" value="${esc(b.url || '')}"/>`;
  else if (b.type === 'image') fields = `<input class="fld" data-f="url" placeholder="Image URL" value="${esc(b.url || '')}"/><input class="fld" data-f="link" placeholder="Link URL (optional)" value="${esc(b.link || '')}"/>`;
  else fields = `<div class="note">Horizontal rule.</div>`;
  return `<div data-i="${i}" style="border:1px solid rgba(232,194,74,0.18);border-radius:8px;padding:10px;margin-bottom:8px">${head}${fields}</div>`;
}
// Builds the composer UI inside #composer, wires the live preview + variant send.
function mountComposer(subs) {
  const host = document.getElementById('composer');
  if (!host) return;
  state.compose = state.compose || {
    subject: '', segment: 'all', device: 'mobile',
    blocks: [{ type: 'headline', text: 'It’s live.' }, { type: 'paragraph', text: 'This week’s batch is open.' }],
  };
  const C = state.compose;
  const vCount = {}; (subs.byVariant || []).forEach((v) => { vCount[v.variant] = v.n; });
  const segCount = () => (C.segment === 'all' ? subs.total : (vCount[C.segment] || 0));
  // Parse the optional "specific addresses" box into a deduped list.
  const parseList = () => {
    const seen = new Set();
    (C.list || '').split(/[\s,;]+/).forEach((s) => { const e = s.trim().toLowerCase(); if (e) seen.add(e); });
    return Array.from(seen);
  };
  const usingList = () => parseList().length > 0;
  const targetCount = () => (usingList() ? parseList().length : segCount());

  host.innerHTML = `
    <div style="display:grid;grid-template-columns:1fr 1fr;gap:20px;align-items:start">
      <div>
        <input class="fld" id="bsubj" placeholder="Subject line" value="${esc(C.subject)}"/>
        <div id="ceditor"></div>
        <div class="row-actions" style="margin-top:10px;flex-wrap:wrap">
          ${CBLOCKS.map((b) => `<button class="btn ghost" data-add="${b.type}">+ ${b.label}</button>`).join('')}
        </div>
        <hr style="border:0;border-top:1px solid rgba(232,194,74,0.15);margin:16px 0"/>
        <label class="note">Send to
          <select id="segment" style="${FLD_DARK}">
            <option value="all">Everyone (${num(subs.total)})</option>
            ${(subs.byVariant || []).map((v) => `<option value="${esc(v.variant)}" ${C.segment === v.variant ? 'selected' : ''}>${esc(v.variant)} (${num(v.n)})</option>`).join('')}
          </select>
        </label>
        <label class="note" style="display:block;margin-top:10px">Or send to specific addresses — overrides the menu above
          <textarea id="blist" rows="3" placeholder="alice@example.com, bob@example.com&#10;(comma, space, or newline separated)" style="${FLD_DARK};width:100%;resize:vertical;margin-top:6px">${esc(C.list || '')}</textarea>
        </label>
        <div class="row-actions" style="margin-top:10px;flex-wrap:wrap">
          <button class="btn" id="savedraft">Save draft</button>
          <button class="btn ghost" id="sendtest">Send test to me</button>
          <button class="btn" id="sendblast">Send to <span id="segn">${num(targetCount())}</span></button>
          <span class="note" id="emsg"></span>
        </div>
        <div class="note">Test goes to the from-address. Real sends are throttled and auto-append the unsubscribe footer + open tracking.</div>
      </div>
      <div>
        <div class="row-actions" style="justify-content:flex-end;margin-bottom:8px">
          <button class="btn ghost" data-dev="mobile">Mobile</button>
          <button class="btn ghost" data-dev="desktop">Desktop</button>
        </div>
        <iframe id="cframe" title="Email preview" style="width:100%;max-width:390px;height:560px;border:1px solid rgba(232,194,74,0.25);border-radius:8px;background:#f6efda;display:block;margin-left:auto"></iframe>
      </div>
    </div>`;

  function updatePreview() {
    const f = document.getElementById('cframe');
    if (f) { f.srcdoc = cBlocksToHtml(C.blocks, true); f.style.maxWidth = C.device === 'mobile' ? '390px' : '600px'; }
    const sn = document.getElementById('segn'); if (sn) sn.textContent = num(targetCount());
    const seg = document.getElementById('segment'); if (seg) seg.disabled = usingList();
  }
  function bindEditor() {
    document.querySelectorAll('#ceditor [data-f]').forEach((el) => {
      el.addEventListener('input', (e) => {
        const card = e.target.closest('[data-i]'); C.blocks[+card.dataset.i][e.target.dataset.f] = e.target.value; updatePreview();
      });
    });
    document.querySelectorAll('#ceditor [data-act]').forEach((el) => {
      el.addEventListener('click', (e) => {
        const i = +e.target.closest('[data-i]').dataset.i; const act = e.target.dataset.act;
        if (act === 'del') C.blocks.splice(i, 1);
        else if (act === 'up' && i > 0) { C.blocks.splice(i - 1, 0, C.blocks.splice(i, 1)[0]); }
        else if (act === 'down' && i < C.blocks.length - 1) { C.blocks.splice(i + 1, 0, C.blocks.splice(i, 1)[0]); }
        renderEditor(); updatePreview();
      });
    });
  }
  function renderEditor() {
    const ed = document.getElementById('ceditor');
    ed.innerHTML = C.blocks.length ? C.blocks.map((b, i) => cBlockEditor(b, i)).join('') : '<div class="note">Add a block to begin.</div>';
    bindEditor();
  }

  document.getElementById('bsubj').addEventListener('input', (e) => { C.subject = e.target.value; });
  document.getElementById('segment').addEventListener('change', (e) => { C.segment = e.target.value; updatePreview(); });
  document.getElementById('blist').addEventListener('input', (e) => { C.list = e.target.value; updatePreview(); });
  host.querySelectorAll('[data-add]').forEach((el) => el.addEventListener('click', () => { C.blocks.push(cNewBlock(el.dataset.add)); renderEditor(); updatePreview(); }));
  host.querySelectorAll('[data-dev]').forEach((el) => el.addEventListener('click', () => { C.device = el.dataset.dev; updatePreview(); }));

  document.getElementById('savedraft').addEventListener('click', async () => {
    const r = await api('/api/admin/email/draft', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ subject: C.subject, bodyHtml: cBlocksToHtml(C.blocks, false) }) }).catch(() => null);
    document.getElementById('emsg').textContent = r ? 'Draft saved.' : 'Save failed.';
  });
  const doSend = async (test) => {
    const msg = document.getElementById('emsg');
    const subject = (C.subject || '').trim();
    if (!subject || !C.blocks.length) { msg.textContent = 'Add a subject and at least one block.'; return; }
    const seg = C.segment;
    const list = parseList();
    const target = list.length
      ? `${list.length} specific address${list.length === 1 ? '' : 'es'}`
      : `${seg === 'all' ? 'everyone' : 'variant "' + seg + '"'} (${segCount()} people)`;
    if (!test && !confirm(`Send "${subject}" to ${target}?`)) return;
    msg.textContent = test ? 'Sending test…' : 'Sending…';
    try {
      const body = { subject, bodyHtml: cBlocksToHtml(C.blocks, false), test };
      if (!test && list.length) body.recipients = list;
      else if (!test && seg !== 'all') body.variant = seg;
      const r = await api('/api/admin/email/send', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      msg.textContent = test ? 'Test sent to the from-address.' : `Sending to ${num(r.recipientCount || 0)} — watch Blast history for progress.`;
      if (!test) setTimeout(showEmail, 800);
    } catch (e) { msg.textContent = 'Send failed: ' + e.message; }
  };
  document.getElementById('sendtest').addEventListener('click', () => doSend(true));
  document.getElementById('sendblast').addEventListener('click', () => doSend(false));

  renderEditor(); updatePreview();
}

// ───────────────────────── Bot Catcher ─────────────────────────
// Flagged-but-never-rejected signups. Opening the tab marks them seen (badge
// clears); each row can be kept ("looks real") or removed from the list.
const BOT_REASONS = {
  honeypot: 'filled the invisible field',
  instant: 'submitted in under 2s',
  dotted: 'dot-scattered gmail alias',
  disposable: 'throwaway email domain',
  'ip-burst': 'burst of signups from one device',
  retry: 'sent the retry-confirm flag',
};
// Turn one raw flag token into human text. 'instant:342' shows the real speed —
// a script clocks well under a second (no human types an email that fast); a
// value near 2s is borderline and worth the benefit of the doubt.
function botReasonLabel(f) {
  if (f.startsWith('instant:')) {
    const ms = parseInt(f.slice(8), 10);
    return Number.isFinite(ms) ? `submitted in ${(ms / 1000).toFixed(ms < 1000 ? 2 : 1)}s` : 'submitted in under 2s';
  }
  return BOT_REASONS[f] || f;
}
async function showBotCatcher() {
  loading();
  try {
    const d = await api('/api/admin/botcatcher' + funnelQuery('botWin'));
    state.botUnseen = 0;
    paintBotBadges();
    const w = d.window || { bots: 0, rejected: 0, real: 0, total: 0, byReason: {} };
    const bailed = (d.challenge && d.challenge.abandoned) || 0;    // saw the sub-2s prompt, never confirmed
    const botsAll = (w.bots || 0) + (w.rejected || 0) + bailed;    // flagged + auto-rejected + bailed = every bot caught
    const attemptsAll = (w.real || 0) + botsAll;                   // + real humans = all signup attempts
    const botRate = attemptsAll ? Math.round((100 * botsAll) / attemptsAll) : 0;
    const br = w.byReason || {};
    const reasonBits = [['honeypot', br.honeypot, 'invisible field'], ['instant', br.instant, 'too fast'], ['dotted', br.dotted, 'gmail alias'], ['disposable', br.disposable, 'throwaway domain'], ['ipburst', br.ipburst, 'device burst'], ['retry', br.retry, 'sent the retry flag']]
      .filter(([, n]) => n > 0).map(([, n, l]) => `${l} ${num(n)}`).join(' · ');
    // ms → readable seconds (2 decimals under 1s, else 1). Used for signup timing.
    const secs = (ms) => (ms == null ? '—' : `${(ms / 1000).toFixed(ms < 1000 ? 2 : 1)}s`);
    const t = d.timing || { n: 0 };
    // Challenge activity is the REAL browser-modal record (from the beacon), not
    // the retry flag — a bot POSTing straight to the API can send retry:true
    // without ever loading the page, so it must not count as "hit the prompt".
    const ch = d.challenge || { abandoned: 0, confirmed: 0, rows: [] };
    const chThrough = ch.confirmed || 0;   // saw the modal and tapped through
    const chBailed = ch.abandoned || 0;    // saw the modal and walked away
    const chSaw = chThrough + chBailed;
    const cards = `
      <div class="cards">
        <div class="card"><div class="k">Real signups</div><div class="v"${w.real ? ' style="color:var(--good)"' : ''}>${num(w.real)}</div><div class="k2">humans in this window</div></div>
        <div class="card"><div class="k">Bots caught</div><div class="v"${botsAll ? ' style="color:var(--bad)"' : ''}>${num(botsAll)}</div><div class="k2">${[w.rejected && `${num(w.rejected)} auto-rejected`, w.bots && `${num(w.bots)} flagged`, bailed && `${num(bailed)} bailed`].filter(Boolean).join(' · ') || 'none caught'}${w.bots && w.replied ? `<br/><span style="color:var(--good)">${num(w.replied)} of the flagged replied — real</span>` : ''}</div></div>
        <div class="card"><div class="k">Bot rate</div><div class="v">${attemptsAll ? botRate + '<small>%</small>' : '—'}</div><div class="k2">${num(botsAll)} of ${num(attemptsAll)} attempts</div></div>
        <div class="card"><div class="k">Bots that ordered</div><div class="v" style="color:${(d.botsPurchased && d.botsPurchased.n) ? 'var(--bad)' : 'var(--good)'}">${num((d.botsPurchased && d.botsPurchased.n) || 0)}</div><div class="k2">${(d.botsPurchased && d.botsPurchased.n) ? `⚠ a caught bot has a paid order — check: ${(d.botsPurchased.emails || []).map(esc).join(', ')}` : 'none of the caught bots placed an order ✓'}</div></div>
        <div class="card"><div class="k">Typical real signup</div><div class="v">${t.n ? secs(t.median) : '—'}</div><div class="k2">${t.n ? `median of ${num(t.n)} timed · fastest ${secs(t.fastest)}` : 'no timed signups yet'}</div></div>
        <div class="card"><div class="k">Challenge</div><div class="v"${chBailed ? ' style="color:var(--bad)"' : ''}>${chSaw ? num(chSaw) : '0'}</div><div class="k2">${chSaw ? `saw the prompt · <span style="color:var(--good)">${num(chThrough)} tapped through</span> · ${num(chBailed)} walked away` : 'no real visitor has hit the sub-2s prompt yet'}</div></div>
      </div>`;
    // ONE list of every bot caught this window — soft-flagged (still on the list),
    // auto-rejected (definitive, never listed), and bailed (saw the sub-2s prompt,
    // never confirmed) — sorted together. A symbol marks each kind.
    const SYM = {
      reject: '<span title="Auto-rejected — definitive bot, never added to the list or counted" style="color:var(--bad,#c0574f);font-weight:800">⛔</span>',
      bailed: '<span title="Bailed the ‘one more tap’ prompt — never confirmed, never joined" style="color:var(--dim)">🚫</span>',
      flagged: '<span title="Flagged, but still on the list until you act" style="color:var(--gold,#e8c24a)">⚑</span>',
    };
    const allBots = [
      ...d.rows.map((r) => ({ ...r, kind: 'flagged' })),
      ...(d.rejects || []).map((r) => ({ ...r, kind: 'reject' })),
      ...(ch.rows || []).map((r) => ({ ...r, kind: 'bailed' })),
    ].sort((a, b) => new Date(b.created_at) - new Date(a.created_at));
    const under7 = allBots.filter((r) => r.elapsed_ms != null && r.elapsed_ms < 7000).length;
    const rows = allBots.map((r) => `<tr${r.was_new ? ' style="background:rgba(200,60,40,.07)"' : ''}>
        <td style="white-space:nowrap">${SYM[r.kind] || ''} ${ago(r.created_at)}${r.was_new ? ' <span class="redbadge">new</span>' : ''}</td>
        <td style="word-break:break-all">${esc(r.email)}${r.kind === 'flagged' && r.replied ? ' <span style="color:var(--good);font-weight:700" title="This address replied to one of your emails — a real person, not a bot">✉ replied</span>' : ''}</td>
        <td>${r.kind === 'bailed' ? '<span class="note">bailed the challenge</span>' : String(r.bot_flag || '').split(',').map((f) => `<span class="note">${esc(botReasonLabel(f))}</span>`).join('<br/>')}</td>
        <td class="num" style="white-space:nowrap">${r.elapsed_ms == null ? '<span class="note">—</span>'
          : `<span style="${r.elapsed_ms < 7000 ? 'color:var(--bad,#c0574f);font-weight:700' : 'color:var(--dim)'}" title="page-open → submit">${secs(r.elapsed_ms)}${r.elapsed_ms < 7000 ? ' ⚡' : ''}</span>`}</td>
        <td>${r.kind === 'bailed' ? '<span class="note">—</span>' : (r.utm_source ? esc(srcName(r.utm_source)) + (r.utm_content ? ' / ' + esc(r.utm_content) : '') : '<span class="note">direct</span>')}</td>
        <td class="num" style="white-space:nowrap">${r.session_id ? `<button class="btn ghost bc-journey" data-sid="${esc(r.session_id)}" style="padding:2px 10px" title="Open this visitor's Journey replay">Journey →</button> ` : ''}${r.kind === 'flagged'
          ? `<button class="btn ghost bc-keep" data-id="${r.id}" style="padding:2px 10px">Looks real</button>
             <button class="btn ghost bc-remove" data-id="${r.id}" data-email="${esc(r.email)}" style="padding:2px 10px;color:var(--bad,#c0574f)">Remove</button>`
          : r.kind === 'reject'
          ? `<button class="btn ghost bc-restore" data-id="${r.id}" data-email="${esc(r.email)}" style="padding:2px 10px">Not a bot</button>`
          : ''}</td></tr>`).join('');
    content().innerHTML = winbar('botWin') + cards + `
      <div class="note" style="margin:8px 0 12px">Every bot caught in this window, in one list. <b style="color:var(--bad,#c0574f)">⛔ auto-rejected</b> — definitive (invisible field + under 7s or the challenge), never added or counted; <b>Not a bot</b> restores one. <b style="color:var(--dim)">🚫 bailed</b> — hit the “one more tap” prompt and never confirmed, so never joined. <b style="color:var(--gold,#e8c24a)">⚑ flagged</b> — still on the list until you act: <b>Looks real</b> keeps them, <b>Remove</b> takes them off. <b>Speed</b> is page-open → submit; ⚡ under 7s${allBots.length ? ` (<b style="color:var(--bad,#c0574f)">${num(under7)}</b> of ${num(allBots.length)})` : ''}.${d.rejectsTotal ? ` ${num(d.rejectsTotal)} auto-rejected all-time.` : ''}${d.cleared ? ` <span class="note">${num(d.cleared)} previously marked real.</span>` : ''}</div>
      <table><thead><tr><th>When</th><th>Email</th><th>Why flagged</th><th class="num">Speed</th><th>Source</th><th></th></tr></thead>
        <tbody>${rows || '<tr><td class="note" colspan="6">Nothing caught in this window.</td></tr>'}</tbody></table>`;
    wireWinbar(showBotCatcher, 'botWin');
    document.querySelectorAll('.bc-journey').forEach((b) => b.addEventListener('click', () => {
      state.journeySid = b.dataset.sid; switchTab('journey');
    }));
    document.querySelectorAll('.bc-restore').forEach((b) => b.addEventListener('click', async () => {
      if (!confirm(`Restore ${b.dataset.email} to the list?\n\nThis adds them as a real subscriber and sends the welcome email.`)) return;
      try { await api(`/api/admin/botcatcher/reject/${b.dataset.id}/restore`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }); showBotCatcher(); }
      catch (e) { alert('Failed: ' + e.message); }
    }));
    document.querySelectorAll('.bc-keep').forEach((b) => b.addEventListener('click', async () => {
      try { await api(`/api/admin/botcatcher/${b.dataset.id}/keep`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }); showBotCatcher(); }
      catch (e) { alert('Failed: ' + e.message); }
    }));
    document.querySelectorAll('.bc-remove').forEach((b) => b.addEventListener('click', async () => {
      if (!confirm(`Remove ${b.dataset.email} from the list?\n\nThis deletes the subscriber — they get no future drop emails and disappear from signup counts.`)) return;
      try { await api(`/api/admin/botcatcher/${b.dataset.id}/remove`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }); showBotCatcher(); }
      catch (e) { alert('Failed: ' + e.message); }
    }));
  } catch (e) { content().innerHTML = `<div class="note">Failed to load: ${esc(e.message)}</div>`; }
}

async function showEmail() {
  loading();
  try {
    const [subs, blasts, history, mcStatus, smsStatus] = await Promise.all([
      api('/api/admin/subscribers'),
      api('/api/admin/email/blasts'),
      api('/api/admin/email/history' + historyQuery()),
      api('/api/admin/mailchimp/status').catch(() => null),
      api('/api/admin/sms/status').catch(() => null),
    ]);
    // Mailchimp freshness — when the automatic push and the manual catch-up last ran.
    const mcS = mcStatus || {};
    const mcMan = mcS.manual
      ? `Last full sync (manual): <b>${ago(mcS.manual.at)}</b> — added ${num(mcS.manual.added || 0)}, opted-out ${num(mcS.manual.optedOut || 0)}`
      : 'Last full sync (manual): <b>never</b>';
    const mcAuto = mcS.auto
      ? `Last automatic push: <b>${ago(mcS.auto.at)}</b>${mcS.auto.kind ? ` (${esc(mcS.auto.kind)})` : ''}`
      : 'Last automatic push: <b>none yet</b>';
    const mcHold = mcS.holdActive
      ? '<br/><span style="color:var(--gold,#e8c24a)">● Friday hold is active — new signups aren’t auto-pushing right now (they’ll reconcile on the next full sync)</span>'
      : '';
    const mcSyncLine = `<div class="note" id="mc-sync-status" style="margin-top:10px;line-height:1.7">${mcMan}<br/>${mcAuto}${mcHold}</div>`;
    const bvRows = subs.byVariant.map((r) => `<tr><td>${esc(r.variant)}</td><td class="num">${num(r.n)}</td></tr>`).join('');
    const byAdRows = (subs.byAd || []).map((r) =>
      `<tr><td>${esc(srcName(r.source))}</td><td>${esc(r.campaign)}</td><td>${esc(r.content)}</td><td class="num">${num(r.n)}</td></tr>`).join('');
    // Recent signups can run to 100 rows — collapse to a preview with a toggle so
    // the rest of the email tab isn't buried below a long list.
    const RECENT_PREVIEW = 10;
    const recent = subs.recent.map((r, i) =>
      `<tr${i >= RECENT_PREVIEW ? ' class="recent-extra" hidden' : ''}><td>${esc(r.email)}</td><td>${esc(r.variant || '—')}</td><td>${esc(r.country || '')}</td><td>${esc((r.created_at || '').slice(0, 10))}</td><td class="num"><button class="btn ghost sub-del" data-id="${r.id}" data-email="${esc(r.email)}" style="padding:2px 9px;color:var(--bad,#c0574f)">Delete</button></td></tr>`).join('');
    // Archived (soft-deleted) subscribers — restorable, never emailed.
    const archivedRows = (subs.archived || []).length
      ? subs.archived.map((r) => `<tr><td style="word-break:break-all">${esc(r.email)}</td><td>${esc((r.created_at || '').slice(0, 10))}</td><td>${esc(ago(r.archived_at))}</td><td class="num"><button class="btn ghost sub-restore" data-id="${r.id}" data-email="${esc(r.email)}" style="padding:2px 9px">Restore</button></td></tr>`).join('')
      : '<tr><td class="note" colspan="4">Nobody archived.</td></tr>';
    const recentToggle = subs.recent.length > RECENT_PREVIEW
      ? `<button class="btn ghost" id="recent-toggle" data-expanded="0">Show all ${num(subs.recent.length)} ↓</button>`
      : '';
    // "Bought?" — flags churned CUSTOMERS (they've paid before) vs churned browsers.
    // Recent buyers (last 60 days) glow red: losing them from the list costs real money.
    const boughtCell = (r) => {
      if (!r.order_count) return '<td class="note">—</td>';
      const recent = r.last_paid_at && (Date.now() - new Date(r.last_paid_at).getTime()) < 60 * 86400000;
      const label = `${num(r.order_count)} order${r.order_count > 1 ? 's' : ''} · ${money(r.total_cents)} · last ${ago(r.last_paid_at)}`;
      return `<td style="${recent ? 'color:var(--bad);font-weight:700' : 'color:var(--gold)'}">${esc(label)}${recent ? ' ⚠' : ''}</td>`;
    };
    const unsubRows = (subs.unsubRecent || []).length
      ? subs.unsubRecent.map((r) => `<tr><td>${esc(r.email)}</td><td>${esc(ago(r.unsubscribed_at))}</td>${boughtCell(r)}</tr>`).join('')
      : '<tr><td class="note" colspan="3">No unsubscribes yet.</td></tr>';
    const blastHistory = blasts.blasts.length
      ? blasts.blasts.map((b) => {
          // "Not sent" = failures + never-attempted (a blocked blast folds both in).
          // Highlight it when non-zero so partial/blocked blasts stand out, and
          // base the open rate on who actually RECEIVED it, not the full list.
          const notSent = (b.failed_count || 0);
          const notSentCell = notSent > 0
            ? `<span style="color:var(--bad)">${num(notSent)}</span>`
            : '<span class="note">0</span>';
          const statusCell = b.status === 'blocked'
            ? `<span style="color:var(--bad)">${esc(b.status)}</span>`
            : esc(b.status);
          // Unsubscribes attributed to this send's window (see /email/blasts).
          const unsub = (b.unsubscribed || 0);
          const unsubCell = unsub > 0 ? `<span style="color:var(--bad)">${num(unsub)}</span>` : '<span class="note">0</span>';
          return `<tr><td>${esc(b.subject || '(no subject)')}</td><td>${statusCell}</td><td class="num">${num(b.recipient_count)}</td><td class="num">${num(b.sent_count)}</td><td class="num">${notSentCell}</td><td class="num">${num(b.opened)} (${pct(b.opened, b.sent_count)})</td><td class="num">${unsubCell}</td><td>${esc((b.created_at || '').slice(0, 10))}</td><td><button class="btn ghost bresend" data-id="${b.id}" data-subject="${esc(b.subject || '(no subject)')}">Resend…</button></td></tr>`;
        }).join('')
      : '<tr><td class="note" colspan="9">No blasts yet.</td></tr>';
    const wel = blasts.welcome || { sent: 0, opened: 0 };

    // Open-rate-by-type summary + per-send history.
    const kindRows = (blasts.byKind || []).length
      ? blasts.byKind.map((r) => `<tr><td>${esc(KIND_LABEL[r.kind] || r.kind)}</td><td class="num">${num(r.sent)}</td><td class="num">${num(r.opened)}</td><td class="num">${pct(r.opened, r.sent)}</td></tr>`).join('')
      : '<tr><td class="note" colspan="4">No sends yet.</td></tr>';
    const kindOptions = ['', 'welcome', 'blast', 'order'].map((k) =>
      `<option value="${k}" ${state.emailKind === k ? 'selected' : ''}>${k ? (KIND_LABEL[k] || k) : 'All types'}</option>`).join('');
    const blastOptions = `<option value="">All blasts</option>` + blasts.blasts.map((b) =>
      `<option value="${b.id}" ${String(state.emailBlast) === String(b.id) ? 'selected' : ''}>${esc((b.subject || '(no subject)') + ' — ' + (b.created_at || '').slice(0, 10))}</option>`).join('');
    const openCell = (r) => r.first_open_at
      ? `<span style="color:var(--good)">✓ ${esc(toOpen(r.seconds_to_open))}</span>`
      : '<span class="note">—</span>';
    const sendRows = history.sends.length
      ? history.sends.map((r) => `<tr>
          <td>${esc(ago(r.sent_at))}</td>
          <td>${esc(KIND_LABEL[r.kind] || r.kind)}</td>
          <td>${esc(r.email)}</td>
          <td>${esc(r.subject || '—')}</td>
          <td>${openCell(r)}</td>
          <td class="num">${num(r.opens)}</td></tr>`).join('')
      : '<tr><td class="note" colspan="6">No sends match this filter.</td></tr>';

    content().innerHTML = `
      <div class="cards">
        <div class="card"><div class="k">List size</div><div class="v">${num(subs.total)}</div></div>
        <div class="card"><div class="k">New (7d)</div><div class="v">${num(subs.last7)}</div></div>
        <div class="card"><div class="k">Welcome open rate</div><div class="v">${pct(wel.opened, wel.sent)}</div></div>
        <div class="card"><div class="k">Welcomes opened</div><div class="v">${num(wel.opened)}<small>/${num(wel.sent)}</small></div></div>
        <div class="card"><div class="k">Unsubscribed</div><div class="v">${num(subs.unsubTotal || 0)}<small>${(subs.unsubLast7 || 0) > 0 ? ` · ${num(subs.unsubLast7)} in 7d` : ''}</small></div></div>
      </div>
      <div class="row-actions">
        <a class="btn" href="/api/admin/subscribers?format=csv">Export CSV</a>
        <a class="btn" href="/api/admin/subscribers?format=emails">Export emails (X / Meta)</a>
        <span class="note">Friday Drop list</span>
      </div>
      <div class="grid2">
        <div>
          <h3>By variant</h3>
          <table><thead><tr><th>Variant</th><th class="num">Subscribers</th></tr></thead><tbody>${bvRows}</tbody></table>
        </div>
        <div>
          <h3>Recent signups</h3>
          <table><thead><tr><th>Email</th><th>Variant</th><th>Country</th><th>Date</th><th></th></tr></thead><tbody>${recent || '<tr><td class="note" colspan="5">None yet.</td></tr>'}</tbody></table>
          ${recentToggle}
        </div>
      </div>

      <h3>Signups by ad <span class="note">(first-party — source / campaign / ad)</span></h3>
      <table><thead><tr><th>Source</th><th>Campaign</th><th>Ad (utm_content)</th><th class="num">Signups</th></tr></thead><tbody>${byAdRows || '<tr><td class="note" colspan="4">No tagged signups yet — tag your X ad URLs with ?utm_source=x&utm_campaign=…&utm_content=ad-name.</td></tr>'}</tbody></table>

      <h3>Recent unsubscribes <span class="note">(${num(subs.unsubTotal || 0)} total · who dropped off and when)</span></h3>
      <table><thead><tr><th>Email</th><th>When</th><th>Bought?</th></tr></thead><tbody>${unsubRows}</tbody></table>

      <h3>Archived <span class="note">(${num(subs.archivedTotal || 0)} removed by you · off the list, never emailed — restore anytime)</span></h3>
      <table><thead><tr><th>Email</th><th>Signed up</th><th>Archived</th><th></th></tr></thead><tbody>${archivedRows}</tbody></table>

      <h3>Mailchimp sync <span class="note">(keep this list and the Mailchimp audience matching, both directions)</span></h3>
      <div class="note">With MAILCHIMP_API_KEY set on the server, new signups and unsubscribes flow to Mailchimp automatically as they happen. The button below is the catch-up pass: it pulls Mailchimp's unsubscribes + bounces into this list, adds any active subscribers Mailchimp is missing, and opts out anyone who unsubscribed here but is still subscribed there. It never re-subscribes someone who opted out on either side. No API key? Paste Mailchimp's unsubscribed-contacts export below instead (Audience → All contacts → filter Email marketing = Unsubscribed → export).</div>
      <div class="row-actions" style="margin-top:10px">
        <button class="btn" id="mc-pull">Sync with Mailchimp</button>
        <span class="note">two-way — needs MAILCHIMP_API_KEY set on the server</span>
      </div>
      ${mcSyncLine}
      <div class="row-actions" style="margin-top:12px">
        <button class="btn" id="mc-sms">Sync SMS contacts to Mailchimp</button>
        <span class="note">pushes everyone who opted into texts; shows Mailchimp's exact reason if any are rejected</span>
      </div>
      <div class="row-actions" style="margin-top:8px">
        <button class="btn ghost" id="mc-sms-check">Check Mailchimp SMS status</button>
        <button class="btn ghost" id="mc-sms-csv">Download SMS contacts (CSV)</button>
        <button class="btn" id="mc-sms-copy">Copy CSV for Mailchimp</button>
        <span class="note">Check = read back what Mailchimp really stored · Download = save a .csv file · Copy = grab the values to paste straight into Mailchimp</span>
      </div>
      <div class="note" id="mc-sms-msg" style="white-space:pre-wrap;margin-top:6px"></div>
      <textarea id="mc-sms-csv-out" rows="6" readonly hidden placeholder="SMS CSV will appear here" style="${FLD_DARK};width:100%;max-width:680px;margin-top:8px;display:block;font-family:monospace;font-size:12px"></textarea>
      <textarea id="mc-paste" rows="4" placeholder="…or paste unsubscribed addresses / the whole Mailchimp export here" style="${FLD_DARK};width:100%;max-width:680px;margin-top:10px;display:block"></textarea>
      <div class="row-actions" style="margin-top:8px">
        <button class="btn" id="mc-preview">Preview</button>
        <button class="btn" id="mc-apply" hidden></button>
      </div>
      <div class="note" id="mc-msg" style="white-space:pre-wrap"></div>

      <h3>Text alerts <span class="note">(Twilio SMS — send the drop link, or schedule it 10 min early)</span></h3>
      ${smsPanel(smsStatus)}
      <div class="note" id="sms-msg" style="white-space:pre-wrap;margin-top:8px"></div>

      <h3>Compose email</h3>
      <div id="composer"></div>

      <h3>Blast history</h3>
      <table><thead><tr><th>Subject</th><th>Status</th><th class="num">Recipients</th><th class="num">Sent</th><th class="num">Not sent</th><th class="num">Opened</th><th class="num">Unsub</th><th>Created</th><th></th></tr></thead><tbody>${blastHistory}</tbody></table>
      <div class="note" id="resend-msg"></div>

      <h3>Open rate by type</h3>
      <table><thead><tr><th>Type</th><th class="num">Sent</th><th class="num">Opened</th><th class="num">Open rate</th></tr></thead><tbody>${kindRows}</tbody></table>

      <h3>Send history</h3>
      <div class="row-actions" style="align-items:center;flex-wrap:wrap">
        <label class="note">Type <select id="hkind" style="${FLD_DARK}">${kindOptions}</select></label>
        <label class="note">Blast <select id="hblast" style="${FLD_DARK}">${blastOptions}</select></label>
      </div>
      <table><thead><tr><th>When</th><th>Type</th><th>To</th><th>Subject</th><th>Opened</th><th class="num">Opens</th></tr></thead><tbody>${sendRows}</tbody></table>
      <div class="note">Open rates are directional — Apple Mail &amp; Gmail prefetch images, which inflates opens. "Opened" shows time from send to first open.</div>`;

    mountComposer(subs);

    // Mailchimp unsubscribe sync: paste → preview → apply, or one-click API pull.
    // These read the server's error body (the plain api() helper throws away the
    // message, and the "key not set" error carries the setup instructions).
    const mcPost = async (path, body) => {
      const r = await fetch(path, {
        method: 'POST', credentials: 'include',
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}),
      });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(j.error || ('HTTP ' + r.status));
      return j;
    };
    const mcMsg = document.getElementById('mc-msg');
    const mcApply = document.getElementById('mc-apply');
    const mcList = (arr) => arr.slice(0, 20).join(', ') + (arr.length > 20 ? ` … +${num(arr.length - 20)} more` : '');
    const mcSummary = (r) => {
      const lines = [];
      if (r.applied) lines.push(`Marked ${num(r.marked.length)} unsubscribed — they won't get any more sends from here.` + (r.marked.length ? ` (${mcList(r.marked)})` : ''));
      else lines.push(r.marked.length ? `${num(r.marked.length)} will be marked unsubscribed: ${mcList(r.marked)}` : 'Nothing new to mark.');
      if (r.already.length) lines.push(`${num(r.already.length)} already unsubscribed here (no change).`);
      if (r.notFound.length) lines.push(`${num(r.notFound.length)} not on this list — Mailchimp-only contacts, nothing to sync: ${mcList(r.notFound)}`);
      if (r.audiences) lines.push('Checked Mailchimp audience' + (r.audiences.length > 1 ? 's' : '') + ': ' + r.audiences.map((a) => `${a.name} (${num(a.fetched)} opted out/bounced)`).join(', '));
      if (r.push) {
        lines.push(`Pushed to Mailchimp (${r.push.audience}): ${num(r.push.added)} missing signups added, ${num(r.push.optedOut)} of our unsubscribes opted out there.`);
        if (r.push.smsAdded) lines.push(`📱 ${num(r.push.smsAdded)} SMS opt-in${r.push.smsAdded === 1 ? '' : 's'} synced to Mailchimp.`);
        if (r.push.errorCount) lines.push(`⚠ ${num(r.push.errorCount)} address${r.push.errorCount === 1 ? '' : 'es'} Mailchimp wouldn't accept (invalid or fake — they stay on your Wilhelm list, they just can't sync to Mailchimp): ${mcList(r.push.errors)}`);
      }
      return lines.join('\n');
    };
    // After an apply, re-render the tab so the counts/tables update, then restore
    // the result message onto the freshly created element.
    const mcFinish = async (msg) => { await showEmail(); document.getElementById('mc-msg').textContent = msg; };
    document.getElementById('mc-preview').addEventListener('click', async () => {
      mcMsg.textContent = 'Checking…'; mcApply.hidden = true;
      try {
        const r = await mcPost('/api/admin/subscribers/unsubscribe-import', { text: document.getElementById('mc-paste').value });
        mcMsg.textContent = mcSummary(r);
        if (r.marked.length) { mcApply.hidden = false; mcApply.textContent = `Mark ${num(r.marked.length)} unsubscribed`; }
      } catch (e) { mcMsg.textContent = 'Preview failed: ' + e.message; }
    });
    mcApply.addEventListener('click', async () => {
      mcMsg.textContent = 'Marking…'; mcApply.hidden = true;
      try {
        const r = await mcPost('/api/admin/subscribers/unsubscribe-import', { text: document.getElementById('mc-paste').value, apply: true });
        await mcFinish(mcSummary(r));
      } catch (e) { mcMsg.textContent = 'Import failed: ' + e.message; }
    });
    document.getElementById('mc-pull').addEventListener('click', async () => {
      mcMsg.textContent = 'Syncing with Mailchimp (both directions)…'; mcApply.hidden = true;
      try {
        const r = await mcPost('/api/admin/mailchimp/sync');
        // Reflect the fresh sync in the "last sync" line without a full reload.
        const st = document.getElementById('mc-sync-status');
        if (st && st.innerHTML.indexOf('<br/>') >= 0) {
          const rest = st.innerHTML.slice(st.innerHTML.indexOf('<br/>'));
          st.innerHTML = `Last full sync (manual): <b>just now</b> — added ${num((r.push && r.push.added) || 0)}, opted-out ${num((r.push && r.push.optedOut) || 0)}` + rest;
        }
        await mcFinish(mcSummary(r));
      } catch (e) { mcMsg.textContent = 'Sync failed: ' + e.message; }
    });
    // Dedicated SMS push — surfaces Mailchimp's exact rejection so a silent
    // "0 SMS contacts" problem becomes a readable reason.
    const smsBtn = document.getElementById('mc-sms');
    const smsMsg = document.getElementById('mc-sms-msg');
    if (smsBtn) smsBtn.addEventListener('click', async () => {
      smsBtn.disabled = true; smsMsg.textContent = 'Pushing SMS contacts to Mailchimp…';
      try {
        const r = await mcPost('/api/admin/mailchimp/sms-sync');
        const out = [];
        out.push(`Audience: ${r.audience}`);
        out.push(`Pushed ${num(r.pushed)} of ${num(r.attempted)} pending · ${num(r.synced)} SMS contacts now synced${r.stillPending ? ` · ${num(r.stillPending)} still pending` : ''}.`);
        if (r.failed) {
          out.push(`⚠ ${num(r.failed)} rejected by Mailchimp — exact reason${r.failed === 1 ? '' : 's'}:`);
          out.push(...r.errors.map((e) => `  • ${e.email} (${e.phone || 'no #'}): ${e.detail}`));
        } else if (!r.attempted) {
          out.push('Nothing pending — every SMS opt-in is already synced (or none have a stored number).');
        } else {
          out.push('All good — no rejections. Give Mailchimp a minute to show them under SMS subscribers.');
        }
        smsMsg.textContent = out.join('\n');
      } catch (e) { smsMsg.textContent = 'SMS sync failed: ' + e.message; }
      finally { smsBtn.disabled = false; }
    });
    // Read back what Mailchimp actually stored — the truth when "N synced" here
    // disagrees with "0 subscribers" in Mailchimp.
    const smsCheck = document.getElementById('mc-sms-check');
    if (smsCheck) smsCheck.addEventListener('click', async () => {
      smsCheck.disabled = true; smsMsg.textContent = 'Reading back what Mailchimp actually stored…';
      try {
        const r = await api('/api/admin/mailchimp/sms-check');
        const c = r.config || {};
        const out = [];
        // Connection first: is the key there, and which audience does it point at?
        out.push(`Mailchimp API key: ${c.keySet ? 'set (datacenter ' + (c.datacenter || '?') + ')' : 'NOT SET in Render'}`);
        out.push(`MAILCHIMP_LIST_ID: ${c.listIdEnv || '(not set — using the account’s only audience)'}`
          + (c.audienceId ? ` → audience "${c.audienceName || '?'}" (API id ${c.audienceId})` : ''));
        if (r.counts) out.push(`On the site: ${num(r.counts.consented)} SMS opt-ins · ${num(r.counts.synced)} marked synced to Mailchimp`
          + (r.phoneOnlyLeads ? ` · ${num(r.phoneOnlyLeads)} phone-only (no email — CSV import only)` : ''));
        if (c.problem) {
          out.push('', `✗ ${c.problem}`, 'Until this is fixed, no SMS opt-in from the site reaches Mailchimp.');
          smsMsg.textContent = out.join('\n');
          return;
        }
        const when = (d) => (d ? new Date(d).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : '—');
        out.push('', `Newest ${num(r.checked)} SMS opt-ins, as Mailchimp really has them:`);
        out.push(...r.results.map((x) => x.error
          ? `  • ${x.email}: ERROR ${x.error}`
          : `  ${x.mismatch ? '⚠' : '•'} ${x.email} (opted in ${when(x.optedInAt)}) → SMS status: ${x.smsStatus || 'none'}${x.mcSmsPhone ? ' (' + x.mcSmsPhone + ')' : ''} · member: ${x.memberStatus}`
            + ` · site says synced: ${x.markedSyncedAt ? when(x.markedSyncedAt) : 'no'}`));
        const mism = r.results.filter((x) => x.mismatch).length;
        if (mism) out.push('', `⚠ ${num(mism)} marked synced on the site but NOT SMS-subscribed in Mailchimp (stamped before pushes were verified). They will not be retried until those stamps are cleared.`);
        out.push('', r.anySmsSubscribed
          ? '✓ At least one is actually SMS-subscribed — the API path works.'
          : (r.checked
            ? '✗ None are actually SMS-subscribed in Mailchimp — the member update is being accepted but the SMS opt-in is not taking for this audience. Use "Download SMS contacts (CSV)" and import them into your SMS audience instead.'
            : 'No SMS opt-ins with a stored number yet.'));
        smsMsg.textContent = out.join('\n');
      } catch (e) { smsMsg.textContent = 'Check failed: ' + e.message; }
      finally { smsCheck.disabled = false; }
    });
    // Download the SMS contacts as a CSV for a direct Mailchimp SMS import.
    const smsCsv = document.getElementById('mc-sms-csv');
    if (smsCsv) smsCsv.addEventListener('click', async () => {
      smsCsv.disabled = true;
      try {
        const res = await fetch('/api/admin/sms-export', { credentials: 'include' });
        if (!res.ok) throw new Error('HTTP ' + res.status);
        const blob = await res.blob();
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url; a.download = 'wilhelm-sms-contacts.csv';
        document.body.appendChild(a); a.click(); a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
      } catch (e) { smsMsg.textContent = 'CSV download failed: ' + e.message; }
      finally { smsCsv.disabled = false; }
    });
    // Copy the SMS CSV values so they can be pasted straight into Mailchimp's
    // import box — no file download needed.
    const smsCopy = document.getElementById('mc-sms-copy');
    const smsCsvOut = document.getElementById('mc-sms-csv-out');
    if (smsCopy) smsCopy.addEventListener('click', async () => {
      smsCopy.disabled = true;
      const orig = smsCopy.textContent;
      smsMsg.textContent = 'Building CSV…';
      try {
        const res = await fetch('/api/admin/sms-export', { credentials: 'include' });
        if (!res.ok) throw new Error('HTTP ' + res.status);
        const text = await res.text();
        const rows = Math.max(0, text.trim().split('\n').length - 1); // minus header
        if (smsCsvOut) { smsCsvOut.value = text; smsCsvOut.hidden = false; }
        let copied = false;
        try {
          if (navigator.clipboard && navigator.clipboard.writeText) {
            await navigator.clipboard.writeText(text); copied = true;
          }
        } catch (e) { copied = false; }
        if (!copied && smsCsvOut) { // fallback: select the text for a manual ⌘/Ctrl-C
          smsCsvOut.focus(); smsCsvOut.select();
          try { copied = document.execCommand('copy'); } catch (e) { copied = false; }
        }
        smsMsg.textContent = copied
          ? `Copied ${rows} SMS contact${rows === 1 ? '' : 's'} to your clipboard — paste into Mailchimp's import box.`
          : `${rows} SMS contact${rows === 1 ? '' : 's'} ready below — select all and copy, then paste into Mailchimp.`;
        smsCopy.textContent = copied ? 'Copied ✓' : orig;
        setTimeout(() => { smsCopy.textContent = orig; }, 2500);
      } catch (e) { smsMsg.textContent = 'Copy failed: ' + e.message; }
      finally { smsCopy.disabled = false; }
    });
    // Twilio SMS — test send + broadcast/schedule to the whole SMS audience.
    const smsMsgEl = document.getElementById('sms-msg');
    const smsTestBtn = document.getElementById('sms-test-btn');
    if (smsTestBtn) smsTestBtn.addEventListener('click', async () => {
      const to = (document.getElementById('sms-test-to').value || '').trim();
      const body = (document.getElementById('sms-test-body').value || '').trim();
      if (!to) { smsMsgEl.textContent = 'Enter your mobile number for the test.'; return; }
      smsTestBtn.disabled = true; smsMsgEl.textContent = 'Sending test…';
      try { const r = await mcPost('/api/admin/sms/test', { to, body }); smsMsgEl.textContent = `Test sent ✓ (${r.status || 'queued'}) — check your phone.`; }
      catch (e) { smsMsgEl.textContent = 'Test failed: ' + e.message; }
      finally { smsTestBtn.disabled = false; }
    });
    const smsSendBtn = document.getElementById('sms-send-btn');
    if (smsSendBtn) smsSendBtn.addEventListener('click', async () => {
      const body = (document.getElementById('sms-body').value || '').trim();
      const whenEl = document.getElementById('sms-when');
      const when = whenEl && whenEl.value ? whenEl.value : '';
      if (!body) { smsMsgEl.textContent = 'Write the message first.'; return; }
      const count = (smsStatus && smsStatus.reachable) || 0;
      if (!confirm(`Text all ${count} SMS subscriber${count === 1 ? '' : 's'}?` + (when ? `\nScheduled for ${when.replace('T', ' ')} (your local time).` : '\nSends immediately.'))) return;
      smsSendBtn.disabled = true; smsMsgEl.textContent = when ? 'Scheduling…' : 'Sending…';
      try {
        const sendAt = when ? new Date(when).toISOString() : null;
        const r = await mcPost('/api/admin/sms/broadcast', { body, sendAt });
        smsMsgEl.textContent = `${r.scheduledFor ? 'Scheduled' : 'Sent'} ${num(r.sent)} of ${num(r.attempted)}`
          + (r.failed ? ` · ${num(r.failed)} failed${r.errors && r.errors.length ? ':\n' + r.errors.join('\n') : ''}` : '')
          + (r.scheduledFor ? `\nfor ${r.scheduledFor}` : '');
      } catch (e) { smsMsgEl.textContent = 'Send failed: ' + e.message; }
      finally { smsSendBtn.disabled = false; }
    });

    document.getElementById('hkind').addEventListener('change', (e) => { state.emailKind = e.target.value; showEmail(); });
    document.getElementById('hblast').addEventListener('change', (e) => { state.emailBlast = e.target.value; showEmail(); });
    const recentToggleBtn = document.getElementById('recent-toggle');
    if (recentToggleBtn) recentToggleBtn.addEventListener('click', () => {
      const expanded = recentToggleBtn.dataset.expanded === '1';
      document.querySelectorAll('.recent-extra').forEach((tr) => { tr.hidden = expanded; });
      recentToggleBtn.dataset.expanded = expanded ? '0' : '1';
      recentToggleBtn.textContent = expanded ? `Show all ${num(subs.recent.length)} ↓` : 'Show less ↑';
    });
    // Delete a subscriber → archive, gated behind three separate confirmations
    // (deleting a real customer should be near-impossible to do by accident). The
    // third is a type-the-address check, not just a click.
    document.querySelectorAll('.sub-del').forEach((btn) => btn.addEventListener('click', async () => {
      const email = btn.dataset.email;
      if (!confirm(`Delete ${email} from the list?\n\nThey'll be moved to the Archived list and will never receive another email. You can restore them anytime.`)) return;
      if (!confirm(`Second check — are you sure?\n\nThis removes ${email} from every future Friday Drop send and from your list count.`)) return;
      const typed = window.prompt(`Final step: type the full email address to confirm you want to remove them.\n\n${email}`);
      if (typed == null) return;
      if (typed.trim().toLowerCase() !== email.toLowerCase()) { alert('That didn’t match — nothing was deleted.'); return; }
      try {
        await api(`/api/admin/subscribers/${btn.dataset.id}/archive`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
        showEmail();
      } catch (e) { alert('Failed: ' + e.message); }
    }));
    document.querySelectorAll('.sub-restore').forEach((btn) => btn.addEventListener('click', async () => {
      if (!confirm(`Restore ${btn.dataset.email} to the active list? They'll receive future drop emails again.`)) return;
      try {
        await api(`/api/admin/subscribers/${btn.dataset.id}/restore`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
        showEmail();
      } catch (e) { alert('Failed: ' + e.message); }
    }));
    const rmsg = document.getElementById('resend-msg');
    document.querySelectorAll('.bresend').forEach((btn) => btn.addEventListener('click', async () => {
      const id = btn.dataset.id, subj = btn.dataset.subject;
      // Three audiences, narrowest-first. 'unsent' is the clean recovery for a
      // partial/blocked blast: it reaches exactly who never received it, no dupes.
      let mode;
      if (confirm(`Resend "${subj}"?\n\nOK  = only people who never RECEIVED it (recommended — completes a partial/blocked blast, no duplicates)\nCancel = other options`)) {
        mode = 'unsent';
      } else if (confirm(`Other options for "${subj}":\n\nOK  = everyone who hasn't OPENED it (also re-sends to people who already got it)\nCancel = the ENTIRE active list (everyone gets it again)`)) {
        mode = 'missed';
      } else {
        mode = 'all';
      }
      const label = mode === 'unsent' ? 'people who never received it'
                  : mode === 'missed' ? "everyone who hasn't opened it"
                  : 'the ENTIRE active list';
      if (!confirm(`Confirm: resend "${subj}" to ${label}?`)) return;
      rmsg.textContent = 'Starting resend…';
      try {
        const r = await api(`/api/admin/email/blasts/${id}/resend`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ mode }),
        });
        rmsg.textContent = `Resending to ${num(r.recipientCount || 0)} (${label}) — watch Blast history for progress.`;
        setTimeout(showEmail, 1000);
      } catch (e) { rmsg.textContent = 'Resend failed: ' + e.message; }
    }));
  } catch (e) { content().innerHTML = `<div class="err">${esc(e.message)}</div>`; }
}
