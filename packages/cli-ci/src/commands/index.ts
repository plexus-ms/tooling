// Every command of plx-ci, in the order `plx-ci --help` lists them. Same rule
// as plx: a command module maps argv onto core/ and nothing more, and the
// logic, the planning and the tests live in core/. The universal commands
// come first, in the order a run uses them: setup prepares a job, and the
// others read the strategy; `image`, which an app's own publish script runs,
// reads none and follows publish; `hybrid` holds what only that strategy
// needs. The display versions, opt-in per repo, read no strategy and sit
// where a release uses them, after publish.
import type { Command } from 'commander';
import { register as displayVersions } from './displayVersions.ts';
import { register as hybrid } from './hybrid.ts';
import { register as image } from './image.ts';
import { register as plan } from './plan.ts';
import { register as publish } from './publish.ts';
import { register as setup } from './setup.ts';

export const commands: ((program: Command) => void)[] = [setup, plan, publish, image, displayVersions, hybrid];
