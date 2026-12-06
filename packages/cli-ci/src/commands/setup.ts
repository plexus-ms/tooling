// plx-ci setup <repo|deploy|changeset|update|promote>: prepare a job of a repo's
// workflows in one step, before every step that needs what it prepares, so
// that each later step is one command. What it does depends on what the job
// is for:
//
//   repo       the repo verbs, check to publish, in one checkout, after the
//              checkout and mise (which brings plx-ci and the repo's tools).
//              `--publishes` says what the repo's publish puts into a
//              registry: `images` (the default), the apps' images of an app
//              repo; `npm` or `github`, a package repo's packages, to npm or
//              to the forge's package registry; `nothing`, as an operations
//              repo's.
//   deploy     plx deploy, of any repo that has stacks: the same for every
//              repo, since a deploy reads only its own checkout. The step
//              reads the deploy key from the vault `<owner>-ci` (the item
//              deploy-ssh) and holds it in an SSH agent, and puts the vault's
//              CLI where the stack playbook finds it; the playbook resolves
//              the stacks' secrets with the same credential, the service
//              account's token or the runner's Connect server, which the
//              workflow hands the step of `plx deploy`.
//   changeset  the job that commits the changeset a bump of the update bot
//              owes, and pushes it to the bot's branch.
//   update     the job that takes a version (plx update): pushes a branch
//              that may change a workflow file, and opens its pull request.
//   promote    the job that promotes an environment (plx-ci setup promote
//              <environment>, then plx promote <environment>): fast-forwards
//              the environment's branch, as the App, so that the push starts
//              the pipeline there. It promotes the commit whose run it follows,
//              and only that one. The step is handed that commit,
//              FOLLOWED_COMMIT (the workflow's `workflow_run.head_sha`), and
//              asks the remote for the head of the environment's source, whose
//              name the root marker's declaration gives. Where the two are the
//              same, the later `plx promote` runs as it is. Where the source
//              has moved on, the step says in one line that the newer commit's
//              own run promotes, and hands the later step PLX_DRY_RUN=true
//              (step 10), which makes `plx promote` print what it would push
//              and push nothing, its result line saying so ("dry run, nothing
//              pushed"): the job ends green, with no condition in the workflow.
//              On the forge the line is a notice (::notice::), which the run's
//              summary shows. Every push to the source has a run to promote
//              from, since on_commit has no paths filter. A step handed no
//              commit (a run the workflow was not started by), one that is no
//              full SHA, an environment the repo does not declare and a source
//              that is not on the remote fail the job before anything is read
//              from the vault or minted, so that nothing is promoted on a
//              decision that could not be made. It reads the remote through the
//              checkout the step runs in, which the workflow makes first; the
//              commit's run itself was green (the job's condition on the run's
//              conclusion). What is left of the gap: between this comparison
//              and the push of `plx promote`, the minting of the token and a
//              full-history checkout among what lies between, the source's head
//              can still move, and `plx promote` then promotes the newer head,
//              whose own run has not finished; the step does not try to close
//              it, and the run of that newer push, once green, promotes again.
//              The fast-forward may bring a changed workflow file onto the
//              branch, hence the token's workflows write: GitHub's docs ask it
//              of an App that edits a file under .github/workflows; that the
//              forge refuses a fast-forward without it is relied on, not
//              verified.
//
// changeset and update can run before the checkout, which they make with the
// token this step hands them; promote runs after a first checkout, the one
// that brings the marker and the remote it reads, and its second one takes the
// token. Every kind also depends on where it runs: a
// forge runner (RUNNER_ENVIRONMENT github-hosted) or a slot of the tenant's
// runner host, which is on the overlay already and whose repo slots carry
// their host's cache servers. In order:
//
//   1. Refuse, before anything is read, a deploy job in any workflow (the
//      forge's GITHUB_WORKFLOW), and a repo job publishing images in the
//      workflow on_push of an app repo, on a branch that deploys nowhere, or
//      on a tag, as a run started by hand can be: the command fails in one
//      line naming the branch and the branches that deploy. A package repo's
//      on_push, started by hand on any branch for snapshot versions, is not
//      refused.
//      A promote job also compares here, before anything is read from the
//      vault or minted:
//      the followed run's commit (FOLLOWED_COMMIT) with the head of the
//      environment's source on the remote, and fails or leaves the later
//      `plx promote` a dry run as the job kind above says.
//   2. changeset, update and promote: take the tenant's GitHub App from the forge where
//      the step has both the variable GH_CLIENT_ID and the secret
//      GH_PRIVATE_KEY in its environment, masking the key, and then read
//      nothing from the vault.
//   3. Where the job has something to read from the vault (below) and a
//      credential for it (a Connect server or the service account's token)
//      and the runner no `op`, as the forge's own runners have none, install
//      the pinned version into RUNNER_TEMP/op, verified by its signature
//      (core/op.ts says how, and where the version is stated); a runner that
//      has `op` is left as it is. A job with nothing to read installs nothing.
//      A deploy job's directory of `op` is put on the PATH of the later steps
//      (step 10), where its playbook reads the stacks' secrets with it.
//      Where the job has no credential, as the job of a pull request from a
//      fork has none, a repo job reads nothing from the vault, says so in one
//      line, a warning annotation of the run, and goes on at step 7 with the
//      logins, which are its own token's: no server-actions key and no overlay
//      join, so that the verbs run without the remote cache, except where the
//      runner itself names cache servers and tokens, as a slot of a runner
//      host does. A repo job publishing images in the workflow on_push, whose
//      images carry the repo's one key, a deploy job, which cannot
//      deploy without the deploy key, and a changeset, update or promote job without the App on the forge fail there,
//      in one line that names the credentials missing; the last names both
//      ways to the App.
//   4. Read from the vault `<owner>-ci` what the job needs, every read through
//      the one function of core/vault.ts, which reaches the vault through the
//      runner's Connect server where the runner carries one and with the
//      service account otherwise, never with both, and masks each secret in
//      the log as it reads it, before anything else is printed:
//        repo       publishing images: repo_<repo>/server-actions-key; on a
//                   forge runner of a repo that names a cache host
//                   (PLX_TURBO_CACHE_HOST, from its mise.toml) on `--overlay
//                   netbird`, also netbird/setup-key and
//                   turbo-cache/shared-token and turbo-cache/trusted-token.
//                   Publishing no image, only the latter three, and where
//                   there is no overlay to join nothing at all.
//        deploy     deploy-ssh/private key (as OpenSSH); on a forge runner
//                   with `--overlay netbird`, also netbird/setup-key. A job
//                   with neither credential fails here in one line, before
//                   any host is reached; one whose vault lacks the item
//                   fails here in two lines, before any host is reached: the
//                   first names the item, `op`'s own error follows.
//        changeset  without the App on the forge: github-app/client-id and
//        update,    github-app/private-key
//        promote
//      A key pasted into a one-line field gets its lines back, and each of them is masked as it is
//      restored.
//   5. update: where the runner has no `gh`, which plx update asks the forge
//      with, install the pinned version with mise (core/gh.ts), before any
//      token is minted; a runner without mise either fails in one line.
//      Then mint a token of the tenant's GitHub App, masked, for one repo
//      with the permissions the job needs, and nothing else; the App's key
//      never leaves this process: the calls to the forge's API are handed the
//      JWT on stdin and run without the App's key and the vault's
//      credentials.
//        deploy     none: a deploy reads only its own repo
//        changeset  the job's own repo, contents write
//        update     the job's own repo, contents, pull requests and workflows
//                   write
//        promote    the job's own repo, contents and workflows write
//      Each call waits 10 s for a connection and 30 s for its answer. Where
//      GitHub refuses the App (401), finds it not installed on the repo
//      (404), or does not answer, the job fails in one line naming the App's
//      client ID and the repo.
//   6. Say where the App's credentials or the vault were read.
//   7. Log in, each file 0600 in a directory 0700 under RUNNER_TEMP:
//        repo       publishing images, and deploy: to the forge's image
//        deploy     registry with the job's own token (GITHUB_TOKEN as
//                   GITHUB_ACTOR), in a Docker config of the job's own, which
//                   buildx reads: the images are pushed with it, and plx
//                   deploy reads their digests with it
//        all but    with `--private-packages`, to the forge's package registry
//        deploy     with the job's own token, in a user-level npmrc; a repo
//                   job with `--publishes github` too, and its npmrc maps the
//                   owner's scope, in lower case, to that registry, so that
//                   `changeset publish` asks it which versions exist
//      deploy: start an SSH agent on a socket under RUNNER_TEMP and add the
//      deploy key.
//   8. On a forge runner, where step 4 read a setup key: join the overlay as
//      an ephemeral peer named `ci-<run id>-<job>`, and wait until the cache
//      host resolves (repo) or the network map names a peer (deploy, whose
//      key reaches the app hosts and not the cache host). A repo job that
//      cannot join goes on without the remote cache and warns on the run; a
//      deploy job fails.
//   9. repo: find the trusted cache server turbow would use for build, e2e and
//      publish (PLX_TURBO_TRUSTED, else port 8586 of the cache host, which a
//      forge runner reaches only where it joined) and ask it once, with the
//      trusted token, as turbow does. Where none is named, the forge runner
//      did not join, or the server does not answer 200 within two seconds,
//      the job gets the variable PLX_TURBO_TRUSTED=local, and turbow gives the
//      runs that would use the trusted server the local cache of the job's
//      checkout, so that each build runs once. Asked once, so that every step
//      keeps one answer.
//      Where the server answers, or is named without a token (which turbow
//      fails the verb for), nothing is handed and turbow works as ever.
//  10. Hand later steps what they need. As outputs of the step:
//        repo       server-actions-key, publishing images, for the build and
//                   publish steps alone
//        changeset, app-token, for the checkout that pushes and, in update,
//        update,    for gh (GH_TOKEN)
//        promote
//        repo and   joined=true, where the job joined the overlay
//        deploy
//      As variables of the job (GITHUB_ENV): DOCKER_CONFIG; with an npmrc,
//      NPM_CONFIG_USERCONFIG; PLX_TURBO_SHARED_TOKEN and
//      PLX_TURBO_TRUSTED_TOKEN where step 4 read them; PLX_TURBO_TRUSTED=local
//      (step 9); SSH_AUTH_SOCK; PLX_DRY_RUN=true, of a promote job that
//      promotes nothing. No secret of the vault is a variable of the job
//      but the two cache tokens. First on the job's PATH (GITHUB_PATH): the
//      directory of the gh installed in step 5, and of the op installed in
//      step 3 for a deploy job.
//
// Under --dry-run it reads and masks, calls no API, and writes, installs and
// starts nothing. Exit code 1 where the refusal, a missing credential,
// a read, the token, the install of op or gh, a deploy job's join, or a
// promote job's declaration or source fails; 2 for a mistake in the
// arguments, among them a promote job handed no commit or one that is no
// full SHA, and an option of another kind of job, before anything is read: `--private-packages` belongs to repo,
// changeset and update, `--publishes` to repo, and an environment to promote
// alone, which needs one.
//
//   plx-ci setup repo --overlay netbird --private-packages
//   plx-ci setup repo --publishes github
//   plx-ci setup deploy --overlay netbird
//   plx-ci setup changeset
//   plx-ci setup promote staging
//   plx-ci setup update --private-packages

import { UsageError } from '@plexus-ms/lib';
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
        'what the job is for: repo, the repo verbs; deploy, plx deploy; changeset, the changeset a bump owes; update, plx update; promote, plx promote',
      ).choices(JOBS),
    )
    .argument('[environment]', 'promote: the environment the job promotes')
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
    .action(
      async (
        job: Job,
        environment: string | undefined,
        opts: { overlay: Overlay; privatePackages?: boolean; publishes: Publishes },
        command: Command,
      ) => {
        for (const [option, key, kinds] of OWN) {
          if (command.getOptionValueSource(key) !== 'cli' || kinds.includes(job)) continue;
          const named =
            kinds.length > 1 ? `jobs ${kinds.slice(0, -1).join(', ')} and ${kinds.at(-1)}` : `job ${kinds[0]}`;
          throw new UsageError(`${option} is an option of the ${named}, not of ${job}`);
        }
        if (job === 'promote' && !environment) throw new UsageError('promote promotes an environment: name it');
        if (job !== 'promote' && environment)
          throw new UsageError(`an environment is an argument of the job promote, not of ${job}`);
        await setup(contextOf(command), { job, environment, ...opts });
      },
    );
}

/** The options of some kinds of job alone, by the key commander gives them: named for another kind, a mistake. */
const OWN: [string, string, Job[]][] = [
  ['--private-packages', 'privatePackages', ['repo', 'changeset', 'update']],
  ['--publishes', 'publishes', ['repo']],
];
