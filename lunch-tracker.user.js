// ==UserScript==
// @name         HRMS Lunch Eligibility Tracker (Inline + Sync)
// @namespace    hrms.lunch.tracker
// @version      3.0.0
// @description  Inline lunch eligibility card (local countdown) AND silent cloud sync to https://<your-domain>/api/lunch/clockin
// @author       <your-name>
// @match        *://*.pathao.com/*
// @match        *://*.<your-domain>/*
// @run-at       document-idle
// @grant        GM_setValue
// @grant        GM_getValue
// @grant        GM_addStyle
// @connect      <your-domain>
// ==/UserScript==

/*
 * Behaviour overview
 * ------------------
 *  1. Watch the Pathao "Checked In" <span> sibling of <h6>Checked In</h6>.
 *  2. Once we have a clock-in timestamp we render an in-page inline
 *     countdown card (same DOM/UX as v2.2.0 of the original script).
 *  3. In parallel we make a silent HTTPS POST to
 *     https://<your-domain>/api/lunch/clockin with
 *     { date: "YYYY-MM-DD", clockIn: "h:mm:ss AM/PM" } so the
 *     Go backend can expose a persistent glassmorphism widget.
 *  4. We dedupe per local calendar day using GM_setValue so we never
 *     spam the backend with retries after the first sync has succeeded.
 */

(function () {
  'use strict';

  // ---------------------------------------------------------------------
  // Configuration
  // ---------------------------------------------------------------------
  const SYNC_ENDPOINT = 'https://<your-domain>/api/lunch/clockin';
  const TARGET_MS     = (6 * 60 + 45) * 60 * 1000;          // 6h 45m
  const CARD_ID       = 'lunch-tracker-inline-9f21';
  const POLL_INTERVAL_MS       = 1000;
  const DOM_RETRY_INTERVAL_MS  = 2000;
  const OBSERVER_DEBOUNCE_MS   = 400;
  const SYNC_DEBOUNCE_MS       = 1500;                       // coalesce bursts of DOM updates

  // ---------------------------------------------------------------------
  // Module-scoped state
  // ---------------------------------------------------------------------
  let clockInDate    = null;
  let cardEl         = null;
  let countdownTimer = null;
  let domRetryTimer  = null;
  let observer       = null;
  let observerScheduled = false;
  let syncTimer       = null;
  let lastSyncedKey   = null;        // `${date}|${clockIn}` — dedupe guard

  // ---------------------------------------------------------------------
  // DOM helpers
  // ---------------------------------------------------------------------

  function findCheckedInSpan() {
    try {
      const headings = document.querySelectorAll('h6');
      for (const h of headings) {
        if ((h.textContent || '').trim().toLowerCase() === 'checked in') {
          let span = h.nextElementSibling;
          if (span && span.tagName === 'SPAN' && span.textContent.trim()) {
            return { heading: h, span };
          }
          const container = h.parentElement;
          if (container) {
            for (const s of container.querySelectorAll('span')) {
              if (s.textContent.trim()) return { heading: h, span: s };
            }
          }
        }
      }
    } catch (e) {
      console.warn('[LunchTracker] DOM query failed:', e);
    }
    return null;
  }

  function findHostCard(heading) {
    let node = heading;
    let best = null;
    for (let i = 0; i < 10 && node; i++) {
      const parent = node.parentElement;
      if (!parent) break;
      const rect = parent.getBoundingClientRect();
      if (rect.width > 250 && rect.height > 150) {
        best = parent;
      }
      node = parent;
    }
    return best || heading.closest('div') || heading.parentElement;
  }

  function sampleCardStyles(cardEl) {
    const cs = window.getComputedStyle(cardEl);
    return { fontFamily: cs.fontFamily || 'inherit' };
  }

  // ---------------------------------------------------------------------
  // Time helpers
  // ---------------------------------------------------------------------

  function parseTimeStringToDate(timeStr) {
    if (!timeStr) return null;
    const m = String(timeStr).trim().match(/^(\d{1,2}):(\d{2}):(\d{2})\s*(AM|PM)$/i);
    if (!m) return null;
    let [, hh, mm, ss, mer] = m;
    let hours = parseInt(hh, 10);
    const minutes = parseInt(mm, 10);
    const seconds = parseInt(ss, 10);
    if ([hours, minutes, seconds].some(isNaN) || hours < 1 || hours > 12) return null;
    mer = mer.toUpperCase();
    if (mer === 'PM' && hours !== 12) hours += 12;
    if (mer === 'AM' && hours === 12) hours = 0;
    const now = new Date();
    return new Date(now.getFullYear(), now.getMonth(), now.getDate(),
                    hours, minutes, seconds, 0);
  }

  function formatTime(date) {
    if (!date || isNaN(date.getTime())) return '--:--:-- --';
    try {
      return date.toLocaleTimeString('en-US',
        { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: true });
    } catch (e) { return '--:--:-- --'; }
  }

  function formatDuration(ms) {
    if (ms < 0) ms = 0;
    const total = Math.floor(ms / 1000);
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    const pad = (n) => String(n).padStart(2, '0');
    return `${pad(h)}:${pad(m)}:${pad(s)}`;
  }

  function localDateString(d) {
    const yyyy = d.getFullYear();
    const mm   = String(d.getMonth() + 1).padStart(2, '0');
    const dd   = String(d.getDate()).padStart(2, '0');
    return `${yyyy}-${mm}-${dd}`;
  }

  // Convert a 24-hour Date -> "h:mm:ss AM/PM" wire format.
  function dateToAmPmString(d) {
    let h = d.getHours();
    const m = d.getMinutes();
    const s = d.getSeconds();
    const mer = h >= 12 ? 'PM' : 'AM';
    h = h % 12; if (h === 0) h = 12;
    return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')} ${mer}`;
  }

  // ---------------------------------------------------------------------
  // Card injection
  // ---------------------------------------------------------------------

  function injectStyles() {
    if (document.getElementById(CARD_ID + '-style')) return;
    if (typeof GM_addStyle === 'function') {
      GM_addStyle(stylesheet());
      const marker = document.createElement('style');
      marker.id = CARD_ID + '-style';
      marker.textContent = '/* marker */';
      document.head.appendChild(marker);
      return;
    }
    const style = document.createElement('style');
    style.id = CARD_ID + '-style';
    style.textContent = stylesheet();
    document.head.appendChild(style);
  }

  function stylesheet() {
    return `
      #${CARD_ID} {
        position: static !important;
        display: block !important;
        visibility: visible !important;
        opacity: 1 !important;
        margin: 16px 0 0 0 !important;
        padding-top: 16px !important;
        box-sizing: border-box !important;
        width: 100% !important;
        border-top: 1px solid rgba(145,158,171,0.24) !important;
      }
      #${CARD_ID} .lt-title {
        font-size: 14px !important; font-weight: 700 !important;
        margin-bottom: 10px !important; color: #212B36 !important;
      }
      #${CARD_ID} .lt-row {
        display: flex !important; justify-content: space-between !important;
        align-items: baseline !important; margin: 4px 0 !important;
        font-size: 13px !important;
      }
      #${CARD_ID} .lt-label { color: #637381 !important; }
      #${CARD_ID} .lt-value { font-weight: 600 !important; color: #212B36 !important; }
      #${CARD_ID} .lt-countdown {
        font-size: 22px !important; font-weight: 700 !important;
        margin-top: 8px !important; letter-spacing: 0.5px !important;
        color: #212B36 !important;
      }
      #${CARD_ID} .lt-status {
        margin-top: 10px !important; padding: 6px 10px !important;
        border-radius: 8px !important; text-align: center !important;
        font-weight: 600 !important; font-size: 12px !important;
        background: rgba(145,158,171,0.16) !important; color: #637381 !important;
      }
      #${CARD_ID}.lt-eligible .lt-status {
        background: rgba(34,197,94,0.12) !important; color: #16a34a !important;
      }
      #${CARD_ID}.lt-eligible .lt-countdown { color: #16a34a !important; }
    `;
  }

  function createCard() {
    if (cardEl && document.body.contains(cardEl)) return cardEl;
    const existing = document.getElementById(CARD_ID);
    if (existing) { cardEl = existing; return cardEl; }

    const found = findCheckedInSpan();
    if (!found) return null;

    const hostCard = findHostCard(found.heading);
    if (!hostCard) return null;

    injectStyles();
    const styles = sampleCardStyles(hostCard);

    const el = document.createElement('div');
    el.id = CARD_ID;
    el.style.setProperty('font-family', styles.fontFamily, 'important');
    el.innerHTML = `
      <div class="lt-title">Lunch Eligibility</div>
      <div class="lt-row"><span class="lt-label">Clock In</span><span class="lt-value" data-field="clockin">--:--:-- --</span></div>
      <div class="lt-row"><span class="lt-label">Target Exit</span><span class="lt-value" data-field="target">--:--:-- --</span></div>
      <div class="lt-countdown" data-field="countdown">--:--:--</div>
      <div class="lt-status" data-field="status">Waiting for clock-in data...</div>
    `;

    withObserverPaused(() => { hostCard.appendChild(el); });
    cardEl = el;
    return el;
  }

  function withObserverPaused(fn) {
    try {
      if (observer) observer.disconnect();
      fn();
    } finally {
      if (observer) attachObserver();
    }
  }

  function updateCardFields(clockIn, targetExit, remainingMs, eligible) {
    if (!cardEl || !document.body.contains(cardEl)) return;
    try {
      const set = (sel, val) => { const n = cardEl.querySelector(sel); if (n) n.textContent = val; };
      set('[data-field="clockin"]',   formatTime(clockIn));
      set('[data-field="target"]',    formatTime(targetExit));
      set('[data-field="countdown"]', formatDuration(remainingMs));
      const statusField = cardEl.querySelector('[data-field="status"]');
      if (eligible) {
        cardEl.classList.add('lt-eligible');
        if (statusField) statusField.textContent = 'Eligible for Lunch!';
      } else {
        cardEl.classList.remove('lt-eligible');
        if (statusField) statusField.textContent = 'Waiting to reach threshold...';
      }
    } catch (e) {
      console.warn('[LunchTracker] Card update failed:', e);
    }
  }

  function setCardIdleMessage(message) {
    if (!cardEl || !document.body.contains(cardEl)) return;
    try {
      const statusField   = cardEl.querySelector('[data-field="status"]');
      const countdownField = cardEl.querySelector('[data-field="countdown"]');
      if (statusField)   statusField.textContent   = message;
      if (countdownField) countdownField.textContent = '--:--:--';
      cardEl.classList.remove('lt-eligible');
    } catch (e) {}
  }

  // ---------------------------------------------------------------------
  // Countdown
  // ---------------------------------------------------------------------

  function tickCountdown() {
    if (!clockInDate) return;
    try {
      const now         = new Date();
      const targetExit  = new Date(clockInDate.getTime() + TARGET_MS);
      const remainingMs = targetExit.getTime() - now.getTime();
      updateCardFields(clockInDate, targetExit, remainingMs, remainingMs <= 0);
    } catch (e) {
      console.warn('[LunchTracker] Countdown tick failed:', e);
    }
  }

  function startCountdownLoop() {
    if (countdownTimer) return;
    tickCountdown();
    countdownTimer = setInterval(tickCountdown, POLL_INTERVAL_MS);
  }

  // ---------------------------------------------------------------------
  // Cloud sync (POST -> <your-domain>)
  // ---------------------------------------------------------------------

  // Try to remember the last successful sync per (date, clockIn) key.
  // We use GM_* when available so it survives script-level resets, but
  // gracefully degrade to sessionStorage if the user has not granted
  // GM_setValue.
  function getDedupKey() {
    try {
      if (typeof GM_getValue === 'function') {
        return `dedup:${GM_getValue('dedupLunchKey', '') || ''}`;
      }
    } catch (e) { /* ignored */ }
    return `dedup:${sessionStorage.getItem('lunchTracker.dedupKey') || ''}`;
  }
  function setDedupKey(value) {
    try {
      if (typeof GM_setValue === 'function') {
        GM_setValue('dedupLunchKey', value);
      }
      sessionStorage.setItem('lunchTracker.dedupKey', value);
    } catch (e) { /* ignored */ }
  }

  function scheduleSync(payload) {
    if (!payload || !payload.date || !payload.clockIn) return;
    const key = `${payload.date}|${payload.clockIn}`;
    if (key === lastSyncedKey || key === getDedupKey()) return;

    if (syncTimer) clearTimeout(syncTimer);
    syncTimer = setTimeout(() => sendSync(payload, key), SYNC_DEBOUNCE_MS);
  }

  function sendSync(payload, key) {
    try {
      const body = JSON.stringify(payload);
      // Tampermonkey synthesises a proper Fetch API on HTTPS origins.
      fetch(SYNC_ENDPOINT, {
        method:  'POST',
        mode:    'cors',
        cache:   'no-store',
        credentials: 'omit',
        headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
        body:    body,
        keepalive: true
      }).then((resp) => {
        if (!resp.ok) {
          console.warn('[LunchTracker] sync failed:', resp.status, payload);
          return;
        }
        lastSyncedKey = key;
        setDedupKey(key);
        console.info('[LunchTracker] synced clock-in:', payload);
      }).catch((err) => {
        // Don't surface to the user — sync is best-effort.
        console.warn('[LunchTracker] sync error:', err, payload);
      });
    } catch (e) {
      console.warn('[LunchTracker] sync threw:', e);
    }
  }

  // ---------------------------------------------------------------------
  // Bootstrap
  // ---------------------------------------------------------------------

  function tryInitFromDOM() {
    const found = findCheckedInSpan();
    if (!found) {
      if (cardEl) setCardIdleMessage('Waiting for clock-in data...');
      return;
    }
    const card = createCard();
    if (!card) return;

    const rawText = found.span.textContent.trim();
    const parsed  = parseTimeStringToDate(rawText);
    if (!parsed) { setCardIdleMessage('Unable to parse clock-in time.'); return; }

    if (!clockInDate || clockInDate.getTime() !== parsed.getTime()) {
      clockInDate = parsed;
    }
    startCountdownLoop();

    scheduleSync({
      date:    localDateString(clockInDate),
      clockIn: dateToAmPmString(clockInDate)
    });
  }

  function scheduleObserverCallback() {
    if (observerScheduled) return;
    observerScheduled = true;
    setTimeout(() => {
      observerScheduled = false;
      try { tryInitFromDOM(); } catch (e) { console.warn('[LunchTracker] Observer callback error:', e); }
    }, OBSERVER_DEBOUNCE_MS);
  }

  function attachObserver() {
    try {
      observer = new MutationObserver((mutations) => {
        const onlyOwnCard = mutations.every(m =>
          cardEl && (m.target === cardEl || cardEl.contains(m.target))
        );
        if (onlyOwnCard) return;
        scheduleObserverCallback();
      });
      observer.observe(document.body, { childList: true, subtree: true });
    } catch (e) {
      console.warn('[LunchTracker] Failed to attach MutationObserver:', e);
    }
  }

  function startRetryFallback() {
    if (domRetryTimer) return;
    domRetryTimer = setInterval(() => {
      try { tryInitFromDOM(); } catch (e) { console.warn('[LunchTracker] Retry loop error:', e); }
    }, DOM_RETRY_INTERVAL_MS);
  }

  function init() {
    try {
      tryInitFromDOM();
      attachObserver();
      startRetryFallback();
    } catch (e) {
      console.warn('[LunchTracker] Initialization failed:', e);
    }
  }

  if (document.readyState === 'complete' || document.readyState === 'interactive') {
    setTimeout(init, 300);
  } else {
    document.addEventListener('DOMContentLoaded', () => setTimeout(init, 300));
  }

  window.addEventListener('beforeunload', () => {
    if (countdownTimer) clearInterval(countdownTimer);
    if (domRetryTimer)  clearInterval(domRetryTimer);
    if (syncTimer)      clearTimeout(syncTimer);
    if (observer)       observer.disconnect();
  });
})();