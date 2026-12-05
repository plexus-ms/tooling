// plx-ci image [--pruned]: the image of the app in the current directory,
// apps/<app> of a checkout, for the checkout's commit, in the forge's
// registry: tagged where build-<hash> is there already, else built and pushed
// under both (core/image.ts says how). What an app's `publish` script runs,
// after its build: `plx-ci image` for an app from app-nextjs, whose image
// copies the build output; `plx-ci image --pruned` for an app whose own
// Dockerfile builds it from a pruned context. In the checkout's root it makes
// the image of every app, which is how every app has the commit's tag,
// changed or not; --pruned is for one app and is refused there. Needs git, and Docker's client
// with buildx logged in to the registry (DOCKER_CONFIG, else ~/.docker). From
// the environment: IMAGE_PREFIX, where the images live (default
// ghcr.io/<owner of GITHUB_REPOSITORY>); BUILDKIT_HOST, the BuildKit service
// to build through, which a slot of a runner host is handed, else this
// machine's Docker builds; and, for --pruned alone,
// NEXT_SERVER_ACTIONS_ENCRYPTION_KEY, the repo's server-actions key, and
// NPM_CONFIG_USERCONFIG, a user-level npmrc with the token of the tenant's
// private package registry, both handed to the Dockerfile as BuildKit
// secrets. Prints the image under the commit's tag.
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
      'the image of the app in this directory for the commit: tag build-<hash> where the registry holds it, else build it from the build output and push both tags',
    )
    .option('--pruned', 'build with the app’s own Dockerfile, from a context turbo prune makes')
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
      if (isAppDirectory(cwd)) {
        const result = await image(ctx, { ...shared, dir: cwd, context: opts.pruned ? 'pruned' : 'output' });
        ctx.result(result, line);
        return;
      }
      const top = (await ctx.read('git', ['rev-parse', '--show-toplevel'], { cwd }).catch(() => '')).trim();
      if (!top || realpathSync(top) !== realpathSync(cwd))
        throw new UsageError(
          `${cwd} is neither an app's directory nor a checkout's root: run plx-ci image in apps/<app> or in the root`,
        );
      if (opts.pruned) throw new UsageError('--pruned names one app’s mode: run plx-ci image --pruned in apps/<app>');
      ctx.result(await images(ctx, cwd, shared), (all) => all.map(line).join('\n'));
    });
}
