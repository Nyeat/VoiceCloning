import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { mergeTerms, parseTerms, SOURCE } from './sync-medical-pronunciations.mjs';

const LIST = new URL('../gpu-inference-worker/pronunciation/medical-terms.tsv', import.meta.url);

test('the shipped word list is valid and covers the words the voices got wrong', () => {
  const terms = parseTerms(fs.readFileSync(LIST, 'utf8'));
  for (const word of ['atrial', 'echocardiography', 'psoriasis', 'apixaban', 'warfarin', 'keratinocytes', 'metformin', 'haemorrhage']) {
    assert.ok(terms.has(word), word);
  }
});

test('bad lines are refused', () => {
  assert.throws(() => parseTerms('atrial\tEY1 T R XX0'), /unknown sound/u);
  assert.throws(() => parseTerms('atrial\tEY0 T R IY0'), /main stress/u);
  assert.throws(() => parseTerms('gut\tG AH1 T\ngut\tG AH1 T'), /twice/u);
});

test('entries saved on the site win, in any category; own entries update and disappear', () => {
  const terms = new Map([['atrial', 'EY1 T R IY0 AH0 L'], ['warfarin', 'W AO1 R F ER0 IH0 N'], ['ileum', 'IH1 L IY0 AH0 M']]);
  const { dictionary, changed, removed, kept } = mergeTerms(terms, [
    { category: 'general', entries: [{ word: 'Warfarin', arpabet: 'W AO1', source: 'admin' }] },
    { category: 'medical', entries: [
      { word: 'potent', arpabet: 'P OW1', source: 'csv-arpabet' },
      { word: 'atrial', arpabet: 'AH0', source: SOURCE },
      { word: 'oldword', arpabet: 'OW1 L D', source: SOURCE },
    ] },
  ], 'now');
  assert.deepEqual(dictionary.entries.map((entry) => entry.word), ['atrial', 'ileum', 'potent']);
  assert.equal(dictionary.entries[0].arpabet, 'EY1 T R IY0 AH0 L');
  assert.deepEqual([changed, removed, kept.length], [2, 1, 1]);
});
