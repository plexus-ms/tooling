// What the commands read from the environment, in one place. A missing value is
// a usage error that names it.
import { UsageError } from '@plexus-ms/lib';

export function need(name: string, env: NodeJS.ProcessEnv = process.env): string {
  const v = env[name];
  if (!v) throw new UsageError(`${name} is empty`);
  return v;
}

/** The owner of a repo, `<owner>/<repo>`. */
export const ownerOf = (repo: string): string => repo.split('/')[0] ?? repo;
