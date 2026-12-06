# Sourced by the tests of plexus.platform's two playbooks (platform-playbook.sh,
# stack-playbook.sh): the image of a host they run the playbooks against, a
# container of this machine's Docker daemon. Debian with systemd, sudo, curl
# and Python with PyYAML; Caddy's binary and unit as its package installs them,
# without a site, so that it listens on nothing but its admin endpoint until
# the platform playbook configures it; and Docker's CLI with its compose
# plugin, which a test without a daemon for the host replaces by a stand-in.
#
# host_image <tag>: builds it, its output in $work/build; fails where debian:13,
# caddy:2, docker:29-cli or Debian's packages are not to be had.
host_image() {
  mkdir -p "$work/image"
  cat >"$work/image/Dockerfile" <<'EOF'
FROM caddy:2 AS caddy
FROM docker:29-cli AS docker
FROM debian:13
RUN apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends \
      systemd systemd-sysv python3 python3-yaml sudo curl >/dev/null && rm -rf /var/lib/apt/lists/*
COPY --from=caddy /usr/bin/caddy /usr/bin/caddy
COPY --from=docker /usr/local/bin/docker /usr/local/bin/docker
COPY --from=docker /usr/local/libexec/docker/cli-plugins/docker-compose /usr/local/libexec/docker/cli-plugins/docker-compose
COPY caddy.service /etc/systemd/system/caddy.service
RUN useradd --system --home-dir /var/lib/caddy --create-home --shell /usr/sbin/nologin caddy \
 && mkdir /etc/caddy && printf '# The package default, without its site.\n' >/etc/caddy/Caddyfile \
 && systemctl enable caddy
CMD ["sh", "-c", "mount -o remount,rw /sys/fs/cgroup && exec /sbin/init"]
EOF
  # The unit of Caddy's Debian package, without its sandboxing.
  cat >"$work/image/caddy.service" <<'EOF'
[Unit]
Description=Caddy
After=network.target
[Service]
Type=notify
User=caddy
Group=caddy
ExecStart=/usr/bin/caddy run --environ --config /etc/caddy/Caddyfile
ExecReload=/usr/bin/caddy reload --config /etc/caddy/Caddyfile --force
TimeoutStopSec=5s
[Install]
WantedBy=multi-user.target
EOF
  docker build -q -t "$1" "$work/image" >"$work/build" 2>&1
}
