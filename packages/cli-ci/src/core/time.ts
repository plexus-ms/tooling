// The clock, in one place: deadlines as absolute UTC times (what the instance
// labels and the sweep compare). Pure, so that the tests pin the arithmetic.

/** `2026-11-04T10:40:27Z`, the shape every label and log line uses. */
export function iso(at: Date): string {
  return at.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

/** The absolute time `minutes` from `now`. */
export function deadline(now: Date, minutes: number): string {
  return iso(new Date(now.getTime() + minutes * 60_000));
}
