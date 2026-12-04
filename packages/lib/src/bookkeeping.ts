// What a repo taking a version writes besides the templates' merge: the
// sweep's workflow ref, moved to the version where a workflow the repo wrote by
// hand calls this repo's reusable `_housekeeping.yml`. A rendered mount's ref
// moves with the template merge, and a hand-written call of any other workflow
// of the upstream is left at the tag that still holds the file. A pure
// function from a file's text to its new text; the
// root marker's `version` is written by the template step of the update
// (update.ts), and the marker's body is the repo's own. The bookkeeping of
// cutting a version, every pin the version owns, lives in `@plexus-ms/dev`.
export const HOUSEKEEPING_REF = 'plexus-ms/tooling/.github/workflows/_housekeeping.yml@';

/** Every `uses: plexus-ms/tooling/.github/workflows/_housekeeping.yml@<ref>` pinned to the version. */
export const bumpHousekeepingRef = (text: string, version: string): string =>
  text.replace(/(plexus-ms\/tooling\/\.github\/workflows\/_housekeeping\.yml)@v?[0-9.]+/g, `$1@${version}`);
