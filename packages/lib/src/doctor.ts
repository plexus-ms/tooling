// doctor: the repo's checks (§ 13.4 PLX). Does this unit do what its
// contracts require?
//
// A unit is a repo, an app or a stack (§ 1.2 PLX; `examine` below): every repo
// is bound by PLX-Repo, every app by PLX-App, every stack by PLX-Stack with
// the profile its marker states. A repo's stacks are what the loader finds
// (stacks.ts, the one place that knows where they live), and a unit of each is
// read after the repo and its apps: its marker, its compose file, the services
// the loader maps to apps, and the `package.json` of the apps it runs. Each
// check is named after its requirement and lives in one small function;
// CHECKS maps the name to it. The list of names is the one the contract pages
// give below each requirements block ("`plx doctor` checks …", § 1.3 PLX), and
// a test holds the two equal.
//
// The checks are static: they read the markers, the stacks' compose files, the
// task list as mise reports it, the hooks of `hk.pkl`, an app's `package.json`,
// and git's list of tracked files. They never reach a host or a running app,
// and need no compendium: the requirement names a deviation may list come from the index
// this plx carries (standardIndex.ts). A deviation the marker lists silences
// its check; a deviation without a reason in the marker's body, or naming no
// requirement, is a finding of its own, and so is one under the name a
// requirement had in PLX-App before it moved to PLX-Stack (`movedTo`), which
// says the new one. Findings are reported, never fixed.
//
// What binds a stack is read from the compose file by service, and no service
// name is special but `migrate`: the checks of a stack's apps run on the services that
// bind PLEXUS_LOOPBACK_PORT, in any spelling of the variable, and on those the
// loader maps to an app; the healthcheck check excepts `migrate`. An image
// names an app by the loader's rule (stacks.ts, `parseImage`); what that rule
// finds to name no app is reported as PLX-Stack/ImageRef in the loader's own
// words. An app that no stack runs fails PLX-Stack/AppInStack, except where
// the loader could not name `stack/` (no `repo` key), whose apps are unknown.
// The loader's other findings are PLX-Stack/Layout (both layouts, a
// compose file at the root or in an app) and PLX-Stack/Compose (a stack
// without a readable compose file); a stack's name that is no project name,
// and a repo whose `stack/` has no `repo` key in its root marker to name it,
// are findings of no requirement that no deviation silences.
//
// Beside the checks, and part of none of them: a tracked file of a repo that
// holds a conflict marker (conflicts.ts) is a failing finding of the repo,
// one per file, whatever the marker lists; it names no requirement, and
// nothing excludes a file from it.
//
// What a stack's environment files meet is four requirements (`environmentFile`,
// `environmentParity`, `environmentCoverage`, `hostnamePort`) and the
// stack's port the one of PLX-Stack/SinglePort, in its three cases; a stack
// without environment files meets the four as it is.
//
// A repo's environments are what its root marker declares (declaredEnvironments.ts,
// the one reader and validator): PLX-Stack/FileNamesDeclared holds each
// environment file of each stack against the declaration, a repo that declares
// none included, and PLX-Stack/DeclaredHasFile holds each declared environment
// against the files, a repo with no stack included; a repo with stacks and no
// declaration and no environment file passes. An invalid declaration is a
// finding of no requirement, one line for each fault with its reason, which no
// deviation silences.
//
// Also of no requirement, and no deviation silences it: a repo with `stack/`
// whose root marker has no `repo` key, which names it (stacks.ts, `no-repo-name`).
//
// Also of no requirement, and no deviation silences them: the checks of the
// markers as configuration (sites.ts, `markerConfig` below). The root marker's
// `version` equals the repo's `plx` pin (and is set where any marker lists
// `templates`), no nested marker carries `version`, no key is answered in two
// markers, a marker that answers `ci_strategy` with `on-prem` or `hybrid`, the
// old names of `byom` that the repo templates accept for one more version, is
// told in one line to answer `byom`, and a marker that cannot be read as
// configuration is named. They
// bind a repo that has crossed over from copier: one in which git tracks no
// `.copier-answers.yml` at any depth (`crossedOver`), as the crossover deletes
// every answers file. Until then they are skipped: a repo still on copier
// keeps its answers in the answers files, so its markers are not yet its
// configuration; its markers are not read for them either. A tracked marker
// that cannot be read as a file is a finding of its repo, not a failed run.
// A repo that lists no `templates` needs no `version`.
//
// A repo that has not crossed over is judged by the plx it pins, and a hint
// says so (`RepoFacts.uncrossed`). What depends on its templates, the checks
// of the markers, is skipped as above. What needs neither stays: the other
// requirements, and a tracked file that holds a conflict marker.
//
// Given the templates this plx bundles (`RepoFacts.templates`), the same
// guard adds the checks of the markers against them (siteTemplates.ts): every
// name in `templates` is bundled, every key is reserved or a question or read
// of a listed template, and every answer is valid for its question. Where no
// templates are given, those three are skipped. `readRepo` gives them, with
// the root marker's answers resolved (sync.ts), for a repo in which a marker
// lists a template: every directory of `templatesRoot()`, read once per run.
// They are the running plx's templates, so they are given only where the root
// marker's `version` is the running plx's, the condition under which `plx
// apply` renders; otherwise the three are skipped and a hint says why (the
// version against the pin is reported beside, as before).
//
// The repo's verbs are the six of VERBS, root mise tasks: PLX-Repo/Verbs
// reports each that is missing, and a task `verify`, which no repo has any
// more, with the tasks that replace it. Only the names of the tasks are read,
// never what a task runs: the order of the gates (`check`, `test`, `build`,
// `e2e`, `publish`) is kept by the mise tasks and the workflows, and no check
// reads it. PLX-Repo/Hooks is
// existence only in the same way: `hk.pkl` wires a pre-commit and a pre-push
// hook (`hooksWired`), and what either runs is not read.
//
//   plx doctor          # this repo and its apps, from anywhere inside it
//   plx doctor ~/dev    # every Plexus repo beneath, and its apps
import { realpath } from 'node:fs/promises';
import { basename, dirname, join, relative, resolve } from 'node:path';
import {
  type Compose,
  declaresHealthcheck,
  isMapping,
  labelsOf,
  type Mapping,
  parseCompose,
  truthy,
} from './compose.ts';
import { filesWithConflictMarkers } from './conflicts.ts';
import type { Context } from './context.ts';
import { type DeclaredEnvironments, ENVIRONMENTS_KEY, readDeclaredEnvironments } from './declaredEnvironments.ts';
import {
  type Environment,
  environmentNameProblem,
  isReservedName,
  requiredVariables,
  unprovidedFindings,
} from './environments.ts';
import { ExecError } from './io.ts';
import { REQUIREMENT_NAME } from './lints.ts';
import { type Declaration, MARKER_FILE, parseMarker, reasonGiven } from './marker.ts';
import { crossedOver, type Directory, hasMarker, isOperations, type Kind } from './model.ts';
import { appsOf, directoryAt, isMissing, overview } from './overview.ts';
import { findSites, type MarkerSite, siteAnswers } from './sites.ts';
import { type Bundled, bundledAt, templateFindings } from './siteTemplates.ts';
import {
  isFile,
  loadStacks,
  parseImage,
  type RepoStacks,
  type Stack,
  type StackApp,
  type StackProblem,
  TAG_VARIABLE,
} from './stacks.ts';
import { bundledIndex } from './standardIndex.ts';
import { resolvedAnswers } from './sync.ts';
import { templatesRoot } from './templatesRoot.ts';

export type Profile = 'stateless' | 'stateful';

/** The marker as read: its declaration, or why it cannot be read. */
export interface MarkerRead {
  declaration?: Declaration;
  problem?: string;
}

/** What doctor read of a repo. */
export interface RepoFacts {
  kind: 'repo' | 'operations';
  /** Relative to the directory doctor was run on. */
  path: string;
  /** Undefined when the repo carries no marker. */
  marker?: MarkerRead;
  /** The root mise tasks, or why mise could not list them. */
  tasks: { names: string[] } | { problem: string };
  /** The hooks `hk.pkl` wires, by name; undefined where there is no `hk.pkl`. */
  hk?: string[];
  /** The files git tracks, relative to the repo; undefined outside a git checkout. */
  tracked?: string[];
  /** The tracked files that hold a conflict marker, relative to the repo. */
  conflicted?: string[];
  /** Its apps' directories, relative to the repo (`apps/<name>`). */
  apps: string[];
  /** Compose files at the repo's root or inside an app, relative to the repo: the layout stacks replace. */
  oldComposeFiles?: string[];
  /** Its stacks and what is wrong with their layout, as the loader reads them; absent where there are none to read. */
  stacks?: RepoStacks;
  /** The environments its root marker declares, and what is wrong with the declaration; absent reads as none declared. */
  declared?: DeclaredEnvironments;
  /** The `plx` pin of its `mise.toml`: the Plexus version it is on. */
  pin?: string;
  /** Every tracked marker read as configuration, the root first; undefined outside a git checkout. */
  sites?: MarkerSite[];
  /** Why the sites could not be listed or read, when they could not. */
  sitesProblem?: string;
  /** Git tracks an answers file in the repo: it has not crossed over, and is judged by the plx it pins (`crossedOver`). */
  uncrossed?: true;
  /** The templates this plx bundles, by name; undefined where they are not given, and the checks against them are skipped. */
  templates?: Bundled;
  /** The root marker's answers with the defaults of its templates, which a nested site's render is given beneath its own. */
  rootAnswers?: Record<string, unknown>;
  /** Why the checks against the templates were skipped, where this plx is not the version the root marker names. */
  templatesSkipped?: string;
}

/** What doctor read of an app. */
export interface AppFacts {
  kind: 'app';
  path: string;
  /** The app's source repo. */
  repo: RepoFacts;
  /** The app's directory, relative to the repo (`apps/<name>`). */
  dir: string;
  marker: MarkerRead;
  /** Whether a stack of the repo runs the app's image; absent where the loader does not know the app, or cannot tell. */
  inStack?: boolean;
  /** Whether `Dockerfile` exists in the app's directory. */
  dockerfile: boolean;
}

/** What doctor read of a stack: its marker, its compose file, and what the loader found of it. */
export interface StackFacts {
  kind: 'stack';
  path: string;
  /** The stack's source repo. */
  repo: RepoFacts;
  name: string;
  /** The stack's directory, relative to the repo (`stack` or `stacks/<name>`). */
  dir: string;
  marker: MarkerRead;
  compose?: Compose;
  /** The services that run an app of the repo, as the loader finds them. */
  apps: StackApp[];
  /** The names of the repo's apps. */
  repoApps: string[];
  /** The registry paths of the repo's own images, which the loader finds (`RepoStacks.prefixes`). */
  registries: string[];
  /** The loader's problems with this stack. */
  problems: StackProblem[];
  /** Its environments, as the loader reads them. */
  environments: Environment[];
  /** The `package.json` of each app the stack runs, by app name; an app without one has no entry. */
  packageJsons: Record<string, { packageJson?: Mapping; problem?: string }>;
}

export type Facts = RepoFacts | AppFacts | StackFacts;

// --- the checks ---------------------------------------------------------------
//
// Each returns what is wrong, one line per problem; an empty list passes.

/** The repo verbs, in the order of the gates, each with what a repo that lacks it is told to write. */
const NO_USE = 'add one, a no-op that passes where the repo has no use for it';
const VERBS: Readonly<Record<string, string>> = {
  dev: NO_USE,
  build: NO_USE,
  check: "add one that runs the repo's static checks",
  test: "add one that runs `check` and then the repo's tests",
  e2e: NO_USE,
  publish: NO_USE,
};

function repoMarker(repo: RepoFacts): string[] {
  if (!repo.marker) return [`no ${MARKER_FILE} at the repo's root`];
  return repo.marker.problem ? [repo.marker.problem] : [];
}

function verbs(repo: RepoFacts): string[] {
  if ('problem' in repo.tasks) return [`mise could not list the tasks: ${repo.tasks.problem}`];
  const { names } = repo.tasks;
  return [
    ...Object.entries(VERBS)
      .filter(([verb]) => !names.includes(verb))
      .map(([verb, advice]) => `no root mise task \`${verb}\`: ${advice}`),
    ...(names.includes('verify')
      ? ['a root mise task `verify` is left over: `check` and `test` replace it, `mise test` running `check` first']
      : []),
  ];
}

/** Existence only: what a hook runs is not read. */
function hooks(repo: RepoFacts): string[] {
  if (!repo.hk) return ['no hk.pkl, which wires the git hooks'];
  const wired = repo.hk;
  return ['pre-commit', 'pre-push'].filter((h) => !wired.includes(h)).map((h) => `hk.pkl wires no \`${h}\` hook`);
}

function appMarker(app: AppFacts): string[] {
  const { declaration, problem } = app.marker;
  return problem || !declaration ? [problem ?? `no ${MARKER_FILE}`] : [];
}

const dockerfile = (app: AppFacts): string[] => (app.dockerfile ? [] : [`no ${app.dir}/Dockerfile`]);

const appInStack = (app: AppFacts): string[] =>
  app.inStack === false ? ['no stack of the repo runs an image of the app'] : [];

function stackMarker(stack: StackFacts): string[] {
  const { declaration, problem } = stack.marker;
  if (problem || !declaration) return [problem ?? `no ${MARKER_FILE}`];
  if (declaration.profile === undefined) return ['the marker sets no `profile`: stateless or stateful'];
  if (!isProfile(declaration.profile)) return [`\`profile\` is \`${declaration.profile}\`, not stateless or stateful`];
  return [];
}

/** Where a stack's compose file is, for whoever finds one elsewhere. */
const COMPOSE_PLACE = "a stack's compose file is stack/compose.yaml or stacks/<stack>/compose.yaml";

/** What the loader finds wrong with the directories, and a compose file where only a stack's belongs. */
function layout(repo: RepoFacts): string[] {
  const loader = (repo.stacks?.problems ?? []).filter(({ code }) => code === 'both-layouts').map((p) => p.message);
  const old = (repo.oldComposeFiles ?? []).map(
    (file) =>
      `\`${file}\` is a compose file ${file.includes('/') ? 'inside an app' : "at the repo's root"}; ${COMPOSE_PLACE}`,
  );
  return [...loader, ...old];
}

/** What the page says doctor checks of it: every stack has its file, which the loader looks for and may find unreadable. */
const composeFile = (stack: StackFacts): string[] =>
  stack.problems.filter(({ code }) => code === 'no-compose' || code === 'bad-compose').map((p) => p.message);

function tenantLabel(compose: Compose): string[] {
  return Object.entries(compose.services)
    .filter(([, service]) => (labelsOf(service)['plexus.tenant'] ?? '').trim() === '')
    .map(([name]) => `service \`${name}\` carries no \`plexus.tenant\` label`);
}

/** The service the deploy runs before `up` (§ 7 PLX-Stack): the one service name with a meaning. */
const MIGRATE = 'migrate';

/** Whether a published port binds the platform's variable, in any spelling; whether it is the right one is `isLoopback`'s. */
const bindsLoopbackVar = (port: unknown): boolean =>
  /^\$\{?PLEXUS_LOOPBACK_PORT(?![A-Za-z0-9_])/.test(hostPortOf(port) ?? '');

/**
 * The services the checks of a stack's apps run on: those that bind the
 * loopback variable and those that run the image of one of its apps, in the
 * compose file's order.
 */
function appServices(compose: Compose, stack: StackFacts): string[] {
  const running = new Set(stack.apps.map((a) => a.service));
  return Object.entries(compose.services)
    .filter(([name, service]) => running.has(name) || portsOf(service).some(bindsLoopbackVar))
    .map(([name]) => name);
}

function envFileLoad(compose: Compose, stack: StackFacts): string[] {
  const problems: string[] = [];
  for (const name of appServices(compose, stack)) {
    const loaded = envFilesOf(compose.services[name] ?? {});
    if (!loaded.has('.env')) problems.push(`service \`${name}\` does not load .env via env_file`);
    const secret = loaded.get('.env.secret');
    if (secret === undefined) problems.push(`service \`${name}\` does not load .env.secret via env_file`);
    else if (secret) problems.push(`service \`${name}\`: .env.secret is loaded, but not marked \`required: false\``);
  }
  return problems;
}

/**
 * The form of an app's image is the loader's mapping (stacks.ts): what it
 * finds to name no app is reported in its words. Beyond that, an app's image
 * has a registry and an owner, an image that names an app of the repo under
 * such a path carries the tag variable, and any other image holds no
 * interpolation.
 */
function imageRef(compose: Compose, stack: StackFacts): string[] {
  const problems = stack.problems.filter(({ code }) => code === 'unknown-app').map((p) => p.message);
  for (const [service, { image }] of Object.entries(compose.services)) {
    // A service that builds and names no image is not checked: the page's sentence does not cover it.
    if (typeof image !== 'string') continue;
    const parsed = parseImage(service, image);
    const app = stack.repoApps.includes(parsed.name);
    if (parsed.tagged) {
      if (app && !parsed.prefix.includes('/'))
        problems.push(
          `service \`${service}\` runs \`${image}\`, not \`<registry>/<owner>/${parsed.name}:${TAG_VARIABLE}\``,
        );
    } else if (app && stack.registries.includes(parsed.prefix))
      problems.push(
        `service \`${service}\`: image \`${image}\` names the app \`${parsed.name}\` and is not tagged \`${TAG_VARIABLE}\``,
      );
    else if (image.includes('$'))
      problems.push(
        `service \`${service}\`: image \`${image}\` holds interpolation; an image of no app is pinned literally`,
      );
  }
  return problems;
}

/** A tracked `.env` or `.env.secret` of a repo that has a stack. */
function noCommittedSecrets(repo: RepoFacts): string[] {
  // A stack the loader could not name (`no-repo-name`) is a stack all the same.
  const unnamed = repo.stacks?.problems.some((p) => p.code === 'no-repo-name');
  if ((repo.stacks?.stacks.length ?? 0) === 0 && !unnamed) return [];
  return (repo.tracked ?? [])
    .filter((f) => /(^|\/)\.env(\.secret)?$/.test(f))
    .map((f) => `the source repo tracks \`${f}\``);
}

/**
 * The stack's port, in three cases. A stack whose environments have a
 * `hostname` binds the loopback variable in exactly one port mapping; one
 * whose environments have none binds it in none; one without environment
 * files binds it in exactly one. An environment that could not be read has no
 * known hostname and is left out; where none could be read, the stack is held
 * to the first case, and where the hostnames differ, `hostnamePort` reports it
 * and this check says nothing of the stack.
 */
function singlePort(compose: Compose, stack: StackFacts): string[] {
  const binders = Object.entries(compose.services)
    .map(([name, service]) => [name, portsOf(service).filter(bindsLoopbackVar).length] as const)
    .filter(([, bound]) => bound > 0);
  const mappings = binders.reduce((sum, [, bound]) => sum + bound, 0);
  const read = hostnameKnown(stack);
  const hostnames = read.filter((e) => e.hostname !== undefined).length;
  if (hostnames > 0 && hostnames < read.length) return [];
  if (read.length > 0 && hostnames === 0) {
    const [first] = binders;
    return first
      ? [`service \`${first[0]}\` binds \`PLEXUS_LOOPBACK_PORT\`, but no environment of the stack has a \`hostname\``]
      : [];
  }
  if (binders.length === 0)
    return [
      hostnames > 0
        ? 'no service binds `PLEXUS_LOOPBACK_PORT`, which the environments with a `hostname` need'
        : 'no service binds `PLEXUS_LOOPBACK_PORT`: the stack serves no port',
    ];
  if (mappings === 1) return [];
  const names = binders.map(([name]) => `\`${name}\``).join(', ');
  const who = binders.length === 1 ? `the service ${names} binds` : `the services ${names} bind`;
  return [`${who} \`PLEXUS_LOOPBACK_PORT\` in ${mappings} port mappings, not one`];
}

/** The platform's binding of the stack's port (§ 4 PLX-Stack), as the compose file spells it. */
const LOOPBACK_PORT = `\${PLEXUS_LOOPBACK_PORT:?<message>}`;
const LOOPBACK_FORM = `127.0.0.1:${LOOPBACK_PORT}:<container-port>`;

/**
 * A service's port that binds the variable is `127.0.0.1:${PLEXUS_LOOPBACK_PORT:?message}`,
 * which fails when the variable is unset or empty. Without the `:?` compose
 * publishes on a random port instead, and with a default (`:-3000`) on a fixed one.
 */
const isLoopbackVar = (host: string): boolean => /^\$\{PLEXUS_LOOPBACK_PORT:\?[^}]*\}$/.test(host);

function loopbackPort(compose: Compose): string[] {
  const problems: string[] = [];
  for (const [name, service] of Object.entries(compose.services)) {
    if (service.network_mode === 'host')
      problems.push(
        `service \`${name}\` runs in the host's network (\`network_mode: host\`), reachable beyond loopback`,
      );
    for (const port of portsOf(service)) {
      if (bindsLoopbackVar(port)) {
        if (!isLoopback(port))
          problems.push(`service \`${name}\` publishes \`${renderPort(port)}\`, not ${LOOPBACK_FORM}`);
        continue;
      }
      if (hostIpOf(port) !== '127.0.0.1')
        problems.push(`service \`${name}\` publishes \`${renderPort(port)}\` beyond 127.0.0.1`);
      const host = hostPortOf(port);
      if (host) problems.push(`service \`${name}\` fixes host port \`${host}\` (\`${renderPort(port)}\`)`);
    }
  }
  return problems;
}

/** Every service of `appServices` but `migrate`, which runs once and is no service to wait for. */
function healthcheck(compose: Compose, stack: StackFacts): string[] {
  return appServices(compose, stack)
    .filter((name) => name !== MIGRATE)
    .filter((name) => !declaresHealthcheck(mappingOf(compose.services[name]?.healthcheck)))
    .map((name) => `service \`${name}\` declares no healthcheck with a test of its own`);
}

function noState(compose: Compose): string[] {
  const problems: string[] = [];
  if (compose.services[MIGRATE]) problems.push('a stateless stack declares a `migrate` service');
  for (const [name, service] of Object.entries(compose.services))
    if ('plexus.backup' in labelsOf(service))
      problems.push(`service \`${name}\` of a stateless stack carries a \`plexus.backup\` label`);
  return problems;
}

/**
 * The values of `plexus.backup` the backup of plexus.platform has a handler
 * for: a `dump_<type>` and a `verify_<type>` in its script
 * (ansible/platform/roles/backup/files/plexus-backup), which a test holds
 * against this list.
 */
export const BACKUP_TYPES: readonly string[] = ['postgres'];

/**
 * The part of PLX-Stack/Stateful/BackupLabel a compose file shows: a label's
 * value is one a handler exists for. Which services hold data it cannot tell,
 * so a data service without the label is not found here.
 */
function backupLabel(compose: Compose): string[] {
  const problems: string[] = [];
  for (const [name, service] of Object.entries(compose.services)) {
    const labels = labelsOf(service);
    if (!('plexus.backup' in labels)) continue;
    const type = (labels['plexus.backup'] ?? '').trim();
    if (!BACKUP_TYPES.includes(type))
      problems.push(
        `service \`${name}\` carries \`plexus.backup=${type}\`, and the backup has no handler for it (it has: ${BACKUP_TYPES.join(', ')})`,
      );
  }
  return problems;
}

function migrateService(compose: Compose, stack: StackFacts): string[] {
  const migrate = compose.services[MIGRATE];
  if (!migrate) return ['declares no `migrate` service'];
  const problems: string[] = [];
  const profiles = Array.isArray(migrate.profiles) ? migrate.profiles.map(String) : [];
  if (!profiles.includes('migrate'))
    problems.push('the `migrate` service is not under `profiles: ["migrate"]`, so a plain `up` starts it');
  if (!stack.apps.some((a) => a.service === MIGRATE))
    problems.push(
      `the \`migrate\` service runs \`${String(migrate.image ?? 'no image')}\`, not the image of an app of the stack`,
    );
  return problems;
}

/** The `seed` script of the app whose image `migrate` runs, where that app has a `package.json`. */
function seed(stack: StackFacts): string[] {
  const app = stack.apps.find((a) => a.service === MIGRATE)?.app;
  const entry = app === undefined ? undefined : stack.packageJsons[app];
  if (!entry) return [];
  if (entry.problem) return [entry.problem];
  const scripts = entry.packageJson?.scripts;
  if (isMapping(scripts) && typeof scripts.seed === 'string' && scripts.seed.trim() !== '') return [];
  return [`apps/${app}/package.json has no \`seed\` script`];
}

/**
 * A compose check: runs once the file was read, on what the file itself
 * declares (an `include`d file is not read; the unit gets a hint saying so);
 * PLX-Stack/Compose reports why it was not read.
 */
const onCompose =
  (check: (compose: Compose, stack: StackFacts) => string[]) =>
  (stack: StackFacts): string[] =>
    stack.compose ? check(stack.compose, stack) : [];

interface RepoCheck {
  binds: 'repo';
  check: (repo: RepoFacts) => string[];
}

interface AppCheck {
  binds: 'app';
  check: (app: AppFacts) => string[];
}

interface StackCheck {
  binds: 'stack';
  /** Only a stack of this profile. */
  profile?: Profile;
  check: (stack: StackFacts) => string[];
}

/** Every requirement doctor checks, by name: what the contract pages list, in their order. */
export const CHECKS: Readonly<Record<string, RepoCheck | AppCheck | StackCheck>> = {
  'PLX-Repo/Marker': { binds: 'repo', check: repoMarker },
  'PLX-Repo/Hooks': { binds: 'repo', check: hooks },
  'PLX-Repo/Verbs': { binds: 'repo', check: verbs },
  'PLX-App/Marker': { binds: 'app', check: appMarker },
  'PLX-App/Dockerfile': { binds: 'app', check: dockerfile },
  'PLX-Stack/Marker': { binds: 'stack', check: stackMarker },
  'PLX-Stack/Layout': { binds: 'repo', check: layout },
  'PLX-Stack/AppInStack': { binds: 'app', check: appInStack },
  'PLX-Stack/Compose': { binds: 'stack', check: composeFile },
  'PLX-Stack/ImageRef': { binds: 'stack', check: onCompose(imageRef) },
  'PLX-Stack/TenantLabel': { binds: 'stack', check: onCompose(tenantLabel) },
  'PLX-Stack/EnvFileLoad': { binds: 'stack', check: onCompose(envFileLoad) },
  'PLX-Stack/NoCommittedSecrets': { binds: 'repo', check: noCommittedSecrets },
  'PLX-Stack/EnvironmentFile': { binds: 'stack', check: environmentFile },
  'PLX-Stack/EnvironmentParity': { binds: 'stack', check: environmentParity },
  'PLX-Stack/EnvironmentCoverage': { binds: 'stack', check: onCompose(environmentCoverage) },
  'PLX-Stack/FileNamesDeclared': { binds: 'repo', check: fileNamesDeclared },
  'PLX-Stack/DeclaredHasFile': { binds: 'repo', check: declaredHasFile },
  'PLX-Stack/SinglePort': { binds: 'stack', check: onCompose(singlePort) },
  'PLX-Stack/LoopbackPort': { binds: 'stack', check: onCompose(loopbackPort) },
  'PLX-Stack/HostnamePort': { binds: 'stack', check: hostnamePort },
  'PLX-Stack/Healthcheck': { binds: 'stack', check: onCompose(healthcheck) },
  'PLX-Stack/Stateless/NoState': { binds: 'stack', profile: 'stateless', check: onCompose(noState) },
  'PLX-Stack/Stateful/BackupLabel': { binds: 'stack', profile: 'stateful', check: onCompose(backupLabel) },
  'PLX-Stack/Stateful/MigrateService': { binds: 'stack', profile: 'stateful', check: onCompose(migrateService) },
  'PLX-Stack/Stateful/Seed': { binds: 'stack', profile: 'stateful', check: seed },
};

/**
 * PLX-Stack/EnvironmentFile: each environment file is usable, its keys, the
 * form of `host`, strings under `env`, pointers under `secrets`, its name, no
 * name in both maps and none the platform supplies (the loader's `problems`,
 * one line per bad value), and no `<name>.yml` stands for one.
 */
function environmentFile(stack: StackFacts): string[] {
  return [
    ...stack.problems.filter((p) => p.code === 'bad-environment-file').map((p) => p.message),
    ...stack.environments.flatMap((e) => e.problems),
  ];
}

/** The names an environment lists under `env` or `secrets`, whose value may have been refused. */
const listed = (e: Environment, key: 'env' | 'secrets') => [...Object.keys(e[key]), ...e.refused[key]];

/** The environments of which something is known: a file that could not be read at all is left out of every comparison, and a part of one whose value is unusable (`invalid`) out of the comparison of that part. */
const readEnvironments = (stack: StackFacts): Environment[] => stack.environments.filter((e) => !e.unread);

/**
 * PLX-Stack/EnvironmentParity: the files list the same names under `env` and
 * under `secrets`, one line for each name an environment lacks, naming the
 * first that has it. A name the platform supplies or under the reserved prefix, or one listed under both
 * maps, has its finding in EnvironmentFile already.
 */
function environmentParity(stack: StackFacts): string[] {
  const read = readEnvironments(stack);
  const doubled = new Set(read.flatMap((e) => listed(e, 'env').filter((n) => listed(e, 'secrets').includes(n))));
  const problems: string[] = [];
  for (const key of ['env', 'secrets'] as const) {
    const of = read.filter((e) => !e.invalid.includes(key));
    for (const name of new Set(of.flatMap((e) => listed(e, key)))) {
      const holder = of.find((e) => listed(e, key).includes(name));
      for (const e of of)
        if (holder && !isReservedName(name) && !doubled.has(name) && !listed(e, key).includes(name))
          problems.push(`${e.name}.yaml lists no \`${name}\` under \`${key}\`, which ${holder.name}.yaml does`);
    }
  }
  return problems;
}

/**
 * PLX-Stack/EnvironmentCoverage: every variable the compose file interpolates
 * in a value (`requiredVariables`, keys not read), but for the platform's
 * (`PLATFORM_VARIABLES`) and those under the reserved prefix, is listed under
 * `env` of each environment. Compose fills `${…}` from `.env` alone, so a name
 * only under `secrets` is not covered. A name under the reserved prefix that
 * the platform does not provide (`unprovidedFindings`), in any spelling, is
 * one finding that says what to read instead, since no environment can list
 * it.
 */
function environmentCoverage(compose: Compose, stack: StackFacts): string[] {
  return [
    ...unprovidedFindings(compose),
    ...requiredVariables(compose)
      .filter((v) => !isReservedName(v))
      .flatMap((variable) =>
        readEnvironments(stack)
          .filter((e) => !e.invalid.includes('env') && !listed(e, 'env').includes(variable))
          .map((e) =>
            variable in e.secrets
              ? `compose.yaml requires \`${variable}\`, which ${e.name}.yaml lists under \`secrets\` only; a secret is not interpolated: a service reads it from its environment, which \`env_file\` fills, so interpolate no secret`
              : `compose.yaml requires \`${variable}\`, which ${e.name}.yaml does not list under \`env\``,
          ),
      ),
  ];
}

/** The environment files of the repo's stacks, as the loader read them: the stack's directory, relative to the repo, and the environments in it. */
const environmentFilesOf = (repo: RepoFacts) =>
  (repo.stacks?.stacks ?? []).map((s) => ({
    dir: relative(repo.stacks?.root ?? '', s.dir),
    environments: s.environments,
  }));

/**
 * PLX-Stack/FileNamesDeclared: every environment file of every stack names an
 * environment the root marker declares, so that a repo that declares none and
 * has a file has an undeclared environment. A file whose name is no
 * environment's has its finding in EnvironmentFile already.
 */
function fileNamesDeclared(repo: RepoFacts): string[] {
  const declared = (repo.declared?.environments ?? []).map((e) => e.name);
  const list = declared.length > 0 ? `declares ${declared.map((n) => `\`${n}\``).join(', ')}` : 'declares none';
  return environmentFilesOf(repo).flatMap(({ dir, environments }) =>
    environments
      .filter((e) => environmentNameProblem(e.name) === undefined && !declared.includes(e.name))
      .map(
        (e) =>
          `${dir}/${e.name}.yaml names the environment \`${e.name}\`, which the root ${MARKER_FILE} does not declare under \`${ENVIRONMENTS_KEY}\`; it ${list}`,
      ),
  );
}

/** PLX-Stack/DeclaredHasFile: every declared environment has a file in at least one stack. */
function declaredHasFile(repo: RepoFacts): string[] {
  const files = new Set(environmentFilesOf(repo).flatMap(({ environments }) => environments.map((e) => e.name)));
  return (repo.declared?.environments ?? [])
    .filter((e) => !files.has(e.name))
    .map(
      (e) =>
        `the environment \`${e.name}\` is declared in the root ${MARKER_FILE} and no stack has a file \`${e.name}.yaml\``,
    );
}

/** The environments whose `hostname`, set or left out, is known: its value is usable. */
const hostnameKnown = (stack: StackFacts): Environment[] =>
  readEnvironments(stack).filter((e) => !e.invalid.includes('hostname'));

/** PLX-Stack/HostnamePort: the files all set `hostname` or all leave it out. */
function hostnamePort(stack: StackFacts): string[] {
  const read = hostnameKnown(stack);
  const set = read.filter((e) => e.hostname !== undefined).map((e) => `${e.name}.yaml`);
  const out = read.filter((e) => e.hostname === undefined).map((e) => `${e.name}.yaml`);
  return set.length > 0 && out.length > 0
    ? [
        `\`hostname\` is set in ${set.join(', ')} and left out of ${out.join(', ')}; a stack's environment files all set it or none does`,
      ]
    : [];
}

/**
 * What the markers as configuration must meet (sites.ts): the root's `version`
 * is the `plx` pin's, no other marker has one, and no key is answered in two
 * markers, and none answers `ci_strategy` with an old name of `byom`
 * (`oldStrategyNames`). A marker that cannot be read as configuration is
 * named, except the root one when PLX-Repo/Marker reports it already. Each
 * line is a finding of no requirement.
 */
function markerConfig(repo: RepoFacts): string[] {
  if (!crossedOver(repo.tracked)) return [];
  if (repo.sitesProblem) return [`the tracked ${MARKER_FILE} files could not be read: ${repo.sitesProblem}`];
  const sites = repo.sites ?? [];
  // A root marker PLX-Repo/Marker reports (the repo's marker read as a declaration) is not named a second time.
  const problems = sites
    .filter((s) => s.problem !== undefined && !(s.dir === '.' && repo.marker?.problem))
    .map((s) => `${join(s.dir, MARKER_FILE)}: ${s.problem}`);
  // A nested marker's answers are the root's plus its own, so they can only be compared when the root reads.
  const rootRead = sites.some((s) => s.dir === '.' && s.config);
  for (const { dir, config } of sites)
    if (rootRead && dir !== '.' && config)
      try {
        siteAnswers(sites, dir);
      } catch (error) {
        problems.push((error as Error).message);
      }
  return [
    ...versionOfRoot(repo),
    ...problems,
    ...oldStrategyNames(sites),
    ...(repo.templates ? templateFindings(sites, repo.templates, repo.rootAnswers) : []),
  ];
}

/**
 * What is wrong with the declaration of the environments (declaredEnvironments.ts):
 * a finding of no requirement, one line for each fault, which no deviation
 * silences. A root marker that cannot be read is reported by PLX-Repo/Marker.
 */
const declarationProblems = (repo: RepoFacts): string[] =>
  repo.marker?.problem ? [] : (repo.declared?.problems ?? []);

/** Stays for the transition, with the old names in the repo templates; the issues labelled Contraction track its removal. */
const OLD_STRATEGY_NAMES = ['on-prem', 'hybrid'];

/** A line for each marker that answers `ci_strategy` with an old name of `byom`. */
function oldStrategyNames(sites: readonly MarkerSite[]): string[] {
  return sites.flatMap(({ dir, config }) => {
    const answer = config?.answers.ci_strategy;
    return typeof answer === 'string' && OLD_STRATEGY_NAMES.includes(answer)
      ? [`${join(dir, MARKER_FILE)}: \`ci_strategy\` is \`${answer}\`, an old name of \`byom\`; answer \`byom\``]
      : [];
  });
}

/**
 * What the loader finds wrong with the names (stacks.ts): `stack/` has no repo
 * name to take, or a stack's name is no project name. Findings of no requirement.
 */
const repoNaming = (repo: RepoFacts): string[] =>
  (repo.stacks?.problems ?? [])
    .filter(({ code }) => code === 'no-repo-name' || code === 'bad-name')
    .map((p) => p.message);

/**
 * The requirements that moved from PLX-App to PLX-Stack, by the last segments
 * of their name. A deviation under the old name is unknown, whatever an older
 * index still holds, and the finding says where the requirement is now.
 */
const MOVED_TO_STACK = new Set([
  'Compose',
  'TenantLabel',
  'SourceRepo',
  'ComposeDelivery',
  'EnvFiles',
  'EnvFileLoad',
  'ReservedPrefix',
  'ImageRef',
  'SinglePort',
  'LoopbackPort',
  'Healthcheck',
  'Stateless/NoState',
  'Stateful/BackupLabel',
  'Stateful/OwnDatabase',
  'Stateful/MigrateService',
  'Stateful/MigrateIdempotent',
  'Stateful/MigrateResumable',
  'Stateful/MigrateConcurrent',
  'Stateful/ExpandContract',
  'Stateful/BreakingMigration',
  'Stateful/Seed',
]);

/** What a requirement that was renamed as it moved is called now. */
const RENAMED_ON_MOVE: Readonly<Record<string, string>> = { NoCommittedValues: 'NoCommittedSecrets' };

/** Requirements the standard removed, by module and suffix: a deviation under one of them can go, whatever an index of an earlier version says. */
const REMOVED: Readonly<Record<string, ReadonlySet<string>>> = {
  'PLX-Stack': new Set(['PathPrefix']),
  'PLX-Ingress': new Set(['PrefixInRecord']),
};

/** Whether the standard removed the requirement `name`. */
function removed(name: string): boolean {
  const slash = name.indexOf('/');
  const module = name.slice(0, slash);
  return slash > 0 && Object.hasOwn(REMOVED, module) && (REMOVED[module]?.has(name.slice(slash + 1)) ?? false);
}

/** What a released `PLX-Stack/…` name is called now, where it was renamed; the `PLX-App/…` form is `movedTo`'s. */
function renamedInStack(name: string): string | undefined {
  const rest = name.startsWith('PLX-Stack/') ? name.slice('PLX-Stack/'.length) : undefined;
  return rest !== undefined && rest in RENAMED_ON_MOVE ? `PLX-Stack/${RENAMED_ON_MOVE[rest]}` : undefined;
}

function movedTo(name: string): string | undefined {
  const rest = name.startsWith('PLX-App/') ? name.slice('PLX-App/'.length) : undefined;
  if (rest === undefined) return undefined;
  if (rest in RENAMED_ON_MOVE) return `PLX-Stack/${RENAMED_ON_MOVE[rest]}`;
  return MOVED_TO_STACK.has(rest) ? `PLX-Stack/${rest}` : undefined;
}

function versionOfRoot(repo: RepoFacts): string[] {
  const sites = repo.sites ?? [];
  const root = sites.find((s) => s.dir === '.')?.config;
  if (!root) return [];
  if (root.version === undefined) {
    const listing = sites.filter((s) => s.config?.templates !== undefined).map((s) => join(s.dir, MARKER_FILE));
    if (listing.length === 0) return [];
    const where =
      listing.length === 1 && listing[0] === MARKER_FILE
        ? 'it lists'
        : `${listing.join(', ')} ${listing.length === 1 ? 'lists' : 'list'}`;
    const set = repo.pin
      ? `set \`version: ${repo.pin}\` in the root marker, the version mise.toml pins plx at`
      : 'set `version` in the root marker to the Plexus version the repo is on, and pin plx at it in mise.toml';
    return [`${MARKER_FILE} sets no \`version\`, though ${where} \`templates\`; ${set}`];
  }
  const at = `\`version\` in ${MARKER_FILE} is ${root.version}, but mise.toml pins`;
  if (repo.pin === undefined) return [`${at} no plx; pin plx at ${root.version}, as \`plx update\` does`];
  return repo.pin === root.version
    ? []
    : [`${at} plx ${repo.pin}; \`plx update\` moves both together, so undo whichever was edited by hand`];
}

// --- the diagnosis --------------------------------------------------------------

export interface Finding {
  /** The requirement's name, e.g. `PLX-Stack/LoopbackPort`; none for the findings that belong to no requirement: a conflict marker, a repo with no name, a stack name that is no project name, a marker as configuration. */
  requirement?: string;
  problem: string;
}

export interface UnitReport {
  path: string;
  kind: Kind | 'stack';
  /** A stack's profile, when its marker states a valid one. */
  profile?: Profile;
  /** The deviations its marker lists, whose checks were not run. */
  deviations: string[];
  findings: Finding[];
  /** What is worth doing and fails no check, such as deleting keys nothing reads any more. */
  hints?: string[];
}

export interface Report {
  units: UnitReport[];
  /** Units with at least one finding. */
  failed: number;
}

const isRepo = (unit: Facts): unit is RepoFacts => unit.kind === 'repo' || unit.kind === 'operations';

const mappingOf = (value: unknown): Mapping | undefined => (isMapping(value) ? value : undefined);

const isProfile = (value: unknown): value is Profile => value === 'stateless' || value === 'stateful';

/** The requirement names the index this plx carries knows: what a deviation may name. */
export const knownRequirements = (): Set<string> =>
  new Set(bundledIndex().citable.filter((c) => new RegExp(`^${REQUIREMENT_NAME}$`).test(c)));

/** What was read, against the checks: pure, so a test compares reports. */
export function diagnose(facts: Facts[], known: Set<string> = knownRequirements()): Report {
  const units = facts.map((unit) => diagnoseUnit(unit, known));
  return { units, failed: units.filter((u) => u.findings.length > 0).length };
}

function diagnoseUnit(unit: Facts, known: Set<string>): UnitReport {
  const declaration = unit.marker?.declaration;
  const deviations = declaration?.deviations ?? [];
  const profile = unit.kind === 'stack' && isProfile(declaration?.profile) ? declaration.profile : undefined;
  const findings: Finding[] = [];
  for (const name of deviations) {
    const moved = movedTo(name);
    if (moved)
      findings.push({
        requirement: name,
        problem: `listed under \`deviations\`, but no requirement has this name: it moved to \`${moved}\``,
      });
    else if (renamedInStack(name))
      findings.push({
        requirement: name,
        problem: `listed under \`deviations\`, but no requirement has this name: it is now \`${renamedInStack(name)}\``,
      });
    else if (removed(name))
      findings.push({
        requirement: name,
        problem: 'listed under `deviations`, but this requirement was removed from the standard: the deviation can go',
      });
    else if (!known.has(name))
      findings.push({ requirement: name, problem: 'listed under `deviations`, but no requirement has this name' });
    else if (!reasonGiven(declaration?.body ?? '', name))
      findings.push({
        requirement: name,
        problem: "listed under `deviations`, but no bullet of the marker's body names it with a reason",
      });
  }
  for (const [name, c] of Object.entries(CHECKS)) {
    if (deviations.includes(name)) continue;
    for (const problem of run(c, unit, profile)) findings.push({ requirement: name, problem });
  }
  if (isRepo(unit)) {
    for (const problem of repoNaming(unit)) findings.push({ problem });
    for (const file of unit.conflicted ?? []) findings.push({ problem: `\`${file}\` holds a conflict marker` });
    for (const problem of markerConfig(unit)) findings.push({ problem });
    for (const problem of declarationProblems(unit)) findings.push({ problem });
  }
  const obsolete = (declaration?.obsolete ?? []).map((k) => `\`${k}\``).join(' and ');
  const hints: string[] = [];
  if (obsolete)
    hints.push(`the marker's ${obsolete} ${obsolete.includes(' and ') ? 'are' : 'is'} no longer read and can go`);
  if (isRepo(unit) && unit.uncrossed)
    hints.push(
      'the repo has not crossed over to the markers and is judged by the plx it pins: the checks that depend on its templates (the markers against the templates) are not run',
    );
  if (isRepo(unit) && unit.templatesSkipped) hints.push(unit.templatesSkipped);
  if (unit.kind === 'stack' && unit.compose?.includes)
    hints.push(
      `${unit.dir}/compose.yaml uses \`include\`: the compose checks read what the file itself declares, not the files it includes`,
    );
  return {
    path: unit.path,
    kind: unit.kind,
    ...(profile ? { profile } : {}),
    deviations,
    findings,
    ...(hints.length > 0 ? { hints } : {}),
  };
}

/** A check's problems with a unit, or none where it does not bind the unit: another kind or profile. */
function run(c: RepoCheck | AppCheck | StackCheck, unit: Facts, profile: Profile | undefined): string[] {
  if (c.binds === 'repo') return isRepo(unit) ? c.check(unit) : [];
  if (c.binds === 'app') return unit.kind === 'app' ? c.check(unit) : [];
  if (unit.kind !== 'stack' || (c.profile && c.profile !== profile)) return [];
  return c.check(unit);
}

// --- the reads -------------------------------------------------------------------

/** What doctor read under the directory it was given. */
export interface Examination {
  /** What the unit paths are relative to: the repo's root when the directory is in a repo, else the directory. */
  root: string;
  /** Whether the directory is in a repo; then `root` is that repo's root, and only that repo is read. */
  inRepo: boolean;
  /** Each repo, then its apps. */
  facts: Facts[];
  /** In a workspace, the git roots that are not Plexus repos and were not checked, relative to `root`. */
  skipped: string[];
  /** Symbolic links not followed, so not checked: a directory in a repo's `apps/`, or a repo in a workspace; relative to `root`. */
  links: string[];
  /** Directories that could not be read, so nothing beneath them was checked, with why; relative to `root`. */
  unreadable: { path: string; why: string }[];
}

/**
 * Read the units (§ 1.2 PLX) under `dir`. A repo is a git root; its apps are
 * what `appsOf` finds in its `apps/` (overview.ts; overview reads them by it
 * too), with a marker or without. `dir` is a workspace when git roots lie
 * beneath it, whatever lies above: every git root beneath it is read that is
 * a Plexus repo, which carries a marker or has an app, and the others are
 * named. Otherwise `dir` is in a repo, the nearest git root at or above it,
 * and that repo is read from its root, with no git root nested in it: that
 * is another repo, and none of its files are this repo's. A directory that
 * cannot be read, and a symbolic link to an app or a repo, are named, never
 * fatal.
 */
export async function examine(ctx: Context, dir: string, plxVersion?: string): Promise<Examination> {
  const given = resolve(dir);
  const own = await ctx.readDir(given).catch(() => []);
  let top = own.some((e) => e.name === '.git') ? given : undefined;
  const tree = top ? undefined : await overview(ctx, given, { git: false });
  if (tree && !holdsGitRoot(tree)) top = await enclosingGitRoot(ctx, dirname(given));
  if (top) {
    const repo = await directoryAt(ctx, top);
    const found = await appsOf(ctx, top);
    const rel = (path: string) => relative(top, path);
    return {
      root: top,
      inRepo: true,
      facts: await readUnits(ctx, repo, found.apps, top, plxVersion),
      skipped: [],
      links: found.links.map(rel),
      unreadable: found.unreadable.map(({ path, why }) => ({ path: rel(path), why })),
    };
  }
  const examination: Examination = { root: given, inRepo: false, facts: [], skipped: [], links: [], unreadable: [] };
  const rel = (path: string) => relative(given, path) || '.';
  const visit = async (d: Directory) => {
    if (d.unreadable) examination.unreadable.push({ path: rel(d.path), why: d.unreadable });
    if (d.symlink) examination.links.push(rel(d.path));
    if (d.gitRoot) {
      const apps = d.apps ?? [];
      if (hasMarker(d) || apps.length > 0)
        examination.facts.push(...(await readUnits(ctx, d, apps, given, plxVersion)));
      else examination.skipped.push(rel(d.path));
    }
    for (const child of d.children) await visit(child);
  };
  if (tree) await visit(tree);
  return examination;
}

/** Whether a git root lies anywhere in the walked tree, the directory itself included. */
const holdsGitRoot = (d: Directory): boolean => Boolean(d.gitRoot) || d.children.some(holdsGitRoot);

/** The nearest directory at or above `dir` that holds `.git`, if any. */
async function enclosingGitRoot(ctx: Context, dir: string): Promise<string | undefined> {
  for (let at = resolve(dir); ; at = dirname(at)) {
    const entries = await ctx.readDir(at).catch(() => []);
    if (entries.some((e) => e.name === '.git')) return at;
    if (dirname(at) === at) return undefined;
  }
}

/** A repo, its apps and its stacks, with paths relative to `base`. */
async function readUnits(
  ctx: Context,
  dir: Directory,
  apps: string[],
  base: string,
  plxVersion?: string,
): Promise<Facts[]> {
  const repo = await readRepo(
    ctx,
    dir,
    relative(base, dir.path) || '.',
    isOperations(dir) ? 'operations' : 'repo',
    plxVersion,
  );
  repo.apps = apps.map((path) => relative(dir.path, path));
  const old = await oldComposeFiles(ctx, dir.path, repo.apps);
  if (old.length > 0) repo.oldComposeFiles = old;
  const facts: Facts[] = [repo];
  for (const path of apps)
    facts.push(await readApp(ctx, await directoryAt(ctx, path), relative(base, path), relative(dir.path, path), repo));
  for (const stack of repo.stacks?.stacks ?? []) facts.push(await readStack(ctx, repo, stack, base));
  return facts;
}

/** The names a compose file of a stack goes by; `compose.dev.yaml` is none of them. */
const COMPOSE_NAMES = new Set(['compose.yaml', 'compose.yml', 'docker-compose.yaml', 'docker-compose.yml']);

/**
 * The compose files at the repo's root and at any depth under its apps, where
 * the layout before stacks had them, sorted; `node_modules` and directories
 * that start with a dot are not searched.
 */
async function oldComposeFiles(ctx: Context, root: string, apps: string[]): Promise<string[]> {
  const found: string[] = [];
  const walk = async (dir: string, deep: boolean) => {
    for (const entry of await ctx.readDir(join(root, dir)).catch(() => [])) {
      const path = dir === '.' ? entry.name : `${dir}/${entry.name}`;
      if (!entry.directory && COMPOSE_NAMES.has(entry.name)) found.push(path);
      else if (deep && entry.directory && entry.name !== 'node_modules' && !entry.name.startsWith('.'))
        await walk(path, true);
    }
  };
  await walk('.', false);
  for (const app of apps) await walk(app, true);
  return found.sort();
}

/**
 * A stack the loader found, with its marker, its compose file and the
 * `package.json` of each app it runs. The loader returns the marker's
 * frontmatter only and the compose file's images only, and reports a missing
 * or broken one as no marker; the checks need the marker's body, its
 * deviations and the reason a marker cannot be read, and the parsed services,
 * so each of the two files is read here once more, and nowhere else.
 */
async function readStack(ctx: Context, repo: RepoFacts, stack: Stack, base: string): Promise<StackFacts> {
  const loaded = repo.stacks;
  const root = loaded?.root ?? '';
  const where = relative(root, stack.dir);
  let marker: MarkerRead = {};
  try {
    marker = { declaration: parseMarker(await ctx.readFile(join(stack.dir, MARKER_FILE))) };
  } catch (error) {
    if (!isMissing(error)) marker = { problem: `${MARKER_FILE}: ${(error as Error).message}` };
  }
  const text = await ctx.readFile(stack.compose).catch(() => undefined);
  let compose: Compose | undefined;
  // What cannot be read is the loader's problem, which PLX-Stack/Compose reports.
  if (text !== undefined)
    try {
      compose = parseCompose(text, join(where, 'compose.yaml'));
    } catch {}
  const packageJsons: StackFacts['packageJsons'] = {};
  for (const { app } of stack.apps) {
    const path = join(root, 'apps', app, 'package.json');
    const manifest = await ctx.readFile(path).catch(() => undefined);
    if (manifest === undefined || app in packageJsons) continue;
    try {
      const data: unknown = JSON.parse(manifest);
      packageJsons[app] = { packageJson: isMapping(data) ? data : {} };
    } catch {
      packageJsons[app] = { problem: `apps/${app}/package.json is not JSON` };
    }
  }
  return {
    kind: 'stack',
    path: relative(base, stack.dir),
    repo,
    name: stack.name,
    dir: where,
    marker,
    ...(compose ? { compose } : {}),
    apps: stack.apps,
    repoApps: loaded?.apps ?? [],
    registries: loaded?.prefixes ?? [],
    problems: (loaded?.problems ?? []).filter((p) => p.stack === stack.name),
    environments: stack.environments,
    packageJsons,
  };
}

function markerOf(dir: Directory): MarkerRead | undefined {
  if (dir.declaration) return { declaration: dir.declaration };
  const problem = dir.problems?.find((p) => p.startsWith(`${MARKER_FILE}: `));
  return problem ? { problem } : undefined;
}

async function readRepo(
  ctx: Context,
  dir: Directory,
  path: string,
  kind: RepoFacts['kind'],
  plxVersion?: string,
): Promise<RepoFacts> {
  const marker = markerOf(dir);
  const hk = await ctx.readFile(join(dir.path, 'hk.pkl')).then(hooksWired, () => undefined);
  const tracked = await ctx
    .read('git', ['ls-files', '-z'], { cwd: dir.path })
    .then((out) => out.split('\0').filter(Boolean))
    .catch((error) => {
      if (error instanceof ExecError) return undefined;
      throw error;
    });
  const conflicted = tracked === undefined ? undefined : await filesWithConflictMarkers(ctx, dir.path);
  const sites = tracked !== undefined && crossedOver(tracked) ? await readSites(ctx, dir.path) : undefined;
  const stacks = await loadStacks(ctx, dir.path);
  const declared = await readDeclaredEnvironments(ctx, dir.path);
  return {
    kind,
    ...(tracked !== undefined && !crossedOver(tracked) ? { uncrossed: true as const } : {}),
    path,
    ...(marker ? { marker } : {}),
    tasks: await rootTasks(ctx, dir.path),
    ...(hk ? { hk } : {}),
    tracked,
    ...(conflicted?.length ? { conflicted } : {}),
    apps: [],
    stacks,
    declared,
    ...(dir.pin ? { pin: dir.pin } : {}),
    ...sites,
    ...(sites?.sites ? await templateFacts(sites.sites, plxVersion) : {}),
  };
}

/** What the checks against the templates need, where a marker lists a template and this plx is the version the root marker names. */
async function templateFacts(
  sites: readonly MarkerSite[],
  plxVersion: string | undefined,
): Promise<Pick<RepoFacts, 'templates' | 'rootAnswers' | 'templatesSkipped'>> {
  if (!sites.some((s) => (s.config?.templates?.length ?? 0) > 0)) return {};
  const root = sites.find((s) => s.dir === '.')?.config;
  if (plxVersion !== undefined && root?.version !== plxVersion) {
    const skipped = 'the markers are not checked against the templates: this plx is';
    return {
      templatesSkipped:
        root?.version === undefined
          ? `${skipped} ${plxVersion}, the root marker names no version, so there is nothing to check this plx against`
          : `${skipped} ${plxVersion}, the root marker names version ${root.version}; run the plx that version pins`,
    };
  }
  return {
    templates: await bundledTemplates(),
    ...(root
      ? {
          rootAnswers: await resolvedAnswers(templatesRoot(), {
            templates: root.templates ?? [],
            answers: root.answers,
          }),
        }
      : {}),
  };
}

let bundled: Promise<Bundled> | undefined;

/** The templates this plx bundles, each read from `templatesRoot()`, once per run. */
function bundledTemplates(): Promise<Bundled> {
  bundled ??= bundledAt(templatesRoot());
  return bundled;
}

/** The repo's sites, or why they cannot be read: a marker git tracks that is not a readable file is a finding, never a failed run. */
async function readSites(ctx: Context, repo: string): Promise<Pick<RepoFacts, 'sites' | 'sitesProblem'>> {
  try {
    return { sites: await findSites(ctx, repo) };
  } catch (error) {
    return { sitesProblem: (error as Error).message };
  }
}

/**
 * The names of the hooks an `hk.pkl` wires: the keys of its `hooks { … }` block
 * (`["pre-push"] { … }`), read as tokens with comments dropped, so that a hook
 * that is commented out, named in a string, or the name of a step inside
 * another hook is not one. Strings are read as strings in all of Pkl's forms,
 * which are `"…"`, the multi-line `"""…"""` and `#"…"#` with any number of
 * `#` (the language reference allows n of them, for both), so that braces and
 * keys inside a command are text. Only that file's own text is read, and
 * these are not seen and reported as missing: a hook defined through `amends`,
 * an imported module, a Pkl variable (`["pre-push"] = push`) or `hooks = new
 * Mapping`, a key written as `[#"pre-push"#]` or with `"""`, and an `hk.pkl`
 * at `.config/hk.pkl`. A repo that wires its hooks that way lists the
 * requirement as a deviation.
 */
function hooksWired(pkl: string): string[] {
  const tokens: { string: boolean; text: string }[] = [];
  // In the order of the alternatives: comments, strings with `#`s and multi-line ones, plain strings, words, the rest.
  const token = /\/\/.*|\/\*[\s\S]*?\*\/|(#*)"""[\s\S]*?"""\1|(#+)"[^\n]*?"\2|"(?:[^"\\\n]|\\.)*"|[\w-]+|[^\s\w]/g;
  for (const [text] of pkl.matchAll(token))
    if (!/^\/[/*]/.test(text)) {
      const plain = text.startsWith('"') && !text.startsWith('"""');
      tokens.push({ string: /^#*"/.test(text), text: plain ? text.slice(1, -1) : text });
    }
  const wired: string[] = [];
  let depth = 0;
  let inside = false;
  tokens.forEach(({ string, text }, i) => {
    if (string) return;
    if (text === '{') depth++;
    else if (text === '}') depth--;
    if (depth === 0) inside = false;
    const next = tokens.slice(i + 1, i + 4).map((t) => (t.string ? '"' : t.text));
    if (depth === 0 && text === 'hooks' && next[0] === '{') inside = true;
    const key = tokens[i + 1];
    if (inside && depth === 1 && text === '[' && next.join('') === '"]{' && key) wired.push(key.text);
  });
  return wired;
}

/**
 * The repo's root mise tasks, hidden ones included, as mise lists them, so
 * that tasks from every file mise reads count; a task counts under its name
 * and each of its aliases, as `mise run` finds it by either. A task is the
 * repo's when it is not global and either its `source` is under the repo or
 * its `dir` is the repo's root: a file the repo includes from outside it
 * (`[task_config] includes`) is named by its own path, outside, but its tasks
 * run in the repo, while a parent directory's config gives its tasks the
 * parent as their `dir`. mise names files and dirs by their canonical path,
 * and an include as written (`<repo>/../shared/tasks.toml`), so the repo is
 * compared canonically and the source once normalized. Whatever keeps the
 * list from being read (no mise on PATH, an untrusted config, output without
 * the `source` that tells the repo's tasks apart) is one problem, which
 * PLX-Repo/Verbs reports.
 */
async function rootTasks(ctx: Context, repo: string): Promise<RepoFacts['tasks']> {
  let out: string;
  try {
    out = await ctx.read('mise', ['tasks', 'ls', '--json', '--hidden'], { cwd: repo });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { problem: 'mise is not on PATH' };
    if (!(error instanceof ExecError)) return { problem: (error as Error).message };
    const lines = error.stderr
      .split('\n')
      .map((l) => l.replace(/^mise ERROR /, '').trim())
      .filter((l) => l && !/^(Version:|Run with )/.test(l));
    return { problem: lines.join(' ') || error.message };
  }
  let tasks: unknown;
  try {
    tasks = JSON.parse(out);
  } catch {
    return { problem: '`mise tasks ls --json` printed no JSON' };
  }
  if (!Array.isArray(tasks)) return { problem: '`mise tasks ls --json` printed no list' };
  const listed = tasks.filter((t) => isMapping(t) && typeof t.name === 'string');
  if (listed.some((t) => typeof t.source !== 'string'))
    return { problem: "`mise tasks ls --json` gives no task's `source`, which tells the repo's own tasks apart" };
  const roots = new Set([resolve(repo), await realpath(repo).catch(() => resolve(repo))]);
  const under = (path: string) => [...roots].some((root) => path.startsWith(`${root}/`));
  const isOwn = (task: Mapping) =>
    task.global !== true &&
    (under(resolve(String(task.source))) || (typeof task.dir === 'string' && roots.has(resolve(task.dir))));
  const names: string[] = [];
  for (const task of listed) {
    if (!isOwn(task)) continue;
    const aliases = Array.isArray(task.aliases)
      ? task.aliases.filter((a: unknown): a is string => typeof a === 'string')
      : [];
    for (const name of [task.name as string, ...aliases]) {
      // A monorepo root names its own tasks `//:<task>`; `//<project>:<task>` is a sub-project's.
      if (name.startsWith('//:')) names.push(name.slice(3));
      else if (!name.startsWith('//')) names.push(name);
    }
  }
  return { names };
}

async function readApp(ctx: Context, dir: Directory, path: string, inRepo: string, repo: RepoFacts): Promise<AppFacts> {
  const app: AppFacts = {
    kind: 'app',
    path,
    repo,
    dir: inRepo,
    marker: markerOf(dir) ?? {},
    dockerfile: await isFile(ctx, join(dir.path, 'Dockerfile')),
  };
  const stacks = repo.stacks;
  const name = basename(inRepo);
  // A stack the loader could not name is not read, so it cannot be said whether it runs the app.
  if (stacks?.apps.includes(name) && !stacks.problems.some((p) => p.code === 'no-repo-name'))
    app.inStack = !stacks.problems.some((p) => p.code === 'unused-app' && p.app === name);
  return app;
}

// --- compose's spellings -----------------------------------------------------------

/** The env files a service loads, by path, each with whether it is required (compose's default). */
function envFilesOf(service: Mapping): Map<string, boolean> {
  const { env_file: files } = service;
  const entries = files === undefined ? [] : Array.isArray(files) ? files : [files];
  const loaded = new Map<string, boolean>();
  for (const entry of entries) {
    const path = isMapping(entry) ? entry.path : entry;
    if (typeof path !== 'string') continue;
    const required = isMapping(entry) && entry.required != null ? truthy(entry.required) : true;
    loaded.set(path.replace(/^\.\//, ''), required);
  }
  return loaded;
}

const portsOf = (service: Mapping): unknown[] => (Array.isArray(service.ports) ? service.ports : []);

const renderPort = (port: unknown): string => (isMapping(port) ? JSON.stringify(port) : String(port));

/** A short port spec's parts, `[ip:][host:]container[/protocol]`, split where no `${…}` is open. */
function partsOf(spec: string): string[] {
  const parts = [''];
  let depth = 0;
  for (const ch of spec.replace(/\/(tcp|udp)$/, '')) {
    if (ch === '{') depth++;
    if (ch === '}') depth--;
    if (ch === ':' && depth === 0) parts.push('');
    else parts[parts.length - 1] += ch;
  }
  return parts;
}

/** The address a port is published on: undefined for every interface. */
function hostIpOf(port: unknown): string | undefined {
  if (isMapping(port)) return port.host_ip == null ? undefined : String(port.host_ip);
  const parts = partsOf(String(port));
  return parts.length >= 3 ? parts[0] : undefined;
}

/** The host side of a published port: '' or undefined when compose picks one. */
function hostPortOf(port: unknown): string | undefined {
  if (isMapping(port)) return port.published == null ? undefined : String(port.published);
  const parts = partsOf(String(port));
  return parts.length >= 2 ? parts[parts.length - 2] : undefined;
}

/** A port that binds the loopback variable, as the platform binds it: the loopback address, its host port, one container port, over TCP (HTTP). */
function isLoopback(port: unknown): boolean {
  if (isMapping(port))
    return (
      port.host_ip === '127.0.0.1' &&
      isLoopbackVar(String(port.published ?? '')) &&
      /^\d+$/.test(String(port.target)) &&
      (port.protocol == null || port.protocol === 'tcp')
    );
  const spec = String(port);
  const [ip, host, container, ...rest] = partsOf(spec);
  return (
    ip === '127.0.0.1' &&
    isLoopbackVar(host ?? '') &&
    /^\d+$/.test(container ?? '') &&
    rest.length === 0 &&
    !spec.endsWith('/udp')
  );
}
