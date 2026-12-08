// What `plx-ci setup` does for a job (commands/setup.ts states the steps).
import { createSign } from 'node:crypto';
import { appendFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  type Context,
  DRY_RUN_VARIABLE,
  declarationRefusal,
  describeBranches,
  detailOf,
  environmentOf,
  environmentRefusal,
  orAbsent,
  type Plan,
  readDeclaredEnvironments,
  remoteRefs,
  run,
  UsageError,
  write,
} from '@plexus-ms/lib';
import { need, ownerOf } from '../commands/shared.ts';
import { ghOf } from './gh.ts';
import { opOf } from './op.ts';
import { mask, type Vault, vaultAccess, vaultOf, withoutSecrets } from './vault.ts';

export const JOBS = ['repo', 'deploy', 'changeset', 'update', 'promote'] as const;
export type Job = (typeof JOBS)[number];

/**
 * The jobs that push to their own repo as the tenant's GitHub App, and the
 * permissions of the App's token each is handed: the changeset job commits to
 * the update bot's branch, the update job pushes a branch that may change
 * a workflow file and opens its pull request, and the promote job
 * fast-forwards an environment's branch, which may bring a changed workflow
 * file onto it (commands/setup.ts says why that asks for workflows write).
 * Named as GitHub's API names them (GitHub's docs, "Create an installation
 * access token for an app").
 */
const PUSHES: Partial<Record<Job, Record<string, string>>> = {
  changeset: { contents: 'write' },
  update: { contents: 'write', pull_requests: 'write', workflows: 'write' },
  promote: { contents: 'write', workflows: 'write' },
};

/**
 * What the repo's `publish` puts into a registry, which decides what its job
 * `repo` needs: `images`, the apps' images (an app repo), which carry the
 * repo's server-actions key; `npm` or `github`, its packages, to npm or to
 * the forge's package registry (a package repo); `nothing` (an operations
 * repo).
 */
export const PUBLISHES = ['images', 'npm', 'github', 'nothing'] as const;
export type Publishes = (typeof PUBLISHES)[number];

/** How a job reaches the tenant's hosts, the repo's answer ci_overlay: `none`, or `netbird`, over the overlay. */
export const OVERLAYS = ['none', 'netbird'] as const;
export type Overlay = (typeof OVERLAYS)[number];

export interface SetupOptions {
  job: Job;
  /** How the job reaches the tenant's hosts: `netbird`, over the overlay, which a forge runner joins. */
  overlay?: Overlay;
  /** The repo installs private packages from the forge's package registry. */
  privatePackages?: boolean;
  /** What the repo's publish puts into a registry; a repo job's, `images` unless named. */
  publishes?: Publishes;
  /** The environment a promote job promotes. */
  environment?: string;
}

/** The commit of the run a promote job follows, which the workflow hands the step (`github.event.workflow_run.head_sha`). */
const FOLLOWED_COMMIT = 'FOLLOWED_COMMIT';

/** The forge's registries, which the job's own token logs in to. */
const IMAGE_REGISTRY = 'ghcr.io';
const PACKAGE_REGISTRY = 'npm.pkg.github.com';
/** The NetBird client a forge runner installs to join the overlay. */
const NETBIRD_VERSION = '0.82.0';

/**
 * The tenant's cache host as the repo names it: its answer `turbo_cache_host`,
 * which mise's environment hands every step of the job as
 * PLX_TURBO_CACHE_HOST. Undefined where the repo names none.
 */
const cacheHostOf = (env: NodeJS.ProcessEnv): string | undefined => env.PLX_TURBO_CACHE_HOST?.trim() || undefined;

/**
 * A run on a branch that deploys nowhere, or on a tag, as a run started by
 * hand can be, fails here, before anything is read, built or pushed: a deploy
 * job in whatever workflow mounts it, and a repo job publishing images in the
 * workflow on_push, which would build and push them and only then fail in the
 * deploy. The workflow is told by its name, which the forge hands every step;
 * a step that names none runs in no workflow and is not refused.
 */
async function refuseOffEnvironment(ctx: Context, env: NodeJS.ProcessEnv, deploys: boolean): Promise<void> {
  const workflow = env.GITHUB_WORKFLOW;
  if (!workflow || (!deploys && workflow !== 'on_push')) return;
  const ref = env.GITHUB_REF_NAME ?? '';
  const tag = env.GITHUB_REF_TYPE === 'tag';
  const declared = await readDeclaredEnvironments(ctx, '.');
  if (!tag && environmentOf(declared, env.GITHUB_EVENT_NAME ?? '', ref)) return;
  throw new Error(
    `${workflow} on ${tag ? 'tag ' : ''}${ref} deploys nowhere: ${declarationRefusal(declared) ?? `this repo deploys from ${describeBranches(declared, 'and')}; run ${workflow} there`}`,
  );
}

/**
 * The vault this job reads, or undefined where it reads none: a repo job handed
 * no credential for it, as the job of a pull request from a fork is, since the
 * forge gives such a job no secrets. It says so in one line, a warning of the
 * run so that a secret unset or misnamed in a pull request of the repo itself
 * is seen, and goes on with what needs none: the logins are the job's own
 * token's, and without the key the build runs with a key of Next's own
 * making. Without the cache tokens it runs without the remote cache, but a
 * slot hands its host's cache servers and tokens whatever the job has, and the
 * line says so there. A job with a credential reads with the runner's
 * `op`, or with one installed for the job where the runner has none
 * (core/op.ts), which the caller finds first for a deploy job. A deploy job
 * cannot deploy without the deploy key, which is in the vault, and a run of
 * on_push publishes images of the repo's one key (§ 3.8): both fail here, in a
 * line that names the credentials missing, as does a job that pushes to its
 * repo where the forge does not hand it the App's credentials, which it then
 * reads from the vault (`appOf`).
 */
async function vaultFor(
  ctx: Context,
  options: SetupOptions,
  env: NodeJS.ProcessEnv,
  temp: string,
  images: boolean,
  op?: string,
): Promise<Vault | undefined> {
  if (vaultAccess(env)) return vaultOf(ctx, env, op ?? (await opOf(ctx, env, temp)));
  if (PUSHES[options.job]) {
    try {
      vaultOf(ctx, env);
    } catch (error) {
      throw new Error(
        `no credentials for the tenant’s GitHub App: the step has neither the variable GH_CLIENT_ID with the secret GH_PRIVATE_KEY, nor a vault to read the item github-app from; ${detailOf(error)}`,
      );
    }
  }
  if (options.job === 'deploy') return vaultOf(ctx, env);
  if (images && env.GITHUB_WORKFLOW === 'on_push') {
    try {
      vaultOf(ctx, env);
    } catch (error) {
      throw new Error(`on_push publishes the repo’s images and cannot run without the vault; ${detailOf(error)}`);
    }
  }
  // A slot hands its host's cache servers and their tokens whether or not the job has a credential for the vault.
  const slotCaches = Boolean(env.PLX_TURBO_SHARED_TOKEN || env.PLX_TURBO_TRUSTED_TOKEN);
  ctx.io.stdout.write(
    `::warning::no token for the vault: reading nothing from it; the job runs ${images ? 'without the server-actions key and ' : ''}${
      slotCaches
        ? 'with the remote cache only where the cache servers of this runner’s host answer'
        : 'without the remote cache'
    }\n`,
  );
  return undefined;
}

/**
 * Whether a promote job promotes: the commit of the run it follows is the head of the environment's source on the
 * remote, which is read here and which `plx promote` reads again later (the window between the two is the header's of
 * commands/setup.ts). Where the source has moved on, one line says that the newer commit's own run promotes. A step
 * handed no commit, an environment the repo does not declare, a declaration that is invalid and a source that is not on
 * the remote fail the job, so that nothing is promoted on a decision that could not be made.
 */
async function followsHead(ctx: Context, env: NodeJS.ProcessEnv, name: string): Promise<boolean> {
  const followed = need(FOLLOWED_COMMIT, env);
  if (!/^[0-9a-f]{40}$/.test(followed))
    throw new UsageError(
      `${FOLLOWED_COMMIT} is ${JSON.stringify(followed)}, not a full commit SHA of 40 hexadecimal characters`,
    );
  const declared = await readDeclaredEnvironments(ctx, '.');
  const refusal = environmentRefusal(declared, name);
  if (refusal) throw new Error(refusal);
  const { source, branch } = declared.environments.find((e) => e.name === name) ?? { source: '', branch: '' };
  const ref = `refs/heads/${source}`;
  const head = (await remoteRefs(ctx, '.', [ref])).get(ref);
  if (!head) throw new Error(`${source}, the source of ${branch}, is not on the remote: nothing to promote`);
  if (head === followed) return true;
  const line = `${source} is at ${head.slice(0, 7)}, not at ${followed.slice(0, 7)}, the commit of the run this job follows: nothing is promoted here, the run of the newer commit promotes`;
  // On the forge a notice, which the run's summary shows; elsewhere a plain line.
  if (env.GITHUB_ACTIONS === 'true') ctx.io.stdout.write(`::notice::${line}\n`);
  else ctx.say(line);
  return false;
}

export async function setup(ctx: Context, options: SetupOptions, env: NodeJS.ProcessEnv = process.env): Promise<void> {
  // Before anything is read from the vault or minted: a promote job that cannot tell fails with nothing in hand.
  const promotes = options.job === 'promote' ? await followsHead(ctx, env, options.environment ?? '') : true;
  // The job repo of an app repo, whose publish pushes the apps' images.
  const images = options.job === 'repo' && (options.publishes ?? 'images') === 'images';
  if (images || options.job === 'deploy') await refuseOffEnvironment(ctx, env, options.job === 'deploy');
  const repository = need('GITHUB_REPOSITORY', env);
  const owner = ownerOf(repository);
  const repo = repository.split('/')[1] ?? repository;
  const vaultName = `${owner}-ci`;
  const temp = need('RUNNER_TEMP', env);
  const permissions = PUSHES[options.job];
  const outputs: Record<string, string> = {};
  // `plx promote` runs as a dry run where the followed commit is not the source's head: it fetches, says what it would
  // push and pushes nothing, and the job ends green. The variable is plx's own (--dry-run).
  const variables: Record<string, string> = promotes ? {} : { [DRY_RUN_VARIABLE]: 'true' };
  /** Directories later steps put first on their PATH. */
  const paths: string[] = [];
  const plan: Plan = [];
  const forgeApp = permissions && env.GH_CLIENT_ID && env.GH_PRIVATE_KEY ? appOfForge(ctx, env) : undefined;
  // A slot of a runner host shares the host's network, which is on the overlay, and a repo slot carries its host's
  // cache tokens: only a forge runner joins, and only for what it reaches there.
  const cacheHost = cacheHostOf(env);
  const overlay =
    env.RUNNER_ENVIRONMENT === 'github-hosted' &&
    options.overlay === 'netbird' &&
    (options.job === 'deploy' || (options.job === 'repo' && cacheHost !== undefined));
  // A repo job of a repo that pushes no image reads the vault only to join the overlay.
  // A deploy job reads the deploy key from the vault, and its playbook reads the stacks' secrets with the same `op`,
  // so the one installed here is put on the PATH of the later steps. A deploy job with no credential installs nothing:
  // it fails in `vaultFor`.
  const op = options.job === 'deploy' && vaultAccess(env) ? await opOf(ctx, env, temp) : undefined;
  if (op && op !== 'op') paths.push(dirname(op));
  const reads = options.job === 'repo' ? images || overlay : options.job === 'deploy' ? true : !forgeApp;
  const vault = reads ? await vaultFor(ctx, options, env, temp, images, op) : undefined;
  const setupKey = overlay && vault ? await vault.read(`op://${vaultName}/netbird/setup-key`) : undefined;

  if (options.job === 'repo') {
    if (images && vault)
      outputs['server-actions-key'] = await vault.read(`op://${vaultName}/repo_${repo}/server-actions-key`);
    if (overlay && vault) {
      variables.PLX_TURBO_SHARED_TOKEN = await vault.read(`op://${vaultName}/turbo-cache/shared-token`);
      variables.PLX_TURBO_TRUSTED_TOKEN = await vault.read(`op://${vaultName}/turbo-cache/trusted-token`);
    }
    if (images) variables.DOCKER_CONFIG = imageLogin(ctx, env, temp, plan);
  } else if (permissions) {
    // plx update asks the forge for the versions and opens its pull request with gh; found or installed before the
    // token is minted, so that a runner that cannot have it fails before any token exists.
    const gh = options.job === 'update' ? await ghOf(ctx, env, temp) : undefined;
    if (gh) paths.push(gh);
    const app = forgeApp ?? (await appOf(ctx, vault, vaultName));
    const token = await mint(ctx, env, { owner, repo, permissions, ...app });
    if (token) outputs['app-token'] = token;
    else
      ctx.say(`[dry-run] a token of the tenant’s App for ${repository}: ${Object.keys(permissions).join(', ')} write`);
    if (forgeApp) ctx.say('the tenant’s GitHub App, from the variable GH_CLIENT_ID and the secret GH_PRIVATE_KEY');
  } else {
    if (!vault) throw new Error('a deploy job reads the vault');
    const sshKey = keyLines(ctx, await vault.read(`op://${vaultName}/deploy-ssh/private key?ssh-format=openssh`));
    const socket = join(temp, 'ssh-agent.sock');
    plan.push(
      run('ssh-agent', ['-a', socket]),
      run('ssh-add', ['-'], { input: sshKey, env: { SSH_AUTH_SOCK: socket } }),
    );
    variables.SSH_AUTH_SOCK = socket;
    // plx deploy reads the digest of each app's image from the registry.
    variables.DOCKER_CONFIG = imageLogin(ctx, env, temp, plan);
  }
  // Before it publishes, `changeset publish` asks the registry of each package's scope which versions exist: a
  // package repo that publishes to the forge's registry has its scope, the owner's in lower case as that registry
  // requires, mapped to it, or every version would count as unpublished there and be refused when published again.
  const scope =
    options.job === 'repo' && options.publishes === 'github'
      ? `@${owner.toLowerCase()}:registry=https://${PACKAGE_REGISTRY}\n`
      : '';
  if (options.job !== 'deploy' && (options.privatePackages || scope)) {
    const npmrc = join(temp, 'npm', 'npmrc');
    plan.push(...login(npmrc, `//${PACKAGE_REGISTRY}/:_authToken=${need('GITHUB_TOKEN', env)}\n${scope}`));
    variables.NPM_CONFIG_USERCONFIG = npmrc;
  }

  if (vault)
    ctx.say(
      vault.access === 'connect'
        ? `the vault ${vaultName}, through the runner’s Connect server`
        : `the vault ${vaultName}, with the service account`,
    );
  await ctx.apply(plan);
  if (setupKey) {
    try {
      // The cache host is the repo job's to reach; a deploy job's key reaches the app hosts alone.
      await joinOverlay(ctx, {
        setupKey,
        hostname: `ci-${need('GITHUB_RUN_ID', env)}-${options.job}`,
        waitFor: options.job === 'repo' ? cacheHost : undefined,
      });
      outputs.joined = 'true';
    } catch (error) {
      // A cache the job cannot reach is no reason to fail: the verbs run without it, as turbow says. (A trusted server
      // named without its token is: turbow fails the verbs for that misconfigured runner, which running on would hide.)
      if (options.job === 'deploy') throw error;
      ctx.io.stdout.write(
        `::warning::without the remote cache: the job did not join the overlay (${detailOf(error)})\n`,
      );
    }
  }
  if (options.job === 'repo') {
    const offOverlay = env.RUNNER_ENVIRONMENT === 'github-hosted' && outputs.joined !== 'true';
    const without = await withoutTrustedCache(ctx, env, variables.PLX_TURBO_TRUSTED_TOKEN, offOverlay);
    if (without) {
      ctx.say(
        `without a trusted remote cache: ${without}; the runs that would use it share the job’s local cache, so that each build runs once`,
      );
      variables.PLX_TURBO_TRUSTED = 'local';
    }
  }
  hand(ctx, 'the outputs of the step', () => need('GITHUB_OUTPUT', env), outputs);
  hand(ctx, 'the environment of the job', () => need('GITHUB_ENV', env), variables);
  if (paths.length > 0) {
    ctx.say(`the PATH of the job, first: ${paths.join(', ')}`);
    appendFileSync(need('GITHUB_PATH', env), paths.map((path) => `${path}\n`).join(''));
  }
}

/**
 * Join the tenant's overlay as a peer for the length of the job, as NetBird
 * documents its client: from NetBird's Debian repository at a pinned version,
 * up with the setup key in the environment (NB_SETUP_KEY), never on argv. The
 * key's policy makes the peer ephemeral and lets it reach what the job needs.
 * It counts as joined once the management server lists it as connected and,
 * since names arrive with the network map some seconds later, once
 * `waitFor` resolves, or without one once the map names any peer.
 */
async function joinOverlay(
  ctx: Context,
  { setupKey, hostname, waitFor }: { setupKey: string; hostname: string; waitFor?: string },
): Promise<void> {
  const keyring = '/usr/share/keyrings/netbird-archive-keyring.gpg';
  const status = async () => await orAbsent(ctx.read('sudo', ['netbird', 'status']));
  const key = ctx.dryRun ? '' : await ctx.read('curl', ['-fsSL', 'https://pkgs.netbird.io/debian/public.key']);
  await ctx.apply([
    run('sudo', ['gpg', '--dearmor', '-o', keyring], { input: key }),
    run('sudo', ['tee', '/etc/apt/sources.list.d/netbird.list'], {
      input: `deb [signed-by=${keyring}] https://pkgs.netbird.io/debian stable main\n`,
    }),
    run('sudo', ['apt-get', 'update', '-qq']),
    run('sudo', ['apt-get', 'install', '-y', '-qq', `netbird=${NETBIRD_VERSION}`]),
    run('sudo', ['--preserve-env=NB_SETUP_KEY', 'netbird', 'up', '--hostname', hostname], {
      env: { NB_SETUP_KEY: setupKey },
    }),
  ]);
  if (ctx.dryRun) return;
  await until('the management server listing the peer as connected', 30, async () =>
    /Management: Connected/.test((await status()) ?? ''),
  );
  if (waitFor)
    await until(`${waitFor} resolving on the overlay`, 60, async () =>
      Boolean(await orAbsent(ctx.read('getent', ['hosts', waitFor]))),
    );
  else await until('the overlay’s network map', 60, async () => /Peers count: \d+\/[1-9]/.test((await status()) ?? ''));
  ctx.say(`joined the overlay as ${hostname}`);
}

/**
 * Why the job's runs that would use the trusted cache reach no server, or
 * undefined where they reach one, which turbow then uses as ever. The reason
 * names the case and never the server's address, since a run's log may be
 * public. The server
 * is the one turbow takes, PLX_TURBO_TRUSTED, else the cache host's port 8586,
 * which a forge runner reaches only where it joined the overlay (`offOverlay`
 * where it did not). It is asked once here as turbow asks it, with the trusted
 * token from the environment or from the vault (`vaultToken`): 200 is a
 * server that answers, and anything else, or no answer within two seconds,
 * none. Where there is none,
 * the job is handed PLX_TURBO_TRUSTED=local and every later step keeps that
 * one answer, so that each build runs once in the job and every later run
 * replays it from the job's local cache; a server that turbow found again
 * between two steps would otherwise have a later step build once more. A server
 * named without a token is left to turbow, which fails the verb; under
 * --dry-run a named server is asked nothing.
 */
async function withoutTrustedCache(
  ctx: Context,
  env: NodeJS.ProcessEnv,
  vaultToken: string | undefined,
  offOverlay: boolean,
): Promise<string | undefined> {
  const host = cacheHostOf(env);
  const server = env.PLX_TURBO_TRUSTED || (host ? `http://${host}:8586` : '');
  const token = env.PLX_TURBO_TRUSTED_TOKEN || vaultToken;
  if (!server) return 'the repo names no cache host, and the environment no trusted server';
  if (offOverlay && !env.PLX_TURBO_TRUSTED) return 'the job is not on the overlay, where the cache host is';
  if (!token || ctx.dryRun) return undefined;
  const config = [
    `url = "${server}/v8/artifacts/status"`,
    'silent',
    `header = "Authorization: Bearer ${token}"`,
    'max-time = 2',
    'output = "/dev/null"',
    'write-out = "%{http_code}"',
  ];
  const status = await ctx.read('curl', ['-K', '-'], { input: `${config.join('\n')}\n` }).catch(() => '');
  return status.trim() === '200' ? undefined : 'the trusted server does not answer with the trusted token';
}

/** Ask `ok` once a second, `seconds` times at most; an error naming `what` when it never answers yes. */
async function until(what: string, seconds: number, ok: () => Promise<boolean>): Promise<void> {
  for (let i = 0; i < seconds; i++) {
    if (await ok()) return;
    await new Promise((done) => setTimeout(done, 1000));
  }
  throw new Error(`no ${what} within ${seconds} s`);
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
 * The login to the forge's image registry with the job's own token, in a
 * Docker config of the job's own, which buildx reads: its steps added to
 * `plan`, and the directory for DOCKER_CONFIG returned.
 */
function imageLogin(ctx: Context, env: NodeJS.ProcessEnv, temp: string, plan: Plan): string {
  const docker = join(temp, 'docker');
  // The forge masks its token, not the token encoded.
  const auth = Buffer.from(`${need('GITHUB_ACTOR', env)}:${need('GITHUB_TOKEN', env)}`).toString('base64');
  mask(ctx, auth);
  plan.push(...login(join(docker, 'config.json'), `${JSON.stringify({ auths: { [IMAGE_REGISTRY]: { auth } } })}\n`));
  return docker;
}

/** A login of the job's own: `content` at `path`, 0600 in a directory 0700, so that no other user reads it. */
function login(path: string, content: string): Plan {
  return [run('mkdir', ['-p', '-m', '700', dirname(path)]), write(path, content), run('chmod', ['600', path])];
}

/**
 * A PEM key with its line breaks: a key pasted into a one-line field of the
 * vault or of a secret of the forge arrives with spaces in their place, which neither ssh-add nor a signer
 * takes. Ends with a newline, which ssh-add needs. Masked line by line as it
 * is returned, since the vault or the forge masked the key as one line: whatever prints the key later, at any verbosity, prints it
 * masked.
 */
function keyLines(ctx: Context, key: string): string {
  const k = key.trim();
  const pasted = /^(-----BEGIN [A-Z0-9 ]+-----) *(.*?) *(-----END [A-Z0-9 ]+-----)$/.exec(k);
  const [, begin = '', body = '', end = ''] = pasted ?? [];
  const lines = k.includes('\n') || !pasted ? `${k}\n` : `${[begin, ...body.split(/ +/), end].join('\n')}\n`;
  mask(ctx, lines);
  return lines;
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
 * The tenant's GitHub App as the forge hands it to the step: the variable
 * GH_CLIENT_ID with the secret GH_PRIVATE_KEY, both in the step's
 * environment. The key is masked line by line before anything is printed.
 */
function appOfForge(ctx: Context, env: NodeJS.ProcessEnv): { clientId: string; key: string } {
  const clientId = need('GH_CLIENT_ID', env);
  return { clientId, key: keyLines(ctx, need('GH_PRIVATE_KEY', env)) };
}

/**
 * The tenant's GitHub App as the vault holds it, in the item `github-app`:
 * its client ID, which is no secret and is not masked, and its private key.
 */
async function appOf(
  ctx: Context,
  vault: Vault | undefined,
  vaultName: string,
): Promise<{ clientId: string; key: string }> {
  if (!vault) throw new Error('the tenant’s GitHub App is read from the vault');
  const clientId = await vault.read(`op://${vaultName}/github-app/client-id`, { secret: false });
  return { clientId, key: keyLines(ctx, await vault.read(`op://${vaultName}/github-app/private-key`)) };
}

/**
 * A token of the App's installation that may do `permissions` in `repo` and
 * nothing else, masked as soon as it exists; undefined under --dry-run, which
 * calls nothing. The App's key stays in this process: the job is handed the
 * token alone, which expires within the hour. A call GitHub answers with an
 * error, or does not answer within the limits of `curlConfig`, fails in one
 * line that names the App by its client ID and the repo, never the JWT.
 */
async function mint(
  ctx: Context,
  env: NodeJS.ProcessEnv,
  {
    owner,
    repo,
    permissions,
    clientId,
    key,
  }: { owner: string; repo: string; permissions: Record<string, string>; clientId: string; key: string },
): Promise<string | undefined> {
  if (ctx.dryRun) return undefined;
  const api = env.GITHUB_API_URL || 'https://api.github.com';
  const jwt = jwtOf(clientId, key);
  mask(ctx, jwt);
  // curl is handed the JWT on stdin, and nothing of the step's secrets in its environment.
  const { clean } = withoutSecrets(env);
  const app = `the tenant’s GitHub App (client ID ${clientId})`;
  const call = async (method: string, path: string, body?: unknown) => {
    const out = await ctx
      .read('curl', ['-K', '-'], { input: curlConfig(method, `${api}${path}`, jwt, body), env: clean })
      .catch((error: unknown) => {
        throw new Error(
          `GitHub did not answer ${app} for ${owner}/${repo}: no connection within ${API_CONNECT} s, or no answer within ${API_LIMIT} s (${detailOf(error)})`,
        );
      });
    const status = Number(out.slice(out.lastIndexOf('\n') + 1));
    const answer = parsed(out.slice(0, out.lastIndexOf('\n'))) as { id?: number; token?: string; message?: string };
    if (status >= 200 && status < 300) return answer;
    const says = `GitHub answered ${status}${answer.message ? `, ${answer.message}` : ''}`.replace(/\s+/g, ' ');
    if (status === 401)
      throw new Error(
        `GitHub refused ${app} for ${owner}/${repo}: its private key and client ID do not belong together, or the runner’s clock is off (${says})`,
      );
    if (status === 404)
      throw new Error(
        `${app} is not installed on ${owner}/${repo}, or may not ${Object.values(permissions).includes('write') ? 'write to' : 'read'} it (${says})`,
      );
    throw new Error(`${method} ${path} for ${app} on ${owner}/${repo} failed (${says})`);
  };
  const { id } = await call('GET', `/repos/${owner}/${repo}/installation`);
  const { token } = await call('POST', `/app/installations/${id}/access_tokens`, {
    repositories: [repo],
    permissions,
  });
  if (!token) throw new Error(`GitHub gave no token for ${owner}/${repo}`);
  mask(ctx, token);
  return token;
}

/** An answer's JSON, or nothing where a proxy in between answered with a page of its own. */
function parsed(body: string): unknown {
  try {
    return JSON.parse(body);
  } catch {
    return {};
  }
}

/** How long a call to the forge's API waits for a connection, and for its whole answer, in seconds. */
const API_CONNECT = 10;
const API_LIMIT = 30;

/**
 * A request for `curl -K -`: the credential on stdin, never on argv, where a
 * process listing would show it. The answer's body, then a line with its HTTP
 * status, which a caller reads to say what failed. curl gives up without a
 * connection after API_CONNECT seconds and without the whole answer after
 * API_LIMIT, so that a forge that never answers fails the step.
 */
function curlConfig(method: string, url: string, bearer: string, body?: unknown): string {
  const lines = [
    `url = "${url}"`,
    `request = "${method}"`,
    'silent',
    'show-error',
    `header = "Authorization: Bearer ${bearer}"`,
    'header = "Accept: application/vnd.github+json"',
    'header = "X-GitHub-Api-Version: 2026-03-10"',
    'write-out = "\\n%{http_code}"',
    `connect-timeout = ${API_CONNECT}`,
    `max-time = ${API_LIMIT}`,
  ];
  if (body !== undefined) lines.push(`data = ${JSON.stringify(JSON.stringify(body))}`);
  return `${lines.join('\n')}\n`;
}
