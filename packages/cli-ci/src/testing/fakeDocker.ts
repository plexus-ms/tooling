// A fake builder and a fake forge's registry, for the tests that run plx-ci as
// a process: a `docker` on the PATH that answers the buildx commands plx-ci
// gives, keeps what the registry holds in a file of its directory, and records
// every call with the environment a build is given; and an `npx` whose Turbo
// prunes into the directory it is told, as `turbo prune --docker` lays it out.
// Not shipped (excluded in tsconfig).
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/** One call of the fake docker: its arguments, and the variables a build reads, where they were set. */
export interface Call {
  args: string[];
  env: Record<string, string>;
}

export interface FakeDocker {
  /** The directory to put first on the PATH. */
  bin: string;
  calls(): Call[];
  /** What the registry holds, reference → digest. */
  held(): Record<string, string>;
}

/** The variables of a build the tests look at. */
const SEEN = ['SOURCE_DATE_EPOCH', 'NEXT_SERVER_ACTIONS_ENCRYPTION_KEY'];

const DOCKER = `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const dir = path.dirname(fs.realpathSync(process.argv[1]));
const state = path.join(dir, 'state.json');
const s = JSON.parse(fs.readFileSync(state, 'utf8'));
const args = process.argv.slice(2);
const env = Object.fromEntries(${JSON.stringify(SEEN)}.filter((n) => n in process.env).map((n) => [n, process.env[n]]));
fs.appendFileSync(path.join(dir, 'calls.jsonl'), JSON.stringify({ args, env }) + '\\n');
const save = () => fs.writeFileSync(state, JSON.stringify(s));
const fail = (line) => { process.stderr.write(line + '\\n'); process.exit(1); };
const value = (flag) => args[args.indexOf(flag) + 1];
const [group, verb, sub] = args;
if (group !== 'buildx') fail('fake docker: no ' + args.join(' '));
if (verb === 'imagetools' && sub === 'inspect') {
  const ref = args.at(-1);
  if (s.refused) fail('ERROR: failed to authorize: unexpected status from GET request: 401 Unauthorized');
  if (!(ref in s.held)) fail('ERROR: ' + ref + ': not found');
  process.stdout.write(JSON.stringify({ mediaType: 'application/vnd.oci.image.manifest.v1+json', digest: s.held[ref], size: 476 }, null, 2) + '\\n');
} else if (verb === 'imagetools' && sub === 'create') {
  const from = args.at(-1);
  if (!(from in s.held)) fail('ERROR: ' + from + ': not found');
  s.held[value('--tag')] = s.held[from];
  save();
} else if (verb === 'inspect') {
  if (!s.builders.includes(args[2])) fail('ERROR: no builder ' + JSON.stringify(args[2]) + ' found');
} else if (verb === 'create') {
  s.builders.push(value('--name'));
  save();
  // Another process made it in between, as buildx answers then.
  if (s.raced) fail('ERROR: existing instance for ' + JSON.stringify(value('--name')) + ' but no append mode, specify the node name to make changes for existing instances');
} else if (verb === 'build') {
  if (!fs.existsSync(args[2])) fail('ERROR: no context ' + args[2]);
  args.forEach((a, i) => { if (args[i - 1] === '--tag') s.held[a] = 'sha256:built'; });
  fs.writeFileSync(value('--metadata-file'), JSON.stringify({ 'containerimage.digest': 'sha256:built' }));
  save();
} else fail('fake docker: no ' + args.join(' '));
`;

// npx --yes turbo@<version> prune <package> --docker --out-dir <out>: the lockfile beside full/ and json/.
const NPX = `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
if (!args.includes('prune')) { process.stderr.write('fake npx: no ' + args.join(' ') + '\\n'); process.exit(1); }
const out = args[args.indexOf('--out-dir') + 1];
for (const sub of ['full', 'json']) fs.mkdirSync(path.join(out, sub), { recursive: true });
fs.writeFileSync(path.join(out, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\\n');
`;

/**
 * The fakes in `dir`, with a registry that holds `holds` (each under its own digest) and the builders `builders`;
 * `raced` has another process make the builder a create names just before that create, which then fails.
 */
export function fakeDocker(
  dir: string,
  options: { holds?: string[]; builders?: string[]; refused?: boolean; raced?: boolean } = {},
): FakeDocker {
  const bin = join(dir, 'bin');
  mkdirSync(bin, { recursive: true });
  const held = Object.fromEntries((options.holds ?? []).map((ref, i) => [ref, `sha256:held${i}`]));
  writeFileSync(
    join(bin, 'state.json'),
    JSON.stringify({
      held,
      builders: options.builders ?? [],
      refused: options.refused ?? false,
      raced: options.raced ?? false,
    }),
  );
  for (const [name, script] of [
    ['docker', DOCKER],
    ['npx', NPX],
  ] as const) {
    writeFileSync(join(bin, name), script);
    chmodSync(join(bin, name), 0o755);
  }
  const callsFile = join(bin, 'calls.jsonl');
  return {
    bin,
    calls: () =>
      existsSync(callsFile)
        ? readFileSync(callsFile, 'utf8')
            .trim()
            .split('\n')
            .filter(Boolean)
            .map((line) => JSON.parse(line) as Call)
        : [],
    held: () => JSON.parse(readFileSync(join(bin, 'state.json'), 'utf8')).held,
  };
}
