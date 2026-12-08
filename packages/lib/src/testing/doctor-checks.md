<!--
A copy of the sentences below each requirements block of the contract pages
that name the requirements `plx doctor` checks (§ 1.3 PLX), verbatim, from
`contracts/repo.md`, `contracts/app.md` and `contracts/stack.md` of the compendium. doctor.test.ts
holds the names in them equal to the names CHECKS carries; with PLX_COMPENDIUM
set to a compendium checkout it reads the pages themselves instead.
-->

`plx doctor` checks `PLX-Repo/Marker`.

`plx doctor` checks of `PLX-Repo/Hooks` that `hk.pkl` wires a pre-commit hook and a pre-push hook, written literally in its `hooks` block, not what either runs.

`plx doctor` checks of `PLX-Repo/Verbs` that `dev`, `build`, `check`, `test`, `e2e` and `publish` exist as root mise tasks and that no `verify` is left, not what they run, in which order, or whether they pass.

`plx doctor` checks `PLX-App/Marker`.

`plx doctor` checks of `PLX-App/Dockerfile` that every app has the file.

`plx doctor` checks `PLX-Stack/Marker`.

`plx doctor` checks `PLX-Stack/Layout` and `PLX-Stack/AppInStack`; of `PLX-Stack/Compose` that every stack has its `compose.yaml`; of `PLX-Stack/ImageRef` that every image naming an app of the repo has that form, with or without an error message, and every other image holds no interpolation; and of `PLX-Stack/TenantLabel` that every service carries a `plexus.tenant` label with a value, not that the value is the tenant's slug.

`plx doctor` checks `PLX-Stack/EnvFileLoad` on the service that publishes the loopback port and on every service that runs the image of one of the stack's apps, and of `PLX-Stack/NoCommittedSecrets` that the repo tracks no `.env` and no `.env.secret`.

It checks `PLX-Stack/EnvironmentFile`, of `host` its form and not that the host answers, refusing a number or a boolean under `env` with the advice to quote it, and of its last clause that neither `env` nor `secrets` lists `COMPOSE_PROJECT_NAME` or any name under `PLEXUS_`; and it checks `PLX-Stack/EnvironmentParity`.

It checks of `PLX-Stack/EnvironmentCoverage` that every variable interpolated in a value of the compose file is listed under `env` of every environment file; it reads no key of the compose file, and not how a secret reaches a container.
A compose file that interpolates a name under `PLEXUS_` that the table below does not list fails `PLX-Stack/EnvironmentCoverage` and is refused by the deploy before a registry or a host is reached; an app reads what its image carries from its own environment, never by interpolation ([§ 10 PLX-App](app.md)).
`PLEXUS_TAG` stands only in the `image` of a service: interpolated anywhere else, it is reported and refused in the same way, since the deploy hands a container no commit.

It checks `PLX-Stack/FileNamesDeclared` and `PLX-Stack/DeclaredHasFile`, the files and the declaration, not the branches.

`plx doctor` checks of `PLX-Stack/SinglePort` that a stack whose environments have a `hostname` binds `PLEXUS_LOOPBACK_PORT` in exactly one port mapping, a stack whose environments have none binds it in none, and a stack without environment files binds it in exactly one, not that the service speaks plain HTTP.

It checks `PLX-Stack/LoopbackPort` and `PLX-Stack/HostnamePort`.

`plx doctor` checks of `PLX-Stack/Healthcheck` that each of those services declares a `healthcheck` with a test of its own that is not disabled.

`plx doctor` checks `PLX-Stack/Stateless/NoState`.

`plx doctor` checks of `PLX-Stack/Stateful/BackupLabel` that the value of a `plexus.backup` label is a type the collection has a handler for; which services hold data it cannot tell, so a data service without the label is not found.

`plx doctor` checks of `PLX-Stack/Stateful/MigrateService` that a `migrate` service under `profiles: ["migrate"]` runs the image of one of the stack's apps.

`plx doctor` checks of `PLX-Stack/Stateful/Seed`, where the app whose image `migrate` runs is a JS app, that its `package.json` has a `seed` script.
