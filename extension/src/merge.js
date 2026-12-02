// Pure merge rules for day records. Port of server/internal/state/merge.go.
//
// A record is {date, clockIn, clockOut, source, savedAt, leave}.
// A patch is any of {clockIn + source, clockOut ("" clears), leave}.
// Source priority: hrms > manual > auto. A lower-ranked clock-in never
// overwrites a higher-ranked one, so a stale auto or manual write can
// never clobber real HRMS data.

import { FUTURE_SLACK_MS } from './policy.js';
import { ymd, parseYmd, parseClockAt } from './time.js';

export class MergeError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

export function rank(source) {
  switch (source) {
    case 'hrms':
    case undefined:
    case '':
      return 3; // legacy rows without a source came from HRMS
    case 'manual':
      return 2;
    case 'auto':
      return 1;
    default:
      return 0;
  }
}

export function isEmpty(rec) {
  return !rec || (!rec.clockIn && !rec.leave);
}

/** Throws MergeError if the patch is invalid for `date` at `now`. */
export function validatePatch(date, patch, now) {
  const has = (k) => patch && Object.prototype.hasOwnProperty.call(patch, k);
  if (!has('clockIn') && !has('clockOut') && !has('leave')) {
    throw new MergeError('empty', 'nothing to update: set clockIn, clockOut or leave');
  }
  const day = parseYmd(date);
  if (!day) throw new MergeError('bad-date', 'date must be YYYY-MM-DD');
  if (date > ymd(now)) throw new MergeError('future-date', 'cannot record a future date');
  if (has('clockIn')) {
    if (!patch.source || rank(patch.source) === 0) {
      throw new MergeError('bad-source', 'source must be one of hrms, manual, auto');
    }
    const ci = parseClockAt(patch.clockIn, day);
    if (!ci) throw new MergeError('bad-time', `clockIn: unrecognised time ${JSON.stringify(patch.clockIn)}`);
    if (ci.getTime() > now.getTime() + FUTURE_SLACK_MS) {
      throw new MergeError('future-clock-in', 'clock-in is in the future; refusing a stale or fake record');
    }
  }
  if (has('clockOut') && patch.clockOut !== '' && !parseClockAt(patch.clockOut, day)) {
    throw new MergeError('bad-time', `clockOut: unrecognised time ${JSON.stringify(patch.clockOut)}`);
  }
}

/**
 * Merge `patch` into `cur` (may be null). Returns {record, applied}.
 * Throws MergeError('no-clock-in') for a clock-out on a day without one.
 */
export function applyPatch(cur, patch, date) {
  const base = { date, clockIn: '', clockOut: '', source: '', savedAt: 0, leave: false, ...(cur || {}) };
  const next = { ...base };
  const has = (k) => Object.prototype.hasOwnProperty.call(patch, k);
  if (has('clockIn')) {
    if (base.clockIn && rank(patch.source) < rank(base.source)) {
      return { record: base, applied: false };
    }
    next.clockIn = patch.clockIn;
    next.source = patch.source;
  }
  if (has('clockOut')) {
    if (patch.clockOut && !next.clockIn) {
      throw new MergeError('no-clock-in', 'cannot clock out without a clock-in for that day');
    }
    next.clockOut = patch.clockOut;
  }
  if (has('leave')) next.leave = !!patch.leave;
  return { record: next, applied: true };
}

/** Drop records older than `weeks` workweeks back from `now` (in place). */
export function prune(records, now, weeks = 2) {
  const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - now.getDay() - 7 * (weeks - 1));
  const boundary = ymd(d);
  for (const k of Object.keys(records)) {
    if (k < boundary) delete records[k];
  }
  return records;
}

export function sameRecord(a, b) {
  if (!a || !b) return !a && !b;
  return (a.clockIn || '') === (b.clockIn || '') && (a.clockOut || '') === (b.clockOut || '') &&
    (a.source || '') === (b.source || '') && !!a.leave === !!b.leave;
}

/**
 * Combine the local and the server copy of one day (either may be null).
 * The newer edit (savedAt) wins for clock-out and leave; the clock-in
 * always follows source priority, so an HRMS time is never lost to a
 * stale manual or auto edit made on another device.
 */
export function mergeRemote(local, remote) {
  if (!local) return remote ? { ...remote } : null;
  if (!remote) return { ...local };
  const out = { ...((remote.savedAt || 0) > (local.savedAt || 0) ? remote : local) };
  const lr = local.clockIn ? rank(local.source) : -1;
  const rr = remote.clockIn ? rank(remote.source) : -1;
  if (rr > lr) Object.assign(out, { clockIn: remote.clockIn, source: remote.source });
  else if (lr > rr) Object.assign(out, { clockIn: local.clockIn, source: local.source });
  return out;
}

/** The PUT body that makes the server's copy of a day match `rec`. */
export function recordToPatch(rec) {
  const p = { clockOut: rec.clockOut || '', leave: !!rec.leave };
  if (rec.clockIn) Object.assign(p, { clockIn: rec.clockIn, source: rec.source || 'hrms' });
  return p;
}
