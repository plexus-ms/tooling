// A job of the forge for the tests of `plx-ci setup`, run as a process: plx-ci
// from source, with the files the forge gives a step (GITHUB_OUTPUT,
// GITHUB_ENV, RUNNER_TEMP) in a directory of the test's own, and fakes first
// on the PATH for every tool the command may start. Each fake records its call
// as one JSON line: the tool, its arguments, what it was fed, and which of the
// vault's and the overlay's variables it saw. Not shipped (excluded in
// tsconfig).
//
//   op        `op read <ref>` answers from `vault`, else fails as op does
//   curl      the forge's API, as curl answers with the config's `fail-with-body`
//             or `write-out`: a repository's installation, and a token for it,
//             or for every call the status `apiStatus`; a cache server's status
//             request, the status `cacheStatus`, or without one no connection,
//             as curl fails where nothing listens; any other download, a key;
//             with `realCurl`, curl itself
//   sudo      runs the rest of its arguments, its own options dropped
//   netbird   `up` and `down` succeed unless `netbirdFails`; `status` is connected
//   getent    every name resolves
//   ssh-agent, ssh-add, gpg, tee, apt-get    succeed
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const BIN = join(import.meta.dirname, '..', 'bin.ts');

/** The variables a fake reports having seen, by name; each a value or absent. */
const SEEN = ['OP_CONNECT_HOST', 'OP_CONNECT_TOKEN', 'OP_SERVICE_ACCOUNT_TOKEN', 'NB_SETUP_KEY', 'SSH_AUTH_SOCK'];

const FAKE = `#!/usr/bin/env node
const { appendFileSync, readFileSync } = require('node:fs');
const { basename } = require('node:path');
const tool = basename(process.argv[1]);
const args = process.argv.slice(2);
const input = ['ssh-add', 'gpg', 'tee'].includes(tool) || args.includes('-K') ? readFileSync(0, 'utf8') : undefined;
const seen = Object.fromEntries(${JSON.stringify(SEEN)}.filter((k) => process.env[k] !== undefined).map((k) => [k, process.env[k]]));
appendFileSync(process.env.FAKE_LOG, JSON.stringify({ tool, args, input, seen }) + '\\n');
const fail = (message) => { process.stderr.write(message + '\\n'); process.exit(1); };
switch (tool) {
  case 'op': {
    const vault = JSON.parse(readFileSync(process.env.FAKE_VAULT, 'utf8'));
    const ref = args[1];
    if (args[0] !== 'read' || !(ref in vault)) fail('[ERROR] could not read secret ' + ref);
    process.stdout.write(vault[ref] + '\\n');
    break;
  }
  case 'curl': {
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
    const failed = process.env.FAKE_API_STATUS;
    const [status, body] = failed
      ? [Number(failed), { message: failed === '401' ? 'A JSON web token could not be decoded' : 'Not Found', status: failed }]
      : url.endsWith('/installation')
        ? [200, { id: 42 }]
        : url.endsWith('/app/installations/42/access_tokens')
          ? [201, { token: 'ghs_operations', expires_at: '2026-12-02T05:00:00Z' }]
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
  case 'getent':
    process.stdout.write('100.64.0.9      ' + args[1] + '\\n');
    break;
}
`;

const TOOLS = ['op', 'curl', 'sudo', 'netbird', 'getent', 'ssh-agent', 'ssh-add', 'gpg', 'tee', 'apt-get'];

/** One call a fake recorded. */
export interface Call {
  tool: string;
  args: string[];
  input?: string;
  seen: Record<string, string>;
}

export interface Job {
  status: number | null;
  /** stdout and stderr together, in the order they were written. */
  log: string;
  /** What the step handed later steps, by name. */
  output: Record<string, string>;
  /** What the step put into the job's environment, by name. */
  env: Record<string, string>;
  calls: Call[];
  /** The job's RUNNER_TEMP. */
  temp: string;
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
 * `env` beside the forge's own variables and `vault` as what `op` can read.
 */
export function runJob(
  args: string[],
  options: {
    env?: Record<string, string>;
    vault?: Record<string, string>;
    netbirdFails?: boolean;
    apiStatus?: number;
    cacheStatus?: number;
    realCurl?: boolean;
  } = {},
): Job {
  const dir = mkdtempSync(join(tmpdir(), 'plx-ci-setup-'));
  const bin = join(dir, 'bin');
  const temp = join(dir, 'temp');
  mkdirSync(bin);
  mkdirSync(temp);
  for (const tool of TOOLS.filter((t) => !(options.realCurl && t === 'curl'))) {
    writeFileSync(join(bin, tool), FAKE);
    chmodSync(join(bin, tool), 0o755);
  }
  const vault = join(dir, 'vault.json');
  writeFileSync(vault, JSON.stringify(options.vault ?? {}));
  const logPath = join(dir, 'log');
  const fd = openSync(logPath, 'w');
  const run = spawnSync(process.execPath, [BIN, 'setup', ...args], {
    stdio: ['ignore', fd, fd],
    timeout: 60_000,
    env: {
      PATH: `${bin}:${process.env.PATH}`,
      HOME: dir,
      GITHUB_ACTIONS: 'true',
      GITHUB_REPOSITORY: 'acme/web',
      GITHUB_REPOSITORY_OWNER: 'acme',
      GITHUB_ACTOR: 'octocat',
      GITHUB_RUN_ID: '41',
      GITHUB_TOKEN: 'ghs_job',
      GITHUB_OUTPUT: join(dir, 'output'),
      GITHUB_ENV: join(dir, 'env'),
      RUNNER_TEMP: temp,
      FAKE_LOG: join(dir, 'calls'),
      FAKE_VAULT: vault,
      ...(options.netbirdFails ? { FAKE_NETBIRD_FAILS: '1' } : {}),
      ...(options.apiStatus ? { FAKE_API_STATUS: String(options.apiStatus) } : {}),
      ...(options.cacheStatus ? { FAKE_CACHE_STATUS: String(options.cacheStatus) } : {}),
      ...options.env,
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
    calls,
    temp,
  };
}
