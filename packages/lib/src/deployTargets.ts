// The environment a branch deploys into (§ 3 PLX-Delivery): `environmentOf` is the one place that says it,
// for `plx` and `plx-ci`, from the environments the repo declares (declaredEnvironments.ts).
// Where a stack goes is not here: it is the `host` of the stack's environment file (environments.ts).
import { type DeclaredEnvironments, environmentOfBranch } from './declaredEnvironments.ts';

/**
 * The environment a run deploys into (§ 3 PLX-Delivery): `given` when the
 * caller stands in for an environment branch, else the environment the repo
 * declares for the branch (`environments`, declaredEnvironments.ts), on a push
 * or a run by hand; anything else, a pull request among it, deploys nowhere
 * (the empty string). The one place the rule is written, for `plx` and
 * `plx-ci`.
 */
export function environmentOf(declared: DeclaredEnvironments, event: string, ref: string, given = ''): string {
  if (given) return given;
  if (event !== 'push' && event !== 'workflow_dispatch') return '';
  // An invalid declaration deploys nowhere: a caller names its problems.
  return declared.problems.length > 0 ? '' : (environmentOfBranch(declared.environments, ref) ?? '');
}
