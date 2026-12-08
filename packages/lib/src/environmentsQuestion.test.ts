// What the two repo templates do about a repo's environments and its first branch: both ask `environments`, a
// structured answer the engine hands on as it was given, and both are born on `main` whatever git is configured to.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { renderBundled } from './testing/bundled.ts';

const REPOS = ['repo-turbo', 'repo-operations'];

const TWO = {
  staging: { promotes_from: 'main', auto_promote: true },
  production: { promotes_from: 'staging' },
};

test('a repo template asks for the environments, and the default declares none', async () => {
  for (const name of REPOS) {
    const result = await renderBundled([name], { tenant: 'acme' });
    assert.deepEqual(result.errors, [], name);
    assert.deepEqual(result.answers.environments, {}, name);
  }
});

test('the declaration given is the answer, nested values and all, unchanged', async () => {
  for (const name of REPOS) {
    const result = await renderBundled([name], { tenant: 'acme', environments: TWO });
    assert.deepEqual(result.errors, [], name);
    assert.deepEqual(result.answers.environments, TWO, name);
  }
});

test('an answer written as YAML text is read as the declaration', async () => {
  const text = 'staging: {promotes_from: main, auto_promote: true}\nproduction: {promotes_from: staging}\n';
  for (const name of REPOS)
    assert.deepEqual((await renderBundled([name], { tenant: 'acme', environments: text })).answers.environments, TWO);
});

test('a package repo, which has no stack, is not asked', async () => {
  const result = await renderBundled(['repo-turbo'], { tenant: 'acme', publishes_packages: true });
  assert.equal('environments' in result.answers, false);
});

test('a new repo is born on main, whatever git is configured to name its first branch', async () => {
  for (const name of REPOS) {
    const [init] = (await renderBundled([name], { tenant: 'acme' })).birth.map((b) => b.command);
    assert.equal(init?.[0], 'git');
    const dir = mkdtempSync(join(tmpdir(), 'plx-birth-'));
    try {
      // No configuration at all: not the user's, not the system's, so `init.defaultBranch` is unset and git says master.
      const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', HOME: dir };
      execFileSync(init?.[0] ?? '', init?.slice(1) ?? [], { cwd: dir, env, stdio: 'ignore' });
      const head = execFileSync('git', ['symbolic-ref', '--short', 'HEAD'], { cwd: dir, env, encoding: 'utf8' });
      assert.equal(head.trim(), 'main', name);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});
