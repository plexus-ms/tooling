import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Context } from './context.ts';
import { declareEnvironments } from './declaredEnvironments.ts';
import {
  deployLegs,
  environmentOf,
  parseInventoryFile,
  readInventory,
  recordsWithoutTarget,
  selectDeployTargets,
  targetsIn,
} from './deployTargets.ts';
import { fakeIo } from './testing/fakeIo.ts';

const hostA = `---
plexus_deploy_target: "ssh://deploy@host-a.example:22"
plexus_apps:
  - name: beszel
    source: plexus-ms-tenant/platform
    port: 3011
  - name: 'pocket-id'
    port: 3012
other_key: x
`;

test('parseInventoryFile reads the target, the app names and their environments, production by default', () => {
  assert.deepEqual(parseInventoryFile('inventory/host_vars/host-a.yml', hostA), {
    path: 'inventory/host_vars/host-a.yml',
    target: 'ssh://deploy@host-a.example:22',
    apps: [
      { app: 'beszel', environment: 'production' },
      { app: 'pocket-id', environment: 'production' },
    ],
  });
  assert.deepEqual(
    parseInventoryFile(
      's.yml',
      'plexus_deploy_target: ssh://s\nplexus_apps:\n  - name: website\n    environment: staging\n',
    ).apps,
    [{ app: 'website', environment: 'staging' }],
  );
  assert.deepEqual(parseInventoryFile('g.yml', 'ansible_user: root\n'), { path: 'g.yml', target: undefined, apps: [] });
  assert.deepEqual(parseInventoryFile('e.yml', ''), { path: 'e.yml', target: undefined, apps: [] });
});

const prod = (app: string) => ({ app, environment: 'production' });

test('selectDeployTargets maps the deployments of files with a target, sorted, and skips files without one', () => {
  const map = selectDeployTargets([
    { path: 'inventory/host_vars/host-b.yml', target: 'ssh://deploy@host-b', apps: [prod('website')] },
    { path: 'inventory/group_vars/all.yml', apps: [prod('beszel')] },
    {
      path: 'inventory/host_vars/host-a.yml',
      target: 'ssh://deploy@host-a',
      apps: [prod('beszel'), prod('pocket-id')],
    },
  ]);
  assert.deepEqual(Object.entries(map), [
    ['beszel', { production: 'ssh://deploy@host-a' }],
    ['pocket-id', { production: 'ssh://deploy@host-a' }],
    ['website', { production: 'ssh://deploy@host-b' }],
  ]);
});

test('one app, two environments: two records, on one VM or on two, and targetsIn picks one environment', () => {
  const map = selectDeployTargets([
    {
      path: 'inventory/host_vars/host-a.yml',
      target: 'ssh://deploy@host-a',
      apps: [prod('website'), { app: 'website', environment: 'staging' }],
    },
    {
      path: 'inventory/host_vars/host-b.yml',
      target: 'ssh://deploy@host-b',
      apps: [{ app: 'my-app', environment: 'staging' }],
    },
    { path: 'inventory/host_vars/host-c.yml', target: 'ssh://deploy@host-c', apps: [prod('my-app')] },
  ]);
  assert.deepEqual(map, {
    'my-app': { production: 'ssh://deploy@host-c', staging: 'ssh://deploy@host-b' },
    website: { production: 'ssh://deploy@host-a', staging: 'ssh://deploy@host-a' },
  });
  assert.deepEqual(targetsIn(map, 'staging'), { 'my-app': 'ssh://deploy@host-b', website: 'ssh://deploy@host-a' });
  assert.deepEqual(targetsIn(map, 'preview'), {});
});

test('an app declared with a target in two files for the same environment is an error that names both', () => {
  assert.throws(
    () =>
      selectDeployTargets([
        { path: 'inventory/host_vars/host-a.yml', target: 'a', apps: [prod('beszel')] },
        { path: 'inventory/group_vars/apphosts.yml', target: 'b', apps: [prod('beszel')] },
      ]),
    /"beszel" in production.*inventory\/group_vars\/apphosts\.yml and inventory\/host_vars\/host-a\.yml/,
  );
});

test('deployLegs: a leg per app of the repo with a target, sorted; the rest are named, and foreign records start nothing', () => {
  const targets = { beszel: 'ssh://plexus@host-c', website: 'ssh://plexus@host-a' };
  assert.deepEqual(deployLegs(targets, ['pocket-id', 'beszel']), {
    legs: [{ app: 'beszel', host: 'ssh://plexus@host-c' }],
    untargeted: [],
    without: ['pocket-id'],
  });
  assert.deepEqual(deployLegs(targets, []), { legs: [], untargeted: [], without: [] });
});

test('recordsWithoutTarget: the records of an environment in files without a target, unless another file gives one', () => {
  const files = [
    { path: 'inventory/host_vars/vm103.yml', apps: [prod('pocket-id'), { app: 'website', environment: 'staging' }] },
    { path: 'inventory/group_vars/all.yml', apps: [prod('pocket-id'), prod('beszel')] },
    { path: 'inventory/host_vars/host-a.yml', target: 'ssh://deploy@host-a', apps: [prod('beszel')] },
  ];
  assert.deepEqual(recordsWithoutTarget(files, 'production'), {
    'pocket-id': ['inventory/group_vars/all.yml', 'inventory/host_vars/vm103.yml'],
  });
  assert.deepEqual(recordsWithoutTarget(files, 'staging'), { website: ['inventory/host_vars/vm103.yml'] });
});

test('an app of the repo with a record and no target is neither a leg nor without, with its file', async () => {
  const io = fakeIo({
    inv: {
      host_vars: {
        'vm103.yml': 'plexus_apps:\n  - name: pocket-id\n    port: 3012\n',
        'vm104.yml': 'plexus_deploy_target: ssh://plexus@vm104\nplexus_apps: [{name: beszel}]\n',
      },
    },
  });
  const files = await readInventory(new Context({}, io), '/inv');
  const { legs, untargeted, without } = deployLegs(
    targetsIn(selectDeployTargets(files), 'production'),
    ['pocket-id', 'beszel', 'unrecorded'],
    recordsWithoutTarget(files, 'production'),
  );
  assert.deepEqual(legs, [{ app: 'beszel', host: 'ssh://plexus@vm104' }]);
  assert.deepEqual(without, ['unrecorded']);
  assert.deepEqual(untargeted, [{ app: 'pocket-id', files: ['/inv/host_vars/vm103.yml'] }]);
});

const DECLARED = declareEnvironments({
  staging: { promotes_from: 'main', auto_promote: true },
  production: { promotes_from: 'staging' },
});

test('the environment follows the declared branch on a push or a run by hand, and a given one stands in', () => {
  assert.equal(environmentOf(DECLARED, 'push', 'env/production'), 'production');
  assert.equal(environmentOf(DECLARED, 'workflow_dispatch', 'env/staging'), 'staging');
  assert.equal(environmentOf(DECLARED, 'push', 'main'), '');
  assert.equal(environmentOf(DECLARED, 'push', 'feature'), '');
  assert.equal(environmentOf(DECLARED, 'push', 'env/preview'), '');
  assert.equal(environmentOf(DECLARED, 'pull_request', 'env/staging'), '');
  assert.equal(environmentOf(DECLARED, 'pull_request', '12/merge', 'staging'), 'staging');
});

test('a repo that declares no environment deploys from no branch', () => {
  for (const ref of ['main', 'develop', 'env/staging'])
    assert.equal(environmentOf(declareEnvironments(undefined), 'push', ref), '', ref);
});

test('a repo whose declaration is invalid deploys from no branch, even one it declares', () => {
  const invalid = declareEnvironments({ staging: { promotes_from: 'develop' } });
  assert.equal(invalid.environments[0]?.branch, 'env/staging');
  assert.equal(environmentOf(invalid, 'push', 'env/staging'), '');
  assert.equal(environmentOf(invalid, 'push', 'env/staging', 'staging'), 'staging');
});

test('a branch named like a property of every object deploys nowhere', () => {
  for (const ref of ['constructor', 'toString', '__proto__', 'hasOwnProperty'])
    assert.equal(environmentOf(DECLARED, 'push', ref), '', ref);
});
