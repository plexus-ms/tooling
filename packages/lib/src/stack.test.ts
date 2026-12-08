import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parse } from 'yaml';
import { generatedFrom, pathsOf, renderBundled, textOf } from './testing/bundled.ts';

/** The environments of the enclosing repo, which the root marker declares: none of them named as a tool would know it. */
const DECLARED = { qa: { promotes_from: 'main', auto_promote: true }, live: { promotes_from: 'qa' } };

const render = (answers: Record<string, unknown> = {}) =>
  renderBundled(['stack'], { tenant: 'acme', apps: 'shop', environments: DECLARED, ...answers });

/** The services of the rendered compose file. */
const servicesOf = async (answers: Record<string, unknown> = {}) => {
  const result = await render(answers);
  assert.deepEqual(result.errors, []);
  return parse(textOf(result, 'compose.yaml')).services as Record<string, Record<string, unknown>>;
};

const TAGGED = (app: string) => `ghcr.io/acme/${app}:\${PLEXUS_TAG:?set by the deploy}`;
const LOOPBACK = '127.0.0.1:${PLEXUS_LOOPBACK_PORT:?set by the platform playbook}:3000';

test('a stack is its compose file, its marker and a file for each environment the repo declares, all its own from birth, with nothing run at birth', async () => {
  const result = await render();
  assert.deepEqual(result.errors, []);
  assert.deepEqual(pathsOf(result), ['PLEXUS.md', 'compose.yaml', 'live.yaml', 'qa.yaml']);
  // The compose file and the marker are never re-synced; an environment's file is written at a birth alone, so that an
  // update adds none to a stack that was born before the template had it.
  for (const [path, origin] of result.files)
    assert.equal(origin.policy, path.endsWith('.yaml') && path !== 'compose.yaml' ? 'birth-only' : 'born-once', path);
  assert.deepEqual(result.birth, []);
});

test('a stack of a repo that declares no environment, or whose declaration is invalid, is born with no environment file', async () => {
  for (const environments of [{}, undefined, { qa: { promotes_from: 'nowhere' } }]) {
    const result = await render({ environments });
    assert.deepEqual(result.errors, []);
    assert.deepEqual(pathsOf(result), ['PLEXUS.md', 'compose.yaml'], JSON.stringify(environments));
  }
});

test('the profile is stateless unless the stack says stateful, and the apps are kept in no answer', async () => {
  assert.deepEqual((await render()).answers, { profile: 'stateless' });
  assert.deepEqual((await render({ profile: 'stateful' })).answers, { profile: 'stateful' });
  for (const profile of ['stateless-stack', 'both'])
    assert.equal((await render({ profile })).errors[0]?.question, 'profile', profile);
});

test('the tenant is a read, which the stack cannot be rendered without', async () => {
  const result = await renderBundled(['stack'], { apps: 'shop' });
  assert.ok(result.errors.some((e) => e.template === 'stack' && /tenant/.test(e.message)));
});

test("an app's service runs its image under the deploy's tag, loads both env files, carries the tenant label and a healthcheck", async () => {
  const { shop } = await servicesOf();
  assert.equal(shop?.image, TAGGED('shop'));
  assert.deepEqual(shop?.env_file, [{ path: '.env' }, { path: '.env.secret', required: false }]);
  assert.deepEqual(shop?.labels, { 'plexus.tenant': 'acme' });
  assert.deepEqual(shop?.ports, [LOOPBACK]);
  const healthcheck = shop?.healthcheck as Record<string, unknown>;
  assert.deepEqual((healthcheck.test as string[]).slice(0, 2), ['CMD', 'node']);
  assert.equal(healthcheck.start_interval, '1s');
});

test('a stateless stack has no migrate service; a stateful one runs it on the first app’s image, under its profile alone', async () => {
  assert.deepEqual(Object.keys(await servicesOf()), ['shop']);
  const stateful = await servicesOf({ profile: 'stateful', apps: 'shop,admin' });
  assert.deepEqual(Object.keys(stateful), ['shop', 'admin', 'migrate']);
  assert.equal(stateful.migrate?.image, TAGGED('shop'));
  assert.deepEqual(stateful.migrate?.profiles, ['migrate']);
  assert.deepEqual(stateful.migrate?.labels, { 'plexus.tenant': 'acme' });
  assert.equal(stateful.migrate?.healthcheck, undefined);
  assert.match(textOf(await render({ profile: 'stateful' }), 'compose.yaml'), /named volume/);
});

test('of several apps each gets a service of its own, and the first alone publishes the loopback port', async () => {
  const services = await servicesOf({ apps: ' shop , admin,api ' });
  assert.deepEqual(Object.keys(services), ['shop', 'admin', 'api']);
  assert.deepEqual(services.shop?.ports, [LOOPBACK]);
  for (const app of ['admin', 'api']) {
    assert.equal(services[app]?.image, TAGGED(app));
    assert.equal(services[app]?.ports, undefined, app);
    assert.ok(services[app]?.healthcheck, app);
  }
});

test('a stack of no app, software the tenant does not build, starts with no service, also when stateful', async () => {
  for (const profile of ['stateless', 'stateful']) {
    const result = await renderBundled(['stack'], { tenant: 'acme', profile });
    assert.deepEqual(result.errors, [], profile);
    assert.deepEqual(parse(textOf(result, 'compose.yaml')).services, {}, profile);
  }
});

test('the images are under ghcr.io/<tenant> unless the stack is born with the prefix its pipeline pushes to, kept in no answer', async () => {
  const prefix = 'ghcr.io/acme-forge';
  const result = await render({ profile: 'stateful', image_prefix: prefix });
  assert.deepEqual(result.answers, { profile: 'stateful' });
  const { shop, migrate } = parse(textOf(result, 'compose.yaml')).services;
  assert.equal(shop.image, `${prefix}/shop:\${PLEXUS_TAG:?set by the deploy}`);
  assert.equal(migrate.image, shop.image);
  const head = textOf(result, 'compose.yaml').split('\n').slice(0, 2).join(' ');
  assert.match(head, /under ghcr\.io\/acme-forge,/);
  assert.match(head, /where the repo's pipeline pushes/);
  assert.match(head, /organisation that owns the repo/);
});

test('an image prefix is a registry and a path below it, in lowercase', async () => {
  for (const image_prefix of ['ghcr.io/acme', 'registry.example.com:5000/acme/shop', 'ghcr.io/acme_forge.2'])
    assert.deepEqual((await render({ image_prefix })).errors, [], image_prefix);
  for (const image_prefix of [
    '',
    'ghcr.io',
    'ghcr.io/acme/',
    '/acme',
    'ghcr.io/Acme',
    'ghcr.io/ac me',
    'ghcr.io//acme',
  ]) {
    const { errors } = await render({ image_prefix });
    assert.deepEqual(
      errors.map((e) => e.question),
      ['image_prefix'],
      image_prefix,
    );
  }
});

test('an app is named as its directory under apps/ may be, once', async () => {
  for (const apps of ['shop', 'shop-2,web.app,a_b', '0shop'])
    assert.deepEqual((await render({ apps })).errors, [], apps);
  for (const apps of ['Shop', '-shop', 'shop-', 'shop,', 'sh op', 'shop/web', 'shop,shop', 'shop,,admin']) {
    const { errors } = await render({ apps });
    assert.deepEqual(
      errors.map((e) => e.question),
      ['apps'],
      apps,
    );
  }
});

test('the compose file and the environment files say they were generated once and are the stack’s own', async () => {
  const lines = generatedFrom(await render());
  assert.deepEqual(
    lines.map(([path]) => path),
    ['compose.yaml', 'live.yaml', 'qa.yaml'],
  );
  for (const [, line] of lines) assert.match(line, /^# Generated from plexus-ms\/tooling, templates\/stack, once:/);
});

/** An environment's file as the template renders it, parsed. */
const environmentOf = async (name: string, answers: Record<string, unknown> = {}) =>
  parse(textOf(await render(answers), `${name}.yaml`)) as Record<string, unknown>;

test('an environment file names the four keys: the host to replace, a hostname for the first app in that environment, no values and no secrets yet', async () => {
  for (const [name, hostname] of [
    ['live', 'shop.live.example.com'],
    ['qa', 'shop.qa.example.com'],
  ] as const)
    assert.deepEqual(await environmentOf(name), { host: 'host.example.com', hostname, env: {}, secrets: {} }, name);
  // The first of several apps publishes the port, so it names the stack's hostname.
  assert.equal((await environmentOf('qa', { apps: 'admin,shop' })).hostname, 'admin.qa.example.com');
});

test('each environment file says which environment it is, by the name the repo declares', async () => {
  const result = await render();
  for (const name of ['live', 'qa'])
    assert.match(
      textOf(result, `${name}.yaml`),
      new RegExp(`^# Generated .*: the environment \`${name}\` of this stack`, 'm'),
    );
});

test('a stack of no app has no hostname to name, for it has no port: its environment files hold the host alone', async () => {
  const result = await renderBundled(['stack'], { tenant: 'acme', environments: DECLARED });
  for (const name of ['live', 'qa'])
    assert.deepEqual(parse(textOf(result, `${name}.yaml`)), { host: 'host.example.com', env: {}, secrets: {} }, name);
});

test('the marker says where an environment’s host, hostname, values and secrets go, and that a new environment is a new file written by hand', async () => {
  const marker = textOf(await render(), 'PLEXUS.md');
  assert.match(marker, /`<environment>\.yaml`/);
  assert.match(marker, /written by hand/);
  assert.doesNotMatch(marker, /production|staging/);
  assert.match(marker, /`host`/);
  assert.match(marker, /`op:\/\/`/);
});

test('the marker has no frontmatter, which plx writes, and says how an app joins and how a second stack comes', async () => {
  const marker = textOf(await render({ profile: 'stateful' }), 'PLEXUS.md');
  assert.ok(!marker.startsWith('---'));
  assert.match(marker, /<registry>\/<owner>\/<app>:\$\{PLEXUS_TAG:\?set by the deploy\}/);
  assert.match(marker, /plx new stacks\/<stack> stack -a apps=<app>/);
  assert.match(marker, /`migrates: true`/);
  assert.doesNotMatch(textOf(await render(), 'PLEXUS.md'), /migrates/);
});

test('the marker of a stack born with no app of the repo says it starts with services: {}, which plx doctor reports until its services are written', async () => {
  const empty = textOf(await renderBundled(['stack'], { tenant: 'acme' }), 'PLEXUS.md');
  assert.match(empty, /`services: \{\}`.*`plx doctor`/);
  assert.doesNotMatch(textOf(await render(), 'PLEXUS.md'), /services: \{\}/);
});
