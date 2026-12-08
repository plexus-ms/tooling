import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildProgram } from '../program.ts';
import { askedOf } from './update.ts';

test('the version to take and the asking come from the environment where no flag names them, and a flag wins', () => {
  assert.deepEqual(askedOf({}, {}), { now: false });
  assert.deepEqual(askedOf({}, { PLX_UPDATE_TO: '0.7.0', PLX_UPDATE_NOW: 'true' }), { to: '0.7.0', now: true });
  assert.deepEqual(askedOf({}, { PLX_UPDATE_TO: '0.7.0', PLX_UPDATE_NOW: '1' }), { to: '0.7.0', now: true });
  assert.deepEqual(askedOf({ to: '0.8.0', now: true }, { PLX_UPDATE_TO: '0.7.0', PLX_UPDATE_NOW: 'false' }), {
    to: '0.8.0',
    now: true,
  });
});

test('an empty value names no version and a false one asks for nothing, as a workflow that hands an input through env: needs', () => {
  assert.deepEqual(askedOf({}, { PLX_UPDATE_TO: '', PLX_UPDATE_NOW: '' }), { now: false });
  assert.deepEqual(askedOf({}, { PLX_UPDATE_NOW: 'false' }), { now: false });
  assert.deepEqual(askedOf({}, { PLX_UPDATE_NOW: '0' }), { now: false });
});

test('--to with an empty value stays the usage error it is, whatever the environment says', () => {
  assert.deepEqual(askedOf({ to: '' }, { PLX_UPDATE_TO: '0.7.0' }), { to: '', now: false });
});

test('a value that says neither yes nor no is a usage error naming the variable, even where --now is given', () => {
  assert.throws(() => askedOf({}, { PLX_UPDATE_NOW: 'maybe' }), /PLX_UPDATE_NOW/);
  assert.throws(() => askedOf({ now: true }, { PLX_UPDATE_NOW: 'maybe' }), /PLX_UPDATE_NOW/);
});

test('its help names both variables', () => {
  const help =
    buildProgram()
      .commands.find((c) => c.name() === 'update')
      ?.helpInformation() ?? '';
  assert.match(help, /PLX_UPDATE_TO/);
  assert.match(help, /PLX_UPDATE_NOW/);
});
