import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import { Context } from '@plexus-ms/lib';
import { REPO } from '../testing/checkout.ts';
import { fakeIo, notThere, type Tree } from '../testing/fakeIo.ts';
import { publish } from './publish.ts';

const SHA = 'deadbeef';
const KEY = 'the-apps-key';

/** A command a publish ran: its name, arguments, directory, and the environment it was given beyond the process's. */
interface Call {
  command: string;
  args: string[];
  cwd: string;
  env?: NodeJS.ProcessEnv;
}

/**
 * The checkout of REPO with the build outputs `outputs` (app → the BUILD_ID a
 * restore leaves), and a forge registry holding `holds`; every command is
 * recorded. `docker buildx build` writes the digest to its metadata file, as
 * BuildKit does; `docker buildx inspect` finds no builder unless `builders`
 * names it.
 */
function world(options: { holds?: string[]; outputs?: Record<string, string>; builders?: string[] } = {}) {
  const tree = structuredClone(REPO);
  const calls: Call[] = [];
  const record =
    (command: string, answer: (args: string[]) => string | undefined = () => '') =>
    (cwd: string, args: string[], _input?: string, env?: NodeJS.ProcessEnv) => {
      calls.push({ command, args, cwd, ...(env ? { env } : {}) });
      return answer(args);
    };
  const put = (path: string, content: string) => {
    const parts = path.split('/').filter(Boolean);
    const name = parts.pop() ?? '';
    let node = tree;
    for (const part of parts) {
      node[part] ??= {};
      node = node[part] as Tree;
    }
    node[name] = content;
  };
  const io = fakeIo(tree, undefined, {
    crane: record('crane', (args) =>
      args[0] !== 'digest' ? '' : (options.holds ?? []).includes(args[1] ?? '') ? 'sha256:there' : notThere('crane'),
    ),
    mise: record('mise', (args) => {
      // `mise run build <app>`: the restore leaves the output and its BUILD_ID.
      const app = args[2] ?? '';
      const id = options.outputs?.[app];
      if (id !== undefined) put(`/repo/apps/${app}/.next/standalone/apps/${app}/.next/BUILD_ID`, id);
      return '';
    }),
    docker: record('docker', (args) => {
      if (args[1] === 'inspect') return (options.builders ?? []).includes(args[2] ?? '') ? '' : undefined;
      const metadata = args[args.indexOf('--metadata-file') + 1];
      if (args[1] === 'build' && metadata) put(metadata, JSON.stringify({ 'containerimage.digest': 'sha256:built' }));
      return '';
    }),
    npx: record('npx'),
    rm: record('rm'),
    cp: record('cp'),
    mkdir: record('mkdir'),
  });
  return { ctx: new Context({}, io), calls };
}

const options = {
  hash: '0f2a',
  sha: SHA,
  prefix: 'ghcr.io/Acme',
  dir: '/repo',
  encryptionKey: KEY,
};

const buildOf = (calls: Call[]) => calls.find((c) => c.command === 'docker' && c.args[1] === 'build');

test('an image the forge’s registry holds gets the commit’s tag, and nothing is built or restored', async () => {
  const { ctx, calls } = world({ holds: ['ghcr.io/acme/website:build-0f2a'] });
  const result = await publish(ctx, { ...options, app: 'website', context: 'output' });
  assert.deepEqual(result, {
    app: 'website',
    image: 'ghcr.io/acme/website',
    built: false,
    tags: ['build-0f2a', SHA],
  });
  assert.deepEqual(
    calls.map((c) => [c.command, ...c.args]),
    [
      ['crane', 'digest', 'ghcr.io/acme/website:build-0f2a'],
      ['crane', 'tag', 'ghcr.io/acme/website:build-0f2a', SHA],
    ],
  );
});

test('a missing image of an app from app-nextjs: a fresh restore of its output through the verb, copied into the image', async () => {
  const { ctx, calls } = world({ outputs: { website: '0f2a' } });
  const result = await publish(ctx, { ...options, app: 'website', context: 'output' });
  assert.equal(result.built, true);
  assert.equal(result.digest, 'sha256:built');
  assert.deepEqual(result.tags, ['build-0f2a', SHA]);
  // The output is removed, restored by the verb, then built from; the scratch directory of the build goes after it.
  const order = calls.filter((c) => c.command !== 'crane').map((c) => `${c.command} ${c.args.join(' ')}`);
  const at = (line: RegExp) => order.findIndex((o) => line.test(o));
  assert.ok(at(/^rm -rf \/repo\/apps\/website\/\.next\/standalone$/) === 0, order.join('\n'));
  assert.ok(at(/^mise run build website$/) === 1, order.join('\n'));
  assert.ok(at(/^docker buildx build /) > 1, order.join('\n'));
  assert.ok(order.at(-1)?.startsWith(`rm -rf ${tmpdir()}/plx-ci-build-`), order.at(-1));
  // The repo's own verb, in the checkout, with the key a build that misses the cache needs.
  const restore = calls.find((c) => c.command === 'mise');
  assert.deepEqual(restore?.args, ['run', 'build', 'website']);
  assert.equal(restore?.cwd, '/repo');
  assert.equal(restore?.env?.NEXT_SERVER_ACTIONS_ENCRYPTION_KEY, KEY);
  const build = buildOf(calls);
  assert.deepEqual(build?.args.slice(0, 7), [
    'buildx',
    'build',
    '/repo/apps/website/.next/standalone',
    '--file',
    '/repo/apps/website/docker/Dockerfile',
    '--platform',
    'linux/amd64',
  ]);
  const args = build?.args.join(' ') ?? '';
  assert.match(args, /--build-arg APP=website/);
  assert.match(args, /--tag ghcr\.io\/acme\/website:build-0f2a --tag ghcr\.io\/acme\/website:deadbeef/);
  // No rewrite-timestamp: the runner's Docker of the forge refuses it beside the unpack of its image store.
  assert.match(args, /--output type=image,push=true,oci-mediatypes=true /);
  assert.doesNotMatch(args, /rewrite-timestamp/);
  assert.match(args, /--provenance=false --sbom=false/);
  // No layer cache, no key and no package token: the build output holds what the image runs.
  assert.doesNotMatch(args, /--cache-from|--cache-to|:cache|--secret|BUILD_HASH/);
  // Without BUILDKIT_HOST, as under github, the runner's own Docker builds: no builder is made.
  assert.doesNotMatch(args, /--builder/);
  assert.ok(!calls.some((c) => c.command === 'docker' && c.args[1] === 'create'));
  assert.equal(build?.env?.SOURCE_DATE_EPOCH, '0');
});

test('with BUILDKIT_HOST, as a slot of a runner host has it, the image is built by that BuildKit service', async () => {
  const { ctx, calls } = world({ outputs: { website: '0f2a' } });
  await publish(ctx, { ...options, app: 'website', context: 'output', buildkit: 'tcp://127.0.0.1:4321' });
  assert.deepEqual(
    calls.filter((c) => c.command === 'docker' && c.args[1] !== 'build').map((c) => c.args),
    [
      ['buildx', 'inspect', 'plexus-buildkit'],
      ['buildx', 'create', '--name', 'plexus-buildkit', '--driver', 'remote', 'tcp://127.0.0.1:4321'],
    ],
  );
  assert.match(buildOf(calls)?.args.join(' ') ?? '', /--builder plexus-buildkit/);
  // A builder of the name made by an earlier publish on the machine is used as it is.
  const again = world({ outputs: { website: '0f2a' }, builders: ['plexus-buildkit'] });
  await publish(again.ctx, { ...options, app: 'website', context: 'output', buildkit: 'tcp://127.0.0.1:4321' });
  assert.ok(!again.calls.some((c) => c.args[1] === 'create'));
});

test('publish builds from the context the plan gave it and reads no marker', async () => {
  // website's marker lists app-nextjs; told `pruned`, publish prunes.
  const { ctx, calls } = world();
  await publish(ctx, { ...options, app: 'website', context: 'pruned' });
  assert.ok(calls.some((c) => c.command === 'npx' && c.args.includes('prune')));
  assert.ok(!calls.some((c) => c.command === 'mise'));
});

test('an output whose BUILD_ID is not the plan’s hash is not published under it', async () => {
  const { ctx, calls } = world({ outputs: { website: '9999' } });
  await assert.rejects(
    publish(ctx, { ...options, app: 'website', context: 'output' }),
    /apps\/website\/\.next\/standalone holds the build 9999, not 0f2a/,
  );
  assert.equal(buildOf(calls), undefined);
});

test('an output without BUILD_ID under apps/<app> is not published: the Dockerfile would start nothing', async () => {
  const { ctx, calls } = world({ outputs: {} });
  await assert.rejects(
    publish(ctx, { ...options, app: 'website', context: 'output' }),
    /no apps\/website\/\.next\/BUILD_ID/,
  );
  assert.equal(buildOf(calls), undefined);
});

test('a missing image of an app with a Dockerfile of its own is built from its pruned context, by the lockfile’s Turbo', async () => {
  const { ctx, calls } = world();
  const result = await publish(ctx, {
    ...options,
    app: 'solver',
    hash: '9e1d',
    context: 'pruned',
    npmrc: '/run/npmrc',
  });
  assert.equal(result.built, true);
  assert.ok(!calls.some((c) => c.command === 'mise'), 'no restore of a build output');
  const prune = calls.find((c) => c.command === 'npx');
  assert.deepEqual(prune?.args.slice(0, 5), ['--yes', 'turbo@2.11.13', 'prune', '@acme/solver', '--docker']);
  const out = prune?.args.at(-1) ?? '';
  const build = buildOf(calls);
  assert.equal(build?.args[2], `${out}/full`);
  assert.deepEqual(build?.args.slice(3, 5), ['--file', `${out}/full/apps/solver/docker/Dockerfile`]);
  const args = build?.args.join(' ') ?? '';
  assert.match(args, /--build-arg APP=solver --build-arg BUILD_HASH=9e1d/);
  assert.match(args, /--secret id=next-server-actions-encryption-key,env=NEXT_SERVER_ACTIONS_ENCRYPTION_KEY/);
  assert.match(args, /--secret id=npmrc,src=\/run\/npmrc/);
  assert.match(args, /--tag ghcr\.io\/acme\/solver:build-9e1d --tag ghcr\.io\/acme\/solver:deadbeef/);
  assert.doesNotMatch(args, /--cache-from|--cache-to|:cache/);
  assert.equal(build?.env?.NEXT_SERVER_ACTIONS_ENCRYPTION_KEY, KEY);
  // The key reaches the build as a secret from the environment, never as a build argument or on the command line.
  assert.ok(!build?.args.some((a) => a.includes(KEY)), args);
  assert.deepEqual(
    build?.args.filter((a, i) => build.args[i - 1] === '--build-arg'),
    ['APP=solver', 'BUILD_HASH=9e1d'],
  );
  // The pruned context goes after the build.
  assert.deepEqual(calls.at(-1)?.args, ['-rf', out]);
});

test('a publish that would build refuses without the app’s key; one that only tags needs none', async () => {
  const { ctx, calls } = world({ outputs: { website: '0f2a' } });
  await assert.rejects(
    publish(ctx, { ...options, app: 'website', context: 'output', encryptionKey: '' }),
    /NEXT_SERVER_ACTIONS_ENCRYPTION_KEY is empty/,
  );
  assert.ok(!calls.some((c) => c.command !== 'crane'));
  const there = world({ holds: ['ghcr.io/acme/website:build-0f2a'] });
  assert.equal(
    (await publish(there.ctx, { ...options, app: 'website', context: 'output', encryptionKey: '' })).built,
    false,
  );
});
