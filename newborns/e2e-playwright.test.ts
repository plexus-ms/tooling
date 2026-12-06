// E2E suites of the template e2e-playwright, in newborn repos of the
// Turborepo template with updates beside it: one with two stateless apps,
// `stateless` and `less`, each with its suite, and one with the answer
// `postgres`, a stateful app whose `migrate` and `seed` are written as its
// author writes them and an app with a `seed` script only, each with its suite.
// Each repo passes `mise e2e` from a fresh clone, each suite starting a copy of
// its own app's build output and removing it at the end; a database is started
// for an app with a `migrate` or `seed` script and for no other, `migrate` runs
// with NODE_ENV=production, then `seed`. An app that needs a database in a repo
// without the answer `postgres` fails before anything starts, naming the answer.
// The stateless suites keep their `run.ts` as generated, and a suite without it
// runs as one with it. The stateful suite's `run.ts` says what its app needs: a
// setting that names the server's own address, without which the server refuses
// to start, a secret and a directory for files; a setting of the server alone; a
// PostgreSQL setting; and a second process from the build output, a worker that
// writes into the database. Migrate, seed and the worker see the environment it
// gives everything; its specs read the database through DATABASE_URL, see the
// environment, and wait on the worker, which the teardown ends. A further process
// that exits before the specs end fails the run, naming it. A run.ts that never
// returns, returns what setup.ts does not take, or sets a name of the setup's,
// fails the run with a message that names what is wrong.
// Where Playwright's shared cache holds no Chromium the suite's own `e2e`
// downloads it before the tests, and a second run downloads nothing. It fails
// without the build output and does not build it. Editing a spec moves the
// hash of the suite's `e2e` and leaves the app's `build`; editing the app, or
// giving it a `migrate` script, moves both. A run killed by SIGINT or SIGKILL
// of `mise`, or by SIGKILL of the Playwright runner that started the app,
// leaves no server, no worker and no PostgreSQL behind. The repo's own `check`
// passes as generated, also where the app is an ES module, and type-checks each
// suite beside its app's check, waiting for no other check and building no app; `plx doctor` in it
// says nothing of the suites' files. It reads the app's code a spec imports
// through the app's `exports` as the app's own check reads it: the suite's
// `tsconfig.json` extends the app's, so an alias of the app's own and a newer
// target the app's workspace packages need pass with no edit of the suite; a
// suite starts an app whose `exports` leave out `./package.json`. A type error
// in a spec, also one a change of the app causes, or in what `run.ts` returns
// fails it, naming the file; editing the app, its `tsconfig.json` or a spec
// moves the hash of the suite's check, and a spec neither the app's check nor
// its build. Created by
// `plx new`; it needs the network.
//
// Playwright's shared cache is, for these tests, `node_modules/.cache/ms-playwright`
// of this workspace: kept from one run to the next and never the user's.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import {
  born,
  bornStacks,
  close,
  git,
  type Launched,
  launch,
  open,
  put,
  relock,
  STACK_FILE_ENVIRONMENTS,
  sh,
  tryRun,
  until,
} from './helpers.ts';

const SHARED = { PLAYWRIGHT_BROWSERS_PATH: join(import.meta.dirname, '..', 'node_modules', '.cache', 'ms-playwright') };

let here = '';
before(async () => {
  here = await open('e2e-playwright');
});
after(close);

/** `git` that must succeed. */
async function gitOk(dir: string, ...args: string[]): Promise<void> {
  const ran = await git(dir, ...args);
  assert.ok(ran.ok, ran.output);
}

/** A one-pixel PNG, for an app's public/ and its image optimiser, which writes its cache below the server's directory. */
const PIXEL = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
);

/** A spec of `lines`, as a file of the suite. */
const spec = (...lines: string[]) => ["import { expect, test } from '@playwright/test';", '', ...lines, ''].join('\n');

/** Adds scripts to an app's package.json. */
function scripts(app: string, added: Record<string, string>): void {
  const manifest = JSON.parse(readFileSync(join(app, 'package.json'), 'utf8'));
  put(app, { 'package.json': { ...manifest, scripts: { ...manifest.scripts, ...added } } });
}

const psql = (sql: string) => `psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -c "${sql}"`;

/** What a newborn app gets beside the template's files, given its directory and its suite's. */
const EXTRAS: Record<string, (app: string, suite: string) => void> = {
  // A request the image optimiser answers, which makes the server write below its own directory.
  stateless: (app, suite) => {
    put(app, { 'public/pixel.png': PIXEL });
    put(suite, {
      'specs/image.spec.ts': spec(
        "test('the image optimiser answers', async ({ request }) => {",
        "  const image = await request.get('/_next/image?url=%2Fpixel.png&w=64&q=75', { headers: { accept: 'image/webp' } });",
        '  expect(image.ok()).toBe(true);',
        '});',
      ),
    });
  },
  // The stateful app's migrate and seed as its author writes them, run with the database in DATABASE_URL, and a page
  // that reads what they wrote; migrate says which NODE_ENV it ran with. Its server refuses to start unless ACME_URL
  // names its own address; started with ACME_TASK=work it is the worker, which records in the database, a few seconds
  // after it started, the ACME_POOL it was given. Its suite's run.ts says all of that, and its specs check it.
  stateful: (app, suite) => {
    scripts(app, {
      migrate: `echo "migrate saw NODE_ENV=$NODE_ENV and ACME_SECRET=$ACME_SECRET" && ${psql('create table greeting (text text not null); create table worked (pool text not null, secret text not null)')}`,
      seed: `echo "seed saw ACME_SECRET=$ACME_SECRET" && ${psql("insert into greeting values ('hello from the seed')")}`,
    });
    put(app, {
      'src/app/greeting/page.tsx': [
        "import { execFileSync } from 'node:child_process';",
        "import { connection } from 'next/server';",
        '',
        'export default async function Greeting() {',
        '  await connection();',
        "  const sql = ['-Atc', 'select text from greeting'];",
        '  return (',
        '    <>',
        "      <p>{execFileSync('psql', [process.env.DATABASE_URL ?? '', ...sql], { encoding: 'utf8' }).trim()}</p>",
        '      <p>pool {process.env.ACME_POOL}</p>',
        '    </>',
        '  );',
        '}',
        '',
      ].join('\n'),
      'src/instrumentation.ts': [
        'export async function register() {',
        "  if (process.env.NEXT_RUNTIME === 'nodejs') await import('./settings');",
        '}',
        '',
      ].join('\n'),
      'src/settings.ts': [
        "import { execFileSync } from 'node:child_process';",
        '',
        'const { ACME_POOL, ACME_SECRET, ACME_TASK, ACME_URL, DATABASE_URL, HOSTNAME, PORT } = process.env;',
        "if (ACME_TASK === 'work') {",
        "  console.log('the worker answers on port', PORT);",
        "  process.on('SIGTERM', () => console.log('the worker was ended by SIGTERM'));",
        '  setTimeout(() => {',
        "    const values = [ACME_POOL ?? 'none', ACME_SECRET ?? 'none'].map((value) => \"'\" + value + \"'\").join(', ');",
        "    execFileSync('psql', [DATABASE_URL ?? '', '-c', 'insert into worked values (' + values + ')']);",
        '  }, 3_000);',
        "} else if (ACME_TASK === 'quit') {",
        '  setTimeout(() => process.exit(3), 1_000);',
        "} else if (ACME_URL !== ['http://', HOSTNAME, ':', PORT].join('')) {",
        "  console.error('the server refuses to start: ACME_URL is', ACME_URL ?? 'unset', 'and not its own address');",
        '  process.exit(1);',
        '}',
        '',
      ].join('\n'),
    });
    put(suite, {
      'run.ts': [
        "import type { Needs, Run } from './setup.ts';",
        '',
        'export default async function needs(run: Run): Promise<Needs> {',
        '  return {',
        "    env: { ACME_URL: run.address, ACME_SECRET: 'a secret of the run', ACME_FILES: await run.directory() },",
        "    server: { env: { ACME_POOL: '20' } },",
        '    postgres: { max_connections: 200 },',
        "    processes: [{ env: { ACME_TASK: 'work' } }],",
        '  };',
        '}',
        '',
      ].join('\n'),
      'specs/greeting.spec.ts': spec(
        "test('the page shows what the seed wrote into the migrated database', async ({ page }) => {",
        "  await page.goto('/greeting');",
        "  await expect(page.getByText('hello from the seed')).toBeVisible();",
        '});',
      ),
      'specs/needs.spec.ts': [
        "import { execFileSync } from 'node:child_process';",
        "import { existsSync } from 'node:fs';",
        "import { expect, test } from '@playwright/test';",
        '',
        'const sql = (query: string) =>',
        "  execFileSync('psql', [process.env.DATABASE_URL ?? '', '-Atc', query], { encoding: 'utf8' }).trim();",
        '',
        "test('a spec reads the database of the run, which has the settings run.ts gave it', () => {",
        "  expect(sql('select text from greeting')).toBe('hello from the seed');",
        "  expect(sql('show max_connections')).toBe('200');",
        '});',
        '',
        "test('a spec sees the environment run.ts gave everything', () => {",
        '  expect(process.env.ACME_URL).toBe(process.env.PLX_E2E_BASE_URL);',
        "  expect(process.env.ACME_SECRET).toBe('a secret of the run');",
        "  expect(existsSync(process.env.ACME_FILES ?? '')).toBe(true);",
        '});',
        '',
        "test('the server has the environment run.ts gave it alone', async ({ page }) => {",
        "  await page.goto('/greeting');",
        "  await expect(page.getByText('pool 20')).toBeVisible();",
        '});',
        '',
        "test('a spec waits on the worker, a second process with the environment of everything and not the server alone', async () => {",
        "  await expect.poll(() => sql('select pool, secret from worked'), { timeout: 30_000 }).toBe('none|a secret of the run');",
        '});',
        '',
      ].join('\n'),
    });
  },
  // An app of the stateless profile with a seed script and no migrate.
  seeded: (app) => scripts(app, { seed: `echo "seed saw $DATABASE_URL" && ${psql('select 1')}` }),
};

/**
 * A newborn repo with an app at apps/<name> for each profile given, run by a
 * stack of that profile at stacks/<name> and carrying the migration of a
 * stateful one, plus what EXTRAS gives it, and its suite at e2e/<name>,
 * committed; returns the repo.
 * `fresh` clones it.
 */
async function newborn(
  name: string,
  apps: Record<string, 'stateless' | 'stateful'>,
  answers: Record<string, string> = {},
): Promise<string> {
  const dir = await born(join(here, name), ['repo-turbo', 'updates'], {
    tenant: 'acme',
    environments: STACK_FILE_ENVIRONMENTS,
    ...answers,
  });
  await bornStacks(
    dir,
    Object.fromEntries(Object.entries(apps).map(([app, profile]) => [app, { profile, apps: [app] }])),
  );
  for (const [app, profile] of Object.entries(apps)) {
    const migrates = String(profile === 'stateful');
    await born(join(dir, 'apps', app), ['app-nextjs'], { name: `@acme/${app}`, migrates });
    await born(join(dir, 'e2e', app), ['e2e-playwright'], { app: `@acme/${app}` });
    EXTRAS[app]?.(join(dir, 'apps', app), join(dir, 'e2e', app));
  }
  await relock(dir);
  await gitOk(dir, 'add', '-A');
  await gitOk(dir, 'commit', '--no-verify', '-q', '-m', 'born');
  return dir;
}

/**
 * The suite of `app`'s check, as Turbo names the task in what it prints: a line's prefix on a terminal, the heading of
 * its group under GitHub Actions.
 */
const checked = (app: string) => new RegExp(`@acme/${app}-e2e:check`);

/** A new directory for a run's TMPDIR, short, as a database's socket lies in it and a socket's path holds about a hundred bytes. */
function tmp(name: string): string {
  const dir = join(here, name);
  mkdirSync(dir, { recursive: true });
  return dir;
}

/** What a run left in its TMPDIR of the suite's copies and the database's clusters. */
const leftIn = (dir: string) => readdirSync(dir).filter((entry) => /^(plx-e2e|test-postgres)-/.test(entry));

/** A fresh clone of `dir`, its tools installed, as a checkout on another machine. */
async function fresh(dir: string, name: string): Promise<string> {
  const clone = join(here, name);
  await gitOk(here, 'clone', '-q', dir, clone);
  await sh('sh', ['-c', 'mise trust && mise install'], clone);
  return clone;
}

/** Turbo's hashes of the suite's e2e and what it depends on, by task id, from a dry run. */
async function hashes(dir: string, suite: string): Promise<Record<string, string>> {
  const ran = await tryRun('mise', ['exec', '--', 'turbo', 'run', 'e2e', `--filter=${suite}`, '--dry=json'], dir);
  assert.ok(ran.ok, ran.output);
  const dry = JSON.parse(ran.output.slice(ran.output.indexOf('{')));
  return Object.fromEntries(dry.tasks.map((t: { taskId: string; hash: string }) => [t.taskId, t.hash]));
}

describe('a repo with two stateless apps, one name the end of the other, and their suites', () => {
  let repo = '';
  before(async () => {
    repo = await newborn('stateless', { stateless: 'stateless', less: 'stateless' });
  });

  test("the suite's marker lists its template and names the app", () => {
    const marker = readFileSync(join(repo, 'e2e', 'stateless', 'PLEXUS.md'), 'utf8');
    assert.match(marker, /^---\ntemplates: \[e2e-playwright\]\napp: "@acme\/stateless"\n---\n/);
  });

  test('with no Chromium in the shared cache, mise e2e installs it before the tests, and a second run downloads nothing', async () => {
    const clone = await fresh(repo, 'stateless-browserless');
    const empty = join(here, 'no-browsers');
    mkdirSync(empty, { recursive: true });
    const first = await tryRun('mise', ['run', 'e2e', 'stateless'], clone, { PLAYWRIGHT_BROWSERS_PATH: empty });
    assert.ok(first.ok, first.output);
    assert.match(first.output, /Downloading Chrom/, 'the first run downloads the browser');
    assert.ok(
      readdirSync(empty).some((name) => name.startsWith('chromium')),
      readdirSync(empty).join(' '),
    );
    // Turbo would replay the passed run: a changed spec makes the second one run for real.
    put(clone, {
      'e2e/stateless/specs/again.spec.ts': spec("test('again', async () => {", '  expect(1).toBe(1);', '});'),
    });
    const again = await tryRun('mise', ['run', 'e2e', 'stateless'], clone, { PLAYWRIGHT_BROWSERS_PATH: empty });
    assert.ok(again.ok, again.output);
    assert.doesNotMatch(again.output, /Downloading/);
    assert.match(again.output, /again/, 'the second run ran the tests');
  });

  describe('from a fresh clone', () => {
    let clone = '';
    before(async () => {
      clone = await fresh(repo, 'stateless-clone');
    });

    test('passes mise e2e: each suite starts a copy of its own app, no database where the app has neither migrate nor seed, and removes the copy', async () => {
      const run = tmp('s0');
      const ran = await tryRun('mise', ['run', 'e2e'], clone, { ...SHARED, TMPDIR: run });
      assert.ok(ran.ok, ran.output);
      assert.match(ran.output, /\s2 passed \(/, 'the two specs of stateless');
      assert.match(ran.output, /\s1 passed \(/, 'the one spec of less');
      assert.doesNotMatch(ran.output, /> @acme\/\w+@[\d.]+ (migrate|seed)/);
      assert.deepEqual(leftIn(run), [], 'no copy is left');
      // The optimiser wrote its cache below the server's directory: in the copy, and not in the output.
      const served = join(clone, 'apps', 'stateless', '.next', 'standalone', 'apps', 'stateless');
      assert.ok(existsSync(join(served, 'server.js')), served);
      assert.equal(existsSync(join(served, '.next', 'cache', 'images')), false, 'the output was served itself');
    });

    test('a suite without run.ts runs as one with run.ts as generated, and passes its check', async () => {
      const run = tmp('s4');
      try {
        rmSync(join(clone, 'e2e', 'less', 'run.ts'));
        const ran = await tryRun('mise', ['run', 'e2e', 'less'], clone, { ...SHARED, TMPDIR: run });
        assert.ok(ran.ok, ran.output);
        assert.match(ran.output, /\s1 passed \(/);
        assert.deepEqual(leftIn(run), []);
        const checked = await tryRun('mise', ['run', 'check'], clone);
        assert.ok(checked.ok, checked.output);
      } finally {
        await gitOk(clone, 'reset', '-q', '--hard');
      }
    });

    // Each a run.ts and what the failed run says; each fails before the server starts, and leaves nothing.
    const refused: [string, string, RegExp][] = [
      [
        'returns nothing',
        'export default () => undefined;',
        /run\.ts returned undefined, where setup\.ts takes an object/,
      ],
      ['returns null', 'export default () => null;', /run\.ts returned null, where setup\.ts takes an object/],
      [
        'misspells a field',
        'export default () => ({ evn: {} });',
        /run\.ts returned evn, which setup\.ts does not take/,
      ],
      ['gives processes as no list', 'export default () => ({ processes: {} });', /processes of run\.ts is no list/],
      [
        'gives a value that is no string',
        'export default () => ({ env: { A: 1 } });',
        /env\.A of run\.ts is no string/,
      ],
      [
        'names DATABASE_URL in env',
        "export default () => ({ env: { DATABASE_URL: 'x' } });",
        /env\.DATABASE_URL of run\.ts is the setup's to give/,
      ],
      [
        'names PORT for the server',
        "export default () => ({ server: { env: { PORT: '1' } } });",
        /server\.env\.PORT of run\.ts is the setup's to give/,
      ],
      [
        'names the base URL for a process',
        "export default () => ({ processes: [{ env: { PLX_E2E_BASE_URL: 'x' } }] });",
        /processes\[0\]\.env\.PLX_E2E_BASE_URL of run\.ts is the setup's to give/,
      ],
      [
        'names NODE_ENV',
        "export default () => ({ env: { NODE_ENV: 'test' } });",
        /env\.NODE_ENV of run\.ts is the setup's to give/,
      ],
    ];
    for (const [at, [what, source, message]] of refused.entries())
      test(`a run.ts that ${what} fails the run, saying so`, async () => {
        const run = tmp(`r${at}`);
        try {
          put(clone, { 'e2e/less/run.ts': `${source}\n` });
          const ran = await tryRun('mise', ['run', 'e2e', 'less'], clone, { ...SHARED, TMPDIR: run });
          assert.equal(ran.ok, false, ran.output);
          assert.match(ran.output, message);
          assert.doesNotMatch(ran.output, /TypeError/);
          assert.deepEqual(leftIn(run), []);
        } finally {
          await gitOk(clone, 'reset', '-q', '--hard');
        }
      });

    test('a run.ts that never returns fails the run after a minute, leaving nothing', async () => {
      const run = tmp('s5');
      try {
        put(clone, { 'e2e/less/run.ts': 'export default () => new Promise(() => {});\n' });
        const ran = await tryRun('mise', ['run', 'e2e', 'less'], clone, { ...SHARED, TMPDIR: run });
        assert.equal(ran.ok, false, ran.output);
        assert.match(ran.output, /run\.ts did not return within a minute/);
        assert.deepEqual(leftIn(run), []);
      } finally {
        await gitOk(clone, 'reset', '-q', '--hard');
      }
    });

    test('passes its own check as generated, which type-checks each suite, and plx doctor in it says nothing of the suites', async () => {
      const ran = await tryRun('mise', ['run', 'check'], clone);
      assert.ok(ran.ok, ran.output);
      assert.doesNotMatch(ran.output, /e2e\/\w+\/\S+:\d+:\d+|Suppression comment/);
      for (const suite of ['stateless', 'less']) assert.match(ran.output, checked(suite), suite);
    });

    test('passes its own check as generated where the app is an ES module', async () => {
      try {
        const manifest = JSON.parse(readFileSync(join(clone, 'apps', 'stateless', 'package.json'), 'utf8'));
        put(clone, { 'apps/stateless/package.json': { ...manifest, type: 'module' } });
        const ran = await tryRun('mise', ['run', 'check'], clone);
        assert.ok(ran.ok, ran.output);
        assert.match(ran.output, checked('stateless'));
      } finally {
        await gitOk(clone, 'reset', '-q', '--hard');
      }
    });

    test('a type error in a spec fails mise check, which names the file', async () => {
      try {
        const file = join(clone, 'e2e', 'stateless', 'specs', 'home.spec.ts');
        put(clone, {
          'e2e/stateless/specs/home.spec.ts': `${readFileSync(file, 'utf8')}export const n: number = 'one';\n`,
        });
        const ran = await tryRun('mise', ['run', 'check'], clone);
        assert.equal(ran.ok, false, ran.output);
        assert.match(ran.output, /(?:^|: )specs\/home\.spec\.ts\(\d+,\d+\): error TS2322/m);
        assert.match(ran.output, /Failed:\s+@acme\/stateless-e2e#check/);
      } finally {
        await gitOk(clone, 'reset', '-q', '--hard');
      }
    });

    // What run.ts returns, wrong in a way the run would refuse (as the refused runs above show), is found by check.
    const mistyped: [string, string, RegExp][] = [
      ['a misspelt field', 'return { evn: {} };', /(?:^|: )run\.ts\(\d+,\d+\): error TS2353: .*'evn'/m],
      ['a value that is no string', 'return { env: { A: 1 } };', /(?:^|: )run\.ts\(\d+,\d+\): error TS2322/m],
    ];
    for (const [what, line, message] of mistyped)
      test(`run.ts returning ${what} fails mise check, which names run.ts`, async () => {
        try {
          const file = join(clone, 'e2e', 'less', 'run.ts');
          const generated = readFileSync(file, 'utf8');
          assert.match(generated, /return \{\};/);
          put(clone, { 'e2e/less/run.ts': generated.replace('return {};', line) });
          const ran = await tryRun('mise', ['run', 'check'], clone);
          assert.equal(ran.ok, false, ran.output);
          assert.match(ran.output, message);
          assert.match(ran.output, /Failed:\s+@acme\/less-e2e#check/);
        } finally {
          await gitOk(clone, 'reset', '-q', '--hard');
        }
      });

    test("the check reads what a spec imports of the app through its exports as the app reads it, an ES module or not, and fails a spec the app's change no longer fits", async () => {
      const app = join(clone, 'apps', 'stateless');
      const manifest = JSON.parse(readFileSync(join(app, 'package.json'), 'utf8'));
      try {
        // A module of the app's, which imports another without an extension and a third by the app's alias @/, as the
        // app's own code may.
        put(app, {
          'src/lib/greet.ts':
            "import { tail } from './tail';\n\nexport const greet = (name: string): string => `hello ${name}${tail}`;\n",
          'src/lib/tail.ts': "import { mark } from '@/lib/mark';\n\nexport const tail: string = mark;\n",
          'src/lib/mark.ts': "export const mark = '!';\n",
        });
        put(clone, {
          'e2e/stateless/specs/greet.spec.ts': [
            "import { greet } from '@acme/stateless/greet';",
            "import { expect, test } from '@playwright/test';",
            '',
            "test('greets', () => {",
            "  expect(greet('you')).toBe('hello you!');",
            '});',
            '',
          ].join('\n'),
        });
        for (const type of [undefined, 'module']) {
          put(app, { 'package.json': { ...manifest, type, exports: { './greet': './src/lib/greet.ts' } } });
          const ran = await tryRun('mise', ['run', 'check'], clone);
          assert.ok(ran.ok, `${type ?? 'commonjs'}:\n${ran.output}`);
        }
        // A change of the app's that its own check passes and the spec no longer fits, so that the failure is the
        // suite's alone.
        put(app, {
          'src/lib/greet.ts':
            "import { tail } from './tail';\n\nexport const greet = (times: number): string => `hello${tail.repeat(times)}`;\n",
        });
        const broken = await tryRun('mise', ['run', 'check'], clone);
        assert.equal(broken.ok, false, broken.output);
        assert.match(broken.output, /(?:^|: )specs\/greet\.spec\.ts\(\d+,\d+\): error TS2345/m);
        assert.match(broken.output, /Failed:\s+@acme\/stateless-e2e#check/);
        assert.doesNotMatch(broken.output, /Failed:\s+@acme\/stateless#check/);
      } finally {
        await gitOk(clone, 'reset', '-q', '--hard');
        await gitOk(clone, 'clean', '-fdq', '--', 'apps', 'e2e');
      }
    });

    test("an app whose exports leave out ./package.json is started by its suite, whose spec runs the app's code it imports through them", async () => {
      const app = join(clone, 'apps', 'stateless');
      const manifest = JSON.parse(readFileSync(join(app, 'package.json'), 'utf8'));
      const run = tmp('s7');
      try {
        put(app, {
          'package.json': { ...manifest, exports: { './greet': './src/lib/greet.ts' } },
          'src/lib/greet.ts':
            "import { mark } from '@/lib/mark';\n\nexport const greet = (name: string): string => `hello ${name}${mark}`;\n",
          'src/lib/mark.ts': "export const mark = '!';\n",
        });
        put(clone, {
          'e2e/stateless/specs/greet.spec.ts': [
            "import { greet } from '@acme/stateless/greet';",
            "import { expect, test } from '@playwright/test';",
            '',
            "test('greets', () => {",
            "  expect(greet('you')).toBe('hello you!');",
            '});',
            '',
          ].join('\n'),
        });
        const ran = await tryRun('mise', ['run', 'e2e', 'stateless'], clone, { ...SHARED, TMPDIR: run });
        assert.ok(ran.ok, ran.output);
        assert.match(ran.output, /\s3 passed \(/);
        assert.deepEqual(leftIn(run), []);
      } finally {
        await gitOk(clone, 'reset', '-q', '--hard');
        await gitOk(clone, 'clean', '-fdq', '--', 'apps', 'e2e');
      }
    });

    /** Sets compiler options in the app `stateless`'s tsconfig.json, written as the repo's formatter writes it. */
    async function compilerOptions(app: string, options: Record<string, unknown>): Promise<void> {
      const config = JSON.parse(readFileSync(join(app, 'tsconfig.json'), 'utf8'));
      put(app, { 'tsconfig.json': { ...config, compilerOptions: { ...config.compilerOptions, ...options } } });
      await sh('mise', ['exec', '--', 'biome', 'format', '--write', join(app, 'tsconfig.json')], clone);
    }

    /** The app `stateless` exporting `./greet`, which imports `lib` beside it, and a spec of its suite that imports it. */
    function greeting(app: string, manifest: Record<string, unknown>, lib: Record<string, string>): void {
      put(app, { 'package.json': { ...manifest, exports: { './greet': './src/lib/greet.ts' } }, ...lib });
      put(clone, {
        'e2e/stateless/specs/greet.spec.ts': [
          "import { greet } from '@acme/stateless/greet';",
          "import { expect, test } from '@playwright/test';",
          '',
          "test('greets', () => {",
          "  expect(greet('you')).toBe('hello you!');",
          '});',
          '',
        ].join('\n'),
      });
    }

    test("an app with an alias of its own, not the template's @/*, passes the suite's check with no edit of the suite", async () => {
      const app = join(clone, 'apps', 'stateless');
      const manifest = JSON.parse(readFileSync(join(app, 'package.json'), 'utf8'));
      try {
        await compilerOptions(app, { paths: { '~/*': ['./src/*'] } });
        greeting(app, manifest, {
          'src/lib/greet.ts':
            "import { mark } from '~/lib/mark';\n\nexport const greet = (name: string): string => `hello ${name}${mark}`;\n",
          'src/lib/mark.ts': "export const mark = '!';\n",
        });
        const ran = await tryRun('mise', ['run', 'check'], clone);
        assert.ok(ran.ok, ran.output);
        assert.match(ran.output, checked('stateless'));
      } finally {
        await gitOk(clone, 'reset', '-q', '--hard');
        await gitOk(clone, 'clean', '-fdq', '--', 'apps', 'e2e');
      }
    });

    test("an app with a newer target than the base, whose workspace package needs it, passes the suite's check, which reads the package as the app does", async () => {
      const app = join(clone, 'apps', 'stateless');
      const manifest = JSON.parse(readFileSync(join(app, 'package.json'), 'utf8'));
      try {
        // A package of the workspace whose source uses a flag of a regular expression that ES2018 brought.
        put(clone, {
          'packages/text/package.json': { name: '@acme/text', private: true, exports: { '.': './src/index.ts' } },
          'packages/text/src/index.ts':
            "export const firstLine = (text: string): string => /^(.*?)$/ms.exec(text)?.[1] ?? '';\n",
        });
        await compilerOptions(app, { target: 'ES2022' });
        greeting(
          app,
          { ...manifest, dependencies: { ...(manifest.dependencies as object), '@acme/text': 'workspace:*' } },
          {
            'src/lib/greet.ts':
              "import { firstLine } from '@acme/text';\n\nexport const greet = (name: string): string => firstLine(`hello ${name}!\\nmore`);\n",
          },
        );
        await relock(clone);
        const ran = await tryRun('mise', ['run', 'check'], clone);
        assert.ok(ran.ok, ran.output);
        assert.match(ran.output, checked('stateless'));
      } finally {
        await gitOk(clone, 'reset', '-q', '--hard');
        await gitOk(clone, 'clean', '-fdq', '--', 'apps', 'e2e', 'packages');
      }
    });

    test("the suite's check waits for no build and no other check; editing the app or a spec moves it, a spec neither the app's check nor its build", async () => {
      const [suite, app] = ['@acme/stateless-e2e#check', '@acme/stateless#check'];
      /** Turbo's hashes of the suite's check and what it depends on, with the app's build, by task id. */
      const checks = async () => {
        const ran = await tryRun(
          'mise',
          ['exec', '--', 'turbo', 'run', 'check', 'build', '--filter=@acme/stateless-e2e...', '--dry=json'],
          clone,
        );
        assert.ok(ran.ok, ran.output);
        const dry = JSON.parse(ran.output.slice(ran.output.indexOf('{')));
        const tasks: { taskId: string; hash: string; dependencies: string[] }[] = dry.tasks;
        return { tasks, hash: Object.fromEntries(tasks.map((t) => [t.taskId, t.hash])) };
      };
      try {
        const first = await checks();
        // Each check depends on its own project's transit alone, which runs nothing and carries the hashes of what the
        // project imports.
        for (const id of [suite, app])
          assert.deepEqual(
            first.tasks.find((t) => t.taskId === id)?.dependencies,
            [id.replace(/#check$/, '#transit')],
            id,
          );
        const specFile = join(clone, 'e2e', 'stateless', 'specs', 'home.spec.ts');
        put(clone, { 'e2e/stateless/specs/home.spec.ts': `${readFileSync(specFile, 'utf8')}// edited\n` });
        await gitOk(clone, 'add', '-A');
        const specEdited = await checks();
        assert.notEqual(specEdited.hash[suite], first.hash[suite]);
        for (const id of [app, '@acme/stateless#build']) assert.equal(specEdited.hash[id], first.hash[id], id);
        const page = join(clone, 'apps', 'stateless', 'src', 'app', 'page.tsx');
        put(clone, { 'apps/stateless/src/app/page.tsx': `${readFileSync(page, 'utf8')}// edited\n` });
        await gitOk(clone, 'add', '-A');
        const appEdited = await checks();
        assert.notEqual(appEdited.hash[suite], specEdited.hash[suite], 'an edit of the app');
        // The app's tsconfig.json, which the suite's extends.
        const config = JSON.parse(readFileSync(join(clone, 'apps', 'stateless', 'tsconfig.json'), 'utf8'));
        put(clone, {
          'apps/stateless/tsconfig.json': {
            ...config,
            compilerOptions: { ...config.compilerOptions, target: 'ES2022' },
          },
        });
        await gitOk(clone, 'add', '-A');
        assert.notEqual((await checks()).hash[suite], appEdited.hash[suite], "an edit of the app's tsconfig.json");
      } finally {
        await gitOk(clone, 'reset', '-q', '--hard');
      }
    });

    test("the suite's own e2e fails without the build output, and does not build it", async () => {
      const dotNext = join(clone, 'apps', 'stateless', '.next');
      rmSync(dotNext, { recursive: true, force: true });
      const ran = await tryRun(
        'mise',
        ['exec', '--', 'pnpm', '--filter', '@acme/stateless-e2e', 'run', 'e2e'],
        clone,
        SHARED,
      );
      assert.equal(ran.ok, false, ran.output);
      assert.match(ran.output, /@acme\/stateless has no build output at \S+\.next\/standalone/);
      assert.equal(existsSync(dotNext), false, 'nothing was built');
    });

    test("editing a spec moves the suite's e2e and not the app's build; editing the app or giving it a migrate moves both", async () => {
      const [e2e, build] = ['@acme/stateless-e2e#e2e', '@acme/stateless#build'];
      const app = join(clone, 'apps', 'stateless');
      try {
        const first = await hashes(clone, '@acme/stateless-e2e');
        assert.ok(first[e2e] && first[build], JSON.stringify(first));
        const specFile = join(clone, 'e2e', 'stateless', 'specs', 'home.spec.ts');
        put(clone, { 'e2e/stateless/specs/home.spec.ts': `${readFileSync(specFile, 'utf8')}// edited\n` });
        await gitOk(clone, 'add', '-A');
        const specEdited = await hashes(clone, '@acme/stateless-e2e');
        assert.notEqual(specEdited[e2e], first[e2e]);
        assert.equal(specEdited[build], first[build]);
        const page = join(app, 'src', 'app', 'page.tsx');
        put(app, { 'src/app/page.tsx': `${readFileSync(page, 'utf8')}// edited\n` });
        await gitOk(clone, 'add', '-A');
        const appEdited = await hashes(clone, '@acme/stateless-e2e');
        assert.notEqual(appEdited[e2e], specEdited[e2e]);
        assert.notEqual(appEdited[build], specEdited[build]);
        scripts(app, { migrate: 'echo migrated' });
        await gitOk(clone, 'add', '-A');
        assert.notEqual((await hashes(clone, '@acme/stateless-e2e'))[e2e], appEdited[e2e], 'a migrate script');
      } finally {
        await gitOk(clone, 'reset', '-q', '--hard');
      }
    });

    test('an app with a migrate script, in a repo without the answer postgres, fails before anything starts, naming the answer', async () => {
      const app = join(clone, 'apps', 'stateless');
      const run = tmp('s1');
      try {
        scripts(app, { migrate: 'echo migrated' });
        const ran = await tryRun('mise', ['run', 'e2e', 'stateless'], clone, { ...SHARED, TMPDIR: run });
        assert.equal(ran.ok, false, ran.output);
        assert.match(ran.output, /answer `postgres` in the repo's PLEXUS\.md.*`plx apply`/);
        assert.doesNotMatch(ran.output, /migrated/);
        assert.deepEqual(leftIn(run), []);
      } finally {
        await gitOk(clone, 'reset', '-q', '--hard');
      }
    });
  });
});

/** The command lines of every process that mentions `text`. */
async function mentioning(text: string): Promise<string[]> {
  const ps = await sh('ps', ['-axww', '-o', 'args='], here);
  return ps.split('\n').filter((line) => line.includes(text));
}

describe('a repo with the answer postgres, a stateful app, an app with a seed alone, and their suites', () => {
  let clone = '';
  before(async () => {
    clone = await fresh(
      await newborn('stateful', { stateful: 'stateful', seeded: 'stateless' }, { postgres: '18.6' }),
      'stateful-clone',
    );
  });

  test("passes mise check from a fresh clone, each suite type-checked, the stateful suite's run.ts and specs included", async () => {
    const ran = await tryRun('mise', ['run', 'check'], clone);
    assert.ok(ran.ok, ran.output);
    for (const suite of ['stateful', 'seeded']) assert.match(ran.output, checked(suite), suite);
  });

  test('passes mise e2e from a fresh clone: migrate in production, then seed, against the database the server gets, with what run.ts says', async () => {
    const run = tmp('s2');
    const ran = await tryRun('mise', ['run', 'e2e', 'stateful'], clone, { ...SHARED, TMPDIR: run });
    assert.ok(ran.ok, ran.output);
    assert.match(ran.output, /migrate saw NODE_ENV=production and ACME_SECRET=a secret of the run\n/);
    assert.match(ran.output, /seed saw ACME_SECRET=a secret of the run\n/);
    assert.match(ran.output, /CREATE TABLE[\s\S]*INSERT 0 1/);
    assert.match(ran.output, /\s6 passed \(/);
    assert.deepEqual(leftIn(run), [], 'no copy and no directory of run.ts is left');
    // The worker was still running when the specs ended, and the teardown ended it.
    const worker = /the worker answers on port (\d+)/.exec(ran.output)?.[1];
    assert.ok(worker, ran.output);
    assert.match(ran.output, /the worker was ended by SIGTERM/);
    const answers = await fetch(`http://127.0.0.1:${worker}/healthz`).then(
      () => true,
      () => false,
    );
    assert.equal(answers, false, 'the worker answers no more');
  });

  test('a further process that exits before the specs end fails the run, saying which and with what', async () => {
    const run = tmp('s6');
    const file = join(clone, 'e2e', 'stateful', 'run.ts');
    try {
      put(clone, {
        'e2e/stateful/run.ts': readFileSync(file, 'utf8').replace(
          "processes: [{ env: { ACME_TASK: 'work' } }]",
          "processes: [{ env: { ACME_TASK: 'work' } }, { env: { ACME_TASK: 'quit', ACME_QUEUES: 'q-value' } }]",
        ),
      });
      const ran = await tryRun('mise', ['run', 'e2e', 'stateful'], clone, { ...SHARED, TMPDIR: run });
      assert.equal(ran.ok, false, ran.output);
      assert.match(ran.output, /\s6 passed \(/, 'the specs pass, and the run fails all the same');
      assert.match(
        ran.output,
        /further process 1 of run\.ts, with ACME_TASK and ACME_QUEUES, exited with 3 before the specs ended/,
      );
      assert.deepEqual(leftIn(run), []);
      assert.deepEqual(await mentioning(run), [], 'no PostgreSQL is left');
    } finally {
      await gitOk(clone, 'reset', '-q', '--hard');
    }
  });

  test('without the setting that names its address the server refuses to start, and the run fails leaving nothing', async () => {
    const run = tmp('s3');
    const file = join(clone, 'e2e', 'stateful', 'run.ts');
    try {
      put(clone, { 'e2e/stateful/run.ts': readFileSync(file, 'utf8').replace('ACME_URL: run.address, ', '') });
      const ran = await tryRun('mise', ['run', 'e2e', 'stateful'], clone, { ...SHARED, TMPDIR: run });
      assert.equal(ran.ok, false, ran.output);
      assert.match(ran.output, /the server refuses to start: ACME_URL is unset/);
      assert.match(ran.output, /the server exited with 1 before/);
      assert.doesNotMatch(ran.output, /q-value/, 'the values of its environment are not shown');
      assert.deepEqual(leftIn(run), []);
      assert.deepEqual(await mentioning(run), [], 'no PostgreSQL is left');
    } finally {
      await gitOk(clone, 'reset', '-q', '--hard');
    }
  });

  test('an app with a seed script and no migrate gets a database and its seed, and no migrate', async () => {
    const ran = await tryRun('mise', ['run', 'e2e', 'seeded'], clone, SHARED);
    assert.ok(ran.ok, ran.output);
    assert.match(ran.output, /> @acme\/seeded@[\d.]+ seed/);
    assert.match(ran.output, /seed saw postgres(ql)?:\/\//);
    assert.doesNotMatch(ran.output, /> @acme\/seeded@[\d.]+ migrate/);
    assert.match(ran.output, /\s1 passed \(/);
  });

  /** The pid of the one process whose parent is `parent` (any, where undefined) and whose command line matches `pattern`. */
  async function pidOf(pattern: RegExp, parent?: number): Promise<number> {
    const ps = await sh('ps', ['-axww', '-o', 'pid=,ppid=,args='], here);
    const found = ps
      .split('\n')
      .map((line) => /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line))
      .filter((m) => m && (parent === undefined || Number(m[2]) === parent) && pattern.test(m[3] as string));
    assert.equal(found.length, 1, `${pattern} under ${parent}:\n${ps}`);
    return Number(found[0]?.[1]);
  }

  // The run is started from a shell, as from a terminal: mise then neither leads its process group nor its session,
  // and a SIGINT to the group reaches it as a Ctrl-C does. (A mise that leads its own session hands a SIGINT on to
  // no task, and the run goes on to its end.)
  const kills: [string, (run: Launched) => Promise<void>][] = [
    ['SIGINT of the run, as a Ctrl-C', async (run) => void process.kill(-(run.pid as number), 'SIGINT')],
    [
      'SIGKILL of mise',
      async (run) => process.kill(await pidOf(/^mise run e2e stateful$/, run.pid as number), 'SIGKILL'),
    ],
    [
      'SIGKILL of the Playwright runner',
      async () => {
        const where = join(clone, 'e2e', 'stateful');
        const runner = new RegExp(`${where.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\S*@playwright/test/cli\\.js test$`);
        process.kill(await pidOf(runner), 'SIGKILL');
      },
    ],
  ];
  for (const [at, [how, kill]] of kills.entries())
    test(`a run killed by ${how} leaves no server, no worker and no PostgreSQL behind`, async () => {
      // A spec that outlasts the kill; the run's temporary files, the database's cluster among them, are found by TMPDIR.
      const dir = tmp(`t${at}`);
      // A spec of its own in each run, so that a run that went on to its end leaves no cache hit for the next.
      put(clone, {
        'e2e/stateful/specs/slow.spec.ts': [
          "import { test } from '@playwright/test';",
          '',
          `test('waits, to be killed by ${how}', async () => {`,
          '  await new Promise((resolve) => setTimeout(resolve, 20_000));',
          '});',
          '',
        ].join('\n'),
      });
      // Streamed, as on a terminal: under GitHub Actions Turbo holds a task's output back until the task ends.
      const env = { ...SHARED, TMPDIR: dir, TURBO_LOG_ORDER: 'stream' };
      const run = launch('sh', ['-c', 'mise run e2e stateful; exit'], clone, env);
      try {
        let ended = false;
        void run.closed.then(() => {
          ended = true;
        });
        await until(
          'the specs run',
          () => {
            assert.ok(!ended, `the run ended before its specs ran:\n${run.output()}`);
            return /Running \d+ tests/.test(run.output());
          },
          300_000,
        );
        const port = /http:\/\/127\.0\.0\.1:(\d+)/.exec(run.output())?.[1];
        assert.ok(port, run.output());
        const answers = () =>
          fetch(`http://127.0.0.1:${port}/healthz`).then(
            (r) => r.ok,
            () => false,
          );
        assert.ok(await answers(), 'the server answers before the kill');
        // The worker is started once the server answers, and may say so after the specs began.
        await until('the worker answers', () => /the worker answers on port \d+/.test(run.output()), 60_000);
        const workerPort = /the worker answers on port (\d+)/.exec(run.output())?.[1];
        const works = () =>
          fetch(`http://127.0.0.1:${workerPort}/healthz`).then(
            (r) => r.ok,
            () => false,
          );
        assert.ok(await works(), 'the worker answers before the kill');
        assert.ok(
          (await mentioning(dir)).some((line) => /postgres/.test(line)),
          'and its database runs',
        );
        await kill(run);
        await until(`the run ends after ${how}`, () => ended, 120_000);
        await until(
          `after ${how}, the server, the worker and the database are gone`,
          async () => !(await answers()) && !(await works()) && (await mentioning(dir)).length === 0,
          30_000,
        );
      } finally {
        run.kill();
        rmSync(join(clone, 'e2e', 'stateful', 'specs', 'slow.spec.ts'), { force: true });
      }
    });
});
