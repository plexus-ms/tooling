import assert from 'node:assert/strict';
import { test } from 'node:test';
import { version } from '../program.ts';
import { launchOptionsFromEnv } from './hybrid.ts';

const env = {
  GITHUB_REPOSITORY: 'acme/web',
  GITHUB_RUN_ID: '41',
  GITHUB_RUN_ATTEMPT: '1',
  RUNNER_TOKEN: 'ghs_x',
  SELF_DELETE_KEY: 'EXOsd',
  SELF_DELETE_SECRET: 'sd',
  NO_JOB_MINUTES: '10',
  DEATH_MINUTES: '45',
  POWEROFF_MINUTES: '50',
};

test('an instance runs its job in the environment image of this plx-ci’s version', () => {
  assert.equal(launchOptionsFromEnv(env).image, `ghcr.io/plexus-ms/ci-runner:${version}`);
});

test('RUNNER_IMAGE names another, an unreleased build of it for a trial', () => {
  const image = 'ghcr.io/plexus-ms/ci-runner:sha-abc';
  assert.equal(launchOptionsFromEnv({ ...env, RUNNER_IMAGE: image }).image, image);
});
