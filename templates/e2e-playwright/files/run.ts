// This file is the repo's own, written at the suite's birth and never touched by an update: what the app's run needs
// beyond what setup.ts does, as its Needs says; setup.ts calls it once the server's port is picked, before the database.
import type { Needs, Run } from './setup.ts';

/**
 * As generated, nothing. DATABASE_URL, PORT, HOSTNAME, PLX_E2E_BASE_URL and NODE_ENV are the setup's to give, and a
 * run.ts that sets one fails the run. A variable this file reads from outside the run reaches it only where a turbo.json
 * of the suite's, which extends the root's ("extends": ["//"]), names it for the e2e task, in `env` (hashed) or
 * `passThroughEnv`, after "$TURBO_EXTENDS$".
 */
export default function needs(_run: Run): Needs {
  return {};
}
