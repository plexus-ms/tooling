// Every command of plx-ci, in the order `plx-ci --help` lists them. Same rule
// as plx: a command module maps argv onto core/ and nothing more, and the
// logic, the planning and the tests live in core/. In the order a job uses
// them: setup prepares a job, and `image` is what the repo's publish verb runs
// at the checkout's root; `hybrid` holds what the transition keeps of the
// removed strategy.
import type { Command } from 'commander';
import { register as hybrid } from './hybrid.ts';
import { register as image } from './image.ts';
import { register as setup } from './setup.ts';

export const commands: ((program: Command) => void)[] = [setup, image, hybrid];
