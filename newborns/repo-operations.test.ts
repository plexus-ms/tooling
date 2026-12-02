// A newborn operations repo, born as a repo is with updates beside its
// template, passes its own six verbs, with `plx doctor`, lint and the playbooks'
// syntax in `check`, in each shape that changes what is generated; the collections go
// into the scratch directory, not into ~/.ansible. Created by `plx new`; it
// needs the network (`mise install`, the collections).
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { after, before, test } from 'node:test';
import { born, close, mise, open, pass, tryRun } from './helpers.ts';

let here = '';
before(async () => {
  here = await open('repo-operations');
  // The providers a root's validation fetches, shared by the newborns of this file.
  mkdirSync(join(here, 'terraform-plugins'), { recursive: true });
});
after(close);

const SHAPES: [string, Record<string, string>][] = [
  ['github', {}],
  ['infrastructure', { infrastructure: 'true', ci_strategy: 'byom', pr_reviewers: 'reviewer-a,reviewer-b' }],
  ['byom', { ci_strategy: 'byom', ci_overlay: 'netbird' }],
  ['byom in transition', { ci_strategy: 'byom', ci_playbook: 'true' }],
];

/**
 * The version a newborn names is the one this workspace builds, which is no release that holds the module, so the
 * source of the module call is pointed at this checkout's module, in the newborn only (a relative path, which Terraform takes as a local module; the
 * documentation of override files names no module's source, so the line is rewritten).
 */
const WORKSPACE = join(import.meta.dirname, '..');
function pointAtCheckout(dir: string): void {
  const file = join(dir, 'ci', 'main.tf');
  const text = readFileSync(file, 'utf8');
  const pointed = text.replace(
    /"git::https:\/\/github\.com\/plexus-ms\/tooling\.git\/\/terraform\/hcloud_ci_runner_host\?ref=[^"]+"/,
    `"${relative(join(dir, 'ci'), join(WORKSPACE, 'terraform', 'hcloud_ci_runner_host'))}"`,
  );
  assert.notEqual(pointed, text, 'the module call names the git source');
  writeFileSync(file, pointed);
}

/** The verbs a repo answers with a verdict, each from the checkout as it is. */
const VERBS = ['dev', 'build', 'check', 'test', 'e2e', 'publish'];

for (const [name, answers] of SHAPES)
  test(`a newborn operations repo (${name}) passes its own six verbs`, async () => {
    const env = {
      ANSIBLE_COLLECTIONS_PATH: join(here, 'collections'),
      TF_PLUGIN_CACHE_DIR: join(here, 'terraform-plugins'),
    };
    const dir = await born(join(here, name), ['repo-operations', 'updates'], { tenant: 'acme', ...answers }, env);
    if (answers.ci_strategy === 'byom') pointAtCheckout(dir);
    for (const verb of VERBS) await pass(dir, name, verb, env);
    assert.equal(
      existsSync(join(dir, 'ci')),
      answers.ci_strategy === 'byom',
      'ci/ is there for runner hosts of the tenant’s own',
    );
    if (answers.ci_strategy === 'byom') {
      // check formats and validates the root, which `pass` ran: it shows when it is asked for alone.
      const shown = await mise(dir, 'check-ci-hosts');
      assert.ok(shown.ok, shown.output);
      assert.match(shown.output, /terraform -chdir=ci validate/);
      assert.match(shown.output, /The configuration is valid/);
    }
  });

/** An `op` that resolves the pointers of an env file to stand-ins of the 64 characters the provider's token must have, in the environment of the command only: `op run --env-file F -- cmd`. */
function standIn(dir: string): string {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'op');
  writeFileSync(
    file,
    `#!/bin/bash
[ "$1" = run ] || exit 2
shift
while [ "$1" != -- ]; do
  case $1 in --env-file) envfile=$2; shift 2 ;; *) shift ;; esac
done
shift
while IFS= read -r line; do
  case $line in
    '' | [#]*) ;;
    *=*)
      value=\${line#*=}
      case $value in op://*) value=$(printf "%-64s" "stand-in-\${value#op://}" | tr " /" "x-") ;; esac
      export "\${line%%=*}=$value" ;;
  esac
done <"$envfile"
exec "$@"
`,
  );
  chmodSync(file, 0o755);
  return dir;
}

/** Every file below `dir`, outside Terraform's own directory, that holds `text`. */
function holding(dir: string, text: string): string[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && !entry.parentPath.includes('.terraform') && !entry.parentPath.includes('.git'))
    .map((entry) => join(entry.parentPath, entry.name))
    .filter((path) => readFileSync(path).includes(text));
}

test('the task ci-hosts runs Terraform in ci/ with the pointers resolved for it alone, and writes none of them to a file', async () => {
  const env = {
    ANSIBLE_COLLECTIONS_PATH: join(here, 'collections'),
    TF_PLUGIN_CACHE_DIR: join(here, 'terraform-plugins'),
    PATH: `${standIn(join(here, 'stand-in'))}:${process.env.PATH}`,
  };
  const dir = await born(
    join(here, 'wrapped'),
    ['repo-operations', 'updates'],
    { tenant: 'acme', ci_strategy: 'byom' },
    env,
  );
  pointAtCheckout(dir);
  const run = (extra: NodeJS.ProcessEnv, ...args: string[]) =>
    tryRun('mise', ['run', 'ci-hosts', '--', ...args], dir, extra);
  const init = await run(env, 'init', '-input=false');
  assert.ok(init.ok, init.output);
  const validate = await run(env, 'validate');
  assert.ok(validate.ok, validate.output);
  // With no host there is nothing to ask the provider: with every connection refused, the plan still passes.
  const plan = await run(
    { ...env, HTTP_PROXY: 'http://127.0.0.1:9', HTTPS_PROXY: 'http://127.0.0.1:9' },
    'plan',
    '-input=false',
  );
  assert.ok(plan.ok, plan.output);
  assert.match(plan.output, /hosts = \{\}[\s\S]*without changing any real infrastructure/);
  for (const stand of ['stand-in-acme-hcloud-credential', 'stand-in-acme-ci-host-credential'])
    assert.deepEqual(holding(dir, stand), [], `${stand} reaches no file`);
  // A second host is an entry, and the root still validates.
  const hosts = join(dir, 'ci', 'hosts.auto.tfvars');
  writeFileSync(
    hosts,
    readFileSync(hosts, 'utf8').replace(
      /^hosts = \{\}$/m,
      'hosts = {\n  "ci-1" = {}\n  "ci-2" = { location = "nbg1", slots = { repo = { count = 1, memory = "8g" } } }\n}',
    ),
  );
  const two = await run(env, 'validate');
  assert.ok(two.ok, two.output);
  assert.match(readFileSync(hosts, 'utf8'), /"ci-2"/);
});
