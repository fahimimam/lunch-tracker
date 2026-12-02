// Popup: renders today's state from the background worker and ticks the
// countdown locally once per second. All writes go through the worker.

import { STATUS } from './src/policy.js';
import { fmtHMS, fmtHM, parseYmd } from './src/time.js';
import { computeState, targetExit } from './src/state.js';

const $ = (id) => document.getElementById(id);
const el = (tag, props = {}, ...kids) => {
  const n = Object.assign(document.createElement(tag), props);
  n.append(...kids);
  return n;
};

let snapshot = null; // last get-state response

const HEADLINES = {
  [STATUS.NotClockedIn]: 'Not clocked in',
  [STATUS.ClockedIn]: 'Counting down',
  [STATUS.Eligible]: 'Eligible for lunch',
  [STATUS.ClockedOut]: 'Clocked out',
  [STATUS.OnLeave]: 'On leave',
  [STATUS.Weekend]: 'Off day',
};
const PILL = {
  [STATUS.NotClockedIn]: 'Waiting',
  [STATUS.ClockedIn]: 'In progress',
  [STATUS.Eligible]: 'Eligible',
  [STATUS.ClockedOut]: 'Done',
  [STATUS.OnLeave]: 'Leave',
  [STATUS.Weekend]: 'Off',
};
const SOURCE_LABEL = { hrms: 'HRMS', manual: 'manual', auto: 'auto' };

function send(type, extra = {}) {
  return chrome.runtime.sendMessage({ type, ...extra }).then((r) => {
    if (!r || !r.ok) throw new Error((r && r.error) || 'Something went wrong');
    return r;
  });
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

function render() {
  const s = snapshot.state;
  $('headline').textContent = HEADLINES[s.status] || s.status;
  $('pill').textContent = PILL[s.status] || s.status;
  $('pill').dataset.s = s.status;
  $('message').textContent = s.status === STATUS.ClockedIn || s.status === STATUS.Eligible ? '' : s.message;

  renderRows(s);
  renderHint(s);
  renderActions(s);
  renderWeek();
  tick();
}

function renderRows(s) {
  const rows = [];
  if (s.clockIn && s.status !== STATUS.Weekend) {
    rows.push(['Clocked in', s.clockIn, s.source]);
    rows.push(['Eligible at', s.targetExit]);
  }
  if (s.clockOut && s.status === STATUS.ClockedOut) rows.push(['Clocked out', s.clockOut]);
  $('rows').replaceChildren(...rows.map(([label, val, src]) => {
    const v = el('span', { className: 'val', textContent: val });
    if (src) {
      const chip = el('span', { className: 'src', textContent: SOURCE_LABEL[src] || src, title: `Source: ${src}` });
      chip.dataset.src = src;
      v.append(chip);
    }
    return el('div', { className: 'row' }, el('span', { className: 'label', textContent: label }), v);
  }));
}

function renderHint(s) {
  let text = '';
  if (s.status === STATUS.NotClockedIn) {
    text = 'Open HRMS once today and your clock-in is picked up automatically.';
  } else if ((s.status === STATUS.ClockedIn || s.status === STATUS.Eligible) && s.source !== 'hrms') {
    text = s.source === 'auto'
      ? 'Auto-detected when your laptop joined the office network, so it may be later than your real punch.'
      : 'This clock-in is manual.';
    text += ' Open HRMS to replace it with your real punch time.';
  }
  $('hint').hidden = !text;
  $('hint-text').textContent = text;
}

function renderActions(s) {
  const b = [];
  switch (s.status) {
    case STATUS.NotClockedIn:
      b.push(button('Clock in now', 'primary', () => send('clock-in'), 'Clock in at the current time?'));
      b.push(button('On leave today', 'ghost', () => send('set-leave', { leave: true })));
      break;
    case STATUS.ClockedIn:
    case STATUS.Eligible:
      b.push(button('Clock out', s.status === STATUS.Eligible ? 'primary' : '', () => send('clock-out'),
        s.status === STATUS.Eligible ? null : 'Not eligible yet. Clock out anyway?'));
      if (s.source === 'auto') {
        b.push(button('Not at office? Undo', 'ghost', () => send('not-at-office'),
          'Remove the auto clock-in and stop auto for today?'));
      } else if (s.source === 'manual') {
        b.push(button('Undo clock-in', 'ghost', () => send('delete-day', { date: s.date }), 'Remove today\'s clock-in?'));
      }
      b.push(button('On leave', 'ghost', () => send('set-leave', { leave: true }), 'Mark today as leave?'));
      break;
    case STATUS.ClockedOut:
      b.push(button('Undo clock-out', 'ghost', () => send('clear-clock-out')));
      break;
    case STATUS.OnLeave:
      b.push(button('Clear leave', 'ghost', () => send('set-leave', { leave: false })));
      break;
  }
  $('actions').replaceChildren(...b);
}

/**
 * A button that runs `fn`. With `confirmText`, the first click arms it
 * ("Tap again to confirm") for 4s instead of using window.confirm,
 * which is unreliable inside extension popups.
 */
function button(label, kind, fn, confirmText = null) {
  const btn = el('button', { type: 'button', className: `btn ${kind}`.trim(), textContent: label });
  let armed = null;
  btn.addEventListener('click', async () => {
    if (confirmText && !armed) {
      btn.textContent = 'Tap again to confirm';
      btn.classList.add('confirming');
      feedback(confirmText);
      armed = setTimeout(() => {
        armed = null;
        btn.textContent = label;
        btn.classList.remove('confirming');
        feedback('');
      }, 4000);
      return;
    }
    clearTimeout(armed);
    armed = null;
    btn.disabled = true;
    try {
      const r = await fn();
      if (r && r.applied === false) feedback('An HRMS clock-in is already recorded, so it was kept.', 'err');
      else feedback('');
      await load();
    } catch (e) {
      feedback(e.message, 'err');
      btn.disabled = false;
      btn.textContent = label;
      btn.classList.remove('confirming');
    }
  });
  return btn;
}

function renderWeek() {
  const days = snapshot.days || {};
  const today = snapshot.state.date;
  const start = parseYmd(today);
  start.setDate(start.getDate() - start.getDay()); // Sunday
  const rows = [];
  for (let i = 0; i < 5; i++) { // Sun–Thu
    const d = new Date(start.getFullYear(), start.getMonth(), start.getDate() + i);
    const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    const rec = days[key];
    const name = d.toLocaleDateString(undefined, { weekday: 'short' });
    let result = '';
    if (rec && rec.leave) result = 'Leave';
    else if (rec && rec.clockIn && rec.clockOut) {
      // Evaluate that day as if "now" were late that evening.
      const st = computeState({ [key]: rec }, new Date(d.getFullYear(), d.getMonth(), d.getDate(), 23, 59));
      result = st.status === STATUS.ClockedOut ? `${st.eligible ? '✓' : '✗'} ${fmtHM(st.workedMs)}` : '';
    } else if (rec && rec.clockIn) result = key === today ? '…' : `target ${targetExit(rec).replace(/:\d\d /, ' ')}`;
    const tr = el('tr', {},
      el('td', { textContent: name }),
      el('td', { textContent: rec && rec.clockIn ? short(rec.clockIn) : '—', className: rec && rec.clockIn ? '' : 'muted' }),
      el('td', { textContent: rec && rec.clockOut ? short(rec.clockOut) : '—', className: rec && rec.clockOut ? '' : 'muted' }),
      el('td', { textContent: result }));
    if (key === today) tr.className = 'today';
    rows.push(tr);
  }
  $('week').replaceChildren(...rows);
}

const short = (clock) => clock.replace(/:\d\d (AM|PM)$/, ' $1'); // drop seconds

function tick() {
  const s = snapshot && snapshot.state;
  const cd = $('countdown');
  if (!s) return;
  const now = Date.now();
  if (s.status === STATUS.ClockedIn) {
    const left = s.targetMs - now;
    if (left <= 0) return load(); // just became eligible: recompute
    cd.replaceChildren(fmtHMS(left), el('small', { textContent: 'to go' }));
  } else if (s.status === STATUS.Eligible) {
    cd.replaceChildren(fmtHMS(now - s.targetMs), el('small', { textContent: 'past target' }));
  } else if (s.status === STATUS.ClockedOut) {
    cd.replaceChildren(fmtHM(s.workedMs), el('small', { textContent: 'worked' }));
  } else {
    cd.hidden = true;
    return;
  }
  cd.hidden = false;
}

function feedback(text, kind = '') {
  const f = $('feedback');
  f.textContent = text;
  f.className = `feedback ${kind}`.trim();
}

// ---------------------------------------------------------------------------
// Wire-up
// ---------------------------------------------------------------------------

async function load() {
  try {
    snapshot = await send('get-state');
    render();
  } catch (e) {
    $('headline').textContent = 'Something went wrong';
    $('pill').textContent = 'Error';
    $('pill').dataset.s = 'Error';
    feedback(e.message, 'err');
  }
}

$('options').addEventListener('click', () => chrome.runtime.openOptionsPage());
$('open-hrms').addEventListener('click', () => {
  chrome.tabs.create({ url: (snapshot && snapshot.hrmsUrl) || 'https://pathaohr.live/people' });
  window.close();
});

// Re-render when data changes underneath us (HRMS read, phone edit pulled in).
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes.days) load();
});

load().then(() => setInterval(tick, 1000));
