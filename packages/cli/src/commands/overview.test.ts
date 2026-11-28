import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Directory } from '@plexus-ms/lib';
import { style } from '../style.ts';
import { renderTree } from './overview.ts';

test('renderTree draws the tree with one annotation per facet, the version from the root marker and the templates from the markers', () => {
  const web: Directory = {
    name: 'web',
    path: '/ws/web',
    gitRoot: true,
    git: { branch: 'develop', dirty: true, remote: 'gh:t/web' },
    declaration: { deviations: [], body: '' },
    config: { version: '0.64.0', templates: ['repo-turbo'], deviations: [], answers: {} },
    pin: '0.63.0',
    apps: ['/ws/web/apps/shop', '/ws/web/apps/site'],
    children: [
      {
        name: 'apps',
        path: '/ws/web/apps',
        children: [
          {
            name: 'shop',
            path: '/ws/web/apps/shop',
            declaration: { profile: 'stateful', deviations: [], body: '' },
            config: { templates: ['app-nextjs'], deviations: [], answers: { profile: 'stateful' } },
            children: [],
          },
          { name: 'site', path: '/ws/web/apps/site', problems: ['PLEXUS.md: no frontmatter'], children: [] },
          { name: 'z', path: '/ws/web/apps/z', symlink: true, children: [] },
        ],
      },
    ],
  };
  const root: Directory = {
    name: 'ws',
    path: '/ws',
    children: [
      web,
      { name: 'locked', path: '/ws/locked', unreadable: 'EACCES', children: [] },
      {
        name: 'old',
        path: '/ws/old',
        gitRoot: true,
        uncrossed: true,
        declaration: { deviations: [], body: '' },
        pin: '0.62.0',
        children: [],
      },
      // Lists no template: nothing to show of them.
      {
        name: 'bare',
        path: '/ws/bare',
        gitRoot: true,
        declaration: { deviations: [], body: '' },
        config: { templates: [], deviations: [], answers: {} },
        children: [],
      },
    ],
  };
  assert.equal(
    renderTree(root, style(false)),
    [
      'ws/',
      '├─ web/ [develop* → gh:t/web] [repo 0.64.0] [templates repo-turbo]',
      '│  └─ apps/',
      '│     ├─ shop/ [app stateful] [templates app-nextjs]',
      // An app without a readable marker is an app all the same, as doctor finds it.
      '│     ├─ site/ [app] [! PLEXUS.md: no frontmatter]',
      '│     └─ z/ [symbolic link, not followed]',
      '├─ locked/ [! cannot be read: EACCES]',
      '├─ old/ [not crossed over, pins plx 0.62.0]',
      '└─ bare/ [repo]',
    ].join('\n'),
  );
});

test('a dirty star does not end the colour of the git facet', () => {
  const dir: Directory = { name: 'r', path: '/r', git: { branch: 'main', dirty: true, tag: '1.0.0' }, children: [] };
  const line = renderTree(dir, style(true));
  const esc = (code: number, text: string) => `\u001b[${code}m${text}\u001b[0m`;
  assert.ok(line.includes(`${esc(32, '[main')}${esc(33, '*')}${esc(32, ' 1.0.0]')}`));
});

test('a synced git facet shows the commits behind and ahead of its upstream', () => {
  const dir = (ahead: number, behind: number): Directory => ({
    name: 'r',
    path: '/r',
    git: { branch: 'main', dirty: true, remote: 'gh:t/r', ahead, behind },
    children: [],
  });
  assert.equal(renderTree(dir(1, 3), style(false)), 'r/ [main* ↓3 ↑1 → gh:t/r]');
  assert.equal(renderTree(dir(0, 0), style(false)), 'r/ [main* → gh:t/r]');
});
