// The stacks of a repo: the one place that knows where they live.
import { basename, join, resolve } from 'node:path';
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

export type StackProblemCode = never;

export interface StackProblem {
  code: StackProblemCode;
  message: string;
}

/** The repo at `root`, with its name taken from the name of the directory unless `name` is given. */
export async function loadStacks(ctx: Context, root: string, name?: string): Promise<RepoStacks> {
  const repoName = name ?? basename(resolve(root));
  const stacks: Stack[] = [];
  if (await isDirectory(ctx, join(root, 'stack'))) stacks.push(await stackAt(ctx, join(root, 'stack'), repoName));
  const names = await directories(ctx, join(root, 'stacks'));
  for (const dir of names) stacks.push(await stackAt(ctx, join(root, 'stacks', dir), dir));
  return { root, name: repoName, stacks, problems: [] };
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
