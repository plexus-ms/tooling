// Turbo's remote caches for the newborn tests, as the step turbo-cache of this
// repo starts them in a job: an S3 stand-in, RustFS in a container published
// on a free loopback port, with the tenant acme's buckets, and the cache
// server the step's action starts, its binary fetched at the commit the step
// pins, each from an empty environment and an empty directory so that no
// TURBO_TOKEN reaches it but the one given. Every server's log is kept: what a
// test reads to count the requests a job made.
import { type ChildProcess, spawn } from 'node:child_process';
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { arch, platform } from 'node:os';
import { join } from 'node:path';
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
  /** Kills the servers and removes the stand-in. */
  stop(): Promise<void>;
}

/** The server's binary for this machine, at the commit of the action the step pins, into `dir`. */
async function fetchServer(dir: string): Promise<string> {
  const step = readFileSync(join(STEP, 'action.yml'), 'utf8');
  const sha = /uses: brunojppb\/turbo-cache-server@([0-9a-f]{40})/.exec(step)?.[1];
  if (!sha) throw new Error('the step pins no brunojppb/turbo-cache-server by commit');
  // The names the action's own action/util.mjs picks.
  const name = platform() === 'darwin' ? `decay-darwin-${arch()}` : `decay-${arch()}`;
  const answer = await fetch(`https://raw.githubusercontent.com/brunojppb/turbo-cache-server/${sha}/action/${name}`);
  if (!answer.ok) throw new Error(`no server binary ${name} at ${sha}: ${answer.status}`);
  const path = join(dir, name);
  writeFileSync(path, Buffer.from(await answer.arrayBuffer()));
  chmodSync(path, 0o755);
  return path;
}

/** RustFS with `buckets`, and the server's binary, in `dir`. */
export async function startCaches(dir: string, buckets: string[]): Promise<Caches> {
  const servers: ChildProcess[] = [];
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
  const stop = async () => {
    for (const child of servers)
      try {
        if (child.pid) process.kill(-child.pid, 'SIGKILL');
      } catch {}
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
    const binary = await fetchServer(dir);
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
