// The step turbo-cache of this repo (.github/actions/turbo-cache), as a job
// runs it: its script's phases with GITHUB_OUTPUT and GITHUB_ENV as files of
// their own, against a stand-in for the server that answers Turbo's status
// request as the pinned server does, and the wiring of its action.yml, which no
// machine but a runner of the forge runs. The newborn test
// (newborns/turbo-cache.test.ts) runs the whole step around real servers.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createServer as createListener, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { parse } from 'yaml';

const STEP = join(import.meta.dirname, '..', '..', '..', '.github', 'actions', 'turbo-cache');
const CACHES = [
  { cache: 'shared', variable: 'PLX_TURBO_SHARED', item: 'bucket-turbo', bucket: 'acme-ci-turbo' },
  { cache: 'trusted', variable: 'PLX_TURBO_TRUSTED', item: 'bucket-turbo-trusted', bucket: 'acme-ci-turbo-trusted' },
];
/** The ports the step picks from. */
const FIRST = 8585;
const LAST = 8684;

let scratch = '';
before(() => {
  scratch = mkdtempSync(join(tmpdir(), 'plx-turbo-cache-step-'));
});
after(() => rmSync(scratch, { recursive: true, force: true }));

/** `KEY=value` lines of a runner's file. */
const pairs = (text: string): Record<string, string> =>
  Object.fromEntries(
    text
      .split('\n')
      .filter((line) => line.includes('='))
      .map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]),
  );

let runs = 0;
/** One phase of the script, with nothing of the vault's credentials but `env`; never blocking, so a stand-in can answer it. */
async function phase(name: string, env: Record<string, string>) {
  const n = runs++;
  const output = join(scratch, `output-${n}`);
  const githubEnv = join(scratch, `env-${n}`);
  writeFileSync(output, '');
  writeFileSync(githubEnv, '');
  const base = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(OP_|GITHUB_|PLX_)/.test(key)));
  const stdout = await new Promise<string>((resolve, reject) =>
    execFile(
      'bash',
      [join(STEP, 'turbo-cache.sh'), name],
      { encoding: 'utf8', env: { ...base, GITHUB_OUTPUT: output, GITHUB_ENV: githubEnv, ...env } },
      (error, out, err) => (error ? reject(new Error(`${name}: ${error.message}\n${err}`)) : resolve(out)),
    ),
  );
  return {
    stdout,
    outputs: pairs(readFileSync(output, 'utf8')),
    env: pairs(readFileSync(githubEnv, 'utf8')),
  };
}

/**
 * A stand-in for a cache server on loopback, answering Turbo's status request as the pinned server does: 200 for
 * `token`, 401 for any other; with no token, as the server runs without one, 200 for every request.
 */
async function standIn(token?: string): Promise<{ port: number; close(): Promise<void> }> {
  const server = createServer((req, res) => {
    const given = /^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1];
    res.statusCode = req.url === '/v8/artifacts/status' && (token === undefined || given === token) ? 200 : 401;
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address !== 'object') throw new Error('no port');
  return {
    port: address.port,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

/** A port on loopback nothing listens on. */
async function nothing(): Promise<number> {
  const server = await standIn();
  await server.close();
  return server.port;
}

const plan = (cache: string) =>
  phase('plan', { CACHE: cache, OWNER: 'acme', VAULT: 'acme-ci', SERVICE_ACCOUNT: 'true' });
const check = (port: number, server: string) =>
  phase('check', { CACHE: 'trusted', PORT: String(port), TOKEN: 'job-token', SERVER: server });
const announce = (cache: string, keys: string, port: number | '') =>
  phase('announce', { CACHE: cache, KEYS: keys, VAULT: 'acme-ci', PORT: String(port), TOKEN: 'job-token' });

/** Runs `body` with a stand-in holding `token`, or none, and closes it. */
async function withServer<T>(token: string | undefined, body: (port: number) => Promise<T>): Promise<T> {
  const server = await standIn(token);
  try {
    return await body(server.port);
  } finally {
    await server.close();
  }
}

/** Runs `body` while every port the step picks from listens; a port something else holds already stays as it is. */
async function withRangeTaken<T>(body: () => Promise<T>): Promise<T> {
  const listeners: Server[] = [];
  for (let port = FIRST; port <= LAST; port++) {
    const listener = createListener();
    const listening = await new Promise<boolean>((resolve) => {
      listener.once('error', () => resolve(false));
      listener.listen(port, '127.0.0.1', () => resolve(true));
    });
    if (listening) listeners.push(listener);
  }
  try {
    return await body();
  } finally {
    await Promise.all(listeners.map((listener) => new Promise((resolve) => listener.close(resolve))));
  }
}

test('plan names the vault item and the bucket of each cache', async () => {
  for (const { cache, item, bucket } of CACHES) {
    const planned = (await plan(cache)).outputs;
    assert.equal(planned.item, item, cache);
    assert.equal(planned.bucket, bucket, cache);
    assert.equal(planned.vault, 'acme-ci');
  }
});

test('plan masks the job’s token before anything prints it, and announce never prints it', async () => {
  const planned = await plan('trusted');
  const token = planned.outputs.token ?? '';
  assert.match(token, /^[0-9a-f]{64}$/);
  const lines = planned.stdout.split('\n');
  assert.equal(lines[0], `::add-mask::${token}`);
  assert.ok(!lines.slice(1).join('\n').includes(token), 'the token is printed once, in the mask command');
  await withServer(token, async (port) => {
    const told = await phase('announce', { CACHE: 'trusted', KEYS: 'success', PORT: String(port), TOKEN: token });
    assert.ok(told.env.PLX_TURBO_TRUSTED, told.stdout);
    assert.ok(!told.stdout.includes(token));
  });
});

test('plan picks a port from 8585 to 8684 that nothing listens on, a different one from job to job', async () => {
  const ports = new Set<number>();
  for (let n = 0; n < 12; n++) {
    const port = Number((await plan('trusted')).outputs.port);
    assert.ok(port >= FIRST && port <= LAST, String(port));
    ports.add(port);
  }
  assert.ok(ports.size > 1, `twelve plans, one port: ${[...ports]}`);
});

test('where every port of the range listens, plan names none, and announce says no port was free', async () => {
  await withRangeTaken(async () => {
    assert.equal((await plan('trusted')).outputs.port, '');
    const told = await announce('trusted', 'success', '');
    assert.deepEqual(told.env, { PLX_TURBO_TRUSTED: 'none' });
    assert.match(
      told.stdout,
      /^::warning title=Turbo runs without the trusted remote cache::.*no free port in 8585–8684/m,
    );
  });
});

test('check keeps the port where the job’s own server answers', async () => {
  await withServer('job-token', async (port) => {
    const checked = await check(port, 'success');
    assert.deepEqual(checked.outputs, { port: String(port) });
  });
});

test('check moves to another port where a server not of this job answers, with another token or none', async () => {
  for (const token of ['another-job-token', undefined])
    await withServer(token, async (port) => {
      const checked = await check(port, 'success');
      assert.equal(checked.outputs.retry, 'true', String(token));
      const next = Number(checked.outputs.port);
      assert.ok(next >= FIRST && next <= LAST && next !== port, String(next));
      assert.match(checked.stdout, new RegExp(`127\\.0\\.0\\.1:${port}.*127\\.0\\.0\\.1:${next}`));
    });
});

test('check keeps the port where another server answers and no port of the range is free, and says so', async () => {
  await withServer('another-job-token', (port) =>
    withRangeTaken(async () => {
      const checked = await check(port, 'success');
      assert.deepEqual(checked.outputs, { port: String(port) });
      assert.match(checked.stdout, /no free port in 8585–8684/);
    }),
  );
});

test('check leaves a server that did not come up to announce', async () => {
  const port = await nothing();
  assert.deepEqual((await check(port, 'failure')).outputs, { port: String(port) });
});

test('announce tells turbow of the cache it was asked for, and never of the other', async () => {
  for (const { cache, variable } of CACHES) {
    await withServer('job-token', async (port) => {
      assert.deepEqual((await announce(cache, 'success', port)).env, {
        [variable]: `http://127.0.0.1:${port}`,
        [`${variable}_TOKEN`]: 'job-token',
      });
      for (const keys of ['skipped', 'failure'])
        assert.deepEqual((await announce(cache, keys, port)).env, { [variable]: 'none' }, `${cache} ${keys}`);
    });
    assert.deepEqual((await announce(cache, 'success', await nothing())).env, { [variable]: 'none' }, cache);
  }
});

test('announce counts a server as the job’s only where it takes the job’s token and refuses another', async () => {
  for (const token of ['another-job-token', undefined])
    await withServer(token, async (port) => {
      const told = await announce('trusted', 'success', port);
      assert.deepEqual(told.env, { PLX_TURBO_TRUSTED: 'none' }, String(token));
      assert.match(told.stdout, new RegExp(`did not come up on 127\\.0\\.0\\.1:${port}`));
    });
});

test('a job without the remote cache it asked for gets one warning on the run, naming the cause; a job with its server none', async () => {
  const warnings = (stdout: string) => stdout.split('\n').filter((line) => line.startsWith('::warning '));
  for (const { cache, item } of CACHES) {
    await withServer('another-job-token', async (port) => {
      for (const [keys, cause] of [
        ['skipped', /no vault/],
        ['failure', new RegExp(`${item}\\b.*the vault acme-ci`)],
        ['success', /did not come up/],
      ] as const) {
        const said = warnings((await announce(cache, keys, port)).stdout);
        assert.equal(said.length, 1, `${cache} ${keys}: ${said.join('\n')}`);
        assert.match(said[0] ?? '', new RegExp(`^::warning title=Turbo runs without the ${cache} remote cache::`));
        assert.match(said[0] ?? '', cause);
      }
    });
    await withServer('job-token', async (port) =>
      assert.deepEqual(warnings((await announce(cache, 'success', port)).stdout), [], cache),
    );
  }
});

interface Step {
  id?: string;
  if?: string;
  env?: Record<string, string>;
  'continue-on-error'?: boolean;
  uses?: string;
}

/** The steps of action.yml, in order. */
const steps = (): Step[] => parse(readFileSync(join(STEP, 'action.yml'), 'utf8')).runs.steps;

/** The steps that start the server. */
const starts = () => steps().filter((step) => step.uses?.startsWith('brunojppb/turbo-cache-server@'));

test('every start of the server is the pinned action, bound to loopback whatever the job’s environment holds', () => {
  const { PORT: _, ...first } = starts()[0]?.env ?? {};
  for (const start of starts()) {
    assert.match(start.uses ?? '', /^brunojppb\/turbo-cache-server@[0-9a-f]{40}$/);
    assert.equal(start.uses, starts()[0]?.uses);
    assert.equal(start.env?.HOST, '127.0.0.1');
    const { PORT: __, ...rest } = start.env ?? {};
    assert.deepEqual(rest, first, `${start.id}: the same server but for its port`);
  }
});

test('a server that does not come up fails no job, and a start after the first follows a check that moved the port', () => {
  const all = steps();
  const ids = all.map((step) => step.id);
  assert.equal(starts().length, 3, 'three starts at most: the first, and two where another job’s server took the port');
  assert.match(
    starts()[0]?.if ?? '',
    /&& steps\.plan\.outputs\.port != ''/,
    'without a free port the step starts nothing',
  );
  for (const [n, start] of starts().entries()) {
    assert.equal(start['continue-on-error'], true, start.id);
    const at = ids.indexOf(start.id);
    if (n > 0) {
      const moved = all[at - 1];
      assert.equal(start.if, `\${{ steps.${moved?.id}.outputs.retry == 'true' }}`, start.id);
      assert.equal(start.env?.PORT, `\${{ steps.${moved?.id}.outputs.port }}`, start.id);
    }
    const checked = all[at + 1];
    if (checked?.id === 'announce') continue;
    assert.equal(checked?.env?.SERVER, `\${{ steps.${start.id}.outcome }}`, `${checked?.id} hears of ${start.id}`);
    assert.equal(checked?.env?.PORT, start.env?.PORT, `${checked?.id} checks the port ${start.id} was given`);
  }
  assert.equal(all.at(-1)?.id, 'announce');
  assert.equal(ids.indexOf(starts().at(-1)?.id), all.length - 2, 'announce checks the last start itself');
});
