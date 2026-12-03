// What a runner host mails its tenant, set up by one run of plexus.ci.playbook
// on itself as runner-host.test.ts sets one up (its header says how), with the
// same stand-ins for the vault's CLI and the forge, and two more: a mail relay
// on the host's loopback that takes STARTTLS and AUTH, as a tenant's relay
// does, and records every message it is handed, and a runner that waits for a
// job that never comes, in place of a slot's container. The forge refuses to
// mint a slot's runner config, or keeps the minting waiting, when the test
// says so. The relay's address, credentials, sender and recipient are the
// vault's item mail-relay.
//
// A host whose vault has no mail-relay, or one that lacks a field, leaves one
// empty, names a port that is no number or a mode Postfix does not know, is
// set up all the same, runs its slots, and says in its journal that it sends
// no mail and why; a field given on the command line counts. So is a host whose mail role fails, here
// on a Postfix that cannot be installed. With the item, the host mails
// through the relay, with the item's credentials, from its sender to its
// recipient, and takes no mail over SMTP from what shares its loopback, the
// slots included: one mail for a unit that fails (BuildKit, a cache server, a
// slot's container), one for a disk fuller than the threshold whatever the
// housekeeping failed at before, none for a slot whose minting failed once,
// and one, saying for how long, for a slot whose minting has failed for
// longer than the threshold the run gives (actions_runners_slot_alert_after),
// whatever its container failed at before; never one per attempt. The row of
// failed mintings fails towards mailing: a row that holds no number or a
// threshold that is none mails at once, a stop between two attempts leaves no
// row for the next start, and a minting systemd ends for its time counts. A
// relay that refuses is said in the journal, and the host is set up all the
// same. The SMTP port on loopback opens again and closes again with
// mail_loopback_smtp. Nothing reaches a real vault, App, relay or mailbox.
// Needs Docker and the network, as the newborns do.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { close, open, put, sh, tryRun, until } from './helpers.ts';

const WORKSPACE = join(import.meta.dirname, '..');
const NAME = 'runner-a';
const IMAGE = 'plx-newborn-runner-host-ansible:trixie';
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
/** The item that names the relay, which the vault holds from the second run on. */
const RELAY: Record<string, string> = {
  'mail-relay/server': '127.0.0.1',
  'mail-relay/port': '2525',
  'mail-relay/mode': 'starttls',
  'mail-relay/username': 'vault-relay-username',
  'mail-relay/password': 'vault-relay-password',
  'mail-relay/from-address': 'ci-hosts@example.org',
  'mail-relay/mailto': 'alerts@example.org',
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
 * The forge, as far as ci-runner-jit asks it. A minting is refused (500) while
 * /var/lib/stand-in/refuse-mint says `always`, or as many times as the number
 * it holds, and keeps it waiting for a minute while /var/lib/stand-in/hang-mint
 * exists; each minting it answers, and each it refuses, is a line of a log.
 */
const FORGE = `import http.server, json, os, ssl, time
REFUSE = "/var/lib/stand-in/refuse-mint"
def refused():
    try:
        left = open(REFUSE).read().strip()
    except FileNotFoundError:
        return False
    if left == "always": return True
    if int(left) <= 0: return False
    open(REFUSE, "w").write(str(int(left) - 1))
    return True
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
            if os.path.exists("/var/lib/stand-in/hang-mint"): time.sleep(60)
            refuse = refused()
            with open("/var/log/forge-stand-in.jsonl", "a") as log:
                log.write(json.dumps({"name": json.loads(body)["name"], "refused": refuse}) + "\\n")
            if refuse: return self.answer(500, {"message": "stand-in refuses"})
            return self.answer(201, {"encoded_jit_config": "e30="})
        self.answer(404, {})
    def log_message(self, *args): pass
server = http.server.ThreadingHTTPServer(("127.0.0.1", 443), Api)
context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
context.load_cert_chain("/etc/forge-stand-in/api.crt", "/etc/forge-stand-in/api.key")
server.socket = context.wrap_socket(server.socket, server_side=True)
server.serve_forever()
`;
/**
 * The tenant's mail relay on 127.0.0.1:2525: STARTTLS with a certificate of
 * its own, then AUTH PLAIN or LOGIN, which it refuses (535) while
 * /var/lib/stand-in/relay-refuse exists; a message only after AUTH. Each
 * message it takes is a line of a log: the credentials, the envelope, the text.
 */
const RELAY_SERVER = `import base64, json, os, re, socketserver, ssl
CONTEXT = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
CONTEXT.load_cert_chain("/etc/relay-stand-in/relay.crt", "/etc/relay-stand-in/relay.key")
class Session(socketserver.StreamRequestHandler):
    def reply(self, line):
        self.wfile.write((line + "\\r\\n").encode())
        self.wfile.flush()
    def read(self):
        return self.rfile.readline().decode(errors="replace").rstrip("\\r\\n")
    def handle(self):
        tls, auth, sender, recipients = False, None, None, []
        self.reply("220 relay.example.org ESMTP stand-in")
        while True:
            line = self.read()
            if not line: return
            verb, _, arg = line.partition(" ")
            verb = verb.upper()
            if verb in ("EHLO", "HELO"):
                offers = ["relay.example.org"] + (["AUTH PLAIN LOGIN"] if tls else ["STARTTLS"])
                for i, offer in enumerate(offers): self.reply(("250 " if i == len(offers) - 1 else "250-") + offer)
            elif verb == "STARTTLS" and not tls:
                self.reply("220 2.0.0 go ahead")
                self.connection = CONTEXT.wrap_socket(self.connection, server_side=True)
                self.rfile = self.connection.makefile("rb")
                self.wfile = self.connection.makefile("wb")
                tls = True
            elif verb == "AUTH" and tls:
                mechanism, _, initial = arg.partition(" ")
                if mechanism.upper() == "PLAIN":
                    if not initial:
                        self.reply("334 ")
                        initial = self.read()
                    _, username, password = base64.b64decode(initial).decode().split("\\0")
                else:
                    self.reply("334 VXNlcm5hbWU6")
                    username = base64.b64decode(self.read()).decode()
                    self.reply("334 UGFzc3dvcmQ6")
                    password = base64.b64decode(self.read()).decode()
                if os.path.exists("/var/lib/stand-in/relay-refuse"):
                    self.reply("535 5.7.8 Authentication credentials invalid")
                else:
                    auth = {"username": username, "password": password}
                    self.reply("235 2.7.0 Authentication successful")
            elif verb == "MAIL":
                if not auth:
                    self.reply("530 5.7.0 Authentication required")
                    continue
                sender, recipients = re.search(r"<([^>]*)>", arg).group(1), []
                self.reply("250 2.1.0 Ok")
            elif verb == "RCPT":
                recipients.append(re.search(r"<([^>]*)>", arg).group(1))
                self.reply("250 2.1.5 Ok")
            elif verb == "DATA":
                self.reply("354 End data with <CR><LF>.<CR><LF>")
                text = []
                while True:
                    data = self.read()
                    if data == ".": break
                    text.append(data[1:] if data.startswith("..") else data)
                with open("/var/log/relay-stand-in.jsonl", "a") as log:
                    log.write(json.dumps({"auth": auth, "from": sender, "to": recipients, "text": "\\n".join(text)}) + "\\n")
                self.reply("250 2.0.0 Ok: queued")
            elif verb == "RSET":
                sender, recipients = None, []
                self.reply("250 2.0.0 Ok")
            elif verb == "NOOP":
                self.reply("250 2.0.0 Ok")
            elif verb == "QUIT":
                self.reply("221 2.0.0 Bye")
                return
            else:
                self.reply("502 5.5.2 Error: command not recognized")
class Server(socketserver.ThreadingTCPServer):
    allow_reuse_address = True
    daemon_threads = True
Server(("127.0.0.1", 2525), Session).serve_forever()
`;
/** A slot's runner, waiting for a job that never comes; a stop ends it as docker run reports SIGTERM. */
const RUNNER = `#!/bin/sh
trap 'exit 143' TERM
while :; do sleep 1 & wait $!; done
`;
const CERTIFICATES = `set -eu
mkdir -p /etc/forge-stand-in && cd /etc/forge-stand-in
openssl req -x509 -newkey rsa:2048 -nodes -keyout ca.key -out ca.crt -days 2 -subj /CN=stand-in-ca 2>/dev/null
openssl req -newkey rsa:2048 -nodes -keyout api.key -out api.csr -subj /CN=api.github.com 2>/dev/null
printf 'subjectAltName=DNS:api.github.com\\nextendedKeyUsage=serverAuth\\n' >ext
openssl x509 -req -in api.csr -CA ca.crt -CAkey ca.key -CAcreateserial -out api.crt -days 2 -extfile ext 2>/dev/null
cp ca.crt /usr/local/share/ca-certificates/forge-stand-in.crt && update-ca-certificates >/dev/null
mkdir -p /etc/relay-stand-in && cd /etc/relay-stand-in
openssl req -x509 -newkey rsa:2048 -nodes -keyout relay.key -out relay.crt -days 2 -subj /CN=relay.example.org 2>/dev/null
mkdir -p /var/lib/stand-in
`;
/** The threshold the run gives, in seconds: past it a slot that cannot mint mails. */
const ALERT_AFTER = 60;
const VALUES = {
  ci_owner: 'acme',
  actions_runners_slots: { repo: { count: 1, memory: '1g' } },
  actions_runners_image: 'busybox:1.37',
  netbird_enabled: false,
  base_kernel_hardening: false,
  actions_runners_slot_alert_after: ALERT_AFTER,
};
const SLOT = 'ci-runner@repo-1.service';
/** The unit that says a slot cannot register, of a mail budget apart from the slot's. */
const CANNOT = 'ci-runner-cannot-register@repo-1.service';
/** The row of the slot's failed mintings. */
const ROW = '/run/ci-runner/repo-1.failing';

let here = '';
let host = '';
let adminKey = '';

const onHost = (...command: string[]) => sh('docker', ['exec', host, ...command], here);
const shellOnHost = (line: string) => tryRun('docker', ['exec', host, 'sh', '-c', line], here);

before(async () => {
  here = await open('runner-host-mail', { registry: false });
  put(here, {
    'image/Dockerfile': DOCKERFILE,
    'stand-in/bin/op': OP,
    'stand-in/forge.py': FORGE,
    'stand-in/relay.py': RELAY_SERVER,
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
        `plx-newborn-${process.pid}-runner-host-mail`,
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
  await onHost('sh', '-c', CERTIFICATES);
  await onHost('systemd-run', '--unit', 'forge-stand-in', 'python3', '/stand-in/forge.py');
  await onHost('systemd-run', '--unit', 'relay-stand-in', 'python3', '/stand-in/relay.py');
  await onHost('sh', '-c', 'openssl genrsa -out /stand-in/vault/acme-ci-host/github-app/private-key 2048 2>/dev/null');
  await onHost('ssh-keygen', '-q', '-t', 'ed25519', '-N', '', '-C', 'ada@example.invalid', '-f', '/root/ada');
  adminKey = (await onHost('cat', '/root/ada.pub')).trim();
  // The slots run the stand-in runner in place of a container, from their first start.
  await onHost(
    'sh',
    '-c',
    'mkdir -p /etc/systemd/system/ci-runner@.service.d && printf "[Service]\\nExecStart=\\nExecStart=/stand-in/runner %%i\\n" >/etc/systemd/system/ci-runner@.service.d/stand-in.conf',
  );
});

after(async () => {
  if (host) await tryRun('docker', ['rm', '-f', '-v', host], here);
  await close();
});

/** One run of the playbook on the host as its user-data starts it; unfailing. */
async function play(args: string[] = []) {
  return tryRun(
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
      ...args,
    ],
    here,
  );
}

interface Mail {
  auth: { username: string; password: string } | null;
  from: string;
  to: string[];
  text: string;
}
/** A message's headers and its body as read, decoded where it is quoted-printable (systemctl's status is UTF-8). */
function readable(text: string): string {
  const end = text.indexOf('\n\n');
  const [head, body] = end < 0 ? [text, ''] : [text.slice(0, end), text.slice(end + 2)];
  if (!/^Content-Transfer-Encoding: quoted-printable$/im.test(head)) return text;
  const bytes = body
    .replace(/=\n/g, '')
    .replace(/=([0-9A-F]{2})/g, (_, hex) => String.fromCharCode(Number.parseInt(hex, 16)));
  return `${head}\n\n${Buffer.from(bytes, 'latin1').toString('utf8')}`;
}
/** Every message the relay has taken, its text readable. */
async function mails(): Promise<Mail[]> {
  const log = (await shellOnHost('cat /var/log/relay-stand-in.jsonl 2>/dev/null')).output.trim();
  if (!log) return [];
  return log.split('\n').map((line) => {
    const mail: Mail = JSON.parse(line);
    return { ...mail, text: readable(mail.text) };
  });
}
/** The messages whose subject names the unit. */
const about = async (unit: string) =>
  (await mails()).filter((mail) => new RegExp(`^Subject: .*${unit.replace(/[.@]/g, '\\$&')}`, 'm').test(mail.text));
/** Until the relay has one message about the unit; that message. */
async function oneMailAbout(unit: string, limit = 90_000): Promise<Mail> {
  await until(`a mail about ${unit}`, async () => (await about(unit)).length > 0, limit);
  return (await about(unit))[0] as Mail;
}
/** Until nothing is left to send: no failure mail being written, and Postfix's queue empty. */
async function settled() {
  await until(
    'the host to have sent what it had',
    async () => {
      const writing = await shellOnHost('systemctl list-units --plain --no-legend "failure-mail@*" --state=activating');
      const queue = await shellOnHost('mailq');
      return writing.output.trim() === '' && /Mail queue is empty/.test(queue.output);
    },
    120_000,
  );
}
/** A slot's mintings the forge answered or refused, in order. */
async function mintings(): Promise<{ name: string; refused: boolean }[]> {
  const log = (await shellOnHost('cat /var/log/forge-stand-in.jsonl 2>/dev/null')).output.trim();
  return log ? log.split('\n').map((line) => JSON.parse(line)) : [];
}
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/** What the playbook said last in the journal. */
const lastSaid = async () =>
  (await onHost('journalctl', '--no-pager', '-t', 'plexus-ci', '-o', 'cat', '-n', '1')).trim();
/** Until the slot runs. */
const slotRuns = () =>
  until(
    'the slot to run again',
    async () => (await shellOnHost(`systemctl is-active ${SLOT}`)).output.trim() === 'active',
    180_000,
  );

describe('a runner host mails its tenant', () => {
  test('a host whose vault has no item mail-relay is set up all the same, runs its slots, and says in its journal that it sends no mail', async () => {
    const ran = await play();
    assert.equal(ran.ok, true, ran.output.slice(-6000));
    assert.equal((await onHost('systemctl', 'is-active', SLOT, 'ci-buildkit')).trim(), 'active\nactive');
    const journal = await onHost('journalctl', '--no-pager', '-t', 'plexus-ci');
    assert.match(journal, /sends no mail/);
    assert.match(journal, /acme-ci-host/);
    assert.match(journal, /mail-relay/);
    assert.equal((await shellOnHost('dpkg -s postfix')).ok, false);
  });

  test('an item that lacks a field, leaves one empty, names a port that is no number or an unknown mode is no item: the run passes and the journal says what is wrong; a field given on the command line counts', async () => {
    const partial: Record<string, string> = {
      ...RELAY,
      'mail-relay/username': '',
      'mail-relay/port': 'twenty-five',
      'mail-relay/mode': 'pigeon',
    };
    delete partial['mail-relay/mailto'];
    for (const [field, value] of Object.entries(partial))
      put(here, { [`stand-in/vault/acme-ci-host/${field}`]: value });
    try {
      const ran = await play(['-e', JSON.stringify({ ci_mail_mailto: 'alerts@example.org' })]);
      assert.equal(ran.ok, true, ran.output.slice(-6000));
      assert.equal((await onHost('systemctl', 'is-active', SLOT)).trim(), 'active');
      const said = await lastSaid();
      assert.match(said, /sends no mail/);
      assert.match(said, /\busername\b/);
      assert.match(said, /\btwenty-five\b/);
      assert.match(said, /\bpigeon\b/);
      assert.doesNotMatch(said, /mailto/);
      assert.equal((await shellOnHost('dpkg -s postfix')).ok, false);
    } finally {
      await onHost('rm', '-r', '/stand-in/vault/acme-ci-host/mail-relay');
    }
  });

  test('a mail role that fails, as where Postfix cannot be installed, fails no run: the slots run, and the journal says the host sends no mail', async () => {
    for (const [field, value] of Object.entries(RELAY)) put(here, { [`stand-in/vault/acme-ci-host/${field}`]: value });
    await onHost(
      'sh',
      '-c',
      'printf "Package: postfix\\nPin: version *\\nPin-Priority: -1\\n" >/etc/apt/preferences.d/stand-in-no-postfix',
    );
    try {
      const ran = await play();
      assert.equal(ran.ok, true, ran.output.slice(-6000));
      assert.equal((await onHost('systemctl', 'is-active', SLOT)).trim(), 'active');
      const said = await lastSaid();
      assert.match(said, /sends no mail/);
      assert.match(said, /plexus\.host\.mail/);
      assert.equal((await shellOnHost('dpkg -s postfix')).ok, false);
    } finally {
      await onHost('rm', '/etc/apt/preferences.d/stand-in-no-postfix');
    }
  });

  test('with the item, a run at -vvv passes and prints none of it, and the host takes no mail over SMTP from its loopback, which the slots share', async () => {
    for (const [field, value] of Object.entries(RELAY)) put(here, { [`stand-in/vault/acme-ci-host/${field}`]: value });
    const ran = await play(['-vvv']);
    assert.equal(ran.ok, true, ran.output.slice(-6000));
    for (const field of ['username', 'password'])
      assert.equal(ran.output.includes(RELAY[`mail-relay/${field}`] ?? '?'), false, field);
    assert.equal((await onHost('systemctl', 'is-active', 'postfix')).trim(), 'active');
    assert.equal((await onHost('ss', '-Hltn', 'sport = :25')).trim(), '');
  });

  test('a unit that fails, BuildKit or a cache server, is one mail each, through the relay with the item’s credentials, from its sender to its recipient', async () => {
    for (const unit of ['ci-buildkit.service', 'ci-turbo-cache@shared.service']) {
      await onHost('systemctl', 'kill', '--signal=SIGKILL', unit);
      const mail = await oneMailAbout(unit);
      assert.deepEqual(mail.auth, { username: 'vault-relay-username', password: 'vault-relay-password' });
      assert.equal(mail.from, 'ci-hosts@example.org');
      assert.deepEqual(mail.to, ['alerts@example.org']);
      assert.match(mail.text, new RegExp(`^Subject: \\[${NAME}\\] `, 'm'));
    }
    await settled();
    assert.equal((await about('ci-buildkit.service')).length, 1);
    assert.equal((await about('ci-turbo-cache@shared.service')).length, 1);
  });

  test('a disk fuller than the threshold is one mail that says how full, however often it is found, and whatever the housekeeping failed at before that day', async () => {
    // The disk is the test machine's: the threshold goes under what it holds instead.
    const used = Number((await onHost('sh', '-c', "df --output=pcent / | tail -1 | tr -dc '0-9'")).trim());
    const threshold = Math.max(used - 1, 0);
    const units = '/etc/systemd/system';
    await onHost(
      'sh',
      '-c',
      `mkdir -p ${units}/ci-runner-housekeeping.service.d ${units}/ci-runner-disk.service.d && printf "[Service]\\nEnvironment=IMAGE=127.0.0.1:9/nowhere:1\\n" >${units}/ci-runner-housekeeping.service.d/stand-in.conf && printf "[Service]\\nEnvironment=DISK_ALERT_PERCENT=${threshold}\\n" >${units}/ci-runner-disk.service.d/stand-in.conf && systemctl daemon-reload`,
    );
    try {
      // A pull that fails, earlier the same day: the housekeeping's one mail of the day.
      assert.equal((await shellOnHost('systemctl start ci-runner-housekeeping.service')).ok, false);
      await oneMailAbout('ci-runner-housekeeping.service');
      for (let run = 0; run < 2; run++)
        assert.equal((await shellOnHost('systemctl start ci-runner-disk.service')).ok, false);
      const mail = await oneMailAbout('ci-runner-disk.service');
      assert.match(mail.text, /root file system \d+% used/);
      assert.match(mail.text, new RegExp(`above ${threshold}%`));
      await settled();
      assert.equal((await about('ci-runner-disk.service')).length, 1);
      assert.equal((await about('ci-runner-housekeeping.service')).length, 1);
    } finally {
      await shellOnHost(
        `rm -r ${units}/ci-runner-housekeeping.service.d ${units}/ci-runner-disk.service.d; systemctl daemon-reload; systemctl reset-failed ci-runner-housekeeping.service ci-runner-disk.service`,
      );
    }
  });

  test('a slot whose container fails is one mail at once, as any unit', async () => {
    await onHost('systemctl', 'kill', '--signal=SIGKILL', '--kill-whom=main', SLOT);
    await oneMailAbout(SLOT, 60_000);
    await settled();
    assert.equal((await about(SLOT)).length, 1);
    await slotRuns();
  });

  test('a slot whose minting fails once mails nobody; one whose minting has failed for longer than the threshold mails once, saying for how long, although its container failed the same day', async () => {
    const before = (await mintings()).length;
    // One failed attempt: ci-runner-jit asks three times before it gives up.
    await onHost('sh', '-c', 'echo 3 >/var/lib/stand-in/refuse-mint');
    await onHost('systemctl', 'restart', '--no-block', SLOT);
    await until(
      'the slot to mint again after one failed attempt',
      async () => {
        const since = (await mintings()).slice(before);
        return since.some((minting) => minting.refused) && since.at(-1)?.refused === false;
      },
      180_000,
    );
    await until(
      'the slot to run again',
      async () => (await shellOnHost(`systemctl is-active ${SLOT}`)).output.trim() === 'active',
    );
    await sleep((ALERT_AFTER + 15) * 1000);
    await settled();
    assert.equal((await about(SLOT)).length, 1, 'the container’s mail alone');
    assert.deepEqual(await about(CANNOT), []);

    await onHost('sh', '-c', 'echo always >/var/lib/stand-in/refuse-mint');
    try {
      const refusedFrom = Date.now();
      await onHost('systemctl', 'restart', '--no-block', SLOT);
      const mail = await oneMailAbout(CANNOT, 5 * 60_000);
      assert.ok(Date.now() - refusedFrom >= ALERT_AFTER * 1000, 'mailed before the threshold');
      assert.match(mail.text, /has failed .*for 1 min/);
      // Two more attempts, each refused: no further mail.
      const attempts = (await mintings()).length;
      await until('two more refused attempts', async () => (await mintings()).length >= attempts + 6, 180_000);
      await settled();
      assert.equal((await about(CANNOT)).length, 1);
      assert.equal((await about(SLOT)).length, 1, 'the container’s mail alone');
    } finally {
      await onHost('rm', '-f', '/var/lib/stand-in/refuse-mint');
    }
    await slotRuns();
  });

  test('the row of a slot’s failed mintings fails towards mailing: a row that holds no number, or a threshold that is none, mails at once and says so', async () => {
    // By hand, for a slot this host does not run.
    const row = '/run/ci-runner/repo-9.failing';
    const now = (minus = 0) => `read up _ </proc/uptime; echo $((\${up%.*} - ${minus})) >${row}`;
    const cannot = (after = '60') =>
      shellOnHost(`ALERT_AFTER=${after} /usr/local/sbin/ci-runner-cannot-register repo-9 2>&1`);
    const hold = () => shellOnHost('/usr/local/sbin/ci-runner-mail-hold ci-runner@repo-9.service 2>&1');
    try {
      // No row: nothing to say, and a failure of the slot is mailed.
      await onHost('rm', '-f', row);
      assert.equal((await cannot()).ok, true);
      assert.equal((await hold()).ok, true);
      // A row younger than the threshold: no mail yet, of either.
      await onHost('sh', '-c', `mkdir -p /run/ci-runner && ${now()}`);
      assert.equal((await cannot()).ok, true);
      assert.equal((await hold()).ok, false);
      // Older: the mail, which says for how long.
      await onHost('sh', '-c', now(150));
      const old = await cannot();
      assert.equal(old.ok, false);
      assert.match(old.output, /for 2 min \d+ s/);
      // A row that holds no number: both mail, and the mail says what the row holds.
      await onHost('sh', '-c', `echo garbage >${row}`);
      const garbage = await cannot();
      assert.equal(garbage.ok, false);
      assert.match(garbage.output, /garbage/);
      assert.equal((await hold()).ok, true);
      // A threshold that is no number: the mail, which says so.
      await onHost('sh', '-c', now());
      const soon = await cannot('soon');
      assert.equal(soon.ok, false);
      assert.match(soon.output, /soon/);
    } finally {
      await onHost('rm', '-f', row);
    }
  });

  test('a slot stopped between two failed attempts starts a new row when it is started again', async () => {
    // A wait between the attempts long enough to stop the slot in.
    const gap = '/etc/systemd/system/ci-runner@.service.d/stand-in-gap.conf';
    await onHost(
      'sh',
      '-c',
      `printf "[Service]\\nRestartSec=40s\\n" >${gap} && systemctl daemon-reload && echo always >/var/lib/stand-in/refuse-mint`,
    );
    try {
      await onHost('systemctl', 'restart', '--no-block', SLOT);
      await until(
        'the slot to wait between two attempts',
        async () => (await shellOnHost(`systemctl show -P SubState ${SLOT}`)).output.trim() === 'auto-restart',
        180_000,
      );
      const first = (await onHost('cat', ROW)).trim();
      await onHost('systemctl', 'stop', SLOT);
      assert.equal((await onHost('cat', ROW)).trim(), first, 'the stop came between two attempts');
      await sleep(2000);
      const attempts = (await mintings()).length;
      await onHost('systemctl', 'start', '--no-block', SLOT);
      await until('a new attempt', async () => (await mintings()).length > attempts, 120_000);
      assert.notEqual((await onHost('cat', ROW)).trim(), first);
    } finally {
      await onHost('sh', '-c', `rm -f ${gap} /var/lib/stand-in/refuse-mint && systemctl daemon-reload`);
    }
    await slotRuns();
  });

  test('a minting that hangs until systemd ends it counts in the row', async () => {
    const limit = '/etc/systemd/system/ci-runner@.service.d/stand-in-timeout.conf';
    await slotRuns();
    await onHost(
      'sh',
      '-c',
      `printf "[Service]\\nTimeoutStartSec=20s\\n" >${limit} && systemctl daemon-reload && touch /var/lib/stand-in/hang-mint`,
    );
    try {
      assert.equal((await shellOnHost(`test -e ${ROW}`)).ok, false, 'a row before the test');
      await onHost('systemctl', 'restart', '--no-block', SLOT);
      await until(
        'systemd to end the minting',
        async () => (await shellOnHost(`systemctl show -P Result ${SLOT}`)).output.trim() === 'timeout',
        120_000,
      );
      assert.equal((await shellOnHost(`test -s ${ROW}`)).ok, true);
    } finally {
      await onHost('sh', '-c', `rm -f ${limit} /var/lib/stand-in/hang-mint && systemctl daemon-reload`);
    }
    await slotRuns();
  });

  test('a relay that refuses is said in the journal, and the host is set up all the same', async () => {
    await onHost('touch', '/var/lib/stand-in/relay-refuse');
    try {
      const before = (await mails()).length;
      await onHost('systemctl', 'kill', '--signal=SIGKILL', 'ci-turbo-cache@trusted.service');
      await until(
        'Postfix to say the relay refused',
        async () => /535 5\.7\.8/.test((await shellOnHost('journalctl --no-pager -t postfix/smtp')).output),
        120_000,
      );
      assert.equal((await mails()).length, before);
      const ran = await play();
      assert.equal(ran.ok, true, ran.output.slice(-6000));
      assert.equal((await onHost('systemctl', 'is-active', SLOT)).trim(), 'active');
    } finally {
      await onHost('rm', '-f', '/var/lib/stand-in/relay-refuse');
    }
  });

  test('mail_loopback_smtp true opens the SMTP port on loopback again, false closes it, and a run after that changes nothing there', async () => {
    const listens = async () => (await onHost('ss', '-Hltn', 'sport = :25')).trim() !== '';
    const opened = await play(['--tags', 'mail', '-e', JSON.stringify({ mail_loopback_smtp: true })]);
    assert.equal(opened.ok, true, opened.output.slice(-6000));
    await until('Postfix to listen on port 25', listens, 30_000);
    const closed = await play(['--tags', 'mail']);
    assert.equal(closed.ok, true, closed.output.slice(-6000));
    await until('Postfix to listen on port 25 no more', async () => !(await listens()), 30_000);
    const again = await play(['--tags', 'mail']);
    assert.equal(again.ok, true, again.output.slice(-6000));
    assert.match(again.output, /TASK \[plexus\.host\.mail : Close the SMTP port on loopback\][^\n]*\nok: /);
    assert.equal(await listens(), false);
  });
});
