// This file is the repo's own, written at the suite's birth and never touched by an update: what the app's run needs
// beyond what setup.ts does, as its Needs says; setup.ts calls it once the server's port is picked, before the database.
import type { Needs, Run } from './setup.ts';

export default function needs(_run: Run): Needs {
  return {};
}
