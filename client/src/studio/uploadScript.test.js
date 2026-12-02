import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolveKnownText, uploadScriptChoices, uploadsMissingScript } from './uploadScript.js';

const scripts = { partOne: 'Part one text.', partTwo: 'Part two text.' };

test('an upload sends the script it was marked with', () => {
  assert.equal(resolveKnownText({ source: 'upload', scriptChoice: 'part1' }, scripts), 'Part one text.');
  assert.equal(resolveKnownText({ source: 'upload', scriptChoice: 'part2' }, scripts), 'Part two text.');
  assert.equal(resolveKnownText({ source: 'upload', scriptChoice: 'own', ownText: '  Mine.  ' }, scripts), 'Mine.');
  assert.equal(resolveKnownText({ source: 'upload', scriptChoice: 'none' }, scripts), '');
  assert.equal(resolveKnownText({ source: 'recorded', knownText: 'Read in the app.' }, scripts), 'Read in the app.', 'recorded takes keep their own');
});

test('every upload must say what was read before submitting', () => {
  const takes = [
    { source: 'recorded' },
    { source: 'upload' },
    { source: 'upload', scriptChoice: 'own', ownText: ' ' },
    { source: 'upload', scriptChoice: 'part2' },
    { source: 'upload', scriptChoice: 'none' },
    { source: 'upload', scriptChoice: 'part1' },
  ];
  assert.equal(uploadsMissingScript(takes, { hasPartTwo: false }).length, 3, 'unpicked, empty paste, Part 2 without a Part 2 script');
  assert.equal(uploadsMissingScript(takes, { hasPartTwo: true }).length, 2);
  assert.deepEqual(uploadScriptChoices().map((c) => c.id), ['part1', 'own', 'none']);
  assert.deepEqual(uploadScriptChoices({ hasPartTwo: true }).map((c) => c.id), ['part1', 'part2', 'own', 'none']);
});
