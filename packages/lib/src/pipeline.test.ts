// The pipeline of a repo from repo-turbo as its workflows run it (§§ 1 and 2
// PLX-Delivery): an app repo's three workflows, rendered in full, each with the
// job repo, the repo's verbs in one checkout, and on a push to an environment
// branch the job deploy after it; and this repo's own test.yml, in full. No
// machine here runs a workflow: actionlint checks every rendered workflow, and
// newborns/pipeline.test.ts runs a newborn app repo through the steps of its
// job repo as its on_push.yml lists them.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { type Answers, readTree } from '@plexus-ms/cli-template';
import { parse } from 'yaml';
import { templatesRoot } from './templatesRoot.ts';
import { CURRENT } from './testing/before.ts';
import { pathsOf, renderAt, renderBundled, textOf } from './testing/bundled.ts';
import { CHOICES, distinct } from './testing/shapes.ts';

const WORKFLOWS = join(import.meta.dirname, '..', '..', '..', '.github', 'workflows');

interface Step {
  id?: string;
  name?: string;
  uses?: string;
  if?: string;
  run?: string;
  with?: Record<string, unknown>;
  env?: Record<string, string>;
  'continue-on-error'?: unknown;
}
interface Job {
  uses?: string;
  needs?: string | string[];
  if?: string;
  with?: Record<string, unknown>;
  secrets?: unknown;
  env?: Record<string, string>;
  'runs-on'?: string;
  concurrency?: { group: string; 'cancel-in-progress': boolean };
  permissions?: Record<string, string>;
  steps?: Step[];
}
interface Workflow {
  on: Record<string, Record<string, unknown> | null>;
  permissions?: Record<string, string>;
  concurrency?: { group: string; 'cancel-in-progress': boolean };
  env?: Record<string, string>;
  jobs: Record<string, Job>;
}

/** The three workflows of an app repo. */
const APP = ['on_commit', 'on_pr', 'on_push'] as const;
type AppWorkflow = (typeof APP)[number];
type Rendered = { text: string; workflow: Workflow };

/**
 * Two environments as a repo declares them: one that promotes itself from main, one promoted by hand from the first.
 * No name has a meaning to a tool, so the tests use names a tool could not know.
 */
const DECLARED = { qa: { promotes_from: 'main', auto_promote: true }, live: { promotes_from: 'qa' } };

/** An app repo's three workflows rendered with `answers`, the two environments above declared unless they say otherwise, as text and parsed. */
async function appRepo(answers: Answers = {}): Promise<Record<AppWorkflow, Rendered>> {
  const result = await renderBundled(['repo-turbo'], { tenant: 'acme', environments: DECLARED, ...answers });
  assert.deepEqual(result.errors, []);
  const of = (name: AppWorkflow): Rendered => {
    const text = textOf(result, `.github/workflows/${name}.yml`);
    return { text, workflow: parse(text) as Workflow };
  };
  return { on_commit: of('on_commit'), on_pr: of('on_pr'), on_push: of('on_push') };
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

const needsOf = (job: Job | undefined): string[] => [job?.needs ?? []].flat();

/** The runner a job asks for: the forge's under `github`, the slot of `label` under `byom`. */
const runner = (strategy: string, label: string) =>
  `\${{ (vars.CI_STRATEGY || '${strategy}') == 'github' && 'ubuntu-latest' || '${label}' }}`;

const STRATEGIES = ['github', 'byom'];

/** Each strategy with each answer of ci_service_account. */
const SHAPES: Answers[] = STRATEGIES.flatMap((ci_strategy) =>
  [true, false].map((ci_service_account) => ({ ci_strategy, ci_service_account })),
);

const SETUP = 'plx-ci setup repo --overlay none';
const REPO: Record<AppWorkflow, string[]> = {
  on_commit: ['actions/checkout', 'jdx/mise-action', SETUP, 'mise run test'],
  on_pr: [
    'actions/checkout',
    'jdx/mise-action',
    SETUP,
    'mise run test',
    'mise run build',
    'mise run e2e',
    'actions/upload-artifact',
  ],
  on_push: [
    'actions/checkout',
    'jdx/mise-action',
    SETUP,
    'mise run test',
    'mise run build',
    'mise run e2e',
    'actions/upload-artifact',
    'mise run publish',
  ],
};

test('an app repo’s three workflows each hold the job repo in full: checkout, mise, setup, then the verbs in their order', async () => {
  for (const answers of SHAPES) {
    const workflows = await appRepo(answers);
    for (const name of APP) {
      const { jobs } = workflows[name].workflow;
      assert.deepEqual(Object.keys(jobs), name === 'on_push' ? ['repo', 'deploy'] : ['repo'], name);
      assert.equal(jobs.repo?.uses, undefined, name);
      assert.deepEqual(stepsOf(jobs.repo), REPO[name], `${name} ${JSON.stringify(answers)}`);
      assert.equal(jobs.repo?.steps?.[2]?.id, 'setup', name);
    }
  }
});

/** The one secret of a deploy: the token of the CI vault's service account, which holds the deploy key. */
const DEPLOY_TOKEN = '${{ secrets.OP_SERVICE_ACCOUNT_TOKEN }}';
const VERB = 'plx deploy';

test('on_push deploys after the job repo, in a job of its own: checkout, mise, setup, Ansible, plx deploy, and no other repo is checked out', async () => {
  for (const answers of SHAPES) {
    const deploy = (await appRepo(answers)).on_push.workflow.jobs.deploy;
    assert.deepEqual(needsOf(deploy), ['repo']);
    assert.deepEqual(stepsOf(deploy), [
      'actions/checkout',
      'jdx/mise-action',
      `mise use -g node@24 'npm:@plexus-ms/cli[allow_low_downloads=true]@${CURRENT}' 'npm:@plexus-ms/cli-ci[allow_low_downloads=true]@${CURRENT}'`,
      'plx-ci setup deploy --overlay none',
      ...ansibleSteps(CURRENT),
      VERB,
    ]);
    // Ansible is installed outside the checkout, as plx is, and the collection where the verb's Ansible looks.
    const [plx, ansible, collection, verb] = [2, 4, 5, 6].map((i) => deploy?.steps?.[i]);
    for (const step of [plx, ansible, collection]) assert.equal(step?.['working-directory'], '${{ runner.temp }}');
    assert.deepEqual(
      [plx?.env, ansible?.env, collection?.env, verb?.env],
      [
        SHIMS,
        SHIMS,
        COLLECTIONS,
        answers.ci_service_account ? { ...COLLECTIONS, OP_SERVICE_ACCOUNT_TOKEN: DEPLOY_TOKEN } : COLLECTIONS,
      ],
    );
    assert.equal(deploy?.steps?.[3]?.id, 'setup');
    assert.equal((deploy?.steps ?? []).filter((s) => s.uses?.startsWith('actions/checkout')).length, 1);
    assert.doesNotMatch(JSON.stringify(deploy), /operations/);
  }
});

test('the job deploy is handed the CI vault’s token and no other secret: to setup, which reads the deploy key, and to the verb', async () => {
  for (const ci_service_account of [true, false])
    for (const ci_overlay of ['none', 'netbird']) {
      const text = (await appRepo({ ci_service_account, ci_overlay })).on_push;
      const deploy = text.workflow.jobs.deploy;
      const token = ci_service_account ? DEPLOY_TOKEN : undefined;
      for (const step of deploy?.steps ?? [])
        if (step.id === 'setup' || step.run === VERB)
          assert.equal(
            step.env?.OP_SERVICE_ACCOUNT_TOKEN,
            token,
            JSON.stringify({ ci_service_account, what: what(step) }),
          );
        else assert.equal(step.env?.OP_SERVICE_ACCOUNT_TOKEN, undefined, what(step));
      // No secret of the job but the one token.
      const secrets = new Set([...JSON.stringify(deploy).matchAll(/secrets\.(\w+)/g)].map((m) => m[1]));
      assert.deepEqual(
        [...secrets],
        ci_service_account ? ['OP_SERVICE_ACCOUNT_TOKEN'] : [],
        JSON.stringify({ ci_service_account }),
      );
    }
});

test('the job repo asks for a repo slot under byom and the job deploy for a delivery slot, both for the forge’s runner under github', async () => {
  for (const ci_strategy of STRATEGIES) {
    const workflows = await appRepo({ ci_strategy });
    for (const name of APP)
      assert.equal(workflows[name].workflow.jobs.repo?.['runs-on'], runner(ci_strategy, 'ci-repo'), name);
    assert.equal(workflows.on_push.workflow.jobs.deploy?.['runs-on'], runner(ci_strategy, 'ci-delivery'));
  }
});

test('the mise step is the action pinned by the template, with its cache on the forge’s runners alone', async () => {
  const workflows = await appRepo();
  for (const name of APP)
    for (const job of Object.values(workflows[name].workflow.jobs)) {
      const mise = job.steps?.[1];
      assert.equal(mise?.uses, 'jdx/mise-action@7e2b3c3d1450331892809a84e22e30e3f52c1e92', name);
      assert.equal(mise?.if, undefined, name);
      // The job repo installs the repo's whole mise.toml; the job deploy's step is the next test's.
      if (job !== workflows[name].workflow.jobs.deploy) {
        assert.deepEqual(mise?.with, { cache: "${{ runner.environment == 'github-hosted' }}" }, name);
        assert.equal(mise?.env, undefined, name);
      }
    }
});

/** The version the render of this test is at: the Plexus version of the templates, which only the job deploy names. */
const VERSION = '7.8.9';

test('the job deploy reads no mise.toml of the repo: its config paths are ignored and its tools are given by version in one step', async () => {
  for (const answers of SHAPES) {
    const result = await renderBundled(['repo-turbo'], { tenant: 'acme', environments: DECLARED, ...answers }, VERSION);
    assert.deepEqual(result.errors, []);
    const deploy = (parse(textOf(result, '.github/workflows/on_push.yml')) as Workflow).jobs.deploy;
    // Job-level, so that every step of the job, the later ones through mise's shims too, ignores the checkout's config.
    assert.deepEqual(deploy?.env, { MISE_IGNORED_CONFIG_PATHS: '${{ github.workspace }}' });
    // The action sets mise up and installs nothing: what it would install is read from the repo's config.
    assert.equal(deploy?.steps?.[1]?.uses, 'jdx/mise-action@7e2b3c3d1450331892809a84e22e30e3f52c1e92');
    assert.deepEqual(deploy?.steps?.[1]?.with, { install: false, cache: false, export_path: false });
    assert.equal(deploy?.steps?.[1]?.env, undefined);
    // node at the version the repo's own mise.toml gets from the same variable, plx and plx-ci at the Plexus version.
    const node = /^node = "([^"]+)"$/m.exec(textOf(result, 'mise.toml'))?.[1];
    assert.ok(node, 'mise.toml pins node');
    const tool = (name: string) => `'npm:@plexus-ms/${name}[allow_low_downloads=true]@${VERSION}'`;
    assert.equal(deploy?.steps?.[2]?.['working-directory'], '${{ runner.temp }}');
    assert.equal(deploy?.steps?.[2]?.run, `mise use -g node@${node} ${tool('cli')} ${tool('cli-ci')}`);
    // On a slot mise finds the image's plx-ci at this version and rebuilds the image's shims, which only root can
    // write: the step's are written into its own temp directory.
    assert.deepEqual(deploy?.steps?.[2]?.env, { MISE_SYSTEM_SHIMS_DIR: '${{ runner.temp }}/mise-system-shims' });
    assert.deepEqual(
      stepsOf(deploy)
        .slice(0, 3)
        .map((step) => step.split(' ').slice(0, 2).join(' ')),
      ['actions/checkout', 'jdx/mise-action', 'mise use'],
    );
    // Neither the switches that covered hooks and [env] alone, nor the monorepo input, have a use left.
    for (const step of deploy?.steps ?? []) assert.doesNotMatch(JSON.stringify(step), /MISE_NO_|monorepo/);
  }
});

test('the Plexus version is named in the job deploy of on_push and in no other workflow of an app repo', async () => {
  const result = await renderBundled(
    ['repo-turbo'],
    { tenant: 'acme', ci_strategy: 'byom', environments: DECLARED },
    VERSION,
  );
  for (const name of ['on_commit', 'on_pr', 'promote-qa'] as const)
    assert.ok(!textOf(result, `.github/workflows/${name}.yml`).includes(VERSION), name);
  const push = textOf(result, '.github/workflows/on_push.yml');
  assert.equal(push.split(VERSION).length - 1, 3, 'plx and plx-ci, in one line, and the collection');
  assert.doesNotMatch(withoutCollection(push), /plexus-ms\/tooling/);
});

test('setup alone is handed the service account token where the repo answers ci_service_account, and no workflow mentions it where it does not', async () => {
  for (const ci_strategy of STRATEGIES) {
    const handed = await appRepo({ ci_strategy, ci_service_account: true });
    for (const name of APP)
      for (const job of Object.values(handed[name].workflow.jobs))
        for (const step of job.steps ?? []) {
          const token = step.env?.OP_SERVICE_ACCOUNT_TOKEN;
          if (step.id === 'setup' && job === handed[name].workflow.jobs.repo)
            assert.equal(token, '${{ secrets.OP_SERVICE_ACCOUNT_TOKEN }}', name);
          else if (step.run === VERB || step.id === 'setup') assert.equal(token, DEPLOY_TOKEN, name);
          else assert.equal(token, undefined, `${name}: ${what(step)}`);
        }
    const unhanded = await appRepo({ ci_strategy, ci_service_account: false });
    for (const name of APP) assert.doesNotMatch(unhanded[name].text, /service.account|OP_SERVICE/i, name);
  }
});

test('every setup is handed the job’s own token, for the forge’s registries: the job deploy’s reads the digests with it', async () => {
  const workflows = await appRepo();
  for (const name of APP)
    assert.equal(workflows[name].workflow.jobs.repo?.steps?.[2]?.env?.GITHUB_TOKEN, '${{ github.token }}', name);
  assert.equal(workflows.on_push.workflow.jobs.deploy?.steps?.[3]?.env?.GITHUB_TOKEN, '${{ github.token }}');
});

test('the server-actions key reaches the build and publish steps alone, from the setup step’s output', async () => {
  const expected: Record<AppWorkflow, string[]> = {
    on_commit: [],
    on_pr: ['mise run build'],
    on_push: ['mise run build', 'mise run publish'],
  };
  for (const answers of SHAPES) {
    const workflows = await appRepo(answers);
    for (const name of APP) {
      const { workflow } = workflows[name];
      assert.equal(workflow.env, undefined, name);
      const keyed: string[] = [];
      for (const job of Object.values(workflow.jobs)) {
        // The one job-level environment is the job deploy's ignoring of the repo's mise config, which holds no key.
        assert.equal(
          Object.keys(job.env ?? {}).join(),
          job === workflow.jobs.deploy ? 'MISE_IGNORED_CONFIG_PATHS' : '',
          name,
        );
        for (const step of job.steps ?? []) {
          if (!JSON.stringify(step.env ?? {}).includes('SERVER_ACTIONS')) continue;
          assert.deepEqual(step.env, {
            NEXT_SERVER_ACTIONS_ENCRYPTION_KEY: '${{ steps.setup.outputs.server-actions-key }}',
          });
          keyed.push(what(step));
        }
      }
      assert.deepEqual(keyed, expected[name], name);
    }
  }
  // Publish replays the build from the cache, and builds where it has none: that build needs the key as well.
  assert.match(
    (await appRepo()).on_push.text,
    /^ {6}# The publish run builds where the cache has no build, and that build needs the key\.\n {6}- env:\n {10}NEXT_SERVER_ACTIONS_ENCRYPTION_KEY: .*\n {8}run: mise run publish$/m,
  );
});

test('a newer push to the same ref cancels the job repo in all three workflows; deploy is queued per branch and never cancelled', async () => {
  const { on_commit, on_pr, on_push } = await appRepo();
  for (const { workflow } of [on_commit, on_pr]) {
    assert.equal(workflow.concurrency?.['cancel-in-progress'], true);
    assert.match(workflow.concurrency?.group ?? '', /\$\{\{ github\.ref \}\}$/);
  }
  // In on_push the job deploy must not be cancelled with the run, so each job has a group of its own.
  assert.equal(on_push.workflow.concurrency, undefined);
  const { repo, deploy } = on_push.workflow.jobs;
  assert.equal(repo?.concurrency?.['cancel-in-progress'], true);
  assert.match(repo?.concurrency?.group ?? '', /\$\{\{ github\.ref \}\}$/);
  assert.equal(deploy?.concurrency?.['cancel-in-progress'], false);
  assert.match(deploy?.concurrency?.group ?? '', /\$\{\{ github\.ref \}\}$/);
  assert.notEqual(deploy?.concurrency?.group, repo?.concurrency?.group);
});

test('on_pr starts no run for a change to nothing but Markdown; on_commit and on_push have no filter, so that every push has a run to promote from', async () => {
  const { on_commit, on_pr, on_push } = await appRepo();
  assert.deepEqual(on_commit.workflow.on, {
    push: { 'branches-ignore': ['env/qa', 'env/live'] },
  });
  assert.deepEqual(on_pr.workflow.on, { pull_request: { 'paths-ignore': ['**/*.md'] } });
  assert.deepEqual(on_push.workflow.on, { push: { branches: ['env/qa', 'env/live'] }, workflow_dispatch: null });
});

test('on_push runs on a push to the branch of each declared environment, listed by name, and on no other; on_commit on every other branch, main among them', async () => {
  const three = {
    staging: { promotes_from: 'main' },
    production: { promotes_from: 'staging' },
    demo: { promotes_from: 'main', auto_promote: true },
  };
  const { on_commit, on_push } = await appRepo({ environments: three });
  const branches = ['env/staging', 'env/production', 'env/demo'];
  assert.deepEqual(on_push.workflow.on.push, { branches });
  assert.deepEqual(on_commit.workflow.on.push?.['branches-ignore'], branches);
  assert.match(on_push.text, /^# On a push to the branch of an environment the repo declares, and on no other, /m);
});

test('a repo that declares no environment, or whose declaration is invalid, has no on_push and no promotion: on_commit runs on every branch', async () => {
  for (const environments of [{}, { qa: { promotes_from: 'nowhere' } }]) {
    const result = await renderBundled(['repo-turbo'], { tenant: 'acme', environments });
    assert.deepEqual(result.errors, []);
    const workflows = pathsOf(result).filter((path) => path.startsWith('.github/workflows/'));
    assert.deepEqual(workflows, ['.github/workflows/on_commit.yml', '.github/workflows/on_pr.yml']);
    const on_commit = parse(textOf(result, '.github/workflows/on_commit.yml')) as Workflow;
    assert.deepEqual(on_commit.on, { push: { branches: ['**'] } });
    for (const path of workflows) assert.doesNotMatch(textOf(result, path), /env\//, path);
  }
});

test('the job repo of on_push checks out the whole history with its tags, which the version of its images needs; on_commit and on_pr check out the commit', async () => {
  const { on_commit, on_pr, on_push } = await appRepo();
  assert.deepEqual(on_push.workflow.jobs.repo?.steps?.[0]?.with, { 'fetch-depth': 0 });
  for (const { workflow } of [on_commit, on_pr]) assert.equal(workflow.jobs.repo?.steps?.[0]?.with, undefined);
});

/** The promotion workflows an app repo renders with `environments`, by path, as text and parsed. */
async function promotions(environments: unknown, answers: Answers = {}): Promise<Map<string, Rendered>> {
  const result = await renderBundled(['repo-turbo'], { tenant: 'acme', environments, ...answers });
  assert.deepEqual(result.errors, []);
  return new Map(
    pathsOf(result)
      .filter((path) => path.startsWith('.github/workflows/promote'))
      .map((path) => {
        const text = textOf(result, path);
        return [path, { text, workflow: parse(text) as Workflow }];
      }),
  );
}

/** The App's credentials, which setup takes from the forge where the repo holds them. */
const APP_CREDENTIALS = { GH_CLIENT_ID: '${{ vars.GH_CLIENT_ID }}', GH_PRIVATE_KEY: '${{ secrets.GH_PRIVATE_KEY }}' };

test('an environment that promotes itself from main has a workflow that, after a green run of on_commit on main, fast-forwards its branch with plx promote, pushed as the App', async () => {
  for (const answers of SHAPES) {
    const found = await promotions(DECLARED, answers);
    assert.deepEqual([...found.keys()], ['.github/workflows/promote-qa.yml'], JSON.stringify(answers));
    const { workflow } = found.get('.github/workflows/promote-qa.yml') as Rendered;
    assert.deepEqual(workflow.on, {
      workflow_run: { workflows: ['on_commit', 'on_push'], types: ['completed'], branches: ['main'] },
    });
    assert.deepEqual(workflow.permissions, { contents: 'read' });
    assert.deepEqual(Object.keys(workflow.jobs), ['promote']);
    const job = workflow.jobs.promote;
    assert.equal(job?.if, "${{ github.event.workflow_run.conclusion == 'success' }}");
    assert.equal(job?.['runs-on'], runner(String(answers.ci_strategy), 'ci-repo'));
    assert.deepEqual(job?.concurrency, { group: 'promote-qa', 'cancel-in-progress': false });
    assert.deepEqual(stepsOf(job), [
      'actions/checkout',
      'jdx/mise-action',
      'plx-ci setup promote qa',
      'actions/checkout',
      'plx -y promote qa',
    ]);
    const [, , setup, checkout] = job?.steps ?? [];
    assert.equal(setup?.id, 'setup');
    assert.deepEqual(setup?.env, {
      // The commit of the run the job follows, which setup compares with the head of the source.
      FOLLOWED_COMMIT: '${{ github.event.workflow_run.head_sha }}',
      ...APP_CREDENTIALS,
      ...(answers.ci_service_account ? { OP_SERVICE_ACCOUNT_TOKEN: '${{ secrets.OP_SERVICE_ACCOUNT_TOKEN }}' } : {}),
    });
    // The promotion pushes with the App's token, persisted by the second checkout, so that the push starts on_push on
    // the environment's branch; plx promote needs the whole history to tell a fast-forward.
    assert.deepEqual(checkout?.with, { 'fetch-depth': 0, token: '${{ steps.setup.outputs.app-token }}' });
  }
});

test('an environment that promotes itself from another environment renders the same workflow, after a green run on that environment’s branch', async () => {
  const qa = (await promotions(DECLARED)).get('.github/workflows/promote-qa.yml') as Rendered;
  const found = await promotions({ qa: { promotes_from: 'main' }, live: { promotes_from: 'qa', auto_promote: true } });
  assert.deepEqual([...found.keys()], ['.github/workflows/promote-live.yml']);
  const live = found.get('.github/workflows/promote-live.yml') as Rendered;
  assert.deepEqual(live.workflow.on.workflow_run?.branches, ['env/qa']);
  assert.equal(
    live.text,
    qa.text
      .replaceAll('branches: [main]', 'branches: [env/qa]')
      .replaceAll('promote-qa', 'promote-live')
      .replaceAll('promote qa', 'promote live')
      .replaceAll('env/qa to the head of main', 'env/live to the head of env/qa')
      .replaceAll('on main, the branch qa promotes from', 'on env/qa, the branch live promotes from'),
  );
});

test('two environments that promote themselves have a workflow each, and one promoted by hand has none', async () => {
  const found = await promotions({
    qa: { promotes_from: 'main', auto_promote: true },
    live: { promotes_from: 'qa', auto_promote: true },
    demo: { promotes_from: 'main', auto_promote: false },
  });
  assert.deepEqual([...found.keys()], ['.github/workflows/promote-live.yml', '.github/workflows/promote-qa.yml']);
});

test('a step of a promotion workflow is one command, and its only expressions are the runner, the cache of mise, the App’s credentials and token, the vault’s token, and the run’s conclusion and commit', async () => {
  for (const ci_strategy of STRATEGIES) {
    const allowed = new Set([
      runner(ci_strategy, 'ci-repo'),
      "${{ runner.environment == 'github-hosted' }}",
      "${{ github.event.workflow_run.conclusion == 'success' }}",
      '${{ github.event.workflow_run.head_sha }}',
      APP_CREDENTIALS.GH_CLIENT_ID,
      APP_CREDENTIALS.GH_PRIVATE_KEY,
      '${{ secrets.OP_SERVICE_ACCOUNT_TOKEN }}',
      '${{ steps.setup.outputs.app-token }}',
    ]);
    for (const [path, { text, workflow }] of await promotions(DECLARED, { ci_strategy })) {
      for (const expression of expressions(text)) assert.ok(allowed.has(expression), `${path}: ${expression}`);
      for (const step of workflow.jobs.promote?.steps ?? [])
        if (step.run) assert.doesNotMatch(step.run, /[\n;|&$`<>]/, `${path}: ${step.run}`);
    }
  }
});

test('no workflow a template renders holds a condition on an environment’s name or branch', () => {
  // The names of every declaration the workflows are rendered with, their branches, and what names a run's branch.
  const names = [CHOICES['repo-turbo'], CHOICES['repo-operations']].flatMap((choices) =>
    (choices.environments ?? []).flatMap((environments) => Object.keys(environments as object)),
  );
  assert.ok(names.length > 0, 'the workflows are rendered with environments declared');
  const named = new RegExp([...new Set(names), 'env/', 'head_branch', 'github\\.ref'].join('|'));
  for (const { path, text } of renderedWorkflows())
    for (const [, condition = ''] of text.matchAll(/^\s*(?:- )?if: (.*)$/gm))
      assert.doesNotMatch(condition, named, `${path}: ${condition}`);
});

test('the job repo of on_push writes packages, the job deploy reads them, and nothing else of an app repo writes anything', async () => {
  for (const private_packages_scope of ['', '@acme']) {
    const { on_commit, on_pr, on_push } = await appRepo({ private_packages_scope });
    const read = private_packages_scope ? { contents: 'read', packages: 'read' } : { contents: 'read' };
    for (const { workflow } of [on_commit, on_pr]) {
      assert.deepEqual(workflow.permissions, read);
      assert.equal(workflow.jobs.repo?.permissions, undefined);
    }
    assert.deepEqual(on_push.workflow.permissions, { contents: 'read' });
    assert.deepEqual(on_push.workflow.jobs.repo?.permissions, { contents: 'read', packages: 'write' });
    assert.deepEqual(on_push.workflow.jobs.deploy?.permissions, { contents: 'read', packages: 'read' });
  }
});

test('setup takes the overlay and the private packages from the answers, and a job that may join the overlay leaves it last', async () => {
  const leave = { if: "${{ always() && steps.setup.outputs.joined == 'true' }}", run: 'sudo netbird down || true' };
  for (const turbo_cache_host of ['', 'ci-cache.example.internal']) {
    const workflows = await appRepo({ ci_overlay: 'netbird', private_packages_scope: '@acme', turbo_cache_host });
    for (const name of APP) {
      const steps = workflows[name].workflow.jobs.repo?.steps ?? [];
      assert.equal(steps[2]?.run, 'plx-ci setup repo --overlay netbird --private-packages', name);
      // The job repo joins only to reach the cache host the repo names.
      if (turbo_cache_host) assert.deepEqual(steps.at(-1), leave, name);
      assert.equal(steps.filter((s) => s.run === leave.run).length, turbo_cache_host ? 1 : 0, name);
    }
    const deploy = workflows.on_push.workflow.jobs.deploy?.steps ?? [];
    assert.equal(deploy[3]?.run, 'plx-ci setup deploy --overlay netbird');
    assert.deepEqual(deploy.at(-1), leave);
  }
  for (const name of APP) assert.doesNotMatch((await appRepo())[name].text, /netbird/, name);
});

// What no machine here can show, since only a runner evaluates `if`, names an artifact and stores it: the shape of the
// step that keeps a failed suite's results.
test('the job repo keeps the results of a failed suite: one upload per attempt, right after its e2e step, only where that failed, for five days', async () => {
  const { on_pr, on_push } = await appRepo();
  for (const { workflow } of [on_pr, on_push]) {
    const steps = workflow.jobs.repo?.steps ?? [];
    const suiteAt = steps.findIndex((s) => s.run === 'mise run e2e');
    const upload = steps[suiteAt + 1];
    assert.equal(steps.filter((s) => s.uses?.startsWith('actions/upload-artifact@')).length, 1);
    assert.equal(upload?.uses, 'actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9');
    // failure() lifts the default success(); the e2e step's conclusion is `failure` only where it failed, `skipped`
    // where an earlier step failed, `success` on a green run.
    assert.equal(steps[suiteAt]?.id, 'e2e');
    assert.equal(upload?.if, "${{ failure() && steps.e2e.conclusion == 'failure' }}");
    for (const step of [steps[suiteAt], upload]) assert.equal(step?.['continue-on-error'], undefined);
    // Each suite's test-results/ under the suite's directory name: after the wildcard the artifact keeps the path, so
    // two suites never meet; the attempt names the artifact, so a re-run of the job never meets the first. Hidden
    // files stay out (Playwright's .last-run.json), and a suite that wrote nothing uploads nothing, silently.
    assert.deepEqual(upload?.with, {
      name: 'e2e-attempt-${{ github.run_attempt }}',
      path: 'e2e/*/test-results/',
      'if-no-files-found': 'ignore',
      'retention-days': 5,
    });
  }
});

test("the suite's generated config writes its results to test-results/ beside it and no report directory, which the upload would miss", async () => {
  const config = textOf(await renderBundled(['e2e-playwright'], { app: '@acme/web' }), 'playwright.config.ts');
  // Playwright's own default for outputDir: test-results beside the package.json; the list reporter writes no file.
  assert.doesNotMatch(config, /outputDir/);
  assert.match(config, /reporter: 'list'/);
});

/** Every expression of a text, as written. */
const expressions = (text: string): string[] => [...text.matchAll(/\$\{\{.*?\}\}/g)].map((m) => m[0]);

test('a step of an app repo’s workflows is one command, and the only expressions are the runner, the cache of mise, the values handed on and the conditions', async () => {
  for (const ci_strategy of STRATEGIES) {
    const allowed = new Set([
      runner(ci_strategy, 'ci-repo'),
      runner(ci_strategy, 'ci-delivery'),
      "${{ runner.environment == 'github-hosted' }}",
      '${{ github.ref }}',
      '${{ github.workspace }}',
      '${{ runner.temp }}',
      '${{ github.token }}',
      '${{ secrets.OP_SERVICE_ACCOUNT_TOKEN }}',
      '${{ steps.setup.outputs.server-actions-key }}',
      '${{ github.run_attempt }}',
      "${{ failure() && steps.e2e.conclusion == 'failure' }}",
      "${{ always() && steps.setup.outputs.joined == 'true' }}",
    ]);
    const workflows = await appRepo({
      ci_strategy,
      ci_overlay: 'netbird',
      turbo_cache_host: 'ci-cache.example.internal',
    });
    for (const name of APP) {
      for (const expression of expressions(workflows[name].text))
        assert.ok(allowed.has(expression), `${name}: ${expression}`);
      for (const job of Object.values(workflows[name].workflow.jobs))
        for (const step of job.steps ?? [])
          if (step.run && step.run !== 'sudo netbird down || true')
            assert.doesNotMatch(step.run, /[\n;|&$`<>]/, `${name}: ${step.run}`);
    }
  }
});

let repoTurbo: Awaited<ReturnType<typeof readTree>>;
let repoOperations: Awaited<ReturnType<typeof readTree>>;
let updates: Awaited<ReturnType<typeof readTree>>;

test.before(async () => {
  repoTurbo = await readTree(join(templatesRoot(), 'repo-turbo'));
  repoOperations = await readTree(join(templatesRoot(), 'repo-operations'));
  updates = await readTree(join(templatesRoot(), 'updates'));
});

test('no workflow of an app repo names plexus-ms/tooling but to install the collection, and only on_push, in its job deploy, a Plexus version, whatever the answers', () => {
  const shapes = distinct({ ...CHOICES['repo-turbo'], publishes_packages: [false] }, (answers: Answers) =>
    renderAt([repoTurbo], answers),
  );
  assert.ok(shapes.length > 10, `${shapes.length} shapes`);
  for (const { answers, result } of shapes)
    for (const path of pathsOf(result).filter((p) => p.startsWith('.github/workflows/'))) {
      const text = textOf(result, path);
      assert.doesNotMatch(withoutCollection(text), /plexus-ms\/tooling/, `${path} ${JSON.stringify(answers)}`);
      assert.equal(text.includes(CURRENT), path.endsWith('/on_push.yml'), `${path} and ${CURRENT}`);
    }
});

let rendered: { path: string; text: string }[] | undefined;

/** Every workflow the repo templates render, `updates` beside them, once per text. */
function renderedWorkflows(): { path: string; text: string }[] {
  if (rendered) return rendered;
  const found = new Map<string, { path: string; text: string }>();
  for (const [trees, choices] of [
    [[repoTurbo, updates], CHOICES['repo-turbo']],
    [[repoOperations, updates], CHOICES['repo-operations']],
  ] as const)
    for (const { result } of distinct(choices, (a: Answers) => renderAt(trees, a)))
      for (const path of pathsOf(result).filter((p) => p.startsWith('.github/workflows/'))) {
        const text = textOf(result, path);
        found.set(`${path}\n${text}`, { path, text });
      }
  rendered = [...found.values()];
  return rendered;
}

test('every action a template renders is pinned to a commit, its version in a comment', () => {
  for (const { path, text } of renderedWorkflows())
    for (const [, uses = ''] of text.matchAll(/^\s*(?:- )?uses: (.*)$/gm)) {
      if (uses.startsWith('plexus-ms/tooling/.github/workflows/')) continue;
      assert.match(uses, /^[\w.-]+\/[\w.-]+@[0-9a-f]{40} # v\d+\.\d+\.\d+$/, `${path}: ${uses}`);
    }
});

/** A size or a strategy name that is gone, the first a text names. */
const sized = (text: string) => /ci-small|ci-medium|ci-large|on-prem|hybrid/.exec(text)?.[0];

test('no workflow of this repo and none a template renders names a size, on-prem or hybrid', () => {
  for (const name of readdirSync(WORKFLOWS))
    assert.equal(sized(readFileSync(join(WORKFLOWS, name), 'utf8')), undefined, name);
  for (const { path, text } of renderedWorkflows()) assert.equal(sized(text), undefined, `${path}:\n${text}`);
});

test('actionlint passes every workflow a template renders', () => {
  const dir = mkdtempSync(join(tmpdir(), 'plx-rendered-workflows-'));
  try {
    const files = renderedWorkflows().map(({ path, text }, i) => {
      const file = join(dir, String(i), path);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, text);
      return file;
    });
    assert.ok(files.length > 20, `${files.length} workflows`);
    // actionlint and the shellcheck it runs over the run blocks are pinned in this repo's mise.toml.
    execFileSync('actionlint', ['-no-color', ...files], { cwd: dir, encoding: 'utf8', stdio: 'pipe' });
  } catch (error) {
    const { stdout, stderr, message } = error as { stdout?: string; stderr?: string; message: string };
    assert.fail(`${stdout ?? ''}${stderr ?? ''}` || message);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('no workflow template and no workflow of this repo names verify, as a phase or a verb', () => {
  for (const { path, text } of renderedWorkflows()) assert.doesNotMatch(text, /verify/i, path);
  for (const name of readdirSync(WORKFLOWS))
    assert.doesNotMatch(readFileSync(join(WORKFLOWS, name), 'utf8'), /verify/i, name);
});

test('the workflows of this repo are its own three', () => {
  assert.deepEqual(readdirSync(WORKFLOWS).sort(), ['release.yml', 'runner-image.yml', 'test.yml']);
});

test('the test of this repo is one job in full: checkout, mise, test, and on a pull request e2e, each action pinned as the templates pin it', async () => {
  const text = readFileSync(join(WORKFLOWS, 'test.yml'), 'utf8');
  const workflow = parse(text) as Workflow;
  assert.deepEqual(Object.keys(workflow.on), ['push', 'pull_request']);
  assert.deepEqual(workflow.permissions, { contents: 'read' });
  assert.deepEqual(workflow.concurrency, { group: 'test-${{ github.ref }}', 'cancel-in-progress': true });
  assert.deepEqual(Object.keys(workflow.jobs), ['test']);
  const job = workflow.jobs.test;
  assert.equal(job?.uses, undefined, 'no reusable workflow');
  assert.equal(job?.['runs-on'], 'ubuntu-latest');
  const steps = job?.steps ?? [];
  assert.deepEqual(steps.map(what), ['actions/checkout', 'jdx/mise-action', 'mise run test', 'mise run e2e']);
  assert.deepEqual(
    steps.map((step) => step.if),
    [undefined, undefined, undefined, "github.event_name == 'pull_request'"],
    'the event is the one condition, on the step',
  );
  const { on_pr } = await appRepo();
  const pinned = (steps_: Step[]) => steps_.filter((s) => s.uses).map((s) => s.uses);
  assert.deepEqual(
    pinned(steps),
    pinned(on_pr.workflow.jobs.repo?.steps ?? []).filter((uses) => !uses?.startsWith('actions/upload')),
  );
  for (const step of steps) assert.doesNotMatch(step.run ?? '', /\$\{\{|&&|\|\||;|\bfor\b|\bif\b/, what(step));
});

/** Whether a text of YAML has a step or job whose `uses` names a workflow or action of plexus-ms/tooling. */
const callsTooling = (text: string): boolean => /uses: plexus-ms\/tooling/.test(text);

test('a uses of plexus-ms/tooling is seen unquoted, in double quotes and in single quotes, and no other', () => {
  for (const uses of [
    'plexus-ms/tooling/.github/workflows/_x.yml@1.0.0',
    '"plexus-ms/tooling/.github/workflows/_x.yml@1.0.0"',
    "'plexus-ms/tooling/.github/workflows/_x.yml@1.0.0'",
  ])
    for (const line of [`    uses: ${uses}`, `      - uses: ${uses}`])
      assert.ok(callsTooling(`jobs:\n  a:\n${line}\n`), line);
  assert.ok(!callsTooling('jobs:\n  a:\n    uses: actions/checkout@v4\n'));
  assert.ok(!callsTooling('run: ansible-galaxy collection install git+https://github.com/plexus-ms/tooling.git\n'));
});

test('no file under templates renders a uses of plexus-ms/tooling', async () => {
  for (const { path, text } of renderedWorkflows()) assert.ok(!callsTooling(text), path);
  const wanted = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
      e.isDirectory() ? wanted(join(dir, e.name)) : [join(dir, e.name)],
    );
  for (const file of wanted(templatesRoot())) assert.ok(!callsTooling(readFileSync(file, 'utf8')), file);
});
