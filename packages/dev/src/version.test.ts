import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Context, ExecError, UsageError, VERSIONED_REPOS } from '@plexus-ms/lib';
import { fakeIo } from './testing/fakeIo.ts';
import {
  latestTag,
  nextMinor,
  PHASES,
  phasesOf,
  preflightFinished,
  preflightRelease,
  readVersioned,
  resolveVersion,
} from './version.ts';

test('latestTag compares across both tag eras', () => {
  assert.equal(latestTag(['v0.21', '0.22.0', 'v0.9', '0.10.0']), '0.22.0');
  assert.equal(latestTag(['v0.21', 'v0.9']), 'v0.21');
  assert.equal(latestTag(['0.76.0', '0.100.0-rc.3']), '0.76.0', 'a prerelease is not a version');
  assert.equal(latestTag([]), undefined);
  assert.equal(nextMinor('0.22.0'), '0.23.0');
});

/** A fake upstream where every repo answers the same tags, except as overridden. */
function upstream(
  tags: Record<string, string[]>,
  extra: (cwd: string, args: string[]) => string | undefined = () => undefined,
  other: Record<string, (cwd: string, args: string[]) => string | undefined> = {},
) {
  const git = (cwd: string, args: string[]): string | undefined => {
    const name = cwd.split('/').pop() ?? '';
    const sub = args[0];
    if (sub === 'rev-parse' && args[1] === '--git-dir') return '.git\n';
    if (sub === 'fetch') return '';
    if (sub === 'tag') return `${(tags[name] ?? tags['*'] ?? []).join('\n')}\n`;
    if (sub === 'log') return name === 'compendium' ? 'abc fix: thing\n' : '';
    return extra(cwd, args);
  };
  return new Context({}, fakeIo({}, git, other));
}

test('readVersioned reads tags and pending commits and detects skew', async () => {
  const version = await readVersioned(upstream({ '*': ['0.1.0', 'v0.0.9'] }), '/ws/plexus-ms');
  assert.deepEqual(
    version.repos.map((r) => r.name),
    [...VERSIONED_REPOS],
  );
  assert.equal(version.last, '0.1.0');
  assert.equal(version.skew, false);
  assert.deepEqual(version.repos.find((r) => r.name === 'compendium')?.pending, ['abc fix: thing']);
  assert.deepEqual(
    phasesOf(version).map((phase) => phase.map((r) => r.name)),
    [['tooling'], ['compendium']],
    'tooling alone first, then the compendium',
  );
  assert.deepEqual(PHASES.flat(), [...VERSIONED_REPOS]);
  assert.equal(resolveVersion(version, undefined), '0.2.0');
  assert.equal(resolveVersion(version, '1.0.0'), '1.0.0');

  const skewed = await readVersioned(upstream({ '*': ['0.1.0'], tooling: ['0.1.0', '0.2.0'] }), '/ws/plexus-ms');
  assert.equal(skewed.skew, true);
  assert.equal(skewed.last, '0.2.0');
  assert.throws(
    () => resolveVersion(skewed, undefined),
    /latest tags disagree:\n {2}tooling: 0.2.0\n {2}compendium: 0.1.0[\s\S]*--to 0.2.0/,
  );
  assert.equal(resolveVersion(skewed, '0.2.0'), '0.2.0');
  // Below the latest is refused, the step from it being what tells a repo how urgent a version is.
  assert.throws(() => resolveVersion(skewed, '0.1.1'), /0\.1\.1 is below the latest version, 0\.2\.0/);
  assert.throws(() => resolveVersion(version, '0.0.9'), UsageError);
  assert.equal(resolveVersion(version, '0.1.1'), '0.1.1', 'a patch above the latest');
  assert.throws(() => resolveVersion(skewed, '1.2'), UsageError);
});

test('preflightRelease names the first offending repo', async () => {
  const state = { branch: 'main', status: '', behind: '0' };
  const ctx = upstream({ '*': ['0.1.0'] }, (cwd, args) => {
    if (!cwd.endsWith('/compendium')) return args[0] === 'rev-list' ? '0\n' : args[0] === 'status' ? '' : 'main\n';
    if (args[0] === 'rev-parse') return `${state.branch}\n`;
    if (args[0] === 'status') return state.status;
    if (args[0] === 'rev-list') return `${state.behind}\n`;
    return undefined;
  });
  const version = await readVersioned(ctx, '/ws/plexus-ms');
  await preflightRelease(ctx, version);
  state.behind = '2';
  await assert.rejects(preflightRelease(ctx, version), /compendium is 2 commit\(s\) behind origin\/main/);
  state.status = ' M x\n';
  await assert.rejects(preflightRelease(ctx, version), /compendium has uncommitted changes/);
  state.branch = 'feature';
  await assert.rejects(preflightRelease(ctx, version), /compendium is on 'feature'/);
});

/** A fake upstream whose `ls-remote` and `gh release view` answer as given: a string is an answer, an Error is thrown. */
function finishing(
  tags: Record<string, string[]>,
  origin: (cwd: string) => string | Error,
  gh: (cwd: string) => string | Error,
) {
  const asked: string[] = [];
  const answer = (made: string | Error): string => {
    if (made instanceof Error) throw made;
    return made;
  };
  const ctx = upstream(
    tags,
    (cwd, args) => {
      if (args[0] !== 'ls-remote') return undefined;
      asked.push(cwd.split('/').pop() ?? '');
      return answer(origin(cwd));
    },
    { gh: (cwd) => answer(gh(cwd)) },
  );
  return { ctx, asked };
}

test('preflightFinished skips a repo never tagged: a first cut is not blocked', async () => {
  const { ctx, asked } = finishing(
    { tooling: [], compendium: ['0.1.0'] },
    () => 'abc\trefs/tags/0.1.0\n',
    () => 'true\n',
  );
  await preflightFinished(ctx, await readVersioned(ctx, '/ws/plexus-ms'), '0.2.0');
  assert.deepEqual(asked, ['compendium'], 'origin is asked of the tagged repo only');
});

test('preflightFinished reads a failure to ask origin as a failure, not as a missing tag', async () => {
  const { ctx } = finishing(
    { '*': ['0.1.0'] },
    () => new ExecError('git ls-remote', 128, 'fatal: unable to access origin'),
    () => 'true\n',
  );
  const versioned = await readVersioned(ctx, '/ws/plexus-ms');
  await assert.rejects(preflightFinished(ctx, versioned, '0.2.0'), (error) => {
    assert.ok(error instanceof ExecError, String(error));
    assert.match(error.message, /unable to access origin/);
    return true;
  });
  const missing = finishing(
    { '*': ['0.1.0'] },
    () => new ExecError('git ls-remote', 2, ''),
    () => 'true\n',
  );
  await assert.rejects(
    preflightFinished(missing.ctx, await readVersioned(missing.ctx, '/ws/plexus-ms'), '0.2.0'),
    /tooling: 0\.1\.0 is half cut: its tag is not on origin/,
  );
});

test('preflightFinished says a release that could not be read could not be read, with the reason, and a missing one is missing', async () => {
  const unreadable = finishing(
    { '*': ['0.1.0'] },
    () => 'abc\trefs/tags/0.1.0\n',
    () => new ExecError('gh release view', 1, 'HTTP 502: Bad Gateway'),
  );
  await assert.rejects(
    preflightFinished(unreadable.ctx, await readVersioned(unreadable.ctx, '/ws/plexus-ms'), '0.2.0'),
    (error) => {
      const message = (error as Error).message;
      assert.match(message, /tooling: the release of 0\.1\.0 could not be read: HTTP 502/);
      assert.match(message, /nothing is known of whether 0\.1\.0 was finished; retry/);
      assert.doesNotMatch(message, /half cut|--to/, 'a version is not called half cut on that evidence');
      return true;
    },
  );
  const missing = finishing(
    { '*': ['0.1.0'] },
    () => 'abc\trefs/tags/0.1.0\n',
    () => new ExecError('gh release view', 1, 'release not found'),
  );
  await assert.rejects(
    preflightFinished(missing.ctx, await readVersioned(missing.ctx, '/ws/plexus-ms'), '0.2.0'),
    /tooling: 0\.1\.0 is half cut: its tag has no GitHub release/,
  );
});
