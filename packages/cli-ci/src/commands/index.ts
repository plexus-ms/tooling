// Every command of plx-ci, in the order `plx-ci --help` lists them. Same rule
// as plx: a command module maps argv onto core/ and nothing more, and the
// logic, the planning and the tests live in core/. In the order a job uses
// them: setup prepares a job, and `image` is what an app's own publish script
// runs; the display versions, opt-in per repo, follow where a release uses
// them, and `hybrid` holds what only that strategy needs.
import type { Command } from 'commander';
import { register as displayVersions } from './displayVersions.ts';
import { register as hybrid } from './hybrid.ts';
import { register as image } from './image.ts';
import { register as setup } from './setup.ts';

export const commands: ((program: Command) => void)[] = [setup, image, displayVersions, hybrid];
