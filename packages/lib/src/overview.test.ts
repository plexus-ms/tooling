import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Context } from './context.ts';
import { overview } from './overview.ts';
import { fakeIo, type Tree } from './testing/fakeIo.ts';

const marker = (frontmatter = '') => `---\n${frontmatter}\n---\n\n- A unit.\n`;
const answers = (src: string) => `_commit: 0.62.0\n_src_path: ${src}\ntenant: plexus\n`;

const workspace: Tree = {
  tenant: {
    web: {
      '.git': {},
      'PLEXUS.md': marker('version: 0.64.0\ntemplates: [repo-turbo]\ntenant: plexus'),
      'mise.toml': '[tools]\n"npm:@plexus-ms/cli" = { version = "0.63.0", allow_low_downloads = true }\n',
      node_modules: { junk: { '.git': {} } },
      apps: {
        website: {
          'PLEXUS.md': marker('templates: [app-nextjs]\nprofile: stateless'),
        },
      },
      docs: { 'readme.md': 'x' },
    },
  },
  old: { '.git': {}, 'PLEXUS.md': marker(), '.copier-answers.yml': answers('gh:plexus-ms/template-repo-turbo') },
  broken: { 'PLEXUS.md': 'no frontmatter here' },
  empty: {},
};

const gitOf = (cwd: string, args: string[]): string | undefined => {
  const a = args.join(' ');
  if (cwd === '/ws/tenant/web') {
    if (a === 'symbolic-ref --short -q HEAD') return 'develop\n';
    if (a === 'status --porcelain') return ' M x\n';
    if (a === 'remote get-url origin') return 'git@github.com:plexus-ms-tenant/web.git\n';
    if (a === 'symbolic-ref --short -q refs/remotes/origin/HEAD') return 'origin/main\n';
    if (a === 'describe --tags --abbrev=0 origin/main') return undefined;
  }
  if (cwd === '/ws/old') {
    if (a === 'symbolic-ref --short -q HEAD') return 'main\n';
    if (a === 'status --porcelain') return '';
    if (a === 'remote get-url origin') return 'https://github.com/acme/old\n';
    if (a === 'symbolic-ref --short -q refs/remotes/origin/HEAD') return 'origin/main\n';
    if (a === 'describe --tags --abbrev=0 origin/main') return '0.62.0\n';
  }
  return undefined;
};

test('overview maps the facets of a workspace and prunes what carries none', async () => {
  const ctx = new Context({}, fakeIo({ ws: workspace }, gitOf));
  const tree = await overview(ctx, '/ws');
  assert.equal(tree.name, 'ws');
  assert.deepEqual(
    tree.children.map((c) => c.name),
    ['broken', 'old', 'tenant'],
  );
  const [broken, old, tenant] = tree.children;
  assert.match(broken?.problems?.[0] ?? '', /PLEXUS.md: no frontmatter/);
  assert.deepEqual(old?.git, { branch: 'main', dirty: false, tag: '0.62.0', remote: 'gh:acme/old' });
  assert.equal(old?.uncrossed, true, 'a repo that tracks an answers file at its root has not crossed over');

  const web = tenant?.children[0];
  assert.equal(web?.name, 'web');
  assert.deepEqual(web?.git, { branch: 'develop', dirty: true, remote: 'gh:plexus-ms-tenant/web' });
  assert.deepEqual(web?.declaration, { deviations: [], body: '\n- A unit.\n' });
  assert.equal(web?.uncrossed, undefined);
  assert.equal(web?.config?.version, '0.64.0', 'the version it is on, from its root marker');
  assert.deepEqual(web?.config?.templates, ['repo-turbo'], 'its templates, from the markers');
  assert.deepEqual(web?.config?.answers, { tenant: 'plexus' });
  assert.deepEqual(
    web?.children.map((c) => c.name),
    ['apps'],
  );
  assert.equal(web?.pin, '0.63.0', 'the plx pin of its mise.toml');
  assert.deepEqual(web?.children[0]?.children[0]?.config?.templates, ['app-nextjs']);
  assert.equal(web?.children[0]?.children[0]?.declaration?.profile, 'stateless');
  assert.equal(web?.children[0]?.children[0]?.pin, undefined, 'an app pins nothing');
});

test('overview --sync fetches every repo and counts the drift from its upstream', async () => {
  const fetched: string[] = [];
  const synced = (cwd: string, args: string[]): string | undefined => {
    const a = args.join(' ');
    if (a === 'fetch --all --quiet') {
      fetched.push(cwd);
      return cwd === '/ws/tenant/web' ? undefined : '';
    }
    if (a === 'rev-list --left-right --count HEAD...@{upstream}') return cwd === '/ws/old' ? '1\t3\n' : undefined;
    return gitOf(cwd, args);
  };
  const ctx = new Context({}, fakeIo({ ws: workspace }, synced));
  const tree = await overview(ctx, '/ws', { fetch: true });
  assert.deepEqual(fetched.sort(), ['/ws/old', '/ws/tenant/web']);
  const [, old, tenant] = tree.children;
  assert.equal(old?.git?.ahead, 1);
  assert.equal(old?.git?.behind, 3);
  const web = tenant?.children[0];
  assert.equal(web?.git?.behind, undefined);
  assert.match(web?.problems?.[0] ?? '', /^git fetch: /);
});

test('overview without --sync fetches nothing', async () => {
  const ctx = new Context(
    {},
    fakeIo({ ws: workspace }, (cwd, args) => {
      assert.notEqual(args[0], 'fetch');
      return gitOf(cwd, args);
    }),
  );
  const tree = await overview(ctx, '/ws');
  assert.equal(tree.children[1]?.git?.behind, undefined);
});
