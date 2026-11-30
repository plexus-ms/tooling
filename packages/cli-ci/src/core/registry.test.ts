import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Context, ExecError } from '@plexus-ms/lib';
import { fakeIo, notThere } from '../testing/fakeIo.ts';
import { craneDigest, imageName } from './registry.ts';

test('an image name is the prefix, lower-cased, and the app', () => {
  assert.equal(imageName('ghcr.io/Plexus-MS-Tenant/', 'website'), 'ghcr.io/plexus-ms-tenant/website');
});

test('craneDigest answers the digest, or undefined where the registry holds no such manifest', async () => {
  const io = fakeIo({}, undefined, {
    crane: (_cwd, args) => (args[1]?.endsWith(':build-x') ? 'sha256:a\n' : notThere('crane')),
  });
  assert.equal(await craneDigest(new Context({}, io), 'ghcr.io/o/website:build-x'), 'sha256:a');
  assert.equal(await craneDigest(new Context({}, io), 'ghcr.io/o/website:build-y'), undefined);
});

test('crane that cannot run is an error, never a missing tag', async () => {
  const missing = fakeIo({}, undefined, {
    crane: () => {
      throw Object.assign(new Error('spawn crane ENOENT'), { code: 'ENOENT' });
    },
  });
  await assert.rejects(craneDigest(new Context({}, missing), 'ghcr.io/o/website:build-x'), /crane could not run/);
});

test('only the registry’s “not there” is a missing tag; a refused login is an error', async () => {
  const refused = fakeIo({}, undefined, {
    crane: () => {
      throw new ExecError(
        'crane digest',
        1,
        'Error: GET https://ghcr.io/token: UNAUTHORIZED: authentication required\n',
      );
    },
  });
  await assert.rejects(
    craneDigest(new Context({}, refused), 'ghcr.io/o/website:build-x'),
    /could not look up ghcr.io\/o\/website:build-x: .*UNAUTHORIZED/s,
  );
});

test('under --dry-run a look-up that cannot be made is taken for absent, and said', async () => {
  const io = fakeIo({}, undefined, {
    crane: () => {
      throw Object.assign(new Error('spawn crane ENOENT'), { code: 'ENOENT' });
    },
  });
  let said = '';
  io.stderr.on('data', (chunk: Buffer) => {
    said += chunk;
  });
  assert.equal(await craneDigest(new Context({ dryRun: true }, io), 'ghcr.io/o/website:build-x'), undefined);
  assert.match(said, /\[dry-run\] crane could not run to look up ghcr.io\/o\/website:build-x/);
});
