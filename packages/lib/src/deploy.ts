// deploy: brings every stack of a checkout that has an environment's file onto
// the host the file names (§ 6 PLX-Delivery), through the stack playbook,
// plexus.platform.stack, whose header says what it does on the host. Every
// change on a host is the playbook's: this verb finds, renders, resolves, runs
// ansible-playbook and reports, and holds no rollback and no health logic of
// its own. It reads the checkout and nothing else of the repo's tenant: no
// second repo, no inventory. In order:
//
//   1. The stacks, from the checkout (`loadStacks`, stacks.ts). A checkout
//      with a problem the loader reports is refused with the loader's words,
//      among them a stack/ its root marker does not name, but for an app no
//      stack uses; `plx doctor` reports them too. A checkout without a
//      stack is refused, for a deploy that deploys nothing is no success,
//      and the refusal names every compose file inside an app, where stacks
//      lived before.
//   2. The environment's files: a stack's file is `<environment>.yaml` in its
//      directory (environments.ts), and its `host` is where the stack goes. A
//      file with a problem refuses the run, with every problem of every
//      stack's file for this environment, before any host or registry is
//      reached; the files of other environments are not read for it. Where no
//      stack has the file, the run ends here: the summary names each stack,
//      and the verb fails, for nothing was deployed; it needs no Ansible.
//   3. The rendering: each compose.yaml with ${PLEXUS_TAG}, bare or with an
//      error message, set to the commit (given, else the checkout's HEAD),
//      and every app's image, `<name>:<commit>` then, replaced by
//      `<name>@<digest>`, the digest the registry holds for it, read with
//      Docker's buildx and Docker's login to the registry (`docker buildx
//      imagetools inspect`); where the tag is a whole unquoted value, the
//      commit goes in double-quoted, so that YAML never reads it as a number.
//      `$$` escapes the variable, which then stays as written. Before any
//      registry or host is reached, a file that interpolates a name under
//      PLEXUS_ that the platform does not provide (`unprovidedFindings`,
//      PLEXUS_COMMIT_SHA among them) refuses the run, since the host would
//      read it as empty and the deploy hands a container no commit and no
//      version. The digest
//      replaces only the value of the `image:` key of each service the loader
//      names as running an app, so a literal pin whose reference starts the
//      same way keeps its own; every other byte of the file stays as it is.
//      An image pinned literally is left as written, so a stack without an
//      app reads no registry. An app's image that does not resolve refuses
//      the whole run before any host is reached, and a registry that refuses
//      the client names `docker login <registry>`; a read of a digest that
//      takes more than two minutes is stopped and does not resolve. So does a
//      service the loader names as running an app whose image in the rendered
//      file, read again, is not pinned by its digest: one that takes its image
//      through a merge key, or is an alias of a whole mapping, named with
//      where its image comes from. Each rendered file is
//      written into a directory of the run's own under the system's temporary
//      directory.
//   4. Ansible: `ansible-playbook --syntax-check plexus.platform.stack` once;
//      ansible-playbook not on the PATH, or a playbook it cannot load (the
//      collection, or its dependency community.docker, not where Ansible
//      looks), refuses the run, naming what to install; a check that takes
//      more than two minutes is stopped and refuses the run, saying so. Which
//      version of the collection is installed is not checked.
//   5. The runs, one per stack with the file, all at once:
//        ansible-playbook --ssh-common-args '-o StrictHostKeyChecking=accept-new'
//          -e '{"stack_name": <stack>, "stack_environment_file": <its file>,
//          "stack_compose_file": <rendered file>}' [--check --diff]
//          [<arguments after -->] plexus.platform.stack
//      with no inventory, user or port, and the variables as one JSON object,
//      since Ansible splits `key=value` words on whitespace and a path may
//      hold some: the playbook takes the host from the
//      file, and the environment's name from its name; it resolves the file's
//      `op://` pointers where it runs, with the `op` there (§ 1 PLX-Secrets).
//      The run is in the run's directory, so that no ansible.cfg of the
//      checkout is read, with stdin from /dev/null and the default callback
//      printing its results as JSON. A run's output, both streams in one, is
//      held until it ends and then written as one block under
//      `── <stack>-<environment> → <host> ──`, so no two runs' lines meet. A
//      run that takes more than an hour is stopped and fails.
//   6. The summary, one line per stack of the checkout, by name:
//        ✓ <stack>-<environment>: deployed | unchanged | would deploy
//        ✗ <stack>-<environment>: rolled back: <why> | failed: <why>
//      which is the last `msg` the run prints (its task Result); where a run
//      ends before that line, `✗ …: failed: ansible-playbook exited <code>:
//      <its last message>`. The exit code decides over the text: a run whose
//      last line is a success and whose exit is not 0 is `✗ …: failed:
//      ansible-playbook exited <code>, though its last line says <it>`. A
//      stack without the environment's file is `- …: no <environment>.yaml;
//      not deployed`. A stack's failure stops no other's run;
//      the verb fails when any line is ✗. The directory of the run is removed.
//
// What a run needs where it runs: Docker with buildx, logged in to every
// registry an app's image is in (for the digests); ansible-playbook on the
// PATH and the collection plexus.platform where Ansible looks, which brings
// community.docker at the version its galaxy.yml names (for any stack with a
// file); SSH access to each file's host as the user it names, else the default user the stack playbook's header names, whose host key
// is taken on first contact (accept-new) into the known_hosts of whoever runs
// it; and, where an environment has secrets, `op` on the PATH, signed in or
// with OP_SERVICE_ACCOUNT_TOKEN, which the playbook reads them with. A person
// runs the same verb from a checkout with their own session of the vault.
// In CI (GITHUB_ACTIONS), a run whose files list secrets and that has no OP_SERVICE_ACCOUNT_TOKEN is refused before any host is reached, naming the repository secret DEPLOY_VAULT_TOKEN.
//
// Every process the verb starts runs in a process group of its own, with a
// limit: two minutes for a read (a digest, the syntax check), an hour for a
// run. A SIGINT or SIGTERM to plx stops each of them and ends plx by the same
// signal, a non-zero exit. While the digests are read it prints nothing more.
// From the syntax check on it first prints the summary, each stack not done
// as `✗ …: interrupted: plx was stopped before the playbook ran; no host was
// reached`, or, once the runs are under way, `✗ …: interrupted: plx was
// stopped while the playbook ran, which may have left the host mid-deploy`,
// and removes the directory of the run.
//
// Under --dry-run every read happens, the digests among them, and each run is
// the playbook's own dry run, `--check --diff`, which reaches the host,
// changes nothing and ends `would deploy` or `unchanged`. The directory of the
// run is kept and named, so that each command printed runs as it stands;
// without `--check --diff` it is the deploy.
//
//   plx deploy --environment staging
//   plx deploy                                  # in a job, the environment from the branch
//   plx -n deploy -e production                 # the playbook's --check --diff
//   plx deploy -e staging -- -e stack_wait_timeout=180
import { rmSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { type Document, isAlias, isMap, isScalar, isSeq, parseDocument, visit } from 'yaml';
import { parseCompose } from './compose.ts';
import type { Context } from './context.ts';
import { write } from './effects.ts';
import { type Environment, unprovidedFindings } from './environments.ts';
import { detailOf, ExecError, onInterrupt, render, TimeoutError } from './io.ts';
import { APPS_DIR } from './model.ts';
import { isFile, loadStacks, type Stack, type StackProblem } from './stacks.ts';
import { UsageError } from './version.ts';

export interface DeployOptions {
  environment: string;
  /** The commit whose images are deployed; default the checkout's HEAD, read only where a stack needs it. */
  commit?: string;
  /** The checkout; default the cwd. */
  dir?: string;
  /** Arguments for every run of ansible-playbook, after the verb's own and before the playbook. */
  ansible?: string[];
  /** The Plexus version of the running plx, which the collection is installed at. */
  version?: string;
}

/** What a stack came to; `would deploy` is a dry run's deploy. */
export type DeployOutcome =
  | 'deployed'
  | 'unchanged'
  | 'would deploy'
  | 'rolled back'
  | 'failed'
  | 'interrupted'
  | 'no file';

export interface StackOutcome {
  stack: string;
  environment: string;
  /** The `host` of the stack's file for the environment, as written. */
  host?: string;
  outcome: DeployOutcome;
  ok: boolean;
  /** The summary line without its mark: `<stack>-<environment>: …`. */
  line: string;
}

export interface DeployRun {
  environment: string;
  /** The commit the images are of, where a stack needed one. */
  commit?: string;
  /** Every stack of the checkout, by name. */
  stacks: StackOutcome[];
  ok: boolean;
}

/** The playbook, by its name in the collection. */
const PLAYBOOK = 'plexus.platform.stack';

/** What the playbook's task Result ends with, and whether it is a success. */
const RESULTS: [string, DeployOutcome, boolean][] = [
  ['deployed', 'deployed', true],
  ['unchanged', 'unchanged', true],
  ['would deploy', 'would deploy', true],
  ['rolled back: ', 'rolled back', false],
  ['failed: ', 'failed', false],
];

/** The tag variable as the stack contract spells it, bare or with an error message; `$$` escapes it. */
const TAG_VARIABLE = /(?<!\$)\$\{PLEXUS_TAG(?::\?[^}]*)?\}/g;
/** The same at the end of an image reference, with the colon before it. */
const TAG_SUFFIX = /:\$\{PLEXUS_TAG(?::\?[^}]*)?\}$/;

/** Where the collection is installed from, before its version. */
const COLLECTION = 'git+https://github.com/plexus-ms/tooling.git#/ansible/platform/,';

/**
 * How long a run of the playbook may take, and a read (a digest, the syntax
 * check): a process given a limit runs in a process group of its own, which
 * a signal to plx stops with it (io.ts).
 */
const RUN_LIMIT = 60 * 60_000;
const READ_LIMIT = 2 * 60_000;

/** Ansible as the verb reads it: the default callback, its results as JSON, no colour. */
const ANSIBLE_ENV = {
  ANSIBLE_STDOUT_CALLBACK: 'ansible.builtin.default',
  ANSIBLE_CALLBACK_RESULT_FORMAT: 'json',
  ANSIBLE_NOCOLOR: '1',
};

/** One stack's deploy: its name, the environment's file and the `host` that names. */
interface Leg {
  stack: string;
  file: string;
  host: string;
}

export async function deploy(ctx: Context, options: DeployOptions): Promise<DeployRun> {
  const { environment } = options;
  const dir = options.dir ?? '.';
  const repo = await loadStacks(ctx, dir);
  refuseProblems(repo.problems);
  if (repo.stacks.length === 0) throw new Error(await noStack(ctx, repo.root));
  const named = repo.stacks.map((s) => ({ stack: s, file: s.environments.find((e) => e.name === environment) }));
  refuseFiles(repo.root, named, environment);
  refuseMissingToken(repo.root, named);
  refuseTemplated([repo.root, ...named.flatMap(({ file }) => (file ? [file.file] : [])), tmpdir()]);
  const legs = named.flatMap(({ stack, file }): Leg[] =>
    file ? [{ stack: stack.name, file: file.file, host: file.host as string }] : [],
  );
  await refuseUnprovided(
    ctx,
    named.flatMap(({ stack, file }) => (file ? [stack] : [])),
  );
  const names = repo.stacks.map((s) => s.name);
  const everyStack = (outcomes: StackOutcome[]) => withTheRest(outcomes, names, environment);
  if (legs.length === 0) {
    const outcomes = everyStack([]);
    report(ctx, outcomes);
    ctx.done(`no stack has a ${environment}.yaml: nothing was deployed`, false);
    return { environment, stacks: outcomes, ok: false };
  }

  // The commit, read once and only where a stack's file needs it.
  let commit: Promise<string> | undefined;
  const commitOf = () => {
    commit ??= options.commit
      ? Promise.resolve(options.commit)
      : ctx.read('git', ['-C', dir, 'rev-parse', 'HEAD']).then((out) => out.trim());
    return commit;
  };
  const stackOf = (name: string) => repo.stacks.find((s) => s.name === name) as Stack;
  const rendered = await Promise.all(legs.map(async (leg) => renderStack(ctx, stackOf(leg.stack), commitOf)));
  const unresolved = rendered.flatMap((r) => ('unresolved' in r ? r.unresolved : []));
  if (unresolved.length > 0) throw new Error(`${unresolved.join('\n')}\nno stack was deployed`);

  const scratch = await mkdtemp(join(tmpdir(), 'plx-deploy-'));
  const kept = () => ctx.say(`the compose files handed to the playbook are kept in ${scratch}`);
  const ran: StackOutcome[] = [];
  let started = false;
  // A signal ends plx without unwinding: each exec kills its process group
  // first (io.ts), then this reports every stack, the ones not done as
  // interrupted, before or during their runs, and removes the run's
  // directory; the signal then ends plx.
  const release = onInterrupt(() => {
    const running = legs.filter((leg) => !ran.some((o) => o.stack === leg.stack));
    if (ctx.dryRun) kept();
    else rmSync(scratch, { recursive: true, force: true });
    report(ctx, everyStack([...ran, ...running.map((leg) => interrupted(leg, environment, started))]));
  });
  try {
    await checkAnsible(ctx, scratch, options.version);
    started = true;
    await Promise.all(
      legs.map(async (leg, i) => {
        ran.push(await runStack(ctx, options, leg, (rendered[i] as { text: string }).text, scratch));
      }),
    );
  } finally {
    release();
    if (ctx.dryRun) kept();
    else await rm(scratch, { recursive: true, force: true });
  }
  const outcomes = everyStack(ran);
  report(ctx, outcomes);
  const used = commit === undefined ? undefined : await commit;
  return { environment, ...(used ? { commit: used } : {}), stacks: outcomes, ok: outcomes.every((o) => o.ok) };
}

/**
 * The outcomes of the runs with every other stack of the checkout, which has
 * no file for the environment; sorted by stack.
 */
function withTheRest(ran: StackOutcome[], names: string[], environment: string): StackOutcome[] {
  const outcomes = [...ran];
  for (const name of names)
    if (!outcomes.some((o) => o.stack === name))
      outcomes.push({
        stack: name,
        environment,
        outcome: 'no file',
        ok: true,
        line: `${name}-${environment}: no ${environment}.yaml; not deployed`,
      });
  return outcomes.sort((a, b) => a.stack.localeCompare(b.stack));
}

/** The summary: one line per stack. */
function report(ctx: Context, outcomes: StackOutcome[]): void {
  for (const o of outcomes)
    if (o.outcome === 'no file') ctx.say(`- ${o.line}`);
    else ctx.done(o.line, o.ok);
}

/** A stack whose run was under way, or had not begun, when a signal ended plx. */
const interrupted = (leg: Leg, environment: string, started: boolean): StackOutcome => ({
  stack: leg.stack,
  environment,
  host: leg.host,
  outcome: 'interrupted',
  ok: false,
  line: started
    ? `${leg.stack}-${environment}: interrupted: plx was stopped while the playbook ran, which may have left the host mid-deploy`
    : `${leg.stack}-${environment}: interrupted: plx was stopped before the playbook ran; no host was reached`,
});

/**
 * Why a checkout without a stack is refused, naming every compose file inside
 * an app, where stacks lived before (`apps/<app>/compose.yaml` and
 * `apps/<app>/docker/compose.yaml`).
 */
async function noStack(ctx: Context, root: string): Promise<string> {
  const apps = await ctx.readDir(join(root, APPS_DIR)).catch(() => []);
  const old: string[] = [];
  for (const app of apps.filter((e) => e.directory).map((e) => e.name))
    for (const path of [join(APPS_DIR, app, 'compose.yaml'), join(APPS_DIR, app, 'docker', 'compose.yaml')])
      if (await isFile(ctx, join(root, path))) old.push(path);
  const lines = [`${root} has no stack to deploy: a stack is stack/compose.yaml or stacks/<name>/compose.yaml`];
  for (const path of old.sort())
    lines.push(`${path} is a compose file inside an app, which no stack is: move it to stacks/<name>/compose.yaml`);
  return lines.join('\n');
}

/**
 * The problems of every stack's file for the environment, each under the
 * file's path in the repo, as one refusal; the files of other environments
 * are not asked.
 */
function refuseFiles(
  root: string,
  named: { stack: Stack; file: Environment | undefined }[],
  environment: string,
): void {
  const lines = named.flatMap(({ stack, file }) =>
    (file?.problems ?? []).map((problem) => `${relative(root, stack.dir)}/${problem}`),
  );
  if (lines.length > 0)
    throw new UsageError(`${lines.join('\n')}\nno stack was deployed into ${environment}; plx doctor reports the same`);
}

/**
 * Ansible templates a path it is given that holds `{{` or `{%`, on the deployer, so that the file it looks for is
 * not the one named: a checkout, a file or the scratch directory with either in its path is refused.
 */
function refuseTemplated(paths: string[]): void {
  const bad = paths.filter((path) => /\{[{%]/.test(path));
  if (bad.length > 0)
    throw new UsageError(
      `${bad.join(', ')} holds \`{{\` or \`{%\`, which Ansible would template on this machine, so the playbook would read another path: move the checkout, or set TMPDIR elsewhere; nothing ran`,
    );
}

/**
 * In CI, where the playbook resolves pointers with the repository's secret
 * `DEPLOY_VAULT_TOKEN` as OP_SERVICE_ACCOUNT_TOKEN, a run with pointers and
 * no token is refused here, naming the secret, since op's own error does not.
 * A person at a checkout has a session of their own, and is not asked.
 */
function refuseMissingToken(root: string, named: { stack: Stack; file: Environment | undefined }[]): void {
  if (process.env.GITHUB_ACTIONS !== 'true' || process.env.OP_SERVICE_ACCOUNT_TOKEN) return;
  const files = named.flatMap(({ stack, file }) =>
    file && Object.keys(file.secrets).length > 0 ? [`${relative(root, stack.dir)}/${file.name}.yaml`] : [],
  );
  if (files.length > 0)
    throw new UsageError(
      `${files.join(', ')} list secrets, and the job has no token to read them with: the repository secret DEPLOY_VAULT_TOKEN is missing or empty; no host was reached`,
    );
}

/**
 * The compose files of the stacks to deploy, read for a name under the
 * reserved prefix that the platform does not provide (`unprovidedFindings`),
 * which compose would read as empty: each is refused with its words, before a
 * registry or a host is reached.
 */
async function refuseUnprovided(ctx: Context, stacks: Stack[]): Promise<void> {
  const lines = (
    await Promise.all(
      stacks.map(async (stack) =>
        unprovidedFindings(parseCompose(await ctx.readFile(stack.compose), stack.compose)).map(
          (finding) => `${stack.name}: ${finding}`,
        ),
      ),
    )
  ).flat();
  if (lines.length > 0) throw new UsageError(`${lines.join('\n')}\nno stack was deployed`);
}

/** The loader's problems, but an app no stack uses, as one refusal. */
function refuseProblems(problems: StackProblem[]): void {
  const blocking = problems.filter((p) => p.code !== 'unused-app');
  if (blocking.length === 0) return;
  const lines = blocking.map((p) => p.message);
  throw new UsageError(`${lines.join('\n')}\nno stack was deployed; plx doctor reports the same`);
}

/**
 * The stack's compose file as the playbook gets it: every app's image pinned
 * by the digest its commit's tag resolves to and the tag variable set to the
 * commit; or every image of its apps that does not resolve, each with why.
 */
async function renderStack(
  ctx: Context,
  stack: Stack,
  commitOf: () => Promise<string>,
): Promise<{ text: string } | { unresolved: string[] }> {
  const original = await ctx.readFile(stack.compose);
  const needsCommit = stack.apps.length > 0 || /(?<!\$)\$\{PLEXUS_TAG\b/.test(original);
  if (!needsCommit) return { text: original };
  const commit = await commitOf();
  const { services } = parseCompose(original, stack.compose);
  const written = [...new Set(stack.apps.map(({ service }) => String(services[service]?.image)))];
  const pins = await Promise.all(
    written.map(async (image) => {
      const name = image.replace(TAG_SUFFIX, '');
      const ref = `${name}:${commit}`;
      const found = await resolve(ctx, ref);
      return { image, ref, pinned: `${name}@${found.digest}`, why: found.why };
    }),
  );
  const unresolved = pins
    .filter((p) => p.why !== undefined)
    .map((p) => `${p.ref}, an image of the stack ${stack.name}, does not resolve: ${p.why}`);
  if (unresolved.length > 0) return { unresolved };
  const pinnedOf = new Map(pins.map((p) => [p.image, p.pinned]));
  const text = pinTag(pinImages(original, stack, pinnedOf), commit, stack.compose);
  const unpinned = unpinnedApps(text, original, stack);
  return unpinned.length > 0 ? { unresolved: unpinned } : { text };
}

/** A digest-pinned image reference. */
const BY_DIGEST = /@sha256:[0-9a-f]{64}$/;

/**
 * Every service the loader names as running an app whose image in the
 * rendered file, merge keys and same-file `extends` resolved, is not pinned by
 * its digest, with where its image comes from in the file as written: the
 * pin rewrites only a service's own `image:`, so an image it takes through a
 * merge key, or as an alias of a whole mapping, would run the commit's tag.
 */
function unpinnedApps(text: string, original: string, stack: Stack): string[] {
  const { services } = parseCompose(text, stack.compose);
  const doc = parseDocument(original);
  return stack.apps
    .filter(({ service }) => !BY_DIGEST.test(String(services[service]?.image ?? '')))
    .map(({ service }) => {
      const image = services[service]?.image;
      const runs = image === undefined ? 'an image this file does not name' : `\`${String(image)}\``;
      return `${stack.name}: the service \`${service}\` would run ${runs}, not an image pinned by its digest: ${whence(doc, service)}, which plx deploy does not rewrite; write the image in the service itself, \`image: <name>:\${PLEXUS_TAG}\``;
    });
}

/** Where a service's image comes from, as the file is written. */
function whence(doc: Document, service: string): string {
  const node = doc.getIn(['services', service], true);
  if (isAlias(node)) return `the service is the alias \`*${node.source}\``;
  const merge = isMap(node) ? node.items.find((pair) => isScalar(pair.key) && pair.key.value === '<<') : undefined;
  if (merge) return `its image comes through the merge key \`<<: ${aliasesOf(merge.value)}\``;
  return 'it has no `image:` of its own';
}

/** A merge key's value as written: an alias, or a list of them. */
function aliasesOf(node: unknown): string {
  if (isAlias(node)) return `*${node.source}`;
  if (isSeq(node)) return `[${node.items.map(aliasesOf).join(', ')}]`;
  return String(isScalar(node) ? node.value : node);
}

/**
 * `text` with the value of the `image:` key of every service the loader names
 * as running an app replaced by its pin from `pinnedOf`, quoted as it was;
 * every other byte stays as it is. A service without an `image:` of its own,
 * one that takes it from a service it extends, is left to that service.
 */
function pinImages(text: string, stack: Stack, pinnedOf: Map<string, string>): string {
  const doc = parseDocument(text);
  const values: [number, number, string][] = [];
  for (const { service } of stack.apps) {
    const node = doc.getIn(['services', service, 'image'], true);
    if (!(isScalar(node) || isAlias(node)) || !node.range) continue;
    const pinned = pinnedOf.get(String(isAlias(node) ? node.resolve(doc)?.toJSON() : node.value));
    if (pinned === undefined) continue;
    const style = isScalar(node) ? node.type : undefined;
    const value = style === 'QUOTE_DOUBLE' ? JSON.stringify(pinned) : style === 'QUOTE_SINGLE' ? `'${pinned}'` : pinned;
    values.push([node.range[0], node.range[1], value]);
  }
  let out = text;
  for (const [start, end, value] of values.sort((a, b) => b[0] - a[0]))
    out = `${out.slice(0, start)}${value}${out.slice(end)}`;
  return out;
}

/** The digest the registry holds for `ref`, as Docker's buildx reads it with Docker's login, or why there is none. */
async function resolve(ctx: Context, ref: string): Promise<{ digest?: string; why?: string }> {
  let answer: string;
  try {
    answer = await ctx.read('docker', ['buildx', 'imagetools', 'inspect', '--format', '{{json .Manifest}}', ref], {
      timeout: READ_LIMIT,
    });
  } catch (error) {
    if (error instanceof TimeoutError)
      return { why: `docker buildx did not answer within ${READ_LIMIT / 60_000} minutes and was stopped` };
    if (!(error instanceof ExecError))
      return { why: `docker could not run (${detailOf(error)}); the digests are read with Docker's buildx` };
    const why = detailOf(error);
    return /\b(401|403)\b|unauthorized|denied|anonymous token|authentication required/i.test(error.stderr)
      ? { why: `${why}\nthe registry refused Docker's login, or there is none: docker login ${registryOf(ref)}` }
      : { why };
  }
  const digest = (JSON.parse(answer) as { digest?: unknown }).digest;
  return typeof digest === 'string' ? { digest } : { why: 'the registry answered no digest' };
}

/** The registry of an image reference, as Docker reads it: its first part where that names a host, else Docker Hub. */
function registryOf(ref: string): string {
  const first = ref.split('/')[0] ?? '';
  return ref.includes('/') && (/[.:]/.test(first) || first === 'localhost') ? first : 'docker.io';
}

/** That ansible-playbook runs and finds the stack playbook, or why not and what to install. */
async function checkAnsible(ctx: Context, scratch: string, version = '<the Plexus version>'): Promise<void> {
  try {
    await ctx.read('ansible-playbook', ['--syntax-check', '-i', 'localhost,', PLAYBOOK], {
      cwd: scratch,
      env: { ...process.env, ...ANSIBLE_ENV },
      timeout: READ_LIMIT,
    });
  } catch (error) {
    if (error instanceof TimeoutError)
      throw new Error(
        `ansible-playbook --syntax-check ${PLAYBOOK} did not end within ${READ_LIMIT / 60_000} minutes and was stopped; no host was reached`,
      );
    if (!(error instanceof ExecError))
      throw new Error(
        'ansible-playbook is not on the PATH: plx deploy runs the stack playbook with Ansible, which a deploy needs beside plx (the package ansible, which brings community.docker)',
      );
    throw new Error(
      `ansible-playbook cannot load the stack playbook: ${detailOf(error)}\nit ships in the collection plexus.platform, which depends on community.docker; install it where Ansible looks, at the version of this plx: ansible-galaxy collection install '${COLLECTION}${version}'`,
    );
  }
}

/** One stack's run of the playbook: its block of output, written when it ends, and what it came to. */
async function runStack(
  ctx: Context,
  options: DeployOptions,
  leg: Leg,
  rendered: string,
  scratch: string,
): Promise<StackOutcome> {
  const { environment } = options;
  const { stack } = leg;
  const project = `${stack}-${environment}`;
  const failed = (why: string): StackOutcome => ({
    stack,
    environment,
    host: leg.host,
    outcome: 'failed',
    ok: false,
    line: `${project}: failed: ${why}`,
  });
  const file = join(scratch, `${project}.compose.yaml`);
  await ctx.stage(write(file, rendered));
  const args = [
    '--ssh-common-args',
    '-o StrictHostKeyChecking=accept-new',
    // One JSON object: Ansible splits `key=value` words on whitespace, which a path of a checkout may hold.
    '-e',
    JSON.stringify({ stack_name: stack, stack_environment_file: leg.file, stack_compose_file: file }),
    ...(ctx.dryRun ? ['--check', '--diff'] : []),
    ...(options.ansible ?? []),
    PLAYBOOK,
  ];
  let output: string;
  let code = 0;
  try {
    // Both streams in one, in the order they were written; in a process
    // group of its own, which a signal to plx stops with it (io.ts).
    output = await ctx.io.exec('/bin/sh', ['-c', 'exec "$0" "$@" 2>&1', 'ansible-playbook', ...args], {
      cwd: scratch,
      env: { ...process.env, ...ANSIBLE_ENV },
      timeout: RUN_LIMIT,
    });
  } catch (error) {
    if (!(error instanceof ExecError)) throw error;
    if (error instanceof TimeoutError)
      return failed(`ansible-playbook did not end within ${RUN_LIMIT / 60_000} minutes and was stopped`);
    output = error.stdout;
    code = error.code ?? 1;
  }
  ctx.say(`── ${project} → ${leg.host} ──\n$ ${render('ansible-playbook', args)}\n${output.trimEnd()}`);
  const last = [...output.matchAll(/^\s*"msg": (".*")\s*$/gm)].at(-1)?.[1];
  const said = last === undefined ? undefined : (JSON.parse(last) as string);
  const result = said?.startsWith(`${project}: `) ? said.slice(project.length + 2) : undefined;
  const known = result === undefined ? undefined : RESULTS.find(([start]) => result.startsWith(start));
  if (known?.[2] && code !== 0) return failed(`ansible-playbook exited ${code}, though its last line says ${result}`);
  if (known === undefined) {
    const why =
      said ??
      output
        .split(/^PLAY RECAP/m)[0]
        ?.trimEnd()
        .split('\n')
        .at(-1)
        ?.trim();
    return failed(`ansible-playbook exited ${code}${why ? `: ${why}` : ''}`);
  }
  return { stack, environment, host: leg.host, outcome: known[1], ok: known[2], line: `${project}: ${result}` };
}

/**
 * `commit` in place of every `${PLEXUS_TAG}`; a file without one is returned
 * as it is. Where the variable is a whole unquoted YAML value, the commit goes
 * in double-quoted: compose reads a commit such as `1234e56…` unquoted as a
 * number, which would show as `1.234e+59`.
 */
function pinTag(text: string, commit: string, path: string): string {
  if (!new RegExp(TAG_VARIABLE.source).test(text)) return text;
  const whole = new RegExp(`^${TAG_VARIABLE.source}$`);
  const plain: [number, number][] = [];
  const doc = parseDocument(text);
  if (doc.errors.length > 0) throw new UsageError(`${path} is not valid YAML: ${doc.errors[0]?.message}`);
  visit(doc, {
    Scalar(_key, node) {
      if (node.type === 'PLAIN' && typeof node.value === 'string' && whole.test(node.value) && node.range)
        plain.push([node.range[0], node.range[1]]);
    },
  });
  let out = text;
  for (const [start, end] of plain.sort((a, b) => b[0] - a[0]))
    out = `${out.slice(0, start)}${JSON.stringify(commit)}${out.slice(end)}`;
  return out.replace(new RegExp(TAG_VARIABLE.source, 'g'), commit);
}

// The name an app's pipeline publishes its image under (PLX-App/ImageName),
// for the image step of plx-ci; the deploy reads the name from the compose
// file instead.

/** The image the naming rule gives an app at a commit: `<prefix>/<app>:<commit>` (PLX-App). */
export const imageRef = (prefix: string, app: string, commit: string): string =>
  `${prefix.toLowerCase().replace(/\/$/, '')}/${app}:${commit}`;

/** Where the images live: IMAGE_PREFIX, else `ghcr.io/<owner of GITHUB_REPOSITORY>`. */
export function imagePrefix(env: NodeJS.ProcessEnv = process.env): string {
  if (env.IMAGE_PREFIX) return env.IMAGE_PREFIX;
  const repo = env.GITHUB_REPOSITORY;
  if (!repo) throw new UsageError('where the images live is not known: set IMAGE_PREFIX or GITHUB_REPOSITORY');
  return `ghcr.io/${repo.split('/')[0]}`;
}
