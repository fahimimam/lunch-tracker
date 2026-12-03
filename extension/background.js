// Background service worker. It is the only part of the extension that
// writes data. Records live in chrome.storage.local and today's status is
// computed locally, so everything works offline.
//
//   content/hrms.js ──"hrms-clockin"──▶ here ──▶ storage ──▶ badge + notifications
//   popup / options ──actions────────▶ here
//
// Chrome stops the worker when it is idle, so nothing important is kept in
// variables: listeners are registered at the top level, timers are
// chrome.alarms, and state is read back from storage each time.

import { createStore } from './src/store.js';
import { computeState, targetExit } from './src/state.js';
import { STATUS, THRESHOLD_MS } from './src/policy.js';
import { ymd, formatClock, fmtBadge, fmtHM } from './src/time.js';
import { normalizeCheckedIn } from './src/hrms-parse.js';
import { MergeError } from './src/merge.js';
import { probe } from './src/office.js';
import { autoDecision } from './src/auto.js';
import { createSync, cleanServerUrl, originPattern } from './src/sync.js';

const store = createStore(chrome.storage.local);
const sync = createSync({ area: chrome.storage.local, store });

const PULL_EVERY_MS = 5 * 60_000; // pull from the server this often
const PULL_ON_OPEN_MS = 60_000;   // opening the popup pulls if the last pull is older

const HRMS_URL = 'https://pathaohr.live/people';

const ALARM_TICK = 'tick';         // every minute: badge, new day, sync
const ALARM_ELIGIBLE = 'eligible'; // once, at the moment you become eligible
const ALARM_HEADS_UP = 'heads-up'; // once, a few minutes before that
const ALARM_OFFICE = 'office';     // every 5 min while auto clock-in is on
const OFFICE_PERIOD_MIN = 5;

const BADGE = {
  [STATUS.NotClockedIn]: ['#6b6b80', '··'],
  [STATUS.ClockedIn]: ['#f59e0b', ''],  // shows the time left instead
  [STATUS.Eligible]: ['#10b981', '✓'],
  [STATUS.ClockedOut]: ['#3b82f6', '✓'], // ✗ when not eligible
  [STATUS.OnLeave]: ['#a855f7', 'L'],
  [STATUS.Weekend]: ['#6b6b80', ''],
};

async function currentState(now = new Date()) {
  return computeState(await store.getDays(), now);
}

/** Recompute today's state, repaint the badge and reset the alarms. */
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
  if (s.status !== wantStatus) return; // things changed since the alarm was set
  if (!(await store.markNotified(s.date, kind))) return;
  const [title, message] = kind === 'eligible'
    ? ['Eligible for lunch 🍱', `You've passed ${fmtHM(THRESHOLD_MS)} since ${s.clockIn}. Enjoy!`]
    : [`${settings.headsUpMinutes} minutes to lunch eligibility`, `Eligible at ${s.targetExit}.`];
  chrome.notifications.create(`${kind}-${s.date}`, {
    type: 'basic',
    iconUrl: 'icons/icon-128.png',
    title,
    message: s.source === 'hrms' ? message : `${message} (clock-in is ${sourceLabel(s.source)}; open HRMS to confirm)`,
    priority: 1,
  });
}

// ---------------------------------------------------------------------------
// Auto clock-in (office network detection)
// ---------------------------------------------------------------------------

/**
 * If auto clock-in applies now and we're on the office network, record a
 * clock-in for this moment. `force` probes anyway, for the options page's
 * "Check now" button, which shows the returned summary.
 */
async function maybeAutoCheckIn(trigger, { force = false } = {}) {
  const now = new Date();
  const [settings, state, suppressedDate] = await Promise.all([
    store.getSettings(), currentState(now), store.getSuppressedDate(),
  ]);
  const decision = autoDecision({ settings, state, now, suppressedDate });
  if (!decision.go && !force) return { trigger, decision };

  const net = await probe(settings.probeUrl);
  if (!decision.go || !net.reachable) return { trigger, decision, net };

  const clockIn = formatClock(now);
  const res = await store.updateDay(state.date, { clockIn, source: 'auto' }, now, { ifAbsent: true });
  if (res.changed) {
    await refresh();
    syncSoon([state.date]);
    chrome.notifications.create(`auto-${state.date}`, {
      type: 'basic',
      iconUrl: 'icons/icon-128.png',
      title: `Auto clocked in at ${clockIn.replace(/:\d\d (AM|PM)$/, ' $1')}`,
      message: 'Office network detected. Open HRMS to replace this with your real punch time. Not at the office? Undo it from the popup.',
      priority: 1,
    });
  }
  return { trigger, decision, net, clockedIn: res.changed ? clockIn : '' };
}

async function armOfficeAlarm() {
  const { autoCheckIn } = await store.getSettings();
  if (autoCheckIn) await chrome.alarms.create(ALARM_OFFICE, { periodInMinutes: OFFICE_PERIOD_MIN });
  else await chrome.alarms.clear(ALARM_OFFICE);
}

function sourceLabel(src) {
  return { hrms: 'from HRMS', manual: 'entered manually', auto: 'auto-detected' }[src] || 'from HRMS';
}

/** Apply a change to a day, refresh the badge, and queue it for sync. */
async function act(patch, date = ymd(new Date())) {
  const res = await store.updateDay(date, patch);
  const state = await refresh();
  if (res.changed) syncSoon([date]);
  return { ...res, state };
}

// ---------------------------------------------------------------------------
// Sync with the user's own server (phone access). Does nothing unless paired.
// ---------------------------------------------------------------------------

/** Push these dates in the background, then repaint in case the server changed them. */
function syncSoon(dates) {
  sync.markDirty(dates)
    .then(() => sync.flush())
    .then(() => refresh())
    .catch((e) => console.warn('[lunch-tracker] sync push failed', e));
}

/** Retry queued pushes, and pull if the last pull is older than `maxAgeMs`. */
async function syncTick(maxAgeMs = PULL_EVERY_MS) {
  const st = await sync.status();
  if (!st.paired || st.unpairedByServer) return st;
  if (st.queued) await sync.flush();
  if (!st.lastPullAt || Date.now() - st.lastPullAt > maxAgeMs) {
    const r = await sync.pull();
    if (r.needPush && r.needPush.length) await sync.flush();
    if (r.changed && r.changed.length) await refresh();
  }
  return sync.status();
}

const popupActions = {
  async 'get-state'() {
    // Fetch any phone edits; the popup re-renders when storage changes.
    syncTick(PULL_ON_OPEN_MS).catch(() => {});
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
    if (await store.deleteDay(msg.date)) syncSoon([msg.date]);
    return { state: await refresh() };
  },
  'sync-status': async () => ({ sync: await sync.status() }),
  async 'pair-server'(msg) {
    const url = cleanServerUrl(msg.serverUrl);
    if (!url) throw new Error('Server URL must look like https://example.com/api/lunch');
    // Only the options page can ask for the permission (it needs a click),
    // so here we just check that it was granted.
    if (!(await chrome.permissions.contains({ origins: [originPattern(url)] }))) {
      throw new Error(`Chrome permission for ${new URL(url).origin} was not granted`);
    }
    await sync.pair(url, msg.code, msg.name || 'Chrome');
    await refresh();
    return { sync: await sync.status() };
  },
  async 'unpair-server'() {
    const { serverUrl } = await sync.status();
    await sync.unpair();
    if (serverUrl) chrome.permissions.remove({ origins: [originPattern(serverUrl)] }).catch(() => {});
    return { sync: await sync.status() };
  },
  async 'sync-now'() {
    await sync.flush();
    await syncTick(0);
    await refresh();
    return { sync: await sync.status() };
  },
  'get-settings': async () => ({ settings: await store.getSettings() }),
  async 'set-settings'(msg) {
    const before = await store.getSettings();
    const settings = await store.setSettings(msg.settings || {});
    await armOfficeAlarm();
    await refresh();
    // Check right away when auto is switched on, not at the next alarm.
    if (settings.autoCheckIn && !before.autoCheckIn) maybeAutoCheckIn('enabled').catch(() => {});
    return { settings };
  },
  // Options "Check now": always probes, and clocks in if auto applies.
  'check-office': () => maybeAutoCheckIn('manual-check', { force: true }),
  // Popup "Not at office? Undo": remove today's auto clock-in and skip auto for the rest of the day.
  async 'not-at-office'() {
    const date = ymd(new Date());
    const days = await store.getDays();
    if (days[date] && days[date].source === 'auto' && (await store.deleteDay(date))) syncSoon([date]);
    await store.suppressAuto(date);
    return { state: await refresh() };
  },
  async 'export'() {
    return { days: await store.getDays(), exportedAt: new Date().toISOString() };
  },
  async 'clear-all'() {
    await store.clearAll();
    return { state: await refresh() };
  },
};

/** The only request a web page (through the content script) is allowed to make. */
async function handleHrmsClockIn(msg) {
  const clockIn = normalizeCheckedIn(msg.text);
  if (!clockIn) return { ok: false, reason: 'not-a-time' };
  try {
    const res = await act({ clockIn, source: 'hrms' });
    if (res.changed) console.info('[lunch-tracker] HRMS clock-in', clockIn, '→ target', targetExit(res.record));
    return { ok: true, applied: res.applied, changed: res.changed };
  } catch (e) {
    // Usually a "future" time: HRMS still shows yesterday's clock-in after midnight.
    if (e instanceof MergeError) return { ok: false, reason: e.code };
    throw e;
  }
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (sender.id !== chrome.runtime.id || !msg || typeof msg.type !== 'string') return false;

  // The popup and options page have an extension URL, even when options is
  // open in a tab. Anything else is the content script on an HRMS page,
  // which may only report a clock-in. (sender.tab says nothing here.)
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
  return true; // sendResponse is called later
});

// ---------------------------------------------------------------------------
// Startup and events
// ---------------------------------------------------------------------------

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === ALARM_ELIGIBLE) notify('eligible').finally(refresh);
  else if (alarm.name === ALARM_HEADS_UP) notify('headsUp');
  else if (alarm.name === ALARM_TICK) refresh().then(() => syncTick()).catch(() => {});
  else if (alarm.name === ALARM_OFFICE) maybeAutoCheckIn('alarm');
});

// Unlocking or waking the laptop is the likeliest sign you just got to the office.
chrome.idle.onStateChanged.addListener((s) => {
  if (s === 'active') maybeAutoCheckIn('idle-active');
});

chrome.notifications.onClicked.addListener((id) => {
  chrome.notifications.clear(id);
  if (id.startsWith('auto-')) {
    chrome.tabs.create({ url: HRMS_URL }); // so HRMS can replace the auto time
    return;
  }
  // openPopup fails without a focused browser window; open options instead.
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
  // Creating an alarm that already exists just replaces it.
  await chrome.alarms.create(ALARM_TICK, { periodInMinutes: 1, delayInMinutes: 1 });
  await armOfficeAlarm();
  await refresh();
  await maybeAutoCheckIn('startup');
}

// The worker restarts on every alarm or message, often without onStartup
// or onInstalled firing, so refresh the badge on every load.
refresh().catch((e) => console.warn('[lunch-tracker] refresh failed', e));
