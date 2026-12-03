// The vault's CLI, `op`, on a runner that has none: the forge's own runners
// carry no `op`, and a job with a token needs it to read the vault
// (core/vault.ts). A runner that has one, as the environment image of a runner
// host does, is left as it is. Otherwise `opOf` installs OP_VERSION into the
// job's own temporary directory (RUNNER_TEMP/op, outside the checkout), as
// 1Password documents its CLI for Linux (developer.1password.com, "Get
// started with 1Password CLI", the manual install): the zip from
// cache.agilebits.com, which holds `op` and its detached signature `op.sig`,
// and `gpg --verify op.sig op` against 1Password's signing key. The key is
// fetched from 1Password's own site (the apt repository's key file, the same
// key) into a keyring made for the job, and it is the signature's primary key
// that must be the pinned fingerprint, so that a key the download served
// instead is no key of 1Password's. Nothing is run before it verifies; after
// it, `op --version` must say the version asked for.
//
// The version is stated here and nowhere else in the code. The environment
// image pins the same version in its mise.toml (aqua:1password/cli), where
// the update bot can propose a new one; a test holds the two equal, so that
// such a pull request stays red until this constant moves with it.
import { join } from 'node:path';
import { type Context, run } from '@plexus-ms/lib';

export const OP_VERSION = '2.42.0';
/** 1Password's code-signing key (fingerprint 3FEF 9748 469A DBE1 5DA7 CA80 AC2D 6274 2012 EA22). */
export const OP_SIGNING_KEY = '3FEF9748469ADBE15DA7CA80AC2D62742012EA22';

const KEY_URL = 'https://downloads.1password.com/linux/keys/1password.asc';
/** 1Password's names for the CPU architectures of a Linux runner. */
const ARCHITECTURES: Record<string, string> = { x64: 'amd64', arm64: 'arm64', arm: 'arm', ia32: '386' };

/**
 * The command that runs the vault's CLI on this runner: `op` where the runner
 * has it, else the verified install of OP_VERSION in `temp`, whose path.
 */
export async function opOf(ctx: Context, env: NodeJS.ProcessEnv, temp: string): Promise<string> {
  // Asked without the vault's credentials, which the question needs none of.
  const asked = Object.fromEntries(Object.entries(env).filter(([name]) => !name.startsWith('OP_')));
  if (
    await ctx.read('op', ['--version'], { env: asked }).then(
      () => true,
      () => false,
    )
  )
    return 'op';
  const architecture = ARCHITECTURES[process.arch];
  if (!architecture) throw new Error(`no op for the architecture ${process.arch}`);
  const dir = join(temp, 'op');
  const [gnupg, zip, key, bin, sig] = ['gnupg', 'op.zip', 'key.asc', 'op', 'op.sig'].map((name) => join(dir, name)) as [
    string,
    string,
    string,
    string,
    string,
  ];
  ctx.say(`${ctx.dryRun ? '[dry-run] ' : ''}this runner has no op: installing ${OP_VERSION}, verified, into ${dir}`);
  await ctx.apply([
    run('mkdir', ['-p', '-m', '700', dir]),
    run('mkdir', ['-m', '700', gnupg]),
    run('curl', [
      '-fsSL',
      '--output',
      zip,
      `https://cache.agilebits.com/dist/1P/op2/pkg/v${OP_VERSION}/op_linux_${architecture}_v${OP_VERSION}.zip`,
    ]),
    run('curl', ['-fsSL', '--output', key, KEY_URL]),
    run('unzip', ['-qo', zip, '-d', dir]),
  ]);
  if (ctx.dryRun) return 'op';
  const what = `op ${OP_VERSION} from 1Password’s download`;
  await ctx.read('gpg', ['--homedir', gnupg, '--batch', '--quiet', '--import', key]);
  const status = await ctx
    .read('gpg', ['--homedir', gnupg, '--batch', '--status-fd', '1', '--verify', sig, bin])
    .catch(() => {
      throw new Error(`${what} did not pass its signature check, and is not run`);
    });
  const signer = /^\[GNUPG:\] VALIDSIG .* ([0-9A-F]{40})$/m.exec(status)?.[1];
  if (signer !== OP_SIGNING_KEY)
    throw new Error(
      `${what} is not signed by 1Password’s key ${OP_SIGNING_KEY} but by ${signer ?? 'no key'}, and is not run`,
    );
  await ctx.apply([run('chmod', ['700', bin])]);
  const said = (await ctx.read(bin, ['--version'])).trim();
  if (said !== OP_VERSION) throw new Error(`${what} says it is ${said}, not ${OP_VERSION}`);
  ctx.say(`installed op ${OP_VERSION}, signature verified`);
  return bin;
}
