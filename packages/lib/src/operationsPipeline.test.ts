// The workflows of an operations repo, rendered in full (§§ 1, 2 and 6 PLX-Delivery): on_commit and on_pr hold the
// job repo, which runs `test`; deploy.yml holds the job deploy, which deploys every app under apps/. No machine here
// runs a workflow: this file reads the rendered YAML, actionlint (pipeline.test.ts) checks it, and
// newborns/repo-operations.test.ts runs the steps of a newborn operations repo.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CURRENT } from './testing/before.ts';
import { renderBundled, textOf } from './testing/bundled.ts';

test('the repo pins plx-ci beside plx at the Plexus version, whether it mounts the sweep or not', async () => {
  for (const housekeeping of [false, true]) {
    const mise = textOf(await renderBundled(['repo-operations'], { tenant: 'acme', housekeeping }), 'mise.toml');
    for (const tool of ['cli', 'cli-ci'])
      assert.match(
        mise,
        new RegExp(`^"npm:@plexus-ms/${tool}" = \\{ version = "${CURRENT}", allow_low_downloads = true \\}$`, 'm'),
        `${tool} housekeeping ${housekeeping}`,
      );
  }
});
