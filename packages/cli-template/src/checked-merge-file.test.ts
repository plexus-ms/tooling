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

test('checkedMergeFile returns a conflicted merge as it is and does not ask the check', async () => {
  let asked = false;
  const check: MergeCheck = () => {
    asked = true;
    return false;
  };
  assert.deepEqual(await mergeTexts(check, 'a\nb\n', 'a\nc\n', 'a\nd\n'), {
    text: 'a\n<<<<<<< current\nd\n=======\nc\n>>>>>>> new render\n',
    conflicted: true,
  });
  assert.equal(asked, false);
});

test('checkedMergeFile closes a last line without a newline before a marker', async () => {
  assert.deepEqual(await mergeTexts(keysOnce, 'a: 1\nb: 2\nc: 3', 'a: 1\nb: 2\nc: 3\nx: 1', 'x: 0\na: 1\nb: 2\nc: 3'), {
    text: 'x: 0\na: 1\nb: 2\n<<<<<<< current\nc: 3\n=======\nc: 3\nx: 1\n>>>>>>> new render\n',
    conflicted: true,
  });
});
