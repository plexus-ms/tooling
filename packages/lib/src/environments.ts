// The environments of a stack, and the variables the platform supplies: what
// the loader (stacks.ts) reads of a stack's directory beyond its compose file,
// and the one list `plx doctor` holds environment files and compose files
// against. The stack playbook and the deploy verb will read environment files
// through the loader and take the list from here; nothing outside `lib` reads
// it yet.
//
// An environment is one stack on one host with its full configuration, and its
// configuration is a file in the stack's directory named after it:
// `production.yaml` is the environment `production`. The loader (stacks.ts,
// which knows the names of the compose files and has read the directory)
// hands over the file names; a name is one lowercase word, letters only, and
// no name has a meaning: no code compares one with a literal. The file is a
// YAML map with exactly four keys:
//   host      the machine's address, a non-empty string; required
//   hostname  the public name the proxy serves, a non-empty string; optional,
//             and without it the environment gets no loopback port and no route
//   env       a map of names to strings; absent reads as empty. A value that
//             is no string (a number, a boolean, null, a map, a list) is
//             refused, not converted: the stack playbook reads the same file
//             with another YAML parser, and only a string reads the same in both
//   secrets   a map of names to `op://` pointers, strings; absent reads as empty;
//             a string that is no pointer is returned and is a problem
// No name stands in both maps, and none is one `PLATFORM_VARIABLES` lists: the
// platform supplies those, so no file does.
// `readEnvironments` returns one `Environment` per file in the order of their
// names, and never throws: whatever makes a file unusable is a line of its
// `problems` that names the file, one line per bad value, and the values it
// could read are returned all the same, so that every problem is found in one
// run. A name whose value was refused is in `refused`, so that it still counts
// as listed and its own problem is the only one. A file that could not be
// read at all (unreadable, empty, not YAML, no map) is `unread`: nothing of
// it is known, and it is held to no comparison.
//
// `requiredVariables` lists the variables a compose file needs its
// environment to give: those it interpolates without a default (`${NAME}`,
// `$NAME`, `${NAME:?message}`, `${NAME?message}`), not the ones with a
// default or an alternative (`${NAME:-x}`, `${NAME-x}`, `${NAME:+x}`,
// `${NAME+x}`); `$$` is compose's escape and no variable. It reads every
// value of the document, as compose does (services, top-level `volumes` and
// `networks`, `x-` fields, lists), and no key. Compose fills them from `.env`,
// that is from `env`, and never from `.env.secret`.
import { join } from 'node:path';
import { parse } from 'yaml';
import { type Compose, isMapping, yamlError } from './compose.ts';
import type { Context } from './context.ts';

/** The variables the platform and the deployer supply to a stack, which no environment file lists: the project name and the loopback port in `.env`, the tag and the commit at deploy time. */
export const PLATFORM_VARIABLES: readonly string[] = [
  'COMPOSE_PROJECT_NAME',
  'PLEXUS_LOOPBACK_PORT',
  'PLEXUS_TAG',
  'PLEXUS_COMMIT_SHA',
];

/** One stack on one host, as its file states it. */
export interface Environment {
  /** The file's name without `.yaml`. */
  name: string;
  /** The file, absolute. */
  file: string;
  host?: string;
  hostname?: string;
  env: Record<string, string>;
  /** Names to `op://` pointers. */
  secrets: Record<string, string>;
  /** The names under `env` and under `secrets` whose value was refused: listed, with no value. */
  refused: { env: string[]; secrets: string[] };
  /** The file could not be read as a map at all. */
  unread: boolean;
  /** What makes the file unusable, one line each, each naming the file. */
  problems: string[];
}

/** What an environment's name is: one lowercase word. */
const ENVIRONMENT_NAME = /^[a-z]+$/;

const KEYS = ['host', 'hostname', 'env', 'secrets'];

/** The environments in the files `names` (`<name>.yaml`) of the directory `dir`, by name. */
export async function readEnvironments(ctx: Context, dir: string, names: string[]): Promise<Environment[]> {
  const environments: Environment[] = [];
  for (const file of [...names].sort()) environments.push(await readEnvironment(ctx, dir, file));
  return environments;
}

async function readEnvironment(ctx: Context, dir: string, label: string): Promise<Environment> {
  const name = label.slice(0, -'.yaml'.length);
  const environment: Environment = {
    name,
    file: join(dir, label),
    env: {},
    secrets: {},
    refused: { env: [], secrets: [] },
    unread: false,
    problems: [],
  };
  const problem = (text: string) => environment.problems.push(`${label}: ${text}`);
  if (!ENVIRONMENT_NAME.test(name))
    problem(`\`${name}\` is no environment name; a name is one lowercase word (letters only, no \`-\`)`);
  const unread = (text: string): Environment => {
    problem(text);
    environment.unread = true;
    return environment;
  };
  let text: string;
  try {
    text = await ctx.readFile(environment.file);
  } catch (error) {
    return unread(`could not be read: ${(error as Error).message}`);
  }
  let doc: unknown;
  try {
    doc = parse(text);
  } catch (error) {
    return unread(yamlError(error));
  }
  if (doc === null || doc === undefined) return unread('is empty; it needs a `host`');
  if (!isMapping(doc)) return unread('is not a map of `host`, `hostname`, `env` and `secrets`');
  for (const key of Object.keys(doc).filter((k) => !KEYS.includes(k)))
    problem(`unknown key \`${key}\`; the keys are ${KEYS.map((k) => `\`${k}\``).join(', ')}`);
  if (doc.host === undefined) problem("has no `host`, the machine's address");
  for (const key of ['host', 'hostname'] as const) {
    const value = doc[key];
    if (value === undefined) continue;
    if (typeof value === 'string' && value !== '') environment[key] = value;
    else problem(`\`${key}\` is not a non-empty string`);
  }
  for (const key of ['env', 'secrets'] as const) {
    const map = doc[key];
    if (map === undefined || map === null) continue;
    if (!isMapping(map)) {
      problem(`\`${key}\` is not a map of names to values`);
      continue;
    }
    for (const [variable, value] of Object.entries(map)) {
      if (typeof value === 'string') environment[key][variable] = value;
      else environment.refused[key].push(variable);
      if (key === 'env' && typeof value !== 'string') problem(`\`env\` \`${variable}\` is not a string; quote it`);
      if (key === 'secrets' && !(typeof value === 'string' && value.startsWith('op://')))
        problem(`\`secrets\` \`${variable}\` is no \`op://\` pointer`);
    }
  }
  const listed = (key: 'env' | 'secrets') => [...Object.keys(environment[key]), ...environment.refused[key]];
  for (const variable of new Set([...listed('env'), ...listed('secrets')])) {
    if (listed('env').includes(variable) && listed('secrets').includes(variable))
      problem(`\`${variable}\` is listed under both \`env\` and \`secrets\``);
    else if (PLATFORM_VARIABLES.includes(variable)) problem(`\`${variable}\` is supplied by the platform; remove it`);
  }
  return environment;
}

/** A variable of a string: `$NAME`, or `${NAME` with what follows it up to the brace. */
const REFERENCE = /(\$+)(?:([A-Za-z_][A-Za-z0-9_]*)|\{([A-Za-z_][A-Za-z0-9_]*)([^}]*)\})/g;

/** The variables a compose file interpolates without a default, in the order found, once each. */
export function requiredVariables(compose: Compose): string[] {
  const found = new Set<string>();
  const visit = (value: unknown): void => {
    if (typeof value === 'string') {
      for (const [, dollars, bare, braced, rest] of value.matchAll(REFERENCE)) {
        if ((dollars?.length ?? 0) % 2 === 0) continue;
        if (bare !== undefined) found.add(bare);
        else if (braced !== undefined && !/^:?[-+]/.test(rest ?? '')) found.add(braced);
      }
    } else if (Array.isArray(value)) value.forEach(visit);
    else if (isMapping(value)) for (const child of Object.values(value)) visit(child);
  };
  visit(compose.document);
  return [...found];
}
