import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { REGULAR, readTree, render, type Tree as Template } from '@plexus-ms/cli-template';
import { type Compose, type Mapping, parseCompose } from './compose.ts';
import { Context } from './context.ts';
import { declareEnvironments } from './declaredEnvironments.ts';
import {
  type AppFacts,
  BACKUP_TYPES,
  CHECKS,
  diagnose,
  examine,
  type Facts,
  type RepoFacts,
  type StackFacts,
} from './doctor.ts';
import type { Environment } from './environments.ts';
import { REQUIREMENT_NAME } from './lints.ts';
import type { MarkerConfig } from './marker.ts';
import { unitsOf } from './model.ts';
import { overview } from './overview.ts';
import type { MarkerSite } from './sites.ts';
import { type Bundled, strayKeys } from './siteTemplates.ts';
import { parseImage, type RepoStacks, type Stack, type StackProblem } from './stacks.ts';
import { bundledIndex } from './standardIndex.ts';
import { templatesRoot } from './templatesRoot.ts';
import { type FakeExec, fakeIo, link, type Tree, UNREADABLE } from './testing/fakeIo.ts';
import { UsageError } from './version.ts';

// --- the list of checks is the compendium's ------------------------------------

/** The requirement names the "`plx doctor` checks …" sentences of a text name. */
function namesChecked(text: string): string[] {
  const name = new RegExp(`\`(${REQUIREMENT_NAME})\``, 'g');
  return text
    .split('\n')
    .filter((line) => line.startsWith('`plx doctor` checks') || line.startsWith('It checks'))
    .flatMap((line) => [...line.matchAll(name)].map((m) => m[1] ?? ''));
}

test('the checks are exactly the requirements the contract pages say doctor checks', () => {
  // Hermetic by default: a verbatim copy of the sentences. PLX_COMPENDIUM=<checkout> reads the pages.
  const compendium = process.env.PLX_COMPENDIUM;
  const text = compendium
    ? ['contracts/repo.md', 'contracts/app.md', 'contracts/stack.md']
        .map((p) => readFileSync(join(compendium, p), 'utf8'))
        .join('\n')
    : readFileSync(new URL('./testing/doctor-checks.md', import.meta.url), 'utf8');
  assert.deepEqual(Object.keys(CHECKS), namesChecked(text));
});

// --- fixtures: a repo, an app and a stack that pass every check -------------------

/** The six repo verbs, as `plx doctor` asks for them. */
const VERBS = ['dev', 'build', 'check', 'test', 'e2e', 'publish'];

/** The hooks `hk.pkl` of a repo that meets PLX-Repo/Hooks wires. */
const HOOKS = ['pre-commit', 'pre-push'];

/** What `plx doctor` says of a verb the repo lacks, and what to write: a no-op that passes for the three a repo may have no use for. */
const NO_USE = 'add one, a no-op that passes where the repo has no use for it';
const ADVICE: Record<string, string> = {
  dev: NO_USE,
  build: NO_USE,
  check: "add one that runs the repo's static checks",
  test: "add one that runs `check` and then the repo's tests",
  e2e: NO_USE,
  publish: NO_USE,
};
const noTask = (verb: string) => `no root mise task \`${verb}\`: ${ADVICE[verb]}`;

const reasoned = (names: string[]) => names.map((n) => `- \`${n}\`: the reason.`).join('\n');

/**
 * The deviation the fixture's operations repo lists, of a requirement without a
 * check: made up, and known to the diagnosis because the test says so, so that
 * no test depends on the names one version's index happens to hold. Joined at
 * run time: written out, plx requirements would read it as a citation of nothing.
 */
const UNCHECKED = ['PLX-Repo', 'Unchecked'].join('/');

/** What the diagnosis knows a deviation may name: every check, and two requirements without one. */
const KNOWN = new Set([...Object.keys(CHECKS), 'PLX-Stack/Stateful/MigrateIdempotent', UNCHECKED]);

const loaded = (over: Partial<Stack> = {}): Stack => ({
  name: 'shop',
  dir: '/r/stack',
  compose: '/r/stack/compose.yaml',
  dev: false,
  apps: [{ service: 'web', app: 'shop' }],
  pinned: [],
  environments: [],
  ...over,
});
const stacksOf = (over: Partial<RepoStacks> = {}): RepoStacks => ({
  root: '/r',
  name: 'shop',
  apps: ['shop'],
  prefixes: ['ghcr.io/acme'],
  stacks: [loaded()],
  problems: [],
  ...over,
});

const repo = (over: Partial<RepoFacts> = {}): RepoFacts => ({
  kind: 'repo',
  path: 'r',
  marker: { declaration: { deviations: [], body: '' } },
  tasks: { names: [...VERBS, 'lint', 'install'] },
  hk: HOOKS,
  tracked: ['mise.toml', 'stack/compose.yaml'],
  apps: ['apps/shop'],
  stacks: stacksOf(),
  ...over,
});

/** An app's image as the contract spells it, with the recommended error message. */
const IMAGE = 'ghcr.io/acme/shop:${PLEXUS_TAG:?set by the deploy}';
const tenant = { 'plexus.tenant': 't' };
const web = (over: Mapping = {}): Mapping => ({
  image: IMAGE,
  env_file: [
    { path: '.env', required: false },
    { path: '.env.secret', required: false },
  ],
  ports: ['127.0.0.1:${PLEXUS_LOOPBACK_PORT:?set}:3000'],
  labels: tenant,
  healthcheck: { test: ['CMD', 'true'] },
  ...over,
});
const STATELESS: Compose = { services: { web: web() } };
const STATEFUL: Compose = {
  services: {
    web: web(),
    migrate: {
      image: IMAGE,
      profiles: ['migrate'],
      command: 'migrate',
      labels: tenant,
      env_file: [
        { path: '.env', required: false },
        { path: '.env.secret', required: false },
      ],
    },
    db: { image: 'postgres:18', labels: { ...tenant, 'plexus.backup': 'postgres' } },
  },
};

/** The services of a compose file that run the image of the app `shop`, as the loader finds them. */
const running = (compose: Compose) =>
  Object.entries(compose.services).flatMap(([service, { image }]) => {
    const parsed = typeof image === 'string' ? parseImage(service, image) : undefined;
    return parsed?.tagged && parsed.name === 'shop' ? [{ service, app: 'shop' }] : [];
  });

const stack = (profile: string | undefined, over: Partial<StackFacts> = {}, deviations: string[] = []): StackFacts => {
  const compose = over.compose ?? (profile === 'stateful' ? STATEFUL : STATELESS);
  return {
    kind: 'stack',
    path: 'r/stack',
    repo: repo(),
    name: 'shop',
    dir: 'stack',
    marker: { declaration: { ...(profile ? { profile } : {}), deviations, body: reasoned(deviations) } },
    compose,
    apps: running(compose),
    repoApps: ['shop'],
    registries: ['ghcr.io/acme'],
    problems: [],
    environments: [],
    packageJsons: { shop: { packageJson: { scripts: { seed: 'tsx seed.ts' } } } },
    ...over,
  };
};

const app = (over: Partial<AppFacts> = {}, deviations: string[] = []): AppFacts => ({
  kind: 'app',
  path: 'r/apps/shop',
  repo: repo(),
  dir: 'apps/shop',
  marker: { declaration: { deviations, body: reasoned(deviations) } },
  dockerfile: true,
  inStack: true,
  ...over,
});

const findings = (unit: Facts) => diagnose([unit], KNOWN).units[0]?.findings ?? [];
const named = (unit: Facts, name: string) => findings(unit).filter((f) => f.requirement === name);

test('a repo, an app and a stack of either profile that meet their contracts pass', () => {
  for (const unit of [repo(), app(), stack('stateless'), stack('stateful')])
    assert.deepEqual(findings(unit), [], unit.kind);
});

test('a stack with zero apps passes', () => {
  const pinned: Compose = {
    services: {
      id: web({ image: 'ghcr.io/other/id:2' }),
      db: { image: 'postgres:18', labels: tenant },
    },
  };
  assert.deepEqual(findings(stack('stateless', { compose: pinned, repoApps: [] })), []);
});

// --- one failing unit per check ---------------------------------------------------

const without = (services: Compose['services'], name: string) => ({
  services: Object.fromEntries(Object.entries(services).filter(([n]) => n !== name)),
});

const onStack =
  (profile: string, services: Compose['services'], over: Partial<StackFacts> = {}) =>
  (d?: string[]) =>
    stack(profile, { compose: { services }, ...over }, d);

/** An environment file as the loader returns it. */
const envFile = (name: string, over: Partial<Environment> = {}): Environment => ({
  name,
  file: `/r/stack/${name}.yaml`,
  host: '192.0.2.1',
  target: { address: '192.0.2.1' },
  hostname: 'shop.example.com',
  env: {},
  secrets: {},
  refused: { env: [], secrets: [] },
  invalid: [],
  unread: false,
  problems: [],
  ...over,
});

const problem = (code: StackProblem['code'], message: string): StackProblem => ({ code, message, stack: 'shop' });

/** For every check: a unit that fails it and nothing else, and what it says. */
const FAILING: Record<string, { unit: (deviations?: string[]) => Facts; problem: RegExp }> = {
  'PLX-Repo/Marker': {
    unit: () => repo({ marker: { problem: 'PLEXUS.md: no frontmatter: expected a `---` block at the top' } }),
    problem: /^PLEXUS\.md: no frontmatter/,
  },
  'PLX-Repo/Hooks': {
    unit: (deviations = []) =>
      repo({
        hk: ['pre-commit'],
        marker: { declaration: { deviations, body: reasoned(deviations) } },
      }),
    problem: /^hk\.pkl wires no `pre-push` hook$/,
  },
  'PLX-Repo/Verbs': {
    unit: (deviations = []) =>
      repo({
        tasks: { names: VERBS.filter((v) => v !== 'build') },
        marker: { declaration: { deviations, body: reasoned(deviations) } },
      }),
    problem: /^no root mise task `build`: add one, a no-op that passes/,
  },
  'PLX-App/Marker': {
    unit: () => app({ marker: {} }),
    problem: /^no PLEXUS\.md$/,
  },
  'PLX-App/Dockerfile': {
    unit: (d) => app({ dockerfile: false }, d),
    problem: /^no apps\/shop\/Dockerfile$/,
  },
  'PLX-Stack/Marker': {
    unit: (d) => stack(undefined, {}, d),
    problem: /sets no `profile`/,
  },
  'PLX-Stack/Layout': {
    unit: (deviations = []) =>
      repo({
        stacks: stacksOf({
          problems: [
            { code: 'both-layouts', message: 'the repo has both stack/ and stacks/; it has one or the other' },
          ],
        }),
        marker: { declaration: { deviations, body: reasoned(deviations) } },
      }),
    problem: /^the repo has both stack\/ and stacks\//,
  },
  'PLX-Stack/AppInStack': {
    unit: (d) => app({ inStack: false }, d),
    problem: /^no stack of the repo runs an image of the app$/,
  },
  'PLX-Stack/Compose': {
    unit: (d) =>
      stack('stateless', { compose: undefined, problems: [problem('no-compose', 'stack/ has no compose.yaml')] }, d),
    problem: /^stack\/ has no compose\.yaml$/,
  },
  'PLX-Stack/ImageRef': {
    unit: onStack('stateless', { web: web({ image: 'ghcr.io/acme/shop:1' }) }),
    problem: /image `ghcr\.io\/acme\/shop:1` names the app `shop`/,
  },
  'PLX-Stack/TenantLabel': {
    unit: onStack('stateless', { web: web({ labels: {} }) }),
    problem: /^service `web` carries no `plexus.tenant` label$/,
  },
  'PLX-Stack/EnvFileLoad': {
    unit: onStack('stateless', { web: web({ env_file: ['.env', '.env.secret'] }) }),
    problem: /^service `web`: \.env\.secret is loaded, but not marked `required: false`$/,
  },
  'PLX-Stack/NoCommittedSecrets': {
    unit: (deviations = []) =>
      repo({
        tracked: ['stack/.env.secret'],
        marker: { declaration: { deviations, body: reasoned(deviations) } },
      }),
    problem: /^the source repo tracks `stack\/\.env\.secret`$/,
  },
  'PLX-Stack/EnvironmentFile': {
    unit: (d) =>
      stack('stateless', { environments: [envFile('staging', { problems: ['staging.yaml: unknown key `port`'] })] }, d),
    problem: /^staging\.yaml: unknown key `port`$/,
  },
  'PLX-Stack/EnvironmentParity': {
    unit: (d) =>
      stack('stateless', { environments: [envFile('production', { env: { A: 'x' } }), envFile('staging')] }, d),
    problem: /^staging\.yaml lists no `A` under `env`, which production\.yaml does$/,
  },
  'PLX-Stack/EnvironmentCoverage': {
    unit: (d) =>
      stack(
        'stateless',
        {
          compose: { ...STATELESS, document: { services: { web: { environment: { A: '${MODE}' } } } } },
          environments: [envFile('staging')],
        },
        d,
      ),
    problem: /^compose\.yaml requires `MODE`, which staging\.yaml does not list under `env`$/,
  },
  'PLX-Stack/FileNamesDeclared': {
    unit: (deviations = []) =>
      repo({
        stacks: stacksOf({ stacks: [loaded({ environments: [envFile('staging')] })] }),
        marker: { declaration: { deviations, body: reasoned(deviations) } },
      }),
    problem:
      /^stack\/staging\.yaml names the environment `staging`, which the root PLEXUS\.md does not declare under `environments`; it declares none$/,
  },
  'PLX-Stack/DeclaredHasFile': {
    unit: (deviations = []) =>
      repo({
        declared: declareEnvironments({ staging: { promotes_from: 'main' } }),
        marker: { declaration: { deviations, body: reasoned(deviations) } },
      }),
    problem: /^the environment `staging` is declared in the root PLEXUS\.md and no stack has a file `staging\.yaml`$/,
  },
  'PLX-Stack/SinglePort': {
    unit: onStack('stateless', {
      web: web({
        ports: ['127.0.0.1:${PLEXUS_LOOPBACK_PORT:?set}:3000', '127.0.0.1:${PLEXUS_LOOPBACK_PORT:?set}:9229'],
      }),
    }),
    problem: /binds `PLEXUS_LOOPBACK_PORT` in 2 port mappings, not one/,
  },
  'PLX-Stack/LoopbackPort': {
    unit: onStack('stateless', { web: web(), cache: { image: 'valkey:8', labels: tenant, ports: ['6379'] } }),
    problem: /^service `cache` publishes `6379` beyond 127\.0\.0\.1$/,
  },
  'PLX-Stack/HostnamePort': {
    unit: (d) =>
      stack('stateless', { environments: [envFile('production'), envFile('staging', { hostname: undefined })] }, d),
    problem:
      /^`hostname` is set in production\.yaml and left out of staging\.yaml; a stack's environment files all set it or none does$/,
  },
  'PLX-Stack/Healthcheck': {
    unit: onStack('stateless', { web: web({ healthcheck: { test: ['NONE'] } }) }),
    problem: /^service `web` declares no healthcheck with a test of its own$/,
  },
  'PLX-Stack/Stateless/NoState': {
    unit: (d) => stack('stateless', { compose: STATEFUL }, d),
    problem: /declares a `migrate` service|carries a `plexus.backup` label/,
  },
  'PLX-Stack/Stateful/BackupLabel': {
    unit: onStack('stateful', {
      ...STATEFUL.services,
      cache: { image: 'redis:8', labels: { ...tenant, 'plexus.backup': 'redis' } },
    }),
    problem:
      /^service `cache` carries `plexus.backup=redis`, and the backup has no handler for it \(it has: postgres\)$/,
  },
  'PLX-Stack/Stateful/MigrateService': {
    unit: onStack('stateful', without(STATEFUL.services, 'migrate').services),
    problem: /^declares no `migrate` service$/,
  },
  'PLX-Stack/Stateful/Seed': {
    unit: (d) => stack('stateful', { packageJsons: { shop: { packageJson: { scripts: { dev: 'next dev' } } } } }, d),
    problem: /^apps\/shop\/package\.json has no `seed` script$/,
  },
};

test('every check has a failing unit here', () => {
  assert.deepEqual(Object.keys(FAILING), Object.keys(CHECKS));
});

for (const [name, { unit, problem }] of Object.entries(FAILING)) {
  test(`${name}: a failing unit fails it and nothing else`, () => {
    const found = findings(unit());
    assert.ok(found.length > 0, 'a finding');
    for (const f of found) {
      assert.equal(f.requirement, name);
      assert.match(f.problem, problem);
    }
  });

  // A marker that cannot be read lists no deviation.
  if (name === 'PLX-Repo/Marker' || name === 'PLX-App/Marker') continue;

  test(`${name}: a listed deviation with a reason silences it`, () => {
    const report = diagnose([unit([name])], KNOWN).units[0];
    assert.deepEqual(report?.findings, []);
    assert.deepEqual(report?.deviations, [name]);
  });

  test(`${name}: a listed deviation without a reason fails`, () => {
    const u = unit([name]);
    if (u.marker?.declaration) u.marker.declaration.body = 'Prose that gives no reason.\n';
    assert.deepEqual(findings(u), [
      {
        requirement: name,
        problem: "listed under `deviations`, but no bullet of the marker's body names it with a reason",
      },
    ]);
  });
}

test('a deviation that names no requirement fails, whether a reason is given or not', () => {
  // Joined at run time: written out, plx requirements would read them as citations of nothing.
  const [noName, noModule] = [['PLX-App', 'Nope'].join('/'), ['PLX-Nope', 'X'].join('/')];
  for (const unit of [
    app({}, [noName]),
    stack('stateless', {}, [noName]),
    repo({ marker: { declaration: { deviations: [noModule], body: '' } } }),
  ])
    assert.deepEqual(findings(unit), [
      {
        requirement: unit.marker?.declaration?.deviations[0] ?? '',
        problem: 'listed under `deviations`, but no requirement has this name',
      },
    ]);
  assert.deepEqual(
    findings(stack('stateless', {}, ['PLX-Stack/Stateful/MigrateIdempotent'])),
    [],
    'a requirement without a check',
  );
});

test('a deviation under the old name of a requirement that was renamed as it moved names the new name', () => {
  const old = ['PLX-App', 'NoCommittedValues'].join('/');
  for (const unit of [app({}, [old]), stack('stateless', {}, [old])])
    assert.deepEqual(findings(unit), [
      {
        requirement: old,
        problem:
          'listed under `deviations`, but no requirement has this name: it moved to `PLX-Stack/NoCommittedSecrets`',
      },
    ]);
});

test('a deviation under the old name of a requirement that moved to PLX-Stack is unknown, and names the new one', () => {
  // Joined at run time, as above.
  const moved = (rest: string) => ['PLX-App', rest].join('/');
  for (const rest of [
    'Compose',
    'ImageRef',
    'Healthcheck',
    'Stateless/NoState',
    'Stateful/MigrateService',
    'Stateful/Seed',
    'SourceRepo',
  ])
    for (const unit of [app({}, [moved(rest)]), stack('stateless', {}, [moved(rest)])])
      assert.deepEqual(
        findings(unit),
        [
          {
            requirement: moved(rest),
            problem: `listed under \`deviations\`, but no requirement has this name: it moved to \`PLX-Stack/${rest}\``,
          },
        ],
        rest,
      );
  // A name the index of an older plx still holds is no excuse.
  const stale = new Set([...KNOWN, moved('Compose')]);
  assert.equal(diagnose([stack('stateless', {}, [moved('Compose')])], stale).units[0]?.findings.length, 1);
  // What stayed in PLX-App is still known.
  const logs = ['PLX-App', 'Logs'].join('/');
  assert.deepEqual(diagnose([app({}, [logs])], new Set([...KNOWN, logs])).units[0]?.findings, []);
});

// --- what follows from the unit ------------------------------------------------------

test("each profile's checks bind only its own stacks", () => {
  assert.deepEqual(findings(stack('stateful')), [], 'a stateful stack may migrate and back up');
  assert.deepEqual(findings(stack('stateless', { packageJsons: {} })), [], 'a stateless stack needs no seed');
  assert.deepEqual(
    findings(stack('stateful', { compose: STATELESS, packageJsons: {} })).map((f) => f.requirement),
    ['PLX-Stack/Stateful/MigrateService'],
  );
  const unknown = findings(stack('stateful-app', { compose: STATEFUL }));
  assert.deepEqual(
    unknown.map((f) => f.problem),
    ['`profile` is `stateful-app`, not stateless or stateful'],
    'no profile check runs while the profile is unknown',
  );
});

test('an app marker without a profile passes, and a marker that cannot be read is named', () => {
  assert.deepEqual(findings(app()), []);
  assert.deepEqual(findings(app({ marker: { problem: 'PLEXUS.md: not YAML' } })), [
    { requirement: 'PLX-App/Marker', problem: 'PLEXUS.md: not YAML' },
  ]);
});

test('a repo check never binds an app or a stack, nor an app or a stack check a repo', () => {
  assert.deepEqual(findings(app({ repo: repo({ tasks: { names: [] } }) })), []);
  assert.deepEqual(findings(stack('stateless', { repo: repo({ tasks: { names: [] } }) })), []);
  assert.deepEqual(findings(repo({ kind: 'operations' })), []);
});

test('the compose checks wait for the file, which PLX-Stack/Compose reports', () => {
  const broken = stack('stateless', {
    compose: undefined,
    problems: [problem('bad-compose', 'stack/compose.yaml: not valid YAML: x')],
  });
  assert.deepEqual(findings(broken), [
    { requirement: 'PLX-Stack/Compose', problem: 'stack/compose.yaml: not valid YAML: x' },
  ]);
});

test('the loader reports the layout: both layouts and the old layout fail PLX-Stack/Layout, each once', () => {
  const stacks = stacksOf({
    problems: [{ code: 'both-layouts', message: 'both' }],
  });
  assert.deepEqual(findings(repo({ stacks, oldComposeFiles: ['compose.yaml', 'apps/shop/docker/compose.yaml'] })), [
    { requirement: 'PLX-Stack/Layout', problem: 'both' },
    {
      requirement: 'PLX-Stack/Layout',
      problem:
        "`compose.yaml` is a compose file at the repo's root; a stack's compose file is stack/compose.yaml or stacks/<stack>/compose.yaml",
    },
    {
      requirement: 'PLX-Stack/Layout',
      problem:
        "`apps/shop/docker/compose.yaml` is a compose file inside an app; a stack's compose file is stack/compose.yaml or stacks/<stack>/compose.yaml",
    },
  ]);
});

test('a stack name that is no project name is a finding of the repo, of no requirement, and the other loader problems are no layout', () => {
  const stacks = stacksOf({
    problems: [
      { code: 'bad-name', message: 'stacks/Up: `Up` is no Compose project name' },
      { code: 'unused-app', message: 'apps/x is used by no stack' },
    ],
  });
  assert.deepEqual(findings(repo({ stacks })), [{ problem: 'stacks/Up: `Up` is no Compose project name' }]);
});

test('PLX-Stack/NoCommittedSecrets: every tracked .env is a finding of the repo, and only a repo with a stack is bound', () => {
  const tracked = ['.env', 'apps/a/.env.secret', 'stack/.env', 'apps/bb/.env.example', 'docs/.envrc'];
  assert.deepEqual(
    named(repo({ tracked }), 'PLX-Stack/NoCommittedSecrets').map((f) => f.problem),
    [
      'the source repo tracks `.env`',
      'the source repo tracks `apps/a/.env.secret`',
      'the source repo tracks `stack/.env`',
    ],
  );
  assert.deepEqual(findings(repo({ tracked: ['.env'], stacks: stacksOf({ stacks: [] }) })), [], 'a repo with no stack');
  assert.deepEqual(findings(app({ repo: repo({ tracked }) })), [], 'never reported on an app');
  const unnamed = repo({
    tracked: ['stack/.env'],
    stacks: stacksOf({ stacks: [], problems: [{ code: 'no-repo-name', message: 'x' }] }),
  });
  assert.deepEqual(
    named(unnamed, 'PLX-Stack/NoCommittedSecrets').map((f) => f.problem),
    ['the source repo tracks `stack/.env`'],
    'a stack that cannot be named is a stack',
  );
});

test('mise could not list the tasks: PLX-Repo/Verbs says why, once', () => {
  assert.deepEqual(findings(repo({ tasks: { problem: 'Config files in /r/mise.toml are not trusted.' } })), [
    {
      requirement: 'PLX-Repo/Verbs',
      problem: 'mise could not list the tasks: Config files in /r/mise.toml are not trusted.',
    },
  ]);
});

// --- the six verbs and the hooks ----------------------------------------------------

test('a repo with the six verbs passes, with or without a lint task; each one missing is a finding naming it', () => {
  assert.deepEqual(findings(repo({ tasks: { names: VERBS } })), []);
  for (const verb of VERBS)
    assert.deepEqual(findings(repo({ tasks: { names: VERBS.filter((v) => v !== verb) } })), [
      { requirement: 'PLX-Repo/Verbs', problem: noTask(verb) },
    ]);
});

test('a leftover verify task is a finding of PLX-Repo/Verbs that names its replacement', () => {
  const found = findings(repo({ tasks: { names: [...VERBS, 'verify'] } }));
  assert.equal(found.length, 1);
  assert.equal(found[0]?.requirement, 'PLX-Repo/Verbs');
  assert.match(found[0]?.problem ?? '', /^a root mise task `verify` is left over: `check` and `test` replace it/);
});

test('PLX-Repo/Hooks: hk.pkl must wire a pre-commit and a pre-push hook, one finding for each that is missing', () => {
  assert.deepEqual(findings(repo({ hk: HOOKS })), []);
  assert.deepEqual(
    findings(repo({ hk: ['pre-push'] })).map((f) => f.problem),
    ['hk.pkl wires no `pre-commit` hook'],
  );
  assert.deepEqual(
    findings(repo({ hk: ['pre-commit'] })).map((f) => f.problem),
    ['hk.pkl wires no `pre-push` hook'],
  );
  assert.deepEqual(
    findings(repo({ hk: ['commit-msg'] })).map((f) => f.problem),
    ['hk.pkl wires no `pre-commit` hook', 'hk.pkl wires no `pre-push` hook'],
  );
  const { hk: _, ...bare } = repo();
  assert.deepEqual(
    findings(bare).map((f) => f.problem),
    ['no hk.pkl, which wires the git hooks'],
  );
});

/** The findings of the repo at /ws/web whose hk.pkl is as given. */
async function hooksOver(pkl: string | undefined) {
  const tree = ws();
  const web = tree.web as Tree;
  if (pkl === undefined) delete web['hk.pkl'];
  else web['hk.pkl'] = pkl;
  const git = (cwd: string, args: string[]) => (args[0] === 'ls-files' && cwd === '/ws/web' ? '' : undefined);
  const ctx = new Context({}, fakeIo({ ws: tree }, git, { mise: miseTasks({ '/ws/web': ALL_TASKS }) }));
  return diagnose((await examine(ctx, '/ws/web')).facts).units[0]?.findings.map((f) => f.problem);
}

const STEP = '{ steps { ["s"] { check = "mise :check" } } }';
const PKL = (hooks: string) => `amends "package://example.org/hk@1/Config.pkl"\n\nhooks {\n${hooks}\n}\n`;
const WIRED = PKL(`  ["pre-commit"] ${STEP}\n  ["pre-push"] ${STEP}`);

test('PLX-Repo/Hooks is existence only: a pre-push hook that runs only check passes, as does a hook without steps', async () => {
  assert.deepEqual(await hooksOver(WIRED), []);
  assert.deepEqual(
    await hooksOver(PKL(`  ["pre-commit"] {}\n  ["pre-push"] ${STEP.replace('mise :check', 'true')}`)),
    [],
  );
});

test('PLX-Repo/Hooks: no hk.pkl, and a hook of another name, are findings', async () => {
  assert.deepEqual(await hooksOver(undefined), ['no hk.pkl, which wires the git hooks']);
  assert.deepEqual(await hooksOver(WIRED.replace('"pre-commit"', '"commit-msg"')), [
    'hk.pkl wires no `pre-commit` hook',
  ]);
  assert.deepEqual(await hooksOver(WIRED.replace('"pre-push"', '"post-merge"')), ['hk.pkl wires no `pre-push` hook']);
  assert.deepEqual(await hooksOver('amends "package://example.org/hk@1/Config.pkl"\n'), [
    'hk.pkl wires no `pre-commit` hook',
    'hk.pkl wires no `pre-push` hook',
  ]);
});

test('PLX-Repo/Hooks: a hook behind a comment is not wired', async () => {
  const noPush = ['hk.pkl wires no `pre-push` hook'];
  const commit = `  ["pre-commit"] ${STEP}\n`;
  assert.deepEqual(await hooksOver(PKL(`${commit}  /* ["pre-push"] ${STEP} */`)), noPush, 'a block comment');
  assert.deepEqual(await hooksOver(PKL(`${commit}  /*\n  ["pre-push"] ${STEP}\n  */`)), noPush, 'over lines');
  assert.deepEqual(await hooksOver(PKL(`${commit}  // ["pre-push"] ${STEP}`)), noPush, 'a line comment');
  assert.deepEqual(await hooksOver(PKL(`${commit}  // ["pre-push"] {\n  }`)), noPush, 'a key line commented out');
});

test('PLX-Repo/Hooks: braces and keys inside a multi-line or a custom-delimited string are text, not code', async () => {
  const commit = (check: string) => `  ["pre-commit"] { steps { ["s"] { check = ${check} } } }\n`;
  const push = `  ["pre-push"] ${STEP}\n`;
  const noPush = ['hk.pkl wires no `pre-push` hook'];
  const fake = '} } } ["pre-push"] { {';
  assert.deepEqual(await hooksOver(PKL(commit(`"""\n${fake}\n"""`))), noPush, 'a hook inside a multi-line string');
  assert.deepEqual(await hooksOver(PKL(commit(`#"x "${fake}"#`))), noPush, 'inside #"…"#');
  assert.deepEqual(await hooksOver(PKL(commit(`##"x "#${fake}"##`))), noPush, 'inside ##"…"##, a shorter closer in it');
  assert.deepEqual(await hooksOver(PKL(commit(`#"""\n${fake}\n"""#`))), noPush, 'inside #"""…"""#');
  assert.deepEqual(
    await hooksOver(PKL(`${commit(`"""\nsed -i 's/}$//' file\n"""`)}${push}`)),
    [],
    'an unbalanced brace',
  );
  assert.deepEqual(await hooksOver(PKL(`${commit('#"sed -i \'s/}$//\'"#')}${push}`)), []);
});

test('PLX-Repo/Hooks: a hook not written as a key of the hooks block in this file is not seen', async () => {
  const both = ['hk.pkl wires no `pre-commit` hook', 'hk.pkl wires no `pre-push` hook'];
  const body = `  ["pre-commit"] ${STEP}\n  ["pre-push"] ${STEP}`;
  assert.deepEqual(await hooksOver(`hooks = new Mapping {\n${body}\n}\n`), both, 'hooks = new Mapping');
  const commit = `  ["pre-commit"] ${STEP}\n`;
  assert.deepEqual(
    await hooksOver(`local push = new Hook ${STEP}\n${PKL(`${commit}  ["pre-push"] = push`)}`),
    ['hk.pkl wires no `pre-push` hook'],
    'a hook assigned from a variable',
  );
  assert.deepEqual(await hooksOver(PKL(`${commit}  [#"pre-push"#] ${STEP}`)), ['hk.pkl wires no `pre-push` hook']);
});

test('PLX-Repo/Hooks: a hook name inside a string, or as a step of another hook, is not a hook', async () => {
  const commit = `  ["pre-commit"] ${STEP}\n`;
  const noPush = ['hk.pkl wires no `pre-push` hook'];
  assert.deepEqual(
    await hooksOver(PKL(`${commit}  ["post-merge"] { steps { ["s"] { check = "x [\\"pre-push\\"] {" } } }`)),
    noPush,
    'in a string',
  );
  assert.deepEqual(
    await hooksOver(PKL(`  ["pre-commit"] { steps { ["pre-push"] { check = "true" } } }`)),
    noPush,
    'a step of that name',
  );
  assert.deepEqual(await hooksOver(PKL(`${commit}  ["s"] { check = "http://x" }\n  ["pre-push"] ${STEP}`)), []);
  const other = `other {\n  ["pre-push"] ${STEP}\n}\n${PKL(commit)}`;
  assert.deepEqual(await hooksOver(other), noPush, 'a key of another block');
});

// --- compose's spellings -----------------------------------------------------------

const stackOf = (text: string, profile = 'stateless') => stack(profile, { compose: parseCompose(text, 'c') });

test('the compose checks read either spelling compose accepts', () => {
  const longForm = `services:
  web:
    image: ghcr.io/acme/shop:\${PLEXUS_TAG}
    env_file: [{ path: ./.env }, { path: .env.secret, required: "false" }]
    ports:
      - { target: 3000, host_ip: 127.0.0.1, published: "\${PLEXUS_LOOPBACK_PORT:?set}" }
    labels: [plexus.tenant=t]
    healthcheck: { test: curl -f localhost:3000 }
`;
  assert.deepEqual(findings(stackOf(longForm)), []);
});

test('PLX-Stack/LoopbackPort: a port that binds the loopback variable is the form, every other port only on 127.0.0.1 and fixing no host port', () => {
  const text = `services:
  web:
    image: ghcr.io/acme/shop:\${PLEXUS_TAG}
    env_file: [{ path: .env, required: false }, { path: .env.secret, required: false }]
    ports: ["127.0.0.1:\${PLEXUS_LOOPBACK_PORT:-3000}:3000"]
    labels: { plexus.tenant: t }
    healthcheck: { test: [CMD, "true"] }
  cache:
    image: valkey:8
    labels: { plexus.tenant: t }
    ports:
      - "127.0.0.1:6379:6379"
      - "6380"
      - "127.0.0.1::6381"
      - "0.0.0.0::6382"
      - "\${PLEXUS_LOOPBACK_PORT}:6383"
      - "127.0.0.1:\${PLEXUS_LOOPBACK_PORT?set}:6384"
      - { target: 6385 }
      - { target: 6386, host_ip: 127.0.0.1 }
`;
  const form = '127.0.0.1:${PLEXUS_LOOPBACK_PORT:?<message>}:<container-port>';
  assert.deepEqual(
    named(stackOf(text), 'PLX-Stack/LoopbackPort').map((f) => f.problem),
    [
      `service \`web\` publishes \`127.0.0.1:\${PLEXUS_LOOPBACK_PORT:-3000}:3000\`, not ${form}`,
      'service `cache` fixes host port `6379` (`127.0.0.1:6379:6379`)',
      'service `cache` publishes `6380` beyond 127.0.0.1',
      'service `cache` publishes `0.0.0.0::6382` beyond 127.0.0.1',
      `service \`cache\` publishes \`\${PLEXUS_LOOPBACK_PORT}:6383\`, not ${form}`,
      `service \`cache\` publishes \`127.0.0.1:\${PLEXUS_LOOPBACK_PORT?set}:6384\`, not ${form}`,
      'service `cache` publishes `{"target":6385}` beyond 127.0.0.1',
    ],
  );
});

test("PLX-Stack/LoopbackPort: no service runs in the host's network; another container's is fine", () => {
  const text = `services:
  web:
    image: ghcr.io/acme/shop:\${PLEXUS_TAG}
    env_file: [{ path: .env, required: false }, { path: .env.secret, required: false }]
    ports: ["127.0.0.1:\${PLEXUS_LOOPBACK_PORT:?set}:3000"]
    network_mode: host
    labels: { plexus.tenant: t }
    healthcheck: { test: [CMD, "true"] }
  agent:
    image: agent
    labels: { plexus.tenant: t }
    network_mode: host
  sidecar:
    image: sidecar
    labels: { plexus.tenant: t }
    network_mode: service:web
`;
  assert.deepEqual(
    named(stackOf(text), 'PLX-Stack/LoopbackPort').map((f) => f.problem),
    [
      "service `web` runs in the host's network (`network_mode: host`), reachable beyond loopback",
      "service `agent` runs in the host's network (`network_mode: host`), reachable beyond loopback",
    ],
  );
});

test('PLX-Stack/LoopbackPort takes only the :? spelling of the variable, over TCP; without it an unset port is random, a default fixes one', () => {
  const ported = (ports: unknown[]) =>
    named(stack('stateless', { compose: { services: { web: web({ ports }) } } }), 'PLX-Stack/LoopbackPort').length;
  for (const spec of [
    '127.0.0.1:${PLEXUS_LOOPBACK_PORT:?set}:3000',
    '127.0.0.1:${PLEXUS_LOOPBACK_PORT:?set by the platform playbook}:3000',
    '127.0.0.1:${PLEXUS_LOOPBACK_PORT:?}:3000',
    '127.0.0.1:${PLEXUS_LOOPBACK_PORT:?set}:3000/tcp',
  ])
    assert.equal(ported([spec]), 0, spec);
  assert.equal(ported([{ target: 3000, host_ip: '127.0.0.1', published: '${PLEXUS_LOOPBACK_PORT:?x}' }]), 0);
  for (const spec of [
    '127.0.0.1:${PLEXUS_LOOPBACK_PORT}:3000',
    '127.0.0.1:$PLEXUS_LOOPBACK_PORT:3000',
    '127.0.0.1:${PLEXUS_LOOPBACK_PORT?set}:3000',
    '127.0.0.1:${PLEXUS_LOOPBACK_PORT:-3000}:3000',
    '127.0.0.1:${PLEXUS_LOOPBACK_PORT:?set}:3000/udp',
    '127.0.0.1:${PLEXUS_LOOPBACK_PORTX:?set}:3000',
  ])
    assert.equal(ported([spec]), 1, spec);
  for (const published of ['${PLEXUS_LOOPBACK_PORT}', '$PLEXUS_LOOPBACK_PORT'])
    assert.equal(ported([{ target: 3000, host_ip: '127.0.0.1', published }]), 1, published);
  assert.equal(
    ported([{ target: 3000, host_ip: '127.0.0.1', published: '${PLEXUS_LOOPBACK_PORT:?set}', protocol: 'udp' }]),
    1,
  );
});

test('PLX-Stack/SinglePort: exactly one service binds the loopback variable, in one port mapping', () => {
  const bind = '127.0.0.1:${PLEXUS_LOOPBACK_PORT:?set}';
  const ports = (own: string[], cache: string[] = []) =>
    named(
      stack('stateless', {
        compose: { services: { web: web({ ports: own }), cache: { image: 'valkey:8', labels: tenant, ports: cache } } },
      }),
      'PLX-Stack/SinglePort',
    ).map((f) => f.problem);
  assert.deepEqual(ports([`${bind}:3000`]), []);
  assert.deepEqual(ports([]), ['no service binds `PLEXUS_LOOPBACK_PORT`: the stack serves no port']);
  assert.deepEqual(ports([`${bind}:3000`], [`${bind}:4000`]), [
    'the services `web`, `cache` bind `PLEXUS_LOOPBACK_PORT` in 2 port mappings, not one',
  ]);
  assert.deepEqual(ports([`${bind}:3000`, `${bind}:3001`]), [
    'the service `web` binds `PLEXUS_LOOPBACK_PORT` in 2 port mappings, not one',
  ]);
});

test('PLX-Stack/EnvFileLoad, PLX-Stack/Healthcheck: the service that binds the port and every one that runs an app image, migrate excepted', () => {
  const cache = { image: 'valkey:8', labels: tenant };
  const other = { image: IMAGE, labels: tenant };
  const compose = (services: Compose['services']) =>
    diagnose([stack('stateful', { compose: { services } })], KNOWN).units[0]?.findings ?? [];
  const bare = (s: Compose['services']) => compose({ web: web(), ...s }).map((f) => `${f.requirement}: ${f.problem}`);
  assert.deepEqual(bare({ cache, db: { image: 'postgres:18', labels: tenant } }), [
    'PLX-Stack/Stateful/MigrateService: declares no `migrate` service',
  ]);
  assert.deepEqual(bare({ worker: other, migrate: { ...other, profiles: ['migrate'] } }), [
    'PLX-Stack/EnvFileLoad: service `worker` does not load .env via env_file',
    'PLX-Stack/EnvFileLoad: service `worker` does not load .env.secret via env_file',
    'PLX-Stack/EnvFileLoad: service `migrate` does not load .env via env_file',
    'PLX-Stack/EnvFileLoad: service `migrate` does not load .env.secret via env_file',
    'PLX-Stack/Healthcheck: service `worker` declares no healthcheck with a test of its own',
  ]);
  // A service binds the port without running an app's image: a third-party stack.
  const third = stack('stateless', {
    compose: { services: { id: web({ image: 'ghcr.io/other/id:2', healthcheck: undefined }) } },
    repoApps: [],
  });
  assert.deepEqual(
    findings(third).map((f) => `${f.requirement}: ${f.problem}`),
    ['PLX-Stack/Healthcheck: service `id` declares no healthcheck with a test of its own'],
  );
});

test('a service that extends another of the same file is judged merged with it', () => {
  const based = parseCompose(
    `services:
  base:
    image: ghcr.io/acme/shop:\${PLEXUS_TAG:?set by the deploy}
    env_file: [{ path: .env, required: false }]
    labels: [plexus.tenant=t]
  web:
    extends: base
    env_file: [{ path: .env.secret, required: false }]
    ports: ["127.0.0.1:\${PLEXUS_LOOPBACK_PORT:?set}:3000"]
    labels: { team: x }
    healthcheck: { test: [CMD, "true"] }
`,
    'c',
  );
  assert.deepEqual(based.services.web?.labels, { 'plexus.tenant': 't', team: 'x' }, 'labels merged across spellings');
  assert.equal((based.services.web?.env_file as unknown[] | undefined)?.length, 2, 'env files concatenated');
  assert.deepEqual(findings(stack('stateless', { compose: { services: { web: based.services.web ?? {} } } })), []);

  const migrating = parseCompose(
    `services:
  web: { image: "\${PLEXUS_DEPLOYMENT_IMAGE}", labels: { plexus.tenant: t }, command: serve }
  migrate:
    extends: { service: web }
    profiles: [migrate]
    command: migrate
`,
    'c',
  );
  assert.deepEqual(migrating.services.migrate, {
    image: '${PLEXUS_DEPLOYMENT_IMAGE}',
    labels: { 'plexus.tenant': 't' },
    command: 'migrate',
    profiles: ['migrate'],
  });
});

// The next two cases are the ones compared with `docker compose config --no-interpolate` (see the report).
test('a chain of extends within the file is merged all the way, as compose merges it', () => {
  const compose = parseCompose(
    `services:
  base:
    image: base
    labels: { a: "1" }
    ports: ["127.0.0.1:\${PLEXUS_LOOPBACK_PORT:?set}:3000"]
    healthcheck: { test: [CMD, "true"], interval: 5s }
  middle:
    extends: base
    labels: { b: "2" }
    env_file: [.env]
  web:
    extends: { service: middle }
    labels: { c: "3" }
    environment: { X: "1" }
`,
    'c',
  );
  assert.deepEqual(compose.services.web, {
    image: 'base',
    labels: { a: '1', b: '2', c: '3' },
    ports: ['127.0.0.1:${PLEXUS_LOOPBACK_PORT:?set}:3000'],
    healthcheck: { test: ['CMD', 'true'], interval: '5s' },
    env_file: ['.env'],
    environment: { X: '1' },
  });
  // A chain that reaches a service of another file stops there; that service is read as written.
  const stopped = parseCompose(
    'services:\n  a: { extends: { file: other.yaml, service: x }, image: a }\n  b: { extends: a, labels: [k=v] }\n',
    'c',
  );
  assert.deepEqual(stopped.services.b, { image: 'a', labels: ['k=v'] });
});

test('lists both sides of an extends give are concatenated without duplicates, as compose does', () => {
  const compose = parseCompose(
    `services:
  base:
    image: base
    ports: ["127.0.0.1:\${PLEXUS_LOOPBACK_PORT:?set}:3000", "9000:9000"]
    expose: ["3000"]
    dns: [1.1.1.1]
    env_file: [.env, { path: .env.secret, required: false }]
    volumes: [data:/data]
  web:
    extends: base
    ports: ["127.0.0.1:\${PLEXUS_LOOPBACK_PORT:?set}:3000"]
    expose: ["3000", "4000"]
    dns: [1.1.1.1, 8.8.8.8]
    env_file: [.env, { path: .env.secret, required: false }]
    volumes: [data:/data, other:/other]
`,
    'c',
  );
  const web = compose.services.web ?? {};
  assert.deepEqual(web.ports, ['127.0.0.1:${PLEXUS_LOOPBACK_PORT:?set}:3000', '9000:9000']);
  assert.deepEqual(web.expose, ['3000', '4000']);
  assert.deepEqual(web.dns, ['1.1.1.1', '8.8.8.8']);
  assert.deepEqual(web.env_file, ['.env', { path: '.env.secret', required: false }]);
  assert.deepEqual(web.volumes, ['data:/data', 'other:/other']);
  // A port spelled as a number and as a string is one port, to compose as here.
  const spelled = parseCompose('services:\n  a: { ports: ["3000"] }\n  web: { extends: a, ports: [3000] }\n', 'c');
  assert.deepEqual(spelled.services.web?.ports, ['3000']);
});

test('services that extend each other in a cycle are an error naming them', () => {
  assert.throws(
    () =>
      parseCompose(
        'services:\n  a: { extends: b, image: x }\n  b: { extends: c }\n  c: { extends: a }\n  web: { image: y }\n',
        'docker/compose.yaml',
      ),
    (e: Error) => {
      assert.ok(e instanceof UsageError);
      assert.equal(e.message, 'docker/compose.yaml: services extend each other in a cycle: a → b → c → a');
      return true;
    },
  );
  assert.throws(() => parseCompose('services:\n  web: { extends: web }\n', 'c'), /cycle: web → web$/);
});

test('an extends naming another file is not followed; the service is read as written', () => {
  const compose = parseCompose(
    'services:\n  web:\n    extends: { file: base.yaml, service: web }\n    image: x\n',
    'c',
  );
  assert.deepEqual(compose.services.web, { extends: { file: 'base.yaml', service: 'web' }, image: 'x' });
});

test('a compose file that uses include passes PLX-Stack/Compose, gets a hint, and is judged on what it declares itself', () => {
  const text = `include: [db.yaml]
services:
  web:
    image: nginx
`;
  const report = diagnose([stackOf(text)], KNOWN).units[0];
  assert.ok(report);
  assert.deepEqual(named(stackOf(text), 'PLX-Stack/Compose'), []);
  assert.deepEqual(report.hints, [
    'stack/compose.yaml uses `include`: the compose checks read what the file itself declares, not the files it includes',
  ]);
  assert.deepEqual(
    [...new Set(report.findings.map((f) => f.requirement))],
    ['PLX-Stack/TenantLabel', 'PLX-Stack/SinglePort'],
  );
});

test('PLX-Stack/ImageRef: an app image is registry/owner/app with the tag variable, bare or with its message; any other image is pinned literally', () => {
  const imaged = (...images: (string | undefined)[]) =>
    named(
      stack('stateless', {
        compose: {
          services: {
            web: web(),
            ...Object.fromEntries(
              images.map((image, i) => [`s${i}`, { labels: tenant, ...(image ? { image } : { build: '.' }) }]),
            ),
          },
        },
      }),
      'PLX-Stack/ImageRef',
    ).map((f) => f.problem);
  assert.deepEqual(imaged('ghcr.io/acme/shop:${PLEXUS_TAG}', 'ghcr.io/acme/shop:${PLEXUS_TAG:?set}'), []);
  assert.deepEqual(imaged('postgres:18', 'ghcr.io/other/tool@sha256:abc', 'docker.io/library/redis:8'), []);
  assert.deepEqual(imaged('shop:${PLEXUS_TAG}'), [
    'service `s0` runs `shop:${PLEXUS_TAG}`, not `<registry>/<owner>/shop:${PLEXUS_TAG}`',
  ]);
  assert.deepEqual(imaged('ghcr.io/acme/shop:${PLEXUS_TAG:-dev}', 'ghcr.io/acme/shop@sha256:abc'), [
    'service `s0`: image `ghcr.io/acme/shop:${PLEXUS_TAG:-dev}` names the app `shop` and is not tagged `${PLEXUS_TAG}`',
    'service `s1`: image `ghcr.io/acme/shop@sha256:abc` names the app `shop` and is not tagged `${PLEXUS_TAG}`',
  ]);
  assert.deepEqual(imaged('postgres:${PG_VERSION}', 'ghcr.io/other/tool:${TAG:-1}'), [
    'service `s0`: image `postgres:${PG_VERSION}` holds interpolation; an image of no app is pinned literally',
    'service `s1`: image `ghcr.io/other/tool:${TAG:-1}` holds interpolation; an image of no app is pinned literally',
  ]);
  assert.deepEqual(imaged(undefined), [], 'a service that builds and names no image is not checked');
});

test("PLX-Stack/ImageRef: an image the loader finds to name no app is a finding with the loader's words", () => {
  const unknown = {
    code: 'unknown-app' as const,
    message: 'shop: service `g` runs `ghost:${PLEXUS_TAG}`, and apps/ghost has no Dockerfile',
    stack: 'shop',
  };
  assert.deepEqual(
    named(stack('stateless', { problems: [unknown] }), 'PLX-Stack/ImageRef').map((f) => f.problem),
    [unknown.message],
  );
});

test('PLX-Stack/Stateful/MigrateService: under its profile, on the image of an app of the stack', () => {
  const migrate = (m: Mapping) =>
    named(
      stack('stateful', { compose: { services: { ...STATEFUL.services, migrate: m } } }),
      'PLX-Stack/Stateful/MigrateService',
    ).map((f) => f.problem);
  const env = STATEFUL.services.migrate?.env_file;
  assert.deepEqual(migrate({ image: IMAGE, labels: tenant, env_file: env }), [
    'the `migrate` service is not under `profiles: ["migrate"]`, so a plain `up` starts it',
  ]);
  assert.deepEqual(migrate({ image: 'node:24', profiles: ['migrate'], labels: tenant, env_file: env }), [
    'the `migrate` service runs `node:24`, not the image of an app of the stack',
  ]);
  assert.deepEqual(
    migrate({ image: 'ghcr.io/acme/shop:${PLEXUS_TAG}', profiles: ['migrate'], labels: tenant, env_file: env }),
    [],
    'the bare tag variable is the same image',
  );
});

test('PLX-Stack/Stateful/Seed: the app whose image migrate runs; an app without a package.json has no finding', () => {
  assert.deepEqual(findings(stack('stateful', { packageJsons: {} })), []);
  assert.deepEqual(
    findings(stack('stateful', { packageJsons: { shop: { problem: 'apps/shop/package.json is not JSON' } } })).map(
      (f) => f.problem,
    ),
    ['apps/shop/package.json is not JSON'],
  );
  assert.deepEqual(
    findings(
      stack('stateful', {
        apps: [{ service: 'web', app: 'shop' }],
        packageJsons: { shop: { packageJson: {} } },
      }),
    ).map((f) => f.requirement),
    ['PLX-Stack/Stateful/MigrateService'],
    'migrate runs no app image here: the seed has nothing to read',
  );
});

// --- the reads ---------------------------------------------------------------------------

const MARKER = '---\n---\n\n- A repo.\n';
const named_ = (name: string) => `---\nrepo: ${name}\n---\n\n- A repo.\n`;
const COMPOSE = `services:
  web:
    image: ghcr.io/acme/site:\${PLEXUS_TAG:?set by the deploy}
    env_file: [{ path: .env, required: false }, { path: .env.secret, required: false }]
    ports: ["127.0.0.1:\${PLEXUS_LOOPBACK_PORT:?set}:3000"]
    labels: { plexus.tenant: t }
    healthcheck: { test: [CMD, "true"] }
`;

/** `mise tasks ls --json --hidden` in a repo: its own tasks, a parent's, a sub-project's. */
const miseTasks =
  (own: Record<string, string[]>) =>
  (cwd: string): string | undefined => {
    const names = own[cwd];
    if (!names) return undefined;
    return JSON.stringify([
      ...names.map((n) => ({ name: `//:${n}`, source: `${cwd}/mise.toml`, global: false })),
      { name: 'pull', source: '/ws/mise.toml', global: false },
      { name: 'fmt', source: '/home/.config/mise/config.toml', global: true },
    ]);
  };

/** The hk.pkl of the fixture repos: a pre-commit hook, and a pre-push hook that runs both gates. */
const HK = `hooks {
  ["pre-commit"] {
    steps {
      ["lint"] {
        check = "mise :lint {{ files }}"
      }
    }
  }
  ["pre-push"] {
    steps {
      ["check"] {
        check = "mise :check"
      }
      ["test"] {
        check = "mise :test"
      }
    }
  }
}
`;

const ws = (): Tree => ({
  'mise.toml': '',
  web: {
    '.git': {},
    'PLEXUS.md': named_('web'),
    'hk.pkl': HK,
    'mise.toml': '',
    stack: { 'PLEXUS.md': '---\nprofile: stateless\n---\n', 'compose.yaml': COMPOSE },
    apps: {
      site: { 'PLEXUS.md': '---\n---\n', Dockerfile: 'FROM node', 'package.json': '{"scripts":{}}' },
      kept: { '.gitkeep': '' },
    },
  },
  ops: {
    '.git': {},
    'PLEXUS.md': `---\nversion: 0.1.0\ntemplates: [repo-operations]\ntenant: acme\nrepo: ops\ndeviations: [${UNCHECKED}]\n---\n\n${reasoned([UNCHECKED])}\n`,
    'mise.toml': '[tools]\n"npm:@plexus-ms/cli" = "0.1.0"\n',
    'hk.pkl': HK,
    stack: {
      'PLEXUS.md': '---\nprofile: stateful\n---\n',
      'compose.yaml': COMPOSE.replace('ghcr.io/acme/site:${PLEXUS_TAG:?set by the deploy}', 'ghcr.io/x/id:2'),
    },
  },
});

/** What mise lists of a repo whose six verbs and lint exist. */
const ALL_TASKS = [...VERBS, 'lint'];

async function doctorOver(
  tree: Tree,
  root: string,
  webTasks: string[] = ALL_TASKS,
  tracked: Record<string, string[]> = {},
  around: Tree = {},
  plx?: string,
) {
  const files: Record<string, string[]> = {
    '/ws/web': ['PLEXUS.md', 'stack/PLEXUS.md', 'stack/compose.yaml', 'apps/site/PLEXUS.md'],
    ...tracked,
  };
  const git = (cwd: string, args: string[]) =>
    args[0] === 'ls-files' && files[cwd] ? files[cwd].map((f) => `${f}\0`).join('') : undefined;
  const mise = miseTasks({ '/ws/web': webTasks, '/ws/ops': VERBS });
  const ctx = new Context({}, fakeIo({ ...around, ws: tree }, git, { mise: (cwd) => mise(cwd) }));
  const { facts, ...examined } = await examine(ctx, root, plx);
  return { ...examined, facts, ...diagnose(facts, new Set([UNCHECKED])) };
}

const requirements = (report: Awaited<ReturnType<typeof doctorOver>>) =>
  report.units.map((u) => [u.path, u.kind, u.findings.map((f) => f.requirement)]);

test('doctor in a repo fails on a missing build task and passes once it exists', async () => {
  const verbs = ALL_TASKS.filter((v) => v !== 'build');
  const before = await doctorOver(ws(), '/ws/web', verbs);
  assert.deepEqual(
    before.units.map((u) => [u.path, u.kind, u.findings]),
    [
      ['.', 'repo', [{ requirement: 'PLX-Repo/Verbs', problem: noTask('build') }]],
      ['apps/site', 'app', []],
      ['stack', 'stack', []],
    ],
  );
  const after = await doctorOver(ws(), '/ws/web', [...verbs, 'build']);
  assert.equal(after.failed, 0);
});

test('doctor over a workspace checks every Plexus repo beneath, apps by their repo', async () => {
  const report = await doctorOver(ws(), '/ws');
  assert.deepEqual(
    report.units.map((u) => [u.path, u.kind, u.profile, u.deviations, u.findings]),
    [
      ['ops', 'operations', undefined, [UNCHECKED], []],
      [
        'ops/stack',
        'stack',
        'stateful',
        [],
        [{ requirement: 'PLX-Stack/Stateful/MigrateService', problem: 'declares no `migrate` service' }],
      ],
      ['web', 'repo', undefined, [], []],
      ['web/apps/site', 'app', undefined, [], []],
      ['web/stack', 'stack', 'stateless', [], []],
    ],
  );
});

test('a repo that has not crossed over is judged by the plx it pins: what needs its templates does not run, and a hint says so', async () => {
  const tree = ws();
  // Its markers say nothing yet: they list no template, and the answers file keeps them.
  (tree.ops as Tree)['PLEXUS.md'] = '---\nrepo: ops\n---\n\n- Third-party stacks.\n';
  const report = await doctorOver(tree, '/ws/ops', ALL_TASKS, { '/ws/ops': ['PLEXUS.md', '.copier-answers.yml'] });
  const [repo, stack] = report.units;
  assert.deepEqual(
    stack?.findings.map((f) => f.requirement),
    ['PLX-Stack/Stateful/MigrateService'],
    'the checks of the stack run',
  );
  assert.match(repo?.hints?.join('\n') ?? '', /has not crossed over.*judged by the plx it pins/);
  const crossed = await doctorOver(tree, '/ws/ops', ALL_TASKS, { '/ws/ops': ['PLEXUS.md'] });
  assert.equal(crossed.units[0]?.hints, undefined);
});

test('a repo without a marker, run in, fails PLX-Repo/Marker and still has its apps checked', async () => {
  const tree = ws();
  delete (tree.web as Tree)['PLEXUS.md'];
  const report = await doctorOver(tree, '/ws/web');
  assert.deepEqual(
    report.units.map((u) => [u.path, u.findings.map((f) => f.requirement)]),
    [
      ['.', ['PLX-Repo/Marker', undefined]],
      ['apps/site', []],
    ],
  );
});

// --- what a unit is: git roots, not markers ---------------------------------------------

const webOf = (tree: Tree) => tree.web as Tree;

test('(a) a checkout nested in a repo is not part of it: run on the repo, doctor reads neither it nor its apps', async () => {
  const tree = ws();
  webOf(tree)['.claude'] = {
    worktrees: {
      x: {
        '.git': 'gitdir: /ws/web/.git/worktrees/x\n',
        'PLEXUS.md': MARKER,
        apps: { other: { 'PLEXUS.md': '---\nprofile: stateless\n---\n' } },
      },
    },
  };
  assert.deepEqual(requirements(await doctorOver(tree, '/ws/web')), [
    ['.', 'repo', []],
    ['apps/site', 'app', []],
    ['stack', 'stack', []],
  ]);
  // From inside it, the nested checkout is the repo; a linked worktree's `.git` is a file.
  const inside = await doctorOver(tree, '/ws/web/.claude/worktrees/x/apps/other');
  assert.equal(inside.root, '/ws/web/.claude/worktrees/x');
  assert.deepEqual(
    inside.units.map((u) => u.path),
    ['.', 'apps/other'],
  );
});

test('(b) in a workspace, a repo without a marker is still the repo, its apps still apps', async () => {
  const tree = ws();
  delete webOf(tree)['PLEXUS.md'];
  const report = await doctorOver(tree, '/ws');
  assert.deepEqual(
    requirements(report).filter(([path]) => String(path).startsWith('web')),
    [
      ['web', 'repo', ['PLX-Repo/Marker', undefined]],
      ['web/apps/site', 'app', []],
    ],
  );
});

test('(c) an app directory without a marker fails PLX-App/Marker; one holding only dotfiles is no app', async () => {
  const tree = ws();
  const apps = webOf(tree).apps as Tree;
  apps.shop = { Dockerfile: 'FROM node', 'package.json': '{}' };
  const report = await doctorOver(tree, '/ws/web');
  assert.deepEqual(
    report.units.map((u) => u.path),
    ['.', 'apps/shop', 'apps/site', 'stack'],
    'apps/kept holds only .gitkeep',
  );
  assert.deepEqual(report.units[1]?.findings, [
    { requirement: 'PLX-App/Marker', problem: 'no PLEXUS.md' },
    { requirement: 'PLX-Stack/AppInStack', problem: 'no stack of the repo runs an image of the app' },
  ]);
});

test('(d) run from inside an app, doctor checks the repo the app is in, from its root', async () => {
  const report = await doctorOver(ws(), '/ws/web/apps/site');
  assert.equal(report.root, '/ws/web');
  assert.equal(report.inRepo, true);
  assert.deepEqual(requirements(report), [
    ['.', 'repo', []],
    ['apps/site', 'app', []],
    ['stack', 'stack', []],
  ]);
});

test('a workspace scan names the git roots it did not check because they are not Plexus repos', async () => {
  const tree = ws();
  tree.compendium = { '.git': {}, 'README.md': 'prose' };
  tree.empty = { '.git': {}, apps: { kept: { '.gitkeep': '' } } };
  tree.loose = { 'PLEXUS.md': MARKER };
  const report = await doctorOver(tree, '/ws');
  assert.deepEqual(report.skipped, ['compendium', 'empty']);
  assert.equal(report.inRepo, false);
  assert.ok(!report.units.some((u) => u.path === 'loose'), 'a marker outside any git root is no unit');
});

test('(e) git roots beneath make a workspace, whatever lies above; with none beneath, the nearest git root above is the repo', async () => {
  // A git repo at the top, as a home directory under version control (dotfiles) is.
  const around: Tree = { '.git': {} };
  const tree = ws();
  tree.notes = { 'todo.md': '- write it down\n' };
  const workspace = await doctorOver(tree, '/ws', ALL_TASKS, {}, around);
  assert.equal(workspace.inRepo, false);
  assert.equal(workspace.root, '/ws');
  assert.deepEqual(
    workspace.units.map((u) => u.path),
    ['ops', 'ops/stack', 'web', 'web/apps/site', 'web/stack'],
  );
  const inside = await doctorOver(tree, '/ws/notes', ALL_TASKS, {}, around);
  assert.equal(inside.inRepo, true, 'nothing beneath: the directory is part of the repo above');
  assert.equal(inside.root, '/');
});

/** The apps overview and doctor each find, as paths under the workspace. */
async function appsBoth(tree: Tree): Promise<{ overview: string[]; doctor: string[] }> {
  const ctx = new Context(
    {},
    fakeIo({ ws: tree }, () => '', { mise: () => '[]' }),
  );
  const units = unitsOf(await overview(ctx, '/ws', { git: false }));
  return {
    overview: units.filter((u) => u.kind === 'app').map((u) => u.dir.path.replace('/ws/', '')),
    doctor: (await examine(ctx, '/ws')).facts.filter((f) => f.kind === 'app').map((f) => f.path),
  };
}

test('(f) overview and doctor find the same apps: one named like a pruned directory, one without a marker or other facet', async () => {
  const tree = ws();
  const apps = webOf(tree).apps as Tree;
  apps.build = { 'PLEXUS.md': '---\nprofile: stateless\n---\n' };
  apps.plain = { 'README.md': 'an app without a marker\n' };
  const found = await appsBoth(tree);
  assert.deepEqual(found.doctor, ['web/apps/build', 'web/apps/plain', 'web/apps/site']);
  assert.deepEqual(found.overview, found.doctor);
});

test('(g) a directory that cannot be read is named with why, in both verbs, and does not abort either', async () => {
  const tree = ws();
  tree.locked = UNREADABLE;
  (webOf(tree).apps as Tree).secret = UNREADABLE;
  const workspace = await doctorOver(tree, '/ws');
  assert.deepEqual(workspace.unreadable, [
    { path: 'locked', why: 'EACCES' },
    { path: 'web/apps/secret', why: 'EACCES' },
  ]);
  assert.deepEqual(
    workspace.units.map((u) => u.path),
    ['ops', 'ops/stack', 'web', 'web/apps/site', 'web/stack'],
  );
  const repo = await doctorOver(tree, '/ws/web');
  assert.deepEqual(repo.unreadable, [{ path: 'apps/secret', why: 'EACCES' }]);
  const ctx = new Context({}, fakeIo({ ws: tree }));
  const map = await overview(ctx, '/ws', { git: false });
  assert.equal(map.children.find((c) => c.name === 'locked')?.unreadable, 'EACCES');
  const unreadableRoot = await overview(new Context({}, fakeIo({ ws: UNREADABLE })), '/ws', { git: false });
  assert.equal(unreadableRoot.unreadable, 'EACCES');
});

test('(h) a symlinked directory in apps/ and a symlinked repo are not followed, and are named as not checked', async () => {
  const around: Tree = {
    elsewhere: {
      repo: { '.git': {}, 'PLEXUS.md': MARKER },
      app: { 'PLEXUS.md': '---\nprofile: stateless\n---\n' },
      plain: { 'notes.md': 'x' },
      'file.txt': 'x',
    },
  };
  const tree = ws();
  tree.mirror = link('/elsewhere/repo');
  tree.docs = link('/elsewhere/plain');
  const apps = webOf(tree).apps as Tree;
  apps.shared = link('/elsewhere/app');
  apps['notes.txt'] = link('/elsewhere/file.txt');
  const workspace = await doctorOver(tree, '/ws', ALL_TASKS, {}, around);
  assert.deepEqual(workspace.links, ['mirror', 'web/apps/shared'], 'a link to a plain directory or a file is no unit');
  assert.ok(!workspace.units.some((u) => u.path.startsWith('mirror') || u.path === 'web/apps/shared'));
  const repo = await doctorOver(tree, '/ws/web', ALL_TASKS, {}, around);
  assert.deepEqual(repo.links, ['apps/shared']);
});

test('a marker that still carries plexus or modules gets a hint, not a finding', () => {
  const report = diagnose([
    repo({ marker: { declaration: { deviations: [], body: '', obsolete: ['plexus', 'modules'] } } }),
    app({ marker: { declaration: { deviations: [], body: '', obsolete: ['modules'] } } }),
  ]);
  assert.equal(report.failed, 0);
  assert.deepEqual(
    report.units.map((u) => u.hints),
    [
      ["the marker's `plexus` and `modules` are no longer read and can go"],
      ["the marker's `modules` is no longer read and can go"],
    ],
  );
});

// --- mise's task list ------------------------------------------------------------------

/** doctor in /ws/web, with `mise tasks ls` answered by `mise`. */
async function withMise(mise: FakeExec) {
  const git = (cwd: string, args: string[]) => (args[0] === 'ls-files' && cwd === '/ws/web' ? '' : undefined);
  const ctx = new Context({}, fakeIo({ ws: ws() }, git, { mise }));
  return diagnose((await examine(ctx, '/ws/web')).facts);
}

test('mise not on PATH is one PLX-Repo/Verbs finding, and every other check still runs', async () => {
  const report = await withMise(() => {
    throw Object.assign(new Error('spawn mise ENOENT'), { code: 'ENOENT' });
  });
  assert.deepEqual(
    report.units.map((u) => [u.path, u.findings]),
    [
      ['.', [{ requirement: 'PLX-Repo/Verbs', problem: 'mise could not list the tasks: mise is not on PATH' }]],
      ['apps/site', []],
      ['stack', []],
    ],
  );
});

test("a task's alias counts as the task, as `mise run` finds it", async () => {
  const task = (name: string, aliases: string[] = []) => ({
    name,
    aliases,
    source: '/ws/web/mise.toml',
    global: false,
  });
  const report = await withMise(() =>
    JSON.stringify([
      task('//:dev'),
      task('//:build'),
      task('//:e2e'),
      task('//:publish'),
      task('//:test'),
      task('//:static', ['//:check']),
      task('biome', ['lint']),
    ]),
  );
  assert.deepEqual(report.units[0]?.findings, []);
});

test("a task from a file the repo includes from outside counts by its `dir`; a parent config's task still does not", async () => {
  // As mise lists them (see the report): an included file is named by its own
  // path, absolute or as written, and its tasks run in the repo; a parent
  // config's tasks run in the parent.
  const task = (name: string, source: string, dir: string) => ({ name, source, dir, global: false });
  const report = await withMise(() =>
    JSON.stringify([
      task('dev', '/ws/web/mise.toml', '/ws/web'),
      task('build', '/shared/tasks.toml', '/ws/web'),
      task('publish', '/ws/web/mise.toml', '/ws/web'),
      task('e2e', '/ws/web/../shared/more.toml', '/ws/web'),
      task('lint', '/ws/web/mise/tasks.toml', '/elsewhere'),
      task('check', '/ws/mise.toml', '/ws'),
      task('test', '/ws/web/../mise.toml', '/ws'),
    ]),
  );
  assert.deepEqual(report.units[0]?.findings, [
    { requirement: 'PLX-Repo/Verbs', problem: noTask('check') },
    { requirement: 'PLX-Repo/Verbs', problem: noTask('test') },
  ]);
});

test('a task list without `source` fails with one clear message, not every task missing', async () => {
  const report = await withMise(() => JSON.stringify(ALL_TASKS.map((name) => ({ name, global: false }))));
  assert.deepEqual(report.units[0]?.findings, [
    {
      requirement: 'PLX-Repo/Verbs',
      problem:
        "mise could not list the tasks: `mise tasks ls --json` gives no task's `source`, which tells the repo's own tasks apart",
    },
  ]);
});

// --- the marker as configuration -----------------------------------------------------------

const config = (over: Partial<MarkerConfig> = {}): MarkerConfig => ({ deviations: [], answers: {}, ...over });
const site = (dir: string, over: Partial<MarkerConfig> = {}): MarkerSite => ({ dir, config: config(over) });

/** A repo that has crossed over: its root marker lists `templates` and states the version, the pin names it. */
const crossed = (sites: MarkerSite[], over: Partial<RepoFacts> = {}): RepoFacts =>
  repo({ pin: '0.131.0', sites, ...over });

const VERSION_NESTED = "`version` belongs in the repo's root marker only; remove it";
const ROOT = site('.', { version: '0.131.0', templates: ['repo-turbo'] });

test('a repo whose root marker states the version its plx pin names passes', () => {
  assert.deepEqual(findings(crossed([ROOT])), []);
});

test('the root marker names a version other than the plx pin: a finding of no requirement, no deviation silences', () => {
  const stale = crossed([site('.', { version: '0.130.0', templates: ['repo-turbo'] })]);
  const expected = [
    {
      problem:
        '`version` in PLEXUS.md is 0.130.0, but mise.toml pins plx 0.131.0; `plx update` moves both together, so undo whichever was edited by hand',
    },
  ];
  assert.deepEqual(findings(stale), expected);
  const deviating = {
    ...stale,
    marker: { declaration: { deviations: ['PLX-Repo/Verbs'], body: reasoned(['PLX-Repo/Verbs']) } },
  };
  assert.deepEqual(findings(deviating), expected);
  assert.equal(diagnose([stale]).failed, 1);
  assert.deepEqual(findings(app({ repo: stale })), [], 'reported once, on the repo');
});

test('a repo with a version but no plx pin, or with templates but no version, fails', () => {
  assert.deepEqual(findings(crossed([ROOT], { pin: undefined })), [
    {
      problem: '`version` in PLEXUS.md is 0.131.0, but mise.toml pins no plx; pin plx at 0.131.0, as `plx update` does',
    },
  ]);
  const tail = 'set `version: 0.131.0` in the root marker, the version mise.toml pins plx at';
  assert.deepEqual(findings(crossed([site('.', { templates: ['repo-turbo'] })])), [
    { problem: `PLEXUS.md sets no \`version\`, though it lists \`templates\`; ${tail}` },
  ]);
  assert.deepEqual(findings(crossed([site('.', { templates: [] })])), [
    { problem: `PLEXUS.md sets no \`version\`, though it lists \`templates\`; ${tail}` },
  ]);
  assert.deepEqual(findings(crossed([site('.'), site('apps/a', { templates: ['app-nextjs'] })])), [
    { problem: `PLEXUS.md sets no \`version\`, though apps/a/PLEXUS.md lists \`templates\`; ${tail}` },
  ]);
  assert.deepEqual(
    findings(crossed([site('.'), site('apps/a', { templates: [] }), site('apps/b', { templates: [] })])),
    [
      {
        problem: `PLEXUS.md sets no \`version\`, though apps/a/PLEXUS.md, apps/b/PLEXUS.md list \`templates\`; ${tail}`,
      },
    ],
  );
  assert.deepEqual(findings(crossed([site('.', { templates: [] })], { pin: undefined })), [
    {
      problem:
        'PLEXUS.md sets no `version`, though it lists `templates`; set `version` in the root marker to the Plexus version the repo is on, and pin plx at it in mise.toml',
    },
  ]);
});

test('a repo whose markers list no templates needs no version', () => {
  assert.deepEqual(findings(crossed([site('.')], { pin: undefined })), []);
  assert.deepEqual(findings(crossed([site('.'), site('apps/a')], { pin: '0.131.0' })), []);
});

test('a nested marker that carries `version` is a finding of the repo, once per marker', () => {
  const nested = (dir: string): MarkerSite => ({ dir, problem: VERSION_NESTED });
  assert.deepEqual(findings(crossed([ROOT, nested('apps/a'), nested('packages/x')])), [
    { problem: `apps/a/PLEXUS.md: ${VERSION_NESTED}` },
    { problem: `packages/x/PLEXUS.md: ${VERSION_NESTED}` },
  ]);
});

test('a marker that cannot be read as configuration is named, unless the repo contract reports it already', () => {
  const broken: MarkerSite[] = [
    { dir: '.', problem: 'marker: `templates` must be a list of template names' },
    { dir: 'apps/a', problem: 'marker: `templates` must be a list of template names' },
  ];
  assert.deepEqual(findings(crossed(broken)), [
    { problem: 'PLEXUS.md: marker: `templates` must be a list of template names' },
    { problem: 'apps/a/PLEXUS.md: marker: `templates` must be a list of template names' },
  ]);
  const reported = crossed(broken, { marker: { problem: 'PLEXUS.md: no frontmatter' } });
  assert.deepEqual(
    findings(reported).filter((f) => f.requirement === undefined),
    [{ problem: 'apps/a/PLEXUS.md: marker: `templates` must be a list of template names' }],
  );
});

test('a key set in both the root marker and a nested one is a finding naming the keys', () => {
  const sites = [
    site('.', { version: '0.131.0', templates: ['repo-turbo'], answers: { tenant: 'plexus', ci: 'github' } }),
    site('apps/a', { templates: ['app-nextjs'], answers: { tenant: 'other', ci: 'x', profile: 'stateless' } }),
    site('apps/b', { answers: { profile: 'stateless' } }),
  ];
  assert.deepEqual(findings(crossed(sites)), [
    {
      problem:
        'apps/a/PLEXUS.md: `tenant`, `ci` are answered in the root marker as well; remove each from one of the two',
    },
  ]);
});

test('the marker checks are skipped in a repo that still tracks a copier answers file, at any depth', () => {
  const failing = [
    site('.', { version: '0.130.0', templates: ['repo-turbo'], answers: { tenant: 'a' } }),
    { dir: 'apps/a', problem: VERSION_NESTED },
    site('apps/b', { answers: { tenant: 'b' } }),
  ];
  assert.equal(findings(crossed(failing)).length, 3, 'the same sites fail once the repo has crossed over');
  for (const answers of ['.copier-answers.yml', 'apps/a/.copier-answers.yml'])
    assert.deepEqual(findings(crossed(failing, { tracked: ['mise.toml', answers] })), [], answers);
  assert.equal(findings(crossed(failing, { tracked: ['docs/.copier-answers.yml.md'] })).length, 3);
});

test('doctor reads the plx pin and the tracked markers, and fails the repo for each marker finding', async () => {
  const tree = ws();
  const web = tree.web as Tree;
  web['PLEXUS.md'] = '---\nversion: 0.130.0\ntemplates: [repo-turbo]\ntenant: acme\nrepo: web\n---\n';
  web['mise.toml'] = '[tools]\n"npm:@plexus-ms/cli" = "0.131.0"\n';
  const site = (web.apps as Tree).site as Tree;
  site['PLEXUS.md'] = '---\nprofile: stateless\nversion: 0.131.0\n---\n';
  const tracked = { '/ws/web': ['PLEXUS.md', 'mise.toml', 'apps/site/PLEXUS.md', 'apps/site/docker/compose.yaml'] };
  const report = await doctorOver(tree, '/ws/web', ALL_TASKS, tracked);
  assert.deepEqual(
    report.units.map((u) => [u.path, u.findings]),
    [
      [
        '.',
        [
          {
            problem:
              '`version` in PLEXUS.md is 0.130.0, but mise.toml pins plx 0.131.0; `plx update` moves both together, so undo whichever was edited by hand',
          },
          { problem: `apps/site/PLEXUS.md: ${VERSION_NESTED}` },
        ],
      ],
      ['apps/site', []],
      ['stack', []],
    ],
  );
});

test('a root marker that cannot be read, beside a nested one that can, is one finding', () => {
  const sites: MarkerSite[] = [
    { dir: '.', problem: 'marker: `templates` must be a list of template names' },
    site('apps/a'),
  ];
  assert.deepEqual(findings(crossed(sites)), [
    { problem: 'PLEXUS.md: marker: `templates` must be a list of template names' },
  ]);
});

test('a repo whose root marker lists the operations template, with no answers file, is the operations repo', async () => {
  const tree = ws();
  (tree.web as Tree)['PLEXUS.md'] = '---\nversion: 0.131.0\ntemplates: [repo-operations]\n---\n';
  (tree.web as Tree)['mise.toml'] = '[tools]\n"npm:@plexus-ms/cli" = "0.131.0"\n';
  const tracked = { '/ws/web': ['PLEXUS.md', 'mise.toml', 'apps/site/docker/compose.yaml'] };
  const report = await doctorOver(tree, '/ws/web', ALL_TASKS, tracked);
  assert.deepEqual(
    report.units.map((u) => [u.path, u.kind]),
    [
      ['.', 'operations'],
      ['apps/site', 'app'],
    ],
  );
});

test('a tracked marker that cannot be read is a finding of its repo and stops no other repo, and only where the checks run', async () => {
  const broken = () => {
    const tree = ws();
    ((tree.web as Tree).apps as Tree).x = { 'PLEXUS.md': {} };
    return tree;
  };
  const tracked = { '/ws/web': ['PLEXUS.md', 'apps/x/PLEXUS.md', 'apps/site/docker/compose.yaml'] };
  const report = await doctorOver(broken(), '/ws', ALL_TASKS, tracked);
  assert.deepEqual(
    report.units
      .filter((u) => u.kind === 'repo' || u.kind === 'operations')
      .map((u) => [u.path, u.findings.map((f) => f.problem)]),
    [
      ['ops', []],
      ['web', ['the tracked PLEXUS.md files could not be read: EISDIR: /ws/web/apps/x/PLEXUS.md']],
    ],
  );
  const onCopier = { '/ws/web': [...(tracked['/ws/web'] ?? []), '.copier-answers.yml'] };
  const skipped = await doctorOver(broken(), '/ws/web', ALL_TASKS, onCopier);
  assert.deepEqual(skipped.units[0]?.findings, []);
});

test('a tracked file holding a conflict marker is a finding of the repo, of no requirement, that no deviation silences', () => {
  const marked = repo({ conflicted: ['apps/a/page.tsx', 'mise.toml'] });
  assert.deepEqual(findings(marked), [
    { problem: '`apps/a/page.tsx` holds a conflict marker' },
    { problem: '`mise.toml` holds a conflict marker' },
  ]);
  const deviating = repo({
    conflicted: ['mise.toml'],
    marker: { declaration: { deviations: ['PLX-Repo/Verbs'], body: reasoned(['PLX-Repo/Verbs']) } },
  });
  assert.deepEqual(findings(deviating), [{ problem: '`mise.toml` holds a conflict marker' }]);
  assert.deepEqual(findings(app({ repo: marked })), [], 'reported once, on the repo');
  assert.equal(diagnose([marked]).failed, 1);
});

test('doctor reads which tracked files hold a conflict marker, and fails the repo for each', async () => {
  const open = '<'.repeat(7);
  const tree = ws();
  const web = tree.web as Tree;
  web['mise.toml'] = `${open} ours\n[tools]\n`;
  web['README.md'] = `Title\n${'='.repeat(7)}\n`;
  const git = (cwd: string, args: string[]) => {
    if (cwd !== '/ws/web') return undefined;
    if (args[0] === 'ls-files') return 'PLEXUS.md\0mise.toml\0README.md\0apps/site/docker/compose.yaml\0';
    if (args[0] === 'grep') return 'mise.toml\0';
    return undefined;
  };
  const mise = miseTasks({ '/ws/web': ALL_TASKS });
  const ctx = new Context({}, fakeIo({ ws: tree }, git, { mise: (cwd) => mise(cwd) }));
  const { facts } = await examine(ctx, '/ws/web');
  const report = diagnose(facts);
  assert.deepEqual(
    report.units.map((u) => [u.path, u.findings]),
    [
      ['.', [{ problem: '`mise.toml` holds a conflict marker' }]],
      ['apps/site', []],
      ['stack', []],
    ],
  );
});

// --- through the public entry point: the layout, the images, the markers ------------------

/** The `web` repo of the workspace with `change` applied to its tree, examined from its root; its stack and repo findings. */
async function webReport(change: (web: Tree) => void, tracked: string[] = []) {
  const tree = ws();
  change(webOf(tree));
  const report = await doctorOver(tree, '/ws/web', ALL_TASKS, {
    '/ws/web': ['PLEXUS.md', 'stack/PLEXUS.md', 'stack/compose.yaml', 'apps/site/PLEXUS.md', ...tracked],
  });
  const of = (path: string) => report.units.find((u) => u.path === path)?.findings ?? [];
  return {
    report,
    of,
    text: (path: string, name?: string) =>
      of(path)
        .filter((f) => !name || f.requirement === name)
        .map((f) => f.problem),
  };
}

/** The root marker of the `web` repo, declaring each of `names` as an environment that promotes from main, written as a person would. */
const declaring = (...names: string[]): string =>
  `---\nrepo: web\nenvironments:\n${names.map((n) => `  ${n}:\n    promotes_from: main\n`).join('')}---\n\n- A repo.\n`;

/**
 * Files put into the stack's directory; the environment each `<name>.yaml` stands for is declared in the repo's root
 * marker, so that what a test is about is not also an undeclared environment.
 */
const withStack = (web: Tree, files: Tree) => {
  web.stack = { ...(web.stack as Tree), ...files };
  const names = Object.keys(files)
    .filter((f) => /^[a-z]+\.yaml$/.test(f) && f !== 'compose.yaml')
    .map((f) => f.slice(0, -'.yaml'.length));
  if (names.length > 0) web['PLEXUS.md'] = declaring(...names);
};
const SITE_SERVICES = `    env_file: [{ path: .env, required: false }, { path: .env.secret, required: false }]
    labels: { plexus.tenant: t }
`;
const compose = (...services: string[]) => `services:\n${services.join('')}`;
const SITE_WEB = `  web:\n    image: ghcr.io/acme/site:\${PLEXUS_TAG:?set}\n${SITE_SERVICES}    ports: ["127.0.0.1:\${PLEXUS_LOOPBACK_PORT:?set}:3000"]\n    healthcheck: { test: [CMD, "true"] }\n`;
const STATEFUL_STACK = '---\nprofile: stateful\n---\n';
const SITE_MIGRATE = `  migrate:\n    image: ghcr.io/acme/site:\${PLEXUS_TAG:?set}\n    profiles: [migrate]\n${SITE_SERVICES}`;

test('PLX-Stack/Layout: a compose file of any of the four names at the root or at any depth under an app, none in node_modules or a dot directory', async () => {
  const { text } = await webReport((web) => {
    web['compose.yaml'] = 'services: {}\n';
    web['docker-compose.yml'] = 'services: {}\n';
    web['compose.dev.yaml'] = 'services: {}\n';
    const site = (web.apps as Tree).site as Tree;
    site['compose.yaml'] = 'services: {}\n';
    site['docker-compose.yml'] = 'services: {}\n';
    site.docker = { 'compose.yaml': 'services: {}\n', Dockerfile: 'FROM node' };
    site.deploy = { 'compose.yml': 'services: {}\n', 'docker-compose.yaml': 'services: {}\n' };
    site.node_modules = { dep: { 'compose.yaml': 'services: {}\n' } };
    site['.cache'] = { 'compose.yaml': 'services: {}\n' };
  }, []);
  const where = (file: string) => (file.includes('/') ? 'inside an app' : "at the repo's root");
  const files = [
    'apps/site/compose.yaml',
    'apps/site/deploy/compose.yml',
    'apps/site/deploy/docker-compose.yaml',
    'apps/site/docker-compose.yml',
    'apps/site/docker/compose.yaml',
    'compose.yaml',
    'docker-compose.yml',
  ];
  assert.deepEqual(
    text('.', 'PLX-Stack/Layout'),
    files.map(
      (f) =>
        `\`${f}\` is a compose file ${where(f)}; a stack's compose file is stack/compose.yaml or stacks/<stack>/compose.yaml`,
    ),
  );
});

test('PLX-Stack/ImageRef: a third party image that shares an app’s name is no app’s; a pinned image in the registry of the repo is', async () => {
  const { text } = await webReport((web) => {
    withStack(web, {
      'compose.yaml': compose(
        SITE_WEB,
        `  cache:\n    image: docker.io/library/site:8\n    labels: { plexus.tenant: t }\n`,
      ),
    });
  });
  assert.deepEqual(text('stack', 'PLX-Stack/ImageRef'), []);
  const pinned = await webReport((web) => {
    withStack(web, {
      'compose.yaml': compose(SITE_WEB, `  old:\n    image: ghcr.io/acme/site:1.0\n    labels: { plexus.tenant: t }\n`),
    });
  });
  assert.deepEqual(pinned.text('stack', 'PLX-Stack/ImageRef'), [
    'service `old`: image `ghcr.io/acme/site:1.0` names the app `site` and is not tagged `${PLEXUS_TAG}`',
  ]);
});

test('PLX-Stack/ImageRef: an app’s image has a registry and an owner', async () => {
  const run = async (image: string) =>
    (
      await webReport((web) =>
        withStack(web, { 'compose.yaml': compose(SITE_WEB.replace('ghcr.io/acme/site:', `${image}:`)) }),
      )
    ).text('stack', 'PLX-Stack/ImageRef');
  assert.deepEqual(await run('ghcr.io/acme/site'), []);
  for (const bad of ['site', 'ghcr.io/site'])
    assert.deepEqual(await run(bad), [
      `service \`web\` runs \`${bad}:\${PLEXUS_TAG:?set}\`, not \`<registry>/<owner>/site:\${PLEXUS_TAG}\``,
    ]);
});

test('PLX-Stack/Marker: a stack with no PLEXUS.md, and one whose frontmatter is broken, fail it alone', async () => {
  const missing = await webReport((web) => delete (web.stack as Tree)['PLEXUS.md']);
  assert.deepEqual(missing.of('stack'), [{ requirement: 'PLX-Stack/Marker', problem: 'no PLEXUS.md' }]);
  const broken = await webReport((web) => withStack(web, { 'PLEXUS.md': '---\na: [\n---\n' }));
  const found = broken.of('stack');
  assert.equal(found.length, 1);
  assert.equal(found[0]?.requirement, 'PLX-Stack/Marker');
  assert.match(found[0]?.problem ?? '', /^PLEXUS\.md: /);
});

test('PLX-Stack/Stateless/NoState: a migrate service alone fails it, and so does a backup label alone', async () => {
  const migrate = await webReport((web) => withStack(web, { 'compose.yaml': compose(SITE_WEB, SITE_MIGRATE) }));
  assert.deepEqual(migrate.text('stack', 'PLX-Stack/Stateless/NoState'), [
    'a stateless stack declares a `migrate` service',
  ]);
  const label = await webReport((web) =>
    withStack(web, {
      'compose.yaml': compose(
        SITE_WEB,
        '  db:\n    image: postgres:18\n    labels: { plexus.tenant: t, plexus.backup: postgres }\n',
      ),
    }),
  );
  assert.deepEqual(label.text('stack', 'PLX-Stack/Stateless/NoState'), [
    'service `db` of a stateless stack carries a `plexus.backup` label',
  ]);
});

test('PLX-Stack/Stateful/BackupLabel: a label names a type the backup script has a handler for', () => {
  const labelled = (labels: Mapping | string[]) =>
    named(
      stack('stateful', { compose: { services: { ...STATEFUL.services, db: { image: 'postgres:18', labels } } } }),
      'PLX-Stack/Stateful/BackupLabel',
    ).map((f) => f.problem);
  assert.deepEqual(labelled({ ...tenant, 'plexus.backup': 'postgres' }), []);
  assert.deepEqual(labelled(['plexus.tenant=acme', 'plexus.backup=postgres']), [], 'labels as a list');
  assert.deepEqual(labelled(tenant), [], 'a data service without the label is not found');
  assert.deepEqual(labelled({ ...tenant, 'plexus.backup': '' }), [
    'service `db` carries `plexus.backup=`, and the backup has no handler for it (it has: postgres)',
  ]);
  // The list and the script name the same types: a handler is a dump_<type> and a verify_<type>.
  const script = readFileSync(
    new URL('../../../ansible/platform/roles/backup/files/plexus-backup', import.meta.url),
    'utf8',
  );
  const functions = (prefix: string) =>
    [...script.matchAll(new RegExp(`^${prefix}_(\\w+)\\(\\)`, 'gm'))].map((m) => m[1]);
  assert.deepEqual(functions('dump'), [...BACKUP_TYPES]);
  assert.deepEqual(functions('verify'), [...BACKUP_TYPES]);
});

test('PLX-Stack/Stateful/Seed: the package.json of the app whose image migrate runs', async () => {
  const seeded = async (manifest: string | undefined) =>
    (
      await webReport((web) => {
        withStack(web, { 'PLEXUS.md': STATEFUL_STACK, 'compose.yaml': compose(SITE_WEB, SITE_MIGRATE) });
        const site = (web.apps as Tree).site as Tree;
        if (manifest === undefined) delete site['package.json'];
        else site['package.json'] = manifest;
      })
    ).text('stack', 'PLX-Stack/Stateful/Seed');
  assert.deepEqual(await seeded('{"scripts":{"seed":"tsx seed.ts"}}'), []);
  assert.deepEqual(await seeded('{"scripts":{}}'), ['apps/site/package.json has no `seed` script']);
  assert.deepEqual(await seeded('not json'), ['apps/site/package.json is not JSON']);
  assert.deepEqual(await seeded(undefined), []);
});

// --- the declaration of the environments ----------------------------------------------

/** The findings of the repo's own unit under one requirement, or of no requirement. */
const declared = async (marker: string | undefined, files: Tree = {}, requirement?: string) => {
  const { text } = await webReport((web) => {
    if (marker !== undefined) web['PLEXUS.md'] = marker;
    web.stack = { ...(web.stack as Tree), ...files };
  });
  return text('.', requirement);
};
const UNDECLARED = (file: string, name: string, rest: string) =>
  `${file} names the environment \`${name}\`, which the root PLEXUS.md does not declare under \`environments\`${rest}`;

test('a repo with stacks and no `environments` and no environment file deploys nothing and passes', async () => {
  const { of } = await webReport(() => {});
  assert.deepEqual(of('.'), []);
});

test('a repo without environments and without stacks passes', async () => {
  const { of } = await webReport((web) => delete web.stack);
  assert.deepEqual(
    of('.').filter((f) => f.requirement?.startsWith('PLX-Stack/') && f.requirement !== 'PLX-Stack/AppInStack'),
    [],
  );
});

test('PLX-Stack/FileNamesDeclared: an environment file that no declaration names is a finding, with or without a declaration', async () => {
  const file = { 'staging.yaml': STAGING };
  assert.deepEqual(await declared(undefined, file, 'PLX-Stack/FileNamesDeclared'), [
    UNDECLARED('stack/staging.yaml', 'staging', '; it declares none'),
  ]);
  assert.deepEqual(await declared(declaring('production'), file, 'PLX-Stack/FileNamesDeclared'), [
    UNDECLARED('stack/staging.yaml', 'staging', '; it declares `production`'),
  ]);
  assert.deepEqual(await declared(declaring('staging'), file, 'PLX-Stack/FileNamesDeclared'), []);
});

test('PLX-Stack/FileNamesDeclared: each file of each stack is named by its own path', async () => {
  const { text } = await webReport((web) => {
    delete web.stack;
    const good = { 'PLEXUS.md': '---\nprofile: stateless\n---\n', 'compose.yaml': compose(SITE_WEB) };
    web.stacks = {
      a: { ...good, 'staging.yaml': STAGING },
      b: { ...good, 'staging.yaml': STAGING, 'qa.yaml': STAGING },
    };
    web['PLEXUS.md'] = declaring('staging');
  });
  assert.deepEqual(text('.', 'PLX-Stack/FileNamesDeclared'), [
    UNDECLARED('stacks/b/qa.yaml', 'qa', '; it declares `staging`'),
  ]);
});

test('PLX-Stack/DeclaredHasFile: a declared environment that no stack has a file for is a finding, one in any stack is enough', async () => {
  assert.deepEqual(
    await declared(declaring('staging', 'production'), { 'staging.yaml': STAGING }, 'PLX-Stack/DeclaredHasFile'),
    ['the environment `production` is declared in the root PLEXUS.md and no stack has a file `production.yaml`'],
  );
  const { text } = await webReport((web) => {
    delete web.stack;
    const good = { 'PLEXUS.md': '---\nprofile: stateless\n---\n', 'compose.yaml': compose(SITE_WEB) };
    web.stacks = { a: good, b: { ...good, 'staging.yaml': STAGING } };
    web['PLEXUS.md'] = declaring('staging');
  });
  assert.deepEqual(text('.', 'PLX-Stack/DeclaredHasFile'), []);
});

test('PLX-Stack/DeclaredHasFile: a repo with no stack that declares an environment fails it', async () => {
  const { text } = await webReport((web) => {
    delete web.stack;
    web['PLEXUS.md'] = declaring('staging');
  });
  assert.deepEqual(text('.', 'PLX-Stack/DeclaredHasFile'), [
    'the environment `staging` is declared in the root PLEXUS.md and no stack has a file `staging.yaml`',
  ]);
});

test('an invalid declaration is a finding of no requirement that gives the reason, and no deviation silences it', async () => {
  const env = (body: string) => `---\nrepo: web\nenvironments:\n${body}---\n`;
  const cases: [string, string, string][] = [
    [
      'a cycle',
      '  a:\n    promotes_from: b\n  b:\n    promotes_from: a\n',
      'the environments `a`, `b` promote from one another in a cycle',
    ],
    [
      'main as a name',
      '  main:\n    promotes_from: main\n',
      '`main` is no environment name: it is the branch environments promote from',
    ],
    [
      'an unknown key',
      '  staging:\n    promotes_from: main\n    host: x\n',
      '`staging`: unknown key `host`; the keys are `promotes_from` and `auto_promote`',
    ],
    ['no source', '  staging: {}\n', '`staging` has no `promotes_from`'],
    [
      'a name that is no word',
      '  Stage-1:\n    promotes_from: main\n',
      '`Stage-1` is no environment name; a name is one lowercase word (letters only, no `-`)',
    ],
    [
      'a source that is not declared',
      '  staging:\n    promotes_from: develop\n',
      '`staging`: `promotes_from` names `develop`, which is neither `main` nor a declared environment',
    ],
    [
      'auto_promote that is no boolean',
      '  staging:\n    promotes_from: main\n    auto_promote: soon\n',
      '`staging`: `auto_promote` is not a boolean',
    ],
  ];
  for (const [what, body, reason] of cases) {
    const { of } = await webReport((web) => {
      web['PLEXUS.md'] = env(body);
    });
    assert.ok(
      of('.').some((f) => f.requirement === undefined && f.problem === reason),
      `${what}: ${of('.')
        .map((f) => f.problem)
        .join('; ')}`,
    );
  }
  const silenced = await webReport((web) => {
    web['PLEXUS.md'] =
      '---\nrepo: web\ndeviations: [PLX-Stack/DeclaredHasFile]\nenvironments:\n  staging:\n    promotes_from: develop\n---\n\n- `PLX-Stack/DeclaredHasFile`: the reason.\n';
  });
  assert.ok(
    silenced.of('.').some((f) => f.requirement === undefined && f.problem.includes('`promotes_from` names `develop`')),
  );
});

test('a root marker that cannot be read is reported once, not again as a problem of the declaration', async () => {
  const { of } = await webReport((web) => {
    web['PLEXUS.md'] = '---\nenvironments: [\n---\n';
  });
  assert.equal(
    of('.').filter((f) => f.problem.startsWith('PLEXUS.md: ')).length,
    1,
    of('.')
      .map((f) => f.problem)
      .join('; '),
  );
});

test('two stacks: what is wrong with one is reported on it and not on the other', async () => {
  const { of } = await webReport((web) => {
    delete web.stack;
    const good = { 'PLEXUS.md': '---\nprofile: stateless\n---\n', 'compose.yaml': compose(SITE_WEB) };
    web.stacks = {
      a: good,
      b: {
        ...good,
        'compose.yaml':
          compose(SITE_WEB.replace('labels: { plexus.tenant: t }', 'labels: {}')) +
          '  ghost:\n    image: ghcr.io/acme/ghost:${PLEXUS_TAG}\n',
      },
    };
  });
  assert.deepEqual(of('stacks/a'), []);
  assert.deepEqual(
    of('stacks/b').map((f) => f.requirement),
    ['PLX-Stack/ImageRef', 'PLX-Stack/TenantLabel', 'PLX-Stack/TenantLabel'],
  );
});

test('PLX-Stack/AppInStack: of two apps, only the one no stack runs is reported', async () => {
  const { of } = await webReport((web) => {
    (web.apps as Tree).mailer = { Dockerfile: 'FROM node', 'PLEXUS.md': '---\n---\n' };
  });
  assert.deepEqual(of('apps/site'), []);
  assert.deepEqual(
    of('apps/mailer').map((f) => f.requirement),
    ['PLX-Stack/AppInStack'],
  );
});

test('PLX-Stack/NoCommittedSecrets: a tracked .env is reported beside a repo name that is missing', async () => {
  const { text } = await webReport((web) => (web['PLEXUS.md'] = MARKER), ['stack/.env']);
  assert.deepEqual(text('.', 'PLX-Stack/NoCommittedSecrets'), ['the source repo tracks `stack/.env`']);
  assert.equal(text('.').includes(NO_NAME), true);
});

// --- the repo's name ----------------------------------------------------------------------

const NO_NAME =
  "the repo has stack/, whose name is the repo's, and the root PLEXUS.md has no `repo` key naming it; set `repo` in the root PLEXUS.md to the repo's name";
const unnamed: RepoStacks = {
  root: '/r',
  apps: [],
  stacks: [],
  problems: [{ code: 'no-repo-name', message: NO_NAME }],
};

test('a repo whose stack/ cannot be named fails, with a finding of no requirement that no deviation silences', () => {
  assert.deepEqual(findings(repo({ stacks: unnamed })), [{ problem: NO_NAME }]);
  assert.deepEqual(
    findings(
      repo({
        stacks: unnamed,
        marker: { declaration: { deviations: ['PLX-Repo/Verbs'], body: reasoned(['PLX-Repo/Verbs']) } },
      }),
    ),
    [{ problem: NO_NAME }],
  );
});

test('doctor reads the repo name from the root marker: stack/ with no `repo` key fails, with it passes', async () => {
  const tracked = { '/ws/web': ['PLEXUS.md', 'stack/compose.yaml'] };
  const withStack = (marker: string) => {
    const tree = ws();
    const web = webOf(tree);
    web['PLEXUS.md'] = marker;
    web.stack = { 'compose.yaml': 'services:\n  db:\n    image: postgres:16\n' };
    return tree;
  };
  const unkeyed = await doctorOver(withStack(MARKER), '/ws/web', ALL_TASKS, tracked);
  assert.deepEqual(
    unkeyed.units[0]?.findings.map((f) => f.problem),
    [NO_NAME],
  );
  assert.equal(unkeyed.failed, 1);
  const keyed = await doctorOver(withStack('---\nrepo: web\n---\n\n- A repo.\n'), '/ws/web', ALL_TASKS, tracked);
  assert.deepEqual(keyed.units[0]?.findings, []);
});

test('`repo` is a question like any other: a root marker whose templates do not ask it holds a stray key', () => {
  const root = site('.', { version: '0.131.0', templates: ['repo-turbo'], answers: { tenant: 'acme', repo: 'shop' } });
  assert.deepEqual(withTemplates([root]), [{ problem: UNKNOWN_ROOT('repo') }]);
  assert.deepEqual(strayKeys([root], QUESTIONED), [{ dir: '.', key: 'repo' }]);
  const asked = bundle({ 'repo-turbo': 'questions:\n  tenant: {default: acme}\n  repo: {default: ""}\n' });
  assert.deepEqual(findings(crossed([root], { templates: asked })), []);
});

// --- the marker against the templates this plx bundles -------------------------------------

/** A template as the engine reads it: its manifest, which names the template, and no files. */
const template = (name: string, manifest = ''): Template =>
  new Map([['template.yml', { bytes: new TextEncoder().encode(`name: ${name}\n${manifest}`), mode: REGULAR | 0o644 }]]);

/** The templates a plx bundles, by name, each with the manifest lines given. */
const bundle = (manifests: Record<string, string>): Bundled => ({
  trees: new Map(Object.entries(manifests).map(([name, manifest]) => [name, template(name, manifest)])),
  render,
});

const BUNDLED = bundle({ 'repo-turbo': '', 'app-nextjs': '' });

test('a name in templates that this plx does not bundle is a finding naming the marker and the template', () => {
  const sites = [
    site('.', { version: '0.131.0', templates: ['repo-turbo', 'ghost'] }),
    site('apps/a', { templates: ['app-nextjs', 'spectre'] }),
  ];
  assert.deepEqual(findings(crossed(sites, { templates: BUNDLED })), [
    {
      problem:
        'PLEXUS.md: `templates` names `ghost`, which this plx does not bundle (it bundles `app-nextjs`, `repo-turbo`)',
    },
    {
      problem:
        'apps/a/PLEXUS.md: `templates` names `spectre`, which this plx does not bundle (it bundles `app-nextjs`, `repo-turbo`)',
    },
  ]);
});

test('names that this plx bundles pass, and an empty list too', () => {
  const sites = [ROOT, site('apps/a', { templates: ['app-nextjs'] }), site('apps/b', { templates: [] })];
  assert.deepEqual(findings(crossed(sites, { templates: BUNDLED })), []);
});

test('the template names are not checked where no bundled templates are given, or before the repo has crossed over', () => {
  const sites = [site('.', { version: '0.131.0', templates: ['ghost'] })];
  assert.deepEqual(findings(crossed(sites)), []);
  const onCopier = crossed(sites, { templates: BUNDLED, tracked: ['.copier-answers.yml'] });
  assert.deepEqual(findings(onCopier), []);
});

const QUESTIONED = bundle({
  'repo-turbo': 'questions:\n  tenant: {default: acme}\n  ci: {default: github}\n',
  'app-nextjs': 'questions:\n  profile: {default: stateless}\nreads:\n  tenant:\n  region: {default: eu}\n',
});
const withTemplates = (sites: MarkerSite[]) => findings(crossed(sites, { templates: QUESTIONED }));
const UNKNOWN_ROOT = (key: string) =>
  `PLEXUS.md: \`${key}\` is neither reserved nor a question or read of a template that a marker of the repo lists`;

test('a key of the root marker that no listed template owns or reads is a finding', () => {
  const root = site('.', { version: '0.131.0', templates: ['repo-turbo'], answers: { tenant: 'acme', colour: 'red' } });
  assert.deepEqual(withTemplates([root]), [{ problem: UNKNOWN_ROOT('colour') }]);
});

test('every key of the markers is checked, each finding naming its marker', () => {
  const root = site('.', { version: '0.131.0', templates: ['repo-turbo'], answers: { tenant: 'acme', shade: 1 } });
  const nested = site('apps/a', { templates: ['app-nextjs'], answers: { profile: 'stateless', hue: 2 } });
  assert.deepEqual(withTemplates([root, nested]), [
    { problem: UNKNOWN_ROOT('shade') },
    { problem: 'apps/a/PLEXUS.md: `hue` is neither reserved nor a question or read of a template it lists' },
  ]);
});

test('a repo-turbo marker passes with and without turbo_cache_host, and a URL there is a finding', async () => {
  const real: Bundled = {
    trees: new Map([['repo-turbo', await readTree(join(templatesRoot(), 'repo-turbo'))]]),
    render,
  };
  const marker = (answers: Record<string, unknown>) =>
    findings(crossed([site('.', { version: '0.131.0', templates: ['repo-turbo'], answers })], { templates: real }));
  assert.deepEqual(marker({ tenant: 'acme' }), []);
  assert.deepEqual(marker({ tenant: 'acme', turbo_cache_host: '' }), []);
  assert.deepEqual(marker({ tenant: 'acme', turbo_cache_host: 'ci-cache.example.internal' }), []);
  assert.deepEqual(marker({ tenant: 'acme', turbo_cache_host: 'http://ci-cache:8585' }), [
    {
      problem:
        'PLEXUS.md: `turbo_cache_host` of repo-turbo: A host name or IPv4 address, as in ci-cache.example.internal, or empty',
    },
  ]);
});

test('a marker answering on-prem or hybrid is reported in one line that names byom, and one answering byom is not', async () => {
  const names = ['repo-turbo', 'repo-operations'];
  const real: Bundled = {
    trees: new Map(await Promise.all(names.map(async (n) => [n, await readTree(join(templatesRoot(), n))] as const))),
    render,
  };
  for (const name of names) {
    const marker = (ci_strategy: string) =>
      findings(
        crossed([site('.', { version: '0.131.0', templates: [name], answers: { tenant: 'acme', ci_strategy } })], {
          templates: real,
        }),
      );
    assert.deepEqual(marker('byom'), [], name);
    assert.deepEqual(marker('github'), [], name);
    for (const old of ['on-prem', 'hybrid'])
      assert.deepEqual(
        marker(old),
        [{ problem: `PLEXUS.md: \`ci_strategy\` is \`${old}\`, an old name of \`byom\`; answer \`byom\`` }],
        `${name} ${old}`,
      );
  }
});

test('the Plexus version a template reads is no answer: a marker that names it is an unknown key, and one that does not passes', async () => {
  const real: Bundled = {
    trees: new Map([
      ['repo-turbo', await readTree(join(templatesRoot(), 'repo-turbo'))],
      ['repo-operations', await readTree(join(templatesRoot(), 'repo-operations'))],
    ]),
    render,
  };
  for (const [template, answers] of [
    ['repo-turbo', { tenant: 'acme' }],
    ['repo-operations', { tenant: 'acme' }],
  ] as const) {
    const marker = (extra: Record<string, unknown>) =>
      findings(
        crossed([site('.', { version: '0.131.0', templates: [template], answers: { ...answers, ...extra } })], {
          templates: real,
        }),
      );
    assert.deepEqual(marker({}), [], template);
    assert.deepEqual(marker({ _plexus_version: '0.131.0' }), [{ problem: UNKNOWN_ROOT('_plexus_version') }], template);
  }
});

test('a marker holding ci_jobs_strategy that differs from what ci_strategy gives is reported, and one that agrees, or none, is not', async () => {
  const names = ['repo-turbo', 'repo-operations'];
  const real: Bundled = {
    trees: new Map(await Promise.all(names.map(async (n) => [n, await readTree(join(templatesRoot(), n))] as const))),
    render,
  };
  for (const name of names) {
    const marker = (answers: Record<string, unknown>) =>
      findings(
        crossed([site('.', { version: '0.131.0', templates: [name], answers: { tenant: 'acme', ...answers } })], {
          templates: real,
        }),
      );
    assert.deepEqual(marker({ ci_strategy: 'byom' }), [], name);
    assert.deepEqual(marker({ ci_strategy: 'byom', ci_jobs_strategy: 'byom' }), [], name);
    assert.deepEqual(marker({ ci_strategy: 'byom', ci_jobs_strategy: 'github' }), [
      { problem: `PLEXUS.md: \`ci_jobs_strategy\` of ${name}: follows ci_strategy and is never answered` },
    ]);
  }
});

test('a marker that still holds ci_registry, a question no template asks any more, is an unknown key', async () => {
  const names = ['repo-turbo', 'repo-operations'];
  const real: Bundled = {
    trees: new Map(await Promise.all(names.map(async (n) => [n, await readTree(join(templatesRoot(), n))] as const))),
    render,
  };
  for (const name of names) {
    const root = site('.', {
      version: '0.131.0',
      templates: [name],
      answers: { tenant: 'acme', ci_strategy: 'github', ci_registry: 'own' },
    });
    assert.deepEqual(findings(crossed([root], { templates: real })), [{ problem: UNKNOWN_ROOT('ci_registry') }], name);
  }
});

test('the root marker may hold answers that a template of a nested site owns or reads', () => {
  const root = site('.', {
    version: '0.131.0',
    templates: ['repo-turbo'],
    answers: { tenant: 'acme', profile: 'stateful', region: 'us' },
  });
  assert.deepEqual(withTemplates([root, site('apps/a', { templates: ['app-nextjs'] })]), []);
});

test('a nested marker may answer a read of its templates that no template owns there', () => {
  const nested = site('apps/a', { templates: ['app-nextjs'], answers: { tenant: 'acme', region: 'us' } });
  assert.deepEqual(withTemplates([ROOT, nested]), []);
});

test('a nested marker may not answer what only the root marker templates own', () => {
  const nested = site('apps/a', { templates: ['app-nextjs'], answers: { tenant: 'acme', ci: 'forgejo' } });
  assert.deepEqual(withTemplates([ROOT, nested]), [
    { problem: 'apps/a/PLEXUS.md: `ci` is neither reserved nor a question or read of a template it lists' },
  ]);
});

test('a marker that lists no templates is not checked for keys: its keys are what its app states', () => {
  const root = site('.', { version: '0.131.0', templates: ['repo-turbo'], answers: { tenant: 'acme' } });
  assert.deepEqual(withTemplates([root, site('apps/third', { answers: { profile: 'stateful', anything: 1 } })]), []);
  assert.deepEqual(withTemplates([site('.', { version: '0.131.0', answers: { whatever: 1 } })]), []);
});

test('a template that this plx does not bundle owns no key', () => {
  const nested = site('apps/a', { templates: ['ghost'], answers: { profile: 'stateless' } });
  assert.deepEqual(withTemplates([ROOT, nested]), [
    {
      problem:
        'apps/a/PLEXUS.md: `templates` names `ghost`, which this plx does not bundle (it bundles `app-nextjs`, `repo-turbo`)',
    },
    { problem: 'apps/a/PLEXUS.md: `profile` is neither reserved nor a question or read of a template it lists' },
  ]);
});

// --- the answers against their questions ------------------------------------------------

const TYPED = bundle({
  'repo-turbo': `questions:
  port: {type: int, default: 3000}
  size: {choices: [s, m], default: s}
  word: {default: ok, validator: "{% if word == 'bad' %}no bad words{% endif %}"}
  need: {help: Say who it is}
`,
  'app-nextjs': 'reads:\n  need:\n  region:\n',
});
const answering = (answers: Record<string, unknown>, nested?: MarkerSite) =>
  findings(
    crossed(
      [
        site('.', { version: '0.131.0', templates: ['repo-turbo'], answers: { need: 'me', ...answers } }),
        ...(nested ? [nested] : []),
      ],
      {
        templates: TYPED,
      },
    ),
  );

test('answers that are valid for their questions pass, a number in a string cast as the engine casts it', () => {
  assert.deepEqual(answering({ port: '220', size: 'm', word: 'fine' }), []);
});

test('an answer of the wrong type, outside the choices or refused by the validator is a finding naming the marker and the question', () => {
  assert.deepEqual(answering({ port: 'abc', size: 'xl', word: 'bad' }), [
    { problem: 'PLEXUS.md: `port` of repo-turbo: "abc" is no int' },
    { problem: 'PLEXUS.md: `size` of repo-turbo: "xl" is not one of s, m' },
    { problem: 'PLEXUS.md: `word` of repo-turbo: no bad words' },
  ]);
});

test('a question without a default that the marker does not answer is a finding with its help', () => {
  const root = site('.', { version: '0.131.0', templates: ['repo-turbo'] });
  assert.deepEqual(findings(crossed([root], { templates: TYPED })), [
    { problem: 'PLEXUS.md: `need` of repo-turbo: no answer and no default: Say who it is' },
  ]);
});

test("a nested marker is validated with the root marker's answers and its own, and a read nobody answers is a finding", () => {
  const nested = site('apps/a', { templates: ['app-nextjs'], answers: {} });
  assert.deepEqual(answering({}, nested), [
    {
      problem:
        'apps/a/PLEXUS.md: `region` of app-nextjs: app-nextjs reads region, which no template of the render owns and no answer gives',
    },
  ]);
  assert.deepEqual(answering({ region: 'eu' }, nested), []);
});

test('an answer the root marker gives is validated once, not again for each nested site', () => {
  const nested = (dir: string) => site(dir, { templates: ['app-nextjs'] });
  assert.deepEqual(answering({ region: 'eu', port: 'abc' }, nested('apps/a')).length, 1);
  const two = findings(
    crossed(
      [
        site('.', {
          version: '0.131.0',
          templates: ['repo-turbo'],
          answers: { need: 'me', region: 'eu', port: 'abc' },
        }),
        nested('apps/a'),
        nested('apps/b'),
      ],
      { templates: TYPED },
    ),
  );
  assert.equal(two.length, 1);
});

test('a manifest error that the engine reports of a bundled template is no finding of the marker', () => {
  // An unreadable template of the bundle never gets here: readTemplate refuses it, and doctor fails.
  const broken = bundle({ 'repo-turbo': 'questions: 3\n' });
  const root = site('.', { version: '0.131.0', templates: ['repo-turbo'] });
  assert.deepEqual(findings(crossed([root], { templates: broken })), []);
});

test('answers are not validated where no templates are given, or for a marker with a doubled key', () => {
  const root = site('.', { version: '0.131.0', templates: ['repo-turbo'], answers: { port: 'abc' } });
  assert.deepEqual(findings(crossed([root])), []);
  const doubled = findings(
    crossed(
      [
        site('.', { version: '0.131.0', templates: ['repo-turbo'], answers: { need: 'me', region: 'a' } }),
        site('apps/a', { templates: ['app-nextjs'], answers: { region: 'b' } }),
      ],
      { templates: TYPED },
    ),
  );
  assert.deepEqual(doubled.length, 1, 'the doubled key alone');
});

test('doctor reads the templates this plx bundles from disk and runs the marker checks against them', async () => {
  const tree = ws();
  const web = tree.web as Tree;
  web['PLEXUS.md'] =
    '---\nversion: 0.131.0\ntemplates: [repo-turbo, ghost]\ntenant: plexus\nci_strategy: cloud\nstray: 1\n---\n';
  web['mise.toml'] = '[tools]\n"npm:@plexus-ms/cli" = "0.131.0"\n';
  const tracked = { '/ws/web': ['PLEXUS.md', 'mise.toml', 'apps/site/docker/compose.yaml'] };
  const report = await doctorOver(tree, '/ws/web', ALL_TASKS, tracked);
  const problems = report.units[0]?.findings.map((f) => f.problem) ?? [];
  assert.ok(
    problems.some((p) => p?.includes('`templates` names `ghost`, which this plx does not bundle')),
    `${problems}`,
  );
  assert.ok(
    problems.some((p) => p?.includes('`stray` is neither reserved nor a question')),
    `${problems}`,
  );
  assert.ok(
    problems.some((p) => p?.includes('`ci_strategy` of repo-turbo')),
    `${problems}`,
  );
});

const turboMarker = (answers: string) =>
  marked(`---\nversion: 0.130.0\ntemplates: [repo-turbo]\ntenant: plexus\n${answers}---\n`);
const problemsOf = async (tree: Tree) =>
  (await doctorOver(tree, '/ws/web', ALL_TASKS, CROSSED, {}, '0.130.0')).units[0]?.findings.map((f) => f.problem);

test('the reviewers and the interval are answers of updates: beside repo-turbo alone each is a finding', async () => {
  const answers = 'pr_reviewers: alice\nupdate_max_age: 3\n';
  assert.deepEqual(await problemsOf(turboMarker(answers)), [
    UNKNOWN_ROOT('pr_reviewers'),
    UNKNOWN_ROOT('update_max_age'),
  ]);
  const listed = marked(`---\nversion: 0.130.0\ntemplates: [repo-turbo, updates]\ntenant: plexus\n${answers}---\n`);
  assert.deepEqual(await problemsOf(listed), []);
});

// --- the version, the root's resolved answers, who is named, and when the bundle is read ------

const CROSSED = { '/ws/web': ['PLEXUS.md', 'mise.toml', 'apps/site/docker/compose.yaml'] };
const PIN_130 = '[tools]\n"npm:@plexus-ms/cli" = "0.130.0"\n';
const marked = (marker: string) => {
  const tree = ws();
  delete (tree.web as Tree).stack;
  (tree.web as Tree)['PLEXUS.md'] = marker;
  (tree.web as Tree)['mise.toml'] = PIN_130;
  return tree;
};
const BROKEN = '---\nversion: 0.130.0\ntemplates: [repo-turbo, ghost]\ntenant: plexus\nstray: 1\n---\n';

test("the marker checks against the templates run where the running plx is the root marker's version", async () => {
  const report = await doctorOver(marked(BROKEN), '/ws/web', ALL_TASKS, CROSSED, {}, '0.130.0');
  assert.ok(report.units[0]?.findings.some((f) => f.problem?.includes('`stray` is neither reserved')));
});

test("they are skipped, and a line says so, where the running plx is not the root marker's version", async () => {
  const report = await doctorOver(marked(BROKEN), '/ws/web', ALL_TASKS, CROSSED, {}, '0.131.0');
  assert.deepEqual(report.units[0]?.findings, []);
  assert.deepEqual(report.units[0]?.hints, [
    'the markers are not checked against the templates: this plx is 0.131.0, the root marker names version 0.130.0; run the plx that version pins',
  ]);
  const unset = await doctorOver(
    marked('---\ntemplates: [repo-turbo]\n---\n'),
    '/ws/web',
    ALL_TASKS,
    CROSSED,
    {},
    '0.131.0',
  );
  assert.deepEqual(unset.units[0]?.hints, [
    'the markers are not checked against the templates: this plx is 0.131.0, the root marker names no version, so there is nothing to check this plx against',
  ]);
});

test('the bundled templates are read only for a repo in which a marker lists templates', async () => {
  const listing = await doctorOver(marked(BROKEN), '/ws/web', ALL_TASKS, CROSSED, {}, '0.130.0');
  assert.ok((listing.facts[0] as RepoFacts).templates);
  for (const marker of ['---\nversion: 0.130.0\n---\n', '---\nversion: 0.130.0\ntemplates: []\n---\n']) {
    const report = await doctorOver(marked(marker), '/ws/web', ALL_TASKS, CROSSED, {}, '0.130.0');
    const facts = report.facts[0] as RepoFacts;
    assert.equal(facts.templates, undefined, marker);
    assert.equal(facts.rootAnswers, undefined, marker);
  }
});

test("the root marker's resolved answers, defaults included, are read from the templates", async () => {
  const valid = marked('---\nversion: 0.130.0\ntemplates: [repo-turbo]\ntenant: plexus\n---\n');
  const report = await doctorOver(valid, '/ws/web', ALL_TASKS, CROSSED, {}, '0.130.0');
  assert.equal((report.facts[0] as RepoFacts).rootAnswers?.ci_strategy, 'github');
});

const DEFAULTED = bundle({
  'repo-turbo': 'questions:\n  tenant: {default: acme}\n',
  'app-nextjs': 'questions:\n  profile: {choices: [stateless, stateful], default: stateless}\nreads:\n  tenant:\n',
});
const rootOf = (answers: Record<string, unknown>, templates = ['repo-turbo']) =>
  site('.', { version: '0.131.0', templates, answers });
const nestedApp = (dir: string, answers: Record<string, unknown> = {}) =>
  site(dir, { templates: ['app-nextjs'], answers });

test('a nested template reads what a root template defaults and the root marker does not state', () => {
  const sites = [rootOf({}), nestedApp('apps/a')];
  const unresolved = findings(crossed(sites, { templates: DEFAULTED }));
  assert.equal(unresolved.length, 1, "with the root marker's raw keys alone, the read is unmet");
  assert.deepEqual(findings(crossed(sites, { templates: DEFAULTED, rootAnswers: { tenant: 'acme' } })), []);
});

test("an invalid root answer to a nested template's question is one finding, named at the root marker", () => {
  const sites = [rootOf({ tenant: 'a', profile: 'bogus' }), nestedApp('apps/a'), nestedApp('apps/b')];
  assert.deepEqual(findings(crossed(sites, { templates: DEFAULTED })), [
    { problem: 'PLEXUS.md: `profile` of app-nextjs: "bogus" is not one of stateless, stateful' },
  ]);
});

test('an invalid answer of a nested marker is named at that marker alone', () => {
  const sites = [rootOf({ tenant: 'a' }), nestedApp('apps/a', { profile: 'bogus' }), nestedApp('apps/b')];
  assert.deepEqual(findings(crossed(sites, { templates: DEFAULTED })), [
    { problem: 'apps/a/PLEXUS.md: `profile` of app-nextjs: "bogus" is not one of stateless, stateful' },
  ]);
});

test("a nested marker's own answer wins over the root's resolved one for the same key", () => {
  const sized = bundle({
    'repo-turbo': 'questions:\n  size: {default: xl}\n',
    'app-nextjs': 'questions:\n  size: {choices: [s, m], default: s}\n',
  });
  const sites = [rootOf({}), nestedApp('apps/a', { size: 'm' })];
  assert.deepEqual(findings(crossed(sites, { templates: sized, rootAnswers: { size: 'xl' } })), []);
});

test('a root marker that lists no templates is checked for keys where a nested marker lists some', () => {
  const root = rootOf({ tenant: 'a', profile: 'stateful', stray: 1 }, []);
  assert.deepEqual(findings(crossed([root, nestedApp('apps/a')], { templates: DEFAULTED })), [
    { problem: UNKNOWN_ROOT('stray') },
  ]);
});

// --- environment files ---------------------------------------------------------

const FROM_ENV = `  web:
    image: ghcr.io/acme/site:\${PLEXUS_TAG:?set}
${SITE_SERVICES}    ports: ["127.0.0.1:\${PLEXUS_LOOPBACK_PORT:?set}:3000"]
    healthcheck: { test: [CMD, "true"] }
    environment:
      MODE: \${MODE}
      SENTRY: \${SENTRY_DSN:-}
      REGION: \${REGION:-eu}
      PROJECT: \${COMPOSE_PROJECT_NAME}
      ESCAPED: $\${NOT_A_VARIABLE}
`;
const PRODUCTION =
  'host: 192.0.2.1\nhostname: shop.example.com\nenv:\n  MODE: production\nsecrets:\n  API_TOKEN: op://acme/shop/token\n';
const STAGING =
  'host: 192.0.2.2\nhostname: staging.shop.example.com\nenv:\n  MODE: staging\nsecrets:\n  API_TOKEN: op://acme/shop-staging/token\n';

/** What the stack's doctor unit finds that belongs to no requirement, over a stack with these files. */
async function environmentFindings(files: Tree) {
  const { of } = await webReport((web) => withStack(web, files));
  return of('stack')
    .filter((f) => ENVIRONMENT_REQUIREMENTS.includes(f.requirement ?? ''))
    .map((f) => f.problem);
}
const ENVIRONMENT_REQUIREMENTS = [
  'PLX-Stack/EnvironmentFile',
  'PLX-Stack/EnvironmentParity',
  'PLX-Stack/EnvironmentCoverage',
  'PLX-Stack/HostnamePort',
];
const environmentFiles = (over: Tree = {}): Tree => ({
  'compose.yaml': compose(FROM_ENV),
  'production.yaml': PRODUCTION,
  'staging.yaml': STAGING,
  ...over,
});

test('a stack of two environments that list the same names, cover the compose file and agree on the port passes', async () => {
  const { of } = await webReport((web) => withStack(web, environmentFiles()));
  assert.deepEqual(of('stack'), []);
});

test('a stack without environment files is held to none of the environment checks', async () => {
  assert.deepEqual(await environmentFindings({ 'compose.yaml': compose(FROM_ENV) }), []);
});

test('an environment file with an unknown key, no host, a secret that is no pointer or a name that is no word fails', async () => {
  const cases: [string, string, RegExp][] = [
    ['staging', `${STAGING}port: 1\n`, /staging\.yaml: unknown key `port`/],
    ['staging', STAGING.replace('host: 192.0.2.2\n', ''), /staging\.yaml: has no `host`/],
    [
      'staging',
      STAGING.replace('op://acme/shop-staging/token', 'plain'),
      /staging\.yaml: `secrets` `API_TOKEN` is no `op:\/\/` pointer/,
    ],
    ['pre-prod', STAGING, /pre-prod\.yaml: `pre-prod` is no environment name; a name is one lowercase word/],
    ['Staging', STAGING, /Staging\.yaml: `Staging` is no environment name/],
  ];
  for (const [name, text, problem] of cases) {
    const files = environmentFiles(name === 'staging' ? { 'staging.yaml': text } : { [`${name}.yaml`]: text });
    const found = (await environmentFindings(files)).filter((p) => problem.test(p));
    assert.equal(found.length, 1, `${name}: ${text}`);
  }
});

test('environment files that list different names under env or under secrets fail, naming the file and the name', async () => {
  const env = await environmentFindings(
    environmentFiles({ 'staging.yaml': STAGING.replace('  MODE: staging\n', '  MODE: staging\n  EXTRA: x\n') }),
  );
  assert.deepEqual(env, ['production.yaml lists no `EXTRA` under `env`, which staging.yaml does'].sort());
  const secrets = await environmentFindings(
    environmentFiles({ 'staging.yaml': `${STAGING}  OTHER: op://acme/shop/other\n` }),
  );
  assert.deepEqual(secrets, ['production.yaml lists no `OTHER` under `secrets`, which staging.yaml does'].sort());
});

test("a variable the compose file requires that an environment lists nowhere fails; the platform's variables and defaults are exempt", async () => {
  const missing = await environmentFindings(
    environmentFiles({
      'production.yaml': PRODUCTION.replace('  MODE: production\n', ''),
      'staging.yaml': STAGING.replace('  MODE: staging\n', ''),
    }),
  );
  assert.deepEqual(missing.sort(), [
    'compose.yaml requires `MODE`, which production.yaml does not list under `env`',
    'compose.yaml requires `MODE`, which staging.yaml does not list under `env`',
  ]);
  const alone = await environmentFindings(
    environmentFiles({
      'compose.yaml': compose(FROM_ENV.replace('${MODE}', '${PLEXUS_LOOPBACK_PORT}')),
      'production.yaml': PRODUCTION.replace('  MODE: production\n', ''),
      'staging.yaml': STAGING.replace('  MODE: staging\n', ''),
    }),
  );
  assert.deepEqual(alone, []);
});

/** What doctor says of an interpolated name under `PLEXUS_` that the platform does not provide. */
const UNPROVIDED_FINDING = (name: string) =>
  `compose.yaml interpolates \`${name}\`: a compose file can interpolate only the names under \`PLEXUS_\` that the platform provides to it (\`PLEXUS_LOOPBACK_PORT\`, and \`PLEXUS_TAG\` at the end of an image), and no environment file can list another; an image carries its own variables to its container, not to the compose file; an app reads what its image carries (\`PLEXUS_BUILD_COMMIT_HASH\`, \`PLEXUS_TURBO_BUILD_HASH\`, \`PLEXUS_SEMANTIC_VERSION\`) from its container's own environment, and the compose file interpolates none of them`;

test('a compose file that interpolates a name under PLEXUS_ that the platform does not provide, in any spelling, fails once, with words that lead to no dead end', async () => {
  const cases: [string, string][] = [
    ['PLEXUS_COMMIT_SHA', '${PLEXUS_COMMIT_SHA}'],
    ['PLEXUS_COMMIT_SHA', '${PLEXUS_COMMIT_SHA:-}'],
    ['PLEXUS_COMMIT_SHA', '${PLEXUS_COMMIT_SHA-x}'],
    ['PLEXUS_COMMIT_SHA', '${PLEXUS_COMMIT_SHA:+x}'],
    ['PLEXUS_COMMIT_SHA', '${PLEXUS_COMMIT_SHA:?set}'],
    ['PLEXUS_COMMIT_SHA', '$PLEXUS_COMMIT_SHA'],
    ['PLEXUS_COMMIT_SHA', '${OTHER:-${PLEXUS_COMMIT_SHA}}'],
    ['PLEXUS_BUILD_COMMIT_HASH', '${PLEXUS_BUILD_COMMIT_HASH:-}'],
    ['PLEXUS_SEMANTIC_VERSION', '${PLEXUS_SEMANTIC_VERSION}'],
    ['PLEXUS_TYPO', '${PLEXUS_TYPO}'],
  ];
  for (const [name, spelling] of cases) {
    const found = await environmentFindings(
      environmentFiles({ 'compose.yaml': compose(FROM_ENV.replace('${MODE}', () => spelling)) }),
    );
    assert.deepEqual(
      found.filter((p) => p.includes(name)),
      [UNPROVIDED_FINDING(name)],
      `${spelling}: ${found.join('\n')}`,
    );
  }
});

const TAG_FINDING =
  "compose.yaml interpolates `PLEXUS_TAG` anywhere but at the end of a service's `image`, with nothing after it and no default: the commit of a deploy reaches no container; an app reads what its image carries (`PLEXUS_BUILD_COMMIT_HASH`, `PLEXUS_TURBO_BUILD_HASH`, `PLEXUS_SEMANTIC_VERSION`) from its container's own environment";

test('PLEXUS_TAG outside the image of a service fails once; in that image it is no finding', async () => {
  for (const spelling of ['${PLEXUS_TAG}', '${PLEXUS_TAG:-x}', '$PLEXUS_TAG', '${OTHER:-${PLEXUS_TAG}}']) {
    const found = await environmentFindings(
      environmentFiles({ 'compose.yaml': compose(FROM_ENV.replace('${MODE}', () => spelling)) }),
    );
    assert.deepEqual(
      found.filter((p) => p.includes('PLEXUS_TAG')),
      [TAG_FINDING],
      `${spelling}: ${found.join('\n')}`,
    );
  }
  assert.deepEqual(
    (await environmentFindings(environmentFiles())).filter((p) => p.includes('PLEXUS_TAG')),
    [],
  );
});

test('the names the platform provides, and an escaped $${…}, are no finding of an interpolated PLEXUS_ name', async () => {
  for (const spelling of [
    '${PLEXUS_LOOPBACK_PORT}',
    '${COMPOSE_PROJECT_NAME}',
    '$${PLEXUS_COMMIT_SHA}',
    '$$PLEXUS_COMMIT_SHA',
  ]) {
    const found = await environmentFindings(
      environmentFiles({ 'compose.yaml': compose(FROM_ENV.replace('${MODE}', () => spelling)) }),
    );
    assert.deepEqual(
      found.filter((p) => p.includes('interpolates')),
      [],
      spelling,
    );
  }
});

test('a reference nested in a default is no required variable of the file, but for one that fails where unset: `:?` and `?`', async () => {
  const required = async (spelling: string) => requiredBy(compose(FROM_ENV.replace('${MODE}', () => spelling)));
  assert.deepEqual(await required('${OTHER:-${NESTED}}'), []);
  assert.deepEqual(await required('${OTHER:-$NESTED}'), [], 'a bare $NAME inside a default');
  assert.deepEqual(await required('${OTHER:-{x}${NESTED}}'), [], 'a default with a brace of its own');
  assert.deepEqual(await required('${OTHER:-${NESTED:?m}}'), ['NESTED']);
  assert.deepEqual(await required('${OTHER:+${NESTED:?m}}'), ['NESTED']);
  assert.deepEqual(await required('${OTHER:-{x}${NESTED:?m}}'), ['NESTED']);
  assert.deepEqual(await required('${OTHER:-${NESTED?m}}'), ['NESTED']);
});

test('an app image with something after the tag, or a default, is told the tag stands at the end of an image and nowhere else', async () => {
  for (const image of ['ghcr.io/acme/site:${PLEXUS_TAG}-debug', 'ghcr.io/acme/site:${PLEXUS_TAG:-latest}']) {
    const found = await environmentFindings(
      environmentFiles({
        'compose.yaml': compose(FROM_ENV.replace('ghcr.io/acme/site:${PLEXUS_TAG:?set}', () => image)),
      }),
    );
    assert.deepEqual(
      found.filter((p) => p.includes('PLEXUS_TAG')),
      [TAG_FINDING],
      image,
    );
  }
});

test('a variable the compose file requires and an environment lists only under secrets is not covered: compose fills it from .env', async () => {
  const swapped = environmentFiles({
    'production.yaml':
      'host: 192.0.2.1\nhostname: shop.example.com\nsecrets:\n  API_TOKEN: op://a/b/c\n  MODE: op://a/b/mode\n',
    'staging.yaml': STAGING,
  });
  const found = await environmentFindings(swapped);
  assert.ok(
    found.includes(
      'compose.yaml requires `MODE`, which production.yaml lists under `secrets` only; a secret is not interpolated: a service reads it from its environment, which `env_file` fills, so interpolate no secret',
    ),
    found.join('\n'),
  );
  assert.ok(!found.some((p) => p.includes('list it under `env`')), 'never to commit a secret as a plain value');
});

test('PLX-Stack/HostnamePort: the environment files of a stack all set hostname or all leave it out, said once', async () => {
  const mixed = await environmentFindings(
    environmentFiles({ 'staging.yaml': STAGING.replace('hostname: staging.shop.example.com\n', '') }),
  );
  assert.deepEqual(mixed, [
    "`hostname` is set in production.yaml and left out of staging.yaml; a stack's environment files all set it or none does",
  ]);
  const none = await environmentFindings(
    environmentFiles({ 'production.yaml': NO_HOSTNAME(PRODUCTION), 'staging.yaml': NO_HOSTNAME(STAGING) }),
  );
  assert.deepEqual(none, []);
});

/** The variables the compose file requires, as production.yaml is told, over the compose file `text`. */
async function requiredBy(text: string): Promise<string[]> {
  const found = await environmentFindings(environmentFiles({ 'compose.yaml': text }));
  return found.flatMap((p) => /^compose\.yaml requires `(\w+)`, which production\.yaml/.exec(p)?.[1] ?? []).sort();
}
const ENV_ONLY = FROM_ENV.replace(/ {6}MODE: .*\n/, '');

test('every value of the compose file is read for the variables it requires, as compose reads it: top-level volumes, networks, x- fields and lists, not keys', async () => {
  const extra = `  extra:
    image: postgres:16
    command: ["run", "\${IN_LIST}"]
    environment:
      BARE: $BARE_VARIABLE
    labels:
      "\${IN_KEY}": value
x-note: \${IN_X_FIELD}
volumes:
  data:
    name: \${IN_VOLUME}
networks:
  back:
    name: \${IN_NETWORK}
`;
  const needed = await requiredBy(compose(ENV_ONLY.replace(/ {4}environment:\n$/, '')) + extra);
  assert.deepEqual(needed, ['BARE_VARIABLE', 'IN_LIST', 'IN_NETWORK', 'IN_VOLUME', 'IN_X_FIELD']);
});

test('a variable with a default or an alternative is not required, in any of the four forms; one with an error message is', async () => {
  const extra = `  extra:
    image: postgres:16
    environment:
      A: \${DEFAULT_DASH-x}
      B: \${DEFAULT_COLON_DASH:-x}
      C: \${ALT_PLUS+x}
      D: \${ALT_COLON_PLUS:+x}
      E: \${MESSAGE:?say}
      F: \${MESSAGE_PLAIN?say}
      G: \${PLAIN}
`;
  const needed = await requiredBy(compose(ENV_ONLY.replace(/ {4}environment:\n$/, '')) + extra);
  assert.deepEqual(needed, ['MESSAGE', 'MESSAGE_PLAIN', 'PLAIN']);
});

test('one bad value in an environment file is one finding: no `lists no` line follows from it', async () => {
  const cases: [string, string, string][] = [
    ['an empty file', '', 'staging.yaml: is empty; it needs a `host`'],
    ['no YAML', 'host: [\n', 'staging.yaml: not valid YAML: '],
    ['no map', '- a\n', 'staging.yaml: is not a map of `host`, `hostname`, `env` and `secrets`'],
    [
      'an env value that is no string',
      STAGING.replace('MODE: staging', 'MODE: 3'),
      'staging.yaml: `env` `MODE` is not a string; quote it',
    ],
    [
      'a null env value',
      STAGING.replace('MODE: staging', 'MODE:'),
      'staging.yaml: `env` `MODE` is not a string; quote it',
    ],
    [
      'a secret that is no string',
      STAGING.replace('op://acme/shop-staging/token', '3'),
      'staging.yaml: `secrets` `API_TOKEN` is no `op://` pointer',
    ],
  ];
  for (const [what, text, expected] of cases) {
    const found = await environmentFindings(environmentFiles({ 'staging.yaml': text }));
    assert.equal(found.length, 1, `${what}: ${found.join('\n')}`);
    assert.ok(found[0]?.startsWith(expected), `${what}: ${found[0]}`);
  }
});

test('a name under both env and secrets, and a name the platform supplies, are findings of the file', async () => {
  const both = await environmentFindings(
    environmentFiles({ 'staging.yaml': `${STAGING}  MODE: op://acme/shop/mode\n` }),
  );
  assert.ok(both.includes('staging.yaml: `MODE` is listed under both `env` and `secrets`'), both.join('\n'));
  const platform = await environmentFindings(
    environmentFiles({ 'staging.yaml': STAGING.replace('env:\n', 'env:\n  PLEXUS_TAG: x\n') }),
  );
  assert.ok(
    platform.includes('staging.yaml: `PLEXUS_TAG` is supplied by the platform; remove it'),
    platform.join('\n'),
  );
});

test('a `<name>.yml` file in a stack directory is a finding of the stack', async () => {
  const found = await environmentFindings(environmentFiles({ 'preview.yml': 'host: 192.0.2.3\n' }));
  assert.deepEqual(found, ['preview.yml: name it preview.yaml']);
});

test('an environment that could not be read is left out of the comparisons with the others', async () => {
  const found = await environmentFindings(environmentFiles({ 'staging.yaml': '' }));
  assert.equal(found.length, 1, found.join('\n'));
});

/** The stack's findings over a compose file and environment files. */
async function stackFindings(files: Tree) {
  const { of } = await webReport((web) => withStack(web, files));
  return of('stack');
}
const NO_PORT = FROM_ENV.replace(/ {4}ports: .*\n/, '');
const NO_HOSTNAME = (text: string) => text.replace(/hostname: .*\n/, '');

test('PLX-Stack/SinglePort: with environment files that all lack a hostname a stack binds no port and passes, once', async () => {
  const found = await stackFindings(
    environmentFiles({
      'compose.yaml': compose(NO_PORT),
      'production.yaml': NO_HOSTNAME(PRODUCTION),
      'staging.yaml': NO_HOSTNAME(STAGING),
    }),
  );
  assert.deepEqual(found, []);
});

test('PLX-Stack/SinglePort: without environment files a stack still binds exactly one port', async () => {
  const found = await stackFindings({ 'compose.yaml': compose(NO_PORT) });
  assert.deepEqual(
    found.map((f) => [f.requirement, f.problem]),
    [['PLX-Stack/SinglePort', 'no service binds `PLEXUS_LOOPBACK_PORT`: the stack serves no port']],
  );
});

test('PLX-Stack/SinglePort: a stack whose environments have a hostname and binds no port fails once, by SinglePort alone', async () => {
  const found = await stackFindings(environmentFiles({ 'compose.yaml': compose(NO_PORT) }));
  assert.deepEqual(
    found.map((f) => [f.requirement, f.problem]),
    [
      [
        'PLX-Stack/SinglePort',
        'no service binds `PLEXUS_LOOPBACK_PORT`, which the environments with a `hostname` need',
      ],
    ],
  );
});

test('PLX-Stack/SinglePort: a stack whose environments have no hostname and binds the port fails once, by SinglePort alone', async () => {
  const found = await stackFindings(
    environmentFiles({ 'production.yaml': NO_HOSTNAME(PRODUCTION), 'staging.yaml': NO_HOSTNAME(STAGING) }),
  );
  assert.deepEqual(
    found.map((f) => [f.requirement, f.problem]),
    [
      [
        'PLX-Stack/SinglePort',
        'service `web` binds `PLEXUS_LOOPBACK_PORT`, but no environment of the stack has a `hostname`',
      ],
    ],
  );
});

test('PLX-Stack/SinglePort: with environment files a stack that binds two port mappings fails once, by SinglePort', async () => {
  const twice = FROM_ENV.replace(/( {4}ports: )(.*)\n/, '$1[$2, "127.0.0.1:${PLEXUS_LOOPBACK_PORT:?set}:3001"]\n');
  const found = await stackFindings(environmentFiles({ 'compose.yaml': compose(twice) }));
  const single = found.filter((f) => f.requirement === 'PLX-Stack/SinglePort');
  assert.equal(single.length, 1, found.map((f) => f.problem).join('\n'));
  assert.equal(found.length, 1);
});

test('a name under the reserved prefix is one finding of its file, and not also reported as missing from the other files', async () => {
  const found = await environmentFindings(
    environmentFiles({ 'staging.yaml': STAGING.replace('env:\n', 'env:\n  PLEXUS_OWN: x\n') }),
  );
  assert.deepEqual(found, ['staging.yaml: `PLEXUS_OWN` is under the reserved prefix `PLEXUS_`; remove it']);
});

test('a name the platform supplies, or listed under both maps, is not also reported as missing from the other files', async () => {
  const platform = await environmentFindings(
    environmentFiles({ 'staging.yaml': STAGING.replace('env:\n', 'env:\n  PLEXUS_TAG: x\n') }),
  );
  assert.deepEqual(platform, ['staging.yaml: `PLEXUS_TAG` is supplied by the platform; remove it']);
  const both = await environmentFindings(
    environmentFiles({ 'staging.yaml': `${STAGING}  MODE: op://acme/shop/mode\n` }),
  );
  assert.deepEqual(both, ['staging.yaml: `MODE` is listed under both `env` and `secrets`']);
});

test('a malformed host is one finding of the file', async () => {
  const found = await environmentFindings(
    environmentFiles({ 'staging.yaml': STAGING.replace('192.0.2.2', 'ssh://192.0.2.2') }),
  );
  assert.equal(found.length, 1);
  assert.match(found[0] ?? '', /^staging\.yaml: `host` is not `\[user@\]address\[:port\]`/);
});

test('the findings on environment files cite their requirements, and a deviation of the stack silences each', async () => {
  const cases: [string, Tree, string][] = [
    ['PLX-Stack/EnvironmentFile', environmentFiles({ 'staging.yaml': `${STAGING}port: 1\n` }), 'unknown key'],
    ['PLX-Stack/EnvironmentFile', environmentFiles({ 'preview.yml': 'host: 192.0.2.3\n' }), 'name it preview.yaml'],
    [
      'PLX-Stack/EnvironmentFile',
      environmentFiles({ 'staging.yaml': STAGING.replace('192.0.2.2', 'ssh://x') }),
      '`host` is not',
    ],
    [
      'PLX-Stack/EnvironmentParity',
      environmentFiles({ 'staging.yaml': STAGING.replace('  MODE: staging\n', '') }),
      'lists no `MODE`',
    ],
    [
      'PLX-Stack/EnvironmentCoverage',
      environmentFiles({
        'staging.yaml': STAGING.replace('  MODE: staging\n', ''),
        'production.yaml': PRODUCTION.replace('  MODE: production\n', ''),
      }),
      'requires `MODE`',
    ],
    [
      'PLX-Stack/HostnamePort',
      environmentFiles({ 'staging.yaml': NO_HOSTNAME(STAGING) }),
      '`hostname` is set in production.yaml',
    ],
  ];
  for (const [name, files, text] of cases) {
    const { of } = await webReport((web) => withStack(web, files));
    const found = of('stack').filter((f) => f.requirement === name);
    assert.ok(
      found.some((f) => f.problem.includes(text)),
      `${name}: ${text}`,
    );
    const silenced = await webReport((web) => {
      withStack(web, files);
      (web.stack as Tree)['PLEXUS.md'] =
        `---\nprofile: stateless\ndeviations: [${name}]\n---\n\n- \`${name}\`: because.\n`;
    });
    assert.deepEqual(
      silenced.of('stack').filter((f) => f.requirement === name && !f.problem.startsWith('listed under')),
      [],
      name,
    );
  }
});

test('one fault, one finding: env that is no map, an empty hostname, and hostnames that differ', async () => {
  const noMap = await environmentFindings(
    environmentFiles({ 'staging.yaml': STAGING.replace(/env:\n {2}MODE: staging\n/, 'env: [a]\n') }),
  );
  assert.equal(noMap.length, 1, noMap.join('\n'));
  assert.match(noMap[0] ?? '', /^staging\.yaml: `env` is not a map/);
  const noSecretsMap = await environmentFindings(
    environmentFiles({ 'staging.yaml': STAGING.replace(/secrets:\n.*\n/, 'secrets: x\n') }),
  );
  assert.equal(noSecretsMap.length, 1, noSecretsMap.join('\n'));
  const empty = await stackFindings(
    environmentFiles({ 'staging.yaml': STAGING.replace(/hostname: .*\n/, 'hostname: ""\n') }),
  );
  assert.deepEqual(
    empty.map((f) => [f.requirement, f.problem]),
    [['PLX-Stack/EnvironmentFile', 'staging.yaml: `hostname` is not a non-empty string']],
  );
  const mixed = await stackFindings(
    environmentFiles({ 'compose.yaml': compose(NO_PORT), 'staging.yaml': NO_HOSTNAME(STAGING) }),
  );
  assert.deepEqual(
    mixed.map((f) => f.requirement),
    ['PLX-Stack/HostnamePort'],
  );
});

test('a cyclic alias in compose.yaml is reported as a compose file that cannot be read, and doctor survives it', async () => {
  const { of } = await webReport((web) =>
    withStack(web, {
      'compose.yaml': `x-a: &a\n  self: *a\nservices:\n  web:\n    image: ghcr.io/acme/site:\${PLEXUS_TAG:?set}\n    labels: *a\n`,
    }),
  );
  const found = of('stack').filter((f) => f.requirement === 'PLX-Stack/Compose');
  assert.equal(found.length, 1);
  assert.match(found[0]?.problem ?? '', /aliases form a cycle/);
});

test('a deviation under a requirement the standard removed is told so, and the index no longer names it', () => {
  // Joined at run time, as a removed name must not read as a citation of the compendium's.
  const removed = [['PLX-Stack', 'PathPrefix'].join('/'), ['PLX-Ingress', 'PrefixInRecord'].join('/')];
  for (const name of removed) {
    assert.equal(bundledIndex().citable.includes(name), false, `${name} is in the index`);
    // Also with an index that still names it, as an earlier version's does.
    for (const index of [KNOWN, new Set([...KNOWN, name])])
      assert.deepEqual(diagnose([stack('stateless', {}, [name])], index).units[0]?.findings, [
        {
          requirement: name,
          problem:
            'listed under `deviations`, but this requirement was removed from the standard: the deviation can go',
        },
      ]);
  }
});

test('a deviation under a name released in an earlier version is told what it is now', () => {
  // Joined at run time, as the old name must not read as a citation of the compendium's.
  const old = ['PLX-Stack', 'NoCommittedValues'].join('/');
  const stale = new Set([...KNOWN, old]);
  const found = diagnose([stack('stateless', {}, [old])], stale).units[0]?.findings;
  assert.deepEqual(found, [
    {
      requirement: old,
      problem: 'listed under `deviations`, but no requirement has this name: it is now `PLX-Stack/NoCommittedSecrets`',
    },
  ]);
  // The old name silences nothing: the check of the new name still runs.
  const tracked = repo({
    tracked: ['stack/.env'],
    marker: { declaration: { deviations: [old], body: reasoned([old]) } },
  });
  assert.ok(
    diagnose([tracked], stale).units[0]?.findings.some((f) => f.requirement === 'PLX-Stack/NoCommittedSecrets'),
  );
});
