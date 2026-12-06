// The environments of a stack, and the variables the platform supplies: what
// the loader (stacks.ts) reads of a stack's directory beyond its compose file,
// and the one list the checks and the deploy hold a compose file against.
//
// An environment is one stack on one host with its full configuration, and its
// configuration is a file in the stack's directory named after it:
// `production.yaml` is the environment `production`. Every `<name>.yaml` of the
// directory is one, but the compose files (`compose.yaml`, `compose.dev.yaml`).
// A name is one lowercase word, letters only, and no name has a meaning: no
// code compares one with a literal. The file is a YAML map with exactly four
// keys:
//   host      the machine's address, a non-empty string; required
//   hostname  the public name the proxy serves, a non-empty string; optional,
//             and without it the environment gets no loopback port and no route
//   env       a map of names to plain values (string, number or boolean, read
//             as the string compose would see); absent reads as empty
//   secrets   a map of names to `op://` pointers, strings; absent reads as empty;
//             a string that is no pointer is returned and is a problem
// `readEnvironments` returns one `Environment` per file in the order of their
// names, and never throws: whatever makes a file unusable is a line of its
// `problems` that names the file, and the values it could read are returned
// all the same, so that every problem is found in one run.
//
// `requiredVariables` lists the variables a compose file needs its
// environment to give: those it interpolates without a default (`${NAME}`,
// `$NAME`, `${NAME:?message}`, `${NAME?message}`), not the ones with a
// default or an alternative (`${NAME:-x}`, `${NAME-x}`, `${NAME:+x}`,
// `${NAME+x}`); `$$` is compose's escape and no variable. It reads every value of the
// document, as compose does (services, top-level `volumes` and `networks`,
// `x-` fields, lists), and no key. The variables the platform supplies itself
// (`PLATFORM_VARIABLES`) are among them where the file uses them, and are
// listed in no environment file.
import { join } from 'node:path';
import { parse } from 'yaml';
import { type Compose, isMapping } from './compose.ts';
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
  /** What makes the file unusable, one line each, each naming the file. */
  problems: string[];
}

/** The files of a stack's directory that hold no environment. */
const COMPOSE_FILES = new Set(['compose.yaml', 'compose.dev.yaml']);

/** What an environment's name is: one lowercase word. */
const ENVIRONMENT_NAME = /^[a-z]+$/;

const KEYS = ['host', 'hostname', 'env', 'secrets'];

/** The environments of the stack whose directory is `dir`, by name. */
export async function readEnvironments(ctx: Context, dir: string): Promise<Environment[]> {
  const entries = await ctx.readDir(dir).catch(() => []);
  const names = entries
    .filter((e) => !e.directory && e.name.endsWith('.yaml') && !COMPOSE_FILES.has(e.name))
    .map((e) => e.name.slice(0, -'.yaml'.length))
    .sort();
  const environments: Environment[] = [];
  for (const name of names) environments.push(await readEnvironment(ctx, dir, name));
  return environments;
}

async function readEnvironment(ctx: Context, dir: string, name: string): Promise<Environment> {
  const file = join(dir, `${name}.yaml`);
  const label = `${name}.yaml`;
  const environment: Environment = { name, file, env: {}, secrets: {}, problems: [] };
  const problem = (text: string) => environment.problems.push(`${label}: ${text}`);
  if (!ENVIRONMENT_NAME.test(name))
    problem(`\`${name}\` is no environment name; a name is one lowercase word (letters only, no \`-\`)`);
  let doc: unknown;
  try {
    doc = parse(await ctx.readFile(file));
  } catch (error) {
    problem(`not valid YAML: ${(error as Error).message.split('\n')[0]?.replace(/:$/, '')}`);
    return environment;
  }
  if (doc === null || doc === undefined) doc = {};
  if (!isMapping(doc)) {
    problem('is not a map of `host`, `hostname`, `env` and `secrets`');
    return environment;
  }
  for (const key of Object.keys(doc).filter((k) => !KEYS.includes(k)))
    problem(`unknown key \`${key}\`; the keys are ${KEYS.map((k) => `\`${k}\``).join(', ')}`);
  for (const key of ['host', 'hostname'] as const) {
    const value = doc[key];
    if (value === undefined) continue;
    if (typeof value === 'string' && value !== '') environment[key] = value;
    else problem(`\`${key}\` is not a non-empty string`);
  }
  if (environment.host === undefined && doc.host === undefined) problem("has no `host`, the machine's address");
  for (const [key, into] of [
    ['env', environment.env],
    ['secrets', environment.secrets],
  ] as const) {
    const map = doc[key];
    if (map === undefined || map === null) continue;
    if (!isMapping(map)) {
      problem(`\`${key}\` is not a map of names to values`);
      continue;
    }
    for (const [variable, value] of Object.entries(map)) {
      if (key === 'env') {
        if (['string', 'number', 'boolean'].includes(typeof value)) into[variable] = String(value);
        else problem(`\`env\` \`${variable}\` is not a plain value (a string, a number or a boolean)`);
      } else {
        if (typeof value === 'string') into[variable] = value;
        if (typeof value !== 'string' || !value.startsWith('op://'))
          problem(`\`secrets\` \`${variable}\` is no \`op://\` pointer`);
      }
    }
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
