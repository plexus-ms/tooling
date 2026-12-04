// A registry for the packages this workspace publishes, so that a newborn
// installs the plx being cut and not whichever one npm has. It serves the
// packed tarballs of a directory, one version of each name, and passes every
// other request to the public registry unchanged: the `@plexus-ms` scope holds
// libraries that are not built here (`@plexus-ms/config`, `@plexus-ms/std`),
// and a newborn installs those, and everything else, from npm as always.
//
//   GET /<name>          the packument of a package of the directory, else the public registry's
//   GET /tarballs/<file> a tarball of the directory, by the name of a file in it and no other path
//   anything else        the public registry's answer, or a 502 naming it when it does not come in time
//
// Started with `publishes`, it is instead a registry a package repo publishes
// to, as npm and the forge's package registry are, and passes nothing on:
//
//   PUT /<name>          a publish, as npm's client sends it: its versions, dist-tags and tarballs kept
//   GET /<name>          the packument of what was published, else a 404
//   GET /published/<file> a tarball that was published
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';

/** The public registry, and how long it may take to answer a request the registry passes on, in milliseconds. */
const PUBLIC = 'https://registry.npmjs.org';
const PUBLIC_LIMIT = 60_000;

export interface Options {
  /** Where requests are passed on; default the public registry. */
  upstream?: string;
  /** How long the upstream may take to answer one, in milliseconds. */
  timeout?: number;
  /** A registry that takes publishes and serves only what it took. */
  publishes?: boolean;
}

export interface Registry {
  /** Where the registry answers, `http://127.0.0.1:<port>/`. */
  url: string;
  /** With `publishes`, what was published, by package name: each packument as the registry serves it. */
  published: Record<string, Packument>;
  stop(): Promise<void>;
}

/** A package as a registry serves it: its versions, each a manifest, and its dist-tags. */
export interface Packument {
  name: string;
  versions: Record<string, Record<string, unknown>>;
  'dist-tags': Record<string, string>;
}

/** Takes a publish, as npm's client PUTs it, into `published` and `tarballs`, pointing each version at its tarball. */
function take(body: string, base: string, published: Record<string, Packument>, tarballs: Map<string, Buffer>): void {
  const sent = JSON.parse(body) as Packument & { _attachments?: Record<string, { data: string }> };
  published[sent.name] ??= { name: sent.name, versions: {}, 'dist-tags': {} };
  const kept = published[sent.name] as Packument;
  for (const [file, { data }] of Object.entries(sent._attachments ?? {})) {
    const name = file.replaceAll('/', '-');
    tarballs.set(name, Buffer.from(data, 'base64'));
    for (const [version, manifest] of Object.entries(sent.versions))
      if (name.endsWith(`-${version}.tgz`))
        kept.versions[version] = {
          ...manifest,
          dist: { ...(manifest.dist as object), tarball: `${base}published/${name}` },
        };
  }
  Object.assign(kept['dist-tags'], sent['dist-tags']);
}

/** The packuments of the tarballs in `dir`, by package name. */
function packuments(dir: string, base: string): Record<string, Record<string, unknown>> {
  const byName: Record<string, { versions: Record<string, unknown>; 'dist-tags': Record<string, string> }> = {};
  for (const file of readdirSync(dir).filter((f) => f.endsWith('.tgz'))) {
    const path = join(dir, file);
    const manifest = JSON.parse(execFileSync('tar', ['-xOzf', path, 'package/package.json']).toString());
    const bytes = readFileSync(path);
    byName[manifest.name] ??= { versions: {}, 'dist-tags': {} };
    const entry = byName[manifest.name] as (typeof byName)[string];
    entry.versions[manifest.version] = {
      ...manifest,
      dist: {
        tarball: `${base}tarballs/${file}`,
        integrity: `sha512-${createHash('sha512').update(bytes).digest('base64')}`,
        shasum: createHash('sha1').update(bytes).digest('hex'),
      },
    };
    entry['dist-tags'] = { latest: manifest.version };
  }
  return Object.fromEntries(Object.entries(byName).map(([name, entry]) => [name, { name, ...entry }]));
}

export async function startRegistry(dir: string, options: Options = {}): Promise<Registry> {
  const upstream = options.upstream ?? PUBLIC;
  const timeout = options.timeout ?? PUBLIC_LIMIT;
  let base = '';
  const published: Record<string, Packument> = {};
  const tarballs = new Map<string, Buffer>();
  const server = createServer(async (req, res) => {
    let url: string;
    try {
      url = decodeURIComponent(req.url ?? '/');
    } catch {
      res.writeHead(400).end('a request path that is not percent-encoded as it should be');
      return;
    }
    if (options.publishes) {
      if (req.method === 'PUT') {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(chunk as Buffer);
        take(Buffer.concat(chunks).toString(), base, published, tarballs);
        res.writeHead(201, { 'content-type': 'application/json' }).end('{"ok":true}');
        return;
      }
      const tarball = url.startsWith('/published/') ? tarballs.get(url.slice('/published/'.length)) : undefined;
      if (tarball) res.writeHead(200, { 'content-type': 'application/octet-stream' }).end(tarball);
      else if (published[url.slice(1)])
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(published[url.slice(1)]));
      else res.writeHead(404, { 'content-type': 'application/json' }).end('{"error":"not found"}');
      return;
    }
    if (url.startsWith('/tarballs/')) {
      // Only a file of the directory: a name that is none, however it is spelled, is not found.
      const name = url.slice('/tarballs/'.length);
      if (readdirSync(dir).includes(name))
        res.writeHead(200, { 'content-type': 'application/octet-stream' }).end(readFileSync(join(dir, name)));
      else res.writeHead(404).end();
      return;
    }
    const own = packuments(dir, base)[url.slice(1)];
    if (own) {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(own));
      return;
    }
    try {
      const answer = await fetch(`${upstream}${req.url}`, {
        headers: { accept: req.headers.accept ?? '*/*' },
        signal: AbortSignal.timeout(timeout),
      });
      res
        .writeHead(answer.status, { 'content-type': answer.headers.get('content-type') ?? 'application/json' })
        .end(Buffer.from(await answer.arrayBuffer()));
    } catch (error) {
      const why =
        (error as Error).name === 'TimeoutError' ? `did not answer within ${timeout} ms` : `failed: ${String(error)}`;
      res.writeHead(502).end(`the public registry ${upstream} ${why}`);
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  base = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}/`;
  return {
    url: base,
    published,
    stop: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
