import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ENVIRONMENT_BRANCHES, environmentOf } from './deployTargets.ts';

test('the environment follows the branch on a push or a run by hand, and a given one stands in', () => {
  assert.equal(environmentOf('push', 'main'), 'production');
  assert.equal(environmentOf('workflow_dispatch', 'develop'), 'staging');
  assert.equal(environmentOf('push', 'feature'), '');
  assert.equal(environmentOf('pull_request', 'main'), '');
  assert.equal(environmentOf('pull_request', '12/merge', 'staging'), 'staging');
});

test('the branches that deploy are the ones environmentOf maps to an environment', () => {
  for (const [branch, environment] of Object.entries(ENVIRONMENT_BRANCHES))
    assert.equal(environmentOf('push', branch), environment);
  assert.deepEqual(Object.keys(ENVIRONMENT_BRANCHES), ['main', 'develop']);
});

test('a branch named like a property of every object deploys nowhere', () => {
  for (const ref of ['constructor', 'toString', '__proto__', 'hasOwnProperty'])
    assert.equal(environmentOf('push', ref), '', ref);
});
