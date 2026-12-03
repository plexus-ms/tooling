import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { renderBundled, textOf } from './testing/bundled.ts';

// The root ci/ of repo-operations, rendered and run by Terraform against the
// workspace's own module and a mocked provider: no token, no network (the
// provider comes from the plugin cache `mise check` fills). What a hosts file
// born at an older version means to the root is held here, since `validate`
// does not read values.
const REPO = join(import.meta.dirname, '../../..');
const CACHE = process.env.TF_PLUGIN_CACHE_DIR ?? join(REPO, 'node_modules/.cache/terraform-plugins');

const FILLED = [
  [/^ {2}iam_admins = \[\]$/m, '  iam_admins = [{ name = "alice", ssh_keys = ["ssh-ed25519 AAAA alice"] }]'],
  [/^ {2}ssh_keys {3}= \[\]$/m, '  ssh_keys   = ["key-a"]'],
] as const;

// The binary the repo pins, found from the repo: a shim finds no version in a temporary directory.
const TERRAFORM =
  spawnSync('mise', ['which', 'terraform'], { cwd: REPO, encoding: 'utf8' }).stdout.trim() || 'terraform';

let dir = '';
let usual = '';

const tf = (...args: string[]) =>
  spawnSync(TERRAFORM, args, {
    cwd: join(dir, 'ci'),
    encoding: 'utf8',
    env: {
      ...process.env,
      TF_IN_AUTOMATION: '1',
      TF_CLI_CONFIG_FILE: join(dir, 'terraformrc'),
      HTTP_PROXY: 'http://127.0.0.1:9',
      HTTPS_PROXY: 'http://127.0.0.1:9',
    },
  });

/** The hosts file as rendered, filled in so that the module accepts it, with `hosts`; `without` removes the lines naming an attribute. */
function hostsFile(hosts: string, without: string[] = []): string {
  let text = usual;
  for (const [pattern, filled] of FILLED) text = text.replace(pattern, filled);
  for (const key of without) text = text.replace(new RegExp(`^ {2}${key}\\s+=.*\\n`, 'm'), '');
  return text.replace(/^hosts = \{\}$/m, `hosts = {\n${hosts}\n}`);
}

before(async () => {
  const result = await renderBundled(['repo-operations'], { tenant: 'acme', ci_strategy: 'byom' });
  dir = mkdtempSync(join(tmpdir(), 'ci-root-'));
  mkdirSync(join(dir, 'ci/tests'), { recursive: true });
  for (const name of ['main.tf', 'variables.tf', 'backend.tf', 'hosts.auto.tfvars'])
    writeFileSync(join(dir, 'ci', name), textOf(result, `ci/${name}`));
  usual = textOf(result, 'ci/hosts.auto.tfvars');
  const main = readFileSync(join(dir, 'ci/main.tf'), 'utf8').replace(
    /git::[^"]*\/\/terraform\/hcloud_ci_runner_host\?ref=[^"]+/,
    '../terraform/hcloud_ci_runner_host',
  );
  // A local module must stay inside its package: the workspace's two modules are copied beside the root.
  for (const module of ['hcloud_ci_runner_host', 'ci_runner_host_user_data'])
    cpSync(join(REPO, 'terraform', module), join(dir, 'terraform', module), {
      recursive: true,
      filter: (path) => !/\.terraform|tests/.test(path.slice(REPO.length)),
    });
  writeFileSync(join(dir, 'ci/main.tf'), main);
  writeFileSync(
    join(dir, 'ci/tests/root.tftest.hcl'),
    `mock_provider "hcloud" {}
variables {
  op_service_account_token = "ops_Example-0123456789"
}

run "settings_of_the_hosts" {
  command = plan
  assert {
    condition     = jsonencode(output.settings["ci-1"]) == jsonencode(merge(var.defaults, { connect_server = false }))
    error_message = "ci-1 takes the usual values and connect_server false"
  }
  assert {
    condition     = output.settings["ci-2"].connect_server == true
    error_message = "ci-2 turns the Connect server on for itself"
  }
}
`,
  );
  // The provider is installed from the plugin cache and nowhere else.
  writeFileSync(
    join(dir, 'terraformrc'),
    `provider_installation {\n  filesystem_mirror {\n    path = "${CACHE}"\n  }\n}\n`,
  );
  const init = tf('init', '-input=false', '-backend=false');
  assert.equal(
    init.status,
    0,
    `${init.stdout}${init.stderr}\nThe provider is installed from the plugin cache, ${CACHE}, which \`mise check\` fills: run it first.`,
  );
});

after(() => rmSync(dir, { recursive: true, force: true }));

const plans = (hosts: string, without: string[] = []) => {
  writeFileSync(join(dir, 'ci/hosts.auto.tfvars'), hostsFile(hosts, without));
  return tf('test', '-no-color');
};

const HOSTS = '  "ci-1" = {}\n  "ci-2" = { connect_server = true }';

test('a hosts file born before connect_server existed plans, and the host takes false', () => {
  const ran = plans(HOSTS, ['connect_server']);
  assert.equal(ran.status, 0, ran.stdout + ran.stderr);
});

test('a hosts file that states connect_server = false plans the same', () => {
  const ran = plans(HOSTS);
  assert.equal(ran.status, 0, ran.stdout + ran.stderr);
});

test('a misspelt key and a null are still refused by name', () => {
  const typoHost = plans('  "ci-1" = { conect_server = true }', ['connect_server']);
  assert.notEqual(typoHost.status, 0);
  assert.match(typoHost.stdout + typoHost.stderr, /ci-1\.conect_server/);
  const nullHost = plans('  "ci-1" = { connect_server = null }', ['connect_server']);
  assert.notEqual(nullHost.status, 0);
  assert.match(nullHost.stdout + nullHost.stderr, /ci-1\.connect_server is null/);
  writeFileSync(
    join(dir, 'ci/hosts.auto.tfvars'),
    hostsFile('  "ci-1" = {}', ['connect_server']).replace(/^defaults = \{/m, 'defaults = {\n  conect_server = true'),
  );
  const typoDefault = tf('test', '-no-color');
  assert.notEqual(typoDefault.status, 0);
  assert.match(typoDefault.stdout + typoDefault.stderr, /unknown: \[conect_server\]/);
  writeFileSync(
    join(dir, 'ci/hosts.auto.tfvars'),
    hostsFile('  "ci-1" = {}', ['connect_server']).replace(/^defaults = \{/m, 'defaults = {\n  connect_server = null'),
  );
  const nullDefault = tf('test', '-no-color');
  assert.notEqual(nullDefault.status, 0);
  assert.match(nullDefault.stdout + nullDefault.stderr, /defaults\.connect_server is null/);
});

test('an attribute other than a fallback still has to be in defaults', () => {
  const ran = plans(HOSTS, ['connect_server', 'location']);
  assert.notEqual(ran.status, 0);
  assert.match(ran.stdout + ran.stderr, /missing: \[location\]/);
});

test('the user-data module’s header states once the rule for a setting added later that is written only where it differs from the role’s default', () => {
  const main = readFileSync(join(REPO, 'terraform/ci_runner_host_user_data/main.tf'), 'utf8');
  const header = main.slice(0, main.indexOf('locals {'));
  assert.match(
    header.replace(/\n# /g, ' '),
    /a setting added after the module first shipped is written only where it differs from the role's default, so that taking it replaces no host; the values from the start are always written/i,
  );
  assert.match(header.replace(/\n# /g, ' '), /credentials and the token/);
});
