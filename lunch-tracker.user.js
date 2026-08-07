// ==UserScript==
// @name         HRMS Lunch Eligibility Tracker (Inline + Sync + New Tab)
// @namespace    hrms.lunch.tracker
// @version      3.2.0
// @description  Inline lunch card on Pathao HRMS, silent cloud sync, AND a glassmorphism widget pinned to Chrome's New Tab page powered by https://<your-domain>/api/lunch/state
// @author       <your-name>
// @match        *://*.pathao.com/*
// @match        *://www.google.com/_/ChromeNewTab*
// @match        *://www.google.com/webhp*
// @run-at       document-idle
// @grant        GM_setValue
// @grant        GM_getValue
// @grant        GM_addStyle
// @connect      <your-domain>
// @noframes
// ==/UserScript==

/*
 * Behaviour overview
 * ------------------
 *  Mode A — Pathao HRMS page (*://*.pathao.com/*)
 *    1. Watch the "Checked In" <span> sibling of <h6>Checked In</h6>.
 *    2. Once we have a clock-in timestamp we render an in-page inline
 *       countdown card.
 *    3. In parallel we make a silent HTTPS POST to /api/lunch/clockin so
 *       the Go backend can expose a persistent widget.
 *    4. We dedupe per local calendar day using GM_setValue so we never
 *       spam the backend with retries after the first sync has succeeded.
 *
 *  Mode B — Chrome New Tab Page (*://www.google.com/_/ChromeNewTab*)
 *    1. Inject a self-contained glassmorphism card pinned to the top-right
 *       of the New Tab UI. No Pathao DOM dependency — purely an at-a-glance
 *       read of /api/lunch/state.
 *    2. Refresh every 60 s while the tab is open. The NTP unmounts on
 *       tab-switch, so we re-render from scratch each time the user
 *       spawns a new tab.
 *    3. Surface Weekend / OnLeave / NotClockedIn / ClockedIn / Eligible
 *       copy so the card always says something meaningful.
 *
 *  Mode C — <your-domain> (any subpath) is intentionally not in
 *    @match, so the widget page itself is left untouched by the userscript.
 */

(function () {
  'use strict';

  // ---------------------------------------------------------------------
  // Configuration
  // ---------------------------------------------------------------------
  const SYNC_ENDPOINT    = 'https://<your-domain>/api/lunch/clockin';
  const STATE_ENDPOINT   = 'https://<your-domain>/api/lunch/state';
  const LEAVE_ENDPOINT   = 'https://<your-domain>/api/lunch/leave';
  const TARGET_MS        = (6 * 60 + 45) * 60 * 1000; // 6h 45m
  const CARD_ID          = 'lunch-tracker-inline-9f21';
  const NTP_CARD_ID      = 'lunch-tracker-ntp-7d4a';
  const NTP_REFRESH_MS   = 60_000;
  const POLL_INTERVAL_MS = 1000;
  const OBSERVER_DEBOUNCE_MS = 400;
  const SYNC_DEBOUNCE_MS     = 1500;

  // ---------------------------------------------------------------------
  // Mode selection
  // ---------------------------------------------------------------------
  const isPathao = location.host.endsWith('.pathao.com');
  const isNewTab = location.host === 'www.google.com' &&
    (location.pathname.startsWith('/_/ChromeNewTab') ||
     location.pathname === '/webhp');

  if (isNewTab) {
    bootNewTab();
  } else if (isPathao) {
    bootPathao();
  } else {
    return; // nothing to do on unrelated pages
  }

  // =====================================================================
  // Mode A — Pathao inline card + silent cloud sync
  // =====================================================================
  function bootPathao() {
    let cardEl       = null;
    let observer     = null;
    let lastSyncedKey = null;
    let observerScheduled = false;
    let pollTimer    = null;
    let syncTimer    = null;
    const todayKey = () => new Date().toLocaleDateString('en-CA'); // YYYY-MM-DD

    function findCheckedInSpan() {
      const headers = Array.from(document.querySelectorAll('h6'));
      for (const h of headers) {
        const txt = (h.textContent || '').trim().toLowerCase();
        if (txt !== 'checked in') continue;
        const span = h.parentElement
          ? h.parentElement.querySelector('span')
          : h.nextElementSibling;
        if (span && span.textContent.trim()) return { span };
      }
      return null;
    }

    function getDedupKey() {
      try { return GM_getValue('lunchTracker:syncedKey', ''); }
      catch (e) { return ''; }
    }
    function setDedupKey(v) {
      try { GM_setValue('lunchTracker:syncedKey', v); } catch (e) { /* GM unavailable */ }
    }

    function setCardIdleMessage(msg) {
      if (!cardEl) return;
      const status = cardEl.querySelector('[data-lunch-status]');
      const meta   = cardEl.querySelector('[data-lunch-meta]');
      if (status) status.textContent = msg;
      if (meta)   meta.textContent   = 'Waiting for Pathao HRMS data...';
    }

    function createCard() {
      if (cardEl) return cardEl;
      GM_addStyle(`
        #${CARD_ID} {
          position: fixed;
          top: 16px;
          right: 16px;
          z-index: 2147483000;
          width: 280px;
          padding: 16px 18px;
          border-radius: 18px;
          color: #f5f5fa;
          font-family: ui-sans-serif, system-ui, -apple-system, "SF Pro Display",
                       "Segoe UI", Roboto, sans-serif;
          background: rgba(20, 14, 38, 0.78);
          backdrop-filter: blur(22px) saturate(140%);
          -webkit-backdrop-filter: blur(22px) saturate(140%);
          border: 1px solid rgba(255, 255, 255, 0.12);
          box-shadow: 0 24px 60px rgba(0, 0, 0, 0.45);
          font-size: 14px;
          line-height: 1.4;
        }
        #${CARD_ID} h1 {
          margin: 0 0 10px;
          font-size: 12px;
          letter-spacing: 0.18em;
          text-transform: uppercase;
          color: #a0a0b0;
          font-weight: 600;
        }
        #${CARD_ID} [data-lunch-status] { margin: 0 0 6px; font-weight: 600; font-size: 16px; }
        #${CARD_ID} [data-lunch-meta]   { margin: 0;    color: #c8c8d6; font-size: 12px; }
        #${CARD_ID} .pill {
          display: inline-block; padding: 2px 8px; border-radius: 999px;
          font-size: 11px; font-weight: 600; letter-spacing: 0.04em;
          text-transform: uppercase; margin-left: 6px;
        }
        #${CARD_ID} .pill.eligible  { background: rgba(125,249,194,0.18); color: #7df9c2; }
        #${CARD_ID} .pill.clockedin { background: rgba(255,184,107,0.18); color: #ffb86b; }
      `);
      cardEl = document.createElement('aside');
      cardEl.id = CARD_ID;
      cardEl.innerHTML = `
        <h1>Lunch Tracker</h1>
        <p data-lunch-status>Waiting for clock-in data...</p>
        <p data-lunch-meta>Polling Pathao HRMS...</p>
      `;
      document.body.appendChild(cardEl);
      return cardEl;
    }

    function msToHMS(ms) {
      const total = Math.max(0, Math.floor(ms / 1000));
      const h = Math.floor(total / 3600);
      const m = Math.floor((total % 3600) / 60);
      const s = total % 60;
      return `${h}h ${String(m).padStart(2, '0')}m ${String(s).padStart(2, '0')}s`;
    }

    function formatHMSSince(clockInDate) {
      const elapsed = Date.now() - clockInDate.getTime();
      if (elapsed <= 0) return { elapsed: '0s', remaining: msToHMS(TARGET_MS), eligible: false };
      if (elapsed >= TARGET_MS) return { elapsed: msToHMS(elapsed), remaining: '0s', eligible: true };
      return { elapsed: msToHMS(elapsed), remaining: msToHMS(TARGET_MS - elapsed), eligible: false };
    }

    function dateToAmPmString(d) {
      let h = d.getHours();
      const m = String(d.getMinutes()).padStart(2, '0');
      const s = String(d.getSeconds()).padStart(2, '0');
      const ampm = h >= 12 ? 'PM' : 'AM';
      h = h % 12; if (h === 0) h = 12;
      return `${h}:${m}:${s} ${ampm}`;
    }

    function renderClockIn(clockInDate) {
      const card = createCard();
      if (!card) return;
      const status = card.querySelector('[data-lunch-status]');
      const meta   = card.querySelector('[data-lunch-meta]');
      const { elapsed, remaining, eligible } = formatHMSSince(clockInDate);

      // Strip any stale pill
      card.querySelectorAll('.pill').forEach(n => n.remove());

      if (eligible) {
        status.innerHTML = `Eligible for lunch <span class="pill eligible">Eligible</span>`;
        meta.textContent = `Clocked in ${elapsed} ago`;
      } else {
        status.innerHTML = `Counting down <span class="pill clockedin">Clocked In</span>`;
        meta.textContent = `Clocked in ${elapsed} ago · eligible in ${remaining}`;
      }
    }

    function syncClockIn(clockInDate) {
      if (!clockInDate || isNaN(clockInDate.getTime())) return;
      const key = `${todayKey()}|${clockInDate.toISOString()}`;
      if (lastSyncedKey === key || getDedupKey() === key) return;
      const body = {
        date: todayKey(),
        clockIn: dateToAmPmString(clockInDate),
      };
      try {
        fetch(SYNC_ENDPOINT, {
          method: 'POST',
          mode: 'cors',
          credentials: 'omit',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        }).then((resp) => {
          if (!resp.ok) {
            console.warn('[LunchTracker] sync failed:', resp.status);
            return;
          }
          return resp.json().then((payload) => {
            lastSyncedKey = key;
            setDedupKey(key);
            console.info('[LunchTracker] synced clock-in:', payload);
          });
        }).catch((err) => {
          console.warn('[LunchTracker] sync error:', err);
        });
      } catch (e) {
        console.warn('[LunchTracker] sync threw:', e);
      }
    }

    function parseClockInText(rawText) {
      const m = rawText.match(/(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(AM|PM|am|pm)/);
      if (!m) return null;
      let h = parseInt(m[1], 10);
      const min = parseInt(m[2], 10);
      const sec = m[3] ? parseInt(m[3], 10) : 0;
      const ampm = m[4].toUpperCase();
      if (ampm === 'PM' && h < 12) h += 12;
      if (ampm === 'AM' && h === 12) h = 0;
      const d = new Date();
      d.setHours(h, min, sec, 0);
      return d;
    }

    function tryInitFromDOM() {
      const found = findCheckedInSpan();
      if (!found) {
        if (cardEl) setCardIdleMessage('Waiting for clock-in data...');
        return;
      }
      const card = createCard();
      if (!card) return;
      const rawText = found.span.textContent.trim();
      const parsed  = parseClockInText(rawText);
      if (!parsed) {
        setCardIdleMessage('Unrecognised clock-in format');
        return;
      }
      renderClockIn(parsed);
      scheduleSync(parsed);
    }

    function scheduleSync(clockInDate) {
      if (syncTimer) clearTimeout(syncTimer);
      syncTimer = setTimeout(() => {
        syncClockIn(clockInDate);
        syncTimer = null;
      }, SYNC_DEBOUNCE_MS);
    }

    function scheduleObserver() {
      if (observerScheduled) return;
      observerScheduled = true;
      setTimeout(() => {
        observerScheduled = false;
        try { tryInitFromDOM(); }
        catch (e) { console.warn('[LunchTracker] Observer callback error:', e); }
      }, OBSERVER_DEBOUNCE_MS);
    }

    function startObserver() {
      if (observer) return;
      observer = new MutationObserver(scheduleObserver);
      observer.observe(document.body, { childList: true, subtree: true, characterData: true });
    }

    function startPolling() {
      if (pollTimer) return;
      pollTimer = setInterval(tryInitFromDOM, POLL_INTERVAL_MS);
    }

    // Kick everything off
    tryInitFromDOM();
    startObserver();
    startPolling();
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) tryInitFromDOM();
    });
  }

  // =====================================================================
  // Mode B — Chrome New Tab glassmorphism card
  // =====================================================================
  function bootNewTab() {
    let ntpCard      = null;
    let refreshTimer = null;

    GM_addStyle(`
      #${NTP_CARD_ID} {
        position: fixed;
        top: 96px;
        right: 24px;
        z-index: 2147483600;
        width: 320px;
        padding: 22px 24px;
        border-radius: 22px;
        color: #f5f5fa;
        font-family: ui-sans-serif, system-ui, -apple-system, "SF Pro Display",
                     "Segoe UI", Roboto, sans-serif;
        background: rgba(20, 14, 38, 0.72);
        backdrop-filter: blur(22px) saturate(140%);
        -webkit-backdrop-filter: blur(22px) saturate(140%);
        border: 1px solid rgba(255, 255, 255, 0.12);
        box-shadow: 0 30px 80px rgba(0, 0, 0, 0.45);
        font-size: 14px;
        line-height: 1.45;
        animation: lunchTrackerFade 0.25s ease-out;
      }
      @keyframes lunchTrackerFade {
        from { opacity: 0; transform: translateY(-8px); }
        to   { opacity: 1; transform: translateY(0); }
      }
      #${NTP_CARD_ID} h1 {
        margin: 0 0 14px;
        font-size: 11px;
        letter-spacing: 0.2em;
        text-transform: uppercase;
        color: #a0a0b0;
        font-weight: 600;
      }
      #${NTP_CARD_ID} [data-ntp-status] {
        margin: 0 0 8px;
        font-weight: 700;
        font-size: 22px;
        line-height: 1.25;
      }
      #${NTP_CARD_ID} [data-ntp-meta] {
        margin: 0 0 18px;
        color: #c8c8d6;
        font-size: 12px;
      }
      #${NTP_CARD_ID} .pill {
        display: inline-block; padding: 3px 10px; border-radius: 999px;
        font-size: 11px; font-weight: 600; letter-spacing: 0.04em;
        text-transform: uppercase; margin-left: 6px;
      }
      #${NTP_CARD_ID} .pill.eligible  { background: rgba(125,249,194,0.18); color: #7df9c2; }
      #${NTP_CARD_ID} .pill.clockedin { background: rgba(255,184,107,0.18); color: #ffb86b; }
      #${NTP_CARD_ID} .pill.idle      { background: rgba(160,160,176,0.18); color: #c8c8d6; }
      #${NTP_CARD_ID} .pill.weekend   { background: rgba(125,249,194,0.18); color: #7df9c2; }
      #${NTP_CARD_ID} .pill.leave     { background: rgba(255,184,107,0.18); color: #ffb86b; }
      #${NTP_CARD_ID} button {
        appearance: none;
        border: 1px solid rgba(255, 255, 255, 0.14);
        background: rgba(255, 255, 255, 0.06);
        color: #f5f5fa;
        padding: 8px 14px;
        border-radius: 12px;
        font: inherit;
        cursor: pointer;
        transition: background 0.15s ease, transform 0.1s ease;
      }
      #${NTP_CARD_ID} button:hover  { background: rgba(255, 255, 255, 0.12); }
      #${NTP_CARD_ID} button:active { transform: translateY(1px); }
      #${NTP_CARD_ID} [data-ntp-actions] {
        display: flex; gap: 8px; flex-wrap: wrap;
      }
    `);

    function ensureCard() {
      if (ntpCard && document.body.contains(ntpCard)) return ntpCard;
      document.querySelectorAll('#' + NTP_CARD_ID).forEach((n) => n.remove());
      ntpCard = document.createElement('aside');
      ntpCard.id = NTP_CARD_ID;
      ntpCard.innerHTML = `
        <h1>Lunch Tracker</h1>
        <p data-ntp-status>Loading…</p>
        <p data-ntp-meta>Fetching today's state.</p>
        <div data-ntp-actions>
          <button data-ntp-refresh type="button">Refresh</button>
          <button data-ntp-leave   type="button">Mark as on Leave</button>
        </div>
      `;
      document.body.appendChild(ntpCard);
      ntpCard.querySelector('[data-ntp-refresh]')
        .addEventListener('click', () => load(true));
      ntpCard.querySelector('[data-ntp-leave]')
        .addEventListener('click', onLeaveClick);
      return ntpCard;
    }

    function pillClassFor(status) {
      return ({
        NotClockedIn: 'idle',
        ClockedIn:    'clockedin',
        Eligible:     'eligible',
        OnLeave:      'leave',
        Weekend:      'weekend',
      })[status] || 'idle';
    }

    function renderState(state) {
      const card = ensureCard();
      const statusEl = card.querySelector('[data-ntp-status]');
      const metaEl   = card.querySelector('[data-ntp-meta]');

      card.querySelectorAll('.pill').forEach((n) => n.remove());
      const pill = document.createElement('span');
      pill.className = 'pill ' + pillClassFor(state.status);
      pill.textContent = state.status;

      statusEl.textContent = state.message || '—';
      statusEl.appendChild(document.createTextNode(' '));
      statusEl.appendChild(pill);

      metaEl.textContent =
        'Local date: ' + state.date +
        (state.clockIn ? ' · Clock-in: ' + state.clockIn : '') +
        (state.weekend ? ' · Weekend' : '');
    }

    function renderUnavailable(err) {
      const card = ensureCard();
      card.querySelector('[data-ntp-status]').textContent = 'Backend unreachable';
      card.querySelector('[data-ntp-meta]').textContent =
        'Could not reach <your-domain> — ' + (err && err.message ? err.message : 'offline?');
    }

    async function load(manual) {
      try {
        const resp = await fetch(STATE_ENDPOINT, {
          method: 'GET',
          mode: 'cors',
          credentials: 'omit',
          cache: 'no-store',
        });
        if (!resp.ok) throw new Error('HTTP ' + resp.status);
        const state = await resp.json();
        renderState(state);
      } catch (err) {
        console.warn('[LunchTracker] state fetch failed:', err);
        renderUnavailable(err);
      }
      if (manual) console.info('[LunchTracker] manual refresh');
    }

    async function onLeaveClick() {
      if (!confirm('Mark today as on leave?')) return;
      try {
        await fetch(LEAVE_ENDPOINT, {
          method: 'POST',
          mode: 'cors',
          credentials: 'omit',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({}),
        });
      } catch (err) {
        console.warn('[LunchTracker] leave POST failed:', err);
      }
      load(false);
    }

    // First render — give the NTP a frame to settle.
    requestAnimationFrame(() => requestAnimationFrame(load));
    refreshTimer = setInterval(() => load(false), NTP_REFRESH_MS);

    document.addEventListener('visibilitychange', () => {
      if (document.hidden) {
        if (refreshTimer) { clearInterval(refreshTimer); refreshTimer = null; }
      } else {
        if (!refreshTimer) refreshTimer = setInterval(() => load(false), NTP_REFRESH_MS);
        load(false);
      }
    });
  }
})();