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

async function loadSettings() {
  const { settings } = await send('get-settings');
  $('notifyEligible').checked = settings.notifyEligible;
  $('headsUpMinutes').value = String(settings.headsUpMinutes);
  $('headsUpMinutes').disabled = !settings.notifyEligible;
}

async function saveSettings() {
  try {
    const { settings } = await send('set-settings', {
      settings: {
        notifyEligible: $('notifyEligible').checked,
        headsUpMinutes: Number($('headsUpMinutes').value),
      },
    });
    $('headsUpMinutes').disabled = !settings.notifyEligible;
    feedback('settings-feedback', 'Saved.');
  } catch (e) {
    feedback('settings-feedback', e.message, 'err');
  }
}
$('notifyEligible').addEventListener('change', saveSettings);
$('headsUpMinutes').addEventListener('change', saveSettings);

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
