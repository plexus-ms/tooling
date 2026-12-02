// A runner host's two Turbo cache servers (the role plexus.ci.turbo_cache), and
// a newborn app repo that reaches them through repo-turbo's turbow. The runner
// host is a container of Debian with systemd as its init, privileged so that
// systemd and nftables work in it, on two Docker networks of the run's own: one
// stands in for the tenant's overlay, the other for the host's LAN, where the
// S3 stand-in of caches.ts is too. The role runs there as on a runner host: by
// ansible-playbook against localhost, from the collections of this checkout,
// with the firewall after it as the playbook has it, and with the buckets'
// keys in the run's environment.
//
// By default both servers run as units of the template ci-turbo-cache@, on the
// host's loopback alone, each with a token the host generated; their files are
// root's alone, each server runs as a user of its own, and the file a slot is
// handed holds the two addresses and tokens and no bucket key. A second run
// changes nothing and keeps the tokens. No run prints a bucket key or a token,
// at -vvv either. With turbo_cache_overlay the servers listen on every address
// with the fixed tokens of the run's environment, and the firewall admits them
// from the overlay's interface and from no other.
//
// Then a newborn app repo whose answer turbo_cache_host names that host by its
// overlay address. `mise run check` in one clone writes the shared bucket, and
// in a second clone every task replays. In a job of the forge, `mise run build`
// writes the trusted bucket with the trusted token, and without it fails in one
// line; a build after a test in one checkout replays nothing, and the test
// built nothing. With the shared server stopped, check says so in one line and
// runs. No remote-cache setting of the caller's shell, and neither a Turbo
// login nor a linked repo, sends a request anywhere. Needs Docker and the
// network, as the newborns do.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { type Caches, KEY, SECRET, startCaches } from './caches.ts';
import { born, close, freePort, open, put, relock, sh, tryRun } from './helpers.ts';

const WORKSPACE = join(import.meta.dirname, '..');
const SHARED_BUCKET = 'acme-ci-turbo';
const TRUSTED_BUCKET = 'acme-ci-turbo-trusted';
/** The fixed tokens of the host that serves the overlay, as its playbook run's environment holds them. */
const FIXED = { shared: 'a-fixed-shared-token', trusted: 'a-fixed-trusted-token' };
/** A Debian runner host with systemd, and what the role and the firewall run with, so that a run needs no apt. */
const IMAGE = 'plx-newborn-runner-host:trixie';
const DOCKERFILE = `FROM debian:trixie
RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \\
      systemd systemd-sysv dbus ansible-core python3-apt nftables iproute2 ca-certificates curl \\
 && rm -rf /var/lib/apt/lists/*
CMD ["/sbin/init"]
`;
const PLAYBOOK = `- name: The cache servers of a runner host
  hosts: localhost
  connection: local
  gather_facts: false
  roles:
    - plexus.ci.turbo_cache
    - plexus.host.firewall
`;

let here = '';
let caches: Caches | undefined;
const networks: string[] = [];
let host = '';
/** The runner host's address on the overlay and on its LAN, and the overlay's interface there. */
let overlayIp = '';
let lanIp = '';
let overlayIf = '';
/** The S3 stand-in's address on the LAN. */
let s3Lan = '';

/** The address of `container` on `network`. */
const ip = async (container: string, network: string) =>
  (
    await sh(
      'docker',
      ['inspect', '-f', `{{(index .NetworkSettings.Networks "${network}").IPAddress}}`, container],
      here,
    )
  ).trim();

/** A command on the runner host, which must pass; its output. */
const onHost = (...command: string[]) => sh('docker', ['exec', host, ...command], here);

before(async () => {
  here = await open('turbo-cache');
  caches = await startCaches(here, [SHARED_BUCKET, TRUSTED_BUCKET]);
  for (const kind of ['overlay', 'lan']) {
    const name = `plx-newborn-${process.pid}-${kind}`;
    await sh('docker', ['network', 'create', name], here);
    networks.push(name);
  }
  const [overlay = '', lan = ''] = networks;
  await sh('docker', ['network', 'connect', lan, caches.container], here);
  s3Lan = await ip(caches.container, lan);
  put(here, { 'runner-host/Dockerfile': DOCKERFILE, 'play/site.yml': PLAYBOOK });
  await sh('docker', ['build', '-q', '-t', IMAGE, join(here, 'runner-host')], here);
  const started = (
    await sh(
      'docker',
      [
        'run',
        '-d',
        '--rm',
        '--privileged',
        '--cgroupns=private',
        '--tmpfs',
        '/run',
        '--tmpfs',
        '/run/lock',
        '--cpus',
        '4',
        '--memory',
        '4g',
        '--pids-limit',
        '2000',
        '--network',
        overlay,
        '-v',
        `${join(WORKSPACE, 'ansible')}:/collections/ansible_collections/plexus:ro`,
        '-v',
        `${join(here, 'play')}:/play:ro`,
        IMAGE,
      ],
      here,
    )
  ).match(/^[0-9a-f]{64}$/m);
  host = started?.[0] ?? '';
  if (!host) throw new Error('docker run printed no container id');
  await sh('docker', ['network', 'connect', lan, host], here);
  overlayIp = await ip(host, overlay);
  lanIp = await ip(host, lan);
  const addresses: { ifname: string; addr_info: { local: string }[] }[] = JSON.parse(
    await onHost('ip', '-j', '-4', 'addr'),
  );
  overlayIf = addresses.find((a) => a.addr_info.some((info) => info.local === overlayIp))?.ifname ?? '';
  // Up, or up with a unit of the container's that failed: either way systemd answers.
  await tryRun('docker', ['exec', host, 'systemctl', 'is-system-running', '--wait'], here);
});

after(async () => {
  if (host) await tryRun('docker', ['rm', '-f', host], here);
  await caches?.stop();
  for (const network of networks) await tryRun('docker', ['network', 'rm', network], here);
  await close();
});

/** One run of the role and the firewall on the runner host, with `vars`, the run's environment `env`, and `args`. */
async function play(vars: Record<string, unknown> = {}, env: Record<string, string> = {}, args: string[] = []) {
  const environment = {
    ANSIBLE_COLLECTIONS_PATH: '/collections',
    ANSIBLE_NOCOLOR: '1',
    CI_TURBO_S3_ENDPOINT: `http://${s3Lan}:9000`,
    CI_TURBO_S3_REGION: 'us-east-1',
    CI_TURBO_SHARED_ACCESS_KEY: KEY,
    CI_TURBO_SHARED_SECRET_KEY: SECRET,
    CI_TURBO_TRUSTED_ACCESS_KEY: KEY,
    CI_TURBO_TRUSTED_SECRET_KEY: SECRET,
    ...env,
  };
  const output = await onHost(
    'env',
    ...Object.entries(environment).map(([name, value]) => `${name}=${value}`),
    'ansible-playbook',
    '-i',
    'localhost,',
    '/play/site.yml',
    '-e',
    JSON.stringify({ turbo_cache_owner: 'acme', ...vars }),
    ...args,
  );
  const changed = Number(/localhost\s*:\s*ok=\d+\s+changed=(\d+)/.exec(output)?.[1] ?? Number.NaN);
  return { output, changed };
}

/** The file a slot is handed, as pairs. */
async function slotEnv(): Promise<Record<string, string>> {
  const text = await onHost('cat', '/etc/ci-turbo-cache/slot.env');
  return Object.fromEntries(
    text
      .split('\n')
      .filter((line) => line.includes('='))
      .map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]),
  );
}

/** The local addresses listening on 8585 and 8586, sorted. */
const listeners = async () =>
  (await onHost('ss', '-ltnH'))
    .split('\n')
    .map((line) => line.trim().split(/\s+/)[3] ?? '')
    .filter((address) => /:858[56]$/.test(address))
    .sort();

/** The status a server on the runner host answers Turbo's first request with, asked there. */
const statusOnHost = async (port: number, token: string) =>
  (
    await onHost(
      'curl',
      '-s',
      '-o',
      '/dev/null',
      '-w',
      '%{http_code}',
      '-H',
      `Authorization: Bearer ${token}`,
      `http://127.0.0.1:${port}/v8/artifacts/status`,
    )
  ).trim();

/** A bucket key per bucket, each of its own, which the S3 stand-in takes none of: the servers start with them all the same. */
const OTHER_KEYS = {
  CI_TURBO_SHARED_ACCESS_KEY: 'shared-access-not-real',
  CI_TURBO_SHARED_SECRET_KEY: 'shared-secret-not-real',
  CI_TURBO_TRUSTED_ACCESS_KEY: 'trusted-access-not-real',
  CI_TURBO_TRUSTED_SECRET_KEY: 'trusted-secret-not-real',
};

/** The secrets of `named` that a playbook run's output holds, by name. */
const leaked = (output: string, named: Record<string, string>) =>
  Object.entries(named)
    .filter(([, secret]) => output.includes(secret))
    .map(([name]) => name);

/** Whether a run restarted the servers. */
const restarted = (output: string) =>
  /RUNNING HANDLER \[plexus\.ci\.turbo_cache : Restart the cache servers\]/.test(output);

/** The main process of each server unit. */
const mainPids = async () =>
  Promise.all(
    ['shared', 'trusted'].map(async (n) =>
      (await onHost('systemctl', 'show', '-P', 'MainPID', `ci-turbo-cache@${n}`)).trim(),
    ),
  );

describe('a runner host’s two cache servers', () => {
  test('at -vvv, a first run and a run that restarts the servers print no bucket key and no token', async () => {
    const first = await play({}, OTHER_KEYS, ['-vvv']);
    const slot = await slotEnv();
    const generated = { shared: slot.PLX_TURBO_SHARED_TOKEN ?? '', trusted: slot.PLX_TURBO_TRUSTED_TOKEN ?? '' };
    assert.deepEqual(leaked(first.output, { ...OTHER_KEYS, ...generated }), []);
    // The keys the stand-in takes: every server file changes, and the servers restart.
    const again = await play({}, {}, ['-vvv']);
    assert.ok(restarted(again.output), 'the servers restarted');
    assert.deepEqual(leaked(again.output, { ...OTHER_KEYS, KEY, SECRET, ...generated }), []);
  });

  test('by default both run, on loopback alone, each with a token the host generated, from files only root reads', async () => {
    await play();
    assert.equal(
      (await onHost('systemctl', 'is-active', 'ci-turbo-cache@shared', 'ci-turbo-cache@trusted')).trim(),
      'active\nactive',
    );
    assert.equal(
      (await onHost('systemctl', 'is-enabled', 'ci-turbo-cache@shared', 'ci-turbo-cache@trusted')).trim(),
      'enabled\nenabled',
    );
    assert.deepEqual(await listeners(), ['127.0.0.1:8585', '127.0.0.1:8586']);
    const modes = await onHost(
      'sh',
      '-c',
      'stat -c "%U %a %n" /etc/ci-turbo-cache /etc/ci-turbo-cache/* /usr/local/bin/turbo-cache-server /etc/systemd/system/ci-turbo-cache@.service',
    );
    assert.deepEqual(modes.trim().split('\n'), [
      'root 700 /etc/ci-turbo-cache',
      'root 600 /etc/ci-turbo-cache/shared-token.env',
      'root 600 /etc/ci-turbo-cache/shared.env',
      'root 600 /etc/ci-turbo-cache/slot.env',
      'root 600 /etc/ci-turbo-cache/trusted-token.env',
      'root 600 /etc/ci-turbo-cache/trusted.env',
      'root 755 /usr/local/bin/turbo-cache-server',
      'root 644 /etc/systemd/system/ci-turbo-cache@.service',
    ]);
    const slot = await slotEnv();
    assert.deepEqual(Object.keys(slot).sort(), [
      'PLX_TURBO_SHARED',
      'PLX_TURBO_SHARED_TOKEN',
      'PLX_TURBO_TRUSTED',
      'PLX_TURBO_TRUSTED_TOKEN',
    ]);
    assert.equal(slot.PLX_TURBO_SHARED, 'http://127.0.0.1:8585');
    assert.equal(slot.PLX_TURBO_TRUSTED, 'http://127.0.0.1:8586');
    const shared = slot.PLX_TURBO_SHARED_TOKEN ?? '';
    const trusted = slot.PLX_TURBO_TRUSTED_TOKEN ?? '';
    assert.match(shared, /^[a-z0-9]{64}$/);
    assert.match(trusted, /^[a-z0-9]{64}$/);
    assert.notEqual(shared, trusted);
    // Each server takes its own token and refuses the other's.
    assert.equal(await statusOnHost(8585, shared), '200');
    assert.equal(await statusOnHost(8586, trusted), '200');
    assert.equal(await statusOnHost(8585, trusted), '401');
    assert.equal(await statusOnHost(8586, shared), '401');
    // Each server runs as a user of its own, no user of the host's and root least of all, so that the shared one
    // cannot read the trusted one's keys.
    const users = await Promise.all(
      (await mainPids()).map(async (pid) => (await onHost('stat', '-c', '%u', `/proc/${pid}`)).trim()),
    );
    assert.ok(!users.includes('0'), `${users}`);
    assert.notEqual(users[0], users[1]);
  });

  test('a second run changes nothing: the same tokens, the servers not restarted', async () => {
    const [tokens, pids] = [await slotEnv(), await mainPids()];
    const again = await play();
    assert.equal(again.changed, 0, again.output);
    assert.deepEqual(await slotEnv(), tokens);
    assert.deepEqual(await mainPids(), pids);
  });

  test('with turbo_cache_overlay, they listen on every address with the fixed tokens, admitted from the overlay alone', async () => {
    const overlay = { turbo_cache_overlay: true, turbo_cache_overlay_interface: overlayIf };
    const tokens = { CI_TURBO_SHARED_TOKEN: FIXED.shared, CI_TURBO_TRUSTED_TOKEN: FIXED.trusted };
    // At -vvv neither the run that moves the servers onto the overlay nor one that changes their keys prints a secret.
    const moved = await play(overlay, { ...tokens, ...OTHER_KEYS }, ['-vvv']);
    assert.ok(restarted(moved.output), 'the servers restarted');
    assert.deepEqual(leaked(moved.output, { ...OTHER_KEYS, ...tokens }), []);
    const rekeyed = await play(overlay, tokens, ['-vvv']);
    assert.ok(restarted(rekeyed.output), 'the servers restarted');
    assert.deepEqual(leaked(rekeyed.output, { ...OTHER_KEYS, KEY, SECRET, ...tokens }), []);
    assert.deepEqual(await listeners(), ['0.0.0.0:8585', '0.0.0.0:8586']);
    const slot = await slotEnv();
    assert.equal(slot.PLX_TURBO_SHARED_TOKEN, FIXED.shared);
    assert.equal(slot.PLX_TURBO_TRUSTED_TOKEN, FIXED.trusted);
    assert.equal(slot.PLX_TURBO_SHARED, 'http://127.0.0.1:8585', 'the host’s own slots on loopback still');
    const status = async (address: string, port: number, token: string) => {
      try {
        const answer = await fetch(`http://${address}:${port}/v8/artifacts/status`, {
          headers: { Authorization: `Bearer ${token}` },
          signal: AbortSignal.timeout(3000),
        });
        return answer.status;
      } catch {
        return 0;
      }
    };
    assert.equal(await status(overlayIp, 8585, FIXED.shared), 200, 'the shared server on the overlay');
    assert.equal(await status(overlayIp, 8586, FIXED.trusted), 200, 'the trusted server on the overlay');
    assert.equal(await status(lanIp, 8585, FIXED.shared), 0, 'nothing answers on the LAN');
    assert.equal(await status(lanIp, 8586, FIXED.trusted), 0, 'nothing answers on the LAN');
    const again = await play(overlay, tokens);
    assert.equal(again.changed, 0, again.output);
  });
});

describe('a newborn app repo that names the runner host as its cache host', () => {
  let origin = '';
  let sharedUrl = '';
  let trustedUrl = '';
  before(async () => {
    sharedUrl = `http://${overlayIp}:8585`;
    trustedUrl = `http://${overlayIp}:8586`;
    origin = await born(join(here, 'web'), ['repo-turbo', 'updates'], { tenant: 'acme', turbo_cache_host: overlayIp });
    // A package and an app built from it, each writing its build output and printing what it ran.
    const scripts = (name: string) => ({
      build: `mkdir -p dist && echo ${name} > dist/out.txt && echo build-ran ${name}`,
      check: `echo check-ran ${name}`,
      test: `echo test-ran ${name}`,
      e2e: `echo e2e-ran ${name}`,
    });
    put(origin, {
      'packages/lib/package.json': { name: 'lib', version: '0.0.0', private: true, scripts: scripts('lib') },
      'packages/site/package.json': {
        name: 'site',
        version: '0.0.0',
        private: true,
        scripts: scripts('site'),
        dependencies: { lib: 'workspace:*' },
      },
    });
    await relock(origin);
    await git(origin, 'add', '-A');
    await git(origin, 'commit', '--no-verify', '-q', '-m', 'born');
  });

  /** git with an identity and no signing, as a newborn has neither. */
  const git = (dir: string, ...args: string[]) =>
    sh(
      'git',
      ['-c', 'commit.gpgsign=false', '-c', 'user.name=newborn', '-c', 'user.email=newborn@example.invalid', ...args],
      dir,
    );

  /** A fresh clone of the origin, its origin at `remote`, with its tools installed: what a checkout on another machine is. */
  async function clone(name: string, remote: string): Promise<string> {
    const dir = join(here, name);
    await git(here, 'clone', '-q', origin, dir);
    await git(dir, 'remote', 'set-url', 'origin', remote);
    await sh('sh', ['-c', 'mise trust && mise install'], dir);
    return dir;
  }

  /** `mise run <task>` in `dir` with `env`, which must pass; its output. */
  async function verb(dir: string, task: string, env: Record<string, string>): Promise<string> {
    const ran = await tryRun('mise', ['run', task], dir, env);
    if (!ran.ok) throw new Error(`mise run ${task} failed in ${dir}:\n${ran.output}`);
    return ran.output;
  }

  /** A task's miss as Turbo prints it, in a job of the forge as a group of the log. */
  const missed = (task: string) => new RegExp(`(?:${task}: |::group::${task}\\n)cache miss, executing`);
  /** A developer's machine or an agent's: no job of the forge, though CI may be set, and the shared token. */
  const machine = () => ({ GITHUB_ACTIONS: '', CI: 'true', PLX_TURBO_SHARED_TOKEN: FIXED.shared });
  /** A job on the forge's runners that joined the overlay: both tokens. */
  const job = () => ({ GITHUB_ACTIONS: 'true', CI: 'true', ...tokens() });
  const tokens = () => ({ PLX_TURBO_SHARED_TOKEN: FIXED.shared, PLX_TURBO_TRUSTED_TOKEN: FIXED.trusted });
  const escaped = (url: string) => url.replaceAll('.', '\\.');

  test('mise run check writes the shared bucket from one clone, and in a second clone every task replays', async () => {
    const first = await clone('first', 'https://github.com/acme/web.git');
    const checked = await verb(first, 'check', machine());
    assert.match(checked, new RegExp(`turbow: the shared remote cache at ${escaped(sharedUrl)}, team acme-web`));
    assert.match(checked, /check-ran site/);
    assert.ok((await (caches as Caches).keys(SHARED_BUCKET)).length >= 2, 'the shared bucket holds the checks');

    const second = await clone('second', 'git@github.com:acme/web.git');
    const again = await verb(second, 'check', machine());
    assert.match(again, /cache hit, replaying logs/);
    assert.doesNotMatch(again, /cache miss/, 'every task of the second clone is a hit');
  });

  test('in a job of the forge, build writes the trusted bucket with the trusted token, and without it fails in one line', async () => {
    const dir = await clone('trusted-job', 'https://github.com/acme/web');
    const built = await verb(dir, 'build', job());
    assert.match(built, new RegExp(`turbow: the trusted remote cache at ${escaped(trustedUrl)}, team acme-web`));
    assert.ok((await (caches as Caches).keys(TRUSTED_BUCKET)).length >= 2, 'the trusted bucket holds the builds');
    const ran = await tryRun('mise', ['run', 'build'], dir, { ...job(), PLX_TURBO_TRUSTED_TOKEN: '' });
    assert.equal(ran.ok, false);
    assert.equal(ran.output.split('\n').filter((line) => line.startsWith('turbow:')).length, 1, ran.output);
    assert.match(ran.output, /turbow: .*PLX_TURBO_TRUSTED_TOKEN is unset/);
    assert.doesNotMatch(ran.output, /build-ran/);
  });

  test('in a job, a build after a test in one checkout replays nothing, and the test built nothing', async () => {
    // A repo of its own name, so that neither bucket holds its tasks yet.
    const dir = await clone('one-checkout', 'https://github.com/acme/one-checkout');
    const tested = await verb(dir, 'test', job());
    assert.doesNotMatch(tested, /lib:build/, 'in an app repo the test waits for no build');
    const built = await verb(dir, 'build', job());
    assert.doesNotMatch(built, /cache hit/, 'nothing replayed');
    assert.match(built, missed('lib:build'));
    assert.match(built, missed('site:build'));
    const written = await (caches as Caches).keys(TRUSTED_BUCKET, 'acme-one-checkout');
    assert.equal(written.length, 2, 'both builds reached the trusted bucket');
  });

  test('with the shared server stopped, check says so in one line and runs every task', async () => {
    const dir = await clone('stopped', 'https://github.com/acme/web');
    await onHost('systemctl', 'stop', 'ci-turbo-cache@shared');
    try {
      const checked = await verb(dir, 'check', machine());
      assert.match(checked, new RegExp(`turbow: without a remote cache: nothing answers at ${escaped(sharedUrl)}`));
      assert.match(checked, /check-ran site/);
    } finally {
      await onHost('systemctl', 'start', 'ci-turbo-cache@shared');
    }
  });

  test('no remote-cache setting of the caller’s shell, no Turbo login and no linked repo sends a request anywhere', async () => {
    let hits = 0;
    const urls: string[] = [];
    const listener = createServer((req, res) => {
      hits++;
      urls.push(req.url ?? '');
      req.resume();
      res.statusCode = 404;
      res.end();
    });
    const port = await freePort();
    await new Promise<void>((resolve) => listener.listen(port, '127.0.0.1', resolve));
    try {
      const elsewhere = `http://127.0.0.1:${port}`;
      const dir = await clone('linked', 'https://github.com/acme/web');
      // What `turbo link` leaves in the checkout, and `turbo login` in Turbo's configuration directory, which
      // TURBO_CONFIG_DIR_PATH names (read by Turbo 2.11.13 as run, not documented).
      put(dir, { '.turbo/config.json': { apiUrl: elsewhere, teamId: 'team_linked', teamSlug: 'linked' } });
      put(here, { 'turbo-login/turborepo/config.json': { token: 'a-login-token' } });
      const shell = {
        TURBO_CONFIG_DIR_PATH: join(here, 'turbo-login'),
        TURBO_API: elsewhere,
        TURBO_TEAM: 'someone',
        TURBO_TOKEN: 'secret',
        TURBO_LOGIN: elsewhere,
        TURBO_REMOTE_ONLY: 'true',
        TURBO_PREFLIGHT: 'true',
      };
      // With the cache host's server, and without a token for it.
      const served = await verb(dir, 'check', { ...machine(), ...shell });
      assert.match(served, new RegExp(`turbow: the shared remote cache at ${escaped(sharedUrl)}`));
      const journal = await onHost('journalctl', '-q', '-u', 'ci-turbo-cache@shared', '-o', 'cat');
      assert.match(journal, /slug=acme-web/, 'the cache host’s server was asked');
      assert.doesNotMatch(journal, /team_linked/, 'with no team of the link’s');
      for (const task of ['check', 'build']) {
        const ran = await verb(dir, task, { ...machine(), ...shell, PLX_TURBO_SHARED_TOKEN: '' });
        assert.match(ran, /turbow: without a remote cache/, task);
        assert.match(ran, /Remote caching disabled/, task);
      }
      assert.equal(hits, 0, 'no request reached the server the shell, the login or the link names');
      // The control: Turbo alone sends the linked team's artifacts with the login token.
      const alone = await tryRun('mise', ['exec', '--', 'turbo', 'run', 'check', '--force'], dir, {
        TURBO_CONFIG_DIR_PATH: join(here, 'turbo-login'),
      });
      assert.ok(alone.ok, alone.output);
      assert.ok(hits > 0, 'Turbo alone reaches the linked server');
      assert.ok(
        urls.some((url) => url.includes('teamId=team_linked')),
        `with the link's team: ${urls.join(' ')}`,
      );
    } finally {
      await new Promise<void>((resolve) => listener.close(() => resolve()));
    }
  });
});
