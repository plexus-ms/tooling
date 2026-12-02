// What the commands read from the environment, in one place: the keys (from
// the vault, loaded by the job) and the client built from them. A missing value
// is a usage error that names it.
import { type Context, UsageError } from '@plexus-ms/lib';
import { Exo } from '../core/exoscale.ts';

export function need(name: string, env: NodeJS.ProcessEnv = process.env): string {
  const v = env[name];
  if (!v) throw new UsageError(`${name} is empty`);
  return v;
}

export const zoneOf = (env: NodeJS.ProcessEnv = process.env): string => env.ZONE || 'de-fra-1';

export const exoOf = (ctx: Context, env: NodeJS.ProcessEnv = process.env): Exo => new Exo(ctx, zoneOf(env));

/** The owner of a repo, `<owner>/<repo>`. */
export const ownerOf = (repo: string): string => repo.split('/')[0] ?? repo;
