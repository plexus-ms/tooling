// The offline harness for the version, both sides of it: `ship` cutting it here,
// and @plexus-ms/lib's `update` taking it, in one repo and recursively, end to end. It
// lives in the package that depends on both. A scratch workspace laid out like ~/dev — the
// two versioned repos, tooling (which holds the templates) and the compendium, with
// bare "origin" remotes, a tenant with a web repo (root + one app, on develop)
// and a platform repo (on main), each with a bare origin of its own — plus
// fakes for `mise`, `gh` and `npm` on PATH, and a scratch "forge" the gh and
// npm fakes share.
// Each scenario builds a fresh fixture, runs `ship`, `update` or `update --recursive`
// against it with the real Io, and asserts on tags, releases, the consumers'
// origins, the summary and the narration.
//
// The tenant's repos come in two kinds. On the engine (the default), their
// markers carry `version` and `templates`, and `update` takes a version with
// the engine: the templates of a version are written by `templatesFor`, the
// running plx is 0.1.0 with those of 0.1.0 bundled, and every other version is
// "fetched" by `fakeFetch`, which writes that version's templates and hands
// this workspace's plx-template to render them, as an installed one would be
// run. A template renders template-owned.txt and notes.txt, "generated" at
// 0.1.0 and "updated from <version>" after it, and the root of the web repo
// its package.json and, after 0.1.0, a new question `lint` with a default;
// the two repo templates their mise.toml with the plx pin at the version;
// the app's template old.txt at 0.1.0 only, which later versions drop;
// the app's template a born-once layout.txt, which the fixture's app lacks.
// Uncrossed, for the refusal of `update`, their answers files sit beside the
// markers.
//
// The dry run of `ship` previews the unreleased templates in the consumers: the
// templates of tooling at its working tree (templatesFor of 0.2.0, with the pins
// of 0.1.0 that ship has yet to move) are the new side, the fake fetch gives
// the old one.
// Fake gh: releases and pull requests are files under the forge, keyed by the
// repo (the basename of origin); `release create` checks the tag is on origin,
// keeps the release's notes (notes-<tag>) and, on tooling, "publishes" the
// version to the fake registry. A pull request is pr-<branch> (its URL) with
// .body, .base, .draft and, once a human closes it, .state (CLOSED) beside
// it; `pr list` answers as JSON, `pr ready`
// (--undo) sets .draft, and `api repos/{owner}/{repo}/pulls/<n> --method
// PATCH -f body=…` rewrites .body, `api …/compare/<base>...<sha> --jq …`
// counts in the bare remote, and `api …/pulls/<n>/requested_reviewers
// --method POST -f reviewers[]=…` appends the logins to .reviewers. Knobs:
//   FAKE_GH_LOGGED_OUT=1              `gh auth status` fails
//   FAKE_GH_MUTABLE=1                 releases are created mutable
//   FAKE_GH_CREATE_FAIL=<repo>        `gh release create` fails in that repo
//   FAKE_GH_REVIEW_FAIL=1             a review request fails
//   FAKE_GH_PR_CREATE_FAIL=1          `gh pr create` fails
//   FAKE_GH_FORK_PR=1                 `gh pr list` also lists an open pull request from a fork's branch of that name
//   FAKE_GH_NO_DRAFTS=1               the forge refuses a draft: `gh pr create --draft` and `gh pr ready --undo` fail
//   FAKE_GH_PR_LIST_FAIL=1            `gh pr list` fails
//   FAKE_GH_USER=<login>              who `gh pr create` opens as (default plx-bot)
//   FAKE_GH_RELEASE_VIEW_FAIL=1       `gh release view` fails with a gateway error, not "release not found"
// `api repos/<o>/<r>/releases` lists that repo's releases as "<tag> <date>",
// the date from `versionCut` (default: 2026-01-01, the fixture's epoch).
// Fake npm: `npm view <pkg>@<v> version` answers once tooling's release of
// v exists and FAKE_NPM_POLLS polls have gone by; FAKE_NPM_NEVER=1 never answers.
// Every invocation is appended to FAKE_LOG.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { PassThrough } from 'node:stream';
import { after, test } from 'node:test';
import {
  apply,
  Context,
  diagnose,
  examine,
  type FetchVersion,
  isClean,
  newSite,
  type Options,
  type RecursiveOptions,
  realIo,
  removeMarkerKeys,
  type Summary,
  setMarkerKeys,
  summarize,
  templatesRoot,
  type UpdateOptions,
  update,
  updateRecursive,
  VERSIONED_REPOS,
  writeVersionFiles,
} from '@plexus-ms/lib';
import { CURRENT, REUSED, templatesBefore } from '../../lib/src/testing/before.ts';
import { pathsOf, renderBundled, textOf } from '../../lib/src/testing/bundled.ts';
import { type ShipOptions, type ShipResult, ship } from './ship.ts';

const TMP = realpathSync(mkdtempSync(join(tmpdir(), 'plx-ship-')));
after(() => rmSync(TMP, { recursive: true, force: true }));

// Git must not reach the user's config: no signing (1Password would prompt),
// a stand-in identity, main as the default branch.
const gitconfig = join(TMP, 'gitconfig');
process.env.GIT_CONFIG_NOSYSTEM = '1';
process.env.GIT_CONFIG_GLOBAL = gitconfig;
process.env.GIT_AUTHOR_DATE = '2026-01-01T00:00:00Z';
process.env.GIT_COMMITTER_DATE = '2026-01-01T00:00:00Z';
for (const [k, v] of [
  ['user.name', 'ship-test'],
  ['user.email', 'ship-test@localhost'],
  ['commit.gpgsign', 'false'],
  ['tag.gpgsign', 'false'],
  ['init.defaultBranch', 'main'],
])
  execFileSync('git', ['config', '--file', gitconfig, k ?? '', v ?? '']);

/**
 * Run `body` with git's colour forced on, as a user's config can: what plx
 * parses of git's output must not depend on it. The update runs go through it.
 */
async function coloured<T>(body: () => Promise<T>): Promise<T> {
  const pairs = [
    ['color.ui', 'always'],
    ['color.grep', 'always'],
    ['color.diff', 'always'],
    ['color.status', 'always'],
  ];
  process.env.GIT_CONFIG_COUNT = String(pairs.length);
  pairs.forEach(([k, v], i) => {
    process.env[`GIT_CONFIG_KEY_${i}`] = k;
    process.env[`GIT_CONFIG_VALUE_${i}`] = v;
  });
  try {
    return await body();
  } finally {
    delete process.env.GIT_CONFIG_COUNT;
    pairs.forEach((_, i) => {
      delete process.env[`GIT_CONFIG_KEY_${i}`];
      delete process.env[`GIT_CONFIG_VALUE_${i}`];
    });
  }
}

const FAKE_BIN = join(TMP, 'bin');
mkdirSync(FAKE_BIN);
const script = (name: string, body: string) => {
  writeFileSync(join(FAKE_BIN, name), `#!/usr/bin/env bash\nset -euo pipefail\n${body}`);
  chmodSync(join(FAKE_BIN, name), 0o755);
};
// Fake mise: logs. `mise tasks ls --json` in a newborn lists the contract verbs
// from its own mise.toml. Knobs:
//   FAKE_PNPM_FAIL=1                     \`mise exec -- pnpm install\` fails
// Anything else it only logs.
script(
  'mise',
  `echo "mise $* ignored=\${MISE_IGNORED_CONFIG_PATHS:-}" >> "$FAKE_LOG"
case "$*" in "exec -- pnpm install"*) [ -z "\${FAKE_PNPM_FAIL:-}" ] || { echo "ERR_PNPM_FETCH_404 on purpose" >&2; exit 1; } ;; esac
if [ "$1 \${2:-}" = "tasks ls" ]; then
  src="$(pwd -P)/mise.toml"; sep=; printf '['
  for task in $(cat mise.toml); do printf '%s{"name":"%s","source":"%s"}' "$sep" "$task" "$src"; sep=,; done
  echo ']'
fi
`,
);
script(
  'gh',
  `repo="$(basename "$(git remote get-url origin 2>/dev/null || echo "$PWD")" .git)"
# \`gh api repos/<owner>/<repo>/...\` names its repo in the path.
case "$2" in repos/[!{]*/[!{]*/*) r="\${2#repos/*/}"; repo="\${r%%/*}" ;; esac
echo "gh[$repo] $*" >> "$FAKE_LOG"
dir="$FAKE_FORGE/$repo"; mkdir -p "$dir"
arg() { local k="$1"; shift; while [ $# -gt 0 ]; do [ "$1" = "$k" ] && { echo "$2"; return; }; shift; done; }
has() { local k="$1"; shift; for a in "$@"; do [ "$a" = "$k" ] && { echo true; return; }; done; echo false; }
prs() { for f in "$dir"/pr-*; do case "$f" in *.body|*.base|*.draft|*.reviewers|*.state|*.author|*.head) ;; *) [ -f "$f" ] && echo "$f" ;; esac; done; }
# \`-R <owner>/<repo>\` names the repo whatever the directory.
named="$(arg -R "$@")"; [ -z "$named" ] || { repo="\${named##*/}"; dir="$FAKE_FORGE/$repo"; mkdir -p "$dir"; }
case "$1 $2" in
  "auth status") [ -z "\${FAKE_GH_LOGGED_OUT:-}" ] || { echo "not logged in" >&2; exit 1; }; echo "logged in" ;;
  "release view")
    # The fixture's epoch version, 0.1.0, is released, though the forge lists no release of it.
    [ -z "\${FAKE_GH_RELEASE_VIEW_FAIL:-}" ] || { echo "HTTP 502: Bad Gateway" >&2; exit 1; }
    [ "$3" != 0.1.0 ] || { echo true; exit 0; }
    [ -f "$dir/release-$3" ] || { echo "release not found" >&2; exit 1; }; cat "$dir/release-$3" ;;
  "release create")
    [ "\${FAKE_GH_CREATE_FAIL:-}" != "$repo" ] || { echo "release create failed on purpose" >&2; exit 1; }
    git ls-remote --exit-code --tags origin "refs/tags/$3" >/dev/null || { echo "tag $3 not on origin" >&2; exit 1; }
    [ -z "\${FAKE_GH_MUTABLE:-}" ] && echo true > "$dir/release-$3" || echo false > "$dir/release-$3"
    arg --notes "$@" > "$dir/notes-$3"
    [ "$repo" != tooling ] || echo "$3" >> "$FAKE_FORGE/npm-published" ;;
  "api "*)
    case "$2" in
      *"/releases/tags/"*) cat "$dir/release-\${2##*/}" ;;
      *"/compare/"*)
        # The forge counts from the merge base, in the repository itself, whatever the clone holds.
        range="\${2##*/compare/}"; o="$(git remote get-url origin | sed 's|^file://||')"; r="\${range%%...*}..\${range##*...}"
        git -C "$o" rev-list --count "$r"
        # Asked for the commits too: the message of the first, the oldest.
        case "$*" in *commits*) f="$(git -C "$o" rev-list --reverse "$r" | head -1)"; [ -z "$f" ] || git -C "$o" log -1 --format=%B "$f" ;; esac ;;
      *"/requested_reviewers")
        [ -z "\${FAKE_GH_REVIEW_FAIL:-}" ] || { echo "fake gh: a reviewer is not a collaborator" >&2; exit 1; }
        n="\${2%/requested_reviewers}"; n="\${n##*/}"
        for f in $(prs); do [ "$(sed 's|.*/||' "$f")" = "$n" ] || continue
          for a in "$@"; do case "$a" in "reviewers[]="*) echo "\${a#reviewers[]=}" >> "$f.reviewers" ;; esac; done; done ;;
      *"/pulls/"*)
        for f in $(prs); do [ "$(sed 's|.*/||' "$f")" = "\${2##*/}" ] || continue; b="$(arg -f "$@")"; printf '%s' "\${b#body=}" > "$f.body"; done ;;
      *"/releases") for f in "$dir"/release-*; do [ -f "$f" ] || continue; v="\${f##*/release-}"; echo "$v $(cat "$dir/date-$v" 2>/dev/null || echo 2026-01-01T00:00:00Z)"; done ;;
      *) ls "$dir"/release-* 2>/dev/null | tail -1 | xargs -r cat ;;
    esac ;;
  "pr view") for f in $(prs); do [ "$(cat "$f")" = "$3" ] && cat "$f.body"; done; true ;;
  "pr list")
    [ -z "\${FAKE_GH_PR_LIST_FAIL:-}" ] || { echo "fake gh: HTTP 502 on purpose" >&2; exit 1; }
    head="$(arg --head "$@")"; h="$(echo "$head" | tr / -)"; tip="$(git ls-remote origin "refs/heads/$head" | cut -f1)"; sep=""; printf '['
    # Closed ones of an earlier branch of the name first, then the current one; an open one is at the tip.
    for f in "$dir"/old-*-pr-"$h" "$dir/pr-$h"; do [ -f "$f" ] || continue
      state="$(cat "$f.state" 2>/dev/null || echo OPEN)"; oid="$(cat "$f.head")"; [ "$state" != OPEN ] || oid="$tip"
      printf '%s{"url":"%s","number":%s,"isDraft":%s,"state":"%s","author":{"login":"%s"},"headRefOid":"%s","isCrossRepository":false}' "$sep" "$(cat "$f")" "$(sed 's|.*/||' "$f")" "$(cat "$f.draft")" "$state" "$(cat "$f.author")" "$oid"; sep=,
    done
    [ -z "\${FAKE_GH_FORK_PR:-}" ] || printf '%s{"url":"https://forge/fork/pull/99","number":99,"isDraft":false,"state":"OPEN","author":{"login":"stranger"},"headRefOid":"%s","isCrossRepository":true}' "$sep" "$tip"
    echo ']' ;;
  "pr create")
    [ -z "\${FAKE_GH_PR_CREATE_FAIL:-}" ] || { echo "fake gh: pr create failed on purpose" >&2; exit 1; }
    [ -z "\${FAKE_GH_NO_DRAFTS:-}" ] || [ "$(has --draft "$@")" = false ] || { echo "fake gh: no drafts here" >&2; exit 1; }
    head="$(arg --head "$@")"; f="$dir/pr-$(echo "$head" | tr / -)"
    # A closed one of the name is kept aside, as the forge keeps it.
    if [ -f "$f" ] && [ "$(cat "$f.state" 2>/dev/null || echo OPEN)" != OPEN ]; then
      for x in "$f" "$f".*; do mv "$x" "$dir/old-$(cat "$dir/count-pr")-\${x##*/}"; done
    fi
    [ ! -f "$f" ] || { echo "a pull request for $head already exists" >&2; exit 1; }
    n=$(( $(cat "$dir/count-pr" 2>/dev/null || echo 0) + 1 )); echo "$n" > "$dir/count-pr"
    echo "https://forge/$repo/pull/$n" > "$f"
    git ls-remote origin "refs/heads/$head" | cut -f1 > "$f.head"
    has --draft "$@" > "$f.draft"; echo "\${FAKE_GH_USER:-plx-bot}" > "$f.author"
    arg --body "$@" > "$f.body"; arg --base "$@" > "$f.base"; cat "$f" ;;
  "pr ready")
    [ -z "\${FAKE_GH_NO_DRAFTS:-}" ] || [ "$(has --undo "$@")" = false ] || { echo "fake gh: no drafts here" >&2; exit 1; }
    for f in $(prs); do [ "$(cat "$f")" = "$3" ] && has --undo "$@" > "$f.draft"; done; true ;;
  *) echo "fake gh: unexpected $*" >&2; exit 1 ;;
esac
`,
);
script(
  'npm',
  `echo "npm $*" >> "$FAKE_LOG"
[ "$1 $3" = "view version" ] || { echo "fake npm: unexpected $*" >&2; exit 1; }
v="\${2##*@}"
polls=$(( $(cat "$FAKE_FORGE/npm-polls" 2>/dev/null || echo 0) + 1 )); echo "$polls" > "$FAKE_FORGE/npm-polls"
[ -z "\${FAKE_NPM_NEVER:-}" ] || exit 0
[ "$polls" -gt "\${FAKE_NPM_POLLS:-0}" ] || exit 0
grep -qx "$v" "$FAKE_FORGE/npm-published" 2>/dev/null && echo "$v" || true
`,
);
process.env.PATH = `${FAKE_BIN}:${process.env.PATH}`;

// ── fixture ──────────────────────────────────────────────────────────────────
const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const put = (path: string, text: string) => {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, text);
};
const read = (path: string) => readFileSync(path, 'utf8');
const commit = (repo: string, message: string) => {
  git(repo, 'add', '-A');
  git(repo, 'commit', '--quiet', '-m', message);
};
const TOOLING_REF = 'plexus-ms/tooling/.github/workflows/';
/** A tenant repo's marker before it crossed over: nothing to state, so an empty frontmatter (§ 1.4 PLX). */
const MARKER = '---\n---\n\n- A tenant repo.\n';
/** A marker on the engine with `keys` in its frontmatter. */
const marker = (keys: string) => `---\n${keys}---\n\n- A tenant repo.\n`;

/** What a template writes into the files it owns at `version`: "generated" at 0.1.0, which the fixture's repos hold. */
const owned = (version: string) => (version === '0.1.0' ? 'generated' : `updated from ${version}`);
/** notes.txt at `version`: its first line moves with the version, its last a person may edit without a conflict. */
const notes = (version: string) => `${owned(version)}\n1\n2\n3\nend\n`;
/** The line of a repo template's mise.toml that pins plx at `version`. */
const pinLine = (version: string) => `"npm:@plexus-ms/cli" = { version = "${version}", allow_low_downloads = true }`;
/** A repo template's mise.toml at `version`: the plx pin between lines no version changes. */
const miseToml = (version: string) =>
  `[tools]\n# plx, at the version the repo is on\n${pinLine(version)}\nnode = "24"\n`;

/** A template of the fixture refuses to render: it gains a question without a default (`templatesFor`). */
let REQUIRING: string | undefined;

/** What a test adds to a template's manifest at a version: lines below `questions:`, below `reads:`, and at its top level. */
let ASKED: (template: string, version: string) => { questions?: string[]; reads?: string[]; top?: string[] } =
  () => ({});

/**
 * The templates of `version` below `root`: the web repo's root (`repo-turbo`),
 * its app (`app-nextjs`), and the operations repo (`repo-operations`). After
 * 0.1.0 the web root's template asks `lint`, with a default. The templates
 * of a version that was built carry their `variables.json` (`carry`), those of
 * the checkout being cut do not.
 */
function templatesFor(version: string, root: string, carry = true): string {
  const files = (template: string) =>
    ({
      'files/template-owned.txt': `${owned(version)}\n`,
      'files/notes.txt': notes(version),
      ...(template === 'repo-turbo'
        ? { 'files/package.json': version === '0.1.0' ? '{"name": "web"}\n' : '{"name": "touched"}\n' }
        : {}),
      ...(template === 'app-nextjs' ? {} : { 'files/mise.toml.jinja': miseToml('{{ _plexus_version }}') }),
      ...(template === 'app-nextjs' && version === '0.1.0' ? { 'files/old.txt': 'old\n' } : {}),
      // Only the checkout being cut: a render of it at any other version than the one being cut fails.
      ...(carry
        ? {}
        : {
            'files/version-guard.txt.jinja': `{% if _plexus_version != '${version}' %}{{ rendered_at_the_wrong_version }}{% endif %}ok\n`,
          }),
    }) as Record<string, string>;
  for (const template of ['repo-turbo', 'app-nextjs', 'repo-operations']) {
    // The app's layout is born once, and the fixture's apps leave it out, as a route-group app does.
    const born =
      template === 'app-nextjs'
        ? { 'files/layout.txt': `layout of ${version}\n`, policies: ['policies:', '  layout.txt: born-once'] }
        : undefined;
    const asked = ASKED(template, version);
    const questions = [
      ...(template === 'repo-turbo' && version !== '0.1.0' ? ['  lint:', '    default: strict'] : []),
      ...(REQUIRING === template && version !== '0.1.0' ? ['  region:', '    type: str'] : []),
      ...(asked.questions ?? []),
    ];
    const manifest = [
      `name: ${template}`,
      ...(questions.length ? ['questions:', ...questions] : []),
      ...(asked.reads?.length ? ['reads:', ...asked.reads] : []),
      ...(asked.top ?? []),
      ...(born?.policies ?? []),
      '',
    ].join('\n');
    const extra = born ? { 'files/layout.txt': born['files/layout.txt'] } : {};
    // What the build of a plx writes into the templates it packs: the version they are, which the checkout never holds.
    const variables = carry ? { 'variables.json': `${JSON.stringify({ _plexus_version: version })}\n` } : {};
    for (const [path, text] of Object.entries({ 'template.yml': manifest, ...files(template), ...extra, ...variables }))
      put(join(root, template, path), text);
  }
  return root;
}

/** This workspace's plx-template, standing in for the one a fetched version brings. */
const PLX_TEMPLATE = join(import.meta.dirname, '..', '..', 'cli-template', 'src', 'bin.ts');

/** The versions the fake fetch was asked for, in order. */
let FETCHED: string[] = [];
/** Where the fake fetch was asked to put each version: `<scratch of the run>/versions/<version>`. */
let FETCHED_INTO: string[] = [];
/** The fake fetch fails, as an unreachable registry would. */
let FETCH_FAILS = false;

/** Another version's templates and plx-template, from the fixture instead of the registry. */
const fakeFetch: FetchVersion = async (_ctx, version, into) => {
  FETCHED.push(version);
  FETCHED_INTO.push(into);
  if (FETCH_FAILS) throw new Error(`npm error 404 Not Found - @plexus-ms/cli@${version}`);
  return { plxTemplate: PLX_TEMPLATE, templates: templatesFor(version, join(into, 'templates')) };
};

/** How `update` runs in the fixture: plx 0.1.0, with its templates bundled, and the fake fetch. */
const engine = () => ({ plxVersion: '0.1.0', templates: templatesFor('0.1.0', join(WS, 'bundled')), fetch: fakeFetch });

let WS = '';
const FAKE_LOG = () => join(WS, 'fake.log');
const FORGE = () => join(WS, 'forge');
const fakeLog = () => read(FAKE_LOG()).split('\n').filter(Boolean);
const up = (r: string) => join(WS, 'plexus-ms', r);
const remote = (r: string) => join(WS, 'remotes', `${r}.git`);

/** A bare origin for a repo, with its branches and tags pushed, and the branch the repo is on as its default. */
const withOrigin = (path: string, name: string) => {
  git(WS, 'init', '--quiet', '--bare', remote(name));
  git(remote(name), 'symbolic-ref', 'HEAD', `refs/heads/${git(path, 'symbolic-ref', '--short', 'HEAD')}`);
  git(path, 'remote', 'add', 'origin', remote(name));
  git(path, 'push', '--quiet', 'origin', '--all');
  git(path, 'push', '--quiet', 'origin', '--tags');
};

function fixture(name: string, kind: 'engine' | 'uncrossed' = 'engine'): void {
  WS = join(TMP, `ws-${name}`);
  REQUIRING = undefined;
  ASKED = () => ({});
  FETCHED = [];
  FETCHED_INTO = [];
  FETCH_FAILS = false;
  rmSync(WS, { recursive: true, force: true });
  mkdirSync(join(WS, 'plexus-ms'), { recursive: true });
  mkdirSync(join(WS, 'remotes'));
  mkdirSync(join(WS, 'acme'));
  mkdirSync(FORGE());
  for (const r of VERSIONED_REPOS) git(WS, 'init', '--quiet', up(r));
  const prim = up('tooling');
  for (const c of ['host', 'platform', 'infrastructure', 'ci'])
    put(join(prim, `ansible/${c}/galaxy.yml`), 'version: 0.1.0                # mirrors the Plexus version tag\n');
  for (const p of ['cli', 'cli-ci', 'cli-template', 'lib'])
    put(join(prim, `packages/${p}/package.json`), `{\n  "name": "@plexus-ms/${p}",\n  "version": "0.1.0"\n}\n`);
  put(
    join(prim, 'package.json'),
    '{\n  "name": "tooling",\n  "devDependencies": { "@plexus-ms/config": "^0.0.1" }\n}\n',
  );
  put(join(prim, '.github/workflows/pipeline.yml'), `jobs:\n  ci:\n    uses: ${TOOLING_REF}ci.yml@0.1.0\n`);
  put(join(prim, 'packages/lib/src/standard-index.json'), '{\n  "version": "0.1.0",\n  "citable": []\n}\n');
  // The templates, as the checkout being cut holds them: the unreleased content. A literal pin of the
  // last version in a plain `.yml` and `.toml` of a template is one a cut must leave as it is.
  const templates = join(prim, 'templates');
  templatesFor('0.2.0', templates, false);
  put(join(templates, 'repo-turbo/stray.yml'), `jobs:\n  changes:\n    uses: ${TOOLING_REF}changes.yml@0.1.0\n`);
  put(join(templates, 'repo-turbo/stray.toml'), miseToml('0.1.0'));
  put(
    join(templates, 'repo-turbo/files/.github/workflows/template-ci.yml.jinja'),
    `jobs:\n  changes:\n    uses: ${TOOLING_REF}changes.yml@0.1.0\n`,
  );
  put(
    join(templates, 'repo-turbo/files/dev-deps.json.jinja'),
    '{\n  "devDependencies": {\n    "@plexus-ms/config": "^0.0.1"\n  }\n}\n',
  );
  put(
    join(templates, 'repo-turbo/files/workspace-catalog.yaml'),
    'catalog:\n  typescript: ^6\ncatalogs:\n  plexus:\n    "@plexus-ms/config": 0.0.1\n',
  );
  put(
    join(templates, 'repo-operations/files/requirements.yml'),
    'collections:\n  - name: https://github.com/plexus-ms/tooling.git#/ansible/host/\n    type: git\n    version: 0.1.0\n  - name: https://github.com/plexus-ms/tooling.git#/ansible/platform/\n    type: git\n    version: 0.1.0\n  - name: community.docker\n    version: 9.9.9\n',
  );
  // The compendium: the map with a draft version, two standard modules (a
  // contract and an approach) and one candidate module.
  const comp = up('compendium');
  put(join(comp, 'mise.toml'), '[tools]\n"npm:@plexus-ms/cli" = { version = "0.0.1", allow_low_downloads = true }\n');
  put(
    join(comp, 'essentials/standard.md'),
    '---\ntitle: The Plexus Standard (PLX)\nversion: v0\ntimestamp: 2025-12-31\norder: 1\n---\n\nProse.\n',
  );
  put(
    join(comp, 'contracts/alpha.md'),
    '---\ncode: PLX-Alpha\nmaturity: standard\nbinds: repo\n---\n\n## § 1 One\n\n> - A repo MUST alpha.\n',
  );
  put(
    join(comp, 'approaches/beta.md'),
    '---\ncode: PLX-Beta\nmaturity: standard\nbinds: host\n---\n\n## § 1 One\n\n> - A host MUST beta.\n',
  );
  put(
    join(comp, 'approaches/gamma.md'),
    '---\ncode: PLX-Gamma\nmaturity: candidate\nbinds: host\n---\n\nProse only.\n',
  );
  for (const r of VERSIONED_REPOS) {
    commit(up(r), 'initial');
    git(up(r), 'tag', '-a', '0.1.0', '-m', 'Plexus 0.1.0');
    withOrigin(up(r), r);
  }
  // Since the last version: alpha's requirement moved, delta is new, beta is as it was.
  put(
    join(comp, 'contracts/alpha.md'),
    '---\ncode: PLX-Alpha\nmaturity: standard\nbinds: repo\n---\n\n## § 1 One\n\n> - A repo MUST alpha twice.\n',
  );
  put(
    join(comp, 'approaches/delta.md'),
    '---\ncode: PLX-Delta\nmaturity: standard\nbinds: app\n---\n\n## § 1 One\n\n> - An app MUST delta.\n',
  );
  commit(comp, 'alpha moves, delta arrives');
  git(comp, 'push', '--quiet', 'origin', 'main');

  // Tenant acme: web (develop) with one app, platform (main), each with an origin.
  const tweb = join(WS, 'acme/web');
  const tplat = join(WS, 'acme/platform');
  git(WS, 'init', '--quiet', tweb);
  git(tweb, 'checkout', '--quiet', '-b', 'develop');
  if (kind === 'uncrossed') {
    put(join(tweb, 'PLEXUS.md'), MARKER.trimEnd());
    put(join(tweb, '.copier-answers.yml'), '_commit: 0.1.0\n_src_path: gh:plexus-ms/template-repo-turbo\n');
    put(join(tweb, 'apps/site/.copier-answers.yml'), '_commit: 0.1.0\n_src_path: gh:plexus-ms/template-app-nextjs\n');
  } else {
    put(join(tweb, 'PLEXUS.md'), marker('version: 0.1.0\ntemplates: [repo-turbo]\n'));
    put(join(tweb, 'apps/site/PLEXUS.md'), marker('templates: [app-nextjs]\n'));
    put(join(tweb, 'notes.txt'), notes('0.1.0'));
    put(join(tweb, 'mise.toml'), miseToml('0.1.0'));
    put(join(tweb, 'apps/site/notes.txt'), notes('0.1.0'));
    put(join(tweb, 'apps/site/old.txt'), 'old\n');
  }
  put(
    join(tweb, '.github/workflows/ci.yml'),
    `jobs:\n  changes:\n    uses: ${TOOLING_REF}changes.yml@0.1.0\n  pipeline:\n    uses: ${TOOLING_REF}pipeline.yml@0.1.0\n`,
  );
  put(join(tweb, 'pnpm-workspace.yaml'), 'packages: ["apps/*"]\n');
  put(join(tweb, 'package.json'), '{"name": "web"}\n');
  put(join(tweb, 'template-owned.txt'), 'generated\n');
  put(join(tweb, 'apps/site/template-owned.txt'), 'generated\n');
  commit(tweb, 'initial');
  withOrigin(tweb, 'acme-web');

  git(WS, 'init', '--quiet', tplat);
  if (kind === 'uncrossed') {
    put(join(tplat, 'PLEXUS.md'), MARKER);
    put(join(tplat, '.copier-answers.yml'), '_commit: 0.1.0\n_src_path: gh:plexus-ms/template-repo-operations\n');
  } else {
    put(join(tplat, 'PLEXUS.md'), marker('version: 0.1.0\ntemplates: [repo-operations]\n'));
    put(join(tplat, 'notes.txt'), notes('0.1.0'));
    put(join(tplat, 'mise.toml'), miseToml('0.1.0'));
  }
  put(join(tplat, '.github/workflows/apps.yml'), `jobs:\n  apps:\n    uses: ${TOOLING_REF}deploy.yml@0.1.0\n`);
  put(
    join(tplat, '.github/workflows/housekeeping.yml'),
    `jobs:\n  housekeeping:\n    uses: ${TOOLING_REF}_housekeeping.yml@0.1.0\n`,
  );
  put(
    join(tplat, '.github/workflows/sweep.yaml'),
    `jobs:\n  sweep:\n    uses: ${TOOLING_REF}_housekeeping.yml@0.1.0\n`,
  );
  put(join(tplat, 'template-owned.txt'), 'generated\n');
  commit(tplat, 'initial');
  withOrigin(tplat, 'acme-platform');

  process.env.FAKE_LOG = FAKE_LOG();
  process.env.FAKE_FORGE = FORGE();
  writeFileSync(FAKE_LOG(), '');
}

// ── running ──────────────────────────────────────────────────────────────────
interface Run {
  result?: ShipResult;
  error?: string;
  /** Everything narrated on stderr. */
  out: string;
}

async function run(options: Options, args: Partial<ShipOptions> = {}): Promise<Run> {
  const stderr = new PassThrough();
  let out = '';
  stderr.on('data', (c: Buffer) => {
    out += c;
  });
  const io = { ...realIo(), stdout: new PassThrough(), stderr };
  const ctx = new Context(options, io);
  try {
    const result = await ship(ctx, {
      workspace: WS,
      today: '2026-01-02',
      wait: { interval: 1, timeout: 1500 },
      fetch: fakeFetch,
      ...args,
    });
    return { result, out };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error), out };
  }
}

interface UpdateRun {
  result?: Summary;
  error?: string;
  out: string;
}

/** `update` run from inside a tenant repo, like its CI or a developer would, as plx 0.1.0 (`engine`). */
async function runUpdate(
  options: Options,
  args: Omit<UpdateOptions, 'plxVersion'> & Partial<UpdateOptions>,
): Promise<UpdateRun> {
  const stderr = new PassThrough();
  let out = '';
  stderr.on('data', (c: Buffer) => {
    out += c;
  });
  const io = { ...realIo(), stdout: new PassThrough(), stderr };
  const ctx = new Context(options, io);
  try {
    // The clock: two months past the fixture's epoch, so a release without a
    // date of its own is older than the interval and the version is taken.
    const outcome = await coloured(() => update(ctx, { today: '2026-03-01', ...engine(), ...args }));
    return { result: summarize([outcome], ctx.dryRun), out };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error), out };
  }
}

/** `update --recursive` over the workspace (or `dir`), on the clock `runUpdate` uses. */
async function runRecursive(options: Options, args: Partial<RecursiveOptions> = {}): Promise<UpdateRun> {
  const stderr = new PassThrough();
  let out = '';
  stderr.on('data', (c: Buffer) => {
    out += c;
  });
  const io = { ...realIo(), stdout: new PassThrough(), stderr };
  const ctx = new Context(options, io);
  try {
    const outcomes = await coloured(() => updateRecursive(ctx, { dir: WS, today: '2026-03-01', ...engine(), ...args }));
    return { result: summarize(outcomes, ctx.dryRun, args.to), out };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error), out };
  }
}

/** A version as a repo sees it: a published release of the compendium, cut on `date`. */
const versionCut = (v: string, date?: string) => releaseOf('compendium', v, date);

/** A release of a versioned repo on the fake forge, as ship would have created it. */
const releaseOf = (r: string, v: string, date?: string) => {
  mkdirSync(join(FORGE(), r), { recursive: true });
  writeFileSync(join(FORGE(), r, `release-${v}`), 'true\n');
  if (date) writeFileSync(join(FORGE(), r, `date-${v}`), `${date}T00:00:00Z\n`);
};

const tagged = (r: string, v: string) => {
  try {
    git(up(r), 'rev-parse', '-q', '--verify', `refs/tags/${v}`);
    return true;
  } catch {
    return false;
  }
};
const remoteTagged = (r: string, v: string) => {
  try {
    git(remote(r), 'rev-parse', '-q', '--verify', `refs/tags/${v}`);
    return true;
  } catch {
    return false;
  }
};
const released = (r: string, v: string) => existsSync(join(FORGE(), r, `release-${v}`));
const allTagged = (v: string) => VERSIONED_REPOS.every((r) => tagged(r, v) && remoteTagged(r, v));
const allReleased = (v: string) => VERSIONED_REPOS.every((r) => released(r, v));
const noneTagged = (v: string) => VERSIONED_REPOS.every((r) => !tagged(r, v));
const has = (text: string, needle: string | RegExp) =>
  typeof needle === 'string' ? text.includes(needle) : needle.test(text);
/** The notes ship gave a repo's release of a version. */
const notesOf = (r: string, v: string) => read(join(FORGE(), r, `notes-${v}`));
/** A file as the consumer's origin has it on the version branch. */
const onVersion = (r: string, v: string, file: string) => git(remote(r), 'show', `plexus/${v}:${file}`);
const pull = (r: string, v: string, suffix = '') => read(join(FORGE(), r, `pr-plexus-${v}${suffix}`)).trim();
const consumersUntouched = () => {
  for (const r of ['acme/web', 'acme/platform']) {
    assert.equal(git(join(WS, r), 'status', '--porcelain'), '', `${r} checkout clean`);
    assert.match(read(join(WS, r, 'template-owned.txt')), /^generated$/m, `${r} checkout not updated`);
  }
};

// ── scenarios ────────────────────────────────────────────────────────────────
test('dry run previews both phases and the consumers in scratch clones, and changes nothing', async () => {
  fixture('dry');
  const { result, error, out } = await run({ dryRun: true, yes: true });
  assert.equal(error, undefined, out);
  assert.ok(noneTagged('0.2.0'), 'no 0.2.0 tag anywhere');
  assert.ok(!allReleased('0.2.0') && !released('tooling', '0.2.0'), 'no release created');
  assert.match(read(join(up('tooling'), 'ansible/host/galaxy.yml')), /^version: 0\.1\.0/, 'galaxy.yml untouched');
  assert.match(read(join(up('compendium'), 'essentials/standard.md')), /^version: v0$/m, 'standard.md untouched');
  assert.ok(has(out, '→ phase: tooling'), 'phase one announced');
  assert.ok(has(out, '→ phase: compendium'), 'phase two');
  assert.ok(
    has(
      out,
      '⏳ [dry-run] would wait for @plexus-ms/cli@0.2.0, @plexus-ms/cli-ci@0.2.0, @plexus-ms/cli-template@0.2.0, @plexus-ms/lib@0.2.0 on npm',
    ),
    'the wait is a step of the preview',
  );
  assert.ok(!fakeLog().some((l) => l.startsWith('npm ')), 'registry not polled');
  assert.ok(has(out, 'tooling: packages/cli/package.json: @plexus-ms/cli → 0.2.0'), 'preview lists package bumps');
  assert.ok(!has(out, 'templates/'), 'no template is written');
  assert.ok(!has(out, '@plexus-ms/config'), 'the config is a library on its own version line: no pin of it is written');
  assert.ok(has(out, 'compendium: mise.toml: plx pin → 0.2.0'));
  assert.ok(!has(out, 'contracts/alpha.md'), 'no module page is written');
  assert.ok(has(out, `[dry-run] $ (cd ${up('tooling')} && gh release create 0.2.0 --verify-tag`), 'release step');
  assert.ok(
    has(out, `gh release create 0.2.0 --verify-tag --title 0.2.0 --notes 'Plexus 0.2.0: the commits since 0.1.0.`),
    'the preview shows the notes',
  );
  assert.ok(has(out, '- `alpha moves, delta arrives`'), 'from the commits since the last version');
  consumersUntouched();
  assert.match(read(join(WS, 'acme/web/.github/workflows/ci.yml')), /@0\.1\.0/, 'consumer workflow refs untouched');
  assert.throws(() => onVersion('acme-web', '0.2.0', 'template-owned.txt'), 'no version branch pushed');
  // The preview is the engine's: the templates of the version each repo is on, fetched, and those of the checkout
  // being cut, read from it; nothing of the checkout's own is rendered by a version of the engine it does not know.
  assert.deepEqual(
    FETCHED,
    ['0.1.0', '0.1.0'],
    'the old side of each repo, fetched once; the new side is the checkout',
  );
  assert.ok(has(out, '→ acme/web: the templates of 0.1.0 and 0.2.0, merged'), 'both sides, named');
  assert.ok(has(out, '→ acme/platform: the templates of 0.1.0 and 0.2.0, merged'));
  for (const site of ['acme/web', 'acme/web/apps/site', 'acme/platform'])
    assert.ok(has(out, `✓ merged clean: ${site}`), `${site} merged clean`);
  assert.ok(has(out, '[dry-run] clean template-owned.txt'), 'preview shows the template-owned change');
  assert.ok(
    has(out, '[dry-run] added version-guard.txt'),
    'the preview renders the checkout at the version being cut, which the guard file checks',
  );
  assert.ok(
    has(out, '[dry-run] clean mise.toml'),
    'the unreleased templates render at the version being cut: the pin moves',
  );
  assert.ok(has(out, '[dry-run] clean apps/site/template-owned.txt'), "and the app's");
  assert.ok(has(out, 'acme/platform: housekeeping.yml workflow refs → @0.2.0'), 'preview lists the sweep’s ref bump');
  assert.ok(!has(out, 'apps.yml workflow refs') && !has(out, 'ci.yml workflow refs'), 'and no other ref');
  assert.ok(!has(out, 'tooling: .github/workflows'), 'cutting a version writes no workflow ref of tooling');
  assert.ok(has(out, '(preview) acme/web: would commit, push plexus/0.2.0 and open a pull request against develop'));
  assert.ok(has(out, '(preview) acme/platform: would commit, push plexus/0.2.0 and open a pull request against main'));
  assert.ok(!fakeLog().some((l) => has(l, 'pr create')), 'no pull request opened');
  assert.deepEqual(result, {
    version: '0.2.0',
    preview: true,
    clean: ['acme/platform', 'acme/web', 'acme/web/apps/site'],
    conflicted: [],
    failed: [],
    skipped: [],
    resting: [],
    pulls: [],
    mergeable: [],
    opening: [],
    released: true,
  });
});

test('happy path: tooling first, the npm wait, the rest, and no pull request in any consumer', async () => {
  fixture('happy');
  process.env.FAKE_NPM_POLLS = '4';
  const { result, error, out } = await run({ yes: true });
  delete process.env.FAKE_NPM_POLLS;
  assert.equal(error, undefined, out);
  assert.ok(allTagged('0.2.0'), 'both repos tagged 0.2.0 locally and on origin');
  assert.ok(allReleased('0.2.0'), 'a release on every versioned repo');

  // Phase one: tooling's bookkeeping, tag, release.
  const prim = up('tooling');
  assert.match(read(join(prim, 'ansible/host/galaxy.yml')), /^version: 0\.2\.0 /);
  for (const p of ['cli', 'cli-ci', 'cli-template', 'lib'])
    assert.match(read(join(prim, `packages/${p}/package.json`)), /"version": "0\.2\.0"/, `${p} at the Plexus version`);
  assert.match(read(join(prim, 'package.json')), /"@plexus-ms\/config": "\^0\.0\.1"/, 'the config range left alone');
  assert.match(read(join(prim, '.github/workflows/pipeline.yml')), /ci\.yml@0\.1\.0/, 'no workflow ref is bookkeeping');
  assert.deepEqual(
    JSON.parse(read(join(prim, 'packages/lib/src/standard-index.json'))),
    // Put together, not written out: this repo's own citation check reads this file.
    { version: '0.2.0', citable: ['Alpha', 'Beta', 'Delta'].map((m) => ['§', '1', `PLX-${m}`].join(' ')) },
    'the citable index read from the compendium',
  );
  assert.equal(git(prim, 'log', '-1', '--format=%s'), 'chore: Plexus 0.2.0 bookkeeping');
  assert.equal(
    git(prim, 'rev-parse', '0.2.0^{commit}'),
    git(prim, 'rev-parse', 'main'),
    'tag on the bookkeeping commit',
  );
  assert.equal(git(prim, 'rev-parse', 'main'), git(remote('tooling'), 'rev-parse', 'main'), 'bookkeeping pushed');

  // The order: tooling released, the registry polled until it answers, only then the templates.
  const log = fakeLog();
  const at = (needle: string) => log.findIndex((l) => has(l, needle));
  const primRelease = at('gh[tooling] release create 0.2.0');
  const firstPoll = at('npm view @plexus-ms/cli@0.2.0 version');
  const compRelease = at('gh[compendium] release create 0.2.0');
  assert.ok(primRelease >= 0 && primRelease < firstPoll && firstPoll < compRelease, `order in:\n${log.join('\n')}`);
  assert.ok(
    log.filter((l) => has(l, 'npm view @plexus-ms/cli@0.2.0')).length >= 2,
    'polled more than once, until the publish',
  );
  assert.ok(
    has(
      out,
      '✓ @plexus-ms/cli@0.2.0, @plexus-ms/cli-ci@0.2.0, @plexus-ms/cli-template@0.2.0, @plexus-ms/lib@0.2.0 on npm',
    ),
  );
  assert.ok(has(out, '→ phase: tooling\n'), 'phase one narrated');
  // The templates tooling holds are no bookkeeping, a literal pin in one included: the version reaches them when they are rendered.
  assert.equal(git(prim, 'diff', '--name-only', '0.1.0', '0.2.0', '--', 'templates').trim(), '', 'no template differs');

  // Phase two: the compendium.
  const map = read(join(up('compendium'), 'essentials/standard.md'));
  assert.match(map, /^version: 0\.2\.0$/m);
  assert.match(map, /^timestamp: 2026-01-02$/m);
  for (const page of ['contracts/alpha.md', 'approaches/beta.md', 'approaches/delta.md', 'approaches/gamma.md'])
    assert.doesNotMatch(read(join(up('compendium'), page)), /^changed:/m, `${page}: no stamp`);
  assert.match(read(join(up('compendium'), 'mise.toml')), /version = "0\.2\.0"/, "the compendium's plx pin");
  // The compendium is released last, like the others: one step, no draft, nothing uploaded.
  assert.ok(!log.some((l) => has(l, '--draft') || has(l, 'release upload')), 'no draft, no asset');
  // Every release lists the subjects of the commits since the previous version, the bookkeeping last, each
  // a code span, so that nothing in a subject is live on the forge.
  assert.equal(
    notesOf('compendium', '0.2.0'),
    'Plexus 0.2.0: the commits since 0.1.0.\n\n- `alpha moves, delta arrives`\n- `chore: Plexus 0.2.0 bookkeeping`\n',
  );
  assert.equal(
    notesOf('tooling', '0.2.0'),
    'Plexus 0.2.0: the commits since 0.1.0.\n\n- `chore: Plexus 0.2.0 bookkeeping`\n',
    'a repo with no commit of its own has no subject but its bookkeeping',
  );

  // And there it ends: ship looks for no consumer and opens no pull request.
  consumersUntouched();
  assert.ok(!fakeLog().some((l) => has(l, 'gh[acme-')), 'the forge was never asked about a consumer');
  assert.throws(() => onVersion('acme-web', '0.2.0', 'template-owned.txt'), 'no version branch on a consumer');
  assert.throws(() => onVersion('acme-platform', '0.2.0', 'template-owned.txt'));
  assert.ok(has(out, '• Plexus 0.2.0 is cut; every repo takes it itself, by its step and a schedule (plx update)'));
  assert.deepEqual(result, {
    version: '0.2.0',
    preview: false,
    clean: [],
    conflicted: [],
    failed: [],
    skipped: [],
    resting: [],
    pulls: [],
    mergeable: [],
    opening: [],
    released: true,
  });
});

test('no file of the templates this checkout bundles holds the version literally, so that ship has none to stamp', () => {
  const real = templatesRoot();
  const carrying = readdirSync(real, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => relative(real, join(entry.parentPath, entry.name)))
    .filter((rel) => read(join(real, rel)).includes(CURRENT))
    .sort();
  assert.deepEqual(carrying, []);
});

// ── the operator's loop over update: --recursive ────────────────────────────
test('update --recursive: every repo under the directory takes the version in a worktree of its branch, one pull request each', async () => {
  fixture('recursive');
  const shipped = await run({ yes: true });
  assert.equal(shipped.error, undefined, shipped.out);
  const { result, error, out } = await runRecursive({ yes: true });
  assert.equal(error, undefined, out);
  consumersUntouched();
  assert.deepEqual(
    FETCHED,
    ['0.2.0', '0.2.0'],
    "the version taken, fetched for each repo; the one they are on is the running plx's, from its bundled templates",
  );
  for (const [r, f] of [
    ['acme-web', 'template-owned.txt'],
    ['acme-web', 'apps/site/template-owned.txt'],
    ['acme-platform', 'template-owned.txt'],
  ] as const)
    assert.match(onVersion(r, '0.2.0', f), /^updated from 0\.2\.0$/, `${r}:${f}`);
  assert.equal(
    onVersion('acme-web', '0.2.0', 'PLEXUS.md'),
    marker('version: 0.2.0\ntemplates: [repo-turbo]\nlint: strict\n').trimEnd(),
    'the version and the default of the new question, in the commit with the files',
  );
  assert.equal(
    onVersion('acme-web', '0.2.0', 'apps/site/PLEXUS.md'),
    marker('templates: [app-nextjs]\n').trimEnd(),
    'a nested marker names no version',
  );
  assert.equal(
    onVersion('acme-platform', '0.2.0', 'PLEXUS.md'),
    marker('version: 0.2.0\ntemplates: [repo-operations]\n').trimEnd(),
  );
  const ci = onVersion('acme-web', '0.2.0', '.github/workflows/ci.yml');
  assert.match(ci, /changes\.yml@0\.1\.0/, 'a ref of any other workflow stays');
  assert.match(ci, /pipeline\.yml@0\.1\.0/);
  assert.match(onVersion('acme-platform', '0.2.0', '.github/workflows/apps.yml'), /deploy\.yml@0\.1\.0/);
  assert.match(
    onVersion('acme-platform', '0.2.0', '.github/workflows/housekeeping.yml'),
    /_housekeeping\.yml@0\.2\.0/,
    'the sweep’s ref moves',
  );
  assert.match(
    onVersion('acme-platform', '0.2.0', '.github/workflows/sweep.yaml'),
    /_housekeeping\.yml@0\.2\.0/,
    'in a file ending .yaml as in one ending .yml',
  );
  assert.equal(git(remote('acme-web'), 'log', '-1', '--format=%s', 'plexus/0.2.0'), 'chore: Plexus 0.2.0');
  assert.equal(
    git(remote('acme-web'), 'rev-list', '--count', 'develop..plexus/0.2.0'),
    '1',
    'one commit on the branch',
  );
  assert.equal(
    git(remote('acme-web'), 'rev-parse', 'develop'),
    git(join(WS, 'acme/web'), 'rev-parse', 'develop'),
    'develop untouched',
  );
  assert.equal(fakeLog().filter((l) => l.startsWith('mise exec -- pnpm install')).length, 1, 'lockfile refreshed once');
  assert.ok(
    fakeLog().some((l) => l.startsWith('mise exec -- pnpm install --no-frozen-lockfile')),
    'the refresh is never frozen, though pnpm freezes by default under CI',
  );
  assert.equal(pull('acme-web', '0.2.0'), 'https://forge/acme-web/pull/1');
  assert.equal(pull('acme-web', '0.2.0', '.base'), 'develop');
  assert.equal(pull('acme-platform', '0.2.0', '.base'), 'main');
  assert.match(
    pull('acme-web', '0.2.0', '.body'),
    /Plexus 0\.2\.0 .*the templates at the root, `apps\/site`, the version in the root marker/,
  );
  assert.match(pull('acme-web', '0.2.0', '.body'), /^Nothing needs a hand: every site merged clean\.$/m);
  assert.equal(pull('acme-web', '0.2.0', '.draft'), 'false', 'ready for review');
  assert.ok(has(out, '--force-with-lease=refs/heads/plexus/0.2.0: origin'), 'the push only creates the branch');
  assert.match(pull('acme-web', '0.2.0', '.body'), /Opened by `plx update`: 0\.2\.0, the oldest version not taken/);
  assert.ok(has(out, 'acme/web: pull request opened: https://forge/acme-web/pull/1'));
  for (const r of ['acme/web', 'acme/platform'])
    assert.equal(git(join(WS, r), 'worktree', 'list').split('\n').length, 1, `${r}: worktree removed`);
  assert.deepEqual(result, {
    version: '0.2.0',
    preview: false,
    clean: ['acme/platform', 'acme/web', 'acme/web/apps/site'],
    conflicted: [],
    failed: [],
    skipped: [],
    resting: [],
    pulls: ['https://forge/acme-platform/pull/1', 'https://forge/acme-web/pull/1'],
    mergeable: ['https://forge/acme-platform/pull/1', 'https://forge/acme-web/pull/1'],
    opening: [],
  });
});

test('update --recursive: a directory of tenant repos and no upstream checkout; a repo inside its interval rests until asked', async () => {
  fixture('recursive-tenant');
  versionCut('0.2.0', '2026-02-25');
  const acme = join(WS, 'acme');
  // The platform repo's marker sets three days; the web repo's says nothing, which is a week.
  put(join(acme, 'platform/PLEXUS.md'), marker('version: 0.1.0\ntemplates: [repo-operations]\nupdate_max_age: 3\n'));
  commit(join(acme, 'platform'), 'three days at most');
  git(join(acme, 'platform'), 'push', '--quiet', 'origin', 'main');
  const { result, error, out } = await runRecursive({ yes: true }, { dir: acme });
  assert.equal(error, undefined, out);
  assert.ok(!fakeLog().some((l) => has(l, `${WS}/plexus-ms`)), 'nothing read from an upstream checkout');
  assert.equal(fakeLog().filter((l) => has(l, ' auth status')).length, 1, 'the login is checked once for both repos');
  assert.equal(
    fakeLog().filter((l) => has(l, ' api repos/plexus-ms/compendium/releases')).length,
    1,
    'the versions are listed once for both repos',
  );
  assert.ok(has(out, '• web: rests — 1 newer version, the oldest (0.2.0) cut 4 days ago; the interval is 7 days'), out);
  assert.ok(
    has(out, '• platform: takes 0.2.0 — 0.2.0, the oldest version not taken, was cut 4 days ago (interval: 3 days'),
    out,
  );
  assert.deepEqual(result?.resting, [
    { path: 'web', reason: '1 newer version, the oldest (0.2.0) cut 4 days ago; the interval is 7 days' },
  ]);
  assert.deepEqual(result?.clean, ['platform']);
  assert.deepEqual(result?.pulls, ['https://forge/acme-platform/pull/1']);
  assert.throws(() => onVersion('acme-web', '0.2.0', 'template-owned.txt'), 'the resting repo has no version branch');

  // Asked, the resting repo takes it; the other has its branch on origin and is left alone.
  const now = await runRecursive({ yes: true }, { dir: acme, now: true });
  assert.equal(now.error, undefined, now.out);
  assert.ok(has(now.out, '• web: takes 0.2.0 — asked for (--now)'), now.out);
  assert.ok(
    has(
      now.out,
      'platform: plexus/0.2.0 is on origin (https://forge/acme-platform/pull/1); no conflict marker remains',
    ),
  );
  assert.deepEqual(now.result?.resting, []);
  assert.deepEqual(now.result?.pulls, ['https://forge/acme-platform/pull/1', 'https://forge/acme-web/pull/1']);
});

test('update --recursive: a second run finds the version branches on origin and moves nothing', async () => {
  fixture('rerun');
  const shipped = await run({ yes: true });
  assert.equal(shipped.error, undefined, shipped.out);
  const first = await runRecursive({ yes: true });
  assert.equal(first.error, undefined, first.out);
  const tip = git(remote('acme-web'), 'rev-parse', 'plexus/0.2.0');
  const second = await runRecursive({ yes: true }, { now: true });
  assert.equal(second.error, undefined, second.out);
  assert.equal(fakeLog().filter((l) => has(l, 'pr create')).length, 2, 'two repos, two pull requests in all');
  assert.ok(
    has(second.out, 'acme/web: plexus/0.2.0 is on origin (https://forge/acme-web/pull/1); no conflict marker remains'),
  );
  assert.ok(!fakeLog().some((l) => has(l, 'pr ready')), 'a ready one with no marker stays ready');
  assert.match(pull('acme-web', '0.2.0', '.body'), /^Ready for review: /, 'the body rewritten to the present state');
  const patched = fakeLog().filter((l) => has(l, '--method PATCH')).length;
  await runRecursive({ yes: true }, { now: true });
  assert.equal(fakeLog().filter((l) => has(l, '--method PATCH')).length, patched + 2, 'the body is written each run');
  assert.ok(!fakeLog().some((l) => has(l, 'pr view')), 'and never read');
  assert.equal(git(remote('acme-web'), 'rev-parse', 'plexus/0.2.0'), tip, 'the branch is where it was');
  assert.deepEqual(FETCHED, ['0.2.0', '0.2.0'], 'nothing fetched or rendered again');
  assert.deepEqual(second.result?.pulls, ['https://forge/acme-platform/pull/1', 'https://forge/acme-web/pull/1']);
});

test('update --recursive: the state of the checkouts does not matter', async () => {
  fixture('checkouts');
  put(join(WS, 'acme/web/notes.txt'), 'scratch\n'); // untracked
  put(join(WS, 'acme/platform/template-owned.txt'), 'generated\nedited\n'); // tracked modification
  git(join(WS, 'acme/web'), 'checkout', '--quiet', '-b', 'feature/x'); // wrong branch
  versionCut('0.2.0');
  const { result, error, out } = await runRecursive({ yes: true });
  assert.equal(error, undefined, out);
  assert.match(onVersion('acme-web', '0.2.0', 'template-owned.txt'), /updated from/, 'origin updated from develop');
  assert.match(onVersion('acme-platform', '0.2.0', 'template-owned.txt'), /updated from/);
  assert.equal(git(join(WS, 'acme/web'), 'rev-parse', '--abbrev-ref', 'HEAD'), 'feature/x', 'checkout left alone');
  assert.match(read(join(WS, 'acme/platform/template-owned.txt')), /edited/, 'local edit left alone');
  assert.deepEqual(result?.skipped, []);
});

test('a versioned repo behind origin blocks the release', async () => {
  fixture('behind');
  const side = join(TMP, 'side');
  rmSync(side, { recursive: true, force: true });
  git(WS, 'clone', '--quiet', remote('tooling'), side);
  put(join(side, 'elsewhere'), 'x\n');
  commit(side, 'landed elsewhere');
  git(side, 'push', '--quiet', 'origin', 'main');
  const { error } = await run({ yes: true });
  assert.match(error ?? '', /tooling is 1 commit\(s\) behind origin\/main/);
  assert.ok(noneTagged('0.2.0'));
});

test('a logged-out gh and a mutable release both stop the version before anything is written', async () => {
  fixture('forge');
  process.env.FAKE_GH_LOGGED_OUT = '1';
  const out = await run({ yes: true });
  delete process.env.FAKE_GH_LOGGED_OUT;
  assert.match(out.error ?? '', /gh is not logged in/);
  assert.ok(noneTagged('0.2.0'));

  mkdirSync(join(FORGE(), 'compendium'), { recursive: true });
  writeFileSync(join(FORGE(), 'compendium', 'release-0.1.0'), 'false\n');
  const mutable = await run({ yes: true });
  assert.match(mutable.error ?? '', /compendium: its newest GitHub release is not immutable/);
  assert.ok(noneTagged('0.2.0'));
});

test('a release created mutable stops the run after tooling, with the recovery named', async () => {
  fixture('mutable');
  process.env.FAKE_GH_MUTABLE = '1';
  const { error } = await run({ yes: true });
  delete process.env.FAKE_GH_MUTABLE;
  assert.match(error ?? '', /tooling: release 0\.2\.0 was created mutable/);
  assert.match(error ?? '', /never delete one/);
  assert.match(error ?? '', /re-run with --to 0\.2\.0/);
  assert.ok(tagged('tooling', '0.2.0') && released('tooling', '0.2.0'));
  assert.ok(!tagged('compendium', '0.2.0'), 'phase two not started');
});

test('a registry that never answers stops the run resumably; the re-run skips what exists', async () => {
  fixture('npm');
  process.env.FAKE_NPM_NEVER = '1';
  const first = await run({ yes: true });
  delete process.env.FAKE_NPM_NEVER;
  assert.match(
    first.error ?? '',
    /@plexus-ms\/cli, @plexus-ms\/cli-ci, @plexus-ms\/cli-template, @plexus-ms\/lib not on npm at 0\.2\.0 after \d+ min/,
  );
  assert.match(first.error ?? '', /re-run with --to 0\.2\.0/);
  assert.ok(tagged('tooling', '0.2.0') && remoteTagged('tooling', '0.2.0') && released('tooling', '0.2.0'));
  assert.ok(!tagged('compendium', '0.2.0'), 'phase two not started');
  consumersUntouched();
  const second = await run({ yes: true }, { to: '0.2.0' });
  assert.equal(second.error, undefined, second.out);
  assert.ok(has(second.out, '• tooling: already tagged 0.2.0'));
  assert.ok(has(second.out, '• tooling: release 0.2.0 exists'), 'release never re-created');
  assert.equal(fakeLog().filter((l) => has(l, 'gh[tooling] release create')).length, 1);
  assert.ok(allTagged('0.2.0') && allReleased('0.2.0'));
});

test('a re-run whose compendium moved since tooling was tagged refuses, and adds no commit after the tag', async () => {
  fixture('rerun-index');
  process.env.FAKE_NPM_NEVER = '1';
  const first = await run({ yes: true });
  delete process.env.FAKE_NPM_NEVER;
  assert.match(first.error ?? '', /re-run with --to 0\.2\.0/);
  assert.ok(tagged('tooling', '0.2.0') && !tagged('compendium', '0.2.0'), 'stopped between the phases');
  // A fix in the compendium between the runs adds a section the published index does not have.
  const comp = up('compendium');
  put(join(comp, 'contracts/alpha.md'), `${read(join(comp, 'contracts/alpha.md'))}\n## § 2 Two\n\nProse.\n`);
  commit(comp, 'alpha gains a section');
  git(comp, 'push', '--quiet', 'origin', 'main');

  const second = await run({ yes: true }, { to: '0.2.0' });
  assert.match(second.error ?? '', /the citable index tooling carries at 0\.2\.0 differs from the compendium/);
  assert.ok(has(second.error ?? '', `+ ${['§', '2', 'PLX-Alpha'].join(' ')}`), second.error);
  assert.match(second.error ?? '', /revert the compendium|cut a new version/);
  const prim = up('tooling');
  assert.equal(git(prim, 'rev-parse', '0.2.0^{commit}'), git(prim, 'rev-parse', 'main'), 'no commit after the tag');
  assert.equal(
    git(prim, 'log', '--format=%s', '--grep', 'bookkeeping').split('\n').length,
    1,
    'one bookkeeping commit',
  );
  assert.ok(!tagged('compendium', '0.2.0'), 'phase two not started');

  // Reverted, the re-run finishes the version with the index that was published.
  git(comp, 'revert', '--no-edit', 'HEAD');
  git(comp, 'push', '--quiet', 'origin', 'main');
  const third = await run({ yes: true }, { to: '0.2.0' });
  assert.equal(third.error, undefined, third.out);
  assert.ok(allTagged('0.2.0') && allReleased('0.2.0'));
  assert.equal(
    git(prim, 'rev-parse', '0.2.0^{commit}'),
    git(prim, 'rev-parse', 'main'),
    'still no commit after the tag',
  );
});

test('a versioned repo that fails plx requirements stops the version before anything is written', async () => {
  fixture('requirements');
  const comp = up('compendium');
  put(join(comp, 'approaches/gamma.md'), `${read(join(comp, 'approaches/gamma.md'))}Measured on ${'2026-01-01'}.\n`);
  commit(comp, 'a dated sentence');
  git(comp, 'push', '--quiet', 'origin', 'main');
  const prim = up('tooling');
  put(join(prim, 'notes.md'), `See ${['§', '9', 'PLX-Alpha'].join(' ')}.\n`);
  commit(prim, 'a stale citation');
  git(prim, 'push', '--quiet', 'origin', 'main');

  const refused = await run({ yes: true });
  assert.match(refused.error ?? '', /plx requirements fails in 2 versioned repos/);
  assert.match(refused.error ?? '', /^ {2}tooling: 1 defect$/m);
  assert.match(refused.error ?? '', /^ {2}compendium: 1 defect$/m);
  assert.ok(
    has(
      refused.error ?? '',
      `    to record them as known: plx requirements ${up('tooling')} --write-baseline --compendium ${up('compendium')}`,
    ),
    refused.error,
  );
  assert.ok(
    has(refused.error ?? '', `    to record them as known: plx requirements ${up('compendium')} --write-baseline\n`),
    'the compendium checks against itself',
  );
  assert.ok(
    VERSIONED_REPOS.every((r) => !tagged(r, '0.2.0')),
    'nothing tagged',
  );
  assert.equal(git(up('tooling'), 'log', '-1', '--format=%s'), 'a stale citation', 'no bookkeeping');

  // The dry run refuses the same way.
  const dry = await run({ dryRun: true });
  assert.match(dry.error ?? '', /plx requirements fails in 2 versioned repos/);
});

test('a version that removes a requirement name passes the preflight, and writes an index without it', async () => {
  fixture('removed-name');
  // Put together, not written out: this repo's own citation check reads this file.
  const [alpha, beta, delta] = ['Alpha', 'Beta', 'Delta'].map((m) => ['§', '1', `PLX-${m}`].join(' '));
  const gone = ['PLX-Beta', 'Gone'].join('/');
  // Tooling carries the index of the version before, which named a requirement of beta's the compendium has dropped.
  const prim = up('tooling');
  const index = join(prim, 'packages/lib/src/standard-index.json');
  put(index, `${JSON.stringify({ version: '0.1.0', citable: [alpha, beta, gone] }, null, 2)}\n`);
  commit(prim, 'the index of 0.1.0');
  git(prim, 'push', '--quiet', 'origin', 'main');

  const dry = await run({ dryRun: true });
  assert.equal(dry.error, undefined, dry.out);
  const { error, out } = await run({ yes: true });
  assert.equal(error, undefined, out);
  assert.ok(allTagged('0.2.0') && allReleased('0.2.0'));
  assert.deepEqual(JSON.parse(read(index)), { version: '0.2.0', citable: [alpha, beta, delta] });
});

test("a run that stops at the compendium's release leaves the version unseen by any repo; the re-run releases it", async () => {
  fixture('last-release');
  process.env.FAKE_GH_CREATE_FAIL = 'compendium';
  const first = await run({ yes: true });
  delete process.env.FAKE_GH_CREATE_FAIL;
  assert.match(first.error ?? '', /release create failed on purpose/);
  assert.match(first.error ?? '', /re-run with --to 0\.2\.0/);
  assert.ok(remoteTagged('compendium', '0.2.0') && !released('compendium', '0.2.0'));
  assert.ok(released('tooling', '0.2.0'), 'every other repo is released');
  // To a repo the version is not cut yet.
  const early = await runUpdate({ yes: true }, { repo: join(WS, 'acme/platform') });
  assert.match(early.error ?? '', /no release of plexus-ms\/compendium found/);

  // An edit reaches the compendium's main after its tag: it belongs to the next version.
  const comp = up('compendium');
  const beta = join(comp, 'approaches/beta.md');
  put(beta, read(beta).replace('A host MUST beta.', 'A host MUST beta, twice.'));
  commit(comp, 'beta sharpens its requirement');
  git(comp, 'push', '--quiet', 'origin', 'main');

  // The re-run comes a few days later: the map keeps the date it was stamped with.
  const second = await run({ yes: true }, { to: '0.2.0', today: '2026-01-05' });
  assert.equal(second.error, undefined, second.out);
  assert.match(read(join(comp, 'essentials/standard.md')), /^timestamp: 2026-01-02$/m);
  assert.equal(git(comp, 'log', '--format=%s', '0.2.0..main'), 'beta sharpens its requirement', 'no commit of its own');
  assert.ok(has(second.out, '• compendium: already tagged 0.2.0'));
  assert.ok(allTagged('0.2.0') && allReleased('0.2.0'));
  assert.doesNotMatch(notesOf('compendium', '0.2.0'), /beta sharpens/, 'the notes end at the tag');
  const late = await runUpdate({ yes: true }, { repo: join(WS, 'acme/platform') });
  assert.equal(late.error, undefined, late.out);
  assert.ok(has(late.out, '• platform: takes 0.2.0'), late.out);

  // A third run finds it released and creates nothing; the next version's notes carry the edit.
  const third = await run({ yes: true }, { to: '0.2.0' });
  assert.equal(third.error, undefined, third.out);
  assert.ok(has(third.out, '• compendium: release 0.2.0 exists'));
  assert.equal(fakeLog().filter((l) => has(l, 'gh[compendium] release create')).length, 2, 'one failed, one done');
  const next = await run({ yes: true });
  assert.equal(next.error, undefined, next.out);
  assert.match(notesOf('compendium', '0.3.0'), /^- `beta sharpens its requirement`$/m);
});

test('disagreeing latest tags refuse a derived version; a hand-made tag refuses the bookkeeping it lacks', async () => {
  fixture('skew');
  // The half version's tag carries the index the compendium yields, as ship would have written it.
  const citable = ['Alpha', 'Beta', 'Delta'].map((m) => ['§', '1', `PLX-${m}`].join(' '));
  put(
    join(up('tooling'), 'packages/lib/src/standard-index.json'),
    `${JSON.stringify({ version: '0.2.0', citable }, null, 2)}\n`,
  );
  commit(up('tooling'), 'the index of the half version');
  git(up('tooling'), 'push', '--quiet', 'origin', 'main');
  git(up('tooling'), 'tag', '-a', '0.2.0', '-m', 'half version');
  git(up('tooling'), 'push', '--quiet', 'origin', '0.2.0');
  const first = await run({ yes: true });
  assert.match(first.error ?? '', /latest tags disagree/);
  assert.match(first.error ?? '', /^ {2}compendium: 0\.1\.0$/m, "shows each repo's latest tag");
  assert.match(first.error ?? '', /--to 0\.2\.0/, 'names the recovery');
  assert.ok(!tagged('compendium', '0.2.0') && !tagged('compendium', '0.3.0'));

  // The hand-made tag is not on a bookkeeping commit: what ship would write to tooling is refused.
  const head = git(up('tooling'), 'rev-parse', 'main');
  for (const options of [{ yes: true }, { dryRun: true }]) {
    const second = await run(options, { to: '0.2.0' });
    assert.match(second.error ?? '', /^tooling is tagged 0\.2\.0 already, and the bookkeeping would still write:$/m);
    assert.match(second.error ?? '', /^ {2}tooling: ansible\/host\/galaxy\.yml: plexus\.host version → 0\.2\.0$/m);
    assert.doesNotMatch(second.error ?? '', /templates\//, 'no template is bookkeeping');
    assert.match(second.error ?? '', /^ {2}tooling: packages\/lib\/package\.json: @plexus-ms\/lib → 0\.2\.0$/m);
    assert.doesNotMatch(second.error ?? '', /workflow refs/, 'no workflow ref is bookkeeping');
    assert.match(second.error ?? '', /^tooling: 0\.2\.0 has no GitHub release$/m, 'which tag a release locks, said');
    assert.ok(has(second.error ?? '', `git -C ${up('tooling')} tag -d 0.2.0\n`), 'the commands that delete it');
    assert.ok(has(second.error ?? '', `git -C ${up('tooling')} push origin :refs/tags/0.2.0`), second.error);
    assert.match(
      second.error ?? '',
      /re-run with --to 0\.2\.0, or delete the tag of tooling, here and on origin, and cut a new version instead/,
    );
    assert.equal(git(up('tooling'), 'rev-parse', 'main'), head, 'nothing written to tooling');
    assert.ok(
      VERSIONED_REPOS.every((r) => r === 'tooling' || !tagged(r, '0.2.0')),
      'no other repo tagged',
    );
  }

  // A new version over a tag no release locks is refused, and the way out the message names is the tag's deletion.
  const over = await run({ yes: true }, { to: '0.3.0' });
  assert.match(over.error ?? '', /^ {2}tooling: 0\.2\.0 is half cut: its tag has no GitHub release$/m);
  git(up('tooling'), 'tag', '-d', '0.2.0');
  git(remote('tooling'), 'tag', '-d', '0.2.0');
  const third = await run({ yes: true }, { to: '0.3.0' });
  assert.equal(third.error, undefined, third.out);
  assert.ok(allTagged('0.3.0'));
});

test('a release that cannot be read is no evidence: the after-tag refusal and the half-cut one say to retry, and advise no deletion', async () => {
  fixture('unreadable');
  const full = await run({ yes: true });
  assert.equal(full.error, undefined, full.out);
  const prim = up('tooling');
  put(join(prim, 'extra.toml'), miseToml('0.1.0'));
  commit(prim, 'a pin of the old version');
  git(prim, 'push', '--quiet', 'origin', 'main');
  process.env.FAKE_GH_RELEASE_VIEW_FAIL = '1';
  const after = await run({ yes: true }, { to: '0.2.0' });
  const half = await run({ yes: true });
  delete process.env.FAKE_GH_RELEASE_VIEW_FAIL;
  assert.match(after.error ?? '', /^tooling: the release of 0\.2\.0 could not be read: HTTP 502/m, after.error);
  assert.match(after.error ?? '', /retry/);
  assert.doesNotMatch(after.error ?? '', /delete the tag|git -C|has no GitHub release/);
  assert.match(half.error ?? '', /^ {2}tooling: the release of 0\.2\.0 could not be read: HTTP 502/m, half.error);
  assert.match(half.error ?? '', /nothing is known of whether 0\.2\.0 was finished; retry/);
  assert.doesNotMatch(half.error ?? '', /half cut|--to/);
  assert.ok(noneTagged('0.3.0'));
});

test('a commit with an old pin on main after the tag refuses the re-run; matching it by hand lets the re-run finish', async () => {
  fixture('after-tag');
  process.env.FAKE_NPM_NEVER = '1';
  const first = await run({ yes: true });
  delete process.env.FAKE_NPM_NEVER;
  assert.match(first.error ?? '', /re-run with --to 0\.2\.0/);
  const prim = up('tooling');
  put(join(prim, 'extra.toml'), miseToml('0.1.0'));
  commit(prim, 'a pin of the old version');
  git(prim, 'push', '--quiet', 'origin', 'main');
  const head = git(prim, 'rev-parse', 'main');

  for (const options of [{ yes: true }, { dryRun: true }]) {
    const refused = await run(options, { to: '0.2.0' });
    assert.match(refused.error ?? '', /^tooling is tagged 0\.2\.0 already, and the bookkeeping would still write:$/m);
    assert.match(refused.error ?? '', /^ {2}tooling: extra\.toml: plx pin → 0\.2\.0$/m);
    assert.match(refused.error ?? '', /^tooling: 0\.2\.0 has a GitHub release$/m);
    assert.match(refused.error ?? '', /re-run with --to 0\.2\.0, or cut a new version \(--to 0\.3\.0\)/);
    assert.doesNotMatch(refused.error ?? '', /delete the tag/, 'a released tag stays');
    assert.equal(refused.error?.split('\n').filter((l) => l.startsWith('  tooling: ')).length, 1, 'only that file');
    assert.equal(git(prim, 'rev-parse', 'main'), head, 'nothing written');
    assert.ok(!tagged('compendium', '0.2.0'), 'phase two not started');
  }

  // Made to match by hand, the re-run has nothing to write to tooling and finishes the version.
  put(join(prim, 'extra.toml'), miseToml('0.2.0'));
  commit(prim, 'the pin at the version');
  git(prim, 'push', '--quiet', 'origin', 'main');
  const finished = await run({ yes: true }, { to: '0.2.0' });
  assert.equal(finished.error, undefined, finished.out);
  assert.ok(allTagged('0.2.0') && allReleased('0.2.0'));
  assert.equal(
    git(prim, 'log', '--format=%s', '--grep', 'bookkeeping').split('\n').length,
    1,
    'one bookkeeping commit',
  );
});

test('a push failure of tooling mid-release names the recovery, and the re-run finishes the version', async () => {
  fixture('midway');
  // origin keeps answering fetches but rejects every push, like a lost permission would.
  const hook = join(remote('tooling'), 'hooks/pre-receive');
  writeFileSync(hook, '#!/bin/sh\necho "rejected by the test" >&2\nexit 1\n');
  chmodSync(hook, 0o755);
  const first = await run({ yes: true });
  assert.match(first.error ?? '', /ship stopped during the release; re-run with --to 0\.2\.0/);
  assert.ok(
    tagged('tooling', '0.2.0') && !remoteTagged('tooling', '0.2.0') && !released('tooling', '0.2.0'),
    'failing repo tagged locally only, no release',
  );
  assert.ok(!tagged('compendium', '0.2.0'), 'the repo after the failure untouched');
  consumersUntouched();
  rmSync(hook);
  const second = await run({ yes: true });
  assert.match(second.error ?? '', /latest tags disagree/, 'version-less re-run refuses the skew');
  const third = await run({ yes: true }, { to: '0.2.0' });
  assert.equal(third.error, undefined, third.out);
  assert.ok(allTagged('0.2.0') && allReleased('0.2.0'));
  assert.ok(has(third.out, '• tooling: already tagged 0.2.0'));
  consumersUntouched();
  assert.ok(!fakeLog().some((l) => has(l, 'pr create')), 'no pull request, before or after');
});

// ── a version half cut: what a re-run does ──────────────────────────────────
// A re-run that names no version must never cut the next one over a half-cut version: the latest tag of a repo that is
// missing on origin or has no release is finished first, by naming it (`--to`), which keeps working.
const refusesToLeave = (error: string | undefined, repo: string, why: string) => {
  assert.match(error ?? '', new RegExp(`^ {2}${repo}: 0\\.2\\.0 is half cut: ${why}$`, 'm'), error);
  assert.match(error ?? '', /re-run with --to 0\.2\.0 to finish it/, error);
};

test('half cut, tooling released and the packages not on npm: a version-less re-run is refused as skew, --to finishes it', async () => {
  fixture('half-a');
  process.env.FAKE_NPM_NEVER = '1';
  const first = await run({ yes: true });
  delete process.env.FAKE_NPM_NEVER;
  assert.match(first.error ?? '', /ship stopped during the release; re-run with --to 0\.2\.0/);
  const bare = await run({ yes: true });
  assert.match(bare.error ?? '', /latest tags disagree/);
  assert.ok(noneTagged('0.3.0'));
  const done = await run({ yes: true }, { to: '0.2.0' });
  assert.equal(done.error, undefined, done.out);
  assert.ok(allTagged('0.2.0') && allReleased('0.2.0'));
});

test('half cut, the compendium committed and not tagged: a version-less re-run is refused as skew, --to finishes it', async () => {
  fixture('half-b');
  process.env.FAKE_GH_CREATE_FAIL = 'compendium';
  await run({ yes: true });
  delete process.env.FAKE_GH_CREATE_FAIL;
  // What a run killed between the commit and the tag leaves: the bookkeeping commit, no tag.
  git(up('compendium'), 'tag', '-d', '0.2.0');
  git(remote('compendium'), 'tag', '-d', '0.2.0');
  const bare = await run({ yes: true });
  assert.match(bare.error ?? '', /latest tags disagree/);
  assert.ok(noneTagged('0.3.0'));
  const done = await run({ yes: true }, { to: '0.2.0' });
  assert.equal(done.error, undefined, done.out);
  assert.ok(allTagged('0.2.0') && allReleased('0.2.0'));
  assert.equal(git(up('compendium'), 'log', '--format=%s', '--grep', 'bookkeeping').split('\n').length, 1);
});

test('half cut, the compendium tagged and its push refused: a version-less re-run is refused, --to finishes it', async () => {
  fixture('half-c');
  const hook = join(remote('compendium'), 'hooks/pre-receive');
  writeFileSync(hook, '#!/bin/sh\necho "rejected by the test" >&2\nexit 1\n');
  chmodSync(hook, 0o755);
  const first = await run({ yes: true });
  assert.match(first.error ?? '', /ship stopped during the release; re-run with --to 0\.2\.0/);
  assert.ok(tagged('compendium', '0.2.0') && !remoteTagged('compendium', '0.2.0'), 'local tag only');
  assert.ok(released('tooling', '0.2.0') && !released('compendium', '0.2.0'));
  rmSync(hook);
  for (const options of [{ yes: true }, { dryRun: true }]) {
    const bare = await run(options);
    refusesToLeave(bare.error, 'compendium', 'its tag is not on origin');
    assert.ok(noneTagged('0.3.0'), 'no next version cut');
  }
  const done = await run({ yes: true }, { to: '0.2.0' });
  assert.equal(done.error, undefined, done.out);
  assert.ok(allTagged('0.2.0') && allReleased('0.2.0'));
});

test('half cut, the compendium tag pushed and its release missing: a version-less re-run is refused, --to finishes it', async () => {
  fixture('half-d');
  process.env.FAKE_GH_CREATE_FAIL = 'compendium';
  const first = await run({ yes: true });
  delete process.env.FAKE_GH_CREATE_FAIL;
  assert.match(first.error ?? '', /re-run with --to 0\.2\.0/);
  assert.ok(remoteTagged('compendium', '0.2.0') && !released('compendium', '0.2.0'), 'a tag that can still move');
  const bare = await run({ yes: true });
  refusesToLeave(bare.error, 'compendium', 'its tag has no GitHub release');
  assert.ok(noneTagged('0.3.0'), 'no next version cut');
  const named = await run({ yes: true }, { to: '0.3.0' });
  refusesToLeave(named.error, 'compendium', 'its tag has no GitHub release');
  const done = await run({ yes: true }, { to: '0.2.0' });
  assert.equal(done.error, undefined, done.out);
  assert.ok(allTagged('0.2.0') && allReleased('0.2.0'));
});

test('update --recursive: a repo whose templates refuse to render fails, pushes nothing, and the others go on', async () => {
  fixture('failsite');
  versionCut('0.2.0');
  REQUIRING = 'repo-operations';
  const { result, error, out } = await runRecursive({ yes: true });
  assert.equal(error, undefined, out);
  assert.match(onVersion('acme-web', '0.2.0', 'template-owned.txt'), /updated from/);
  assert.throws(() => onVersion('acme-platform', '0.2.0', 'template-owned.txt'), 'no branch for the repo that failed');
  assert.ok(has(out, /✗ FAILED — acme\/platform: .*region.*\[the templates of 0\.2\.0\]/), out);
  assert.deepEqual(result?.failed, ['acme/platform']);
  assert.deepEqual(result?.mergeable, ['https://forge/acme-web/pull/1']);
  assert.deepEqual(result?.clean, ['acme/web', 'acme/web/apps/site']);
  assert.equal(git(join(WS, 'acme/platform'), 'worktree', 'list').split('\n').length, 1, 'worktree removed');
});

test('update --recursive: a conflict is committed with its markers and the pull request says so', async () => {
  fixture('conflict');
  versionCut('0.2.0');
  const web = join(WS, 'acme/web');
  put(join(web, 'apps/site/template-owned.txt'), 'edited by hand\n');
  commit(web, 'an edit the template meets');
  git(web, 'push', '--quiet', 'origin', 'develop');
  const { result, out } = await runRecursive({ yes: true });
  assert.ok(has(out, '✗ CONFLICTS'));
  assert.deepEqual(result?.conflicted, ['acme/web/apps/site']);
  assert.deepEqual(result?.clean, ['acme/platform', 'acme/web']);
  assert.match(
    onVersion('acme-web', '0.2.0', 'apps/site/template-owned.txt'),
    /^<<<<<<< current$/m,
    'markers in the branch',
  );
  assert.match(
    pull('acme-web', '0.2.0', '.body'),
    /^- Conflicts at `apps\/site`, committed with their markers: `apps\/site\/template-owned\.txt`\.$/m,
  );
  assert.match(
    pull('acme-web', '0.2.0', '.body'),
    /^- Files that hold conflict markers: `apps\/site\/template-owned\.txt`\.$/m,
  );
  assert.equal(pull('acme-web', '0.2.0', '.draft'), 'true', 'a draft');
  assert.equal(result?.pulls.length, 2, 'the pull request is opened all the same');
  assert.deepEqual(
    result?.mergeable,
    ['https://forge/acme-platform/pull/1'],
    'only the clean one is offered for merging',
  );
  assert.doesNotMatch(pull('acme-web', '0.2.0', '.body'), /Nothing needs a hand/);
});

test('update --recursive: a conflict at the repo root does not stop its apps', async () => {
  fixture('rootconflict');
  versionCut('0.2.0');
  const web = join(WS, 'acme/web');
  put(join(web, 'template-owned.txt'), 'edited by hand\n');
  put(join(web, 'apps/site/template-owned.txt'), 'edited by hand\n');
  commit(web, 'an edit the template meets');
  git(web, 'push', '--quiet', 'origin', 'develop');
  const { result, out } = await runRecursive({ yes: true });
  assert.deepEqual(result?.conflicted, ['acme/web', 'acme/web/apps/site'], out);
  assert.deepEqual(result?.failed, []);
  assert.match(
    onVersion('acme-web', '0.2.0', 'apps/site/template-owned.txt'),
    /^<<<<<<< /m,
    'the app was merged after the root conflicted',
  );
  assert.equal(git(remote('acme-web'), 'rev-list', '--count', 'develop..plexus/0.2.0'), '1', 'still one commit');
});

test('update --recursive: a named version is validated, and asks every repo for it without a release list', async () => {
  fixture('prop');
  const bad = await runRecursive({ yes: true }, { to: '1.2' });
  assert.match(bad.error ?? '', /'1\.2' is not plain semver/);
  const { result, error, out } = await runRecursive({ yes: true }, { to: '0.2.0' });
  assert.equal(error, undefined, out);
  assert.ok(noneTagged('0.2.0'), 'update cuts nothing');
  assert.ok(has(out, '• acme/web: takes 0.2.0 — asked for (--to 0.2.0)'), out);
  assert.ok(!fakeLog().some((l) => has(l, '/releases')), 'the forge is not asked for the versions');
  assert.match(onVersion('acme-web', '0.2.0', 'template-owned.txt'), /updated from 0\.2\.0/);
  assert.match(onVersion('acme-web', '0.2.0', '.github/workflows/ci.yml'), /changes\.yml@0\.1\.0/, 'refs left');
  assert.equal(result?.version, '0.2.0');
  assert.equal(result?.pulls.length, 2);
});

test('update --recursive: an app repo whose default branch is main, with no develop, takes the version on main', async () => {
  fixture('default-main');
  git(remote('acme-web'), 'branch', '--quiet', '-m', 'develop', 'main');
  git(remote('acme-web'), 'symbolic-ref', 'HEAD', 'refs/heads/main');
  const { result, error, out } = await runRecursive({ yes: true }, { to: '0.2.0' });
  assert.equal(error, undefined, out);
  assert.deepEqual(result?.skipped, []);
  assert.equal(pull('acme-web', '0.2.0', '.base'), 'main');
  assert.equal(git(remote('acme-web'), 'rev-list', '--count', 'main..plexus/0.2.0'), '1');
  const alone = await runUpdate({ yes: true }, { repo: join(WS, 'acme/platform'), to: '0.2.0' });
  assert.equal(alone.error, undefined, alone.out);
  assert.equal(pull('acme-platform', '0.2.0', '.base'), 'main');
});

test('update: an operations repo takes the version on its default branch, whatever it is called', async () => {
  fixture('default-trunk');
  git(remote('acme-platform'), 'branch', '--quiet', '-m', 'main', 'trunk');
  git(remote('acme-platform'), 'symbolic-ref', 'HEAD', 'refs/heads/trunk');
  const { result, error, out } = await runUpdate({ yes: true }, { repo: join(WS, 'acme/platform'), to: '0.2.0' });
  assert.equal(error, undefined, out);
  assert.deepEqual(result?.skipped, []);
  assert.equal(pull('acme-platform', '0.2.0', '.base'), 'trunk');
});

test('update --recursive: a repo whose origin says no default branch is skipped, with why and what to do', async () => {
  fixture('no-default');
  git(remote('acme-web'), 'update-ref', '-d', 'refs/heads/develop');
  const { result, error, out } = await runRecursive({ yes: true }, { to: '0.2.0' });
  assert.equal(error, undefined, out);
  assert.match(
    out,
    /⚠ acme\/web: origin's HEAD names no existing branch.*set the default branch on the forge.* — skipped/,
  );
  assert.equal(result?.skipped.length, 1);
  assert.deepEqual(result?.failed, []);
  assert.equal(result?.pulls.length, 1, 'the other repo takes the version');
});

test('update --recursive: a clone made while develop was the default lands the version on the default branch origin has now', async () => {
  fixture('stale-record');
  git(join(WS, 'acme/web'), 'remote', 'set-head', 'origin', 'develop');
  git(remote('acme-web'), 'branch', '--quiet', 'main', 'develop');
  git(remote('acme-web'), 'symbolic-ref', 'HEAD', 'refs/heads/main');
  const { result, error, out } = await runRecursive({ yes: true }, { to: '0.2.0' });
  assert.equal(error, undefined, out);
  assert.deepEqual(result?.skipped, []);
  assert.equal(pull('acme-web', '0.2.0', '.base'), 'main');
  assert.equal(git(remote('acme-web'), 'rev-list', '--count', 'main..plexus/0.2.0'), '1');
});

test('the confirmation aborts cleanly without a terminal', async () => {
  fixture('prompt');
  const { error, out } = await run({});
  assert.match(error ?? '', /cannot ask .* without a terminal; pass --yes/);
  assert.ok(noneTagged('0.2.0'));
  assert.ok(!has(out, 'stopped during the release'), 'no recovery hint (nothing was started)');
});

// ── the tenant-side pull: update ─────────────────────────────────────────────
test('update: takes a version with the engine: two sites, a local edit that merges and one that conflicts', async () => {
  fixture('update-engine');
  versionCut('0.2.0');
  const web = join(WS, 'acme/web');
  put(join(web, 'notes.txt'), notes('0.1.0').replace('end\n', 'end, and mine\n'));
  put(join(web, 'apps/site/template-owned.txt'), 'edited by hand\n');
  commit(web, 'an edit the template meets');
  git(web, 'push', '--quiet', 'origin', 'develop');
  const { result, error, out } = await runUpdate({ yes: true }, { repo: web });
  assert.equal(error, undefined, out);
  assert.equal(
    onVersion('acme-web', '0.2.0', 'notes.txt'),
    'updated from 0.2.0\n1\n2\n3\nend, and mine',
    "the template's line and the local edit, merged",
  );
  assert.equal(onVersion('acme-web', '0.2.0', 'apps/site/notes.txt'), notes('0.2.0').trimEnd());
  assert.equal(
    onVersion('acme-web', '0.2.0', 'apps/site/template-owned.txt'),
    '<<<<<<< current\nedited by hand\n=======\nupdated from 0.2.0\n>>>>>>> new render',
    'the edit and the template, both kept between the markers',
  );
  assert.equal(
    onVersion('acme-web', '0.2.0', 'PLEXUS.md'),
    marker('version: 0.2.0\ntemplates: [repo-turbo]\nlint: strict\n').trimEnd(),
  );
  assert.equal(onVersion('acme-web', '0.2.0', 'package.json'), '{"name": "touched"}');
  assert.ok(
    fakeLog().some((l) => l.startsWith('mise exec -- pnpm install')),
    'a manifest moved: the lockfile refreshed',
  );
  assert.equal(git(remote('acme-web'), 'rev-list', '--count', 'develop..plexus/0.2.0'), '1', 'one commit');
  assert.deepEqual(result?.clean, ['web']);
  assert.deepEqual(result?.conflicted, ['web/apps/site']);
  assert.equal(pull('acme-web', '0.2.0', '.draft'), 'true');
  assert.match(
    pull('acme-web', '0.2.0', '.body'),
    /^- Conflicts at `apps\/site`, committed with their markers: `apps\/site\/template-owned\.txt`\.$/m,
  );
  assert.match(
    pull('acme-web', '0.2.0', '.body'),
    /^- Files that hold conflict markers: `apps\/site\/template-owned\.txt`\.$/m,
  );
  assert.match(
    git(remote('acme-web'), 'log', '-1', '--format=%B', 'plexus/0.2.0'),
    /^Conflicted, committed with their markers, at apps\/site:\n- apps\/site\/template-owned\.txt$/m,
    'the commit names the conflicted paths',
  );
  assert.equal(result && isClean(result), false, 'the run exits nonzero');
});

test('update: a root marker without templates is no site of its own; its nested sites take the version, the old side fetched', async () => {
  fixture('update-root-bare-old');
  versionCut('0.2.0');
  const web = join(WS, 'acme/web');
  // On 0.1.1, which the running plx is not: both sides are fetched.
  put(join(web, 'PLEXUS.md'), marker('version: 0.1.1\n'));
  put(join(web, 'apps/site/template-owned.txt'), `${owned('0.1.1')}\n`);
  put(join(web, 'apps/site/notes.txt'), notes('0.1.1'));
  commit(web, 'Plexus 0.1.1, a root without templates');
  git(web, 'push', '--quiet', 'origin', 'develop');
  const { result, error, out } = await runUpdate({ yes: true }, { repo: web });
  assert.equal(error, undefined, out);
  assert.deepEqual(FETCHED, ['0.1.1', '0.2.0']);
  assert.match(onVersion('acme-web', '0.2.0', 'apps/site/template-owned.txt'), /^updated from 0\.2\.0$/);
  assert.equal(
    onVersion('acme-web', '0.2.0', 'template-owned.txt'),
    'generated',
    "the root's own files are no template's",
  );
  assert.match(onVersion('acme-web', '0.2.0', 'PLEXUS.md'), /^version: 0\.2\.0$/m);
  assert.deepEqual(result?.clean, ['web/apps/site'], 'the root is no site that is merged');
  assert.deepEqual(result?.pulls, ['https://forge/acme-web/pull/1']);
});

test('update: a root marker without templates on the version the running plx is on; the new side fetched', async () => {
  fixture('update-root-bare-new');
  versionCut('0.2.0');
  const web = join(WS, 'acme/web');
  put(join(web, 'PLEXUS.md'), marker('version: 0.1.0\n'));
  commit(web, 'a root without templates');
  git(web, 'push', '--quiet', 'origin', 'develop');
  const { result, error, out } = await runUpdate({ yes: true }, { repo: web });
  assert.equal(error, undefined, out);
  assert.deepEqual(FETCHED, ['0.2.0']);
  assert.match(onVersion('acme-web', '0.2.0', 'apps/site/template-owned.txt'), /^updated from 0\.2\.0$/);
  assert.deepEqual(result?.clean, ['web/apps/site']);
  assert.deepEqual(result?.pulls, ['https://forge/acme-web/pull/1']);
});

test('update: a nested marker that lists no templates is no site, and takes nothing', async () => {
  fixture('update-nested-empty');
  versionCut('0.2.0');
  const web = join(WS, 'acme/web');
  put(join(web, 'apps/x/PLEXUS.md'), marker('templates: []\n'));
  put(join(web, 'apps/x/README.md'), 'x\n');
  commit(web, 'an app that takes no template');
  git(web, 'push', '--quiet', 'origin', 'develop');
  const { result, error, out } = await runUpdate({ yes: true }, { repo: web });
  assert.equal(error, undefined, out);
  assert.deepEqual(result?.clean, ['web', 'web/apps/site']);
  assert.equal(onVersion('acme-web', '0.2.0', 'apps/x/PLEXUS.md'), marker('templates: []\n').trimEnd());
  assert.match(pull('acme-web', '0.2.0', '.body'), /the templates at the root, `apps\/site`, the version/);
});

test("update: a marker on origin's branch that cannot serve is refused, naming it", async () => {
  fixture('update-marker-problem');
  versionCut('0.2.0');
  const web = join(WS, 'acme/web');
  put(join(web, 'apps/site/PLEXUS.md'), marker('version: 0.1.0\ntemplates: [app-nextjs]\n'));
  commit(web, 'a version below the root');
  git(web, 'push', '--quiet', 'origin', 'develop');
  const nested = await runUpdate({ yes: true }, { repo: web });
  assert.match(
    nested.error ?? '',
    /apps\/site\/PLEXUS\.md on origin's `develop`: `version` belongs in the repo's root marker only/,
  );
  // Pushed from elsewhere: the checkout's own markers read well.
  const other = join(WS, 'other');
  git(WS, 'clone', '--quiet', '--branch', 'develop', remote('acme-web'), other);
  put(join(other, 'apps/site/PLEXUS.md'), marker('templates: [app-nextjs]\n'));
  put(join(other, 'PLEXUS.md'), '---\nversion: [\n---\n');
  commit(other, 'a root marker that does not read');
  git(other, 'push', '--quiet', 'origin', 'develop');
  git(web, 'reset', '--quiet', '--hard', 'HEAD~1');
  const root = await runUpdate({ yes: true }, { repo: web, to: '0.2.0' });
  assert.match(root.error ?? '', /^PLEXUS\.md on origin's `develop`: /m);
  assert.throws(() => onVersion('acme-web', '0.2.0', 'template-owned.txt'), 'nothing pushed');
});

test("update: the version a repo is on is its root marker's on origin's branch, not the checkout's", async () => {
  fixture('update-origin-version');
  versionCut('0.2.0');
  const web = join(WS, 'acme/web');
  put(join(web, 'PLEXUS.md'), marker('version: 0.2.0\ntemplates: [repo-turbo]\n'));
  commit(web, 'a version written by hand, not pushed');
  const { result, error, out } = await runUpdate({ yes: true }, { repo: web });
  assert.equal(error, undefined, out);
  assert.doesNotMatch(out, /already at/);
  assert.ok(has(out, '• web: takes 0.2.0'), out);
  assert.deepEqual(result?.pulls, ['https://forge/acme-web/pull/1']);
});

test('update: the scratch directory is removed, after a version taken and after a failure', async () => {
  fixture('update-scratch');
  versionCut('0.2.0');
  // The run's scratch, from where it had the fake fetch put the version (`mktemp -d` on macOS ignores TMPDIR).
  const scratchOfLastRun = () => join(FETCHED_INTO.at(-1) ?? '', '..', '..');
  const taken = await runUpdate({ yes: true }, { repo: join(WS, 'acme/web') });
  assert.equal(taken.error, undefined, taken.out);
  assert.deepEqual(taken.result?.pulls, ['https://forge/acme-web/pull/1']);
  assert.equal(FETCHED_INTO.length, 1);
  assert.equal(existsSync(scratchOfLastRun()), false, 'removed after the version was taken');
  FETCH_FAILS = true;
  const failed = await runUpdate({ yes: true }, { repo: join(WS, 'acme/platform') });
  assert.deepEqual(failed.result?.failed, ['platform'], failed.out);
  assert.equal(FETCHED_INTO.length, 2);
  assert.equal(existsSync(scratchOfLastRun()), false, 'and after a failure');
});

test('update: a pin line that does not merge keeps the pull request waiting until the root mise.toml pins the version', async () => {
  fixture('update-pin-kept');
  versionCut('0.2.0');
  const web = join(WS, 'acme/web');
  const edited = (version: string) =>
    miseToml(version).replace('allow_low_downloads = true', 'allow_low_downloads = false');
  put(join(web, 'mise.toml'), edited('0.1.0'));
  commit(web, 'the pin line edited');
  git(web, 'push', '--quiet', 'origin', 'develop');
  const url = 'https://forge/acme-web/pull/1';
  const first = await runUpdate({ yes: true }, { repo: web });
  assert.equal(first.error, undefined, first.out);
  assert.match(onVersion('acme-web', '0.2.0', 'mise.toml'), /^<<<<<<< current$/m, 'the line conflicts');
  assert.match(onVersion('acme-web', '0.2.0', 'PLEXUS.md'), /^version: 0\.2\.0$/m);
  assert.equal(pull('acme-web', '0.2.0', '.draft'), 'true');

  // Somebody resolves it by keeping their line, the old pin with it.
  const human = join(WS, 'human');
  git(WS, 'clone', '--quiet', '--branch', 'plexus/0.2.0', remote('acme-web'), human);
  put(join(human, 'mise.toml'), edited('0.1.0'));
  commit(human, 'keep my line');
  git(human, 'push', '--quiet', 'origin', 'plexus/0.2.0');
  const second = await runUpdate({ yes: true }, { repo: web });
  assert.equal(second.error, undefined, second.out);
  assert.ok(
    has(second.out, `web: plexus/0.2.0 is on origin (${url}); the root \`mise.toml\` pins plx 0.1.0, not 0.2.0`),
    second.out,
  );
  assert.equal(pull('acme-web', '0.2.0', '.draft'), 'true', 'no conflict marker left, and still waiting');
  assert.match(
    pull('acme-web', '0.2.0', '.body'),
    /^- The root `mise\.toml` pins plx 0\.1\.0, not 0\.2\.0: pin plx at 0\.2\.0 there; `plx update` moves the pin with the version only where its line merges\.$/m,
  );
  assert.deepEqual(second.result?.failed, ['web (plx pin not at 0.2.0)']);
  assert.deepEqual(second.result?.mergeable, []);

  // Pinned at the version: ready.
  put(join(human, 'mise.toml'), edited('0.2.0'));
  commit(human, 'pin the version');
  git(human, 'push', '--quiet', 'origin', 'plexus/0.2.0');
  const third = await runUpdate({ yes: true }, { repo: web });
  assert.equal(third.error, undefined, third.out);
  assert.equal(pull('acme-web', '0.2.0', '.draft'), 'false', 'marked ready');
  assert.doesNotMatch(pull('acme-web', '0.2.0', '.body'), /^- The root `mise\.toml` pins/m);
  assert.deepEqual(third.result?.mergeable, [url]);
});

test('update: a pin line the user deleted keeps the pull request waiting, at every visit', async () => {
  fixture('update-pin-deleted');
  versionCut('0.2.0');
  const web = join(WS, 'acme/web');
  const unpinned = miseToml('0.1.0').replace(`${pinLine('0.1.0')}\n`, '');
  put(join(web, 'mise.toml'), unpinned);
  commit(web, 'no plx pin');
  git(web, 'push', '--quiet', 'origin', 'develop');
  const first = await runUpdate({ yes: true }, { repo: web });
  assert.equal(first.error, undefined, first.out);
  assert.equal(pull('acme-web', '0.2.0', '.draft'), 'true');
  const human = join(WS, 'human');
  git(WS, 'clone', '--quiet', '--branch', 'plexus/0.2.0', remote('acme-web'), human);
  put(join(human, 'mise.toml'), unpinned);
  commit(human, 'still no pin');
  git(human, 'push', '--quiet', 'origin', 'plexus/0.2.0');
  const second = await runUpdate({ yes: true }, { repo: web });
  assert.equal(second.error, undefined, second.out);
  assert.equal(pull('acme-web', '0.2.0', '.draft'), 'true');
  assert.match(
    pull('acme-web', '0.2.0', '.body'),
    /^- The root `mise\.toml` pins no plx: pin plx at 0\.2\.0 there; `plx update` moves the pin with the version only where its line merges\.$/m,
  );
  assert.deepEqual(second.result?.failed, ['web (plx pin not at 0.2.0)']);
});

test('update: a mise.toml the user deleted is no pull request ready to merge, from its opening on', async () => {
  fixture('update-pin-gone');
  versionCut('0.2.0');
  const plat = join(WS, 'acme/platform');
  git(plat, 'rm', '--quiet', 'mise.toml');
  commit(plat, 'no mise.toml');
  git(plat, 'push', '--quiet', 'origin', 'main');
  const first = await runUpdate({ yes: true }, { repo: plat });
  assert.equal(first.error, undefined, first.out);
  assert.throws(() => onVersion('acme-platform', '0.2.0', 'mise.toml'), 'it stays deleted');
  assert.match(onVersion('acme-platform', '0.2.0', 'PLEXUS.md'), /^version: 0\.2\.0$/m);
  assert.equal(pull('acme-platform', '0.2.0', '.draft'), 'true', 'a draft, though every site merged');
  const body = pull('acme-platform', '0.2.0', '.body');
  assert.match(body, /^\*\*Needs a hand\.\*\*/);
  assert.match(body, /^- The root `mise\.toml` pins no plx: pin plx at 0\.2\.0 there;/m);
  assert.doesNotMatch(body, /Nothing needs a hand/);
  assert.deepEqual(first.result?.failed, ['platform (plx pin not at 0.2.0)']);
  assert.deepEqual(first.result?.mergeable, []);
  const later = await runUpdate({ yes: true }, { repo: plat });
  assert.equal(later.error, undefined, later.out);
  assert.match(pull('acme-platform', '0.2.0', '.body'), /^- The root `mise\.toml` pins no plx:/m, 'said again');
  assert.equal(pull('acme-platform', '0.2.0', '.draft'), 'true');
});

test('update: an edited file the version drops is kept, and named by the commit and in the body at every visit', async () => {
  fixture('update-dropped');
  versionCut('0.2.0');
  const web = join(WS, 'acme/web');
  put(join(web, 'apps/site/old.txt'), 'old, and mine\n');
  commit(web, 'an edit to a file the next version drops');
  git(web, 'push', '--quiet', 'origin', 'develop');
  const url = 'https://forge/acme-web/pull/1';
  const first = await runUpdate({ yes: true }, { repo: web });
  assert.equal(first.error, undefined, first.out);
  assert.equal(onVersion('acme-web', '0.2.0', 'apps/site/old.txt'), 'old, and mine', 'kept as edited, no marker');
  assert.deepEqual(first.result?.conflicted, ['web/apps/site']);
  assert.equal(pull('acme-web', '0.2.0', '.draft'), 'true');
  assert.match(
    git(remote('acme-web'), 'log', '-1', '--format=%B', 'plexus/0.2.0'),
    /^Kept although 0\.2\.0 drops them, since they were edited here, at apps\/site:\n- apps\/site\/old\.txt$/m,
  );
  const kept =
    /^Kept although 0\.2\.0 drops them, since they were edited here; delete each that is no longer needed:\n- At `apps\/site`: `apps\/site\/old\.txt`\.$/m;
  assert.match(pull('acme-web', '0.2.0', '.body'), kept);
  assert.match(
    pull('acme-web', '0.2.0', '.body'),
    /^- Conflicts at `apps\/site`: files 0\.2\.0 drops were edited here, and are kept, as listed below\.$/m,
  );

  // No marker anywhere: a later run makes it ready, and still names the file.
  const later = await runUpdate({ yes: true }, { repo: web });
  assert.equal(later.error, undefined, later.out);
  assert.equal(pull('acme-web', '0.2.0', '.draft'), 'false', 'a kept file is an end state');
  assert.match(pull('acme-web', '0.2.0', '.body'), /^Ready for review: /);
  assert.match(pull('acme-web', '0.2.0', '.body'), kept, 'read from the commit on the branch');
  assert.deepEqual(later.result?.mergeable, [url]);

  // Somebody deletes the kept file on the branch: it is named no more.
  const human = join(WS, 'human');
  git(WS, 'clone', '--quiet', '--branch', 'plexus/0.2.0', remote('acme-web'), human);
  git(human, 'rm', '--quiet', 'apps/site/old.txt');
  commit(human, 'no longer needed');
  git(human, 'push', '--quiet', 'origin', 'plexus/0.2.0');
  const deleted = await runUpdate({ yes: true }, { repo: web });
  assert.equal(deleted.error, undefined, deleted.out);
  assert.doesNotMatch(pull('acme-web', '0.2.0', '.body'), /old\.txt/, 'the tip holds it no more');
  assert.doesNotMatch(pull('acme-web', '0.2.0', '.body'), /^Kept although/m);
  assert.match(pull('acme-web', '0.2.0', '.body'), /^Ready for review: /);
});

test('update: a born-once file the old render holds and a site lacks stays missing, as the user left it', async () => {
  fixture('update-born-once');
  versionCut('0.2.0');
  const { error, out } = await runUpdate({ yes: true }, { repo: join(WS, 'acme/web') });
  assert.equal(error, undefined, out);
  assert.match(onVersion('acme-web', '0.2.0', 'apps/site/template-owned.txt'), /^updated from 0\.2\.0$/);
  assert.throws(
    () => onVersion('acme-web', '0.2.0', 'apps/site/layout.txt'),
    'both sides render it from the markers on the branch, so it is no birth',
  );
});

// ── a version that no longer asks a question ─────────────────────────────────
// At 0.1.0 the web repo's root template asks `registry`, `blocky`, `note`,
// `unanswered` and `moved`, and reads `borrowed`; at 0.2.0 it asks none of them
// but `kept`, which it asks at both, and `moved` has gone to the app's
// template. The app's template asks `app_only` at 0.1.0 only, the operations
// template `registry` at 0.1.0 only.
const asksLess = (template: string, version: string) => {
  const old = version === '0.1.0';
  const ask = (name: string, ...fields: string[]) => [`  ${name}:`, ...fields.map((f) => `    ${f}`)];
  if (template === 'repo-turbo')
    return {
      questions: [
        ...(old
          ? [
              ...ask('registry', 'default: ghcr'),
              ...ask('blocky', 'type: yaml', 'default: []'),
              ...ask('note', 'default: ""'),
              ...ask('unanswered', 'default: x'),
              ...ask('moved', 'default: m'),
            ]
          : []),
        ...ask('kept', 'default: k'),
      ],
      reads: old ? ['  borrowed: {default: b}'] : [],
    };
  if (template === 'app-nextjs') return { questions: old ? ask('app_only', 'default: a') : ask('moved', 'default: m') };
  if (template === 'repo-operations') return { questions: old ? ask('registry', 'default: ghcr') : [] };
  return {};
};

/** The web repo's root marker at 0.1.0: answers to questions 0.1.0 asks and 0.2.0 does not, written as a human might. */
const ROOT_ASKED_LESS = [
  '---',
  'version: 0.1.0',
  'templates: [repo-turbo]',
  '# the registry, decided once',
  'registry:    own     # ours',
  'kept: mine-too',
  'moved: here',
  'borrowed: mine',
  'blocky:',
  '  - a',
  '  # between',
  '  - b',
  'note: |',
  '  line one',
  '  line two',
  '',
  'mine: hand',
  'deviations: [PLX-Repo/Verbs]',
  '---',
  '',
  '- A tenant repo.',
  '- `PLX-Repo/Verbs`: registry: own, a reason in the body.',
  '',
].join('\n');

/** A fixture whose templates ask less at 0.2.0 (`asksLess`), its markers answering what 0.1.0 asks. */
function askedLess(name: string): { web: string; platform: string } {
  fixture(name);
  ASKED = asksLess;
  versionCut('0.2.0');
  const web = join(WS, 'acme/web');
  put(join(web, 'PLEXUS.md'), ROOT_ASKED_LESS);
  put(join(web, 'apps/site/PLEXUS.md'), marker('templates: [app-nextjs]\napp_only: a1\n'));
  commit(web, 'answers 0.1.0 asks for');
  git(web, 'push', '--quiet', 'origin', 'develop');
  const platform = join(WS, 'acme/platform');
  put(join(platform, 'PLEXUS.md'), marker('version: 0.1.0\ntemplates: [repo-operations]\nregistry: ghcr\n'));
  commit(platform, 'answers 0.1.0 asks for');
  git(platform, 'push', '--quiet', 'origin', 'main');
  return { web, platform };
}

test('update: an answer to a question the version no longer asks or reads leaves the marker, and the run and the pull request name it', async () => {
  const { web, platform } = askedLess('update-asked-less');
  const { result, error, out } = await runUpdate({ yes: true }, { repo: web });
  assert.equal(error, undefined, out);
  assert.deepEqual(result?.conflicted, [], out);
  assert.equal(
    `${onVersion('acme-web', '0.2.0', 'PLEXUS.md')}\n`,
    [
      '---',
      'version: 0.2.0',
      'templates: [repo-turbo]',
      '# the registry, decided once',
      'kept: mine-too',
      'moved: here',
      '',
      'mine: hand',
      'deviations: [PLX-Repo/Verbs]',
      'lint: strict',
      '---',
      '',
      '- A tenant repo.',
      '- `PLX-Repo/Verbs`: registry: own, a reason in the body.',
      '',
    ].join('\n'),
    'the entries of registry, borrowed, blocky and note gone, every other byte as it was: the comment above, the blank line after, the key that never was a question, the key asked on both sides, the key that moved to the template of a nested marker, deviations, the body',
  );
  assert.equal(
    onVersion('acme-web', '0.2.0', 'apps/site/PLEXUS.md'),
    marker('templates: [app-nextjs]\n').trimEnd(),
    "the nested marker's own answer goes too",
  );
  for (const [marker, key] of [
    ['PLEXUS.md', 'registry'],
    ['PLEXUS.md', 'borrowed'],
    ['PLEXUS.md', 'blocky'],
    ['PLEXUS.md', 'note'],
    ['apps/site/PLEXUS.md', 'app_only'],
  ] as const) {
    assert.ok(has(out, `removed from ${marker}, since no template asks or reads it at 0.2.0: ${key}`), out);
    assert.match(pull('acme-web', '0.2.0', '.body'), new RegExp(`^- \`${key}\` from \`${marker}\`\\.$`, 'm'));
  }
  for (const key of ['kept', 'moved', 'mine', 'unanswered', 'version', 'templates', 'deviations'])
    assert.doesNotMatch(out, new RegExp(`^ *removed from .*: ${key}$`, 'm'), `${key} is not named`);
  assert.match(
    pull('acme-web', '0.2.0', '.body'),
    /^Removed from the markers, since no template asks or reads them at 0\.2\.0:\n- `blocky` from `PLEXUS\.md`\.\n- `borrowed` from `PLEXUS\.md`\.\n- `note` from `PLEXUS\.md`\.\n- `registry` from `PLEXUS\.md`\.\n- `app_only` from `apps\/site\/PLEXUS\.md`\.$/m,
    'one line per marker and key',
  );
  assert.match(
    git(remote('acme-web'), 'log', '-1', '--format=%B', 'plexus/0.2.0'),
    /^Removed from the markers, since no template asks or reads them at 0\.2\.0:\n- PLEXUS\.md: blocky\n- PLEXUS\.md: borrowed\n- PLEXUS\.md: note\n- PLEXUS\.md: registry\n- apps\/site\/PLEXUS\.md: app_only$/m,
    'and the commit',
  );
  assert.deepEqual(result?.clean, ['web', 'web/apps/site'], 'a removed answer needs no hand');
  assert.equal(pull('acme-web', '0.2.0', '.draft'), 'false');

  const ops = await runUpdate({ yes: true }, { repo: platform });
  assert.equal(ops.error, undefined, ops.out);
  assert.equal(
    onVersion('acme-platform', '0.2.0', 'PLEXUS.md'),
    marker('version: 0.2.0\ntemplates: [repo-operations]\n').trimEnd(),
  );
  assert.ok(has(ops.out, 'removed from PLEXUS.md, since no template asks or reads it at 0.2.0: registry'), ops.out);
});

test('update: the dry run says which answers would be removed, and removes none', async () => {
  const { web } = askedLess('update-asked-less-dry');
  const { error, out } = await runUpdate({ dryRun: true, yes: true }, { repo: web });
  assert.equal(error, undefined, out);
  for (const [marker, key] of [
    ['PLEXUS.md', 'registry'],
    ['apps/site/PLEXUS.md', 'app_only'],
  ] as const)
    assert.ok(has(out, `to be removed from ${marker}, since no template asks or reads it at 0.2.0: ${key}`), out);
  assert.doesNotMatch(out, /^ *removed from /m, 'never that it was');
  assert.throws(() => onVersion('acme-web', '0.2.0', 'PLEXUS.md'), 'nothing pushed');
  assert.ok(!fakeLog().some((l) => has(l, 'pr create')), 'no pull request');
  assert.equal(read(join(web, 'PLEXUS.md')), ROOT_ASKED_LESS, 'the checkout keeps every key');
  assert.equal(git(web, 'status', '--porcelain'), '', 'checkout clean');
});

test('update: a later run still names the answers removed, read from the commit, but no longer one the branch holds again', async () => {
  const { web } = askedLess('update-asked-less-later');
  const first = await runUpdate({ yes: true }, { repo: web });
  assert.equal(first.error, undefined, first.out);
  const removed =
    /^Removed from the markers, since no template asks or reads them at 0\.2\.0:\n- `blocky` from `PLEXUS\.md`\.\n- `borrowed` from `PLEXUS\.md`\.\n- `note` from `PLEXUS\.md`\.\n- `registry` from `PLEXUS\.md`\.\n- `app_only` from `apps\/site\/PLEXUS\.md`\.$/m;
  assert.match(pull('acme-web', '0.2.0', '.body'), removed);

  const later = await runUpdate({ yes: true }, { repo: web });
  assert.equal(later.error, undefined, later.out);
  assert.match(pull('acme-web', '0.2.0', '.body'), /^Ready for review: /m);
  assert.match(pull('acme-web', '0.2.0', '.body'), removed, 'the body a later run writes names them as well');

  // Somebody puts one back on the branch: it is no longer removed.
  const human = join(WS, 'human');
  git(WS, 'clone', '--quiet', '--branch', 'plexus/0.2.0', remote('acme-web'), human);
  put(join(human, 'PLEXUS.md'), setMarkerKeys(read(join(human, 'PLEXUS.md')), { registry: 'own' }));
  commit(human, 'we keep the registry answered');
  git(human, 'push', '--quiet', 'origin', 'plexus/0.2.0');
  const again = await runUpdate({ yes: true }, { repo: web });
  assert.equal(again.error, undefined, again.out);
  assert.doesNotMatch(pull('acme-web', '0.2.0', '.body'), /`registry`/);
  assert.match(
    pull('acme-web', '0.2.0', '.body'),
    /^Removed from the markers, since no template asks or reads them at 0\.2\.0:\n- `blocky` from `PLEXUS\.md`\.\n- `borrowed` from `PLEXUS\.md`\.\n- `note` from `PLEXUS\.md`\.\n- `app_only` from `apps\/site\/PLEXUS\.md`\.$/m,
  );
});

test('update: a marker that never answered the question, or holds only keys the version still knows, keeps every byte', async () => {
  fixture('update-asked-less-unanswered');
  ASKED = asksLess;
  versionCut('0.2.0');
  const web = join(WS, 'acme/web');
  const root = marker('version: 0.1.0\ntemplates: [repo-turbo]\n# ours\nkept:  k2   # asked at both\nmine: hand\n');
  put(join(web, 'PLEXUS.md'), root);
  commit(web, 'answers 0.2.0 still asks for, and a key of our own');
  git(web, 'push', '--quiet', 'origin', 'develop');
  const { error, out } = await runUpdate({ yes: true }, { repo: web });
  assert.equal(error, undefined, out);
  assert.equal(
    onVersion('acme-web', '0.2.0', 'PLEXUS.md'),
    root.replace('version: 0.1.0', 'version: 0.2.0').replace('mine: hand\n', 'mine: hand\nlint: strict\n').trimEnd(),
  );
  assert.equal(
    onVersion('acme-web', '0.2.0', 'apps/site/PLEXUS.md'),
    marker('templates: [app-nextjs]\nmoved: m\n').trimEnd(),
    'the question that moved to its template is answered there by its default',
  );
  assert.doesNotMatch(out, /removed from/);
  assert.doesNotMatch(pull('acme-web', '0.2.0', '.body'), /^Removed from the markers/m);
  assert.doesNotMatch(git(remote('acme-web'), 'log', '-1', '--format=%B', 'plexus/0.2.0'), /^Removed from/m);
});

/**
 * A plx-template of a version whose manifests this plx cannot read: it knows
 * the top-level key `future`, which it takes out of each template it is handed
 * before it renders as this workspace's does.
 */
function futureEngine(): string {
  const path = join(WS, 'future-plx-template.mjs');
  put(
    path,
    `import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
const copies = mkdtempSync(join(${JSON.stringify(WS)}, 'future-'));
const args = process.argv.slice(2).map((arg) => {
  const manifest = join(arg, 'template.yml');
  if (!existsSync(manifest)) return arg;
  const copy = join(copies, basename(arg));
  cpSync(arg, copy, { recursive: true });
  writeFileSync(join(copy, 'template.yml'), readFileSync(manifest, 'utf8').replace(/^future:.*\\n/m, ''));
  return copy;
});
const result = spawnSync(process.execPath, [${JSON.stringify(PLX_TEMPLATE)}, ...args], { stdio: 'inherit' });
process.exit(result.status ?? 1);
`,
  );
  return path;
}

test('update: where this plx cannot read the templates of the version taken, no answer is removed, and the run says why', async () => {
  const { web } = askedLess('update-asked-less-unread');
  const asked = ASKED;
  ASKED = (template, version) => ({
    ...asked(template, version),
    ...(template === 'repo-turbo' && version === '0.2.0' ? { top: ['future: 1'] } : {}),
  });
  const fetch: FetchVersion = async (_ctx, version, into) => {
    FETCHED.push(version);
    return { plxTemplate: futureEngine(), templates: templatesFor(version, join(into, 'templates')) };
  };
  const { result, error, out } = await runUpdate({ yes: true }, { repo: web, fetch });
  assert.equal(error, undefined, out);
  assert.deepEqual(result?.conflicted, [], out);
  assert.ok(has(out, '! no answer is removed from the markers: this plx cannot read the templates of 0.2.0: '), out);
  assert.doesNotMatch(out, /^ *removed from /m);
  assert.equal(
    `${onVersion('acme-web', '0.2.0', 'PLEXUS.md')}\n`,
    ROOT_ASKED_LESS.replace('version: 0.1.0', 'version: 0.2.0').replace(
      'deviations: [PLX-Repo/Verbs]\n',
      'deviations: [PLX-Repo/Verbs]\nlint: strict\n',
    ),
    'every key stays',
  );
  assert.equal(
    onVersion('acme-web', '0.2.0', 'apps/site/PLEXUS.md'),
    marker('templates: [app-nextjs]\napp_only: a1\n').trimEnd(),
  );
  assert.doesNotMatch(pull('acme-web', '0.2.0', '.body'), /^Removed from the markers/m);
});

test('update: an answer to a question the version moved to a template the marker does not list stays, for whoever adds that template', async () => {
  fixture('update-moved-away');
  // At 0.1.0 the web root's template asks it, at 0.2.0 only the operations template, which the web repo does not list.
  ASKED = (template, version) =>
    template === (version === '0.1.0' ? 'repo-turbo' : 'repo-operations')
      ? { questions: ['  elsewhere:', '    default: e'] }
      : {};
  versionCut('0.2.0');
  const web = join(WS, 'acme/web');
  put(join(web, 'PLEXUS.md'), marker('version: 0.1.0\ntemplates: [repo-turbo]\nelsewhere: here\n'));
  commit(web, 'an answer to a question that moves');
  git(web, 'push', '--quiet', 'origin', 'develop');
  const { error, out } = await runUpdate({ yes: true }, { repo: web });
  assert.equal(error, undefined, out);
  assert.equal(
    onVersion('acme-web', '0.2.0', 'PLEXUS.md'),
    marker('version: 0.2.0\ntemplates: [repo-turbo]\nelsewhere: here\nlint: strict\n').trimEnd(),
    'the version still has the question',
  );
  assert.doesNotMatch(out, /removed from/);
  assert.doesNotMatch(pull('acme-web', '0.2.0', '.body'), /^Removed from the markers/m);
});

test('update: a repo of the real templates whose version no longer asks a question takes it, and plx doctor passes on the branch with no hand edit', async () => {
  fixture('asked-less-doctor');
  // The version the repo is on: this checkout's templates, with a question repo-turbo asks no more.
  const before = join(WS, 'before-templates');
  cpSync(templatesRoot(), before, { recursive: true });
  writeVersionFiles(before, '0.1.0');
  const manifest = join(before, 'repo-turbo', 'template.yml');
  put(
    manifest,
    read(manifest).replace('\nquestions:\n', '\nquestions:\n  old_choice:\n    type: str\n    default: ghcr\n\n'),
  );
  const dir = join(WS, 'acme', 'repo-turbo');
  await newSite(new Context({ yes: true }, { ...realIo(), stderr: new PassThrough() }), {
    dir,
    templates: ['repo-turbo'],
    answers: { tenant: 'acme', old_choice: 'own' },
    plxVersion: '0.1.0',
    root: before,
  });
  const born = read(join(dir, 'PLEXUS.md'));
  assert.match(born, /^old_choice: own$/m);
  put(join(dir, 'PLEXUS.md'), born.replace(/^old_choice: own$/m, '# chosen once\nold_choice:   own  # ours'));
  // An app repo: the version lands on develop.
  git(dir, 'checkout', '--quiet', '-B', 'develop');
  commit(dir, 'born, an answer commented');
  withOrigin(dir, 'acme-repo-turbo');
  const start = read(join(dir, 'PLEXUS.md'));

  const fetchBefore: FetchVersion = async (_ctx, version) => {
    FETCHED.push(version);
    return { plxTemplate: PLX_TEMPLATE, templates: before };
  };
  const { result, error, out } = await runUpdate(
    { yes: true },
    { repo: dir, plxVersion: CURRENT, templates: templatesRoot(), fetch: fetchBefore, to: CURRENT },
  );
  assert.equal(error, undefined, out);
  assert.deepEqual(FETCHED, ['0.1.0'], out);
  assert.deepEqual(result?.conflicted, [], out);
  assert.equal(
    `${onVersion('acme-repo-turbo', CURRENT, 'PLEXUS.md')}\n`,
    start.replace('version: 0.1.0', `version: ${CURRENT}`).replace('old_choice:   own  # ours\n', ''),
    'the answer and its line gone, the comment above it kept, every other byte as it was',
  );
  assert.ok(has(out, `removed from PLEXUS.md, since no template asks or reads it at ${CURRENT}: old_choice`), out);
  assert.match(pull('acme-repo-turbo', CURRENT, '.body'), /^- `old_choice` from `PLEXUS\.md`\.$/m);

  const human = join(WS, 'human-doctor');
  git(WS, 'clone', '--quiet', '--branch', `plexus/${CURRENT}`, remote('acme-repo-turbo'), human);
  const ctx = new Context({ yes: true }, { ...realIo(), stderr: new PassThrough() });
  const { facts } = await examine(ctx, human, CURRENT);
  const report = diagnose(facts);
  const findings = report.units.flatMap((u) => u.findings.map((f) => `${u.path}: ${f.requirement ?? ''} ${f.problem}`));
  // The harness's mise lists no tasks of a real mise.toml, so the verbs are not the doctor's to judge here.
  assert.deepEqual(
    findings.filter((f) => !f.includes('PLX-Repo/Verbs mise could not list the tasks')),
    [],
    'every other check passes, the markers against the templates of the version among them',
  );
});

// ── a version that moves files from one template to another ────────────────
// The real templates on both sides: a repo born from the repo templates of
// 0.132.0 (lib's testing/before.ts, "fetched" as the made-up version 0.1.0)
// takes the version this checkout bundles, which moved the files of
// PLX-Updates into `updates`, and then adds `updates` on the update's branch
// with `plx apply`, as whoever takes such a version does (Decisions § 6 of the
// template composition).

const BEFORE_MOVE = '0.1.0';
const MOVED = ['.github/workflows/plx-update.yml', 'renovate.json'];

/** The repo templates of 0.132.0, with their pins at this checkout's version, as the version the repo is on. */
const fetchBefore: FetchVersion = async (_ctx, version, into) => {
  FETCHED.push(version);
  mkdirSync(into, { recursive: true });
  return { plxTemplate: PLX_TEMPLATE, templates: templatesBefore(into) };
};

/** Every file of a checkout but git's own, by path: its text and whether it is executable. */
function snapshot(dir: string): Record<string, { text: string; executable: boolean }> {
  const files = git(dir, 'ls-files', '--cached', '--others', '--exclude-standard').split('\n').filter(Boolean);
  return Object.fromEntries(
    files.map((path) => [
      path,
      { text: read(join(dir, path)), executable: (statSync(join(dir, path)).mode & 0o111) !== 0 },
    ]),
  );
}

/**
 * A repo born at 0.1.0 from the repo template `template` with `answers`, its
 * `edits` committed on top, on main with an origin: its directory, and what it
 * holds.
 */
async function bornBefore(template: string, answers: Record<string, unknown>, edits: (dir: string) => void) {
  const name = `acme-${template}`;
  const dir = join(WS, 'acme', template);
  const root = templatesBefore(mkdtempSync(join(WS, 'before-')));
  await newSite(new Context({ yes: true }, { ...realIo(), stderr: new PassThrough() }), {
    dir,
    templates: [template],
    answers: { tenant: 'acme', pr_reviewers: 'alice', ...answers },
    plxVersion: BEFORE_MOVE,
    root,
  });
  git(dir, 'checkout', '--quiet', '-B', 'main');
  commit(dir, 'born');
  edits(dir);
  commit(dir, 'local edits');
  withOrigin(dir, name);
  return { dir, name, start: snapshot(dir) };
}

/** On a clone of the update's branch: `updates` added to the root marker's templates, then `plx apply`. */
async function addUpdates(name: string, template: string) {
  const human = join(WS, `human-${name}`);
  git(WS, 'clone', '--quiet', '--branch', `plexus/${CURRENT}`, remote(name), human);
  put(join(human, 'PLEXUS.md'), setMarkerKeys(read(join(human, 'PLEXUS.md')), { templates: [template, 'updates'] }));
  const ctx = new Context({ yes: true }, { ...realIo(), stderr: new PassThrough() });
  return { human, applied: await apply(ctx, { repo: human, plxVersion: CURRENT }) };
}

for (const [template, answers, edits] of [
  [
    'repo-turbo',
    { publishes_packages: true },
    (dir: string) => {
      const onPr = join(dir, '.github/workflows/on_pr.yml');
      put(onPr, read(onPr).replace('  pull_request:\n', '  pull_request:\n    types: [opened, synchronize]\n'));
      // Beside [settings], which no change of the template touches: the end of the file is where its tasks change.
      put(
        join(dir, 'mise.toml'),
        read(join(dir, 'mise.toml')).replace('[settings]\n', '[tasks.mine]\nrun = "echo mine"\n\n[settings]\n'),
      );
    },
  ],
  [
    'repo-operations',
    {},
    (dir: string) => {
      put(join(dir, 'inventory/hosts.yml'), `${read(join(dir, 'inventory/hosts.yml'))}# our hosts\n`);
    },
  ],
] as const)
  test(`update: ${template} loses the files updates now holds, keeps its local edits, and gets those files back, with the marker, when updates is added on the branch`, async () => {
    fixture(`move-${template}`);
    const { dir, name, start } = await bornBefore(template, answers, edits);
    for (const path of MOVED) assert.ok(path in start, `born with ${path}`);

    const { result, error, out } = await runUpdate(
      { yes: true },
      { repo: dir, plxVersion: CURRENT, templates: templatesRoot(), fetch: fetchBefore, to: CURRENT },
    );
    assert.equal(error, undefined, out);
    assert.deepEqual(FETCHED, [BEFORE_MOVE], 'the old side is the version the repo is on');
    assert.deepEqual(result?.conflicted, [], out);
    for (const path of MOVED) assert.throws(() => onVersion(name, CURRENT, path), `${path} deleted on the branch`);
    const marker = onVersion(name, CURRENT, 'PLEXUS.md');
    assert.match(marker, new RegExp(`^---\\nversion: ${CURRENT}\\ntemplates: \\[${template}\\]\\n`));
    assert.match(marker, /\npr_reviewers: alice\n/, 'the answers stay in the marker');
    assert.equal(pull(name, CURRENT, '.reviewers'), 'alice', 'and are read');
    if (template === 'repo-operations')
      assert.match(onVersion(name, CURRENT, 'inventory/hosts.yml'), /^# our hosts$/m, 'the local edit kept');
    if (template === 'repo-turbo') {
      const onPr = onVersion(name, CURRENT, '.github/workflows/on_pr.yml');
      assert.doesNotMatch(onPr, /^ {2}changeset:$/m, "no job writes the bot's changesets without updates");
      assert.match(onPr, /types: \[opened, synchronize\]/, 'the local edit merged');
      assert.match(
        onVersion(name, CURRENT, 'mise.toml'),
        /^\[tasks\.mine\]\nrun = "echo mine"$/m,
        'and the local task',
      );
    }

    const { human, applied } = await addUpdates(name, template);
    assert.equal(applied.conflicted, 0);
    const end = snapshot(human);
    const expected = { ...start };
    expected['PLEXUS.md'] = {
      // The questions the templates have gained since the move are spliced into the marker, as their defaults (an empty declaration of environments among them), and the
      // answer to ci_registry, which the version no longer asks, leaves it (the package repo was never asked it).
      text: removeMarkerKeys(
        setMarkerKeys(start['PLEXUS.md']?.text ?? '', {
          version: CURRENT,
          templates: [template, 'updates'],
          ...(template === 'repo-turbo'
            ? { postgres: '', repo: '', turbo_cache_host: '' }
            : { environments: {}, repo: '' }),
        }),
        template === 'repo-operations' ? ['ci_registry'] : [],
      ),
      executable: false,
    };
    // The workflow is what the template renders for the repo's answers: the update deleted it, and `plx apply` made it again.
    const fresh = await renderBundled([template, 'updates'], { tenant: 'acme', pr_reviewers: 'alice', ...answers });
    assert.deepEqual(fresh.errors, []);
    expected[MOVED[0] ?? ''] = { executable: false, text: textOf(fresh, MOVED[0] ?? '') };
    // Both templates have changed since the move (their verbs, their hooks, questions more in repo-turbo), so what the
    // update took in of them is no longer the repo as it was: the marker, with those questions added, and the files the
    // move concerns are compared.
    const concerned = (files: typeof end) =>
      Object.fromEntries(Object.entries(files).filter(([path]) => path === 'PLEXUS.md' || MOVED.includes(path)));
    assert.deepEqual(concerned(end), concerned(expected));
  });

test('update: a moved file the repo edited is kept by the update, and meets the template again as a conflict when updates is added', async () => {
  fixture('move-edited');
  const { dir, name } = await bornBefore('repo-turbo', { publishes_packages: true }, (dir) => {
    put(join(dir, 'renovate.json'), read(join(dir, 'renovate.json')).replace('\n}', ',\n  "labels": ["deps"]\n}'));
  });
  const { result, error, out } = await runUpdate(
    { yes: true },
    { repo: dir, plxVersion: CURRENT, templates: templatesRoot(), fetch: fetchBefore, to: CURRENT },
  );
  assert.equal(error, undefined, out);
  assert.deepEqual(result?.conflicted, ['repo-turbo']);
  assert.match(onVersion(name, CURRENT, 'renovate.json'), /"labels": \["deps"\]/, 'kept as edited, no marker');
  assert.throws(() => onVersion(name, CURRENT, MOVED[0] ?? ''), 'the unedited one is deleted');
  assert.match(pull(name, CURRENT, '.body'), /^- At the root: `renovate\.json`\.$/m, 'and named as kept');

  // Both sides now add it: merged against an empty base, the edit and the template's lines between markers.
  const { human, applied } = await addUpdates(name, 'repo-turbo');
  assert.equal(applied.conflicted, 1);
  const merged = read(join(human, 'renovate.json'));
  assert.match(merged, /^<<<<<<< current\n[\s\S]*"labels": \["deps"\][\s\S]*>>>>>>> new render$/m);
  assert.ok(existsSync(join(human, MOVED[0] ?? '')), 'the unedited one is back');
});

// ── a version that renders an app repo's workflows in full ─────────────────
// An app repo born from repo-turbo and updates of 0.134.1 (lib's
// testing/before.ts, "fetched" as the made-up version 0.1.0), whose workflows
// called the reusable workflows of tooling, takes the version this checkout
// bundles, whose workflows hold their jobs in full.

test('update: an app repo born on the reusable workflows takes the workflows in full, its edits elsewhere kept, without a conflict', async () => {
  fixture('workflows-in-full');
  const answers = { tenant: 'acme', ci_strategy: 'github', ci_overlay: 'netbird', pr_reviewers: 'alice' };
  const dir = join(WS, 'acme', 'shop');
  const old = templatesBefore(mkdtempSync(join(WS, 'before-')), CURRENT, REUSED);
  await newSite(new Context({ yes: true }, { ...realIo(), stderr: new PassThrough() }), {
    dir,
    templates: ['repo-turbo', 'updates'],
    answers,
    plxVersion: BEFORE_MOVE,
    root: old,
  });
  git(dir, 'checkout', '--quiet', '-B', 'develop');
  commit(dir, 'born');
  const born = snapshot(dir);
  const workflows = Object.keys(born).filter((path) => path.startsWith('.github/workflows/'));
  assert.deepEqual(workflows, [
    '.github/workflows/on_commit.yml',
    '.github/workflows/on_pr.yml',
    '.github/workflows/on_push.yml',
    '.github/workflows/plx-update.yml',
  ]);
  for (const path of workflows.slice(0, 3))
    assert.match(born[path]?.text ?? '', /plexus-ms\/tooling\/\.github\/workflows\//);
  put(
    join(dir, 'mise.toml'),
    read(join(dir, 'mise.toml')).replace('[settings]\n', '[tasks.mine]\nrun = "echo mine"\n\n[settings]\n'),
  );
  commit(dir, 'a task of our own');
  withOrigin(dir, 'acme-shop');

  const fetchReused: FetchVersion = async (_ctx, version, into) => {
    FETCHED.push(version);
    mkdirSync(into, { recursive: true });
    return { plxTemplate: PLX_TEMPLATE, templates: templatesBefore(into, CURRENT, REUSED) };
  };
  const { result, error, out } = await runUpdate(
    { yes: true },
    { repo: dir, plxVersion: CURRENT, templates: templatesRoot(), fetch: fetchReused, to: CURRENT },
  );
  assert.equal(error, undefined, out);
  assert.deepEqual(FETCHED, [BEFORE_MOVE], 'the old side is the version the repo is on');
  assert.deepEqual(result?.failed, [], out);
  assert.deepEqual(result?.conflicted, [], out);

  // Each workflow is the one the version renders for the repo's answers, byte for byte.
  const fresh = await renderBundled(['repo-turbo', 'updates'], answers);
  assert.deepEqual(fresh.errors, []);
  const now = pathsOf(fresh).filter((path) => path.startsWith('.github/workflows/'));
  for (const path of now) assert.equal(onVersion('acme-shop', CURRENT, path), textOf(fresh, path).trim(), path);
  // A file the version no longer renders is gone from the branch.
  for (const path of Object.keys(born).filter((p) => !fresh.files.has(p)))
    assert.throws(() => onVersion('acme-shop', CURRENT, path), `${path} is still on the branch`);
  // No workflow calls one of tooling's: on_push names it only for the collection its job deploy installs.
  const collection =
    /^ +run: ansible-galaxy collection install 'git\+https:\/\/github\.com\/plexus-ms\/tooling\.git#.*$/m;
  for (const path of now.slice(0, 3))
    assert.doesNotMatch(onVersion('acme-shop', CURRENT, path).replace(collection, ''), /plexus-ms\/tooling/);
  assert.match(onVersion('acme-shop', CURRENT, 'mise.toml'), /^\[tasks\.mine\]\nrun = "echo mine"$/m, 'the edit kept');
});

test('update: an app repo with the answers display_versions and major loses both, names them, and keeps the rest of its marker', async () => {
  fixture('retired-answers');
  const answers = {
    tenant: 'acme',
    ci_strategy: 'github',
    ci_overlay: 'netbird',
    pr_reviewers: 'alice',
    display_versions: true,
    major: 3,
  };
  const dir = join(WS, 'acme', 'shop');
  await newSite(new Context({ yes: true }, { ...realIo(), stderr: new PassThrough() }), {
    dir,
    templates: ['repo-turbo', 'updates'],
    answers,
    plxVersion: BEFORE_MOVE,
    root: templatesBefore(mkdtempSync(join(WS, 'before-')), CURRENT, REUSED),
  });
  assert.match(read(join(dir, 'PLEXUS.md')), /^display_versions: true\nmajor: 3$/m, 'born with both');
  put(
    join(dir, 'PLEXUS.md'),
    read(join(dir, 'PLEXUS.md')).replace('\n---\n', '\nowner_note: mine\n---\n') + '- A line of the body, ours.\n',
  );
  git(dir, 'checkout', '--quiet', '-B', 'develop');
  commit(dir, 'born');
  withOrigin(dir, 'acme-shop');

  const fetchReused: FetchVersion = async (_ctx, version, into) => {
    FETCHED.push(version);
    mkdirSync(into, { recursive: true });
    return { plxTemplate: PLX_TEMPLATE, templates: templatesBefore(into, CURRENT, REUSED) };
  };
  const { error, out } = await runUpdate(
    { yes: true },
    { repo: dir, plxVersion: CURRENT, templates: templatesRoot(), fetch: fetchReused, to: CURRENT },
  );
  assert.equal(error, undefined, out);
  const marker = onVersion('acme-shop', CURRENT, 'PLEXUS.md');
  assert.doesNotMatch(marker, /^(display_versions|major):/m);
  for (const kept of [
    'owner_note: mine',
    'tenant: acme',
    'ci_strategy: github',
    'ci_overlay: netbird',
    'pr_reviewers: alice',
  ])
    assert.match(marker, new RegExp(`^${kept}$`, 'm'), kept);
  assert.match(marker, /^- A line of the body, ours\.$/m);
  for (const key of ['display_versions', 'major']) {
    assert.ok(has(out, `removed from PLEXUS.md, since no template asks or reads it at ${CURRENT}: ${key}`), out);
    assert.match(pull('acme-shop', CURRENT, '.body'), new RegExp(`^- \`${key}\` from \`PLEXUS\\.md\`\\.$`, 'm'));
    assert.match(
      git(remote('acme-shop'), 'log', '-1', '--format=%B', `plexus/${CURRENT}`),
      new RegExp(`^- PLEXUS\\.md: ${key}$`, 'm'),
    );
  }
});

// ── a strategy that leaves tooling ─────────────────────────────────────────
// A repo of 0.134.1 that answered `on-prem` or `hybrid` takes this version
// through `plx update` with its marker as it is: both are old names of `byom`
// for one version, and the update does not rewrite the answer.

/** A repo of the templates `templates` of 0.134.1 answering `answers`, born on `branch` with an origin, and the update that takes it to this version. */
async function takeFromReused(repo: string, templates: string[], answers: Record<string, unknown>, branch = 'develop') {
  const dir = join(WS, 'acme', repo);
  await newSite(new Context({ yes: true }, { ...realIo(), stderr: new PassThrough() }), {
    dir,
    templates,
    answers,
    plxVersion: BEFORE_MOVE,
    root: templatesBefore(mkdtempSync(join(WS, 'before-')), CURRENT, REUSED),
  });
  git(dir, 'checkout', '--quiet', '-B', branch);
  commit(dir, 'born');
  withOrigin(dir, `acme-${repo}`);
  const fetchReused: FetchVersion = async (_ctx, version, into) => {
    FETCHED.push(version);
    mkdirSync(into, { recursive: true });
    return { plxTemplate: PLX_TEMPLATE, templates: templatesBefore(into, CURRENT, REUSED) };
  };
  return runUpdate(
    { yes: true },
    { repo: dir, plxVersion: CURRENT, templates: templatesRoot(), fetch: fetchReused, to: CURRENT },
  );
}

/** Every file of the render `fresh` is on the update's branch of `name` as the render has it, the marker aside. */
function sameButMarker(name: string, fresh: Awaited<ReturnType<typeof renderBundled>>): void {
  for (const path of pathsOf(fresh).filter((p) => p !== 'PLEXUS.md'))
    assert.equal(onVersion(name, CURRENT, path), textOf(fresh, path).trim(), path);
}

for (const old of ['on-prem', 'hybrid']) {
  test(`update: an app repo that answered ci_strategy ${old} takes the version, keeps the answer, and gets what byom renders`, async () => {
    fixture(`old-name-${old}`);
    const answers = { tenant: 'acme', ci_overlay: 'netbird', pr_reviewers: 'alice' };
    const { result, error, out } = await takeFromReused('shop', ['repo-turbo', 'updates'], {
      ...answers,
      ci_strategy: old,
      ...(old === 'hybrid' ? { alerts_email: 'ops@acme.example' } : {}),
    });
    assert.equal(error, undefined, out);
    assert.deepEqual(result?.failed, [], out);
    assert.deepEqual(result?.conflicted, [], out);
    const fresh = await renderBundled(['repo-turbo', 'updates'], { ...answers, ci_strategy: 'byom' });
    assert.deepEqual(fresh.errors, []);
    sameButMarker('acme-shop', fresh);
    const marker = onVersion('acme-shop', CURRENT, 'PLEXUS.md');
    assert.match(marker, new RegExp(`^ci_strategy: ${old}$`, 'm'), 'the answer is the human’s to edit');
    // No template asks alerts_email, so the update takes it out of the marker and names it.
    assert.doesNotMatch(marker, /^alerts_email:/m);
    if (old === 'hybrid')
      assert.match(
        git(remote('acme-shop'), 'log', '-1', '--format=%B', `plexus/${CURRENT}`),
        /^- PLEXUS\.md: alerts_email$/m,
        'the commit names the answer it removed',
      );
    assert.match(
      git(remote('acme-shop'), 'log', '-1', '--format=%B', `plexus/${CURRENT}`),
      /^- PLEXUS\.md: turbo_cache_host: ""$/m,
      'an empty answer set is named as one',
    );
  });
}

for (const old of ['hybrid', 'on-prem']) {
  test(`update: an operations repo that answered ${old} loses what it held of the housekeeping, and its commit names what it removed`, async () => {
    fixture(`old-name-operations-${old}`);
    const answers = { tenant: 'acme', ci_strategy: old, pr_reviewers: 'alice', alerts_email: 'ops@acme.example' };
    const dir = join(WS, 'acme', 'operations');
    await newSite(new Context({ yes: true }, { ...realIo(), stderr: new PassThrough() }), {
      dir,
      templates: ['repo-operations', 'updates'],
      answers,
      plxVersion: BEFORE_MOVE,
      root: templatesBefore(mkdtempSync(join(WS, 'before-')), CURRENT, REUSED),
    });
    assert.ok(
      existsSync(join(dir, '.github/workflows/housekeeping.yml')) === (old === 'hybrid'),
      'born with the sweep',
    );
    git(dir, 'checkout', '--quiet', '-B', 'main');
    commit(dir, 'born');
    withOrigin(dir, 'acme-operations');
    const fetchReused: FetchVersion = async (_ctx, version, into) => {
      FETCHED.push(version);
      mkdirSync(into, { recursive: true });
      return { plxTemplate: PLX_TEMPLATE, templates: templatesBefore(into, CURRENT, REUSED) };
    };
    const { result, error, out } = await runUpdate(
      { yes: true },
      { repo: dir, plxVersion: CURRENT, templates: templatesRoot(), fetch: fetchReused, to: CURRENT },
    );
    assert.equal(error, undefined, out);
    assert.deepEqual(result?.failed, [], out);
    assert.deepEqual(result?.conflicted, [], out);
    const marker = onVersion('acme-operations', CURRENT, 'PLEXUS.md');
    assert.match(marker, new RegExp(`^ci_strategy: ${old}$`, 'm'));
    assert.doesNotMatch(marker, /^alerts_email:/m);
    assert.throws(() => onVersion('acme-operations', CURRENT, '.github/workflows/housekeeping.yml'), 'no sweep');
    assert.doesNotMatch(onVersion('acme-operations', CURRENT, 'mise.toml'), /cli-ci/);
    const fresh = await renderBundled(['repo-operations', 'updates'], { ...answers, ci_strategy: 'byom' });
    assert.deepEqual(fresh.errors, []);
    sameButMarker('acme-operations', fresh);
    const message = git(remote('acme-operations'), 'log', '-1', '--format=%B', `plexus/${CURRENT}`);
    // Only a repo that answered hybrid was asked the address, and only it held the workflow.
    if (old === 'hybrid') {
      assert.match(message, /^- PLEXUS\.md: alerts_email$/m);
      assert.match(
        git(remote('acme-operations'), 'show', '--name-status', '--format=', `plexus/${CURRENT}`),
        /^D\t\.github\/workflows\/housekeeping\.yml$/m,
        'the commit deletes the workflow',
      );
    }
  });
}

test('update: an operations repo whose version asks housekeeping and alerts_email loses the workflow and both answers, and the commit and the pull request name them', async () => {
  fixture('operations-housekeeping');
  // The version the repo is on: this checkout's templates with the two questions, the workflow and the plx-ci pin
  // that mounted the daily sweep.
  const before = join(WS, 'before-templates');
  cpSync(templatesRoot(), before, { recursive: true });
  writeVersionFiles(before, '0.1.0');
  const manifest = join(before, 'repo-operations', 'template.yml');
  put(
    manifest,
    read(manifest).replace(
      '\npolicies:',
      `
  housekeeping:
    type: bool
    default: false

  alerts_email:
    type: str
    default: ""
    when: "{{ housekeeping }}"

policies:`,
    ),
  );
  const workflows = join(before, 'repo-operations', 'files', '.github', 'workflows');
  put(
    join(workflows, '{% if housekeeping %}housekeeping.yml{% endif %}.jinja'),
    'name: housekeeping\non:\n  schedule:\n    - cron: "17 3 * * *"\njobs:\n  sweep:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo {{ alerts_email }}\n',
  );
  const dir = join(WS, 'acme', 'operations');
  await newSite(new Context({ yes: true }, { ...realIo(), stderr: new PassThrough() }), {
    dir,
    templates: ['repo-operations'],
    answers: { tenant: 'acme', housekeeping: true, alerts_email: 'ops@acme.example' },
    plxVersion: '0.1.0',
    root: before,
  });
  assert.match(read(join(dir, 'PLEXUS.md')), /^housekeeping: true$/m, 'born with both');
  assert.match(read(join(dir, 'PLEXUS.md')), /^alerts_email: ops@acme\.example$/m, 'born with both');
  assert.ok(existsSync(join(dir, '.github/workflows/housekeeping.yml')), 'born with the sweep');
  git(dir, 'checkout', '--quiet', '-B', 'main');
  commit(dir, 'born');
  withOrigin(dir, 'acme-operations');

  const fetchBefore: FetchVersion = async (_ctx, version) => {
    FETCHED.push(version);
    return { plxTemplate: PLX_TEMPLATE, templates: before };
  };
  const { result, error, out } = await runUpdate(
    { yes: true },
    { repo: dir, plxVersion: CURRENT, templates: templatesRoot(), fetch: fetchBefore, to: CURRENT },
  );
  assert.equal(error, undefined, out);
  assert.deepEqual(result?.failed, [], out);
  assert.deepEqual(result?.conflicted, [], out);
  assert.doesNotMatch(onVersion('acme-operations', CURRENT, 'PLEXUS.md'), /^(housekeeping|alerts_email):/m);
  assert.throws(
    () => onVersion('acme-operations', CURRENT, '.github/workflows/housekeeping.yml'),
    'the workflow is gone',
  );
  const message = git(remote('acme-operations'), 'log', '-1', '--format=%B', `plexus/${CURRENT}`);
  for (const key of ['housekeeping', 'alerts_email']) {
    assert.ok(has(out, `removed from PLEXUS.md, since no template asks or reads it at ${CURRENT}: ${key}`), out);
    assert.match(message, new RegExp(`^- PLEXUS\\.md: ${key}$`, 'm'), key);
    assert.match(pull('acme-operations', CURRENT, '.body'), new RegExp(`^- \`${key}\` from \`PLEXUS\\.md\`\\.$`, 'm'));
  }
  assert.match(
    git(remote('acme-operations'), 'show', '--name-status', '--format=', `plexus/${CURRENT}`),
    /^D\t\.github\/workflows\/housekeeping\.yml$/m,
    'the commit deletes the workflow',
  );
});

test('update: a repo that still tracks an answers file is refused, pointing to the crossover runbook', async () => {
  fixture('update-uncrossed', 'uncrossed');
  versionCut('0.2.0');
  const alone = await runUpdate({ yes: true }, { repo: join(WS, 'acme/web') });
  assert.match(alone.error ?? '', /still tracks a \.copier-answers\.yml/, alone.out);
  assert.match(alone.error ?? '', /crossover runbook/);
  const many = await runRecursive({ yes: true }, { dir: join(WS, 'acme') });
  assert.equal(many.error, undefined, many.out);
  assert.deepEqual(many.result?.failed, ['platform', 'web'], 'each repo refused, the run goes on');
  assert.deepEqual(FETCHED, []);
  assert.throws(() => onVersion('acme-web', '0.2.0', 'template-owned.txt'), 'nothing pushed');
});

test('update: a version whose templates cannot be fetched fails the run, and pushes nothing', async () => {
  fixture('update-unfetched');
  versionCut('0.2.0');
  FETCH_FAILS = true;
  const web = join(WS, 'acme/web');
  const { result, error, out } = await runUpdate({ yes: true }, { repo: web });
  assert.equal(error, undefined, out);
  assert.ok(has(out, '✗ FAILED — web: cannot take the templates of 0.2.0: npm error 404 Not Found'), out);
  assert.deepEqual(result?.failed, ['web']);
  assert.deepEqual(result?.pulls, []);
  assert.equal(result && isClean(result), false, 'never "no changes"');
  assert.throws(() => onVersion('acme-web', '0.2.0', 'template-owned.txt'), 'nothing pushed');
  assert.equal(git(web, 'worktree', 'list').split('\n').length, 1, 'worktree removed');
});

test('update: a repo takes the newest version itself, in a worktree, and leaves its checkout alone', async () => {
  fixture('update');
  versionCut('0.1.0');
  versionCut('0.2.0');
  const web = join(WS, 'acme/web');
  git(web, 'checkout', '--quiet', '-b', 'feature/x');
  put(join(web, 'notes.txt'), 'scratch\n');
  const { result, error, out } = await runUpdate({ yes: true }, { repo: web });
  assert.equal(error, undefined, out);
  assert.ok(has(out, '→ web: worktree of origin/develop'));
  assert.deepEqual(FETCHED, ['0.2.0'], "the version taken, fetched; the one the repo is on is the running plx's");
  assert.ok(
    !fakeLog().some((l) => has(l, 'mise install')),
    "no mise install: the tools are a checkout's, not a pull request's",
  );
  assert.match(onVersion('acme-web', '0.2.0', 'template-owned.txt'), /updated from 0\.2\.0/);
  assert.match(onVersion('acme-web', '0.2.0', 'apps/site/template-owned.txt'), /updated from 0\.2\.0/);
  assert.match(onVersion('acme-web', '0.2.0', 'PLEXUS.md'), /^version: 0\.2\.0$/m, 'the version moves with the files');
  assert.match(onVersion('acme-web', '0.2.0', '.github/workflows/ci.yml'), /pipeline\.yml@0\.1\.0/, 'refs left');
  assert.equal(git(remote('acme-web'), 'rev-list', '--count', 'develop..plexus/0.2.0'), '1', 'one commit');
  assert.equal(pull('acme-web', '0.2.0', '.base'), 'develop');
  assert.match(
    pull('acme-web', '0.2.0', '.body'),
    /Opened by `plx update`: 0\.2\.0, the oldest version not taken, was cut 59 days ago \(interval: 7 days; 1 newer version\)\./,
  );
  assert.equal(git(web, 'rev-parse', '--abbrev-ref', 'HEAD'), 'feature/x', 'checkout still on its branch');
  assert.match(read(join(web, 'template-owned.txt')), /^generated$/m, 'checkout not updated');
  assert.ok(existsSync(join(web, 'notes.txt')), 'local file kept');
  assert.equal(git(web, 'worktree', 'list').split('\n').length, 1, 'worktree removed');
  assert.deepEqual(result, {
    version: '0.2.0',
    preview: false,
    clean: ['web', 'web/apps/site'],
    conflicted: [],
    failed: [],
    skipped: [],
    resting: [],
    pulls: ['https://forge/acme-web/pull/1'],
    mergeable: ['https://forge/acme-web/pull/1'],
    opening: [],
  });

  // The next day: the branch is on origin, so nothing moves it.
  const again = await runUpdate({ yes: true }, { repo: web });
  assert.equal(again.error, undefined, again.out);
  assert.ok(
    has(again.out, 'web: plexus/0.2.0 is on origin (https://forge/acme-web/pull/1); no conflict marker remains'),
  );
  assert.deepEqual(FETCHED, ['0.2.0'], 'nothing fetched again');
  assert.deepEqual(again.result?.pulls, ['https://forge/acme-web/pull/1']);
  assert.deepEqual(
    again.result?.mergeable,
    ['https://forge/acme-web/pull/1'],
    'found on origin, no draft, and no marker in it',
  );
  assert.deepEqual(again.result?.clean, []);
});

test('update: a repo already at the version does nothing, and one without a release is told so', async () => {
  fixture('update-current');
  const plat = join(WS, 'acme/platform');
  const none = await runUpdate({ yes: true }, { repo: plat });
  assert.match(none.error ?? '', /no release of plexus-ms\/compendium found/);
  versionCut('0.1.0');
  const { result, error, out } = await runUpdate({ yes: true }, { repo: plat });
  assert.equal(error, undefined, out);
  assert.ok(has(out, '• platform: already at 0.1.0'));
  assert.deepEqual(FETCHED, []);
  assert.throws(() => onVersion('acme-platform', '0.1.0', 'template-owned.txt'), 'no branch pushed');
  assert.deepEqual(result?.pulls, []);
  const notConsumer = await runUpdate({ yes: true }, { repo: up('compendium') });
  assert.match(notConsumer.error ?? '', /not a repo generated from the templates/);
  const bad = await runUpdate({ yes: true }, { repo: plat, to: 'v1' });
  assert.match(bad.error ?? '', /'v1' is not plain semver/);
  const back = await runUpdate({ yes: true }, { repo: plat, to: '0.0.9' });
  assert.match(back.error ?? '', /platform is at 0\.1\.0, past 0\.0\.9/);
});

test('update: the dry run previews in the worktree and pushes nothing', async () => {
  fixture('update-dry');
  versionCut('0.2.0');
  const web = join(WS, 'acme/web');
  const { result, error, out } = await runUpdate({ dryRun: true, yes: true }, { repo: web });
  assert.equal(error, undefined, out);
  assert.ok(has(out, '[dry-run] clean template-owned.txt'), out);
  assert.ok(has(out, '[dry-run] clean apps/site/template-owned.txt'), 'the preview shows what each site would get');
  assert.ok(has(out, '(preview) web: would commit, push plexus/0.2.0 and open a pull request against develop'));
  assert.throws(() => onVersion('acme-web', '0.2.0', 'template-owned.txt'), 'nothing pushed');
  assert.ok(!fakeLog().some((l) => has(l, 'pr create')), 'no pull request');
  assert.equal(git(web, 'status', '--porcelain'), '', 'checkout clean');
  assert.equal(git(web, 'worktree', 'list').split('\n').length, 1, 'worktree removed');
  assert.deepEqual(result?.clean, ['web', 'web/apps/site']);
  assert.equal(result?.preview, true);
});

test('update: the dry run says a conflict would be committed with its markers, not that it was', async () => {
  fixture('update-dry-conflict');
  versionCut('0.2.0');
  const web = join(WS, 'acme/web');
  put(join(web, 'apps/site/template-owned.txt'), 'edited by hand\n');
  commit(web, 'an edit the template meets');
  git(web, 'push', '--quiet', 'origin', 'develop');
  const { result, error, out } = await runUpdate({ dryRun: true, yes: true }, { repo: web });
  assert.equal(error, undefined, out);
  assert.deepEqual(result?.conflicted, ['web/apps/site']);
  assert.ok(has(out, '✗ CONFLICTS at web/apps/site, to be committed with their markers'), out);
  assert.ok(!has(out, 'CONFLICTS at web/apps/site, committed'), 'nothing is committed in a dry run');
});

test('the preview reports a consumer without an origin, one whose origin cannot be asked and one that has not crossed over, and removes its scratch', async () => {
  fixture('dry-others');
  const tmp = join(WS, 'tmp');
  mkdirSync(tmp);
  const repoOf = (name: string, extra: (path: string) => void) => {
    const path = join(WS, 'acme', name);
    git(WS, 'init', '--quiet', path);
    put(join(path, 'PLEXUS.md'), marker('version: 0.1.0\ntemplates: [repo-operations]\n'));
    extra(path);
    commit(path, 'initial');
    return path;
  };
  repoOf('noorigin', () => {});
  repoOf('gone', (path) => git(path, 'remote', 'add', 'origin', join(WS, 'remotes', 'not-there.git')));
  const legacy = repoOf('legacy', (path) => {
    put(join(path, 'PLEXUS.md'), MARKER);
    put(join(path, '.copier-answers.yml'), '_commit: 0.1.0\n_src_path: gh:plexus-ms/template-repo-turbo\n');
  });
  withOrigin(legacy, 'acme-legacy');
  const outer = process.env.TMPDIR;
  process.env.TMPDIR = tmp;
  const { result, error, out } = await run({ dryRun: true, yes: true }).finally(() => {
    if (outer === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = outer;
  });
  assert.equal(error, undefined, out);
  assert.deepEqual(
    result?.skipped.map((s) => s.path),
    ['acme/gone', 'acme/noorigin'],
  );
  assert.ok(has(out, '⚠ acme/noorigin: no origin remote — not previewed'), out);
  assert.ok(
    has(out, '⚠ acme/gone: origin did not answer') && has(out, '— not previewed'),
    'an origin that cannot be asked leaves no default branch to clone',
  );
  assert.deepEqual(result?.failed, ['acme/legacy']);
  assert.ok(has(out, 'acme/legacy: ') && has(out, 'still tracks a .copier-answers.yml'), out);
  assert.deepEqual(result?.clean, ['acme/platform', 'acme/web', 'acme/web/apps/site'], 'the others are previewed');
  assert.ok(has(out, join(tmp, 'plx-preview')), 'the scratch is made where TMPDIR says, on every system');
  assert.deepEqual(readdirSync(tmp), [], 'the scratch is removed');
});

test("update: after a recursive run opened the version's pull request, the repo's own run finds it", async () => {
  fixture('update-after-recursive');
  versionCut('0.2.0');
  const recursive = await runRecursive({ yes: true });
  assert.equal(recursive.error, undefined, recursive.out);
  const before = FETCHED.length;
  const { result, error, out } = await runUpdate({ yes: true }, { repo: join(WS, 'acme/platform') });
  assert.equal(error, undefined, out);
  assert.ok(has(out, 'platform: plexus/0.2.0 is on origin (https://forge/acme-platform/pull/1)'), out);
  assert.equal(FETCHED.length, before, 'nothing rendered again');
  assert.deepEqual(result?.pulls, ['https://forge/acme-platform/pull/1']);
  assert.deepEqual(result?.failed, []);
});

test('update: a conflict is committed with its markers, the pull request opened, the exit nonzero', async () => {
  fixture('update-conflict');
  versionCut('0.2.0');
  const web = join(WS, 'acme/web');
  put(join(web, 'apps/site/template-owned.txt'), 'edited by hand\n');
  commit(web, 'an edit the template meets');
  git(web, 'push', '--quiet', 'origin', 'develop');
  const { result, error, out } = await runUpdate({ yes: true }, { repo: web });
  assert.equal(error, undefined, out);
  assert.deepEqual(result?.conflicted, ['web/apps/site']);
  assert.deepEqual(result?.clean, ['web']);
  assert.match(onVersion('acme-web', '0.2.0', 'apps/site/template-owned.txt'), /^<<<<<<< /m);
  assert.match(pull('acme-web', '0.2.0', '.body'), /^- Conflicts at `apps\/site`/m);
  assert.equal(pull('acme-web', '0.2.0', '.draft'), 'true');
});

test('update: a pull request that needs a hand is a draft; later runs follow its markers, never its body, and never move it', async () => {
  fixture('update-hand');
  versionCut('0.2.0');
  const web = join(WS, 'acme/web');
  put(join(web, 'apps/site/template-owned.txt'), 'edited by hand\n');
  commit(web, 'an edit the template meets');
  git(web, 'push', '--quiet', 'origin', 'develop');
  process.env.FAKE_PNPM_FAIL = '1';
  const first = await runUpdate({ yes: true }, { repo: web });
  delete process.env.FAKE_PNPM_FAIL;
  assert.equal(first.error, undefined, first.out);
  const url = 'https://forge/acme-web/pull/1';
  assert.ok(has(first.out, `web: draft pull request opened: ${url}`), first.out);
  assert.equal(pull('acme-web', '0.2.0', '.draft'), 'true', 'opened as a draft');
  const body = pull('acme-web', '0.2.0', '.body');
  assert.match(body, /^\*\*Needs a hand\.\*\*/, 'the body opens with what needs a hand');
  assert.match(body, /^- Files that hold conflict markers: `apps\/site\/template-owned\.txt`\.$/m);
  assert.match(body, /^- The lockfile did not refresh: run `pnpm install` after resolving/m);
  assert.deepEqual(first.result?.conflicted, ['web/apps/site']);
  assert.deepEqual(first.result?.failed, ['web/pnpm-lock.yaml']);
  assert.deepEqual(first.result?.mergeable, []);
  const tip = git(remote('acme-web'), 'rev-parse', 'plexus/0.2.0');

  // Somebody edits the body to say it is clean: nothing follows from it.
  writeFileSync(join(FORGE(), 'acme-web', 'pr-plexus-0.2.0.body'), 'Nothing needs a hand: every site merged clean.');
  const second = await runUpdate({ yes: true }, { repo: web });
  assert.equal(second.error, undefined, second.out);
  assert.ok(
    has(second.out, `web: plexus/0.2.0 is on origin (${url}); 1 file still holds conflict markers`),
    second.out,
  );
  assert.equal(pull('acme-web', '0.2.0', '.draft'), 'true', 'still a draft');
  assert.match(
    pull('acme-web', '0.2.0', '.body'),
    /^- Files that hold conflict markers: `apps\/site\/template-owned\.txt`\.$/m,
  );
  assert.doesNotMatch(pull('acme-web', '0.2.0', '.body'), /pnpm install/, 'the lockfile is not checked again');
  assert.deepEqual(second.result?.conflicted, ['web/apps/site/template-owned.txt'], 'still needs a human');
  assert.deepEqual(second.result?.mergeable, []);
  assert.equal(git(remote('acme-web'), 'rev-parse', 'plexus/0.2.0'), tip, 'the branch is where it was');
  assert.deepEqual(FETCHED, ['0.2.0'], 'nothing rendered again');

  // Somebody resolves the conflict on the branch.
  const human = join(WS, 'human');
  git(WS, 'clone', '--quiet', '--branch', 'plexus/0.2.0', remote('acme-web'), human);
  put(join(human, 'apps/site/template-owned.txt'), 'resolved\n');
  commit(human, 'resolve');
  git(human, 'push', '--quiet', 'origin', 'plexus/0.2.0');
  const resolved = git(remote('acme-web'), 'rev-parse', 'plexus/0.2.0');
  const refs = git(web, 'for-each-ref');
  const preview = await runUpdate({ dryRun: true, yes: true }, { repo: web });
  assert.equal(preview.error, undefined, preview.out);
  assert.equal(git(web, 'for-each-ref'), refs, "a dry run writes no ref in the repo's checkout");
  assert.ok(has(preview.out, 'no conflict marker remains'), 'it read the resolved branch all the same');
  assert.equal(pull('acme-web', '0.2.0', '.draft'), 'true', 'a dry run changes nothing');
  assert.deepEqual(preview.result?.mergeable, [], 'still a draft, so not ready to merge');
  const third = await runUpdate({ yes: true }, { repo: web });
  assert.equal(third.error, undefined, third.out);
  assert.ok(
    has(
      third.out,
      `web: plexus/0.2.0 is on origin (${url}); no conflict marker remains, and every site is at 0.2.0 — ready for review`,
    ),
    third.out,
  );
  assert.equal(pull('acme-web', '0.2.0', '.draft'), 'false', 'marked ready');
  assert.match(pull('acme-web', '0.2.0', '.body'), /^Ready for review: no tracked file holds a conflict marker/);
  assert.doesNotMatch(pull('acme-web', '0.2.0', '.body'), /merged clean/, 'a later run only says what it checked');
  assert.ok(fakeLog().some((l) => l === `gh[acme-web] pr ready ${url}`));
  assert.deepEqual(third.result?.conflicted, []);
  assert.deepEqual(third.result?.mergeable, [url]);
  assert.equal(git(remote('acme-web'), 'rev-parse', 'plexus/0.2.0'), resolved, "the human's commit, untouched");

  // A bad merge brings markers back: a draft again.
  put(join(human, 'template-owned.txt'), `x\n${'>'.repeat(7)} theirs\n`);
  commit(human, 'oops');
  git(human, 'push', '--quiet', 'origin', 'plexus/0.2.0');
  const fourth = await runUpdate({ yes: true }, { repo: web });
  assert.equal(fourth.error, undefined, fourth.out);
  assert.ok(has(fourth.out, '1 file still holds conflict markers — a draft again'), fourth.out);
  assert.equal(pull('acme-web', '0.2.0', '.draft'), 'true');
  assert.ok(fakeLog().some((l) => l === `gh[acme-web] pr ready ${url} --undo`));
  assert.deepEqual(fourth.result?.conflicted, ['web/template-owned.txt']);
});

test('update: where the forge refuses a draft the pull request is an ordinary one, and needs a human all the same', async () => {
  fixture('update-plain-forge');
  versionCut('0.2.0');
  const web = join(WS, 'acme/web');
  const url = 'https://forge/acme-web/pull/1';
  put(join(web, 'apps/site/template-owned.txt'), 'edited by hand\n');
  commit(web, 'an edit the template meets');
  git(web, 'push', '--quiet', 'origin', 'develop');
  process.env.FAKE_GH_NO_DRAFTS = '1';
  const first = await runUpdate({ yes: true }, { repo: web });
  assert.equal(first.error, undefined, first.out);
  const creates = fakeLog().filter((l) => has(l, 'gh[acme-web] pr create'));
  assert.equal(creates.length, 2, 'a draft asked for, then an ordinary one');
  assert.ok(has(creates[0] ?? '', '--draft') && !has(creates[1] ?? '', '--draft'));
  assert.equal(
    first.out.split('\n').filter((l) => has(l, 'web: the pull request is no draft: the forge refused one')).length,
    1,
    first.out,
  );
  assert.ok(has(first.out, `web: pull request opened: ${url}`), first.out);
  assert.equal(pull('acme-web', '0.2.0', '.draft'), 'false', 'an ordinary pull request');
  assert.match(pull('acme-web', '0.2.0', '.body'), /^\*\*Needs a hand\.\*\*/, 'with the body a draft would have');
  assert.deepEqual(first.result?.conflicted, ['web/apps/site'], 'it needs a human, as a draft would');
  assert.deepEqual(first.result?.mergeable, []);
  assert.deepEqual(first.result?.failed, []);
  assert.equal(first.result && isClean(first.result), false, 'so the run exits nonzero');

  // A later run that finds markers tries for a draft; the refusal is one line, no failure of its own.
  writeFileSync(join(FORGE(), 'acme-web', 'pr-plexus-0.2.0.body'), 'edited');
  const second = await runUpdate({ yes: true }, { repo: web });
  assert.equal(second.error, undefined, second.out);
  assert.ok(
    fakeLog().some((l) => l === `gh[acme-web] pr ready ${url} --undo`),
    'a draft is asked for',
  );
  assert.ok(
    has(
      second.out,
      `• web: plexus/0.2.0 is on origin (${url}); 1 file still holds conflict markers — no draft: the forge refused one`,
    ),
    second.out,
  );
  assert.doesNotMatch(second.out, /a draft again/, 'one true thing said');
  assert.match(pull('acme-web', '0.2.0', '.body'), /^\*\*Needs a hand\.\*\*/, 'the body is rewritten all the same');
  assert.deepEqual(second.result?.failed, [], 'the refusal is no failure');
  assert.deepEqual(second.result?.conflicted, ['web/apps/site/template-owned.txt'], 'the markers keep it nonzero');

  // Resolved: already ready, so nothing is marked and nothing odd is said.
  const human = join(WS, 'human');
  git(WS, 'clone', '--quiet', '--branch', 'plexus/0.2.0', remote('acme-web'), human);
  put(join(human, 'apps/site/template-owned.txt'), 'resolved\n');
  commit(human, 'resolve');
  git(human, 'push', '--quiet', 'origin', 'plexus/0.2.0');
  const readies = fakeLog().filter((l) => has(l, 'pr ready')).length;
  const third = await runUpdate({ yes: true }, { repo: web });
  delete process.env.FAKE_GH_NO_DRAFTS;
  assert.equal(third.error, undefined, third.out);
  assert.equal(fakeLog().filter((l) => has(l, 'pr ready')).length, readies, 'a ready one is not marked again');
  assert.doesNotMatch(third.out, /draft|refused|FAILED/, third.out);
  assert.deepEqual(third.result?.mergeable, [url]);
  assert.equal(third.result && isClean(third.result), true);
});

test('update: a pull request is ready only once the root marker on its branch names the version', async () => {
  fixture('update-behind');
  versionCut('0.2.0');
  const web = join(WS, 'acme/web');
  put(join(web, 'pnpm-lock.yaml'), 'lockfileVersion: 9\n');
  commit(web, 'lockfile');
  git(web, 'push', '--quiet', 'origin', 'develop');
  const url = 'https://forge/acme-web/pull/1';
  const first = await runUpdate({ yes: true }, { repo: web });
  assert.equal(first.error, undefined, first.out);
  assert.equal(pull('acme-web', '0.2.0', '.draft'), 'false');

  // Somebody sets the version back on the branch.
  const human = join(WS, 'human');
  git(WS, 'clone', '--quiet', '--branch', 'plexus/0.2.0', remote('acme-web'), human);
  put(join(human, 'PLEXUS.md'), marker('version: 0.1.0\ntemplates: [repo-turbo]\nlint: strict\n'));
  commit(human, 'the version back');
  git(human, 'push', '--quiet', 'origin', 'plexus/0.2.0');
  const second = await runUpdate({ yes: true }, { repo: web });
  assert.equal(second.error, undefined, second.out);
  assert.ok(
    has(second.out, `web: plexus/0.2.0 is on origin (${url}); the root marker does not name 0.2.0 — a draft again`),
    second.out,
  );
  assert.equal(pull('acme-web', '0.2.0', '.draft'), 'true', 'no conflict marker, but the version not named: a draft');
  const body = pull('acme-web', '0.2.0', '.body');
  assert.match(
    body,
    /^- The root `PLEXUS\.md` does not name version 0\.2\.0, which `plx update` writes with the templates: restore it, or delete this branch and run `plx update --to 0\.2\.0` again\.$/m,
  );
  assert.match(body, /^- Run `pnpm install` once resolved, and commit the lockfile\.$/m, 'not ready, and a lockfile');
  assert.deepEqual(second.result?.failed, ['web (not at 0.2.0)'], 'the run needs a human');
  assert.deepEqual(second.result?.mergeable, []);

  // Restored on the branch.
  put(join(human, 'PLEXUS.md'), marker('version: 0.2.0\ntemplates: [repo-turbo]\nlint: strict\n'));
  commit(human, 'the version restored');
  git(human, 'push', '--quiet', 'origin', 'plexus/0.2.0');
  const third = await runUpdate({ yes: true }, { repo: web });
  assert.equal(third.error, undefined, third.out);
  assert.ok(has(third.out, 'no conflict marker remains, and every site is at 0.2.0 — ready for review'), third.out);
  assert.equal(pull('acme-web', '0.2.0', '.draft'), 'false', 'marked ready');
  assert.match(pull('acme-web', '0.2.0', '.body'), /^Ready for review: /);
  assert.match(
    pull('acme-web', '0.2.0', '.body'),
    /^- Run `pnpm install`, and commit the lockfile if it changes\.$/m,
    "ready, with a human's commit beyond plx's",
  );
  assert.deepEqual(third.result?.mergeable, [url]);
  assert.equal(third.result && isClean(third.result), true);
});

test("update: plx's pull request is one commit; a later run asks for no lockfile on it", async () => {
  fixture('update-one-commit');
  versionCut('0.2.0');
  const web = join(WS, 'acme/web');
  put(join(web, 'pnpm-lock.yaml'), 'lockfileVersion: 9\n');
  commit(web, 'lockfile');
  git(web, 'push', '--quiet', 'origin', 'develop');
  const first = await runUpdate({ yes: true }, { repo: web });
  assert.equal(first.error, undefined, first.out);
  assert.equal(git(remote('acme-web'), 'rev-list', '--count', 'develop..plexus/0.2.0'), '1', 'one commit');
  assert.equal(pull('acme-web', '0.2.0', '.draft'), 'false');

  const second = await runUpdate({ yes: true }, { repo: web });
  assert.equal(second.error, undefined, second.out);
  assert.match(pull('acme-web', '0.2.0', '.body'), /^Ready for review: /);
  assert.doesNotMatch(pull('acme-web', '0.2.0', '.body'), /pnpm install/, 'ready, and nobody but plx committed');
  assert.ok(!fakeLog().some((l) => has(l, 'pr ready')), 'ready already');
  assert.deepEqual(second.result?.mergeable, ['https://forge/acme-web/pull/1']);
});

test("update: in CI's shallow checkout a later run fetches the tip alone and asks the forge how far ahead it is", async () => {
  fixture('update-shallow');
  versionCut('0.2.0');
  const web = join(WS, 'acme/web');
  put(join(web, 'pnpm-lock.yaml'), 'lockfileVersion: 9\n');
  commit(web, 'lockfile');
  git(web, 'push', '--quiet', 'origin', 'develop');
  const first = await runUpdate({ yes: true }, { repo: web });
  assert.equal(first.error, undefined, first.out);
  const url = 'https://forge/acme-web/pull/1';
  const tip = git(remote('acme-web'), 'rev-parse', 'plexus/0.2.0');

  // The branch the version lands on moves on, and CI checks it out at depth 1, that branch alone.
  put(join(web, 'README.md'), 'later\n');
  commit(web, 'develop moves on');
  git(web, 'push', '--quiet', 'origin', 'develop');
  const ci = join(WS, 'ci/web');
  git(
    WS,
    'clone',
    '--quiet',
    '--depth',
    '1',
    '--single-branch',
    '--branch',
    'develop',
    `file://${remote('acme-web')}`,
    ci,
  );
  const later = await runUpdate({ yes: true }, { repo: ci, name: 'web' });
  assert.equal(later.error, undefined, later.out);
  assert.match(pull('acme-web', '0.2.0', '.body'), /^Ready for review: /);
  assert.doesNotMatch(pull('acme-web', '0.2.0', '.body'), /pnpm install/, 'one commit ahead, as the forge counts');
  assert.ok(
    fakeLog().some((l) => has(l, `compare/develop...${tip}`)),
    'the count is asked of the forge',
  );
  assert.deepEqual(later.result?.mergeable, [url]);
  assert.equal(git(ci, 'rev-list', '--count', tip), '1', "the tip alone, not the branch's history");
  assert.equal(git(ci, 'for-each-ref', '--format=%(refname)'), 'refs/heads/develop\nrefs/remotes/origin/develop');

  // In a full clone the same run makes nothing shallow.
  const again = await runUpdate({ yes: true }, { repo: web });
  assert.equal(again.error, undefined, again.out);
  assert.equal(git(web, 'rev-parse', '--is-shallow-repository'), 'false');
});

test("update: the opening run updates the sites origin's branch holds, not the checkout's", async () => {
  fixture('update-origin-sites');
  versionCut('0.2.0');
  const web = join(WS, 'acme/web');
  // An app on origin's develop that the checkout has not pulled yet.
  const other = join(WS, 'other');
  git(WS, 'clone', '--quiet', '--branch', 'develop', remote('acme-web'), other);
  put(join(other, 'apps/blog/PLEXUS.md'), marker('templates: [app-nextjs]\n'));
  put(join(other, 'apps/blog/template-owned.txt'), 'generated\n');
  put(join(other, 'apps/blog/notes.txt'), notes('0.1.0'));
  commit(other, 'blog');
  git(other, 'push', '--quiet', 'origin', 'develop');
  const first = await runUpdate({ yes: true }, { repo: web });
  assert.equal(first.error, undefined, first.out);
  assert.match(onVersion('acme-web', '0.2.0', 'apps/blog/template-owned.txt'), /^updated from 0\.2\.0$/);
  assert.match(pull('acme-web', '0.2.0', '.body'), /the templates at the root, `apps\/blog`, `apps\/site`/);
  assert.equal(pull('acme-web', '0.2.0', '.draft'), 'false');
  assert.deepEqual(first.result?.clean, ['web', 'web/apps/blog', 'web/apps/site']);

  const later = await runUpdate({ yes: true }, { repo: web });
  assert.equal(later.error, undefined, later.out);
  assert.ok(has(later.out, 'no conflict marker remains, and every site is at 0.2.0'), later.out);
  assert.deepEqual(later.result?.failed, [], 'nothing behind a day later');
  assert.deepEqual(later.result?.mergeable, ['https://forge/acme-web/pull/1']);
});

test('update: a later run opening the missing pull request makes it a draft while the root marker does not name the version', async () => {
  fixture('update-late-behind');
  versionCut('0.2.0');
  const web = join(WS, 'acme/web');
  process.env.FAKE_GH_PR_CREATE_FAIL = '1';
  const first = await runUpdate({ yes: true }, { repo: web });
  delete process.env.FAKE_GH_PR_CREATE_FAIL;
  assert.equal(first.error, undefined, first.out);
  assert.throws(() => pull('acme-web', '0.2.0'), 'no pull request');
  const human = join(WS, 'human');
  git(WS, 'clone', '--quiet', '--branch', 'plexus/0.2.0', remote('acme-web'), human);
  put(join(human, 'PLEXUS.md'), marker('version: 0.1.0\ntemplates: [repo-turbo]\nlint: strict\n'));
  commit(human, 'the version back');
  git(human, 'push', '--quiet', 'origin', 'plexus/0.2.0');
  const second = await runUpdate({ yes: true }, { repo: web });
  assert.equal(second.error, undefined, second.out);
  assert.ok(has(second.out, 'web: plexus/0.2.0 is on origin with no pull request — opening it as a draft'), second.out);
  assert.equal(pull('acme-web', '0.2.0', '.draft'), 'true', 'no conflict marker, but the version not named: a draft');
  assert.deepEqual(second.result?.failed, ['web (not at 0.2.0)']);
  assert.deepEqual(second.result?.mergeable, []);
});

test('update: a marker that lists no templates is no site; a root marker that cannot be read is not at the version', async () => {
  fixture('update-marker-kinds');
  versionCut('0.2.0');
  const web = join(WS, 'acme/web');
  put(join(web, 'tools/gen/PLEXUS.md'), marker(''));
  put(join(web, 'tools/gen/README.md'), 'x\n');
  commit(web, 'a directory with a marker of its own and no templates');
  git(web, 'push', '--quiet', 'origin', 'develop');
  const first = await runUpdate({ yes: true }, { repo: web });
  assert.equal(first.error, undefined, first.out);
  assert.deepEqual(first.result?.clean, ['web', 'web/apps/site'], 'the marker without templates renders nothing');
  const later = await runUpdate({ yes: true }, { repo: web });
  assert.equal(later.error, undefined, later.out);
  assert.ok(has(later.out, 'every site is at 0.2.0'), later.out);
  assert.deepEqual(later.result?.mergeable, ['https://forge/acme-web/pull/1']);

  // Somebody breaks the root marker: no conflict marker in it, but no version can be read.
  const human = join(WS, 'human');
  git(WS, 'clone', '--quiet', '--branch', 'plexus/0.2.0', remote('acme-web'), human);
  put(join(human, 'PLEXUS.md'), '---\nversion: [\n---\n');
  commit(human, 'oops');
  git(human, 'push', '--quiet', 'origin', 'plexus/0.2.0');
  const broken = await runUpdate({ yes: true }, { repo: web });
  assert.equal(broken.error, undefined, broken.out);
  assert.equal(pull('acme-web', '0.2.0', '.draft'), 'true', 'a draft again');
  assert.deepEqual(broken.result?.failed, ['web (not at 0.2.0)']);
});

test('update: a pending minor rests inside the interval; past it the newest is taken, the versions skipped in one pull', async () => {
  fixture('update-rest');
  versionCut('0.1.0', '2026-01-01');
  versionCut('0.2.0', '2026-02-25');
  versionCut('0.3.0', '2026-02-27');
  const web = join(WS, 'acme/web');
  const rest = await runUpdate({ yes: true }, { repo: web });
  assert.equal(rest.error, undefined, rest.out);
  assert.ok(
    has(
      rest.out,
      '• web: rests — 2 newer versions, the oldest (0.2.0) cut 4 days ago; the interval is 7 days (plx update --now takes 0.3.0)',
    ),
    rest.out,
  );
  assert.deepEqual(FETCHED, [], 'nothing fetched');
  assert.equal(git(web, 'worktree', 'list').split('\n').length, 1, 'no worktree made');
  assert.ok(!fakeLog().some((l) => has(l, 'pr create')), 'no pull request');
  assert.deepEqual(rest.result?.resting, [
    { path: 'web', reason: '2 newer versions, the oldest (0.2.0) cut 4 days ago; the interval is 7 days' },
  ]);
  assert.deepEqual(rest.result?.pulls, []);

  // Three days on, the oldest version not taken is a week old: the newest is taken, over the one between.
  const due = await runUpdate({ yes: true }, { repo: web, today: '2026-03-04' });
  assert.equal(due.error, undefined, due.out);
  assert.ok(has(due.out, '• web: takes 0.3.0 — 0.2.0, the oldest version not taken, was cut 7 days ago'), due.out);
  assert.match(onVersion('acme-web', '0.3.0', 'template-owned.txt'), /updated from 0\.3\.0/);
  assert.throws(() => onVersion('acme-web', '0.2.0', 'template-owned.txt'), 'the version between is jumped');
  assert.equal(git(remote('acme-web'), 'rev-list', '--count', 'develop..plexus/0.3.0'), '1', 'one commit');
  assert.match(pull('acme-web', '0.3.0', '.body'), /interval: 7 days; 2 newer versions/);
  assert.deepEqual(due.result?.resting, []);
});

test('update: a version branch on origin with no pull request gets one from a later run; a closed one stays closed', async () => {
  fixture('update-dead-end');
  versionCut('0.2.0');
  const web = join(WS, 'acme/web');
  put(join(web, 'PLEXUS.md'), marker('version: 0.1.0\ntemplates: [repo-turbo]\npr_reviewers: erin\n'));
  put(join(web, 'apps/site/template-owned.txt'), 'edited by hand\n');
  commit(web, 'an edit the template meets');
  git(web, 'push', '--quiet', 'origin', 'develop');
  process.env.FAKE_GH_PR_CREATE_FAIL = '1';
  const first = await runUpdate({ yes: true }, { repo: web });
  delete process.env.FAKE_GH_PR_CREATE_FAIL;
  assert.equal(first.error, undefined, first.out);
  assert.ok(
    has(
      first.out,
      '✗ FAILED — pull request: as a draft: fake gh: pr create failed on purpose; as an ordinary one: fake gh: pr create failed on purpose',
    ),
    first.out,
  );
  assert.ok(first.result?.failed.includes('web'), 'the run needs a human');
  assert.throws(() => pull('acme-web', '0.2.0'), 'no pull request');
  const tip = git(remote('acme-web'), 'rev-parse', 'plexus/0.2.0');

  // A dry run previews the pull request it would open, like any other.
  const preview = await runUpdate({ yes: true, dryRun: true }, { repo: web });
  assert.equal(preview.error, undefined, preview.out);
  assert.ok(has(preview.out, '(preview) web: would open a pull request of plexus/0.2.0 against develop'), preview.out);
  assert.deepEqual(preview.result?.opening, ['web plexus/0.2.0']);
  assert.throws(() => pull('acme-web', '0.2.0'), 'nothing opened');

  const second = await runUpdate({ yes: true }, { repo: web });
  assert.equal(second.error, undefined, second.out);
  assert.ok(has(second.out, 'web: plexus/0.2.0 is on origin with no pull request — opening it as a draft'), second.out);
  assert.equal(pull('acme-web', '0.2.0'), 'https://forge/acme-web/pull/1');
  assert.equal(pull('acme-web', '0.2.0', '.draft'), 'true', 'a draft, by the detector');
  assert.match(
    pull('acme-web', '0.2.0', '.body'),
    /^- Files that hold conflict markers: `apps\/site\/template-owned\.txt`\.$/m,
  );
  assert.match(pull('acme-web', '0.2.0', '.body'), /a later run found the branch on origin with no pull request/);
  assert.equal(
    pull('acme-web', '0.2.0', '.reviewers'),
    'erin',
    "with the review request, from the branch's root marker",
  );
  assert.deepEqual(second.result?.pulls, ['https://forge/acme-web/pull/1']);
  assert.deepEqual(second.result?.conflicted, ['web/apps/site/template-owned.txt']);
  assert.equal(git(remote('acme-web'), 'rev-parse', 'plexus/0.2.0'), tip, 'the branch is where it was');

  // A human closes it: that is their decision, and it stays closed.
  writeFileSync(join(FORGE(), 'acme-web', 'pr-plexus-0.2.0.state'), 'CLOSED\n');
  const third = await runUpdate({ yes: true }, { repo: web });
  assert.equal(third.error, undefined, third.out);
  assert.ok(has(third.out, 'its pull request closed (https://forge/acme-web/pull/1) — nothing to do'), third.out);
  const webCreates = () => fakeLog().filter((l) => has(l, 'gh[acme-web] pr create')).length;
  assert.equal(webCreates(), 3, 'not opened again: the first run asked twice, the second once');
  assert.deepEqual(third.result?.pulls, []);
  assert.deepEqual(third.result?.failed, []);

  // A forge that cannot be asked is a failure, never "no pull request".
  process.env.FAKE_GH_PR_LIST_FAIL = '1';
  const unasked = await runUpdate({ yes: true }, { repo: web });
  const many = await runRecursive({ yes: true }, { dir: join(WS, 'acme'), to: '0.2.0' });
  delete process.env.FAKE_GH_PR_LIST_FAIL;
  assert.match(unasked.error ?? '', /fake gh: HTTP 502 on purpose|gh pr list/, unasked.out);
  assert.ok(many.result?.failed.includes('web'), many.out);
  assert.equal(webCreates(), 3, 'nothing opened on a failed list');
  assert.ok(many.result?.failed.includes('platform'), 'the repo that opened one could not list it, and says so');
});

test("update: a closed pull request of an earlier branch of the same name is not the branch's; nor is a fork's", async () => {
  fixture('update-redo');
  versionCut('0.2.0');
  const web = join(WS, 'acme/web');
  const first = await runUpdate({ yes: true }, { repo: web });
  assert.equal(first.error, undefined, first.out);
  assert.equal(pull('acme-web', '0.2.0'), 'https://forge/acme-web/pull/1');

  // A human closes it and deletes the branch, to pull the version again; opening the new one fails.
  writeFileSync(join(FORGE(), 'acme-web', 'pr-plexus-0.2.0.state'), 'CLOSED\n');
  git(remote('acme-web'), 'branch', '--quiet', '-D', 'plexus/0.2.0');
  put(join(web, 'README.md'), 'later\n');
  commit(web, 'develop moves on');
  git(web, 'push', '--quiet', 'origin', 'develop');
  process.env.FAKE_GH_PR_CREATE_FAIL = '1';
  const redo = await runUpdate({ yes: true }, { repo: web });
  delete process.env.FAKE_GH_PR_CREATE_FAIL;
  assert.equal(redo.error, undefined, redo.out);
  assert.ok(redo.result?.failed.includes('web'), redo.out);

  // The next run finds the branch with the old pull request closed at another tip, and a fork's open one.
  process.env.FAKE_GH_FORK_PR = '1';
  const late = await runUpdate({ yes: true }, { repo: web });
  delete process.env.FAKE_GH_FORK_PR;
  assert.equal(late.error, undefined, late.out);
  assert.doesNotMatch(late.out, /its pull request closed/, late.out);
  assert.ok(has(late.out, 'web: plexus/0.2.0 is on origin with no pull request — opening it'), late.out);
  assert.equal(pull('acme-web', '0.2.0'), 'https://forge/acme-web/pull/2', 'a new pull request');
  assert.deepEqual(late.result?.pulls, ['https://forge/acme-web/pull/2']);
  assert.ok(!fakeLog().some((l) => has(l, 'fork/pull/99')), "the fork's is left alone");
});

test('update: the review is asked of the users pr_reviewers names, or --reviewer instead, once, draft or not', async () => {
  fixture('update-reviewers');
  versionCut('0.2.0');
  const plat = join(WS, 'acme/platform');
  put(join(plat, 'PLEXUS.md'), marker('version: 0.1.0\ntemplates: [repo-operations]\npr_reviewers: alice, bob\n'));
  commit(plat, 'reviewers');
  git(plat, 'push', '--quiet', 'origin', 'main');
  const requests = () => fakeLog().filter((l) => has(l, '/requested_reviewers'));

  const answered = await runUpdate({ yes: true }, { repo: plat });
  assert.equal(answered.error, undefined, answered.out);
  assert.equal(pull('acme-platform', '0.2.0', '.reviewers'), 'alice\nbob', 'the answer names them');
  assert.equal(requests().length, 1);
  assert.ok(requests()[0]?.includes('api repos/{owner}/{repo}/pulls/1/requested_reviewers --method POST'));

  // A later run, which marks nothing ready here, asks nobody again; nor would marking it ready.
  await runUpdate({ yes: true }, { repo: plat });
  assert.equal(requests().length, 1, 'requested once');

  // --reviewer overrides the answer, on a draft as on any other; a recursive run passes it through.
  const web = join(WS, 'acme/web');
  put(join(web, 'apps/site/template-owned.txt'), 'edited by hand\n');
  commit(web, 'an edit the template meets');
  git(web, 'push', '--quiet', 'origin', 'develop');
  const asked = await runRecursive({ yes: true }, { dir: join(WS, 'acme'), reviewers: ['carol'] });
  assert.equal(asked.error, undefined, asked.out);
  assert.equal(pull('acme-web', '0.2.0', '.draft'), 'true');
  assert.equal(pull('acme-web', '0.2.0', '.reviewers'), 'carol', 'requested on the draft');
  assert.equal(requests().length, 2, 'the platform repo, found on origin, is not asked again');

  // An answer that names a team is read only when a pull request is opened.
  const bad = join(WS, 'acme/platform');
  put(join(bad, 'PLEXUS.md'), marker('version: 0.1.0\ntemplates: [repo-operations]\npr_reviewers: acme/ops\n'));
  commit(bad, 'a team');
  git(bad, 'push', '--quiet', 'origin', 'main');
  const found = await runUpdate({ yes: true }, { repo: bad, to: '0.2.0' });
  assert.equal(found.error, undefined, found.out);
  assert.deepEqual(found.result?.failed, [], 'a run that finds the branch on origin opens nothing and reads nothing');
  // Once on 0.2.0, with 0.3.0 cut the day before: it rests, then is asked.
  put(join(bad, 'PLEXUS.md'), marker('version: 0.2.0\ntemplates: [repo-operations]\npr_reviewers: acme/ops\n'));
  put(join(bad, 'mise.toml'), miseToml('0.2.0'));
  put(join(bad, 'template-owned.txt'), `${owned('0.2.0')}\n`);
  put(join(bad, 'notes.txt'), notes('0.2.0'));
  commit(bad, 'Plexus 0.2.0');
  git(bad, 'push', '--quiet', 'origin', 'main');
  versionCut('0.3.0', '2026-02-28');
  const rests = await runUpdate({ yes: true }, { repo: bad });
  assert.equal(rests.error, undefined, rests.out);
  assert.equal(rests.result?.resting.length, 1, 'a run that rests passes');
  const opened = await runUpdate({ yes: true }, { repo: bad, now: true });
  assert.equal(opened.error, undefined, opened.out);
  assert.ok(
    has(opened.out, 'platform: no review requested: the answer pr_reviewers names `acme/ops`, a team'),
    opened.out,
  );
  assert.equal(pull('acme-platform', '0.3.0'), 'https://forge/acme-platform/pull/2', 'opened all the same');
  assert.deepEqual(opened.result?.failed, ['platform (review request)'], 'and the run needs a human');
});

test("update: the pull request's author is left out of the review request, and the run says so", async () => {
  fixture('update-review-author');
  versionCut('0.2.0');
  process.env.FAKE_GH_USER = 'alice';
  const { result, error, out } = await runUpdate(
    { yes: true },
    { repo: join(WS, 'acme/platform'), reviewers: ['Alice', 'bob'] },
  );
  const alone = await runUpdate({ yes: true }, { repo: join(WS, 'acme/web'), reviewers: ['alice'] });
  delete process.env.FAKE_GH_USER;
  assert.equal(error, undefined, out);
  assert.ok(has(out, '• platform: alice opened the pull request and is not asked to review it'), out);
  assert.equal(pull('acme-platform', '0.2.0', '.reviewers'), 'bob');
  assert.deepEqual(result?.failed, []);
  assert.equal(alone.error, undefined, alone.out);
  assert.throws(() => pull('acme-web', '0.2.0', '.reviewers'), 'nobody left to ask, no request');
  assert.ok(!fakeLog().some((l) => has(l, 'gh[acme-web] api') && has(l, 'requested_reviewers')));
});

test('update: a refused review request leaves the pull request open and the run nonzero', async () => {
  fixture('update-review-refused');
  versionCut('0.2.0');
  process.env.FAKE_GH_REVIEW_FAIL = '1';
  const { result, error, out } = await runUpdate(
    { yes: true },
    { repo: join(WS, 'acme/platform'), reviewers: ['dave'] },
  );
  delete process.env.FAKE_GH_REVIEW_FAIL;
  assert.equal(error, undefined, out);
  assert.ok(has(out, '✗ FAILED — platform: review request from dave: fake gh: a reviewer is not a collaborator'), out);
  assert.deepEqual(result?.pulls, ['https://forge/acme-platform/pull/1']);
  assert.deepEqual(result?.mergeable, ['https://forge/acme-platform/pull/1'], 'the pull request itself is fine');
  assert.deepEqual(result?.failed, ['platform (review request)']);
});

test('update: asking takes the version whatever its age, by --now or by naming it', async () => {
  fixture('update-asked');
  versionCut('0.2.0', '2026-02-28');
  const web = join(WS, 'acme/web');
  const rest = await runUpdate({ yes: true }, { repo: web });
  assert.ok(has(rest.out, '• web: rests — 1 newer version, the oldest (0.2.0) cut 1 day ago'), rest.out);
  const now = await runUpdate({ yes: true }, { repo: web, now: true });
  assert.equal(now.error, undefined, now.out);
  assert.ok(has(now.out, '• web: takes 0.2.0 — asked for (--now)'), now.out);
  assert.match(pull('acme-web', '0.2.0', '.body'), /Opened by `plx update`: asked for \(--now\)\./);

  const plat = join(WS, 'acme/platform');
  const listings = fakeLog().filter((l) => has(l, '/releases')).length;
  const named = await runUpdate({ yes: true }, { repo: plat, to: '0.2.0' });
  assert.equal(named.error, undefined, named.out);
  assert.equal(
    fakeLog().filter((l) => has(l, '/releases')).length,
    listings,
    'a named version asks the forge for none',
  );
  assert.match(pull('acme-platform', '0.2.0', '.body'), /asked for \(--to 0\.2\.0\)/);
});

test('update: the interval is the answer in the root marker, a week by default, zero takes every version, and the option overrides both', async () => {
  fixture('update-age');
  versionCut('0.2.0', '2026-02-25');
  // The platform repo's marker sets three days: four days is past it.
  const plat = join(WS, 'acme/platform');
  put(join(plat, 'PLEXUS.md'), marker('version: 0.1.0\ntemplates: [repo-operations]\nupdate_max_age: 3\n'));
  commit(plat, 'three days at most');
  git(plat, 'push', '--quiet', 'origin', 'main');
  const short = await runUpdate({ yes: true }, { repo: plat });
  assert.equal(short.error, undefined, short.out);
  assert.ok(has(short.out, 'was cut 4 days ago (interval: 3 days; 1 newer version)'), short.out);

  // The web repo's say nothing: a week, so it rests; zero is the eager repo.
  const web = join(WS, 'acme/web');
  const rest = await runUpdate({ yes: true }, { repo: web });
  assert.ok(has(rest.out, 'the interval is 7 days'), rest.out);
  const long = await runUpdate({ yes: true }, { repo: web, maxAge: 90, today: '2026-04-15' });
  assert.ok(has(long.out, 'cut 49 days ago; the interval is 90 days'), long.out);
  // The repo is judged by what origin has on the branch the version lands on.
  put(join(web, 'PLEXUS.md'), marker('version: 0.1.0\ntemplates: [repo-turbo]\nupdate_max_age: soon\n'));
  const local = await runUpdate({ yes: true }, { repo: web });
  assert.ok(has(local.out, 'the interval is 7 days'), 'an edit in the checkout is not what origin says');
  commit(web, 'soon');
  git(web, 'push', '--quiet', 'origin', 'develop');
  const bad = await runUpdate({ yes: true }, { repo: web });
  assert.match(bad.error ?? '', /the answer update_max_age is 'soon', not a whole number of days/);

  const eager = await runUpdate({ yes: true }, { repo: web, maxAge: 0 });
  assert.equal(eager.error, undefined, eager.out);
  assert.ok(
    has(eager.out, '• web: takes 0.2.0 — an interval of zero takes every version (1 newer version)'),
    eager.out,
  );
});

test('update: a pending patch is taken at once; a pending major is named, and taken only when asked', async () => {
  fixture('update-step');
  versionCut('0.1.1', '2026-02-28');
  const plat = join(WS, 'acme/platform');
  const fix = await runUpdate({ yes: true }, { repo: plat });
  assert.equal(fix.error, undefined, fix.out);
  assert.ok(has(fix.out, '• platform: takes 0.1.1 — 0.1.1 is a hotfix, taken at once (1 newer version)'), fix.out);
  assert.match(pull('acme-platform', '0.1.1', '.body'), /Opened by `plx update`: 0\.1\.1 is a hotfix, taken at once/);

  // A major arrives. The web repo takes the hotfix of its own major and names the major beside it.
  versionCut('1.0.0', '2026-02-01');
  const web = join(WS, 'acme/web');
  const both = await runUpdate({ yes: true }, { repo: web });
  assert.equal(both.error, undefined, both.out);
  assert.ok(has(both.out, '• web: 1.0.0 is a new major, taken only when asked (plx update --now takes it)'), both.out);
  assert.ok(has(both.out, '• web: takes 0.1.1 — 0.1.1 is a hotfix'), both.out);
  assert.throws(() => onVersion('acme-web', '1.0.0', 'template-owned.txt'), 'the major is not taken');

  // The platform repo, once on the hotfix, has only the major ahead: it rests, a month on as well.
  // Its pull request merged: the files and the version of 0.1.1.
  put(join(plat, 'PLEXUS.md'), marker('version: 0.1.1\ntemplates: [repo-operations]\n'));
  put(join(plat, 'mise.toml'), miseToml('0.1.1'));
  put(join(plat, 'template-owned.txt'), `${owned('0.1.1')}\n`);
  put(join(plat, 'notes.txt'), notes('0.1.1'));
  commit(plat, 'Plexus 0.1.1');
  git(plat, 'push', '--quiet', 'origin', 'main');
  const rest = await runUpdate({ yes: true }, { repo: plat, today: '2026-04-01' });
  assert.equal(rest.error, undefined, rest.out);
  assert.ok(
    has(rest.out, '• platform: rests — 1.0.0 is a new major, taken only when asked (plx update --now takes 1.0.0)'),
    rest.out,
  );
  assert.equal(rest.out.split('1.0.0 is a new major').length - 1, 1, `said once:\n${rest.out}`);
  assert.throws(() => onVersion('acme-platform', '1.0.0', 'template-owned.txt'));
  const asked = await runUpdate({ yes: true }, { repo: plat, now: true });
  assert.equal(asked.error, undefined, asked.out);
  assert.ok(has(asked.out, '• platform: takes 1.0.0 — asked for (--now)'), asked.out);
  assert.match(onVersion('acme-platform', '1.0.0', 'template-owned.txt'), /^updated from 1\.0\.0$/);
  assert.deepEqual(
    FETCHED.slice(-2),
    ['0.1.1', '1.0.0'],
    'a repo on another version than the running plx: both sides fetched, each rendered by its own plx-template',
  );
});

test('ship to update, end to end: a minor rests inside the interval, a patch cut after it arrives at once with it', async () => {
  fixture('e2e-step');
  const minor = await run({ yes: true });
  assert.equal(minor.error, undefined, minor.out);
  // The day after the version: well inside the week.
  const quiet = await runRecursive({ yes: true }, { today: '2026-01-02' });
  assert.equal(quiet.error, undefined, quiet.out);
  assert.deepEqual(
    quiet.result?.resting.map((r) => r.path),
    ['acme/platform', 'acme/web'],
  );
  // A hotfix is cut as a patch, on every repo.
  const patch = await run({ yes: true }, { to: '0.2.1' });
  assert.equal(patch.error, undefined, patch.out);
  assert.ok(allTagged('0.2.1') && allReleased('0.2.1'));
  const { result, error, out } = await runRecursive({ yes: true }, { today: '2026-01-02' });
  assert.equal(error, undefined, out);
  assert.ok(has(out, '• acme/web: takes 0.2.1 — 0.2.1 is a hotfix, taken at once (2 newer versions)'), out);
  assert.match(onVersion('acme-web', '0.2.1', 'template-owned.txt'), /updated from 0\.2\.1/);
  assert.throws(() => onVersion('acme-web', '0.2.0', 'template-owned.txt'), 'the minor arrives in the same pull');
  assert.deepEqual(result?.pulls, ['https://forge/acme-platform/pull/1', 'https://forge/acme-web/pull/1']);
});
