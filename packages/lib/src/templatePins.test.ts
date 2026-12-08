import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import type { RenderResult } from '@plexus-ms/cli-template';
import { templatesRoot } from './templatesRoot.ts';
import { pathsOf, renderBundled, textOf } from './testing/bundled.ts';

const [FROM, TO] = ['7.7.7', '8.8.8'];

/** Every shape of repo the templates render, by the templates and answers that make it. */
/** An environment that promotes itself from main, so that a repo has every workflow it can have. */
const environments = { live: { promotes_from: 'main', auto_promote: true } };

const SHAPES: Record<string, [names: string[], answers: Record<string, unknown>]> = {
  'an app repo': [['repo-turbo', 'updates'], { tenant: 'acme', environments }],
  'an app repo on its own slots': [['repo-turbo', 'updates'], { tenant: 'acme', ci_strategy: 'byom', environments }],
  'an app repo that declares no environment': [['repo-turbo', 'updates'], { tenant: 'acme' }],
  'a package repo': [['repo-turbo', 'updates'], { tenant: 'acme', publishes_packages: true }],
  'an operations repo': [['repo-operations', 'updates'], { tenant: 'acme', environments }],
  'an operations repo with runners of its own': [
    ['repo-operations', 'updates'],
    { tenant: 'acme', ci_strategy: 'byom', environments },
  ],
};

/** The lines of every rendered file at the two versions that differ, by path. */
const differing = (from: RenderResult, to: RenderResult): Map<string, [string, string][]> => {
  const found = new Map<string, [string, string][]>();
  for (const path of pathsOf(from)) {
    const [a, b] = [textOf(from, path).split('\n'), textOf(to, path).split('\n')];
    assert.equal(a.length, b.length, `${path} keeps its lines`);
    const lines = a.flatMap((line, i): [string, string][] => (line === b[i] ? [] : [[line, b[i] ?? '']]));
    if (lines.length > 0) found.set(path, lines);
  }
  return found;
};

for (const [shape, [names, answers]] of Object.entries(SHAPES))
  test(`${shape}: a render at another version differs in the pinned lines only, each of which holds the version`, async () => {
    const [from, to] = [await renderBundled(names, answers, FROM), await renderBundled(names, answers, TO)];
    assert.deepEqual(from.errors, []);
    assert.deepEqual(to.errors, []);
    assert.deepEqual(pathsOf(from), pathsOf(to));
    const changed = differing(from, to);
    assert.ok(changed.size > 0, 'something is pinned');
    for (const [path, lines] of changed)
      for (const [was, is] of lines) {
        assert.ok(was.includes(FROM) && !was.includes(TO), `${path}: ${was}`);
        assert.equal(is, was.replaceAll(FROM, TO), path);
      }
  });

test('every template that pins the version is among the shapes: the pins are the plx and plx-ci tools, the collections and the reusable workflows', async () => {
  const pinned = new Set<string>();
  for (const [names, answers] of Object.values(SHAPES))
    for (const path of differing(
      await renderBundled(names, answers, FROM),
      await renderBundled(names, answers, TO),
    ).keys())
      pinned.add(path);
  assert.deepEqual(
    [...pinned].sort(),
    [
      'ci/main.tf',
      '.github/workflows/deploy.yml',
      '.github/workflows/on_push.yml',
      'mise.toml',
      'requirements.yml',
    ].sort(),
  );
});

/** The lines that pin the Plexus version in a text: a tool of the mise tools, a reusable workflow of tooling, a collection of tooling. */
const pinnedLines = (text: string): string[] => {
  const lines = text.split('\n');
  return lines.filter(
    (line, i) =>
      /"npm:@plexus-ms\/cli(-ci)?"\s*=/.test(line) ||
      /plexus-ms\/tooling\/\.github\/workflows\/[\w.-]+@/.test(line) ||
      /plexus-ms\/tooling\.git\/\/terraform\/[\w-]+\?ref=|^\s*plexus_version\s+=/.test(line) ||
      (/^\s*version:/.test(line) &&
        lines
          .slice(0, i)
          .reverse()
          .find((l) => /^\s*- name:/.test(l))
          ?.includes('tooling.git')),
  );
};

for (const [shape, [names, answers]] of Object.entries(SHAPES))
  test(`${shape}: every line that pins a tool, a collection or a reusable workflow holds the version, and so moves with it`, async () => {
    for (const version of [FROM, TO]) {
      const result = await renderBundled(names, answers, version);
      for (const path of pathsOf(result))
        for (const line of pinnedLines(textOf(result, path)))
          assert.ok(line.includes(version) && !line.includes(version === FROM ? TO : FROM), `${path}: ${line}`);
    }
  });

test('no file of a template holds a version literal where a pin or a ref stands', () => {
  const root = templatesRoot();
  const files = readdirSync(root, { recursive: true, withFileTypes: true }).filter((e) => e.isFile());
  const literal: string[] = [];
  for (const entry of files) {
    const path = join(entry.parentPath, entry.name);
    for (const line of pinnedLines(readFileSync(path, 'utf8')))
      if (!line.includes('_plexus_version')) literal.push(`${path.slice(root.length + 1)}: ${line.trim()}`);
  }
  assert.deepEqual(literal, []);
});
