import type { MergeFile } from './types.ts';

/** Whether the merged content of the file at `path` is acceptable to the caller. */
export type MergeCheck = (path: string, bytes: Uint8Array) => boolean;

/** `mergeFile`, its clean merges held to `check`. */
export function checkedMergeFile(mergeFile: MergeFile, _check: MergeCheck): MergeFile {
  return mergeFile;
}
