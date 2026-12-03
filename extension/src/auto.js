// Decides whether to try an automatic clock-in right now. No chrome.* calls,
// so the tests can run it directly.
//
// The auto time is when Chrome first saw the office network, which is never
// before the real punch. So an auto countdown can only end late, never early,
// and the HRMS time replaces it as soon as HRMS is opened.

import { STATUS } from './policy.js';

/** Minutes since midnight for "HH:MM", or null if it isn't one. */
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
