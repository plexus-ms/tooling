// The answer shapes of the repo templates, for the tests that hold across all
// of them: every combination of the choices below, each choice a value that
// changes what a template renders, and `distinct` to keep one combination per
// set of answers a render resolved, which is what decides the tree (a
// combination may answer a question its `when` skips). Not shipped (excluded
// in tsconfig).
import type { Answers, RenderResult } from '@plexus-ms/cli-template';

type Choices = Readonly<Record<string, readonly unknown[]>>;

/** The answers each repo template, and `updates` beside it, is rendered with. */
export const CHOICES: Readonly<Record<'repo-turbo' | 'repo-operations', Choices>> = {
  'repo-turbo': {
    tenant: ['acme'],
    publishes_packages: [false, true],
    package_registry: ['npm', 'github'],
    private_packages_scope: ['', '@acme'],
    ci_strategy: ['github', 'on-prem', 'hybrid'],
    ci_registry: ['ghcr', 'own'],
    ci_overlay: ['none', 'netbird'],
    alerts_email: ['', 'ops@acme.example'],
    display_versions: [false, true],
    major: [1, 3],
    pr_reviewers: ['', 'alice', 'alice, bob'],
    update_max_age: [7, 0],
    postgres: ['', '18.6'],
  },
  'repo-operations': {
    tenant: ['acme'],
    github_org: ['acme', 'acme-gh'],
    infrastructure: [false, true],
    ci_strategy: ['github', 'on-prem', 'hybrid'],
    ci_registry: ['ghcr', 'own'],
    ci_overlay: ['none', 'netbird'],
    alerts_email: ['', 'ops@acme.example'],
    pr_reviewers: ['', 'alice', 'alice, bob'],
    update_max_age: [7, 0],
  },
};

/**
 * What `plx doctor` finds of a repo-turbo repo until it knows the five verbs: it wants a root task `verify`
 * (PLX-Repo/Verbs and PLX-Repo/SubVerbs), twice. A repo that appends this task meets it and nothing else is silenced.
 */
export const WAITING_FOR_DOCTOR = {
  task: '\n[tasks.verify]\ndescription = "Waits for plx doctor, which still wants this task"\nrun = "true"\n',
} as const;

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
