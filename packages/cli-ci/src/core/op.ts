// The vault's CLI, `op`, on a runner that has none: the forge's own runners
// carry no `op`, and a job with a credential needs it to read the vault
// (core/vault.ts). A runner that has one, as the environment image of a runner
// host does, is left as it is. Otherwise `opOf` installs OP_VERSION into the
// job's own temporary directory (RUNNER_TEMP/op, outside the checkout), as
// 1Password documents its CLI for Linux (developer.1password.com, "Get
// started with 1Password CLI", the manual install): the zip from
// cache.agilebits.com, which holds `op` and its detached signature `op.sig`,
// and `gpg --verify op.sig op` against 1Password's signing key. The key is
// fetched from 1Password's own site (the apt repository's key file, the same
// key), and it is the signature's primary key that must be the pinned
// fingerprint, so that a key the download served instead is no key of
// 1Password's.
//
// What is run before the signature verifies is only curl, unzip and gpg, and
// none of them can be made to run what the zip holds: the keyring is made and
// the key imported before the zip is opened; unzip takes the two members `op`
// and `op.sig` by name and nothing else, into a directory of their own; gpg
// runs with `--no-options`, which reads no configuration file, and
// `--no-autostart`, which starts no gpg-agent or dirmngr (neither is needed
// to import a public key or verify a signature); and none of the four, nor
// the installed op asked for its version, sees the vault's credentials
// (OP_*). `op` itself is run only after it verifies.
//
// The version is stated here and nowhere else in the code. The environment
// image pins the same version in its mise.toml (aqua:1password/cli); a person
// moves the two together, and a test holds them equal.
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
 * has it, else the verified install of OP_VERSION under `temp`, whose path.
 */
export async function opOf(ctx: Context, env: NodeJS.ProcessEnv, temp: string): Promise<string> {
  // Everything below is started without the vault's credentials, which none of it needs.
  const clean = Object.fromEntries(Object.entries(env).filter(([name]) => !name.startsWith('OP_')));
  // A plan step's environment is laid over the process's, so there the credentials are blanked; a read's replaces it.
  const blank = Object.fromEntries(
    Object.keys(env)
      .filter((name) => name.startsWith('OP_'))
      .map((name) => [name, undefined]),
  );
  if (
    await ctx.read('op', ['--version'], { env: clean }).then(
      () => true,
      () => false,
    )
  )
    return 'op';
  const architecture = ARCHITECTURES[process.arch];
  if (!architecture) throw new Error(`no op for the architecture ${process.arch}`);
  const dir = join(temp, 'op');
  const [gnupg, downloads, unpacked] = ['gnupg', 'download', 'bin'].map((name) => join(dir, name)) as [
    string,
    string,
    string,
  ];
  const [zip, key] = [join(downloads, 'op.zip'), join(downloads, 'key.asc')];
  const [bin, sig] = [join(unpacked, 'op'), join(unpacked, 'op.sig')];
  const what = `op ${OP_VERSION} from 1Password’s download`;
  const gpg = ['--no-options', '--no-autostart', '--homedir', gnupg, '--batch'];
  const download = (to: string, url: string) =>
    run('curl', ['-fsSL', '--proto', '=https', '--retry', '3', '--output', to, url], { env: blank });
  ctx.say(`${ctx.dryRun ? '[dry-run] ' : ''}this runner has no op: installing ${OP_VERSION}, verified, into ${dir}`);
  try {
    await ctx.apply([
      run('mkdir', ['-p', '-m', '700', dir], { env: blank }),
      run('mkdir', ['-m', '700', gnupg, downloads, unpacked], { env: blank }),
      download(
        zip,
        `https://cache.agilebits.com/dist/1P/op2/pkg/v${OP_VERSION}/op_linux_${architecture}_v${OP_VERSION}.zip`,
      ),
      download(key, KEY_URL),
    ]);
    if (ctx.dryRun) return 'op';
    await ctx.read('gpg', [...gpg, '--quiet', '--import', key], { env: clean });
    // Only the two members, whatever else the zip holds, into a directory that holds nothing else.
    await ctx.apply([run('unzip', ['-qo', zip, 'op', 'op.sig', '-d', unpacked], { env: blank })]);
    const status = await ctx
      .read('gpg', [...gpg, '--status-fd', '1', '--verify', sig, bin], { env: clean })
      .catch(() => {
        throw new Error(`${what} did not pass its signature check, and is not run`);
      });
    const signer = /^\[GNUPG:\] VALIDSIG .* ([0-9A-F]{40})$/m.exec(status)?.[1];
    if (signer !== OP_SIGNING_KEY)
      throw new Error(
        `${what} is not signed by 1Password’s key ${OP_SIGNING_KEY} but by ${signer ?? 'no key'}, and is not run`,
      );
    await ctx.apply([run('chmod', ['700', bin], { env: blank })]);
    const said = (await ctx.read(bin, ['--version'], { env: clean })).trim();
    if (said !== OP_VERSION) throw new Error(`${what} says it is ${said}, not ${OP_VERSION}`);
  } catch (error) {
    const missing = error as { code?: string; path?: string };
    if (missing.code === 'ENOENT')
      throw new Error(`cannot install op: ${missing.path ?? 'a tool'} is not on this runner`);
    throw error;
  }
  ctx.say(`installed op ${OP_VERSION}, signature verified`);
  return bin;
}
