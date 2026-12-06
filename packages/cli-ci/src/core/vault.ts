// The one way a job reads the vault `<owner>-ci` (§ 3 PLX-Secrets): `op read`,
// through the runner's Connect server where the runner carries its address
// and token (OP_CONNECT_HOST and OP_CONNECT_TOKEN, which a slot of a runner
// host is handed), and with the service account otherwise
// (OP_SERVICE_ACCOUNT_TOKEN, which a workflow hands the step that runs
// `plx-ci setup` and no other). Where both are present the Connect server
// alone: `op` is started without the service account's token, so that no read
// spends the account's budget or depends on which of the two `op` prefers.
// Nothing else in plx-ci or plx reads the vault `<owner>-ci` in a job; the
// stack playbook that `plx deploy` runs resolves the stacks' secrets with `op`
// under the same credential, from whichever vault the pointers name.
//
// A value read as a secret is masked in the job's log as soon as it is read,
// so that nothing the caller prints afterwards can show it. A value read as
// no secret is not masked: the forge hides every occurrence of a masked
// string, and a short one, as the port of a relay, turns up inside hashes and
// hides them too.
import type { Context } from '@plexus-ms/lib';

export type VaultAccess = 'connect' | 'service account';

export interface Vault {
  access: VaultAccess;
  /** The value at `ref`, an `op://` reference, without the newline `op` ends it with; masked unless `secret` is false. */
  read(ref: string, options?: { secret?: boolean }): Promise<string>;
}

const CONNECT = ['OP_CONNECT_HOST', 'OP_CONNECT_TOKEN'] as const;

/**
 * Hide `value` in the job's log: the forge's `::add-mask::` command on stdout,
 * once per line, since a command is one line and a key in the vault is many.
 */
export function mask(ctx: Context, value: string): void {
  for (const line of value.split('\n').map((l) => l.trim())) if (line) ctx.io.stdout.write(`::add-mask::${line}\n`);
}

/**
 * The step's environment without the vault's credentials (OP_*) and the App's
 * key (GH_PRIVATE_KEY), for what a job downloads, installs or merely asks,
 * none of which needs them: `clean` for a read, whose environment replaces
 * the process's, and `blank`, the same names unset, for a plan step, whose
 * environment is laid over it.
 */
export function withoutSecrets(env: NodeJS.ProcessEnv): { clean: NodeJS.ProcessEnv; blank: NodeJS.ProcessEnv } {
  const secret = (name: string) => name.startsWith('OP_') || name === 'GH_PRIVATE_KEY';
  return {
    clean: Object.fromEntries(Object.entries(env).filter(([name]) => !secret(name))),
    blank: Object.fromEntries(
      Object.keys(env)
        .filter(secret)
        .map((name) => [name, undefined]),
    ),
  };
}

/** How this runner reaches the vault, or undefined where it carries no credential for it, which only a job without secrets does. */
export function vaultAccess(env: NodeJS.ProcessEnv = process.env): VaultAccess | undefined {
  if (CONNECT.every((name) => env[name])) return 'connect';
  return env.OP_SERVICE_ACCOUNT_TOKEN ? 'service account' : undefined;
}

/**
 * The vault as this runner reaches it, read with the CLI at `op` (the runner's own, unless core/op.ts installed
 * one); an error naming both ways where it reaches it neither way.
 */
export function vaultOf(ctx: Context, env: NodeJS.ProcessEnv = process.env, op = 'op'): Vault {
  const access = vaultAccess(env);
  if (!access)
    throw new Error(
      'the job cannot read the vault: the runner carries no Connect server (OP_CONNECT_HOST and OP_CONNECT_TOKEN), and the step was handed no OP_SERVICE_ACCOUNT_TOKEN',
    );
  const opEnv = { ...env };
  if (access === 'connect') delete opEnv.OP_SERVICE_ACCOUNT_TOKEN;
  else for (const name of CONNECT) delete opEnv[name];
  return {
    access,
    read: async (ref, { secret = true } = {}) => {
      const value = (await ctx.read(op, ['read', ref], { env: opEnv })).replace(/\n$/, '');
      if (secret) mask(ctx, value);
      return value;
    },
  };
}
