// The bundled templates rendered in a test: each read from `templatesRoot()`
// and handed to the engine. Not shipped (excluded in tsconfig).
import { join } from 'node:path';
import { type Answers, type RenderResult, readTree, render, type Tree } from '@plexus-ms/cli-template';
import { DECLARED_ENVIRONMENTS_KEY, templateAnswers } from '../declaredEnvironments.ts';
import { templatesRoot } from '../templatesRoot.ts';
import { VARIABLES_FILE, variablesText } from '../templateVersion.ts';
import { CURRENT } from './before.ts';

/**
 * The templates `trees`, rendered together with `answers` as plx gives them (`templateAnswers`), each carrying a
 * variables file of the Plexus `version`, by default the one this workspace's packages are. The declaration plx
 * computes is no answer of the person's, so it is not among the unused, as plx reports none of it.
 */
export function renderAt(trees: readonly Tree[], answers: Answers, version = CURRENT): RenderResult {
  const result = render(
    trees.map((tree) =>
      new Map(tree).set(VARIABLES_FILE, { bytes: Buffer.from(variablesText(version)), mode: 0o100644 }),
    ),
    templateAnswers(answers),
  );
  return { ...result, unused: result.unused.filter((key) => key !== DECLARED_ENVIRONMENTS_KEY) };
}

/** The bundled templates `names`, rendered together with `answers`, at the Plexus `version` their variables file names. */
export async function renderBundled(
  names: readonly string[],
  answers: Answers,
  version?: string,
): Promise<RenderResult> {
  return renderAt(await Promise.all(names.map((name) => readTree(join(templatesRoot(), name)))), answers, version);
}

/** The text of the rendered file at `path`. */
export function textOf(result: RenderResult, path: string): string {
  const entry = result.tree.get(path);
  if (entry === undefined) throw new Error(`the render holds no ${path}`);
  return new TextDecoder().decode(entry.bytes);
}

/** The rendered files, as sorted paths. */
export const pathsOf = (result: RenderResult): string[] => [...result.files.keys()].sort();

/** The `Generated from` lines of the rendered files, by path: what a generated file says about where its template lives. */
export function generatedFrom(result: RenderResult): [path: string, line: string][] {
  const found: [string, string][] = [];
  for (const [path, entry] of result.tree)
    for (const line of new TextDecoder().decode(entry.bytes).split('\n'))
      if (line.includes('Generated from')) found.push([path, line]);
  return found;
}

/** The body of the task `name` in a rendered `mise.toml`, up to the next table. */
export const taskOf = (mise: string, name: string): string =>
  new RegExp(`^\\[tasks\\.${name}\\]\\n([\\s\\S]*?)(?=^\\[[a-z]|(?![\\s\\S]))`, 'm').exec(mise)?.[1] ?? '';

/** What a task runs: its body from `run =` on, which leaves out its description. */
export const runOf = (mise: string, name: string): string => {
  const body = taskOf(mise, name);
  return body.slice(body.indexOf('run ='));
};

/** The names of a rendered `mise.toml`'s tasks. */
export const tasksOf = (mise: string): string[] => [...mise.matchAll(/^\[tasks\.([\w-]+)\]/gm)].map((m) => m[1] ?? '');
