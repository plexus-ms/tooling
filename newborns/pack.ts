// The tarballs of the packages this workspace publishes, as a newborn installs
// them (helpers.ts). `pnpm pack`, since npm leaves `workspace:*` as it is; a
// package's `prepack` builds it, which is why this runs once for all the test
// files of a run, from the mise task, into NEWBORN_TARBALLS, and not in each.
//
//   NEWBORN_TARBALLS=<dir> node newborns/pack.ts
import { execFileSync } from 'node:child_process';
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';

const WORKSPACE = join(import.meta.dirname, '..');

/** The packages a newborn installs: `plx` and `plx-ci`, and what they depend on. */
export const PUBLISHED = ['cli-template', 'lib', 'cli', 'cli-ci'];

/** Packs them into `dir`, which is emptied first. */
export function pack(dir: string): void {
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  for (const name of PUBLISHED)
    execFileSync('pnpm', ['pack', '--pack-destination', dir], {
      cwd: join(WORKSPACE, 'packages', name),
      stdio: 'ignore',
    });
}

if (import.meta.main) {
  const dir = process.env.NEWBORN_TARBALLS;
  if (!dir) throw new Error('NEWBORN_TARBALLS names the directory to pack into');
  pack(dir);
}
