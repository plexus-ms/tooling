// A newborn app of the Next.js template passes its repo's own `verify`: the
// repo is a newborn of the Turborepo template, an app of each profile is
// created inside it by `plx new`, taking the tenant from the repo's marker.
// An app created where no repo's marker gives a tenant is refused. Each app's
// compose file refuses an unset loopback port and publishes a set one
// (PLX-App/LoopbackPort), which needs docker compose.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { born, plxNew, scratch, sh, tryRun, verify } from './helpers.ts';

const here = scratch('app-nextjs');
let repo = '';
const PROFILES = ['stateless', 'stateful'];

before(() => {
  repo = born(join(here.dir, 'acme'), ['repo-turbo'], { tenant: 'acme' });
  for (const profile of PROFILES)
    born(join(repo, 'apps', profile), ['app-nextjs'], { name: `@acme/${profile}`, profile });
});
after(() => here.remove());

test('an app rendered where no repo gives a tenant is refused, naming it', () => {
  const ran = plxNew(join(here.dir, 'orphan', 'apps', 'orphan'), ['app-nextjs'], { name: '@acme/orphan' });
  assert.equal(ran.ok, false);
  assert.match(ran.output, /tenant/);
});

const docker = tryRun('docker', ['compose', 'version'], here.dir).ok;

for (const profile of PROFILES) {
  test(`the compose file of a ${profile} app refuses an unset loopback port and publishes a set one`, {
    skip: !docker && 'docker compose is not available',
  }, () => {
    const dir = join(repo, 'apps', profile, 'docker');
    const env = { PLEXUS_DEPLOYMENT_IMAGE: 'newborn' };
    const unset = tryRun('env', ['-u', 'PLEXUS_LOOPBACK_PORT', 'docker', 'compose', 'config'], dir, env);
    assert.equal(unset.ok, false);
    assert.match(unset.output, /required variable PLEXUS_LOOPBACK_PORT/);
    sh('docker', ['compose', 'config', '--quiet'], dir, { ...env, PLEXUS_LOOPBACK_PORT: '3011' });
  });
}

test('the repo around the apps passes its own verify', () => {
  // The lockfile predates the apps, and under CI=true the check's frozen install refuses it.
  sh('mise', ['exec', '--', 'pnpm', 'install', '--lockfile-only'], repo);
  verify(repo, 'acme');
});
