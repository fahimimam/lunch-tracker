// Options page: welcome guide, notification settings, history, export.

import { computeState } from './src/state.js';
import { STATUS } from './src/policy.js';
import { fmtHM, parseYmd } from './src/time.js';

const $ = (id) => document.getElementById(id);
const el = (tag, props = {}, ...kids) => {
  const n = Object.assign(document.createElement(tag), props);
  n.append(...kids);
  return n;
};

function send(type, extra = {}) {
  return chrome.runtime.sendMessage({ type, ...extra }).then((r) => {
    if (!r || !r.ok) throw new Error((r && r.error) || 'Something went wrong');
    return r;
  });
}

function feedback(id, text, kind = 'ok') {
  const f = $(id);
  f.textContent = text;
  f.className = `feedback ${kind}`;
  if (text) setTimeout(() => { if (f.textContent === text) f.textContent = ''; }, 3000);
}

// ---- Welcome ---------------------------------------------------------------

if (location.hash === '#welcome') $('welcome').hidden = false;
$('welcome-done').addEventListener('click', () => {
  $('welcome').hidden = true;
  history.replaceState(null, '', location.pathname);
});

// ---- Settings --------------------------------------------------------------

function showSettings(settings) {
  $('notifyEligible').checked = settings.notifyEligible;
  $('headsUpMinutes').value = String(settings.headsUpMinutes);
  $('headsUpMinutes').disabled = !settings.notifyEligible;
  $('autoCheckIn').checked = settings.autoCheckIn;
  $('autoWindowStart').value = settings.autoWindowStart;
  $('autoWindowEnd').value = settings.autoWindowEnd;
  $('probeUrl').value = settings.probeUrl;
  for (const id of ['autoWindowStart', 'autoWindowEnd', 'probeUrl']) $(id).disabled = !settings.autoCheckIn;
}

async function loadSettings() {
  const { settings } = await send('get-settings');
  showSettings(settings);
}

async function save(partial, feedbackId) {
  try {
    const { settings } = await send('set-settings', { settings: partial });
    showSettings(settings);
    feedback(feedbackId, 'Saved.');
  } catch (e) {
    feedback(feedbackId, e.message, 'err');
    loadSettings(); // put the stored values back
  }
}
$('notifyEligible').addEventListener('change', () =>
  save({ notifyEligible: $('notifyEligible').checked }, 'settings-feedback'));
$('headsUpMinutes').addEventListener('change', () =>
  save({ headsUpMinutes: Number($('headsUpMinutes').value) }, 'settings-feedback'));
$('autoCheckIn').addEventListener('change', () => save({ autoCheckIn: $('autoCheckIn').checked }, 'office-status'));
for (const id of ['autoWindowStart', 'autoWindowEnd', 'probeUrl']) {
  $(id).addEventListener('change', () => save({ [id]: $(id).value }, 'office-status'));
}

// ---- Office check ----------------------------------------------------------

const REASONS = {
  disabled: 'auto clock-in is off',
  'off-day': "today is an off day",
  'already-recorded': 'today already has a clock-in or leave',
  'suppressed-today': 'you chose "Not at office" today',
  'outside-window': 'it is outside your auto hours',
  'bad-window': 'the auto hours are invalid',
};

$('check-office').addEventListener('click', async () => {
  const btn = $('check-office');
  btn.disabled = true;
  feedback('office-status', 'Checking…', '');
  try {
    const r = await send('check-office');
    let text;
    let kind = 'ok';
    if (r.net && r.net.reachable) {
      text = `HRMS answered in ${r.net.ms} ms: you're on the office network.`;
      if (r.clockedIn) text += ` Clocked in automatically at ${r.clockedIn}.`;
      else if (r.decision && !r.decision.go) text += ` No auto clock-in because ${REASONS[r.decision.reason] || r.decision.reason}.`;
    } else {
      kind = '';
      text = `HRMS didn't answer (${(r.net && r.net.error) || 'no response'}): you're not on the office network.`;
    }
    const f = $('office-status');
    f.textContent = text;
    f.className = `feedback ${kind}`.trim();
  } catch (e) {
    feedback('office-status', e.message, 'err');
  } finally {
    btn.disabled = false;
  }
});

// ---- History ---------------------------------------------------------------

function verdict(rec) {
  if (rec.leave) return 'Leave';
  if (!rec.clockIn) return '';
  if (!rec.clockOut) return '—';
  const d = parseYmd(rec.date);
  const st = computeState({ [rec.date]: rec }, new Date(d.getFullYear(), d.getMonth(), d.getDate(), 23, 59));
  if (st.status !== STATUS.ClockedOut) return '';
  return `${st.eligible ? '✓ eligible' : '✗ not eligible'} · ${fmtHM(st.workedMs)}`;
}

async function loadHistory() {
  const { days } = await send('get-state');
  const dates = Object.keys(days).sort().reverse();
  $('history-empty').hidden = dates.length > 0;
  $('history').replaceChildren(...dates.map((date) => {
    const rec = days[date];
    const src = el('span', { className: 'src', textContent: rec.source || 'hrms' });
    src.dataset.src = rec.source || 'hrms';
    const del = el('button', { type: 'button', className: 'btn ghost', textContent: 'Delete', title: `Delete ${date}` });
    del.addEventListener('click', async () => {
      if (!confirm(`Delete the record for ${date}?`)) return;
      await send('delete-day', { date });
      await loadHistory();
    });
    const weekday = parseYmd(date).toLocaleDateString(undefined, { weekday: 'short' });
    return el('tr', {},
      el('td', { textContent: `${weekday} ${date}` }),
      el('td', { textContent: rec.clockIn || '—' }),
      el('td', {}, rec.clockIn ? src : ''),
      el('td', { textContent: rec.clockOut || '—' }),
      el('td', { textContent: verdict(rec) }),
      el('td', {}, del));
  }));
}

$('export').addEventListener('click', async () => {
  const data = await send('export');
  delete data.ok;
  const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
  const a = el('a', { href: url, download: `lunch-tracker-${new Date().toISOString().slice(0, 10)}.json` });
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
});

$('clear-all').addEventListener('click', async () => {
  if (!confirm('Delete all recorded days? This cannot be undone.')) return;
  await send('clear-all');
  await loadHistory();
  feedback('history-feedback', 'All data deleted.');
});

// Keep the page current while it is open (HRMS reading, popup actions).
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes.days) loadHistory();
});

$('version').textContent = chrome.runtime.getManifest().version;
loadSettings();
loadHistory();
