// Templates as an earlier Plexus version bundled them, the old side of the
// tests that take a repo through `plx update` across a change of the
// templates (@plexus-ms/dev's ship.integration.test.ts, sync.test.ts,
// repoOperations.test.ts) and of the test that holds an app repo's render to
// an earlier one (packageRepoPipeline.test.ts). Not shipped (excluded in
// tsconfig). Five archives:
//
//   0.132.0  the two repo templates of the last version before the files of
//            PLX-Updates moved into a template of their own, `updates`
//   0.134.1  repo-turbo, repo-operations and updates of the last version whose
//            app repos called the reusable workflows of tooling for their
//            pipeline, and whose templates knew the strategy `hybrid`
//   0.135.0  repo-operations of the last version whose ci/backend.tf was a
//            plain file and not a template
//   0.136.0  repo-turbo of the last version whose package repos called the
//            reusable workflows of tooling, and whose app repo's pipeline
//            every later render of an app repo keeps
//   0.137.0  app-nextjs of the last version whose apps rendered a compose file
//            of their own and answered `profile`
//
// Each holds those directories of the commit the version is tagged on, made in
// this repository with
//
//   git archive --format=tar.gz -o packages/lib/src/testing/templates-0.132.0.tar.gz \
//     0.132.0 templates/repo-turbo templates/repo-operations
//   git archive --format=tar.gz -o packages/lib/src/testing/templates-0.134.1.tar.gz \
//     0.134.1 templates/repo-turbo templates/repo-operations templates/updates
//   git archive --format=tar.gz -o packages/lib/src/testing/templates-0.135.0.tar.gz \
//     0.135.0 templates/repo-operations
//   git archive --format=tar.gz -o packages/lib/src/testing/templates-0.136.0.tar.gz \
//     0.136.0 templates/repo-turbo
//   git archive --format=tar.gz -o packages/lib/src/testing/templates-0.137.0.tar.gz \
//     0.137.0 templates/app-nextjs
//
// which makes the same bytes again with the same git; `gunzip -c` of it piped
// to `git get-tar-commit-id` names the commit. It is an archive and not a tree
// of files so that nothing takes it for templates of this checkout: Biome lints
// every file outside `templates/`.
//
// Its literal version pins are moved, where it is unpacked, to the version of
// this workspace's packages, which the templates of this checkout render as
// their pins: a version's pins are the version's, not the move's, and so the
// comparison holds on the commit that cuts the next version too.
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';

/** The version of the archive of the move. */
export const BEFORE = '0.132.0';

/** The version of the archive of the last pipeline of reusable workflows. */
export const REUSED = '0.134.1';

/** The version of the archive of the last operations template whose backend.tf was a plain file. */
export const PLAIN_BACKEND = '0.135.0';

/** The version of the archive of the app repo's pipeline that the workflows of package repos, rendered in full, leave as it was. */
export const APP_PIPELINE = '0.136.0';

/** The version of the archive of the last app template with a compose file of its own and a profile. */
export const APP_COMPOSE = '0.137.0';

/** The version of this workspace's packages, which is the Plexus version the templates of this checkout render at. */
export const CURRENT: string = (createRequire(import.meta.url)('../../package.json') as { version: string }).version;

/**
 * The templates of the archive of `of`, unpacked into the empty directory
 * `into`, their pins moved to `version`; the root that holds one directory per
 * template.
 */
export function templatesBefore(into: string, version: string = CURRENT, of: string = BEFORE): string {
  execFileSync('tar', ['-xzf', join(import.meta.dirname, `templates-${of}.tar.gz`), '-C', into]);
  const root = join(into, 'templates');
  for (const entry of readdirSync(root, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const path = join(entry.parentPath, entry.name);
    const text = readFileSync(path, 'utf8');
    if (text.includes(of)) writeFileSync(path, text.replaceAll(of, version));
  }
  return root;
}
