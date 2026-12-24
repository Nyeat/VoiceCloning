import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startWithDictionary } from './startWithDictionary.js';
import { syncHotDictionaryOverrides } from './runtimePronunciationDictionary.js';

function fakeServer(running) {
  const calls = [];
  return {
    calls,
    isRunning: () => running,
    stop: () => { calls.push('stop'); running = false; },
    start: async () => { calls.push('start'); running = true; return { ready: true }; },
  };
}
const quiet = () => {};

test('syncs before the engine starts', async () => {
  const server = fakeServer(false);
  const sync = async () => { server.calls.push('sync'); return { changed: true }; };
  const status = await startWithDictionary({}, { server, sync, log: quiet });
  assert.deepEqual(server.calls, ['sync', 'start']);
  assert.deepEqual(status, { ready: true, restarted: true });
});

test('a running engine restarts only when the dictionary changed', async () => {
  const changed = fakeServer(true);
  await startWithDictionary({}, { server: changed, sync: async () => ({ changed: true }), log: quiet });
  assert.deepEqual(changed.calls, ['stop', 'start']);
  const same = fakeServer(true);
  await startWithDictionary({}, { server: same, sync: async () => ({ changed: false, cacheInvalidated: false }), log: quiet });
  assert.deepEqual(same.calls, ['start']);
});

test('a failed sync still starts the engine', async () => {
  const server = fakeServer(false);
  await startWithDictionary({}, { server, sync: async () => { throw new Error('S3 down'); }, log: quiet });
  assert.deepEqual(server.calls, ['start']);
});

test('an unreadable shared dictionary never wipes the entries already on the GPU', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dict-'));
  const dir = path.join(root, 'GPT_SoVITS', 'text');
  fs.mkdirSync(dir, { recursive: true });
  const hot = path.join(dir, 'engdict-hot.rep');
  const read = (entries) => ({
    gptSovitsRoot: root,
    pronunciationVoice: '',
    listStoredObjects: async () => [{ key: 'pronunciation-dictionary/english/medical.json' }],
    readObject: async () => Buffer.from(JSON.stringify({ entries })),
  });
  try {
    fs.writeFileSync(hot, 'CHATGPT CH AE1 T\n');
    await syncHotDictionaryOverrides(read([{ word: 'atrial', arpabet: 'EY1 T R IY0 AH0 L' }]));
    const before = fs.readFileSync(hot, 'utf-8');
    assert.match(before, /ATRIAL EY1 T R IY0 AH0 L/u);
    await assert.rejects(syncHotDictionaryOverrides({
      ...read([]),
      listStoredObjects: async () => { throw new Error('S3 down'); },
    }));
    assert.equal(fs.readFileSync(hot, 'utf-8'), before);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
