process.env.TZ = 'Asia/Dhaka';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createSync, cleanServerUrl, originPattern } from '../src/sync.js';
import { createStore } from '../src/store.js';
import { validatePatch, applyPatch, isEmpty } from '../src/merge.js';

const NOW = new Date(2026, 7, 12, 11, 0); // Wed
const D = '2026-08-12';

function memArea() {
  const data = {};
  return {
    data,
    async get(k) { return k in data ? { [k]: structuredClone(data[k]) } : {}; },
    async set(o) { Object.assign(data, structuredClone(o)); },
  };
}

// In-memory stand-in for the server. It uses the extension's merge rules,
// which contract/fixtures/compute.json keeps identical to the server's.
function fakeServer() {
  const srv = { days: {}, tokens: new Set(), code: 'ABC234', online: true, calls: [] };
  srv.fetch = async (url, opts = {}) => {
    if (!srv.online) throw new TypeError('Failed to fetch');
    const u = new URL(url);
    const path = u.pathname.replace(/^\/api\/lunch/, '');
    srv.calls.push(`${opts.method} ${path}`);
    const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
    const body = opts.body ? JSON.parse(opts.body) : null;
    if (path === '/v1/pair') {
      if (body.code !== srv.code) return json(401, { error: 'pairing code is wrong or expired' });
      srv.code = null;
      const token = `lt_${Math.random().toString(36).slice(2)}`;
      srv.tokens.add(token);
      return json(200, { token, deviceId: 'dev1', name: body.name });
    }
    const tok = (opts.headers?.Authorization || '').replace('Bearer ', '');
    if (!srv.tokens.has(tok)) return json(401, { error: 'invalid or revoked token' });
    if (path === '/v1/unpair') { srv.tokens.delete(tok); return json(200, { ok: true }); }
    if (path === '/v1/days' && opts.method === 'GET') return json(200, { days: srv.days });
    const m = /^\/v1\/days\/(\d{4}-\d{2}-\d{2})$/.exec(path);
    if (m && opts.method === 'DELETE') { delete srv.days[m[1]]; return json(200, { ok: true }); }
    if (m && opts.method === 'PUT') {
      try {
        validatePatch(m[1], body, NOW);
        const { record, applied } = applyPatch(srv.days[m[1]] || null, body, m[1]);
        if (applied) {
          record.savedAt = Math.floor(Date.now() / 1000);
          if (isEmpty(record)) delete srv.days[m[1]]; else srv.days[m[1]] = record;
        }
        return json(200, { ok: true, applied, record: applied ? record : srv.days[m[1]] });
      } catch (e) {
        return json(400, { error: e.message });
      }
    }
    return json(404, { error: 'not found' });
  };
  return srv;
}

async function setup({ pairNow = true } = {}) {
  const area = memArea();
  const store = createStore(area);
  const srv = fakeServer();
  const sync = createSync({ area, store, fetchImpl: srv.fetch, now: () => NOW });
  if (pairNow) await sync.pair('https://example.com/api/lunch/', 'abc234', 'Chrome');
  return { area, store, srv, sync };
}

test('cleanServerUrl / originPattern', () => {
  assert.equal(cleanServerUrl(' https://example.com/api/lunch/ '), 'https://example.com/api/lunch');
  assert.equal(cleanServerUrl('http://127.0.0.1:5000/api/lunch'), 'http://127.0.0.1:5000/api/lunch');
  for (const bad of ['http://example.com/api/lunch', 'example.com', 'https://u:p@example.com', 'https://example.com/?x=1', '']) {
    assert.equal(cleanServerUrl(bad), null, bad);
  }
  assert.equal(originPattern('https://example.com/api/lunch'), 'https://example.com/*');
});

test('pairing uploads the days already recorded locally', async () => {
  const { store, srv, sync } = await setup({ pairNow: false });
  await store.updateDay(D, { clockIn: '9:31:02 AM', source: 'hrms' }, NOW);
  await store.updateDay('2026-08-11', { leave: true }, NOW);
  await sync.pair('https://example.com/api/lunch', 'ABC234');
  assert.equal(srv.days[D].clockIn, '9:31:02 AM');
  assert.equal(srv.days['2026-08-11'].leave, true);
  const st = await sync.status();
  assert.equal(st.paired, true);
  assert.equal(st.queued, 0);
});

test('wrong pairing code is rejected and nothing is stored', async () => {
  const { area, sync } = await setup({ pairNow: false });
  await assert.rejects(sync.pair('https://example.com/api/lunch', 'WRONG1'), /wrong or expired/);
  assert.equal((await sync.status()).paired, false);
  assert.equal(area.data.sync, undefined);
});

test('local edits and deletions are pushed', async () => {
  const { store, srv, sync } = await setup();
  await store.updateDay(D, { clockIn: '9:31:02 AM', source: 'hrms' }, NOW);
  await sync.markDirty([D]);
  await sync.flush();
  assert.equal(srv.days[D].clockIn, '9:31:02 AM');
  await store.deleteDay(D);
  await sync.markDirty([D]);
  await sync.flush();
  assert.equal(srv.days[D], undefined);
});

test('a clock-out made on the phone reaches the laptop on pull', async () => {
  const { store, srv, sync } = await setup();
  await store.updateDay(D, { clockIn: '9:00:00 AM', source: 'hrms' }, NOW);
  await sync.markDirty([D]);
  await sync.flush();
  srv.days[D] = { ...srv.days[D], clockOut: '4:00:00 PM', savedAt: srv.days[D].savedAt + 60 }; // phone edit
  const r = await sync.pull();
  assert.deepEqual(r.changed, [D]);
  assert.equal((await store.getDays())[D].clockOut, '4:00:00 PM');
});

test('server HRMS time beats a local auto time, both on push and pull', async () => {
  const { store, srv, sync } = await setup();
  srv.days[D] = { date: D, clockIn: '9:05:00 AM', source: 'hrms', clockOut: '', leave: false, savedAt: 1 };
  await store.updateDay(D, { clockIn: '9:40:00 AM', source: 'auto' }, NOW);
  await sync.markDirty([D]);
  await sync.flush(); // server says applied=false and returns its record
  assert.equal(srv.days[D].clockIn, '9:05:00 AM');
  const local = (await store.getDays())[D];
  assert.deepEqual([local.clockIn, local.source], ['9:05:00 AM', 'hrms']);
});

test('offline: the queue survives and an unsent edit is not overwritten by a pull', async () => {
  const { store, srv, sync } = await setup();
  srv.online = false;
  await store.updateDay(D, { clockIn: '9:00:00 AM', source: 'manual' }, NOW);
  await sync.markDirty([D]);
  const r = await sync.flush();
  assert.equal(r.ok, false);
  assert.equal((await sync.status()).queued, 1);
  assert.match((await sync.status()).lastError, /reach the server/);

  // Server gets a conflicting older edit while we're offline; pulling must skip our dirty day.
  srv.online = true;
  srv.days[D] = { date: D, clockIn: '', clockOut: '', source: '', leave: true, savedAt: 1 };
  await sync.pull();
  assert.equal((await store.getDays())[D].clockIn, '9:00:00 AM');
  await sync.flush();
  assert.equal(srv.days[D].clockIn, '9:00:00 AM');
  assert.equal((await sync.status()).queued, 0);
});

test('an edit marked while a flush is running is not lost', async () => {
  const { store, srv, sync } = await setup();
  await store.updateDay(D, { clockIn: '9:00:00 AM', source: 'hrms' }, NOW);
  await sync.markDirty([D]);
  const flushing = sync.flush();
  await store.updateDay('2026-08-11', { leave: true }, NOW);
  const marking = sync.markDirty(['2026-08-11']);
  await Promise.all([flushing, marking]);
  assert.equal((await sync.status()).queued, 1);
  await sync.flush();
  assert.equal(srv.days['2026-08-11'].leave, true);
});

test('revoked on the server: sync stops and says so', async () => {
  const { store, srv, sync } = await setup();
  srv.tokens.clear();
  await store.updateDay(D, { leave: true }, NOW);
  await sync.markDirty([D]);
  const r = await sync.flush();
  assert.equal(r.ok, false);
  const st = await sync.status();
  assert.equal(st.unpairedByServer, true);
  assert.match(st.lastError, /Pair again/);
  const calls = srv.calls.length;
  await sync.pull();
  assert.equal(srv.calls.length, calls, 'no more requests once unpaired');
});

test('a day the server rejects is dropped, not retried forever', async () => {
  const { area, srv, sync } = await setup();
  area.data.days = { [D]: { date: D, clockIn: 'nonsense', source: 'manual', clockOut: '', leave: false, savedAt: 1 } };
  await sync.markDirty([D]);
  const r = await sync.flush();
  assert.equal(r.ok, true);
  const st = await sync.status();
  assert.equal(st.queued, 0);
  assert.match(st.lastError, /rejected/);
  assert.equal(srv.days[D], undefined);
});

test('unpair revokes the token and forgets the server', async () => {
  const { srv, sync } = await setup();
  assert.equal(srv.tokens.size, 1);
  await sync.unpair();
  assert.equal(srv.tokens.size, 0);
  assert.equal((await sync.status()).paired, false);
});

test('not paired: everything is a no-op', async () => {
  const { srv, sync } = await setup({ pairNow: false });
  await sync.markDirty([D]);
  assert.deepEqual(await sync.flush(), { ok: true, pushed: 0 });
  assert.equal(srv.calls.length, 0);
});
