// plx overview [dir]: an at-a-glance map of a folder of repos.
//
// The reader is lib's `overview`; this file maps the argument onto it and
// renders the tree. Each directory that carries a facet is annotated:
//
//   [<branch><* if dirty> <tag> → <remote>]   git: tag = latest on the default branch;
//                                             --sync fetches first and adds ↓<behind> ↑<ahead>
//   [not crossed over, pins plx <version>]    a repo in which git tracks an answers file, at any
//                                             depth, which `plx update` refuses; its kind is not
//                                             shown, since its markers do not say it yet
//   [repo <plexus version>]                   a Plexus repo (a git root with PLEXUS.md or an
//   [operations <plexus version>]             app), on the version its root marker names, else
//                                             the one its plx pin names; the operations repo
//                                             by the templates its marker lists
//   [app <profile>]                           an app (a directory in a repo's apps/ that holds
//                                             one, as doctor finds it), with the profile its
//                                             marker states; it is on its repo's version
//   [templates <name>, ...]                   the templates its marker lists, where it lists some
//   [symbolic link, not followed]             a link in a repo's apps/, or to a repo
//   [! cannot be read: <why>]                 a directory whose entries could not be read
import { resolve } from 'node:path';
import { type Directory, type Kind, overview, unitsOf } from '@plexus-ms/lib';
import type { Command } from 'commander';
import { contextOf } from '../program.ts';
import { colorByDefault, type Style, style } from '../style.ts';

export function register(program: Command): void {
  program
    .command('overview')
    .description(
      'map the git repos and the Plexus units under a directory: the version each is on and the templates its markers list',
    )
    .argument('[dir]', 'directory to map', '.')
    .option('-s, --sync', 'fetch every repo first, to show branches behind (or ahead of) their upstream')
    .option('--color', 'colour the tree even when piped')
    .option('--no-color', 'never colour the tree')
    .action(async (dir: string, opts: { sync?: boolean; color?: boolean }, command: Command) => {
      const ctx = contextOf(command);
      const tree = await overview(ctx, resolve(dir), { fetch: opts.sync ?? false });
      const s = style(opts.color ?? colorByDefault());
      ctx.result(tree, (t) => renderTree(t, s));
    });
}

export function renderTree(root: Directory, s: Style): string {
  const kinds = new Map(unitsOf(root).map((u) => [u.dir, u.kind]));
  const annotate = (dir: Directory) => annotation(dir, kinds.get(dir), s);
  const lines = [`${s.bold(`${root.name}/`)}${annotate(root)}`];
  const walk = (dir: Directory, prefix: string) => {
    dir.children.forEach((child, i) => {
      const last = i === dir.children.length - 1;
      lines.push(`${s.dim(`${prefix}${last ? '└─ ' : '├─ '}`)}${s.bold(`${child.name}/`)}${annotate(child)}`);
      walk(child, `${prefix}${last ? '   ' : '│  '}`);
    });
  };
  walk(root, '');
  if (root.children.length === 0 && !annotate(root))
    lines.push(s.dim(`(no git repos or Plexus units found under ${root.path})`));
  return lines.join('\n');
}

function annotation(dir: Directory, kind: Kind | undefined, s: Style): string {
  const tags: string[] = [];
  if (dir.git) {
    const { branch, dirty, tag, remote, ahead, behind } = dir.git;
    // Pieces coloured one by one: a nested reset would end the green at the star.
    const drift = `${behind ? ` ↓${behind}` : ''}${ahead ? ` ↑${ahead}` : ''}`;
    const rest = `${tag ? ` ${tag}` : ''}${remote ? ` → ${remote}` : ''}]`;
    tags.push(`${s.ok(`[${branch}`)}${dirty ? s.warn('*') : ''}${drift ? s.warn(drift) : ''}${s.ok(rest)}`);
  }
  if (dir.uncrossed) tags.push(s.info(`[not crossed over${dir.pin ? `, pins plx ${dir.pin}` : ''}]`));
  else if (kind) {
    const detail = kind === 'app' ? dir.declaration?.profile : (dir.config?.version ?? dir.pin);
    tags.push(s.bold(`[${kind}${detail ? ` ${detail}` : ''}]`));
  }
  if (dir.config?.templates?.length) tags.push(s.note(`[templates ${dir.config.templates.join(', ')}]`));
  if (dir.symlink) tags.push(s.dim('[symbolic link, not followed]'));
  if (dir.unreadable) tags.push(s.warn(`[! cannot be read: ${dir.unreadable}]`));
  for (const p of dir.problems ?? []) tags.push(s.warn(`[! ${p}]`));
  return tags.length ? ` ${tags.join(' ')}` : '';
}
