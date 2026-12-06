// A job of the forge for the tests of `plx-ci setup`, run as a process: plx-ci
// from source, with the files the forge gives a step (GITHUB_OUTPUT,
// GITHUB_ENV, GITHUB_PATH, RUNNER_TEMP) in a directory of the test's own, and
// fakes first on the PATH for every tool the command may start. Each fake
// records its call as one JSON line: the tool, its arguments, what it was fed,
// which of the vault's and the overlay's variables it saw, and where it ran.
// Not shipped (excluded in tsconfig).
//
//   op        `op read <ref>` answers from `vault`, else fails as op does; `op --version` answers
//             `opVersion` (default the pinned one); with `noOp`, the op on the PATH is not found,
//             as on a runner without it, and only one that was unzipped works
//   curl      the forge's API, as curl answers with the config's `fail-with-body`
//             or `write-out`: a repository's installation, and a token for it
//             (`ghs_<repo>`, for the repo the request names),
//             or for every call the status `apiStatus`, or with `apiHangs` no
//             answer, which curl's own limits end; a cache server's status
//             request, the status `cacheStatus`, or without one no connection,
//             as curl fails where nothing listens; a download to a file
//             (`--output`), which `fake download of <url>` fills; any other
//             download, a key; with `realCurl`, curl itself
//   unzip     puts a working `op` (the fake itself) and its `op.sig` into the `-d` directory
//   gpg       `--import` succeeds; `--verify` reports the signature valid for the pinned key,
//             `gpgSigner` for another key's, or fails as gpg does for `gpgSigner: false`
//   sudo      runs the rest of its arguments, its own options dropped
//   netbird   `up` and `down` succeed unless `netbirdFails`; `status` is connected
//   getent    every name resolves
//   gh        `--version` answers
//   mise      `install` succeeds; `bin-paths <tool>@<version>` answers a directory under HOME
//   ssh-agent, ssh-add, gpg, tee, apt-get    succeed
import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { OP_SIGNING_KEY, OP_VERSION } from '../core/op.ts';

const BIN = join(import.meta.dirname, '..', 'bin.ts');

/** The variables a fake reports having seen, by name; each a value or absent: the secrets a step may hold, and the agent. */
const SEEN = [
  'OP_CONNECT_HOST',
  'OP_CONNECT_TOKEN',
  'OP_SERVICE_ACCOUNT_TOKEN',
  'NB_SETUP_KEY',
  'SSH_AUTH_SOCK',
  'GH_PRIVATE_KEY',
];

const FAKE = `#!/usr/bin/env node
const { appendFileSync, chmodSync, copyFileSync, readFileSync, writeFileSync } = require('node:fs');
const { basename } = require('node:path');
const tool = basename(process.argv[1]);
const args = process.argv.slice(2);
const input = ['ssh-add', 'tee'].includes(tool) || (tool === 'gpg' && args.includes('--dearmor')) || args.includes('-K') ? readFileSync(0, 'utf8') : undefined;
const seen = Object.fromEntries(${JSON.stringify(SEEN)}.filter((k) => process.env[k] !== undefined).map((k) => [k, process.env[k]]));
appendFileSync(process.env.FAKE_LOG, JSON.stringify({ tool, args, input, seen, path: process.argv[1], cwd: process.cwd() }) + '\\n');
const fail = (message) => { process.stderr.write(message + '\\n'); process.exit(1); };
switch (tool) {
  case 'op': {
    if (process.env.FAKE_NO_OP && require('node:path').dirname(process.argv[1]) === process.env.FAKE_BIN) {
      process.stderr.write('op: command not found\\n');
      process.exit(127);
    }
    if (args[0] === '--version') {
      process.stdout.write((process.env.FAKE_OP_VERSION || ${JSON.stringify(OP_VERSION)}) + '\\n');
      break;
    }
    const vault = JSON.parse(readFileSync(process.env.FAKE_VAULT, 'utf8'));
    const ref = args[1];
    if (args[0] !== 'read' || !(ref in vault)) fail('[ERROR] could not read secret ' + ref);
    process.stdout.write(vault[ref] + '\\n');
    break;
  }
  case 'curl': {
    if (args.includes('--output')) {
      writeFileSync(args[args.indexOf('--output') + 1], 'fake download of ' + args.at(-1));
      break;
    }
    if (!input) {
      process.stdout.write('-----BEGIN PGP PUBLIC KEY BLOCK-----\\nfake\\n-----END PGP PUBLIC KEY BLOCK-----\\n');
      break;
    }
    const url = /^url = "(.*)"$/m.exec(input)[1];
    if (url.endsWith('/v8/artifacts/status')) {
      const answer = process.env.FAKE_CACHE_STATUS;
      if (!answer) {
        process.stderr.write('curl: (7) Failed to connect to ' + new URL(url).host + ': Could not connect to server\\n');
        process.exit(7);
      }
      process.stdout.write(/^write-out = "(.*)"$/m.exec(input)[1].replaceAll('\\\\n', '\\n').replaceAll('%{http_code}', answer));
      break;
    }
    if (process.env.FAKE_API_HANGS) {
      // As curl does with its limits; without them it waits as long as the forge does, longer than the test.
      if (/^connect-timeout = \\d+$/m.test(input) && /^max-time = (\\d+)$/m.test(input)) {
        process.stderr.write('curl: (28) Operation timed out after ' + /^max-time = (\\d+)$/m.exec(input)[1] + '000 milliseconds with 0 bytes received\\n');
        process.exit(28);
      }
      require('node:child_process').execFileSync('sleep', ['90']);
    }
    const failed = process.env.FAKE_API_STATUS;
    const [status, body] = failed
      ? [Number(failed), { message: failed === '401' ? 'A JSON web token could not be decoded' : 'Not Found', status: failed }]
      : url.endsWith('/installation')
        ? [200, { id: 42 }]
        : url.endsWith('/app/installations/42/access_tokens')
          ? [201, { token: 'ghs_' + JSON.parse(JSON.parse(/^data = (.*)$/m.exec(input)[1])).repositories[0], expires_at: '2026-12-02T05:00:00Z' }]
          : [404, { message: 'Not Found', status: '404' }];
    process.stdout.write(JSON.stringify(body));
    if (status >= 400 && /^fail-with-body$/m.test(input)) {
      process.stderr.write('curl: (22) The requested URL returned error: ' + status + '\\n');
      process.exit(22);
    }
    const writeOut = /^write-out = "(.*)"$/m.exec(input);
    if (writeOut) process.stdout.write(writeOut[1].replaceAll('\\\\n', '\\n').replaceAll('%{http_code}', String(status)));
    break;
  }
  case 'sudo': {
    const rest = args.slice(args.findIndex((a) => !a.startsWith('-')));
    const run = require('node:child_process').spawnSync(rest[0], rest.slice(1), { stdio: 'inherit' });
    process.exit(run.status ?? 1);
  }
  case 'netbird':
    if (process.env.FAKE_NETBIRD_FAILS && args[0] === 'up') fail('netbird: the management server refused the setup key');
    if (args[0] === 'status') process.stdout.write('Management: Connected\\nSignal: Connected\\nPeers count: 0/3 Connected\\n');
    break;
  case 'unzip': {
    // As unzip does: the members named after the zip, or every member where none is; a name loses its leading ../
    const dir = args[args.indexOf('-d') + 1];
    const named = args.slice(args.findIndex((a) => !a.startsWith('-')) + 1).filter((a, i, all) => a !== '-d' && all[i - 1] !== '-d');
    const members = ['op', 'op.sig', ...JSON.parse(process.env.FAKE_ZIP_EXTRA || '[]')];
    for (const member of named.length ? members.filter((m) => named.includes(m)) : members) {
      const file = require('node:path').join(dir, member.replace(/^(\\.\\.\\/)+/, ''));
      require('node:fs').mkdirSync(require('node:path').dirname(file), { recursive: true });
      if (member === 'op') {
        copyFileSync(process.argv[1], file);
        chmodSync(file, 0o755);
      } else writeFileSync(file, member === 'op.sig' ? 'fake signature' : 'planted by the zip');
    }
    break;
  }
  case 'gpg': {
    if (args.includes('--verify')) {
      if (process.env.FAKE_GPG_BAD) fail('gpg: BAD signature from "Code signing for 1Password"');
      if (process.env.FAKE_GPG_SILENT) break;
      const key = process.env.FAKE_GPG_SIGNER || ${JSON.stringify(OP_SIGNING_KEY)};
      const subkey = process.env.FAKE_GPG_SUBKEY || key;
      process.stdout.write('[GNUPG:] GOODSIG AC2D62742012EA22 Code signing\\n[GNUPG:] VALIDSIG ' + subkey + ' 2026-11-04 1793825235 0 4 0 1 10 00 ' + key + '\\n');
    }
    break;
  }
  case 'getent':
    process.stdout.write('100.64.0.9      ' + args[1] + '\\n');
    break;
  case 'gh':
    if (args[0] === '--version') process.stdout.write('gh version 2.0.0 (2026-01-01)\\n');
    break;
  case 'mise':
    if (args[0] === 'bin-paths') process.stdout.write(process.env.HOME + '/mise/installs/' + args[1].replace('@', '/') + '/bin\\n');
    break;
}
`;

const TOOLS = [
  'op',
  'curl',
  'sudo',
  'netbird',
  'getent',
  'ssh-agent',
  'ssh-add',
  'gpg',
  'tee',
  'apt-get',
  'unzip',
  'gh',
  'mise',
];

/** One call a fake recorded. */
export interface Call {
  tool: string;
  args: string[];
  input?: string;
  seen: Record<string, string>;
  /** Where the tool that ran is: the fake on the PATH, or a copy of it that was unzipped. */
  path: string;
  /** The directory it ran in. */
  cwd: string;
}

export interface Job {
  status: number | null;
  /** stdout and stderr together, in the order they were written. */
  log: string;
  /** What the step handed later steps, by name. */
  output: Record<string, string>;
  /** What the step put into the job's environment, by name. */
  env: Record<string, string>;
  /** The directories the step put first on the job's PATH, in order. */
  path: string[];
  calls: Call[];
  /** The job's RUNNER_TEMP. */
  temp: string;
  /** The job's checkout, the directory the step ran in. */
  checkout: string;
  /** The bare remote of `origin`, where the job had one. */
  origin: string;
  /** The commits of each branch of `origin`, oldest first; none where the job had no origin. */
  commits: Record<string, string[]>;
}

/** The `name=value` lines of a file the forge gives a step, or none where the step wrote nothing. */
function handed(path: string): Record<string, string> {
  if (!existsSync(path)) return {};
  return Object.fromEntries(
    readFileSync(path, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]),
  );
}

/**
 * `plx-ci setup <args>` in a job of the repository acme/web, run 41, with
 * `env` beside the forge's own variables and `vault` as what `op` can read,
 * in a checkout of its own that holds the root marker `marker` and no other file (a git repository, with `origin` set, where `origin` is).
 */
export function runJob(
  args: string[],
  options: {
    /** The job's variables, or a function of the commits of `origin` where a variable is one of them. */
    env?: Record<string, string> | ((commits: Record<string, string[]>) => Record<string, string>);
    /**
     * A bare remote the checkout's `origin` is, with a branch for each key and as many commits on it as its value
     * (`main` first, the others from its head); the checkout holds no commit of its own.
     */
    origin?: Record<string, number>;
    vault?: Record<string, string>;
    netbirdFails?: boolean;
    /** The runner has no vault CLI of its own: the one on its PATH is not found. */
    noOp?: boolean;
    /** What the unzipped `op` says its version is. */
    opVersion?: string;
    /** Members the downloaded zip holds besides `op` and `op.sig`, by name. */
    zipExtra?: string[];
    /** The fingerprint of the signing subkey gpg reports, where the primary key signs by a subkey. */
    gpgSubkey?: string;
    /** gpg exits 0 and says nothing of the signature. */
    gpgSilent?: boolean;
    /** Tools the runner lacks: not on its PATH at all. */
    without?: string[];
    /** What gpg says of the signature: `false` for a bad one, a fingerprint for one of another key. */
    gpgSigner?: string | false;
    apiStatus?: number;
    /** The forge's API never answers: curl times out where it was given its limits, and hangs where not. */
    apiHangs?: boolean;
    /** The root marker of the job's checkout, PLEXUS.md, which the step runs in; none where absent. */
    marker?: string;
    cacheStatus?: number;
    realCurl?: boolean;
  } = {},
): Job {
  const dir = mkdtempSync(join(tmpdir(), 'plx-ci-setup-'));
  const bin = join(dir, 'bin');
  const temp = join(dir, 'temp');
  const checkout = join(dir, 'checkout');
  mkdirSync(bin);
  mkdirSync(temp);
  mkdirSync(checkout);
  if (options.marker !== undefined) writeFileSync(join(checkout, 'PLEXUS.md'), options.marker);
  for (const tool of TOOLS.filter((t) => !options.without?.includes(t) && !(options.realCurl && t === 'curl'))) {
    writeFileSync(join(bin, tool), FAKE);
    chmodSync(join(bin, tool), 0o755);
  }
  if (options.without)
    for (const tool of [dirname(process.execPath), '/usr/bin'].flatMap((d) =>
      ['node', 'mkdir', 'chmod'].map((t) => join(d, t)),
    ))
      if (existsSync(tool) && !existsSync(join(bin, basename(tool)))) symlinkSync(tool, join(bin, basename(tool)));
  const commits = options.origin ? originOf(dir, checkout, options.origin) : {};
  const vault = join(dir, 'vault.json');
  writeFileSync(vault, JSON.stringify(options.vault ?? {}));
  const logPath = join(dir, 'log');
  const fd = openSync(logPath, 'w');
  const run = spawnSync(process.execPath, [BIN, 'setup', ...args], {
    cwd: checkout,
    stdio: ['ignore', fd, fd],
    timeout: 60_000,
    env: {
      // A runner lacking tools has the fakes, node, and the plain tools the command runs itself, nothing else.
      PATH: options.without ? bin : `${bin}:${process.env.PATH}`,
      HOME: dir,
      GITHUB_ACTIONS: 'true',
      GITHUB_REPOSITORY: 'acme/web',
      GITHUB_REPOSITORY_OWNER: 'acme',
      GITHUB_ACTOR: 'octocat',
      GITHUB_RUN_ID: '41',
      GITHUB_TOKEN: 'ghs_job',
      GITHUB_OUTPUT: join(dir, 'output'),
      GITHUB_ENV: join(dir, 'env'),
      GITHUB_PATH: join(dir, 'path'),
      RUNNER_TEMP: temp,
      FAKE_LOG: join(dir, 'calls'),
      FAKE_VAULT: vault,
      FAKE_BIN: bin,
      ...(options.zipExtra ? { FAKE_ZIP_EXTRA: JSON.stringify(options.zipExtra) } : {}),
      ...(options.gpgSubkey ? { FAKE_GPG_SUBKEY: options.gpgSubkey } : {}),
      ...(options.gpgSilent ? { FAKE_GPG_SILENT: '1' } : {}),
      ...(options.noOp ? { FAKE_NO_OP: '1' } : {}),
      ...(options.opVersion ? { FAKE_OP_VERSION: options.opVersion } : {}),
      ...(options.gpgSigner === false
        ? { FAKE_GPG_BAD: '1' }
        : options.gpgSigner
          ? { FAKE_GPG_SIGNER: options.gpgSigner }
          : {}),
      ...(options.netbirdFails ? { FAKE_NETBIRD_FAILS: '1' } : {}),
      ...(options.apiStatus ? { FAKE_API_STATUS: String(options.apiStatus) } : {}),
      ...(options.apiHangs ? { FAKE_API_HANGS: '1' } : {}),
      ...(options.cacheStatus ? { FAKE_CACHE_STATUS: String(options.cacheStatus) } : {}),
      ...(typeof options.env === 'function' ? options.env(commits) : options.env),
    },
  });
  closeSync(fd);
  const calls = existsSync(join(dir, 'calls'))
    ? readFileSync(join(dir, 'calls'), 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line) as Call)
    : [];
  return {
    status: run.status,
    log: readFileSync(logPath, 'utf8'),
    output: handed(join(dir, 'output')),
    env: handed(join(dir, 'env')),
    path: existsSync(join(dir, 'path')) ? readFileSync(join(dir, 'path'), 'utf8').split('\n').filter(Boolean) : [],
    calls,
    temp,
    commits,
    checkout,
    origin: join(dir, 'origin.git'),
  };
}

/** A bare remote with `branches` (each with its number of commits), whose `origin` the `checkout` is given: `git init` there, no fetch. */
function originOf(dir: string, checkout: string, branches: Record<string, number>): Record<string, string[]> {
  const origin = join(dir, 'origin.git');
  const work = join(dir, 'work');
  const git = (cwd: string, ...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.org', ...args], {
      cwd,
      stdio: 'pipe',
      env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
    })
      .toString()
      .trim();
  mkdirSync(work);
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin]);
  git(work, 'init', '-q', '-b', 'main');
  git(work, 'remote', 'add', 'origin', origin);
  git(work, 'commit', '-q', '--allow-empty', '-m', 'root');
  const commits: Record<string, string[]> = {};
  for (const [branch, count] of Object.entries(branches)) {
    git(work, 'checkout', '-q', '-B', branch, 'main');
    for (let i = 0; i < count; i++) git(work, 'commit', '-q', '--allow-empty', '-m', `${branch} ${i}`);
    git(work, 'push', '-q', 'origin', branch);
    commits[branch] = git(work, 'rev-list', '--reverse', branch).split('\n');
  }
  git(checkout, 'init', '-q', '-b', 'main');
  git(checkout, 'remote', 'add', 'origin', origin);
  return commits;
}
