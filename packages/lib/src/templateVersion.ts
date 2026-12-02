// The Plexus version the templates are rendered at, which the templates read
// as the variable `_plexus_version` and which is a file of each template, never
// an argument of a render.
//
// Where it is written. Each template directory of the packed templates holds a
// `variables.json` beside its manifest (`@plexus-ms/cli-template` reads it,
// manifest.ts), written by the build of `@plexus-ms/cli` with the version of
// that package (`writeVersionFiles`, called from packages/cli/build.js). No
// tracked directory holds the file, so cutting a version rewrites nothing under
// `templates/`, and any plx, whatever its version, that is given a version's
// templates renders them at that version.
//
// Where it comes from in a run from the checkout (the tests, `plx-dev`, a plx
// run from source), which has no built file: `readTemplate` (bundled.ts) gives
// a template of the checkout's `templates/` the version of the package of
// `@plexus-ms/cli` that lies beside it (`sourceVersion`), the one the build
// would have written, which `ship` stamps with the others. That is the only
// place a version is read from a package.json for the templates. A template
// that carries its file keeps it, and a root that is no checkout (a version's
// fetched templates, a test's scratch templates) gets none.
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDirectory } from './templatesRoot.ts';

/** The file of a template directory that holds its variables. */
export const VARIABLES_FILE = 'variables.json';

/** The text of the variables file of the templates at `version`. */
export const variablesText = (version: string): string => `${JSON.stringify({ _plexus_version: version }, null, 2)}\n`;

/** Writes the variables file of `version` into every template directory of `root`, replacing one that is there. */
export function writeVersionFiles(root: string, version: string): void {
  for (const entry of readdirSync(root, { withFileTypes: true }))
    if (entry.isDirectory()) writeFileSync(join(root, entry.name, VARIABLES_FILE), variablesText(version));
}

/** The version of the package of plx that lies beside the checkout's `templates/` at `root`; undefined where `root` is no such directory. */
export function sourceVersion(root: string): string | undefined {
  const packages = join(root, '..', 'packages', 'cli');
  if (!isDirectory(packages)) return undefined;
  try {
    return (JSON.parse(readFileSync(join(packages, 'package.json'), 'utf8')) as { version?: string }).version;
  } catch {
    return undefined;
  }
}
