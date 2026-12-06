// plx new on scratch directories: fixture templates for the behaviour, the
// bundled ones for the two sites the verb exists for. The birth commands go
// through the Context's injected Io, which here records them and runs nothing;
// git, which the verb reads the enclosing repo with, goes to the real one.
import assert from 'node:assert/strict';
import { chmodSync, cpSync, existsSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { after, test } from 'node:test';
import {
  apply,
  Context,
  declareEnvironments,
  diagnose,
  examine,
  newSite,
  readDeclaredEnvironments,
  realIo,
  templatesRoot,
} from './index.ts';
import { writeVersionFiles } from './templateVersion.ts';
import { git, quietContext, repoWith, scratchDir, templatesAt, text, write } from './testing/siteRepo.ts';

const scratch = scratchDir('new');
after(scratch.remove);

const VERSION = '0.131.0';

const TEMPLATES = {
  shop: {
    manifest: [
      'name: shop',
      'questions:',
      '  tenant:',
      '    type: str',
      '    help: The tenant slug',
      '  city:',
      '    help: Where the shop is',
      '    default: Oslo',
      '  stalls:',
      '    type: int',
      '    default: 2',
      'birth:',
      '  - [git, init]',
      '  - [mise, trust]',
      '',
    ].join('\n'),
    files: {
      'PLEXUS.md.jinja': '- A shop of {{ tenant }}.\n',
      'sign.txt.jinja': '{{ tenant }} in {{ city }}\n',
      'run.sh': '#!/bin/sh\n',
      'stalls/.gitkeep': '',
    },
  },
  stall: {
    manifest: [
      'name: stall',
      'reads:',
      '  tenant:',
      'questions:',
      '  goods:',
      '    help: What the stall sells',
      '  profile:',
      '    default: stateless',
      '',
    ].join('\n'),
    files: { 'PLEXUS.md.jinja': '- A stall of {{ tenant }}.\n', 'goods.txt.jinja': '{{ goods }} of {{ tenant }}\n' },
  },
  kiosk: {
    manifest: ['name: kiosk', 'reads:', '  tenant:', '  city:', ''].join('\n'),
    files: { 'PLEXUS.md.jinja': '- A kiosk.\n', 'kiosk.txt.jinja': '{{ tenant }} in {{ city }}\n' },
  },
  rooted: {
    manifest: ['name: rooted', 'questions:', '  city:', '    default: Rome', ''].join('\n'),
    files: { 'PLEXUS.md.jinja': '- Rooted.\n' },
  },
  orphan: {
    manifest: ['name: orphan', 'reads:', '  tenant:', 'questions:', '  profile:', '    default: stateless', ''].join(
      '\n',
    ),
    files: { 'PLEXUS.md.jinja': '- Orphan.\n', 'profile.txt.jinja': '{{ profile }} of {{ tenant }}\n' },
  },
  toggle: {
    manifest: [
      'name: toggle',
      'questions:',
      '  on:',
      '    type: bool',
      '    default: false',
      '  extra:',
      '    default: x',
      '    when: "{{ on }}"',
      '',
    ].join('\n'),
    files: { 'PLEXUS.md.jinja': '- Toggle.\n' },
  },
  reader: {
    manifest: ['name: reader', 'reads:', '  stalls:', ''].join('\n'),
    files: { 'reader.txt.jinja': '{{ stalls }}\n' },
  },
  quoted: {
    manifest: ['name: quoted', 'birth:', '  - [echo, "a b;c"]', '  - ["true"]', ''].join('\n'),
    files: { 'PLEXUS.md.jinja': '- Quoted.\n' },
  },
  nomarker: {
    manifest: ['name: nomarker', ''].join('\n'),
    files: { 'a.txt': 'a\n' },
  },
};

/** A Context whose Io runs nothing but git: what it was asked to run, with what had been narrated by then. */
function recording(options = { yes: true }, fails: (command: string) => boolean = () => false) {
  const stderr = new PassThrough();
  let narrated = '';
  stderr.on('data', (chunk) => {
    narrated += chunk.toString();
  });
  const ran: { command: string; args: string[]; cwd?: string; narrated: string; tree: boolean }[] = [];
  const real = realIo();
  const ctx = new Context(options, {
    ...real,
    stderr,
    exec: async (command, args, execOptions) => {
      if (command === 'git' && args[0] === 'rev-parse') return real.exec(command, args, execOptions);
      ran.push({
        command,
        args,
        cwd: execOptions?.cwd,
        narrated,
        tree: existsSync(join(execOptions?.cwd ?? '', 'PLEXUS.md')),
      });
      if (fails(command)) throw new Error(`${command} failed`);
      return '';
    },
  });
  return { ctx, ran, narrated: () => narrated };
}

const roots = () => {
  const root = templatesAt(scratch.fresh('templates'), TEMPLATES);
  chmodSync(join(root, 'shop', 'files', 'run.sh'), 0o755);
  return root;
};

const create = (target: string, templates: string[], answers: Record<string, unknown>, root: string) =>
  ({ dir: target, templates, answers, plxVersion: VERSION, root }) as const;

test('a repo is written with its marker: the version, the templates and every resolved answer', async () => {
  const root = roots();
  const target = scratch.fresh('repo');
  const { ctx } = recording();
  const created = await newSite(ctx, create(target, ['shop'], { tenant: 'acme' }, root));
  assert.equal(text(target, 'sign.txt'), 'acme in Oslo\n');
  assert.equal(
    text(target, 'PLEXUS.md'),
    '---\nversion: 0.131.0\ntemplates: [shop]\ncity: Oslo\nstalls: 2\ntenant: acme\n---\n\n- A shop of acme.\n',
  );
  assert.equal(created.kind, 'repo');
  assert.deepEqual(created.answers, { tenant: 'acme', city: 'Oslo', stalls: 2 });
  assert.deepEqual(created.files, ['PLEXUS.md', 'run.sh', 'sign.txt', 'stalls/.gitkeep']);
});

test('the executable bit of a template file reaches the new file', async () => {
  const root = roots();
  const target = scratch.fresh('repo');
  await newSite(recording().ctx, create(target, ['shop'], { tenant: 'acme' }, root));
  const { statSync } = await import('node:fs');
  assert.ok((statSync(join(target, 'run.sh')).mode & 0o100) !== 0);
});

test('an existing empty directory takes the site, a directory with anything in it does not', async () => {
  const root = roots();
  const empty = scratch.fresh('empty');
  mkdirSync(empty);
  await newSite(recording().ctx, create(empty, ['shop'], { tenant: 'acme' }, root));
  assert.equal(text(empty, 'sign.txt'), 'acme in Oslo\n');

  const full = scratch.fresh('full');
  mkdirSync(full);
  write(full, { 'mine.txt': 'mine\n' });
  await assert.rejects(newSite(recording().ctx, create(full, ['shop'], { tenant: 'acme' }, root)), /not empty/);
  assert.equal(text(full, 'mine.txt'), 'mine\n');
});

test('a path that is a file is refused', async () => {
  const root = roots();
  const dir = scratch.fresh('file');
  write(dir, { 'x.txt': 'x\n' });
  await assert.rejects(newSite(recording().ctx, create(join(dir, 'x.txt'), ['shop'], { tenant: 'a' }, root)));
});

test('a missing answer is an error listing every missing question with its help, and nothing is written or run', async () => {
  const root = roots();
  const target = scratch.fresh('missing');
  const { ctx, ran } = recording();
  await assert.rejects(newSite(ctx, create(target, ['shop', 'stall'], {}, root)), (error: Error) => {
    assert.match(error.message, /tenant/);
    assert.match(error.message, /The tenant slug/);
    assert.match(error.message, /goods/);
    assert.match(error.message, /What the stall sells/);
    return true;
  });
  const { existsSync } = await import('node:fs');
  assert.equal(existsSync(target), false);
  assert.deepEqual(ran, []);
});

test('the birth commands run in the target directory, each printed before it runs, in the order of the manifest', async () => {
  const root = roots();
  const target = scratch.fresh('birth');
  const { ctx, ran } = recording();
  const created = await newSite(ctx, create(target, ['shop'], { tenant: 'acme' }, root));
  assert.deepEqual(
    ran.map(({ command, args, cwd }) => ({ command, args, cwd })),
    [
      { command: 'git', args: ['init'], cwd: target },
      { command: 'mise', args: ['trust'], cwd: target },
    ],
  );
  assert.match(ran[0]?.narrated ?? '', /\$ \(cd .*birth-\d+ && git init\)\n$/);
  assert.match(ran[1]?.narrated ?? '', /mise trust\)\n$/);
  assert.deepEqual(created.birth, [
    ['git', 'init'],
    ['mise', 'trust'],
  ]);
  const { existsSync } = await import('node:fs');
  assert.ok(existsSync(join(target, 'sign.txt')), 'the tree is written before the commands run');
});

test('a dry run writes nothing and runs nothing, and says what it would run', async () => {
  const root = roots();
  const target = scratch.fresh('dry');
  const { ctx, ran, narrated } = recording({ dryRun: true });
  const created = await newSite(ctx, create(target, ['shop'], { tenant: 'acme' }, root));
  const { existsSync } = await import('node:fs');
  assert.equal(existsSync(target), false);
  assert.deepEqual(ran, []);
  assert.match(narrated(), /\[dry-run\] \$ \(cd .*dry-\d+ && git init\)/);
  assert.equal(created.written, false);
  assert.deepEqual(created.files, ['PLEXUS.md', 'run.sh', 'sign.txt', 'stalls/.gitkeep']);
});

test('given answers that no template owns or reads are reported unused and are no error', async () => {
  const root = roots();
  const target = scratch.fresh('unused');
  const created = await newSite(recording().ctx, create(target, ['shop'], { tenant: 'acme', cty: 'Rome' }, root));
  assert.deepEqual(created.unused, ['cty']);
  assert.ok(!text(target, 'PLEXUS.md').includes('cty'));
});

test('a render without a marker is refused: the marker is where the answers go', async () => {
  const root = roots();
  const target = scratch.fresh('nomarker');
  await assert.rejects(newSite(recording().ctx, create(target, ['nomarker'], {}, root)), /PLEXUS\.md/);
});

test('an unknown template is refused naming the root', async () => {
  const root = roots();
  await assert.rejects(
    newSite(recording().ctx, create(scratch.fresh('unknown'), ['barn'], {}, root)),
    new RegExp(`no template barn in ${root}`),
  );
});

/** A repo whose root marker is the shop's, with the stall's directory not yet there. */
function shopRepo(extraMarker = '') {
  return repoWith(scratch.fresh('shoprepo'), {
    'PLEXUS.md': `---\nversion: ${VERSION}\ntemplates: [shop]\ntenant: acme\ncity: Oslo\nstalls: 2\n${extraMarker}---\n\n- A shop.\n`,
  });
}

test('an app in a repo is rendered with the root marker’s answers and gets its own marker without a version', async () => {
  const root = roots();
  const repo = shopRepo();
  const target = join(repo, 'apps', 'fruit');
  const created = await newSite(recording().ctx, create(target, ['stall'], { goods: 'apples' }, root));
  assert.equal(text(target, 'goods.txt'), 'apples of acme\n');
  assert.equal(
    text(target, 'PLEXUS.md'),
    '---\ntemplates: [stall]\ngoods: apples\nprofile: stateless\n---\n\n- A stall of acme.\n',
  );
  assert.equal(created.kind, 'app');
  assert.deepEqual(created.answers, { goods: 'apples', profile: 'stateless' });
});

test('an app refuses an answer that the root marker answers already, and writes nothing', async () => {
  const root = roots();
  const repo = shopRepo();
  const target = join(repo, 'apps', 'fruit');
  await assert.rejects(
    newSite(recording().ctx, create(target, ['stall'], { goods: 'apples', tenant: 'other' }, root)),
    /`tenant`.*root marker/,
  );
  const { existsSync } = await import('node:fs');
  assert.equal(existsSync(target), false);
});

test('an app in a repo whose root marker is not committed yet reads it from the working tree', async () => {
  const root = roots();
  const repo = scratch.fresh('fresh');
  mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'main');
  write(repo, { 'PLEXUS.md': `---\nversion: ${VERSION}\ntemplates: [shop]\ntenant: acme\n---\n` });
  const created = await newSite(
    recording().ctx,
    create(join(repo, 'apps', 'fruit'), ['stall'], { goods: 'pears' }, root),
  );
  assert.equal(created.kind, 'app');
  assert.equal(text(repo, 'apps/fruit/goods.txt'), 'pears of acme\n');
});

test('a directory inside a repo whose root has no marker is a new repo of its own', async () => {
  const root = roots();
  const outer = repoWith(scratch.fresh('outer'), { README: 'x\n' });
  const created = await newSite(recording().ctx, create(join(outer, 'inner'), ['shop'], { tenant: 'acme' }, root));
  assert.equal(created.kind, 'repo');
  assert.match(text(outer, 'inner/PLEXUS.md'), /^---\nversion: 0\.131\.0\n/);
});

// The two sites the verb exists for, from the bundled templates.
const bundled = createRequire(import.meta.url)('../package.json') as { version: string };

/**
 * A newborn of repo-turbo with updates beside it, named `shop`, its birth faked and git made by hand: the app finds its
 * repo by git. It declares no environment.
 */
async function bornTurbo() {
  const target = scratch.fresh('turbo');
  const { ctx, ran } = recording();
  const created = await newSite(ctx, {
    dir: target,
    templates: ['repo-turbo', 'updates'],
    answers: { tenant: 'acme', repo: 'shop' },
    plxVersion: bundled.version,
    root: templatesRoot(),
  });
  git(target, 'init', '-q', '-b', 'main');
  return { target, ran, created };
}

/** `plx new` of the bundled `templates` at `dir` inside a repo. */
const nested = (dir: string, templates: string[], answers: Record<string, unknown>) =>
  newSite(recording().ctx, { dir, templates, answers, plxVersion: bundled.version, root: templatesRoot() });

/** What the doctor finds in `target`, each finding as `<unit>: <problem>`, and how many units it looked at. */
async function doctorOf(target: string): Promise<{ findings: string[]; units: number }> {
  // The doctor reads what git tracks, and lists the tasks of a mise.toml that `mise trust` (faked) would have trusted.
  process.env.MISE_TRUSTED_CONFIG_PATHS = target;
  try {
    git(target, 'add', '-A');
    const { facts } = await examine(new Context({}, realIo()), target, bundled.version);
    const report = diagnose(facts);
    return {
      findings: report.units.flatMap((u) => u.findings.map((f) => `${u.path}: ${f.problem}`)),
      units: report.units.length,
    };
  } finally {
    delete process.env.MISE_TRUSTED_CONFIG_PATHS;
  }
}

test('a repo from repo-turbo with updates beside it, an app from app-nextjs and a stack from stack in it: the trees and the markers, and the newborn repo that declares no environment passes the doctor', async () => {
  const { target, ran, created: repo } = await bornTurbo();
  assert.equal(repo.kind, 'repo');
  // Without an environment nothing deploys, so there is no workflow of the environments' branches.
  assert.deepEqual(repo.files, [
    '.github/workflows/on_commit.yml',
    '.github/workflows/on_pr.yml',
    '.github/workflows/plx-update.yml',
    '.gitignore',
    'PLEXUS.md',
    'apps/.gitkeep',
    'biome.json',
    'hk.pkl',
    'mise.toml',
    'package.json',
    'packages/.gitkeep',
    'pnpm-workspace.yaml',
    'renovate.json',
    'turbo.json',
    'turbow',
  ]);
  assert.deepEqual(
    ran.map((r) => [r.command, ...r.args].join(' ')),
    [
      'git init --initial-branch=main',
      'mise trust',
      'mise install',
      'mise exec -- npx corepack use pnpm@12',
      'mise exec -- pnpm add --workspace-root --save-dev --save-exact @biomejs/biome',
    ],
  );
  const marker = text(target, 'PLEXUS.md');
  assert.match(marker, new RegExp(`^---\\nversion: ${bundled.version}\\ntemplates: \\[repo-turbo, updates\\]\\n`));
  assert.match(marker, /\nci_strategy: github\n/);
  assert.match(marker, /\npr_reviewers: ""\n/);
  assert.match(marker, /\nupdate_max_age: 7\n/);
  assert.match(marker, /\ntenant: acme\n/);
  assert.match(marker, /\nrepo: shop\n/);

  const app = await nested(join(target, 'apps', 'web'), ['app-nextjs'], { name: 'web' });
  assert.equal(app.kind, 'app');
  const appMarker = text(target, 'apps/web/PLEXUS.md');
  assert.match(appMarker, /^---\ntemplates: \[app-nextjs\]\nmigrates: false\nname: web\n---\n\n/);
  assert.ok(!appMarker.includes('version'));
  assert.ok(!appMarker.includes('tenant'));
  assert.ok(!appMarker.includes('profile'));
  assert.deepEqual(app.files, [
    '.dockerignore',
    '.gitignore',
    'Dockerfile',
    'PLEXUS.md',
    'next.config.ts',
    'package.json',
    'postcss.config.mjs',
    'src/app/healthz/route.ts',
    'src/app/layout.tsx',
    'src/app/page.tsx',
    'tsconfig.json',
    'turbo.json',
  ]);

  const stack = await nested(join(target, 'stack'), ['stack'], { apps: 'web' });
  assert.deepEqual(stack.files, ['PLEXUS.md', 'compose.yaml']);
  assert.match(text(target, 'stack/PLEXUS.md'), /^---\ntemplates: \[stack\]\nprofile: stateless\n---\n\n/);
  assert.match(
    text(target, 'stack/compose.yaml'),
    /^ {4}image: ghcr\.io\/acme\/web:\$\{PLEXUS_TAG:\?set by the deploy\}$/m,
  );

  const report = await doctorOf(target);
  assert.deepEqual(report.findings, []);
  assert.equal(report.units, 3);
});

test('a repo born with environments holds the declaration in its marker, read back as given; its stack is born with a file for each, and it passes the doctor', async () => {
  const environments = {
    staging: { promotes_from: 'main', auto_promote: true },
    production: { promotes_from: 'staging' },
  };
  const target = scratch.fresh('turbo-environments');
  const { ctx } = recording();
  const created = await newSite(ctx, {
    dir: target,
    templates: ['repo-turbo', 'updates'],
    answers: { tenant: 'acme', repo: 'shop', environments },
    plxVersion: bundled.version,
    root: templatesRoot(),
  });
  git(target, 'init', '-q', '-b', 'main');
  assert.deepEqual(created.answers.environments, environments);
  assert.deepEqual(await readDeclaredEnvironments(ctx, target), declareEnvironments(environments));
  assert.deepEqual(
    (await readDeclaredEnvironments(ctx, target)).environments.map((e) => [e.branch, e.source, e.autoPromote]),
    [
      ['env/staging', 'main', true],
      ['env/production', 'env/staging', false],
    ],
  );
  // Nothing computed from the declaration is written into the marker: it is computed again for every render.
  assert.doesNotMatch(text(target, 'PLEXUS.md'), /declared_environments/);
  // The workflows follow the declaration: on_push on both branches, a promotion for the one that promotes itself.
  assert.match(text(target, '.github/workflows/on_push.yml'), /branches: \[env\/staging, env\/production\]/);
  assert.match(text(target, '.github/workflows/promote-staging.yml'), /branches: \[main\]/);
  assert.equal(existsSync(join(target, '.github/workflows/promote-production.yml')), false);
  await nested(join(target, 'apps', 'web'), ['app-nextjs'], { name: 'web' });
  const stack = await nested(join(target, 'stack'), ['stack'], { apps: 'web' });
  assert.deepEqual(stack.files, ['PLEXUS.md', 'compose.yaml', 'production.yaml', 'staging.yaml']);
  assert.doesNotMatch(text(target, 'stack/PLEXUS.md'), /declared_environments/);
  assert.deepEqual((await doctorOf(target)).findings, []);
  // Without a file for one of them, or with a file for one that is not declared, it fails.
  write(target, { 'stack/qa.yaml': 'host: 192.0.2.3\nhostname: qa.shop.example.com\n' });
  assert.deepEqual((await doctorOf(target)).findings.length, 1);
});

test('a declaration given as text, as `plx new -a` gives it, renders the workflows as the declaration it reads as', async () => {
  const target = scratch.fresh('turbo-environments-text');
  const { ctx } = recording();
  await newSite(ctx, {
    dir: target,
    templates: ['repo-turbo'],
    answers: { tenant: 'acme', repo: 'shop', environments: '{qa: {promotes_from: main, auto_promote: true}}' },
    plxVersion: bundled.version,
    root: templatesRoot(),
  });
  assert.match(text(target, '.github/workflows/on_push.yml'), /branches: \[env\/qa\]/);
  assert.match(text(target, '.github/workflows/promote-qa.yml'), /plx -y promote qa/);
});

test('a newborn repo with a stack and no declaration passes the doctor: its stack is born with no environment file', async () => {
  const { target } = await bornTurbo();
  await nested(join(target, 'apps', 'web'), ['app-nextjs'], { name: 'web' });
  const stack = await nested(join(target, 'stack'), ['stack'], { apps: 'web' });
  assert.deepEqual(stack.files, ['PLEXUS.md', 'compose.yaml']);
  assert.deepEqual((await doctorOf(target)).findings, []);
});

test('a stateful stack whose app carries the migration passes the doctor as born', async () => {
  const { target } = await bornTurbo();
  await nested(join(target, 'apps', 'web'), ['app-nextjs'], { name: 'web', migrates: 'true' });
  await nested(join(target, 'stack'), ['stack'], { apps: 'web', profile: 'stateful' });
  assert.match(text(target, 'apps/web/PLEXUS.md'), /\nmigrates: true\n/);
  assert.match(text(target, 'stack/PLEXUS.md'), /\nprofile: stateful\n/);
  assert.deepEqual((await doctorOf(target)).findings, []);
});

test('a second app joins the stack by a service the person writes, as the stack’s marker says', async () => {
  const { target } = await bornTurbo();
  await nested(join(target, 'apps', 'web'), ['app-nextjs'], { name: 'web' });
  await nested(join(target, 'stack'), ['stack'], { apps: 'web' });
  await nested(join(target, 'apps', 'admin'), ['app-nextjs'], { name: 'admin' });
  const compose = text(target, 'stack/compose.yaml');
  // The service of web, copied under the name of admin, its image renamed and its port left out.
  const web = compose.slice(compose.indexOf('  web:\n'));
  const admin = web
    .replace('  web:\n', '  admin:\n')
    .replace('/web:', '/admin:')
    .replace(/ {4}ports:\n {6}- .*\n/, '');
  write(target, { 'stack/compose.yaml': `${compose}${admin}` });
  assert.deepEqual((await doctorOf(target)).findings, []);
});

// The version the repo is on is the running plx's: the bundled templates are that version's.

/** A repo whose root marker is `marker`, committed. */
const repoMarked = (marker: string) => repoWith(scratch.fresh('marked'), { 'PLEXUS.md': marker });

test('an app is refused in a repo that is on another version, and nothing is written', async () => {
  const root = roots();
  const repo = repoMarked('---\nversion: 0.130.0\ntemplates: [shop]\ntenant: acme\n---\n');
  const target = join(repo, 'apps', 'fruit');
  await assert.rejects(
    newSite(recording().ctx, create(target, ['stall'], { goods: 'apples' }, root)),
    (error: Error) => {
      assert.match(error.message, /0\.130\.0/);
      assert.match(error.message, /0\.131\.0/);
      return true;
    },
  );
  assert.equal(existsSync(target), false);
});

test('an app is refused in a repo whose root marker lists templates and names no version', async () => {
  const root = roots();
  const repo = repoMarked('---\ntemplates: [shop]\ntenant: acme\n---\n');
  await assert.rejects(
    newSite(recording().ctx, create(join(repo, 'apps', 'fruit'), ['stall'], { goods: 'apples' }, root)),
    /names no version/,
  );
});

test('an app is created in a repo whose root marker lists no templates, with or without a version', async () => {
  const root = roots();
  const repo = repoMarked('---\ntenant: acme\n---\n');
  const created = await newSite(recording().ctx, create(join(repo, 'apps', 'fruit'), ['stall'], { goods: 'a' }, root));
  assert.equal(created.kind, 'app');
});

// An app is rendered with the root's resolved answers, the defaults of its templates included.

test('an app reads a root default that the root marker does not write', async () => {
  const root = roots();
  const repo = repoMarked(`---\nversion: ${VERSION}\ntemplates: [shop]\ntenant: acme\n---\n`);
  const created = await newSite(recording().ctx, create(join(repo, 'apps', 'k'), ['kiosk'], {}, root));
  assert.equal(created.kind, 'app');
  assert.equal(text(repo, 'apps/k/kiosk.txt'), 'acme in Oslo\n');
});

test('an app refuses an answer that is a root default, though the root marker does not write it', async () => {
  const root = roots();
  const repo = repoMarked(`---\nversion: ${VERSION}\ntemplates: [shop]\ntenant: acme\n---\n`);
  const target = join(repo, 'apps', 'k');
  await assert.rejects(
    newSite(recording().ctx, create(target, ['kiosk'], { city: 'Rome' }, root)),
    /`city`.*root marker/,
  );
  assert.equal(existsSync(target), false);
});

// A template that cannot be read is reported with every other.

test('every template that cannot be read is named in one error', async () => {
  const root = roots();
  await assert.rejects(
    newSite(recording().ctx, create(scratch.fresh('unknowns'), ['barn', 'shed'], {}, root)),
    (error: Error) => {
      assert.match(error.message, /no template barn/);
      assert.match(error.message, /no template shed/);
      return true;
    },
  );
});

// A birth command that fails leaves the files written, and says what is left to do by hand.

test('a failed birth command says that the tree is written and lists the commands still to run', async () => {
  const root = roots();
  const target = scratch.fresh('failed');
  const { ctx, ran } = recording({ yes: true }, (command) => command === 'git');
  await assert.rejects(newSite(ctx, create(target, ['shop'], { tenant: 'acme' }, root)), (error: Error) => {
    assert.match(error.message, /git failed/);
    assert.match(error.message, /files are written/);
    assert.match(error.message, /git init\)\n.*mise trust\)/s);
    return true;
  });
  assert.ok(existsSync(join(target, 'PLEXUS.md')));
  assert.equal(ran.length, 1, 'the run stops at the first failed command');
});

test('the commands left to run are printed as the narration prints them, quoted', async () => {
  const root = roots();
  const target = scratch.fresh('quoted');
  await assert.rejects(
    newSite(recording({ yes: true }, (command) => command === 'echo').ctx, create(target, ['quoted'], {}, root)),
    (error: Error) => {
      assert.ok(error.message.includes(`(cd ${target} && echo 'a b;c')`), error.message);
      assert.ok(error.message.includes(`(cd ${target} && true)`), error.message);
      return true;
    },
  );
});

// Behaviour that was in place, pinned.

test('an app template that asks a question the root answers is refused, and nothing is written', async () => {
  const root = roots();
  const repo = shopRepo();
  const target = join(repo, 'apps', 'r');
  await assert.rejects(newSite(recording().ctx, create(target, ['rooted'], {}, root)), /`city`.*root marker/);
  assert.equal(existsSync(target), false);
});

test('the birth commands run after the tree is written', async () => {
  const root = roots();
  const { ctx, ran } = recording();
  await newSite(ctx, create(scratch.fresh('order'), ['shop'], { tenant: 'acme' }, root));
  assert.equal(ran.length, 2);
  assert.ok(ran.every((r) => r.tree));
});

test('only the given answers can be unused: the root answers an app is rendered with are not', async () => {
  const root = roots();
  const repo = shopRepo();
  const plain = await newSite(recording().ctx, create(join(repo, 'apps', 'a'), ['stall'], { goods: 'a' }, root));
  assert.deepEqual(plain.unused, []);
  const typo = await newSite(
    recording().ctx,
    create(join(repo, 'apps', 'b'), ['stall'], { goods: 'a', cty: 'x' }, root),
  );
  assert.deepEqual(typo.unused, ['cty']);
});

test('a target that is a file is refused as not a directory', async () => {
  const root = roots();
  const dir = scratch.fresh('afile');
  write(dir, { 'x.txt': 'x\n' });
  await assert.rejects(
    newSite(recording().ctx, create(join(dir, 'x.txt'), ['shop'], { tenant: 'a' }, root)),
    /not a directory/,
  );
});

test('a root marker that cannot be read is refused with the path of the file', async () => {
  const root = roots();
  const repo = repoMarked('---\nversion: banana\n---\n');
  await assert.rejects(
    newSite(recording().ctx, create(join(repo, 'apps', 'x'), ['stall'], { goods: 'a' }, root)),
    (error: Error) => error.message.startsWith(`${join(repo, 'PLEXUS.md')}: `),
  );
});

test('the templates are listed in the marker in the order they were given', async () => {
  const root = roots();
  const target = scratch.fresh('order2');
  await newSite(recording().ctx, create(target, ['shop', 'nomarker'], { tenant: 'acme' }, root));
  assert.match(text(target, 'PLEXUS.md'), /\ntemplates: \[shop, nomarker\]\n/);
});

// A given answer that a template reads and none owns stands in the marker, beside the resolved ones, so
// that `plx apply` can render the site again. A read has no cast: the value is written as it was given.

test('a repo from a template that reads a key keeps the given value in its marker', async () => {
  const root = roots();
  const target = scratch.fresh('orphan');
  const created = await newSite(recording().ctx, create(target, ['orphan'], { tenant: 'acme' }, root));
  assert.equal(
    text(target, 'PLEXUS.md'),
    '---\nversion: 0.131.0\ntemplates: [orphan]\nprofile: stateless\ntenant: acme\n---\n\n- Orphan.\n',
  );
  assert.deepEqual(created.answers, { profile: 'stateless', tenant: 'acme' });
});

test('an app from a template that reads a key its root lacks keeps the given value in its marker', async () => {
  const root = roots();
  const repo = repoMarked(`---\nversion: ${VERSION}\n---\n`);
  const target = join(repo, 'apps', 'o');
  await newSite(recording().ctx, create(target, ['orphan'], { tenant: 'acme' }, root));
  assert.equal(
    text(target, 'PLEXUS.md'),
    '---\ntemplates: [orphan]\nprofile: stateless\ntenant: acme\n---\n\n- Orphan.\n',
  );
});

test('a read is written as it was given, not cast', async () => {
  const root = roots();
  const target = scratch.fresh('orphan-string');
  await newSite(recording().ctx, create(target, ['orphan'], { tenant: '7' }, root));
  assert.match(text(target, 'PLEXUS.md'), /\ntenant: "7"\n/);
});

test('an answer to a question whose `when` is false is written nowhere, and the engine reports it nowhere', async () => {
  const root = roots();
  const target = scratch.fresh('toggle');
  const created = await newSite(recording().ctx, create(target, ['toggle'], { extra: 'y' }, root));
  assert.ok(!text(target, 'PLEXUS.md').includes('extra'));
  assert.deepEqual(created.unused, []);
});

test('an unused answer stays out of the marker of a template that reads other keys', async () => {
  const root = roots();
  const target = scratch.fresh('orphan-unused');
  const created = await newSite(recording().ctx, create(target, ['orphan'], { tenant: 'acme', cty: 'x' }, root));
  assert.deepEqual(created.unused, ['cty']);
  assert.ok(!text(target, 'PLEXUS.md').includes('cty'));
});

test('after plx new, a commit and an edit of an answer, apply renders the site, and apply right after the commit has nothing to do', async () => {
  const root = roots();
  const target = scratch.fresh('orphan-apply');
  await newSite(recording().ctx, create(target, ['orphan'], { tenant: 'acme' }, root));
  git(target, 'init', '-q', '-b', 'main');
  git(target, 'add', '-A');
  git(target, 'commit', '-q', '-m', 'born');
  const options = { repo: target, plxVersion: VERSION, templates: root };
  const nothing = await apply(quietContext({ yes: true, dryRun: true }), options);
  assert.deepEqual(nothing.sites, []);
  write(target, { 'PLEXUS.md': text(target, 'PLEXUS.md').replace('profile: stateless', 'profile: stateful') });
  const applied = await apply(quietContext(), options);
  assert.equal(applied.conflicted, 0);
  assert.equal(text(target, 'profile.txt'), 'stateful of acme\n');
});

test('the version refusal names this verb, not apply', async () => {
  const root = roots();
  const repo = repoMarked('---\nversion: 0.130.0\ntemplates: [shop]\ntenant: acme\n---\n');
  await assert.rejects(
    newSite(recording().ctx, create(join(repo, 'apps', 'x'), ['stall'], { goods: 'a' }, root)),
    (error: Error) => /plx new/.test(error.message) && !/apply/.test(error.message),
  );
  const unversioned = repoMarked('---\ntemplates: [shop]\ntenant: acme\n---\n');
  await assert.rejects(
    newSite(recording().ctx, create(join(unversioned, 'apps', 'x'), ['stall'], { goods: 'a' }, root)),
    (error: Error) => /plx new/.test(error.message) && !/apply/.test(error.message),
  );
});

test('a read of a key another rendered template owns is written once, as the owner casts it', async () => {
  const root = roots();
  const target = scratch.fresh('owned-read');
  await newSite(recording().ctx, create(target, ['shop', 'reader'], { tenant: 'acme', stalls: '3' }, root));
  assert.match(text(target, 'PLEXUS.md'), /\nstalls: 3\n/);
  assert.equal(text(target, 'PLEXUS.md').match(/stalls/g)?.length, 1);
});

test('a repo made from stack alone, with the tenant it reads, raises no finding of the checks of the doctor against the templates', async () => {
  const target = scratch.fresh('readonly');
  await newSite(recording().ctx, {
    dir: target,
    templates: ['stack'],
    answers: { tenant: 'acme' },
    plxVersion: bundled.version,
    root: templatesRoot(),
  });
  assert.match(text(target, 'PLEXUS.md'), /\ntenant: acme\n/);
  git(target, 'init', '-q', '-b', 'main');
  git(target, 'add', '-A');
  const { facts } = await examine(new Context({}, realIo()), target, bundled.version);
  const report = diagnose(facts);
  // Such a repo has no mise.toml and no hk.pkl, so the repo contract's checks fail, and its compose file lies at its
  // root; what is pinned is that the marker's keys, the read `tenant` among them, raise no finding against the templates.
  const problems = report.units.flatMap((u) => u.findings.map((f) => f.problem));
  assert.ok(problems.length > 0, 'the repo contract finds the missing mise.toml and hk.pkl');
  assert.deepEqual(
    problems.filter((p) => !/mise|plx|hk\.pkl|compose file/.test(p)),
    [],
  );
  assert.equal(report.units.length, 1);
});

test('the pins of a new repo name the version its templates carry, which the build of plx wrote there', async () => {
  const target = scratch.fresh('pinned');
  const root = scratch.fresh('versioned');
  cpSync(templatesRoot(), root, { recursive: true });
  writeVersionFiles(root, '7.7.7');
  await newSite(recording().ctx, {
    dir: target,
    templates: ['repo-operations'],
    answers: { tenant: 'acme', environments: { live: { promotes_from: 'main' } } },
    plxVersion: '7.7.7',
    root,
  });
  assert.match(text(target, 'mise.toml'), /^"npm:@plexus-ms\/cli" = \{ version = "7\.7\.7", /m);
  assert.equal(text(target, 'requirements.yml').match(/^ {4}version: 7\.7\.7$/gm)?.length, 3);
  assert.match(text(target, '.github/workflows/deploy.yml'), /cli\[allow_low_downloads=true\]@7\.7\.7'/);
  assert.doesNotMatch(
    text(target, 'PLEXUS.md'),
    /_plexus_version/,
    'the version is in no marker but as the repo is on it',
  );
});
