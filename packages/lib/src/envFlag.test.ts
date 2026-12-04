import assert from 'node:assert/strict';
import { test } from 'node:test';
import { envFlag } from './envFlag.ts';
import { UsageError } from './version.ts';

test('a yes-or-no variable is read by its value: true and 1 are yes; unset, empty, false and 0 are no', () => {
  for (const [value, yes] of [
    ['true', true],
    ['1', true],
    [undefined, false],
    ['', false],
    ['false', false],
    ['0', false],
  ] as const)
    assert.equal(envFlag('PLX_SOME_FLAG', { PLX_SOME_FLAG: value }), yes, String(value));
});

test('any other value is a usage error that names the variable and the value', () => {
  for (const value of ['yes', 'TRUE', '2', ' true'])
    assert.throws(
      () => envFlag('PLX_SOME_FLAG', { PLX_SOME_FLAG: value }),
      (error: Error) =>
        error instanceof UsageError && error.message.includes('PLX_SOME_FLAG') && error.message.includes(value),
      value,
    );
});

test('it reads the process environment unless one is given', () => {
  process.env.PLX_SOME_FLAG = '1';
  try {
    assert.equal(envFlag('PLX_SOME_FLAG'), true);
  } finally {
    delete process.env.PLX_SOME_FLAG;
  }
});
