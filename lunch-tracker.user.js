// ==UserScript==
// @name         HRMS Lunch Eligibility Tracker (Inline Section)
// @namespace    hrms.lunch.tracker
// @version      4.1.1
// @description  Appends a live lunch-eligibility section to the bottom of Pathao HRMS, counting down until 6h 45m of clock-in time. Silent cloud sync to https://fahimimam.sytes.net/api/lunch/clockin so the LunchLine widget stays in sync. The sync is retried every 60s while the countdown is active so a transient failure never leaves the widget out of date. Adds a "Clock out" button that records the user's wall-clock clock-out time and freezes the section until midnight.
// @author       fahimimam
// @match        *://*.pathao.com/*
// @match        *://*.pathaohr.live/*
// @match        *://pathaohr.live/*
// @run-at       document-idle
// @grant        GM_setValue
// @grant        GM_getValue
// @grant        GM_addStyle
// @grant        GM_xmlhttpRequest
// @connect      fahimimam.sytes.net
// @noframes
// ==/UserScript==

/*
 * Behaviour overview
 * ------------------
 *  Single mode — Pathao HRMS page (*://*.pathao.com/* *or* *://*.pathaohr.live/*)
 *    1. Watch the "Checked In" <span> sibling of <h6>Checked In</h6>.
 *    2. When a clock-in is found, render (and live-update) a section at the
 *       end of <body> showing elapsed time vs. the 6h 45m lunch-eligibility
 *       threshold. The section surfaces one of six variants:
 *         weekend       — Fri/Sat/Sun, no countdown, no actions
 *         onLeave       — user marked today as leave
 *         notAtOffice   — weekday, no clock-in yet, no leave marked
 *         clockedIn     — counting down toward 6h 45m
 *         eligible      — threshold reached
 *         clockedOut    — user pressed "Clock out"; section is frozen,
 *                         the LunchLine widget shows hours worked today
 *    3. A single "Mark on leave" / "Clear leave" button is shown for the
 *       non-weekend variants, so the user can flip their leave state without
 *       leaving the page.
 *    4. A "Clock out" button is shown alongside the leave button while the
 *       user is clockedIn or eligible. Clicking it captures the current
 *       wall-clock time, POSTs to /api/lunch/clockout, and switches the
 *       section into the clockedOut variant. The freeze holds until the
 *       midnight timer fires and clears the local clock-out flag.
 *    5. A midnight timer re-renders the section at local 00:00 so the
 *       displayed date, leave flag, and clocked-out state stay correct
 *       across days.
 *    6. When a fresh clock-in is observed we silently POST to
 *       /api/lunch/clockin so the standalone LunchLine widget stays in sync.
 *       The first POST fires ~1.5s after detection. If it fails (network
 *       blip, CORS misconfig, backend hiccup), we re-try every 60s while
 *       the countdown variant is still active so the widget eventually
 *       catches up. Once a POST succeeds the dedup key short-circuits
 *       further attempts for the same clock-in time.
 *
 *  Removed in 4.0.0:
 *    - The Chrome New Tab glassmorphism widget (it lives in the separate
 *      LunchLine extension now).
 *    - The fixed-position floating card; the section now sits at the bottom
 *      of <body> with HRMS-matching styling.
 *
 *  Changed in 4.0.5:
 *    - scheduleSync() now re-arms itself while the countdown variant is
 *      active. The first attempt fires after SYNC_DEBOUNCE_MS as before;
 *      subsequent attempts fire every SYNC_RETRY_MS but are short-circuited
 *      by the dedup key once a successful sync has been recorded. This
 *      fixes the "widget never updated" symptom when the first sync POST
 *      silently failed (e.g. CORS, network, backend hiccup).
 *    - visibilitychange now kicks scheduleSync() too, so syncing after
 *      returning to a backgrounded tab does not depend on a DOM mutation.
 *
 *  Changed in 4.1.1:
 *    - syncClockIn now uses GM_xmlhttpRequest instead of fetch().
 *      The fetch() path triggered a CORS preflight (Content-Type:
 *      application/json + a custom header), and the Go backend's
 *      Access-Control-Allow-Headers only listed Content-Type and
 *      Accept, so the preflight failed and the actual POST never
 *      went out. Result: the LunchLine widget stayed on "Not clocked
 *      in" even after a successful clock-in. Using GM_xmlhttpRequest
 *      matches the clock-out/leave paths and forwards the
 *      X-Client-Secret header without going through the preflight.
 *
 *  Changed in 4.1.0:
 *    - Added a "Clock out" button to the inline section. Clicking it
 *      records the user's wall-clock time and POSTs to
 *      /api/lunch/clockout, switching the section into a frozen
 *      "clocked out" variant until the midnight reset. The LunchLine
 *      widget surfaces "hours worked today" once it sees ClockedOut
 *      in the state response.
 *    - Added a local clock-out flag (GM_setValue) so the variant
 *      survives a page reload within the same day. The flag is
 *      cleared at midnight exactly like the leave flag.
 */

(function () {
  'use strict';

  // ---------------------------------------------------------------------
  // Configuration
  // ---------------------------------------------------------------------
  const SYNC_ENDPOINT    = 'https://fahimimam.sytes.net/api/lunch/clockin';
  const CLOCKOUT_ENDPOINT = 'https://fahimimam.sytes.net/api/lunch/clockout';
  const LEAVE_ENDPOINT   = 'https://fahimimam.sytes.net/api/lunch/leave';
  const TARGET_MS        = (6 * 60 + 45) * 60 * 1000; // 6h 45m

  // Shared client secret validated by Nginx. Treat this like a password:
  // anyone who copies it can hit /api/lunch/*. If it ever leaks, rotate
  // by editing this constant, the matching nginx `if` block, and the
  // value embedded in widget.go.tmpl. Keep the three in sync.
  const CLIENT_SECRET    = 'f128d39831612671b5172930f12b40f5753d9105746538a434184282bb09ec8d';
  const SECTION_ID       = 'lunch-tracker-section-9f21';
  const POLL_INTERVAL_MS = 1000;
  const OBSERVER_DEBOUNCE_MS = 400;
  const SYNC_DEBOUNCE_MS     = 1500;
  // SYNC_RETRY_MS is the cadence at which scheduleSync() re-fires while
  // we are still in the countdown variant. The first sync attempt fires
  // SYNC_DEBOUNCE_MS after the notAtOffice -> countdown transition;
  // if it fails (network blip, CORS misconfig, backend hiccup), the
  // dedup key is NOT stored, so we keep retrying every SYNC_RETRY_MS
  // until either a sync succeeds or the user leaves the page. Once a
  // sync succeeds the dedup key short-circuits further attempts for
  // the same clock-in time, so this does not hammer the backend.
  const SYNC_RETRY_MS        = 60 * 1000;

  // CSS is hoisted out of createSection() so the styling is easy to
  // scan and tweak without reading the function that injects it.
  const SECTION_CSS = `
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
    #${SECTION_ID} .pill.clockedout{ background: rgba(96,165,250,0.20);  color: #1e3a8a; }
    #${SECTION_ID} .pill.weekend   { background: rgba(160,132,232,0.22); color: #4a3a8a; }
    #${SECTION_ID} .pill.leave     { background: rgba(244,114,182,0.22); color: #8a2c66; }
    #${SECTION_ID} .pill.idle      { background: rgba(160,160,180,0.18); color: #4a4a5a; }
  `;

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
    let syncTimerEverFired = false; // gate first-attempt debounce vs retry cadence
    let midnightTimer    = null;
    let currentVariant   = null;
    let currentClockIn   = null; // Date | null
    let pendingClockOut  = null; // Date | null: set while a POST is in flight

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
        // Drop yesterday's leave + clock-out flags if they were set;
        // the new day starts fresh.
        setLocalLeaveFlag('');
        setLocalClockOutFlag('');
        pendingClockOut = null;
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

    // getLocalClockOutFlag returns the local wall-clock time the user
    // recorded for today's clock-out, or "" if not clocked out today.
    // We persist a plain 12-hour formatted string so the section can
    // re-render correctly across an HRMS page reload within the same
    // day. Like the leave flag, it is wiped by the midnight reset.
    function getLocalClockOutFlag() {
      try {
        const v = GM_getValue('lunchTracker:clockOutFor', '');
        // Stored as "<YYYY-MM-DD>|<hh:mm:ss AM/PM>"; we only return
        // the time portion if the date matches today.
        const pipe = v.indexOf('|');
        if (pipe < 0) return '';
        const d = v.slice(0, pipe);
        const t = v.slice(pipe + 1);
        return d === todayKey() ? t : '';
      } catch (e) { return ''; }
    }
    function setLocalClockOutFlag(timeStr) {
      try {
        if (timeStr) GM_setValue('lunchTracker:clockOutFor', `${todayKey()}|${timeStr}`);
        else         GM_setValue('lunchTracker:clockOutFor', '');
      } catch (e) { /* GM unavailable */ }
    }

    // Decide which variant should be rendered right now.
    //
    // The clock-out flag is consulted *before* the clock-in signal:
    // if we recorded a clock-out earlier today, we stay in the
    // frozen ClockedOut variant even if the Pathao HRMS DOM briefly
    // disappears (e.g. mid-navigation). The DOM-clock-in case still
    // wins for fresh days because the flag is cleared at midnight.
    function decideVariant(clockInDate) {
      if (isPathaoWeekend()) return { kind: 'weekend' };
      if (getLocalLeaveFlag() === todayKey()) return { kind: 'onLeave' };
      if (!clockInDate) return { kind: 'notAtOffice' };
      const coFlag = getLocalClockOutFlag();
      if (coFlag) {
        // Reconstruct a Date from the stored 12-hour string so the
        // frozen section can keep showing the wall-clock clock-out.
        const coDate = parseClockInText(coFlag);
        if (coDate) return { kind: 'clockedOut', clockIn: clockInDate, clockOut: coDate };
      }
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
      GM_addStyle(SECTION_CSS);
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
      // Skip the DOM mutation when nothing changed -- the per-second
      // ticker would otherwise rebuild the pill every tick even when
      // the text+pill are identical (e.g. within a single second).
      const pillKey = pill ? `${pill.kind}|${pill.label}` : '';
      if (el.dataset.renderedText === text && el.dataset.renderedPill === pillKey) return;
      el.dataset.renderedText = text;
      el.dataset.renderedPill = pillKey;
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
      if (el.dataset.renderedText === text) return;
      el.dataset.renderedText = text;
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
      renderLeaveButton(true);
    }
    function renderNotAtOffice() {
      currentVariant = 'notAtOffice';
      setStatus('Not at office yet', { kind: 'idle', label: 'Not clocked in' });
      setMeta('Clock in on Pathao HRMS to start the lunch countdown, or mark today as leave.');
      renderLeaveButton(false);
    }
    function renderCountdown(clockInDate) {
      currentVariant = 'countdown';
      currentClockIn = clockInDate;
      updateCountdownText(clockInDate);
      renderActionButtons();
    }

    // updateCountdownText is the cheap per-second refresh used by
    // the ticker. It only touches the status + meta text; it does
    // NOT rebuild the action buttons (those only need to render
    // once when the variant enters).
    function updateCountdownText(clockInDate) {
      const { elapsed, remaining, eligible } = formatHMSSince(clockInDate);
      if (eligible) {
        setStatus('Eligible for lunch', { kind: 'eligible', label: 'Eligible' });
        setMeta(`Clocked in ${elapsed} ago — you've crossed the 6h 45m threshold.`);
      } else {
        setStatus('Counting down', { kind: 'clockedin', label: 'Clocked In' });
        setMeta(`Clocked in ${elapsed} ago · eligible in ${remaining}`);
      }
    }

    // renderClockedOut freezes the section: no tick, no button to
    // clock out again (the day is done). The LunchLine widget reads
    // the same record and renders "hours worked today" there.
    function renderClockedOut(clockInDate, clockOutDate) {
      currentVariant = 'clockedOut';
      currentClockIn = clockInDate;
      const worked = msToHMS(Math.max(0, clockOutDate.getTime() - clockInDate.getTime()));
      const coStr = dateToAmPmString(clockOutDate);
      setStatus('Clocked out', { kind: 'clockedout', label: 'Clocked Out' });
      setMeta(`Clocked out at ${coStr} · worked ${worked} today. See LunchLine widget for the live count.`);
      clearActions();
    }

    // renderLeaveButton(clear) renders the appropriate leave-toggle
// button: clear=false shows "Mark on leave", clear=true shows
// "Clear leave". The two paths were previously split into two
// near-identical functions; the only thing that differs is the
// label, the confirmation prompt, and the value of `clear` passed
// to postLeave (which inverts to become the body's `leave` field).
function renderLeaveButton(clear) {
      const sec = createSection();
      clearActions();
      const wrap = sec.querySelector('[data-lunch-actions]');
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.textContent = clear ? 'Clear leave' : 'Mark on leave';
      const prompt = clear
        ? 'Clear leave for today?'
        : 'Mark today as a leave day?';
      btn.addEventListener('click', function () {
        if (!confirm(prompt)) return;
        postLeave(todayKey(), clear);
      });
      wrap.appendChild(btn);
    }

    // renderActionButtons renders the leave + clock-out buttons
    // side-by-side. Used while the user is clockedIn or eligible.
    // The leave button delegates to renderLeaveButton so the two
    // stay in lockstep; the clock-out button is the only new piece.
    // The clock-out button is disabled while a POST is in flight so a
    // double-click doesn't double-record.
    function renderActionButtons() {
      renderLeaveButton(false);
      const wrap = createSection().querySelector('[data-lunch-actions]');
      const clockOutBtn = document.createElement('button');
      clockOutBtn.type = 'button';
      clockOutBtn.textContent = 'Clock out';
      clockOutBtn.dataset.action = 'clockout';
      if (pendingClockOut) clockOutBtn.disabled = true;
      clockOutBtn.addEventListener('click', function () {
        // Pathao HRMS does not expose a "Checked Out" signal we can
        // read, so the user owns the click and we record their
        // wall-clock time at the moment of confirmation.
        clickClockOut(clockOutBtn);
      });
      wrap.appendChild(clockOutBtn);
    }

    // -----------------------------------------------------------------
    // Ticking: every second while the countdown variant is active,
    // refresh the elapsed/remaining text without re-rendering the rest.
    // The clockedOut variant is frozen, so the ticker is a no-op for
    // it (we still keep the timer running to keep the code path
    // simple -- the branch is one boolean check).
    // -----------------------------------------------------------------
    let tickTimer = null;
    function startTicking() {
      if (tickTimer) return;
      tickTimer = setInterval(() => {
        if (currentVariant !== 'countdown' || !currentClockIn) return;
        updateCountdownText(currentClockIn);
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
      const body = JSON.stringify({
        date: todayKey(),
        clockIn: dateToAmPmString(clockInDate),
      });
      // Use GM_xmlhttpRequest (not fetch) so the X-Client-Secret
      // header is reliably forwarded to the cross-origin backend.
      // The fetch() path runs in the page's context and a Tampermonkey
      // fetch with a Content-Type: application/json body plus a custom
      // header triggers a CORS preflight; the Go backend only listed
      // Content-Type/Accept in Access-Control-Allow-Headers, so the
      // preflight failed and the actual POST never went out. The
      // clock-out and leave paths already use GM_xmlhttpRequest and
      // worked; this brings syncClockIn into line with them.
      try {
        GM_xmlhttpRequest({
          method: 'POST',
          url: SYNC_ENDPOINT,
          headers: {
            'Content-Type': 'application/json',
            'X-Client-Secret': CLIENT_SECRET,
          },
          data: body,
          timeout: 8000,
          onload: function (resp) {
            if (resp.status >= 200 && resp.status < 300) {
              lastSyncedKey = key;
              setDedupKey(key);
              let payload = null;
              try { payload = JSON.parse(resp.responseText); } catch (e) { /* ignore */ }
              console.info('[LunchTracker] synced clock-in:', payload || resp.responseText);
            } else {
              console.warn('[LunchTracker] sync failed:', resp.status);
            }
          },
          onerror: function () {
            console.warn('[LunchTracker] sync error: network failure');
          },
          ontimeout: function () {
            console.warn('[LunchTracker] sync timed out');
          },
        });
      } catch (e) {
        console.warn('[LunchTracker] sync threw:', e);
      }
    }

    function scheduleSync(clockInDate) {
      if (syncTimer) clearTimeout(syncTimer);
      // First attempt uses the short debounce so a fresh clock-in
      // reaches the backend quickly. Subsequent attempts use the
      // longer retry cadence; the dedup check inside syncClockIn()
      // suppresses them once a successful sync has been recorded,
      // so a successful first attempt turns the retry loop into a
      // no-op. A failed attempt (network/CORS) keeps retrying every
      // SYNC_RETRY_MS until either we succeed or the user navigates
      // away.
      const isFirstAttempt = !syncTimerEverFired;
      const delay = isFirstAttempt ? SYNC_DEBOUNCE_MS : SYNC_RETRY_MS;
      syncTimerEverFired = true;
      syncTimer = setTimeout(() => {
        syncClockIn(clockInDate);
        syncTimer = null;
        // Re-arm while we are still clocked in. Now that
        // syncTimerEverFired is true the next call will use the
        // longer SYNC_RETRY_MS cadence, so a sustained backend
        // outage does not cause the script to hammer the endpoint.
        if (currentVariant === 'countdown' && currentClockIn) {
          scheduleSync(currentClockIn);
        }
      }, delay);
    }

    // -----------------------------------------------------------------
    // Clock-out flow
    //
    // clickClockOut captures the user's wall-clock at the moment of
    // click and POSTs to /api/lunch/clockout. We optimistically
    // flip into the ClockedOut variant as soon as the local flag is
    // persisted (so a slow / failing network doesn't leave the user
    // staring at an active "Clock out" button) and let the POST
    // happen in the background. If the POST fails we surface an
    // inline message but keep the local freeze -- the user can
    // decide whether to retry by reloading the page (the local flag
    // means the section will not flip back to countdown).
    // -----------------------------------------------------------------
    function clickClockOut(btn) {
      if (pendingClockOut) return;
      if (!confirm('Clock out for today?')) return;

      const now = new Date();
      const timeStr = dateToAmPmString(now);
      pendingClockOut = now;
      if (btn) btn.disabled = true;

      // Persist locally first so a page reload within the same day
      // still renders the frozen variant.
      setLocalClockOutFlag(timeStr);

      // Flip the section immediately using the local clock-in we
      // already have.
      if (currentClockIn) {
        renderClockedOut(currentClockIn, now);
      } else {
        // No clock-in cached locally -- fall through to a DOM read.
        tryInitFromDOM(true);
      }

      postClockOut(todayKey(), timeStr);
    }

    function postClockOut(dateStr, timeStr) {
      const body = JSON.stringify({ date: dateStr, clockOut: timeStr });
      GM_xmlhttpRequest({
        method: 'POST',
        url: CLOCKOUT_ENDPOINT,
        headers: {
          'Content-Type': 'application/json',
          'X-Client-Secret': CLIENT_SECRET,
        },
        data: body,
        timeout: 8000,
        onload: function (resp) {
          if (resp.status >= 200 && resp.status < 300) {
            console.info('[LunchTracker] clock-out synced:', timeStr);
          } else {
            console.warn('[LunchTracker] clock-out sync failed:', resp.status);
            setMeta(`Clocked out at ${timeStr} locally, but server replied ${resp.status}. The LunchLine widget may be stale until you reload.`);
          }
        },
        onerror: function () {
          setMeta(`Clocked out at ${timeStr} locally, but the network call failed. The LunchLine widget may be stale until you reload.`);
        },
        ontimeout: function () {
          setMeta(`Clocked out at ${timeStr} locally, but the request timed out. The LunchLine widget may be stale until you reload.`);
        },
      });
    }

    // -----------------------------------------------------------------
    // Leave POST
    // -----------------------------------------------------------------
    function postLeave(dateStr, clear) {
      const body = JSON.stringify({ date: dateStr, leave: !clear });
      GM_xmlhttpRequest({
        method: 'POST',
        url: LEAVE_ENDPOINT,
        headers: {
          'Content-Type': 'application/json',
          'X-Client-Secret': CLIENT_SECRET,
        },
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
        case 'clockedOut':  renderClockedOut(v.clockIn, v.clockOut); break;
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
      if (!document.hidden) {
        tryInitFromDOM(true);
        // If we are in the countdown variant, kick off a fresh sync
        // attempt so any failed sync from while the tab was hidden
        // (network was asleep, backend was down, etc.) gets retried
        // immediately when the user returns.
        if (currentVariant === 'countdown' && currentClockIn) {
          scheduleSync(currentClockIn);
        }
      }
    });
  }
})();
