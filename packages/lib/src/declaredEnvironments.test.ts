import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { readTree, render } from '@plexus-ms/cli-template';
import { Context } from './context.ts';
import {
  declarationRefusal,
  declareEnvironments,
  describeBranches,
  environmentBranch,
  environmentOfBranch,
  readDeclaredEnvironments,
  templateAnswers,
} from './declaredEnvironments.ts';
import { templatesRoot } from './templatesRoot.ts';
import { VARIABLES_FILE, variablesText } from './templateVersion.ts';
import { CURRENT } from './testing/before.ts';
import { fakeIo, type Tree } from './testing/fakeIo.ts';

const TWO = {
  staging: { promotes_from: 'main', auto_promote: true },
  production: { promotes_from: 'staging' },
};

/** The declaration read from the root marker of an in-memory repo at /work/shop. */
const read = (marker: string | null) =>
  readDeclaredEnvironments(
    new Context({}, fakeIo({ work: { shop: (marker === null ? {} : { 'PLEXUS.md': marker }) as Tree } })),
    '/work/shop',
  );

test('a valid declaration is returned in the order written, each with its branch, its source branch and auto_promote false by default', () => {
  const { environments, problems } = declareEnvironments(TWO);
  assert.deepEqual(problems, []);
  assert.deepEqual(environments, [
    { name: 'staging', promotesFrom: 'main', autoPromote: true, branch: 'env/staging', source: 'main' },
    {
      name: 'production',
      promotesFrom: 'staging',
      autoPromote: false,
      branch: 'env/production',
      source: 'env/staging',
    },
  ]);
});

test('an absent, empty or null declaration declares nothing and is no problem', () => {
  for (const value of [undefined, null, {}])
    assert.deepEqual(declareEnvironments(value), { environments: [], problems: [] });
});

test('a name that is no lowercase word, and main, are refused', () => {
  for (const name of ['Prod', 'pre-prod', 'stage2', 'a.b', '']) {
    const { problems } = declareEnvironments({ [name]: { promotes_from: 'main' } });
    assert.equal(problems.length, 1, name);
    assert.match(problems[0] ?? '', /is no environment name; a name is one lowercase word/, name);
  }
  const { problems } = declareEnvironments({ main: { promotes_from: 'main' } });
  assert.deepEqual(problems, ['`main` is no environment name: it is the branch environments promote from']);
});

test('promotes_from is required and names main or a declared environment', () => {
  assert.deepEqual(declareEnvironments({ staging: {} }).problems, ['`staging` has no `promotes_from`']);
  assert.deepEqual(declareEnvironments({ staging: null }).problems, ['`staging` has no `promotes_from`']);
  assert.deepEqual(declareEnvironments({ staging: { promotes_from: 3 } }).problems, [
    '`staging`: `promotes_from` is not a string',
  ]);
  assert.deepEqual(declareEnvironments({ staging: { promotes_from: 'develop' } }).problems, [
    '`staging`: `promotes_from` names `develop`, which is neither `main` nor a declared environment',
  ]);
  assert.deepEqual(declareEnvironments({ staging: 'main' }).problems, [
    '`staging` is not a map of `promotes_from` and `auto_promote`',
  ]);
});

test('auto_promote is a boolean', () => {
  for (const value of ['yes', 1, null, []])
    assert.deepEqual(declareEnvironments({ staging: { promotes_from: 'main', auto_promote: value } }).problems, [
      '`staging`: `auto_promote` is not a boolean',
    ]);
  assert.equal(
    declareEnvironments({ staging: { promotes_from: 'main', auto_promote: false } }).environments[0]?.autoPromote,
    false,
  );
});

test('a key but promotes_from and auto_promote is refused by name', () => {
  assert.deepEqual(declareEnvironments({ staging: { promotes_from: 'main', host: 'x' } }).problems, [
    '`staging`: unknown key `host`; the keys are `promotes_from` and `auto_promote`',
  ]);
});

test('a cycle of sources is refused, once, naming its members, and so is an environment that promotes from itself', () => {
  const cycle = declareEnvironments({
    a: { promotes_from: 'c' },
    b: { promotes_from: 'a' },
    c: { promotes_from: 'b' },
    d: { promotes_from: 'main' },
  });
  assert.deepEqual(cycle.problems, ['the environments `a`, `c`, `b` promote from one another in a cycle']);
  assert.deepEqual(declareEnvironments({ a: { promotes_from: 'a' } }).problems, [
    'the environment `a` promotes from itself',
  ]);
});

test('every problem of a declaration is found in one run, and an invalid one still returns what could be read', () => {
  const { environments, problems } = declareEnvironments({
    Bad: { promotes_from: 'main' },
    staging: { promotes_from: 'main', auto_promote: 'x' },
  });
  assert.equal(problems.length, 2);
  assert.deepEqual(
    environments.map((e) => e.name),
    ['staging'],
  );
});

test('a declaration that is no map is refused', () => {
  for (const value of ['staging', ['staging'], 3])
    assert.deepEqual(declareEnvironments(value).problems, [
      '`environments` is not a map of environment names to their `promotes_from` and `auto_promote`',
    ]);
});

test('the declaration is read from the root marker of a repo, nested value and all', async () => {
  const marker = `---\nrepo: shop\nenvironments:\n  staging:\n    promotes_from: main\n    auto_promote: true\n  production:\n    promotes_from: staging\n---\n\nA repo.\n`;
  const { environments, problems } = await read(marker);
  assert.deepEqual(problems, []);
  assert.deepEqual(
    environments.map((e) => [e.name, e.promotesFrom, e.autoPromote]),
    [
      ['staging', 'main', true],
      ['production', 'staging', false],
    ],
  );
});

test('a repo with no marker, or a marker with no environments, declares nothing', async () => {
  assert.deepEqual(await read(null), { environments: [], problems: [] });
  assert.deepEqual(await read('---\nrepo: shop\n---\n'), { environments: [], problems: [] });
});

test('a marker that cannot be read gives one problem that names the file', async () => {
  const { environments, problems } = await read('---\nenvironments: [\n---\n');
  assert.deepEqual(environments, []);
  assert.equal(problems.length, 1);
  assert.match(problems[0] ?? '', /^PLEXUS\.md: /);
});

test('the branch of an environment is env/<name>, and the environment of a branch is found among the declared ones only', () => {
  const { environments } = declareEnvironments(TWO);
  assert.equal(environmentBranch('anything'), 'env/anything');
  assert.equal(environmentOfBranch(environments, 'env/staging'), 'staging');
  assert.equal(environmentOfBranch(environments, 'env/production'), 'production');
  for (const ref of ['main', 'staging', 'env/preview', 'env/', 'feature/env/staging', 'constructor', '__proto__'])
    assert.equal(environmentOfBranch(environments, ref), undefined, ref);
  assert.equal(environmentOfBranch([], 'env/staging'), undefined);
});

test('the branches that deploy are listed for a refusal', () => {
  assert.equal(describeBranches(declareEnvironments(TWO), 'or'), 'env/staging or env/production');
  assert.equal(describeBranches(declareEnvironments(TWO), 'and'), 'env/staging and env/production');
});

test('a refusal says the repo declares no environment and where one is declared, or that the declaration is invalid and its problems, and names no branch as deploying', () => {
  assert.equal(declarationRefusal(declareEnvironments(TWO)), undefined);
  assert.equal(
    declarationRefusal(declareEnvironments(undefined)),
    'the repo declares no environment; declare one under `environments` in the root marker',
  );
  const invalid = declarationRefusal(declareEnvironments({ staging: { promotes_from: 'main' }, b: {} }));
  assert.equal(invalid, 'the `environments` of the root marker are invalid: `b` has no `promotes_from`');
  assert.doesNotMatch(String(invalid), /env\//);
});

test('a render is given the declaration as declared_environments: each environment with its branch, its source and whether it promotes itself, in the order written', () => {
  const answers = { tenant: 'acme', environments: TWO };
  assert.deepEqual(templateAnswers(answers), {
    ...answers,
    declared_environments: [
      { name: 'staging', branch: 'env/staging', source: 'main', auto_promote: true },
      { name: 'production', branch: 'env/production', source: 'env/staging', auto_promote: false },
    ],
  });
});

test('no declaration, an empty one and an invalid one give a render no environment', () => {
  for (const environments of [undefined, null, {}, { staging: { promotes_from: 'nowhere' } }, 'staging'])
    assert.deepEqual(templateAnswers({ environments }).declared_environments, [], JSON.stringify(environments));
});

test('declared_environments is computed and never answered: a given value is replaced', () => {
  assert.deepEqual(templateAnswers({ declared_environments: [{ name: 'qa' }] }).declared_environments, []);
});

test('the templates given the answers alone, as the plx of an earlier version renders a version it takes, render as a repo that declares no environment', async () => {
  for (const [names, answers] of [
    [['repo-turbo', 'updates'], { tenant: 'acme', environments: TWO }],
    [['repo-operations', 'updates'], { tenant: 'acme', environments: TWO }],
    [['stack'], { tenant: 'acme', profile: 'stateless' }],
  ] as const) {
    const variables = { bytes: Buffer.from(variablesText(CURRENT)), mode: 0o100644 };
    const trees = await Promise.all(
      names.map(async (name) => new Map(await readTree(join(templatesRoot(), name))).set(VARIABLES_FILE, variables)),
    );
    const result = render(trees, { ...answers });
    assert.deepEqual(result.errors, [], names.join(' '));
    for (const path of result.files.keys())
      assert.doesNotMatch(path, /on_push|deploy\.yml|promote-|staging|production/, `${names.join(' ')}: ${path}`);
  }
});
