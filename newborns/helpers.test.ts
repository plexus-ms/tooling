import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import { tryRun } from './helpers.ts';

test('a command that outlives its time limit is killed and reported, so that a hung newborn cannot hang a version', () => {
  const started = Date.now();
  const ran = tryRun('sleep', ['30'], tmpdir(), {}, 300);
  assert.equal(ran.ok, false);
  assert.match(ran.output, /timed out after 300 ms/);
  assert.ok(Date.now() - started < 10_000);
});
