import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolveKnownText, uploadScriptChoices, uploadsMissingScript } from './uploadScript.js';

test('recorded takes keep their part script; uploads send only a pasted one', () => {
  assert.equal(resolveKnownText({ source: 'recorded', knownText: 'Part one, read in the app.' }), 'Part one, read in the app.');
  assert.equal(resolveKnownText({ source: 'upload', scriptChoice: 'own', ownText: '  Mine.  ' }), 'Mine.');
  assert.equal(resolveKnownText({ source: 'upload', scriptChoice: 'none' }), '', 'AI (Whisper) writes the words');
  assert.equal(resolveKnownText({ source: 'upload', knownText: 'stale' }), '', 'an upload never borrows a built-in script');
});

test('every upload must paste its script or choose AI before submitting', () => {
  const takes = [
    { source: 'recorded' },
    { source: 'upload' },
    { source: 'upload', scriptChoice: 'own', ownText: ' ' },
    { source: 'upload', scriptChoice: 'own', ownText: 'Text.' },
    { source: 'upload', scriptChoice: 'none' },
  ];
  assert.equal(uploadsMissingScript(takes).length, 2, 'unpicked and empty paste');
  assert.deepEqual(uploadScriptChoices().map((c) => c.id), ['own', 'none']);
});
