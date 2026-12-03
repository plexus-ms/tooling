// The vault's CLI, `op`, for a runner that has none.
import type { Context } from '@plexus-ms/lib';

export const OP_VERSION = '2.42.0';
export const OP_SIGNING_KEY = '3FEF9748469ADBE15DA7CA80AC2D62742012EA22';

export async function opOf(_ctx: Context, _env: NodeJS.ProcessEnv, _temp: string): Promise<string> {
  return 'op';
}
