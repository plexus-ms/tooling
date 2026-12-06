// The workflows of a package repo from repo-turbo, rendered in full (§ 5
// PLX-Delivery): on_pr runs the job repo, through test, the changeset guard,
// and on a pull request of the update bot the job that commits the changeset
// its bump owes; on_push runs the job repo, through test and build, and then
// changesets/action, or, started by hand with a dist-tag, the snapshot's two
// commands. And an app repo's pipeline renders as it did at the last version
// whose package repos called the reusable workflows. No machine here runs a
// workflow: actionlint checks every rendered workflow (pipeline.test.ts), and
// newborns/package-pipeline.test.ts runs a newborn package repo through the
// steps of its job repo.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { type Answers, readTree } from '@plexus-ms/cli-template';
import { parse } from 'yaml';
import { templatesRoot } from './templatesRoot.ts';
import { APP_PIPELINE, CURRENT, templatesBefore } from './testing/before.ts';
import { renderAt, textOf } from './testing/bundled.ts';
import { CHOICES, distinct } from './testing/shapes.ts';

interface Step {
  id?: string;
  uses?: string;
  if?: string;
  run?: string;
  with?: Record<string, unknown>;
  env?: Record<string, string>;
}
interface Job {
  if?: string;
  'runs-on'?: string;
  concurrency?: { group: string; 'cancel-in-progress': boolean };
  permissions?: Record<string, string>;
  env?: Record<string, string>;
  steps?: Step[];
}
interface Workflow {
  on: Record<string, Record<string, unknown> | null>;
  permissions?: Record<string, string>;
  concurrency?: { group: string; 'cancel-in-progress': boolean };
  jobs: Record<string, Job>;
}

let repoTurbo: Awaited<ReturnType<typeof readTree>>;
let updates: Awaited<ReturnType<typeof readTree>>;
let released: Awaited<ReturnType<typeof readTree>>;
const scratch = mkdtempSync(join(tmpdir(), 'plx-package-pipeline-'));

before(async () => {
  repoTurbo = await readTree(join(templatesRoot(), 'repo-turbo'));
  updates = await readTree(join(templatesRoot(), 'updates'));
  released = await readTree(join(templatesBefore(scratch, CURRENT, APP_PIPELINE), 'repo-turbo'));
});
after(() => rmSync(scratch, { recursive: true, force: true }));

const CHECKOUT = 'actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1';
const MISE = 'jdx/mise-action@7e2b3c3d1450331892809a84e22e30e3f52c1e92';
const CHANGESETS = 'changesets/action@ae32849d5ba541f9ae29e40e22a623bc13562f51';

/** A package repo's two workflows rendered with `answers`, beside `updates` unless `alone`, as text and parsed. */
function packageRepo(answers: Answers = {}, alone = false) {
  const result = renderAt(alone ? [repoTurbo] : [repoTurbo, updates], {
    tenant: 'acme',
    publishes_packages: true,
    ...answers,
  });
  assert.deepEqual(result.errors, []);
  const of = (name: string) => {
    const text = textOf(result, `.github/workflows/${name}.yml`);
    return { text, workflow: parse(text) as Workflow };
  };
  return { on_pr: of('on_pr'), on_push: of('on_push'), mise: textOf(result, 'mise.toml') };
}

/** A step in one line: the action it uses, without its ref, or the command it runs. */
const what = (step: Step): string => (step.uses ? step.uses.replace(/@.*/, '') : (step.run ?? ''));
const stepsOf = (job: Job | undefined): string[] => (job?.steps ?? []).map(what);

/** The runner a job asks for: the forge's under `github`, the repo slot under `byom`. */
const runner = (strategy: string) =>
  `\${{ (vars.CI_STRATEGY || '${strategy}') == 'github' && 'ubuntu-latest' || 'ci-repo' }}`;

/** Each registry with and without the tenant's private packages. */
const SHAPES: Answers[] = ['npm', 'github'].flatMap((package_registry) =>
  ['', '@acme'].map((private_packages_scope) => ({ package_registry, private_packages_scope })),
);
const setupOf = (answers: Answers) =>
  `plx-ci setup repo --publishes ${answers.package_registry}${answers.private_packages_scope ? ' --private-packages' : ''}`;

test('a package repo’s on_pr holds the job repo in full: checkout, mise, setup for the registry it publishes to, test', () => {
  for (const answers of SHAPES) {
    const { jobs } = packageRepo(answers).on_pr.workflow;
    assert.deepEqual(stepsOf(jobs.repo), ['actions/checkout', 'jdx/mise-action', setupOf(answers), 'mise run test']);
    assert.equal(jobs.repo?.steps?.[0]?.uses, CHECKOUT);
    assert.equal(jobs.repo?.steps?.[0]?.with, undefined);
    assert.equal(jobs.repo?.steps?.[1]?.uses, MISE);
    assert.deepEqual(jobs.repo?.steps?.[1]?.with, { cache: "${{ runner.environment == 'github-hosted' }}" });
    assert.equal(jobs.repo?.steps?.[2]?.id, 'setup');
    assert.deepEqual(jobs.repo?.steps?.[2]?.env, { GITHUB_TOKEN: '${{ github.token }}' });
  }
});

test('the changeset guard installs and asks changeset status, logged in by setup where the repo installs private packages, off the release and bot branches', () => {
  for (const answers of SHAPES) {
    const guard = packageRepo(answers).on_pr.workflow.jobs['changeset-status'];
    assert.equal(
      guard?.if,
      "${{ !startsWith(github.head_ref, 'changeset-release/') && !startsWith(github.head_ref, 'renovate/') }}",
    );
    assert.deepEqual(stepsOf(guard), [
      'actions/checkout',
      'jdx/mise-action',
      ...(answers.private_packages_scope ? [setupOf(answers)] : []),
      'pnpm install --frozen-lockfile',
      'pnpm exec changeset status --since=origin/main',
    ]);
    // The guard compares with the trunk, so the checkout holds the history.
    assert.deepEqual(guard?.steps?.[0]?.with, { 'fetch-depth': 0 });
  }
});

test('on a pull request of the update bot the job changeset commits the changeset its bump owes, pushed with the App’s token', () => {
  for (const answers of SHAPES) {
    const { jobs } = packageRepo(answers).on_pr.workflow;
    const changeset = jobs.changeset;
    assert.equal(changeset?.if, "${{ startsWith(github.head_ref, 'renovate/') }}");
    assert.deepEqual(stepsOf(changeset), [
      'actions/checkout',
      'jdx/mise-action',
      'plx-ci setup changeset',
      'actions/checkout',
      'plx changeset --commit',
    ]);
    const steps = changeset?.steps ?? [];
    assert.equal(steps[2]?.id, 'setup');
    // The App's credentials from the forge, or from the vault through the service account.
    assert.deepEqual(steps[2]?.env, {
      GH_CLIENT_ID: '${{ vars.GH_CLIENT_ID }}',
      GH_PRIVATE_KEY: '${{ secrets.GH_PRIVATE_KEY }}',
      OP_SERVICE_ACCOUNT_TOKEN: '${{ secrets.OP_SERVICE_ACCOUNT_TOKEN }}',
    });
    // The bot's branch with its history, its credentials the App's token: a push with the workflow's own token would
    // start no run on the new head.
    assert.equal(steps[3]?.uses, CHECKOUT);
    assert.deepEqual(steps[3]?.with, {
      ref: '${{ github.head_ref }}',
      'fetch-depth': 0,
      token: '${{ steps.setup.outputs.app-token }}',
    });
    assert.equal(changeset?.env, undefined, 'no hook to skip: the verb runs none');
  }
  assert.deepEqual(Object.keys(packageRepo({}, true).on_pr.workflow.jobs), ['repo', 'changeset-status']);
});

test('a package repo’s on_push holds the job repo in full: checkout, mise, setup, test, build, then changesets/action or the snapshot', () => {
  for (const answers of SHAPES) {
    const { jobs } = packageRepo(answers).on_push.workflow;
    assert.deepEqual(Object.keys(jobs), ['repo']);
    assert.deepEqual(stepsOf(jobs.repo), [
      'actions/checkout',
      'jdx/mise-action',
      setupOf(answers),
      'mise run test',
      'mise run build',
      'changesets/action',
      'pnpm exec changeset version --snapshot "$SNAPSHOT"',
      'pnpm exec changeset publish --tag "$SNAPSHOT" --no-git-tag',
    ]);
    const steps = jobs.repo?.steps ?? [];
    assert.equal(steps[2]?.id, 'setup');
    assert.deepEqual(steps[2]?.env, { GITHUB_TOKEN: '${{ github.token }}' });
    // A run of the push versions or publishes; a run started by hand publishes snapshot versions of the branch.
    assert.equal(steps[5]?.uses, CHANGESETS);
    assert.equal(steps[5]?.if, "${{ inputs.snapshot == '' }}");
    assert.deepEqual(steps[5]?.with, {
      'version-script': 'pnpm exec changeset version',
      'publish-script': 'mise run publish',
      'commit-message': 'chore: version packages',
      'pr-title': 'Version Packages',
    });
    for (const step of steps.slice(6)) {
      assert.equal(step.if, "${{ inputs.snapshot != '' }}");
      assert.deepEqual(step.env, { SNAPSHOT: '${{ inputs.snapshot }}' });
    }
    for (const step of steps.slice(0, 5)) assert.equal(step.if, undefined, what(step));
  }
});

test('every job of a package repo sets mise up with the pinned action, its cache on the forge’s runners alone', () => {
  for (const answers of SHAPES) {
    const { on_pr, on_push } = packageRepo(answers);
    for (const [workflow, { workflow: parsed }] of Object.entries({ on_pr, on_push }))
      for (const [name, job] of Object.entries(parsed.jobs)) {
        const mise = (job.steps ?? []).filter((step) => step.uses?.startsWith('jdx/mise-action@'));
        assert.equal(mise.length, 1, `${workflow} ${name}`);
        assert.equal(mise[0]?.uses, MISE, `${workflow} ${name}`);
        assert.deepEqual(
          mise[0]?.with,
          { cache: "${{ runner.environment == 'github-hosted' }}" },
          `${workflow} ${name}`,
        );
        assert.equal(mise[0]?.if, undefined, `${workflow} ${name}`);
      }
  }
});

test('every job of a package repo asks for a repo slot under byom and for the forge’s runner under github', () => {
  for (const ci_strategy of ['github', 'byom']) {
    const { on_pr, on_push } = packageRepo({ ci_strategy });
    for (const { workflow } of [on_pr, on_push])
      for (const [name, job] of Object.entries(workflow.jobs)) assert.equal(job['runs-on'], runner(ci_strategy), name);
  }
});

test('a newer push cancels on_pr; the job of on_push waits for the one before it, so that the publish never runs twice at once', () => {
  const { on_pr, on_push } = packageRepo();
  assert.deepEqual(on_pr.workflow.concurrency, { group: 'on_pr-${{ github.ref }}', 'cancel-in-progress': true });
  assert.equal(on_push.workflow.concurrency, undefined);
  assert.deepEqual(on_push.workflow.jobs.repo?.concurrency, { group: 'publish', 'cancel-in-progress': false });
});

test('a package repo’s triggers and permissions: on_pr on every pull request, on_push on main and by hand with a dist-tag', () => {
  for (const answers of SHAPES) {
    const { on_pr, on_push } = packageRepo(answers);
    assert.deepEqual(on_pr.workflow.on, { pull_request: null });
    assert.deepEqual(
      on_pr.workflow.permissions,
      answers.private_packages_scope ? { contents: 'read', packages: 'read' } : { contents: 'read' },
    );
    assert.deepEqual(Object.keys(on_push.workflow.on), ['push', 'workflow_dispatch']);
    assert.deepEqual(on_push.workflow.on.push, { branches: ['main'] });
    const inputs = (on_push.workflow.on.workflow_dispatch as { inputs: Record<string, Record<string, unknown>> })
      .inputs;
    assert.deepEqual(Object.keys(inputs), ['snapshot']);
    assert.equal(inputs.snapshot?.required, true);
    // npm trusts the workflow through OIDC; the forge's registry takes the job's own token.
    const publish =
      answers.package_registry === 'github'
        ? { packages: 'write' }
        : { 'id-token': 'write', ...(answers.private_packages_scope ? { packages: 'read' } : {}) };
    assert.deepEqual(on_push.workflow.permissions, { contents: 'write', 'pull-requests': 'write', ...publish });
    for (const { workflow } of [on_pr, on_push])
      for (const job of Object.values(workflow.jobs)) assert.equal(job.permissions, undefined);
  }
});

/** Every expression of a text, as written. */
const expressions = (text: string): string[] => [...text.matchAll(/\$\{\{.*?\}\}/g)].map((m) => m[0]);

test('a step of a package repo’s workflows is one command or one pinned action, and the only expressions are the runner, the cache of mise, the values handed on and the conditions', () => {
  const shapes = distinct({ ...CHOICES['repo-turbo'], publishes_packages: [true] }, (answers: Answers) =>
    renderAt([repoTurbo, updates], answers),
  );
  assert.ok(shapes.length >= 8, `${shapes.length} shapes`);
  for (const { answers, result } of shapes) {
    const allowed = new Set([
      runner(String(answers.ci_strategy)),
      "${{ runner.environment == 'github-hosted' }}",
      '${{ github.ref }}',
      '${{ github.head_ref }}',
      '${{ github.token }}',
      '${{ vars.GH_CLIENT_ID }}',
      '${{ secrets.GH_PRIVATE_KEY }}',
      '${{ secrets.OP_SERVICE_ACCOUNT_TOKEN }}',
      '${{ steps.setup.outputs.app-token }}',
      '${{ inputs.snapshot }}',
      "${{ inputs.snapshot == '' }}",
      "${{ inputs.snapshot != '' }}",
      "${{ startsWith(github.head_ref, 'renovate/') }}",
      "${{ !startsWith(github.head_ref, 'changeset-release/') && !startsWith(github.head_ref, 'renovate/') }}",
    ]);
    for (const name of ['on_pr', 'on_push']) {
      const text = textOf(result, `.github/workflows/${name}.yml`);
      const where = `${name} ${JSON.stringify(answers)}`;
      for (const expression of expressions(text)) assert.ok(allowed.has(expression), `${where}: ${expression}`);
      for (const job of Object.values((parse(text) as Workflow).jobs))
        for (const step of job.steps ?? []) {
          assert.ok(Boolean(step.run) !== Boolean(step.uses), `${where}: ${JSON.stringify(step)}`);
          // The dist-tag is the one value a command takes from the run, quoted from the step's environment.
          if (step.run)
            assert.doesNotMatch(step.run.replaceAll('"$SNAPSHOT"', ''), /[\n;|&$`<>]/, `${where}: ${step.run}`);
          else assert.match(step.uses ?? '', /^[\w.-]+\/[\w.-]+@[0-9a-f]{40}$/, where);
        }
    }
  }
});

test('no workflow of a package repo names plexus-ms/tooling or the Plexus version, whatever the answers; its mise.toml pins plx-ci beside plx', () => {
  const shapes = distinct({ ...CHOICES['repo-turbo'], publishes_packages: [true] }, (answers: Answers) =>
    renderAt([repoTurbo, updates], answers),
  );
  for (const { answers, result } of shapes) {
    for (const name of ['on_pr', 'on_push']) {
      const text = textOf(result, `.github/workflows/${name}.yml`);
      assert.doesNotMatch(text, /plexus-ms\/tooling/, `${name} ${JSON.stringify(answers)}`);
      assert.ok(!text.includes(CURRENT), `${name} names ${CURRENT}`);
    }
    // setup is a command of plx-ci, which the step mise installs from the repo's pins on the forge's runners.
    const mise = textOf(result, 'mise.toml');
    for (const tool of ['cli', 'cli-ci'])
      assert.match(
        mise,
        new RegExp(`^"npm:@plexus-ms/${tool}" = \\{ version = "${CURRENT}", allow_low_downloads = true \\}$`, 'm'),
      );
  }
});

/**
 * A mise.toml without its task publish, which in an app repo makes every app's image since, without the pin of
 * crane, with which that step makes the image of a version since, and without the task promote, which `plx promote`
 * replaced.
 */
const withoutPublish = (text: string) =>
  text
    .replace(/^\[tasks\.publish\]\n[\s\S]*?(?=^\[)/m, '')
    .replace(/^\[tasks\.promote\]\n[\s\S]*?(?=^\[)/m, '')
    .replace(/^# What plx-ci image makes .*\ncrane = .*\n/m, '');

/** An on_push.yml without the comment on its publish step's server-actions key, which says since why it is there. */
const uncommented = (text: string) =>
  text.replace(/^ {6}# The publish run builds where the cache has no build, and that build needs the key\.\n/m, '');

/**
 * An on_push.yml without its job deploy, which runs the stack playbook since, and the line of its header that says
 * what that job deploys; pipeline.test.ts holds the job.
 */
const withoutDeploy = (text: string) =>
  text.replace(/^ {2}deploy:\n[\s\S]*$/m, '').replace(/, then the job deploy deploys every (app|stack)\.$/m, '');

/**
 * A workflow from its permissions on, without the whole-history checkout: its header and its triggers follow the
 * declared environments since, and the job repo of on_push checks out the history its images' version is told from.
 */
const withoutTriggers = (text: string) =>
  text
    .slice(text.indexOf('\npermissions:'))
    .replace(/^ {6}# The whole history with its tags, .*\n/m, '')
    .replace(/^ {8}with:\n {10}fetch-depth: 0\n/m, '');

/** The file at `path` of a render, as far as an app repo's render still holds it to the earlier one. */
const held = (path: string, text: string) =>
  path === 'mise.toml'
    ? withoutPublish(text)
    : path.endsWith('on_push.yml')
      ? withoutTriggers(withoutDeploy(uncommented(text)))
      : path.endsWith('on_commit.yml')
        ? withoutTriggers(text)
        : text;

test('an app repo’s three workflows but their triggers, the comment on the key of its publish step and the job deploy, and its mise.toml but its publish, render as they did at the last version whose package repos called the reusable workflows', () => {
  const shapes = distinct({ ...CHOICES['repo-turbo'], publishes_packages: [false] }, (answers: Answers) =>
    renderAt([repoTurbo, updates], answers),
  );
  assert.ok(shapes.length > 10, `${shapes.length} shapes`);
  for (const { answers, result } of shapes) {
    const then = renderAt([released, updates], answers);
    assert.deepEqual(then.errors, []);
    // A repo that declares no environment has no on_push since.
    for (const path of [
      '.github/workflows/on_commit.yml',
      '.github/workflows/on_pr.yml',
      ...(result.files.has('.github/workflows/on_push.yml') ? ['.github/workflows/on_push.yml'] : []),
      'mise.toml',
    ])
      assert.equal(
        held(path, textOf(result, path)),
        held(path, textOf(then, path)),
        `${path} ${JSON.stringify(answers)}`,
      );
  }
});
