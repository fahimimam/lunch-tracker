// Rules for changing a day's record. The JavaScript twin of the server's
// state/merge.go.
//
// A record is {date, clockIn, clockOut, source, savedAt, leave}.
// A patch sets any of: clockIn with its source, clockOut ("" clears it), leave.
// Sources rank hrms > manual > auto, and a lower-ranked clock-in never
// replaces a higher-ranked one, so a real HRMS time is never overwritten.

import { FUTURE_SLACK_MS } from './policy.js';
import { ymd, parseYmd, parseClockAt, workweekStart } from './time.js';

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
      return 3; // old records have no source; they came from HRMS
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

/** Throws a MergeError if the patch can't be applied to `date` at `now`. */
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
 * Merge `patch` into `cur` (which may be null) and return {record, applied}.
 * Throws a MergeError for a clock-out on a day with no clock-in.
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

/** Delete records older than the last `weeks` workweeks, in place. */
export function prune(records, now, weeks = 2) {
  const start = parseYmd(workweekStart(now));
  start.setDate(start.getDate() - 7 * (weeks - 1));
  const boundary = ymd(start);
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
 * Combine this browser's and the server's copy of a day (either may be
 * null). The newer copy wins for clock-out and leave. The clock-in follows
 * source priority, so an HRMS time is never lost to an older manual or
 * auto edit from another device.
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
