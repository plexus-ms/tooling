// The pipeline of a repo from repo-turbo as its workflows mount it (§§ 1 and 2
// PLX-Delivery), read from the rendered workflow templates and the reusable
// workflows of this repo: which job runs which verb, after which job, on which
// size and with which cache. No machine here runs a workflow: actionlint checks
// their syntax (check-ops), and newborns/pipeline.test.ts runs a newborn repo
// through the commands the jobs call, in the order and with the caches they
// give them.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { type Answers, readTree, render as renderTrees } from '@plexus-ms/cli-template';
import { parse } from 'yaml';
import { templatesRoot } from './templatesRoot.ts';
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
  'runs-on'?: string;
  concurrency?: { group: string; 'cancel-in-progress': boolean };
  steps?: Step[];
}

/** A reusable workflow of this repo, parsed. */
const reusable = (
  name: string,
): { on: { workflow_call: { inputs: Record<string, { default?: unknown }> } }; jobs: Record<string, Job> } =>
  parse(readFileSync(join(WORKFLOWS, name), 'utf8'));

/** The jobs of a rendered workflow of repo-turbo. */
async function jobsOf(answers: Record<string, unknown>, workflow: string): Promise<Record<string, Job>> {
  const result = await renderBundled(['repo-turbo'], { tenant: 'acme', ...answers });
  return parse(textOf(result, `.github/workflows/${workflow}.yml`)).jobs;
}

/** The reusable workflow a job calls, by its file name, without the ref. */
const called = (job: Job | undefined): string => /\.github\/workflows\/([^@]+)@/.exec(job?.uses ?? '')?.[1] ?? '';

const needsOf = (job: Job | undefined): string[] => [job?.needs ?? []].flat();

const STRATEGIES = ['github', 'on-prem', 'hybrid'];

test('an app repo’s on_commit runs the test job alone', async () => {
  for (const ci_strategy of STRATEGIES) {
    const jobs = await jobsOf({ ci_strategy }, 'on_commit');
    assert.deepEqual(Object.keys(jobs), ['test']);
    assert.equal(called(jobs.test), '_check.yml');
    assert.equal(jobs.test?.with?.tasks ?? 'test', 'test');
  }
});

test('an app repo’s on_pr runs test, then e2e per app, and publishes and deploys nothing', async () => {
  for (const ci_strategy of STRATEGIES) {
    const jobs = await jobsOf({ ci_strategy }, 'on_pr');
    assert.deepEqual(Object.keys(jobs), ['test', 'e2e']);
    assert.equal(called(jobs.test), '_check.yml');
    assert.equal(called(jobs.e2e), '_e2e.yml');
    assert.deepEqual(needsOf(jobs.e2e), ['test']);
    assert.notEqual(jobs.e2e?.with?.deploy, true);
  }
});

test('an app repo’s on_push runs test, e2e per app, then publish and deploy, which need both', async () => {
  for (const display_versions of [false, true]) {
    const jobs = await jobsOf({ display_versions }, 'on_push');
    assert.deepEqual(Object.keys(jobs), ['test', 'e2e', 'publish-deploy']);
    assert.equal(called(jobs.test), '_check.yml');
    assert.equal(called(jobs.e2e), '_e2e.yml');
    assert.deepEqual(needsOf(jobs.e2e), ['test']);
    assert.equal(jobs.e2e?.with?.deploy, true);
    const publish = jobs['publish-deploy'];
    assert.equal(called(publish), '_publish-deploy.yml');
    assert.deepEqual(needsOf(publish).sort(), ['e2e', 'test']);
    for (const output of ['apps', 'deploys', 'environment'])
      assert.equal(publish?.with?.[output], `\${{ needs.e2e.outputs.${output} }}`, output);
    // Run on the default `success()`: an e2e job whose matrix was empty, every large job skipped by its `if`, ends
    // in success, so publish runs and tags; a large job that failed or was cancelled fails or cancels it, and
    // publish is skipped (on_push runs of the workflows this replaced show the first; `needs` documents the second).
    assert.equal(publish?.if, undefined);
    // A newer push cancels test and e2e of the older one, never a publish or a deploy.
    for (const name of ['test', 'e2e']) assert.equal(jobs[name]?.concurrency?.['cancel-in-progress'], true, name);
    assert.notEqual(publish?.concurrency?.['cancel-in-progress'], true);
  }
});

test('a package repo’s on_pr is test and the changeset guard, its on_push test then publish', async () => {
  const pr = await jobsOf({ publishes_packages: true }, 'on_pr');
  assert.equal(called(pr.test), '_check.yml');
  assert.equal(pr.test?.with?.tasks, 'test');
  assert.ok('changeset-status' in pr);
  const push = await jobsOf({ publishes_packages: true }, 'on_push');
  assert.deepEqual(Object.keys(push), ['test', 'publish']);
  assert.equal(called(push.test), '_check.yml');
  assert.equal(called(push.publish), '_publish-package.yml');
  assert.deepEqual(needsOf(push.publish), ['test']);
});

test('no workflow template and no reusable workflow names verify, as a phase or a verb', async () => {
  for (const answers of [{}, { publishes_packages: true }, { ci_strategy: 'hybrid', display_versions: true }]) {
    const result = await renderBundled(['repo-turbo'], { tenant: 'acme', ...answers });
    for (const path of pathsOf(result).filter((p) => p.startsWith('.github/workflows/')))
      assert.doesNotMatch(textOf(result, path), /verify/i, path);
  }
  for (const name of readdirSync(WORKFLOWS))
    assert.doesNotMatch(readFileSync(join(WORKFLOWS, name), 'utf8'), /verify/i, name);
});

/** The steps of a job that start a cache server, by the cache they ask for. */
const caches = (job: Job | undefined): unknown[] =>
  (job?.steps ?? []).filter((s) => s.uses?.endsWith('/.github/actions/turbo-cache')).map((s) => s.with?.cache);

/** The command lines of a job's steps, joined. */
const runs = (job: Job | undefined): string => (job?.steps ?? []).map((s) => s.run ?? '').join('\n');

test('_check.yml runs the repo’s test on a medium runner with the shared cache', () => {
  const workflow = reusable('_check.yml');
  assert.equal(workflow.on.workflow_call.inputs.tasks?.default, 'test');
  assert.equal(workflow.on.workflow_call.inputs.size?.default, 'medium');
  assert.deepEqual(Object.keys(workflow.jobs), ['check']);
  assert.deepEqual(caches(workflow.jobs.check), ['shared']);
});

test('_e2e.yml plans, then per app builds the app and runs its suites on a large runner with the trusted cache alone', () => {
  const { jobs } = reusable('_e2e.yml');
  assert.deepEqual(Object.keys(jobs), ['plan', 'e2e', 'cleanup']);
  assert.match(runs(jobs.plan), /plx-ci plan/);
  const e2e = jobs.e2e;
  assert.deepEqual(needsOf(e2e), ['plan']);
  assert.equal(e2e?.['runs-on'], '${{ matrix.runner }}');
  assert.deepEqual(caches(e2e), ['trusted']);
  const lines = runs(e2e);
  const build = lines.search(/mise run build "\$APP"/);
  const suites = lines.search(/mise run e2e "\$APP"/);
  assert.ok(build >= 0 && suites > build, 'build, then e2e');
  // Nothing before the build reads the shared cache: no check and no test in this job.
  assert.doesNotMatch(lines, /mise run (check|test)|turbo run/);
  // The key reaches the build alone.
  const keyed = (e2e?.steps ?? []).filter((s) => s.run && JSON.stringify(s.env ?? {}).includes('SERVER_ACTIONS'));
  assert.deepEqual(
    keyed.map((s) => s.run),
    ['mise run build "$APP"'],
  );
  // The suites' browsers are installed only for an app that has a suite.
  const browser = (e2e?.steps ?? []).find((s) => /playwright install/.test(s.run ?? ''));
  assert.equal(browser?.if, "${{ join(matrix.suites, '') != '' }}");
  // In each suite's directory: two suites may pin two Playwrights, whose browsers differ.
  assert.equal(browser?.env?.SUITES, "${{ join(matrix.suites, ' ') }}");
  assert.match(browser?.run ?? '', /for suite in \$SUITES; do/);
  assert.deepEqual(needsOf(jobs.cleanup).sort(), ['e2e', 'plan']);
});

// What no machine here can show, since only a runner evaluates `if`, names an artifact and stores it: the shape of the
// step that keeps a failed suite's results. newborns/pipeline.test.ts shows what the step's path finds after a suite
// failed in a newborn, for an app with one suite and one with two.
test('_e2e.yml keeps the results of a failed suite: one upload per app and attempt, only after its E2E step failed, for a few days', () => {
  const steps = reusable('_e2e.yml').jobs.e2e?.steps ?? [];
  const suiteAt = steps.findIndex((s) => s.run === 'mise run e2e "$APP"');
  const uploads = steps.filter((s) => s.uses?.startsWith('actions/upload-artifact@'));
  assert.equal(uploads.length, 1);
  const [upload] = uploads;
  // The last step, after the suites; pinned by its major, as the job's other actions of GitHub's own are.
  assert.ok(suiteAt >= 0 && steps.at(-1) === upload, 'the upload follows the E2E step and ends the job');
  // v6 and later run on Node 24 and need Actions Runner 2.327.1, which the environment image passes; the major chosen.
  assert.equal(upload?.uses, 'actions/upload-artifact@v7');
  // Only where the E2E step ran and failed: failure() lifts the default success(), and the step's conclusion is
  // `failure` only where it failed, `skipped` where an earlier step failed, `success` on a green run.
  const suite = steps[suiteAt];
  assert.equal(suite?.id, 'e2e');
  assert.equal(upload?.if, "${{ failure() && steps.e2e.conclusion == 'failure' }}");
  // The failure stays the job's: neither step continues on error.
  for (const step of [suite, upload]) assert.equal(step?.['continue-on-error'], undefined, step?.name);
  // Each suite's test-results/ under the suite's directory name: after the wildcard the artifact keeps the path, so
  // two suites of one app never meet; the app and the attempt name the artifact, so two apps of a run, or a re-run of
  // the job, never do. Hidden files stay out (Playwright's .last-run.json).
  assert.equal(upload?.with?.path, 'e2e/*/test-results/');
  assert.equal(upload?.with?.name, 'e2e-${{ matrix.app }}-attempt-${{ github.run_attempt }}');
  assert.equal(upload?.with?.['include-hidden-files'], undefined);
  // A suite that failed before Playwright wrote anything (no build output, no browser) uploads nothing, and says nothing.
  assert.equal(upload?.with?.['if-no-files-found'], 'ignore');
  assert.equal(upload?.with?.['retention-days'], 5);
});

test("the suite's generated config writes its results to test-results/ beside it and no report directory, which the upload would miss", async () => {
  const config = textOf(await renderBundled(['e2e-playwright'], { app: '@acme/web' }), 'playwright.config.ts');
  // Playwright's own default for outputDir: test-results beside the package.json; the list reporter writes no file.
  assert.doesNotMatch(config, /outputDir/);
  assert.match(config, /reporter: 'list'/);
});

test("_e2e.yml's header says in one line what a failed suite uploads", () => {
  const header = readFileSync(join(WORKFLOWS, '_e2e.yml'), 'utf8').split('\non:')[0] ?? '';
  const lines = header.split('\n').filter((line) => /test-results/.test(line));
  assert.equal(lines.length, 1, header);
  // One sentence: as generated, the error, the spec's source and the page's text; with the repo's own settings, more.
  const sentence = /^# Uploaded[^.]*\.(?:\n|$)/m.exec(header.replace(/\n# (?=[^\n])/g, ' '))?.[0] ?? '';
  for (const what of ['test-results/', 'page', 'traces', 'screenshots', 'videos', 'read the repository'])
    assert.ok(sentence.includes(what), `${what}: ${sentence}`);
});

test('_publish-deploy.yml publishes on a small runner with the trusted cache, deploys after it, and reads no candidate registry', () => {
  const { jobs } = reusable('_publish-deploy.yml');
  assert.deepEqual(Object.keys(jobs), ['publish', 'display-versions', 'deploy', 'tag-display-version']);
  const publish = jobs.publish;
  assert.match(publish?.['runs-on'] ?? '', /'ci-small'/);
  assert.deepEqual(caches(publish), ['trusted']);
  // The trusted cache exactly where publish builds from the output, whose restore reads it; the plan's context is publish's.
  const step = (publish?.steps ?? []).find((s) => s.uses?.endsWith('/.github/actions/turbo-cache'));
  assert.equal(step?.if, "${{ matrix.build && matrix.context == 'output' }}");
  assert.match(runs(publish), /plx-ci publish "\$APP" "\$HASH" "\$GITHUB_SHA" --context "\$CONTEXT"/);
  const publishStep = (publish?.steps ?? []).find((s) => /plx-ci publish/.test(s.run ?? ''));
  assert.equal(publishStep?.env?.CONTEXT, '${{ matrix.context }}');
  assert.ok(needsOf(jobs.deploy).includes('publish'));
  for (const name of ['_e2e.yml', '_publish-deploy.yml']) {
    const text = readFileSync(join(WORKFLOWS, name), 'utf8');
    assert.doesNotMatch(
      text,
      /plx-ci (registry|test|build)\b|bucket-registry|CI_REGISTRY|test-<hash>|--cache-from/,
      name,
    );
  }
});

test('_e2e.yml: the plan asks the trusted cache, the large jobs are the apps with work, publish gets every app', () => {
  const workflow = reusable('_e2e.yml') as ReturnType<typeof reusable> & {
    on: { workflow_call: { outputs: Record<string, { value: string }> } };
  };
  const { plan, e2e, cleanup } = workflow.jobs;
  // The trusted cache, before the plan, and nothing else of a cache.
  assert.deepEqual(caches(plan), ['trusted']);
  const steps = plan?.steps ?? [];
  const cacheAt = steps.findIndex((s) => s.uses?.endsWith('/.github/actions/turbo-cache'));
  const planAt = steps.findIndex((s) => /plx-ci plan/.test(s.run ?? ''));
  assert.ok(cacheAt >= 0 && planAt > cacheAt, 'the cache step precedes the plan');
  // § 5.3: the plan job builds, checks, tests and installs nothing that could bring an output into its tree; a trial of
  // unreleased tooling installs tooling's own packages into .plx-ci, no package of the repo's.
  const own = { ...plan, steps: steps.filter((s) => !(s.if ?? '').includes("inputs.tooling-ref != ''")) };
  assert.doesNotMatch(runs(own), /mise run|pnpm (install|i\b)|turbo run/);
  // The large jobs: the plan's matrix, skipped as a job where it is empty, since an empty matrix is no job.
  assert.equal(e2e?.if, "${{ needs.plan.outputs.matrix != '[]' }}");
  assert.equal(
    (e2e as { strategy?: { matrix?: { include?: string } } }).strategy?.matrix?.include,
    '${{ fromJSON(needs.plan.outputs.matrix) }}',
  );
  assert.match(cleanup?.if ?? '', /needs\.plan\.outputs\.matrix == '\[\]'/);
  const instances = steps.find((s) => /hybrid create-instances/.test(s.run ?? ''));
  assert.equal(instances?.env?.MATRIX, '${{ steps.plan.outputs.matrix }}');
  // Publish fans out over every app, the ones without a large job among them.
  assert.equal(workflow.on.workflow_call.outputs.apps?.value, '${{ jobs.plan.outputs.apps }}');
  const publish = reusable('_publish-deploy.yml').jobs.publish;
  assert.match(publish?.if ?? '', /inputs\.apps != '\[\]'/);
});

// The callers a template renders against the reusable workflows of this repo: actionlint checks this repo's
// own workflows and never a rendered file, and the test setup has no place that lints rendered files, so the
// YAML of both sides is read here.

interface Declared {
  required?: boolean;
  default?: unknown;
}
interface Callable {
  on: { workflow_call: { inputs?: Record<string, Declared>; secrets?: Record<string, Declared> } };
}

/** What a caller owes and may pass a reusable workflow: its declared inputs and secrets, and the names it requires. */
function contractOf(name: string): {
  inputs: string[];
  secrets: string[];
  required: string[];
  requiredSecrets: string[];
} {
  const { inputs = {}, secrets = {} } = (parse(readFileSync(join(WORKFLOWS, name), 'utf8')) as Callable).on
    .workflow_call;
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

test('every caller a template renders passes what the reusable workflow declares, and everything it requires', async () => {
  const templates = [
    ['repo-turbo', CHOICES['repo-turbo']],
    ['repo-operations', CHOICES['repo-operations']],
  ] as const;
  let callers = 0;
  for (const [repo, choices] of templates) {
    const alone = [await readTree(join(templatesRoot(), repo))];
    const beside = [...alone, await readTree(join(templatesRoot(), 'updates'))];
    for (const { answers, result } of distinct(choices, (a: Answers) => renderTrees(beside, a))) {
      for (const path of pathsOf(result).filter((p) => p.startsWith('.github/workflows/'))) {
        const jobs = (parse(textOf(result, path)) as { jobs: Record<string, Job & { secrets?: unknown }> }).jobs;
        for (const [name, job] of Object.entries(jobs)) {
          const workflow = /^plexus-ms\/tooling\/\.github\/workflows\/([^@]+)@/.exec(job.uses ?? '')?.[1];
          if (!workflow) continue;
          callers++;
          const where = `${repo} ${JSON.stringify(answers)}: ${path} job ${name} calls ${workflow}`;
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
    }
  }
  assert.ok(callers > 20, `${callers} callers read`);
});
