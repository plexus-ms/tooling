// Turbo's remote caches for the newborn tests: an S3 stand-in, RustFS in a
// container published on a free loopback port, with the tenant acme's buckets,
// and the cache server the role plexus.ci.turbo_cache installs on a runner
// host, the release asset its defaults pin, checked against their checksum.
// `serve` starts it here with the settings the role writes into its
// environment files, from an empty environment and an empty directory, so
// that nothing reaches it but those. Every server's log is kept: what a test
// reads to count the requests a job made.
import { type ChildProcess, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import { adopt, sh, tryRun } from './helpers.ts';

const WORKSPACE = join(import.meta.dirname, '..');
/** The role's defaults, which pin the server by version and checksum. */
const ROLE_DEFAULTS = join(WORKSPACE, 'ansible', 'ci', 'roles', 'turbo_cache', 'defaults', 'main.yml');
const RUSTFS = 'rustfs/rustfs:1.0.5';
/** The stand-in's keys: one pair, for both buckets. */
export const KEY = 'newborn-access';
export const SECRET = 'newborn-secret-not-a-real-one';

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
  /** The stand-in's address on this machine, `http://127.0.0.1:<port>`. */
  s3: string;
  /** The stand-in's container, which a test may connect to a network of its own. */
  container: string;
  /** One S3 call to the stand-in, signed by curl. */
  call(method: string, path: string): Promise<string>;
  /** The keys of a bucket below a team, as the server writes them: `<team>/<hash>`. */
  keys(bucket: string, team?: string): Promise<string[]>;
  /** A cache server for `bucket` on `port` of 127.0.0.1, with `token`; resolves with its log once it answers. */
  serve(bucket: string, port: number, token: string): Promise<string[]>;
  /** Kills the servers and removes the stand-in. */
  stop(): Promise<void>;
}

/** The server's binary as the role installs it, the release asset its defaults pin, into `dir`. */
async function fetchServer(dir: string): Promise<string> {
  const defaults = parse(readFileSync(ROLE_DEFAULTS, 'utf8')) as Record<string, string>;
  const { turbo_cache_version: version, turbo_cache_sha256: sha256, turbo_cache_url: template } = defaults;
  if (!version || !sha256 || !template) throw new Error(`${ROLE_DEFAULTS} pins no server`);
  // The one Jinja expression of the URL, the version.
  const url = template.replace(/\{\{\s*turbo_cache_version\s*\}\}/g, version);
  const binary = join(dir, 'turbo-cache-server');
  if (!existsSync(binary)) {
    const answer = await fetch(url);
    if (!answer.ok) throw new Error(`${url}: ${answer.status}`);
    const bytes = Buffer.from(await answer.arrayBuffer());
    const got = createHash('sha256').update(bytes).digest('hex');
    if (got !== sha256) throw new Error(`${url} has the sha256 ${got}, not ${sha256}`);
    writeFileSync(binary, bytes);
    chmodSync(binary, 0o755);
  }
  return binary;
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
      container,
      call,
      keys: async (bucket, team = 'acme-web') => {
        const xml = await call('GET', `${bucket}?list-type=2&prefix=${team}/`);
        return [...xml.matchAll(/<Key>([^<]*)<\/Key>/g)].map((m) => m[1] ?? '');
      },
      serve: async (bucket, port, token) => {
        const cwd = join(dir, `server-${port}`);
        mkdirSync(cwd);
        // What the role writes into the server's environment files.
        const child = spawn(binary, [], {
          cwd,
          detached: true,
          stdio: ['ignore', 'pipe', 'pipe'],
          env: {
            HOST: '127.0.0.1',
            PORT: String(port),
            S3_ENDPOINT: s3,
            S3_REGION: 'us-east-1',
            S3_BUCKET_NAME: bucket,
            S3_ACCESS_KEY: KEY,
            S3_SECRET_KEY: SECRET,
            S3_USE_PATH_STYLE: 'true',
            TURBO_TOKEN: token,
            OTEL_SDK_DISABLED: 'true',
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
