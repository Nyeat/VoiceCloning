// How words are said. One shared dictionary serves every voice and every site, so
// a word fixed once is fixed for everyone; "Only this voice" is for a speaker who
// says it their own way. Two ways to describe a sound, simplest first:
//   "Sounds like"  - type it the way it is said ("koh hee sin").
//   "Exact sounds" - ARPAbet phonemes, with a dictionary lookup to start from.
// The voice engines pick changes up by themselves within seconds.
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { BookOpen, Loader2, Pencil, Plus, Search, Trash2, X } from 'lucide-react';
import { arpabetToReadable, fetchDatamuseArpabet } from '@/lib/arpabet';
import { cn } from '@/lib/utils';
import {
  deletePronunciation, deleteSharedPronunciation, errorText, getPronunciations, getSharedPronunciations,
  savePronunciation, saveSharedPronunciation,
} from './studioApi.js';
import { Button, Notice } from './StudioChrome.jsx';

const PHONEME_HELP = [
  ['AA', 'odd'], ['AE', 'at'], ['AH', 'hut'], ['AO', 'ought'], ['AW', 'cow'], ['AY', 'hide'], ['EH', 'Ed'],
  ['ER', 'hurt'], ['EY', 'ate'], ['IH', 'it'], ['IY', 'eat'], ['OW', 'oat'], ['OY', 'toy'], ['UH', 'hood'],
  ['UW', 'two'], ['CH', 'cheese'], ['DH', 'thee'], ['HH', 'he'], ['JH', 'gee'], ['NG', 'ping'], ['SH', 'she'],
  ['TH', 'theta'], ['ZH', 'seizure'], ['Y', 'yield'],
];

const REFRESH_MS = 15_000;

const EMPTY = { word: '', mode: 'soundsLike', soundsLike: '', arpabet: '', notes: '' };

// prefill: { word, at } from the tester's "Scan text" — starts a new entry for that word.
export default function PronunciationPanel({ voiceName, compact = false, prefill = null }) {
  const [scope, setScope] = useState('shared');
  const [entries, setEntries] = useState([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(false);
  const [form, setForm] = useState(EMPTY);
  const [editing, setEditing] = useState('');
  const [busy, setBusy] = useState(false);
  const [lookup, setLookup] = useState('');
  const [message, setMessage] = useState(null);
  const [filter, setFilter] = useState('');
  const [helpOpen, setHelpOpen] = useState(false);

  const shared = scope === 'shared';

  // The newest request wins: a slow earlier search never overwrites a later one.
  const requestRef = useRef(0);
  const show = useCallback((result) => {
    requestRef.current += 1;
    setEntries(result.entries || []);
    setTotal(result.totalWords ?? (result.entries || []).length);
  }, []);
  const search = shared ? filter.trim() : '';
  const load = useCallback(async ({ quiet = false } = {}) => {
    if (!shared && !voiceName) return;
    const request = (requestRef.current += 1);
    if (!quiet) setLoading(true);
    try {
      const result = shared ? await getSharedPronunciations(search) : await getPronunciations(voiceName);
      if (request === requestRef.current) show(result);
    } catch (err) {
      if (!quiet && request === requestRef.current) setMessage({ tone: 'error', text: errorText(err, 'Could not load the dictionary') });
    } finally {
      if (!quiet) setLoading(false);
    }
  }, [shared, search, voiceName, show]);

  useEffect(() => { setForm(EMPTY); setEditing(''); setMessage(null); setFilter(''); }, [voiceName, scope]);
  useEffect(() => {
    const timer = setTimeout(load, search ? 250 : 0);
    return () => clearTimeout(timer);
  }, [load, search]);
  // Words other people save show up here without a page reload.
  useEffect(() => {
    const refresh = () => { if (document.visibilityState === 'visible') load({ quiet: true }); };
    const timer = setInterval(refresh, REFRESH_MS);
    window.addEventListener('focus', refresh);
    return () => { clearInterval(timer); window.removeEventListener('focus', refresh); };
  }, [load]);
  // Below xl the panel sits under the tester, so a word picked there would be
  // filled in off screen: bring the form into view.
  const formRef = useRef(null);
  useEffect(() => {
    if (!prefill?.word) return;
    setEditing('');
    setForm({ ...EMPTY, word: prefill.word });
    if (window.matchMedia?.('(max-width: 1279px)').matches) formRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }, [prefill]);

  function edit(entry) {
    formRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    setEditing(entry.word);
    setLookup('');
    setForm({
      word: entry.word,
      mode: entry.arpabet && !entry.soundsLike ? 'arpabet' : 'soundsLike',
      soundsLike: entry.soundsLike || '',
      arpabet: entry.arpabet || '',
      notes: entry.notes || '',
    });
  }

  async function lookUp() {
    const word = form.word.trim();
    if (!word) return;
    setLookup('loading');
    try {
      const found = await fetchDatamuseArpabet(word);
      if (found) {
        setForm((current) => ({ ...current, arpabet: found.arpabet, mode: 'arpabet' }));
        setLookup('');
      } else setLookup(`No dictionary entry for "${word}" — type the sounds yourself.`);
    } catch {
      setLookup('The dictionary lookup is unavailable right now.');
    }
  }

  async function save(event) {
    event.preventDefault();
    setBusy(true);
    setMessage(null);
    try {
      const word = form.word.trim();
      const payload = {
        word,
        notes: form.notes,
        ...(form.mode === 'soundsLike' ? { soundsLike: form.soundsLike } : { arpabet: form.arpabet }),
      };
      show(await (shared ? saveSharedPronunciation(payload, search) : savePronunciation(voiceName, payload)));
      setMessage({ tone: 'success', text: `Saved "${word}" for ${shared ? 'every voice' : 'this voice'}. You will hear it within a few seconds.` });
      // Renamed: drop the old spelling only once the new one is safely in.
      if (editing && editing.toLowerCase() !== word.toLowerCase()) {
        show(await (shared ? deleteSharedPronunciation(editing, search) : deletePronunciation(voiceName, editing)));
      }
      setForm(EMPTY);
      setEditing('');
    } catch (err) {
      setMessage({ tone: 'error', text: errorText(err, 'Could not save') });
    } finally {
      setBusy(false);
    }
  }

  async function remove(word) {
    setBusy(true);
    try {
      show(await (shared ? deleteSharedPronunciation(word, search) : deletePronunciation(voiceName, word)));
      if (editing === word) { setEditing(''); setForm(EMPTY); }
    } catch (err) {
      setMessage({ tone: 'error', text: errorText(err, 'Could not remove') });
    } finally {
      setBusy(false);
    }
  }

  const shown = entries.filter((entry) => shared || !filter || entry.word.toLowerCase().includes(filter.toLowerCase()));
  const readable = form.mode === 'arpabet' && form.arpabet ? arpabetToReadable(form.arpabet) : '';

  return (
    <section className={cn('flex min-w-0 flex-col rounded-2xl border border-slate-200 bg-white', compact ? '' : 'shadow-sm')}>
      <div className="space-y-2 border-b border-slate-200 px-4 py-3">
        <h3 className="flex items-center gap-2 text-sm font-semibold text-slate-900"><BookOpen size={15} /> Pronunciation</h3>
        {voiceName && (
          <div className="flex rounded-lg bg-slate-100 p-0.5 text-xs font-semibold" role="radiogroup" aria-label="Who the word is for">
            {[['shared', 'Every voice'], ['voice', 'Only this voice']].map(([value, label]) => (
              <button
                key={value}
                type="button"
                role="radio"
                aria-checked={scope === value}
                onClick={() => setScope(value)}
                className={cn('flex-1 rounded-md px-3 py-2 sm:py-1.5', scope === value ? 'bg-white text-slate-900 shadow' : 'text-slate-500')}
              >
                {label}
              </button>
            ))}
          </div>
        )}
        <p className="text-xs text-slate-500 [overflow-wrap:anywhere]">
          {shared
            ? 'One dictionary for everyone. Fix a word here and all voices say it that way.'
            : <>Used only by <span className="font-medium text-slate-700">{voiceName}</span>, ahead of the shared dictionary.</>}
        </p>
      </div>

      <form ref={formRef} onSubmit={save} className="scroll-mt-24 space-y-3 border-b border-slate-100 px-4 py-3">
        <div className="flex gap-2">
          <input
            value={form.word}
            onChange={(event) => setForm({ ...form, word: event.target.value })}
            placeholder="Word, e.g. cohesin"
            aria-label="Word"
            className="h-10 min-w-0 flex-1 rounded-lg border border-slate-300 px-3 text-sm focus:border-primary focus:outline-none sm:h-9"
          />
          {editing && <Button variant="ghost" size="sm" onClick={() => { setEditing(''); setForm(EMPTY); setLookup(''); }} aria-label="Cancel edit"><X size={14} /></Button>}
        </div>
        <div className="flex rounded-lg bg-slate-100 p-0.5 text-xs font-semibold sm:inline-flex" role="radiogroup" aria-label="How to describe it">
          {[['soundsLike', 'Sounds like'], ['arpabet', 'Exact sounds (ARPAbet)']].map(([value, label]) => (
            <button
              key={value}
              type="button"
              role="radio"
              aria-checked={form.mode === value}
              onClick={() => setForm({ ...form, mode: value })}
              className={cn('flex-1 rounded-md px-3 py-2 sm:flex-none sm:py-1.5', form.mode === value ? 'bg-white text-slate-900 shadow' : 'text-slate-500')}
            >
              {label}
            </button>
          ))}
        </div>
        {form.mode === 'soundsLike' ? (
          <div>
            <input
              value={form.soundsLike}
              onChange={(event) => setForm({ ...form, soundsLike: event.target.value })}
              placeholder="Spell it how it sounds, e.g. koh hee sin"
              aria-label="Sounds like"
              className="h-10 w-full rounded-lg border border-slate-300 px-3 text-sm focus:border-primary focus:outline-none sm:h-9"
            />
            <p className="mt-1 text-xs text-slate-500">Letters and spaces only. Split syllables with spaces to slow a word down.</p>
          </div>
        ) : (
          <div className="space-y-1.5">
            <div className="flex gap-2">
              <input
                value={form.arpabet}
                onChange={(event) => setForm({ ...form, arpabet: event.target.value.toUpperCase() })}
                placeholder="K OW0 HH IY1 S IH0 N"
                aria-label="ARPAbet sounds"
                className="h-10 min-w-0 flex-1 rounded-lg border border-slate-300 px-3 font-mono text-sm focus:border-primary focus:outline-none sm:h-9"
              />
              <Button variant="outline" size="sm" onClick={lookUp} disabled={!form.word.trim() || lookup === 'loading'}>
                {lookup === 'loading' ? <Loader2 size={13} className="animate-spin" /> : <Search size={13} />} Look up
              </Button>
            </div>
            {readable && <p className="text-xs text-slate-600">Reads as: <span className="font-semibold">{readable}</span> <span className="text-slate-400">(capitals = stressed)</span></p>}
            {lookup && lookup !== 'loading' && <p className="text-xs text-amber-700">{lookup}</p>}
            <button type="button" onClick={() => setHelpOpen(!helpOpen)} className="text-xs font-medium text-primary hover:underline">
              {helpOpen ? 'Hide' : 'Show'} sound guide
            </button>
            {helpOpen && (
              <div className="grid grid-cols-3 gap-x-3 gap-y-0.5 rounded-lg bg-slate-50 p-2 font-mono text-[11px] text-slate-600 sm:grid-cols-4">
                {PHONEME_HELP.map(([code, example]) => <span key={code}><b>{code}</b> {example}</span>)}
                <span className="col-span-full mt-1 font-sans">Add 1 to the stressed vowel (IY1), 0 to unstressed ones. Other letters (B, D, K, S…) are as written.</span>
              </div>
            )}
          </div>
        )}
        <Button type="submit" variant="primary" size="sm" className="w-full sm:w-auto" disabled={busy || !form.word.trim() || !(form.mode === 'soundsLike' ? form.soundsLike.trim() : form.arpabet.trim())}>
          {busy ? <Loader2 size={13} className="animate-spin" /> : <Plus size={13} />} {editing ? 'Save changes' : 'Add word'}
        </Button>
      </form>

      {message && <Notice tone={message.tone} className="mx-4 mt-3 text-xs">{message.text}</Notice>}

      <div className="px-4 pt-3">
        <input
          value={filter}
          onChange={(event) => setFilter(event.target.value)}
          placeholder={`Search ${total.toLocaleString()} word${total === 1 ? '' : 's'}`}
          aria-label="Search words"
          className="h-9 w-full rounded-lg border border-slate-200 bg-slate-50 px-3 text-xs focus:outline-none sm:h-8"
        />
      </div>
      <ul className="max-h-72 flex-1 divide-y divide-slate-100 overflow-y-auto px-2 py-2">
        {loading && entries.length === 0 && <li className="flex justify-center py-4"><Loader2 size={16} className="animate-spin text-slate-400" /></li>}
        {!loading && shown.length === 0 && <li className="px-2 py-4 text-center text-xs text-slate-500">{filter ? `"${filter.trim()}" is not here yet. Add it above.` : 'No words yet.'}</li>}
        {shown.map((entry) => (
          <li key={entry.word} className="flex items-center gap-1 rounded-lg px-2 py-2 hover:bg-slate-50">
            <div className="min-w-0 flex-1">
              <p className="text-sm font-medium text-slate-800 [overflow-wrap:anywhere]">{entry.word}</p>
              <p className="truncate text-xs text-slate-500" title={[entry.soundsLike || entry.arpabet, entry.updatedBy && `changed by ${entry.updatedBy}`].filter(Boolean).join(" · ")}>
                {entry.soundsLike ? `sounds like "${entry.soundsLike}"` : `${entry.arpabet} · ${arpabetToReadable(entry.arpabet)}`}
              </p>
            </div>
            <button type="button" onClick={() => edit(entry)} className="shrink-0 rounded-lg p-2 text-slate-400 hover:bg-slate-200 hover:text-slate-700" aria-label={`Edit ${entry.word}`}><Pencil size={14} /></button>
            {(!shared || entry.canRemove) && (
              <button type="button" onClick={() => remove(entry.word)} disabled={busy} className="shrink-0 rounded-lg p-2 text-slate-400 hover:bg-rose-50 hover:text-rose-600" aria-label={`Remove ${entry.word}`}><Trash2 size={14} /></button>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}
