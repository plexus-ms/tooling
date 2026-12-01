// A composite action of this repo, run as a runner of the forge runs one, for the newborn tests.
// Its steps run in order, each `if:` and each value of `env:` evaluated in the forge's expression language as far as this repo's actions use it: string literals, ==, !=, &&, ||, parentheses, format, and the contexts inputs, github and steps.
// A `run:` step runs in the runner's shell for `shell: bash`, with GITHUB_OUTPUT and GITHUB_ENV as files of its own; a `uses:` step runs the stand-in the caller gives for that action.
// What the job's later steps would get is what the steps wrote to GITHUB_ENV.
// A step that fails without continue-on-error fails the run, and an expression or an action it does not know is refused, never guessed.
// It runs no post step, so what an action does at the end of the job, as the server's action stopping its server, is not shown here.
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import { tryRun } from './helpers.ts';

/** What a step left for the steps after it. */
export interface StepResult {
  outcome: 'success' | 'failure' | 'skipped';
  outputs: Record<string, string>;
}

/** A stand-in for a `uses:` step: given the step's evaluated `env:` and a directory of its own. */
export type Uses = (env: Record<string, string>, dir: string) => Promise<Omit<StepResult, 'outcome'> & { ok: boolean }>;

/** A run of the action: the job's environment it wrote, what its run steps printed, and each step by id. */
export interface CompositeRun {
  env: Record<string, string>;
  said: string;
  steps: Record<string, StepResult>;
}

interface Step {
  id?: string;
  if?: string;
  env?: Record<string, string>;
  run?: string;
  uses?: string;
  'continue-on-error'?: boolean;
}

type Value = string | boolean;
interface Context {
  inputs: Record<string, string>;
  github: Record<string, string>;
  steps: Record<string, StepResult>;
}

const truthy = (value: Value) => value !== '' && value !== false;

/** One expression, without its `${{ }}`. */
export function evaluate(source: string, context: Context): Value {
  const pattern = /\s*('(?:[^']|'')*'|==|!=|&&|\|\||[(),]|[A-Za-z_][\w.-]*)\s*/y;
  const tokens: string[] = [];
  while (pattern.lastIndex < source.length) {
    const match = pattern.exec(source);
    if (!match?.[1]) throw new Error(`cannot read the expression ${source}`);
    tokens.push(match[1]);
  }
  let at = 0;
  const next = () => {
    const token = tokens[at++];
    if (token === undefined) throw new Error(`the expression ${source} ends early`);
    return token;
  };
  const either = (): Value => {
    let value = both();
    while (tokens[at] === '||') {
      at++;
      const right = both();
      value = truthy(value) ? value : right;
    }
    return value;
  };
  const both = (): Value => {
    let value = compared();
    while (tokens[at] === '&&') {
      at++;
      const right = compared();
      value = truthy(value) ? right : value;
    }
    return value;
  };
  const compared = (): Value => {
    const left = primary();
    const operator = tokens[at];
    if (operator !== '==' && operator !== '!=') return left;
    at++;
    return (String(left) === String(primary())) === (operator === '==');
  };
  const primary = (): Value => {
    const token = next();
    if (token === '(') {
      const value = either();
      if (next() !== ')') throw new Error(`unbalanced parentheses in ${source}`);
      return value;
    }
    if (token.startsWith("'")) return token.slice(1, -1).replaceAll("''", "'");
    if (tokens[at] === '(') {
      if (token !== 'format') throw new Error(`no function ${token} here`);
      at++;
      const args: Value[] = [];
      while (tokens[at] !== ')') {
        args.push(either());
        if (tokens[at] === ',') at++;
      }
      at++;
      return String(args[0]).replace(/\{(\d+)\}/g, (_, n) => String(args[Number(n) + 1] ?? ''));
    }
    const [root, ...path] = token.split('.');
    if (root !== 'inputs' && root !== 'github' && root !== 'steps') throw new Error(`no context ${root} here`);
    let value: unknown = context[root];
    for (const part of path) value = value && typeof value === 'object' ? (value as Record<string, unknown>)[part] : '';
    return typeof value === 'string' || typeof value === 'boolean' ? value : '';
  };
  const value = either();
  if (at !== tokens.length) throw new Error(`cannot read the expression ${source}`);
  return value;
}

const interpolate = (text: string, context: Context) =>
  text.replace(/\$\{\{(.*?)\}\}/g, (_, expression: string) => String(evaluate(expression, context)));

/** `KEY=value` lines of a runner's file. */
const pairs = (file: string): Record<string, string> =>
  Object.fromEntries(
    readFileSync(file, 'utf8')
      .split('\n')
      .filter((line) => line.includes('='))
      .map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]),
  );

/**
 * Runs the composite action in `action` (its directory) in `dir`, with
 * `inputs` over the defaults of its action.yml, the `github` context, `env`
 * under every run step's own, and a stand-in for each action it uses, by its
 * name without the ref.
 */
export async function runComposite(
  action: string,
  options: {
    dir: string;
    inputs: Record<string, string>;
    github: Record<string, string>;
    env?: Record<string, string>;
    uses: Record<string, Uses>;
  },
): Promise<CompositeRun> {
  const manifest = parse(readFileSync(join(action, 'action.yml'), 'utf8'));
  const inputs: Record<string, string> = {};
  for (const [name, input] of Object.entries(manifest.inputs ?? {}))
    inputs[name] = options.inputs[name] ?? String((input as { default?: string }).default ?? '');
  const context: Context = { inputs, github: options.github, steps: {} };
  const jobEnv: Record<string, string> = {};
  let said = '';
  for (const [n, step] of (manifest.runs.steps as Step[]).entries()) {
    const condition = step.if?.replace(/^\s*\$\{\{(.*)\}\}\s*$/, '$1');
    let result: StepResult;
    if (condition !== undefined && !truthy(evaluate(condition, context))) {
      result = { outcome: 'skipped', outputs: {} };
    } else {
      const env = Object.fromEntries(
        Object.entries(step.env ?? {}).map(([name, value]) => [name, interpolate(String(value), context)]),
      );
      const own = join(options.dir, `step-${n}`);
      let ok: boolean;
      let outputs: Record<string, string>;
      if (step.run !== undefined) {
        const output = `${own}-output`;
        const githubEnv = `${own}-env`;
        writeFileSync(output, '');
        writeFileSync(githubEnv, '');
        const ran = await tryRun('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', step.run], options.dir, {
          ...options.env,
          ...jobEnv,
          ...env,
          GITHUB_ACTION_PATH: action,
          GITHUB_OUTPUT: output,
          GITHUB_ENV: githubEnv,
        });
        said += ran.output;
        ok = ran.ok;
        outputs = pairs(output);
        Object.assign(jobEnv, pairs(githubEnv));
      } else {
        const name = step.uses?.replace(/@.*$/, '') ?? '';
        const stand = options.uses[name];
        if (!stand) throw new Error(`no stand-in for the action ${step.uses}`);
        ({ ok, outputs } = await stand(env, own));
      }
      if (!ok && !step['continue-on-error']) throw new Error(`the step ${step.id ?? n} failed:\n${said}`);
      result = { outcome: ok ? 'success' : 'failure', outputs };
    }
    if (step.id) context.steps[step.id] = result;
  }
  return { env: jobEnv, said, steps: context.steps };
}
