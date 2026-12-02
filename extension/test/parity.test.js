// Runs contract/fixtures/compute.json, the same cases the Go server's
// state package runs, so both engines provably agree.
process.env.TZ = 'Asia/Dhaka'; // fixtures are wall-clock times in the policy timezone

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { computeState } from '../src/state.js';
import { applyPatch, validatePatch, isEmpty, MergeError } from '../src/merge.js';
import { POLICY } from '../src/policy.js';

const fx = JSON.parse(readFileSync(new URL('../../contract/fixtures/compute.json', import.meta.url), 'utf8'));
assert.equal(POLICY.defaultTimezone, 'Asia/Dhaka', 'update the TZ pin above if the policy timezone changes');

// "2026-08-12T11:00:00" without an offset is parsed as local time.
const at = (s) => new Date(s);

function checkWant(got, want) {
  for (const [k, w] of Object.entries(want)) {
    const g = got[k] ?? (typeof w === 'string' ? '' : typeof w === 'boolean' ? false : typeof w === 'number' ? 0 : undefined);
    assert.deepEqual(g, w, `${k}`);
  }
}

for (const c of fx.compute) {
  test(`compute: ${c.name}`, () => checkWant(computeState(c.records, at(c.now)), c.want));
}

for (const c of fx.merge) {
  test(`merge: ${c.name}`, () => {
    const cur = c.current ? { ...c.current, date: '2026-08-12' } : null;
    if (c.want.error) {
      assert.throws(() => applyPatch(cur, c.patch, '2026-08-12'), (e) => e instanceof MergeError && e.code === c.want.error);
      return;
    }
    const { record, applied } = applyPatch(cur, c.patch, '2026-08-12');
    checkWant({ ...record, applied, empty: isEmpty(record) }, c.want);
  });
}

for (const c of fx.validate) {
  test(`validate: ${c.name}`, () => {
    if (c.ok) assert.doesNotThrow(() => validatePatch(c.date, c.patch, at(c.now)));
    else assert.throws(() => validatePatch(c.date, c.patch, at(c.now)), MergeError);
  });
}
