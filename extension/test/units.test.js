process.env.TZ = 'Asia/Dhaka';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeCheckedIn } from '../src/hrms-parse.js';
import { formatClock, parseClockAt, parseYmd, fmtBadge, fmtHMS, fmtHM, workweekStart, ymd } from '../src/time.js';
import { prune } from '../src/merge.js';
import { targetExit } from '../src/state.js';

test('normalizeCheckedIn accepts the shapes HRMS renders', () => {
  const cases = {
    '9:31:02 AM': '9:31:02 AM',
    '09:31:02 am': '9:31:02 AM',
    '  12:05:09 PM ': '12:05:09 PM',
    '9:31 AM': '9:31:00 AM',
    '9:31:02AM': '9:31:02 AM',
    'Checked in at 1:02:03 pm today': '1:02:03 PM',
  };
  for (const [raw, want] of Object.entries(cases)) assert.equal(normalizeCheckedIn(raw), want, raw);
});

test('normalizeCheckedIn rejects non-times', () => {
  for (const raw of ['', '--', 'Not checked in', '13:00:00 PM', '0:10:00 AM', '9:61:00 AM', null, undefined]) {
    assert.equal(normalizeCheckedIn(raw), null, String(raw));
  }
});

test('formatClock / parseClockAt round-trip', () => {
  const day = new Date(2026, 7, 12);
  for (const s of ['12:00:00 AM', '12:00:00 PM', '9:05:07 AM', '11:59:59 PM']) {
    assert.equal(formatClock(parseClockAt(s, day)), s);
  }
  assert.equal(parseClockAt('09:05:07 am', day).getHours(), 9);
  for (const bad of ['9:05 AM', '9:05:07', '13:00:00 PM', '9:05:07  AM']) assert.equal(parseClockAt(bad, day), null, bad);
});

test('parseYmd rejects impossible dates', () => {
  assert.ok(parseYmd('2026-08-12'));
  assert.equal(parseYmd('2026-02-31'), null);
  assert.equal(parseYmd('12-08-2026'), null);
});

test('duration formatters', () => {
  assert.equal(fmtHMS(3 * 3600e3 + 5 * 60e3 + 9e3), '03:05:09');
  assert.equal(fmtHM(7 * 3600e3 + 5 * 60e3 + 59e3), '7h 05m');
  assert.equal(fmtBadge(2 * 3600e3 + 5 * 60e3), '2h05');
  assert.equal(fmtBadge(44 * 60e3 + 1), '45m'); // rounds up: never shows 0m while time remains
  assert.equal(fmtBadge(-5), '0m');
});

test('workweekStart is the preceding Sunday', () => {
  for (let i = 0; i < 7; i++) assert.equal(workweekStart(new Date(2026, 7, 9 + i, 12)), '2026-08-09');
});

test('prune keeps the current and previous workweek', () => {
  const recs = {};
  for (const d of ['2026-07-30', '2026-08-01', '2026-08-02', '2026-08-06', '2026-08-09', '2026-08-12']) recs[d] = { date: d, clockIn: '9:00:00 AM' };
  prune(recs, new Date(2026, 7, 12, 12));
  assert.deepEqual(Object.keys(recs).sort(), ['2026-08-02', '2026-08-06', '2026-08-09', '2026-08-12']);
});

test('targetExit uses the record date', () => {
  assert.equal(targetExit({ date: '2026-08-10', clockIn: '9:00:00 AM' }), '3:45:00 PM');
  assert.equal(targetExit({ date: '2026-08-10', clockIn: '' }), '');
});

test('ymd is local, not UTC', () => {
  // 00:30 in Dhaka is still the previous day in UTC.
  assert.equal(ymd(new Date(2026, 7, 9, 0, 30)), '2026-08-09');
});
