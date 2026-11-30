// The cloud-config an instance boots with (§ 8 PLX-Delivery), as text: a
// runner's, with every teardown layer. The runner runs as on a runner host's
// slot: in a container of the environment image (actions_runners' ci-runner),
// on the host's network, with no Docker socket, so a job meets the same
// machine under on-prem and hybrid; the instance's own Docker runs that one
// container and the registry pair, and nothing for the job. The placeholders `@@NAME@@` are filled
// by render(); a leftover placeholder is an error. Kept as string constants so
// that the bundle carries them and the tests render them without a loader. The
// cloud-config itself is documented inline; edit here, nowhere else.
//
// The three deadlines, minutes the caller passes (NO_JOB_MINUTES,
// DEATH_MINUTES, POWEROFF_MINUTES in _verify.yml):
//
//   no-job    no job has started by then: the instance deletes itself, no mail
//   death     it mails the alerts address and deletes itself, whatever runs;
//             the caller sets it a few minutes past the job's own timeout
//   power-off the last resort after that, for an instance still there: it
//             powers off and the daily sweep removes it; it must come after
//             the death deadline, or the launch refuses
//
// The launch fixes them before its create call (createInstances.ts), and the
// timers are armed at boot as the first run commands, each counting its
// minutes from boot (OnBootSec). SELF_LAYERS=off disarms every self-delete,
// the runner's exit, no-job and death alike, and leaves the power-off.
import { UsageError } from '@plexus-ms/lib';

export const RUNNER_USER_DATA = `#cloud-config
# One throwaway CI runner (PLX-Delivery, § 8). Rendered by plx-ci hybrid
# create-instances, which fills the placeholders. Every teardown layer is
# armed here, before the runner exists:
#
#   layer 1   the runner exits after its one job, the instance deletes itself
#   layer 1b  noJobTimeout, @@NO_JOB_MINUTES@@ minutes after boot with no job ever started,
#             the instance deletes itself
#   layer 2b  deathTimeout, @@DEATH_MINUTES@@ minutes after boot, a mail, then self-delete
#   layer 2a  @@POWEROFF_MINUTES@@ minutes after boot, power-off, a timer
#             armed with the others as the first run command; the daily
#             sweep removes a stopped instance
#
# No bootcmd: a \`shutdown\` scheduled there runs before logind exists, and
# cloud-init does not get past it (the hostname stays \`localhost\`, no
# network, no SSH), so every layer is a systemd timer started in runcmd.
#
# The self-delete key and the registry bucket's write key sit in
# /etc/plexus-ci/env, readable by root on the host; the job's container
# mounts none of /etc/plexus-ci (§ 8 PLX-Delivery).
hostname: @@LABEL@@

write_files:
  - path: /etc/plexus-ci/env
    permissions: "0600"
    content: |
      EXOSCALE_API_KEY=@@SELF_DELETE_KEY@@
      EXOSCALE_API_SECRET=@@SELF_DELETE_SECRET@@
      SELF_LAYERS=@@SELF_LAYERS@@
      ZONE=@@ZONE@@
      LABEL=@@LABEL@@
      APP=@@APP@@
      REPO=@@REPO@@
      RUN=@@RUN@@
      SMTP_HOST=@@SMTP_HOST@@
      SMTP_PORT=@@SMTP_PORT@@
      SMTP_USER=@@SMTP_USER@@
      SMTP_PASSWORD=@@SMTP_PASSWORD@@
      MAIL_FROM=@@MAIL_FROM@@
      MAIL_TO=@@MAIL_TO@@
      REGISTRY_ENDPOINT=@@REGISTRY_ENDPOINT@@
      REGISTRY_REGION=@@REGISTRY_REGION@@
      REGISTRY_BUCKET=@@REGISTRY_BUCKET@@
      REGISTRY_PREVIOUS_BUCKET=@@REGISTRY_PREVIOUS_BUCKET@@
      REGISTRY_ACCESS_KEY=@@REGISTRY_ACCESS_KEY@@
      REGISTRY_SECRET_KEY=@@REGISTRY_SECRET_KEY@@
  # The runner's config, as a slot's container gets it (ci-runner-jit): the
  # runner reads the variable and clears it before any job step runs.
  - path: /etc/plexus-ci/runner.env
    permissions: "0600"
    content: |
      ACTIONS_RUNNER_INPUT_JITCONFIG=@@JITCONFIG@@

  # The cloud's API with curl, signed with the self-delete key (EXO2-HMAC-SHA256,
  # as egoscale signs: method and path, body, the query's values, the signed
  # headers, the expiry, each on a line). Nothing to download: the instance's
  # own rescue must not depend on the forge or a release server, which can be
  # down exactly when instances miss their boot. The env file is sourced
  # exported (set -a), so that a timer's service without HOME or a login
  # environment has the key all the same.
  #
  #   plexus-ci-exo-api METHOD /v2/<path> [BODY]
  - path: /usr/local/sbin/plexus-ci-exo-api
    permissions: "0755"
    content: |
      #!/bin/sh
      set -eu
      set -a; . /etc/plexus-ci/env; set +a
      method=$1 path=$2 body=\${3:-}
      expires=$(( $(date +%s) + 600 ))
      signature=$(printf '%s %s\\n%s\\n\\n\\n%s' "$method" "$path" "$body" "$expires" |
        openssl dgst -sha256 -hmac "$EXOSCALE_API_SECRET" -binary | base64 -w0)
      curl -fsS --max-time 30 -X "$method" -H "Content-Type: application/json" \\
        -H "Authorization: EXO2-HMAC-SHA256 credential=$EXOSCALE_API_KEY,expires=$expires,signature=$signature" \\
        \${body:+--data "$body"} "https://api-$ZONE.exoscale.com$path"

  - path: /usr/local/sbin/plexus-ci-mail
    permissions: "0755"
    content: |
      #!/bin/sh
      # plexus-ci-mail <subject> <text>: one mail through the tenant's SMTP
      # relay (Scaleway TEM: the project id is the user, the key the password,
      # the narrowest scope a TEM key can have). Skipped, and logged, while
      # the relay or the addresses are not configured.
      set -eu
      set -a; . /etc/plexus-ci/env; set +a
      if [ -z "$SMTP_HOST" ] || [ -z "$MAIL_FROM" ] || [ -z "$MAIL_TO" ]; then
        logger -t plexus-ci "mail not configured, not sending: $1"; exit 0
      fi
      case "$SMTP_PORT" in 465|2465) url="smtps://$SMTP_HOST:$SMTP_PORT" ;; *) url="smtp://$SMTP_HOST:$SMTP_PORT" ;; esac
      printf 'From: plexus-ci <%s>\\r\\nTo: %s\\r\\nSubject: %s\\r\\nDate: %s\\r\\n\\r\\n%s\\r\\n' \\
        "$MAIL_FROM" "$MAIL_TO" "$1" "$(date -R)" "$2" > /run/plexus-ci-mail.txt
      curl -fsS --ssl-reqd --url "$url" --mail-from "$MAIL_FROM" --mail-rcpt "$MAIL_TO" \\
        --user "$SMTP_USER:$SMTP_PASSWORD" --upload-file /run/plexus-ci-mail.txt \\
        || logger -t plexus-ci "mail failed: $1"
      rm -f /run/plexus-ci-mail.txt

  - path: /usr/local/sbin/plexus-ci-self-delete
    permissions: "0755"
    content: |
      #!/bin/sh
      # Deletes this instance with the self-delete key, through the API with curl; its id comes from the
      # metadata service. Logged either way; a failure leaves layers 2a and 5.
      set -u
      set -a; . /etc/plexus-ci/env; set +a
      # SELF_LAYERS=off (the launch's SELF_LAYERS, while the boot stall is
      # investigated): layers 1, 1b and 2b log and do nothing; the
      # power-off, the teardown job and the sweep remain.
      [ "\${SELF_LAYERS:-on}" != off ] || { logger -t plexus-ci "self-delete ($1): layers off, not deleting"; exit 0; }
      id=$(curl -fsS --max-time 10 http://metadata.exoscale.com/latest/meta-data/instance-id) || id=
      logger -t plexus-ci "self-delete ($1): instance \${id:-unknown}"
      [ -n "$id" ] && plexus-ci-exo-api DELETE "/v2/instance/$id" 2>&1 | logger -t plexus-ci \\
        || logger -t plexus-ci "self-delete ($1) failed"

  - path: /usr/local/sbin/plexus-ci-no-job
    permissions: "0755"
    content: |
      #!/bin/sh
      # Layer 1b: the runner spawns a Worker process for a job and nothing
      # else, and logs it as _diag/Worker_*.log, which the container writes
      # to /opt/runner/_diag on the host; _work itself exists, empty, from
      # the runner's start, so it tells nothing. No Worker log by now means
      # no job ever came, and nothing will.
      set -u
      if ! ls /opt/runner/_diag/Worker_*.log >/dev/null 2>&1; then
        logger -t plexus-ci "no job started, deleting"
        exec plexus-ci-self-delete no-job
      fi

  - path: /usr/local/sbin/plexus-ci-death
    permissions: "0755"
    content: |
      #!/bin/sh
      # Layer 2b: past the programmed death time, whatever is running here.
      set -u
      set -a; . /etc/plexus-ci/env; set +a
      [ "\${SELF_LAYERS:-on}" != off ] || { logger -t plexus-ci "death: layers off, no mail, not deleting"; exit 0; }
      plexus-ci-mail "plexus-ci: $LABEL past its deadline" \\
        "The instance $LABEL (app $APP, $REPO run $RUN) reached its deathTimeout of @@DEATH_MINUTES@@ minutes and deletes itself. A job was still running or never ended; look at the run."
      exec plexus-ci-self-delete death

  - path: /etc/systemd/system/plexus-ci-no-job.service
    content: |
      [Unit]
      Description=plexus-ci: delete the instance when no job started in time
      [Service]
      Type=oneshot
      ExecStart=/usr/local/sbin/plexus-ci-no-job
  - path: /etc/systemd/system/plexus-ci-no-job.timer
    content: |
      [Unit]
      Description=plexus-ci: layer 1b
      [Timer]
      OnBootSec=@@NO_JOB_MINUTES@@min
      AccuracySec=10s
      [Install]
      WantedBy=timers.target
  - path: /etc/systemd/system/plexus-ci-poweroff.service
    content: |
      [Unit]
      Description=plexus-ci: power off at the hard deadline
      [Service]
      Type=oneshot
      ExecStart=/usr/bin/systemctl poweroff
  - path: /etc/systemd/system/plexus-ci-poweroff.timer
    content: |
      [Unit]
      Description=plexus-ci: layer 2a
      [Timer]
      OnBootSec=@@POWEROFF_MINUTES@@min
      AccuracySec=10s
      [Install]
      WantedBy=timers.target
  - path: /etc/systemd/system/plexus-ci-death.service
    content: |
      [Unit]
      Description=plexus-ci: mail and delete the instance at its death time
      [Service]
      Type=oneshot
      ExecStart=/usr/local/sbin/plexus-ci-death
  - path: /etc/systemd/system/plexus-ci-death.timer
    content: |
      [Unit]
      Description=plexus-ci: layer 2b
      [Timer]
      OnBootSec=@@DEATH_MINUTES@@min
      AccuracySec=10s
      [Install]
      WantedBy=timers.target

  # Frees the dpkg lock for the run commands. The image is weeks old, so
  # apt-daily-upgrade's persistent timer catches up seconds into the boot, and
  # unattended-upgrades then holds the lock for about a minute, in which every
  # apt-get here fails at once: no docker, no runner user, and the launch
  # keeps the instance as a stalled boot. Waiting on the lock costs that
  # minute, so the instance, which lives under an hour, masks the apt timers
  # and services (they never start after this), kills whatever of them
  # already runs, dpkg children included (systemctl kill takes the unit's
  # whole cgroup), and lets dpkg finish what a kill interrupted. Masking alone
  # is not enough: the catch-up can start before any run command does, and
  # bootcmd is out (see above).
  - path: /usr/local/sbin/plexus-ci-apt-free
    permissions: "0755"
    content: |
      #!/bin/sh
      units='apt-daily.timer apt-daily-upgrade.timer apt-daily.service apt-daily-upgrade.service unattended-upgrades.service'
      systemctl mask $units >/dev/null 2>&1
      systemctl kill --signal=KILL apt-daily.service apt-daily-upgrade.service unattended-upgrades.service 2>/dev/null
      i=0
      while pgrep -x 'unattended-upgr|apt\\.systemd\\.dai|apt-get|apt|dpkg' >/dev/null && [ "$i" -lt 10 ]; do
        sleep 1; i=$((i + 1))
      done
      systemctl stop $units 2>/dev/null
      dpkg --configure -a
      logger -t plexus-ci "apt-free: apt timers masked, dpkg lock free after \${i}s"

  # The runner, one job in a container of the environment image, then layer
  # 1: ExecStopPost runs as root (the +) when the container ends for any
  # reason, a runner that could not start included. The container is the
  # one a small slot of a runner host starts (ci-runner-slot): the host's
  # network, where the registry pair answers, and no Docker socket. It
  # mounts no cache: the instance runs this one job and is deleted, so
  # nothing is shared between jobs, and what the job installs goes with the
  # container. Its only mount, _diag, is the host's /opt/runner/_diag, which
  # layer 1b reads and which a kept instance's disk keeps.
  - path: /etc/systemd/system/plexus-ci-runner.service
    content: |
      [Unit]
      Description=plexus-ci: GitHub Actions runner @@LABEL@@, one job
      After=network-online.target docker.service
      Wants=network-online.target
      Requires=docker.service
      [Service]
      Type=simple
      ExecStart=/usr/bin/docker run --rm --init --name runner --network host --env-file /etc/plexus-ci/runner.env -v /opt/runner/_diag:/home/runner/_diag @@IMAGE@@ ./run.sh
      ExecStopPost=+/usr/local/sbin/plexus-ci-self-delete runner-exit
      TimeoutStopSec=2min

runcmd:
  # Layers 1b, 2b and 2a first, before anything that can hang.
  - systemctl daemon-reload
  - systemctl start plexus-ci-no-job.timer plexus-ci-death.timer plexus-ci-poweroff.timer
  - plexus-ci-apt-free
  - export DEBIAN_FRONTEND=noninteractive; apt-get update -q && apt-get install -yq --no-install-recommends ca-certificates curl
  - curl -fsSL https://get.docker.com | sh
  # The image's user runner (1001) writes the runner's log here.
  - install -d -o 1001 -g 1001 /opt/runner/_diag
  # The registry sidecars, when the launch named a bucket (§ 8 PLX-Delivery): :5000 on this week's bucket, read-write; :5001 on the previous week's, read-only. The same two containers as .github/ci/registry.sh starts on a GitHub runner.
  - . /etc/plexus-ci/env && if [ -n "$REGISTRY_ENDPOINT" ]; then docker run -d --name registry --restart unless-stopped -p 127.0.0.1:5000:5000 -e REGISTRY_STORAGE=s3 -e REGISTRY_STORAGE_S3_REGIONENDPOINT="$REGISTRY_ENDPOINT" -e REGISTRY_STORAGE_S3_REGION="$REGISTRY_REGION" -e REGISTRY_STORAGE_S3_BUCKET="$REGISTRY_BUCKET" -e REGISTRY_STORAGE_S3_ACCESSKEY="$REGISTRY_ACCESS_KEY" -e REGISTRY_STORAGE_S3_SECRETKEY="$REGISTRY_SECRET_KEY" -e REGISTRY_STORAGE_S3_FORCEPATHSTYLE=true -e REGISTRY_STORAGE_DELETE_ENABLED=true registry:2 >/dev/null; fi
  - . /etc/plexus-ci/env && if [ -n "$REGISTRY_ENDPOINT" ]; then docker run -d --name registry-previous --restart on-failure:3 -p 127.0.0.1:5001:5000 -e REGISTRY_STORAGE=s3 -e REGISTRY_STORAGE_S3_REGIONENDPOINT="$REGISTRY_ENDPOINT" -e REGISTRY_STORAGE_S3_REGION="$REGISTRY_REGION" -e REGISTRY_STORAGE_S3_BUCKET="$REGISTRY_PREVIOUS_BUCKET" -e REGISTRY_STORAGE_S3_ACCESSKEY="$REGISTRY_ACCESS_KEY" -e REGISTRY_STORAGE_S3_SECRETKEY="$REGISTRY_SECRET_KEY" -e REGISTRY_STORAGE_S3_FORCEPATHSTYLE=true -e 'REGISTRY_STORAGE_MAINTENANCE_READONLY={"enabled":true}' registry:2 >/dev/null; fi
  # Pulled here rather than by the runner's unit, so that the log says how long the pull took.
  - docker pull -q @@IMAGE@@
  - systemctl start plexus-ci-runner.service
`;

/** The placeholders a template names, in order of appearance, each once. */
export function placeholders(template: string): string[] {
  return [...new Set([...template.matchAll(/@@([A-Z0-9_]+)@@/g)].map((m) => m[1] ?? ''))].filter((n) => n !== '');
}

/**
 * Fill the placeholders; every `@@NAME@@` needs a value (an empty string is
 * one), and a value is written as it is, so a secret with `@@` in it would
 * break the template, which no key of ours has.
 */
export function render(template: string, values: Record<string, string>): string {
  const text = template.replace(/@@([A-Z0-9_]+)@@/g, (match, name: string) => values[name] ?? match);
  const left = placeholders(text);
  if (left.length > 0) throw new UsageError(`a placeholder stayed in the user-data: ${left.join(' ')}`);
  return text;
}
