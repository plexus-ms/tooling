// plx-ci image: the image of every app of a checkout for its commit and the
// commit's version, in the forge's registry: each tagged where the image of
// its build hash and version is there already, made from the image of its
// build hash where that has another version, else built from the app's
// directory (core/image.ts says how). It runs at the checkout's root, the directory git names as its top
// however its path ends, and nowhere else: what the repo's `publish` verb
// runs, after the build of every app, in the repo's mise environment. Never
// inside a Turbo task, which it knows by the TURBO_HASH Turbo sets in every
// task: Turbo hands a task only the variables it names, and the dry run there
// would hash the build without the ones its hash reads. Needs
// git, a checkout with its whole history and its tags, the repo's turbo and
// crane on the PATH, and Docker's client with buildx logged in to the
// registry (DOCKER_CONFIG, else ~/.docker), whose login crane reads too. From the
// environment: IMAGE_PREFIX, where the images live (default ghcr.io/<owner of
// GITHUB_REPOSITORY>); and BUILDKIT_HOST, the BuildKit service to build
// through, which a slot of a runner host is handed, else this machine's Docker
// builds. Prints each image under the commit's tag, and whether it was built,
// derived (made from the image of its build hash) or only tagged.
//
//   mise run publish

import { realpathSync } from 'node:fs';
import { imagePrefix, UsageError } from '@plexus-ms/lib';
import type { Command } from 'commander';
import { type Image, images } from '../core/image.ts';
import { contextOf } from '../program.ts';

export function register(program: Command): void {
  program
    .command('image')
    .description(
      'the image of every app of the checkout, at its root, for the commit and its version: tag build-<hash>-<version> where the registry holds it, else make it from build-<hash>, else build it from apps/<app>/',
    )
    .action(async (_opts: unknown, command: Command) => {
      const ctx = contextOf(command);
      const env = process.env;
      const cwd = process.cwd();
      if (env.TURBO_HASH)
        throw new UsageError(
          'plx-ci image runs outside any Turbo task, where the environment holds every variable the builds’ hashes read: run it from the repo’s publish verb, never from a package’s script',
        );
      const line = (r: Image) => `${r.image} (${r.made})`;
      const top = (await ctx.read('git', ['rev-parse', '--show-toplevel'], { cwd }).catch(() => '')).trim();
      if (!top) throw new UsageError(`${cwd} is no checkout: plx-ci image runs at the root of a git checkout`);
      if (realpathSync(top) !== realpathSync(cwd))
        throw new UsageError(
          `${cwd} is not the checkout’s root: plx-ci image runs at ${top}, and makes every app’s image`,
        );
      const made = await images(ctx, cwd, {
        prefix: () => imagePrefix(env),
        machine: `${process.platform}-${process.arch}`,
        buildkit: env.BUILDKIT_HOST || undefined,
      });
      ctx.result(made, (all) => all.map(line).join('\n'));
    });
}
