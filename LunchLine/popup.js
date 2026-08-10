/**
 * Lunch Eligibility Tracker — Popup script
 *
 *   Pops open, asks the background service worker for the cached state
 *   (instant render — no network round-trip), then drives a 1Hz countdown
 *   locally so the popup feels live without spamming the backend.
 *
 *   Two-way messages handled:
 *     sendMessage("get-state")    → cached state from the SW
 *     sendMessage("refresh")      → forces a fresh fetch and returns new state
 *     sendMessage("mark-leave")   → POST /api/lunch/leave and refresh
 *     sendMessage("get-config")   → user-configurable backend URL & lunch mins
 */

'use strict';

const root       = document.getElementById('root');
const refreshBtn = document.getElementById('refresh-btn');
const leaveBtn   = document.getElementById('leave-btn');
const clockInBtn = document.getElementById('clock-in-btn');
const clockOutBtn = document.getElementById('clock-out-btn');
const optionsBtn = document.getElementById('options-btn');

let state   = null;
let config  = null;
let tickId  = null;

// ---------------------------------------------------------------------------
// Messaging helpers
// ---------------------------------------------------------------------------

function sendMessage(msg) {
  return new Promise((resolve, reject) => {
    chrome.runtime.sendMessage(msg, (resp) => {
      if (chrome.runtime.lastError) {
        reject(new Error(chrome.runtime.lastError.message));
        return;
      }
      if (!resp || !resp.ok) {
        reject(new Error((resp && resp.error) || 'unknown error'));
        return;
      }
      resolve(resp);
    });
  });
}

// ---------------------------------------------------------------------------
// Local clock & countdown
// ---------------------------------------------------------------------------

function todayLocalISO() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function parseClockInToDate(clockInStr, dateStr) {
  const m = /^(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(AM|PM)$/i.exec((clockInStr || '').trim());
  if (!m) return null;
  let h = parseInt(m[1], 10);
  const min = parseInt(m[2], 10);
  const sec = m[3] ? parseInt(m[3], 10) : 0;
  const ampm = m[4].toUpperCase();
  if (ampm === 'PM' && h < 12) h += 12;
  if (ampm === 'AM' && h === 12) h = 0;
  const [y, mo, d] = dateStr.split('-').map(Number);
  return new Date(y, mo - 1, d, h, min, sec, 0);
}

function formatHM(target) {
  if (!target) return '—';
  const d = new Date(target);
  let h = d.getHours();
  const m = String(d.getMinutes()).padStart(2, '0');
  const ampm = h >= 12 ? 'PM' : 'AM';
  h = h % 12; if (h === 0) h = 12;
  return `${h}:${m} ${ampm}`;
}

function msToHMS(ms) {
  const total = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return `${h}h ${String(m).padStart(2, '0')}m ${String(s).padStart(2, '0')}s`;
}

// ---------------------------------------------------------------------------
// Status resolution (mirror of background.js so the popup can show the same
// logical state without waiting for the next poll)
// ---------------------------------------------------------------------------

function resolveStatus(s, cfg) {
  const today = todayLocalISO();
  if (!s || s.date !== today) {
    const wd = new Date().getDay();
    if ((cfg.weekendDays || []).includes(wd)) return 'Weekend';
    return 'NotClockedIn';
  }
  if (s.clockIn && s.status !== 'OnLeave') {
    const d = parseClockInToDate(s.clockIn, s.date);
    if (d) {
      const targetMs = d.getTime() + (cfg.lunchMinutes || 405) * 60 * 1000;
      return Date.now() >= targetMs ? 'Eligible' : 'ClockedIn';
    }
  }
  return s.status;
}

function pillClassFor(status) {
  return ({
    NotClockedIn: 'idle',
    ClockedIn:    'clockedin',
    Eligible:     'eligible',
    ClockedOut:   'clockedout',
    OnLeave:      'leave',
    Weekend:      'weekend',
    Error:        'error',
    Loading:      'loading',
  })[status] || 'idle';
}

function statusCopy(status, s) {
  switch (status) {
    case 'ClockedIn':
      return { headline: 'Counting down…',  meta: 'You\'re clocked in. Lunch eligibility in progress.' };
    case 'Eligible':
      return { headline: 'Eligible for lunch', meta: 'You\'ve crossed the 6h 45m mark. Enjoy!' };
    case 'ClockedOut':
      return { headline: 'Clocked out',     meta: 'Day is done. See you tomorrow.' };
    case 'OnLeave':
      return { headline: 'On Leave',        meta: 'Today is marked as on leave.' };
    case 'Weekend':
      return { headline: 'Weekend',         meta: 'No need to clock in today — relax.' };
    case 'NotClockedIn':
      return { headline: 'Not clocked in',  meta: 'Click Clock In to start the lunch countdown.' };
    case 'Error':
      return { headline: 'Backend unreachable', meta: 'Polling ' + (config.apiBase || '?') + ' — check Options or try Refresh.' };
    case 'Loading':
    default:
      return { headline: 'Loading…',        meta: 'Fetching today\'s state.' };
  }
}

// Map of status → which action buttons make sense to show.
function visibleButtons(status) {
  return {
    clockIn:  status === 'NotClockedIn' || status === 'Weekend' || status === 'OnLeave' || status === 'Error',
    clockOut: status === 'ClockedIn' || status === 'Eligible',
    leave:    status === 'NotClockedIn' || status === 'ClockedIn' || status === 'Eligible',
    refresh:  true,
  };
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

function targetExitEpoch(s, cfg) {
  if (!s || !s.clockIn) return null;
  const d = parseClockInToDate(s.clockIn, s.date);
  if (!d) return null;
  return d.getTime() + (cfg.lunchMinutes || 405) * 60 * 1000;
}

function render() {
  if (!config) return;
  const status = state ? resolveStatus(state, config) : 'Loading';
  const copy = statusCopy(status, state);
  const pillCls = pillClassFor(status);
  const target = targetExitEpoch(state, config);

  let countdownHtml = '';
  if (status === 'ClockedIn' && target) {
    const remainingMs = Math.max(0, target - Date.now());
    countdownHtml = `<p class="countdown" data-cd="remaining">${msToHMS(remainingMs)}</p>`;
  } else if (status === 'Eligible' && target) {
    const sinceMs = Math.max(0, Date.now() - target);
    countdownHtml = `<p class="countdown" data-cd="since">${msToHMS(sinceMs)}</p>`;
  } else if (status === 'ClockedOut' && state && state.workedMs) {
    // Worked counter is FROZEN at clock-out - clock-in. Do not
    // tick: the day is done and re-rendering would only add noise.
    // The backend computes WorkedMS at save time so the popup doesn't
    // have to re-parse hh:mm:ss AM/PM and subtract.
    countdownHtml = `<p class="countdown" data-cd="worked">${msToHMS(state.workedMs)}</p>`;
  } else if (status === 'Loading') {
    countdownHtml = `<p class="countdown" data-cd="placeholder">—</p>`;
  }

  const clockInRow = state && state.clockIn
    ? `<div class="row"><span class="label">Clocked in</span><span class="val">${state.clockIn}</span></div>`
    : '';
  const clockOutRow = state && state.clockOut
    ? `<div class="row"><span class="label">Clocked out</span><span class="val">${state.clockOut}</span></div>`
    : '';
  const targetRow = target
    ? `<div class="row"><span class="label">Eligible at</span><span class="val">${formatHM(target)}</span></div>`
    : '';
  const dateRow = state
    ? `<div class="row"><span class="label">Date</span><span class="val">${state.date}</span></div>`
    : '';

  root.innerHTML = `
    <p class="status">
      <span>${copy.headline}</span>
      <span class="pill ${pillCls}">${status}</span>
    </p>
    ${countdownHtml}
    <p class="meta">${copy.meta}</p>
    ${clockInRow}
    ${clockOutRow}
    ${targetRow}
    ${dateRow}
  `;

  // Show/hide footer buttons based on what makes sense for the
  // current status. Hidden buttons don't take layout space (we
  // toggle the `hidden` attribute on the parent footer).
  const vis = visibleButtons(status);
  document.querySelector('.ftr').hidden = !vis.clockIn && !vis.clockOut && !vis.leave && !vis.refresh;
  clockInBtn.hidden  = !vis.clockIn;
  clockOutBtn.hidden = !vis.clockOut;
  leaveBtn.hidden    = !vis.leave;
  refreshBtn.hidden  = !vis.refresh;
}

function tick() {
  if (!state || !config) return;
  const status = resolveStatus(state, config);
  // ClockedOut is frozen: the worked counter is computed once at
  // render and never advances. Bail before touching the DOM.
  if (status === 'ClockedOut') return;
  const target = targetExitEpoch(state, config);
  const el = root.querySelector('[data-cd]');
  if (!el) return;
  if (status === 'ClockedIn' && target) {
    el.textContent = msToHMS(Math.max(0, target - Date.now()));
  } else if (status === 'Eligible' && target) {
    el.textContent = msToHMS(Math.max(0, Date.now() - target));
  }
}

function startTick() {
  if (tickId) return;
  tickId = setInterval(tick, 1000);
}

function stopTick() {
  if (tickId) { clearInterval(tickId); tickId = null; }
}

// ---------------------------------------------------------------------------
// Wire-up
// ---------------------------------------------------------------------------

async function load(forceRefresh) {
  refreshBtn.disabled = true;
  try {
    const resp = forceRefresh
      ? await sendMessage({ type: 'refresh' })
      : await sendMessage({ type: 'get-state' });
    state  = resp.state;
    config = resp.config;
    render();
    startTick();
  } catch (err) {
    state = null;
    config = { apiBase: '', lunchMinutes: 405, weekendDays: [] };
    render();
  } finally {
    refreshBtn.disabled = false;
  }
}

async function markLeave() {
  if (!confirm('Mark today as on leave?')) return;
  leaveBtn.disabled = true;
  refreshBtn.disabled = true;
  try {
    const resp = await sendMessage({ type: 'mark-leave' });
    state  = resp.state;
    config = resp.config;
    render();
    startTick();
  } catch (err) {
    alert('Failed to mark leave: ' + (err.message || err));
  } finally {
    leaveBtn.disabled = false;
    refreshBtn.disabled = false;
  }
}

// Manual clock-in from the popup. Captures the local wall-clock and
// POSTs it to the backend. On success the SW re-polls and returns
// the fresh state, which render() then renders with the countdown
// ticking. On backend rejection (e.g. future-slack guard) we surface
// the error and let the user retry — they may have hit the button
// from a clock-skewed machine.
async function clickClockIn() {
  if (!confirm('Clock in for now?')) return;
  clockInBtn.disabled = true;
  try {
    const resp = await sendMessage({ type: 'clock-in' });
    if (!resp || !resp.ok) {
      alert('Clock in failed: ' + ((resp && resp.error) || 'unknown error'));
      return;
    }
    state  = resp.state;
    config = resp.config;
    render();
    startTick();
  } catch (err) {
    alert('Clock in failed: ' + (err.message || err));
  } finally {
    clockInBtn.disabled = false;
  }
}

async function clickClockOut() {
  if (!confirm('Clock out for now?')) return;
  clockOutBtn.disabled = true;
  try {
    const resp = await sendMessage({ type: 'clock-out' });
    if (!resp || !resp.ok) {
      alert('Clock out failed: ' + ((resp && resp.error) || 'unknown error'));
      return;
    }
    state  = resp.state;
    config = resp.config;
    render();
    // No startTick() for ClockedOut: the worked counter is frozen.
  } catch (err) {
    alert('Clock out failed: ' + (err.message || err));
  } finally {
    clockOutBtn.disabled = false;
  }
}

function openOptions() {
  if (chrome.runtime.openOptionsPage) {
    chrome.runtime.openOptionsPage();
  } else {
    chrome.tabs.create({ url: chrome.runtime.getURL('options.html') });
  }
}

refreshBtn.addEventListener('click', () => load(true));
leaveBtn.addEventListener('click', markLeave);
clockInBtn.addEventListener('click', clickClockIn);
clockOutBtn.addEventListener('click', clickClockOut);
optionsBtn.addEventListener('click', openOptions);

// Kick it off. We do `get-state` first (instant), then `refresh` to pull
// fresh data without blocking the initial render.
load(false).then(() => load(true));
