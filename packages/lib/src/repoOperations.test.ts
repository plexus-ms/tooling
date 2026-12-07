import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { merge, readTree } from '@plexus-ms/cli-template';
import { CURRENT, PLAIN_BACKEND, templatesBefore } from './testing/before.ts';
import { generatedFrom, pathsOf, renderAt, renderBundled, runOf, taskOf, tasksOf, textOf } from './testing/bundled.ts';

/** The tools a `mise.toml` pins, by key, in order. */
const toolsOf = (mise: string): string[] =>
  (/^\[tools\]\n([^[]*)/m.exec(mise)?.[1] ?? '')
    .split('\n')
    .map((line) => /^("[^"]+"|[\w-]+) = /.exec(line)?.[1] ?? '')
    .filter(Boolean);

/** An operations repo of one environment, promoted by hand, unless the answers say otherwise. */
const render = (answers: Record<string, unknown> = {}) =>
  renderBundled(['repo-operations'], { tenant: 'acme', environments: { live: { promotes_from: 'main' } }, ...answers });

const COMMON = [
  '.github/workflows/deploy.yml',
  '.github/workflows/on_commit.yml',
  '.github/workflows/on_pr.yml',
  '.gitignore',
  'PLEXUS.md',
  'ansible-playbookw',
  'ansible.cfg',
  'hk.pkl',
  'inventory/group_vars/all.yml',
  'inventory/group_vars/platform.yml',
  'inventory/hosts.yml',
  'mise.toml',
  'platform.yml',
  'requirements.yml',
  'secrets.env',
];

test('an operations repo that buys its hosts and runs CI on the forge has the common files only', async () => {
  const result = await render();
  assert.deepEqual(result.errors, []);
  assert.deepEqual(pathsOf(result), [...COMMON].sort());
});

test('an infrastructure layer adds its playbook', async () => {
  const result = await render({ infrastructure: true });
  assert.deepEqual(pathsOf(result), [...COMMON, 'infrastructure.yml'].sort());
  assert.match(textOf(result, 'inventory/hosts.yml'), /^proxmox:$/m);
});

test('no repo is given the CI playbook, its task, its group or its syntax check: the runner hosts are the root ci/', async () => {
  for (const answers of [{}, { ci_strategy: 'byom' }, { ci_strategy: 'on-prem' }, { ci_strategy: 'hybrid' }]) {
    const result = await render(answers);
    const shape = JSON.stringify(answers);
    assert.deepEqual(result.errors, [], shape);
    assert.ok(!pathsOf(result).includes('ci.yml'), shape);
    assert.ok(!tasksOf(textOf(result, 'mise.toml')).includes('ci'), shape);
    assert.doesNotMatch(textOf(result, 'inventory/hosts.yml'), /^ci:/m, shape);
    assert.doesNotMatch(textOf(result, 'mise.toml'), /ci\.yml/, shape);
    assert.doesNotMatch(textOf(result, 'PLEXUS.md'), /mise :ci\b/, shape);
    assert.equal('ci_playbook' in result.answers, false, shape);
    // The collection of the runner host's playbook was pinned for the mount alone; the root's host installs it itself.
    assert.doesNotMatch(textOf(result, 'requirements.yml'), /ansible\/ci\//, shape);
    assert.match(textOf(result, 'requirements.yml'), /ansible\/platform\//, shape);
  }
});

test('no file holds anything of the registry pair or its question', async () => {
  for (const ci_strategy of ['github', 'byom'] as const) {
    const result = await render({ ci_strategy, alerts_email: 'ops@acme.example' });
    for (const path of pathsOf(result))
      assert.doesNotMatch(
        textOf(result, path),
        /ci_registry|CI_REGISTRY|plx-ci registry|registry rotate|bucket-registry|:500[01]\b|registry buckets/,
        `${path} ${ci_strategy}`,
      );
  }
});

test('the answers are the questions’ defaults, and the org follows the tenant', async () => {
  assert.deepEqual((await renderBundled(['repo-operations'], { tenant: 'acme' })).answers, {
    tenant: 'acme',
    repo: '',
    github_org: 'acme',
    infrastructure: false,
    ci_strategy: 'github',
    ci_overlay: 'none',
    housekeeping: false,
    environments: {},
  });
  const byom = await render({ ci_strategy: 'byom', github_org: 'acme-gh' });
  assert.equal(byom.answers.github_org, 'acme-gh');
});

test('the tenant is required, and the error carries its help', async () => {
  const result = await renderBundled(['repo-operations'], {});
  // The org and the key of the state default to the tenant, so their questions fail with it.
  assert.deepEqual(
    result.errors.map((e) => e.question),
    ['tenant', 'github_org', 'ci_state_key'],
  );
  assert.match(result.errors[0]?.message ?? '', /Tenant slug/);
});

test('the repo is named by an answer, empty until given, and a given name is a Compose project name', async () => {
  assert.deepEqual((await render({ repo: 'operations' })).errors, []);
  const { errors } = await render({ repo: 'Operations' });
  assert.deepEqual(
    errors.map((e) => e.question),
    ['repo'],
  );
});

test('only a choice of the question is an answer', async () => {
  for (const answers of [{ ci_strategy: 'cloud' }, { ci_overlay: 'wireguard' }]) {
    assert.equal((await render(answers)).errors.length, 1);
  }
});

test('the playbook wrapper stays executable', async () => {
  assert.equal((await render()).tree.get('ansible-playbookw')?.mode, 0o100755);
  assert.equal((await render()).tree.get('ansible.cfg')?.mode, 0o100644);
});

test('the marker is written once, and without frontmatter, which plx writes', async () => {
  const result = await render();
  assert.equal(result.files.get('PLEXUS.md')?.policy, 'born-once');
  assert.match(textOf(result, 'PLEXUS.md'), /^- The operations repo of `acme`/);
  // Third-party software is stacks of no app, as plx deploy reads them; nothing is under apps/.
  assert.match(textOf(result, 'PLEXUS.md'), /`stacks\/<name>\/`/);
  // It names each stack after its directory, so no stack of it is the repo's and none is born at stack/.
  assert.doesNotMatch(textOf(result, 'PLEXUS.md'), /`stack\/`|plx new stack stack/);
  assert.match(textOf(result, 'PLEXUS.md'), /plx deploy --environment <name>`.*a file for that environment/);
  // The workflow deploy deploys each environment from its branch, and the marker names none.
  assert.match(textOf(result, 'PLEXUS.md'), /workflow `deploy` deploys each environment on a push to its branch/);
  assert.doesNotMatch(textOf(result, 'PLEXUS.md'), /production|staging/);
  assert.doesNotMatch(textOf(result, 'PLEXUS.md'), /--inventory/);
  assert.doesNotMatch(textOf(result, 'PLEXUS.md'), /apps\//);
  // And what a person adds to the compose file plx new gives such a stack, so that plx doctor passes.
  for (const needed of [
    '`plx new stacks/<name> stack`',
    '`services: {}`',
    '`plexus.tenant: acme`',
    '`127.0.0.1:${PLEXUS_LOOPBACK_PORT:?set by the platform playbook}:<its port>`',
    'healthcheck',
    '`env_file`',
    '`.env.secret`',
    '`required: false`',
  ])
    assert.ok(textOf(result, 'PLEXUS.md').includes(needed), needed);
  for (const [path, origin] of result.files) if (path !== 'PLEXUS.md') assert.equal(origin.policy, 'merge', path);
});

test('no answers file is rendered', async () => {
  assert.ok(![...(await render()).files.keys()].some((path) => path.includes('answers')));
});

test('a new repo is born with git and mise', async () => {
  assert.deepEqual(
    (await render()).birth.map((b) => b.command),
    [
      ['git', 'init', '--initial-branch=main'],
      ['mise', 'trust'],
      ['mise', 'install'],
    ],
  );
});

test('the repo keeps Python and uv, which Ansible is built through', async () => {
  const mise = textOf(await render(), 'mise.toml');
  assert.deepEqual(toolsOf(mise), [
    'node',
    'hk',
    'python',
    'uv',
    'ansible',
    '"npm:@plexus-ms/cli"',
    '"npm:@plexus-ms/cli-ci"',
  ]);
});

test('the marker says the version is its own, and the pin follows it', async () => {
  const marker = textOf(await render(), 'PLEXUS.md');
  assert.match(
    marker,
    /The Plexus version the repo is on is the `version` of this marker, and its `plx` pin in `mise.toml` follows it, the collections/,
  );
  assert.doesNotMatch(marker, /is its `plx` pin/);
});

/** The workflows an operations repo's template renders in full, whose header names the package that carries it. */
const IN_FULL = ['.github/workflows/on_commit.yml', '.github/workflows/on_pr.yml', '.github/workflows/deploy.yml'];

test('a generated file says its template lives in tooling, and a workflow rendered in full names the package that carries it', async () => {
  const lines = generatedFrom(await render({ infrastructure: true, ci_strategy: 'byom' }));
  assert.ok(lines.length > 0);
  for (const [path, line] of lines)
    if (IN_FULL.includes(path))
      assert.equal(
        line,
        '# Generated from templates/repo-operations of @plexus-ms/cli: edit the template, never this file.',
      );
    else
      assert.match(
        line,
        /^# Generated from plexus-ms\/tooling, templates\/repo-operations(\.|: edit the template, never this file\.)$/,
        path,
      );
});

// --- the six verbs and the hooks (as repo-turbo has them) --------------------------------

const SHAPES = [{}, { infrastructure: true, ci_strategy: 'byom' }, { ci_strategy: 'byom', ci_overlay: 'netbird' }];

test('a repo has the six verbs as root tasks, each taking an optional name, and no verify', async () => {
  for (const answers of SHAPES) {
    const mise = textOf(await render(answers), 'mise.toml');
    const tasks = tasksOf(mise);
    for (const verb of ['dev', 'build', 'check', 'test', 'e2e', 'publish']) {
      assert.ok(tasks.includes(verb), `${verb} ${JSON.stringify(answers)}`);
      assert.match(taskOf(mise, verb), /^usage = .*\[name\]/m, verb);
    }
    assert.ok(!tasks.includes('verify'), 'no verify task');
  }
});

test('no rendered file mentions verify', async () => {
  for (const answers of SHAPES) {
    const result = await render(answers);
    for (const path of pathsOf(result)) assert.doesNotMatch(textOf(result, path), /verify/i, path);
  }
});

test('dev, build, e2e and publish are no-ops that pass; test runs check first and then has nothing to run', async () => {
  const mise = textOf(await render(), 'mise.toml');
  for (const verb of ['dev', 'build', 'e2e', 'publish'])
    assert.match(runOf(mise, verb), /^run = 'echo "\w+: nothing/, verb);
  assert.match(runOf(mise, 'test'), /^run = \[\s*'mise run check',\s*'echo "test: nothing/);
  assert.doesNotMatch(runOf(mise, 'e2e'), /mise run/, 'e2e runs alone');
});

test('pre-commit runs lint; pre-push runs test, which runs check first', async () => {
  const hk = textOf(await render(), 'hk.pkl');
  const hook = (name: string) => new RegExp(`\\["${name}"\\] \\{([\\s\\S]*?)\\n  \\}`).exec(hk)?.[1] ?? '';
  assert.match(hook('pre-commit'), /fix = "mise :lint --write \{\{ files \}\}"/);
  assert.doesNotMatch(hook('pre-commit'), /mise :(check|test)/);
  assert.match(hook('pre-push'), /mise :test/);
  assert.doesNotMatch(hook('pre-push'), /mise :check/);
});

// --- the Terraform root ci/ -------------------------------------------------------------

const CI_FILES = [
  'ci/backend.tf',
  'ci/hosts.auto.tfvars',
  'ci/main.tf',
  'ci/secrets.env',
  'ci/terraformw',
  'ci/variables.tf',
];
const ciPaths = (result: Awaited<ReturnType<typeof render>>) =>
  pathsOf(result).filter((path) => path.startsWith('ci/'));

test('runner hosts of the tenant’s own are a Terraform root ci/, for an old name of byom too, and none on the forge’s runners', async () => {
  for (const answers of [{ ci_strategy: 'byom' }, { ci_strategy: 'on-prem' }, { ci_strategy: 'hybrid' }])
    assert.deepEqual(ciPaths(await render(answers)), CI_FILES, JSON.stringify(answers));
  assert.deepEqual(ciPaths(await render()), []);
  assert.deepEqual(ciPaths(await render({ infrastructure: true })), []);
});

test('the backend and the hosts are the tenant’s from birth, and an update leaves them; the rest is re-synced', async () => {
  const result = await render({ ci_strategy: 'byom' });
  for (const path of CI_FILES)
    assert.equal(
      result.files.get(path)?.policy,
      ['ci/backend.tf', 'ci/hosts.auto.tfvars'].includes(path) ? 'born-once' : 'merge',
      path,
    );
});

test('the wrapper stays executable', async () => {
  assert.equal((await render({ ci_strategy: 'byom' })).tree.get('ci/terraformw')?.mode, 0o100755);
});

test('every file of ci/ says in its first lines what it is for', async () => {
  const result = await render({ ci_strategy: 'byom' });
  for (const path of CI_FILES) {
    const lines = textOf(result, path)
      .split('\n')
      .filter((line) => !line.startsWith('#!'));
    assert.match(lines[0] ?? '', /^# \S/, path);
    assert.ok(lines.findIndex((line) => !line.startsWith('#')) <= 3, `${path}: the header is one or two lines`);
  }
  const generated = generatedFrom(result).filter(([path]) => path.startsWith('ci/'));
  assert.deepEqual(
    generated.map(([path]) => path).sort(),
    ['ci/main.tf', 'ci/secrets.env', 'ci/terraformw', 'ci/variables.tf'],
    'the born-once files say they are the tenant’s, not that they are generated',
  );
  for (const path of ['ci/backend.tf', 'ci/hosts.auto.tfvars'])
    assert.match(textOf(result, path), /plx update never changes/i, path);
});

test('the root calls the module of its own Plexus version once per host, and declares the provider it resolves', async () => {
  const main = textOf(await render({ ci_strategy: 'byom', github_org: 'acme-gh' }), 'ci/main.tf');
  const version = (await renderBundled(['repo-operations'], { tenant: 'acme' })).tree.get('mise.toml');
  assert.ok(version);
  const pinned = /"npm:@plexus-ms\/cli" = \{ version = "([^"]+)"/.exec(new TextDecoder().decode(version.bytes))?.[1];
  assert.ok(pinned);
  assert.match(
    main,
    new RegExp(
      `source\\s+= "git::https://github\\.com/plexus-ms/tooling\\.git//terraform/hcloud_ci_runner_host\\?ref=${pinned.replaceAll('.', '\\.')}"`,
    ),
  );
  assert.match(main, new RegExp(`plexus_version\\s+= "${pinned.replaceAll('.', '\\.')}"`));
  assert.match(main, /for_each\s+= var\.hosts/);
  assert.match(main, /owner\s+= "acme-gh"/);
  assert.match(main, /source\s+= "hetznercloud\/hcloud"/);
  assert.match(main, /provider "hcloud" \{\}/);
  assert.doesNotMatch(main, /\btoken\s+=/, 'the provider reads its token from the environment');
});

test('a host is a name and what the module takes, the tenant’s usual values its defaults', async () => {
  const result = await render({ ci_strategy: 'byom' });
  const variables = textOf(result, 'ci/variables.tf');
  for (const name of ['hosts', 'defaults', 'op_service_account_token'])
    assert.match(variables, new RegExp(`variable "${name}"`), name);
  assert.match(variables, /variable "op_service_account_token" \{[^}]*sensitive\s+= true/);
  const tfvars = textOf(result, 'ci/hosts.auto.tfvars');
  assert.match(tfvars, /^hosts = \{/m);
  assert.match(tfvars, /^defaults = \{/m);
  assert.match(tfvars, /ci-runner-unregister/, 'a person removing an entry is told to unregister first');
});

test('a host turns its Connect server on by connect_server, off in the usual values, and the root passes it the way it passes turbo_cache_overlay', async () => {
  const result = await render({ ci_strategy: 'byom' });
  assert.match(textOf(result, 'ci/hosts.auto.tfvars'), /^ {2}connect_server\s+= false$/m);
  assert.match(textOf(result, 'ci/variables.tf'), /attributes = \[[^\]]*"connect_server"/);
  assert.match(textOf(result, 'ci/main.tf'), /connect_server\s+= local\.settings\[each\.key\]\.connect_server/);
});

test('the root’s list of attributes is the module’s inputs and no more', async () => {
  const root = textOf(await render({ ci_strategy: 'byom' }), 'ci/variables.tf');
  const listed =
    /attributes = \[([^\]]*)\]/
      .exec(root)?.[1]
      ?.match(/"([^"]+)"/g)
      ?.map((name) => name.slice(1, -1)) ?? [];
  const module = readFileSync(
    join(import.meta.dirname, '../../../terraform/hcloud_ci_runner_host/variables.tf'),
    'utf8',
  );
  const inputs = [...module.matchAll(/^variable "(\w+)"/gm)]
    .map((m) => m[1] ?? '')
    .filter((name) => !['name', 'owner', 'plexus_version', 'op_service_account_token'].includes(name));
  assert.deepEqual([...listed].sort(), inputs.sort());
});

test('where a tenant decides on connect_server, it says what the host then holds and what is untried', async () => {
  const result = await render({ ci_strategy: 'byom' });
  const tfvars = textOf(result, 'ci/hosts.auto.tfvars');
  const above = /((?:^ {2}#.*\n)+)^ {2}connect_server\s+=/m.exec(tfvars)?.[1] ?? '';
  assert.match(above, /every slot[^\n]*(repo|delivery)[\s\S]*deploy key/i);
  assert.match(above, /untried/);
  const variables = textOf(result, 'ci/variables.tf');
  assert.match(variables, /connect_server[\s\S]*deploy key[\s\S]*untried/);
});

test('the root gives an attribute added after a hosts file was born a fallback, by one rule, and never a key that is no attribute', async () => {
  const result = await render({ ci_strategy: 'byom' });
  const variables = textOf(result, 'ci/variables.tf');
  const main = textOf(result, 'ci/main.tf');
  assert.match(variables, /fallbacks\s+= \{ connect_server = false \}/);
  assert.match(variables, /byte for byte/);
  assert.match(main, /merge\(local\.fallbacks, var\.defaults, host\)/);
});

test('the files hold no secret: the provider’s token and the bootstrap token are pointers, the rest names nothing of a tenant but its answers', async () => {
  const result = await render({ ci_strategy: 'byom' });
  const secrets = textOf(result, 'ci/secrets.env')
    .split('\n')
    .filter((line) => line !== '' && !line.startsWith('#'));
  assert.deepEqual(
    secrets.map((line) => line.split('=')[0]),
    ['HCLOUD_TOKEN', 'TF_VAR_op_service_account_token'],
  );
  for (const line of secrets) assert.match(line, /^[A-Za-z_]+=op:\/\/acme\/[\w-]+\/[\w-]+$/, line);
  const other = await render({ ci_strategy: 'byom', tenant: 'zeta' });
  for (const path of ciPaths(result))
    assert.equal(textOf(other, path), textOf(result, path).replaceAll('acme', 'zeta'), `${path} holds no other name`);
  for (const path of ciPaths(result))
    assert.doesNotMatch(textOf(result, path), /ssh-(ed25519|rsa) |ops_[A-Za-z0-9]{20}|eyJ/, path);
});

test('the wrapper resolves the pointers for Terraform alone, into its environment', async () => {
  const wrapper = textOf(await render({ ci_strategy: 'byom' }), 'ci/terraformw');
  assert.match(wrapper, /op run --env-file secrets\.env -- terraform "\$@"/);
  assert.doesNotMatch(wrapper, /--no-masking/);
});

test('the state and the plans of ci/ stay out of git, whose lock file stays in', async () => {
  const ignore = textOf(await render({ ci_strategy: 'byom' }), '.gitignore');
  for (const pattern of ['.terraform/', '*.tfstate*', '*.tfplan'])
    assert.ok(ignore.split('\n').includes(pattern), pattern);
  assert.doesNotMatch(ignore, /lock/);
  assert.doesNotMatch(textOf(await render(), '.gitignore'), /tfstate/);
});

test('Terraform is pinned in mise.toml by the major of the version tooling checks its modules with, which every module accepts', async () => {
  const root = join(import.meta.dirname, '..', '..', '..');
  const checked = /^terraform = "(\d+)\.\d+\.\d+"/m.exec(readFileSync(join(root, 'mise.toml'), 'utf8'))?.[1];
  assert.ok(checked, "tooling's own pin is a version");
  assert.ok(toolsOf(textOf(await render({ ci_strategy: 'byom' }), 'mise.toml')).includes('terraform'));
  assert.match(
    textOf(await render({ ci_strategy: 'byom' }), 'mise.toml'),
    new RegExp(`^terraform = "${checked}"`, 'm'),
  );
  assert.ok(!toolsOf(textOf(await render(), 'mise.toml')).includes('terraform'));
  // The newest release of the major, which mise installs for it, satisfies each module's floor of the same major.
  for (const module of ['hcloud_ci_runner_host', 'ci_runner_host_user_data']) {
    const floor = /required_version = ">= (\d+)\.\d+"/.exec(
      readFileSync(join(root, 'terraform', module, 'terraform.tf'), 'utf8'),
    )?.[1];
    assert.equal(floor, checked, module);
  }
});

test('the task ci-hosts runs the wrapper, and check holds the root to format and validation', async () => {
  const mise = textOf(await render({ ci_strategy: 'byom' }), 'mise.toml');
  assert.match(runOf(mise, 'ci-hosts'), /^run = 'ci\/terraformw'/);
  assert.match(taskOf(mise, 'ci-hosts'), /^description = .*\bplan\b/m);
  const check = runOf(mise, 'check');
  assert.match(check, /'mise run check-ci-hosts'/);
  const hold = runOf(mise, 'check-ci-hosts');
  for (const step of ['fmt -check', 'init -backend=false', 'validate'])
    assert.match(hold, new RegExp(`terraform -chdir=ci ${step}`), step);
  // validate first, and init only where validate says the root is not set up as the files ask (a new version moved its
  // module, a lock moved past the cached providers): a check offline passes, and a real error is shown as itself.
  assert.match(hold, /grep -Eq 'terraform init\|there is no package for'/);
  assert.ok(hold.indexOf('validate') < hold.indexOf('init -backend=false'), 'validate comes first');
  assert.doesNotMatch(hold, /^\s*'terraform -chdir=ci init/m, 'no unconditional init');
  assert.match(hold, /exit 1/, 'a real error ends the check as itself');
  const plain = textOf(await render(), 'mise.toml');
  assert.ok(!tasksOf(plain).includes('ci-hosts') && !tasksOf(plain).includes('check-ci-hosts'));
  assert.doesNotMatch(runOf(plain, 'check'), /ci-hosts/);
});

// --- what the root says of itself ---------------------------------------------------------

const TEMPLATE = readFileSync(
  join(import.meta.dirname, '..', '..', '..', 'templates', 'repo-operations', 'template.yml'),
  'utf8',
);

test('the state’s header gives the true reasons: the only record of the hosts, a hash and no token, a plan file that holds it', async () => {
  const backend = textOf(await render({ ci_strategy: 'byom' }), 'ci/backend.tf');
  assert.match(backend, /only record of which hosts exist/);
  assert.match(backend, /hash of each host's user-data, not the bootstrap token/);
  assert.match(backend, /plan file[^\n]*holds the (bootstrap )?token in clear/);
  assert.match(backend, /keep none/);
  assert.doesNotMatch(backend, /state holds every host's user-data/);
  assert.match(backend, /commit[^\n]*\.terraform\.lock\.hcl|\.terraform\.lock\.hcl[^\n]*committed/i);
});

test('the hosts file and the root say which edit of defaults replaces a host, which changes it in place, and that a host is unregistered first', async () => {
  const result = await render({ ci_strategy: 'byom' });
  for (const path of ['ci/hosts.auto.tfvars', 'ci/main.tf']) {
    const text = textOf(result, path);
    assert.match(text, /new Plexus version/, path);
    assert.match(text, /`defaults`/, path);
    assert.doesNotMatch(text, /edit of `defaults` replaces every host|never updated/, path);
    assert.match(
      text,
      /slots, turbo_cache_overlay, connect_server, overlay_management_url or iam_admins[^\n]*or location[^\n]*replaces every host that does not set it itself/,
      path,
    );
    assert.match(text, /server_type[^\n]*resized in place, which powers the host off: power it on afterwards/, path);
    assert.match(text, /the two lines of main\.tf that name it/, path);
    assert.match(text, /ssh_source_ips[^\n]*in place/, path);
    assert.match(text, /ssh_keys[^\n]*(ignored|nothing)/, path);
    assert.match(text, /must be replaced/, path);
    assert.match(text, /`ci-runner-unregister`[^\n]*before any apply that removes or replaces/, path);
  }
});

test('leaving byom removes the root’s files but not the hosts: the answer says to destroy them first', () => {
  const help = /^ {2}ci_strategy:[\s\S]*?help: "([^"]*)"/m.exec(TEMPLATE)?.[1] ?? '';
  assert.match(help, /ci\//);
  assert.match(help, /ci-hosts/);
  assert.match(help, /removes ci\/main\.tf but not the hosts[^"]*destroy them first/);
  assert.doesNotMatch(help, /ci\.yml|plexus\.ci\.playbook|mount/, 'what byom renders now');
});

test('no rendered text cites the maintainers’ planning documents', async () => {
  const pattern = /Plain pipeline|Decisions|§ \d+(\.\d+)? of the project/i;
  assert.doesNotMatch(TEMPLATE, pattern);
  for (const answers of [{}, { ci_strategy: 'byom' }, { ci_strategy: 'byom', infrastructure: true }]) {
    const result = await render(answers);
    for (const path of pathsOf(result)) assert.doesNotMatch(textOf(result, path), pattern, path);
  }
});

// Catches the rendered tenant's name where another tenant's render would not hold it, the placeholder names of this test,
// and a 64-character literal; it cannot catch a real name that it does not know.
test('no file of a render holds a name that is no answer, or a token-shaped literal, whatever the file', async () => {
  const answers = { ci_strategy: 'byom', infrastructure: true };
  const [first, second] = [await render(answers), await render({ ...answers, tenant: 'zeta' })];
  assert.deepEqual(pathsOf(second), pathsOf(first));
  for (const path of pathsOf(first)) {
    // Another tenant makes the same file with its own name where the first had its own, and nowhere else.
    assert.equal(
      textOf(second, path),
      textOf(first, path).replaceAll('acme', 'zeta'),
      `${path} holds a name of its own`,
    );
    assert.doesNotMatch(textOf(first, path), /initech|globex|hooli/i, `${path} names a tenant that is no answer`);
    assert.doesNotMatch(textOf(first, path), /[A-Za-z0-9_+/=-]{64}/, `${path} holds a 64-character literal`);
  }
});

test('the hosts and the defaults refuse an attribute the module does not take, naming it', async () => {
  const variables = textOf(await render({ ci_strategy: 'byom' }), 'ci/variables.tf');
  for (const name of ['defaults', 'hosts']) {
    const block = new RegExp(`variable "${name}" \\{([\\s\\S]*?)\\n\\}`).exec(variables)?.[1] ?? '';
    assert.match(block, /validation \{/, name);
    assert.match(block, /error_message\s+= [^\n]*\$\{/, `${name}: the message names the keys`);
  }
});

// --- where the state of ci/ is kept ---------------------------------------------------------

const BUCKET = {
  ci_strategy: 'byom',
  ci_state_bucket: 'acme-state',
  ci_state_endpoint: 'https://s3.storage.example.test',
  ci_state_region: 'eu-one',
};

/** What Terraform says of `backend.tf` alone in a directory of its own: the three verbs the check of ci/ runs, none of them reaching a backend or a registry. */
function terraformHolds(backend: string): void {
  const dir = mkdtempSync(join(tmpdir(), 'plx-255-'));
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'backend.tf'), backend);
    for (const args of [['fmt', '-check', '-diff'], ['init', '-backend=false', '-input=false'], ['validate']])
      execFileSync('terraform', [`-chdir=${dir}`, ...args], { stdio: 'pipe', encoding: 'utf8', timeout: 120_000 });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('a tenant that names no bucket gets the local backend with its warning, and no pointer for a bucket', async () => {
  const result = await render({ ci_strategy: 'byom' });
  assert.deepEqual(result.errors, []);
  const backend = textOf(result, 'ci/backend.tf');
  assert.match(backend, /backend "local" \{\n\s+path = "terraform\.tfstate"/);
  assert.doesNotMatch(backend, /"s3"/);
  assert.match(backend, /only record of which hosts exist/);
  assert.doesNotMatch(textOf(result, 'ci/secrets.env'), /AWS_/);
  terraformHolds(backend);
});

test('a tenant that names a bucket gets the s3 backend for a store that is not AWS, which init and validate take without reaching it', async () => {
  const result = await render(BUCKET);
  assert.deepEqual(result.errors, []);
  const backend = textOf(result, 'ci/backend.tf');
  assert.match(backend, /backend "s3" \{/);
  assert.doesNotMatch(backend, /backend "local"/);
  assert.match(backend, /bucket\s+= "acme-state"/);
  assert.match(backend, /region\s+= "eu-one"/);
  assert.match(backend, /key\s+= "acme\/ci\/terraform\.tfstate"/);
  assert.match(backend, /endpoints = \{ s3 = "https:\/\/s3\.storage\.example\.test" \}/);
  for (const flag of [
    'use_path_style',
    'skip_credentials_validation',
    'skip_region_validation',
    'skip_requesting_account_id',
    'skip_metadata_api_check',
  ])
    assert.match(backend, new RegExp(`${flag}\\s+= true`), flag);
  assert.doesNotMatch(backend, /access_key|secret_key|AKIA/, 'the credentials are never in the file');
  terraformHolds(backend);
});

test('the state header says what the state holds, for either backend, and that the tenant owns the file', async () => {
  for (const answers of [{ ci_strategy: 'byom' }, BUCKET]) {
    const backend = textOf(await render(answers), 'ci/backend.tf');
    const shape = JSON.stringify(answers);
    assert.match(backend, /plx update never changes/i, shape);
    assert.match(backend, /only record of which hosts exist/, shape);
    assert.match(backend, /hash of each host's user-data/, shape);
    assert.match(backend, /plan file[^\n]*holds the (bootstrap )?token in clear/, shape);
  }
});

test('the bucket’s credentials are two pointers beside the provider’s, only where a bucket is named', async () => {
  const secrets = textOf(await render(BUCKET), 'ci/secrets.env')
    .split('\n')
    .filter((line) => line !== '' && !line.startsWith('#'));
  assert.deepEqual(
    secrets.map((line) => line.split('=')[0]),
    ['HCLOUD_TOKEN', 'TF_VAR_op_service_account_token', 'AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY'],
  );
  for (const line of secrets) assert.match(line, /^[A-Za-z_]+=op:\/\/acme\/[\w-]+\/[\w-]+$/, line);
  assert.match(
    textOf(await render(BUCKET), 'ci/secrets.env'),
    /^AWS_ACCESS_KEY_ID=op:\/\/acme\/bucket-ci-state\/access-key-id$/m,
  );
  assert.match(
    textOf(await render(BUCKET), 'ci/secrets.env'),
    /^AWS_SECRET_ACCESS_KEY=op:\/\/acme\/bucket-ci-state\/secret-access-key$/m,
  );
  assert.match(textOf(await render(BUCKET), 'ci/terraformw'), /op run --env-file secrets\.env -- terraform "\$@"/);
  for (const answers of [{ ci_strategy: 'byom' }, { ci_strategy: 'github' }, {}])
    assert.doesNotMatch(textOf(await render(answers), 'secrets.env'), /AWS_/, JSON.stringify(answers));
});

test('the key defaults to one no other tenant’s root shares, and may be answered', async () => {
  assert.match(textOf(await render(BUCKET), 'ci/backend.tf'), /key\s+= "acme\/ci\/terraform\.tfstate"/);
  assert.match(
    textOf(await render({ ...BUCKET, tenant: 'zeta' }), 'ci/backend.tf'),
    /key\s+= "zeta\/ci\/terraform\.tfstate"/,
  );
  assert.match(
    textOf(await render({ ...BUCKET, ci_state_key: 'hosts/state' }), 'ci/backend.tf'),
    /key\s+= "hosts\/state"/,
  );
});

test('a bucket without its endpoint or its region is refused, each named; no bucket asks for neither', async () => {
  const noEndpoint = await render({ ...BUCKET, ci_state_endpoint: '' });
  assert.match(JSON.stringify(noEndpoint.errors), /ci_state_endpoint/);
  const noRegion = await render({ ...BUCKET, ci_state_region: '' });
  assert.match(JSON.stringify(noRegion.errors), /ci_state_region/);
  const none = await render({ ci_strategy: 'byom' });
  assert.deepEqual(none.errors, []);
  assert.equal(none.answers.ci_state_bucket, '');
});

test('an update leaves a backend the tenant wrote by hand, whatever the next version renders, and a repo that deleted it stays without', async () => {
  const mine = { bytes: new TextEncoder().encode('terraform {\n  backend "http" {}\n}\n'), mode: 0o100644 };
  const noMerge = async () => {
    throw new Error('no file of these merges is merged by content');
  };
  for (const answers of [{ ci_strategy: 'byom' }, BUCKET]) {
    const [old, next] = [await render({ ci_strategy: 'byom' }), await render(answers)];
    const current = new Map(old.tree).set('ci/backend.tf', mine);
    const merged = await merge(
      { old: old.tree, new: next.tree, current, files: { old: old.files, new: next.files } },
      noMerge,
    );
    assert.deepEqual(merged.tree.get('ci/backend.tf')?.bytes, mine.bytes, JSON.stringify(answers));
    // Left alone where the two renders agree, kept where they differ; never conflicted, clean or deleted.
    for (const entry of merged.report.filter((e) => e.path === 'ci/backend.tf')) assert.equal(entry.outcome, 'kept');
    assert.equal(merged.report.filter((e) => e.path === 'ci/backend.tf').length, answers === BUCKET ? 1 : 0);
    const without = new Map(old.tree);
    without.delete('ci/backend.tf');
    const gone = await merge(
      { old: old.tree, new: next.tree, current: without, files: { old: old.files, new: next.files } },
      noMerge,
    );
    assert.equal(gone.tree.has('ci/backend.tf'), false, 'a deleted backend stays deleted');
  }
});

test('the s3 backend locks its state, and the header says what to edit where the store differs', async () => {
  const backend = textOf(await render(BUCKET), 'ci/backend.tf');
  assert.match(backend, /use_lockfile\s+= true/);
  const header = backend.split('\n').filter((line) => line.startsWith('#'));
  assert.ok(header.length <= 6, 'the header stays short');
  const text = header.join('\n');
  assert.match(text, /conditional writes[^\n]*use_lockfile|use_lockfile[^\n]*conditional writes/);
  assert.match(text, /use_path_style/);
  assert.match(text, /skip_s3_checksum/);
  assert.match(text, /AWS_REQUEST_CHECKSUM_CALCULATION/);
  assert.match(text, /AWS_RESPONSE_CHECKSUM_VALIDATION/);
  terraformHolds(backend);
});

test('the free text of the state is refused where it would break the file, each answer named, and an empty answer where no bucket is named is no error', async () => {
  for (const [question, value] of [
    ['ci_state_bucket', 'a"b'],
    ['ci_state_bucket', 'a${b}'],
    ['ci_state_region', 'eu"one'],
    ['ci_state_region', '${x}'],
    ['ci_state_key', 'k"x'],
    ['ci_state_key', 'k${path.module}'],
    ['ci_state_endpoint', 's3.storage.example.test'],
    ['ci_state_endpoint', 'ftp://s3.storage.example.test'],
    ['ci_state_endpoint', 'https://s3.example.test/"x'],
    ['ci_state_endpoint', 'https://s3.example.test/${x}'],
  ] as const)
    assert.match(
      JSON.stringify((await render({ ...BUCKET, [question]: value })).errors),
      new RegExp(question),
      `${question}=${value}`,
    );
  assert.deepEqual((await render({ ...BUCKET, ci_state_endpoint: 'http://127.0.0.1:9000' })).errors, []);
  for (const answers of [
    { ci_strategy: 'byom', ci_state_endpoint: '', ci_state_region: '', ci_state_key: '' },
    { ci_state_bucket: '', ci_state_endpoint: '', ci_state_region: '' },
  ]) {
    const result = await render(answers);
    assert.deepEqual(result.errors, [], JSON.stringify(answers));
  }
});

test('the help of the state’s questions says the tenant fills in the vault item, and cites no planning document', () => {
  const part = TEMPLATE.slice(TEMPLATE.indexOf('ci_state_bucket:'), TEMPLATE.indexOf('housekeeping:'));
  assert.match(part, /vault item/);
  assert.doesNotMatch(part, /§ 7\.14|pointers[^\n]*fills in/);
});

test('an update from the version where backend.tf was a plain file keeps it in each of its three states, and gives a bucket answer only its pointers', async () => {
  const before = mkdtempSync(join(tmpdir(), 'plx-255-before-'));
  try {
    const root = templatesBefore(before, CURRENT, PLAIN_BACKEND);
    const noMerge = async () => {
      throw new Error('no file of these merges is merged by content');
    };
    const old = renderAt([await readTree(join(root, 'repo-operations'))], { tenant: 'acme', ci_strategy: 'byom' });
    assert.deepEqual(old.errors, []);
    const mine = { bytes: new TextEncoder().encode('terraform {\n  backend "http" {}\n}\n'), mode: 0o100644 };
    const hand = new Map(old.tree).set('ci/backend.tf', mine);
    const gone = new Map(old.tree);
    gone.delete('ci/backend.tf');
    for (const answers of [{ ci_strategy: 'byom' }, BUCKET]) {
      const next = await render(answers);
      for (const [state, current] of [
        ['untouched', old.tree],
        ['hand-written', hand],
        ['deleted', gone],
      ] as const) {
        const merged = await merge(
          { old: old.tree, new: next.tree, current, files: { old: old.files, new: next.files } },
          noMerge,
        );
        const shape = `${state} ${JSON.stringify(answers)}`;
        assert.deepEqual(merged.tree.get('ci/backend.tf')?.bytes, current.get('ci/backend.tf')?.bytes, shape);
        const secrets = new TextDecoder().decode(merged.tree.get('ci/secrets.env')?.bytes);
        assert.equal(
          /^AWS_ACCESS_KEY_ID=op:\/\/acme\/bucket-ci-state\/access-key-id$/m.test(secrets),
          answers === BUCKET,
          shape,
        );
        assert.equal(
          /^AWS_SECRET_ACCESS_KEY=op:\/\/acme\/bucket-ci-state\/secret-access-key$/m.test(secrets),
          answers === BUCKET,
          shape,
        );
        assert.equal(
          merged.report.some((e) => e.path === 'ci/backend.tf' && e.outcome !== 'kept'),
          false,
          shape,
        );
        assert.equal(
          merged.report.some((e) => e.outcome === 'conflicted'),
          false,
          shape,
        );
      }
    }
  } finally {
    rmSync(before, { recursive: true, force: true });
  }
});
