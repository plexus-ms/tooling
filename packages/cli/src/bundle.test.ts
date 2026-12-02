import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { readTree, type Tree } from '@plexus-ms/cli-template';
import { templatesRoot } from '@plexus-ms/lib';

// The build runs into a scratch copy of the package, its package.json and a
// dist the build makes there, never into the package's own dist, which a
// `turbo run build` may be writing at the same time. What the scratch copy
// publishes is what the package publishes: `files` names `dist` alone.
const PACKAGE = join(import.meta.dirname, '..');
const TEMPLATES = join(PACKAGE, '..', '..', 'templates');

/** A tree as comparable data: each path's bytes, as base64, and its executable bit. */
const flat = (tree: Tree) =>
  Object.fromEntries(
    [...tree].map(([path, { bytes, mode }]) => [
      path,
      `${mode & 0o100 ? 'x' : '-'} ${Buffer.from(bytes).toString('base64')}`,
    ]),
  );

/** The version the scratch copy of the package has, which the build writes into the templates: the package's own is not it. */
const BUILT_AS = '9.8.7';

let scratch = '';
let changed = '';
before(() => {
  scratch = mkdtempSync(join(tmpdir(), 'cli-bundle-'));
  const manifest = JSON.parse(readFileSync(join(PACKAGE, 'package.json'), 'utf8'));
  writeFileSync(join(scratch, 'package.json'), JSON.stringify({ ...manifest, version: BUILT_AS }));
  execFileSync(process.execPath, ['build.js', join(scratch, 'dist')], { cwd: PACKAGE });
  changed = execFileSync('git', ['status', '--porcelain', '--ignored', '--', TEMPLATES], { encoding: 'utf8' });
});
after(() => rmSync(scratch, { recursive: true, force: true }));

test('the build puts the templates beside the bundle, where templatesRoot finds them', async () => {
  const root = templatesRoot(pathToFileURL(join(scratch, 'dist', 'plx.js')).href);
  assert.equal(root, join(scratch, 'dist', 'templates'));
  const bundled = flat(await readTree(root));
  assert.ok(Object.keys(bundled).includes('repo-turbo/template.yml'));
  const variables = Object.fromEntries(
    templateNames().map((name) => [
      `${name}/variables.json`,
      flat(
        new Map([
          ['v', { bytes: Buffer.from(`${JSON.stringify({ _plexus_version: BUILT_AS }, null, 2)}\n`), mode: 0o100644 }],
        ]),
      ).v,
    ]),
  );
  assert.deepEqual(bundled, { ...flat(await readTree(TEMPLATES)), ...variables });
});

/** The names of the templates of the checkout. */
const templateNames = () =>
  readdirSync(TEMPLATES, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name);

test('the build writes the version of the package into the packed templates and nothing into the checkout', () => {
  assert.equal(changed, '', 'git status of templates/ is clean, ignored files included');
  for (const name of templateNames())
    assert.deepEqual(JSON.parse(readFileSync(join(scratch, 'dist', 'templates', name, 'variables.json'), 'utf8')), {
      _plexus_version: BUILT_AS,
    });
});

test('the tarball holds the variables file of every template, with the version of package.json', () => {
  const tarball = JSON.parse(
    execFileSync('npm', ['pack', '--json', '--ignore-scripts', '--pack-destination', scratch], {
      cwd: scratch,
      encoding: 'utf8',
    }),
  )[0].filename;
  for (const name of templateNames()) {
    const text = execFileSync(
      'tar',
      ['-xOzf', join(scratch, tarball), `package/dist/templates/${name}/variables.json`],
      {
        encoding: 'utf8',
      },
    );
    assert.deepEqual(JSON.parse(text), { _plexus_version: BUILT_AS }, name);
  }
});

test('the package holds every file of the templates, which npm leaves out for some names', async () => {
  const packed: string[] = JSON.parse(
    execFileSync('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], { cwd: scratch, encoding: 'utf8' }),
  )[0].files.map((file: { path: string }) => file.path);
  const missing = Object.keys(flat(await readTree(TEMPLATES)))
    .map((path) => `dist/templates/${path}`)
    .filter((path) => !packed.includes(path));
  assert.deepEqual(missing, []);
});
