import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bumpHousekeepingRef } from './bookkeeping.ts';

test('bumpHousekeepingRef pins the sweep, whatever the ref looked like, and no other workflow', () => {
  const wf =
    'jobs:\n  a:\n    uses: plexus-ms/tooling/.github/workflows/_housekeeping.yml@0.1.0\n  b:\n    uses: plexus-ms/tooling/.github/workflows/_housekeeping.yml@v0.9\n  c:\n    uses: plexus-ms/tooling/.github/workflows/verify.yml@0.1.0\n  d:\n    uses: other/repo/.github/workflows/_housekeeping.yml@0.1.0\n';
  assert.equal(
    bumpHousekeepingRef(wf, '0.2.0'),
    wf
      .replace('_housekeeping.yml@0.1.0\n  b', '_housekeeping.yml@0.2.0\n  b')
      .replace('_housekeeping.yml@v0.9', '_housekeeping.yml@0.2.0'),
  );
});
