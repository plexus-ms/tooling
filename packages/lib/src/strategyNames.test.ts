// `on-prem` and `hybrid`, the old names of `byom` that both repo templates
// accept for one more version, so that `plx update` takes a marker answering
// them to this version: a marker that answers one renders what `byom` renders.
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
  ['repo-operations', {}],
  ['repo-operations', { ci_overlay: 'netbird', infrastructure: true }],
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

const operations = (answers: Answers = {}) => renderBundled(['repo-operations'], { tenant: 'acme', ...answers });

test('an operations repo asks neither housekeeping nor alerts_email and mounts no workflow for them', async () => {
  for (const ci_strategy of ['github', 'byom', 'on-prem', 'hybrid']) {
    const result = await operations({ ci_strategy, housekeeping: true, alerts_email: 'ops@acme.example' });
    assert.deepEqual(result.errors, [], ci_strategy);
    for (const key of ['housekeeping', 'alerts_email']) {
      assert.ok(result.unused.includes(key), `${ci_strategy} ${key}`);
      assert.ok(!(key in result.answers), `${ci_strategy} ${key}`);
    }
    assert.ok(!result.files.has('.github/workflows/housekeeping.yml'), ci_strategy);
  }
});

test('an operations repo pins plx-ci beside plx, whatever it answers for the strategy', async () => {
  for (const ci_strategy of ['github', 'byom', 'on-prem', 'hybrid']) {
    const mise = textOf(await operations({ ci_strategy }), 'mise.toml');
    assert.ok(mise.includes('"npm:@plexus-ms/cli-ci"'), ci_strategy);
  }
});

test('the strategy the jobs run under is read by the files and the update workflow, and is in no answers', async () => {
  for (const names of [
    ['repo-turbo', 'updates'],
    ['repo-operations', 'updates'],
  ])
    for (const ci_strategy of ['github', 'byom', 'on-prem', 'hybrid']) {
      const result = await renderBundled(names, { tenant: 'acme', ci_strategy });
      assert.deepEqual(result.errors, [], `${names} ${ci_strategy}`);
      assert.ok(!('ci_jobs_strategy' in result.answers), `${names} ${ci_strategy}`);
      assert.ok(!result.unused.includes('ci_jobs_strategy'));
    }
});

test('the strategy the jobs run under follows ci_strategy, and a render given another value is refused in one line naming it', async () => {
  const message = 'follows ci_strategy and is never answered';
  for (const template of ['repo-turbo', 'repo-operations']) {
    const render = (answers: Answers) => renderBundled([template], { tenant: 'acme', ...answers });
    const refused = await render({ ci_strategy: 'byom', ci_jobs_strategy: 'github' });
    assert.deepEqual(
      refused.errors.map((e) => [e.question, e.message]),
      [['ci_jobs_strategy', message]],
      template,
    );
    assert.deepEqual((await render({ ci_strategy: 'github', ci_jobs_strategy: 'byom' })).errors.length, 1, template);
    for (const [ci_strategy, ci_jobs_strategy] of [
      ['byom', 'byom'],
      ['hybrid', 'byom'],
      ['on-prem', 'byom'],
      ['github', 'github'],
    ])
      assert.deepEqual((await render({ ci_strategy, ci_jobs_strategy })).errors, [], `${template} ${ci_strategy}`);
    assert.deepEqual((await render({ ci_strategy: 'byom' })).errors, [], template);
  }
});
