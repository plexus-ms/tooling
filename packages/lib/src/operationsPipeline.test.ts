// The workflows of an operations repo, rendered in full (§§ 1, 2 and 6 PLX-Delivery): on_commit and on_pr hold the
// job repo, which runs `test`; deploy.yml holds the job deploy, which deploys every stack of the repo. No machine here
// runs a workflow: this file reads the rendered YAML, actionlint (pipeline.test.ts) checks it, and
// newborns/repo-operations.test.ts runs the steps of a newborn operations repo.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Answers } from '@plexus-ms/cli-template';
import { parse } from 'yaml';
import { pathsOf, renderBundled, textOf } from './testing/bundled.ts';

/** Two environments: one that promotes itself from main, one promoted by hand from the first. */
const DECLARED = { qa: { promotes_from: 'main', auto_promote: true }, live: { promotes_from: 'qa' } };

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

const NAMES = ['on_commit', 'on_pr', 'deploy'] as const;
type Name = (typeof NAMES)[number];

/** The operations repo's three workflows rendered with `answers`, the two environments above declared unless they say otherwise, as text and parsed. */
async function operations(answers: Answers = {}, version?: string): Promise<Record<Name, Rendered>> {
  const result = await renderBundled(
    ['repo-operations'],
    { tenant: 'acme', environments: DECLARED, ...answers },
    version,
  );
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

/**
 * The steps of a job deploy that install what plx deploy runs: Ansible at the major the collection is tested with,
 * which brings community.docker, and the collection plexus.platform at the Plexus version `version`.
 */
const ansibleSteps = (version: string) => [
  "mise use -g python@3.14 uv 'ansible[uvx=true]@15'",
  `ansible-galaxy collection install 'git+https://github.com/plexus-ms/tooling.git#/ansible/platform/,${version}'`,
];
/** Where the collection is installed, and where the verb's Ansible looks. */
const COLLECTIONS = { ANSIBLE_COLLECTIONS_PATH: '${{ runner.temp }}/collections' };
const SHIMS = { MISE_SYSTEM_SHIMS_DIR: '${{ runner.temp }}/mise-system-shims' };

/** A workflow's text without the line that installs the collection, the one line of a tenant's workflow that names plexus-ms/tooling. */
const withoutCollection = (text: string): string =>
  text
    .split('\n')
    .filter(
      (line) =>
        !/ansible-galaxy collection install 'git\+https:\/\/github\.com\/plexus-ms\/tooling\.git#\/ansible\/platform\/,/.test(
          line,
        ),
    )
    .join('\n');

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
      // The action's own cache is for the forge's runners; a slot keeps its own.
      assert.deepEqual(jobs.repo?.steps?.[1]?.with, { cache: "${{ runner.environment == 'github-hosted' }}" }, name);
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
  assert.deepEqual(on_commit.workflow.on, {
    push: { 'branches-ignore': ['env/qa', 'env/live'], 'paths-ignore': ['**/*.md'] },
  });
  assert.deepEqual(on_pr.workflow.on, { pull_request: { 'paths-ignore': ['**/*.md'] } });
  for (const { workflow } of [on_commit, on_pr]) {
    assert.deepEqual(workflow.permissions, { contents: 'read' });
    assert.equal(workflow.concurrency?.['cancel-in-progress'], true);
  }
  assert.equal(on_commit.workflow.concurrency?.group, 'on_commit-${{ github.ref }}');
  assert.equal(on_pr.workflow.concurrency?.group, 'on_pr-${{ github.ref }}');
});

test('deploy.yml holds one job and no matrix, and runs on a delivery slot under byom', async () => {
  for (const ci_strategy of ['github', 'byom']) {
    const { workflow } = (await operations({ ci_strategy })).deploy;
    assert.deepEqual(Object.keys(workflow.jobs), ['deploy']);
    const job = workflow.jobs.deploy;
    assert.equal(job?.uses, undefined);
    assert.equal(job?.needs, undefined);
    assert.equal(job?.strategy, undefined);
    assert.equal(job?.['runs-on'], runner(ci_strategy, 'ci-delivery'));
  }
});

test('deploy.yml runs on a push to the branch of each declared environment, listed by name, and can be started by hand', async () => {
  const { workflow } = (await operations()).deploy;
  assert.deepEqual(Object.keys(workflow.on), ['push', 'workflow_dispatch']);
  // No paths filter: a promotion that creates the branch at a known commit pushes no files and would start nothing.
  assert.deepEqual(workflow.on.push, { branches: ['env/qa', 'env/live'] });
  assert.deepEqual(workflow.permissions, { contents: 'read' });
  assert.equal(workflow.jobs.deploy?.permissions, undefined);
});

/** The version the render of the next tests is at. */
const VERSION = '7.8.9';

/** The repository secrets of a deploy: the key it reaches the hosts with, and the read-only token of the vault of the stacks' secrets. */
const DEPLOY_KEY = '${{ secrets.DEPLOY_SSH_KEY }}';
const DEPLOY_TOKEN = '${{ secrets.DEPLOY_VAULT_TOKEN }}';
/** The verb of the job deploy: the Connect server of a slot reads another vault, so the verb's `op` never sees it. */
const VERB = 'env -u OP_CONNECT_HOST -u OP_CONNECT_TOKEN plx deploy';

test('setup of the job deploy follows the checkout, runs in its root, and is handed the deploy key and, to join the overlay, the CI vault’s token; the verb alone holds the deploy token', async () => {
  for (const ci_overlay of ['none', 'netbird']) {
    const { workflow } = (await operations({ ci_overlay })).deploy;
    const steps = workflow.jobs.deploy?.steps ?? [];
    assert.match(steps[0]?.uses ?? '', /^actions\/checkout@/);
    const setup = steps.find((step) => step.id === 'setup');
    assert.equal(setup?.['working-directory'], undefined);
    assert.deepEqual(setup?.env, {
      GITHUB_TOKEN: '${{ github.token }}',
      DEPLOY_SSH_KEY: DEPLOY_KEY,
      ...(ci_overlay === 'netbird' ? { OP_SERVICE_ACCOUNT_TOKEN: '${{ secrets.OP_SERVICE_ACCOUNT_TOKEN }}' } : {}),
    });
    for (const step of steps)
      if (step !== setup)
        assert.equal(step.env?.OP_SERVICE_ACCOUNT_TOKEN, step.run === VERB ? DEPLOY_TOKEN : undefined, what(step));
  }
  assert.equal(
    (await operations()).on_commit.text.includes('OP_SERVICE_ACCOUNT_TOKEN'),
    false,
    'the test job reads no vault',
  );
});

test('the job deploy is the checkout, mise without an install, the install of plx and plx-ci, setup, Ansible, and the verb', async () => {
  for (const answers of SHAPES) {
    const result = await renderBundled(
      ['repo-operations'],
      { tenant: 'acme', environments: DECLARED, ...answers },
      VERSION,
    );
    const deploy = (parse(textOf(result, '.github/workflows/deploy.yml')) as Workflow).jobs.deploy;
    const leave = answers.ci_overlay === 'netbird' ? ['sudo netbird down || true'] : [];
    const tool = (name: string) => `'npm:@plexus-ms/${name}[allow_low_downloads=true]@${VERSION}'`;
    assert.deepEqual(
      stepsOf(deploy),
      [
        'actions/checkout',
        'jdx/mise-action',
        `mise use -g node@24 ${tool('cli')} ${tool('cli-ci')}`,
        `plx-ci setup deploy --overlay ${answers.ci_overlay}`,
        ...ansibleSteps(VERSION),
        VERB,
        ...leave,
      ],
      JSON.stringify(answers),
    );
    assert.equal(deploy?.steps?.[3]?.id, 'setup');
    for (const i of [4, 5]) assert.equal(deploy?.steps?.[i]?.['working-directory'], '${{ runner.temp }}');
    assert.deepEqual([deploy?.steps?.[4]?.env, deploy?.steps?.[5]?.env], [SHIMS, COLLECTIONS]);
    // The input reaches the tool through the environment, where plx reads it by its value: a push has none.
    assert.deepEqual(deploy?.steps?.[6]?.env, {
      ...COLLECTIONS,
      PLX_DRY_RUN: '${{ inputs.dry_run }}',
      OP_SERVICE_ACCOUNT_TOKEN: DEPLOY_TOKEN,
    });
  }
});

test('the job deploy reads no mise.toml of the repo and installs plx outside the checkout, as the job deploy of an app repo does', async () => {
  const result = await renderBundled(['repo-operations'], { tenant: 'acme', environments: DECLARED }, VERSION);
  const deploy = (parse(textOf(result, '.github/workflows/deploy.yml')) as Workflow).jobs.deploy;
  assert.deepEqual(deploy?.env, { MISE_IGNORED_CONFIG_PATHS: '${{ github.workspace }}' });
  assert.equal(deploy?.steps?.[1]?.uses, 'jdx/mise-action@7e2b3c3d1450331892809a84e22e30e3f52c1e92');
  assert.deepEqual(deploy?.steps?.[1]?.with, { install: false, cache: false, export_path: false });
  assert.equal(deploy?.steps?.[2]?.['working-directory'], '${{ runner.temp }}');
  assert.deepEqual(deploy?.steps?.[2]?.env, { MISE_SYSTEM_SHIMS_DIR: '${{ runner.temp }}/mise-system-shims' });
  // The node of the repo's own mise.toml, which is where the plx install gets its npm from.
  const node = /^node = "([^"]+)"$/m.exec(textOf(result, 'mise.toml'))?.[1];
  assert.match(deploy?.steps?.[2]?.run ?? '', new RegExp(`^mise use -g node@${node} `));
});

test('the deploy is never cancelled and is queued per branch: one run at a time, the newest waiting', async () => {
  const { workflow } = (await operations()).deploy;
  assert.equal(workflow.concurrency, undefined);
  assert.deepEqual(workflow.jobs.deploy?.concurrency, {
    group: 'deploy-${{ github.ref }}',
    'cancel-in-progress': false,
  });
});

test('an operations repo that declares no environment has no deploy.yml and no promotion: on_commit runs on every branch', async () => {
  const result = await renderBundled(['repo-operations'], { tenant: 'acme' });
  assert.deepEqual(result.errors, []);
  const workflows = pathsOf(result).filter((path) => path.startsWith('.github/workflows/'));
  assert.deepEqual(workflows, ['.github/workflows/on_commit.yml', '.github/workflows/on_pr.yml']);
  const on_commit = parse(textOf(result, '.github/workflows/on_commit.yml')) as Workflow;
  assert.deepEqual(on_commit.on, { push: { branches: ['**'], 'paths-ignore': ['**/*.md'] } });
});

test('an environment of an operations repo that promotes itself has the app repo’s promotion workflow, after a green run of on_commit or deploy', async () => {
  const ops = await renderBundled(['repo-operations'], { tenant: 'acme', environments: DECLARED });
  const app = await renderBundled(['repo-turbo'], { tenant: 'acme', environments: DECLARED });
  const path = '.github/workflows/promote-qa.yml';
  assert.deepEqual(
    pathsOf(ops).filter((p) => p.startsWith('.github/workflows/promote')),
    [path],
  );
  const workflow = parse(textOf(ops, path)) as Workflow;
  assert.deepEqual(workflow.on, {
    workflow_run: { workflows: ['on_commit', 'deploy'], types: ['completed'], branches: ['main'] },
  });
  assert.equal(
    textOf(ops, path),
    textOf(app, path)
      .replace('workflows: [on_commit, on_push]', 'workflows: [on_commit, deploy]')
      .replace('templates/repo-turbo', 'templates/repo-operations')
      .replace('so that on_push runs there', 'so that deploy runs there'),
  );
});

test('no workflow of an operations repo but the housekeeping’s names plexus-ms/tooling, but to install the collection, and only deploy.yml names a Plexus version', async () => {
  for (const answers of SHAPES)
    for (const housekeeping of [false, true]) {
      const result = await renderBundled(
        ['repo-operations'],
        { tenant: 'acme', environments: DECLARED, ...answers, housekeeping },
        VERSION,
      );
      const workflows = pathsOf(result).filter((path) => path.startsWith('.github/workflows/'));
      assert.deepEqual(
        workflows,
        [
          '.github/workflows/deploy.yml',
          ...(housekeeping ? ['.github/workflows/housekeeping.yml'] : []),
          '.github/workflows/on_commit.yml',
          '.github/workflows/on_pr.yml',
          '.github/workflows/promote-qa.yml',
        ],
        JSON.stringify(answers),
      );
      for (const path of workflows) {
        const text = textOf(result, path);
        if (path.endsWith('housekeeping.yml')) continue;
        assert.doesNotMatch(withoutCollection(text), /plexus-ms\/tooling/, path);
        assert.equal(text.includes(VERSION), path.endsWith('deploy.yml'), path);
      }
    }
});

test('a job that may join the overlay leaves it last, and a repo with no overlay has no step for it', async () => {
  const leave = { if: "${{ always() && steps.setup.outputs.joined == 'true' }}", run: 'sudo netbird down || true' };
  assert.deepEqual((await operations({ ci_overlay: 'netbird' })).deploy.workflow.jobs.deploy?.steps?.at(-1), leave);
  const none = await operations({ ci_overlay: 'none' });
  for (const name of NAMES) assert.doesNotMatch(none[name].text, /netbird/, name);
});

test('started by hand, deploy.yml can be run dry: one boolean input, off by default, which the verb reads as PLX_DRY_RUN', async () => {
  const { workflow } = (await operations()).deploy;
  assert.deepEqual(workflow.on.workflow_dispatch, {
    inputs: {
      dry_run: {
        description: 'Run each stack’s playbook in check mode, which changes no host',
        type: 'boolean',
        default: false,
      },
    },
  });
});

test('a step of an operations repo’s workflows is one command or one pinned action, and the only expressions are the few the runner and the job give', async () => {
  const allowed = (ci_strategy: string) =>
    new Set([
      runner(ci_strategy, 'ci-repo'),
      runner(ci_strategy, 'ci-delivery'),
      "${{ runner.environment == 'github-hosted' }}",
      '${{ github.ref }}',
      '${{ github.workspace }}',
      '${{ runner.temp }}',
      '${{ github.token }}',
      '${{ secrets.OP_SERVICE_ACCOUNT_TOKEN }}',
      DEPLOY_KEY,
      DEPLOY_TOKEN,
      '${{ inputs.dry_run }}',
      "${{ always() && steps.setup.outputs.joined == 'true' }}",
    ]);
  for (const answers of SHAPES) {
    const workflows = await operations(answers);
    for (const name of NAMES) {
      for (const [expression] of workflows[name].text.matchAll(/\$\{\{.*?\}\}/g))
        assert.ok(allowed(String(answers.ci_strategy)).has(expression), `${name}: ${expression}`);
      for (const job of Object.values(workflows[name].workflow.jobs))
        for (const step of job.steps ?? [])
          if (step.run && step.run !== 'sudo netbird down || true')
            assert.doesNotMatch(step.run, /[\n;|&$`<>]/, `${name}: ${step.run}`);
    }
  }
});

test('the job deploy starts as an app repo’s does: the same env, checkout, mise step and install step', async () => {
  const app = await renderBundled(['repo-turbo'], { tenant: 'acme', environments: DECLARED });
  const push = (parse(textOf(app, '.github/workflows/on_push.yml')) as Workflow).jobs.deploy;
  const mine = (await operations()).deploy.workflow.jobs.deploy;
  assert.deepEqual(mine?.env, push?.env);
  assert.deepEqual(mine?.steps?.slice(0, 3), push?.steps?.slice(0, 3));
});

test('the header of deploy.yml names the push to an environment’s branch and the start by hand, and no environment', async () => {
  const { text } = (await operations()).deploy;
  assert.match(
    text,
    /^# On a push to the branch of an environment the repo declares, .*started by hand on one, where it can be run dry/m,
  );
  assert.doesNotMatch(text, /production|staging/);
});
