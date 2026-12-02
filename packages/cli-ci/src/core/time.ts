// Stays for the transition of the consumers that have not migrated; the issues
// labelled Contraction track its removal.
//
// The clock, in one place: absolute UTC times, the shape of the instance labels
// the sweep compares. Pure, so that the tests pin it.

/** `2026-11-04T10:40:27Z`, the shape every label and log line uses. */
export function iso(at: Date): string {
  return at.toISOString().replace(/\.\d{3}Z$/, 'Z');
}
