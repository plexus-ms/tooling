// A checkout as plan and publish read it, for the tests: an app repo with three
// apps, website and my-app from app-nextjs and solver with a Dockerfile of its
// own, and an E2E suite for website alone. Not shipped (excluded in tsconfig).
import type { Tree } from './fakeIo.ts';

/** The lockfile of pnpm 11 and later: the package manager's document, then the workspace's. */
export const LOCKFILE = [
  '---',
  "lockfileVersion: '9.0'",
  'importers:',
  '  .:',
  '    packageManagerDependencies:',
  '      pnpm:',
  '        specifier: 12.21.0',
  '        version: 12.21.0',
  '---',
  "lockfileVersion: '9.0'",
  'importers:',
  '  .:',
  '    devDependencies:',
  '      turbo:',
  '        specifier: ^2.9.0',
  '        version: 2.11.13',
  '  apps/site:',
  '    dependencies:',
  '      next:',
  '        specifier: ^16',
  '        version: 16.4.6',
  '',
].join('\n');

/** An app's directory: its package.json and the marker `plx new` writes, with the templates it lists. */
export const app = (name: string, templates: string[]): Tree => ({
  'package.json': JSON.stringify({ name }),
  'PLEXUS.md': `---\ntemplates: [${templates.join(', ')}]\nname: '${name}'\nprofile: stateless\n---\n`,
});

/** A suite at e2e/<dir>, the package the template e2e-playwright renders. */
export const suite = (of: string): Tree => ({
  'package.json': JSON.stringify({
    name: `${of}-e2e`,
    scripts: { e2e: 'playwright test' },
    devDependencies: { [of]: 'workspace:*', '@playwright/test': '^1.65.1' },
  }),
});

/** A checkout with three apps: website and my-app from app-nextjs, solver with a Dockerfile of its own; a suite for website only. */
export const REPO: Tree = {
  repo: {
    'package.json': JSON.stringify({ devDependencies: { turbo: '^2.9.0' } }),
    'pnpm-lock.yaml': LOCKFILE,
    apps: {
      website: app('@acme/website', ['app-nextjs']),
      'my-app': app('@acme/my-app', ['app-nextjs']),
      solver: app('@acme/solver', []),
    },
    e2e: { website: suite('@acme/website'), tools: { 'package.json': JSON.stringify({ name: 'tools' }) } },
  },
};
