import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { UsageError } from '@plexus-ms/lib';
import { buildProgram, version } from '../program.ts';

const SHA = 'c0ffee0123456789abcdef0123456789abcdef01';
const SHOP_DIGEST = `sha256:${'a'.repeat(64)}`;
const ADMIN_DIGEST = `sha256:${'b'.repeat(64)}`;

const scratch = realpathSync(mkdtempSync(join(tmpdir(), 'plx-deploy-cmd-')));
afterEach(() => {
  process.exitCode = undefined;
});
test.after(() => rmSync(scratch, { recursive: true, force: true }));

/** Files under `root`, each path relative to it, with its directories made. */
function put(root: string, files: Record<string, string>): void {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
}

/** A stand-in on the PATH of the run: a script of the shell's own, which reads and writes below $FAKE. */
function stand(bin: string, name: string, script: string): void {
  writeFileSync(join(bin, name), `#!/bin/sh\n${script}`);
  chmodSync(join(bin, name), 0o755);
}

/**
 * The registry, as Docker's buildx asks it: `$FAKE/registry` holds a line `<ref> <digest>` for every image it has;
 * any other is not found, as buildx says it, and with `$FAKE/no-login` every one is refused as the forge's registry
 * refuses an anonymous client. Every call is logged.
 */
const DOCKER = `printf '%s\\n' "$*" >> "$FAKE/docker.log"
[ "$1 $2 $3 $4" = "buildx imagetools inspect --format" ] || { echo "docker: not a call of the deploy: $*" >&2; exit 2; }
ref=$6
[ -f "$FAKE/no-login" ] && {
  echo "ERROR: failed to authorize: failed to fetch anonymous token: unexpected status from GET request to https://ghcr.io/token?scope=repository%3Aacme%2Fshop%3Apull&service=ghcr.io: 403 Forbidden" >&2
  exit 1
}
while read -r have digest; do
  [ "$have" = "$ref" ] && { printf '{"mediaType": "application/vnd.oci.image.index.v1+json", "digest": "%s", "size": 855}\\n' "$digest"; exit 0; }
done < "$FAKE/registry"
echo "ERROR: $ref: not found" >&2
exit 1
`;

/**
 * The stack playbook as ansible-playbook runs it: every call logged on one line, the compose file it is handed kept as
 * `$FAKE/<stack>-<environment>.yaml`, and the output of the default callback with the line of the task Result. The
 * result is `deployed`, `would deploy` under --check, or what `$FAKE/outcome.<stack>` says: a line of the playbook's
 * form, or `exit <code> <message>` for a run that ends before its Result. Where `$FAKE/together` lists stacks, each
 * run waits until every one of them runs, and a run that waited in vain says it ran alone. Where `$FAKE/hang` exists,
 * each run starts a sleep, writes its own pid and the sleep's to `$FAKE/pids.<stack>`, and waits for it; where
 * `$FAKE/hang-check` exists, the syntax check does the same with `$FAKE/pids.check`. `$FAKE/earlier.<stack>` is the message of a task before Result, and `$FAKE/code.<stack>` the exit code instead of
 * the Result's.
 */
const ANSIBLE = `printf '%s\\n' "$*" >> "$FAKE/ansible.log"
printf 'token=%s connect=%s\\n' "\${OP_SERVICE_ACCOUNT_TOKEN:-}" "\${OP_CONNECT_HOST:-}" >> "$FAKE/op-env.log"
check= syntax= name= envfile= file= last=
# An extra variable as Ansible reads it: a JSON object, else key=value words split on whitespace, which a word with no
# \`=\` is no variable of.
extra() {
  node -e 'const v = process.argv[1]; let o = {};
    if (v.startsWith("{")) o = JSON.parse(v);
    else for (const w of v.split(/\\s+/).filter(Boolean)) {
      const i = w.indexOf("=");
      if (i < 0) { console.error("ERROR: Invalid extra vars: " + w); process.exit(1); }
      o[w.slice(0, i)] = w.slice(i + 1);
    }
    console.log([o.stack_name ?? "", o.stack_environment_file ?? "", o.stack_compose_file ?? ""].join("\\n"));' "$1"
}
for a in "$@"; do
  case "$a" in
    --syntax-check) syntax=1 ;;
    --check) check=1 ;;
  esac
  if [ "$last" = -e ]; then
    got=$(extra "$a") || exit 1
    { read -r n; read -r e; read -r c; } <<EOF
$got
EOF
    [ -n "$n" ] && name=$n
    [ -n "$e" ] && envfile=$e
    [ -n "$c" ] && file=$c
  fi
  last=$a
done
if [ -n "$syntax" ]; then
  [ -f "$FAKE/no-collection" ] && { echo "[ERROR]: the playbook: plexus.platform.stack could not be found" >&2; exit 1; }
  if [ -f "$FAKE/hang-check" ]; then
    sleep 60 &
    echo "$$ $!" > "$FAKE/pids.check"
    wait
  fi
  echo "playbook: plexus.platform.stack"
  exit 0
fi
environment=$(basename "$envfile" .yaml)
project=$name-$environment
cat "$file" > "$FAKE/$project.yaml"
cat "$envfile" > "$FAKE/$project.environment.yaml"
echo "PLAY [Deploy one environment of a stack] ****"
echo "TASK [plexus.platform.stack : Check the variables] ($project) ****"
: > "$FAKE/running.$name"
if [ -f "$FAKE/hang" ]; then
  sleep 60 &
  echo "$$ $!" > "$FAKE/pids.$name"
  wait
fi
if [ -f "$FAKE/together" ]; then
  waited=0
  while read -r other; do
    while [ ! -f "$FAKE/running.$other" ]; do
      waited=$((waited + 1))
      [ "$waited" -gt 100 ] && { echo "ran alone ($project)"; break 2; }
      sleep 0.05
    done
  done < "$FAKE/together"
fi
echo "ok: [host] ($project)"
outcome=deployed
[ -n "$check" ] && outcome="would deploy"
[ -f "$FAKE/outcome.$name" ] && read -r outcome < "$FAKE/outcome.$name"
case "$outcome" in
  exit\\ *) set -- $outcome; shift; code=$1; shift; echo "$*" >&2; exit "$code" ;;
esac
if [ -f "$FAKE/earlier.$name" ]; then
  read -r earlier < "$FAKE/earlier.$name"
  echo "TASK [plexus.platform.stack : Note why the deploy failed] ****"
  echo "ok: [host] => {"; printf '    "msg": "%s: %s"\\n' "$project" "$earlier"; echo "}"
fi
echo "TASK [plexus.platform.stack : Result] ****"
case "$outcome" in
  deployed|unchanged|"would deploy") echo "ok: [host] => {"; printf '    "msg": "%s: %s"\\n' "$project" "$outcome"; echo "}"; code=0 ;;
  *) echo "fatal: [host]: FAILED! => {"; printf '    "msg": "%s: %s"\\n' "$project" "$outcome"; echo "}"; code=2 ;;
esac
[ -f "$FAKE/code.$name" ] && read -r code < "$FAKE/code.$name"
exit "$code"
`;

/** The directory the stand-ins read and write for one case, with the stand-ins named in `tools` in its bin/. */
function fakes(root: string, tools: ('docker' | 'ansible-playbook')[] = ['docker', 'ansible-playbook']): string {
  const fake = join(root, 'fake');
  mkdirSync(join(fake, 'bin'), { recursive: true });
  writeFileSync(
    join(fake, 'registry'),
    `ghcr.io/acme/shop:${SHA} ${SHOP_DIGEST}\nghcr.io/acme/admin:${SHA} ${ADMIN_DIGEST}\n`,
  );
  if (tools.includes('docker')) stand(join(fake, 'bin'), 'docker', DOCKER);
  if (tools.includes('ansible-playbook')) stand(join(fake, 'bin'), 'ansible-playbook', ANSIBLE);
  return fake;
}

const SHOP_COMPOSE = `services:
  web:
    image: ghcr.io/acme/shop:\${PLEXUS_TAG:?set by the deploy}
    labels:
      plexus.tenant: acme
  migrate:
    image: ghcr.io/acme/shop:\${PLEXUS_TAG:?set by the deploy}
    profiles: [migrate]
  db:
    image: postgres:17.2
`;
const ADMIN_COMPOSE = 'services:\n  web:\n    image: "ghcr.io/acme/admin:${PLEXUS_TAG}"\n';
/** A stack of software the tenant does not build: no app, its image pinned. */
const DOCS_COMPOSE = 'services:\n  web:\n    image: docker.io/acme/docs:1.2.3\n';

const stack = (name: string, compose: string) => ({
  [`stacks/${name}/PLEXUS.md`]: '---\nprofile: stateless\n---\n',
  [`stacks/${name}/compose.yaml`]: compose,
});
/** The file of an environment of a stack, in its directory: the host it deploys to, as the file says it. */
const environment = (stackName: string, name: string, host: string, more = '') => ({
  [`stacks/${stackName}/${name}.yaml`]: `host: ${host}\n${more}`,
});

interface Fixture {
  root: string;
  repo: string;
  fake: string;
}

/**
 * A checkout with the apps shop and admin and the stacks shop, admin and docs, which has no app; a file for staging
 * in each, shop and admin on one host, docs on another as a user of its own and on its own port.
 */
/** The declaration of one environment, staging, as a root marker's frontmatter holds it. */
const STAGING = 'environments:\n  staging:\n    promotes_from: main\n';

function fixture(prefix = 'case-'): Fixture {
  const root = mkdtempSync(join(scratch, prefix));
  const repo = join(root, 'repo');
  put(repo, {
    'PLEXUS.md': '---\nrepo: shop\nenvironments:\n  staging:\n    promotes_from: main\n---\n',
    'apps/shop/Dockerfile': 'FROM scratch\n',
    'apps/admin/Dockerfile': 'FROM scratch\n',
    ...stack('shop', SHOP_COMPOSE),
    ...stack('admin', ADMIN_COMPOSE),
    ...stack('docs', DOCS_COMPOSE),
    ...environment('shop', 'staging', 'a.example.com'),
    ...environment('admin', 'staging', 'a.example.com'),
    ...environment('docs', 'staging', 'deploy@b.example.com:2222'),
  });
  return { root, repo, fake: fakes(root) };
}

/** What the last `plx` wrote, whether it ended or threw. */
const wrote = { out: '', err: '' };

/** Run `plx <args>` with the stand-ins of `fake` first on the PATH, or alone on it with `only`; what it wrote to stderr. */
async function plx(args: string[], fake: string, env: Record<string, string> = {}, only = false): Promise<string> {
  wrote.out = '';
  wrote.err = '';
  const { write: writeOut } = process.stdout;
  const { write: writeErr } = process.stderr;
  const saved = { ...process.env };
  // The runner reports through stdout, so what is written there is kept and passed on.
  process.stdout.write = ((chunk: string | Uint8Array, ...rest: never[]) => {
    wrote.out += chunk;
    return writeOut.call(process.stdout, chunk, ...rest);
  }) as typeof process.stdout.write;
  process.stderr.write = ((chunk: string | Uint8Array) => {
    wrote.err += chunk;
    return true;
  }) as typeof process.stderr.write;
  for (const name of ['GITHUB_EVENT_NAME', 'GITHUB_REF_NAME', 'PLX_DRY_RUN']) delete process.env[name];
  const bin = join(fake, 'bin');
  Object.assign(process.env, { FAKE: fake, PATH: only ? bin : `${bin}:${process.env.PATH}`, ...env });
  try {
    await buildProgram().parseAsync(args, { from: 'user' });
  } finally {
    process.stdout.write = writeOut;
    process.stderr.write = writeErr;
    for (const name of Object.keys(process.env)) if (!(name in saved)) delete process.env[name];
    Object.assign(process.env, saved);
  }
  return wrote.err;
}

/** `plx deploy` for staging in the fixture's checkout, with more arguments. */
const staging = (f: Fixture, ...more: string[]) => ['deploy', '-e', 'staging', '--commit', SHA, '-C', f.repo, ...more];

/** The one JSON object of variables a call of the playbook was given, as the text it was written in. */
const varsIn = (call: string): string => /-e (\{.*\})/.exec(call)?.[1] ?? '';
/** The variables of a call. */
const varsOf = (call: string): Record<string, string> => JSON.parse(varsIn(call) || '{}');

/** The calls of the stack playbook that deployed, one line each, without the check that it is installed. */
const runs = (fake: string): string[] =>
  existsSync(join(fake, 'ansible.log'))
    ? readFileSync(join(fake, 'ansible.log'), 'utf8')
        .trim()
        .split('\n')
        .filter((l) => !l.includes('--syntax-check'))
    : [];

/** The lines a run ends with, from its first summary line on. */
const summary = (err: string): string[] => {
  const lines = err.trimEnd().split('\n');
  let from = lines.length;
  while (from > 0 && /^[✓✗-] \S+-staging: /.test(lines[from - 1] ?? '')) from -= 1;
  return lines.slice(from);
};

test('plx deploy renders each stack with every app image pinned by the digest its commit resolves to, and the commit nowhere', async () => {
  const f = fixture();
  await plx(staging(f), f.fake);
  assert.equal(
    readFileSync(join(f.fake, 'shop-staging.yaml'), 'utf8'),
    SHOP_COMPOSE.replaceAll('ghcr.io/acme/shop:${PLEXUS_TAG:?set by the deploy}', `ghcr.io/acme/shop@${SHOP_DIGEST}`),
  );
  for (const name of ['shop', 'admin', 'docs'])
    assert.doesNotMatch(readFileSync(join(f.fake, `${name}-staging.yaml`), 'utf8'), new RegExp(SHA), name);
  assert.equal(
    readFileSync(join(f.fake, 'admin-staging.yaml'), 'utf8'),
    `services:\n  web:\n    image: "ghcr.io/acme/admin@${ADMIN_DIGEST}"\n`,
  );
  // An image pinned literally is left as written, and a stack without an app resolves nothing.
  assert.equal(readFileSync(join(f.fake, 'docs-staging.yaml'), 'utf8'), DOCS_COMPOSE);
  assert.deepEqual(readFileSync(join(f.fake, 'docker.log'), 'utf8').trim().split('\n').sort(), [
    `buildx imagetools inspect --format {{json .Manifest}} ghcr.io/acme/admin:${SHA}`,
    `buildx imagetools inspect --format {{json .Manifest}} ghcr.io/acme/shop:${SHA}`,
  ]);
});

test('the variables go to the playbook as one JSON object, so a checkout whose path has a space and an = deploys', async () => {
  const f = fixture('sp ace=x-');
  assert.match(f.repo, /sp ace=x-/);
  const err = await plx(staging(f), f.fake);
  assert.deepEqual(summary(err), ['✓ admin-staging: deployed', '✓ docs-staging: deployed', '✓ shop-staging: deployed']);
  const calls = runs(f.fake);
  assert.equal(calls.length, 3);
  for (const call of calls) {
    assert.equal(call.match(/ -e /g)?.length, 1, 'one -e: a variable of the call is no word of its own');
    assert.equal(varsOf(call).stack_environment_file?.startsWith(f.repo), true, call);
  }
});

test('plx deploy runs the stack playbook once per stack with the environment file of the stack, all stacks at once, and ends with one line per stack', async () => {
  const f = fixture();
  writeFileSync(join(f.fake, 'together'), 'shop\nadmin\ndocs\n');
  const err = await plx(staging(f), f.fake);
  const calls = runs(f.fake);
  assert.equal(calls.length, 3, calls.join('\n'));
  const call = (name: string) => calls.find((c) => varsOf(c).stack_name === name) ?? '';
  // The host, its user and its port are the file's, which the playbook reads: no inventory, no user, no environment name.
  assert.equal(
    call('shop').replace(varsIn(call('shop')), '<variables>'),
    '--ssh-common-args -o StrictHostKeyChecking=accept-new -e <variables> plexus.platform.stack',
  );
  assert.deepEqual(
    { ...varsOf(call('shop')), stack_compose_file: '<file>' },
    {
      stack_name: 'shop',
      stack_environment_file: join(f.repo, 'stacks/shop/staging.yaml'),
      stack_compose_file: '<file>',
    },
  );
  for (const call of calls) assert.doesNotMatch(call, /(^| )-[iu] |stack_environment=|ansible_port/);
  assert.doesNotMatch(err, /ran alone/, 'every stack ran while the others did');
  // Each run's output is one block under a line naming the stack, its environment and the host, never interleaved.
  const projects = {
    'shop-staging': 'a.example.com',
    'admin-staging': 'a.example.com',
    'docs-staging': 'deploy@b.example.com:2222',
  };
  for (const [project, host] of Object.entries(projects)) {
    const block = err.split(`── ${project} → ${host} ──\n`)[1]?.split(/^── /m)[0] ?? '';
    assert.match(block, new RegExp(`\\(${project}\\) \\*+\\nok: \\[host\\] \\(${project}\\)`), err);
    for (const other of Object.keys(projects).filter((p) => p !== project))
      assert.doesNotMatch(block, new RegExp(`\\(${other}\\)`), err);
  }
  assert.deepEqual(summary(err), ['✓ admin-staging: deployed', '✓ docs-staging: deployed', '✓ shop-staging: deployed']);
  assert.equal(process.exitCode, undefined);
});

test('plx deploy says what each stack came to: unchanged, rolled back, a run that ended early, no file for the environment; one failure fails the run and stops no other', async () => {
  const f = fixture();
  put(f.repo, stack('blog', DOCS_COMPOSE));
  writeFileSync(join(f.fake, 'outcome.admin'), 'unchanged\n');
  writeFileSync(
    join(f.fake, 'outcome.shop'),
    "rolled back: 'Bring the stack up and wait for health' failed (rc 1): General error: container shop-staging-web-1 is unhealthy\n",
  );
  writeFileSync(
    join(f.fake, 'outcome.docs'),
    'exit 4 fatal: [b.example.com]: UNREACHABLE! ssh: connect to host b.example.com port 2222: Connection refused\n',
  );
  const err = await plx(staging(f), f.fake);
  assert.deepEqual(summary(err), [
    '✓ admin-staging: unchanged',
    '- blog-staging: no staging.yaml; not deployed',
    '✗ docs-staging: failed: ansible-playbook exited 4: fatal: [b.example.com]: UNREACHABLE! ssh: connect to host b.example.com port 2222: Connection refused',
    "✗ shop-staging: rolled back: 'Bring the stack up and wait for health' failed (rc 1): General error: container shop-staging-web-1 is unhealthy",
  ]);
  assert.equal(runs(f.fake).length, 3, 'blog was deployed nowhere');
  assert.equal(process.exitCode, 1);
});

test('a checkout or scratch path holding {{ or {% is refused before anything runs, saying why: Ansible would template it', async () => {
  for (const prefix of ['{{ 7 * 7 }}-', '{% x %}-']) {
    const f = fixture(prefix);
    await assert.rejects(
      plx(staging(f), f.fake),
      (e: unknown) => e instanceof UsageError && e.message.includes('Ansible') && e.message.includes(prefix),
    );
    assert.equal(existsSync(join(f.fake, 'ansible.log')), false, 'no playbook ran');
    assert.equal(existsSync(join(f.fake, 'docker.log')), false, 'no registry was read');
  }
  const f = fixture();
  const odd = join(f.root, 'tmp {{ x }}');
  mkdirSync(odd);
  await assert.rejects(
    plx(staging(f), f.fake, { TMPDIR: odd }),
    (e: unknown) => e instanceof UsageError && e.message.includes('Ansible') && e.message.includes(odd),
  );
  assert.equal(existsSync(join(f.fake, 'ansible.log')), false);
});

test('a run that exits 0 and prints no Result line is a failure whatever its exit code', async () => {
  // As ansible-playbook ends when a --limit or --skip-tags leaves it no task to run.
  const f = fixture();
  writeFileSync(join(f.fake, 'outcome.docs'), 'exit 0 skipping: no hosts matched\n');
  const err = await plx(staging(f), f.fake);
  assert.ok(
    summary(err).includes('✗ docs-staging: failed: ansible-playbook exited 0: skipping: no hosts matched'),
    err,
  );
  assert.ok(summary(err).includes('✓ admin-staging: deployed'), 'the others ran');
  assert.equal(process.exitCode, 1);
});

test('a stack whose deploy fails in the playbook is a failure with the playbook’s own line', async () => {
  const f = fixture();
  writeFileSync(join(f.fake, 'outcome.docs'), "failed: 'Pull the images' failed (rc 1): pull access denied\n");
  const err = await plx(staging(f), f.fake);
  assert.ok(summary(err).includes("✗ docs-staging: failed: 'Pull the images' failed (rc 1): pull access denied"), err);
  assert.equal(process.exitCode, 1);
});

test('a repo whose stacks have zero apps deploys the same way: no image is resolved, and no commit is needed', async () => {
  const f = fixture();
  const ops = join(f.root, 'operations');
  put(ops, {
    'PLEXUS.md': '---\ntemplates: [repo-operations]\nenvironments:\n  staging:\n    promotes_from: main\n---\n',
    ...stack('docs', DOCS_COMPOSE),
    ...stack('wiki', DOCS_COMPOSE),
    ...environment('docs', 'staging', 'b.example.com'),
    ...environment('wiki', 'staging', 'b.example.com'),
  });
  const err = await plx(['deploy', '-e', 'staging', '-C', ops], f.fake);
  assert.deepEqual(summary(err), ['✓ docs-staging: deployed', '✓ wiki-staging: deployed']);
  assert.equal(existsSync(join(f.fake, 'docker.log')), false);
});

test('without --environment the environment follows the declared branch; where it follows none, the verb says so and names the branches', async () => {
  const f = fixture();
  const args = ['deploy', '--commit', SHA, '-C', f.repo];
  await assert.rejects(
    plx(args, f.fake, { GITHUB_EVENT_NAME: 'pull_request', GITHUB_REF_NAME: '3/merge' }),
    UsageError,
  );
  for (const ref of ['main', 'develop', 'env/preview'])
    await assert.rejects(
      plx(args, f.fake, { GITHUB_EVENT_NAME: 'push', GITHUB_REF_NAME: ref }),
      (e: unknown) => e instanceof UsageError && e.message.includes('run on a push to env/staging'),
      ref,
    );
  assert.deepEqual(runs(f.fake), []);
  const err = await plx(args, f.fake, { GITHUB_EVENT_NAME: 'push', GITHUB_REF_NAME: 'env/staging' });
  assert.equal(runs(f.fake).length, 3);
  assert.equal(summary(err).length, 3);
});

test('a repo that declares no environment deploys from no branch, and a declaration that is invalid is refused with its reason', async () => {
  const f = fixture();
  const args = ['deploy', '--commit', SHA, '-C', f.repo];
  put(f.repo, { 'PLEXUS.md': '---\nrepo: shop\n---\n' });
  await assert.rejects(
    plx(args, f.fake, { GITHUB_EVENT_NAME: 'push', GITHUB_REF_NAME: 'env/staging' }),
    (e: unknown) =>
      e instanceof UsageError &&
      e.message.includes('the repo declares no environment; declare one under `environments` in the root marker'),
  );
  put(f.repo, { 'PLEXUS.md': '---\nrepo: shop\nenvironments:\n  staging:\n    promotes_from: develop\n---\n' });
  await assert.rejects(
    plx(args, f.fake, { GITHUB_EVENT_NAME: 'push', GITHUB_REF_NAME: 'env/staging' }),
    (e: unknown) =>
      e instanceof UsageError &&
      e.message.includes('are invalid: `staging`: `promotes_from` names `develop`') &&
      !e.message.includes('run on a push'),
  );
  assert.deepEqual(runs(f.fake), []);
});

test('--environment names a declared environment: any other name is refused before anything is read, and so is every name where the repo declares none or its declaration is invalid', async () => {
  const f = fixture();
  const args = (name: string) => ['deploy', '-e', name, '--commit', SHA, '-C', f.repo];
  put(f.repo, { 'stack/qa.yaml': 'host: a.example.com\n' });
  for (const name of ['production', 'qa', 'main'])
    await assert.rejects(
      plx(args(name), f.fake),
      (e: unknown) =>
        e instanceof UsageError &&
        e.message.includes(`--environment ${name}: the repo declares no environment \`${name}\`; it declares staging`),
      name,
    );
  // Also where the run stands on a declared branch: the name given is what is deployed, and it is refused.
  await assert.rejects(
    plx(args('production'), f.fake, { GITHUB_EVENT_NAME: 'push', GITHUB_REF_NAME: 'env/staging' }),
    UsageError,
  );
  for (const marker of [
    '---\nrepo: shop\n---\n',
    '---\nrepo: shop\nenvironments:\n  staging:\n    promotes_from: develop\n---\n',
  ]) {
    put(f.repo, { 'PLEXUS.md': marker });
    await assert.rejects(
      plx(args('staging'), f.fake),
      (e: unknown) =>
        e instanceof UsageError &&
        e.message.startsWith('--environment staging: ') &&
        /declares no environment; declare one|are invalid/.test(e.message),
      marker,
    );
  }
  assert.deepEqual(runs(f.fake), []);
  assert.equal(existsSync(join(f.fake, 'docker.log')), false);
});

/** `plx` as its own process, which ends as a command line does: its exit code and what it wrote to stderr. */
function plxProcess(args: string[]): { status: number | null; stderr: string } {
  const bin = fileURLToPath(new URL('../bin.ts', import.meta.url));
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const name of ['GITHUB_EVENT_NAME', 'GITHUB_REF_NAME', 'PLX_DRY_RUN', 'NODE_TEST_CONTEXT']) delete env[name];
  const { status, stderr } = spawnSync(process.execPath, [bin, ...args], { env, encoding: 'utf8' });
  return { status, stderr };
}

test('plx deploy has no --inventory: a deploy reads only its own repo, and the flag is an unknown option', () => {
  const f = fixture();
  const { status, stderr } = plxProcess(['deploy', '-e', 'staging', '--inventory', join(f.root, 'inv'), '-C', f.repo]);
  assert.notEqual(status, 0);
  assert.match(stderr, /unknown option '--inventory'/);
  assert.deepEqual(runs(f.fake), []);
});

test('a --commit that is not a full hash is one usage error naming it, before any stack is deployed', async () => {
  const f = fixture();
  await assert.rejects(
    plx(['deploy', '-e', 'staging', '--commit', 'abc1234', '-C', f.repo], f.fake),
    (e: unknown) => e instanceof UsageError && /--commit.*full/.test(e.message),
  );
  assert.deepEqual(runs(f.fake), []);
});

test('--commit takes a full SHA-256 commit hash too, as the commit placeholder does', async () => {
  const f = fixture();
  const sha256 = 'c0ffee'.padEnd(64, '0');
  const err = await plx([...operations(f), '--commit', sha256], f.fake);
  assert.deepEqual(summary(err), ['✓ docs-staging: deployed', '✓ wiki-staging: deployed']);
});

test('the exit code of a run decides, not its text: a run that says deployed and exits non-zero failed', async () => {
  const f = fixture();
  writeFileSync(join(f.fake, 'code.shop'), '3\n');
  const err = await plx(staging(f), f.fake);
  assert.ok(
    summary(err).includes('✗ shop-staging: failed: ansible-playbook exited 3, though its last line says deployed'),
    err,
  );
  assert.equal(process.exitCode, 1);
});

test('of several messages of a run, its last says what the stack came to', async () => {
  const f = fixture();
  writeFileSync(join(f.fake, 'earlier.shop'), 'failed: an earlier task\n');
  writeFileSync(join(f.fake, 'outcome.shop'), 'unchanged\n');
  writeFileSync(join(f.fake, 'earlier.docs'), 'deployed\n');
  writeFileSync(join(f.fake, 'outcome.docs'), 'failed: the last task\n');
  const err = await plx(staging(f), f.fake);
  assert.deepEqual(summary(err), [
    '✓ admin-staging: deployed',
    '✗ docs-staging: failed: the last task',
    '✓ shop-staging: unchanged',
  ]);
});

test('an image the registry refuses to an anonymous client names the login it needs', async () => {
  const f = fixture();
  writeFileSync(join(f.fake, 'no-login'), '');
  await assert.rejects(
    plx(staging(f), f.fake),
    (e: unknown) => e instanceof Error && e.message.includes('docker login ghcr.io') && /403 Forbidden/.test(e.message),
  );
  assert.deepEqual(runs(f.fake), []);
});

test('a checkout without a stack is refused, for there is nothing to deploy; a compose file inside an app is named as the old layout', async () => {
  const f = fixture();
  const bare = join(f.root, 'bare');
  put(bare, { 'PLEXUS.md': `---\nrepo: shop\n${STAGING}---\n` });
  const args = ['deploy', '-e', 'staging', '-C', bare];
  await assert.rejects(
    plx(args, f.fake),
    (e: unknown) => e instanceof Error && /has no stack to deploy/.test(e.message) && !/apps\//.test(e.message),
  );
  put(bare, {
    'apps/docs/compose.yaml': DOCS_COMPOSE,
    'apps/shop/Dockerfile': 'FROM scratch\n',
    'apps/shop/docker/compose.yaml': SHOP_COMPOSE,
  });
  await assert.rejects(
    plx(args, f.fake),
    (e: unknown) =>
      e instanceof Error &&
      /has no stack to deploy/.test(e.message) &&
      e.message.includes('apps/docs/compose.yaml') &&
      e.message.includes('apps/shop/docker/compose.yaml') &&
      e.message.includes('stacks/<name>/compose.yaml'),
  );
  assert.deepEqual(runs(f.fake), []);
});

test('where no stack has a file for the environment, each is named, and the run fails, for nothing was deployed; it needs no Ansible', async () => {
  const f = fixture();
  put(f.repo, { 'PLEXUS.md': `---\nrepo: shop\n${STAGING}  production:\n    promotes_from: staging\n---\n` });
  const noAnsible = fakes(join(f.root, 'no-ansible'), ['docker']);
  const err = await plx(
    staging(f).map((a) => (a === 'staging' ? 'production' : a)),
    noAnsible,
    {},
    true,
  );
  assert.deepEqual(err.trimEnd().split('\n').slice(-4), [
    '- admin-production: no production.yaml; not deployed',
    '- docs-production: no production.yaml; not deployed',
    '- shop-production: no production.yaml; not deployed',
    '✗ no stack has a production.yaml: nothing was deployed',
  ]);
  assert.equal(process.exitCode, 1);
  // One stack with a file: the others are skipped, and no failure.
  for (const name of ['admin', 'docs']) rmSync(join(f.repo, 'stacks', name, 'staging.yaml'));
  process.exitCode = undefined;
  const one = await plx(staging(f), f.fake);
  assert.deepEqual(summary(one), [
    '- admin-staging: no staging.yaml; not deployed',
    '- docs-staging: no staging.yaml; not deployed',
    '✓ shop-staging: deployed',
  ]);
  assert.equal(process.exitCode, undefined);
});

test('an environment file with a problem refuses the run before any host is reached, naming every problem; another environment’s file is not read', async () => {
  const f = fixture();
  put(f.repo, {
    ...environment('admin', 'staging', '-oProxyCommand=x'),
    ...environment('docs', 'staging', 'b.example.com', 'env: {PORT: 3000}\n'),
    ...environment('docs', 'production', '-oProxyCommand=y'),
  });
  await assert.rejects(
    plx(staging(f), f.fake),
    (e: unknown) =>
      e instanceof UsageError &&
      e.message.includes('stacks/admin/staging.yaml') &&
      e.message.includes('stacks/docs/staging.yaml') &&
      !e.message.includes('production.yaml') &&
      /no stack was deployed/.test(e.message),
  );
  assert.equal(existsSync(join(f.fake, 'ansible.log')), false, 'no playbook ran');
  assert.equal(existsSync(join(f.fake, 'docker.log')), false, 'no registry was read');
});

test('a refusal gives the loader’s message as it wrote it: an op:// pointer stays op://', async () => {
  const f = fixture();
  put(f.repo, environment('admin', 'staging', 'a.example.com', 'secrets: {TOKEN: not-a-pointer}\n'));
  await assert.rejects(
    plx(staging(f), f.fake),
    (e: unknown) =>
      e instanceof UsageError &&
      e.message.includes('stacks/admin/staging.yaml') &&
      e.message.includes('is no `op://` pointer') &&
      !e.message.includes('op:/`'),
  );
});

test('in CI an environment with secrets and no vault token is refused by naming the token, before any host or registry is touched; a person at a checkout is not', async () => {
  const withSecrets = (f: Fixture) =>
    put(f.repo, environment('admin', 'staging', 'a.example.com', 'secrets: {TOKEN: op://acme/admin/token}\n'));
  const ci = { GITHUB_ACTIONS: 'true', OP_SERVICE_ACCOUNT_TOKEN: '', OP_CONNECT_HOST: '', OP_CONNECT_TOKEN: '' };
  const f = fixture();
  withSecrets(f);
  await assert.rejects(
    plx(staging(f), f.fake, ci),
    (e: unknown) =>
      e instanceof UsageError &&
      e.message.includes('OP_SERVICE_ACCOUNT_TOKEN') &&
      e.message.includes('stacks/admin/staging.yaml'),
  );
  assert.equal(existsSync(join(f.fake, 'ansible.log')), false, 'no playbook ran');
  assert.equal(existsSync(join(f.fake, 'docker.log')), false, 'no registry was read');
  // A token, a runner's Connect server, a person's session (no CI), or no secrets at all: the run goes on.
  await plx(staging(f), f.fake, { ...ci, OP_SERVICE_ACCOUNT_TOKEN: 'a-token' });
  await plx(staging(f), f.fake, { ...ci, OP_CONNECT_HOST: 'http://localhost:8080', OP_CONNECT_TOKEN: 'a-token' });
  const person = fixture();
  withSecrets(person);
  await plx(staging(person), person.fake, { GITHUB_ACTIONS: '', OP_SERVICE_ACCOUNT_TOKEN: '' });
  const bare = fixture();
  await plx(staging(bare), bare.fake, ci);
  assert.equal(runs(bare.fake).length, 3);
});

test('the playbook reads the vault with one credential: the Connect server where a pair is present, the token otherwise', async () => {
  const none = { OP_SERVICE_ACCOUNT_TOKEN: '', OP_CONNECT_HOST: '', OP_CONNECT_TOKEN: '' };
  const connect = { OP_CONNECT_HOST: 'http://127.0.0.1:8080', OP_CONNECT_TOKEN: 'a-connect-token' };
  const seen = async (env: Record<string, string>) => {
    const f = fixture();
    await plx(staging(f), f.fake, { ...none, ...env });
    // The syntax check and the run each write one line: the run's, the last, is the one that matters.
    return readFileSync(join(f.fake, 'op-env.log'), 'utf8').trim().split('\n').at(-1);
  };
  assert.equal(await seen({ ...connect, OP_SERVICE_ACCOUNT_TOKEN: 'a-token' }), 'token= connect=http://127.0.0.1:8080');
  assert.equal(await seen({ OP_SERVICE_ACCOUNT_TOKEN: 'a-token' }), 'token=a-token connect=');
  assert.equal(await seen(connect), 'token= connect=http://127.0.0.1:8080');
});

test('in the human mode plx deploy prints no result on stdout, and with --json the result', async () => {
  const f = fixture();
  await plx(staging(f), f.fake);
  assert.doesNotMatch(wrote.out, /"ok":/);
  await plx(['--json', ...staging(f)], f.fake);
  const result = JSON.parse(wrote.out) as { ok: boolean; stacks: { stack: string; outcome: string }[] };
  assert.equal(result.ok, true);
  assert.deepEqual(
    result.stacks.map((s) => `${s.stack} ${s.outcome}`),
    ['admin deployed', 'docs deployed', 'shop deployed'],
  );
});

test('only the image of a service that runs an app is pinned: a literal pin that starts the same stays as written, and $$ keeps the variable literal', async () => {
  const f = fixture();
  const compose = `services:
  web:
    image: ghcr.io/acme/shop:\${PLEXUS_TAG}   # the app
  debug:
    image: 'ghcr.io/acme/shop:1.0-debug'
    environment:
      TAG: $\${PLEXUS_TAG}
`;
  put(f.repo, stack('shop', compose));
  await plx(staging(f), f.fake);
  assert.equal(
    readFileSync(join(f.fake, 'shop-staging.yaml'), 'utf8'),
    compose.replace('image: ghcr.io/acme/shop:${PLEXUS_TAG}   #', `image: ghcr.io/acme/shop@${SHOP_DIGEST}   #`),
  );
});

for (const [how, name, value] of [
  ['PLEXUS_COMMIT_SHA bare', 'PLEXUS_COMMIT_SHA', '${PLEXUS_COMMIT_SHA}'],
  ['PLEXUS_COMMIT_SHA with a default', 'PLEXUS_COMMIT_SHA', '${PLEXUS_COMMIT_SHA:-}'],
  ['PLEXUS_COMMIT_SHA with an alternative', 'PLEXUS_COMMIT_SHA', '${PLEXUS_COMMIT_SHA:+x}'],
  ['PLEXUS_COMMIT_SHA without braces', 'PLEXUS_COMMIT_SHA', '$PLEXUS_COMMIT_SHA'],
  ['PLEXUS_COMMIT_SHA nested in a default', 'PLEXUS_COMMIT_SHA', '${OTHER:-${PLEXUS_COMMIT_SHA}}'],
  ['PLEXUS_BUILD_COMMIT_HASH with a default', 'PLEXUS_BUILD_COMMIT_HASH', '${PLEXUS_BUILD_COMMIT_HASH:-}'],
  ['PLEXUS_TYPO', 'PLEXUS_TYPO', '${PLEXUS_TYPO}'],
])
  test(`a compose file that interpolates ${how} refuses the run before any registry or host is reached, for a stack with an app and for one without, beside clean stacks`, async () => {
    for (const [stackName, compose] of [
      [
        'shop',
        `services:\n  web:\n    image: ghcr.io/acme/shop:\${PLEXUS_TAG}\n    environment:\n      COMMIT: ${value}\n`,
      ],
      ['docs', `services:\n  web:\n    image: docker.io/acme/docs:1.2.3\n    environment:\n      COMMIT: ${value}\n`],
    ] as const) {
      const f = fixture();
      put(f.repo, stack(stackName, compose));
      await assert.rejects(
        plx(staging(f), f.fake),
        (e: unknown) =>
          e instanceof Error &&
          e.message.includes(`${stackName}: compose.yaml interpolates \`${name}\``) &&
          e.message.includes('can interpolate only the names under `PLEXUS_` that the platform provides to it') &&
          e.message.includes("from its container's own environment") &&
          /no stack was deployed/.test(e.message),
      );
      assert.equal(existsSync(join(f.fake, 'ansible.log')), false, `${stackName}: no playbook ran`);
      assert.equal(existsSync(join(f.fake, 'docker.log')), false, `${stackName}: no registry was read`);
    }
  });

for (const [how, name, value] of [
  ['in an environment value', 'shop', '      COMMIT: ${PLEXUS_TAG}\n'],
  ['with a default', 'shop', '      COMMIT: ${PLEXUS_TAG:-x}\n'],
  ['nested in another default', 'shop', '      COMMIT: ${OTHER:-${PLEXUS_TAG}}\n'],
])
  test(`PLEXUS_TAG ${how} refuses the run before any registry or host is reached: the commit of a deploy reaches no container`, async () => {
    const f = fixture();
    put(
      f.repo,
      stack(name, `services:\n  web:\n    image: ghcr.io/acme/shop:\${PLEXUS_TAG}\n    environment:\n${value}`),
    );
    await assert.rejects(
      plx(staging(f), f.fake),
      (e: unknown) =>
        e instanceof Error &&
        e.message.includes(
          `${name}: compose.yaml interpolates \`PLEXUS_TAG\` anywhere but at the end of a service's \`image\`, with nothing after it and no default: the commit of a deploy reaches no container`,
        ) &&
        e.message.includes("from its container's own environment") &&
        /no stack was deployed/.test(e.message),
    );
    assert.equal(existsSync(join(f.fake, 'ansible.log')), false, 'no playbook ran');
    assert.equal(existsSync(join(f.fake, 'docker.log')), false, 'no registry was read');
  });

test('PLEXUS_TAG in the image of a service that runs no app refuses the run as well, whatever follows it', async () => {
  const f = fixture();
  put(f.repo, stack('docs', 'services:\n  web:\n    image: docker.io/acme/docs:${PLEXUS_TAG}-debug\n'));
  await assert.rejects(
    plx(staging(f), f.fake),
    (e: unknown) =>
      e instanceof Error &&
      e.message.includes(
        "docs: compose.yaml interpolates `PLEXUS_TAG` anywhere but at the end of a service's `image`, with nothing after it and no default",
      ),
  );
  assert.equal(existsSync(join(f.fake, 'docker.log')), false, 'no registry was read');
});

test('a stack without the environment file is not read for what it interpolates: the stacks with it are deployed', async () => {
  const f = fixture();
  put(f.repo, {
    ...stack(
      'wiki',
      'services:\n  web:\n    image: docker.io/acme/wiki:1\n    environment:\n      COMMIT: ${PLEXUS_COMMIT_SHA}\n',
    ),
  });
  const err = await plx(staging(f), f.fake);
  assert.match(err, /- wiki-staging: no staging\.yaml; not deployed/);
  assert.match(err, /✓ shop-staging: deployed/);
});

test('an escaped $${PLEXUS_COMMIT_SHA} is no interpolation: the run goes on and the rendered file keeps it as written', async () => {
  const f = fixture();
  const compose =
    'services:\n  web:\n    image: docker.io/acme/docs:1.2.3\n    environment:\n      COMMIT: $${PLEXUS_COMMIT_SHA}\n';
  put(f.repo, stack('docs', compose));
  await plx(staging(f), f.fake);
  assert.equal(readFileSync(join(f.fake, 'docs-staging.yaml'), 'utf8'), compose);
});

// --- what refuses a run before any host is reached ------------------------------------------------

for (const [how, compose] of [
  [
    'through a merge key',
    'x-base: &base\n  image: ghcr.io/acme/shop:${PLEXUS_TAG}\nservices:\n  web:\n    <<: *base\n',
  ],
  [
    'as an alias of the whole service',
    'x-web: &web\n  image: ghcr.io/acme/shop:${PLEXUS_TAG}\nservices:\n  web: *web\n',
  ],
])
  test(`an app's image a service takes ${how} is refused, since PLEXUS_TAG stands outside the image of a service`, async () => {
    const f = fixture();
    put(f.repo, stack('shop', compose));
    await assert.rejects(
      plx(staging(f), f.fake),
      (e: unknown) =>
        e instanceof Error &&
        e.message.includes(
          "shop: compose.yaml interpolates `PLEXUS_TAG` anywhere but at the end of a service's `image`, with nothing after it and no default",
        ) &&
        /no stack was deployed/.test(e.message),
    );
    assert.equal(existsSync(join(f.fake, 'ansible.log')), false, 'no playbook ran');
    assert.equal(existsSync(join(f.fake, 'docker.log')), false, 'no registry was read');
  });

test("an app's image that a service takes through a merge key from a service of the file is pinned with it", async () => {
  const f = fixture();
  put(
    f.repo,
    stack(
      'shop',
      'services:\n  base: &base\n    image: ghcr.io/acme/shop:${PLEXUS_TAG}\n  web:\n    <<: *base\n    command: [run]\n',
    ),
  );
  await plx(staging(f), f.fake);
  const text = readFileSync(join(f.fake, 'shop-staging.yaml'), 'utf8');
  assert.doesNotMatch(text, /PLEXUS_TAG/);
  assert.match(text, new RegExp(`image: ghcr.io/acme/shop@${SHOP_DIGEST}`));
});

test('an app image that does not resolve refuses the whole run before any host is reached, naming the image and the stack', async () => {
  const f = fixture();
  writeFileSync(join(f.fake, 'registry'), `ghcr.io/acme/shop:${SHA} ${SHOP_DIGEST}\n`);
  await assert.rejects(
    plx(staging(f), f.fake),
    (e: unknown) =>
      e instanceof Error &&
      e.message.includes(`ghcr.io/acme/admin:${SHA}, an image of the stack admin, does not resolve`) &&
      e.message.includes('not found') &&
      /no stack was deployed/.test(e.message),
  );
  assert.equal(existsSync(join(f.fake, 'ansible.log')), false, 'no playbook ran');
});

test('a repo whose stack/ its root marker does not name is refused, naming the key to set once; with it the stack has the repo’s name', async () => {
  const f = fixture();
  const one = join(f.root, 'one');
  put(one, {
    'PLEXUS.md': `---\ntemplates: [repo-turbo]\n${STAGING}---\n`,
    'apps/shop/Dockerfile': 'FROM scratch\n',
    'stack/PLEXUS.md': '---\nprofile: stateless\n---\n',
    'stack/compose.yaml': SHOP_COMPOSE,
    'stack/staging.yaml': 'host: a.example.com\n',
  });
  const args = ['deploy', '-e', 'staging', '--commit', SHA, '-C', one];
  await assert.rejects(
    plx(args, f.fake),
    (e: unknown) =>
      e instanceof UsageError &&
      e.message.split('set `repo` in the root PLEXUS.md to the repo').length === 2 &&
      !/frontmatter/.test(e.message),
  );
  assert.equal(existsSync(join(f.fake, 'ansible.log')), false);
  put(one, { 'PLEXUS.md': `---\ntemplates: [repo-turbo]\nrepo: shop\n${STAGING}---\n` });
  const err = await plx(args, f.fake);
  assert.deepEqual(summary(err), ['✓ shop-staging: deployed']);
});

test('a repo whose stacks the loader finds a problem with is refused with every problem, but for an app no stack uses', async () => {
  const f = fixture();
  put(f.repo, {
    'stacks/blog/compose.yaml': 'services: [not, a, mapping\n',
    'apps/unused/Dockerfile': 'FROM scratch\n',
  });
  await assert.rejects(
    plx(staging(f), f.fake),
    (e: unknown) =>
      e instanceof UsageError && /blog/.test(e.message) && /plx doctor/.test(e.message) && !/unused/.test(e.message),
  );
  assert.equal(existsSync(join(f.fake, 'ansible.log')), false);
});

/** A repo of the stacks docs and wiki, which have no app, each with a file for staging. */
function operations(f: Fixture): string[] {
  const ops = join(f.root, 'operations');
  put(ops, {
    'PLEXUS.md': `---\n${STAGING}---\n`,
    ...stack('docs', DOCS_COMPOSE),
    ...stack('wiki', DOCS_COMPOSE),
    ...environment('docs', 'staging', 'b.example.com'),
    ...environment('wiki', 'staging', 'b.example.com'),
  });
  return ['deploy', '-e', 'staging', '-C', ops];
}

test('without ansible-playbook on the PATH the run is refused, saying what to install', async () => {
  const f = fixture();
  const bare = fakes(join(f.root, 'no-ansible'), ['docker']);
  await assert.rejects(
    plx(operations(f), bare, {}, true),
    (e: unknown) =>
      e instanceof Error && /ansible-playbook is not on the PATH/.test(e.message) && /Ansible/.test(e.message),
  );
});

test('without the collection where Ansible looks the run is refused, saying how to install it at this plx’s version', async () => {
  const f = fixture();
  writeFileSync(join(f.fake, 'no-collection'), '');
  await assert.rejects(
    plx(operations(f), f.fake),
    (e: unknown) =>
      e instanceof Error &&
      e.message.includes('plexus.platform.stack could not be found') &&
      e.message.includes(
        `ansible-galaxy collection install 'git+https://github.com/plexus-ms/tooling.git#/ansible/platform/,${version}'`,
      ),
  );
  assert.deepEqual(runs(f.fake), []);
});

// --- the dry run and the arguments for ansible-playbook -------------------------------------------

/** The compose file a call of the playbook was handed. */
const handed = (call: string) => varsOf(call).stack_compose_file ?? '';

test('a dry run is the playbook’s own, --check --diff, after every read; it keeps the files it handed over and names where', async () => {
  const f = fixture();
  const err = await plx(['-n', ...staging(f)], f.fake);
  const calls = runs(f.fake);
  assert.equal(calls.length, 3);
  for (const call of calls) assert.match(call, / --check --diff plexus\.platform\.stack$/);
  assert.deepEqual(summary(err), [
    '✓ admin-staging: would deploy',
    '✓ docs-staging: would deploy',
    '✓ shop-staging: would deploy',
  ]);
  assert.equal(readFileSync(join(f.fake, 'docker.log'), 'utf8').trim().split('\n').length, 2, 'the digests were read');
  const kept = dirname(handed(calls[0] ?? ''));
  assert.match(kept, /\/plx-deploy-[^/]+$/);
  try {
    for (const call of calls) assert.ok(existsSync(handed(call)), `${handed(call)} is kept`);
    assert.ok(err.includes(`the compose files handed to the playbook are kept in ${kept}`), err);
  } finally {
    rmSync(kept, { recursive: true, force: true });
  }
});

test('a run that is no dry run removes the files it handed over', async () => {
  const f = fixture();
  await plx(staging(f), f.fake);
  const calls = runs(f.fake);
  assert.equal(calls.length, 3);
  for (const call of calls) assert.equal(existsSync(handed(call)), false, `${handed(call)} is removed`);
});

test('the arguments after -- go to every run of the playbook, before the playbook; an operand without -- is refused', async () => {
  const f = fixture();
  await plx([...staging(f), '--', '-e', 'stack_wait_timeout=180', '-v'], f.fake);
  const calls = runs(f.fake);
  assert.equal(calls.length, 3);
  for (const call of calls) assert.match(call, / -e stack_wait_timeout=180 -v plexus\.platform\.stack$/);
  const g = fixture();
  await assert.rejects(
    plx([...staging(g), 'stack_wait_timeout=180'], g.fake),
    (e: unknown) => e instanceof UsageError && /stack_wait_timeout=180/.test(e.message) && /--/.test(e.message),
  );
  assert.deepEqual(runs(g.fake), []);
});

// --- a run that is interrupted --------------------------------------------------------------------

/** Whether a process of this pid is alive. */
const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** Polls `done` every 50 ms for up to ten seconds. */
async function until(done: () => boolean): Promise<boolean> {
  for (let i = 0; i < 200; i++) {
    if (done()) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return done();
}

/**
 * `plx` as its own process, its stand-ins hanging in every run of the playbook, ended by `signal` sent to it alone
 * once every run is under way: its exit, what it wrote to stderr, and the pids of every run and of what each started.
 */
async function interrupt(f: Fixture, signal: NodeJS.Signals, global: string[] = [], during: 'runs' | 'check' = 'runs') {
  writeFileSync(join(f.fake, during === 'runs' ? 'hang' : 'hang-check'), '');
  const env: NodeJS.ProcessEnv = { ...process.env, FAKE: f.fake, PATH: `${join(f.fake, 'bin')}:${process.env.PATH}` };
  for (const name of ['GITHUB_EVENT_NAME', 'GITHUB_REF_NAME', 'PLX_DRY_RUN', 'NODE_TEST_CONTEXT']) delete env[name];
  const bin = fileURLToPath(new URL('../bin.ts', import.meta.url));
  const child = spawn(process.execPath, [bin, ...global, ...staging(f)], { env, stdio: ['ignore', 'ignore', 'pipe'] });
  let err = '';
  child.stderr.on('data', (chunk: Buffer) => {
    err += chunk;
  });
  // Ended and all of stderr read: the child's 'close'.
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((r) =>
    child.on('close', (code, signal) => r({ code, signal })),
  );
  const pidFiles = (during === 'runs' ? ['shop', 'admin', 'docs'] : ['check']).map((s) => join(f.fake, `pids.${s}`));
  const started = await until(() => pidFiles.every((p) => existsSync(p) && readFileSync(p, 'utf8').includes(' ')));
  const pids = started ? pidFiles.flatMap((p) => readFileSync(p, 'utf8').trim().split(' ').map(Number)) : [];
  child.kill(signal);
  // A plx that does not end by itself is ended, so that the test fails and does not hang.
  const stuck = setTimeout(() => child.kill('SIGKILL'), 20_000);
  const exit = await exited;
  clearTimeout(stuck);
  assert.ok(started, `every run started: ${err}`);
  return { exit, err, pids };
}

for (const signal of ['SIGTERM', 'SIGINT'] as const)
  test(`${signal} to plx alone stops every run of the playbook, says which stacks were interrupted, removes the files it handed over and exits non-zero`, async () => {
    const f = fixture();
    const { exit, err, pids } = await interrupt(f, signal);
    const stopped = await until(() => pids.every((pid) => !alive(pid)));
    // Whatever the verb left running ends with the test.
    for (const pid of pids.filter(alive)) process.kill(pid, 'SIGKILL');
    assert.ok(stopped, 'every run and what it started is stopped');
    assert.ok(exit.signal !== null || (exit.code ?? 0) !== 0, `exit ${JSON.stringify(exit)}`);
    assert.deepEqual(
      summary(err).map((line) => line.replace(/: interrupted.*/, ': interrupted')),
      ['✗ admin-staging: interrupted', '✗ docs-staging: interrupted', '✗ shop-staging: interrupted'],
      err,
    );
    for (const call of runs(f.fake)) assert.equal(existsSync(handed(call)), false, `${handed(call)} is removed`);
  });

test('a plx deploy stopped during the syntax check stops it and says that no host was reached', async () => {
  const f = fixture();
  const { exit, err, pids } = await interrupt(f, 'SIGTERM', [], 'check');
  const stopped = await until(() => pids.every((pid) => !alive(pid)));
  for (const pid of pids.filter(alive)) process.kill(pid, 'SIGKILL');
  assert.ok(stopped, 'the syntax check and what it started are stopped');
  assert.ok(exit.signal !== null || (exit.code ?? 0) !== 0, `exit ${JSON.stringify(exit)}`);
  const line = 'interrupted: plx was stopped before the playbook ran; no host was reached';
  assert.deepEqual(
    summary(err),
    ['admin', 'docs', 'shop'].map((s) => `✗ ${s}-staging: ${line}`),
    err,
  );
  assert.doesNotMatch(err, /mid-deploy|cannot load/);
  assert.deepEqual(runs(f.fake), []);
});

test('an interrupted dry run keeps the files it handed over and names where', async () => {
  const f = fixture();
  const { exit, err, pids } = await interrupt(f, 'SIGTERM', ['-n']);
  await until(() => pids.every((pid) => !alive(pid)));
  for (const pid of pids.filter(alive)) process.kill(pid, 'SIGKILL');
  assert.ok(exit.signal !== null || (exit.code ?? 0) !== 0);
  const kept = dirname(handed(runs(f.fake)[0] ?? ''));
  assert.match(kept, /\/plx-deploy-[^/]+$/);
  try {
    assert.ok(existsSync(kept), `${kept} is kept`);
    assert.ok(err.includes(`the compose files handed to the playbook are kept in ${kept}`), err);
  } finally {
    rmSync(kept, { recursive: true, force: true });
  }
});

// --- against this machine's Docker daemon ---------------------------------------------------------

/** A command's stdout, trimmed; it throws where the command fails. */
const out = (command: string, args: string[], input?: string): string =>
  execFileSync(command, args, { encoding: 'utf8', input, stdio: ['pipe', 'pipe', 'pipe'] }).trim();
/** Whether a command succeeds, its output dropped. */
const works = (command: string, args: string[]): boolean => spawnSync(command, args, { stdio: 'ignore' }).status === 0;

/** Why the verb cannot run against this machine's Docker daemon, if it cannot. */
function noDaemon(): string | undefined {
  if (!works('docker', ['info'])) return 'no Docker daemon reachable';
  for (const base of ['busybox:1.37', 'registry:2'])
    if (!works('docker', ['image', 'inspect', base]) && !works('docker', ['pull', '-q', base]))
      return `${base} is not on this machine and could not be pulled`;
  if (!works('ansible-playbook', ['--version'])) return 'ansible-playbook is not on the PATH';
  return undefined;
}

/** Every container, network, volume and image whose name starts with `run`, images by reference only. */
function removeDocker(run: string): void {
  const named = (args: string[]) =>
    out('docker', args)
      .split('\n')
      .filter((name) => name.startsWith(run));
  const quietly = (args: string[]) => spawnSync('docker', args, { stdio: 'ignore' });
  for (const name of named(['ps', '-a', '--format', '{{.Names}}'])) quietly(['rm', '-f', '-v', name]);
  for (const name of named(['network', 'ls', '--format', '{{.Name}}'])) quietly(['network', 'rm', name]);
  for (const name of named(['volume', 'ls', '--format', '{{.Name}}'])) quietly(['volume', 'rm', name]);
  // By reference, never by id: a run beside this one may have built the same image.
  const refs = out('docker', [
    'image',
    'ls',
    '--digests',
    '--format',
    '{{.Repository}}:{{.Tag}} {{.Repository}}@{{.Digest}}',
  ])
    .split(/\s+/)
    .filter((ref) => ref.includes(`/${run}`) && !ref.endsWith('<none>'));
  for (const ref of refs) quietly(['image', 'rm', ref]);
}

/**
 * The verb end to end, as tests/stack-playbook.sh runs the playbook: a checkout with the apps shop and admin, the
 * stack <run>-shop of both, and the stack <run>-docs of no app, its image pinned by digest; the images built from
 * busybox and pushed to a throwaway registry on 127.0.0.1, one set per commit; the playbook of this checkout run on
 * localhost with a local connection and a scratch directory as its root. Everything it creates is named
 * plxdeploy-<pid>…, publishes on 127.0.0.1 only, and is removed when it ends.
 */
test('against this machine’s Docker daemon: deployed, unchanged, one service re-created, rolled back, a dry run', async (t) => {
  const why = noDaemon();
  if (why) {
    t.skip(`${why}; skipped`);
    return;
  }
  const run = `plxdeploy-${process.pid}`;
  const root = mkdtempSync(join(scratch, 'docker-'));
  try {
    out('docker', ['run', '-d', '--rm', '--name', `${run}-registry`, '-p', '127.0.0.1::5000', 'registry:2']);
    const registry = `127.0.0.1:${out('docker', ['port', `${run}-registry`, '5000/tcp'])
      .split('\n')[0]
      ?.replace(/.*:/, '')}`;
    // Built, pushed under each tag given, and named by the digest the build was pushed as.
    const image = (name: string, tags: string[], dockerfile: string, ...args: string[]): string => {
      const refs = tags.map((tag) => `${registry}/${name}:${tag}`);
      out('docker', ['build', '-q', ...args, ...refs.flatMap((ref) => ['-t', ref]), '-'], dockerfile);
      for (const ref of refs) out('docker', ['push', '-q', ref]);
      const digests = out('docker', [
        'image',
        'inspect',
        '--format',
        '{{range .RepoDigests}}{{println .}}{{end}}',
        refs[0] as string,
      ]);
      return digests.split('\n').find((d) => d.startsWith(`${registry}/${name}@`)) as string;
    };
    const commit = (n: number) => String(n).repeat(40);
    const shopfile =
      'FROM busybox:1.37\nARG VERSION\nARG STATE\nRUN echo "$VERSION" > /version && echo "$STATE" > /state\n';
    const shop1 = image(`${run}/shop`, [commit(1)], shopfile, '--build-arg', 'VERSION=1', '--build-arg', 'STATE=good');
    const shop2 = image(`${run}/shop`, [commit(2)], shopfile, '--build-arg', 'VERSION=2', '--build-arg', 'STATE=good');
    image(`${run}/shop`, [commit(3)], shopfile, '--build-arg', 'VERSION=3', '--build-arg', 'STATE=broken');
    const admin = image(`${run}/admin`, [1, 2, 3].map(commit), 'FROM busybox:1.37\nLABEL title=admin\n');
    const docs = image(`${run}-docs/docs`, ['1'], 'FROM busybox:1.37\nLABEL title=docs\n');

    const repo = join(root, 'repo');
    put(repo, {
      'PLEXUS.md': `---\nrepo: shop\n${STAGING}---\n`,
      'apps/shop/Dockerfile': 'FROM busybox:1.37\n',
      'apps/admin/Dockerfile': 'FROM busybox:1.37\n',
      [`stacks/${run}-shop/compose.yaml`]: `services:
  web:
    image: ${registry}/${run}/shop:\${PLEXUS_TAG:?set by the deploy}
    init: true
    command: ["sleep", "3600"]
    healthcheck:
      test: ["CMD-SHELL", "grep -qx good /state"]
      interval: 1s
      retries: 3
  worker:
    image: ${registry}/${run}/admin:\${PLEXUS_TAG}
    init: true
    command: ["sleep", "3600"]
`,
      [`stacks/${run}-docs/compose.yaml`]: `services:\n  web:\n    image: ${docs}\n    init: true\n    command: ["sleep", "3600"]\n`,
    });
    // Each stack's file for staging: the host it deploys to, here this machine, and a scratch directory as the root.
    for (const s of ['shop', 'docs']) put(repo, { [`stacks/${run}-${s}/staging.yaml`]: 'host: localhost\n' });
    // The root of the stacks, which the platform playbook prepares on a host.
    const stacks = join(root, 'stacks');
    mkdirSync(stacks);
    // The collection of this checkout, alone where Ansible looks; community.docker is the one the ansible package brings.
    const collections = join(root, 'collections');
    mkdirSync(join(collections, 'ansible_collections', 'plexus'), { recursive: true });
    symlinkSync(
      fileURLToPath(new URL('../../../../ansible/platform', import.meta.url)),
      join(collections, 'ansible_collections', 'plexus', 'platform'),
    );
    const env = { ANSIBLE_COLLECTIONS_PATH: collections, ANSIBLE_HOME: join(root, 'ansible-home') };
    const none = fakes(join(root, 'none'), []);
    const deploy = (n: number, ...global: string[]) =>
      plx(
        [
          ...global,
          ...['deploy', '-e', 'staging', '--commit', commit(n), '-C', repo, '--'],
          ...['-c', 'local', '-e', 'ansible_python_interpreter=auto_silent', '-e', `stack_root=${stacks}`],
          ...['-e', 'stack_wait_timeout=30'],
        ],
        none,
        env,
      );
    const container = (service: string) =>
      out('docker', [
        'ps',
        '-q',
        '--filter',
        `label=com.docker.compose.project=${run}-shop-staging`,
        '--filter',
        `label=com.docker.compose.service=${service}`,
      ]);
    const inspect = (service: string, format: string) =>
      out('docker', ['inspect', '--format', format, container(service)]);

    let err = await deploy(1);
    assert.deepEqual(summary(err), [`✓ ${run}-docs-staging: deployed`, `✓ ${run}-shop-staging: deployed`], err);
    assert.equal(process.exitCode, undefined);
    assert.equal(inspect('web', '{{.Config.Image}}'), shop1);
    assert.equal(inspect('worker', '{{.Config.Image}}'), admin);
    assert.doesNotMatch(
      inspect('web', '{{json .Config.Env}}'),
      new RegExp(commit(1)),
      'the commit reaches no container',
    );
    const web = container('web');
    const worker = container('worker');

    err = await deploy(1);
    assert.deepEqual(summary(err), [`✓ ${run}-docs-staging: unchanged`, `✓ ${run}-shop-staging: unchanged`], err);
    assert.deepEqual([container('web'), container('worker')], [web, worker], 'nothing was re-created');

    err = await deploy(2);
    assert.deepEqual(summary(err), [`✓ ${run}-docs-staging: unchanged`, `✓ ${run}-shop-staging: deployed`], err);
    assert.equal(inspect('web', '{{.Config.Image}}'), shop2);
    assert.notEqual(container('web'), web, 'web was re-created');
    assert.equal(container('worker'), worker, 'worker, whose image did not change, was not');

    err = await deploy(3);
    assert.match(summary(err).join('\n'), new RegExp(`^✗ ${run}-shop-staging: rolled back: .*unhealthy`, 'm'), err);
    assert.equal(process.exitCode, 1);
    process.exitCode = undefined;
    assert.equal(inspect('web', '{{.Config.Image}}'), shop2, 'web runs the image before');

    const running = container('web');
    err = await deploy(1, '-n');
    const kept = /kept in (\S+)$/m.exec(err)?.[1];
    if (kept?.includes('plx-deploy-')) rmSync(kept, { recursive: true, force: true });
    assert.deepEqual(summary(err), [`✓ ${run}-docs-staging: unchanged`, `✓ ${run}-shop-staging: would deploy`], err);
    assert.equal(container('web'), running, 'a dry run changes nothing');
  } finally {
    removeDocker(run);
    rmSync(root, { recursive: true, force: true });
  }
});
