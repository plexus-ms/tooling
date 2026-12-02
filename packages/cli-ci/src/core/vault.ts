// The one way a job reads the vault `<owner>-ci` (§ 3 PLX-Secrets): `op read`,
// through the runner's Connect server where the runner carries its address
// and token (OP_CONNECT_HOST and OP_CONNECT_TOKEN, which a slot of a runner
// host is handed), and with the service account otherwise
// (OP_SERVICE_ACCOUNT_TOKEN, which a workflow hands the step that runs
// `plx-ci setup` and no other). Where both are present the Connect server
// alone: `op` is started without the service account's token, so that no read
// spends the account's budget or depends on which of the two `op` prefers.
// Nothing else in plx-ci or plx reads the vault in a job.
import type { Context } from '@plexus-ms/lib';

export type VaultAccess = 'connect' | 'service account';

export interface Vault {
  access: VaultAccess;
  /** The value at `ref`, an `op://` reference, without the newline `op` ends it with. */
  read(ref: string): Promise<string>;
}

const CONNECT = ['OP_CONNECT_HOST', 'OP_CONNECT_TOKEN'] as const;

/** The vault as this runner reaches it; a usage error naming both ways where it reaches it neither way. */
export function vaultOf(ctx: Context, env: NodeJS.ProcessEnv = process.env): Vault {
  const connect = CONNECT.every((name) => env[name]);
  if (!connect && !env.OP_SERVICE_ACCOUNT_TOKEN)
    throw new Error(
      'the job cannot read the vault: the runner carries no Connect server (OP_CONNECT_HOST and OP_CONNECT_TOKEN), and the step was handed no OP_SERVICE_ACCOUNT_TOKEN',
    );
  const opEnv = { ...env };
  if (connect) delete opEnv.OP_SERVICE_ACCOUNT_TOKEN;
  else for (const name of CONNECT) delete opEnv[name];
  return {
    access: connect ? 'connect' : 'service account',
    read: async (ref) => (await ctx.read('op', ['read', ref], { env: opEnv })).replace(/\n$/, ''),
  };
}
