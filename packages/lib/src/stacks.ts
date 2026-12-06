// The stacks of a repo: the one place that knows where they live. A tool that
// needs a repo's stacks calls `loadStacks` and does not look for a compose
// file itself.
//
// A stack is one compose file of zero or more apps and other services, the
// unit of deployment. A repo holds one stack at `stack/compose.yaml`, which
// has the repo's name, or several at `stacks/<name>/compose.yaml`, each named
// after its directory. No compose file of a stack lives at the repo's root or
// inside an app. A stack's directory may hold `compose.dev.yaml`, which is
// reported (`dev`) and never read, a `PLEXUS.md`, whose frontmatter is
// returned as `marker`, and one `<name>.yaml` per environment, returned as
// `environments` (environments.ts states the file's shape). An app is a directory under `apps/` that holds a
// `Dockerfile`.
//
// The repo's name is the `repo` key (REPO_KEY) of its root `PLEXUS.md`, a non-empty
// string, and never the name of the directory at `root`: a checkout in a
// worktree or under another name is the same repo. Where `stack/` exists and
// the root marker has no such key, the repo's name is unknown, so `stack/` has
// no name and is not returned, and `no-repo-name` is reported; `RepoStacks.name`
// is absent. A repo with `stacks/` or with no stack needs no `repo` key, and has
// the name the key gives where it has one.
//
// `RepoStacks.prefixes` lists the registry prefixes, so that a tool can tell a pinned image of
// the repo's own registry from a third party's.
//
// A compose file names the image of each app as `<registry>/<app>:${PLEXUS_TAG}`
// (TAG_VARIABLE), or with an error message, `${PLEXUS_TAG:?…}`, which compose
// shows to whoever runs the file unrendered. That image name is the whole mapping from a service to its
// app: `apps` lists the services whose image has the tag variable and names an
// app of the repo, `pinned` those whose image does not have it. The repo's
// registry prefixes are the paths before the last segment of every image with
// the tag variable in any of its compose files; no environment variable or
// other file is read for it. Any other tag, such as `${PLEXUS_TAG:-dev}`,
// makes the image a literal pin. A service that has
// no `image:` (it only builds) is not seen. `include` is not followed and an
// `extends` that names a `file:` is read as written, so the services they
// bring are not seen; an app that only they use is reported as unused.
//
// What the loader reports as a problem, and never throws:
//   both-layouts          `stack/` and `stacks/` are both present
//   lone-stack-directory  exactly one directory under `stacks/`
//   no-compose            a stack directory without `compose.yaml`
//   no-repo-name          `stack/` exists and the root marker has no string
//                         `repo`
//   bad-name              a stack name that is no Compose project name
//                         (lowercase letters, digits, `-` and `_`, starting
//                         with a letter or digit)
//   bad-compose           a `compose.yaml` that is not YAML compose can read
//   bad-environment-file  a `<name>.yml` in a stack's directory, which is no
//                         environment file; the problem says to name it `.yaml`
//   unused-app            an app that no stack uses
//   unknown-app           a service whose image carries the tag variable and
//                         names no app, or whose pinned image is in a registry
//                         prefix of the repo and names no app
// Both layouts are read when both are present, and a directory without a
// compose file is still a stack, so that every problem is found in one run.
import { join, relative, resolve } from 'node:path';
import { type Compose, parseCompose } from './compose.ts';
import type { Context } from './context.ts';
import { type Environment, readEnvironments } from './environments.ts';
import { MARKER_FILE, splitFrontmatter } from './marker.ts';
import { APPS_DIR } from './model.ts';
import { isDirectory } from './overview.ts';

/** The names of a stack's compose files: the one the deploy reads, and the one a developer runs locally. */
export const COMPOSE_FILE = 'compose.yaml';
export const DEV_COMPOSE_FILE = 'compose.dev.yaml';

/** The key of the root marker that names the repo; a key of the marker's own, no question of a template. */
export const REPO_KEY = 'repo';

/** The tag variable of a compose file's own images, bare; the loader also reads it with an error message (`TAGGED`). */
export const TAG_VARIABLE = '${PLEXUS_TAG}';

/** A service that runs an image of one of the repo's apps. */
export interface StackApp {
  service: string;
  /** The app's name: the image's name. */
  app: string;
}

/** A service that runs an image pinned literally. */
export interface StackPin {
  service: string;
  image: string;
}

/** A stack: one compose file, the unit of deployment. */
export interface Stack {
  /** Its name: the repo's for `stack/`, the directory's under `stacks/`. */
  name: string;
  /** Its directory, absolute. */
  dir: string;
  /** Its `compose.yaml`, absolute. */
  compose: string;
  /** Whether the directory holds a `compose.dev.yaml`. */
  dev: boolean;
  /** The frontmatter of the directory's `PLEXUS.md`; absent where there is none or it cannot be read. */
  marker?: Record<string, unknown>;
  /** The services that run an app of the repo, in the file's order. */
  apps: StackApp[];
  /** The services that run an image pinned literally, in the file's order. */
  pinned: StackPin[];
  /** Its environments, by name: the `<name>.yaml` files of the directory (environments.ts). */
  environments: Environment[];
}

/** What a repo's stacks are and what is wrong with how they are laid out. */
export interface RepoStacks {
  /** The repo's root, as given. */
  root: string;
  /** The repo's name: the root marker's `repo`; absent where the marker has none. */
  name?: string;
  /** The names of the repo's apps: the directories under `apps/` that have a Dockerfile. */
  apps: string[];
  /** The registry paths of the repo's own images: those before the last segment of every image with the tag variable, in order; a pinned image under one is the repo's. */
  prefixes: string[];
  stacks: Stack[];
  problems: StackProblem[];
}

export type StackProblemCode =
  | 'both-layouts'
  | 'lone-stack-directory'
  | 'no-repo-name'
  | 'no-compose'
  | 'bad-name'
  | 'bad-compose'
  | 'bad-environment-file'
  | 'unused-app'
  | 'unknown-app';

export interface StackProblem {
  code: StackProblemCode;
  message: string;
  /** The stack it concerns, where it concerns one. */
  stack?: string;
  /** The app it concerns, where it concerns one (`unused-app`). */
  app?: string;
}

/** What Compose accepts of a project name, and so of a stack's name: lowercase letters, digits, `-` and `_`, starting with a letter or digit. */
const PROJECT_NAME = /^[a-z0-9][a-z0-9_-]*$/;

/**
 * The repo at `root`, which is resolved once, so every path returned is
 * absolute. Its name is the `repo` key of its root marker.
 */
export async function loadStacks(ctx: Context, rootGiven: string): Promise<RepoStacks> {
  const root = resolve(rootGiven);
  const repoKey = (await readMarker(ctx, join(root, MARKER_FILE)))?.[REPO_KEY];
  const repoName = typeof repoKey === 'string' && repoKey !== '' ? repoKey : undefined;
  const single = await isDirectory(ctx, join(root, 'stack'));
  const several = await isDirectory(ctx, join(root, 'stacks'));
  const names = await directories(ctx, join(root, 'stacks'));
  const apps = await appsOf(ctx, root);
  const composeProblems: StackProblem[] = [];
  const read: Read[] = [];
  const layoutProblems: StackProblem[] = [];
  if (single && repoName !== undefined)
    read.push(await stackAt(ctx, 'stack', join(root, 'stack'), repoName, apps, composeProblems));
  for (const dir of names)
    read.push(await stackAt(ctx, join('stacks', dir), join(root, 'stacks', dir), dir, apps, composeProblems));
  if (single && several)
    layoutProblems.push({
      code: 'both-layouts',
      message: 'the repo has both stack/ and stacks/; it has one or the other',
    });
  if (single && repoName === undefined)
    layoutProblems.push({
      code: 'no-repo-name',
      message:
        repoKey === undefined
          ? `the repo has stack/, whose name is the repo's, and the root ${MARKER_FILE} has no \`repo\` key naming it; set \`repo\` in the root ${MARKER_FILE} to the repo's name`
          : `the repo has stack/, whose name is the repo's, and the \`repo\` key of the root ${MARKER_FILE} is not a name, a non-empty string; set \`repo\` in the root ${MARKER_FILE} to the repo's name`,
    });
  if (names.length === 1)
    layoutProblems.push({
      code: 'lone-stack-directory',
      message: `stacks/${names[0]} is the only directory under stacks/; a repo with one stack holds it at stack/`,
      stack: names[0],
    });
  for (const { stack, hasCompose } of read) {
    const where = relative(root, stack.dir);
    if (!PROJECT_NAME.test(stack.name))
      layoutProblems.push({
        code: 'bad-name',
        message: `${where}: \`${stack.name}\` is no Compose project name (lowercase letters, digits, - and _, starting with a letter or digit)`,
        stack: stack.name,
      });
    if (!hasCompose)
      layoutProblems.push({ code: 'no-compose', message: `${where} has no compose.yaml`, stack: stack.name });
  }
  return {
    root,
    ...(repoName === undefined ? {} : { name: repoName }),
    apps,
    prefixes: registryPrefixes(read),
    stacks: read.map((r) => r.stack),
    problems: [...layoutProblems, ...composeProblems, ...appImageProblems(apps, read)],
  };
}

/** A stack as read, with the images of its services and whether its compose file could be read at all. */
interface Read {
  stack: Stack;
  images: Image[];
  hasCompose: boolean;
}

async function stackAt(
  ctx: Context,
  where: string,
  dir: string,
  name: string,
  apps: string[],
  problems: StackProblem[],
): Promise<Read> {
  const listing = await ctx.readDir(dir);
  const entries = new Set(listing.map((e) => e.name));
  const files = listing.filter((e) => !e.directory).map((e) => e.name);
  for (const file of files.filter((f) => f.endsWith('.yml')))
    problems.push({
      code: 'bad-environment-file',
      message: `${join(where, file)}: name it ${file.slice(0, -'.yml'.length)}.yaml`,
      stack: name,
    });
  const marker = entries.has(MARKER_FILE) ? await readMarker(ctx, join(dir, MARKER_FILE)) : undefined;
  const file = join(dir, COMPOSE_FILE);
  const used: Pick<Stack, 'apps' | 'pinned'> = { apps: [], pinned: [] };
  let images: Image[] = [];
  const text = await ctx.readFile(file).catch(() => undefined);
  if (text !== undefined) {
    try {
      images = imagesOf(parseCompose(text, file));
      Object.assign(used, usedBy(images, apps));
    } catch (error) {
      problems.push({
        code: 'bad-compose',
        message: error instanceof Error ? error.message : String(error),
        stack: name,
      });
    }
  }
  const stack = {
    name,
    dir,
    compose: file,
    dev: entries.has(DEV_COMPOSE_FILE),
    ...(marker === undefined ? {} : { marker }),
    ...used,
    environments: await readEnvironments(
      ctx,
      dir,
      files.filter((f) => f.endsWith('.yaml') && f !== COMPOSE_FILE && f !== DEV_COMPOSE_FILE),
    ),
  };
  return { stack, images, hasCompose: text !== undefined };
}

/** A service's image as written, and what it names: the registry path before its last segment, the name, and whether the tag is the tag variable. */
export interface Image {
  service: string;
  image: string;
  prefix: string;
  name: string;
  tagged: boolean;
}

/** The tag variable ending an image, bare or with an error message. */
const TAGGED = /:\$\{PLEXUS_TAG(?::\?[^}]*)?\}$/;

export function parseImage(service: string, image: string): Image {
  const tagged = TAGGED.test(image);
  const base = tagged ? image.replace(TAGGED, '') : image;
  const slash = base.lastIndexOf('/');
  const last = base.slice(slash + 1);
  const name = tagged ? last : (last.split(/[:@]/)[0] ?? last);
  return { service, image, prefix: slash < 0 ? '' : base.slice(0, slash), name, tagged };
}

/** The images of a compose file's services, in its order; a service that builds or names no image has none. */
const imagesOf = (compose: Compose): Image[] =>
  Object.entries(compose.services).flatMap(([service, { image }]) =>
    typeof image === 'string' ? [parseImage(service, image)] : [],
  );

/** The services that run an app of the repo and those that run a pinned image. */
function usedBy(images: Image[], apps: string[]): Pick<Stack, 'apps' | 'pinned'> {
  const used: Pick<Stack, 'apps' | 'pinned'> = { apps: [], pinned: [] };
  for (const { service, image, name, tagged } of images) {
    if (!tagged) used.pinned.push({ service, image });
    else if (apps.includes(name)) used.apps.push({ service, app: name });
  }
  return used;
}

/**
 * The problems of how the repo's images and apps meet. A service whose image
 * carries the tag variable and names no app is unknown, whatever its registry
 * path. A pinned image is unknown only where it lies in a registry prefix of
 * the repo, which is the path before the last segment of an image with the tag
 * variable, read from the compose files alone; so a third party's image is no
 * problem.
 */
function appImageProblems(apps: string[], read: Read[]): StackProblem[] {
  const prefixes = new Set(registryPrefixes(read));
  const problems: StackProblem[] = [];
  for (const { stack, images } of read)
    for (const { service, image, prefix, name, tagged } of images)
      if (!apps.includes(name) && (tagged || prefixes.has(prefix)))
        problems.push({
          code: 'unknown-app',
          message: `${stack.name}: service \`${service}\` runs \`${image}\`, and apps/${name} has no Dockerfile`,
          stack: stack.name,
        });
  const used = new Set(read.flatMap(({ stack }) => stack.apps.map((a) => a.app)));
  for (const app of apps)
    if (!used.has(app)) problems.push({ code: 'unused-app', message: `apps/${app} is used by no stack`, app });
  return problems;
}

/** The registry paths of the images that carry the tag variable, without repeats, in the order found. */
const registryPrefixes = (read: Read[]): string[] => [
  ...new Set(read.flatMap(({ images }) => images.filter((i) => i.tagged && i.prefix).map((i) => i.prefix))),
];

/** The names of the directories under `apps/` that hold a Dockerfile, in order. */
async function appsOf(ctx: Context, root: string): Promise<string[]> {
  const found: string[] = [];
  for (const name of await directories(ctx, join(root, APPS_DIR))) {
    if (await isFile(ctx, join(root, APPS_DIR, name, 'Dockerfile'))) found.push(name);
  }
  return found;
}

async function readMarker(ctx: Context, path: string): Promise<Record<string, unknown> | undefined> {
  try {
    return splitFrontmatter(await ctx.readFile(path)).data;
  } catch {
    return undefined;
  }
}

/** Whether `path` can be read as a file. */
export const isFile = (ctx: Context, path: string): Promise<boolean> =>
  ctx.readFile(path).then(
    () => true,
    () => false,
  );

/** The names of the directories under `path`, in order; none where it cannot be read. */
async function directories(ctx: Context, path: string): Promise<string[]> {
  const entries = await ctx.readDir(path).catch(() => []);
  return entries
    .filter((e) => e.directory)
    .map((e) => e.name)
    .sort();
}
