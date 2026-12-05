// The stacks of a repo: the one place that knows where they live (§ 2 of the
// stacks decisions), which `plx doctor`, `plx-ci` and `plx deploy` all read
// through `loadStacks` and never look for a compose file themselves.
//
// A stack is one compose file of zero or more apps and other services, the
// unit of deployment. A repo holds one stack at `stack/compose.yaml`, which
// has the repo's name, or several at `stacks/<name>/compose.yaml`, each named
// after its directory. No compose file of a stack lives at the repo's root or
// inside an app. A stack's directory may hold `compose.dev.yaml`, which is
// reported (`dev`) and never read, and a `PLEXUS.md`, whose frontmatter is
// returned as `marker`. An app is a directory under `apps/` that holds a
// `Dockerfile`.
//
// The repo's name is the name of the directory at `root`, as `plx update`
// names a repo, unless the caller gives one; there is no second source, so a
// checkout in a directory of another name passes its own.
//
// A compose file names the image of each app as `<registry>/<app>:${PLEXUS_TAG}`
// (TAG_VARIABLE). That image name is the whole mapping from a service to its
// app: `apps` lists the services whose image has the tag variable and names an
// app of the repo, `pinned` those whose image does not have it. The repo's
// registry prefixes are the paths before the last segment of every image with
// the tag variable in any of its compose files; no environment variable or
// other file is read for it.
//
// What the loader reports as a problem, and never throws:
//   both-layouts          `stack/` and `stacks/` are both present
//   lone-stack-directory  exactly one directory under `stacks/`
//   no-compose            a stack directory without `compose.yaml`
//   bad-name              a stack name that is no Compose project name
//                         (lowercase letters, digits, `-` and `_`, starting
//                         with a letter or digit)
//   bad-compose           a `compose.yaml` that is not YAML compose can read
//   unused-app            an app that no stack uses
//   unknown-app           a service, however tagged, whose image is in a
//                         registry prefix of the repo and names no app
// Both layouts are read when both are present, and a directory without a
// compose file is still a stack, so that every problem is found in one run.
import { basename, join, relative, resolve } from 'node:path';
import { type Compose, parseCompose } from './compose.ts';
import type { Context } from './context.ts';
import { MARKER_FILE, splitFrontmatter } from './marker.ts';

/** The one tag variable of a compose file's own images (§ 2.7). */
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
}

/** What a repo's stacks are and what is wrong with how they are laid out. */
export interface RepoStacks {
  /** The repo's root, as given. */
  root: string;
  /** The repo's name. */
  name: string;
  /** The names of the repo's apps: the directories under `apps/` that have a Dockerfile. */
  apps: string[];
  stacks: Stack[];
  problems: StackProblem[];
}

export type StackProblemCode =
  | 'both-layouts'
  | 'lone-stack-directory'
  | 'no-compose'
  | 'bad-name'
  | 'bad-compose'
  | 'unused-app'
  | 'unknown-app';

export interface StackProblem {
  code: StackProblemCode;
  message: string;
  /** The stack it concerns, where it concerns one. */
  stack?: string;
}

/** What Compose accepts of a project name, and so of a stack's name: lowercase letters, digits, `-` and `_`, starting with a letter or digit. */
const PROJECT_NAME = /^[a-z0-9][a-z0-9_-]*$/;

/** The repo at `root`, with its name taken from the name of the directory unless `name` is given. */
export async function loadStacks(ctx: Context, root: string, name?: string): Promise<RepoStacks> {
  const repoName = name ?? basename(resolve(root));
  const problems: StackProblem[] = [];
  const single = await isDirectory(ctx, join(root, 'stack'));
  const names = await directories(ctx, join(root, 'stacks'));
  const apps = await appsOf(ctx, root);
  const found: StackProblem[] = [];
  const read: { stack: Stack; images: Image[] }[] = [];
  if (single) read.push(await stackAt(ctx, join(root, 'stack'), repoName, apps, found));
  for (const dir of names) read.push(await stackAt(ctx, join(root, 'stacks', dir), dir, apps, found));
  const stacks = read.map((r) => r.stack);
  if (single && (await isDirectory(ctx, join(root, 'stacks'))))
    problems.push({ code: 'both-layouts', message: 'the repo has both stack/ and stacks/; it has one or the other' });
  if (names.length === 1)
    problems.push({
      code: 'lone-stack-directory',
      message: `stacks/${names[0]} is the only directory under stacks/; a repo with one stack holds it at stack/`,
      stack: names[0],
    });
  for (const stack of stacks) {
    const where = relative(root, stack.dir);
    if (!PROJECT_NAME.test(stack.name))
      problems.push({
        code: 'bad-name',
        message: `${where}: \`${stack.name}\` is no Compose project name (lowercase letters, digits, - and _, starting with a letter or digit)`,
        stack: stack.name,
      });
    if (!(await isFile(ctx, stack.compose)))
      problems.push({ code: 'no-compose', message: `${where} has no compose.yaml`, stack: stack.name });
  }
  return { root, name: repoName, apps, stacks, problems: [...problems, ...found, ...meetings(apps, read)] };
}

async function stackAt(
  ctx: Context,
  dir: string,
  name: string,
  apps: string[],
  problems: StackProblem[],
): Promise<{ stack: Stack; images: Image[] }> {
  const entries = new Set((await ctx.readDir(dir)).map((e) => e.name));
  const marker = entries.has(MARKER_FILE) ? await readMarker(ctx, join(dir, MARKER_FILE)) : undefined;
  const file = join(dir, 'compose.yaml');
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
    dev: entries.has('compose.dev.yaml'),
    ...(marker === undefined ? {} : { marker }),
    ...used,
  };
  return { stack, images };
}

/** A service's image as written, and what it names: the registry path before its last segment, the name, and whether the tag is the tag variable. */
interface Image {
  service: string;
  image: string;
  prefix: string;
  name: string;
  tagged: boolean;
}

function parseImage(service: string, image: string): Image {
  const slash = image.lastIndexOf('/');
  const last = image.slice(slash + 1);
  const tagged = last.endsWith(`:${TAG_VARIABLE}`);
  const name = tagged ? last.slice(0, -TAG_VARIABLE.length - 1) : (last.split(/[:@]/)[0] ?? last);
  return { service, image, prefix: slash < 0 ? '' : image.slice(0, slash), name, tagged };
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
 * The problems of how the repo's images and apps meet. The repo's registry
 * prefixes are those of the images that carry the tag variable, read from the
 * compose files alone; a service of one of them whose image name is no app is
 * unknown, however it is tagged.
 */
function meetings(apps: string[], read: { stack: Stack; images: Image[] }[]): StackProblem[] {
  const prefixes = new Set(
    read.flatMap(({ images }) => images.filter((i) => i.tagged && i.prefix).map((i) => i.prefix)),
  );
  const problems: StackProblem[] = [];
  for (const { stack, images } of read)
    for (const { service, image, prefix, name } of images)
      if (prefixes.has(prefix) && !apps.includes(name))
        problems.push({
          code: 'unknown-app',
          message: `${stack.name}: service \`${service}\` runs \`${image}\` of the repo's registry, and apps/${name} has no Dockerfile`,
          stack: stack.name,
        });
  const used = new Set(read.flatMap(({ stack }) => stack.apps.map((a) => a.app)));
  for (const app of apps)
    if (!used.has(app)) problems.push({ code: 'unused-app', message: `apps/${app} is used by no stack` });
  return problems;
}

/** The names of the directories under `apps/` that hold a Dockerfile, in order. */
async function appsOf(ctx: Context, root: string): Promise<string[]> {
  const found: string[] = [];
  for (const name of await directories(ctx, join(root, 'apps'))) {
    if (await isFile(ctx, join(root, 'apps', name, 'Dockerfile'))) found.push(name);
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

const isFile = (ctx: Context, path: string): Promise<boolean> =>
  ctx.readFile(path).then(
    () => true,
    () => false,
  );

const isDirectory = async (ctx: Context, path: string): Promise<boolean> =>
  await ctx.readDir(path).then(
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
