// What a repo taking a version writes besides the templates' merge: the one
// workflow ref left, the housekeeping's, moved to the version. A workflow that
// mounts the sweep from this repo's reusable `_housekeeping.yml` pins it by
// the Plexus version, and no other workflow of a repo calls anything of
// plexus-ms/tooling. A pure function from a file's text to its new text; the
// root marker's `version` is written by the template step of the update
// (update.ts), and the marker's body is the repo's own. The bookkeeping of
// cutting a version, every pin the version owns, lives in `@plexus-ms/dev`.
export const HOUSEKEEPING_REF = 'plexus-ms/tooling/.github/workflows/_housekeeping.yml@';

/** Every `uses: plexus-ms/tooling/.github/workflows/_housekeeping.yml@<ref>` pinned to the version. */
export const bumpHousekeepingRef = (text: string, version: string): string =>
  text.replace(/(plexus-ms\/tooling\/\.github\/workflows\/_housekeeping\.yml)@v?[0-9.]+/g, `$1@${version}`);
