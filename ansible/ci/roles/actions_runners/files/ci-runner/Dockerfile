# The environment image (§ 8 PLX-Delivery, actions_runners): the one machine
# a CI job runs in, on a runner host's slots, on the hybrid strategy's
# throwaway instances (plx-ci's user-data), and on an agent's Linux machine.
# One container runs one job and is removed after it; nothing here is a cache
# or a secret, and the token for a tenant's private packages is the job's to
# give. Built and pushed by runner-image.yml as ghcr.io/plexus-ms/ci-runner at
# the Plexus version, with provenance, or built on the host itself
# (actions_runners_image_build); Renovate moves the pins.
#
# Built on the runtime base of the app-nextjs template, digest and all, so
# that what a job builds here runs in the image that ships: the same Debian
# release, glibc and node (tests/runner-image-base.sh holds the two equal).
# What it holds:
#
#   the runner       GitHub's Actions runner and the libraries it needs, run
#                    as the user runner (1001), with sudo where the engine
#                    allows it (a slot's no-new-privileges does not)
#   node, pnpm       node from the base; pnpm and yarn through corepack, at
#                    the version a repo's packageManager names, downloaded
#                    into ~/.cache/node/corepack
#   mise             and, from mise.toml beside this file (mise's system
#                    config), plx-ci at the Plexus version, the vault's CLI,
#                    gh, crane and exo, the tools the small jobs installed
#                    for themselves; ci-mise-install beside it is a job's
#                    mise-action here
#   docker's client  with buildx, for an image build against a BuildKit
#                    elsewhere; no daemon, since no job here needs one
#   packages         git for actions/checkout, jq, unzip, zstd for the cache
#                    actions, xz and bzip2 for archives mise unpacks,
#                    libatomic1 for a node 26 mise installs, openssl, by
#                    which Prisma picks its engine at build time,
#                    openssh-client for the deploy's ssh-agent, ssh-add and
#                    ssh, and the libraries a Chromium needs, as Playwright
#                    lists them
#
# tests/runner-image-commands.sh lists every command a job's step runs here,
# each with the package or step of this file that brings it.
#
# A repo's own pin of a tool wins once the job has run `mise install`: mise.toml
# here is the lowest of mise's configs, its tools sit in mise's system
# directory, which mise searches after its data directory, and the shims of
# both dispatch by the config of the directory a command runs in. A version
# the image lacks installs into mise's directories under ~/.local/share,
# ~/.local/state and ~/.cache. A runner host shares those between its medium
# and large slots, which run test and e2e, all three, so that two jobs
# installing one version wait on mise's own lock, and corepack's and
# Playwright's downloads and the pnpm store the same way. A small slot,
# whose jobs hold the deploy and publish secrets, and an instance, which runs
# one job, share none of them, the pnpm store included: there the image's
# own tools run, and a pin or a package they lack installs into the container
# and goes with it (actions_runners' ci-runner-slot).
#
# mise loads a project's config only under ~/_work, where the runner checks
# a job's repo out: mise.toml turns on paranoid mode for config, which ends
# mise's trust of everything under CI and of whatever a command it runs
# would trust implicitly, and MISE_TRUSTED_CONFIG_PATHS names _work. Any
# other config is refused at once, with no prompt and no trust recorded.
#
# Left out on purpose:
#
#   browsers    their version follows each repo's Playwright; a repo installs
#               them into ~/.cache/ms-playwright, which a runner host shares
#               between its medium and large slots like mise's directories
#   PostgreSQL  its version follows each repo's pin, which mise installs into
#               its data directory
#   libvips     sharp brings its own; a system libvips at or above the
#               minimum of a repo's sharp makes sharp compile itself, and the
#               install fails
FROM node:24-slim@sha256:c86ecead9e55a5210ac1727de38a4ca840bf03dcaf34dc9749addbf383b1920c

ENV DEBIAN_FRONTEND=noninteractive
# The runner's own, as in the official runner image: it handles SIGTERM
# itself, and prints its worker log, which a slot's journal keeps.
ENV RUNNER_MANUALLY_TRAP_SIG=1 ACTIONS_RUNNER_PRINT_LOG_TO_STDOUT=1

RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      bzip2 ca-certificates curl git gnupg jq libatomic1 openssh-client openssl sudo unzip xz-utils zstd \
 && rm -rf /var/lib/apt/lists/*

# renovate: datasource=github-releases depName=actions/runner
ARG RUNNER_VERSION=2.338.2
ARG RUNNER_SHA256=baebf204307bac6193480852732f0aba2ae97b6c5597c244f4d5558390147c40
RUN useradd --create-home --uid 1001 --shell /bin/bash runner \
 && echo 'runner ALL=(ALL) NOPASSWD:ALL' >/etc/sudoers.d/runner \
 && cd /home/runner \
 && curl -fsSL -o runner.tgz \
      "https://github.com/actions/runner/releases/download/v${RUNNER_VERSION}/actions-runner-linux-x64-${RUNNER_VERSION}.tar.gz" \
 && echo "${RUNNER_SHA256}  runner.tgz" | sha256sum -c - \
 && tar -xzf runner.tgz && rm runner.tgz \
 && apt-get update && ./bin/installdependencies.sh && rm -rf /var/lib/apt/lists/* \
 && mkdir -p .local/share/mise .local/state/mise .cache/mise .cache/ms-playwright .cache/node/corepack \
 && chown -R runner:runner /home/runner

# renovate: datasource=github-releases depName=docker/cli
ARG DOCKER_VERSION=29.10.1
ARG DOCKER_SHA256=061642059fa7f2ed9b2f04a327a951cff4249585cf04b2661c2a6539197c9962
# renovate: datasource=github-releases depName=docker/buildx
ARG BUILDX_VERSION=v0.39.1
ARG BUILDX_SHA256=903090816da68f8bc1a2ff5346dd163a5adacfce4548d003c75df42cd47a9bf4
RUN curl -fsSL -o /tmp/docker.tgz "https://download.docker.com/linux/static/stable/x86_64/docker-${DOCKER_VERSION}.tgz" \
 && echo "${DOCKER_SHA256}  /tmp/docker.tgz" | sha256sum -c - \
 && tar -xzf /tmp/docker.tgz -C /usr/local/bin --strip-components 1 docker/docker && rm /tmp/docker.tgz \
 && mkdir -p /usr/local/lib/docker/cli-plugins \
 && curl -fsSL -o /usr/local/lib/docker/cli-plugins/docker-buildx \
      "https://github.com/docker/buildx/releases/download/${BUILDX_VERSION}/buildx-${BUILDX_VERSION}.linux-amd64" \
 && echo "${BUILDX_SHA256}  /usr/local/lib/docker/cli-plugins/docker-buildx" | sha256sum -c - \
 && chmod 0755 /usr/local/lib/docker/cli-plugins/docker-buildx

# The libraries alone: install-deps never downloads a browser.
# renovate: datasource=npm depName=playwright
ARG PLAYWRIGHT_VERSION=1.65.1
RUN apt-get update \
 && npx --yes "playwright@${PLAYWRIGHT_VERSION}" install-deps chromium \
 && rm -rf /var/lib/apt/lists/* /root/.npm

# corepack's shims for pnpm and yarn, which fetch the version a repo names on
# first use. All of them: a job's own `corepack enable` rewrites only a link
# that differs, so it then has nothing to write in /usr/local/bin, which the
# runner user may not.
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0
RUN corepack enable

# renovate: datasource=github-releases depName=jdx/mise
ARG MISE_VERSION=v2026.11.8
ARG MISE_SHA256=32b6abe844efa43d37d7ac4ed21d2ec41e9479d66feb19b0db8d2c548cd6e36d
RUN curl -fsSL -o /usr/local/bin/mise "https://github.com/jdx/mise/releases/download/${MISE_VERSION}/mise-${MISE_VERSION}-linux-x64" \
 && echo "${MISE_SHA256}  /usr/local/bin/mise" | sha256sum -c - \
 && chmod 0755 /usr/local/bin/mise
COPY mise.toml /etc/mise/config.toml
COPY --chmod=0755 ci-mise-install /usr/local/bin/ci-mise-install
RUN mise install --system && mise reshim --system && rm -rf /root/.cache /root/.local /root/.npm
# The data directory's shims first, then the system's: either dispatches by
# the config of the directory a command runs in. A job's checkout is under
# _work, the one place mise loads a project's config from (above); MISE_YES
# answers mise's other questions, as mise-action has it on the forge.
ENV PATH=/home/runner/.local/share/mise/shims:/usr/local/share/mise/shims:$PATH \
    MISE_TRUSTED_CONFIG_PATHS=/home/runner/_work MISE_YES=1

USER runner
WORKDIR /home/runner
# Not the base's node entrypoint: the runner, one job.
ENTRYPOINT []
CMD ["./run.sh"]
