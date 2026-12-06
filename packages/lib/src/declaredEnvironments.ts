// The environments a repo declares: the one place that reads them, validates
// them, and says which branch each deploys from. A tool that needs the
// declaration calls `readDeclaredEnvironments` (or `declareEnvironments` on a
// value it has read itself) and never looks at the marker's `environments`
// itself; no code outside this file spells a branch `env/<name>`.
//
// The declaration is the answer `environments` of the repo's root marker
// (§ 1.4 PLX, § 3 PLX-Delivery), a map keyed by the environment's name:
//   <name>:
//     promotes_from  required: `main`, or the name of another declared
//                    environment; a cycle of sources is refused
//     auto_promote   optional boolean, false where left out
// A name is one lowercase word by the rule environment files follow
// (environments.ts, `environmentNameProblem`), and `main` is none. No other
// key is allowed. No name has a meaning: the declaration is the one place
// that orders the environments, and the branch of an environment is
// `env/<name>` for every name (`environmentBranch`), found again from the
// branch by `environmentOfBranch`; a branch of a name the repo does not
// declare belongs to no environment.
//
// `declareEnvironments` never throws: whatever makes the declaration invalid
// is a line of `problems`, one per fault, every one found in one run, and the
// environments that could be read are returned all the same, so that `plx
// doctor` reports everything and a verb that deploys refuses any problem.
// `readDeclaredEnvironments` reads the root marker's frontmatter; a repo
// without a marker, or a marker without `environments` (or with an empty one),
// declares nothing, and a marker that cannot be read is one problem.
//
// A template reads the declaration as plx computes it, never the raw answer:
// `templateAnswers` gives every render the answer `declared_environments`, a
// list of each environment's `name`, `branch`, `source` and `auto_promote`, in
// the order written, and empty where the declaration is invalid, so that no
// template spells a branch and a repo whose declaration is invalid renders no
// branch at all. It is computed for every render and never written into a
// marker; a value given for it is replaced. The plx of an earlier version,
// which renders the templates of the version a repo takes and hands them the
// answers alone, computes none: the templates read it with an empty default,
// and render as for a repo that declares no environment.
import { join } from 'node:path';
import { isMapping } from './compose.ts';
import type { Context } from './context.ts';
import { environmentNameProblem } from './environments.ts';
import { MARKER_FILE, splitFrontmatter } from './marker.ts';

/** The branch every change lands on, and the source of the environments that promote first. */
export const DEFAULT_BRANCH = 'main';

/** The answer of a root marker that holds the declaration. */
export const ENVIRONMENTS_KEY = 'environments';

/** One declared environment. */
export interface DeclaredEnvironment {
  name: string;
  /** `main` or another declared environment's name. */
  promotesFrom: string;
  autoPromote: boolean;
  /** Its branch, `env/<name>`. */
  branch: string;
  /** The branch it promotes from: `main`, or the branch of the environment it promotes from. */
  source: string;
}

/** The declaration as far as it could be read, and what makes it invalid. */
export interface DeclaredEnvironments {
  /** In the order written. */
  environments: DeclaredEnvironment[];
  /** One line per fault; empty when the declaration is valid. */
  problems: string[];
}

const KEYS = ['promotes_from', 'auto_promote'];
const code = (text: string) => `\`${text}\``;

/** The branch of an environment. */
export const environmentBranch = (name: string): string => `env/${name}`;

/** The environment a branch deploys, or undefined where the branch is none's. */
export const environmentOfBranch = (environments: readonly DeclaredEnvironment[], ref: string): string | undefined =>
  environments.find((e) => e.branch === ref)?.name;

/** The answer a render is given the declaration under (`templateAnswers`). */
export const DECLARED_ENVIRONMENTS_KEY = 'declared_environments';

/** The answers a render is given: `answers` with the declaration of their `environments`, as the header says. */
export function templateAnswers<T extends Record<string, unknown>>(answers: T): T & Record<string, unknown> {
  const declared = declareEnvironments(answers[ENVIRONMENTS_KEY]);
  const environments =
    declared.problems.length > 0
      ? []
      : declared.environments.map(({ name, branch, source, autoPromote }) => ({
          name,
          branch,
          source,
          auto_promote: autoPromote,
        }));
  return { ...answers, [DECLARED_ENVIRONMENTS_KEY]: environments };
}

/** The branches of a valid declaration for a refusal, joined by `joiner`. */
export const describeBranches = (declared: DeclaredEnvironments, joiner: 'and' | 'or'): string =>
  declared.environments.map((e) => e.branch).join(` ${joiner} `);

/**
 * Why no branch deploys, for a refusal to put where it would list the branches: the declaration's
 * problems where it is invalid, where to declare an environment where there is none, and undefined
 * where branches deploy.
 */
export const declarationRefusal = (declared: DeclaredEnvironments): string | undefined =>
  declared.problems.length > 0
    ? `the ${code(ENVIRONMENTS_KEY)} of the root marker are invalid: ${declared.problems.join('; ')}`
    : declared.environments.length === 0
      ? `the repo declares no environment; declare one under ${code(ENVIRONMENTS_KEY)} in the root marker`
      : undefined;

/**
 * Why `name` is no environment a run may deploy into: the declaration's refusal where no branch deploys, that the
 * repo does not declare it, naming those it does, and undefined where it declares it.
 */
export const environmentRefusal = (declared: DeclaredEnvironments, name: string): string | undefined =>
  declarationRefusal(declared) ??
  (declared.environments.some((e) => e.name === name)
    ? undefined
    : `the repo declares no environment ${code(name)}; it declares ${declared.environments.map((e) => e.name).join(' and ')}`);

/** The declaration from the value of `environments`: undefined, null and an empty map declare nothing. */
export function declareEnvironments(value: unknown): DeclaredEnvironments {
  if (value === undefined || value === null) return { environments: [], problems: [] };
  if (!isMapping(value))
    return {
      environments: [],
      problems: [
        `${code(ENVIRONMENTS_KEY)} is not a map of environment names to their \`promotes_from\` and \`auto_promote\``,
      ],
    };
  const problems: string[] = [];
  const read: { name: string; promotesFrom?: string; autoPromote: boolean }[] = [];
  for (const [name, entry] of Object.entries(value)) {
    const nameProblem =
      name === DEFAULT_BRANCH
        ? `${code(name)} is no environment name: it is the branch environments promote from`
        : environmentNameProblem(name);
    if (nameProblem) {
      problems.push(nameProblem);
      continue;
    }
    if (entry === null || entry === undefined) {
      problems.push(`${code(name)} has no \`promotes_from\``);
      continue;
    }
    if (!isMapping(entry)) {
      problems.push(`${code(name)} is not a map of \`promotes_from\` and \`auto_promote\``);
      continue;
    }
    for (const key of Object.keys(entry).filter((k) => !KEYS.includes(k)))
      problems.push(`${code(name)}: unknown key ${code(key)}; the keys are \`promotes_from\` and \`auto_promote\``);
    const from = entry.promotes_from;
    if (from === undefined || from === null) problems.push(`${code(name)} has no \`promotes_from\``);
    else if (typeof from !== 'string') problems.push(`${code(name)}: \`promotes_from\` is not a string`);
    const auto = entry.auto_promote === undefined ? false : entry.auto_promote;
    if (typeof auto !== 'boolean') problems.push(`${code(name)}: \`auto_promote\` is not a boolean`);
    read.push({ name, ...(typeof from === 'string' ? { promotesFrom: from } : {}), autoPromote: auto === true });
  }
  const declared = new Set(read.map((e) => e.name));
  for (const e of read)
    if (e.promotesFrom !== undefined && e.promotesFrom !== DEFAULT_BRANCH && !declared.has(e.promotesFrom))
      problems.push(
        `${code(e.name)}: \`promotes_from\` names ${code(e.promotesFrom)}, which is neither \`${DEFAULT_BRANCH}\` nor a declared environment`,
      );
  problems.push(...cycles(read));
  const environments = read.flatMap((e): DeclaredEnvironment[] =>
    e.promotesFrom === undefined
      ? []
      : [
          {
            name: e.name,
            promotesFrom: e.promotesFrom,
            autoPromote: e.autoPromote,
            branch: environmentBranch(e.name),
            source: e.promotesFrom === DEFAULT_BRANCH ? DEFAULT_BRANCH : environmentBranch(e.promotesFrom),
          },
        ],
  );
  return { environments, problems };
}

/** One line for each cycle of sources, its members in the order the walk from the first declared of them meets them. */
function cycles(read: { name: string; promotesFrom?: string }[]): string[] {
  const from = new Map(read.map((e) => [e.name, e.promotesFrom]));
  const seen = new Set<string>();
  const lines: string[] = [];
  for (const { name } of read) {
    const path: string[] = [];
    let at: string | undefined = name;
    while (at !== undefined && !path.includes(at) && !seen.has(at)) {
      path.push(at);
      at = from.get(at);
    }
    for (const visited of path) seen.add(visited);
    const start = at === undefined ? -1 : path.indexOf(at);
    if (start < 0) continue;
    const members = path.slice(start);
    lines.push(
      members.length === 1
        ? `the environment ${code(members[0] ?? '')} promotes from itself`
        : `the environments ${members.map(code).join(', ')} promote from one another in a cycle`,
    );
  }
  return lines;
}

/** The declaration of the repo at `dir`, from its root marker. */
export async function readDeclaredEnvironments(ctx: Context, dir: string): Promise<DeclaredEnvironments> {
  let text: string;
  try {
    text = await ctx.readFile(join(dir, MARKER_FILE));
  } catch {
    return { environments: [], problems: [] };
  }
  try {
    return declareEnvironments(splitFrontmatter(text).data[ENVIRONMENTS_KEY]);
  } catch (error) {
    return {
      environments: [],
      problems: [`${MARKER_FILE}: ${error instanceof Error ? error.message : String(error)}`],
    };
  }
}
