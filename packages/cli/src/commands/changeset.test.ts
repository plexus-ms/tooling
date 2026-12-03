import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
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
import { after, test } from 'node:test';
import { buildProgram } from '../program.ts';
import { renderChangeset } from './changeset.ts';

test('renderChangeset lists the releases owed, or that none is', () => {
  const path = '.changeset/bot-tailwind-merge-3-x.md';
  assert.equal(
    renderChangeset({ path, releases: { '@x/std': 'patch', '@x/ui': 'major' }, changes: [], plan: [] }),
    `✓ ${path}\n  @x/std: patch\n  @x/ui: major`,
  );
  assert.equal(renderChangeset({ path, releases: {}, changes: [], plan: [] }), `✓ nothing owed; no ${path}`);
});

// `plx changeset --commit` through the program, on a bot's branch of a scratch package repo with a bare origin (real
// git): the commit is plx[bot]'s and is pushed, no hook runs, and nothing is committed where the branch's head holds
// the file as the verb plans it. No git configuration of the machine is read: the verb's own identity is the only one.
process.env.GIT_CONFIG_GLOBAL = '/dev/null';
process.env.GIT_CONFIG_NOSYSTEM = '1';

const dir = realpathSync(mkdtempSync(join(tmpdir(), 'plx-changeset-cli-')));
after(() => rmSync(dir, { recursive: true, force: true }));

const git = (repo: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.org', ...args], {
    cwd: repo,
    stdio: 'pipe',
  })
    .toString()
    .trim();

const put = (root: string, files: Record<string, string>) => {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
};

const lib = (yaml: string) =>
  JSON.stringify({ name: '@acme/my-lib', version: '1.0.0', dependencies: { yaml } }, null, 2);

const FILE = '.changeset/bot-yaml-3-x.md';
const OWED = "---\n'@acme/my-lib': patch\n---\n\nUpdate `yaml` from ^2.0.0 to ^3.0.0\n";

/** A package repo whose bot branch renovate/yaml-3.x bumps a runtime dependency, pushed to a bare origin; its checkout. */
function fixture(name: string): { repo: string; origin: string } {
  const origin = join(dir, `${name}.git`);
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin]);
  const repo = join(dir, name);
  mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'main');
  put(repo, {
    'pnpm-workspace.yaml': 'packages:\n  - "packages/*"\n',
    '.changeset/config.json': '{"ignore":[]}\n',
    'packages/my-lib/package.json': lib('^2.0.0'),
  });
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'born');
  git(repo, 'remote', 'add', 'origin', origin);
  git(repo, 'push', '-q', 'origin', 'main');
  git(repo, 'checkout', '-q', '-b', 'renovate/yaml-3.x');
  put(repo, { 'packages/my-lib/package.json': lib('^3.0.0') });
  git(repo, 'commit', '-q', '-am', 'bump yaml');
  git(repo, 'push', '-q', 'origin', 'HEAD');
  git(repo, 'fetch', '-q', 'origin');
  return { repo, origin };
}

/**
 * Hooks that refuse every commit and push, as a checkout's hk would run the repo's checks: in a hooks directory, and
 * as hooks of the git configuration, which is how hk installs them.
 */
function refusingHooks(repo: string): void {
  const hooks = join(dir, 'hooks');
  for (const hook of ['pre-commit', 'pre-push']) {
    put(hooks, { [hook]: '#!/bin/sh\necho "a hook ran" >&2\nexit 1\n' });
    chmodSync(join(hooks, hook), 0o755);
    git(repo, 'config', `hook.refuse-${hook}.command`, 'echo "a hook ran" >&2; exit 1');
    git(repo, 'config', `hook.refuse-${hook}.event`, hook);
  }
  git(repo, 'config', 'core.hooksPath', hooks);
}

/** Runs `plx` with `args`, returning what it printed and the exit code it asked for. */
async function plx(...args: string[]) {
  let stdout = '';
  const write = process.stdout.write;
  process.stdout.write = ((chunk: string | Uint8Array, ...rest: unknown[]) => {
    if (typeof chunk !== 'string') return (write as (...a: unknown[]) => boolean).call(process.stdout, chunk, ...rest);
    stdout += chunk;
    return true;
  }) as typeof process.stdout.write;
  let diagnostics = '';
  const stderr = process.stderr.write;
  process.stderr.write = ((chunk: string | Uint8Array) => {
    diagnostics += Buffer.from(chunk).toString();
    return true;
  }) as typeof process.stderr.write;
  process.exitCode = undefined;
  try {
    await buildProgram().parseAsync(args, { from: 'user' });
    return { stdout, stderr: diagnostics, code: process.exitCode ?? 0 };
  } finally {
    process.stdout.write = write;
    process.stderr.write = stderr;
    process.exitCode = undefined;
  }
}

const BRANCH = 'refs/heads/renovate/yaml-3.x';

test('changeset --commit commits the changeset as plx[bot], past the hooks, and pushes it to the bot’s branch', async () => {
  const { repo, origin } = fixture('commit');
  refusingHooks(repo);
  const before = git(origin, 'rev-parse', BRANCH);
  const { code, stderr } = await plx('changeset', '--commit', repo);
  assert.equal(code, 0, stderr);
  assert.doesNotMatch(stderr, /a hook ran/);
  const head = git(origin, 'rev-parse', BRANCH);
  assert.notEqual(head, before, 'pushed');
  assert.equal(git(repo, 'rev-parse', 'HEAD'), head, 'the pushed commit is the checkout’s');
  assert.equal(git(origin, 'rev-parse', `${head}^`), before, 'one commit on the bot’s');
  assert.equal(
    git(origin, 'log', '-1', '--format=%an <%ae>|%cn <%ce>|%s', head),
    'plx[bot] <plx-bot@users.noreply.github.com>|plx[bot] <plx-bot@users.noreply.github.com>|chore: the changeset the bump owes',
  );
  assert.equal(git(origin, 'show', `${head}:${FILE}`), OWED.trimEnd());
  assert.equal(git(origin, 'diff-tree', '--no-commit-id', '--name-only', '-r', head), FILE, 'the changeset alone');
  assert.equal(git(repo, 'status', '--porcelain'), '', 'nothing left behind');
});

test('changeset --commit run again commits and pushes nothing, the branch’s head holding the file as planned', async () => {
  const { repo, origin } = fixture('again');
  assert.equal((await plx('changeset', '--commit', repo)).code, 0);
  const head = git(origin, 'rev-parse', BRANCH);
  const { code, stderr } = await plx('changeset', '--commit', repo);
  assert.equal(code, 0, stderr);
  assert.equal(git(origin, 'rev-parse', BRANCH), head);
  assert.equal(git(repo, 'rev-parse', 'HEAD'), head);
  assert.doesNotMatch(stderr, /git .*(commit|push)/, 'neither narrated');
});

test('changeset --commit removes a committed changeset the branch no longer owes, and pushes that; owing none and holding none, nothing', async () => {
  const { repo, origin } = fixture('owed-no-more');
  assert.equal((await plx('changeset', '--commit', repo)).code, 0);
  // The bot rebased its branch onto a trunk that took the bump itself: the branch moves nothing any more.
  put(repo, { 'packages/my-lib/package.json': lib('^2.0.0') });
  git(repo, 'commit', '-q', '--no-verify', '-am', 'the bump, taken back');
  git(repo, 'push', '-q', 'origin', 'HEAD');
  const before = git(origin, 'rev-parse', BRANCH);
  assert.equal((await plx('changeset', '--commit', repo)).code, 0);
  const head = git(origin, 'rev-parse', BRANCH);
  assert.notEqual(head, before);
  assert.equal(git(origin, 'diff-tree', '--no-commit-id', '--name-status', '-r', head), `D\t${FILE}`);
  assert.equal((await plx('changeset', '--commit', repo)).code, 0);
  assert.equal(git(origin, 'rev-parse', BRANCH), head, 'nothing owed and nothing held');
});

test('changeset --commit commits the changeset’s path alone, and leaves what else is staged staged', async () => {
  const { repo, origin } = fixture('staged');
  put(repo, { 'notes.txt': 'a note of the checkout\n' });
  git(repo, 'add', 'notes.txt');
  assert.equal((await plx('changeset', '--commit', repo)).code, 0);
  const head = git(origin, 'rev-parse', BRANCH);
  assert.equal(git(origin, 'diff-tree', '--no-commit-id', '--name-only', '-r', head), FILE);
  assert.equal(git(repo, 'status', '--porcelain'), 'A  notes.txt');
});

test('changeset --commit on a detached head refuses in one line, before it writes anything', async () => {
  const { repo, origin } = fixture('detached');
  git(repo, 'checkout', '-q', '--detach');
  const head = git(repo, 'rev-parse', 'HEAD');
  await assert.rejects(plx('changeset', '--commit', repo), (error: Error) => {
    assert.match(error.message, /^[^\n]*detached[^\n]*$/);
    return true;
  });
  assert.equal(existsSync(join(repo, FILE)), false, 'nothing written');
  assert.equal(git(repo, 'rev-parse', 'HEAD'), head, 'nothing committed');
  assert.equal(git(origin, 'rev-parse', BRANCH), head, 'nothing pushed');
});

test('changeset --commit run again after a refused push pushes the commit the branch holds already', async () => {
  const { repo, origin } = fixture('refused');
  // The origin refuses every push once, as a forge does whose branch moved or whose rules say no.
  const hook = join(origin, 'hooks', 'pre-receive');
  put(origin, { 'hooks/pre-receive': '#!/bin/sh\necho "refused" >&2\nexit 1\n' });
  chmodSync(hook, 0o755);
  const before = git(origin, 'rev-parse', BRANCH);
  await assert.rejects(plx('changeset', '--commit', repo));
  assert.equal(git(origin, 'rev-parse', BRANCH), before, 'refused');
  const committed = git(repo, 'rev-parse', 'HEAD');
  assert.notEqual(committed, before, 'the commit stays in the checkout');
  rmSync(hook);
  const { code, stderr } = await plx('changeset', '--commit', repo);
  assert.equal(code, 0, stderr);
  assert.equal(git(origin, 'rev-parse', BRANCH), committed, 'pushed now');
  assert.equal(git(repo, 'rev-parse', 'HEAD'), committed, 'and not committed again');
});

test('changeset without --commit writes the file and commits nothing; with -n, it names the commit and the push and performs neither', async () => {
  const { repo, origin } = fixture('plain');
  const head = git(origin, 'rev-parse', BRANCH);
  const dry = await plx('-n', 'changeset', '--commit', repo);
  assert.equal(dry.code, 0, dry.stderr);
  assert.match(dry.stderr, /\[dry-run\] \$ .*git .*commit/);
  assert.match(dry.stderr, /\[dry-run\] \$ .*git .*push/);
  assert.equal(existsSync(join(repo, FILE)), false);
  assert.equal((await plx('changeset', repo)).code, 0);
  assert.equal(readFileSync(join(repo, FILE), 'utf8'), OWED);
  assert.equal(git(repo, 'rev-parse', 'HEAD'), head);
  assert.equal(git(origin, 'rev-parse', BRANCH), head);
});
