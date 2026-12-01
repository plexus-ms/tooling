// The plan of a run (§ 8 PLX-Delivery): every app's build hash from one Turbo
// dry run, a look-up of `build-<hash>` in the forge's registry, and, from the
// same dry run with the trusted cache named, whether the cache holds the
// tasks an app's large job would run. That leaves one leg per app, which
// publish fans out over: `build`, the image is missing and publish makes it,
// or the image is there and publish adds the commit's tag; what publish makes
// it from, `output`, the directory the app's build leaves (an app from
// app-nextjs, by its marker), or `pruned`, a pruned context its Dockerfile
// builds itself from (§ 4 PLX-Delivery); the directories of the app's E2E
// suites, none or several, for the large job's browsers; and `large`, whether
// the app gets a large job, its e2e job. The suites are what `mise run e2e
// <app>` runs: the packages whose e2e task Turbo has wait for the app's build.
//
// An app's large job has work when a task it would run is a MISS in the
// trusted cache and its result is needed. The e2e of each of the app's suites
// is always needed; the app's build output is needed when the app has one or
// more suites, which start it, and when the image is missing and is built from
// the output, which publish restores. So an app with suites gets a large job
// when its build or the e2e of any of its suites is a MISS; one without a
// suite, built from the output, when its image is missing and its build is a
// MISS; one with a Dockerfile of its own and no suite never, since its publish
// builds itself. A MISS is Turbo's word: an entry not found, or a cache that
// did not answer for it, and the plan's line for the app says no more.
// A task the package does not define (`<NONEXISTENT>`) is no MISS that asks
// for a job. What the plan cannot find out counts as work: without a turbow
// to name the cache, with the cache `none` or no cache step, with a dry run
// that gives no cache status, every status is unknown and counts as a MISS,
// and the plan says why in one line. A server that does not answer gives a
// MISS for every task in Turbo's dry run, which is work all the same; the
// plan reads Turbo's warning for its line.
//
// The plan asks the cache the way the repo's verbs reach it: through the
// repo's own `./turbow trusted`, which names the server its job announced
// (PLX_TURBO_TRUSTED and its token, the team from origin) in a job of the
// forge, and the shared server elsewhere, as a build there would; with the
// Turbo the lockfile has first on its PATH, run by npx without an install. A
// dry run only asks: it sends a HEAD request per task, beside a status
// request and an empty listing, and restores and writes nothing (seen against
// the cache server the step starts, brunojppb/turbo-cache-server 5.0.4).
// That Turbo's dry run gives each task `cache: { status: 'HIT' | 'MISS' }`
// when a remote cache is named is not in its documentation of `--dry`; it is
// what Turbo 2.11.13 does, and planCache.test.ts holds the shape, so that a
// Turbo that changes it gives every app its job rather than none.
//
// Each leg names the runner of its large job, from the strategy: the forge's,
// a large slot, or, under hybrid, the one label of an instance `hybrid
// create-instances` then creates for it. With a deploy asked for, the plan
// also says which environment the run deploys into and where each app deploys
// there, from the operations repo's inventory. The plan decides and launches
// nothing: its result is the matrices the jobs fan out over. No test hash is
// computed and nothing records that an image was tested: that publish follows
// the e2e jobs is the order of the jobs.
//
// The hash is the build's own only when the dry run sees what the build sees:
// the Turbo the lockfile has, run with no node_modules, and the environment
// of the repo's mise, which gives PLX_PLATFORM to every task (§ 1.10 of the
// app's build hash). Without PLX_PLATFORM the plan refuses: its hash would be
// one no build ever has.
import type { Context, EnvironmentTargets } from '@plexus-ms/lib';
import { ExecError, MARKER_FILE, parseMarkerConfig, run as step, UsageError, write } from '@plexus-ms/lib';
import { parseAllDocuments } from 'yaml';
import { craneDigest, imageName } from './registry.ts';
import { runnerOf, type Strategy } from './strategy.ts';

/** Whether the trusted cache holds an app's build, and the e2e of every one of its suites (true where it has none). */
export interface Cached {
  build: boolean;
  e2e: boolean;
}

/** One app's build hash, Turbo's hash of its package's build task, the directories of its E2E suites, and what the cache holds. */
export interface Hash {
  app: string;
  hash: string;
  suites: string[];
  /** Absent where the dry run said nothing of the cache for one of these tasks: every one of them unknown. */
  cached?: Cached;
  /** With `cached`: whether the cache holds each task, `build` and each suite's directory, in that order. */
  hits?: Record<string, boolean>;
}

/** Turbo's marker for a task whose script the package does not define. */
const NONEXISTENT = '<NONEXISTENT>';

interface DryTask {
  taskId: string;
  package: string;
  hash: string;
  command?: string;
  directory?: string;
  dependencies?: string[];
  cache?: { status?: string };
}

/** Whether the dry run says if the cache holds the task. */
const told = (t: DryTask): boolean => t.cache?.status === 'HIT' || t.cache?.status === 'MISS';

/** The tasks of a dry run that exist, and the first of them that has no cache status, if any. */
function tasksOf(dryRun: string): { tasks: DryTask[]; unknown?: string } {
  const tasks = ((JSON.parse(dryRun) as { tasks?: DryTask[] }).tasks ?? []).filter((t) => t.command !== NONEXISTENT);
  return { tasks, unknown: tasks.find((t) => !told(t))?.taskId };
}

/**
 * The build hashes from Turbo's dry run (`turbo run build e2e --dry-run=json`),
 * per app, by its package's name; the directories of the packages whose e2e
 * task waits for that build, its suites, sorted; and whether the cache holds
 * the build and each suite's e2e, where the dry run gives every one of them a
 * cache status.
 */
export function hashesOf(dryRun: string, packages: Record<string, string>): Hash[] {
  const { tasks } = tasksOf(dryRun);
  return Object.entries(packages).flatMap(([app, name]) => {
    const build = tasks.find((t) => t.package === name && t.taskId.endsWith('#build'));
    if (!build) return [];
    const suites = tasks
      .filter((t) => t.taskId.endsWith('#e2e') && t.dependencies?.includes(build.taskId))
      .sort((x, y) => (x.directory ?? '').localeCompare(y.directory ?? ''));
    const hit = (t: DryTask) => t.cache?.status === 'HIT';
    const known = told(build) && suites.every(told);
    const cached = known
      ? {
          cached: { build: hit(build), e2e: suites.every(hit) },
          hits: Object.fromEntries([['build', hit(build)], ...suites.map((t) => [t.directory ?? t.taskId, hit(t)])]),
        }
      : {};
    return [{ app, hash: build.hash, suites: suites.map((t) => t.directory ?? ''), ...cached }];
  });
}

/** The apps of a checkout: the directories under apps/, sorted. */
export async function appsOf(ctx: Context, dir: string): Promise<string[]> {
  let entries: { name: string; directory: boolean }[];
  try {
    entries = await ctx.readDir(`${dir}/apps`);
  } catch {
    throw new UsageError(`${dir} has no apps/: the plan reads the apps of an app repo there`);
  }
  return entries
    .filter((e) => e.directory)
    .map((e) => e.name)
    .sort();
}

/** The name of an app's package, `apps/<app>/package.json`: what Turbo calls it. */
export async function packageName(ctx: Context, dir: string, app: string): Promise<string> {
  const pkg = JSON.parse(await ctx.readFile(`${dir}/apps/${app}/package.json`)) as { name?: string };
  if (!pkg.name) throw new UsageError(`apps/${app}/package.json has no name`);
  return pkg.name;
}

/**
 * Turbo at the version the repo's lockfile has for its root, `turbo@<version>`,
 * which npx runs without an install. pnpm 11 and later write the package
 * manager's own document before the workspace's; the workspace's is the one
 * whose root lists turbo.
 */
export async function turboOf(ctx: Context, dir: string): Promise<string> {
  const text = await ctx.readFile(`${dir}/pnpm-lock.yaml`);
  for (const doc of parseAllDocuments(text)) {
    const lock = (Array.isArray(doc) ? undefined : doc.toJS()) as {
      importers?: Record<string, { devDependencies?: Record<string, { version?: string }> }>;
    } | null;
    const version = lock?.importers?.['.']?.devDependencies?.turbo?.version;
    if (version) return `turbo@${version}`;
  }
  throw new UsageError('pnpm-lock.yaml locks no turbo for the workspace root, which the repo’s verbs run');
}

/** A hash with nothing known of the cache. */
const forgotten = ({ cached: _, hits: __, ...hash }: Hash): Hash => hash;

/** The hashes, and why the plan could not ask the trusted cache, empty where it could. */
export interface Hashes {
  hashes: Hash[];
  why: string;
}

/**
 * The build hashes, suites and cache statuses of `apps`, from one dry run of
 * the Turbo the lockfile has, in `env`, the repo's mise environment: through
 * the repo's turbow, which names the trusted cache, where the checkout has
 * one; else, or where turbow cannot name it, a dry run that asks no cache.
 */
export async function readHashes(
  ctx: Context,
  dir: string,
  apps: string[],
  env: NodeJS.ProcessEnv = process.env,
): Promise<Hashes> {
  if (!env.PLX_PLATFORM)
    throw new UsageError(
      'PLX_PLATFORM is empty: the plan runs in the repo’s mise environment, as its build does (after `mise install`, or under `mise exec`), or its hashes are ones no build has',
    );
  const packages: Record<string, string> = {};
  for (const app of apps) packages[app] = await packageName(ctx, dir, app);
  const turbo = await turboOf(ctx, dir);
  const dry = ['run', 'build', 'e2e', '--dry-run=json'];
  const unasked = async (why: string): Promise<Hashes> => {
    const out = await ctx.read('npx', ['--yes', turbo, ...dry], { cwd: dir, env });
    return { hashes: hashesOf(out, packages).map(forgotten), why };
  };
  try {
    await ctx.readFile(`${dir}/turbow`);
  } catch {
    return unasked('the checkout has no turbow to name the trusted cache with');
  }
  // turbow runs `turbo` from the PATH: the lockfile's, through npx, in a directory of its own first.
  const shim = ((await ctx.stage(step('mktemp', ['-d', '-t', 'plx-ci-turbo-XXXXXX']))) ?? '').trim();
  const errors = `${shim}/turbow.err`;
  await ctx.stage(write(`${shim}/turbo`, `#!/bin/sh\nexec npx --yes ${turbo} "$@"\n`));
  await ctx.stage(step('chmod', ['755', `${shim}/turbo`]));
  const lines = async () => (await ctx.readFile(errors).catch(() => '')).split('\n');
  const said = async () => (await lines()).find((l) => l.startsWith('turbow:'))?.replace(/^turbow:\s*/, '') ?? '';
  // Turbo's own warning where the server it was named does not answer (2.11.13); its statuses are then all MISS.
  const unavailable = async () =>
    (await lines()).find((l) => /Remote caching unavailable/.test(l))?.replace(/^\s*WARNING\s*•?\s*/, '');
  try {
    const out = await ctx.read('sh', ['-c', 'exec ./turbow "$@" 2>"$0"', errors, 'trusted', ...dry], {
      cwd: dir,
      env: { ...env, PATH: `${shim}:${env.PATH ?? ''}` },
    });
    const line = await said();
    const without = /^without a remote cache: (.*)$/.exec(line)?.[1];
    const why = without ?? (await unavailable());
    if (why !== undefined) return { hashes: hashesOf(out, packages).map(forgotten), why };
    const { unknown } = tasksOf(out);
    if (unknown !== undefined)
      return {
        hashes: hashesOf(out, packages),
        why: `Turbo’s dry run (${turbo}) gave no cache status for ${unknown}`,
      };
    return { hashes: hashesOf(out, packages), why: '' };
  } catch (error) {
    if (!(error instanceof ExecError)) throw error;
    // turbow's own words, its last line: the reason it gives, or what failed under it.
    const last = (await lines())
      .filter((l) => l.trim() !== '')
      .at(-1)
      ?.replace(/^turbow:\s*/, '');
    return unasked(`turbow failed: ${last ?? error.message.split('\n')[0]}`);
  } finally {
    await ctx.stage(step('rm', ['-rf', shim]));
  }
}

/** What publish makes an app's image from: the directory its build leaves, or a pruned context its own Dockerfile builds in. */
export type ImageContext = 'output' | 'pruned';

/** An app's image context: `output` where its marker lists the template app-nextjs, whose Dockerfile only copies the build output; `pruned` otherwise. */
export async function imageContextOf(ctx: Context, dir: string, app: string): Promise<ImageContext> {
  const path = `apps/${app}/${MARKER_FILE}`;
  let marker: string;
  try {
    marker = await ctx.readFile(`${dir}/${path}`);
  } catch {
    return 'pruned';
  }
  try {
    return (parseMarkerConfig(marker).templates ?? []).includes('app-nextjs') ? 'output' : 'pruned';
  } catch (error) {
    throw new UsageError(`${path}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** The run a plan is for; names the instances under hybrid. */
export interface Run {
  runId: string;
  attempt: string;
}

/** One app of the run: the runner of its e2e job, and what its publish does. */
export interface Leg {
  app: string;
  /** The build hash: the image's tag `build-<hash>`. */
  hash: string;
  /** The runner the app's e2e job asks for. */
  runner: string;
  /** The directories of the app's E2E suites, none for none. */
  suites: string[];
  /** What publish makes the image from. */
  context: ImageContext;
  /** The forge's registry lacks `build-<hash>`: publish builds the image; else it tags the one there. */
  build: boolean;
  /** The app gets a large job: a task of it is a MISS in the trusted cache, or unknown, and its result is needed. */
  large: boolean;
}

/** A deploy job: one app, where it deploys in the run's environment, and the image the run publishes. */
export interface DeployLeg {
  app: string;
  host: string;
  image: string;
}

/** The runner of each app's e2e job, before the checkout and the registry are read. */
export function legsOf(
  apps: string[],
  hashes: Hash[],
  strategy: Strategy,
  run: Run,
): Omit<Leg, 'context' | 'build' | 'large'>[] {
  return apps.map((app) => {
    const found = hashes.find((h) => h.app === app);
    if (!found) throw new UsageError(`no build hash for ${app}; is it an app package of the workspace?`);
    const runner = runnerOf(strategy, 'large', `exo-large-${run.runId}-${app}-${run.attempt}`);
    return { app, hash: found.hash, runner, suites: found.suites };
  });
}

/**
 * The environment a run deploys into (§ 3 PLX-Delivery): `given` when the
 * caller stands in for an environment branch, else main is production and
 * develop is staging, on a push or a run by hand; anything else, a pull
 * request among it, deploys nowhere.
 */
export function environmentOf(event: string, ref: string, given = ''): string {
  if (given) return given;
  if (event !== 'push' && event !== 'workflow_dispatch') return '';
  return ref === 'main' ? 'production' : ref === 'develop' ? 'staging' : '';
}

/** The deploy legs: one per planned app with a target in the environment; the rest have no deployment there. */
export function deployLegsOf(
  apps: string[],
  targets: EnvironmentTargets,
  prefix: string,
  sha: string,
): { legs: DeployLeg[]; without: string[] } {
  const legs: DeployLeg[] = [];
  const without: string[] = [];
  for (const app of apps) {
    const host = targets[app];
    if (host === undefined) without.push(app);
    else legs.push({ app, host, image: `${imageName(prefix, app)}:${sha}` });
  }
  return { legs, without };
}

export interface Plan {
  /** One per app: what publish fans out over, and, those with `large`, the large jobs. */
  legs: Leg[];
  /** The environment the run deploys into, empty for none. */
  environment: string;
  /** The deploys of the run, empty without an environment. */
  deploys: DeployLeg[];
}

export interface PlanOptions {
  apps: string[];
  hashes: Hash[];
  strategy: Strategy;
  /** Where the published images live, `ghcr.io/<owner>`. */
  prefix: string;
  run: Run;
  /** With a deploy asked for: the environment, its targets, and the commit the deploys take. */
  deploy?: { environment: string; targets: EnvironmentTargets; sha: string };
}

/** The plan of `dir`, a checkout: a leg per app, its image looked up in the forge's registry, and the deploys. */
export async function plan(ctx: Context, dir: string, options: PlanOptions): Promise<Plan> {
  const { apps, hashes, strategy, prefix, run } = options;
  const result: Plan = { legs: [], environment: options.deploy?.environment ?? '', deploys: [] };
  for (const leg of legsOf(apps, hashes, strategy, run)) {
    const ref = `${imageName(prefix, leg.app)}:build-${leg.hash}`;
    const build = (await craneDigest(ctx, ref)) === undefined;
    ctx.say(`${leg.app}: ${ref} ${build ? 'is missing; publish builds it' : 'exists; publish tags it'}`);
    const context = await imageContextOf(ctx, dir, leg.app);
    const found = hashes.find((h) => h.app === leg.app);
    const large = hasWork({ suites: leg.suites, context, build }, found?.cached);
    ctx.say(`${leg.app}: ${holds(found?.hits)}; ${large ? 'a large job' : 'no large job'}`);
    result.legs.push({ ...leg, context, build, large });
  }
  if (options.deploy?.environment) {
    const { environment, targets, sha } = options.deploy;
    const { legs, without } = deployLegsOf(apps, targets, prefix, sha);
    result.deploys = legs;
    for (const app of without) ctx.say(`${app} has no deployment in ${environment}; nothing to deploy`);
  }
  return result;
}

/** Whether an app's large job has work (see the top): a task it would run is a MISS, or unknown, and its result is needed. */
export function hasWork(leg: Pick<Leg, 'suites' | 'context' | 'build'>, cached: Cached | undefined): boolean {
  const buildMiss = !cached?.build;
  if (leg.suites.length > 0) return buildMiss || !cached?.e2e;
  return leg.context === 'output' && leg.build && buildMiss;
}

/**
 * What the dry run said of an app's tasks, as the plan says it: Turbo's HIT or
 * MISS for each, a MISS being an entry not found, or a cache that did not
 * answer for it (a server that answers 500 gives a MISS without a warning).
 */
function holds(hits: Record<string, boolean> | undefined): string {
  if (!hits) return 'the trusted cache was not asked';
  const said = Object.entries(hits).map(([task, hit]) => `${task} ${hit ? 'HIT' : 'MISS'}`);
  const miss = Object.values(hits).includes(false) ? ' (a MISS: not found, or not answered)' : '';
  return `in the trusted cache, ${said.join(', ')}${miss}`;
}

/** The outputs of a plan for the workflow: the large jobs' matrix, every app for publish, the deploys, the environment. */
export function outputsOf(result: Plan): Record<'matrix' | 'apps' | 'deploys' | 'environment', string> {
  return {
    matrix: JSON.stringify(result.legs.filter((l) => l.large)),
    apps: JSON.stringify(result.legs),
    deploys: JSON.stringify(result.deploys),
    environment: result.environment,
  };
}
