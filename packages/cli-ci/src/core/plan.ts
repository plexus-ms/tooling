// The plan of a run (§ 8 PLX-Delivery): every app's build hash from one Turbo
// dry run, and a look-up of `build-<hash>` in the forge's registry, which
// leaves one leg per app. Every app's leg runs its e2e job, whatever the
// registry holds: a suite or a test file is no input of the app's build, so
// only Turbo's cache in that job knows whether there is anything to run. What
// the registry decides is publish's share of the leg: `build`, the image is
// missing and publish makes it, or the image is there and publish adds the
// commit's tag. A leg also says what publish makes the image from, `output`,
// the directory the app's build leaves (an app from app-nextjs, by its
// marker), or `pruned`, a pruned context its Dockerfile builds itself from (§
// 4 PLX-Delivery), which publish is handed; and the directory of the app's
// E2E suite, empty for none, for its e2e job's browser. A suite is what
// `mise run e2e <app>` runs: a package whose e2e task Turbo has wait for the
// app's build, read from the same dry run, of `build` and `e2e`; the e2e
// tasks' hashes are not used. Each leg names the runner of its e2e job, from
// the strategy: the forge's, a large slot, or, under hybrid, the one label of
// an instance `hybrid create-instances` then creates for it. With a deploy
// asked for, the plan also says which environment the run deploys into and
// where each app deploys there, from the operations repo's inventory. The
// plan decides and launches nothing: its result is the matrices the jobs fan
// out over. No test hash is computed and nothing records that an image was
// tested: that publish follows the e2e job is the order of the jobs.
//
// The hash is the build's own only when the dry run sees what the build sees:
// the Turbo the lockfile has, run with no node_modules, and the environment
// of the repo's mise, which gives PLX_PLATFORM to every task (§ 1.10 of the
// app's build hash). Without PLX_PLATFORM the plan refuses: its hash would be
// one no build ever has.
import type { Context, EnvironmentTargets } from '@plexus-ms/lib';
import { MARKER_FILE, parseMarkerConfig, UsageError } from '@plexus-ms/lib';
import { parseAllDocuments } from 'yaml';
import { craneDigest, imageName } from './registry.ts';
import { runnerOf, type Strategy } from './strategy.ts';

/** One app's build hash, Turbo's hash of its package's build task, and the directory of its E2E suite, empty for none. */
export interface Hash {
  app: string;
  hash: string;
  suite: string;
}

/** Turbo's marker for a task whose script the package does not define. */
const NONEXISTENT = '<NONEXISTENT>';

/**
 * The build hashes from Turbo's dry run (`turbo run build e2e --dry-run=json`),
 * per app, by its package's name, and the directory of the first package
 * whose e2e task waits for that build.
 */
export function hashesOf(dryRun: string, packages: Record<string, string>): Hash[] {
  const data = JSON.parse(dryRun) as {
    tasks?: {
      taskId: string;
      package: string;
      hash: string;
      command?: string;
      directory?: string;
      dependencies?: string[];
    }[];
  };
  const tasks = (data.tasks ?? []).filter((t) => t.command !== NONEXISTENT);
  return Object.entries(packages).flatMap(([app, name]) => {
    const build = tasks.find((t) => t.package === name && t.taskId.endsWith('#build'));
    if (!build) return [];
    const suites = tasks
      .filter((t) => t.taskId.endsWith('#e2e') && t.dependencies?.includes(build.taskId))
      .map((t) => t.directory ?? '')
      .sort();
    return [{ app, hash: build.hash, suite: suites[0] ?? '' }];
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

/** The build hashes and suites of `apps`, from the dry run of the Turbo the lockfile has, in `env`, the repo's mise environment. */
export async function readHashes(
  ctx: Context,
  dir: string,
  apps: string[],
  env: NodeJS.ProcessEnv = process.env,
): Promise<Hash[]> {
  if (!env.PLX_PLATFORM)
    throw new UsageError(
      'PLX_PLATFORM is empty: the plan runs in the repo’s mise environment, as its build does (after `mise install`, or under `mise exec`), or its hashes are ones no build has',
    );
  const packages: Record<string, string> = {};
  for (const app of apps) packages[app] = await packageName(ctx, dir, app);
  const turbo = await turboOf(ctx, dir);
  const out = await ctx.read('npx', ['--yes', turbo, 'run', 'build', 'e2e', '--dry-run=json'], { cwd: dir, env });
  return hashesOf(out, packages);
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
  /** The directory of the app's E2E suite, empty for none. */
  suite: string;
  /** What publish makes the image from. */
  context: ImageContext;
  /** The forge's registry lacks `build-<hash>`: publish builds the image; else it tags the one there. */
  build: boolean;
}

/** A deploy job: one app, where it deploys in the run's environment, and the image the run publishes. */
export interface DeployLeg {
  app: string;
  host: string;
  image: string;
}

/** The runner of each app's e2e job, before the checkout and the registry are read. */
export function legsOf(apps: string[], hashes: Hash[], strategy: Strategy, run: Run): Omit<Leg, 'context' | 'build'>[] {
  return apps.map((app) => {
    const found = hashes.find((h) => h.app === app);
    if (!found) throw new UsageError(`no build hash for ${app}; is it an app package of the workspace?`);
    const runner = runnerOf(strategy, 'large', `exo-large-${run.runId}-${app}-${run.attempt}`);
    return { app, hash: found.hash, runner, suite: found.suite };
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
  /** One per app: what its e2e job and its publish fan out over. */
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
    result.legs.push({
      ...leg,
      context: await imageContextOf(ctx, dir, leg.app),
      build,
    });
  }
  if (options.deploy?.environment) {
    const { environment, targets, sha } = options.deploy;
    const { legs, without } = deployLegsOf(apps, targets, prefix, sha);
    result.deploys = legs;
    for (const app of without) ctx.say(`${app} has no deployment in ${environment}; nothing to deploy`);
  }
  return result;
}
