// What ci-runner-unregister leaves of a runner host's registrations, run on
// the host as an operator runs it before the host is destroyed. The host is
// the one runner-host.test.ts builds, from one run of plexus.ci.playbook on
// itself (its header says how), with two stand-ins and one change: the vault's
// CLI, as there; a forge that keeps the runners each registration made, lists
// them as the REST API of self-hosted runners does, in pages of at most 100
// with a Link header, and removes one by its id (204), or refuses (422, the
// two statuses the API's page gives a removal); and, in place of the container
// a slot runs (ci-runner-slot), a stand-in runner that takes a "job" when the
// test hands it one, which it works at until the test takes it away, the
// runner the forge then lists as busy. Everything else of a slot is the
// role's: its unit (a drop-in replaces only ExecStart), the registration by
// ci-runner-jit with the App's key against the stand-in forge, the restart
// after a job. Nothing reaches a real forge, App or vault. Needs Docker and the
// network, as the newborns do.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { close, open, put, sh, tryRun, until } from './helpers.ts';

const WORKSPACE = join(import.meta.dirname, '..');
const NAME = 'runner-a';
const IMAGE = 'plx-newborn-runner-unregister-ansible:trixie';
const DOCKERFILE = `FROM debian:trixie
RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \\
      systemd systemd-sysv dbus ansible python3-apt iproute2 ca-certificates curl openssl openssh-server sudo \\
 && rm -rf /var/lib/apt/lists/*
CMD ["/sbin/init"]
`;
const TOKEN = 'a-service-account-token';
const VAULT: Record<string, string> = {
  'github-app/client-id': 'vault-app-client-id',
  'bucket-turbo/endpoint': 'http://127.0.0.1:9',
  'bucket-turbo/region': 'us-east-1',
  'bucket-turbo/access-key-id': 'vault-shared-access-key',
  'bucket-turbo/secret-access-key': 'vault-shared-secret-key',
  'bucket-turbo-trusted/access-key-id': 'vault-trusted-access-key',
  'bucket-turbo-trusted/secret-access-key': 'vault-trusted-secret-key',
};
const OP = `#!/bin/sh
[ -n "\${OP_SERVICE_ACCOUNT_TOKEN:-}" ] || { echo "op: no service account token" >&2; exit 1; }
[ "$1" = read ] || { echo "op stand-in: only read" >&2; exit 2; }
for ref; do :; done
file=/stand-in/vault/\${ref#op://}
[ -f "$file" ] || { echo "[ERROR] could not read secret '$ref'" >&2; exit 1; }
cat "$file"
`;
/**
 * The forge. Runners are kept per scope (`orgs/acme`, `repos/acme/shop`); a
 * runner is busy while /stand-in/busy/<name> exists. A token it issues is
 * valid until /__expire, the hour passing. What the test arranges in files of
 * /stand-in: fail-list (every listing answers 500); for a name on a line of
 * refuse, a removal is refused (422); of ghost, the runner is gone (404); of
 * hangup, nothing answers; of race, the runner has just taken a job, so that
 * the removal is refused; of malformed, a listing answers with a body that is
 * no list of runners; of fail-page-2, the second page of a listing answers
 * 500; of foreign-link, the Link of a first page names a page elsewhere.
 * Control paths: /__reset, /__add {base, names},
 * /__state, /__expire, and /__ended {name}, which is the forge dropping the
 * registration of a runner whose job has ended.
 */
const FORGE = `import http.server, json, os, re, ssl, threading, urllib.parse
LOCK = threading.Lock()
RUNNERS = {}
DELETED = []
REGISTERED = []
NEXT = [1000]
TOKENS = [0]
VALID_FROM = [1]
UNAUTHORIZED = [0]
def names_in(path):
    return open(path).read().split() if os.path.exists(path) else []
def add(base, name, labels):
    NEXT[0] += 1
    RUNNERS.setdefault(base, []).append({"id": NEXT[0], "name": name, "labels": labels})
    return NEXT[0]
class Api(http.server.BaseHTTPRequestHandler):
    def answer(self, status, body=None, headers=None):
        data = b"" if body is None else json.dumps(body).encode()
        self.send_response(status)
        for key, value in (headers or {}).items(): self.send_header(key, value)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)
    def body(self):
        return json.loads(self.rfile.read(int(self.headers.get("Content-Length", 0))) or "{}")
    def runners(self, url):
        match = re.fullmatch(r"/((?:orgs/[^/]+)|(?:repos/[^/]+/[^/]+))/actions/runners(?:/([^/]+))?", url.path)
        return match.groups() if match else (None, None)
    def authorized(self):
        token = re.fullmatch(r"Bearer t(\\d+)", self.headers.get("Authorization", ""))
        if token and int(token.group(1)) >= VALID_FROM[0]: return True
        UNAUTHORIZED[0] += 1
        return False
    def do_GET(self):
        url = urllib.parse.urlparse(self.path)
        query = urllib.parse.parse_qs(url.query)
        with LOCK:
            if url.path == "/__state":
                return self.answer(200, {"runners": {b: [r["name"] for r in rs] for b, rs in RUNNERS.items()}, "deleted": DELETED, "registered": REGISTERED, "tokens": TOKENS[0], "unauthorized": UNAUTHORIZED[0]})
            if url.path.endswith("/installation"): return self.answer(200, {"id": 1})
            if "/runner-groups" in url.path: return self.answer(200, {"runner_groups": [{"id": 1, "name": "Default"}]})
            base, _ = self.runners(url)
            if base is None: return self.answer(404, {})
            if not self.authorized(): return self.answer(401, {})
            if os.path.exists("/stand-in/fail-list"): return self.answer(500, {})
            if os.path.exists("/stand-in/malformed"): return self.answer(200, {"total_count": 1, "runners": "none"})
            if os.path.exists("/stand-in/fail-page-2") and query.get("page", ["1"])[0] == "2": return self.answer(500, {})
            per_page = min(int(query.get("per_page", ["30"])[0]), 100)
            page = int(query.get("page", ["1"])[0])
            every = sorted(RUNNERS.get(base, []), key=lambda r: r["id"])
            chosen = every[(page - 1) * per_page : page * per_page]
            headers = {}
            if page * per_page < len(every):
                headers["Link"] = '<https://api.github.com/%s/actions/runners?per_page=%d&page=%d>; rel="next"' % (base, per_page, page + 1)
                if os.path.exists("/stand-in/foreign-link"): headers["Link"] = '<https://elsewhere.example/%s/actions/runners?per_page=%d&page=%d>; rel="next"' % (base, per_page, page + 1)
            return self.answer(200, {"total_count": len(every), "runners": [
                {"id": r["id"], "name": r["name"], "os": "linux", "status": "online",
                 "busy": os.path.exists("/stand-in/busy/" + r["name"]),
                 "labels": [{"id": 1, "name": l, "type": "custom"} for l in r["labels"]]} for r in chosen]}, headers)
    def do_POST(self):
        url = urllib.parse.urlparse(self.path)
        body = self.body()
        with LOCK:
            if url.path == "/__reset":
                RUNNERS.clear(); DELETED.clear(); REGISTERED.clear()
                return self.answer(200, {})
            if url.path == "/__add":
                for name in body["names"]: add(body["base"], name, [])
                return self.answer(200, {})
            if url.path == "/__ended":
                for rs in RUNNERS.values(): rs[:] = [r for r in rs if r["name"] != body["name"]]
                return self.answer(200, {})
            if url.path == "/__expire":
                VALID_FROM[0] = TOKENS[0] + 1
                return self.answer(200, {})
            if url.path.endswith("/access_tokens"):
                TOKENS[0] += 1
                return self.answer(201, {"token": "t%d" % TOKENS[0]})
            base, what = self.runners(url)
            if what == "generate-jitconfig" and self.authorized():
                add(base, body["name"], body["labels"])
                REGISTERED.append(body["name"])
                return self.answer(201, {"encoded_jit_config": "e30="})
            self.answer(404, {})
    def do_DELETE(self):
        url = urllib.parse.urlparse(self.path)
        with LOCK:
            base, what = self.runners(url)
            if base is None or not what: return self.answer(404, {})
            if not self.authorized(): return self.answer(401, {})
            found = [r for r in RUNNERS.get(base, []) if str(r["id"]) == what]
            if not found: return self.answer(404, {})
            name = found[0]["name"]
            if name in names_in("/stand-in/hangup"):
                self.close_connection = True
                return
            if name in names_in("/stand-in/race"):
                for kind in ("jobs", "busy"): open("/stand-in/%s/%s" % (kind, name), "w").close()
                return self.answer(422, {"message": "Validation Failed"})
            if name in names_in("/stand-in/refuse"): return self.answer(422, {"message": "Validation Failed"})
            if name in names_in("/stand-in/ghost"):
                RUNNERS[base].remove(found[0])
                return self.answer(404, {})
            RUNNERS[base].remove(found[0])
            DELETED.append(found[0]["name"])
            self.send_response(204)
            self.end_headers()
    def log_message(self, *args): pass
server = http.server.ThreadingHTTPServer(("127.0.0.1", 443), Api)
context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
context.load_cert_chain("/etc/forge-stand-in/api.crt", "/etc/forge-stand-in/api.key")
server.socket = context.wrap_socket(server.socket, server_side=True)
server.serve_forever()
`;
/**
 * The runner of a slot: idle until /stand-in/jobs/<name> exists, busy for as
 * long as it does, then the job has ended and the forge drops the
 * registration, as it does a just-in-time runner's (unless /stand-in/keep
 * exists, and it stays listed), and the runner exits.
 */
const RUNNER = `#!/bin/sh
. /etc/ci-runner/runner.env
name=$HOST-$1
trap 'exit 143' TERM
while [ ! -e /stand-in/jobs/$name ]; do sleep 0.2 & wait $!; done
touch /stand-in/busy/$name
while [ -e /stand-in/jobs/$name ]; do sleep 0.2 & wait $!; done
rm -f /stand-in/busy/$name
[ -e /stand-in/keep ] || curl -fsS -X POST -d "{\\"name\\": \\"$name\\"}" https://api.github.com/__ended >/dev/null
`;
const CERTIFICATE = `set -eu
mkdir -p /etc/forge-stand-in && cd /etc/forge-stand-in
openssl req -x509 -newkey rsa:2048 -nodes -keyout ca.key -out ca.crt -days 2 -subj /CN=stand-in-ca 2>/dev/null
openssl req -newkey rsa:2048 -nodes -keyout api.key -out api.csr -subj /CN=api.github.com 2>/dev/null
printf 'subjectAltName=DNS:api.github.com\\nextendedKeyUsage=serverAuth\\n' >ext
openssl x509 -req -in api.csr -CA ca.crt -CAkey ca.key -CAcreateserial -out api.crt -days 2 -extfile ext 2>/dev/null
cp ca.crt /usr/local/share/ca-certificates/forge-stand-in.crt && update-ca-certificates >/dev/null
`;
const VALUES = {
  ci_owner: 'acme',
  actions_runners_slots: { repo: { count: 2, memory: '1g' }, delivery: { count: 1, memory: '512m' } },
  actions_runners_image: 'busybox:1.37',
  netbird_enabled: false,
  base_kernel_hardening: false,
};
const SLOTS = ['repo-1', 'repo-2', 'delivery-1'];
const OURS = SLOTS.map((slot) => `${NAME}-${slot}`);
/** Runners that are not this host's, by the names they have. */
const OTHERS = [
  // another host of the tenant
  'runner-b-repo-1',
  'runner-b-delivery-1',
  // one registered by hand
  'my-laptop',
  // a host whose name begins with this one's, and a name that is no slot's
  'runner-a-repo-repo-1',
  'runner-a-laptop',
  'runner-a',
  // the sizes of the released role, and a kind of no standard
  'runner-a-small-1',
  'runner-a-build-1',
];
const ORG = 'orgs/acme';
const REPO = 'repos/acme/shop';

let here = '';
let host = '';
let adminKey = '';

const onHost = (...command: string[]) => sh('docker', ['exec', host, ...command], here);
const shellOnHost = (line: string) => tryRun('docker', ['exec', host, 'sh', '-c', line], here);
const forge = (path: string, body?: unknown) =>
  onHost(
    'curl',
    '-fsS',
    ...(body === undefined ? [] : ['-X', 'POST', '-d', JSON.stringify(body)]),
    `https://api.github.com${path}`,
  );

before(async () => {
  here = await open('runner-unregister', { registry: false });
  put(here, {
    'image/Dockerfile': DOCKERFILE,
    'stand-in/bin/op': OP,
    'stand-in/forge.py': FORGE,
    'stand-in/runner': RUNNER,
  });
  for (const [field, value] of Object.entries(VAULT)) put(here, { [`stand-in/vault/acme-ci-host/${field}`]: value });
  await sh('chmod', ['+x', join(here, 'stand-in/bin/op'), join(here, 'stand-in/runner')], here);
  await sh('docker', ['build', '-q', '-t', IMAGE, join(here, 'image')], here);
  const started = (
    await sh(
      'docker',
      [
        'run',
        '-d',
        '--rm',
        '--name',
        `plx-newborn-${process.pid}-runner-unregister`,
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
  await until('the host to finish booting', async () => {
    const state = await tryRun('docker', ['exec', host, 'systemctl', 'is-system-running', '--wait'], here);
    return /^(running|degraded)$/m.test(state.output);
  });
  await onHost('sh', '-c', CERTIFICATE);
  await onHost('systemd-run', '--unit', 'forge-stand-in', 'python3', '/stand-in/forge.py');
  await onHost('sh', '-c', 'openssl genrsa -out /stand-in/vault/acme-ci-host/github-app/private-key 2048 2>/dev/null');
  await onHost('ssh-keygen', '-q', '-t', 'ed25519', '-N', '', '-C', 'ada@example.invalid', '-f', '/root/ada');
  adminKey = (await onHost('cat', '/root/ada.pub')).trim();
  const ran = await tryRun(
    'docker',
    [
      'exec',
      host,
      'env',
      `OP_SERVICE_ACCOUNT_TOKEN=${TOKEN}`,
      'PATH=/stand-in/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
      'ANSIBLE_COLLECTIONS_PATH=/collections',
      'ANSIBLE_NOCOLOR=1',
      'ansible-playbook',
      'plexus.ci.playbook',
      '-e',
      JSON.stringify({ ...VALUES, iam_admins: [{ name: 'ada', ssh_keys: [adminKey] }] }),
    ],
    here,
  );
  if (!ran.ok) throw new Error(`the playbook failed:\n${ran.output.slice(-6000)}`);
  // The slots run the stand-in runner in place of a container.
  await onHost(
    'sh',
    '-c',
    'mkdir -p /etc/systemd/system/ci-runner@.service.d && printf "[Service]\\nExecStart=\\nExecStart=/stand-in/runner %%i\\n" >/etc/systemd/system/ci-runner@.service.d/stand-in.conf && systemctl daemon-reload',
  );
});

after(async () => {
  // What the stand-ins made as root in the shared directory, which the test's own user could not remove.
  if (host)
    await shellOnHost(
      'rm -rf /stand-in/jobs /stand-in/busy /stand-in/refuse /stand-in/keep /stand-in/fail-list /stand-in/malformed /stand-in/fail-page-2 /stand-in/foreign-link /stand-in/race /stand-in/ghost /stand-in/hangup',
    );
  if (host) await tryRun('docker', ['rm', '-f', '-v', host], here);
  await close();
});

const unit = (slot: string) => `ci-runner@${slot}.service`;
const names = (listed: string[] | undefined) => [...(listed ?? [])].sort();
const state = async (): Promise<{
  runners: Record<string, string[]>;
  deleted: string[];
  registered: string[];
  tokens: number;
  unauthorized: number;
}> => JSON.parse(await forge('/__state'));
/** The slots that are running, as systemd has them. */
async function running() {
  const active: string[] = [];
  for (const slot of SLOTS)
    if (/^(active|activating)$/m.test((await shellOnHost(`systemctl is-active ${unit(slot)}`)).output))
      active.push(slot);
  return active;
}

/**
 * A host as an operator finds it: the forge lists `others` and, once the three
 * idle slots have registered, theirs, which come after, with the higher ids,
 * at the scope the host is configured for.
 */
async function fresh(others: string[] = OTHERS, base = ORG) {
  await shellOnHost(
    'systemctl stop "ci-runner@*"; rm -rf /stand-in/jobs /stand-in/busy /stand-in/refuse /stand-in/keep /stand-in/fail-list /stand-in/malformed /stand-in/fail-page-2 /stand-in/foreign-link /stand-in/race /stand-in/ghost /stand-in/hangup; mkdir -p /stand-in/jobs /stand-in/busy',
  );
  await forge('/__reset', {});
  await forge('/__add', { base, names: others });
  for (const slot of SLOTS) await onHost('systemctl', 'start', unit(slot));
  await until(
    'the three slots to register',
    async () => names((await state()).runners[base]).filter((n) => OURS.includes(n)).length === 3,
    60_000,
  );
}

/** The command, as the operator runs it on the host. */
const unregister = (...args: string[]) =>
  tryRun('docker', ['exec', host, 'env', 'POLL=1', 'ci-runner-unregister', ...args], here, {}, 120_000);

/** The last line of what the command printed. */
const last = (output: string) => output.trim().split('\n').pop() ?? '';

describe('a runner host takes its runners off the forge before it is destroyed', () => {
  test('with every slot idle, the command removes the runners of this host and no other, and the slots stay down', async () => {
    await fresh();
    const registered = (await state()).registered.length;
    const ran = await unregister();
    assert.equal(ran.ok, true, ran.output);
    assert.equal(last(ran.output), 'ci-runner-unregister: runner-a: removed 3, still listed 0', ran.output);
    const after = await state();
    assert.deepEqual(names(after.runners[ORG]), names(OTHERS));
    assert.deepEqual(names(after.deleted), names(OURS));
    assert.deepEqual(await running(), []);
    // The slots restart five seconds after an exit, as the unit says; none has registered since.
    await new Promise((resolve) => setTimeout(resolve, 7000));
    assert.deepEqual(await running(), []);
    assert.equal((await state()).registered.length, registered);
    // The units stay enabled, so that a reboot registers the host anew.
    for (const slot of SLOTS) assert.equal((await onHost('systemctl', 'is-enabled', unit(slot))).trim(), 'enabled');
  });

  test('a second run finds nothing, says so, and exits 0', async () => {
    const ran = await unregister();
    assert.equal(ran.ok, true, ran.output);
    assert.match(ran.output, /^ci-runner-unregister: the forge lists no runner of runner-a$/m);
    assert.equal(last(ran.output), 'ci-runner-unregister: runner-a: removed 0, still listed 0');
    assert.deepEqual(names((await state()).runners[ORG]), names(OTHERS));
  });

  test('for a host registered at one repository the command takes that repository’s runners', async () => {
    await shellOnHost("sed -i 's/^SCOPE=.*/SCOPE=repo/; s|^REPO=.*|REPO=acme/shop|' /etc/ci-runner/runner.env");
    try {
      await fresh(OTHERS, REPO);
      const ran = await unregister();
      assert.equal(ran.ok, true, ran.output);
      assert.equal(last(ran.output), 'ci-runner-unregister: runner-a: removed 3, still listed 0', ran.output);
      assert.deepEqual(names((await state()).runners[REPO]), names(OTHERS));
    } finally {
      await shellOnHost("sed -i 's/^SCOPE=.*/SCOPE=org/; s|^REPO=.*|REPO=|' /etc/ci-runner/runner.env");
    }
  });

  test('the forge’s listing in pages: a runner of this host on the second page is found, and so is one of a slot the host no longer has', async () => {
    const crowd = Array.from({ length: 120 }, (_, n) => `runner-c-repo-${n}`);
    await fresh([...crowd, ...OTHERS, 'runner-a-repo-9']);
    const ran = await unregister();
    assert.equal(ran.ok, true, ran.output);
    assert.equal(last(ran.output), 'ci-runner-unregister: runner-a: removed 4, still listed 0', ran.output);
    assert.deepEqual(names((await state()).runners[ORG]), names([...crowd, ...OTHERS]));
  });

  test('a removal the forge refuses is said, the others are removed all the same, the slots are down, and the exit code is not 0; once it is allowed a run removes it', async () => {
    await fresh();
    await onHost('sh', '-c', 'echo runner-a-repo-2 >/stand-in/refuse');
    const ran = await unregister();
    assert.equal(ran.ok, false, ran.output);
    assert.match(ran.output, /^ci-runner-unregister: the forge refused to remove runner-a-repo-2 \(HTTP 422\)$/m);
    assert.equal(last(ran.output), 'ci-runner-unregister: runner-a: removed 2, still listed 1', ran.output);
    assert.deepEqual(names((await state()).runners[ORG]), names([...OTHERS, 'runner-a-repo-2']));
    assert.deepEqual(await running(), []);
    await onHost('rm', '/stand-in/refuse');
    const again = await unregister();
    assert.equal(again.ok, true, again.output);
    assert.equal(last(again.output), 'ci-runner-unregister: runner-a: removed 1, still listed 0', again.output);
  });

  /** A job in flight on repo-1, as the forge sees it: its runner is busy. */
  async function jobOnRepo1() {
    await onHost('touch', `/stand-in/jobs/${NAME}-repo-1`);
    await until(
      'the job to start',
      async () => (await shellOnHost(`test -e /stand-in/busy/${NAME}-repo-1`)).ok,
      30_000,
    );
  }

  /** The command started in the background, as an operator leaves it waiting; its output and exit code are files on the host. */
  async function startInBackground(poll = 1) {
    await onHost('rm', '-f', '/tmp/unregister.out', '/tmp/unregister.rc');
    await tryRun(
      'docker',
      [
        'exec',
        '-d',
        host,
        'sh',
        '-c',
        `POLL=${poll} ci-runner-unregister >/tmp/unregister.out 2>&1; echo $? >/tmp/unregister.rc`,
      ],
      here,
    );
  }
  const printed = async () => (await shellOnHost('cat /tmp/unregister.out')).output;
  const exited = async () => (await shellOnHost('test -e /tmp/unregister.rc')).ok;
  const exitCode = async () => (await onHost('cat', '/tmp/unregister.rc')).trim();
  const waitsFor = (slot: string) =>
    until(
      'the command to say what it waits for',
      async () => new RegExp(`waiting for the jobs of ${slot}`).test(await printed()),
      30_000,
    );

  test('a listing the forge fails during the wait is an error: the command says so, stops nothing for it, exits non-zero, and the job runs on', async () => {
    await fresh();
    await jobOnRepo1();
    await startInBackground();
    await waitsFor('repo-1');
    await onHost('touch', '/stand-in/fail-list');
    await until('the command to end', exited, 60_000);
    assert.notEqual(await exitCode(), '0');
    const said = await printed();
    assert.match(
      said,
      /^ci-runner-unregister: the forge's listing answered HTTP 500; no slot was stopped because of it$/m,
    );
    assert.doesNotMatch(said, /stopped repo-1|still listed/);
    assert.deepEqual(await running(), ['repo-1']);
    assert.equal((await shellOnHost(`test -e /stand-in/busy/${NAME}-repo-1`)).ok, true);
    await onHost('rm', '-f', '/stand-in/fail-list', `/stand-in/jobs/${NAME}-repo-1`);
  });

  test('a token the forge has expired during the wait is replaced by a new login, and the wait goes on to the end of the job', async () => {
    await fresh();
    await jobOnRepo1();
    await startInBackground();
    await waitsFor('repo-1');
    const issued = (await state()).tokens;
    await forge('/__expire', {});
    await until('the command to log in again', async () => (await state()).tokens > issued, 30_000);
    assert.equal(await exited(), false, await printed());
    assert.deepEqual(await running(), ['repo-1']);
    await onHost('rm', `/stand-in/jobs/${NAME}-repo-1`);
    await until('the command to end', exited, 60_000);
    assert.equal(await exitCode(), '0', await printed());
    assert.equal(last(await printed()), 'ci-runner-unregister: runner-a: removed 2, still listed 0');
  });

  test('an idle runner is removed before its slot is stopped: where the forge refuses because the runner has just taken a job, its slot is waited for and the job runs to its end', async () => {
    await fresh();
    await onHost('sh', '-c', `echo ${NAME}-repo-1 >/stand-in/race`);
    await startInBackground();
    await waitsFor('repo-1');
    assert.deepEqual(await running(), ['repo-1']);
    assert.equal((await shellOnHost(`test -e /stand-in/busy/${NAME}-repo-1`)).ok, true);
    assert.equal(await exited(), false);
    await onHost('rm', `/stand-in/jobs/${NAME}-repo-1`);
    await until('the command to end', exited, 60_000);
    assert.equal(await exitCode(), '0', await printed());
    assert.equal(last(await printed()), 'ci-runner-unregister: runner-a: removed 2, still listed 0');
    // The job ended by itself, not by a stop: its runner left no busy mark.
    assert.equal((await shellOnHost(`test -e /stand-in/busy/${NAME}-repo-1`)).ok, false);
  });

  test('two runs at once: the second says one is running and exits non-zero, the first keeps the restarts off; a run after a killed one lifts what it left', async () => {
    await fresh();
    await jobOnRepo1();
    await startInBackground();
    await waitsFor('repo-1');
    const second = await unregister();
    assert.equal(second.ok, false, second.output);
    assert.match(second.output, /^ci-runner-unregister: another ci-runner-unregister is running on this host$/m);
    assert.equal((await onHost('systemctl', 'show', '-p', 'Restart', unit('repo-1'))).trim(), 'Restart=no');
    assert.deepEqual(await running(), ['repo-1']);
    // Killed with SIGKILL, the first leaves its drop-in, as its header says.
    await onHost('pkill', '-9', '-f', '^/bin/bash /usr/local/sbin/ci-runner-unregister');
    assert.equal((await onHost('systemctl', 'show', '-p', 'Restart', unit('repo-1'))).trim(), 'Restart=no');
    await onHost('rm', `/stand-in/jobs/${NAME}-repo-1`);
    await until('the slot to end with its job', async () => (await running()).length === 0, 30_000);
    const third = await unregister();
    assert.equal(third.ok, true, third.output);
    assert.equal(last(third.output), 'ci-runner-unregister: runner-a: removed 0, still listed 0');
    assert.equal((await onHost('systemctl', 'show', '-p', 'Restart', unit('repo-1'))).trim(), 'Restart=always');
    assert.equal((await shellOnHost('ls /run/systemd/system/ci-runner@.service.d')).ok, false);
  });

  test('a removal that fails says what failed: refused, not found, no answer', async () => {
    await fresh();
    await onHost(
      'sh',
      '-c',
      `echo ${NAME}-repo-1 >/stand-in/refuse; echo ${NAME}-repo-2 >/stand-in/ghost; echo ${NAME}-delivery-1 >/stand-in/hangup`,
    );
    const ran = await unregister();
    assert.equal(ran.ok, false, ran.output);
    assert.match(ran.output, /^ci-runner-unregister: the forge refused to remove runner-a-repo-1 \(HTTP 422\)$/m);
    assert.match(ran.output, /^ci-runner-unregister: the forge has no runner runner-a-repo-2 to remove \(HTTP 404\)$/m);
    assert.match(ran.output, /^ci-runner-unregister: no answer from the forge removing runner-a-delivery-1$/m);
    assert.equal(last(ran.output), 'ci-runner-unregister: runner-a: removed 0, still listed 2', ran.output);
  });

  test('a listing that is no list of runners is an error, as a failed one is: the job runs on', async () => {
    await fresh();
    await jobOnRepo1();
    await startInBackground();
    await waitsFor('repo-1');
    await onHost('touch', '/stand-in/malformed');
    await until('the command to end', exited, 60_000);
    assert.notEqual(await exitCode(), '0');
    assert.match(await printed(), /^ci-runner-unregister: the forge's listing is not what its documentation says; /m);
    assert.doesNotMatch(await printed(), /still listed/);
    assert.deepEqual(await running(), ['repo-1']);
    await onHost('rm', '-f', '/stand-in/malformed', `/stand-in/jobs/${NAME}-repo-1`);
  });

  test('a page of the listing that fails after the first is an error: the command has stopped no slot and exits non-zero', async () => {
    const crowd = Array.from({ length: 120 }, (_, n) => `runner-c-repo-${n}`);
    await fresh([...crowd, ...OTHERS]);
    await onHost('touch', '/stand-in/fail-page-2');
    const ran = await unregister();
    assert.equal(ran.ok, false, ran.output);
    assert.match(ran.output, /^ci-runner-unregister: the forge's listing answered HTTP 500; /m);
    assert.doesNotMatch(ran.output, /still listed|stopped (repo|delivery)/);
    assert.deepEqual((await running()).sort(), [...SLOTS].sort());
  });

  test('a next page named outside the forge is an error, not the end of the listing', async () => {
    const crowd = Array.from({ length: 120 }, (_, n) => `runner-c-repo-${n}`);
    await fresh([...crowd, ...OTHERS]);
    await onHost('touch', '/stand-in/foreign-link');
    const ran = await unregister();
    assert.equal(ran.ok, false, ran.output);
    assert.match(
      ran.output,
      /^ci-runner-unregister: the forge's listing names a next page outside https:\/\/api\.github\.com; /m,
    );
    assert.doesNotMatch(ran.output, /still listed|stopped (repo|delivery)/);
    assert.deepEqual((await running()).sort(), [...SLOTS].sort());
  });

  test('a new login that fails during the wait is an error: nothing is stopped and the job runs on', async () => {
    await fresh();
    await jobOnRepo1();
    await startInBackground();
    await waitsFor('repo-1');
    await onHost('mv', '/etc/ci-runner/app.pem', '/etc/ci-runner/app.pem.away');
    try {
      await forge('/__expire', {});
      await until('the command to end', exited, 60_000);
    } finally {
      await onHost('mv', '/etc/ci-runner/app.pem.away', '/etc/ci-runner/app.pem');
    }
    assert.notEqual(await exitCode(), '0');
    assert.match(await printed(), /^ci-runner-unregister: logging in to the forge as the App failed$/m);
    assert.doesNotMatch(await printed(), /answered 401|stopped|still listed/);
    assert.deepEqual(await running(), ['repo-1']);
    await onHost('rm', `/stand-in/jobs/${NAME}-repo-1`);
  });

  test('a refusal for a runner that is busy while its slot is not running is given up, not waited for', async () => {
    await fresh();
    // The slot is down and its runner is still listed, as after a reboot of a host.
    await onHost('systemctl', 'stop', unit('repo-1'));
    await onHost('sh', '-c', `echo ${NAME}-repo-1 >/stand-in/race`);
    const ran = await tryRun('docker', ['exec', host, 'env', 'POLL=1', 'ci-runner-unregister'], here, {}, 30_000);
    assert.equal(ran.ok, false, ran.output);
    assert.doesNotMatch(ran.output, /waiting for/);
    assert.equal(last(ran.output), 'ci-runner-unregister: runner-a: removed 2, still listed 1', ran.output);
  });

  for (const [keeps, what] of [
    [false, 'the forge drops it as the job ends'],
    [true, 'it stays listed as the job ends'],
  ] as const)
    test(`a slot with a job in flight is waited for, the others are removed at once, the runner is gone when the job has ended (${what}), and the slot does not register again`, async () => {
      await fresh();
      if (keeps) await onHost('touch', '/stand-in/keep');
      await jobOnRepo1();
      const registered = (await state()).registered.length;
      // A look comes every eight seconds, longer than the five the unit waits to restart: a slot whose job
      // has ended is seen as it is, not as the look after a restart finds it.
      await startInBackground(8);
      await waitsFor('repo-1');
      assert.equal((await onHost('systemctl', 'show', '-p', 'Restart', unit('repo-1'))).trim(), 'Restart=no');
      // The idle slots are gone, the busy one runs with its runner listed, and the command has not ended.
      assert.deepEqual(await running(), ['repo-1']);
      assert.deepEqual(names((await state()).runners[ORG]), names([...OTHERS, `${NAME}-repo-1`]));
      assert.equal(await exited(), false);
      await onHost('rm', `/stand-in/jobs/${NAME}-repo-1`);
      await until('the command to end', exited, 60_000);
      assert.equal(await exitCode(), '0', await printed());
      assert.equal(last(await printed()), `ci-runner-unregister: runner-a: removed ${keeps ? 3 : 2}, still listed 0`);
      assert.deepEqual(names((await state()).runners[ORG]), names(OTHERS));
      assert.deepEqual(await running(), []);
      await new Promise((resolve) => setTimeout(resolve, 7000));
      assert.deepEqual(await running(), []);
      assert.equal((await state()).registered.length, registered);
      // The command leaves nothing of its own behind: the slots restart after an exit again.
      assert.equal((await shellOnHost('ls /run/systemd/system/ci-runner@.service.d')).ok, false);
      assert.equal((await onHost('systemctl', 'show', '-p', 'Restart', unit('repo-1'))).trim(), 'Restart=always');
    });

  test('with --now every slot is stopped, a job in flight included, and every runner removed', async () => {
    await fresh();
    await jobOnRepo1();
    const ran = await unregister('--now');
    assert.equal(ran.ok, true, ran.output);
    assert.match(ran.output, /^ci-runner-unregister: stopped repo-1 with its job running$/m);
    assert.equal(last(ran.output), 'ci-runner-unregister: runner-a: removed 3, still listed 0', ran.output);
    assert.deepEqual(names((await state()).runners[ORG]), names(OTHERS));
    assert.deepEqual(await running(), []);
  });

  test('a slot that is up with no runner listed (the forge dropped it) is stopped all the same', async () => {
    await fresh();
    await forge('/__ended', { name: `${NAME}-repo-2` });
    const ran = await unregister();
    assert.equal(ran.ok, true, ran.output);
    assert.match(ran.output, /^ci-runner-unregister: stopped repo-2$/m);
    assert.equal(last(ran.output), 'ci-runner-unregister: runner-a: removed 2, still listed 0', ran.output);
    assert.deepEqual(await running(), []);
  });

  test('it is refused to anyone but root, and with an argument it does not know, and in both cases touches nothing', async () => {
    await fresh();
    const user = await tryRun('docker', ['exec', '-u', 'nobody', host, '/usr/local/sbin/ci-runner-unregister'], here);
    assert.equal(user.ok, false);
    assert.match(user.output, /^ci-runner-unregister: run as root$/m);
    for (const args of [['--bogus'], ['--now', 'extra']]) {
      const ran = await unregister(...args);
      assert.equal(ran.ok, false, ran.output);
      assert.match(ran.output, /^usage: ci-runner-unregister \[--now\]$/m);
    }
    assert.deepEqual((await running()).sort(), [...SLOTS].sort());
    assert.deepEqual(names((await state()).deleted), []);
  });

  test('after the command a restart of the slots registers the host anew', async () => {
    const before = (await state()).registered.length;
    await onHost('systemctl', 'restart', ...SLOTS.map(unit));
    await until('the slots to register', async () => (await state()).registered.length === before + 3, 60_000);
    assert.deepEqual(names((await state()).runners[ORG]), names([...OTHERS, ...OURS]));
    assert.deepEqual((await running()).sort(), [...SLOTS].sort());
  });
});
