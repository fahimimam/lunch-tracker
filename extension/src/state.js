// Pure state engine. Port of server/internal/state Compute(); the two are
// held to identical results by contract/fixtures/compute.json.

import { POLICY, STATUS, THRESHOLD_MS, FUTURE_SLACK_MS } from './policy.js';
import { ymd, parseYmd, parseClockAt, formatClock, fmtWorked, fmtHMS } from './time.js';

export function isOffDay(d, weekendDays = POLICY.weekendDays) {
  return weekendDays.includes(d.getDay());
}

/** clock-in + threshold for a stored record, as "h:mm:ss AM/PM", or "". */
export function targetExit(rec) {
  const day = parseYmd(rec && rec.date);
  if (!day || !rec.clockIn) return '';
  const ci = parseClockAt(rec.clockIn, day);
  return ci ? formatClock(new Date(ci.getTime() + THRESHOLD_MS)) : '';
}

/**
 * Derive today's state from `records` ({YYYY-MM-DD: record}) at `now`.
 * Returns the same shape as the Go server's State JSON.
 */
export function computeState(records, now) {
  const date = ymd(now);
  const rec = records ? records[date] : undefined;
  const out = {
    status: '',
    date,
    clockIn: '',
    clockOut: '',
    source: '',
    targetExit: '',
    targetMs: 0,
    clockOutMs: 0,
    workedMs: 0,
    savedAt: rec ? rec.savedAt || 0 : 0,
    eligible: false,
    weekend: false,
    leave: false,
    message: 'Not clocked in yet today',
    updatedAt: Math.floor(now.getTime() / 1000),
    nowMs: now.getTime(),
  };

  if (isOffDay(now)) {
    out.status = STATUS.Weekend;
    out.weekend = true;
    out.message = 'Off day — enjoy!';
    if (rec) {
      out.clockIn = rec.clockIn || '';
      out.clockOut = rec.clockOut || '';
      out.leave = !!rec.leave;
      out.source = rec.source || '';
    }
    return out;
  }

  if (rec && rec.leave) {
    out.status = STATUS.OnLeave;
    out.leave = true;
    out.message = 'Marked as on leave';
    return out;
  }

  if (!rec || !rec.clockIn) {
    out.status = STATUS.NotClockedIn;
    return out;
  }

  const ci = parseClockAt(rec.clockIn, now);
  if (!ci) {
    out.status = STATUS.NotClockedIn;
    out.message = `Stored clock-in is malformed: ${JSON.stringify(rec.clockIn)}`;
    return out;
  }

  // HRMS can briefly show yesterday's "Checked In" after midnight.
  if (ci.getTime() > now.getTime() + FUTURE_SLACK_MS) {
    out.status = STATUS.NotClockedIn;
    out.message = 'Stored clock-in is in the future; ignoring';
    return out;
  }

  const target = ci.getTime() + THRESHOLD_MS;
  out.clockIn = rec.clockIn;
  out.source = rec.source || 'hrms'; // legacy rows came from HRMS
  out.targetExit = formatClock(new Date(target));
  out.targetMs = target;

  if (rec.clockOut) {
    out.clockOut = rec.clockOut;
    const co = parseClockAt(rec.clockOut, now);
    if (!co) {
      out.status = STATUS.ClockedIn;
      out.message = `Stored clock-out is malformed: ${JSON.stringify(rec.clockOut)}`;
      return out;
    }
    const worked = Math.max(co.getTime() - ci.getTime(), 0);
    out.clockOutMs = co.getTime();
    out.workedMs = worked;
    out.status = STATUS.ClockedOut;
    out.eligible = worked >= THRESHOLD_MS;
    out.message = `${out.eligible ? 'Eligible for lunch' : 'Not eligible'} (Worked ${fmtWorked(worked)})`;
    return out;
  }

  if (now.getTime() < target) {
    out.status = STATUS.ClockedIn;
    out.message = `${fmtHMS(target - now.getTime())} until lunch eligibility`;
  } else {
    out.status = STATUS.Eligible;
    out.eligible = true;
    out.message = 'Eligible for lunch — step away!';
  }
  return out;
}
