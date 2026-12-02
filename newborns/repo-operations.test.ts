// A newborn operations repo, born as a repo is with updates beside its
// template, passes its own six verbs, with `plx doctor`, lint and the playbooks'
// syntax in `check`, in each shape that changes what is generated; the collections go
// into the scratch directory, not into ~/.ansible. Created by `plx new`; it
// needs the network (`mise install`, the collections).
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { born, close, open, pass } from './helpers.ts';

let here = '';
before(async () => {
  here = await open('repo-operations');
});
after(close);

const SHAPES: [string, Record<string, string>][] = [
  ['github', {}],
  ['infrastructure', { infrastructure: 'true', ci_strategy: 'byom', pr_reviewers: 'reviewer-a,reviewer-b' }],
  ['byom', { ci_strategy: 'byom', ci_overlay: 'netbird' }],
];

/** The verbs a repo answers with a verdict, each from the checkout as it is. */
const VERBS = ['dev', 'build', 'check', 'test', 'e2e', 'publish'];

for (const [name, answers] of SHAPES)
  test(`a newborn operations repo (${name}) passes its own six verbs`, async () => {
    const env = { ANSIBLE_COLLECTIONS_PATH: join(here, 'collections') };
    const dir = await born(join(here, name), ['repo-operations', 'updates'], { tenant: 'acme', ...answers }, env);
    for (const verb of VERBS) await pass(dir, name, verb, env);
  });
