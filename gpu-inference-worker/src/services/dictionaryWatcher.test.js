import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createDictionaryWatcher, loadedVoiceName } from './dictionaryWatcher.js';
import { hotDictionaryPath, pronunciationSignature, syncHotDictionaryOverrides } from './runtimePronunciationDictionary.js';

test('a word saved, changed or removed anywhere reaches the engine file on the next check', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'watch-'));
  fs.mkdirSync(path.dirname(hotDictionaryPath(root)), { recursive: true });
  fs.writeFileSync(hotDictionaryPath(root), 'CHATGPT CH AE1 T\n');
  const store = new Map();
  let clock = 0;
  let downloads = 0;
  const save = (key, entries) => store.set(key, { body: JSON.stringify({ entries }), lastModified: new Date(clock += 1000) });
  const shared = 'pronunciation-dictionary/english/medical.json';
  const own = 'pronunciation-dictionary/voices/alice.json';
  const listStoredObjects = async (prefix) => [...store].filter(([key]) => key.startsWith(prefix))
    .map(([key, item]) => ({ key, size: item.body.length, lastModified: item.lastModified }));
  const readObject = async (key) => { downloads += 1; return Buffer.from(store.get(key).body); };
  let voice = 'alice';
  const watcher = createDictionaryWatcher({
    signature: (options) => pronunciationSignature({ ...options, listStoredObjects, gptSovitsRoot: root }),
    sync: (options) => syncHotDictionaryOverrides({ ...options, listStoredObjects, readObject, gptSovitsRoot: root }),
    voiceName: () => voice,
    log: () => {},
  });
  const hot = () => fs.readFileSync(hotDictionaryPath(root), 'utf-8');
  try {
    save(shared, [{ word: 'atrial', arpabet: 'EY1 T' }, { word: 'ramipril', arpabet: 'R AE1 M' }]);
    assert.equal(await watcher.check(), true);
    assert.match(hot(), /^ATRIAL EY1 T$/mu);
    const before = downloads;
    assert.equal(await watcher.check(), false);
    assert.equal(downloads, before);

    save(shared, [{ word: 'atrial', arpabet: 'EY1 T R IY0 AH0 L' }]);
    save(own, [{ word: 'heart', arpabet: 'HH AA1 T' }]);
    assert.equal(await watcher.check(), true);
    assert.match(hot(), /^ATRIAL EY1 T R IY0 AH0 L$/mu);
    assert.match(hot(), /^HEART HH AA1 T$/mu);
    assert.doesNotMatch(hot(), /RAMIPRIL/u);

    // Another voice on this GPU must not keep the first voice's own words.
    voice = 'bob';
    assert.equal(await watcher.check(), true);
    assert.doesNotMatch(hot(), /^HEART/mu);

    // Training rewrote the shared engine file: put this GPU's version back.
    fs.writeFileSync(hotDictionaryPath(root), 'CHATGPT CH AE1 T\n');
    fs.utimesSync(hotDictionaryPath(root), new Date(), new Date(Date.now() + 5000));
    assert.equal(await watcher.check(), true);
    assert.match(hot(), /^ATRIAL/mu);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('checks never overlap, and an S3 fault keeps the current words', async () => {
  let calls = 0;
  let synced = 0;
  const watcher = createDictionaryWatcher({
    signature: async () => { calls += 1; throw new Error('S3 down'); },
    sync: async () => { synced += 1; },
    voiceName: () => '',
    log: () => {},
  });
  assert.deepEqual(await Promise.all([watcher.check(), watcher.check()]), [false, false]);
  assert.equal(calls, 1);
  assert.equal(synced, 0);
});

test('the voice is read from the cached weight file', () => {
  const server = (gptPath, sovitsPath = '') => ({ getLoadedWeights: () => ({ gptPath, sovitsPath }) });
  assert.equal(loadedVoiceName(server('/tmp/model_cache/x-prariniporn-59ff6a-e15-7cfeb8d7977e.ckpt')), 'x-prariniporn-59ff6a');
  assert.equal(loadedVoiceName(server('', '/tmp/x-test_2_e8_s736-f722da15259c.pth')), 'x-test_2');
  assert.equal(loadedVoiceName(server('')), '');
});
