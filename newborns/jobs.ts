// A job of a newborn's rendered workflow, run here step by step as the forge
// would run it: what the newborn tests of a pipeline share (pipeline.test.ts,
// package-pipeline.test.ts). Each test makes the job's checkout and reads the
// steps out of it; `walk` runs them in their order:
//
//   actions/checkout   the first step, which the test made; any other checkout is a test's to stand in for
//   jdx/mise-action    mise install, and every later command through mise's environment
//   another action     what the test hands `walk` for it; an action it has no stand-in for fails here
//   run                the command, in a shell as the forge runs it, after mise
//
// A step's `if` and the expressions of its environment are the ones the test
// names, and the outputs of the step `setup`; any other fails here. What setup
// hands on, its outputs and the environment of the job, the later steps get as
// the forge gives them. A failed step skips the steps after it, except those
// whose condition says otherwise.
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { git, type Ran, tryRun } from './helpers.ts';

/** `git` that must succeed. */
export async function gitOk(dir: string, ...args: string[]): Promise<string> {
  const ran = await git(dir, ...args);
  assert.ok(ran.ok, ran.output);
  return ran.output.trim();
}

export interface Step {
  id?: string;
  uses?: string;
  if?: string;
  run?: string;
  with?: Record<string, string | number>;
  env?: Record<string, string>;
}

/** What one step did: its conclusion, what it printed, and for an upload the artifact it would make. */
export interface Done {
  step: string;
  conclusion: 'success' | 'failure' | 'skipped';
  output: string;
  artifact?: { name: string; files: string[] };
}

/** The lines `name=value` a step appended to a file of the forge's, as a map. */
export const handed = (file: string): Record<string, string> =>
  Object.fromEntries(
    (existsSync(file) ? readFileSync(file, 'utf8') : '')
      .split('\n')
      .filter(Boolean)
      .map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]),
  );

/** What the step `name` of a job did. */
export const of = (run: { done: Done[] }, name: string): Done => {
  const found = run.done.find((d) => d.step === name);
  assert.ok(found, `no step ${name}: ${run.done.map((d) => d.step).join(', ')}`);
  return found;
};

/** A command run as the forge runs a step's `run`, in the job's checkout, through mise's environment. */
export type Shell = (command: string, env?: Record<string, string>) => Promise<Ran>;

/** Where a job's run stands when a step's condition is asked. */
export interface State {
  failed: boolean;
  conclusion(step: string): Done['conclusion'] | undefined;
  outputs: Record<string, string>;
}

export interface Walk {
  /** The job's checkout, where every step runs. */
  job: string;
  /** The job's environment before setup: the world's, the forge's, and the machine's. */
  env: Record<string, string>;
  /** The files of the forge's that a step appends to. */
  files: { GITHUB_OUTPUT: string; GITHUB_ENV: string };
  /** The value of each expression a step's environment may hold, but the outputs of setup. */
  values: Record<string, string>;
  /** Each condition a step's `if` may hold, with whether the step runs. */
  conditions?: Record<string, (state: State) => boolean>;
  /** What an action other than checkout and mise does here. */
  action?: (step: Step, shell: Shell) => Promise<Ran & { artifact?: Done['artifact'] }>;
  /** Called with each step's name and the job's checkout once the step is done. */
  after?: (step: string, job: string) => void;
  /** The step, by its name, after which the walk ends. */
  last?: string;
}

/** The steps of a job, the first its checkout, each run as the forge would run it; a step's name is its id, command or action. */
export async function walk(steps: Step[], w: Walk): Promise<{ done: Done[]; ok: boolean }> {
  let env = { ...w.env };
  let outputs: Record<string, string> = {};
  let failed = false;
  let withMise = false;
  const done: Done[] = [];
  const conclusion = (id: string) => done.find((d) => d.step === id)?.conclusion;
  const value = (text: string): string => {
    const output = /^\$\{\{ steps\.setup\.outputs\.([\w-]+) \}\}$/.exec(text)?.[1];
    if (output) return outputs[output] ?? '';
    const resolved = w.values[text];
    if (resolved === undefined) throw new Error(`an expression this file does not stand in for: ${text}`);
    return resolved;
  };
  const runs = (step: Step): boolean => {
    if (step.if === undefined) return !failed;
    const condition = w.conditions?.[step.if];
    if (!condition) throw new Error(`a condition this file does not stand in for: ${step.if}`);
    return condition({ failed, conclusion, outputs });
  };
  const shell: Shell = (command, extra = {}) =>
    tryRun('mise', ['exec', '--', 'sh', '-e', '-c', command], w.job, { ...env, ...w.files, ...extra });

  assert.match(steps[0]?.uses ?? '', /^actions\/checkout@/);
  done.push({ step: 'checkout', conclusion: 'success', output: '' });
  for (const step of steps.slice(1)) {
    const name = step.id ?? step.run ?? step.uses ?? '';
    if (!runs(step)) {
      done.push({ step: name, conclusion: 'skipped', output: '' });
      continue;
    }
    let ran: Ran & { artifact?: Done['artifact'] };
    if (step.uses?.startsWith('jdx/mise-action@')) {
      ran = await tryRun('sh', ['-c', 'mise trust -q && mise install -q'], w.job, env);
      withMise = true;
    } else if (step.uses && w.action) ran = await w.action(step, shell);
    else if (step.run) {
      assert.ok(withMise, `${step.run} runs before mise`);
      const stepEnv = Object.fromEntries(Object.entries(step.env ?? {}).map(([k, v]) => [k, value(v)]));
      ran = await shell(step.run, stepEnv);
      if (step.id === 'setup') {
        outputs = handed(w.files.GITHUB_OUTPUT);
        env = { ...env, ...handed(w.files.GITHUB_ENV) };
      }
    } else throw new Error(`a step this file does not stand in for: ${JSON.stringify(step)}`);
    done.push({
      step: name,
      conclusion: ran.ok ? 'success' : 'failure',
      output: ran.output,
      ...(ran.artifact && { artifact: ran.artifact }),
    });
    w.after?.(name, w.job);
    if (!ran.ok) failed = true;
    if (name === w.last) break;
  }
  return { done, ok: !failed };
}
