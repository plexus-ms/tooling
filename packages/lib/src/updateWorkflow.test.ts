// The workflow `plx-update.yml` the template `updates` renders in full (§ 3
// PLX-Updates): one job in every kind of repo, which prepares itself with
// `plx-ci setup update`, checks the repo out with the token of the tenant's
// GitHub App and runs `plx -y update`. Rendered, never run here: actionlint
// checks it with every other workflow (pipeline.test.ts), and
// newborns/update-released.test.ts runs its steps in a newborn repo.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parse } from 'yaml';
import { renderBundled, textOf } from './testing/bundled.ts';

interface Step {
  id?: string;
  uses?: string;
  if?: string;
  run?: string;
  with?: Record<string, string>;
  env?: Record<string, string>;
}
interface Workflow {
  on: { schedule?: { cron: string }[]; workflow_dispatch?: { inputs?: Record<string, unknown> } };
  permissions: Record<string, string>;
  jobs: Record<string, { uses?: string; 'runs-on': string; steps: Step[] }>;
}

/** Every kind of repo that lists `updates`, by the templates and answers that make it. */
const REPOS: Record<string, [templates: string[], answers: Record<string, unknown>]> = {
  'an app repo': [['repo-turbo', 'updates'], {}],
  'a package repo': [['repo-turbo', 'updates'], { publishes_packages: true }],
  'an operations repo': [['repo-operations', 'updates'], {}],
};

/** The rendered `plx-update.yml` of a repo, as text and parsed. */
async function rendered(
  kind: string,
  answers: Record<string, unknown> = {},
  version?: string,
): Promise<{ text: string; workflow: Workflow; steps: Step[] }> {
  const [templates = [], own] = REPOS[kind] ?? [];
  const result = await renderBundled(templates, { tenant: 'acme', ...own, ...answers }, version);
  assert.deepEqual(result.errors, [], kind);
  const text = textOf(result, '.github/workflows/plx-update.yml');
  const workflow = parse(text) as Workflow;
  return { text, workflow, steps: workflow.jobs.update?.steps ?? [] };
}

const SETUP = 'plx-ci setup update';

test('in every kind of repo it is one job, rendered in full: no reusable workflow, nothing of plexus-ms/tooling, no Plexus version', async () => {
  for (const kind of Object.keys(REPOS)) {
    const { text, workflow } = await rendered(kind, {}, '7.7.7');
    assert.deepEqual(Object.keys(workflow.jobs), ['update'], kind);
    assert.equal(workflow.jobs.update?.uses, undefined, kind);
    assert.doesNotMatch(text, /plexus-ms\/tooling|_plx-update|7\.7\.7/, kind);
    assert.match(
      text,
      /^# Generated from templates\/updates of @plexus-ms\/cli: edit the template, never this file\.$/m,
    );
  }
});

test('its steps are the checkout, mise, the setup of the job, the checkout with the App’s token and the update, each one command or one pinned action, none with a condition', async () => {
  for (const kind of Object.keys(REPOS)) {
    const { steps } = await rendered(kind);
    assert.deepEqual(
      steps.map((step) => (step.uses ? step.uses.replace(/@.*/, '') : step.run?.split(' ').slice(0, 3).join(' '))),
      ['actions/checkout', 'jdx/mise-action', SETUP, 'actions/checkout', 'plx -y update'],
      kind,
    );
    for (const step of steps) {
      assert.equal(step.if, undefined, `${kind}: ${step.uses ?? step.run}`);
      if (step.uses) assert.match(step.uses, /^[\w.-]+\/[\w.-]+@[0-9a-f]{40}$/, kind);
    }
  }
});

test('it runs on the schedule, and by hand with the version to take; its workflow token only reads', async () => {
  for (const kind of Object.keys(REPOS)) {
    const { workflow } = await rendered(kind);
    assert.deepEqual(workflow.on.schedule, [{ cron: '23 6 * * *' }], kind);
    assert.deepEqual(Object.keys(workflow.on.workflow_dispatch?.inputs ?? {}), ['version'], kind);
    assert.deepEqual(workflow.permissions, { contents: 'read' }, kind);
  }
});

test('the job runs on the forge’s runner under github and on a repo slot under byom, the variable CI_STRATEGY overriding the answer', async () => {
  for (const kind of Object.keys(REPOS))
    for (const strategy of ['github', 'byom']) {
      const { workflow } = await rendered(kind, { ci_strategy: strategy });
      assert.equal(
        workflow.jobs.update?.['runs-on'],
        `\${{ (vars.CI_STRATEGY || '${strategy}') == 'github' && 'ubuntu-latest' || 'ci-repo' }}`,
        `${kind} ${strategy}`,
      );
    }
});

test('the setup step hands the App’s credentials from the forge, and the vault’s token where the repo hands it', async () => {
  for (const kind of Object.keys(REPOS)) {
    const setup = (await rendered(kind)).steps[2];
    assert.equal(setup?.id, 'setup', kind);
    assert.equal(setup?.run, SETUP, kind);
    assert.deepEqual(
      setup?.env,
      {
        GH_CLIENT_ID: '${{ vars.GH_CLIENT_ID }}',
        GH_PRIVATE_KEY: '${{ secrets.GH_PRIVATE_KEY }}',
        OP_SERVICE_ACCOUNT_TOKEN: '${{ secrets.OP_SERVICE_ACCOUNT_TOKEN }}',
      },
      kind,
    );
  }
  // An app repo whose jobs read the vault through a runner host's Connect server does not mention the token.
  const connect = await rendered('an app repo', { ci_strategy: 'byom', ci_service_account: false });
  assert.deepEqual(Object.keys(connect.steps[2]?.env ?? {}), ['GH_CLIENT_ID', 'GH_PRIVATE_KEY']);
  assert.doesNotMatch(connect.text, /OP_SERVICE_ACCOUNT_TOKEN/);
});

test('a repo with a private scope logs the job in to the forge’s package registry, with its own token and a permission to read packages', async () => {
  for (const kind of Object.keys(REPOS)) {
    const without = await rendered(kind);
    assert.equal(without.steps[2]?.run, SETUP, kind);
    assert.equal(without.steps[2]?.env?.GITHUB_TOKEN, undefined, kind);
    const { workflow, steps } = await rendered(kind, { private_packages_scope: '@acme' });
    assert.equal(steps[2]?.run, `${SETUP} --private-packages`, kind);
    assert.equal(steps[2]?.env?.GITHUB_TOKEN, '${{ github.token }}', kind);
    assert.deepEqual(workflow.permissions, { contents: 'read', packages: 'read' }, kind);
  }
});

test('the second checkout is made with the App’s token, so that the push is the App’s; the first has none', async () => {
  for (const kind of Object.keys(REPOS)) {
    const { steps } = await rendered(kind);
    assert.equal(steps[0]?.with?.token, undefined, kind);
    assert.deepEqual(steps[3]?.with, { token: '${{ steps.setup.outputs.app-token }}' }, kind);
  }
});

test('the update step is plx -y update as plx[bot], handed the App’s token, the version named and whether a person started the run', async () => {
  for (const kind of Object.keys(REPOS)) {
    const update = (await rendered(kind)).steps[4];
    assert.equal(update?.run, 'plx -y update', kind);
    assert.deepEqual(
      update?.env,
      {
        GH_TOKEN: '${{ steps.setup.outputs.app-token }}',
        PLX_UPDATE_TO: '${{ inputs.version }}',
        PLX_UPDATE_NOW: "${{ github.event_name == 'workflow_dispatch' }}",
        GIT_AUTHOR_NAME: 'plx[bot]',
        GIT_AUTHOR_EMAIL: 'plx-bot@users.noreply.github.com',
        GIT_COMMITTER_NAME: 'plx[bot]',
        GIT_COMMITTER_EMAIL: 'plx-bot@users.noreply.github.com',
      },
      kind,
    );
  }
});

test('no command of the workflow holds an expression or a $: an input reaches the tool through env:', async () => {
  for (const kind of Object.keys(REPOS))
    for (const answers of [{}, { private_packages_scope: '@acme' }, { ci_strategy: 'byom' }])
      for (const step of (await rendered(kind, answers)).steps)
        if (step.run) assert.doesNotMatch(step.run, /\$/, `${kind}: ${step.run}`);
});

test('mise is set up with a cache on the forge’s runners and none on a slot', async () => {
  for (const kind of Object.keys(REPOS))
    assert.deepEqual(
      (await rendered(kind)).steps[1]?.with,
      { cache: "${{ runner.environment == 'github-hosted' }}" },
      kind,
    );
});

test('it ends in one newline', async () => {
  for (const kind of Object.keys(REPOS)) assert.match((await rendered(kind)).text, /[^\n]\n$/, kind);
});
