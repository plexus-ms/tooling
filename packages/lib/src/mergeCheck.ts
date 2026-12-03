// mergeCheck: what plx holds each merged file to (sync.ts), through the
// engine's check of a clean merge (`checkedMergeFile` of
// @plexus-ms/cli-template). git merges lines, and a template that starts to
// render a key a repo already has elsewhere in the file merges clean into a
// file that holds the key twice; mise refuses such a mise.toml, and every task
// of the repo fails. Held to this check, that merge is a conflict between
// markers instead, at the template's line, which a person resolves.
//
// A file named `*.toml` must be UTF-8 and parse as TOML, which refuses a key defined twice
// in one table among other errors; every other file passes. It holds for every
// TOML file a template renders and for every key, not for one tool.
import type { MergeCheck } from '@plexus-ms/cli-template';
import { parse } from 'smol-toml';

/** Whether a merged file is one its reader takes: a TOML file parses. */
export const readable: MergeCheck = (path, bytes) => {
  if (!path.endsWith('.toml')) return true;
  try {
    parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    return true;
  } catch {
    return false;
  }
};
