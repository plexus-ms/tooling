import assert from 'node:assert/strict';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, test } from 'node:test';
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
 * any other is not found, as buildx says it. Every call is logged.
 */
const DOCKER = `printf '%s\\n' "$*" >> "$FAKE/docker.log"
[ "$1 $2 $3 $4" = "buildx imagetools inspect --format" ] || { echo "docker: not a call of the deploy: $*" >&2; exit 2; }
ref=$6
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
 * run waits until every one of them runs, and a run that waited in vain says it ran alone.
 */
const ANSIBLE = `printf '%s\\n' "$*" >> "$FAKE/ansible.log"
check= syntax= name= environment= file= last=
for a in "$@"; do
  case "$a" in
    --syntax-check) syntax=1 ;;
    --check) check=1 ;;
  esac
  case "$last$a" in
    -estack_name=*) name=\${a#stack_name=} ;;
    -estack_environment=*) environment=\${a#stack_environment=} ;;
    -estack_compose_file=*) file=\${a#stack_compose_file=} ;;
  esac
  last=$a
done
if [ -n "$syntax" ]; then
  [ -f "$FAKE/no-collection" ] && { echo "[ERROR]: the playbook: plexus.platform.stack could not be found" >&2; exit 1; }
  echo "playbook: plexus.platform.stack"
  exit 0
fi
project=$name-$environment
cat "$file" > "$FAKE/$project.yaml"
echo "PLAY [Deploy one environment of a stack] ****"
echo "TASK [plexus.platform.stack : Check the variables] ($project) ****"
: > "$FAKE/running.$name"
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
echo "TASK [plexus.platform.stack : Result] ****"
case "$outcome" in
  deployed|unchanged|"would deploy") echo "ok: [host] => {"; printf '    "msg": "%s: %s"\\n' "$project" "$outcome"; echo "}"; exit 0 ;;
  *) echo "fatal: [host]: FAILED! => {"; printf '    "msg": "%s: %s"\\n' "$project" "$outcome"; echo "}"; exit 2 ;;
esac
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
    environment:
      RELEASE: \${PLEXUS_TAG}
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
const record = (target: string | undefined, ...stacks: string[]) =>
  `${target ? `plexus_deploy_target: ${target}\n` : ''}plexus_apps:\n${stacks.map((s) => `  - name: ${s}\n    environment: staging\n`).join('')}`;

interface Fixture {
  root: string;
  repo: string;
  inv: string;
  fake: string;
}

/**
 * A checkout with the apps shop and admin and the stacks shop, admin and docs, which has no app; an inventory with
 * records in staging for all three, shop and admin on one host, docs on another reached on its own port.
 */
function fixture(): Fixture {
  const root = mkdtempSync(join(scratch, 'case-'));
  const repo = join(root, 'repo');
  put(repo, {
    'PLEXUS.md': '---\nrepo: shop\n---\n',
    'apps/shop/Dockerfile': 'FROM scratch\n',
    'apps/admin/Dockerfile': 'FROM scratch\n',
    ...stack('shop', SHOP_COMPOSE),
    ...stack('admin', ADMIN_COMPOSE),
    ...stack('docs', DOCS_COMPOSE),
  });
  const inv = join(root, 'inv');
  put(inv, {
    'host_vars/a.yml': record('ssh://deploy@a.example.com', 'shop', 'admin'),
    'host_vars/b.yml': record('ssh://deploy@b.example.com:2222', 'docs'),
  });
  return { root, repo, inv, fake: fakes(root) };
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

/** `plx deploy` for staging in the fixture's checkout with its inventory, with more arguments. */
const staging = (f: Fixture, ...more: string[]) => [
  'deploy',
  '-e',
  'staging',
  '--inventory',
  f.inv,
  '--commit',
  SHA,
  '-C',
  f.repo,
  ...more,
];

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

test('plx deploy renders each stack with every app image pinned by the digest its commit resolves to, and the commit for PLEXUS_TAG', async () => {
  const f = fixture();
  await plx(staging(f), f.fake);
  assert.equal(
    readFileSync(join(f.fake, 'shop-staging.yaml'), 'utf8'),
    SHOP_COMPOSE.replaceAll(
      'ghcr.io/acme/shop:${PLEXUS_TAG:?set by the deploy}',
      `ghcr.io/acme/shop@${SHOP_DIGEST}`,
    ).replace('RELEASE: ${PLEXUS_TAG}', `RELEASE: ${SHA}`),
  );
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

test('plx deploy runs the stack playbook once per stack against the host of its record, all stacks at once, and ends with one line per stack', async () => {
  const f = fixture();
  writeFileSync(join(f.fake, 'together'), 'shop\nadmin\ndocs\n');
  const err = await plx(staging(f), f.fake);
  const calls = runs(f.fake);
  assert.equal(calls.length, 3, calls.join('\n'));
  const call = (name: string) => calls.find((c) => c.includes(`stack_name=${name} `)) ?? '';
  assert.match(
    call('shop'),
    /^-i a\.example\.com, -u deploy .*-e stack_name=shop -e stack_environment=staging -e stack_compose_file=\S+ plexus\.platform\.stack$/,
  );
  assert.match(call('docs'), /^-i b\.example\.com, -u deploy -e ansible_port=2222 /);
  assert.doesNotMatch(err, /ran alone/, 'every stack ran while the others did');
  // Each run's output is one block under a line naming the stack, its environment and the host, never interleaved.
  const projects = {
    'shop-staging': 'a.example.com',
    'admin-staging': 'a.example.com',
    'docs-staging': 'b.example.com:2222',
  };
  for (const [project, host] of Object.entries(projects)) {
    const block = err.split(`── ${project} → ssh://deploy@${host} ──\n`)[1]?.split(/^── /m)[0] ?? '';
    assert.match(block, new RegExp(`\\(${project}\\) \\*+\\nok: \\[host\\] \\(${project}\\)`), err);
    for (const other of Object.keys(projects).filter((p) => p !== project))
      assert.doesNotMatch(block, new RegExp(`\\(${other}\\)`), err);
  }
  assert.deepEqual(summary(err), ['✓ admin-staging: deployed', '✓ docs-staging: deployed', '✓ shop-staging: deployed']);
  assert.equal(process.exitCode, undefined);
});

test('plx deploy says what each stack came to: unchanged, rolled back, a run that ended early, no record, no target; one failure fails the run and stops no other', async () => {
  const f = fixture();
  put(f.repo, { ...stack('blog', DOCS_COMPOSE), ...stack('wiki', DOCS_COMPOSE) });
  put(f.inv, { 'group_vars/platform.yml': record(undefined, 'wiki') });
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
    '- blog-staging: no record in staging; not deployed',
    '✗ docs-staging: failed: ansible-playbook exited 4: fatal: [b.example.com]: UNREACHABLE! ssh: connect to host b.example.com port 2222: Connection refused',
    "✗ shop-staging: rolled back: 'Bring the stack up and wait for health' failed (rc 1): General error: container shop-staging-web-1 is unhealthy",
    `✗ wiki-staging: its record in ${join(f.inv, 'group_vars/platform.yml')} names no plexus_deploy_target`,
  ]);
  assert.equal(runs(f.fake).length, 3, 'blog and wiki were deployed nowhere');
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
    'PLEXUS.md': '---\ntemplates: [repo-operations]\n---\n',
    ...stack('docs', DOCS_COMPOSE),
    ...stack('wiki', DOCS_COMPOSE),
    'inventory/host_vars/b.yml': record('ssh://deploy@b.example.com', 'docs', 'wiki'),
  });
  const err = await plx(['deploy', '-e', 'staging', '--inventory', join(ops, 'inventory'), '-C', ops], f.fake);
  assert.deepEqual(summary(err), ['✓ docs-staging: deployed', '✓ wiki-staging: deployed']);
  assert.equal(existsSync(join(f.fake, 'docker.log')), false);
});

test('without --environment the environment follows the branch; where it follows none, the verb says so', async () => {
  const f = fixture();
  const args = ['deploy', '--inventory', f.inv, '--commit', SHA, '-C', f.repo];
  await assert.rejects(
    plx(args, f.fake, { GITHUB_EVENT_NAME: 'pull_request', GITHUB_REF_NAME: '3/merge' }),
    UsageError,
  );
  assert.deepEqual(runs(f.fake), []);
  const err = await plx(args, f.fake, { GITHUB_EVENT_NAME: 'push', GITHUB_REF_NAME: 'develop' });
  assert.equal(runs(f.fake).length, 3);
  assert.equal(summary(err).length, 3);
});

test('plx deploy needs the inventory the records are read from', async () => {
  const f = fixture();
  await assert.rejects(
    plx(['deploy', '-e', 'staging', '-C', f.repo], f.fake),
    (e: unknown) => e instanceof UsageError && /--inventory/.test(e.message),
  );
  await assert.rejects(
    plx(['deploy', '-e', 'staging', '--inventory', join(f.root, 'nowhere'), '-C', f.repo], f.fake),
    (e: unknown) => e instanceof UsageError && /no inventory directory/.test(e.message),
  );
  assert.deepEqual(runs(f.fake), []);
});

test('a --commit that is not a full hash is one usage error naming it, before any stack is deployed', async () => {
  const f = fixture();
  await assert.rejects(
    plx(['deploy', '-e', 'staging', '--inventory', f.inv, '--commit', 'abc1234', '-C', f.repo], f.fake),
    (e: unknown) => e instanceof UsageError && /--commit.*full/.test(e.message),
  );
  assert.deepEqual(runs(f.fake), []);
});

test('a checkout without stacks deploys nothing and says so', async () => {
  const f = fixture();
  const bare = join(f.root, 'bare');
  put(bare, { 'PLEXUS.md': '---\nrepo: shop\n---\n' });
  const err = await plx(['deploy', '-e', 'staging', '--inventory', f.inv, '-C', bare], f.fake);
  assert.match(err, /no stack; nothing to deploy$/m);
  assert.deepEqual(runs(f.fake), []);
  assert.equal(process.exitCode, undefined);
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

// --- what refuses a run before any host is reached ------------------------------------------------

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

test('a repo whose stack/ its root marker does not name is refused, naming the key to set; with it the stack has the repo’s name', async () => {
  const f = fixture();
  const one = join(f.root, 'one');
  put(one, {
    'PLEXUS.md': '---\ntemplates: [repo-turbo]\n---\n',
    'apps/shop/Dockerfile': 'FROM scratch\n',
    'stack/PLEXUS.md': '---\nprofile: stateless\n---\n',
    'stack/compose.yaml': SHOP_COMPOSE,
  });
  const args = ['deploy', '-e', 'staging', '--inventory', f.inv, '--commit', SHA, '-C', one];
  await assert.rejects(
    plx(args, f.fake),
    (e: unknown) => e instanceof UsageError && /stack\//.test(e.message) && /`repo: <the repo’s name>`/.test(e.message),
  );
  assert.equal(existsSync(join(f.fake, 'ansible.log')), false);
  put(one, { 'PLEXUS.md': '---\ntemplates: [repo-turbo]\nrepo: shop\n---\n' });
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

/** A repo of the stacks docs and wiki, which have no app, and its inventory. */
function operations(f: Fixture): string[] {
  const ops = join(f.root, 'operations');
  put(ops, {
    ...stack('docs', DOCS_COMPOSE),
    ...stack('wiki', DOCS_COMPOSE),
    'inventory/host_vars/b.yml': record('ssh://deploy@b.example.com', 'docs', 'wiki'),
  });
  return ['deploy', '-e', 'staging', '--inventory', join(ops, 'inventory'), '-C', ops];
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
const handed = (call: string) => /-e stack_compose_file=(\S+)/.exec(call)?.[1] ?? '';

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
