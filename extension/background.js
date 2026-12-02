// Lunch Tracker: background service worker (MV3, ES module).
//
// Owns all state. The extension works fully offline: records live in
// chrome.storage.local and today's status is computed locally.
//
//   content/hrms.js ──"hrms-clockin"──▶ here ──▶ storage ──▶ badge + notifications
//   popup / options ──actions────────▶ here
//
// MV3 service workers are killed when idle, so nothing important lives
// in module variables: listeners are registered synchronously at the top
// level, timers are chrome.alarms, and state is re-read from storage.

import { createStore } from './src/store.js';
import { computeState, targetExit } from './src/state.js';
import { STATUS } from './src/policy.js';
import { ymd, formatClock, fmtBadge } from './src/time.js';
import { normalizeCheckedIn } from './src/hrms-parse.js';
import { MergeError } from './src/merge.js';

const store = createStore(chrome.storage.local);

const HRMS_URL = 'https://pathaohr.live/people';

const ALARM_TICK = 'tick';         // every minute: badge + day rollover
const ALARM_ELIGIBLE = 'eligible'; // one-shot at clock-in + 6h45m
const ALARM_HEADS_UP = 'heads-up'; // one-shot N minutes before

const BADGE = {
  [STATUS.NotClockedIn]: ['#6b6b80', '··'],
  [STATUS.ClockedIn]: ['#f59e0b', ''],     // text = time remaining
  [STATUS.Eligible]: ['#10b981', '✓'],
  [STATUS.ClockedOut]: ['#3b82f6', '✓'],    // '✗' if not eligible
  [STATUS.OnLeave]: ['#a855f7', 'L'],
  [STATUS.Weekend]: ['#6b6b80', ''],
};

// ---------------------------------------------------------------------------
// Core
// ---------------------------------------------------------------------------

async function currentState(now = new Date()) {
  return computeState(await store.getDays(), now);
}

/** Recompute, repaint the badge, and (re)arm the one-shot alarms. */
async function refresh() {
  const now = new Date();
  const state = await currentState(now);
  await paintBadge(state, now);
  await armAlarms(state, now);
  return state;
}

async function paintBadge(s, now) {
  const [color, glyph] = BADGE[s.status] || BADGE[STATUS.NotClockedIn];
  let text = glyph;
  let title = s.message;
  if (s.status === STATUS.ClockedIn) {
    text = fmtBadge(s.targetMs - now.getTime());
    title = `Eligible for lunch at ${s.targetExit} (clocked in ${s.clockIn}, ${sourceLabel(s.source)})`;
  } else if (s.status === STATUS.ClockedOut && !s.eligible) {
    text = '✗';
  } else if (s.status === STATUS.NotClockedIn) {
    title = 'Not clocked in yet: open HRMS once today, or clock in from here';
  }
  await chrome.action.setBadgeBackgroundColor({ color });
  await chrome.action.setBadgeText({ text });
  await chrome.action.setTitle({ title: `Lunch Tracker: ${title}` });
}

async function armAlarms(s, now) {
  if (s.status !== STATUS.ClockedIn) {
    await chrome.alarms.clear(ALARM_ELIGIBLE);
    await chrome.alarms.clear(ALARM_HEADS_UP);
    return;
  }
  const settings = await store.getSettings();
  await chrome.alarms.create(ALARM_ELIGIBLE, { when: s.targetMs });
  const headsUpAt = s.targetMs - settings.headsUpMinutes * 60_000;
  if (settings.headsUpMinutes > 0 && headsUpAt > now.getTime()) {
    await chrome.alarms.create(ALARM_HEADS_UP, { when: headsUpAt });
  } else {
    await chrome.alarms.clear(ALARM_HEADS_UP);
  }
}

async function notify(kind) {
  const settings = await store.getSettings();
  if (!settings.notifyEligible) return;
  const s = await currentState();
  const wantStatus = kind === 'eligible' ? STATUS.Eligible : STATUS.ClockedIn;
  if (s.status !== wantStatus) return; // clocked out, leave, undone…
  if (!(await store.markNotified(s.date, kind))) return;
  const [title, message] = kind === 'eligible'
    ? ['Eligible for lunch 🍱', `You've passed 6h 45m since ${s.clockIn}. Enjoy!`]
    : [`${settings.headsUpMinutes} minutes to lunch eligibility`, `Eligible at ${s.targetExit}.`];
  chrome.notifications.create(`${kind}-${s.date}`, {
    type: 'basic',
    iconUrl: 'icons/icon-128.png',
    title,
    message: s.source === 'hrms' ? message : `${message} (clock-in is ${sourceLabel(s.source)}; open HRMS to confirm)`,
    priority: 1,
  });
}

function sourceLabel(src) {
  return { hrms: 'from HRMS', manual: 'entered manually', auto: 'auto-detected' }[src] || 'from HRMS';
}

// ---------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------

async function act(patch, date = ymd(new Date())) {
  const res = await store.updateDay(date, patch);
  const state = await refresh();
  return { ...res, state };
}

const popupActions = {
  async 'get-state'() {
    const now = new Date();
    const days = await store.getDays();
    return { state: computeState(days, now), days, settings: await store.getSettings(), hrmsUrl: HRMS_URL };
  },
  'clock-in': () => act({ clockIn: formatClock(new Date()), source: 'manual' }),
  'clock-out': () => act({ clockOut: formatClock(new Date()) }),
  'clear-clock-out': () => act({ clockOut: '' }),
  'set-leave': (msg) => act({ leave: !!msg.leave }),
  async 'delete-day'(msg) {
    if (typeof msg.date !== 'string') throw new Error('date required');
    await store.deleteDay(msg.date);
    return { state: await refresh() };
  },
  'get-settings': async () => ({ settings: await store.getSettings() }),
  async 'set-settings'(msg) {
    const settings = await store.setSettings(msg.settings || {});
    await refresh();
    return { settings };
  },
  async 'export'() {
    return { days: await store.getDays(), exportedAt: new Date().toISOString() };
  },
  async 'clear-all'() {
    await store.clearAll();
    return { state: await refresh() };
  },
};

/** The only thing a web page (via our content script) may do. */
async function handleHrmsClockIn(msg) {
  const clockIn = normalizeCheckedIn(msg.text);
  if (!clockIn) return { ok: false, reason: 'not-a-time' };
  try {
    const res = await act({ clockIn, source: 'hrms' });
    if (res.changed) console.info('[lunch-tracker] HRMS clock-in', clockIn, '→ target', targetExit(res.record));
    return { ok: true, applied: res.applied, changed: res.changed };
  } catch (e) {
    // Typically "in the future": HRMS still showing yesterday after midnight.
    if (e instanceof MergeError) return { ok: false, reason: e.code };
    throw e;
  }
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (sender.id !== chrome.runtime.id || !msg || typeof msg.type !== 'string') return false;

  // Our own pages (popup, options) have an extension URL, even when the
  // options page is open in a tab. Anything else is the content script
  // running inside an HRMS web page, which may only report a clock-in.
  const fromExtensionPage = typeof sender.url === 'string' && sender.url.startsWith(chrome.runtime.getURL(''));
  let work;
  if (!fromExtensionPage) {
    work = msg.type === 'hrms-clockin' ? handleHrmsClockIn(msg) : Promise.resolve({ ok: false, reason: 'forbidden' });
  } else {
    const fn = popupActions[msg.type];
    work = fn ? Promise.resolve(fn(msg)).then((r) => ({ ok: true, ...r })) : Promise.resolve({ ok: false, error: 'unknown message' });
  }
  work
    .catch((e) => ({ ok: false, error: e instanceof MergeError ? e.message : String(e && e.message || e), code: e && e.code }))
    .then(sendResponse);
  return true; // async response
});

// ---------------------------------------------------------------------------
// Lifecycle
// ---------------------------------------------------------------------------

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === ALARM_ELIGIBLE) notify('eligible').finally(refresh);
  else if (alarm.name === ALARM_HEADS_UP) notify('headsUp');
  else if (alarm.name === ALARM_TICK) refresh();
});

chrome.notifications.onClicked.addListener((id) => {
  chrome.notifications.clear(id);
  // openPopup needs a focused normal window; fall back to the options page.
  const fallback = () => chrome.runtime.openOptionsPage();
  if (chrome.action.openPopup) chrome.action.openPopup().catch(fallback);
  else fallback();
});

chrome.runtime.onInstalled.addListener((details) => {
  if (details.reason === 'install') {
    chrome.tabs.create({ url: chrome.runtime.getURL('options.html#welcome') });
  }
  boot();
});

chrome.runtime.onStartup.addListener(boot);

async function boot() {
  // Re-creating an alarm with the same name replaces it; cheap and idempotent.
  await chrome.alarms.create(ALARM_TICK, { periodInMinutes: 1, delayInMinutes: 1 });
  await refresh();
}

// Every wake-up (alarm, message, startup) re-runs the module, so make sure
// the badge is fresh even if neither onInstalled nor onStartup fired.
refresh().catch((e) => console.warn('[lunch-tracker] refresh failed', e));
