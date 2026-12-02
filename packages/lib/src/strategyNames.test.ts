// `on-prem` and `hybrid`, the old names of `byom` that both repo templates
// accept for one more version, so that `plx update` takes a marker answering
// them to this version: a marker that answers one renders what `byom` renders,
// and the housekeeping of an operations repo that answered `hybrid` is kept as
// an answer of its own.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Answers, RenderResult } from '@plexus-ms/cli-template';
import { pathsOf, renderBundled, textOf } from './testing/bundled.ts';

const OLD_NAMES = ['on-prem', 'hybrid'];

/** Every rendered file by path, with its text. */
const filesOf = (result: RenderResult): Record<string, string> =>
  Object.fromEntries(pathsOf(result).map((path) => [path, textOf(result, path)]));

/** The shapes of each repo template whose files differ by something besides the strategy. */
const SHAPES: [template: 'repo-turbo' | 'repo-operations', answers: Answers][] = [
  ['repo-turbo', {}],
  ['repo-turbo', { ci_overlay: 'netbird', ci_service_account: false }],
  ['repo-turbo', { publishes_packages: true }],
  // The housekeeping is answered, since a bare `hybrid` sets it where `byom` does not (below).
  ['repo-operations', { housekeeping: false }],
  ['repo-operations', { ci_overlay: 'netbird', infrastructure: true, housekeeping: true, alerts_email: 'a@b.c' }],
];

test('a marker answering on-prem or hybrid renders every file exactly as byom does, with updates beside it', async () => {
  for (const [template, answers] of SHAPES)
    for (const beside of [[], ['updates']]) {
      const names = [template, ...beside];
      const byom = await renderBundled(names, { tenant: 'acme', ...answers, ci_strategy: 'byom' });
      assert.deepEqual(byom.errors, []);
      for (const ci_strategy of OLD_NAMES) {
        const old = await renderBundled(names, { tenant: 'acme', ...answers, ci_strategy });
        const shape = `${names} ${JSON.stringify(answers)} ${ci_strategy}`;
        assert.deepEqual(old.errors, [], shape);
        assert.deepEqual(filesOf(old), filesOf(byom), shape);
      }
    }
});

test('repo-turbo asks no alerts_email any more', async () => {
  const result = await renderBundled(['repo-turbo'], { tenant: 'acme', ci_strategy: 'hybrid', alerts_email: 'a@b.c' });
  assert.deepEqual(result.errors, []);
  assert.ok(result.unused.includes('alerts_email'), `${result.unused}`);
  assert.ok(!('alerts_email' in result.answers));
});
