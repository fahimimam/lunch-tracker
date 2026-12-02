// Phone page for the self-hosted Lunch Tracker server.
// Pairs once (code -> token kept in this browser's localStorage), then
// talks to the token-protected API next to it: <base>/v1/...
'use strict';

(() => {
  const BASE = location.pathname.replace(/\/widget\/?$/, ''); // e.g. "/api/lunch"
  const TOKEN_KEY = 'lunchTracker.token';
  const $ = (id) => document.getElementById(id);
  const el = (tag, props = {}, ...kids) => {
    const n = Object.assign(document.createElement(tag), props);
    n.append(...kids);
    return n;
  };
  const pad = (n) => String(n).padStart(2, '0');

  let state = null;
  let clockSkew = 0; // server now - phone now, so the countdown matches the server

  // ---- API -----------------------------------------------------------------

  async function api(method, path, body) {
    const token = localStorage.getItem(TOKEN_KEY);
    const res = await fetch(BASE + path, {
      method,
      headers: {
        ...(body ? { 'Content-Type': 'application/json' } : {}),
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      cache: 'no-store',
    });
    const data = await res.json().catch(() => ({}));
    if (res.status === 401 && path !== '/v1/pair') {
      localStorage.removeItem(TOKEN_KEY);
      showPair('This phone was unpaired. Pair it again with a new code.');
      throw new Error('unpaired');
    }
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    return data;
  }

  // ---- Time helpers (mirror the extension) --------------------------------

  const ymd = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  function clock(d) {
    let h = d.getHours();
    const ap = h >= 12 ? 'PM' : 'AM';
    h = h % 12 || 12;
    return `${h}:${pad(d.getMinutes())}:${pad(d.getSeconds())} ${ap}`;
  }
  const hms = (ms) => {
    const t = Math.max(0, Math.floor(ms / 1000));
    return `${pad(Math.floor(t / 3600))}:${pad(Math.floor((t % 3600) / 60))}:${pad(t % 60)}`;
  };
  const hm = (ms) => {
    const t = Math.max(0, Math.floor(ms / 60000));
    return `${Math.floor(t / 60)}h ${pad(t % 60)}m`;
  };
  const short = (c) => (c || '').replace(/:\d\d (AM|PM)$/, ' $1');

  // ---- Views ---------------------------------------------------------------

  function showPair(msg = '') {
    $('pair-view').hidden = false;
    $('day-view').hidden = true;
    $('unpair').hidden = true;
    $('pair-msg').textContent = msg;
    $('pair-msg').className = msg ? 'feedback err' : 'feedback';
    $('pair-code').focus();
  }

  function showDay() {
    $('pair-view').hidden = true;
    $('day-view').hidden = false;
    $('unpair').hidden = false;
  }

  const HEAD = {
    NotClockedIn: 'Not clocked in', ClockedIn: 'Counting down', Eligible: 'Eligible for lunch',
    ClockedOut: 'Clocked out', OnLeave: 'On leave', Weekend: 'Off day',
  };
  const PILL = {
    NotClockedIn: 'Waiting', ClockedIn: 'In progress', Eligible: 'Eligible',
    ClockedOut: 'Done', OnLeave: 'Leave', Weekend: 'Off',
  };

  function render() {
    const s = state;
    $('headline').textContent = HEAD[s.status] || s.status;
    $('pill').textContent = PILL[s.status] || s.status;
    $('pill').dataset.s = s.status;
    $('message').textContent = s.status === 'ClockedIn' || s.status === 'Eligible' ? '' : s.message;

    const rows = [];
    if (s.clockIn && s.status !== 'Weekend') {
      const chip = el('span', { className: 'src', textContent: s.source || 'hrms' });
      chip.dataset.src = s.source || 'hrms';
      rows.push(row('Clocked in', el('span', {}, s.clockIn, chip)));
      rows.push(row('Eligible at', s.targetExit));
    }
    if (s.status === 'ClockedOut') rows.push(row('Clocked out', s.clockOut));
    $('rows').replaceChildren(...rows);

    const b = [];
    const today = s.date;
    if (s.status === 'NotClockedIn') {
      b.push(button('Clock in now', 'primary', () => put(today, { clockIn: clock(new Date()), source: 'manual' }), 'Clock in at the current time?'));
      b.push(button('On leave today', '', () => put(today, { leave: true })));
    } else if (s.status === 'ClockedIn' || s.status === 'Eligible') {
      b.push(button('Clock out', s.status === 'Eligible' ? 'primary' : '', () => put(today, { clockOut: clock(new Date()) }),
        s.status === 'Eligible' ? null : 'Not eligible yet. Clock out anyway?'));
      b.push(button('On leave', '', () => put(today, { leave: true }), 'Mark today as leave?'));
    } else if (s.status === 'ClockedOut') {
      b.push(button('Undo clock-out', '', () => put(today, { clockOut: '' })));
    } else if (s.status === 'OnLeave') {
      b.push(button('Clear leave', '', () => put(today, { leave: false })));
    }
    $('actions').replaceChildren(...b);
    $('updated').textContent = new Date().toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
    tick();
  }

  const row = (label, val) =>
    el('div', { className: 'row' }, el('span', { className: 'label', textContent: label }),
      typeof val === 'string' ? el('span', { className: 'val', textContent: val }) : Object.assign(val, { className: 'val' }));

  function button(label, kind, fn, confirmText = null) {
    const btn = el('button', { type: 'button', className: `btn ${kind}`.trim(), textContent: label });
    let armed = null;
    btn.addEventListener('click', async () => {
      if (confirmText && !armed) {
        btn.textContent = 'Tap again to confirm';
        btn.classList.add('confirming');
        feedback(confirmText);
        armed = setTimeout(() => { armed = null; btn.textContent = label; btn.classList.remove('confirming'); feedback(''); }, 4000);
        return;
      }
      clearTimeout(armed);
      btn.disabled = true;
      try {
        const r = await fn();
        feedback(r && r.applied === false ? 'An HRMS clock-in is already recorded, so it was kept.' : '', r && r.applied === false ? 'err' : '');
        await load();
      } catch (e) {
        if (e.message !== 'unpaired') feedback(e.message, 'err');
        btn.disabled = false;
        btn.textContent = label;
        btn.classList.remove('confirming');
      }
    });
    return btn;
  }

  function feedback(text, kind = '') {
    $('feedback').textContent = text;
    $('feedback').className = `feedback ${kind}`.trim();
  }

  const put = (date, patch) => api('PUT', `/v1/days/${date}`, patch);

  function tick() {
    const s = state;
    const cd = $('countdown');
    if (!s) return;
    const now = Date.now() + clockSkew;
    if (s.status === 'ClockedIn') {
      if (s.targetMs - now <= 0) { load(); return; }
      cd.replaceChildren(hms(s.targetMs - now), el('small', { textContent: 'to go' }));
    } else if (s.status === 'Eligible') {
      cd.replaceChildren(hms(now - s.targetMs), el('small', { textContent: 'past target' }));
    } else if (s.status === 'ClockedOut') {
      cd.replaceChildren(hm(s.workedMs), el('small', { textContent: 'worked' }));
    } else {
      cd.hidden = true;
      return;
    }
    cd.hidden = false;
  }

  function renderWeek(days) {
    const today = new Date(Date.now() + clockSkew);
    const sunday = new Date(today.getFullYear(), today.getMonth(), today.getDate() - today.getDay());
    const rows = [];
    for (let i = 0; i < 5; i++) {
      const d = new Date(sunday.getFullYear(), sunday.getMonth(), sunday.getDate() + i);
      const rec = days[ymd(d)];
      let result = '—';
      if (rec && rec.leave) result = 'Leave';
      else if (rec && rec.clockIn && rec.clockOut) result = `${short(rec.clockIn)} → ${short(rec.clockOut)}`;
      else if (rec && rec.clockIn) result = `in ${short(rec.clockIn)}`;
      const tr = el('tr', {}, el('td', { textContent: d.toLocaleDateString([], { weekday: 'short', day: 'numeric' }) }),
        el('td', { textContent: result }));
      if (ymd(d) === ymd(today)) tr.className = 'today';
      rows.push(tr);
    }
    $('week').replaceChildren(...rows);
  }

  // ---- Lifecycle -----------------------------------------------------------

  async function load() {
    if (!localStorage.getItem(TOKEN_KEY)) return showPair();
    try {
      const [s, d] = await Promise.all([api('GET', '/v1/state'), api('GET', '/v1/days')]);
      state = s;
      clockSkew = s.nowMs - Date.now();
      showDay();
      render();
      renderWeek(d.days || {});
    } catch (e) {
      if (e.message !== 'unpaired') feedback(`Can't reach the server: ${e.message}`, 'err');
    }
  }

  $('pair-form').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const code = $('pair-code').value.trim().toUpperCase();
    try {
      const r = await api('POST', '/v1/pair', { code, name: 'Phone' });
      localStorage.setItem(TOKEN_KEY, r.token);
      $('pair-code').value = '';
      await load();
    } catch (e) {
      $('pair-msg').textContent = e.message;
      $('pair-msg').className = 'feedback err';
    }
  });

  $('unpair').addEventListener('click', async () => {
    if (!confirm('Unpair this phone? You will need a new code to pair again.')) return;
    try { await api('POST', '/v1/unpair'); } catch { /* already gone */ }
    localStorage.removeItem(TOKEN_KEY);
    state = null;
    showPair();
  });

  document.addEventListener('visibilitychange', () => { if (!document.hidden) load(); });
  setInterval(tick, 1000);
  setInterval(() => { if (!document.hidden) load(); }, 30000);
  load();
})();
