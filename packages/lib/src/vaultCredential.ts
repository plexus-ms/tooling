// Which credential a job reads the vault with, when it carries more than one:
// the runner's Connect server (OP_CONNECT_HOST and OP_CONNECT_TOKEN, which a
// slot of a runner host is handed) or a service account's token
// (OP_SERVICE_ACCOUNT_TOKEN). Where both are present the Connect server alone,
// so that no read spends the account's budget or depends on which of the two
// `op` prefers. `plx-ci setup` reads the vault by this rule and `plx deploy`
// hands the stack playbook's `op` its environment by it.

export type VaultAccess = 'connect' | 'service account';

export const CONNECT_VARIABLES = ['OP_CONNECT_HOST', 'OP_CONNECT_TOKEN'] as const;

/** How this environment reaches the vault, or undefined where it carries no credential for it. */
export function vaultAccess(env: NodeJS.ProcessEnv = process.env): VaultAccess | undefined {
  if (CONNECT_VARIABLES.every((name) => env[name])) return 'connect';
  return env.OP_SERVICE_ACCOUNT_TOKEN ? 'service account' : undefined;
}

/** The environment with the credentials of the one way `vaultAccess` chose; unchanged where there is none. */
export function withOneCredential(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const access = vaultAccess(env);
  if (!access) return env;
  const only = { ...env };
  if (access === 'connect') delete only.OP_SERVICE_ACCOUNT_TOKEN;
  else for (const name of CONNECT_VARIABLES) delete only[name];
  return only;
}
