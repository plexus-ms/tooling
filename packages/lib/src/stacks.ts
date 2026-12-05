// The stacks of a repo: the one place that knows where they live.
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

export type StackProblemCode = 'both-layouts' | 'lone-stack-directory' | 'no-compose' | 'bad-name' | 'bad-compose';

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
  const stacks: Stack[] = [];
  const problems: StackProblem[] = [];
  const single = await isDirectory(ctx, join(root, 'stack'));
  const names = await directories(ctx, join(root, 'stacks'));
  const apps = await appsOf(ctx, root);
  const found: StackProblem[] = [];
  if (single) stacks.push(await stackAt(ctx, join(root, 'stack'), repoName, apps, found));
  for (const dir of names) stacks.push(await stackAt(ctx, join(root, 'stacks', dir), dir, apps, found));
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
  return { root, name: repoName, apps, stacks, problems: [...problems, ...found] };
}

async function stackAt(
  ctx: Context,
  dir: string,
  name: string,
  apps: string[],
  problems: StackProblem[],
): Promise<Stack> {
  const entries = new Set((await ctx.readDir(dir)).map((e) => e.name));
  const marker = entries.has(MARKER_FILE) ? await readMarker(ctx, join(dir, MARKER_FILE)) : undefined;
  const file = join(dir, 'compose.yaml');
  const used: Pick<Stack, 'apps' | 'pinned'> = { apps: [], pinned: [] };
  const text = await ctx.readFile(file).catch(() => undefined);
  if (text !== undefined) {
    try {
      Object.assign(used, usedBy(parseCompose(text, file), apps));
    } catch (error) {
      problems.push({
        code: 'bad-compose',
        message: error instanceof Error ? error.message : String(error),
        stack: name,
      });
    }
  }
  return {
    name,
    dir,
    compose: file,
    dev: entries.has('compose.dev.yaml'),
    ...(marker === undefined ? {} : { marker }),
    ...used,
  };
}

/** What an image string names: the registry path before its last segment, the name, and whether the tag is the tag variable. */
function parseImage(image: string): { prefix: string; name: string; tagged: boolean } {
  const slash = image.lastIndexOf('/');
  const last = image.slice(slash + 1);
  const tagged = last.endsWith(`:${TAG_VARIABLE}`);
  const name = tagged ? last.slice(0, -TAG_VARIABLE.length - 1) : (last.split(/[:@]/)[0] ?? last);
  return { prefix: slash < 0 ? '' : image.slice(0, slash), name, tagged };
}

/** The services of a compose file that run an app of the repo and those that run a pinned image; a service that builds or names no image is neither. */
function usedBy(compose: Compose, apps: string[]): Pick<Stack, 'apps' | 'pinned'> {
  const used: Pick<Stack, 'apps' | 'pinned'> = { apps: [], pinned: [] };
  for (const [service, { image }] of Object.entries(compose.services)) {
    if (typeof image !== 'string') continue;
    const parsed = parseImage(image);
    if (parsed.tagged) {
      if (apps.includes(parsed.name)) used.apps.push({ service, app: parsed.name });
    } else used.pinned.push({ service, image });
  }
  return used;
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
