// plx-ci publish <app> <hash> <sha> --context <output|pruned>: put the app's
// image under its commit in the forge's registry, the one production pulls
// from (§ 4 PLX-Delivery): tagged where build-<hash> is there already, else
// built and pushed under both, from the build output restored by the repo's
// `mise run build <app>` (`output`) or, for a Dockerfile of the app's own,
// from a pruned context (`pruned`), as the plan's leg says. Runs in a
// checkout, in the repo's mise environment, with crane on the PATH and
// logged in to the forge's registry, and docker's client with buildx. From
// the environment: BUILDKIT_HOST, the BuildKit service to build through,
// which a slot of a runner host is handed, else the runner's Docker builds;
// IMAGE_PREFIX, where the images live (default ghcr.io/<owner of
// GITHUB_REPOSITORY>); NEXT_SERVER_ACTIONS_ENCRYPTION_KEY, the app's key,
// needed where it builds; NPM_CONFIG_USERCONFIG, a user-level npmrc with the
// token of the tenant's private package registry, handed to a Dockerfile of
// the app's own as a secret. Prints the image, and writes image= to
// GITHUB_OUTPUT when that is set.
//
//   plx-ci publish website 0f2a3f35123dfd73 "$GITHUB_SHA" --context output
import { appendFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { imagePrefix } from '@plexus-ms/lib';
import type { Command } from 'commander';
import { Option } from 'commander';
import type { ImageContext } from '../core/build.ts';
import { publish } from '../core/publish.ts';
import { contextOf } from '../program.ts';

export function register(program: Command): void {
  program
    .command('publish')
    .description(
      'publish one app’s image as <sha> in the forge’s registry: tag build-<hash> where it is there, else build it and push it',
    )
    .argument('<app>', 'the app, apps/<app> in the checkout')
    .argument('<hash>', 'Turbo’s hash of the app’s build task')
    .argument('<sha>', 'the commit, the tag a deploy takes')
    .addOption(
      new Option('--context <context>', 'what the image is made from, as the plan’s leg says')
        .choices(['output', 'pruned'])
        .makeOptionMandatory(),
    )
    .option('-C, --dir <dir>', 'the checkout to read', '.')
    .action(
      async (
        app: string,
        hash: string,
        sha: string,
        opts: { context: ImageContext; dir: string },
        command: Command,
      ) => {
        const ctx = contextOf(command);
        const env = process.env;
        const result = await publish(ctx, {
          app,
          hash,
          sha,
          prefix: imagePrefix(process.env),
          dir: resolve(opts.dir),
          context: opts.context,
          encryptionKey: env.NEXT_SERVER_ACTIONS_ENCRYPTION_KEY ?? '',
          npmrc: env.NPM_CONFIG_USERCONFIG || undefined,
          buildkit: env.BUILDKIT_HOST || undefined,
        });
        ctx.result(result, (r) => `${r.image}:${sha}${r.built ? ` (built, ${r.digest ?? 'no digest'})` : ' (tagged)'}`);
        if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `image=${result.image}:${sha}\n`);
      },
    );
}
