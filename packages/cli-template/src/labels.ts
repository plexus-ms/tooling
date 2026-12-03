// The labels of a merge's three sides: `gitMergeFile` hands them to git, which
// writes the first and the last into a conflict's marker lines, and
// `checkedMergeFile` writes the same marker lines itself, so that a conflict
// reads the same whoever made it.

/** The labels of the three sides, in the order git merge-file takes them. */
export const LABELS = { current: 'current', old: 'old render', new: 'new render' } as const;
