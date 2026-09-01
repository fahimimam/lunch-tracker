/**
 * Lunch Eligibility Badge — Background Service Worker (MV3)
 *
 *   Polls https://fahimimam.sytes.net/api/lunch/state once per minute via
 *   chrome.alarms (the only reliable scheduler inside an MV3 service worker,
 *   which is killed after ~30s of inactivity) and projects the result onto
 *   the toolbar via chrome.action.setBadgeText / setBadgeBackgroundColor.
 *
 *   The service worker is also a tiny message router for the popup:
 *     - "get-state"          → return cached state immediately
 *     - "refresh"            → force a fresh /api/lunch/state fetch
 *     - "mark-leave"         → POST /api/lunch/leave, then refresh
 *     - "clock-in"           → POST /api/lunch/clockin, then refresh
 *     - "clock-out"          → POST /api/lunch/clockout, then refresh
 *     - "get-config"         → return { apiBase, lunchMinutes, weekendDays }
 *     - "set-config"         → persist user-changed config
 *
 *   Every POST carries the X-Client-Secret header (mirrors the value
 *   in lunch-tracker.user.js and widget.go.tmpl). Nginx rejects
 *   unauthenticated POSTs with 403 before the Go backend sees them,
 *   so omitting this header was the cause of the "badge stuck on
 *   Not clocked in" symptom. GETs are public and don't send it.
 *
 *   The popup does the per-second HH:MM:SS countdown locally so we never
 *   have to keep a setInterval alive in the (frequently-sleeping) SW.
 */

'use strict';

const DEFAULT_API_BASE    = 'https://fahimimam.sytes.net';
const DEFAULT_LUNCH_MIN   = 6 * 60 + 45;       // 405
const DEFAULT_WEEKEND_DAYS = [5, 6];           // Sat=6, Sun=0  → keep []
const POLL_ALARM          = 'lunchTracker:poll';
const POLL_PERIOD_MIN     = 1;

// Shared client secret validated by Nginx on every POST. Mirrors the
// value in lunch-tracker.user.js and widget.go.tmpl. Without this
// header, Nginx returns 403 before the Go backend ever sees the
// request, which is why the badge previously stayed stuck on
// "Not clocked in" even after a successful clock-in. GET /api/lunch/state
// is public, so we omit the header there.
const CLIENT_SECRET       = 'f128d39831612671b5172930f12b40f5753d9105746538a434184282bb09ec8d';

// Per-status palette — mirrors the existing userscript card.
//     [ background, text ]   (background is the badge fill, text is the badge glyph)
const STATUS_STYLE = {
  NotClockedIn: ['#5a5a6e', '··'],   // dim grey
  ClockedIn:    ['#ffb86b', ''],      // amber
  Eligible:     ['#7df9c2', '✓'],     // green check
  ClockedOut:   ['#60a5fa', '✓'],     // blue check
  OnLeave:      ['#c084fc', 'L'],     // purple L
  Weekend:      ['#7df9c2', '☕'],    // green coffee
  Error:        ['#ef4444', '!'],     // red
  Loading:      ['#5a5a6e', '…'],     // dim
};

// In-memory cache of the last state we successfully fetched.
// chrome.storage.session survives SW restarts within a browser session,
// which is exactly what we want for the popup's instant render.
let cachedState = null;
let cachedConfig = null;

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

async function loadConfig() {
  if (cachedConfig) return cachedConfig;
  const stored = await chrome.storage.sync.get({
    apiBase: DEFAULT_API_BASE,
    lunchMinutes: DEFAULT_LUNCH_MIN,
    weekendDays: DEFAULT_WEEKEND_DAYS,
  });
  // Self-heal an old saved apiBase that still points at the
  // <your-domain> placeholder from the template. Without this, a
  // user who loaded the extension before the real domain was wired
  // up would silently keep polling a URL that does not resolve.
  // Any non-placeholder value is left untouched so a deliberate
  // override (e.g. a staging URL) is preserved.
  let apiBase = stored.apiBase || DEFAULT_API_BASE;
  if (/<your-domain>/.test(apiBase)) {
    apiBase = DEFAULT_API_BASE;
    chrome.storage.sync.set({ apiBase }).catch(() => {});
  }
  cachedConfig = {
    apiBase: stripTrailingSlash(apiBase),
    lunchMinutes: Number(stored.lunchMinutes) || DEFAULT_LUNCH_MIN,
    weekendDays: Array.isArray(stored.weekendDays) ? stored.weekendDays : DEFAULT_WEEKEND_DAYS,
  };
  return cachedConfig;
}

function stripTrailingSlash(s) {
  return s.endsWith('/') ? s.slice(0, -1) : s;
}

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'sync') {
    cachedConfig = null; // force reload on next access
    // Trigger a fresh fetch so the badge reflects new config immediately.
    pollNow().catch(() => {});
  }
});

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------

async function fetchState() {
  const cfg = await loadConfig();
  const url = `${cfg.apiBase}/api/lunch/state`;
  const res = await fetch(url, { method: 'GET', cache: 'no-store' });
  if (!res.ok) throw new Error(`HTTP ${res.status} from ${url}`);
  const data = await res.json();
  if (!isValidState(data)) throw new Error('Malformed state payload');
  return data;
}

async function postLeave() {
  const cfg = await loadConfig();
  const url = `${cfg.apiBase}/api/lunch/leave`;
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Client-Secret': CLIENT_SECRET,
    },
    body: JSON.stringify({}),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} from ${url}`);
  return res.json().catch(() => null);
}

// Manual clock-in / clock-out from the popup. Captures the user's
// wall-clock time using the popup's local clock (the popup is the
// surface that requested the action, so it's the most accurate
// "now" we have). The server's +15m future-slack guard will reject
// significant clock drift, but a tap-on-the-button will always land
// inside the slack window.
function nowAsClockInAmPm() {
  const d = new Date();
  let h = d.getHours();
  const m = String(d.getMinutes()).padStart(2, '0');
  const s = String(d.getSeconds()).padStart(2, '0');
  const ampm = h >= 12 ? 'PM' : 'AM';
  h = h % 12; if (h === 0) h = 12;
  return `${h}:${m}:${s} ${ampm}`;
}

async function postClockIn() {
  const cfg = await loadConfig();
  const url = `${cfg.apiBase}/api/lunch/clockin`;
  const body = JSON.stringify({ date: todayLocalISO(), clockIn: nowAsClockInAmPm() });
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Client-Secret': CLIENT_SECRET,
    },
    body,
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} from ${url}`);
  return res.json().catch(() => null);
}

async function postClockOut() {
  const cfg = await loadConfig();
  const url = `${cfg.apiBase}/api/lunch/clockout`;
  const body = JSON.stringify({ date: todayLocalISO(), clockOut: nowAsClockInAmPm() });
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Client-Secret': CLIENT_SECRET,
    },
    body,
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} from ${url}`);
  return res.json().catch(() => null);
}

function isValidState(s) {
  if (!s || typeof s !== 'object') return false;
  const okStatus = ['NotClockedIn', 'ClockedIn', 'Eligible', 'OnLeave', 'Weekend', 'ClockedOut'].includes(s.status);
  return okStatus && typeof s.date === 'string';
}

// ---------------------------------------------------------------------------
// Date / time helpers
// ---------------------------------------------------------------------------

function todayLocalISO() {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${dd}`;
}

function parseClockInAmPmToDate(clockInStr, dateStr) {
  // clockIn looks like "12:56:07 PM" or "9:01:11 AM".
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

function dateToAmPmString(d) {
  let h = d.getHours();
  const m = String(d.getMinutes()).padStart(2, '0');
  const s = String(d.getSeconds()).padStart(2, '0');
  const ampm = h >= 12 ? 'PM' : 'AM';
  h = h % 12; if (h === 0) h = 12;
  return `${h}:${m}:${s} ${ampm}`;
}

function msToHMS(ms) {
  const total = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return `${h}h ${String(m).padStart(2, '0')}m ${String(s).padStart(2, '0')}s`;
}

// ---------------------------------------------------------------------------
// Status resolution — we don't fully trust the backend's status, we re-derive
// when we have a clockIn so the badge stays accurate even if the backend is
// stale (e.g. user clocked in minutes ago and the snapshot hasn't refreshed).
// ---------------------------------------------------------------------------

function resolveStatus(state, cfg) {
  const today = todayLocalISO();
  if (state.date !== today) {
    // State is from a previous day — show "Weekend" or "NotClockedIn" depending
    // on weekday, but never carry over yesterday's eligibility.
    const wd = new Date().getDay();
    if (cfg.weekendDays.includes(wd)) return 'Weekend';
    return 'NotClockedIn';
  }

  // The backend stamps the day "ClockedOut" once the user records a
  // clock-out. Honor that and skip the live-target override below;
  // the worked counter is frozen at clock-out, so we don't want to
  // re-derive "Eligible" from now-vs-target.
  if (state.clockOut) return 'ClockedOut';

  // Override the backend's status if we have a clock-in and the timeout has
  // clearly elapsed since the snapshot was taken.
  if (state.clockIn && state.status !== 'OnLeave') {
    const clockInDate = parseClockInAmPmToDate(state.clockIn, state.date);
    if (clockInDate) {
      const targetMs = clockInDate.getTime() + cfg.lunchMinutes * 60 * 1000;
      const now = Date.now();
      if (now >= targetMs) return 'Eligible';
      return 'ClockedIn';
    }
  }

  return state.status;
}

function computeTargetExit(state, cfg) {
  if (!state.clockIn) return null;
  const d = parseClockInAmPmToDate(state.clockIn, state.date);
  if (!d) return null;
  return d.getTime() + cfg.lunchMinutes * 60 * 1000;
}

// ---------------------------------------------------------------------------
// Badge rendering
// ---------------------------------------------------------------------------

async function renderBadge() {
  const cfg = await loadConfig();
  const status = cachedState ? resolveStatus(cachedState, cfg) : 'Loading';
  const style = STATUS_STYLE[status] || STATUS_STYLE.Loading;

  // For ClockedIn we show a live HH:MM countdown. For any other state we
  // show a symbol (·, ✓, L, ☕, !, …). The service worker ticks once a
  // second while it's alive; the popup ticks once a second too —
  // whichever is mounted reports the countdown.
  let text = style[1];
  let tooltip = 'Lunch Eligibility Tracker';

  if (status === 'ClockedIn' && cachedState) {
    const target = computeTargetExit(cachedState, cfg);
    if (target) {
      const remainingMs = Math.max(0, target - Date.now());
      text = msToCompact(remainingMs);
      tooltip = `Eligible for lunch in ${msToHMS(remainingMs)} · clocked in ${cachedState.clockIn}`;
    }
  } else if (status === 'Eligible' && cachedState) {
    const target = computeTargetExit(cachedState, cfg);
    if (target) {
      const sinceMs = Date.now() - target;
      text = msToCompact(sinceMs);
      tooltip = `Eligible since ${Date.now() >= target ? 'now' : 'soon'} · clocked in ${cachedState.clockIn}`;
    }
  } else if (cachedState && cachedState.message) {
    tooltip = cachedState.message;
  }

  try {
    await chrome.action.setBadgeBackgroundColor({ color: style[0] });
    await chrome.action.setBadgeText({ text: text || '' });
    await chrome.action.setTitle({ title: tooltip });
  } catch (e) {
    // setBadgeText throws if `text` is empty AND no badge existed previously;
    // safe to swallow.
  }
}

function msToCompact(ms) {
  const total = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  // Badge text is space-limited. Show "Hh Mm" or "Mm Ss" depending on range.
  if (h > 0) return `${h}h${String(m).padStart(2, '0').slice(0, 2)}`;
  return `${m}:${String(s).padStart(2, '0')}`;
}

// ---------------------------------------------------------------------------
// Polling + ticking
// ---------------------------------------------------------------------------

let tickTimer = null;

function startTicker() {
  if (tickTimer) return;
  tickTimer = setInterval(() => {
    renderBadge().catch(() => {});
  }, 1000);
}

function stopTicker() {
  if (tickTimer) {
    clearInterval(tickTimer);
    tickTimer = null;
  }
}

async function pollNow() {
  try {
    const state = await fetchState();
    cachedState = state;
    await chrome.storage.session.set({ lastState: state, lastStateAt: Date.now() });
  } catch (err) {
    console.warn('[LunchTracker] poll failed:', err);
    // Keep showing the last good cached state; if we have nothing, show Error.
    if (!cachedState) {
      cachedState = { status: 'Error', date: todayLocalISO(), message: String(err.message || err) };
    }
  }
  await renderBadge();
}

// ---------------------------------------------------------------------------
// Lifecycle
// ---------------------------------------------------------------------------

chrome.runtime.onInstalled.addListener(async () => {
  await chrome.alarms.create(POLL_ALARM, { periodInMinutes: POLL_PERIOD_MIN });
  await pollNow();
  startTicker();
});

chrome.runtime.onStartup.addListener(async () => {
  // Browser restart: re-hydrate cache from session storage, then re-poll.
  const { lastState } = await chrome.storage.session.get('lastState');
  if (lastState) cachedState = lastState;
  await chrome.alarms.create(POLL_ALARM, { periodInMinutes: POLL_PERIOD_MIN });
  await pollNow();
  startTicker();
});

chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name === POLL_ALARM) {
    await pollNow();
    startTicker(); // SW may have been killed; restart the local tick.
  }
});

// ---------------------------------------------------------------------------
// Message router (popup <-> SW)
// ---------------------------------------------------------------------------

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  (async () => {
    try {
      switch (msg && msg.type) {
        case 'get-state': {
          const cfg = await loadConfig();
          if (cachedState) {
            sendResponse({ ok: true, state: cachedState, config: cfg, resolvedStatus: resolveStatus(cachedState, cfg) });
          } else {
            sendResponse({ ok: true, state: null, config: cfg, resolvedStatus: 'Loading' });
          }
          break;
        }
        case 'refresh': {
          await pollNow();
          const cfg = await loadConfig();
          sendResponse({ ok: true, state: cachedState, config: cfg, resolvedStatus: resolveStatus(cachedState, cfg) });
          break;
        }
        case 'mark-leave': {
          try {
            await postLeave();
          } catch (e) {
            console.warn('[LunchTracker] leave POST failed:', e);
          }
          await pollNow();
          const cfg = await loadConfig();
          sendResponse({ ok: true, state: cachedState, config: cfg, resolvedStatus: resolveStatus(cachedState, cfg) });
          break;
        }
        case 'clock-in': {
          // Returns ok=false on backend rejection (e.g. the +15m
          // future-slack guard) so the popup can surface the error
          // rather than silently swallowing it.
          try {
            await postClockIn();
          } catch (e) {
            sendResponse({ ok: false, error: String(e.message || e) });
            break;
          }
          await pollNow();
          const cfg = await loadConfig();
          sendResponse({ ok: true, state: cachedState, config: cfg, resolvedStatus: resolveStatus(cachedState, cfg) });
          break;
        }
        case 'clock-out': {
          try {
            await postClockOut();
          } catch (e) {
            sendResponse({ ok: false, error: String(e.message || e) });
            break;
          }
          await pollNow();
          const cfg = await loadConfig();
          sendResponse({ ok: true, state: cachedState, config: cfg, resolvedStatus: resolveStatus(cachedState, cfg) });
          break;
        }
        case 'get-config': {
          const cfg = await loadConfig();
          sendResponse({ ok: true, config: cfg });
          break;
        }
        case 'set-config': {
          const updates = {};
          if (typeof msg.apiBase === 'string' && msg.apiBase.trim()) updates.apiBase = stripTrailingSlash(msg.apiBase.trim());
          if (Number.isFinite(msg.lunchMinutes) && msg.lunchMinutes > 0) updates.lunchMinutes = msg.lunchMinutes;
          if (Array.isArray(msg.weekendDays)) updates.weekendDays = msg.weekendDays;
          await chrome.storage.sync.set(updates);
          cachedConfig = null;
          await pollNow();
          sendResponse({ ok: true, config: await loadConfig() });
          break;
        }
        default:
          sendResponse({ ok: false, error: 'unknown message' });
      }
    } catch (err) {
      sendResponse({ ok: false, error: String(err.message || err) });
    }
  })();
  return true; // keep the channel open for async sendResponse
});

// ---------------------------------------------------------------------------
// Boot — runs every time the SW is woken up (which is at least once on install
// and once per browser launch). Keeping the body tiny is the difference
// between "toolbar badge works" and "toolbar badge is 30s behind".
// ---------------------------------------------------------------------------

(async () => {
  const { lastState } = await chrome.storage.session.get('lastState');
  if (lastState) cachedState = lastState;
  await chrome.alarms.create(POLL_ALARM, { periodInMinutes: POLL_PERIOD_MIN });
  await pollNow();
  startTicker();
})();
