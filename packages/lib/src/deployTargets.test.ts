import assert from 'node:assert/strict';
import { test } from 'node:test';
import { declareEnvironments } from './declaredEnvironments.ts';
import { environmentOf } from './deployTargets.ts';

const DECLARED = declareEnvironments({
  staging: { promotes_from: 'main', auto_promote: true },
  production: { promotes_from: 'staging' },
});

test('the environment follows the declared branch on a push or a run by hand, and a given one stands in', () => {
  assert.equal(environmentOf(DECLARED, 'push', 'env/production'), 'production');
  assert.equal(environmentOf(DECLARED, 'workflow_dispatch', 'env/staging'), 'staging');
  assert.equal(environmentOf(DECLARED, 'push', 'main'), '');
  assert.equal(environmentOf(DECLARED, 'push', 'feature'), '');
  assert.equal(environmentOf(DECLARED, 'push', 'env/preview'), '');
  assert.equal(environmentOf(DECLARED, 'pull_request', 'env/staging'), '');
  assert.equal(environmentOf(DECLARED, 'pull_request', '12/merge', 'staging'), 'staging');
});

test('a repo that declares no environment deploys from no branch', () => {
  for (const ref of ['main', 'develop', 'env/staging'])
    assert.equal(environmentOf(declareEnvironments(undefined), 'push', ref), '', ref);
});

test('a repo whose declaration is invalid deploys from no branch, even one it declares', () => {
  const invalid = declareEnvironments({ staging: { promotes_from: 'develop' } });
  assert.equal(invalid.environments[0]?.branch, 'env/staging');
  assert.equal(environmentOf(invalid, 'push', 'env/staging'), '');
  assert.equal(environmentOf(invalid, 'push', 'env/staging', 'staging'), 'staging');
});

test('a branch named like a property of every object deploys nowhere', () => {
  for (const ref of ['constructor', 'toString', '__proto__', 'hasOwnProperty'])
    assert.equal(environmentOf(DECLARED, 'push', ref), '', ref);
});
