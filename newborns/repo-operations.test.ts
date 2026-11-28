// A newborn operations repo passes its own `verify`, lint, `plx doctor` and
// the playbooks' syntax, in each shape that changes what is generated; the
// collections go into the scratch directory, not into ~/.ansible. Created by
// `plx new`; it needs the network (`mise install`, the collections).
import { join } from 'node:path';
import { after, test } from 'node:test';
import { born, scratch, verify } from './helpers.ts';

const here = scratch('repo-operations');
after(() => here.remove());

const SHAPES: [string, Record<string, string>][] = [
  ['github', {}],
  ['hybrid', { infrastructure: 'true', ci_strategy: 'hybrid', pr_reviewers: 'reviewer-a,reviewer-b' }],
  ['on-prem', { ci_strategy: 'on-prem', ci_overlay: 'netbird' }],
  ['own-registry', { ci_registry: 'own' }],
];

for (const [name, answers] of SHAPES)
  test(`a newborn operations repo (${name}) passes its own verify`, () => {
    const env = { ANSIBLE_COLLECTIONS_PATH: join(here.dir, 'collections') };
    verify(born(join(here.dir, name), ['repo-operations'], { tenant: 'acme', ...answers }, env), name, env);
  });
