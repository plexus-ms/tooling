// deploy: launch a released artifact into an execution environment (§ 6
// PLX-Delivery). A stateless procedure, not a system:
//
//   render compose.yaml from the invoking checkout, pinning the image ref (§§ 2 and 3 PLX-App)
//   → stage it on the host → docker compose pull → compose run --rm migrate (if declared),
//     both against the staged file → swap the file into place → docker compose up -d --remove-orphans
//     → wait for web's healthcheck → on failure: restore the previous file, up -d --remove-orphans (no pull), fail
//
// Run from a checkout of the app's SOURCE repo (§ 2 PLX-App): an app repo's
// CI, or the operations repo for third-party software the tenant merely
// operates. The run shape, apps/<app>/docker/compose.yaml (or
// apps/<app>/compose.yaml), is read from there, rendered with the concrete
// image ref in place of ${PLEXUS_DEPLOYMENT_IMAGE} (and, where they are given
// and the file uses them, the display version in place of
// ${PLEXUS_DISPLAY_VERSION} and the commit sha in place of
// ${PLEXUS_COMMIT_SHA}, so a rollback restores the ones it showed),
// staged on the host, and swapped into place only once pull and migrate
// have succeeded, so the compose file on the host always names the image it
// serves, and a failed deploy leaves the host exactly as it was. Three files in the app dir, one writer
// each (PLX-Secrets): the platform playbook owns .env (its `apps` role) and
// .env.secret (its `secrets` role), this verb owns compose.yaml. Compose
// reads .env implicitly, so every command here and by a human is a bare
// `docker compose …` in the app dir.
//
// Every command sent to the host is one line of shell over ssh, carried in
// the plan and printed verbatim by the dry run, so a stranded operator copies
// the lines; the host needs bash and docker and nothing else. The ssh
// calls share one connection (ControlMaster), opened by the first and closed
// at the end. Reality is the source of truth: the previous image is read from
// the running container, never from a file this verb owns.
//
// Migrations are an artifact capability, not a host toolchain: an app that
// has them declares a one-shot `migrate` service (same image, migrate command,
// `profiles: ["migrate"]` so plain `up` never starts it). The `web` service is
// the app service by convention; it is the one the live image and the
// health status are read from, and the one that must declare a healthcheck
// (PLX-App/Healthcheck); every other service rides along with pull and up.
// A third-party app pins its image inside compose.yaml and passes no image
// ref; the file is then placed as is. Where the host already serves the same
// file with `web` running and healthy, with or without a ref, the verb ends
// there: nothing is pulled, migrated or restarted. A ref other than the live
// one that names the very image `web` runs counts as the same: a release
// tags every app's image with its commit, an unchanged app's among them, and
// restarting it for a new tag would restart every app on every release.
// The display version and the commit sha change with every release too, so
// neither restarts anything alone: an app whose image and run shape are the
// ones live keeps the file it serves, and with it the display version and the
// commit sha it was last started with (PLX-Releases).
//
// Two forms. One app, by hand or from the operations repo, as above: the host,
// the app and the image are given. A whole repo, in one environment, from the
// pipeline of an app repo (`deployEnvironment`):
//
//   the environment: given, or from the branch (`environmentOf`)
//   → the apps: the directories under apps/ of the checkout
//   → each one's deploy target: the record of the app in that environment in
//     the operations repo's inventory (deployTargets.ts); an app with no
//     record is named in one line and is no failure; one whose record sits in
//     a file without a target is a failure that names the app and the file
//   → the commit: given, or the checkout's HEAD; each app's image is
//     `<prefix>/<app>:<commit>` (§ 3 PLX-App), the whole contract with `publish`:
//     nothing else is passed in, and the app is handed the commit
//   → every app deploys as above, all at once, each in a Context of its own:
//     its narration is buffered and written as one block, under a line that
//     names the app and its target, when its deploy ends; so no two apps'
//     lines meet (-vv, whose subprocess output no buffer holds, is capped at -v)
//   → the last lines, one per app in the order of the names: `✓` or `✗`, the
//     app, and the image live or why not; the run fails if any app failed,
//     and an app's failure, a throw among it, stops no other.
//
//   plx deploy deploy@1.2.3.4 website --image ghcr.io/org/website:<sha>
//   plx deploy deploy@1.2.3.4 website --environment staging --image …   # into /opt/stacks/website-staging
//   plx -n deploy deploy@host beszel          # the ssh lines it would run
//   plx deploy --environment staging --inventory ../ops/inventory   # every app of the checkout
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import { parseDocument, visit } from 'yaml';
import {
  COMMIT_SHA_PLACEHOLDER,
  DISPLAY_VERSION_PLACEHOLDER,
  declaresHealthcheck,
  healthcheckOf,
  IMAGE_PLACEHOLDER,
  type Mapping,
  parseCompose,
} from './compose.ts';
import { Context } from './context.ts';
import {
  DEFAULT_ENVIRONMENT,
  deployLegs,
  deploymentSlug,
  readInventory,
  recordsWithoutTarget,
  selectDeployTargets,
  targetsIn,
  untargetedError,
} from './deployTargets.ts';
import { run } from './effects.ts';
import { detailOf, orAbsent } from './io.ts';
import { UsageError } from './version.ts';

export interface DeployOptions {
  /** ssh target, `deploy@host`. */
  host: string;
  app: string;
  /** The image ref to pin; empty or absent for a third-party app whose file pins its own. */
  image?: string;
  /** The string the app shows as its version, pinned in place of ${PLEXUS_DISPLAY_VERSION}; empty or absent leaves the file to compose. */
  displayVersion?: string;
  /** The commit the deployment is started from, a full hash, pinned in place of ${PLEXUS_COMMIT_SHA}; empty or absent leaves the file to compose. */
  commitSha?: string;
  /** Looks at the app container's health status, two seconds apart. */
  retries?: number;
  /** The environment deployed into; default production. Decides the app dir's slug (§ 3 PLX-Platform). */
  environment?: string;
  /** The app dir on the host; default /opt/stacks/<slug>, the platform playbook's layout. */
  appDir?: string;
  /** The app's dir in the checkout; default apps/<app>. */
  source?: string;
  /** The checkout; default the cwd. */
  dir?: string;
}

export interface Deploy {
  host: string;
  appDir: string;
  /** The compose file read, relative to the checkout. */
  compose: string;
  image?: string;
  /** The display version the deployment shows at the end: the one pinned, or the one kept where nothing was restarted. */
  displayVersion?: string;
  /** The commit sha the deployment shows at the end, pinned or kept likewise. */
  commitSha?: string;
  /** The image that was live before, from the running container. */
  previous?: string;
  /** The image live at the end, healthy or rolled back to. */
  live?: string;
  healthy: boolean;
  rolledBack: boolean;
  /** The host already served this image (or, without a ref, this file) from this run shape, healthy; nothing was pulled or restarted. */
  unchanged?: boolean;
}

const INCOMING = '.incoming';

/**
 * Pin the image ref in place of the ${PLEXUS_DEPLOYMENT_IMAGE} placeholder
 * (§ 3 PLX-App), with or without a `:?message` suffix: one literal
 * substitution, nothing else touched. A first-party file without the
 * placeholder would silently ignore the ref, and a third-party file with one
 * would ship an empty image; both are errors here, never on the host.
 */
export function renderCompose(text: string, image: string | undefined, path: string): string {
  const has = IMAGE_PLACEHOLDER.test(text);
  IMAGE_PLACEHOLDER.lastIndex = 0;
  if (image) {
    if (!has)
      throw new UsageError(
        `${path} does not reference \${PLEXUS_DEPLOYMENT_IMAGE}; an image ref was given but nothing would use it (§ 3 PLX-App)`,
      );
    return text.replace(IMAGE_PLACEHOLDER, image);
  }
  if (has) throw new UsageError(`${path} references \${PLEXUS_DEPLOYMENT_IMAGE} but no image ref was given`);
  return text;
}

/**
 * What a deployment is handed to say what it is (PLX-Releases): the display
 * version and the commit it was started from. Each is there only where one
 * was given and the compose file uses its placeholder.
 */
export interface Shown {
  displayVersion?: string;
  commitSha?: string;
}

/** One of the values of `Shown`: its placeholder, what it may hold, and what stands in for it in a comparison. */
interface Pin {
  key: keyof Shown;
  placeholder: RegExp;
  /** What a served file holds in its place, as a regular expression's source. */
  held: string;
  /** Stands in for the value where a served file is compared with a run shape. */
  sentinel: string;
}

const DISPLAY_VERSION_PIN: Pin = {
  key: 'displayVersion',
  placeholder: DISPLAY_VERSION_PLACEHOLDER,
  held: '[0-9A-Za-z][0-9A-Za-z.+_-]*',
  sentinel: 'PLEXUSDISPLAYVERSION0',
};
const COMMIT_SHA_PIN: Pin = {
  key: 'commitSha',
  placeholder: COMMIT_SHA_PLACEHOLDER,
  held: '[0-9a-f]+',
  sentinel: 'PLEXUSCOMMITSHA0',
};
const PINS = [DISPLAY_VERSION_PIN, COMMIT_SHA_PIN];

/**
 * `value` in place of every placeholder of `pin`; a file without one is
 * returned as it is. Where a placeholder is a whole unquoted YAML value, the
 * value goes in double-quoted: compose reads `1.10` or `1234e56` unquoted as
 * a number, which would show as `1.1` or `1.234e+59`.
 */
function pinValue(text: string, pin: Pin, value: string, path: string): string {
  const placeholder = new RegExp(pin.placeholder.source, 'g');
  if (!placeholder.test(text)) return text;
  const whole = new RegExp(`^${pin.placeholder.source}$`);
  const plain: [number, number][] = [];
  const doc = parseDocument(text);
  if (doc.errors.length > 0) throw new UsageError(`${path} is not valid YAML: ${doc.errors[0]?.message}`);
  visit(doc, {
    Scalar(_key, node) {
      if (node.type === 'PLAIN' && typeof node.value === 'string' && whole.test(node.value) && node.range)
        plain.push([node.range[0], node.range[1]]);
    },
  });
  let out = text;
  for (const [start, end] of plain.sort((a, b) => b[0] - a[0]))
    out = `${out.slice(0, start)}${JSON.stringify(value)}${out.slice(end)}`;
  return out.replace(new RegExp(pin.placeholder.source, 'g'), value);
}

/** What a display version may hold: safe inside any quoting compose and a shell know, and never empty. */
const DISPLAY_VERSION = /^[0-9A-Za-z][0-9A-Za-z.+_-]*$/;

/**
 * Pin the display version in place of every ${PLEXUS_DISPLAY_VERSION}
 * placeholder; without one given, or without a placeholder in the file, the
 * text is returned as it is.
 */
export function renderDisplayVersion(text: string, displayVersion: string | undefined, path: string): string {
  if (!displayVersion) return text;
  if (!DISPLAY_VERSION.test(displayVersion))
    throw new UsageError(
      `display version ${JSON.stringify(displayVersion)}: only letters, digits and . + _ - are allowed, starting with a letter or digit`,
    );
  return pinValue(text, DISPLAY_VERSION_PIN, displayVersion, path);
}

/** A full commit hash, SHA-1 or SHA-256, in lower case. */
const COMMIT_SHA = /^([0-9a-f]{40}|[0-9a-f]{64})$/;

/**
 * Pin the commit sha in place of every ${PLEXUS_COMMIT_SHA} placeholder;
 * without one given, or without a placeholder in the file, the text is
 * returned as it is. The full hash, never a short one: shortening is the
 * app's, as the `v` before a display version is.
 */
export function renderCommitSha(text: string, commitSha: string | undefined, path: string): string {
  if (!commitSha) return text;
  if (!COMMIT_SHA.test(commitSha))
    throw new UsageError(
      `commit sha ${JSON.stringify(commitSha)}: a full commit hash, 40 or 64 hex digits in lower case`,
    );
  return pinValue(text, COMMIT_SHA_PIN, commitSha, path);
}

/**
 * Whether `serving` is `shape` with any display version and any commit sha
 * pinned where those of `given` would go: what it shows (a value is absent
 * where the shape pins none), or undefined where `serving` is another file.
 * Neither value alone restarts anything: both change with every release, the
 * image with only some.
 */
export function shownBy(shape: string, given: Shown, serving: string): Shown | undefined {
  let marked = shape;
  const used: Pin[] = [];
  for (const pin of PINS) {
    if (!given[pin.key]) continue;
    const next = pinValue(marked, pin, pin.sentinel, '');
    if (next !== marked) used.push(pin);
    marked = next;
  }
  marked = marked.trimEnd();
  if (used.length === 0) return serving.trimEnd() === marked ? {} : undefined;
  // The first place of a value captures it, every later one has to repeat it.
  const groups = new Map<keyof Shown, number>();
  let source = '';
  for (const part of marked.split(new RegExp(`(${used.map((pin) => pin.sentinel).join('|')})`))) {
    const pin = used.find((u) => u.sentinel === part);
    if (!pin) {
      source += part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      continue;
    }
    const group = groups.get(pin.key);
    if (group === undefined) {
      groups.set(pin.key, groups.size + 1);
      source += `(${pin.held})`;
    } else source += `\\${group}`;
  }
  const match = new RegExp(`^${source}$`).exec(serving.trimEnd());
  if (!match) return undefined;
  return Object.fromEntries([...groups].map(([key, group]) => [key, match[group]]));
}

/** `1.4 at a1b2c3d`, as much of it as there is; '' for nothing. */
const describeShown = (shown: Shown): string =>
  [shown.displayVersion, shown.commitSha && `at ${shown.commitSha.slice(0, 7)}`].filter(Boolean).join(' ');

/** The app dir the platform playbook lays out: the deploy root and the deployment's slug (§ 3 PLX-Platform). */
export function defaultAppDir(app: string, environment: string = DEFAULT_ENVIRONMENT): string {
  return `/opt/stacks/${deploymentSlug(app, environment)}`;
}

/** Single-quote a word for a remote shell. */
export const q = (word: string): string => `'${word.replaceAll("'", "'\\''")}'`;

/** The ssh calls of one deploy, sharing a connection; each command is one line of shell. */
class Remote {
  private readonly socket = join(tmpdir(), `plx-deploy-${randomBytes(4).toString('hex')}.sock`);

  private readonly ctx: Context;
  readonly host: string;

  constructor(ctx: Context, host: string) {
    this.ctx = ctx;
    this.host = host;
  }

  private args(command: string): string[] {
    return [
      '-o',
      'ControlMaster=auto',
      '-o',
      `ControlPath=${this.socket}`,
      '-o',
      'ControlPersist=60',
      '-o',
      'StrictHostKeyChecking=accept-new',
      this.host,
      '--',
      command,
    ];
  }

  /** An effect on the host: narrated, performed unless --dry-run. */
  exec(command: string, input?: string): Promise<void> {
    return this.ctx.apply([run('ssh', this.args(command), input === undefined ? {} : { input })]);
  }

  /**
   * A read from the host: its output, or undefined under --dry-run, where no
   * host is reached. A read that is a step of the procedure (`show`) is
   * printed by the dry run like an effect, so the operator copies it too.
   */
  async read(command: string, show = false): Promise<string | undefined> {
    if (this.ctx.dryRun) {
      this.ctx.say(`${show ? '[dry-run] $' : '?'} ssh ${this.host} -- ${q(command)}`, show ? 0 : 1);
      return undefined;
    }
    return (await this.ctx.read('ssh', this.args(command))).trimEnd();
  }

  /** A check on the host: whether the command succeeds, or undefined under --dry-run. */
  async test(command: string, show = false): Promise<boolean | undefined> {
    if (this.ctx.dryRun) return this.read(command, show).then(() => undefined);
    return (await orAbsent(this.read(command, show))) !== undefined;
  }

  /** Close the shared connection; nothing to close when no call was made. */
  close(): Promise<void> {
    return this.ctx.apply([run('ssh', ['-o', `ControlPath=${this.socket}`, '-O', 'exit', this.host])]);
  }
}

/** A compose duration (Go's syntax: `1m30s`, `500ms`) in seconds, or undefined when it is not one. */
export function seconds(duration: unknown): number | undefined {
  if (typeof duration !== 'string' || !/^((\d+\.?\d*|\.\d+)(ns|us|µs|ms|s|m|h))+$/.test(duration)) return undefined;
  const unit: Record<string, number> = { ns: 1e-9, us: 1e-6, µs: 1e-6, ms: 1e-3, s: 1, m: 60, h: 3600 };
  let total = 0;
  for (const [, n, u] of duration.matchAll(/(\d+\.?\d*|\.\d+)(ns|us|µs|ms|s|m|h)/g))
    total += Number(n) * (unit[u as string] ?? 0);
  return total;
}

/**
 * Why the healthcheck would be seen healthy late, or not at all within a
 * wait of `budget` seconds: without `start_interval`, or once a short
 * `start_period` is over, Docker probes only every `interval`. Undefined when
 * the timing keys cover the wait; a value the verb cannot read is left to compose.
 */
export function slowStart(check: Mapping, budget: number): string | undefined {
  if (check.start_interval == null) return 'sets no start_interval';
  const period = check.start_period == null ? 0 : seconds(check.start_period);
  if (period !== undefined && period < budget)
    return `has a start_period of ${period}s, under the deploy's ${budget}s wait`;
  return undefined;
}

/** What every host-side step works with: one connection, the app dir's commands, and the result filled in as they go. */
interface Session {
  ctx: Context;
  remote: Remote;
  /** The app dir, quoted for the remote shell. */
  D: string;
  /** compose in the app dir, against the file it serves. */
  dc: string;
  /** compose in the app dir, against the staged file. */
  dci: string;
  /** The running `web` container's image, or nothing. */
  liveImage: string;
  image?: string;
  /**
   * Whether `serving`, the file the host serves, is this run shape with
   * `ref` pinned, whatever display version and commit sha it pins: what it
   * shows, or undefined when it is another run shape.
   */
  shows: (ref: string, serving: string) => Shown | undefined;
  /** The display version and the commit sha pinned in the staged file, if any. */
  pinned: Shown;
  result: Deploy;
}

/** Deploy from the checkout at `dir`: read, render, then the host-side steps in order. */
export async function deploy(ctx: Context, options: DeployOptions): Promise<Deploy> {
  const { host, app } = options;
  const dir = options.dir ?? '.';
  const image = options.image || undefined;
  const environment = options.environment || DEFAULT_ENVIRONMENT;
  const appDir = options.appDir || defaultAppDir(app, environment);
  const source = options.source || `apps/${app}`;
  const retries = options.retries ?? 30;

  // The run shape, from the invoking checkout (§ 2 PLX-App).
  let compose: string | undefined;
  let text = '';
  for (const candidate of [`${source}/docker/compose.yaml`, `${source}/compose.yaml`]) {
    try {
      text = await ctx.readFile(join(dir, candidate));
      compose = candidate;
      break;
    } catch {}
  }
  if (compose === undefined)
    throw new UsageError(`no compose.yaml under ${source}; run from the app's source repo (§ 2 PLX-App)`);
  const withImage = renderCompose(text, image, compose);
  const withVersion = renderDisplayVersion(withImage, options.displayVersion || undefined, compose);
  const rendered = renderCommitSha(withVersion, options.commitSha || undefined, compose);
  const pinned: Shown = {
    ...(withVersion === withImage ? {} : { displayVersion: options.displayVersion }),
    ...(rendered === withVersion ? {} : { commitSha: options.commitSha }),
  };
  // The wait's budget: `retries` looks, two seconds apart.
  const budget = retries * 2;
  const check = healthcheckOf(parseCompose(rendered, compose));
  if (!declaresHealthcheck(check))
    throw new UsageError(
      `${compose}: the web service declares no healthcheck with a test of its own, and the deploy waits for it to turn healthy (PLX-App/Healthcheck); ` +
        `the files an \`include\` names are not read, nor a service an \`extends\` takes from another file (\`file:\`), and an image's own HEALTHCHECK does not count; to use it, declare it here:\n` +
        `    healthcheck: { test: [CMD, <the image's check command>], start_period: ${budget}s, start_interval: 1s }`,
    );
  const slow = slowStart(check, budget);

  ctx.say(`→ deploying ${image ?? '<image pinned in compose.yaml>'}`);
  ctx.say(`  host:    ${host}`);
  ctx.say(`  dir:     ${appDir}`);
  ctx.say(`  compose: ${compose}`);
  if (pinned.displayVersion) ctx.say(`  display: ${pinned.displayVersion}`);
  else if (options.displayVersion)
    ctx.say(`  (${compose} does not use \${PLEXUS_DISPLAY_VERSION}; the display version is not pinned)`, 1);
  if (pinned.commitSha) ctx.say(`  commit:  ${pinned.commitSha}`);
  else if (options.commitSha)
    ctx.say(`  (${compose} does not use \${PLEXUS_COMMIT_SHA}; the commit sha is not pinned)`, 1);
  ctx.say('  health:  the healthcheck of service web, as Docker reports it');
  if (slow)
    ctx.say(
      `⚠ ${compose}: the web healthcheck ${slow}, so Docker may probe it only every interval while the deploy waits, which then sees it healthy late or rolls it back; set start_interval: 1s and start_period: ${budget}s`,
    );

  const D = q(appDir);
  // The staged compose file, read in place: --project-directory keeps .env and
  // relative paths resolving against the app dir, so pull and migrate run
  // against the new run shape while the host keeps serving from the old one.
  const dc = `cd ${D} && docker compose`;
  const s: Session = {
    ctx,
    remote: new Remote(ctx, host),
    D,
    dc,
    dci: `${dc} --project-directory . -f ${INCOMING}/compose.yaml`,
    // One `web` container is assumed, hence `head -1`: the app contract binds
    // one fixed loopback port (§ 4 PLX-App), which a second replica could not.
    liveImage: `${dc} ps -q web 2>/dev/null | head -1 | xargs -r docker inspect --format '{{.Config.Image}}' 2>/dev/null || true`,
    image,
    shows: (ref, serving) => shownBy(renderCompose(text, ref, compose as string), pinned, serving),
    pinned,
    result: {
      host,
      appDir,
      compose,
      image,
      ...pinned,
      healthy: false,
      rolledBack: false,
    },
  };
  const { result } = s;
  let staged = false;
  try {
    await stage(s, rendered);
    staged = true;
    result.previous = (await s.remote.read(s.liveImage)) || undefined;
    ctx.say(`  previous: ${result.previous ?? (ctx.dryRun ? '<read on host>' : '<none>')}`);
    if (await alreadyServing(s)) return result;
    await pullAndMigrate(s);
    const hadPrev = await swapAndUp(s);

    const started = Date.now();
    if ((await awaitHealthy(s, retries, true)) !== false) {
      result.live = (await s.remote.read(s.liveImage)) || image;
      result.healthy = true;
      if (ctx.dryRun) ctx.say('  (on failure: restore the previous compose.yaml, up -d --remove-orphans, wait again)');
      else ctx.done(`${result.live ?? 'the app'} is live and healthy`);
      return result;
    }
    ctx.say(`✗ healthcheck failed after ${Math.round((Date.now() - started) / 1000)}s; last lines from the app:`);
    const logs = await s.remote.read(`${dc} logs --no-color --tail 50 web 2>&1 || true`);
    if (logs) ctx.say(logs.replace(/^/gm, '    '));
    await rollback(s, hadPrev, retries);
    return result;
  } finally {
    // The staged run shape and the rollback copy are gone on exit, whatever
    // happened; the shared connection with them.
    if (staged) await s.remote.exec(`rm -rf ${D}/${INCOMING}`).catch(() => undefined);
    await s.remote.close().catch(() => undefined);
  }
}

/**
 * Stage the rendered file into a verb-owned dir inside the app dir; only the
 * file is written, never the dir's own mode, which the playbook set. Nothing
 * the host runs from is touched until pull and migrate have passed.
 */
async function stage(s: Session, rendered: string): Promise<void> {
  const { D } = s;
  await s.remote.exec(
    `rm -rf ${D}/${INCOMING} && mkdir -p ${D}/${INCOMING} && cat > ${D}/${INCOMING}/compose.yaml`,
    rendered,
  );
}

/**
 * The same image from the same run shape, healthy: nothing to do, and a
 * promotion that changed another app leaves this one running. Decided from
 * the host (the live container, the file it serves), never from a record.
 */
async function alreadyServing(s: Session): Promise<boolean> {
  const { ctx, result } = s;
  if (ctx.dryRun) {
    ctx.say('  (nothing more runs when the host already serves this image from this file, healthy)');
    return false;
  }
  if (result.previous === undefined) return false;
  let same: string | undefined;
  let shown: Shown = {};
  if (s.image === undefined || (result.previous === s.image && Object.keys(s.pinned).length === 0)) {
    // A third-party app passes no ref: its file pins the image, so the same
    // file with `web` running is the same deployment, and a platform repo can
    // deploy every app on every push without restarting any.
    if (!(await s.remote.test(`cd ${s.D} && cmp -s compose.yaml ${INCOMING}/compose.yaml`))) return false;
  } else {
    // Another ref, a display version or a commit sha: the same deployment
    // when the ref names the image `web` runs (pulled for its id, which
    // fetches no layer the host has) and the host serves this run shape with
    // the live ref pinned, whatever display version and commit sha it shows.
    // The host keeps its file, its ref, which names the image it serves, and
    // the two values it shows.
    if (result.previous !== s.image) {
      if (!(await sameImage(s, s.image))) return false;
      same = s.image;
    }
    const serving = await s.remote.read(`cat ${s.D}/compose.yaml`);
    const live = serving === undefined ? undefined : s.shows(result.previous, serving);
    if (live === undefined) return false;
    shown = live;
  }
  if (!(await awaitHealthy(s, 1))) return false;
  result.live = result.previous;
  result.healthy = true;
  result.unchanged = true;
  delete result.displayVersion;
  delete result.commitSha;
  Object.assign(result, shown);
  const showing = describeShown(shown);
  ctx.done(
    `${result.previous}${same ? ` (the image ${same} names)` : ''}${showing ? `, showing ${showing},` : ''} is already live and healthy; nothing to do`,
  );
  return true;
}

/** Whether `ref` names the image the `web` container runs: pulled, then compared by image id; no id is no match. */
function sameImage(s: Session, ref: string): Promise<boolean | undefined> {
  const running = `docker compose ps -q web 2>/dev/null | head -1 | xargs -r docker inspect --format '{{.Image}}' 2>/dev/null`;
  return s.remote.test(
    `cd ${s.D} && docker pull -q ${q(ref)} >/dev/null && id=$(docker image inspect --format '{{.Id}}' ${q(ref)}) && [ -n "$id" ] && [ "$id" = "$(${running})" ]`,
  );
}

/**
 * Pull → migrate (idempotent; runs only if compose.yaml declares it), both
 * against the STAGED run shape: a failure here leaves the host exactly as it
 * was. Every non-profiled service is pulled, not just `web`.
 */
async function pullAndMigrate(s: Session): Promise<void> {
  await s.remote.exec(`${s.dci} pull`);
  // `compose run` targets the service regardless of its profile; the --profile
  // flag is only needed for the existence check, since `config --services`
  // hides profiled services by default. stdin from /dev/null: `compose run`
  // is interactive by default and would wait on a terminal that is not there.
  const migrate = await s.remote.test(`${s.dci} --profile migrate config --services 2>/dev/null | grep -qx migrate`);
  if (migrate === undefined) s.ctx.say('  (if compose.yaml declares a migrate service:)');
  if (migrate !== false) await s.remote.exec(`${s.dci} run --rm migrate </dev/null`);
}

/**
 * Swap the run shape into place, keeping the previous one for rollback until
 * this run ends, and bring it up. Whether there was a previous file (undefined
 * under --dry-run).
 */
async function swapAndUp(s: Session): Promise<boolean | undefined> {
  const { D } = s;
  const hadPrev = await s.remote.test(`test -f ${D}/compose.yaml`);
  if (hadPrev !== false) await s.remote.exec(`cd ${D} && cp -p compose.yaml ${INCOMING}/compose.yaml.prev`);
  await s.remote.exec(`cd ${D} && mv ${INCOMING}/compose.yaml compose.yaml`);
  // No pull here: the new image was pulled above, the previous one is in the
  // host's cache; a rollback must never depend on the registry answering.
  // --remove-orphans: a service the new shape dropped goes with it, and a
  // rollback drops the containers a failed shape started (a dependency the
  // migrate step brought up), which would otherwise keep a stale network
  // and break the next attempt.
  await s.remote.exec(`${s.dc} up -d --remove-orphans`);
  return hadPrev;
}

/**
 * Wait for the `web` container to turn healthy, as Docker reports it from the
 * healthcheck the compose file declares (PLX-App/Healthcheck): reality, read
 * from the running container, two seconds between looks. Whether it did
 * (undefined under --dry-run, where `show` prints the line).
 */
function awaitHealthy(s: Session, attempts: number, show = false): Promise<boolean | undefined> {
  // One `web` container is assumed, hence `head -1`: the app contract binds
  // one fixed loopback port (§ 4 PLX-App), which a second replica could not.
  const status = `docker compose ps -q web 2>/dev/null | head -1 | xargs -r docker inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{end}}' 2>/dev/null`;
  return s.remote.test(
    `cd ${s.D} && for _ in $(seq 1 ${attempts}); do [ "$(${status})" = healthy ] && exit 0; sleep 2; done; exit 1`,
    show,
  );
}

/**
 * Rollback: the previous compose file, image pinned, so it is the combination
 * that was actually serving. There is something to go back to when the file
 * changed with a container running; a first deploy, or a re-deploy of the
 * very same run shape, has no previous state and fails loudly instead.
 */
async function rollback(s: Session, hadPrev: boolean | undefined, retries: number): Promise<void> {
  const { ctx, D, result } = s;
  const differs = hadPrev && (await s.remote.test(`cd ${D} && ! cmp -s compose.yaml ${INCOMING}/compose.yaml.prev`));
  if (!differs) {
    ctx.done(
      'nothing to roll back to (first deploy, or the same run shape re-deployed); manual intervention needed',
      false,
    );
    return;
  }
  await s.remote.exec(`cd ${D} && cp -p ${INCOMING}/compose.yaml.prev compose.yaml`);
  ctx.say(`↩ rolling back to ${result.previous ?? 'the previous compose.yaml'}`);
  await s.remote.exec(`${s.dc} up -d --remove-orphans`);
  result.rolledBack = true;
  if (await awaitHealthy(s, retries)) {
    result.live = result.previous;
    ctx.done(`rolled back to ${result.previous ?? 'the previous compose.yaml'}`);
  } else {
    ctx.done('rollback also unhealthy; manual intervention needed', false);
  }
}

/** What a deploy ended as, in a few words: the image live, or that it was rolled back or is not healthy. */
export function describeDeploy(d: Deploy): string {
  if (d.healthy) return d.live ?? '';
  return d.rolledBack ? `rolled back to ${d.live ?? 'the previous compose.yaml'}` : 'not healthy';
}

/** The image the naming rule gives an app at a commit: `<prefix>/<app>:<commit>` (§ 3 PLX-App). */
export const imageRef = (prefix: string, app: string, commit: string): string =>
  `${prefix.toLowerCase().replace(/\/$/, '')}/${app}:${commit}`;

/** Where the images live: IMAGE_PREFIX, else `ghcr.io/<owner of GITHUB_REPOSITORY>`. */
export function imagePrefix(env: NodeJS.ProcessEnv = process.env): string {
  if (env.IMAGE_PREFIX) return env.IMAGE_PREFIX;
  const repo = env.GITHUB_REPOSITORY;
  if (!repo) throw new UsageError('where the images live is not known: set IMAGE_PREFIX or GITHUB_REPOSITORY');
  return `ghcr.io/${repo.split('/')[0]}`;
}

export interface EnvironmentOptions {
  environment: string;
  /** The operations repo's inventory directory, as the records are read from it. */
  inventory: string;
  /** Where the images live, `<registry>/<owner>`. */
  prefix: string;
  /** The commit whose images are deployed; default the checkout's HEAD. */
  commit?: string;
  retries?: number;
  /** The checkout; default the cwd. */
  dir?: string;
}

/** How one app of the repo ended: the line it ends the run with, and its deploy where it got as far as one. */
export interface AppOutcome {
  app: string;
  host?: string;
  image?: string;
  ok: boolean;
  line: string;
  deploy?: Deploy;
}

export interface EnvironmentDeploy {
  environment: string;
  commit: string;
  /** Every app with a record in the environment, in the order of the names. */
  apps: AppOutcome[];
  /** The apps of the repo with no record in the environment. */
  without: string[];
  ok: boolean;
}

/**
 * Deploy every app of the checkout that has a record in the environment, in
 * parallel. Each app's deploy is `deploy` above with a Context of its own whose
 * narration is buffered, written as one block when the app ends. Without
 * -vv's inherited subprocess output, which no buffer holds, no two apps'
 * lines meet. An app's failure, a throw included, is its own: it ends that
 * app's block and line and no other.
 */
export async function deployEnvironment(ctx: Context, options: EnvironmentOptions): Promise<EnvironmentDeploy> {
  const { environment, prefix } = options;
  const dir = options.dir ?? '.';
  const files = await readInventory(ctx, options.inventory);
  const entries = await ctx.readDir(join(dir, 'apps')).catch(() => {
    throw new UsageError(`${dir} has no apps/: the apps of an app repo are the directories there`);
  });
  const { legs, untargeted, without } = deployLegs(
    targetsIn(selectDeployTargets(files), environment),
    entries.filter((e) => e.directory).map((e) => e.name),
    recordsWithoutTarget(files, environment),
  );
  const commit = options.commit || (await ctx.read('git', ['-C', dir, 'rev-parse', 'HEAD'])).trim();
  for (const app of without) ctx.say(`${app} has no record in ${environment}; nothing to deploy`);

  const outcomes: AppOutcome[] = await Promise.all([
    ...legs.map(async ({ app, host }): Promise<AppOutcome> => {
      const image = imageRef(prefix, app, commit);
      let text = '';
      const buffer = new Writable({
        write(chunk, _encoding, done) {
          text += chunk;
          done();
        },
      });
      const own = new Context(
        { dryRun: ctx.dryRun, verbose: Math.min(ctx.verbose, 1), quiet: ctx.quiet, yes: ctx.yes, json: ctx.json },
        { ...ctx.io, stderr: buffer },
      );
      let outcome: AppOutcome;
      try {
        const deployed = await deploy(own, {
          host,
          app,
          image,
          commitSha: commit,
          retries: options.retries,
          environment,
          dir,
        });
        outcome = {
          app,
          host,
          image,
          ok: deployed.healthy,
          line: `${app}: ${describeDeploy(deployed)}`,
          deploy: deployed,
        };
      } catch (error) {
        own.done(error instanceof Error ? error.message : String(error), false);
        outcome = { app, host, image, ok: false, line: `${app}: ${detailOf(error)}` };
      }
      ctx.io.stderr.write(`── ${app} → ${host} ──\n${text}`);
      return outcome;
    }),
    ...untargeted.map((u): AppOutcome => ({ app: u.app, ok: false, line: untargetedError([u], environment).message })),
  ]);
  outcomes.sort((a, b) => a.app.localeCompare(b.app));
  for (const o of outcomes) ctx.done(o.line, o.ok);
  return { environment, commit, apps: outcomes, without, ok: outcomes.every((o) => o.ok) };
}
