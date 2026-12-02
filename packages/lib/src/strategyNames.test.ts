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

test('a marker answering on-prem or hybrid renders every file exactly as byom does, the playbook of an operations repo kept, with updates beside it', async () => {
  for (const [template, answers] of SHAPES)
    for (const beside of [[], ['updates']]) {
      const names = [template, ...beside];
      // An old name of an operations repo is taken to still run its runner host by playbook (ci_playbook).
      const kept = template === 'repo-operations' ? { ci_playbook: true } : {};
      const byom = await renderBundled(names, { tenant: 'acme', ...answers, ...kept, ci_strategy: 'byom' });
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
const HOUSEKEEPING = '.github/workflows/housekeeping.yml';

test('an operations repo mounts the housekeeping only where it answers housekeeping, off by default', async () => {
  for (const ci_strategy of ['github', 'byom', 'on-prem']) {
    const result = await operations({ ci_strategy });
    assert.ok(!result.files.has(HOUSEKEEPING), ci_strategy);
    assert.equal(result.answers.housekeeping, false, ci_strategy);
    assert.ok(!('alerts_email' in result.answers), `${ci_strategy} asks no address while it sweeps nothing`);
  }
  for (const ci_strategy of ['github', 'byom']) {
    const result = await operations({ ci_strategy, housekeeping: true, alerts_email: 'ops@acme.example' });
    assert.deepEqual(result.errors, []);
    const text = textOf(result, HOUSEKEEPING);
    assert.match(text, /^ {6}alerts-email: 'ops@acme\.example'$/m, ci_strategy);
    assert.match(
      text,
      new RegExp(`strategy: \\$\\{\\{ vars\\.CI_STRATEGY \\|\\| '${ci_strategy}' \\}\\}`),
      ci_strategy,
    );
  }
});

test('an operations repo that answered hybrid keeps its housekeeping, with the answer set for it', async () => {
  const result = await operations({ ci_strategy: 'hybrid', alerts_email: 'ops@acme.example' });
  assert.deepEqual(result.errors, []);
  assert.equal(result.answers.housekeeping, true);
  assert.match(textOf(result, HOUSEKEEPING), /^ {6}alerts-email: 'ops@acme\.example'$/m);
  assert.match(textOf(result, HOUSEKEEPING), /vars\.CI_STRATEGY \|\| 'byom'/, 'the strategy it names is byom');
  const declined = await operations({ ci_strategy: 'hybrid', housekeeping: false });
  assert.ok(!declined.files.has(HOUSEKEEPING), 'an answer given outranks the default');
});

test('alerts_email is asked of an operations repo exactly where it mounts the sweep, whatever it answers for the strategy', async () => {
  for (const ci_strategy of ['github', 'byom', 'on-prem', 'hybrid']) {
    assert.ok('alerts_email' in (await operations({ ci_strategy, housekeeping: true })).answers, `${ci_strategy} on`);
    assert.ok(
      !('alerts_email' in (await operations({ ci_strategy, housekeeping: false })).answers),
      `${ci_strategy} off`,
    );
  }
});

test('an operations repo pins plx-ci where it mounts the sweep, and nowhere else', async () => {
  for (const ci_strategy of ['github', 'byom', 'on-prem', 'hybrid'])
    for (const housekeeping of [true, false]) {
      const mise = textOf(await operations({ ci_strategy, housekeeping }), 'mise.toml');
      assert.equal(mise.includes('"npm:@plexus-ms/cli-ci"'), housekeeping, `${ci_strategy} ${housekeeping}`);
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
