// the environment a branch deploys into (§ 3 PLX-Delivery): `environmentOf`
// is the one place that says it, for `plx` and `plx-ci`. Where a stack goes is
// not here: it is the `host` of the stack's environment file (environments.ts).

/** The environment main deploys into. */
export const DEFAULT_ENVIRONMENT = 'production';

/**
 * The environment a run deploys into (§ 3 PLX-Delivery): `given` when the
 * caller stands in for an environment branch, else main is production and
 * develop is staging, on a push or a run by hand; anything else, a pull
 * request among it, deploys nowhere (the empty string). The one place the
 * rule is written, for `plx` and `plx-ci`.
 */
export function environmentOf(event: string, ref: string, given = ''): string {
  if (given) return given;
  if (event !== 'push' && event !== 'workflow_dispatch') return '';
  // Own keys only: a branch can be named constructor or toString.
  return Object.hasOwn(ENVIRONMENT_BRANCHES, ref) ? (ENVIRONMENT_BRANCHES[ref] ?? '') : '';
}

/** The branches that deploy, each into its environment: the rule `environmentOf` applies, and the list a refusal names. */
export const ENVIRONMENT_BRANCHES: Readonly<Record<string, string>> = { main: DEFAULT_ENVIRONMENT, develop: 'staging' };
