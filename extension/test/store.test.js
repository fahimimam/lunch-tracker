process.env.TZ = 'Asia/Dhaka';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createStore, DEFAULT_SETTINGS } from '../src/store.js';
import { MergeError } from '../src/merge.js';

// A small stand-in for chrome.storage.local. It counts writes and yields
// on every call, so concurrent updates really do interleave.
function fakeArea() {
  const data = {};
  const area = {
    writes: 0,
    async get(key) {
      await new Promise((r) => setTimeout(r, 1));
      return key in data ? { [key]: structuredClone(data[key]) } : {};
    },
    async set(obj) {
      await new Promise((r) => setTimeout(r, 1));
      area.writes++;
      Object.assign(data, structuredClone(obj));
    },
  };
  return area;
}

const now = new Date(2026, 7, 12, 11, 0, 0); // Wed

test('auto clock-in, then HRMS replaces it, then stale auto is ignored', async () => {
  const s = createStore(fakeArea());
  let r = await s.updateDay('2026-08-12', { clockIn: '10:05:00 AM', source: 'auto' }, now);
  assert.equal(r.changed, true);
  r = await s.updateDay('2026-08-12', { clockIn: '9:31:02 AM', source: 'hrms' }, now);
  assert.equal(r.record.source, 'hrms');
  r = await s.updateDay('2026-08-12', { clockIn: '10:30:00 AM', source: 'auto' }, now);
  assert.equal(r.applied, false);
  assert.equal((await s.getDays())['2026-08-12'].clockIn, '9:31:02 AM');
});

test('identical writes do not touch storage', async () => {
  const area = fakeArea();
  const s = createStore(area);
  await s.updateDay('2026-08-12', { clockIn: '9:31:02 AM', source: 'hrms' }, now);
  const before = area.writes;
  const r = await s.updateDay('2026-08-12', { clockIn: '9:31:02 AM', source: 'hrms' }, now);
  assert.equal(r.changed, false);
  assert.equal(area.writes, before);
});

test('concurrent updates are serialized (no lost writes)', async () => {
  const s = createStore(fakeArea());
  await s.updateDay('2026-08-12', { clockIn: '9:00:00 AM', source: 'hrms' }, now);
  await Promise.all([
    s.updateDay('2026-08-12', { clockOut: '5:00:00 PM' }, new Date(2026, 7, 12, 17, 1)),
    s.updateDay('2026-08-11', { leave: true }, now),
    s.updateDay('2026-08-10', { clockIn: '9:10:00 AM', source: 'manual' }, now),
  ]);
  const days = await s.getDays();
  assert.equal(days['2026-08-12'].clockOut, '5:00:00 PM');
  assert.equal(days['2026-08-11'].leave, true);
  assert.equal(days['2026-08-10'].source, 'manual');
});

test('invalid patches reject with MergeError and write nothing', async () => {
  const area = fakeArea();
  const s = createStore(area);
  await assert.rejects(s.updateDay('2026-08-12', { clockIn: '1:15:08 PM', source: 'hrms' }, now), MergeError);
  await assert.rejects(s.updateDay('2026-08-12', { clockOut: '5:00:00 PM' }, now), (e) => e.code === 'no-clock-in');
  assert.equal(area.writes, 0);
  // A failed update must not jam the queue.
  assert.equal((await s.updateDay('2026-08-12', { leave: true }, now)).changed, true);
});

test('clearing leave on a leave-only day removes it; old weeks are pruned', async () => {
  const s = createStore(fakeArea());
  await s.updateDay('2026-07-28', { clockIn: '9:00:00 AM', source: 'hrms' }, new Date(2026, 6, 28, 12));
  await s.updateDay('2026-08-12', { leave: true }, now);
  await s.updateDay('2026-08-12', { leave: false }, now);
  assert.deepEqual(await s.getDays(), {});
});

test('settings validate input', async () => {
  const s = createStore(fakeArea());
  assert.deepEqual(await s.getSettings(), { ...DEFAULT_SETTINGS });
  const next = await s.setSettings({ notifyEligible: false, headsUpMinutes: 999, bogus: 1 });
  assert.equal(next.notifyEligible, false);
  assert.equal(next.headsUpMinutes, DEFAULT_SETTINGS.headsUpMinutes);
  assert.equal('bogus' in next, false);
});

test('notifications fire once per day per kind', async () => {
  const s = createStore(fakeArea());
  assert.equal(await s.markNotified('2026-08-12', 'eligible'), true);
  assert.equal(await s.markNotified('2026-08-12', 'eligible'), false);
  assert.equal(await s.markNotified('2026-08-12', 'headsUp'), true);
  assert.equal(await s.markNotified('2026-08-13', 'eligible'), true);
});
