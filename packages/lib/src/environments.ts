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
//   host      the machine as an SSH destination, `[user@]address[:port]`, as in
//             `deploy@192.0.2.10:2222`; required. As checked: the user, where
//             given, starts with a letter, a digit or `_` and holds letters,
//             digits, `.`, `_` and `-` (so never an ssh option); the address is
//             a DNS name (labels of letters, digits and `-`, none starting or
//             ending with `-`, separated by single dots, no trailing dot), or an
//             IPv4 address (`net.isIP`; a name with the shape of one that is
//             none is refused), or an IPv6 address (`net.isIP`), bare, or in
//             brackets, which it needs where a port follows and which hold
//             nothing else; the port is a number from 1 to 65535. It is
//             returned as written (`host`) and parsed (`target`: the address
//             without brackets, the user and the port where given, absent where
//             not; the default user and port are the connecting side's to name,
//             not this file's)
//   hostname  the public name the proxy serves, a non-empty string; optional,
//             and without it the environment gets no loopback port and no route
//   env       a map of names to strings; absent reads as empty. A value that
//             is no string (a number, a boolean, null, a map, a list) is
//             refused, not converted: the stack playbook reads the same file
//             with another YAML parser, and only a string reads the same in both
//   secrets   a map of names to `op://` pointers, strings; absent reads as empty;
//             a string that is no pointer is returned and is a problem
// No name stands in both maps, none is one `PLATFORM_VARIABLES` lists (the
// platform supplies those, so no file does), and none is under `RESERVED_PREFIX`,
// which belongs to the platform, the deployer and the pipeline.
// `unprovidedFindings` tells a compose file that interpolates a name under
// `RESERVED_PREFIX` that the platform does not provide, or `PLEXUS_TAG` but
// at the end of a service's image.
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
// `${NAME+x}`); `$$` is compose's escape and no variable. A reference inside
// a default or an alternative is read as compose reads it: `${NAME:?m}` and
// `${NAME?m}` there are required, since compose fails where the default is
// taken and the name is unset, and any other reference there is not. It reads every
// value of the document, as compose does (services, top-level `volumes` and
// `networks`, `x-` fields, lists), and no key. Compose fills them from `.env`,
// that is from `env`, and never from `.env.secret`.
import { isIP } from 'node:net';
import { join } from 'node:path';
import { parse } from 'yaml';
import { type Compose, isMapping, yamlError } from './compose.ts';
import type { Context } from './context.ts';

/** The variables the platform and the deployer supply to a stack, which no environment file lists: the project name and the loopback port in `.env`, the tag at deploy time. */
export const PLATFORM_VARIABLES: readonly string[] = ['COMPOSE_PROJECT_NAME', 'PLEXUS_LOOPBACK_PORT', 'PLEXUS_TAG'];

/** The prefix of the names the platform, the deployer and the pipeline bind: no environment file lists a name under it. */
export const RESERVED_PREFIX = 'PLEXUS_';

/** Whether an environment file may not list the name: one the platform supplies, or one under `RESERVED_PREFIX`. */
export const isReservedName = (name: string): boolean =>
  PLATFORM_VARIABLES.includes(name) || name.startsWith(RESERVED_PREFIX);

/** An SSH destination, parsed. */
export interface SshTarget {
  address: string;
  user?: string;
  port?: number;
}

/** The form of `host`, shown in the finding. */
const HOST_FORM = '`[user@]address[:port]`, as in `deploy@192.0.2.10:2222`';

/** What a user name is: it never starts with `-`, which ssh would read as an option. */
const USER = /^[A-Za-z0-9_][A-Za-z0-9._-]*$/;

/** What a DNS label is: letters, digits and `-`, not starting or ending with `-`. */
const LABEL = /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$/;

/** The address of a `host` that is none of IPv6: an IPv4 address (`net.isIP`) or a DNS name, and a name never has the shape of an IPv4 address. */
function addressProblem(address: string): string | undefined {
  if (isIP(address) === 4) return undefined;
  if (/^[0-9.]+$/.test(address)) return 'it has the shape of an IPv4 address and is none';
  return address.split('.').every((label) => LABEL.test(label)) ? undefined : 'it is no DNS name, IPv4 or IPv6 address';
}

/** A `host` parsed, or why it is no SSH destination. The grammar is in the header. */
export function parseHost(host: string): SshTarget | string {
  const at = host.lastIndexOf('@');
  const user = at < 0 ? undefined : host.slice(0, at);
  const rest = host.slice(at + 1);
  if (user !== undefined && !USER.test(user)) return 'the user is no user name';
  let address = rest;
  let port: string | undefined;
  if (rest.startsWith('[')) {
    const close = rest.indexOf(']');
    if (close < 0) return 'a bracket is not closed';
    address = rest.slice(1, close);
    const after = rest.slice(close + 1);
    if (after !== '' && !after.startsWith(':')) return 'only a port may follow the closing bracket';
    if (after !== '') port = after.slice(1);
    if (isIP(address) !== 6) return 'what the brackets hold is no IPv6 address';
  } else if (rest.split(':').length > 2) {
    if (isIP(rest) !== 6) return 'it is no IPv6 address, which is bracketed where a port follows';
  } else {
    [address = '', port] = rest.split(':');
    const problem = addressProblem(address);
    if (problem) return `the address ${problem}`;
  }
  if (port !== undefined && !(/^[0-9]+$/.test(port) && Number(port) >= 1 && Number(port) <= 65535))
    return 'the port is not a number from 1 to 65535';
  return { address, ...(user === undefined ? {} : { user }), ...(port === undefined ? {} : { port: Number(port) }) };
}

/** One stack on one host, as its file states it. */
export interface Environment {
  /** The file's name without `.yaml`. */
  name: string;
  /** The file, absolute. */
  file: string;
  /** The `host` as written; absent where there is none or it is malformed. */
  host?: string;
  /** The `host` parsed: the user and the port only where it gives them. */
  target?: SshTarget;
  hostname?: string;
  env: Record<string, string>;
  /** Names to `op://` pointers. */
  secrets: Record<string, string>;
  /** The names under `env` and under `secrets` whose value was refused: listed, with no value. */
  refused: { env: string[]; secrets: string[] };
  /** The parts of the file whose value is unusable as a whole (`hostname` empty or no string, `env` or `secrets` no map): nothing is known of them, so no comparison reads them. */
  invalid: ('hostname' | 'env' | 'secrets')[];
  /** The file could not be read as a map at all. */
  unread: boolean;
  /** What makes the file unusable, one line each, each naming the file. */
  problems: string[];
}

/** What an environment's name is: one lowercase word. */
const ENVIRONMENT_NAME = /^[a-z]+$/;

/** Why a name is no environment's, or undefined: the one rule of the files' names and of the declaration's. */
export const environmentNameProblem = (name: string): string | undefined =>
  ENVIRONMENT_NAME.test(name)
    ? undefined
    : `\`${name}\` is no environment name; a name is one lowercase word (letters only, no \`-\`)`;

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
    invalid: [],
    unread: false,
    problems: [],
  };
  const problem = (text: string) => environment.problems.push(`${label}: ${text}`);
  const named = environmentNameProblem(name);
  if (named) problem(named);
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
  if (doc.host !== undefined) {
    const target = typeof doc.host === 'string' && doc.host !== '' ? parseHost(doc.host) : undefined;
    if (target === undefined) problem('`host` is not a non-empty string');
    else if (typeof target === 'string') problem(`\`host\` is not ${HOST_FORM}: ${target}`);
    else {
      environment.host = doc.host as string;
      environment.target = target;
    }
  }
  if (doc.hostname !== undefined) {
    if (typeof doc.hostname === 'string' && doc.hostname !== '') environment.hostname = doc.hostname;
    else {
      problem('`hostname` is not a non-empty string');
      environment.invalid.push('hostname');
    }
  }
  for (const key of ['env', 'secrets'] as const) {
    const map = doc[key];
    if (map === undefined || map === null) continue;
    if (!isMapping(map)) {
      problem(`\`${key}\` is not a map of names to values`);
      environment.invalid.push(key);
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
    else if (isReservedName(variable))
      problem(`\`${variable}\` is under the reserved prefix \`${RESERVED_PREFIX}\`; remove it`);
  }
  return environment;
}

/** A variable of a string: `$NAME`, or `${NAME`; what follows it is read from the text. */
const REFERENCE = /(\$+)(?:([A-Za-z_][A-Za-z0-9_]*)|\{([A-Za-z_][A-Za-z0-9_]*))/g;

/** Where the brace opened just before `from` closes, nested braces counted; the end of the text where it does not. */
function closeOf(text: string, from: number): number {
  let depth = 1;
  for (let i = from; i < text.length; i++) {
    if (text[i] === '{') depth++;
    else if (text[i] === '}' && --depth === 0) return i;
  }
  return text.length;
}

/**
 * Every variable of every string of the compose file, once each, with whether
 * some reference gives it no default or alternative, or an error message. A
 * reference inside the default or alternative of another is read, as compose
 * reads it, and needs something of the environment only with an error
 * message.
 */
function references(document: unknown): Map<string, { required: boolean }> {
  const found = new Map<string, { required: boolean }>();
  const note = (name: string, required: boolean) =>
    found.set(name, { required: required || (found.get(name)?.required ?? false) });
  const visit = (value: unknown): void => {
    if (typeof value === 'string') {
      const defaults: number[] = [];
      for (const { 0: whole, 1: dollars, 2: bare, 3: braced, index } of value.matchAll(REFERENCE)) {
        if ((dollars?.length ?? 0) % 2 === 0) continue;
        const end = index + whole.length;
        const inDefault = defaults.some((until) => index < until);
        if (bare !== undefined) note(bare, !inDefault);
        else if (braced !== undefined) {
          const after = value.slice(end, end + 2);
          const withDefault = /^:?[-+]/.test(after);
          if (withDefault) defaults.push(closeOf(value, end));
          note(braced, /^:?\?/.test(after) || (!withDefault && !inDefault));
        }
      }
    } else if (Array.isArray(value)) value.forEach(visit);
    else if (isMapping(value)) for (const child of Object.values(value)) visit(child);
  };
  visit(document);
  return found;
}

/** The variables a compose file interpolates without a default, in the order found, once each. */
export const requiredVariables = (compose: Compose): string[] =>
  [...references(compose.document)].filter(([, { required }]) => required).map(([name]) => name);

/** What an app may read of its image, which no finding on a name under `RESERVED_PREFIX` leaves unsaid. */
const IMAGE_KNOWS =
  "an app reads what its image carries (`PLEXUS_BUILD_COMMIT_HASH`, `PLEXUS_TURBO_BUILD_HASH`, `PLEXUS_SEMANTIC_VERSION`) from its container's own environment";

/** An image reference ending in the tag variable, bare or with an error message: `<name>:${PLEXUS_TAG}`. */
export const TAGGED_IMAGE = /:\$\{PLEXUS_TAG(?::\?[^}]*)?\}$/;

/** The compose document without the `image` of each service that ends it in the tag variable, which is where the tag variable stands. */
function withoutTaggedImages(document: unknown): unknown {
  if (!isMapping(document) || !isMapping(document.services)) return document;
  const kept = Object.fromEntries(
    Object.entries(document.services).map(([name, service]) => [
      name,
      isMapping(service) && typeof service.image === 'string' && TAGGED_IMAGE.test(service.image)
        ? { ...service, image: undefined }
        : service,
    ]),
  );
  return { ...document, services: kept };
}

/**
 * The findings on the names under `RESERVED_PREFIX` that a compose file
 * interpolates, with or without a default, in any spelling, and that the
 * platform does not provide (`PLATFORM_VARIABLES`): no environment file can
 * list such a name, so compose would read it as empty. The tag variable is
 * provided for the end of a service's `image` and nowhere else: the commit of
 * a deploy reaches no container.
 */
export function unprovidedFindings(compose: Compose): string[] {
  return [...references(withoutTaggedImages(compose.document)).keys()].flatMap((name) => {
    if (name === 'PLEXUS_TAG')
      return [
        `compose.yaml interpolates \`${name}\` anywhere but at the end of a service's \`image\`, with nothing after it and no default: the commit of a deploy reaches no container; ${IMAGE_KNOWS}`,
      ];
    if (name.startsWith(RESERVED_PREFIX) && !PLATFORM_VARIABLES.includes(name))
      return [
        `compose.yaml interpolates \`${name}\`: a compose file can interpolate only the names under \`${RESERVED_PREFIX}\` that the platform provides to it (\`PLEXUS_LOOPBACK_PORT\`, and \`PLEXUS_TAG\` at the end of an image), and no environment file can list another; an image carries its own variables to its container, not to the compose file; ${IMAGE_KNOWS}, and the compose file interpolates none of them`,
      ];
    return [];
  });
}
