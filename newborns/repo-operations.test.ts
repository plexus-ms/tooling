// A newborn operations repo, born as a repo is with updates beside its
// template, passes its own `verify`, lint, `plx doctor` and the playbooks'
// syntax, in each shape that changes what is generated; the collections go
// into the scratch directory, not into ~/.ansible. Created by `plx new`; it
// needs the network (`mise install`, the collections).
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { born, close, open, verify } from './helpers.ts';

let here = '';
before(async () => {
  here = await open('repo-operations');
});
after(close);

const SHAPES: [string, Record<string, string>][] = [
  ['github', {}],
  ['hybrid', { infrastructure: 'true', ci_strategy: 'hybrid', pr_reviewers: 'reviewer-a,reviewer-b' }],
  ['on-prem', { ci_strategy: 'on-prem', ci_overlay: 'netbird' }],
  ['own-registry', { ci_registry: 'own' }],
];

for (const [name, answers] of SHAPES)
  test(`a newborn operations repo (${name}) passes its own verify`, async () => {
    const env = { ANSIBLE_COLLECTIONS_PATH: join(here, 'collections') };
    await verify(
      await born(join(here, name), ['repo-operations', 'updates'], { tenant: 'acme', ...answers }, env),
      name,
      env,
    );
  });
