// A newborn app of the Next.js template passes its repo's own `test`: the
// repo is a newborn of the Turborepo template with updates beside it, an app
// of each profile is created inside it by `plx new`, taking the tenant from
// the repo's marker.
// An app created where no repo's marker gives a tenant is refused. Each app's
// compose file refuses an unset loopback port and publishes a set one
// (PLX-App/LoopbackPort), which needs docker compose.
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { awaitingDoctor, born, close, open, pass, plxNew, sh, tryRun } from './helpers.ts';

let here = '';
let repo = '';
const PROFILES = ['stateless', 'stateful'];

before(async () => {
  here = await open('app-nextjs');
  repo = await awaitingDoctor(await born(join(here, 'acme'), ['repo-turbo', 'updates'], { tenant: 'acme' }));
  for (const profile of PROFILES)
    await born(join(repo, 'apps', profile), ['app-nextjs'], { name: `@acme/${profile}`, profile });
});
after(close);

test('an app rendered where no repo gives a tenant is refused, naming it', async () => {
  const ran = await plxNew(join(here, 'orphan', 'apps', 'orphan'), ['app-nextjs'], { name: '@acme/orphan' });
  assert.equal(ran.ok, false);
  assert.match(ran.output, /tenant/);
});

const docker = (await tryRun('docker', ['compose', 'version'], tmpdir())).ok;

for (const profile of PROFILES) {
  test(`the compose file of a ${profile} app refuses an unset loopback port and publishes a set one`, {
    skip: !docker && 'docker compose is not available',
  }, async () => {
    const dir = join(repo, 'apps', profile, 'docker');
    const env = { PLEXUS_DEPLOYMENT_IMAGE: 'newborn' };
    const unset = await tryRun('env', ['-u', 'PLEXUS_LOOPBACK_PORT', 'docker', 'compose', 'config'], dir, env);
    assert.equal(unset.ok, false);
    assert.match(unset.output, /required variable PLEXUS_LOOPBACK_PORT/);
    await sh('docker', ['compose', 'config', '--quiet'], dir, { ...env, PLEXUS_LOOPBACK_PORT: '3011' });
  });
}

test('the repo around the apps passes its own test, which includes check', async () => {
  // The lockfile predates the apps, and under CI=true the check's frozen install refuses it.
  await sh('mise', ['exec', '--', 'pnpm', 'install', '--lockfile-only'], repo);
  await pass(repo, 'acme', 'test');
});
