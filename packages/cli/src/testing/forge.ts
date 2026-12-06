// A scratch forge for the tests of `plx promote` and `plx release`: a bare repository as origin, a checkout of it
// whose root marker declares two environments, `plx` run through the program with its output captured, and a
// stand-in for `gh` on the PATH that records what it was asked and creates nothing. Not shipped (excluded in
// tsconfig). No git configuration of the machine is read: the identity given here is the only one.
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after } from 'node:test';
import { buildProgram } from '../program.ts';

process.env.GIT_CONFIG_GLOBAL = '/dev/null';
process.env.GIT_CONFIG_NOSYSTEM = '1';

export const dir = realpathSync(mkdtempSync(join(tmpdir(), 'plx-forge-')));
after(() => rmSync(dir, { recursive: true, force: true }));

export const git = (repo: string, ...args: string[]): string =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.org', ...args], { cwd: repo, stdio: 'pipe' })
    .toString()
    .trim();

/** The declaration of the checkout's root marker: `staging` from `main`, and `production` from `staging`. */
export const MARKER = `---
environments:
  staging:
    promotes_from: main
    auto_promote: true
  production:
    promotes_from: staging
---

The repo.
`;

/** Commit `file` with `text` in the checkout, on its current branch, as the one commit `subject`. */
export function commit(repo: string, subject: string, file = 'notes.txt'): string {
  writeFileSync(join(repo, file), `${subject}\n`);
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', subject);
  return git(repo, 'rev-parse', 'HEAD');
}

/** A bare origin and a checkout of it on `main` with one commit, which is pushed. */
export function fixture(name: string, marker = MARKER): { repo: string; origin: string } {
  ghReleased();
  const origin = join(dir, `${name}.git`);
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin]);
  const repo = join(dir, name);
  mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'main');
  writeFileSync(join(repo, 'PLEXUS.md'), marker);
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'born');
  git(repo, 'remote', 'add', 'origin', origin);
  git(repo, 'push', '-q', 'origin', 'main');
  return { repo, origin };
}

/** Every ref of the remote, as `<name> <sha>` lines. */
export const refs = (origin: string): string[] =>
  git(origin, 'for-each-ref', '--format=%(refname) %(objectname)').split('\n').filter(Boolean);

/** What a checkout shows of itself: its branch, its head, its branches, its tags and its status. */
export const snapshot = (repo: string): string[] => [
  git(repo, 'rev-parse', '--abbrev-ref', 'HEAD'),
  git(repo, 'rev-parse', 'HEAD'),
  git(repo, 'for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads'),
  git(repo, 'status', '--porcelain'),
];

const GH = `#!/bin/sh
for a in "$@"; do printf '%s\\037' "$a" >> "$FAKE_GH_LOG"; done
printf '\\036' >> "$FAKE_GH_LOG"
case "$1 $2" in
  "repo view") [ -z "$FAKE_GH_NOREPO" ] || { echo "none of the git remotes point to a known GitHub host" >&2; exit 1; } ;;
  "auth status") [ -z "$FAKE_GH_LOGGED_OUT" ] || { echo "not logged in" >&2; exit 1; } ;;
  "release view")
    [ -z "$FAKE_GH_VIEW_FAIL" ] || { echo "error connecting to api.github.com" >&2; exit 1; }
    grep -qx "$3" "$FAKE_GH_LOG.releases" 2>/dev/null || { echo "release not found" >&2; exit 1; } ;;
  "release create")
    case " $* " in *" --notes-file - "*) cat > "$FAKE_GH_LOG.stdin" ;; esac
    [ -z "$FAKE_GH_REFUSE" ] || { echo "refused" >&2; exit 1; }
    echo "$3" >> "$FAKE_GH_LOG.releases"
    echo "https://example.com/acme/shop/releases/tag/$3" ;;
esac
`;

const bin = join(dir, 'bin');
mkdirSync(bin);
writeFileSync(join(bin, 'gh'), GH);
chmodSync(join(bin, 'gh'), 0o755);
const log = join(dir, 'gh.log');
process.env.FAKE_GH_LOG = log;
process.env.PATH = `${bin}:${process.env.PATH}`;

/** What the stand-in `gh` was asked since the last call to this: the arguments of each call. */
export function ghCalls(): string[][] {
  let text = '';
  try {
    text = readFileSync(log, 'utf8');
  } catch {}
  writeFileSync(log, '');
  return text
    .split('\x1e')
    .filter(Boolean)
    .map((call) => call.split('\x1f').slice(0, -1));
}

/** The releases the stand-in `gh` holds: exactly `tags`. */
export function ghReleased(...tags: string[]): void {
  writeFileSync(`${log}.releases`, tags.map((t) => `${t}\n`).join(''));
}

/** What the stand-in `gh` read on its standard input in the last `release create` that asked for it. */
export function ghStdin(): string {
  try {
    return readFileSync(`${log}.stdin`, 'utf8');
  } catch {
    return '';
  }
}

/** Runs `plx` with `args`, returning what it printed and the exit code it asked for; a refusal rejects, as bin.ts catches it. */
export async function plx(...args: string[]): Promise<{ stdout: string; stderr: string; code: number }> {
  let stdout = '';
  const write = process.stdout.write;
  process.stdout.write = ((chunk: string | Uint8Array, ...rest: unknown[]) => {
    if (typeof chunk !== 'string') return (write as (...a: unknown[]) => boolean).call(process.stdout, chunk, ...rest);
    stdout += chunk;
    return true;
  }) as typeof process.stdout.write;
  let stderr = '';
  const err = process.stderr.write;
  process.stderr.write = ((chunk: string | Uint8Array) => {
    stderr += Buffer.from(chunk).toString();
    return true;
  }) as typeof process.stderr.write;
  process.exitCode = undefined;
  try {
    const program = buildProgram().exitOverride();
    for (const command of program.commands) command.exitOverride();
    await program.parseAsync(args, { from: 'user' });
    return { stdout, stderr, code: process.exitCode ?? 0 };
  } finally {
    process.stdout.write = write;
    process.stderr.write = err;
    process.exitCode = undefined;
  }
}

/** The tags of the remote, as `<name> <sha>` lines. */
export const tags = (origin: string): string[] =>
  git(origin, 'for-each-ref', '--format=%(refname:short) %(objectname)', 'refs/tags').split('\n').filter(Boolean);

/** Tag `ref` (the checkout's HEAD by default) in the checkout, lightweight, and push the tag. */
export function tag(repo: string, name: string, ref = 'HEAD'): void {
  git(repo, 'tag', name, ref);
  git(repo, 'push', '-q', 'origin', `refs/tags/${name}`);
}
