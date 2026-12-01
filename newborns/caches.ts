// Turbo's remote caches for the newborn tests, as the step turbo-cache of this
// repo starts them in a job: an S3 stand-in, RustFS in a container published
// on a free loopback port, with the tenant acme's buckets, and the cache
// server the step's action starts, its binary fetched at the commit the step
// pins, each from an empty environment and an empty directory so that no
// TURBO_TOKEN reaches it but the one given. Every server's log is kept: what a
// test reads to count the requests a job made. Or the whole step, run from its
// action.yml (composite.ts), with the pinned action's own code starting the
// server as the runner runs it.
import { type ChildProcess, spawn } from 'node:child_process';
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { arch, platform } from 'node:os';
import { join } from 'node:path';
import { type CompositeRun, runComposite } from './composite.ts';
import { adopt, sh, tryRun } from './helpers.ts';

const WORKSPACE = join(import.meta.dirname, '..');
const STEP = join(WORKSPACE, '.github', 'actions', 'turbo-cache');
const RUSTFS = 'rustfs/rustfs:1.0.5';
const KEY = 'newborn-access';
const SECRET = 'newborn-secret-not-a-real-one';

/** Waits until `url` answers 200, or throws after a minute. */
async function answers(url: string): Promise<void> {
  const until = Date.now() + 60_000;
  for (;;) {
    try {
      if ((await fetch(url)).ok) return;
    } catch {}
    if (Date.now() > until) throw new Error(`${url} did not answer`);
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

/** The S3 stand-in and the cache servers started against it. */
export interface Caches {
  /** The stand-in's address, `http://127.0.0.1:<port>`. */
  s3: string;
  /** One S3 call to the stand-in, signed by curl. */
  call(method: string, path: string): Promise<string>;
  /** The keys of a bucket below a team, as the server writes them: `<team>/<hash>`. */
  keys(bucket: string, team?: string): Promise<string[]>;
  /** A cache server for `bucket` on `port`, with `token` where given; resolves with its log once it answers. */
  serve(bucket: string, port: number, token?: string): Promise<string[]>;
  /**
   * The step turbo-cache for `cache`, run from its action.yml in `dir` as a job of the owner acme runs it, with the
   * vault's read stood in for by the stand-in's keys; what the job's later steps get.
   */
  step(cache: 'shared' | 'trusted', dir: string): Promise<CompositeRun>;
  /** Kills the servers the steps started so far. */
  stopSteps(): void;
  /** Kills the servers and removes the stand-in. */
  stop(): Promise<void>;
}

/** The pinned action's code and its server's binary for this machine, at the commit the step pins, into `dir`. */
async function fetchAction(dir: string): Promise<{ binary: string; main: string }> {
  const step = readFileSync(join(STEP, 'action.yml'), 'utf8');
  const sha = /uses: brunojppb\/turbo-cache-server@([0-9a-f]{40})/.exec(step)?.[1];
  if (!sha) throw new Error('the step pins no brunojppb/turbo-cache-server by commit');
  // The names the action's own action/util.mjs picks.
  const name = platform() === 'darwin' ? `decay-darwin-${arch()}` : `decay-${arch()}`;
  const into = join(dir, 'turbo-cache-server', 'action');
  mkdirSync(into, { recursive: true });
  for (const file of [name, 'main.mjs', 'util.mjs']) {
    const answer = await fetch(`https://raw.githubusercontent.com/brunojppb/turbo-cache-server/${sha}/action/${file}`);
    if (!answer.ok) throw new Error(`no ${file} at ${sha}: ${answer.status}`);
    writeFileSync(join(into, file), Buffer.from(await answer.arrayBuffer()));
  }
  chmodSync(join(into, name), 0o755);
  return { binary: join(into, name), main: join(into, 'main.mjs') };
}

/** RustFS with `buckets`, and the pinned action's code with its server's binary, in `dir`. */
export async function startCaches(dir: string, buckets: string[]): Promise<Caches> {
  const servers: ChildProcess[] = [];
  // The servers the action started: each leads a process group of its own, which the action leaves running.
  const actionServers: number[] = [];
  // The container's id, the one line of its kind: a first run pulls the image and prints its progress too.
  const started = (
    await sh(
      'docker',
      [
        'run',
        '-d',
        '--rm',
        '-p',
        '127.0.0.1::9000',
        '-e',
        `RUSTFS_ACCESS_KEY=${KEY}`,
        '-e',
        `RUSTFS_SECRET_KEY=${SECRET}`,
        RUSTFS,
      ],
      dir,
    )
  ).match(/^[0-9a-f]{64}$/m);
  const container = started?.[0] ?? '';
  const stopSteps = () => {
    for (const pid of actionServers.splice(0))
      try {
        process.kill(-pid, 'SIGKILL');
      } catch {}
  };
  const stop = async () => {
    for (const child of servers)
      try {
        if (child.pid) process.kill(-child.pid, 'SIGKILL');
      } catch {}
    stopSteps();
    if (container) await tryRun('docker', ['rm', '-f', container], dir);
  };
  try {
    if (!container) throw new Error('docker run printed no container id');
    const published = (await sh('docker', ['port', container, '9000/tcp'], dir)).trim().split('\n')[0] ?? '';
    const s3 = `http://${published}`;
    const call = (method: string, path: string) =>
      sh(
        'curl',
        ['-fsS', '-X', method, '--aws-sigv4', 'aws:amz:us-east-1:s3', '--user', `${KEY}:${SECRET}`, `${s3}/${path}`],
        dir,
      );
    const until = Date.now() + 60_000;
    const listing = ['-fsS', '-o', '/dev/null', '--aws-sigv4', 'aws:amz:us-east-1:s3', '--user', `${KEY}:${SECRET}`];
    while ((await tryRun('curl', [...listing, `${s3}/`], dir)).ok === false) {
      if (Date.now() > until) throw new Error(`the S3 stand-in at ${s3} did not come up`);
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    for (const bucket of buckets) await call('PUT', bucket);
    const { binary, main } = await fetchAction(dir);
    return {
      s3,
      call,
      keys: async (bucket, team = 'acme-web') => {
        const xml = await call('GET', `${bucket}?list-type=2&prefix=${team}/`);
        return [...xml.matchAll(/<Key>([^<]*)<\/Key>/g)].map((m) => m[1] ?? '');
      },
      serve: async (bucket, port, token) => {
        const cwd = join(dir, `server-${port}`);
        mkdirSync(cwd);
        const child = spawn(binary, [], {
          cwd,
          detached: true,
          stdio: ['ignore', 'pipe', 'pipe'],
          env: {
            PATH: '/usr/bin:/bin',
            OTEL_SDK_DISABLED: 'true',
            PORT: String(port),
            S3_ENDPOINT: s3,
            S3_REGION: 'us-east-1',
            S3_BUCKET_NAME: bucket,
            S3_ACCESS_KEY: KEY,
            S3_SECRET_KEY: SECRET,
            S3_USE_PATH_STYLE: 'true',
            ...(token ? { TURBO_TOKEN: token } : {}),
          },
        });
        const log: string[] = [];
        child.stdout?.on('data', (chunk: Buffer) => log.push(...chunk.toString().split('\n').filter(Boolean)));
        child.stderr?.on('data', (chunk: Buffer) => log.push(...chunk.toString().split('\n').filter(Boolean)));
        servers.push(child);
        adopt(child);
        await answers(`http://127.0.0.1:${port}/management/health`);
        return log;
      },
      step: (cache, at) => {
        mkdirSync(at, { recursive: true });
        return runComposite(STEP, {
          dir: at,
          inputs: { cache, 'op-service-account-token': 'a-service-account-token' },
          github: { repository_owner: 'acme' },
          env: { OP_CONNECT_HOST: '', OP_CONNECT_TOKEN: '' },
          uses: {
            // The vault's read: each output the field its pointer names, from the stand-in.
            '1password/load-secrets-action': async (env) => {
              const fields: Record<string, string> = {
                endpoint: s3,
                region: 'us-east-1',
                'access-key-id': KEY,
                'secret-access-key': SECRET,
              };
              const outputs = Object.fromEntries(
                Object.entries(env)
                  .filter(([, value]) => value.startsWith('op://acme-ci/'))
                  .map(([name, value]) => [name, fields[value.slice(value.lastIndexOf('/') + 1)] ?? '']),
              );
              return { ok: true, outputs };
            },
            // The action's own code, as the runner starts it: a state file and a temporary directory of its own.
            'brunojppb/turbo-cache-server': async (env, own) => {
              mkdirSync(join(own, 'tmp'), { recursive: true });
              const state = join(own, 'state');
              writeFileSync(state, '');
              const child = spawn(process.execPath, [main], {
                cwd: own,
                stdio: ['ignore', 'pipe', 'pipe'],
                env: {
                  PATH: '/usr/bin:/bin',
                  OTEL_SDK_DISABLED: 'true',
                  TMPDIR: join(own, 'tmp'),
                  GITHUB_STATE: state,
                  ...env,
                },
              });
              child.stdout?.resume();
              child.stderr?.resume();
              adopt(child);
              const code = await new Promise<number | null>((resolve) => child.on('close', resolve));
              // The server the action reports, where it still runs: one that lost its port has exited.
              const pid = Number(/DECAY_SERVER_PID=(\d+)/.exec(readFileSync(state, 'utf8'))?.[1]);
              try {
                if (pid) process.kill(pid, 0);
                if (pid) actionServers.push(pid);
              } catch {}
              return { ok: code === 0, outputs: {} };
            },
          },
        });
      },
      stopSteps,
      stop,
    };
  } catch (error) {
    await stop();
    throw error;
  }
}

/** The artifact requests of a server's log. */
export const requests = (log: string[]) => log.filter((line) => line.includes('/v8/artifacts'));

/** The requests of a server's log to an artifact, by method: `HEAD`, `GET`, `PUT`. */
export const artifactMethods = (log: string[]): string[] =>
  log.flatMap((line) => /"(GET|HEAD|PUT|POST|DELETE) \/v8\/artifacts\/[0-9a-f]+\?/.exec(line)?.[1] ?? []);
