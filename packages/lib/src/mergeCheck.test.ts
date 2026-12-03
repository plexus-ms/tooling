import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readable } from './mergeCheck.ts';

const bytes = (text: string) => new TextEncoder().encode(text);

test('readable refuses a TOML file with any key twice in one table, and takes the same key in two tables', () => {
  assert.equal(readable('mise.toml', bytes('[tools]\nnode = "24"\nnode = "22"\n')), false);
  assert.equal(readable('a/pyproject.toml', bytes('[project]\nname = "a"\n[project]\nversion = "1"\n')), false);
  assert.equal(readable('mise.toml', bytes('[tools]\nnode = "24"\n[env]\nnode = "x"\n')), true);
});

test('readable takes every file that is not TOML, whatever it holds', () => {
  assert.equal(readable('list.txt', bytes('a = 1\na = 2\n')), true);
  assert.equal(readable('mise.toml.bak', bytes('<<<<<<<\n')), true);
});

test('readable refuses a TOML file that is not UTF-8, as TOML is', () => {
  assert.equal(readable('mise.toml', Uint8Array.from([...bytes('a = "'), 0xff, ...bytes('"\n')])), false);
});
