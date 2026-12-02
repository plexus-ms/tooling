// Where the templates get the Plexus version from: a `variables.json` beside
// each template's manifest, which the build of `@plexus-ms/cli` writes into
// the packed templates and nothing tracked holds, and, for a run from the
// checkout, the version of `@plexus-ms/cli`'s own package.json.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { readTemplate } from './bundled.ts';
import { templatesRoot } from './templatesRoot.ts';
import { sourceVersion, VARIABLES_FILE, writeVersionFiles } from './templateVersion.ts';
import { scratchDir, templatesAt } from './testing/siteRepo.ts';

const scratch = scratchDir('templateVersion');
after(scratch.remove);

const REPO = join(templatesRoot(), '..');
const CLI_VERSION: string = JSON.parse(readFileSync(join(REPO, 'packages', 'cli', 'package.json'), 'utf8')).version;
const variables = (tree: Awaited<ReturnType<typeof readTemplate>>['tree']) =>
  JSON.parse(new TextDecoder().decode(tree.get(VARIABLES_FILE)?.bytes));

test('writeVersionFiles writes the version into every template directory of a root, and nothing else', () => {
  const root = templatesAt(scratch.fresh('root'), {
    basket: { manifest: 'name: basket\n', files: { 'a.txt': 'a' } },
    shelf: { manifest: 'name: shelf\n' },
  });
  writeFileSync(join(root, 'plain'), 'not a template');
  writeVersionFiles(root, '3.2.1');
  for (const name of ['basket', 'shelf'])
    assert.deepEqual(JSON.parse(readFileSync(join(root, name, VARIABLES_FILE), 'utf8')), { _plexus_version: '3.2.1' });
  assert.deepEqual(readdirSync(root).sort(), ['basket', 'plain', 'shelf']);
  writeVersionFiles(root, '3.2.2');
  assert.deepEqual(JSON.parse(readFileSync(join(root, 'basket', VARIABLES_FILE), 'utf8')), {
    _plexus_version: '3.2.2',
  });
});

test('the templates of the checkout carry no variables file: nothing tracked holds the version', () => {
  const tracked = execFileSync('git', ['ls-files', 'templates'], { cwd: REPO, encoding: 'utf8' });
  assert.equal(tracked.split('\n').filter((path) => path.endsWith(VARIABLES_FILE)).length, 0);
  assert.equal(existsSync(join(templatesRoot(), 'repo-turbo', VARIABLES_FILE)), false);
});

test('a run from the checkout reads the templates with the version of the package of plx, in one place', async () => {
  assert.equal(sourceVersion(templatesRoot()), CLI_VERSION);
  for (const name of ['repo-turbo', 'repo-operations', 'updates', 'app-nextjs', 'e2e-playwright'])
    assert.deepEqual(
      variables((await readTemplate(templatesRoot(), name)).tree),
      { _plexus_version: CLI_VERSION },
      name,
    );
});

test('a root that is no checkout has no version of its own, and a template that carries its file keeps it', async () => {
  const copy = scratch.fresh('copy');
  cpSync(templatesRoot(), copy, { recursive: true });
  assert.equal(sourceVersion(copy), undefined);
  assert.equal((await readTemplate(copy, 'updates')).tree.has(VARIABLES_FILE), false, 'no file, none made up');
  writeVersionFiles(copy, '9.9.9');
  assert.deepEqual(variables((await readTemplate(copy, 'updates')).tree), { _plexus_version: '9.9.9' });
});
