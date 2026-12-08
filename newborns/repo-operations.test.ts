// A newborn operations repo, born as a repo is with updates beside its
// template, passes its own six verbs, with `plx doctor`, lint and the playbooks'
// syntax in `check`, in each shape that changes what is generated; the collections go
// into the scratch directory, not into ~/.ansible. Created by `plx new`; it
// needs the network (`mise install`, the collections).
//
// The job deploy of its deploy.yml is run as the rendered workflow lists it, in a newborn of the answers github and
// none, with two stacks of third-party software, born from the template stack and given a service each, one made to
// fail: the steps by which a runner brings the checkout and the tools are stood in for by the newborn itself, whose
// mise.toml pins the plx and plx-ci built here, and what the step setup hands on, SSH_AUTH_SOCK and DOCKER_CONFIG, is
// read as the forge hands it to the next step. The tools it starts are stand-ins: the vault's `op`, an SSH agent,
// `curl` (which must never be called: the operations repo's setup asks the forge for nothing), and the stack playbook,
// in a collection plexus.platform of its own where the workflow installs the collection, run by the Ansible the
// newborn pins on its own machine; it says what each stack came to, and the real playbook runs through the verb in the
// cli's tests. The workflow's own concurrency and conditions are the forge's, which nothing here stands in for.
import assert from 'node:assert/strict';
import {
  appendFileSync,
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join, relative } from 'node:path';
import { after, before, test } from 'node:test';
import { parse } from 'yaml';
import {
  assertBuilt,
  born,
  bornStacks,
  close,
  ENVIRONMENTS,
  git,
  mise,
  open,
  pass,
  put,
  sh,
  tryRun,
} from './helpers.ts';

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
  // The state in a bucket of an S3-compatible store: `check` sets the root up with `init -backend=false`, which reaches none.
  [
    'byom-bucket',
    {
      ci_strategy: 'byom',
      ci_state_bucket: 'acme-state',
      ci_state_endpoint: 'https://s3.storage.example.test',
      ci_state_region: 'eu-one',
    },
  ],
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
    // The first check sets the root up (init needs the registry) and holds it to format and validation.
    const first = await tryRun('mise', ['run', 'check'], dir, env);
    assert.ok(first.ok, first.output);
    const holds = /terraform -chdir=ci validate[\s\S]*The configuration is valid/.test(first.output);
    assert.equal(holds, answers.ci_strategy === 'byom', '`mise check` runs the Terraform check of ci/, and only there');
    for (const verb of VERBS) await pass(dir, name, verb, env);
    assert.equal(
      existsSync(join(dir, 'ci')),
      answers.ci_strategy === 'byom',
      'ci/ is there for runner hosts of the tenant’s own',
    );
    if (answers.ci_strategy === 'byom') {
      // A second check with every connection to a registry refused passes: init runs only where the root is not set up.
      const offline = await tryRun('mise', ['run', 'check'], dir, {
        ...env,
        HTTP_PROXY: 'http://127.0.0.1:9',
        HTTPS_PROXY: 'http://127.0.0.1:9',
      });
      assert.ok(offline.ok, offline.output);
      assert.match(offline.output, /The configuration is valid/);
      assert.doesNotMatch(offline.output, /Initializing/, 'the second check does not init');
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
  assert.match(plan.output, /hosts\s+= \{\}[\s\S]*without changing any real infrastructure/);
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

/** The hosts file of `dir`'s ci/, written whole: the usual values, and the entries. */
function writeHosts(dir: string, defaults: string, hosts: string): void {
  writeFileSync(join(dir, 'ci', 'hosts.auto.tfvars'), `defaults = {\n${defaults}\n}\nhosts = {\n${hosts}\n}\n`);
}

const USUAL = `  slots                  = { repo = { count = 2, memory = "4g" } }
  server_type            = "cpx42"
  location               = "fsn1"
  ssh_source_ips         = []
  turbo_cache_overlay    = false
  connect_server         = false
  overlay_management_url = ""
  iam_admins             = [{ name = "alice", ssh_keys = ["ssh-ed25519 AAAA alice"] }]
  ssh_keys               = ["key-a"]`;

test('a host’s own value wins over the default, attribute by attribute, and an attribute the module does not take is refused, named', async () => {
  const env = {
    ANSIBLE_COLLECTIONS_PATH: join(here, 'collections'),
    TF_PLUGIN_CACHE_DIR: join(here, 'terraform-plugins'),
    PATH: `${standIn(join(here, 'stand-in-hosts'))}:${process.env.PATH}`,
  };
  // A plan creates nothing and asks the provider nothing it cannot answer offline: every connection refused.
  const refused = { ...env, HTTP_PROXY: 'http://127.0.0.1:9', HTTPS_PROXY: 'http://127.0.0.1:9' };
  const dir = await born(
    join(here, 'hosts'),
    ['repo-operations', 'updates'],
    { tenant: 'acme', ci_strategy: 'byom' },
    env,
  );
  pointAtCheckout(dir);
  const run = (...args: string[]) => tryRun('mise', ['run', 'ci-hosts', '--', ...args], dir, refused);
  const init = await tryRun('mise', ['run', 'ci-hosts', '--', 'init', '-input=false'], dir, env);
  assert.ok(init.ok, init.output);
  const second = `{ slots = { delivery = { count = 1, memory = "2g" } }, server_type = "cpx52", location = "nbg1", ssh_source_ips = ["203.0.113.0/24"], turbo_cache_overlay = true, connect_server = true, overlay_management_url = "https://overlay.example", iam_admins = [{ name = "bob", ssh_keys = ["ssh-ed25519 BBBB bob"] }], ssh_keys = ["key-b"] }`;
  writeHosts(dir, USUAL, `  "ci-1" = {}\n  "ci-2" = ${second}`);
  const planned = await run('plan', '-no-color', '-input=false');
  assert.ok(planned.ok, planned.output);
  // The output `settings` shows what each host is created with; the section of each host is what follows its name.
  const shown = planned.output.slice(planned.output.indexOf('Changes to Outputs:'));
  const [first = '', other = ''] = shown.slice(shown.indexOf('settings')).split('+ ci-2 =');
  const own = {
    slots: 'delivery',
    server_type: 'cpx52',
    location: 'nbg1',
    ssh_source_ips: '203.0.113.0/24',
    turbo_cache_overlay: /turbo_cache_overlay\s+= true/,
    connect_server: /connect_server\s+= true/,
    overlay_management_url: 'https://overlay.example',
    iam_admins: 'bob',
    ssh_keys: 'key-b',
  };
  const usual = {
    slots: 'repo',
    server_type: 'cpx42',
    location: 'fsn1',
    ssh_source_ips: /ssh_source_ips\s+= \[\]/,
    turbo_cache_overlay: /turbo_cache_overlay\s+= false/,
    connect_server: /connect_server\s+= false/,
    overlay_management_url: /overlay_management_url\s+= ""/,
    iam_admins: 'alice',
    ssh_keys: 'key-a',
  };
  for (const [key, value] of Object.entries(own)) {
    assert.match(
      other,
      typeof value === 'string' ? new RegExp(value.replaceAll('.', '\\.')) : value,
      `ci-2 takes its own ${key}`,
    );
    assert.doesNotMatch(
      first,
      typeof value === 'string' ? new RegExp(value.replaceAll('.', '\\.')) : value,
      `ci-1 does not take ci-2's ${key}`,
    );
  }
  for (const [key, value] of Object.entries(usual)) {
    assert.match(first, typeof value === 'string' ? new RegExp(value) : value, `ci-1 takes the usual ${key}`);
    assert.doesNotMatch(
      other,
      typeof value === 'string' ? new RegExp(value) : value,
      `ci-2 does not take the usual ${key}`,
    );
  }
  // What the module is given is what the output shows, for the attributes a plan lays open: the machine and the firewall.
  const resource = (name: string, kind: string) =>
    planned.output
      .split(`# module.runner_host["${name}"].${kind}.host will be created`)[1]
      ?.split('\n  # ')[0]
      ?.split('\nPlan:')[0] ?? '';
  assert.match(resource('ci-2', 'hcloud_server'), /location\s+= "nbg1"[\s\S]*server_type\s+= "cpx52"[\s\S]*"key-b"/);
  assert.match(resource('ci-1', 'hcloud_server'), /location\s+= "fsn1"[\s\S]*server_type\s+= "cpx42"[\s\S]*"key-a"/);
  assert.match(resource('ci-2', 'hcloud_firewall'), /203\.0\.113\.0\/24/);
  assert.doesNotMatch(resource('ci-1', 'hcloud_firewall'), /203\.0\.113\.0\/24/);
  // A key that is no attribute is refused where it stands, in the hosts and in the defaults, and named.
  writeHosts(dir, USUAL, '  "ci-1" = { locaton = "nbg1" }');
  const typoHost = await run('plan', '-input=false');
  assert.equal(typoHost.ok, false);
  assert.match(typoHost.output, /ci-1\.locaton/);
  writeHosts(dir, `${USUAL}\n  lokation = "nbg1"`, '  "ci-1" = {}');
  const typoDefault = await run('plan', '-input=false');
  assert.equal(typoDefault.ok, false);
  assert.match(typoDefault.output, /lokation/);
  writeHosts(dir, USUAL.replace(/^ {2}location .*\n/m, ''), '  "ci-1" = {}');
  const missing = await run('plan', '-input=false');
  assert.equal(missing.ok, false);
  assert.match(flat(missing.output), /unknown: \[\], missing: \[location\]/);
  // What is not an object, and a null where an attribute is left out to take the default, are refused in plain words, naming the host.
  const refusal = async (defaults: string, hosts: string, words: RegExp) => {
    writeHosts(dir, defaults, hosts);
    const refused = await run('plan', '-input=false');
    assert.equal(refused.ok, false, hosts);
    assert.match(flat(refused.output), words, hosts);
    assert.doesNotMatch(flat(refused.output), /Invalid function argument/, hosts);
  };
  await refusal(USUAL, '  "ci-1" = "nbg1"', /ci-1[^.]*not an object/);
  await refusal(USUAL, '  "ci-1" = null', /ci-1[^.]*not an object/);
  await refusal(USUAL, '  "ci-1" = {}\n  "ci-2" = { slots = null }', /ci-2\.slots is null/);
  await refusal(USUAL.replace(/^ {2}slots .*\n/m, '  slots = null\n'), '  "ci-1" = {}', /defaults\.slots is null/);
  writeFileSync(join(dir, 'ci', 'hosts.auto.tfvars'), `defaults = {\n${USUAL}\n}\nhosts = ["ci-1"]\n`);
  const list = await run('plan', '-input=false');
  assert.equal(list.ok, false);
  assert.match(flat(list.output), /hosts is an object of host names, not a list/);
  assert.doesNotMatch(flat(list.output), /Invalid function argument/);
});

/** Terraform's diagnostics, wrapped and boxed, on one line. */
// Terraform wraps and colours its errors, and where it wraps follows the message's length: the colour codes of the frame must not split a phrase.
const flat = (output: string): string =>
  output
    // biome-ignore lint/suspicious/noControlCharactersInRegex: the escape that starts a colour code
    .replace(/\x1B\[[0-9;]*m/g, '')
    .replace(/[│╷╵]/g, ' ')
    .replace(/\s+/g, ' ');

/** A git repository of two tagged versions of this checkout's modules, `v1` and `v2`, which a root names as `git::file://…?ref=`. */
async function moduleRepo(dir: string): Promise<string> {
  const into = join(dir, 'terraform');
  mkdirSync(into, { recursive: true });
  for (const name of ['hcloud_ci_runner_host', 'ci_runner_host_user_data'])
    cpSync(join(WORKSPACE, 'terraform', name), join(into, name), {
      recursive: true,
      filter: (path) => !path.includes('.terraform') || path.endsWith('.terraform.lock.hcl'),
    });
  await sh('git', ['init', '-q', '-b', 'main'], dir);
  await git(dir, 'add', '-A');
  await git(dir, 'commit', '-q', '-m', 'one');
  await git(dir, 'tag', 'v1');
  appendFileSync(join(into, 'hcloud_ci_runner_host', 'outputs.tf'), '# a second version\n');
  await git(dir, 'commit', '-q', '-am', 'two');
  await git(dir, 'tag', 'v2');
  return dir;
}

/** The module call of the newborn's root, pointed at the tag `ref` of the repository `repo`. */
function pointAtTag(dir: string, repo: string, ref: string): void {
  const file = join(dir, 'ci', 'main.tf');
  const pointed = readFileSync(file, 'utf8').replace(
    /(source\s+= )"(?:git::|\.\.?\/)[^"]*"/,
    `$1"git::file://${repo}//terraform/hcloud_ci_runner_host?ref=${ref}"`,
  );
  writeFileSync(file, pointed);
}

test('the check sets the root up again where what is on disk is no longer what the files ask, and shows a real error as itself offline', async () => {
  const env = {
    ANSIBLE_COLLECTIONS_PATH: join(here, 'collections'),
    TF_PLUGIN_CACHE_DIR: join(here, 'terraform-plugins'),
  };
  const offline = { ...env, HTTP_PROXY: 'http://127.0.0.1:9', HTTPS_PROXY: 'http://127.0.0.1:9' };
  const repo = await moduleRepo(join(here, 'module-repo'));
  const dir = await born(
    join(here, 'moved'),
    ['repo-operations', 'updates'],
    { tenant: 'acme', ci_strategy: 'byom' },
    env,
  );
  const check = (extra: NodeJS.ProcessEnv) => tryRun('mise', ['run', 'check-ci-hosts'], dir, extra);
  pointAtTag(dir, repo, 'v1');
  const first = await check(env);
  assert.ok(first.ok, first.output);
  assert.match(first.output, /Initializing/);
  // A new version moves the module's ref: the check inits again and passes.
  pointAtTag(dir, repo, 'v2');
  const moved = await check(env);
  assert.ok(moved.ok, moved.output);
  assert.match(moved.output, /Initializing/);
  assert.match(moved.output, /The configuration is valid/);
  // Nothing moved, no network: the check passes and does not init.
  const still = await check(offline);
  assert.ok(still.ok, still.output);
  assert.doesNotMatch(still.output, /Initializing/);
  // A lock that moved past the cached providers, which validate reports without a word of init: set up again.
  const lock = join(dir, 'ci', '.terraform.lock.hcl');
  writeFileSync(
    lock,
    readFileSync(lock, 'utf8')
      .replace(/version\s+= "[^"]*"/, 'version     = "1.70.0"')
      .replace(/\s+hashes = \[[\s\S]*?\]\n/, '\n'),
  );
  const locked = await check(env);
  assert.ok(locked.ok, locked.output);
  assert.match(locked.output, /Initializing/);
  // A real error offline is the validation's own message, not a registry's refusal.
  appendFileSync(join(dir, 'ci', 'main.tf'), 'output "broken" {\n  value = var.undeclared_by_the_test\n}\n');
  const broken = await check(offline);
  assert.equal(broken.ok, false);
  assert.match(broken.output, /undeclared_by_the_test/);
  assert.doesNotMatch(broken.output, /Initializing|registry\.terraform\.io.*(connect|refus)|could not connect/i);
  // A real error whose text holds the words that make the check init: validate's own message is shown before the init, offline.
  const [main] = [join(dir, 'ci', 'main.tf')];
  writeFileSync(
    main,
    readFileSync(main, 'utf8').replace(
      /output "broken" \{[\s\S]*?\n\}\n/,
      'locals {\n  see = file("terraform init.txt")\n}\n',
    ),
  );
  const worded = await check(offline);
  assert.equal(worded.ok, false);
  assert.match(
    flat(worded.output),
    /terraform init\.txt[\s\S]*no file exists|no file exists[\s\S]*terraform init\.txt/,
  );
});

// --- the job deploy ----------------------------------------------------------------------

/** The deploy key as the vault of the CI holds it: made up. */
const DEPLOY_KEY = '-----BEGIN OPENSSH PRIVATE KEY-----\nbmV3Ym9ybi1kZXBsb3kta2V5\n-----END OPENSSH PRIVATE KEY-----';

/** The two stacks of third-party software, each on a host of its own: `broken` cannot pull its image. */
const STACKS = { good: 'good.example.internal', broken: 'broken.example.internal' };

/** A stack's compose file, the one service of the software it runs, pinned. */
const COMPOSE = `services:
  web:
    image: docker.io/acme/%STACK%:1.2.3
    env_file:
      - path: .env
      - path: .env.secret
        required: false
    ports:
      - "127.0.0.1:\${PLEXUS_LOOPBACK_PORT:?set by the platform playbook}:3000"
    labels:
      plexus.tenant: acme
    healthcheck:
      test: ["CMD", "true"]
`;

/** A script on the PATH of the steps, which `LOGS` names the directory of. */
function stand(bin: string, name: string, script: string): void {
  writeFileSync(join(bin, name), `#!/usr/bin/env bash\nset -euo pipefail\n${script}`);
  chmodSync(join(bin, name), 0o755);
}

/**
 * The tools of a runner that a deploy reaches, as stand-ins on a PATH of their own. `op` answers its version and
 * reads the deploy key, the one item of the vault of the CI a deploy reads: the stacks of this repo have no secrets.
 */
function runnerTools(root: string): string {
  const bin = join(root, 'bin');
  mkdirSync(bin, { recursive: true });
  mkdirSync(join(root, 'logs'), { recursive: true });
  stand(
    bin,
    'op',
    `echo "op $*" >> "$LOGS/op"
[ "$1" = --version ] && { echo 2.42.0; exit 0; }
[ "$1 $2" = "read op://acme-ci/deploy-ssh/private key?ssh-format=openssh" ] && { printf '%s\\n' "$DEPLOY_KEY"; exit 0; }
echo "op: no item $*" >&2; exit 1`,
  );
  // setup starts the agent on a socket and feeds it the key; the stand-ins record both.
  stand(bin, 'ssh-agent', 'echo "ssh-agent $*" >> "$LOGS/agent"');
  stand(bin, 'ssh-add', 'echo "ssh-add $* $(wc -l)" >> "$LOGS/agent"');
  stand(bin, 'curl', 'echo "curl $*" >> "$LOGS/curl"; exit 22');
  return bin;
}

/**
 * The stack playbook in a collection plexus.platform under `collections`, as the workflow installs it: on the host its
 * environment's file names, reached without ssh, it logs the host, the stack, the environment named by the file, whether
 * it runs in check mode and the agent it was handed, and ends as the playbook's task Result does: `deployed`, `would
 * deploy` in check mode, and a failed pull for the stack `broken`.
 */
function standInCollection(collections: string): void {
  put(join(collections, 'ansible_collections', 'plexus', 'platform'), {
    'galaxy.yml': 'namespace: plexus\nname: platform\nversion: 0.0.0\nreadme: README.md\nauthors: [acme]\n',
    'playbooks/stack.yml': `- name: Read the environment's file, as the playbook does
  hosts: localhost
  connection: local
  gather_facts: false
  tasks:
    - name: Add the environment's host
      ansible.builtin.add_host:
        name: "{{ (lookup('ansible.builtin.file', stack_environment_file) | from_yaml).host }}"
        groups: stack_host
        ansible_connection: local
- name: The stack playbook, stood in for
  hosts: stack_host
  gather_facts: false
  vars:
    environment_name: "{{ stack_environment_file | basename | regex_replace('[.]yaml$', '') }}"
    project: "{{ stack_name }}-{{ environment_name }}"
    fails: "{{ stack_name == 'broken' and not ansible_check_mode }}"
  tasks:
    - name: Log the run
      ansible.builtin.set_fact:
        logged: "{{ lookup('ansible.builtin.pipe', 'echo ' ~ ([inventory_hostname, stack_name, environment_name, ansible_check_mode] | join(' ')) ~ ' $SSH_AUTH_SOCK >> $LOGS/ansible') }}"
    # As the playbook's own: one debug, failed where the outcome is a failure.
    - name: Result
      ansible.builtin.debug:
        msg: "{{ project }}: {{ outcome }}"
      failed_when: fails
      vars:
        outcome: >-
          {{ "failed: 'Pull the images' failed (rc 1): pull access denied" if fails
          else 'would deploy' if ansible_check_mode else 'deployed' }}
`,
  });
}

/** The lines `name=value` a step appended to a file of the forge's, as a map. */
const handedOn = (file: string): Record<string, string> =>
  Object.fromEntries(
    (existsSync(file) ? readFileSync(file, 'utf8') : '')
      .split('\n')
      .filter(Boolean)
      .map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]),
  );

interface DeployStep {
  id?: string;
  uses?: string;
  run?: string;
  env?: Record<string, string>;
}

test('the job deploy of a newborn operations repo deploys two stacks of third-party software through its own steps, and one that fails leaves the other deployed', async () => {
  const dir = await born(join(here, 'deploy-job'), ['repo-operations', 'updates'], {
    tenant: 'acme',
    environments: ENVIRONMENTS,
  });
  const root = join(here, 'deploy-run');
  const bin = runnerTools(root);
  const logs = join(root, 'logs');
  await bornStacks(dir, { good: { profile: 'stateless', apps: [] }, broken: { profile: 'stateless', apps: [] } });
  for (const [stack, host] of Object.entries(STACKS))
    put(dir, {
      [`stacks/${stack}/compose.yaml`]: COMPOSE.replace('%STACK%', stack),
      [`stacks/${stack}/production.yaml`]: `host: ${host}\nhostname: ${stack}.example.com\n`,
      [`stacks/${stack}/staging.yaml`]: `host: ${host}\nhostname: ${stack}.staging.example.com\n`,
    });
  await assertBuilt(dir);
  // The stacks are deployable as born and written: plx doctor finds nothing.
  const doctor = await tryRun('mise', ['exec', '--', 'plx', 'doctor'], dir);
  assert.ok(doctor.ok, doctor.output);

  const temp = join(root, 'runner');
  mkdirSync(temp, { recursive: true });
  const files = { GITHUB_OUTPUT: join(temp, 'output'), GITHUB_ENV: join(temp, 'env'), GITHUB_PATH: join(temp, 'path') };
  const world = {
    GITHUB_ACTIONS: 'true',
    GITHUB_WORKFLOW: 'deploy',
    GITHUB_REPOSITORY: 'acme/operations',
    GITHUB_REPOSITORY_OWNER: 'acme',
    GITHUB_ACTOR: 'a-maintainer',
    GITHUB_RUN_ID: '41',
    GITHUB_EVENT_NAME: 'push',
    GITHUB_REF_NAME: 'env/production',
    RUNNER_TEMP: temp,
    RUNNER_ENVIRONMENT: 'self-hosted',
    LOGS: logs,
    PATH: `${bin}:${process.env.PATH}`,
    DEPLOY_KEY,
    ...files,
  };
  const workflow = parse(readFileSync(join(dir, '.github', 'workflows', 'deploy.yml'), 'utf8'));
  const steps: DeployStep[] = workflow.jobs.deploy.steps;
  standInCollection(join(temp, 'collections'));
  /** The values of the expressions a step's environment holds here. */
  const expressions: Record<string, string> = {
    '${{ secrets.OP_SERVICE_ACCOUNT_TOKEN }}': 'a-service-account-token',
    '${{ github.token }}': 'a-job-token',
    '${{ runner.temp }}': temp,
  };
  const envOf = (step: DeployStep, more: Record<string, string> = {}) =>
    Object.fromEntries(
      Object.entries(step.env ?? {}).map(([name, value]) => [
        name,
        Object.entries({ ...expressions, ...more }).reduce((v, [from, to]) => v.replaceAll(from, to), value),
      ]),
    );

  /** The job's steps in order, up to and including setup: what a step hands the next is read as the forge does. */
  let jobEnv: NodeJS.ProcessEnv = world;
  for (const step of steps) {
    // The checkout, mise and the installs of the tools are the runner's: the newborn is the checkout, and its
    // mise.toml pins what the built tools are and Ansible, and the stand-in collection is where the workflow puts it.
    if (step.uses || /^mise use /.test(step.run ?? '')) continue;
    if (step.id !== 'setup') break;
    const ran = await tryRun('mise', ['exec', '--', ...(step.run ?? '').split(' ')], dir, {
      ...jobEnv,
      ...envOf(step),
    });
    assert.ok(ran.ok, ran.output);
    jobEnv = { ...jobEnv, ...handedOn(files.GITHUB_ENV) };
  }
  // The deploy key is in the agent, read from the vault of the CI, the job is logged in to the registry, and the setup
  // step asked the forge for nothing and read nothing else from the vault.
  assert.match(readFileSync(join(logs, 'agent'), 'utf8'), /^ssh-agent -a .*ssh-agent\.sock$/m);
  assert.match(readFileSync(join(logs, 'agent'), 'utf8'), /^ssh-add - 3$/m);
  assert.deepEqual(readFileSync(join(logs, 'op'), 'utf8').trim().split('\n'), [
    'op --version',
    'op read op://acme-ci/deploy-ssh/private key?ssh-format=openssh',
  ]);
  assert.equal(existsSync(join(logs, 'curl')), false, 'the operations repo’s setup asks the forge for nothing');
  assert.deepEqual(handedOn(files.GITHUB_OUTPUT), {}, 'it mints no token for another repo');
  assert.match(jobEnv.SSH_AUTH_SOCK ?? '', /ssh-agent\.sock$/);
  assert.ok(existsSync(join(jobEnv.DOCKER_CONFIG ?? '', 'config.json')), 'a Docker config of the job’s own');

  /** The verb step of the workflow, run as the forge runs it: its command, and its environment with the input `dry_run` given as `input`. */
  const verb = async (input: string) => {
    // The verb deploys the environment of the branch the run is on, env/production.
    const step = steps.find((s) => /\bplx deploy$/.test(s.run ?? ''));
    assert.ok(step?.run, 'the workflow has the verb step');
    const env = envOf(step, { '${{ inputs.dry_run }}': input });
    return tryRun('mise', ['exec', '--', ...step.run.split(' ')], dir, { ...jobEnv, ...env });
  };
  const blocks = (output: string) =>
    [...output.matchAll(/^── (\S+) → (\S+) ──$/gm)].map((m) => `${m[1]} → ${m[2]}`).sort();
  const lines = (output: string) => output.trim().split('\n').slice(-2);
  const calls = () => readFileSync(join(logs, 'ansible'), 'utf8').trim().split('\n');
  /** A run's line in the log: the host, the stack, production, check mode or not, and the agent setup handed on. */
  const expect = (stack: keyof typeof STACKS, check: string) =>
    `${STACKS[stack]} ${stack} production ${check} ${jobEnv.SSH_AUTH_SOCK}`;
  const BLOCKS = ['broken-production → broken.example.internal', 'good-production → good.example.internal'];

  // The dry run: the playbook's own, in check mode, for both stacks.
  const dry = await verb('true');
  assert.ok(dry.ok, dry.output);
  assert.deepEqual(blocks(dry.output), BLOCKS);
  assert.deepEqual(lines(dry.output), ['✓ broken-production: would deploy', '✓ good-production: would deploy']);
  assert.deepEqual(calls().sort(), [expect('broken', 'True'), expect('good', 'True')]);

  // The run, with the input empty as on a push and false as on a manual start: one block and one last line per stack;
  // the stack that cannot pull fails and the other is deployed.
  for (const input of ['', 'false']) {
    rmSync(join(logs, 'ansible'));
    const real = await verb(input);
    assert.equal(real.ok, false, `${input}: ${real.output}`);
    assert.deepEqual(blocks(real.output), BLOCKS);
    assert.deepEqual(lines(real.output), [
      "✗ broken-production: failed: 'Pull the images' failed (rc 1): pull access denied",
      '✓ good-production: deployed',
    ]);
    assert.deepEqual(calls().sort(), [expect('broken', 'False'), expect('good', 'False')]);
  }
});

test('the job repo of a newborn operations repo runs its steps: setup reads nothing of the vault and the forge, and test passes', async () => {
  const env = { ANSIBLE_COLLECTIONS_PATH: join(here, 'collections') };
  const dir = await born(join(here, 'test-job'), ['repo-operations', 'updates'], { tenant: 'acme' }, env);
  const root = join(here, 'test-run');
  const bin = runnerTools(root);
  const temp = join(root, 'runner');
  mkdirSync(temp, { recursive: true });
  const job = {
    ...env,
    GITHUB_ACTIONS: 'true',
    GITHUB_WORKFLOW: 'on_pr',
    GITHUB_REPOSITORY: 'acme/operations',
    GITHUB_REPOSITORY_OWNER: 'acme',
    GITHUB_ACTOR: 'a-maintainer',
    GITHUB_RUN_ID: '41',
    GITHUB_EVENT_NAME: 'pull_request',
    GITHUB_TOKEN: 'a-job-token',
    GITHUB_OUTPUT: join(temp, 'output'),
    GITHUB_ENV: join(temp, 'env'),
    GITHUB_PATH: join(temp, 'path'),
    RUNNER_TEMP: temp,
    RUNNER_ENVIRONMENT: 'self-hosted',
    LOGS: join(root, 'logs'),
    PATH: `${bin}:${process.env.PATH}`,
  };
  for (const name of ['on_commit', 'on_pr']) {
    const workflow = parse(readFileSync(join(dir, '.github', 'workflows', `${name}.yml`), 'utf8'));
    const commands = (workflow.jobs.repo.steps as DeployStep[])
      .filter((step) => !step.uses)
      .map((step) => step.run ?? '');
    assert.deepEqual(commands, ['plx-ci setup repo --publishes nothing', 'mise run test'], name);
    for (const command of commands) {
      const ran = await tryRun('mise', ['exec', '--', ...command.split(' ')], dir, job);
      assert.ok(ran.ok, `${name}: ${command}\n${ran.output}`);
    }
  }
  // Nothing was read from the vault, and nothing asked of the forge.
  assert.equal(existsSync(join(root, 'logs', 'op')), false);
  assert.equal(existsSync(join(root, 'logs', 'curl')), false);
});
