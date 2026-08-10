/**
 * Lunch Eligibility Tracker — Options page
 *
 *   Reads/writes the same chrome.storage.sync keys the background SW
 *   consumes. We intentionally bounce through the SW (sendMessage) instead
 *   of touching storage directly so we get a single source of truth and
 *   so the validation in the SW runs.
 */

'use strict';

const DEFAULTS = {
  apiBase: 'https://fahimimam.sytes.net',
  lunchMinutes: 405,
  weekendDays: [5, 6],
};

const form    = document.getElementById('opts-form');
const apiBase = document.getElementById('apiBase');
const lunch   = document.getElementById('lunchMinutes');
const dayCbs  = Array.from(document.querySelectorAll('.days input[type="checkbox"]'));
const status  = document.getElementById('status');
const saveBtn = document.getElementById('save-btn');
const resetBtn = document.getElementById('reset-btn');
const refreshBtn = document.getElementById('refresh-btn');
const lastStateEl = document.getElementById('last-state');
const lastPollEl  = document.getElementById('last-poll');

function sendMessage(msg) {
  return new Promise((resolve, reject) => {
    chrome.runtime.sendMessage(msg, (resp) => {
      if (chrome.runtime.lastError) return reject(new Error(chrome.runtime.lastError.message));
      if (!resp || !resp.ok) return reject(new Error((resp && resp.error) || 'unknown error'));
      resolve(resp);
    });
  });
}

function showStatus(text, isError) {
  status.textContent = text;
  status.classList.toggle('err', !!isError);
  status.classList.add('show');
  setTimeout(() => status.classList.remove('show'), 2500);
}

function loadFromConfig(cfg) {
  apiBase.value = cfg.apiBase || DEFAULTS.apiBase;
  lunch.value   = String(cfg.lunchMinutes || DEFAULTS.lunchMinutes);
  const days = new Set(cfg.weekendDays || DEFAULTS.weekendDays);
  dayCbs.forEach(cb => { cb.checked = days.has(Number(cb.value)); });
}

function gatheredConfig() {
  const days = dayCbs.filter(cb => cb.checked).map(cb => Number(cb.value));
  const lunchMin = parseInt(lunch.value, 10);
  return {
    apiBase: (apiBase.value || '').trim(),
    lunchMinutes: Number.isFinite(lunchMin) && lunchMin > 0 ? lunchMin : DEFAULTS.lunchMinutes,
    weekendDays: days,
  };
}

form.addEventListener('submit', async (e) => {
  e.preventDefault();
  saveBtn.disabled = true;
  try {
    const cfg = gatheredConfig();
    if (!/^https?:\/\//i.test(cfg.apiBase)) {
      throw new Error('Backend URL must start with http:// or https://');
    }
    const resp = await sendMessage({ type: 'set-config', ...cfg });
    showStatus('Saved ✓');
    loadFromConfig(resp.config);
  } catch (err) {
    showStatus('Save failed: ' + (err.message || err), true);
  } finally {
    saveBtn.disabled = false;
  }
});

resetBtn.addEventListener('click', async () => {
  if (!confirm('Reset all settings to defaults?')) return;
  try {
    const resp = await sendMessage({ type: 'set-config', ...DEFAULTS });
    loadFromConfig(resp.config);
    showStatus('Defaults restored ✓');
  } catch (err) {
    showStatus('Reset failed: ' + (err.message || err), true);
  }
});

refreshBtn.addEventListener('click', async () => {
  refreshBtn.disabled = true;
  try {
    const resp = await sendMessage({ type: 'refresh' });
    showStatus('Refreshed ✓');
    updateDiagnostic(resp.state);
  } catch (err) {
    showStatus('Refresh failed: ' + (err.message || err), true);
  } finally {
    refreshBtn.disabled = false;
  }
});

function updateDiagnostic(state) {
  lastStateEl.textContent = state ? JSON.stringify(state) : '—';
  lastPollEl.textContent  = new Date().toLocaleTimeString();
}

(async () => {
  try {
    const { config, state } = await sendMessage({ type: 'get-state' });
    loadFromConfig(config);
    if (state) updateDiagnostic(state);
  } catch (err) {
    // Fallback to direct storage read so the form is still usable.
    const stored = await chrome.storage.sync.get(DEFAULTS);
    loadFromConfig(stored);
  }
})();
