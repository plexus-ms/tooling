// What `plx-ci setup` does for a job (commands/setup.ts states the steps).
import { createSign } from 'node:crypto';
import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { type Context, type Plan, run, write } from '@plexus-ms/lib';
import { need, ownerOf } from '../commands/shared.ts';
import { mask, vaultOf } from './vault.ts';

export const JOBS = ['repo', 'deploy'] as const;
export type Job = (typeof JOBS)[number];

export interface SetupOptions {
  job: Job;
  /** The repo installs private packages from the forge's package registry. */
  privatePackages?: boolean;
  /** The tenant's operations repo, in the owner's organisation, whose inventory a deploy reads. */
  operationsRepo?: string;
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
  } else {
    const sshKey = keyLines(await vault.read(`op://${vaultName}/deploy-ssh/private key?ssh-format=openssh`));
    const clientId = await vault.read(`op://${vaultName}/github-app/client-id`, { secret: false });
    const appKey = keyLines(await vault.read(`op://${vaultName}/github-app/private-key`));
    const operations = options.operationsRepo || 'operations';
    const token = await operationsToken(ctx, {
      api: env.GITHUB_API_URL || 'https://api.github.com',
      owner: ownerOf(repository),
      repo: operations,
      jwt: jwtOf(clientId, appKey),
    });
    if (token) outputs['operations-token'] = token;
    else ctx.say(`[dry-run] a token of the tenant’s App that may read ${ownerOf(repository)}/${operations}`);
    const socket = join(temp, 'ssh-agent.sock');
    plan.push(
      run('ssh-agent', ['-a', socket]),
      run('ssh-add', ['-'], { input: sshKey, env: { SSH_AUTH_SOCK: socket } }),
    );
    variables.SSH_AUTH_SOCK = socket;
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

/**
 * A PEM key with its line breaks: a key pasted into a one-line field of the
 * vault arrives with spaces in their place, which neither ssh-add nor a signer
 * takes. Ends with a newline, which ssh-add needs.
 */
function keyLines(key: string): string {
  const k = key.trim();
  const pasted = /^(-----BEGIN [A-Z0-9 ]+-----) *(.*?) *(-----END [A-Z0-9 ]+-----)$/.exec(k);
  if (k.includes('\n') || !pasted) return `${k}\n`;
  const [, begin = '', body = '', end = ''] = pasted;
  return `${[begin, ...body.split(/ +/), end].join('\n')}\n`;
}

/**
 * The JSON web token of the tenant's GitHub App, for its own API calls: RS256,
 * issued by its client ID, backdated a minute for clock drift and valid for
 * the ten minutes GitHub allows at most (GitHub's docs, "Generating a JSON Web
 * Token (JWT) for a GitHub App"). Masked: it mints tokens while it lasts.
 */
function jwtOf(clientId: string, key: string): string {
  const now = Math.floor(Date.now() / 1000);
  const part = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const unsigned = `${part({ alg: 'RS256', typ: 'JWT' })}.${part({ iat: now - 60, exp: now + 540, iss: clientId })}`;
  return `${unsigned}.${createSign('RSA-SHA256').update(unsigned).sign(key, 'base64url')}`;
}

/**
 * A token of the App's installation that may read `repo` and nothing else,
 * masked as soon as it exists; undefined under --dry-run, which mints none.
 * The App's key stays in this process: the job is handed the token alone,
 * which expires within the hour.
 */
async function operationsToken(
  ctx: Context,
  { api, owner, repo, jwt }: { api: string; owner: string; repo: string; jwt: string },
): Promise<string | undefined> {
  mask(ctx, jwt);
  const call = async (method: string, path: string, body?: unknown) => {
    const out = await ctx.read('curl', ['-K', '-'], { input: curlConfig(method, `${api}${path}`, jwt, body) });
    return JSON.parse(out) as { id?: number; token?: string };
  };
  const { id } = await call('GET', `/repos/${owner}/${repo}/installation`);
  if (!id) throw new Error(`the tenant’s App is not installed on ${owner}/${repo}`);
  if (ctx.dryRun) return undefined;
  const { token } = await call('POST', `/app/installations/${id}/access_tokens`, {
    repositories: [repo],
    permissions: { contents: 'read' },
  });
  if (!token) throw new Error(`GitHub gave no token for ${owner}/${repo}`);
  mask(ctx, token);
  return token;
}

/** A request for `curl -K -`: the credential on stdin, never on argv, where a process listing would show it. */
function curlConfig(method: string, url: string, bearer: string, body?: unknown): string {
  const lines = [
    `url = "${url}"`,
    `request = "${method}"`,
    'fail-with-body',
    'silent',
    'show-error',
    `header = "Authorization: Bearer ${bearer}"`,
    'header = "Accept: application/vnd.github+json"',
    'header = "X-GitHub-Api-Version: 2026-03-10"',
  ];
  if (body !== undefined) lines.push(`data = ${JSON.stringify(JSON.stringify(body))}`);
  return `${lines.join('\n')}\n`;
}
