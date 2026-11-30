// An E2E suite of the template e2e-playwright, in newborn repos of the
// Turborepo template with updates beside it: one with a stateless app and its
// suite, and one with the answer `postgres`, a stateful app and its suite, the
// app's `migrate` and `seed` written as its author writes them. Each passes
// `mise e2e` from a fresh clone, its suite starting the app's build output.
// Without Chromium in Playwright's shared cache the run fails, naming the
// command that installs it, and that command does. The suite's own `e2e` fails
// without the build output and does not build it. Editing a spec moves the
// hash of the suite's `e2e` and leaves the app's `build`; editing the app moves
// both. A run killed by SIGINT or SIGKILL of `mise`, or by SIGKILL of the
// Playwright runner that started the app, leaves no server and no PostgreSQL
// behind. The repo's own `check`, `plx doctor` in it, passes. Created by `plx
// new`; it needs the network.
//
// Playwright's shared cache is, for these tests, `node_modules/.cache/ms-playwright`
// of this workspace: kept from one run to the next and never the user's.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { awaitingDoctor, born, close, type Launched, launch, open, pass, put, relock, sh, tryRun } from './helpers.ts';

const SHARED = { PLAYWRIGHT_BROWSERS_PATH: join(import.meta.dirname, '..', 'node_modules', '.cache', 'ms-playwright') };

let here = '';
before(async () => {
  here = await open('e2e-playwright');
});
after(close);

/** git with an identity and no signing, as a newborn has neither. */
const git = (dir: string, ...args: string[]) =>
  sh(
    'git',
    ['-c', 'commit.gpgsign=false', '-c', 'user.name=newborn', '-c', 'user.email=newborn@example.invalid', ...args],
    dir,
  );

/** What the stateful app's author writes: a migrate and a seed, run with the database in DATABASE_URL, and a page that reads it. */
function authored(app: string): void {
  const manifest = JSON.parse(readFileSync(join(app, 'package.json'), 'utf8'));
  const psql = (sql: string) => `psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -c "${sql}"`;
  manifest.scripts.migrate = psql('create table greeting (text text not null)');
  manifest.scripts.seed = psql("insert into greeting values ('hello from the seed')");
  put(app, {
    'package.json': manifest,
    'src/app/greeting/page.tsx': [
      "import { execFileSync } from 'node:child_process';",
      "import { connection } from 'next/server';",
      '',
      'export default async function Greeting() {',
      '  await connection();',
      "  const sql = ['-Atc', 'select text from greeting'];",
      "  return <p>{execFileSync('psql', [process.env.DATABASE_URL ?? '', ...sql], { encoding: 'utf8' }).trim()}</p>;",
      '}',
      '',
    ].join('\n'),
  });
}

/**
 * A newborn repo with an app of `profile` at apps/<profile> and its suite at
 * e2e/<profile>, committed; returns the repo. `fresh` clones it.
 */
async function newborn(profile: string, answers: Record<string, string> = {}): Promise<string> {
  const dir = await born(join(here, profile), ['repo-turbo', 'updates'], { tenant: 'acme', ...answers });
  await born(join(dir, 'apps', profile), ['app-nextjs'], { name: `@acme/${profile}`, profile });
  await born(join(dir, 'e2e', profile), ['e2e-playwright'], { app: `@acme/${profile}` });
  if (profile === 'stateful') {
    authored(join(dir, 'apps', profile));
    put(dir, {
      'e2e/stateful/specs/greeting.spec.ts': [
        "import { expect, test } from '@playwright/test';",
        '',
        "test('the page shows what the seed wrote into the migrated database', async ({ page }) => {",
        "  await page.goto('/greeting');",
        "  await expect(page.getByText('hello from the seed')).toBeVisible();",
        '});',
        '',
      ].join('\n'),
    });
  }
  await relock(dir);
  await awaitingDoctor(dir);
  await git(dir, 'add', '-A');
  await git(dir, 'commit', '--no-verify', '-q', '-m', 'born');
  return dir;
}

/** A fresh clone of `dir`, its tools installed, as a checkout on another machine. */
async function fresh(dir: string, name: string): Promise<string> {
  const clone = join(here, name);
  await git(here, 'clone', '-q', dir, clone);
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

describe('a repo with a stateless app and its suite', () => {
  let repo = '';
  before(async () => {
    repo = await newborn('stateless');
  });

  test("the suite's marker lists its template and names the app", () => {
    const marker = readFileSync(join(repo, 'e2e', 'stateless', 'PLEXUS.md'), 'utf8');
    assert.match(marker, /^---\ntemplates: \[e2e-playwright\]\napp: "@acme\/stateless"\n---\n/);
  });

  test('without Chromium in the shared cache, mise e2e fails naming the command that installs it, which does', async () => {
    const clone = await fresh(repo, 'stateless-browserless');
    const empty = join(here, 'no-browsers');
    mkdirSync(empty, { recursive: true });
    const ran = await tryRun('mise', ['run', 'e2e'], clone, { PLAYWRIGHT_BROWSERS_PATH: empty });
    assert.equal(ran.ok, false, ran.output);
    const named = /install it with `([^`]+)` in (\S+)/.exec(ran.output);
    assert.ok(named, ran.output);
    const [, command, where] = named as unknown as [string, string, string];
    assert.equal(where, join(clone, 'e2e', 'stateless'));
    await sh('mise', ['exec', '--', 'sh', '-c', command], where, SHARED);
    const again = await tryRun('mise', ['run', 'e2e'], clone, SHARED);
    assert.ok(again.ok, again.output);
  });

  describe('from a fresh clone', () => {
    let clone = '';
    before(async () => {
      clone = await fresh(repo, 'stateless-clone');
    });

    test('passes mise e2e: the suite starts the build output, and its spec finds the app', async () => {
      const ran = await tryRun('mise', ['run', 'e2e'], clone, SHARED);
      assert.ok(ran.ok, ran.output);
      assert.match(ran.output, /\s1 passed \(/);
    });

    test('passes its own check: lint of the suite, and plx doctor', async () => {
      await pass(clone, 'stateless', 'check');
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

    test("editing a spec moves the suite's e2e and not the app's build; editing the app moves both", async () => {
      const [e2e, build] = ['@acme/stateless-e2e#e2e', '@acme/stateless#build'];
      const first = await hashes(clone, '@acme/stateless-e2e');
      assert.ok(first[e2e] && first[build], JSON.stringify(first));
      const spec = join(clone, 'e2e', 'stateless', 'specs', 'home.spec.ts');
      put(clone, { 'e2e/stateless/specs/home.spec.ts': `${readFileSync(spec, 'utf8')}// edited\n` });
      await git(clone, 'add', '-A');
      const specEdited = await hashes(clone, '@acme/stateless-e2e');
      assert.notEqual(specEdited[e2e], first[e2e]);
      assert.equal(specEdited[build], first[build]);
      const page = join(clone, 'apps', 'stateless', 'src', 'app', 'page.tsx');
      put(clone, { 'apps/stateless/src/app/page.tsx': `${readFileSync(page, 'utf8')}// edited\n` });
      await git(clone, 'add', '-A');
      const appEdited = await hashes(clone, '@acme/stateless-e2e');
      assert.notEqual(appEdited[e2e], specEdited[e2e]);
      assert.notEqual(appEdited[build], specEdited[build]);
    });
  });
});

/** The command lines of every process that mentions `text`. */
async function mentioning(text: string): Promise<string[]> {
  const ps = await sh('ps', ['-axww', '-o', 'args='], here);
  return ps.split('\n').filter((line) => line.includes(text));
}

/** Resolves once `check` holds, polling; rejects after `seconds`. */
async function until(what: string, seconds: number, check: () => Promise<boolean> | boolean): Promise<void> {
  for (const end = Date.now() + seconds * 1000; Date.now() < end; ) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`${what}: not within ${seconds} s`);
}

describe('a repo with a stateful app, its suite and the answer postgres', () => {
  let clone = '';
  before(async () => {
    clone = await fresh(await newborn('stateful', { postgres: '18.6' }), 'stateful-clone');
  });

  test('passes mise e2e from a fresh clone: migrate and seed run against the database the server gets', async () => {
    const ran = await tryRun('mise', ['run', 'e2e', 'stateful'], clone, SHARED);
    assert.ok(ran.ok, ran.output);
    assert.match(ran.output, /CREATE TABLE/);
    assert.match(ran.output, /INSERT 0 1/);
    assert.match(ran.output, /\s2 passed \(/);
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
    test(`a run killed by ${how} leaves no server and no PostgreSQL behind`, async () => {
      // A spec that outlasts the kill; the run's temporary files, the database's cluster among them, are found by TMPDIR.
      // Short, as the database's socket lies in it and a socket's path holds at most about a hundred bytes.
      const tmp = join(here, `t${at}`);
      mkdirSync(tmp, { recursive: true });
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
      const env = { ...SHARED, TMPDIR: tmp, TURBO_LOG_ORDER: 'stream' };
      const run = launch('sh', ['-c', 'mise run e2e stateful; exit'], clone, env);
      try {
        let ended = false;
        void run.closed.then(() => {
          ended = true;
        });
        await until('the specs run', 300, () => {
          assert.ok(!ended, `the run ended before its specs ran:\n${run.output()}`);
          return /Running \d+ tests/.test(run.output());
        });
        const port = /http:\/\/127\.0\.0\.1:(\d+)/.exec(run.output())?.[1];
        assert.ok(port, run.output());
        const answers = () =>
          fetch(`http://127.0.0.1:${port}/healthz`).then(
            (r) => r.ok,
            () => false,
          );
        assert.ok(await answers(), 'the server answers before the kill');
        assert.ok(
          (await mentioning(tmp)).some((line) => /postgres/.test(line)),
          'and its database runs',
        );
        await kill(run);
        await Promise.race([run.closed, new Promise((resolve) => setTimeout(resolve, 120_000))]);
        await until(`after ${how}, the server and the database are gone`, 30, async () => {
          return !(await answers()) && (await mentioning(tmp)).length === 0;
        });
      } finally {
        run.kill();
        rmSync(join(clone, 'e2e', 'stateful', 'specs', 'slow.spec.ts'), { force: true });
      }
    });
});
