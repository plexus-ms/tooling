// The answer shapes of the repo templates, for the tests that hold across all
// of them: every combination of the choices below, each choice a value that
// changes what a template renders, and `distinct` to keep one combination per
// set of answers a render resolved, which is what decides the tree (a
// combination may answer a question its `when` skips). Not shipped (excluded
// in tsconfig).
import type { Answers, RenderResult } from '@plexus-ms/cli-template';

type Choices = Readonly<Record<string, readonly unknown[]>>;

/** No environment, and two that promote themselves, the second from the first. */
const ENVIRONMENTS = [
  {},
  {
    staging: { promotes_from: 'main', auto_promote: true },
    production: { promotes_from: 'staging', auto_promote: true },
  },
];

/** The answers each repo template, and `updates` beside it, is rendered with. */
export const CHOICES: Readonly<Record<'repo-turbo' | 'repo-operations', Choices>> = {
  'repo-turbo': {
    tenant: ['acme'],
    publishes_packages: [false, true],
    environments: ENVIRONMENTS,
    package_registry: ['npm', 'github'],
    private_packages_scope: ['', '@acme'],
    ci_strategy: ['github', 'byom'],
    ci_overlay: ['none', 'netbird'],
    ci_service_account: [true, false],
    turbo_cache_host: ['', 'ci-cache.example.internal'],
    pr_reviewers: ['', 'alice', 'alice, bob'],
    update_max_age: [7, 0],
    postgres: ['', '18.6'],
  },
  'repo-operations': {
    tenant: ['acme'],
    github_org: ['acme', 'acme-gh'],
    environments: ENVIRONMENTS,
    infrastructure: [false, true],
    ci_strategy: ['github', 'byom'],
    ci_overlay: ['none', 'netbird'],
    housekeeping: [false, true],
    alerts_email: ['', 'ops@acme.example'],
    pr_reviewers: ['', 'alice', 'alice, bob'],
    update_max_age: [7, 0],
  },
};

/** Every combination of the choices, one answers object each. */
export function combinations(choices: Choices): Answers[] {
  return Object.entries(choices).reduce<Answers[]>(
    (shapes, [key, values]) => shapes.flatMap((shape) => values.map((value) => ({ ...shape, [key]: value }))),
    [{}],
  );
}

/** Each combination of `choices` with its render by `renderOf`, one per set of resolved answers. */
export function distinct(
  choices: Choices,
  renderOf: (answers: Answers) => RenderResult,
): { answers: Answers; result: RenderResult }[] {
  const seen = new Map<string, { answers: Answers; result: RenderResult }>();
  for (const answers of combinations(choices)) {
    const result = renderOf(answers);
    const key = JSON.stringify(Object.entries(result.answers).sort(([a], [b]) => (a < b ? -1 : 1)));
    if (!seen.has(key)) seen.set(key, { answers, result });
  }
  return [...seen.values()];
}
