// What `plx-ci setup` does for a job (commands/setup.ts states the steps).
import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { type Context, type Plan, run, write } from '@plexus-ms/lib';
import { need, ownerOf } from '../commands/shared.ts';
import { vaultOf } from './vault.ts';

export const JOBS = ['repo', 'deploy'] as const;
export type Job = (typeof JOBS)[number];

export interface SetupOptions {
  job: Job;
  /** The repo installs private packages from the forge's package registry. */
  privatePackages?: boolean;
}

/** The forge's registries, which the job's own token logs in to. */
const IMAGE_REGISTRY = 'ghcr.io';
const PACKAGE_REGISTRY = 'npm.pkg.github.com';

export async function setup(ctx: Context, options: SetupOptions, env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const repository = need('GITHUB_REPOSITORY', env);
  const repo = repository.split('/')[1] ?? repository;
  const vaultName = `${ownerOf(repository)}-ci`;
  const temp = need('RUNNER_TEMP', env);
  const vault = vaultOf(ctx, env);
  const outputs: Record<string, string> = {};
  const variables: Record<string, string> = {};
  const plan: Plan = [];

  if (options.job === 'repo') {
    outputs['server-actions-key'] = await vault.read(`op://${vaultName}/repo_${repo}/server-actions-key`);
    const token = need('GITHUB_TOKEN', env);
    const docker = join(temp, 'docker');
    const auth = Buffer.from(`${need('GITHUB_ACTOR', env)}:${token}`).toString('base64');
    plan.push(
      run('mkdir', ['-p', docker]),
      write(join(docker, 'config.json'), `${JSON.stringify({ auths: { [IMAGE_REGISTRY]: { auth } } })}\n`),
    );
    variables.DOCKER_CONFIG = docker;
    if (options.privatePackages) {
      const npmrc = join(temp, 'npmrc');
      plan.push(write(npmrc, `//${PACKAGE_REGISTRY}/:_authToken=${token}\n`));
      variables.NPM_CONFIG_USERCONFIG = npmrc;
    }
  }

  ctx.say(
    vault.access === 'connect'
      ? `the vault ${vaultName}, through the runner’s Connect server`
      : `the vault ${vaultName}, with the service account`,
  );
  await ctx.apply(plan);
  hand(ctx, 'the outputs of the step', () => need('GITHUB_OUTPUT', env), outputs);
  hand(ctx, 'the environment of the job', () => need('GITHUB_ENV', env), variables);
}

/** Append `values` to a file the forge gives a step, one `name=value` line each; narrated by name alone. */
function hand(ctx: Context, what: string, file: () => string, values: Record<string, string>): void {
  const names = Object.keys(values);
  if (names.length === 0) return;
  ctx.say(`${ctx.dryRun ? '[dry-run] ' : ''}${what}: ${names.join(', ')}`);
  if (ctx.dryRun) return;
  const path = file();
  for (const [name, value] of Object.entries(values)) {
    if (value.includes('\n')) throw new Error(`${name} spans lines, and ${what} take one line each`);
    appendFileSync(path, `${name}=${value}\n`);
  }
}
