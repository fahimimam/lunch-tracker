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
