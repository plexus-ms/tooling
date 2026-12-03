// The workflows of an operations repo, rendered in full (§§ 1, 2 and 6 PLX-Delivery): on_commit and on_pr hold the
// job repo, which runs `test`; deploy.yml holds the job deploy, which deploys every app under apps/. No machine here
// runs a workflow: this file reads the rendered YAML, actionlint (pipeline.test.ts) checks it, and
// newborns/repo-operations.test.ts runs the steps of a newborn operations repo.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { type Answers } from '@plexus-ms/cli-template';
import { parse } from 'yaml';
import { CURRENT } from './testing/before.ts';
import { renderBundled, textOf } from './testing/bundled.ts';

interface Step {
  id?: string;
  uses?: string;
  if?: string;
  run?: string;
  'working-directory'?: string;
  with?: Record<string, unknown>;
  env?: Record<string, string>;
}
interface Job {
  uses?: string;
  needs?: unknown;
  strategy?: unknown;
  'runs-on'?: string;
  env?: Record<string, string>;
  concurrency?: { group: string; 'cancel-in-progress': boolean };
  permissions?: Record<string, string>;
  steps?: Step[];
}
interface Workflow {
  on: Record<string, Record<string, unknown> | null>;
  permissions?: Record<string, string>;
  concurrency?: { group: string; 'cancel-in-progress': boolean };
  jobs: Record<string, Job>;
}
type Rendered = { text: string; workflow: Workflow };

type Name = 'on_commit' | 'on_pr' | 'deploy';

/** The operations repo's three workflows rendered with `answers`, as text and parsed. */
async function operations(answers: Answers = {}, version?: string): Promise<Record<Name, Rendered>> {
  const result = await renderBundled(['repo-operations'], { tenant: 'acme', ...answers }, version);
  assert.deepEqual(result.errors, []);
  const of = (name: Name): Rendered => {
    const text = textOf(result, `.github/workflows/${name}.yml`);
    return { text, workflow: parse(text) as Workflow };
  };
  return { on_commit: of('on_commit'), on_pr: of('on_pr'), deploy: of('deploy') };
}

/** A step in one line: the action it uses, without its ref, or the command it runs. */
const what = (step: Step): string => (step.uses ? step.uses.replace(/@.*/, '') : (step.run ?? ''));
const stepsOf = (job: Job | undefined): string[] => (job?.steps ?? []).map(what);

/** The runner a job asks for: the forge's under `github`, the slot of `label` under `byom`. */
const runner = (strategy: string, label: string) =>
  `\${{ (vars.CI_STRATEGY || '${strategy}') == 'github' && 'ubuntu-latest' || '${label}' }}`;

const SHAPES: Answers[] = ['github', 'byom'].flatMap((ci_strategy) =>
  ['none', 'netbird'].map((ci_overlay) => ({ ci_strategy, ci_overlay })),
);

test('on_commit and on_pr each hold one job in full: checkout, mise, setup, then the verb test', async () => {
  for (const answers of SHAPES) {
    const workflows = await operations(answers);
    for (const name of ['on_commit', 'on_pr'] as const) {
      const { jobs } = workflows[name].workflow;
      assert.deepEqual(Object.keys(jobs), ['repo'], name);
      assert.equal(jobs.repo?.uses, undefined, name);
      assert.deepEqual(
        stepsOf(jobs.repo),
        ['actions/checkout', 'jdx/mise-action', 'plx-ci setup repo --publishes nothing', 'mise run test'],
        `${name} ${JSON.stringify(answers)}`,
      );
      assert.equal(jobs.repo?.steps?.[2]?.id, undefined, name);
      // Setup is handed the job's own token and nothing of the vault: a repo that publishes nothing and names no
      // cache host reads none.
      assert.deepEqual(jobs.repo?.steps?.[2]?.env, { GITHUB_TOKEN: '${{ github.token }}' }, name);
    }
  }
});

test('the job repo of on_commit and on_pr asks for a repo slot under byom and the forge’s runner under github', async () => {
  for (const ci_strategy of ['github', 'byom']) {
    const workflows = await operations({ ci_strategy });
    for (const name of ['on_commit', 'on_pr'] as const)
      assert.equal(workflows[name].workflow.jobs.repo?.['runs-on'], runner(ci_strategy, 'ci-repo'), name);
  }
});

test('the triggers, the Markdown filter, the permissions and the cancelling of a newer push are those of the reusable form', async () => {
  const { on_commit, on_pr } = await operations();
  assert.deepEqual(on_commit.workflow.on, { push: { branches: ['main'], 'paths-ignore': ['**/*.md'] } });
  assert.deepEqual(on_pr.workflow.on, { pull_request: { 'paths-ignore': ['**/*.md'] } });
  for (const { workflow } of [on_commit, on_pr]) {
    assert.deepEqual(workflow.permissions, { contents: 'read' });
    assert.equal(workflow.concurrency?.['cancel-in-progress'], true);
  }
  assert.equal(on_commit.workflow.concurrency?.group, 'on_commit-${{ github.ref }}');
  assert.equal(on_pr.workflow.concurrency?.group, 'on_pr-${{ github.ref }}');
});

test('the repo pins plx-ci beside plx at the Plexus version, whether it mounts the sweep or not', async () => {
  for (const housekeeping of [false, true]) {
    const mise = textOf(await renderBundled(['repo-operations'], { tenant: 'acme', housekeeping }), 'mise.toml');
    for (const tool of ['cli', 'cli-ci'])
      assert.match(
        mise,
        new RegExp(`^"npm:@plexus-ms/${tool}" = \\{ version = "${CURRENT}", allow_low_downloads = true \\}$`, 'm'),
        `${tool} housekeeping ${housekeeping}`,
      );
  }
});
