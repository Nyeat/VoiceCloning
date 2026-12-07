import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  MAX_UPLOAD_SCRIPT_CHARS, readScriptFile, resolveKnownText, uploadScriptChoices, uploadsMissingScript,
} from './uploadScript.js';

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

const fakeFile = (name, text, type = '') => ({ name, type, size: text.length, text: async () => text });

test('a .txt script file is read as text, with a BOM and CRLFs cleaned', async () => {
  assert.equal(await readScriptFile(fakeFile('script.txt', '\uFEFFLine one.\r\nLine two.')), 'Line one.\nLine two.');
  assert.equal(await readScriptFile(fakeFile('notes', 'Plain.', 'text/plain')), 'Plain.');
});

test('script files that are not text, empty or too long are refused', async () => {
  await assert.rejects(readScriptFile(fakeFile('script.docx', 'x')), /\.txt/u);
  await assert.rejects(readScriptFile(fakeFile('empty.txt', '  \n ')), /empty/u);
  await assert.rejects(readScriptFile(fakeFile('long.txt', 'a'.repeat(MAX_UPLOAD_SCRIPT_CHARS + 1))), /too long/u);
  assert.ok(MAX_UPLOAD_SCRIPT_CHARS >= 300_000, 'room for a multi-hour reading');
});
