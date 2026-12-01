import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readlinkSync,
  rmSync,
  statfsSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { builtVersion, close, open, tryRun, warnsOfStore } from './helpers.ts';
import { startRegistry } from './registry.ts';
import { root, storeDir } from './scratch.ts';

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

test('a command that outlives its time limit is killed with all it started, and reported, so that a hung newborn cannot hang a version', async () => {
  const started = Date.now();
  // A background grandchild that holds on to the output, and the command waiting for it.
  const ran = await tryRun('sh', ['-c', 'sleep 30 & echo $!; wait'], tmpdir(), {}, 500);
  assert.equal(ran.ok, false);
  assert.match(ran.output, /timed out after 500 ms/);
  assert.ok(Date.now() - started < 10_000);
  const grandchild = Number(/^(\d+)$/m.exec(ran.output)?.[1]);
  assert.ok(grandchild > 0, ran.output);
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(alive(grandchild), false, 'the grandchild is killed too');
});

test('what a command that succeeded started is killed with it', async () => {
  const ran = await tryRun('sh', ['-c', 'sleep 30 >/dev/null 2>&1 & echo $!'], tmpdir());
  assert.equal(ran.ok, true);
  const grandchild = Number(ran.output.trim());
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(alive(grandchild), false);
});

test('a test file interrupted as by Ctrl-C ends what its commands and servers started, so that nothing holds on to the run’s directory', async () => {
  // A test file of its own, whose command and server run on in process groups of their own, as a newborn test's do.
  const file = [
    "import { spawn } from 'node:child_process';",
    "import { adopt, launch } from './helpers.ts';",
    "const run = launch('sh', ['-c', 'echo $$; exec sleep 30'], process.cwd(), {});",
    "const server = spawn('sleep', ['30'], { detached: true, stdio: 'ignore' });",
    'adopt(server);',
    'const wait = setInterval(() => { if (run.output()) { console.log([run.output().trim(), server.pid].join(" ")); clearInterval(wait); } }, 20);',
    'setTimeout(() => {}, 30_000);',
  ].join('\n');
  const child = spawn(process.execPath, ['--input-type=module', '-e', file], {
    cwd: import.meta.dirname,
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const pids = await new Promise<number[]>((resolve) =>
    child.stdout.on('data', (chunk) => resolve(String(chunk).trim().split(' ').map(Number))),
  );
  assert.equal(pids.length, 2);
  for (const pid of pids) assert.ok(alive(pid));
  const ended = new Promise((resolve) => child.on('exit', (code, signal) => resolve(code ?? signal)));
  child.kill('SIGINT');
  assert.equal(await ended, 130);
  await new Promise((resolve) => setTimeout(resolve, 100));
  for (const pid of pids) assert.equal(alive(pid), false, `${pid} ended with the file`);
});

test('a second Ctrl-C ends a test file at once, with what its commands started, whatever they do with the first', async () => {
  const file = [
    "import { launch } from './helpers.ts';",
    "const run = launch('sh', ['-c', 'trap \"\" INT; echo $$; exec sleep 30'], process.cwd(), {});",
    'const wait = setInterval(() => { if (run.output()) { console.log(run.output().trim()); clearInterval(wait); } }, 20);',
    'setTimeout(() => {}, 30_000);',
  ].join('\n');
  const child = spawn(process.execPath, ['--input-type=module', '-e', file], {
    cwd: import.meta.dirname,
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const command = await new Promise<number>((resolve) =>
    child.stdout.on('data', (chunk) => resolve(Number(String(chunk).trim()))),
  );
  const ended = new Promise((resolve) => child.on('exit', (code, signal) => resolve(code ?? signal)));
  const started = Date.now();
  child.kill('SIGINT');
  await new Promise((resolve) => setTimeout(resolve, 300));
  child.kill('SIGINT');
  assert.equal(await ended, 130);
  assert.ok(Date.now() - started < 5000, `${Date.now() - started} ms, not at once`);
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(alive(command), false, 'the command that ignored the first is killed');
});

test('a test file whose TMPDIR is not a run’s directory itself claims one, and KEEP=1 marks that one kept', async () => {
  const inside = join(process.env.TMPDIR ?? '', 'not-a-run');
  mkdirSync(inside, { recursive: true });
  const file = [
    "import { close, open } from './helpers.ts';",
    'console.log(process.env.TMPDIR);',
    "await open('kept', { registry: false });",
    'await close();',
  ].join('\n');
  const ran = spawnSync(process.execPath, ['--input-type=module', '-e', file], {
    cwd: import.meta.dirname,
    encoding: 'utf8',
    env: { ...process.env, TMPDIR: inside, KEEP: '1' },
  });
  const run = ran.stdout.split('\n')[0] ?? '';
  try {
    assert.equal(ran.status, 0, ran.stderr);
    assert.equal(dirname(run), root(), `${run} is a run’s directory`);
    assert.equal(existsSync(join(run, 'kept')), true, 'and is kept');
  } finally {
    rmSync(inside, { recursive: true, force: true });
    if (dirname(run) === root()) rmSync(run, { recursive: true, force: true });
  }
});

test('a newborn fails for pnpm’s warning only when it names the store the run was placed beside', () => {
  const warning = (store: string) =>
    `[WARN] The store at ${store}/v11 is not used because packages cannot be hard linked from it into this project. Using the store at /tmp/.pnpm-store/v11 instead. Set storeDir to choose the store.`;
  assert.equal(warnsOfStore(warning('/home/u/.local/share/pnpm/store'), '/home/u/.local/share/pnpm/store'), true);
  assert.equal(
    warnsOfStore(warning('/mnt/other/pnpm-store'), '/home/u/.local/share/pnpm/store'),
    false,
    'a store of the contributor’s own, elsewhere',
  );
  assert.equal(warnsOfStore('Done in 40ms using pnpm v12.25.1', '/home/u/.local/share/pnpm/store'), false);
});

test('a command prints the same plain text whether or not the run has a terminal', async () => {
  // In a terminal, node --test gives each test file FORCE_COLOR=1; without one it gives none.
  const colouring = ['-e', "console.log(require('node:util').styleText('green', '2 passed'))"];
  const before = process.env.FORCE_COLOR;
  try {
    delete process.env.FORCE_COLOR;
    const without = await tryRun('node', colouring, tmpdir());
    process.env.FORCE_COLOR = '1';
    const within = await tryRun('node', colouring, tmpdir());
    assert.equal(without.output, '2 passed\n');
    assert.equal(within.output, without.output);
  } finally {
    if (before === undefined) delete process.env.FORCE_COLOR;
    else process.env.FORCE_COLOR = before;
  }
});

/** A workspace of the four published packages at `version`, and templates that pin the plx at the given versions. */
function workspace(version: string, pins: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'plx-newborn-test-'));
  for (const name of ['cli-template', 'lib', 'cli', 'cli-ci']) {
    mkdirSync(join(dir, 'packages', name), { recursive: true });
    writeFileSync(join(dir, 'packages', name, 'package.json'), JSON.stringify({ name: `@plexus-ms/${name}`, version }));
  }
  for (const [template, pin] of Object.entries(pins)) {
    mkdirSync(join(dir, 'templates', template, 'files'), { recursive: true });
    writeFileSync(
      join(dir, 'templates', template, 'files', 'mise.toml.jinja'),
      `[tools]\n"npm:@plexus-ms/cli" = { version = "${pin}", allow_low_downloads = true }\n`,
    );
  }
  return dir;
}

test('the workspace builds the version its templates pin, or the newborn says which template does not', () => {
  const agree = workspace('0.5.0', { 'repo-turbo': '0.5.0', 'repo-operations': '0.5.0' });
  const apart = workspace('0.5.0', { 'repo-turbo': '0.5.0', 'repo-operations': '0.4.0' });
  try {
    assert.equal(builtVersion(agree), '0.5.0');
    assert.throws(
      () => builtVersion(apart),
      /the packages of this workspace are 0\.5\.0, and the templates pin another plx:\n {2}templates\/repo-operations\/files\/mise\.toml\.jinja pins 0\.4\.0\n/,
    );
  } finally {
    rmSync(agree, { recursive: true, force: true });
    rmSync(apart, { recursive: true, force: true });
  }
  const skew = workspace('0.5.0', {});
  writeFileSync(join(skew, 'packages/lib/package.json'), JSON.stringify({ name: '@plexus-ms/lib', version: '0.4.0' }));
  try {
    assert.throws(() => builtVersion(skew), /@plexus-ms\/lib is 0\.4\.0 and @plexus-ms\/cli-template is 0\.5\.0/);
  } finally {
    rmSync(skew, { recursive: true, force: true });
  }
});

test('the registry serves the packed packages of its directory, with a tarball that is the file', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'plx-registry-test-'));
  mkdirSync(join(dir, 'src', 'package'), { recursive: true });
  writeFileSync(
    join(dir, 'src', 'package', 'package.json'),
    JSON.stringify({ name: '@plexus-ms/cli', version: '9.9.9' }),
  );
  execFileSync('tar', ['-czf', join(dir, 'plexus-ms-cli-9.9.9.tgz'), '-C', join(dir, 'src'), 'package']);
  rmSync(join(dir, 'src'), { recursive: true });
  const registry = await startRegistry(dir);
  try {
    const answer = await fetch(`${registry.url}@plexus-ms%2Fcli`);
    const packument = (await answer.json()) as {
      'dist-tags': { latest: string };
      versions: Record<string, { dist: { tarball: string } }>;
    };
    assert.equal(packument['dist-tags'].latest, '9.9.9');
    const tarball = await fetch(packument.versions['9.9.9']?.dist.tarball ?? '');
    assert.equal(tarball.status, 200);
    assert.ok((await tarball.arrayBuffer()).byteLength > 0);
    assert.equal((await fetch(`${registry.url}tarballs/not-there.tgz`)).status, 404);
    // A request that is not a path is no crash and no answer left open.
    for (const path of ['tarballs/%', 'x%E0%A4%A'])
      assert.equal((await fetch(`${registry.url}${path}`)).status, 400, path);
    // Only the tarballs of its directory: no path that leaves it, encoded or absolute, and no name it does not hold.
    for (const path of [
      '..%2f..%2f..%2f..%2fetc%2fhosts',
      '%2Fetc%2Fhosts',
      '..%2fpackage.json',
      'src%2f..%2fplexus-ms-cli-9.9.9.tgz',
    ])
      assert.equal((await fetch(`${registry.url}tarballs/${path}`)).status, 404, path);
  } finally {
    await registry.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a registry whose upstream does not answer says so, naming it, within its time limit', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'plx-registry-test-'));
  const silent = createServer(() => {});
  await new Promise<void>((resolve) => silent.listen(0, '127.0.0.1', resolve));
  const port = (silent.address() as { port: number }).port;
  const registry = await startRegistry(dir, { upstream: `http://127.0.0.1:${port}`, timeout: 200 });
  try {
    const started = Date.now();
    const answer = await fetch(`${registry.url}left-pad`);
    assert.equal(answer.status, 502);
    assert.match(
      await answer.text(),
      new RegExp(`the public registry http://127\\.0\\.0\\.1:${port} did not answer within 200 ms`),
    );
    assert.ok(Date.now() - started < 5000);
  } finally {
    await registry.stop();
    silent.closeAllConnections();
    silent.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a newborn lies on disk, on the filesystem of the user’s pnpm store, and short enough for a database’s socket below it', async () => {
  const dir = await open('place', { registry: false });
  try {
    assert.equal([0x01021994, 0x858458f6].includes(statfsSync(dir).type), false, `${dir} is in memory`);
    const store = (path: string): number => (existsSync(path) ? statSync(path).dev : store(dirname(path)));
    const possible = ['/tmp', '/var/tmp'].some((path) => statSync(path).dev === store(storeDir()));
    if (possible)
      assert.equal(statSync(dir).dev, store(storeDir()), `${dir} is not on the filesystem of ${storeDir()}`);
    // The longest a test makes: the newborn of e2e-playwright, a run's TMPDIR in it, the database's directory and socket.
    const socket = join(
      dirname(dir),
      'plx-newborn-e2e-playwright-XXXXXX',
      's0',
      'test-postgres-XXXXXX',
      '.s.PGSQL.65535',
    );
    assert.ok(socket.length <= (process.platform === 'darwin' ? 103 : 107), `${socket} is ${socket.length} bytes`);
  } finally {
    await close();
  }
});

/** A data directory down to the entries of its version directories: every entry's name, kind, link target and mtime. */
function listing(root: string, depth = 4): string[] {
  const lines: string[] = [];
  const walk = (path: string, left: number) => {
    for (const name of readdirSync(path).sort()) {
      const child = join(path, name);
      const st = lstatSync(child);
      const kind = st.isSymbolicLink() ? `-> ${readlinkSync(child)}` : st.isDirectory() ? 'dir' : `file ${st.size}`;
      lines.push(`${child.slice(root.length)} ${kind} ${st.mtimeMs}`);
      if (left > 1 && st.isDirectory() && !st.isSymbolicLink()) walk(child, left - 1);
    }
  };
  walk(root, depth);
  return lines;
}

test('a newborn run creates, changes and deletes nothing in the user’s mise installs, and links all but the @plexus-ms packages', async () => {
  const base = mkdtempSync(join(tmpdir(), 'plx-mise-test-'));
  const users = join(base, 'user-mise');
  // Tools mise knows by name, as the reviewer's machine had them: it keeps a `global` link in each.
  for (const tool of ['uv', 'biome']) {
    mkdirSync(join(users, 'installs', tool, '1.0.0', 'bin'), { recursive: true });
    writeFileSync(join(users, 'installs', tool, '1.0.0', 'bin', tool), '#!/bin/sh\n');
    writeFileSync(join(users, 'installs', tool, '.mise.backend.toml'), 'backend = "x"\n');
    for (const link of ['1.0', 'latest', 'global']) symlinkSync('./1.0.0', join(users, 'installs', tool, link));
  }
  mkdirSync(join(users, 'installs', 'npm-plexus-ms-cli', '0.1.0'), { recursive: true });
  const before = listing(users);
  try {
    const dir = await open('layout', { users, registry: false });
    const project = join(dir, 'project');
    mkdirSync(project);
    writeFileSync(join(project, 'mise.toml'), '[tools]\n');
    assert.ok((await tryRun('mise', ['trust'], project)).ok);
    assert.ok((await tryRun('mise', ['install'], project)).ok);
    assert.deepEqual(listing(users), before, 'the user’s directory is as it was, entry by entry');
    assert.deepEqual(
      readdirSync(join(dir, 'mise-system', 'installs')).sort(),
      ['biome', 'uv'],
      'every tool but the @plexus-ms packages',
    );
    assert.ok(readdirSync(join(dir, 'mise-system', 'installs', 'uv')).includes('1.0.0'));
  } finally {
    await close();
    rmSync(base, { recursive: true, force: true });
  }
});

test('a machine with no mise installs at all has none to link, and a newborn world still opens', async () => {
  const dir = await open('none', { users: join(tmpdir(), 'plx-no-such-mise-data'), registry: false });
  try {
    assert.deepEqual(readdirSync(join(dir, 'mise-system', 'installs')), []);
  } finally {
    await close();
  }
});
