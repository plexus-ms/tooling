// plx-ci image [--pruned]: the images of a checkout for its commit, in the
// forge's registry: each tagged where build-<hash> is there already, else
// built and pushed under both (core/image.ts says how). Run in apps/<app> it
// makes that app's image, what an app's `publish` script runs after its build:
// `plx-ci image` for an app from app-nextjs, whose image copies the build
// output; `plx-ci image --pruned` for an app whose own Dockerfile builds it
// from a pruned context. Run in the checkout's root, the directory git names
// as its top however its path ends, it makes the image of every app, so that
// every app has the commit's tag, changed or not; each app's mode follows from
// its build output, and --pruned is refused there. Needs git, a checkout, and
// Docker's client with buildx logged in to the registry (DOCKER_CONFIG, else
// ~/.docker). From the environment: IMAGE_PREFIX, where the images live
// (default ghcr.io/<owner of GITHUB_REPOSITORY>); BUILDKIT_HOST, the BuildKit
// service to build through, which a slot of a runner host is handed, else this
// machine's Docker builds; and, for every image built from a pruned context
// (--pruned, or at the root an app without standalone output),
// NEXT_SERVER_ACTIONS_ENCRYPTION_KEY, the repo's server-actions key, and
// NPM_CONFIG_USERCONFIG, a user-level npmrc with the token of the tenant's
// private package registry, both handed to the Dockerfile as BuildKit
// secrets; at the root the key is checked before the first image is made.
// Prints each image under the commit's tag.
//
//   "publish": "plx-ci image"

import { realpathSync } from 'node:fs';
import { imagePrefix, UsageError } from '@plexus-ms/lib';
import type { Command } from 'commander';
import { type Image, image, images, isAppDirectory } from '../core/image.ts';
import { contextOf } from '../program.ts';

export function register(program: Command): void {
  program
    .command('image')
    .description(
      'the image of the app in this directory, or of every app in the checkout’s root, for the commit: tag build-<hash> where the registry holds it, else build it and push both tags',
    )
    .option(
      '--pruned',
      'build with the app’s own Dockerfile, from a context turbo prune makes (in an app’s directory only)',
    )
    .action(async (opts: { pruned?: boolean }, command: Command) => {
      const ctx = contextOf(command);
      const env = process.env;
      const cwd = process.cwd();
      const shared = {
        prefix: imagePrefix(env),
        machine: `${process.platform}-${process.arch}`,
        encryptionKey: env.NEXT_SERVER_ACTIONS_ENCRYPTION_KEY || undefined,
        npmrc: env.NPM_CONFIG_USERCONFIG || undefined,
        buildkit: env.BUILDKIT_HOST || undefined,
      };
      const line = (r: Image) => `${r.image}${r.built ? ` (built, ${r.digest ?? 'no digest'})` : ' (tagged)'}`;
      const top = (await ctx.read('git', ['rev-parse', '--show-toplevel'], { cwd }).catch(() => '')).trim();
      if (!top)
        throw new UsageError(`${cwd} is no checkout: plx-ci image runs in a git checkout, in apps/<app> or its root`);
      if (realpathSync(top) !== realpathSync(cwd)) {
        if (!isAppDirectory(cwd))
          throw new UsageError(
            `${cwd} is neither an app's directory nor a checkout's root: run plx-ci image in apps/<app> or in the root`,
          );
        ctx.result(await image(ctx, { ...shared, dir: cwd, context: opts.pruned ? 'pruned' : 'output' }), line);
        return;
      }
      if (opts.pruned) throw new UsageError('--pruned names one app’s mode: run plx-ci image --pruned in apps/<app>');
      ctx.result(await images(ctx, cwd, shared), (all) => all.map(line).join('\n'));
    });
}
