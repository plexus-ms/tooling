// plx-ci setup <repo|deploy>: prepare a job of an app repo's pipeline in one
// step, after the checkout and mise (which brings plx-ci and the repo's tools)
// and before every other, so that each later step is one command. What it
// does depends on what the job is for, `repo` (the repo verbs, check to
// publish) or `deploy` (plx deploy), and on where it runs: a forge runner
// (RUNNER_ENVIRONMENT github-hosted) or a slot of the tenant's runner host,
// which is on the overlay already and whose repo slots carry their host's
// cache servers. In order:
//
//   1. Refuse, before anything is read, a run of the workflow on_push (the
//      forge's GITHUB_WORKFLOW) on a branch that deploys nowhere, or on a tag,
//      as a run started by hand can be: the command fails in one line naming
//      the branch and the branches that deploy.
//   2. Where the job has a credential for the vault (a Connect server or the
//      service account's token) and the runner no `op`, as the forge's own
//      runners have none, install the pinned version into RUNNER_TEMP/op,
//      verified by its signature (core/op.ts says how, and where the version
//      is stated); a runner that has `op` is left as it is. Where the job has
//      no credential, as the job of a pull request from a fork has none, a
//      repo job reads nothing from the vault, says so in one line, a warning
//      annotation of the run, and goes on at step 6 with the logins, which are
//      its own token's: no server-actions key and no overlay join, so that the
//      verbs run without the remote cache, except where the runner itself
//      names cache servers and tokens, as a slot of a runner host does. A
//      deploy job, and a repo job of the workflow on_push, which publishes
//      images that carry the repo's one key, fail there in a line that names
//      the credentials missing.
//   3. Read from the vault `<owner>-ci` what the job needs, every read through
//      the one function of core/vault.ts, which reaches the vault through the
//      runner's Connect server where the runner carries one and with the
//      service account otherwise, and masks each secret in the log as it
//      reads it, before anything else is printed:
//        repo     repo_<repo>/server-actions-key; on a forge runner of a repo
//                 that names a cache host (PLX_TURBO_CACHE_HOST, from its
//                 mise.toml) on `--overlay netbird`, also netbird/setup-key
//                 and turbo-cache/shared-token and turbo-cache/trusted-token
//        deploy   deploy-ssh/private key (as OpenSSH), github-app/client-id,
//                 which is no secret and is not masked, and
//                 github-app/private-key; on a forge runner with `--overlay
//                 netbird`, also netbird/setup-key
//      A key pasted into a one-line field gets its lines back, and each of
//      them is masked as it is restored.
//   4. deploy: mint a token of the tenant's GitHub App that may read the
//      operations repo (`--operations-repo`, default `operations`) and
//      nothing else, and mask it. The App's key never leaves this process.
//      Where GitHub refuses the App (401) or finds it not installed on the
//      operations repo (404), the job fails in one line naming the App's
//      client ID and the repo.
//   5. Say how the vault was read.
//   6. repo: log the job in to the forge's image registry with its own token
//      (GITHUB_TOKEN as GITHUB_ACTOR), in a Docker config of the job's own
//      under RUNNER_TEMP, which buildx reads; with
//      `--private-packages`, to the forge's package registry too, in a
//      user-level npmrc there. Each file is 0600 in a directory 0700.
//      deploy: start an SSH agent on a socket under RUNNER_TEMP and add the
//      deploy key.
//   7. On a forge runner, where step 3 read a setup key: join the overlay as
//      an ephemeral peer named `ci-<run id>-<job>`, and wait until the cache
//      host resolves (repo) or the network map names a peer (deploy, whose
//      key reaches the app hosts and not the cache host). A repo job that
//      cannot join goes on without the remote cache and warns on the run; a
//      deploy job fails.
//   8. repo: find the trusted cache server turbow would use for build, e2e and
//      publish (PLX_TURBO_TRUSTED, else port 8586 of the cache host, which a
//      forge runner reaches only where it joined) and ask it once, with the
//      trusted token, as turbow does. Where none is named, the forge runner
//      did not join, or the server does not answer 200 within two seconds,
//      the job gets the variable PLX_TURBO_TRUSTED=local, and turbow gives the
//      three verbs the local cache of the job's checkout: the step build
//      builds each app once, and e2e and publish replay that build, which the
//      image is made from. Asked once, so that every step keeps one answer.
//      Where the server answers, or is named without a token (which turbow
//      fails the verb for), nothing is handed and turbow works as ever.
//   9. Hand later steps what they need. As outputs of the step:
//        repo     server-actions-key, for the build and publish steps alone
//        deploy   operations-token, for the checkout of the operations repo
//        both     joined=true, where the job joined the overlay
//      As variables of the job (GITHUB_ENV): DOCKER_CONFIG and, with private
//      packages, NPM_CONFIG_USERCONFIG; PLX_TURBO_SHARED_TOKEN and
//      PLX_TURBO_TRUSTED_TOKEN where step 3 read them; SSH_AUTH_SOCK. No
//      secret of the vault is a variable of the job but the two cache tokens.
//
// Under --dry-run it reads and masks, calls no API, and writes and starts
// nothing. Exit code 1 where that refusal, a read, the token or a deploy job's join fails.
//
//   plx-ci setup repo --overlay netbird --private-packages
//   plx-ci setup deploy --overlay netbird
import type { Command } from 'commander';
import { Argument, Option } from 'commander';
import { JOBS, type Job, OVERLAYS, type Overlay, PUBLISHES, type Publishes, setup } from '../core/setup.ts';
import { contextOf } from '../program.ts';

export function register(program: Command): void {
  program
    .command('setup')
    .description('prepare a job: read what it needs from the vault, log it in, and hand later steps what they need')
    .addArgument(
      new Argument(
        '<job>',
        'what the job is for: repo, the repo verbs; deploy, plx deploy; changeset, the changeset a bump owes; update, plx update',
      ).choices(JOBS),
    )
    .addOption(
      new Option(
        '--overlay <overlay>',
        'how the job reaches the tenant’s hosts; netbird: a forge runner joins the overlay',
      )
        .choices(OVERLAYS)
        .default('none'),
    )
    .option('--private-packages', 'the repo installs private packages from the forge’s package registry')
    .addOption(
      new Option(
        '--publishes <what>',
        'repo: what the repo’s publish puts into a registry; images, the apps’ images; npm or github, its packages to npm or to the forge’s package registry; nothing',
      )
        .choices(PUBLISHES)
        .default('images'),
    )
    .option(
      '--operations-repo <name>',
      'deploy: the tenant’s operations repo, in the owner’s organisation',
      'operations',
    )
    .action(
      async (
        job: Job,
        opts: { overlay: Overlay; privatePackages?: boolean; publishes: Publishes; operationsRepo: string },
        command: Command,
      ) => {
        await setup(contextOf(command), { job, ...opts });
      },
    );
}
