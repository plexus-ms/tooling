// A yes-or-no environment variable, read by its value: commander's `.env()` takes a boolean option as set whenever
// its variable is defined, `false` and the empty string included, which a workflow that hands an input through
// `env:` cannot work with.
import { UsageError } from './version.ts';

/**
 * Whether the variable `name` says yes: `true` and `1` do; unset, empty, `false` and `0` do not; any other value is a
 * usage error that names the variable and what it holds.
 */
export function envFlag(name: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const value = env[name] ?? '';
  if (value === 'true' || value === '1') return true;
  if (value === '' || value === 'false' || value === '0') return false;
  throw new UsageError(`${name} is ${JSON.stringify(value)}: say true, 1, false or 0`);
}
