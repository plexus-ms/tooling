---
---

- `tooling` ships the methodology's primitives (§ 1.6 PLX): the four `plexus.*` Ansible collections under `ansible/<collection>/` (host, platform, infrastructure, ci; § 2 PLX-Platform), the reusable workflow `.github/workflows/_housekeeping.yml`, the Plexus-versioned packages `@plexus-ms/{cli,cli-ci,cli-template,lib}` under `packages/`, and the shared Renovate preset under `renovate/`.
  `packages/dev` is `plx-dev`, the upstream's verbs that cut the version; it is never published, and `mise ship` runs it from this checkout's own build.
  It carries the Plexus version (§ 1.5 PLX): the tag is the collection's version, the packages' version on npm, and what the sweep's workflow ref and the Terraform module's ref name.
- Two toolchains in one repo: the JS/TS one of PLX-JS, and ansible, ansible-lint and actionlint for the ops artifacts, which mise installs beside node; the contract verbs compose both.
- `@plexus-ms/config` is a library from `plexus-ms/libraries` on its own version line, a devDependency here like in any repo that extends it; the update bot moves it.
- The packages carry the Plexus version and are not versioned by changesets (a deviation from § 5 PLX-Delivery, decided in § 1.6 PLX): `plx-dev ship` writes their versions, and `release.yml` publishes them from the version's immutable GitHub release.
