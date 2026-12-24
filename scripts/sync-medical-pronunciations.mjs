// Publish gpu-inference-worker/pronunciation/medical-terms.tsv to the shared
// pronunciation dictionary of one or more environments, so every site says these
// words the same way. GPUs load the shared dictionary each time their engine starts.
//
//   node scripts/sync-medical-pronunciations.mjs --prefix echolect-staging/ [--prefix echolect/] [--apply]
//
// Without --apply it only reports. An entry a person saved on the site is never
// overwritten (listed as "kept"); a backup of medical.json is written first.
// Uses the aws CLI and whatever credentials the shell already has.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const BUCKET = process.env.S3_BUCKET || 'interns2026-small-projects-bucket-shared';
const REGION = process.env.S3_REGION || 'ap-southeast-1';
const CATEGORIES = ['general', 'biology', 'chemistry', 'medical', 'names', 'acronyms', 'math'];
export const SOURCE = 'medical-terms';
const VOWELS = new Set(['AA', 'AE', 'AH', 'AO', 'AW', 'AY', 'EH', 'ER', 'EY', 'IH', 'IY', 'OW', 'OY', 'UH', 'UW']);
const CONSONANTS = new Set(['B', 'CH', 'D', 'DH', 'F', 'G', 'HH', 'JH', 'K', 'L', 'M', 'N', 'NG', 'P', 'R', 'S', 'SH', 'T', 'TH', 'V', 'W', 'Y', 'Z', 'ZH']);

/** Parses the word list; throws on anything the engine could not say. */
export function parseTerms(text) {
  const terms = new Map();
  text.split(/\r?\n/u).forEach((line, index) => {
    if (!line.trim() || line.startsWith('#')) return;
    const [word = '', arpabet = ''] = line.split('\t').map((part) => part.trim());
    const fail = (why) => { throw new Error(`line ${index + 1} "${word}": ${why}`); };
    if (!/^[a-z]+$/u.test(word)) fail('one lowercase word per line');
    if (terms.has(word)) fail('listed twice');
    const phones = arpabet.split(' ');
    for (const phone of phones) {
      const vowel = /^([A-Z]+)[012]$/u.exec(phone);
      if (!(vowel ? VOWELS.has(vowel[1]) : CONSONANTS.has(phone))) fail(`unknown sound "${phone}"`);
    }
    if (phones.filter((phone) => phone.endsWith('1')).length !== 1) fail('needs exactly one main stress (1)');
    terms.set(word, arpabet);
  });
  return terms;
}

/** Merges the list into the stored entries. Entries people saved always win. */
export function mergeTerms(terms, dictionaries, now) {
  const saved = new Map();
  for (const dictionary of dictionaries) {
    for (const entry of dictionary.entries || []) {
      const key = String(entry.word || '').trim().toLowerCase();
      if (terms.has(key) && entry.source !== SOURCE) saved.set(key, entry.arpabet);
    }
  }
  const medical = dictionaries.find((dictionary) => dictionary.category === 'medical');
  const previous = new Map((medical.entries || []).filter((entry) => entry.source === SOURCE).map((entry) => [entry.word, entry]));
  const kept = [];
  const entries = (medical.entries || []).filter((entry) => entry.source !== SOURCE);
  let changed = 0;
  for (const [word, arpabet] of terms) {
    if (saved.has(word)) {
      if (saved.get(word) !== arpabet) kept.push(`${word}: ${saved.get(word)} (list: ${arpabet})`);
      continue;
    }
    const old = previous.get(word);
    if (old?.arpabet === arpabet) { entries.push(old); continue; }
    changed += 1;
    entries.push({
      id: word, language: 'en', category: 'medical', word, arpabet, verifyPhonemes: false, source: SOURCE, notes: '', updatedAt: now,
    });
  }
  const removed = [...previous.keys()].filter((word) => !terms.has(word) || saved.has(word)).length;
  entries.sort((a, b) => String(a.word).localeCompare(String(b.word)));
  return { dictionary: { ...medical, entries, updatedAt: now }, changed, removed, kept };
}

function s3(args) {
  return execFileSync('aws', ['s3', ...args, '--region', REGION], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
}

function main() {
  const args = process.argv.slice(2);
  const prefixes = args.flatMap((arg, index) => (arg === '--prefix' ? [args[index + 1]] : []));
  const apply = args.includes('--apply');
  if (prefixes.length === 0 || prefixes.some((prefix) => !/^[\w-]+\/$/u.test(prefix || ''))) {
    throw new Error('Give at least one --prefix like echolect-staging/');
  }
  const list = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'gpu-inference-worker', 'pronunciation', 'medical-terms.tsv');
  const terms = parseTerms(fs.readFileSync(list, 'utf8'));
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'pronunciation-'));
  for (const prefix of prefixes) {
    const now = new Date().toISOString();
    const root = `s3://${BUCKET}/${prefix}pronunciation-dictionary`;
    // A read error stops here: publishing over a file we could not read would lose entries.
    const dictionaries = CATEGORIES.map((category) => ({ category, ...JSON.parse(s3(['cp', `${root}/english/${category}.json`, '-'])) }));
    const { dictionary, changed, removed, kept } = mergeTerms(terms, dictionaries, now);
    console.log(`${prefix} ${terms.size} listed, ${changed} new or changed, ${removed} removed, ${kept.length} kept as saved on the site`);
    kept.forEach((line) => console.log(`  kept ${line}`));
    if (!apply || (changed === 0 && removed === 0)) continue;
    const file = path.join(work, `${prefix.replace('/', '')}-medical.json`);
    fs.writeFileSync(file, JSON.stringify(dictionary));
    // Outside english/: the GPUs read every .json file in that folder.
    s3(['cp', `${root}/english/medical.json`, `${root}/backups/medical-${now.replace(/[:.]/gu, '-')}.json`, '--quiet']);
    s3(['cp', file, `${root}/english/medical.json`, '--content-type', 'application/json', '--quiet']);
    console.log(`  published (${dictionary.entries.length} entries in medical)`);
  }
  if (!apply) console.log('Report only. Add --apply to publish.');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
