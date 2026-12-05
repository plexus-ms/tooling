// The stacks of a repo: the one place that knows where they live.
import { basename, join, relative, resolve } from 'node:path';
import type { Context } from './context.ts';
import { MARKER_FILE, splitFrontmatter } from './marker.ts';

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
}

/** What a repo's stacks are and what is wrong with how they are laid out. */
export interface RepoStacks {
  /** The repo's root, as given. */
  root: string;
  /** The repo's name. */
  name: string;
  stacks: Stack[];
  problems: StackProblem[];
}

export type StackProblemCode = 'both-layouts' | 'lone-stack-directory' | 'no-compose' | 'bad-name';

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
  if (single) stacks.push(await stackAt(ctx, join(root, 'stack'), repoName));
  for (const dir of names) stacks.push(await stackAt(ctx, join(root, 'stacks', dir), dir));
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
  return { root, name: repoName, stacks, problems };
}

async function stackAt(ctx: Context, dir: string, name: string): Promise<Stack> {
  const entries = new Set((await ctx.readDir(dir)).map((e) => e.name));
  const marker = entries.has(MARKER_FILE) ? await readMarker(ctx, join(dir, MARKER_FILE)) : undefined;
  return {
    name,
    dir,
    compose: join(dir, 'compose.yaml'),
    dev: entries.has('compose.dev.yaml'),
    ...(marker === undefined ? {} : { marker }),
  };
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
