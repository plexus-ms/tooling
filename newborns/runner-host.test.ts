// A runner host from one run of plexus.ci.playbook on itself, as its
// user-data runs it: against localhost, as root, with no inventory, the values
// as extra variables and one secret in its environment, the service account
// token, with which the playbook reads everything else from the vault
// <owner>-ci-host. The host is a container of the stock Debian image with
// systemd as its init, privileged so that systemd, nftables and Docker work
// in it, named runner-a. The vault's CLI is a stand-in first on PATH that
// hands out the files of a directory; the forge's API is a stand-in on the
// host's loopback with a certificate of the test's own, which the host
// trusts; the App's key is a throwaway one; the slots run busybox in place of
// the runner image, which leaves every slot restarting at once, past where a
// real runner would connect. Nothing reaches a real vault, App or overlay.
//
// Before it changes anything, a run without a required value, or with slots
// by size, fails in one line that names it. A run whose vault lacks an item
// fails after the lock-down: the firewall drops what it does not admit, sshd
// takes keys alone and no root login, and the metadata addresses are dropped
// for every sender but cloud-init's units. A full run, at -vvv, prints no
// secret; it leaves one unit per slot, each registered under the host's name
// with the one label of its kind, the jobs' user of its own owning the caches,
// the two cache servers, BuildKit and the housekeeping, and neither the
// registry pair nor the Connect server. A build through the BuildKit service,
// as a publish job makes one, resolves a name and fetches over the network in
// a RUN step where the host's first resolver is the overlay's, on the host's
// own overlay address, as on a host that has joined the overlay; the overlay
// is a stand-in, a resolver on an address of a dummy interface wt0. A second
// run changes nothing. Needs Docker and the network, as the newborns do.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { close, open, put, sh, tryRun, until } from './helpers.ts';

const WORKSPACE = join(import.meta.dirname, '..');
const NAME = 'runner-a';
/** A Debian host with systemd, Ansible from Debian (and with it the collections the roles use), and sshd, as a stock image has. */
const IMAGE = 'plx-newborn-runner-host-ansible:trixie';
const DOCKERFILE = `FROM debian:trixie
RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \\
      systemd systemd-sysv dbus ansible python3-apt iproute2 ca-certificates curl openssl openssh-server sudo \\
 && rm -rf /var/lib/apt/lists/*
CMD ["/sbin/init"]
`;
/** The one secret of the run's environment. */
const TOKEN = 'a-service-account-token';
/** What the stand-in vault holds, by item and field; every value one the run's output must not show. */
const VAULT: Record<string, string> = {
  'github-app/client-id': 'vault-app-client-id',
  'bucket-turbo/endpoint': 'http://127.0.0.1:9',
  'bucket-turbo/region': 'us-east-1',
  'bucket-turbo/access-key-id': 'vault-shared-access-key',
  'bucket-turbo/secret-access-key': 'vault-shared-secret-key',
  'bucket-turbo-trusted/access-key-id': 'vault-trusted-access-key',
  'bucket-turbo-trusted/secret-access-key': 'vault-trusted-secret-key',
};
const SECRETS = Object.entries(VAULT).filter(([field]) => !/endpoint|region/.test(field));
/** The vault's CLI: `op read [--no-newline] op://<vault>/<item>/<field>`, from /stand-in/vault, with a token only. */
const OP = `#!/bin/sh
[ -n "\${OP_SERVICE_ACCOUNT_TOKEN:-}" ] || { echo "op: no service account token" >&2; exit 1; }
[ "$1" = read ] || { echo "op stand-in: only read" >&2; exit 2; }
for ref; do :; done
echo "$ref" >>/var/log/op-stand-in.log
file=/stand-in/vault/\${ref#op://}
[ -f "$file" ] || { echo "[ERROR] could not read secret '$ref'" >&2; exit 1; }
cat "$file"
`;
/** The forge's API, as far as ci-runner-jit asks it; each registration's path and body to a log. */
const FORGE = `import http.server, json, ssl
class Api(http.server.BaseHTTPRequestHandler):
    def answer(self, status, body):
        data = json.dumps(body).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)
    def do_GET(self):
        if self.path.endswith("/installation"): return self.answer(200, {"id": 1})
        if "/runner-groups" in self.path: return self.answer(200, {"runner_groups": [{"id": 1, "name": "Default"}]})
        if "/actions/runners?" in self.path: return self.answer(200, {"runners": []})
        self.answer(404, {})
    def do_POST(self):
        body = self.rfile.read(int(self.headers.get("Content-Length", 0)))
        if self.path.endswith("/access_tokens"): return self.answer(201, {"token": "t"})
        if self.path.endswith("/generate-jitconfig"):
            with open("/var/log/forge-stand-in.jsonl", "a") as log:
                log.write(json.dumps({"path": self.path, "body": json.loads(body)}) + "\\n")
            return self.answer(201, {"encoded_jit_config": "e30="})
        self.answer(404, {})
    def log_message(self, *args): pass
server = http.server.ThreadingHTTPServer(("127.0.0.1", 443), Api)
context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
context.load_cert_chain("/etc/forge-stand-in/api.crt", "/etc/forge-stand-in/api.key")
server.socket = context.wrap_socket(server.socket, server_side=True)
server.serve_forever()
`;
/** The certificate of the forge's stand-in, from a CA the host is made to trust. */
const CERTIFICATE = `set -eu
mkdir -p /etc/forge-stand-in && cd /etc/forge-stand-in
openssl req -x509 -newkey rsa:2048 -nodes -keyout ca.key -out ca.crt -days 2 -subj /CN=stand-in-ca 2>/dev/null
openssl req -newkey rsa:2048 -nodes -keyout api.key -out api.csr -subj /CN=api.github.com 2>/dev/null
printf 'subjectAltName=DNS:api.github.com\\nextendedKeyUsage=serverAuth\\n' >ext
openssl x509 -req -in api.csr -CA ca.crt -CAkey ca.key -CAcreateserial -out api.crt -days 2 -extfile ext 2>/dev/null
cp ca.crt /usr/local/share/ca-certificates/forge-stand-in.crt && update-ca-certificates >/dev/null
`;
/**
 * The overlay's resolver as NetBird's daemon runs it, on the host's own
 * overlay address, port 53, forwarding every name to the resolver the host
 * had before: `resolver.py <address> <upstream>`.
 */
const RESOLVER = `import socket, sys, threading
listen, upstream = sys.argv[1], sys.argv[2]
server = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
server.bind((listen, 53))
def relay(query, peer):
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as out:
        out.settimeout(5)
        try:
            out.sendto(query, (upstream, 53))
            server.sendto(out.recv(4096), peer)
        except OSError:
            pass
while True:
    query, peer = server.recvfrom(4096)
    threading.Thread(target=relay, args=(query, peer), daemon=True).start()
`;
/** The host's overlay address, where the overlay's resolver listens. */
const OVERLAY = '100.64.0.53';
/**
 * /etc/resolv.conf of a host that has joined the overlay, as the netbird
 * role ranks it (netbird-resolvconf.test.ts): the overlay's resolver, then
 * the provider's, of which resolvconf keeps the two IPv6 ones.
 */
const RESOLV_CONF = `nameserver ${OVERLAY}\nnameserver 2001:db8::1\nnameserver 2001:db8::2\n`;
/** An image whose RUN step resolves a name and fetches over the network, as an app's Dockerfile may. */
const NETWORK_DOCKERFILE = `FROM debian:trixie-slim
RUN getent hosts deb.debian.org && apt-get update --error-on=any -o Acquire::Retries=3
`;
/** The values the run is given, as the user-data gives them. */
const VALUES = {
  ci_owner: 'acme',
  actions_runners_slots: { repo: { count: 2, memory: '1g' }, delivery: { count: 1, memory: '512m' } },
  actions_runners_image: 'busybox:1.37',
  // Joining the overlay takes a real setup key and a management server.
  netbird_enabled: false,
  // The kernel is the test machine's: a container shares it.
  base_kernel_hardening: false,
};

let here = '';
let host = '';
/** The admin's public key, generated on the host. */
let adminKey = '';

/** A command on the host, which must pass; its output. */
const onHost = (...command: string[]) => sh('docker', ['exec', host, ...command], here);
/** A shell line on the host, unfailing. */
const shellOnHost = (line: string) => tryRun('docker', ['exec', host, 'sh', '-c', line], here);

before(async () => {
  here = await open('runner-host', { registry: false });
  put(here, {
    'image/Dockerfile': DOCKERFILE,
    'stand-in/bin/op': OP,
    'stand-in/forge.py': FORGE,
    'stand-in/resolver.py': RESOLVER,
    'stand-in/build/Dockerfile': NETWORK_DOCKERFILE,
  });
  for (const [field, value] of Object.entries(VAULT)) put(here, { [`stand-in/vault/acme-ci-host/${field}`]: value });
  await sh('chmod', ['+x', join(here, 'stand-in/bin/op')], here);
  await sh('docker', ['build', '-q', '-t', IMAGE, join(here, 'image')], here);
  const started = (
    await sh(
      'docker',
      [
        'run',
        '-d',
        '--rm',
        '--name',
        `plx-newborn-${process.pid}-runner-host`,
        '--privileged',
        '--cgroupns=private',
        '--hostname',
        NAME,
        '--add-host',
        'api.github.com:127.0.0.1',
        '--tmpfs',
        '/run',
        '--tmpfs',
        '/run/lock',
        // The engine's and BuildKit's state on a file system that takes overlays, not on the container's own.
        '-v',
        '/var/lib/docker',
        '-v',
        '/var/lib/buildkit',
        '--cpus',
        '4',
        '--memory',
        '6g',
        '--pids-limit',
        '2000',
        '-v',
        `${join(WORKSPACE, 'ansible')}:/collections/ansible_collections/plexus:ro`,
        '-v',
        `${join(here, 'stand-in')}:/stand-in`,
        IMAGE,
      ],
      here,
    )
  ).match(/^[0-9a-f]{64}$/m);
  host = started?.[0] ?? '';
  if (!host) throw new Error('docker run printed no container id');
  // Until systemd has set up its bus, systemctl fails at once rather than wait;
  // and the boot mounts a tmpfs on /tmp, which hides what a command wrote there
  // before (update-ca-certificates' temporary file among them).
  await until('the host to finish booting', async () => {
    const state = await tryRun('docker', ['exec', host, 'systemctl', 'is-system-running', '--wait'], here);
    return /^(running|degraded)$/m.test(state.output);
  });
  await onHost('sh', '-c', CERTIFICATE);
  await onHost('systemd-run', '--unit', 'forge-stand-in', 'python3', '/stand-in/forge.py');
  await onHost('sh', '-c', 'openssl genrsa -out /stand-in/vault/acme-ci-host/github-app/private-key 2048 2>/dev/null');
  await onHost('ssh-keygen', '-q', '-t', 'ed25519', '-N', '', '-C', 'ada@example.invalid', '-f', '/root/ada');
  adminKey = (await onHost('cat', '/root/ada.pub')).trim();
});

after(async () => {
  if (host) await tryRun('docker', ['rm', '-f', '-v', host], here);
  await close();
});

/** One run of the playbook on the host as its user-data starts it, with `values` and `args`; unfailing. */
async function play(values: Record<string, unknown>, args: string[] = [], token = TOKEN) {
  const ran = await tryRun(
    'docker',
    [
      'exec',
      host,
      'env',
      `OP_SERVICE_ACCOUNT_TOKEN=${token}`,
      'PATH=/stand-in/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
      'ANSIBLE_COLLECTIONS_PATH=/collections',
      'ANSIBLE_NOCOLOR=1',
      'ansible-playbook',
      'plexus.ci.playbook',
      '-e',
      JSON.stringify(values),
      ...args,
    ],
    here,
  );
  const changed = Number(/localhost\s*:\s*ok=\d+\s+changed=(\d+)/.exec(ran.output)?.[1] ?? Number.NaN);
  return { ...ran, changed };
}

/** The values of a full run, with the admin. */
const values = () => ({ ...VALUES, iam_admins: [{ name: 'ada', ssh_keys: [adminKey] }] });

/** The lines of the run's output that say why it failed. */
const failures = (output: string) => output.split('\n').filter((line) => /^(fatal|failed):|"msg":/.test(line));

/** What the run has not changed yet: no jobs' user, no admin, no firewall. */
async function untouched() {
  assert.equal((await shellOnHost('getent passwd ci-runner ada')).output, '');
  assert.equal((await shellOnHost('test -e /etc/nftables.conf')).ok, false);
}

describe('a runner host from one playbook run on itself', () => {
  test('without a required value, with slots by size or a kind amiss, or a flag that is no boolean, the run fails in one line naming it and changes nothing', async () => {
    const { ci_owner: _, ...withoutOwner } = values();
    const slots = (repo: Record<string, unknown>) => ({ ...values(), actions_runners_slots: { repo } });
    const cases: [string, Record<string, unknown>, string, RegExp, string[]?][] = [
      ['no owner', withoutOwner, TOKEN, /ci_owner/],
      ['no token', values(), '', /OP_SERVICE_ACCOUNT_TOKEN/],
      ['no admin', { ...values(), iam_admins: [] }, TOKEN, /iam_admins/],
      [
        'slots by size',
        { ...values(), actions_runners_slots: { small: { count: 1, memory: '2g' } } },
        TOKEN,
        /small, medium and large/,
      ],
      ['a kind without count', slots({ cout: 1, memory: '1g' }), TOKEN, /repo.*count/],
      ['a kind without memory', slots({ count: 1 }), TOKEN, /repo.*memory/],
      ['a key of a kind no kind has', slots({ count: 1, memory: '1g', labels: ['x'] }), TOKEN, /repo.*labels/],
      ['a count that is no number', slots({ count: 'two', memory: '1g' }), TOKEN, /repo.*count/],
      ['a count below 0', slots({ count: -1, memory: '1g' }), TOKEN, /repo\.count is below 0/],
      [
        'a flag as a string, from -e key=value',
        values(),
        TOKEN,
        /actions_runners_connect/,
        ['-e', 'actions_runners_connect=true'],
      ],
      ['the overlay as a string', { ...values(), turbo_cache_overlay: 'yes' }, TOKEN, /turbo_cache_overlay/],
      ['netbird as a string', { ...values(), netbird_enabled: 'false' }, TOKEN, /netbird_enabled/],
    ];
    for (const [name, given, token, names, args] of cases) {
      const ran = await play(given, args ?? [], token);
      assert.equal(ran.ok, false, name);
      const why = failures(ran.output).filter((line) => /"msg":/.test(line));
      assert.equal(why.length, 1, `${name}: ${ran.output}`);
      assert.match(why[0] ?? '', names, name);
      await untouched();
    }
  });

  test('a run that fails after the lock-down, on a vault without the buckets, leaves the host closed', async () => {
    await onHost('mv', '/stand-in/vault/acme-ci-host/bucket-turbo', '/stand-in/bucket-turbo');
    try {
      const ran = await play(values());
      assert.equal(ran.ok, false, ran.output);
      assert.match(ran.output, /could not read secret 'op:\/\/acme-ci-host\/bucket-turbo\//);
    } finally {
      await onHost('mv', '/stand-in/bucket-turbo', '/stand-in/vault/acme-ci-host/bucket-turbo');
    }
    await closed();
  });

  test('a full run as root passes and prints neither the token nor a secret of the vault, at -vvv', async () => {
    const ran = await play(values(), ['-vvv']);
    assert.equal(ran.ok, true, ran.output.slice(-6000));
    const key = await onHost('cat', '/stand-in/vault/acme-ci-host/github-app/private-key');
    const shown = [...SECRETS, ['token', TOKEN], ['key', key.split('\n')[1] ?? key]]
      .filter(([, secret]) => secret && ran.output.includes(secret))
      .map(([name]) => name);
    assert.deepEqual(shown, []);
    // The host has the vault's CLI (the stand-in): the run installs none.
    assert.equal(
      (
        await shellOnHost(
          'test -e /etc/apt/sources.list.d/1password.sources || test -e /usr/share/keyrings/1password-archive-keyring.asc',
        )
      ).ok,
      false,
    );
  });

  test('one unit per slot, registered under the host’s name with the one label of its kind', async () => {
    const units = (await onHost('systemctl', 'list-units', '--all', '--plain', '--no-legend', 'ci-runner@*'))
      .split('\n')
      .map((line) => line.trim().split(/\s+/)[0])
      .filter(Boolean)
      .sort();
    assert.deepEqual(units, ['ci-runner@delivery-1.service', 'ci-runner@repo-1.service', 'ci-runner@repo-2.service']);
    for (const unit of units) assert.equal((await onHost('systemctl', 'is-enabled', unit ?? '')).trim(), 'enabled');
    const registered = new Map<string, string>();
    for (const line of (await onHost('cat', '/var/log/forge-stand-in.jsonl')).trim().split('\n')) {
      const { path, body } = JSON.parse(line);
      assert.equal(path, '/orgs/acme/actions/runners/generate-jitconfig');
      registered.set(body.name, JSON.stringify(body.labels));
    }
    assert.deepEqual(Object.fromEntries([...registered].sort()), {
      'runner-a-delivery-1': '["ci-delivery"]',
      'runner-a-repo-1': '["ci-repo"]',
      'runner-a-repo-2': '["ci-repo"]',
    });
  });

  test('the files it leaves: where the slots register, each kind’s limit, the App’s key root’s alone, the caches the jobs’ user’s', async () => {
    assert.equal(
      (await onHost('cat', '/etc/ci-runner/runner.env')).trim(),
      "SCOPE=org\nREPO=\nORG=acme\nGROUP='Default'\nHOST=runner-a",
    );
    assert.equal((await onHost('cat', '/etc/ci-runner/kind-repo.env')).trim(), 'MEMORY=1g');
    assert.equal((await onHost('cat', '/etc/ci-runner/kind-delivery.env')).trim(), 'MEMORY=512m');
    const modes = await onHost(
      'sh',
      '-c',
      'stat -c "%U %a %n" /etc/ci-runner /etc/ci-runner/* /var/cache/ci-runner /var/cache/ci-runner/* | sort -k3',
    );
    assert.deepEqual(modes.trim().split('\n'), [
      'root 700 /etc/ci-runner',
      'root 600 /etc/ci-runner/app.env',
      'root 600 /etc/ci-runner/app.pem',
      'root 600 /etc/ci-runner/kind-delivery.env',
      'root 600 /etc/ci-runner/kind-repo.env',
      'root 600 /etc/ci-runner/runner.env',
      'root 600 /etc/ci-runner/slot.env',
      'ci-runner 755 /var/cache/ci-runner',
      'ci-runner 755 /var/cache/ci-runner/corepack',
      'ci-runner 755 /var/cache/ci-runner/mise',
      'ci-runner 755 /var/cache/ci-runner/ms-playwright',
      'ci-runner 755 /var/cache/ci-runner/pnpm-store',
    ]);
    // The jobs' user has the image's uid and no login; the admin has another.
    const [jobs = '', admin = ''] = (await onHost('getent', 'passwd', 'ci-runner', 'ada')).trim().split('\n');
    assert.match(jobs, /^ci-runner:x:1001:1001:.*:\/usr\/sbin\/nologin$/);
    assert.doesNotMatch(admin, /^ada:x:1001:/);
    // Neither the registry pair nor the Connect server, unless asked for.
    assert.equal((await shellOnHost('ls /etc/ci-registry/registry.env /etc/op-connect')).ok, false);
    // Nothing of the registry pair at all, where it was not asked for.
    assert.equal(
      (await shellOnHost('ls -d /etc/ci-registry /usr/local/sbin/ci-registry-refresh')).output
        .trim()
        .split('\n')
        .filter((line) => !/No such file/.test(line))
        .join('\n'),
      '',
    );
    assert.equal((await onHost('docker', 'ps', '-a', '--format', '{{.Names}}')).match(/registry|op-connect/), null);
  });

  test('the cache servers, BuildKit and the housekeeping run; a repo slot’s file holds the servers and their tokens', async () => {
    const active = await onHost(
      'systemctl',
      'is-active',
      'ci-turbo-cache@shared',
      'ci-turbo-cache@trusted',
      'ci-buildkit',
      'ci-runner-housekeeping.timer',
    );
    assert.equal(active.trim(), 'active\nactive\nactive\nactive');
    const slot = await onHost('cat', '/etc/ci-turbo-cache/slot.env');
    assert.deepEqual(
      slot
        .trim()
        .split('\n')
        .map((line) => line.split('=')[0]),
      ['PLX_TURBO_SHARED', 'PLX_TURBO_SHARED_TOKEN', 'PLX_TURBO_TRUSTED', 'PLX_TURBO_TRUSTED_TOKEN'],
    );
  });

  test('a build through the BuildKit service resolves a name and fetches over the network in a RUN step, where the host’s first resolver is the overlay’s on the host’s own address', async () => {
    const buildkit = /^BUILDKIT_HOST=(.+)$/m.exec(await onHost('cat', '/etc/ci-runner/slot.env'))?.[1] ?? '';
    assert.match(buildkit, /^tcp:\/\/127\.0\.0\.1:\d+$/);
    const upstream = /^nameserver\s+(\S+)/m.exec(await onHost('cat', '/etc/resolv.conf'))?.[1] ?? '';
    assert.ok(upstream, 'the host has no resolver to forward to');
    await onHost('cp', '/etc/resolv.conf', '/root/resolv.conf.before');
    try {
      // The overlay as the host has joined it: its address on wt0, its resolver there, ranked first.
      await onHost('sh', '-c', `ip link add wt0 type dummy && ip addr add ${OVERLAY}/32 dev wt0 && ip link set wt0 up`);
      await onHost('systemd-run', '--unit', 'overlay-resolver', 'python3', '/stand-in/resolver.py', OVERLAY, upstream);
      await onHost('sh', '-c', `printf '${RESOLV_CONF.replaceAll('\n', '\\n')}' >/etc/resolv.conf`);
      // The host itself resolves through it, so a build that does not resolve lies with the service.
      await until('the host to resolve through the overlay’s resolver', async () => {
        return (await shellOnHost('getent hosts deb.debian.org')).ok;
      });
      await onHost('docker', 'buildx', 'create', '--name', 'plexus-buildkit', '--driver', 'remote', buildkit);
      const built = await tryRun(
        'docker',
        [
          'exec',
          host,
          'docker',
          'buildx',
          'build',
          '--builder',
          'plexus-buildkit',
          '--no-cache',
          '--progress',
          'plain',
          '/stand-in/build',
        ],
        here,
      );
      assert.equal(built.ok, true, built.output.slice(-3000));
    } finally {
      await shellOnHost(
        'docker buildx rm plexus-buildkit; systemctl stop overlay-resolver; ip link delete wt0; cat /root/resolv.conf.before >/etc/resolv.conf',
      );
    }
  });

  test('the host is closed', closed);

  test('a load of the ruleset, by hand, by a start, a reload, a restart or a stop of nftables, never opens the addresses and keeps a running cloud-init unit in the set', async () => {
    await onHost('systemd-run', '--quiet', '--unit', 'cloud-probe', 'sleep', 'infinity');
    try {
      // nft names an element by the cgroup's path while the cgroup exists.
      const unit = 'system.slice/cloud-probe.service';
      const inSet = async () =>
        (await onHost('nft', 'list', 'set', 'inet', 'ci_metadata', 'cloud_init')).includes(`"${unit}"`);
      assert.ok(await inSet(), `${unit} is not in the set as it starts`);
      // The run enables nftables.service and loads the rules itself, so the
      // unit has not run in this container yet: its start is the boot's.
      for (const load of [
        ['nft', '-f', '/etc/nftables.conf'],
        ['systemctl', 'start', 'nftables'],
        ['systemctl', 'reload', 'nftables'],
        ['systemctl', 'restart', 'nftables'],
        ['systemctl', 'stop', 'nftables'],
        ['systemctl', 'start', 'nftables'],
      ]) {
        // Watched while it runs: never is the drop rule missing, the table
        // absent included, which opens the addresses to every sender; never
        // is it in force while the set lacks the unit.
        const watch = await onHost(
          'sh',
          '-c',
          `( ${load.join(' ')} ) & pid=$!; n=0; while kill -0 $pid 2>/dev/null || [ $n -lt 20 ]; do t=$(nft list table inet ci_metadata 2>/dev/null); case $t in *drop*) case $t in *'"${unit}"'*) ;; *) echo missing ;; esac ;; *) echo open ;; esac; n=$((n+1)); done; wait $pid`,
        );
        assert.equal(watch.trim(), '', `after ${load.join(' ')}`);
        assert.ok(await inSet(), `after ${load.join(' ')}`);
      }
    } finally {
      await shellOnHost('systemctl stop cloud-probe');
    }
  });

  test('a second run changes nothing', async () => {
    const ran = await play(values());
    assert.equal(ran.ok, true, ran.output.slice(-6000));
    assert.equal(ran.changed, 0, ran.output);
  });
});

/**
 * The lock-down: the firewall drops what it does not admit and loads at boot,
 * sshd takes keys alone and closes root logins although root ran the playbook,
 * and both metadata addresses are dropped on their way out and through the
 * host, but for the sockets of cloud-init's units, whose cgroups systemd puts
 * into the set as they start, after the rules are loaded.
 */
async function closed() {
  const firewall = await onHost('nft', 'list', 'chain', 'inet', 'firewall', 'input');
  assert.match(firewall, /policy drop;/);
  assert.equal((await onHost('systemctl', 'is-enabled', 'nftables')).trim(), 'enabled');
  const sshd = await onHost('cat', '/etc/ssh/sshd_config.d/00-hardening.conf');
  assert.match(sshd, /^PasswordAuthentication no$/m);
  assert.match(sshd, /^PermitRootLogin no$/m);
  const metadata = await onHost('nft', 'list', 'table', 'inet', 'ci_metadata');
  const rules = metadata.split('\n').map((line) => line.trim());
  for (const chain of ['output', 'forward'])
    assert.match(metadata, new RegExp(`chain ${chain} \\{\\s+type filter hook ${chain} `));
  assert.ok(rules.includes('type cgroupsv2'), metadata);
  for (const [family, address] of [
    ['ip', '169.254.169.254'],
    ['ip6', 'fe80::a9fe:a9fe'],
  ]) {
    assert.ok(rules.includes(`${family} daddr ${address} socket cgroupv2 level 2 @cloud_init accept`), metadata);
    assert.equal(rules.filter((rule) => rule === `${family} daddr ${address} drop`).length, 2, metadata);
  }
  const dropIn = await onHost('cat', '/etc/systemd/system/cloud-.service.d/ci-metadata.conf');
  assert.match(dropIn, /^After=nftables\.service$/m);
  assert.match(dropIn, /^NFTSet=cgroup:inet:ci_metadata:cloud_init$/m);
}
