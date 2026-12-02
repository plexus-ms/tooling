// Stays for the transition of the consumers that have not migrated; the issues
// labelled Contraction track its removal.
//
// The cloud's instances, through the exo CLI's raw API calls (`exo x <operation>`): one
// operation each, so that a key holds exactly the operations the daily sweep
// names, where the CLI's own commands end in reads
// the key has no business holding. Reads go through ctx.read, effects
// through ctx.effect, so a dry run lists them and performs none. The key is
// in the environment (EXOSCALE_API_KEY, EXOSCALE_API_SECRET), never on argv.
import type { Context } from '@plexus-ms/lib';
import { run } from '@plexus-ms/lib';

export interface Instance {
  id: string;
  name: string;
  state: string;
  publicIp?: string;
  createdAt: string;
  labels: Record<string, string>;
}

export interface Operation {
  id: string;
  state: string;
}

export class Exo {
  readonly ctx: Context;
  readonly zone: string;
  readonly server: string;

  constructor(ctx: Context, zone: string) {
    this.ctx = ctx;
    this.zone = zone;
    this.server = `https://api-${zone}.exoscale.com/v2`;
  }

  private args(operation: string, rest: string[] = []): string[] {
    return ['x', operation, ...rest, '--server', this.server, '--raw'];
  }

  private async read(operation: string, rest: string[] = []): Promise<unknown> {
    return JSON.parse(await this.ctx.read('exo', this.args(operation, rest)));
  }

  /** An effect with a result: the operation the API answers with, or undefined under --dry-run. */
  private async effect(operation: string, rest: string[] = [], input?: string): Promise<Operation | undefined> {
    const out = await this.ctx.effect(run('exo', this.args(operation, rest), input === undefined ? {} : { input }));
    if (out === undefined) return undefined;
    const data = JSON.parse(out) as Operation;
    return { id: data.id, state: data.state };
  }

  async listInstances(): Promise<Instance[]> {
    const data = (await this.read('list-instances')) as { instances?: RawInstance[] };
    return (data.instances ?? []).map(instanceOf);
  }

  deleteInstance(id: string): Promise<Operation | undefined> {
    return this.effect('delete-instance', [id]);
  }
}

interface RawInstance {
  id: string;
  name: string;
  state: string;
  'public-ip'?: string;
  'created-at': string;
  labels?: Record<string, string>;
}

export function instanceOf(raw: RawInstance): Instance {
  return {
    id: raw.id,
    name: raw.name,
    state: raw.state,
    publicIp: raw['public-ip'],
    createdAt: raw['created-at'],
    labels: raw.labels ?? {},
  };
}
