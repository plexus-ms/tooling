// The pipeline of a repo from repo-turbo as its workflows run it (§§ 1 and 2
// PLX-Delivery): an app repo's three workflows, rendered in full, each with the
// job repo, the repo's verbs in one checkout, and on a push to an environment
// branch the job deploy after it; and the reusable workflows of this repo,
// which the workflows of package and operations repos call. No machine here
// runs a workflow: actionlint checks every rendered workflow, and
// newborns/pipeline.test.ts runs a newborn app repo through the steps of its
// job repo as its on_push.yml lists them.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { type Answers, readTree, render as renderTrees } from '@plexus-ms/cli-template';
import { parse } from 'yaml';
import { templatesRoot } from './templatesRoot.ts';
import { CURRENT } from './testing/before.ts';
import { pathsOf, renderBundled, textOf } from './testing/bundled.ts';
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
interface Declared {
  required?: boolean;
  default?: unknown;
  description?: string;
}
interface Reusable {
  on: { workflow_call: { inputs?: Record<string, Declared>; secrets?: Record<string, Declared> } };
  jobs: Record<string, Job>;
}

/** A reusable workflow of this repo, parsed. */
const reusable = (name: string): Reusable => parse(readFileSync(join(WORKFLOWS, name), 'utf8'));

/** The three workflows of an app repo. */
const APP = ['on_commit', 'on_pr', 'on_push'] as const;
type AppWorkflow = (typeof APP)[number];
type Rendered = { text: string; workflow: Workflow };

/** An app repo's three workflows rendered with `answers`, as text and parsed. */
async function appRepo(answers: Answers = {}): Promise<Record<AppWorkflow, Rendered>> {
  const result = await renderBundled(['repo-turbo'], { tenant: 'acme', ...answers });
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

test('on_push deploys after the job repo, in a job of its own: checkout, mise, setup, the operations repo, plx deploy', async () => {
  for (const answers of SHAPES) {
    const deploy = (await appRepo(answers)).on_push.workflow.jobs.deploy;
    assert.deepEqual(needsOf(deploy), ['repo']);
    assert.deepEqual(stepsOf(deploy), [
      'actions/checkout',
      'jdx/mise-action',
      'plx-ci setup deploy --overlay none',
      'actions/checkout',
      'plx deploy --inventory operations/inventory',
    ]);
    assert.equal(deploy?.steps?.[2]?.id, 'setup');
    // The tenant's operations repo, with the token that setup minted for it alone.
    assert.deepEqual(deploy?.steps?.[3]?.with, {
      repository: '${{ github.repository_owner }}/operations',
      token: '${{ steps.setup.outputs.operations-token }}',
      path: 'operations',
    });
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

test('the job deploy’s mise step installs plx, plx-ci and the node they run on, and neither the repo’s hooks nor its [env] run there', async () => {
  for (const answers of SHAPES) {
    const mise = (await appRepo(answers)).on_push.workflow.jobs.deploy?.steps?.[1];
    assert.deepEqual(mise?.with, {
      cache: "${{ runner.environment == 'github-hosted' }}",
      install_args: 'node npm:@plexus-ms/cli npm:@plexus-ms/cli-ci',
      monorepo: false,
    });
    // mise's own switches, set for this step alone: nothing of the repo's mise.toml but its pins is read into the job.
    assert.deepEqual(mise?.env, { MISE_NO_HOOKS: '1', MISE_NO_ENV: '1' });
  }
});

test('setup alone is handed the service account token where the repo answers ci_service_account, and no workflow mentions it where it does not', async () => {
  for (const ci_strategy of STRATEGIES) {
    const handed = await appRepo({ ci_strategy, ci_service_account: true });
    for (const name of APP)
      for (const job of Object.values(handed[name].workflow.jobs))
        for (const step of job.steps ?? []) {
          const token = step.env?.OP_SERVICE_ACCOUNT_TOKEN;
          if (step.id === 'setup') assert.equal(token, '${{ secrets.OP_SERVICE_ACCOUNT_TOKEN }}', name);
          else assert.equal(token, undefined, `${name}: ${what(step)}`);
        }
    const unhanded = await appRepo({ ci_strategy, ci_service_account: false });
    for (const name of APP) assert.doesNotMatch(unhanded[name].text, /service.account|OP_SERVICE/i, name);
  }
});

test('the job repo’s setup is handed the job’s own token, for the forge’s registries; the job deploy’s is not', async () => {
  const workflows = await appRepo();
  for (const name of APP)
    assert.equal(workflows[name].workflow.jobs.repo?.steps?.[2]?.env?.GITHUB_TOKEN, '${{ github.token }}', name);
  assert.equal(workflows.on_push.workflow.jobs.deploy?.steps?.[2]?.env?.GITHUB_TOKEN, undefined);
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
        assert.equal(job.env, undefined, name);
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

test('on_commit and on_pr start no run for a change to nothing but Markdown; on_push has no filter', async () => {
  const { on_commit, on_pr, on_push } = await appRepo();
  assert.deepEqual(on_commit.workflow.on, {
    push: { 'branches-ignore': ['main', 'develop'], 'paths-ignore': ['**/*.md'] },
  });
  assert.deepEqual(on_pr.workflow.on, { pull_request: { 'paths-ignore': ['**/*.md'] } });
  assert.deepEqual(on_push.workflow.on, { push: { branches: ['main', 'develop'] }, workflow_dispatch: null });
});

test('the job repo of on_push writes packages, and nothing else of an app repo writes anything', async () => {
  for (const private_packages_scope of ['', '@acme']) {
    const { on_commit, on_pr, on_push } = await appRepo({ private_packages_scope });
    const read = private_packages_scope ? { contents: 'read', packages: 'read' } : { contents: 'read' };
    for (const { workflow } of [on_commit, on_pr]) {
      assert.deepEqual(workflow.permissions, read);
      assert.equal(workflow.jobs.repo?.permissions, undefined);
    }
    assert.deepEqual(on_push.workflow.permissions, { contents: 'read' });
    assert.deepEqual(on_push.workflow.jobs.repo?.permissions, { contents: 'read', packages: 'write' });
    assert.equal(on_push.workflow.jobs.deploy?.permissions, undefined);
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
    assert.equal(deploy[2]?.run, 'plx-ci setup deploy --overlay netbird');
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
      '${{ github.token }}',
      '${{ secrets.OP_SERVICE_ACCOUNT_TOKEN }}',
      '${{ steps.setup.outputs.server-actions-key }}',
      '${{ steps.setup.outputs.operations-token }}',
      '${{ github.repository_owner }}',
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

test('no workflow of an app repo names plexus-ms/tooling or a Plexus version, whatever the answers', () => {
  const shapes = distinct({ ...CHOICES['repo-turbo'], publishes_packages: [false] }, (answers: Answers) =>
    renderTrees([repoTurbo], answers),
  );
  assert.ok(shapes.length > 10, `${shapes.length} shapes`);
  for (const { answers, result } of shapes)
    for (const name of APP) {
      const text = textOf(result, `.github/workflows/${name}.yml`);
      assert.doesNotMatch(text, /plexus-ms\/tooling/, `${name} ${JSON.stringify(answers)}`);
      assert.ok(!text.includes(CURRENT), `${name} carries ${CURRENT}`);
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
    for (const { result } of distinct(choices, (a: Answers) => renderTrees(trees, a)))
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

/** A size or a strategy that is gone, the first a text names; the sweep's own command aside. */
const sized = (text: string) =>
  /ci-small|ci-medium|ci-large|on-prem|hybrid/.exec(text.replaceAll('hybrid sweep-instances', ''))?.[0];

test('no workflow of this repo and none a template renders names a size, on-prem or hybrid, the sweep’s own command aside', () => {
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

/** The reusable workflow a job calls, by its file name, without the ref. */
const called = (job: Job | undefined): string => /\.github\/workflows\/([^@]+)@/.exec(job?.uses ?? '')?.[1] ?? '';

test('a package repo’s on_pr is test and the changeset guard, its on_push test then publish', async () => {
  const result = await renderBundled(['repo-turbo'], { tenant: 'acme', publishes_packages: true });
  const jobs = (name: string) => (parse(textOf(result, `.github/workflows/${name}.yml`)) as Workflow).jobs;
  const pr = jobs('on_pr');
  assert.equal(called(pr.test), '_check.yml');
  assert.equal(pr.test?.with?.tasks, 'test');
  // The guard installs the workspace, the repo's own code: a repo slot.
  assert.equal(pr['changeset-status']?.['runs-on'], runner('github', 'ci-repo'));
  const push = jobs('on_push');
  assert.deepEqual(Object.keys(push), ['test', 'publish']);
  assert.equal(called(push.test), '_check.yml');
  assert.equal(called(push.publish), '_publish-package.yml');
  assert.deepEqual(needsOf(push.publish), ['test']);
});

/** The reusable workflows, by the slot their job asks for: a repo slot where it runs the repo's own code. */
const LABELS: Record<string, string> = {
  '_check.yml': 'ci-repo',
  '_publish-package.yml': 'ci-repo',
  '_plx-update.yml': 'ci-repo',
  '_changeset.yml': 'ci-delivery',
  '_deploy-targets.yml': 'ci-delivery',
  '_deploy.yml': 'ci-delivery',
  '_housekeeping.yml': 'ci-delivery',
};

test('the workflows of this repo are its own three and the seven reusable ones package and operations repos call', () => {
  assert.deepEqual(
    readdirSync(WORKFLOWS).sort(),
    [...Object.keys(LABELS), 'release.yml', 'runner-image.yml', 'test.yml'].sort(),
  );
});

test('each reusable workflow takes github or byom and asks for the forge’s runner or the slot of its kind', () => {
  for (const [name, label] of Object.entries(LABELS)) {
    const workflow = reusable(name);
    const strategy = workflow.on.workflow_call.inputs?.strategy;
    assert.equal(strategy?.default, 'github', name);
    assert.match(strategy?.description ?? '', /`github`, the forge's runners;\s+`byom`, a (repo|delivery) slot/, name);
    for (const [job, { 'runs-on': runsOn }] of Object.entries(workflow.jobs))
      assert.equal(runsOn, `\${{ inputs.strategy == 'github' && 'ubuntu-latest' || '${label}' }}`, `${name} ${job}`);
  }
});

test('no reusable workflow takes a size or tooling of a ref, and _check.yml takes no secret', () => {
  for (const name of Object.keys(LABELS)) {
    const inputs = Object.keys(reusable(name).on.workflow_call.inputs ?? {});
    for (const gone of ['size', 'tooling-ref']) assert.ok(!inputs.includes(gone), `${name} takes ${gone}`);
  }
  const check = reusable('_check.yml').on.workflow_call;
  assert.deepEqual(Object.keys(check.inputs ?? {}), ['strategy', 'tasks', 'private-packages']);
  assert.equal(check.secrets, undefined);
});

test('the sweep runs wherever the operations repo mounts it, under either strategy', () => {
  const steps = Object.values(reusable('_housekeeping.yml').jobs).flatMap((job) => job.steps ?? []);
  assert.ok(
    steps.some((s) => /hybrid sweep-instances/.test(s.run ?? '')),
    'the sweep',
  );
  for (const step of steps) assert.doesNotMatch(step.if ?? '', /strategy/, what(step));
});

// The callers a template renders against the reusable workflows of this repo: actionlint reads a reusable workflow
// of another repository by its ref, which here is a version not yet cut, so the YAML of both sides is read here.

/** What a caller owes and may pass a reusable workflow: its declared inputs and secrets, and the names it requires. */
function contractOf(name: string): {
  inputs: string[];
  secrets: string[];
  required: string[];
  requiredSecrets: string[];
} {
  const { inputs = {}, secrets = {} } = reusable(name).on.workflow_call;
  const owed = (declared: Record<string, Declared>) =>
    Object.entries(declared)
      .filter(([, d]) => d.required === true && d.default === undefined)
      .map(([key]) => key);
  return {
    inputs: Object.keys(inputs),
    secrets: Object.keys(secrets),
    required: owed(inputs),
    requiredSecrets: owed(secrets),
  };
}

test('every caller a template renders passes what the reusable workflow declares, and everything it requires', () => {
  let callers = 0;
  for (const { path, text } of renderedWorkflows()) {
    for (const [name, job] of Object.entries((parse(text) as Workflow).jobs)) {
      const workflow = /^plexus-ms\/tooling\/\.github\/workflows\/([^@]+)@/.exec(job.uses ?? '')?.[1];
      if (!workflow) continue;
      callers++;
      const where = `${path} job ${name} calls ${workflow}:\n${text}`;
      const contract = contractOf(workflow);
      const passed = Object.keys(job.with ?? {});
      assert.deepEqual(
        passed.filter((key) => !contract.inputs.includes(key)),
        [],
        `${where} with an input it does not declare`,
      );
      assert.deepEqual(
        contract.required.filter((key) => !passed.includes(key)),
        [],
        `${where} without an input it requires`,
      );
      if (typeof job.secrets === 'object' && job.secrets !== null) {
        const given = Object.keys(job.secrets);
        assert.deepEqual(
          given.filter((key) => !contract.secrets.includes(key)),
          [],
          `${where} with a secret it does not declare`,
        );
        assert.deepEqual(
          contract.requiredSecrets.filter((key) => !given.includes(key)),
          [],
          `${where} without a secret it requires`,
        );
      } else if (job.secrets !== 'inherit')
        assert.deepEqual(contract.requiredSecrets, [], `${where} without a secret it requires`);
    }
  }
  assert.ok(callers > 10, `${callers} callers read`);
});
