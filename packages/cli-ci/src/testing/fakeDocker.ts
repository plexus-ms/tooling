// A fake builder and a fake forge's registry, for the tests that run plx-ci as
// a process: a `docker` on the PATH that answers the buildx commands plx-ci
// gives, and a `crane` that answers `crane mutate`, both keeping what the
// registry holds in a file of their directory, each image's config by its
// digest, and recording every call with the environment a build is given; and
// a `turbo` (fakeTurbo, also alone) whose dry run of `build` answers, for each
// package a filter names, the hash it is given, as `turbo run build
// --dry=json` lays it out, and records each call with the variables a dry run
// reads. Not shipped (excluded in tsconfig).
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/** One call of the fake docker, crane or turbo: the tool, its arguments, and the variables the tests look at, where set. */
export interface Call {
  tool: 'docker' | 'crane' | 'turbo';
  args: string[];
  env: Record<string, string>;
}

/** An image's config as the registry holds it, the part of it a test looks at. */
export interface Config {
  Env: string[];
  Labels: Record<string, string>;
}

/** An image the registry holds before the run: under `ref`, with `env` and `labels` in its config. */
export interface Held {
  ref: string;
  env?: Record<string, string>;
  labels?: Record<string, string>;
}

export interface FakeTurbo {
  /** The directory to put first on the PATH. */
  bin: string;
  /** The calls of the fake turbo, with the variables of SEEN_BY_TURBO, and every PLEXUS_ one, that were set. */
  dryRuns(): Call[];
}

export interface FakeDocker extends FakeTurbo {
  /** The calls of the fake docker and crane, in their order. */
  calls(): Call[];
  /** What the registry holds, reference → digest. */
  held(): Record<string, string>;
  /** The config of the image the registry holds under `ref`. */
  config(ref: string): Config | undefined;
}

/** The variables of a build the tests look at. */
const SEEN = ['SOURCE_DATE_EPOCH'];

/** The variables of a dry run the tests look at: one a build's hash reads, and Turbo's remote cache. */
const SEEN_BY_TURBO = ['PLX_PLATFORM', 'TURBO_API', 'TURBO_TEAM', 'TURBO_TEAMID', 'TURBO_TOKEN', 'TURBO_CACHE'];

/**
 * What docker and crane share: the state, the record of the call, and how to fail. `version` is answered first and
 * not recorded: it asks whether the tool runs, and touches no registry.
 */
const preamble = (tool: string) => `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const dir = path.dirname(fs.realpathSync(process.argv[1]));
const state = path.join(dir, 'state.json');
const s = JSON.parse(fs.readFileSync(state, 'utf8'));
const args = process.argv.slice(2);
if (args[0] === 'version' && s.${tool}Missing) { process.stderr.write('${tool}: command not found\\n'); process.exit(127); }
if (args[0] === 'version') { process.stdout.write('fake\\n'); process.exit(0); }
const env = Object.fromEntries(${JSON.stringify(SEEN)}.filter((n) => n in process.env).map((n) => [n, process.env[n]]));
fs.appendFileSync(path.join(dir, 'calls.jsonl'), JSON.stringify({ tool: '${tool}', args, env }) + '\\n');
const save = () => fs.writeFileSync(state, JSON.stringify(s));
const fail = (line) => { process.stderr.write(line + '\\n'); process.exit(1); };
const value = (flag) => args[args.indexOf(flag) + 1];
const values = (flag) => args.filter((_, i) => args[i - 1] === flag);
`;

const DOCKER = `${preamble('docker')}
const [group, verb, sub] = args;
if (group !== 'buildx') fail('fake docker: no ' + args.join(' '));
if (verb === 'imagetools' && sub === 'inspect') {
  const ref = args.at(-1);
  if (s.fails) fail(s.fails);
  if (!(ref in s.held)) fail('ERROR: ' + ref + ': not found');
  const digest = s.held[ref];
  const answer = value('--format') === '{{json .Image}}'
    ? { architecture: 'amd64', os: 'linux', config: s.configs[digest] }
    : { mediaType: 'application/vnd.oci.image.manifest.v1+json', digest, size: 476 };
  process.stdout.write(JSON.stringify(answer, null, 2) + '\\n');
} else if (verb === 'imagetools' && sub === 'create') {
  const from = args.at(-1);
  if (!(from in s.held)) fail('ERROR: ' + from + ': not found');
  for (const tag of values('--tag')) s.held[tag] = s.held[from];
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
  for (const tag of values('--tag')) s.held[tag] = 'sha256:built';
  s.configs['sha256:built'] = { Env: ['PATH=/usr/bin'], Labels: {} };
  fs.writeFileSync(value('--metadata-file'), JSON.stringify({ 'containerimage.digest': 'sha256:built' }));
  save();
} else fail('fake docker: no ' + args.join(' '));
`;

// crane mutate <base> [--env K=V]... [--label K=V]... --tag <ref>: a new config, the base's with the values set, under a
// digest of its own; printed as crane prints it, the new image by digest.
const CRANE = `${preamble('crane')}
if (args[0] !== 'mutate') fail('fake crane: no ' + args.join(' '));
const base = args[1];
if (!(base in s.held)) fail('Error: fetching image ' + base + ': MANIFEST_UNKNOWN: manifest unknown');
const from = s.configs[s.held[base]] ?? { Env: [], Labels: {} };
const Env = [...from.Env];
for (const pair of values('--env')) {
  const at = Env.findIndex((e) => e.split('=')[0] === pair.split('=')[0]);
  if (at < 0) Env.push(pair); else Env[at] = pair;
}
const Labels = { ...from.Labels };
for (const pair of values('--label')) Labels[pair.slice(0, pair.indexOf('='))] = pair.slice(pair.indexOf('=') + 1);
const digest = 'sha256:mutated' + Object.keys(s.configs).length;
s.configs[digest] = { Env, Labels };
const to = value('--tag');
s.held[to] = digest;
save();
process.stdout.write(to.slice(0, to.lastIndexOf(':')) + '@' + digest + '\\n');
`;

// turbo run build --dry=json --filter=<package>...: one task per package, with the hash hashes.json gives it.
const TURBO = `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const dir = path.dirname(fs.realpathSync(process.argv[1]));
const hashes = JSON.parse(fs.readFileSync(path.join(dir, 'hashes.json'), 'utf8'));
const args = process.argv.slice(2);
const seen = (n) => ${JSON.stringify(SEEN_BY_TURBO)}.includes(n) || n.startsWith('PLEXUS_');
const env = Object.fromEntries(Object.keys(process.env).filter(seen).sort().map((n) => [n, process.env[n]]));
fs.appendFileSync(path.join(dir, 'turbo.jsonl'), JSON.stringify({ tool: 'turbo', args, env }) + '\\n');
const fail = (line) => { process.stderr.write(line + '\\n'); process.exit(1); };
if (args[0] !== 'run' || args[1] !== 'build' || !args.includes('--dry=json')) fail('fake turbo: no ' + args.join(' '));
const tasks = args.filter((a) => a.startsWith('--filter=')).map((a) => a.slice('--filter='.length)).map((name) => {
  if (!(name in hashes)) fail('  x No package found with name \\'' + name + '\\' in workspace');
  return { taskId: name + '#build', task: 'build', package: name, hash: hashes[name] };
});
process.stdout.write(JSON.stringify({ id: 'dry', tasks }, null, 2) + '\\n');
`;

const executable = (bin: string, name: string, script: string) => {
  writeFileSync(join(bin, name), script);
  chmodSync(join(bin, name), 0o755);
};

const lines = (file: string): Call[] =>
  existsSync(file)
    ? readFileSync(file, 'utf8')
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line) as Call)
    : [];

/** The fake turbo alone in `dir`/bin, its dry run answering `hashes`, the hash of each package's build by its name. */
export function fakeTurbo(dir: string, hashes: Record<string, string> = {}): FakeTurbo {
  const bin = join(dir, 'bin');
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, 'hashes.json'), JSON.stringify(hashes));
  executable(bin, 'turbo', TURBO);
  return { bin, dryRuns: () => lines(join(bin, 'turbo.jsonl')) };
}

/**
 * The fakes in `dir`, with a registry that holds `holds` (each under its own digest; a reference alone holds an image
 * with neither variable nor label) and the builders `builders`; `fails` is the error the registry's every lookup ends
 * in, as buildx prints it; `raced` has another process make the builder a create names just before that create, which
 * then fails; `crane: false` has crane say that it does not run; `hashes` is the hash of each package's build, by the
 * package's name, that the dry run answers.
 */
export function fakeDocker(
  dir: string,
  options: {
    holds?: (string | Held)[];
    builders?: string[];
    fails?: string;
    raced?: boolean;
    crane?: boolean;
    hashes?: Record<string, string>;
  } = {},
): FakeDocker {
  const turbo = fakeTurbo(dir, options.hashes);
  const { bin } = turbo;
  const held: Record<string, string> = {};
  const configs: Record<string, Config> = {};
  (options.holds ?? []).forEach((image, i) => {
    const { ref, env = {}, labels = {} } = typeof image === 'string' ? { ref: image } : image;
    held[ref] = `sha256:held${i}`;
    configs[`sha256:held${i}`] = {
      Env: ['PATH=/usr/bin', ...Object.entries(env).map(([k, v]) => `${k}=${v}`)],
      Labels: labels,
    };
  });
  writeFileSync(
    join(bin, 'state.json'),
    JSON.stringify({
      held,
      configs,
      builders: options.builders ?? [],
      fails: options.fails ?? '',
      raced: options.raced ?? false,
      craneMissing: options.crane === false,
    }),
  );
  executable(bin, 'docker', DOCKER);
  executable(bin, 'crane', CRANE);
  const state = () => JSON.parse(readFileSync(join(bin, 'state.json'), 'utf8'));
  return {
    ...turbo,
    calls: () => lines(join(bin, 'calls.jsonl')),
    held: () => state().held,
    config: (ref) => {
      const s = state();
      return s.configs[s.held[ref]];
    },
  };
}
