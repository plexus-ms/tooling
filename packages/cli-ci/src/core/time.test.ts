import assert from 'node:assert/strict';
import { test } from 'node:test';
import { deadline, iso } from './time.ts';

const now = new Date('2026-11-04T10:40:27.123Z');

test('iso drops the milliseconds and keeps the Z', () => {
  assert.equal(iso(now), '2026-11-04T10:40:27Z');
});

test('a deadline is minutes from now, in UTC', () => {
  assert.equal(deadline(now, 5), '2026-11-04T10:45:27Z');
  assert.equal(deadline(now, 30), '2026-11-04T11:10:27Z');
});
