// Saves data in a chrome.storage area (chrome.storage.local in the
// extension, an in-memory stand-in in tests). Only the background worker
// writes, and writes run one at a time, so two messages arriving together
// can't overwrite each other.
//
// Keys:
//   days            {YYYY-MM-DD: record}, the last two workweeks
//   settings        preferences, see DEFAULT_SETTINGS
//   notified        {YYYY-MM-DD: {eligible, headsUp}}, notifications already shown
//   autoSuppressed  the date the user said "not at office" (no auto that day)

import { applyPatch, validatePatch, prune, isEmpty, mergeRemote, sameRecord } from './merge.js';
import { DEFAULT_PROBE_URL, cleanProbeUrl } from './office.js';
import { parseHHMM } from './auto.js';

export const DEFAULT_SETTINGS = Object.freeze({
  notifyEligible: true, // notify when you become eligible
  headsUpMinutes: 10,   // also notify this many minutes before; 0 turns it off
  autoCheckIn: false,   // clock in automatically on the office network
  autoWindowStart: '07:00',
  autoWindowEnd: '14:00',
  probeUrl: DEFAULT_PROBE_URL,
});

export function createStore(area) {
  let chain = Promise.resolve();
  const serialized = (fn) => {
    const run = chain.then(fn, fn);
    chain = run.catch(() => {});
    return run;
  };

  async function getDays() {
    const { days } = await area.get('days');
    return days && typeof days === 'object' ? days : {};
  }

  async function getSettings() {
    const { settings } = await area.get('settings');
    return { ...DEFAULT_SETTINGS, ...(settings || {}) };
  }

  /**
   * Validate `patch` and merge it into `date`. Resolves {record, applied,
   * changed}; rejects with a MergeError if the patch is invalid.
   */
  function updateDay(date, patch, now = new Date(), { ifAbsent = false } = {}) {
    return serialized(async () => {
      validatePatch(date, patch, now);
      const days = await getDays();
      const cur = days[date] || null;
      // Auto clock-in only fills an empty day. Checking here, inside the
      // queue, stops two triggers at once from both writing.
      if (ifAbsent && cur && (cur.clockIn || cur.leave)) return { record: cur, applied: false, changed: false };
      const { record, applied } = applyPatch(cur, patch, date);
      if (!applied) return { record, applied, changed: false };
      if (sameRecord(cur, record)) return { record: cur, applied, changed: false };
      record.savedAt = Math.floor(now.getTime() / 1000);
      if (isEmpty(record)) delete days[date];
      else days[date] = record;
      prune(days, now);
      await area.set({ days });
      return { record, applied, changed: true };
    });
  }

  function deleteDay(date) {
    return serialized(async () => {
      const days = await getDays();
      if (!(date in days)) return false;
      delete days[date];
      await area.set({ days });
      return true;
    });
  }

  function setSettings(partial) {
    return serialized(async () => {
      const cur = await getSettings();
      const next = { ...cur };
      if (typeof partial.notifyEligible === 'boolean') next.notifyEligible = partial.notifyEligible;
      if (Number.isInteger(partial.headsUpMinutes) && partial.headsUpMinutes >= 0 && partial.headsUpMinutes <= 120) {
        next.headsUpMinutes = partial.headsUpMinutes;
      }
      if (typeof partial.autoCheckIn === 'boolean') next.autoCheckIn = partial.autoCheckIn;
      for (const k of ['autoWindowStart', 'autoWindowEnd']) {
        if (k in partial) {
          if (parseHHMM(partial[k]) === null) throw new Error(`${k} must be HH:MM`);
          next[k] = partial[k];
        }
      }
      if (parseHHMM(next.autoWindowStart) >= parseHHMM(next.autoWindowEnd)) {
        throw new Error('The auto window must start before it ends');
      }
      if ('probeUrl' in partial) {
        const url = cleanProbeUrl(partial.probeUrl);
        if (!url) throw new Error('Office check URL must be an https:// address');
        next.probeUrl = url;
      }
      await area.set({ settings: next });
      return next;
    });
  }

  /** Record that notification `kind` was shown for `date`. Resolves false if it already was. */
  function markNotified(date, kind) {
    return serialized(async () => {
      const { notified = {} } = await area.get('notified');
      if (notified[date] && notified[date][kind]) return false;
      for (const d of Object.keys(notified)) if (d < date) delete notified[d]; // forget past days
      notified[date] = { ...(notified[date] || {}), [kind]: true };
      await area.set({ notified });
      return true;
    });
  }

  /**
   * Merge the server's days into local storage. Dates in `skipDates` have
   * local edits waiting to be pushed, so they are left alone. Resolves
   * {changed, needPush}: the dates updated here, and the dates where the
   * server's copy is now behind.
   */
  function applyRemote(remoteDays, skipDates = [], now = new Date()) {
    return serialized(async () => {
      const days = await getDays();
      const changed = [];
      const needPush = [];
      for (const [date, remote] of Object.entries(remoteDays || {})) {
        if (skipDates.includes(date) || !/^\d{4}-\d{2}-\d{2}$/.test(date)) continue;
        const merged = mergeRemote(days[date] || null, { ...remote, date });
        if (!sameRecord(days[date], merged)) {
          if (isEmpty(merged)) delete days[date];
          else days[date] = merged;
          changed.push(date);
        }
        if (!sameRecord(remote, merged)) needPush.push(date);
      }
      if (changed.length) {
        prune(days, now);
        await area.set({ days });
      }
      return { changed, needPush };
    });
  }

  async function getSuppressedDate() {
    const { autoSuppressed } = await area.get('autoSuppressed');
    return typeof autoSuppressed === 'string' ? autoSuppressed : '';
  }

  function suppressAuto(date) {
    return serialized(() => area.set({ autoSuppressed: date }));
  }

  function clearAll() {
    return serialized(() => area.set({ days: {}, notified: {}, autoSuppressed: '' }));
  }

  return {
    getDays, getSettings, updateDay, deleteDay, setSettings, markNotified, clearAll,
    getSuppressedDate, suppressAuto, applyRemote,
  };
}
