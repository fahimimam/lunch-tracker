// ==UserScript==
// @name         HRMS Lunch Eligibility Tracker (Inline Section)
// @namespace    hrms.lunch.tracker
// @version      4.0.4
// @description  Appends a live lunch-eligibility section to the bottom of Pathao HRMS, counting down until 6h 45m of clock-in time. Silent cloud sync to https://<your-domain>/api/lunch/clockin so the LunchLine widget stays in sync.
// @author       <your-name>
// @match        *://*.pathao.com/*
// @match        *://*.pathaohr.live/*
// @match        *://pathaohr.live/*
// @run-at       document-idle
// @grant        GM_setValue
// @grant        GM_getValue
// @grant        GM_addStyle
// @grant        GM_xmlhttpRequest
// @connect      <your-domain>
// @noframes
// ==/UserScript==

/*
 * Behaviour overview
 * ------------------
 *  Single mode — Pathao HRMS page (*://*.pathao.com/* *or* *://*.pathaohr.live/*)
 *    1. Watch the "Checked In" <span> sibling of <h6>Checked In</h6>.
 *    2. When a clock-in is found, render (and live-update) a section at the
 *       end of <body> showing elapsed time vs. the 6h 45m lunch-eligibility
 *       threshold. The section surfaces one of five variants:
 *         weekend       — Fri/Sat/Sun, no countdown, no actions
 *         onLeave       — user marked today as leave
 *         notAtOffice   — weekday, no clock-in yet, no leave marked
 *         clockedIn     — counting down toward 6h 45m
 *         eligible      — threshold reached
 *    3. A single "Mark on leave" / "Clear leave" button is shown for the
 *       non-weekend variants, so the user can flip their leave state without
 *       leaving the page.
 *    4. A midnight timer re-renders the section at local 00:00 so the
 *       displayed date and leave flag stay correct across days.
 *    5. When a fresh clock-in is observed we silently POST to
 *       /api/lunch/clockin so the standalone LunchLine widget stays in sync.
 *       The POST is deduped per local calendar day.
 *
 *  Removed in 4.0.0:
 *    - The Chrome New Tab glassmorphism widget (it lives in the separate
 *      LunchLine extension now).
 *    - The fixed-position floating card; the section now sits at the bottom
 *      of <body> with HRMS-matching styling.
 */

(function () {
  'use strict';

  // ---------------------------------------------------------------------
  // Configuration
  // ---------------------------------------------------------------------
  const SYNC_ENDPOINT    = 'https://<your-domain>/api/lunch/clockin';
  const LEAVE_ENDPOINT   = 'https://<your-domain>/api/lunch/leave';
  const TARGET_MS        = (6 * 60 + 45) * 60 * 1000; // 6h 45m
  const SECTION_ID       = 'lunch-tracker-section-9f21';
  const POLL_INTERVAL_MS = 1000;
  const OBSERVER_DEBOUNCE_MS = 400;
  const SYNC_DEBOUNCE_MS     = 1500;

  // ---------------------------------------------------------------------
  // Mode selection
  // ---------------------------------------------------------------------
  // Pathao HRMS has lived at *.pathao.com historically and at
  // pathaohr.live (with optional subdomain) since the migration.
  // Accept either so the script keeps working across both.
  const host = location.host.toLowerCase();
  const isPathao = host === 'pathaohr.live'
                || host.endsWith('.pathaohr.live')
                || host.endsWith('.pathao.com');
  if (!isPathao) return; // nothing to do on unrelated pages

  // Top-level error trap: if anything below throws during boot, log
  // it loudly so the user can see why the section isn't appearing.
  // (Tampermonkey suppresses userscript errors by default.)
  window.addEventListener('error', (ev) => {
    if (ev.filename && /lunch-tracker/.test(ev.filename)) {
      console.error('[LunchTracker] runtime error:', ev.error || ev.message);
    }
  });

  try {
    bootPathao();
  } catch (e) {
    console.error('[LunchTracker] boot failed:', e && (e.stack || e.message || e));
  }

  // =====================================================================
  // Mode — Pathao HRMS inline section
  // =====================================================================
  function bootPathao() {
    let sectionEl        = null;
    let observer         = null;
    let lastSyncedKey    = null;
    let observerScheduled = false;
    let pollTimer        = null;
    let syncTimer        = null;
    let midnightTimer    = null;
    let currentVariant   = null;
    let currentClockIn   = null; // Date | null

    const todayKey = () => new Date().toLocaleDateString('en-CA'); // YYYY-MM-DD

    // -----------------------------------------------------------------
    // Date helpers
    // -----------------------------------------------------------------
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

    function msUntilNextMidnight() {
      const now = new Date();
      const next = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 0, 0, 5, 0);
      return next.getTime() - now.getTime();
    }

    function scheduleMidnightReset() {
      if (midnightTimer) clearTimeout(midnightTimer);
      midnightTimer = setTimeout(() => {
        // Drop yesterday's leave flag if it was set; the new day starts fresh.
        setLocalLeaveFlag('');
        tryInitFromDOM(true);
        scheduleMidnightReset();
      }, msUntilNextMidnight());
    }

    // -----------------------------------------------------------------
    // DOM observation: find the Checked In span
    // -----------------------------------------------------------------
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

    // -----------------------------------------------------------------
    // Variant logic
    // -----------------------------------------------------------------
    function isPathaoWeekend(d) {
      const day = (d || new Date()).getDay(); // 0=Sun, 5=Fri, 6=Sat
      // Pathao off days are Friday and Saturday only. Sunday is a workday.
      return day === 5 || day === 6;
    }

    function getLocalLeaveFlag() {
      try {
        const v = GM_getValue('lunchTracker:leaveFor', '');
        return v === todayKey() ? v : '';
      } catch (e) { return ''; }
    }
    function setLocalLeaveFlag(v) {
      try {
        if (v) GM_setValue('lunchTracker:leaveFor', v);
        else   GM_setValue('lunchTracker:leaveFor', '');
      } catch (e) { /* GM unavailable */ }
    }

    // Decide which variant should be rendered right now.
    function decideVariant(clockInDate) {
      if (isPathaoWeekend()) return { kind: 'weekend' };
      if (getLocalLeaveFlag() === todayKey()) return { kind: 'onLeave' };
      if (!clockInDate) return { kind: 'notAtOffice' };
      return { kind: 'countdown', clockIn: clockInDate };
    }

    // -----------------------------------------------------------------
    // Section construction & style -- matched to the HRMS look: clean
    // typography, subtle border-top divider, no glassmorphism, no fixed
    // position. Appended to <body> at the very end.
    //
    // Sidebar overlap fix: Pathao's left sidebar uses position:fixed/relative
    // with a high z-index when expanded. The section is given
    // position:relative + a high z-index so it paints on top of any
    // sidebar that overlaps it visually.
    // -----------------------------------------------------------------
    function createSection() {
      if (sectionEl && document.body.contains(sectionEl)) return sectionEl;
      GM_addStyle(`
        #${SECTION_ID} {
          position: relative;
          z-index: 2147483000;
          max-width: 960px;
          margin: 32px auto 24px;
          padding: 20px 24px;
          font-family: ui-sans-serif, system-ui, -apple-system, "SF Pro Display",
                       "Segoe UI", Roboto, sans-serif;
          font-size: 15px;
          line-height: 1.5;
          color: inherit;
          border-top: 1px solid rgba(127, 127, 150, 0.25);
          border-radius: 0;
        }
        #${SECTION_ID} h2 {
          margin: 0 0 8px;
          font-size: 13px;
          font-weight: 600;
          letter-spacing: 0.16em;
          text-transform: uppercase;
          color: rgba(110, 110, 130, 0.95);
        }
        #${SECTION_ID} [data-lunch-status] {
          margin: 0 0 4px;
          font-size: 18px;
          font-weight: 600;
        }
        #${SECTION_ID} [data-lunch-meta] {
          margin: 0;
          font-size: 14px;
          opacity: 0.78;
        }
        #${SECTION_ID} [data-lunch-actions] {
          margin-top: 12px;
        }
        #${SECTION_ID} [data-lunch-actions] button {
          appearance: none;
          border: 1px solid rgba(127, 127, 150, 0.45);
          background: transparent;
          color: inherit;
          font: inherit;
          font-size: 13px;
          font-weight: 600;
          padding: 6px 14px;
          border-radius: 8px;
          cursor: pointer;
          transition: background 140ms ease;
        }
        #${SECTION_ID} [data-lunch-actions] button:hover {
          background: rgba(127, 127, 150, 0.12);
        }
        #${SECTION_ID} .pill {
          display: inline-block;
          padding: 1px 8px;
          margin-left: 8px;
          border-radius: 999px;
          font-size: 12px;
          font-weight: 600;
          letter-spacing: 0.04em;
          text-transform: uppercase;
          vertical-align: middle;
        }
        #${SECTION_ID} .pill.eligible  { background: rgba(125,249,194,0.18); color: #1f7a55; }
        #${SECTION_ID} .pill.clockedin { background: rgba(255,184,107,0.18); color: #8a4a14; }
        #${SECTION_ID} .pill.weekend   { background: rgba(160,132,232,0.22); color: #4a3a8a; }
        #${SECTION_ID} .pill.leave     { background: rgba(244,114,182,0.22); color: #8a2c66; }
        #${SECTION_ID} .pill.idle      { background: rgba(160,160,180,0.18); color: #4a4a5a; }
      `);
      sectionEl = document.createElement('section');
      sectionEl.id = SECTION_ID;
      sectionEl.innerHTML = `
        <h2>Lunch Tracker</h2>
        <p data-lunch-status>Preparing...</p>
        <p data-lunch-meta>Reading Pathao HRMS state.</p>
        <div data-lunch-actions></div>
      `;
      document.body.appendChild(sectionEl);
      return sectionEl;
    }

    // -----------------------------------------------------------------
    // Variant renderers
    // -----------------------------------------------------------------
    function setStatus(text, pill) {
      const sec = createSection();
      const el = sec.querySelector('[data-lunch-status]');
      // Wipe any old pill before assigning text so the heading stays clean.
      el.querySelectorAll('.pill').forEach((n) => n.remove());
      el.textContent = text;
      if (pill) {
        const span = document.createElement('span');
        span.className = 'pill ' + pill.kind;
        span.textContent = pill.label;
        el.appendChild(span);
      }
    }
    function setMeta(text) {
      const sec = createSection();
      const el = sec.querySelector('[data-lunch-meta]');
      el.textContent = text;
    }
    function clearActions() {
      const sec = createSection();
      const el = sec.querySelector('[data-lunch-actions]');
      el.innerHTML = '';
    }

    function renderWeekend() {
      currentVariant = 'weekend';
      setStatus('Weekend — lunch tracker paused', { kind: 'weekend', label: 'Weekend' });
      setMeta('Friday or Saturday — no countdown today.');
      clearActions();
    }
    function renderOnLeave() {
      currentVariant = 'onLeave';
      setStatus('On leave — enjoy your day off', { kind: 'leave', label: 'On Leave' });
      setMeta('You marked today as a leave day.');
      renderClearLeaveButton();
    }
    function renderNotAtOffice() {
      currentVariant = 'notAtOffice';
      setStatus('Not at office yet', { kind: 'idle', label: 'Not clocked in' });
      setMeta('Clock in on Pathao HRMS to start the lunch countdown, or mark today as leave.');
      renderMarkLeaveButton();
    }
    function renderCountdown(clockInDate) {
      currentVariant = 'countdown';
      currentClockIn = clockInDate;
      const { elapsed, remaining, eligible } = formatHMSSince(clockInDate);
      if (eligible) {
        setStatus('Eligible for lunch', { kind: 'eligible', label: 'Eligible' });
        setMeta(`Clocked in ${elapsed} ago — you've crossed the 6h 45m threshold.`);
        clearActions();
      } else {
        setStatus('Counting down', { kind: 'clockedin', label: 'Clocked In' });
        setMeta(`Clocked in ${elapsed} ago · eligible in ${remaining}`);
        renderMarkLeaveButton();
      }
    }

    function renderMarkLeaveButton() {
      const sec = createSection();
      clearActions();
      const wrap = sec.querySelector('[data-lunch-actions]');
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.textContent = 'Mark on leave';
      btn.addEventListener('click', function () {
        if (!confirm('Mark today as a leave day?')) return;
        postLeave(todayKey(), false);
      });
      wrap.appendChild(btn);
    }
    function renderClearLeaveButton() {
      const sec = createSection();
      clearActions();
      const wrap = sec.querySelector('[data-lunch-actions]');
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.textContent = 'Clear leave';
      btn.addEventListener('click', function () {
        if (!confirm('Clear leave for today?')) return;
        postLeave(todayKey(), true);
      });
      wrap.appendChild(btn);
    }

    // -----------------------------------------------------------------
    // Ticking: every second while the countdown variant is active,
    // refresh the elapsed/remaining text without re-rendering the rest.
    // -----------------------------------------------------------------
    let tickTimer = null;
    function startTicking() {
      if (tickTimer) return;
      tickTimer = setInterval(() => {
        if (currentVariant !== 'countdown' || !currentClockIn) return;
        renderCountdown(currentClockIn);
      }, 1000);
    }

    // -----------------------------------------------------------------
    // Sync POST -- silent, deduped per local date.
    // -----------------------------------------------------------------
    function getDedupKey() {
      try { return GM_getValue('lunchTracker:syncedKey', ''); }
      catch (e) { return ''; }
    }
    function setDedupKey(v) {
      try { GM_setValue('lunchTracker:syncedKey', v); } catch (e) { /* GM unavailable */ }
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

    function scheduleSync(clockInDate) {
      if (syncTimer) clearTimeout(syncTimer);
      syncTimer = setTimeout(() => {
        syncClockIn(clockInDate);
        syncTimer = null;
      }, SYNC_DEBOUNCE_MS);
    }

    // -----------------------------------------------------------------
    // Leave POST
    // -----------------------------------------------------------------
    function postLeave(dateStr, clear) {
      const body = JSON.stringify({ date: dateStr, leave: !clear });
      GM_xmlhttpRequest({
        method: 'POST',
        url: LEAVE_ENDPOINT,
        headers: { 'Content-Type': 'application/json' },
        data: body,
        timeout: 8000,
        onload: function (resp) {
          if (resp.status >= 200 && resp.status < 300) {
            if (clear) {
              setLocalLeaveFlag('');
              renderNotAtOffice();
            } else {
              setLocalLeaveFlag(dateStr);
              renderOnLeave();
            }
          } else {
            setStatus('Leave update failed');
            setMeta('Server replied ' + resp.status + '. Try again.');
          }
        },
        onerror:  function () {
          setStatus('Leave update failed');
          setMeta('Network error reaching the lunch tracker.');
        },
        ontimeout: function () {
          setStatus('Leave update timed out');
          setMeta('Backend did not respond within 8 s.');
        },
      });
    }

    // -----------------------------------------------------------------
    // Initial render & DOM observation
    // -----------------------------------------------------------------
    function renderFor(clockInDate) {
      const v = decideVariant(clockInDate);
      switch (v.kind) {
        case 'weekend':     renderWeekend(); break;
        case 'onLeave':     renderOnLeave(); break;
        case 'notAtOffice': renderNotAtOffice(); break;
        case 'countdown':   renderCountdown(v.clockIn); scheduleSync(v.clockIn); break;
      }
    }

    function tryInitFromDOM(force) {
      // force=true is used by the midnight reset to re-decide the
      // variant from scratch even if the variant hasn't changed.
      const found = findCheckedInSpan();
      let parsed = null;
      if (found) {
        const rawText = found.span.textContent.trim();
        parsed = parseClockInText(rawText);
      }
      if (force || !currentVariant) {
        renderFor(parsed);
        return;
      }
      // If the variant still matches what we last showed, leave the
      // ticking timer's per-second refresh alone. Otherwise, re-render.
      const decision = decideVariant(parsed);
      if (decision.kind !== currentVariant) {
        renderFor(parsed);
      }
    }

    function scheduleObserver() {
      if (observerScheduled) return;
      observerScheduled = true;
      setTimeout(() => {
        observerScheduled = false;
        try { tryInitFromDOM(false); }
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
      pollTimer = setInterval(() => tryInitFromDOM(false), POLL_INTERVAL_MS);
    }

    // -----------------------------------------------------------------
    // Kick everything off
    // -----------------------------------------------------------------
    createSection();
    renderFor(null);
    startObserver();
    startPolling();
    startTicking();
    scheduleMidnightReset();

    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) tryInitFromDOM(true);
    });
  }
})();
