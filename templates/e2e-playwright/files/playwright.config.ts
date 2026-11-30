// The suite's Playwright configuration: the specs in specs/, run in Chromium against the app that setup.ts starts.
import { defineConfig, devices } from '@playwright/test';

export default defineConfig({
  testDir: 'specs',
  globalSetup: './setup.ts',
  reporter: 'list',
  // Set by setup.ts once the app answers, before any worker reads this file; whatever it held before is replaced.
  use: { baseURL: process.env.PLX_E2E_BASE_URL },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
});
