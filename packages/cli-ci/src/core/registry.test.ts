import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Context } from '@plexus-ms/lib';
import { fakeIo } from '../testing/fakeIo.ts';
import { imageDigest } from './registry.ts';

const ENOENT = () => {
  throw Object.assign(new Error('spawn docker ENOENT'), { code: 'ENOENT' });
};

test('a docker that cannot run is an error, never a missing tag', async () => {
  const missing = fakeIo({}, undefined, { docker: ENOENT });
  await assert.rejects(imageDigest(new Context({}, missing), 'ghcr.io/o/website:build-x'), /docker could not run/);
});

test('under --dry-run a look-up that cannot be made is taken for absent, and said', async () => {
  const io = fakeIo({}, undefined, { docker: ENOENT });
  let said = '';
  io.stderr.on('data', (chunk: Buffer) => {
    said += chunk;
  });
  assert.equal(await imageDigest(new Context({ dryRun: true }, io), 'ghcr.io/o/website:build-x'), undefined);
  assert.match(said, /\[dry-run\] docker could not run to look up ghcr.io\/o\/website:build-x/);
});
