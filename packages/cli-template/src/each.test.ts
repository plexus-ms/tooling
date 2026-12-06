// A file rendered once per item of a list: the manifest's `each` names, by the
// file's source path, a variable of the template's scope that holds a list,
// and the file is rendered for every item with `_item` bound to it.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { render } from './index.ts';
import { listing, template } from './testing/trees.ts';

const fruits =
  'name: basket\nquestions:\n  fruits:\n    type: yaml\n    default: []\neach:\n  "{{ _item.name }}.txt.jinja": fruits\n';
const file = { '{{ _item.name }}.txt.jinja': 'A {{ _item.colour }} {{ _item.name }}.' };

test('a file listed under each is rendered once per item, with _item bound in its path and its text', () => {
  const result = render([template(fruits, file)], {
    fruits: [
      { name: 'apple', colour: 'red' },
      { name: 'pear', colour: 'green' },
    ],
  });
  assert.deepEqual(result.errors, []);
  assert.deepEqual(listing(result.tree), { 'apple.txt': 'A red apple.', 'pear.txt': 'A green pear.' });
});

test('an empty list renders the file nowhere', () => {
  const result = render([template(fruits, file)], { fruits: [] });
  assert.deepEqual(result.errors, []);
  assert.deepEqual(listing(result.tree), {});
});

test('the policy of the source applies to every path it renders to', () => {
  const manifest = `${fruits}policies:\n  "{{ _item.name }}.txt.jinja": birth-only\n`;
  const result = render([template(manifest, file)], {
    fruits: [
      { name: 'apple', colour: 'red' },
      { name: 'pear', colour: 'green' },
    ],
  });
  assert.deepEqual(result.errors, []);
  assert.deepEqual(
    [...result.files],
    [
      ['apple.txt', { template: 'basket', policy: 'birth-only' }],
      ['pear.txt', { template: 'basket', policy: 'birth-only' }],
    ],
  );
});

test('an item whose path renders empty is skipped, as any file whose name renders empty is', () => {
  const manifest =
    'name: basket\nreads:\n  fruits:\neach:\n  "{% if _item.ripe %}{{ _item.name }}.txt{% endif %}.jinja": fruits\n';
  const result = render([template(manifest, { '{% if _item.ripe %}{{ _item.name }}.txt{% endif %}.jinja': 'ripe' })], {
    fruits: [
      { name: 'apple', ripe: true },
      { name: 'pear', ripe: false },
    ],
  });
  assert.deepEqual(result.errors, []);
  assert.deepEqual(listing(result.tree), { 'apple.txt': 'ripe' });
});

test('the list may be a read that a given answer supplies', () => {
  const manifest = 'name: basket\nreads:\n  fruits:\neach:\n  "{{ _item }}.txt.jinja": fruits\n';
  const result = render([template(manifest, { '{{ _item }}.txt.jinja': '{{ _item }}' })], { fruits: ['apple'] });
  assert.deepEqual(result.errors, []);
  assert.deepEqual(listing(result.tree), { 'apple.txt': 'apple' });
});

test('a file not listed under each sees no _item', () => {
  const result = render([template(fruits, { ...file, 'plain.txt.jinja': '{{ _item }}' })], { fruits: [] });
  assert.equal(result.errors.length, 1);
  assert.match(result.errors[0]?.message ?? '', /_item/);
  assert.equal(result.errors[0]?.path, 'files/plain.txt.jinja');
});

test('two items that render to one path are an error naming the source', () => {
  const manifest = 'name: basket\nreads:\n  fruits:\neach:\n  "fruit.txt.jinja": fruits\n';
  const result = render([template(manifest, { 'fruit.txt.jinja': '{{ _item }}' })], { fruits: ['apple', 'pear'] });
  assert.equal(result.errors.length, 1);
  assert.match(result.errors[0]?.message ?? '', /both render to fruit\.txt/);
});

test('a variable that holds no list is an error naming the file and the variable', () => {
  const result = render([template(fruits, file)], { fruits: { name: 'apple' } });
  assert.deepEqual(
    result.errors.map(({ path, message }) => ({ path, message })),
    [{ path: 'files/{{ _item.name }}.txt.jinja', message: 'each names fruits, which holds no list' }],
  );
});

test('each names a variable of the template’s scope: one it neither asks nor reads is an error of the manifest', () => {
  const manifest = 'name: basket\neach:\n  "{{ _item }}.txt.jinja": fruits\n';
  const result = render([template(manifest, { '{{ _item }}.txt.jinja': '' })], { fruits: ['apple'] });
  assert.deepEqual(
    result.errors.map(({ path, message }) => ({ path, message })),
    [
      {
        path: 'template.yml',
        message: 'each names fruits for {{ _item }}.txt.jinja, which the template neither asks nor reads',
      },
    ],
  );
});

test('each names files below files/, each by a variable name', () => {
  for (const [manifest, message] of [
    ['name: basket\nreads:\n  fruits:\neach: [a.txt]\n', /each is a map/],
    [
      'name: basket\nreads:\n  fruits:\neach:\n  missing.txt: fruits\n',
      /each names missing\.txt, which is no file below files\//,
    ],
    [
      'name: basket\nreads:\n  fruits:\neach:\n  a.txt: "{{ fruits }}"\n',
      /each names a\.txt by \{\{ fruits \}\}, which is no variable name/,
    ],
  ] as const) {
    const result = render([template(manifest, { 'a.txt': 'a' })], { fruits: ['apple'] });
    assert.equal(result.errors.length, 1, manifest);
    assert.match(result.errors[0]?.message ?? '', message);
    assert.equal(result.errors[0]?.path, 'template.yml');
  }
});
