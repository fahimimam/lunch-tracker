// Persistence on top of a chrome.storage area (chrome.storage.local in the
// extension; an in-memory fake in tests). Only the background service
// worker writes, and every write goes through one promise chain so two
// messages arriving together can never lose an update.
//
// Keys:
//   days      {YYYY-MM-DD: record}   two workweeks kept
//   settings  user preferences (see DEFAULT_SETTINGS)
//   notified  {YYYY-MM-DD: {eligible, headsUp}}  which notifications fired

import { applyPatch, validatePatch, prune, isEmpty } from './merge.js';

export const DEFAULT_SETTINGS = Object.freeze({
  notifyEligible: true, // notification when the 6h45m mark is reached
  headsUpMinutes: 10,   // extra notification N minutes before; 0 = off
  autoCheckIn: false,   // Phase 3: office-network auto clock-in
});

const sameRecord = (a, b) =>
  !!a && !!b && a.clockIn === b.clockIn && a.clockOut === b.clockOut &&
  a.source === b.source && !!a.leave === !!b.leave;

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
   * Validate and merge `patch` into `date`. Resolves {record, applied,
   * changed}. Rejects with MergeError on invalid input.
   */
  function updateDay(date, patch, now = new Date()) {
    return serialized(async () => {
      validatePatch(date, patch, now);
      const days = await getDays();
      const cur = days[date] || null;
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
      await area.set({ settings: next });
      return next;
    });
  }

  /** Mark notification `kind` as fired for `date`; resolves true if it was not already. */
  function markNotified(date, kind) {
    return serialized(async () => {
      const { notified = {} } = await area.get('notified');
      if (notified[date] && notified[date][kind]) return false;
      for (const d of Object.keys(notified)) if (d < date) delete notified[d]; // keep only today
      notified[date] = { ...(notified[date] || {}), [kind]: true };
      await area.set({ notified });
      return true;
    });
  }

  function clearAll() {
    return serialized(() => area.set({ days: {}, notified: {} }));
  }

  return { getDays, getSettings, updateDay, deleteDay, setSettings, markNotified, clearAll };
}
