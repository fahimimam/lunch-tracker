// policy.js must mirror contract/*.json exactly.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { POLICY, STATUS, SOURCES } from '../src/policy.js';

const read = (f) => JSON.parse(readFileSync(new URL(`../../contract/${f}`, import.meta.url), 'utf8'));

test('policy.js matches contract/policy.json', () => {
  assert.deepEqual({ ...POLICY, weekendDays: [...POLICY.weekendDays] }, read('policy.json'));
});

test('status and source names match contract/states.json', () => {
  const v = read('states.json');
  assert.deepEqual(Object.values(STATUS), v.statuses);
  assert.deepEqual([...SOURCES], v.sources);
});
