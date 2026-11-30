import assert from 'node:assert/strict';
import { test } from 'node:test';
import { placeholders, RUNNER_USER_DATA, render } from './userData.ts';

test('the templates name their placeholders, digits included', () => {
  assert.ok(placeholders(RUNNER_USER_DATA).includes('NO_JOB_MINUTES'));
  assert.ok(placeholders(RUNNER_USER_DATA).includes('JITCONFIG'));
  assert.ok(placeholders(RUNNER_USER_DATA).includes('IMAGE'));
});

test('render fills every placeholder and refuses a leftover', () => {
  const text = render('a: @@ONE@@\nb: @@TWO_2@@\n', { ONE: '1', TWO_2: '' });
  assert.equal(text, 'a: 1\nb: \n');
  assert.equal(placeholders(text).length, 0);
  assert.throws(
    () => render(RUNNER_USER_DATA, { POWEROFF_MINUTES: '1' }),
    /a placeholder stayed in the user-data: .*LABEL/,
  );
});

test('the runner template is cloud-config that arms the timers first, pulls the image, and runs the runner last', () => {
  assert.ok(RUNNER_USER_DATA.startsWith('#cloud-config'));
  const start = RUNNER_USER_DATA.indexOf('systemctl start plexus-ci-no-job.timer');
  const pull = RUNNER_USER_DATA.indexOf('docker pull -q @@IMAGE@@');
  const runner = RUNNER_USER_DATA.indexOf('systemctl start plexus-ci-runner.service');
  assert.ok(start > 0 && pull > start && runner > pull);
  assert.match(RUNNER_USER_DATA, /SELF_LAYERS=@@SELF_LAYERS@@/);
});

/** The line of the runner's unit that starts with `key=`, trimmed. */
const unitLine = (key: string) =>
  RUNNER_USER_DATA.slice(RUNNER_USER_DATA.indexOf('path: /etc/systemd/system/plexus-ci-runner.service'))
    .split('\n')
    .find((l) => l.trim().startsWith(`${key}=`))
    ?.trim() ?? '';

test('the job runs in a container of the environment image, as on a slot: the host’s network, no Docker socket', () => {
  const run = unitLine('ExecStart');
  assert.match(run, /^ExecStart=\/usr\/bin\/docker run --rm --init /);
  assert.match(run, / --network host /);
  assert.match(run, / --env-file \/etc\/plexus-ci\/runner\.env /);
  assert.match(run, / @@IMAGE@@ \.\/run\.sh$/);
  assert.doesNotMatch(run, /docker\.sock|--privileged/);
  assert.equal(unitLine('ExecStopPost'), 'ExecStopPost=+/usr/local/sbin/plexus-ci-self-delete runner-exit');
});

test('the runner’s config reaches the container as the variable a slot’s does, in a root-only file', () => {
  assert.match(
    RUNNER_USER_DATA,
    / {2}- path: \/etc\/plexus-ci\/runner\.env\n {4}permissions: "0600"\n {4}content: \|\n {6}ACTIONS_RUNNER_INPUT_JITCONFIG=@@JITCONFIG@@\n/,
  );
});

test('the runner’s log stays on the host, where the no-job layer and a kept instance’s reader look', () => {
  assert.match(unitLine('ExecStart'), / -v \/opt\/runner\/_diag:\/home\/runner\/_diag /);
  assert.match(RUNNER_USER_DATA, /ls \/opt\/runner\/_diag\/Worker_\*\.log/);
});

test('the job’s container mounts nothing but the log’s directory: an instance runs one job, so no cache is shared', () => {
  assert.deepEqual(unitLine('ExecStart').match(/ -v \S+/g), [' -v /opt/runner/_diag:/home/runner/_diag']);
});

test('the log’s directory is the runner’s before the container mounts it, or the no-job layer deletes a running job', () => {
  // Docker would create a missing mount source as root, where the image's
  // runner (1001) cannot write its Worker log.
  const owned = RUNNER_USER_DATA.indexOf('\n  - install -d -o 1001 -g 1001 /opt/runner/_diag\n');
  const runner = RUNNER_USER_DATA.indexOf('systemctl start plexus-ci-runner.service');
  assert.ok(owned > 0 && owned < runner);
});

test('the instance gives the job no Docker daemon: no runner on the host, no builder, no test images', () => {
  assert.doesNotMatch(
    RUNNER_USER_DATA,
    /actions-runner-linux|installdependencies|useradd|buildx create|docker pull -q postgres/,
  );
});

test('the registry pair still answers on the host’s loopback, which the job’s container shares', () => {
  assert.match(RUNNER_USER_DATA, /-p 127\.0\.0\.1:5000:5000 /);
  assert.match(RUNNER_USER_DATA, /-p 127\.0\.0\.1:5001:5000 /);
});
