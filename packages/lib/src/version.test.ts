import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Context } from './context.ts';
import { fakeIo } from './testing/fakeIo.ts';
import { compareVersions, isPlexusVersion, plxPinOf, preflightForge } from './version.ts';

test('two versions compare by the number of each part, whatever its length', () => {
  assert.equal(compareVersions('1.10.0', '1.9.0'), 1);
  assert.equal(compareVersions('0.9.0', '0.10.0'), -1);
  assert.equal(compareVersions('1.2.3', '1.2.3'), 0);
  assert.equal(compareVersions('9007199254740993.0.0', '9007199254740992.0.0'), 1);
  assert.equal(compareVersions('99999999999999999998.0.0', '99999999999999999999.0.0'), -1);
  assert.equal(compareVersions('0.9007199254740993.0', '0.9007199254740992.0'), 1);
  // A suffix is ignored, and a missing or empty part counts as zero, as before.
  assert.equal(compareVersions('1.2.3-rc.1', '1.2.3'), 0);
  assert.equal(compareVersions('1.2', '1.2.0'), 0);
  assert.equal(compareVersions('01.2.3', '1.2.3'), 0);
});

const withGh = (gh: () => string | undefined) =>
  new Context(
    {},
    fakeIo({}, () => undefined, { gh }),
  );

test('preflightForge needs a logged-in gh', async () => {
  await preflightForge(withGh(() => 'Logged in\n'));
  await assert.rejects(preflightForge(withGh(() => undefined)), /gh is not logged in/);
});

test('a Plexus version is plain semver', () => {
  assert.equal(isPlexusVersion('0.118.0'), true);
  assert.equal(isPlexusVersion('v0.21'), false);
  assert.equal(isPlexusVersion('0.100.0-rc.1'), false);
});

test('plxPinOf reads the version a repo is on from its mise.toml, in either spelling', () => {
  assert.equal(
    plxPinOf('[tools]\n"npm:@plexus-ms/cli" = { version = "0.122.0", allow_low_downloads = true }\n'),
    '0.122.0',
  );
  assert.equal(plxPinOf('[tools]\n"npm:@plexus-ms/cli" = "0.122.0"\n'), '0.122.0');
  assert.equal(plxPinOf('[tools]\n"npm:@plexus-ms/cli-ci" = "0.122.0"\n'), undefined, 'plx-ci is not plx');
  assert.equal(plxPinOf('[tools]\nnode = "24"\n'), undefined);
});
