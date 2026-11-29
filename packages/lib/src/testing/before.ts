// The two repo templates as Plexus 0.132.0 bundled them, the last version
// before the files of PLX-Updates moved into a template of their own,
// `updates`: the reference of the tests that the move changes no file a repo
// holds (updatesMove.test.ts here, and the update through it in
// @plexus-ms/dev's ship.integration.test.ts). Not shipped (excluded in
// tsconfig).
//
// The archive holds `templates/repo-turbo` and `templates/repo-operations` of
// the commit that version is tagged on, made in this repository with
//
//   git archive --format=tar.gz -o packages/lib/src/testing/templates-0.132.0.tar.gz \
//     0.132.0 templates/repo-turbo templates/repo-operations
//
// which makes the same bytes again with the same git; `gunzip -c` of it piped
// to `git get-tar-commit-id` names the commit. It is an archive and not a tree
// of files so that nothing takes it for templates of this checkout: ship
// stamps the version into every tracked `.jinja`, `.yml` and `.toml` file that
// holds a pin, and Biome lints every file outside `templates/`.
//
// Its version pins are moved, where it is unpacked, to the version the
// templates of this checkout carry, the version of this workspace's packages,
// which ship stamps in the same commit as the pins: a version's pins are the
// version's, not the move's, and so the comparison holds on the commit that
// cuts the next version too.
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';

/** The version the archive is of. */
export const BEFORE = '0.132.0';

const ARCHIVE = join(import.meta.dirname, `templates-${BEFORE}.tar.gz`);

/** The version the templates of this checkout carry: the workspace's packages', stamped with their pins. */
export const CURRENT: string = (createRequire(import.meta.url)('../../package.json') as { version: string }).version;

/**
 * The repo templates of `BEFORE`, unpacked into the empty directory `into`,
 * their pins moved to `version`; the root that holds one directory per
 * template.
 */
export function templatesBefore(into: string, version: string = CURRENT): string {
  execFileSync('tar', ['-xzf', ARCHIVE, '-C', into]);
  const root = join(into, 'templates');
  for (const entry of readdirSync(root, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const path = join(entry.parentPath, entry.name);
    const text = readFileSync(path, 'utf8');
    if (text.includes(BEFORE)) writeFileSync(path, text.replaceAll(BEFORE, version));
  }
  return root;
}
