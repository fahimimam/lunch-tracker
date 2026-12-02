// Pure decision: should we try an automatic clock-in right now?
// Kept free of chrome.* so it is unit-tested.
//
// The auto time is the first moment Chrome saw the office network. That
// is never earlier than the real punch, so an auto countdown can only
// run late, never early. HRMS (higher priority) replaces it later.

import { STATUS } from './policy.js';

/** Minutes since local midnight for "HH:MM", or null. */
export function parseHHMM(s) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(s || ''));
  if (!m || +m[1] > 23 || +m[2] > 59) return null;
  return +m[1] * 60 + +m[2];
}

/**
 * @param {object} p
 * @param {object} p.settings  {autoCheckIn, autoWindowStart, autoWindowEnd}
 * @param {object} p.state     computeState() for now
 * @param {Date}   p.now
 * @param {string} p.suppressedDate  YYYY-MM-DD the user said "not at office", or ''
 * @returns {{go: boolean, reason: string}}
 */
export function autoDecision({ settings, state, now, suppressedDate = '' }) {
  if (!settings.autoCheckIn) return { go: false, reason: 'disabled' };
  if (state.status === STATUS.Weekend) return { go: false, reason: 'off-day' };
  if (state.status !== STATUS.NotClockedIn) return { go: false, reason: 'already-recorded' };
  if (suppressedDate === state.date) return { go: false, reason: 'suppressed-today' };
  const start = parseHHMM(settings.autoWindowStart);
  const end = parseHHMM(settings.autoWindowEnd);
  if (start === null || end === null) return { go: false, reason: 'bad-window' };
  const mins = now.getHours() * 60 + now.getMinutes();
  if (mins < start || mins > end) return { go: false, reason: 'outside-window' };
  return { go: true, reason: 'ok' };
}
