// What `plx-ci setup` does for a job (commands/setup.ts states the steps).
import type { Context } from '@plexus-ms/lib';
import { need, ownerOf } from '../commands/shared.ts';
import { vaultOf } from './vault.ts';

export const JOBS = ['repo', 'deploy'] as const;
export type Job = (typeof JOBS)[number];

export interface SetupOptions {
  job: Job;
}

export async function setup(ctx: Context, options: SetupOptions, env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const repository = need('GITHUB_REPOSITORY', env);
  const vaultName = `${ownerOf(repository)}-ci`;
  const vault = vaultOf(ctx, env);
  if (options.job === 'repo') {
    const repo = repository.split('/')[1] ?? repository;
    await vault.read(`op://${vaultName}/repo_${repo}/server-actions-key`);
  }
  ctx.say(
    vault.access === 'connect'
      ? `the vault ${vaultName}, through the runner’s Connect server`
      : `the vault ${vaultName}, with the service account`,
  );
}
