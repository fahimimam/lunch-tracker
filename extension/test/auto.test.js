process.env.TZ = 'Asia/Dhaka';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { probe, cleanProbeUrl } from '../src/office.js';
import { autoDecision, parseHHMM } from '../src/auto.js';
import { computeState } from '../src/state.js';
import { createStore, DEFAULT_SETTINGS } from '../src/store.js';

// ---- probe -----------------------------------------------------------------

// Real HRMS behaviour (observed 2026-12-03): office -> 302 to login,
// outside -> 403 from Cloudflare. Answering at all is NOT "at the office".
test('probe: office redirect means at the office; never sends cookies or follows it', async () => {
  let opts;
  const r = await probe('https://hr.example/', {
    fetchImpl: async (_u, o) => { opts = o; return { type: 'opaqueredirect', status: 0 }; },
  });
  assert.equal(r.reachable, true);
  assert.equal(opts.credentials, 'omit');
  assert.equal(opts.cache, 'no-store');
  assert.equal(opts.redirect, 'manual');
  assert.equal(opts.mode, undefined, 'must not be no-cors: the status has to be readable');
});

test('probe: 403 from outside the office is NOT the office', async () => {
  const r = await probe('https://hr.example/', { fetchImpl: async () => ({ type: 'basic', status: 403 }) });
  assert.deepEqual([r.reachable, r.status], [false, 403]);
  assert.match(r.error, /403/);
});

test('probe: status classification', async () => {
  for (const [res, want] of [
    [{ type: 'basic', status: 200 }, true],
    [{ type: 'basic', status: 302 }, true],
    [{ type: 'opaqueredirect', status: 0 }, true],
    [{ type: 'basic', status: 401 }, false],
    [{ type: 'basic', status: 404 }, false],
    [{ type: 'basic', status: 503 }, false],
    [{ type: 'opaque', status: 0 }, false], // unreadable: never guess "office"
  ]) {
    const r = await probe('https://hr.example/', { fetchImpl: async () => res });
    assert.equal(r.reachable, want, JSON.stringify(res));
  }
});

test('probe: network error means not reachable', async () => {
  const r = await probe('https://hr.example/', { fetchImpl: async () => { throw new TypeError('Failed to fetch'); } });
  assert.deepEqual([r.reachable, r.error], [false, 'Failed to fetch']);
});

test('probe: a hanging request times out', async () => {
  const hang = (_u, o) => new Promise((_res, rej) => o.signal.addEventListener('abort', () => rej(new Error('aborted'))));
  const r = await probe('https://hr.example/', { fetchImpl: hang, timeoutMs: 50 });
  assert.deepEqual([r.reachable, r.error], [false, 'timeout']);
});

test('cleanProbeUrl accepts https only', () => {
  assert.equal(cleanProbeUrl(' https://pathaohr.live '), 'https://pathaohr.live/');
  for (const bad of ['http://pathaohr.live', 'pathaohr.live', 'https://u:p@x.test/', 'javascript:alert(1)', '']) {
    assert.equal(cleanProbeUrl(bad), null, bad);
  }
});

// ---- decision --------------------------------------------------------------

const on = { ...DEFAULT_SETTINGS, autoCheckIn: true };
const wed = (h, m = 0) => new Date(2026, 7, 12, h, m);
const decide = (now, { settings = on, records = {}, suppressedDate = '' } = {}) =>
  autoDecision({ settings, state: computeState(records, now), now, suppressedDate });

test('auto: goes on a workday morning with nothing recorded', () => {
  assert.deepEqual(decide(wed(9, 30)), { go: true, reason: 'ok' });
});

test('auto: every reason to stay quiet', () => {
  const rec = (r) => ({ '2026-08-12': { date: '2026-08-12', ...r } });
  assert.equal(decide(wed(9), { settings: DEFAULT_SETTINGS }).reason, 'disabled'); // off by default
  assert.equal(decide(new Date(2026, 7, 14, 9)).reason, 'off-day');               // Friday
  assert.equal(decide(wed(9), { records: rec({ clockIn: '8:55:00 AM', source: 'hrms' }) }).reason, 'already-recorded');
  assert.equal(decide(wed(9), { records: rec({ leave: true }) }).reason, 'already-recorded');
  assert.equal(decide(wed(9), { suppressedDate: '2026-08-12' }).reason, 'suppressed-today');
  assert.equal(decide(wed(9), { suppressedDate: '2026-08-11' }).go, true); // yesterday's "not at office" doesn't carry over
  assert.equal(decide(wed(6, 59)).reason, 'outside-window');
  assert.equal(decide(wed(14, 1)).reason, 'outside-window');
  assert.equal(decide(wed(14, 0)).go, true); // window end is inclusive
  assert.equal(decide(wed(9), { settings: { ...on, autoWindowStart: 'x' } }).reason, 'bad-window');
});

test('parseHHMM', () => {
  assert.equal(parseHHMM('07:00'), 420);
  assert.equal(parseHHMM('7:05'), 425);
  for (const bad of ['24:00', '7:60', '0700', '', null]) assert.equal(parseHHMM(bad), null, String(bad));
});

// ---- store additions -------------------------------------------------------

function fakeArea() {
  const data = {};
  return {
    async get(k) { return k in data ? { [k]: structuredClone(data[k]) } : {}; },
    async set(o) { Object.assign(data, structuredClone(o)); },
  };
}

test('ifAbsent: racing auto triggers record only the first time', async () => {
  const s = createStore(fakeArea());
  const now = wed(9, 30);
  const [a, b] = await Promise.all([
    s.updateDay('2026-08-12', { clockIn: '9:30:00 AM', source: 'auto' }, now, { ifAbsent: true }),
    s.updateDay('2026-08-12', { clockIn: '9:30:05 AM', source: 'auto' }, now, { ifAbsent: true }),
  ]);
  assert.deepEqual([a.changed, b.changed], [true, false]);
  assert.equal((await s.getDays())['2026-08-12'].clockIn, '9:30:00 AM');
  // ...and never on a leave day.
  await s.updateDay('2026-08-11', { leave: true }, now);
  const r = await s.updateDay('2026-08-11', { clockIn: '9:00:00 AM', source: 'auto' }, now, { ifAbsent: true });
  assert.equal(r.applied, false);
});

test('auto settings are validated', async () => {
  const s = createStore(fakeArea());
  await assert.rejects(s.setSettings({ autoWindowStart: '25:00' }), /HH:MM/);
  await assert.rejects(s.setSettings({ autoWindowStart: '15:00' }), /start before it ends/); // default end is 14:00
  await assert.rejects(s.setSettings({ probeUrl: 'http://pathaohr.live' }), /https/);
  const ok = await s.setSettings({ autoCheckIn: true, autoWindowStart: '08:30', autoWindowEnd: '12:00', probeUrl: 'https://hr.example' });
  assert.deepEqual([ok.autoCheckIn, ok.autoWindowStart, ok.autoWindowEnd, ok.probeUrl], [true, '08:30', '12:00', 'https://hr.example/']);
});

test('suppression is per day', async () => {
  const s = createStore(fakeArea());
  assert.equal(await s.getSuppressedDate(), '');
  await s.suppressAuto('2026-08-12');
  assert.equal(await s.getSuppressedDate(), '2026-08-12');
});
