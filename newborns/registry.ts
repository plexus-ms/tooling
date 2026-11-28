// A registry for the packages this workspace publishes, so that a newborn
// installs the plx being cut and not whichever one npm has. It serves the
// packed tarballs of a directory, one version of each name, and passes every
// other request to the public registry unchanged: the `@plexus-ms` scope holds
// libraries that are not built here (`@plexus-ms/config`, `@plexus-ms/std`),
// and a newborn installs those, and everything else, from npm as always.
//
//   GET /<name>          the packument of a package of the directory, else the public registry's
//   GET /tarballs/<file> a tarball of the directory
//   anything else        the public registry's answer
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';

const PUBLIC = 'https://registry.npmjs.org';

export interface Registry {
  /** Where the registry answers, `http://127.0.0.1:<port>/`. */
  url: string;
  stop(): Promise<void>;
}

/** The packuments of the tarballs in `dir`, by package name. */
function packuments(dir: string, base: string): Record<string, Record<string, unknown>> {
  const byName: Record<string, { versions: Record<string, unknown>; [key: string]: unknown }> = {};
  for (const file of readdirSync(dir).filter((f) => f.endsWith('.tgz'))) {
    const path = join(dir, file);
    const manifest = JSON.parse(execFileSync('tar', ['-xOzf', path, 'package/package.json']).toString());
    const bytes = readFileSync(path);
    byName[manifest.name] ??= { name: manifest.name, versions: {}, 'dist-tags': {} };
    byName[manifest.name]!.versions[manifest.version] = {
      ...manifest,
      dist: {
        tarball: `${base}tarballs/${file}`,
        integrity: `sha512-${createHash('sha512').update(bytes).digest('base64')}`,
        shasum: createHash('sha1').update(bytes).digest('hex'),
      },
    };
    byName[manifest.name]!['dist-tags'] = { latest: manifest.version };
  }
  return byName;
}

export async function startRegistry(dir: string): Promise<Registry> {
  let base = '';
  const server = createServer(async (req, res) => {
    const url = decodeURIComponent(req.url ?? '/');
    if (url.startsWith('/tarballs/')) {
      let bytes: Buffer | undefined;
      try {
        bytes = readFileSync(join(dir, url.slice(10)));
      } catch {}
      if (bytes) res.writeHead(200, { 'content-type': 'application/octet-stream' }).end(bytes);
      else res.writeHead(404).end();
      return;
    }
    const own = packuments(dir, base)[url.slice(1)];
    if (own) {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(own));
      return;
    }
    try {
      const answer = await fetch(`${PUBLIC}${req.url}`, { headers: { accept: req.headers.accept ?? '*/*' } });
      res
        .writeHead(answer.status, { 'content-type': answer.headers.get('content-type') ?? 'application/json' })
        .end(Buffer.from(await answer.arrayBuffer()));
    } catch (error) {
      res.writeHead(502).end(String(error));
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  base = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}/`;
  return {
    url: base,
    stop: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
