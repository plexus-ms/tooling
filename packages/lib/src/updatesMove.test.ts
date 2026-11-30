// The move of PLX-Updates' files out of the two repo templates and into
// `updates` changes nothing a repo holds: in every answer shape, a repo
// template rendered beside `updates` gives the tree that template alone gave
// at 0.132.0, the version before the move (testing/before.ts), byte for byte
// and mode for mode, with the same policies. The one line that differs is the
// one that names the template a file is generated from, in plx-update.yml,
// which names `updates` now.
//
// What it proves holds while a template is as the move left it, but for the
// version pins, which ship stamps: a later change to it makes the test fail,
// and the change that does ends the test for that template. repo-turbo has
// changed (its verbs, its hooks, its PostgreSQL question), so only
// repo-operations is left; the archive stays for it and for the update tests
// of packages/dev, which merge from it.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { type Answers, readTree, render, type Tree } from '@plexus-ms/cli-template';
import { templatesRoot } from './templatesRoot.ts';
import { templatesBefore } from './testing/before.ts';
import { CHOICES, distinct } from './testing/shapes.ts';

const scratch = mkdtempSync(join(tmpdir(), 'plx-updates-move-'));
after(() => rmSync(scratch, { recursive: true, force: true }));
const before = templatesBefore(scratch);

/** The workflow's line naming its template, as each repo template wrote it before the move, and as updates does. */
const header = (name: string) =>
  `# Generated from plexus-ms/tooling, templates/${name}: edit the template, never this file.\n`;
const WORKFLOW = '.github/workflows/plx-update.yml';

/** A tree with each path's policy beside its bytes and mode, the workflow's header put back as it was. */
function comparable(tree: Tree, files: ReadonlyMap<string, { policy: string }>, repo: string) {
  const decoder = new TextDecoder();
  return Object.fromEntries(
    [...tree].map(([path, { bytes, mode }]) => {
      const text = decoder.decode(bytes);
      return [
        path,
        {
          mode,
          policy: files.get(path)?.policy,
          text: path === WORKFLOW ? text.replace(header('updates'), header(repo)) : text,
        },
      ];
    }),
  );
}

// repo-turbo is left out: its verbs and hooks changed after the move, which is what this header says ends the test.
for (const repo of ['repo-operations'] as const)
  test(`${repo} beside updates renders what ${repo} alone rendered before the move, in every answer shape`, async () => {
    const old = [await readTree(join(before, repo))];
    const now = [await readTree(join(templatesRoot(), repo)), await readTree(join(templatesRoot(), 'updates'))];
    const shapes = distinct(CHOICES[repo], (answers: Answers) => render(old, answers));
    assert.ok(shapes.length > 100, `${shapes.length} shapes`);
    for (const { answers, result: reference } of shapes) {
      const shape = JSON.stringify(answers);
      assert.deepEqual(reference.errors, [], shape);
      const moved = render(now, answers);
      assert.deepEqual(moved.errors, [], shape);
      assert.match(
        new TextDecoder().decode(moved.tree.get(WORKFLOW)?.bytes),
        new RegExp(`^[^\\n]*\\n\\n${header('updates')}`),
      );
      assert.deepEqual(
        comparable(moved.tree, moved.files, repo),
        comparable(reference.tree, reference.files, repo),
        shape,
      );
      assert.deepEqual(moved.answers, reference.answers, shape);
    }
  });
