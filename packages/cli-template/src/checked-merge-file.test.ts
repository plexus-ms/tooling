// checkedMergeFile around the real merge of one file: these tests run git. The
// checks are toys over lines, since the engine knows no format.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkedMergeFile, gitMergeFile, type MergeCheck } from './index.ts';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** Refuses a file in which a line's key, what precedes its `:`, stands twice. */
const keysOnce: MergeCheck = (_path, bytes) => {
  const keys = decoder
    .decode(bytes)
    .split('\n')
    .filter((line) => line.includes(':'))
    .map((line) => line.split(':')[0]);
  return new Set(keys).size === keys.length;
};

/** The checked merge of three texts, the result as text. */
async function mergeTexts(check: MergeCheck, old: string, next: string, current: string) {
  const { bytes, conflicted } = await checkedMergeFile(
    gitMergeFile,
    check,
  )({ path: 'fruit.cfg', old: encoder.encode(old), new: encoder.encode(next), current: encoder.encode(current) });
  return { text: decoder.decode(bytes), conflicted };
}

test('checkedMergeFile puts the change of the template that the check refuses between conflict markers, and keeps the rest merged', async () => {
  assert.deepEqual(
    await mergeTexts(
      keysOnce,
      'a: 1\nb: 2\nc: 3\nd: 4\n',
      'a: 1\nb: 2\nc: 9\nd: 4\nx: 1\n',
      'a: 1\nx: 0\nb: 2\nc: 3\nd: 4\n',
    ),
    {
      text: 'a: 1\nx: 0\nb: 2\nc: 9\nd: 4\n<<<<<<< current\n=======\nx: 1\n>>>>>>> new render\n',
      conflicted: true,
    },
  );
});

test('checkedMergeFile returns a merge the check accepts as git made it, and asks the check with the path', async () => {
  const asked: string[] = [];
  const check: MergeCheck = (path, bytes) => {
    asked.push(path);
    return keysOnce(path, bytes);
  };
  assert.deepEqual(await mergeTexts(check, 'a: 1\nb: 2\nc: 3\n', 'a: 1\nb: 2\nc: 9\n', 'a: 0\nb: 2\nc: 3\n'), {
    text: 'a: 0\nb: 2\nc: 9\n',
    conflicted: false,
  });
  assert.deepEqual(asked, ['fruit.cfg']);
});

test('checkedMergeFile leaves a merge alone where the check refuses the current side or the new render already', async () => {
  const twice = 'a: 1\na: 2\nb: 2\nc: 3\n';
  assert.deepEqual(await mergeTexts(keysOnce, 'a: 1\nb: 2\nc: 3\n', 'a: 1\nb: 2\nc: 9\n', twice), {
    text: 'a: 1\na: 2\nb: 2\nc: 9\n',
    conflicted: false,
  });
  assert.deepEqual(await mergeTexts(keysOnce, 'a: 1\nb: 2\nc: 3\n', 'a: 1\nb: 2\nc: 3\nc: 4\n', 'a: 0\nb: 2\nc: 3\n'), {
    text: 'a: 0\nb: 2\nc: 3\nc: 4\n',
    conflicted: false,
  });
});

test('checkedMergeFile puts every change of the template between markers where no one of them alone makes the merge refused', async () => {
  // Refused: a file that holds the user's `u` beside either of the template's `y` and `z`.
  const check: MergeCheck = (_path, bytes) => {
    const lines = decoder.decode(bytes).split('\n');
    return !(lines.includes('u') && (lines.includes('y') || lines.includes('z')));
  };
  assert.deepEqual(await mergeTexts(check, 'a\nb\nc\nd\n', 'a\ny\nb\nc\nd\nz\n', 'a\nb\nu\nc\nd\n'), {
    text: 'a\n<<<<<<< current\n=======\ny\n>>>>>>> new render\nb\nu\nc\nd\n<<<<<<< current\n=======\nz\n>>>>>>> new render\n',
    conflicted: true,
  });
});

test('checkedMergeFile returns a conflicted merge as it is where either resolution of its conflicts is taken', async () => {
  // git's conflict: the repo and the template both moved `n`; nothing else is doubled.
  assert.deepEqual(await mergeTexts(keysOnce, 'n: 1\nb: 2\n', 'n: 3\nb: 2\n', 'n: 2\nb: 2\n'), {
    text: '<<<<<<< current\nn: 2\n=======\nn: 3\n>>>>>>> new render\nb: 2\n',
    conflicted: true,
  });
  // Taking the new render's side of it leaves `x` twice, the current side's does not: the person resolving it meets that.
  assert.deepEqual(await mergeTexts(keysOnce, 'n: 1\nb: 2\n', 'n: 3\nx: 1\nb: 2\n', 'n: 2\nb: 2\nx: 0\n'), {
    text: '<<<<<<< current\nn: 2\n=======\nn: 3\nx: 1\n>>>>>>> new render\nb: 2\nx: 0\n',
    conflicted: true,
  });
});

test('checkedMergeFile also marks a clean change the check refuses in a merge that git conflicts on elsewhere', async () => {
  // The repo moved the `node` line the template moves, and has the key the template adds already.
  assert.deepEqual(
    await mergeTexts(
      keysOnce,
      'node: 24\nhk: latest\nuv: latest\nansible: latest\n',
      'node: 26\nhk: latest\nuv: latest\nansible: latest\nterraform: 1\n',
      'node: 22\nhk: latest\nterraform: 1.9\nuv: latest\nansible: latest\n',
    ),
    {
      text: [
        '<<<<<<< current',
        'node: 22',
        '=======',
        'node: 26',
        '>>>>>>> new render',
        'hk: latest',
        'terraform: 1.9',
        'uv: latest',
        'ansible: latest',
        '<<<<<<< current',
        '=======',
        'terraform: 1',
        '>>>>>>> new render',
        '',
      ].join('\n'),
      conflicted: true,
    },
  );
});

test('checkedMergeFile writes its markers in the line ending of the file', async () => {
  const crlf = (text: string) => text.replaceAll('\n', '\r\n');
  assert.deepEqual(
    await mergeTexts(
      keysOnce,
      crlf('a: 1\nb: 2\nc: 3\nd: 4\n'),
      crlf('a: 1\nb: 2\nc: 3\nd: 4\nx: 1\n'),
      crlf('a: 1\nx: 0\nb: 2\nc: 3\nd: 4\n'),
    ),
    {
      text: crlf('a: 1\nx: 0\nb: 2\nc: 3\nd: 4\n<<<<<<< current\n=======\nx: 1\n>>>>>>> new render\n'),
      conflicted: true,
    },
  );
});

test('checkedMergeFile diffs no more than 2000 lines: above, everything between the first and the last change goes between one pair of markers', async () => {
  let asked = 0;
  const check: MergeCheck = (path, bytes) => {
    asked++;
    return keysOnce(path, bytes);
  };
  const rest = Array.from({ length: 1100 }, (_, i) => `k${i + 1}: ${i + 1}\n`).join('');
  const old = `a: 1\nk0: 0\n${rest}z: 1\n`;
  const next = `a: 2\nk0: 0\n${rest}z: 1\nx: 1\n`;
  const current = `a: 1\nk0: 0\nx: 0\n${rest}z: 1\n`;
  const { text, conflicted } = await mergeTexts(check, old, next, current);
  const merged = `a: 2\nk0: 0\nx: 0\n${rest}z: 1\nx: 1\n`;
  assert.ok(conflicted);
  assert.ok(text === `<<<<<<< current\n${current}=======\n${merged}>>>>>>> new render\n`, text.slice(0, 120));
  assert.equal(asked, 3, 'the merge, the current side and the new render; no change is tried alone');
});

test('checkedMergeFile closes a last line without a newline before a marker', async () => {
  assert.deepEqual(await mergeTexts(keysOnce, 'a: 1\nb: 2\nc: 3', 'a: 1\nb: 2\nc: 3\nx: 1', 'x: 0\na: 1\nb: 2\nc: 3'), {
    text: 'x: 0\na: 1\nb: 2\n<<<<<<< current\nc: 3\n=======\nc: 3\nx: 1\n>>>>>>> new render\n',
    conflicted: true,
  });
});
