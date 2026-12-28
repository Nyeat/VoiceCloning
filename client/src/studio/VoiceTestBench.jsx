// Voice Studio tester: one voice picker drives everything on the page.
//   Chat       — talk to the voice (the Live chat panel, unchanged).
//   Read aloud — paste text, hear it in the voice (Live Fast, sentence by
//                sentence), and scan it for words the dictionary does not know.
//   Right      — the one pronunciation dictionary for the picked voice.
// Picking a voice gets the GPU ready with it. One person, one GPU: each person
// tests on their own (switched to the picked voice at once), reserved so no
// other site or person switches it while this page uses it.
import React, { useEffect, useRef, useState } from 'react';
import { createActivityWatch } from '../lib/userActivity.js';
import { useSearchParams } from 'react-router-dom';
import {
  AlertTriangle, CheckCircle2, Download, Loader2, MessageCircle, Mic, Play, RotateCcw, ScanSearch, Send, Square, Volume2,
} from 'lucide-react';
import { createLiveChatSocket } from '@/services/liveChatSocket.js';
import { acquireApiToken, shouldAttachApiToken } from '@/auth/msalClient.js';
import {
  ensureVoiceProfile, prepareVoiceCapacity, scanOovWords, startInstance, synthesizeSentence,
} from '@/services/api';
import { runSynthesisWithRetry } from '@/lib/synthesisRetry';
import { voiceCapacityWait } from '@/lib/voiceCapacity';
import GpuWaitDialog from '@/components/GpuWaitDialog.jsx';
import { prepareSpeechText } from '@/lib/speechText';
import { buildVoiceProfileId } from '@/lib/voiceIdentity';
import { getSharedGpuPick, recordSharedGpuPick, recordTestActivity, recordVoiceActivity } from './studioApi.js';
import { cn } from '@/lib/utils';
import PronunciationPanel from './PronunciationPanel.jsx';
import { Button, Card } from './StudioChrome.jsx';

const MAX_TEXT = 3000;

// Testing a voice here (super user or lecturer) keeps the chat service (fixed
// GPU) on until 30 min after the last use, and starts it when it is off.
// Reported at most once a minute.
let reportActivity = null;
let lastReportedAt = 0;
function noteTestActivity() {
  if (!reportActivity || Date.now() - lastReportedAt < 60_000) return;
  lastReportedAt = Date.now();
  reportActivity().catch(() => {});
}

function splitSentences(text) {
  return (text.match(/[^.!?。\n]+[.!?。]*/gu) || []).map((part) => part.trim()).filter(Boolean);
}

// Gets the GPU ready with this voice; polls until it can speak.
// status: 'checking' | 'starting' | 'ready' | 'error'. capacity: the
// coordinator's answer (state, startedAt, message). error: why it cannot.
// paused: another super user has the shared GPU on another voice; stop asking
// (asking would switch it back under them). round: asked again after a pause.
// stopWhenIdle: a forgotten tab lets the GPU go (super users; a lecturer's slot keeps theirs).
function useVoiceReady(voiceName, paused = false, round = 0, stopWhenIdle = false) {
  const [state, setState] = useState({ status: 'checking', capacity: null, error: '' });
  useEffect(() => {
    if (!voiceName || paused) return undefined;
    let cancelled = false;
    let timer = null;
    const activity = stopWhenIdle ? createActivityWatch() : null;
    const keepAlive = () => {
      if (activity && activity.idleMs() >= FORGOTTEN_TAB_MS) activity.onNextUse(check);
      else check();
    };
    const voiceProfileId = buildVoiceProfileId(voiceName);
    let ensured = false;
    async function check() {
      try {
        if (!ensured) {
          // A trained voice needs its saved record before it can be prepared.
          try {
            await ensureVoiceProfile(voiceName);
          } catch (err) {
            if (err?.response?.status !== 409 || !/exist/iu.test(err?.response?.data?.error || '')) throw err;
          }
          ensured = true; // retried on every poll until the voice record exists
        }
        const { data } = await prepareVoiceCapacity(voiceProfileId);
        if (cancelled) return;
        // The voice cannot speak: no GPU is loading it, so stop asking (owner
        // 2026-11-25: surface the error, never keep a lecturer "warming").
        if (data?.state === 'VOICE_FAILED') {
          setState({ status: 'failed', capacity: data, error: data.message || '' });
          return;
        }
        if (data?.canStartConversation) {
          setState({ status: 'ready', capacity: data, error: '' });
          // Keep-alive: asking again marks the GPU as still in use, so its
          // reservation (35 min from last use) never lapses while the page is in use.
          timer = window.setTimeout(keepAlive, KEEP_ALIVE_MS);
          return;
        }
        setState({ status: 'starting', capacity: data, error: '' });
      } catch (err) {
        if (cancelled) return;
        const status = err?.response?.status;
        const message = err?.response?.data?.error || err?.message || 'Could not get this voice ready';
        // 4xx: this voice cannot be prepared (no reference audio, not allowed now…) — say so, stop polling.
        if (status && status < 500) {
          setState({ status: 'error', capacity: null, error: message });
          return;
        }
        setState((current) => ({ ...current, status: current.status === 'ready' ? 'ready' : 'starting', error: message }));
      }
      // Starting: ask often so the popup shows the real state quickly (owner 2026-11-24).
      timer = window.setTimeout(check, 4_000);
    }
    setState({ status: 'checking', capacity: null, error: '' });
    check();
    return () => { cancelled = true; window.clearTimeout(timer); activity?.stop(); };
  }, [voiceName, paused, round, stopWhenIdle]);
  return state;
}

const SHARED_GPU_POLL_MS = 15_000;

// Super users share one GPU that holds one voice at a time (owner 2026-11-30):
// when another super user picks a different voice, this tester says who did and
// waits for "Switch back" instead of silently taking the GPU back from them.
// takenBy: { who, voiceName, at } or null. switchedBy: the pick being switched back from.
function useSharedGpu(voice, enabled) {
  const [pick, setPick] = useState(null);
  const [round, setRound] = useState(0);
  const [switchedBy, setSwitchedBy] = useState(null);
  useEffect(() => {
    if (!enabled || !voice) return undefined;
    let cancelled = false;
    recordSharedGpuPick(voice).then((data) => { if (!cancelled) setPick(data?.pick || null); }).catch(() => {});
    const id = window.setInterval(() => {
      getSharedGpuPick().then((data) => { if (!cancelled) setPick(data?.pick || null); }).catch(() => {});
    }, SHARED_GPU_POLL_MS);
    return () => { cancelled = true; window.clearInterval(id); };
  }, [enabled, voice, round]);
  const takenBy = enabled && pick && !pick.byMe && pick.voiceName !== voice ? pick : null;
  function switchBack() {
    setSwitchedBy(takenBy);
    setPick(null);
    setRound((value) => value + 1);
  }
  return { takenBy, switchedBy, setSwitchedBy, switchBack, round };
}

function formatClock(value) {
  return new Intl.DateTimeFormat('en-SG', { timeZone: 'Asia/Singapore', hour: 'numeric', minute: '2-digit' }).format(new Date(value));
}

function SharedGpuTakenCard({ takenBy, voiceLabel, otherLabel, onSwitchBack }) {
  return (
    <Card className="border-amber-200 p-8 text-center sm:p-12">
      <h2 className="text-xl font-semibold text-slate-900">Switched by another super user</h2>
      <p className="mx-auto mt-2 max-w-md text-sm leading-6 text-slate-600">
        <b>{takenBy.who}</b> switched the shared super-user GPU to <b>{otherLabel}</b> at {formatClock(takenBy.at)} SGT.
        Super users share one GPU, which holds one voice at a time. Switching back takes about 1–2 minutes and moves it away from them.
      </p>
      <Button variant="dark" className="mt-5" onClick={onSwitchBack}>Switch back to {voiceLabel}</Button>
    </Card>
  );
}

const BOOT_MINUTES = 15;
const KEEP_ALIVE_MS = 5 * 60_000;
const FORGOTTEN_TAB_MS = 30 * 60_000; // then the coordinator turns the GPU off 30 min later
const SWITCH_MINUTES = 2;

// The same popup every other site shows while a GPU starts or switches. It
// opens only when the coordinator says a GPU really is starting or switching
// for this voice (STARTING / WARMING), never on a guess while the first check
// is still in flight (owner 2026-12-17: no popup when nothing is happening).
// Its clock is the coordinator's real start (waitStartedAt), kept across polls,
// reopening and reloads, so it never restarts at 0s.
function useVoiceWait(voiceName, gpu) {
  const previous = useRef(null);
  let wait = null;
  // A GPU boot is not tied to one voice: picking another voice mid-boot loads
  // that voice on the same GPU, so the boot's wait (timer, dismissal) carries
  // over. It closed for ~2 s on the switch and reopened (2026-12-24).
  const prev = previous.current;
  const carried = prev?.voiceId === voiceName ? prev
    : prev?.state === 'STARTING' ? { ...prev, voiceId: voiceName } : null;
  // The first answer for a newly picked voice is not back yet.
  if (gpu.status === 'checking' && carried) wait = carried;
  if (gpu.status === 'starting' && gpu.capacity) {
    wait = voiceCapacityWait(gpu.capacity, carried, voiceName);
    // A real wait already open stays through a passing in-between answer
    // (CHECKING while the server confirms the pick, a failed check) instead of
    // closing and reopening.
    const state = String(gpu.capacity.state || '').toUpperCase();
    if (!wait && carried && (state === 'CHECKING' || state === 'ERROR')) wait = carried;
    // A switch on a warm GPU takes seconds (12-27 s measured): the popup only
    // flashed open for ~5 s with a wrong countdown. The badge says it instead;
    // a switch that ends a boot keeps the boot's popup.
    if (state === 'WARMING' && !carried) wait = null;
  }
  useEffect(() => { previous.current = wait; });
  return wait;
}

// Lecturer: no GPU detail, just when to come back.
function readyEstimate(gpu, slotWarm) {
  const fromSlot = slotWarm?.estimatedReadyAt ? Date.parse(slotWarm.estimatedReadyAt) : 0;
  const capacity = gpu.capacity;
  const started = Number(capacity?.waitStartedAt) || 0;
  const fromCapacity = started ? started + (capacity?.state === 'STARTING' ? BOOT_MINUTES : SWITCH_MINUTES) * 60_000 : 0;
  return Math.max(fromSlot, fromCapacity) || 0;
}

function WarmingCard({ gpu, slotWarm }) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 15_000);
    return () => window.clearInterval(id);
  }, []);
  const eta = readyEstimate(gpu, slotWarm);
  const late = eta && now > eta;
  const time = eta ? new Intl.DateTimeFormat('en-SG', { timeZone: 'Asia/Singapore', hour: 'numeric', minute: '2-digit' }).format(new Date(eta)) : '';
  return (
    <Card className="p-8 text-center sm:p-12">
      <span className="relative mx-auto flex h-14 w-14 items-center justify-center rounded-full bg-primary/10 text-primary">
        <Loader2 size={26} className="animate-spin" />
      </span>
      <h2 className="mt-5 text-xl font-semibold text-slate-900">Your voice is getting ready</h2>
      <p className="mx-auto mt-2 max-w-md text-sm leading-6 text-slate-600">
        {late
          ? 'It is taking a little longer than usual. Please check back in a few minutes — this page opens your voice by itself when it is ready.'
          : time
            ? <>It should be ready at about <b>{time}</b>{eta - now > 60_000 ? ` (in about ${Math.ceil((eta - now) / 60_000)} min)` : ''}. You can leave this page open — it opens your voice by itself — or come back then.</>
            : 'This usually takes a few minutes. You can leave this page open — it opens your voice by itself when it is ready.'}
      </p>
      {gpu.error && gpu.status === 'error' && <p className="mx-auto mt-4 max-w-md rounded-lg bg-rose-50 px-3 py-2 text-sm text-rose-700">{gpu.error}</p>}
    </Card>
  );
}

// The voice could not be loaded on a GPU. Lecturers are told it has been
// reported; super users see why and what it needs (retrain / re-record).
function VoiceFailedCard({ gpu, slotWarm, audience }) {
  const failure = gpu.capacity?.voiceFailure || {};
  const reason = failure.reason || slotWarm?.reason || '';
  const rerecord = (failure.action || slotWarm?.action) === 'rerecord';
  return (
    <Card className="border-rose-200 p-8 text-center sm:p-12">
      <span className="mx-auto flex h-14 w-14 items-center justify-center rounded-full bg-rose-50 text-rose-600">
        <AlertTriangle size={26} />
      </span>
      {audience === 'lecturer' ? (
        <>
          <h2 className="mt-5 text-xl font-semibold text-slate-900">We could not load your voice</h2>
          <p className="mx-auto mt-2 max-w-md text-sm leading-6 text-slate-600">
            Something is wrong with your trained voice, so it cannot be tested right now. The Voice Studio team has been told automatically and will contact you about the next step. You do not need to do anything.
          </p>
        </>
      ) : (
        <>
          <h2 className="mt-5 text-xl font-semibold text-slate-900">Voice not loaded: {rerecord ? 'needs re-recording' : 'needs retraining'}</h2>
          <p className="mx-auto mt-2 max-w-lg text-sm leading-6 text-slate-700">{reason || 'The voice model loads but produces no speech.'}</p>
          <p className="mx-auto mt-2 max-w-lg text-xs leading-5 text-slate-500">No GPU is kept on or retried for this voice. {rerecord ? 'Withdraw the voice to reopen their recording page (at least 10 minutes), then retrain.' : 'Retrain it; if that fails, ask for new recordings.'}</p>
        </>
      )}
    </Card>
  );
}

// Joins the sentence clips into one WAV (all from the same voice, so one PCM
// format). Returns null if any clip is not a plain PCM WAV.
async function joinWavBlobs(blobs) {
  const parts = [];
  let format = null;
  for (const blob of blobs) {
    const view = new DataView(await blob.arrayBuffer());
    if (view.byteLength < 12 || view.getUint32(0, false) !== 0x52494646 || view.getUint32(8, false) !== 0x57415645) return null;
    let offset = 12;
    let fmt = null;
    let data = null;
    while (offset + 8 <= view.byteLength) {
      const id = view.getUint32(offset, false);
      const size = view.getUint32(offset + 4, true);
      if (id === 0x666d7420) fmt = new Uint8Array(view.buffer, offset + 8, size); // "fmt "
      if (id === 0x64617461) { data = new Uint8Array(view.buffer, offset + 8, Math.min(size, view.byteLength - offset - 8)); break; } // "data"
      offset += 8 + size + (size % 2);
    }
    if (!fmt || !data) return null;
    if (format && format.join(',') !== Array.from(fmt).join(',')) return null;
    format = format || Array.from(fmt);
    parts.push(data);
  }
  if (!format) return null;
  const dataBytes = parts.reduce((sum, part) => sum + part.length, 0);
  const header = new DataView(new ArrayBuffer(12 + 8 + format.length + 8));
  const writeId = (at, text) => { for (let i = 0; i < 4; i += 1) header.setUint8(at + i, text.charCodeAt(i)); };
  writeId(0, 'RIFF');
  header.setUint32(4, 4 + 8 + format.length + 8 + dataBytes, true);
  writeId(8, 'WAVE');
  writeId(12, 'fmt ');
  header.setUint32(16, format.length, true);
  format.forEach((byte, i) => header.setUint8(20 + i, byte));
  writeId(20 + format.length, 'data');
  header.setUint32(24 + format.length, dataBytes, true);
  return new Blob([header.buffer, ...parts], { type: 'audio/wav' });
}

// Speaks text in the voice, sentence by sentence (Live Fast), fetching the next
// sentence while the current one plays. progress: { done, total, phase } where
// phase is 'generating' (waiting for the first audio of a sentence) or 'playing'.
// speak() resolves to the whole reading as one WAV (null if stopped early), so
// it can be played again in one go with replay(url): no waits between sentences.
function useSpeaker(voiceName) {
  const [speaking, setSpeaking] = useState(false);
  const [progress, setProgress] = useState({ done: 0, total: 0, phase: '' });
  const [waiting, setWaiting] = useState(false);
  const [download, setDownload] = useState(null); // { url, name } of the last complete reading
  const [replaying, setReplaying] = useState(null); // url of the clip being played again
  const stopRef = useRef(false);
  const audioRef = useRef(null);

  useEffect(() => () => { stopRef.current = true; audioRef.current?.pause(); }, []);
  useEffect(() => () => { if (download?.url) URL.revokeObjectURL(download.url); }, [download]);

  function play(blob) {
    return new Promise((resolve) => {
      const url = URL.createObjectURL(blob);
      const audio = new Audio(url);
      audioRef.current = audio;
      const done = () => { URL.revokeObjectURL(url); resolve(); };
      audio.onended = done;
      audio.onerror = done;
      audio.play().catch(done);
    });
  }

  async function speak(text) {
    // Slide-style text (bullets, ":" / ";", symbols) is read as plain sentences.
    const sentences = splitSentences(prepareSpeechText(text));
    if (sentences.length === 0) return;
    noteTestActivity();
    audioRef.current?.pause();
    setReplaying(null);
    stopRef.current = false;
    setSpeaking(true);
    setDownload(null);
    setProgress({ done: 0, total: sentences.length, phase: 'generating' });
    const clips = [];
    const voiceProfileId = buildVoiceProfileId(voiceName);
    const fetchClip = (sentence) => runSynthesisWithRetry(
      () => synthesizeSentence({ voiceProfileId, text: sentence, text_lang: 'en' }),
      { isCancelled: () => stopRef.current, onCapacityWait: () => setWaiting(true), maxCapacityWaitMs: 5_000 },
    );
    try {
      let next = fetchClip(sentences[0]);
      for (let index = 0; index < sentences.length; index += 1) {
        setProgress({ done: index, total: sentences.length, phase: 'generating' });
        const { blob } = await next;
        setWaiting(false);
        if (stopRef.current) break;
        clips.push(blob);
        next = index + 1 < sentences.length ? fetchClip(sentences[index + 1]) : null;
        next?.catch(() => {});
        setProgress({ done: index, total: sentences.length, phase: 'playing' });
        await play(blob);
        if (stopRef.current) break;
      }
      setProgress((current) => ({ ...current, done: current.total, phase: '' }));
      // The whole reading, once every sentence was made.
      if (!stopRef.current && clips.length === sentences.length) {
        const joined = await joinWavBlobs(clips);
        if (joined) setDownload({ url: URL.createObjectURL(joined), name: `${voiceName}-reading.wav` });
        return joined;
      }
      return null;
    } finally {
      setSpeaking(false);
      setWaiting(false);
    }
  }

  function stop() {
    stopRef.current = true;
    audioRef.current?.pause();
    setSpeaking(false);
    setReplaying(null);
  }

  // Plays a finished reading again (the caller owns the url).
  function replay(url) {
    stop();
    noteTestActivity();
    const audio = new Audio(url);
    audioRef.current = audio;
    setReplaying(url);
    const done = () => setReplaying((current) => (current === url ? null : current));
    audio.onended = done;
    audio.onerror = done;
    audio.play().catch(done);
  }

  return { speak, stop, replay, speaking, replaying, progress, waiting, download };
}

function SpeakProgress({ speaker }) {
  const { progress, waiting, speaking } = speaker;
  if (!speaking || !progress.total) return null;
  // Each sentence counts half when its audio is being made, full once played.
  const fraction = Math.min(1, (progress.done + (progress.phase === 'playing' ? 0.5 : 0.15)) / progress.total);
  const label = waiting
    ? 'Getting the voice ready…'
    : progress.phase === 'generating'
      ? `Making sentence ${progress.done + 1} of ${progress.total}…`
      : `Speaking sentence ${progress.done + 1} of ${progress.total}`;
  return (
    <div className="space-y-1.5">
      <div className="h-1.5 overflow-hidden rounded-full bg-slate-100">
        <div className={cn('h-full rounded-full bg-primary transition-all duration-500', progress.phase === 'generating' && 'animate-pulse')} style={{ width: `${Math.max(4, fraction * 100)}%` }} />
      </div>
      <p className="flex items-center gap-1.5 text-xs text-slate-500">
        {progress.phase === 'generating' ? <Loader2 size={12} className="animate-spin" /> : <Volume2 size={12} />} {label}
      </p>
    </div>
  );
}

function ReadAloud({ voiceName, ready, onPickWord }) {
  const [text, setText] = useState('');
  const [error, setError] = useState('');
  const [scan, setScan] = useState(null);
  const [scanning, setScanning] = useState(false);
  const speaker = useSpeaker(voiceName);

  useEffect(() => { setScan(null); }, [text]);

  async function readAloud() {
    setError('');
    try {
      await speaker.speak(text);
    } catch (err) {
      setError(err?.message || 'Could not read the text aloud');
    }
  }

  async function scanText() {
    setScanning(true);
    try {
      const { data } = await scanOovWords(text);
      setScan(Array.isArray(data?.flagged) ? data.flagged : []);
    } catch (err) {
      setError(err?.response?.data?.error || err?.message || 'Scan failed');
    } finally {
      setScanning(false);
    }
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-3 sm:p-4">
      <textarea
        value={text}
        onChange={(event) => setText(event.target.value.slice(0, MAX_TEXT))}
        placeholder="Paste or type anything — a lecture paragraph works well."
        className="min-h-[180px] flex-1 resize-none rounded-xl border border-slate-200 p-4 text-[15px] leading-7 text-slate-800 placeholder:text-slate-400 focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/15"
      />
      <SpeakProgress speaker={speaker} />
      <div className="flex flex-wrap items-center gap-2">
        {speaker.speaking
          ? <Button variant="danger" size="lg" className="flex-1 sm:flex-none" onClick={speaker.stop}><Square size={15} /> Stop</Button>
          : <Button variant="dark" size="lg" className="flex-1 sm:flex-none" disabled={!text.trim() || !ready} onClick={readAloud}><Play size={15} /> Read aloud</Button>}
        <Button variant="outline" size="lg" className="flex-1 sm:flex-none" disabled={!text.trim() || scanning} onClick={scanText}>
          {scanning ? <Loader2 size={15} className="animate-spin" /> : <ScanSearch size={15} />} Scan text
        </Button>
        {speaker.download && !speaker.speaking && (
          speaker.replaying === speaker.download.url
            ? <Button variant="outline" size="lg" className="flex-1 sm:flex-none" onClick={speaker.stop}><Square size={15} /> Stop</Button>
            : <Button variant="outline" size="lg" className="flex-1 sm:flex-none" onClick={() => speaker.replay(speaker.download.url)}><RotateCcw size={15} /> Play again</Button>
        )}
        {speaker.download && !speaker.speaking && (
          <a href={speaker.download.url} download={speaker.download.name} className="inline-flex h-12 w-full items-center justify-center gap-2 rounded-lg border border-slate-300 bg-white px-4 text-sm font-semibold text-slate-700 hover:bg-slate-50 sm:w-auto sm:px-5 sm:text-base">
            <Download size={15} /> Download audio
          </a>
        )}
        <span className="order-first w-full text-right text-xs tabular-nums text-slate-500 sm:order-none sm:ml-auto sm:w-auto">{text.length}/{MAX_TEXT}</span>
      </div>
      {scan && (
        <div className="rounded-xl bg-slate-50 px-4 py-3 text-sm">
          {scan.length === 0
            ? <p className="flex items-center gap-2 text-emerald-700"><CheckCircle2 size={15} /> Every word is in the dictionary.</p>
            : (
              <>
                <p className="text-slate-600">These words may be said wrongly. Tap one to fix it in the Pronunciation panel.</p>
                <div className="mt-2 flex flex-wrap gap-1.5">
                  {scan.map((word) => (
                    <button key={word} type="button" onClick={() => onPickWord(word)} className="max-w-full rounded-full bg-amber-100 px-3 py-1.5 text-xs font-semibold text-amber-900 [overflow-wrap:anywhere] hover:bg-amber-200">{word}</button>
                  ))}
                </div>
              </>
            )}
        </div>
      )}
      {error && <p className="rounded-lg bg-rose-50 px-3 py-2 text-sm text-rose-700">{error}</p>}
    </div>
  );
}

// Under a reply: play its whole clip again in one go. A reply whose speaking
// was cut short has no clip yet, so it is spoken (and kept) again.
function ReplayButton({ message, speaker, onSpeak }) {
  const base = 'mt-1 inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-xs font-semibold text-slate-500 hover:bg-slate-100 hover:text-slate-800';
  if (message.audioUrl && speaker.replaying === message.audioUrl) {
    return <button type="button" className={base} onClick={speaker.stop}><Square size={12} /> Stop</button>;
  }
  if (message.audioUrl) return <button type="button" className={base} onClick={() => speaker.replay(message.audioUrl)}><RotateCcw size={12} /> Play again</button>;
  if (speaker.speaking) return null;
  return <button type="button" className={base} onClick={onSpeak}><Play size={12} /> Play</button>;
}

// Chat with the voice: type a question, the assistant answers in a few
// sentences, and the answer is spoken in the picked voice (Live Fast).
const CHAT_PROMPT = 'You are a friendly assistant helping a lecturer hear how their cloned voice sounds. '
  + 'Reply naturally in two or three short, clear sentences. Vary sentence length and include the occasional '
  + 'question so the voice can be heard in different intonations. Always respond only in English.';

const SpeechRecognition = typeof window !== 'undefined' ? (window.SpeechRecognition || window.webkitSpeechRecognition) : null;

function VoiceChat({ voiceName, ready }) {
  const [messages, setMessages] = useState([]);
  const [draft, setDraft] = useState('');
  const [status, setStatus] = useState('connecting'); // connecting | starting | ready | thinking | error
  // The chat service runs on the fixed GPU machine, which turns itself off when
  // idle: a failed connection starts it, then the chat reconnects until it is up.
  const [attempt, setAttempt] = useState(0);
  // A connection that was ready and then closed (the live session ended, the
  // service restarted or went idle) reconnects by itself; before, the input
  // just locked while the voice badge still said Ready.
  const [round, setRound] = useState(0);
  const reconnectRef = useRef(null);
  const awaitingReplyRef = useRef(false);
  const [notice, setNotice] = useState('');
  const startedServiceRef = useRef(false);
  const [error, setError] = useState('');
  const socketRef = useRef(null);
  const replyRef = useRef('');
  const listRef = useRef(null);
  const speaker = useSpeaker(voiceName);
  // Each reply keeps its whole spoken clip, so it can be played again.
  const nextIdRef = useRef(0);
  const clipUrlsRef = useRef([]);
  useEffect(() => () => clipUrlsRef.current.forEach((url) => URL.revokeObjectURL(url)), []);
  function speakReply(id, text) {
    return speaker.speak(text).then((blob) => {
      if (!blob) return;
      const url = URL.createObjectURL(blob);
      clipUrlsRef.current.push(url);
      setMessages((list) => list.map((message) => (message.id === id ? { ...message, audioUrl: url } : message)));
    }).catch((err) => setError(err?.message || 'Could not speak the reply'));
  }
  const speakRef = useRef(speakReply);
  speakRef.current = speakReply;
  const [listening, setListening] = useState(false);
  const recognitionRef = useRef(null);
  const sendTextRef = useRef(null);

  useEffect(() => () => recognitionRef.current?.abort(), []);

  function toggleMic() {
    if (listening) { recognitionRef.current?.stop(); return; }
    if (!SpeechRecognition) { setError('This browser cannot listen. Please use Chrome or Edge, or type instead.'); return; }
    speaker.stop();
    noteTestActivity();
    const recognition = new SpeechRecognition();
    recognition.lang = 'en-SG';
    recognition.interimResults = true;
    recognition.continuous = false;
    let finalText = '';
    recognition.onresult = (event) => {
      let interim = '';
      for (let i = event.resultIndex; i < event.results.length; i += 1) {
        if (event.results[i].isFinal) finalText += event.results[i][0].transcript;
        else interim += event.results[i][0].transcript;
      }
      setDraft((finalText + interim).trim());
    };
    recognition.onerror = (event) => {
      if (event.error === 'not-allowed') setError('Microphone access was blocked. Allow it in the address bar, then try again.');
      else if (event.error !== 'no-speech' && event.error !== 'aborted') setError(`Could not hear you: ${event.error}`);
    };
    recognition.onend = () => {
      setListening(false);
      if (finalText.trim()) sendTextRef.current?.(finalText.trim());
    };
    recognitionRef.current = recognition;
    setError('');
    setListening(true);
    recognition.start();
  }

  useEffect(() => {
    let closed = false;
    let ready = false;
    let retryTimer = null;
    function retryLater() {
      if (closed || ready || retryTimer) return;
      if (!startedServiceRef.current) {
        startedServiceRef.current = true;
        startInstance().catch(() => {});
      }
      setStatus('starting');
      setError('');
      retryTimer = window.setTimeout(() => setAttempt((count) => count + 1), 15_000);
    }
    function reconnect() {
      if (closed) return;
      closed = true;
      startedServiceRef.current = false;
      replyRef.current = '';
      setMessages((list) => list.filter((message) => !message.streaming));
      setError('');
      if (awaitingReplyRef.current) setNotice('The chat connection dropped before the answer came, so it reconnected. Please ask again.');
      awaitingReplyRef.current = false;
      setStatus('connecting');
      setAttempt(0);
      setRound((value) => value + 1);
    }
    reconnectRef.current = reconnect;
    const socket = createLiveChatSocket({
      language: 'en',
      systemPrompt: CHAT_PROMPT,
      getAuthToken: shouldAttachApiToken() ? acquireApiToken : null,
      onMessage: (event) => {
        if (closed) return;
        if (event?.type === 'session.ready') { ready = true; setStatus('ready'); setError(''); }
        if (event?.type === 'assistant.text.delta') {
          replyRef.current += event.text || '';
          setMessages((list) => {
            const last = list[list.length - 1];
            if (last?.role === 'assistant' && last.streaming) return [...list.slice(0, -1), { ...last, text: replyRef.current }];
            return [...list, { role: 'assistant', text: replyRef.current, streaming: true }];
          });
        }
        if (event?.type === 'assistant.text.done') {
          const text = String(event.text || replyRef.current).trim();
          replyRef.current = '';
          awaitingReplyRef.current = false;
          nextIdRef.current += 1;
          const id = nextIdRef.current;
          setMessages((list) => {
            const last = list[list.length - 1];
            const rest = last?.role === 'assistant' && last.streaming ? list.slice(0, -1) : list;
            return [...rest, { role: 'assistant', text, id }];
          });
          setStatus('ready');
          if (text) speakRef.current(id, text);
        }
        if (event?.type === 'error' || event?.type === 'session.auth.failed') {
          setStatus('error');
          setError(event.message || 'The chat could not start.');
        }
      },
      onError: (err) => {
        if (closed) return;
        // Not connected yet: the service is most likely off — start it and retry.
        if (!ready && attempt < 40) retryLater();
        else if (!ready) { setStatus('error'); setError(err.message); }
        // Was ready: the close that follows reconnects.
      },
      onClose: () => {
        if (closed) return;
        if (ready) reconnect();
        else if (attempt < 40) retryLater();
        else setStatus('error');
      },
    });
    socketRef.current = socket;
    return () => { closed = true; window.clearTimeout(retryTimer); socket.close(); };
  }, [attempt, round]);

  useEffect(() => { listRef.current?.scrollTo({ top: listRef.current.scrollHeight, behavior: 'smooth' }); }, [messages]);

  function send(event) {
    event.preventDefault();
    sendText(draft.trim());
  }

  function sendText(text) {
    if (!text || status !== 'ready') return;
    noteTestActivity();
    speaker.stop();
    setNotice('');
    replyRef.current = '';
    if (!socketRef.current?.send({ type: 'user.text', text })) {
      reconnectRef.current?.();
      return;
    }
    awaitingReplyRef.current = true;
    setMessages((list) => [...list, { role: 'user', text }]);
    setDraft('');
    setStatus('thinking');
  }
  sendTextRef.current = sendText;

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div ref={listRef} className="min-h-0 flex-1 space-y-3 overflow-y-auto overscroll-contain p-3 sm:p-4">
        {messages.length === 0 && (
          <div className="flex h-full flex-col items-center justify-center py-16 text-center">
            <MessageCircle size={28} className="text-slate-300" />
            <p className="mt-3 text-sm font-semibold text-slate-800">Ask anything</p>
            <p className="mt-1 max-w-xs text-xs text-slate-500">The answer is spoken in this voice, so you hear it in different sentences and tones.</p>
          </div>
        )}
        {messages.map((message, index) => (
          <div key={index} className={cn('flex flex-col', message.role === 'user' ? 'items-end' : 'items-start')}>
            <p className={cn('max-w-[85%] whitespace-pre-wrap rounded-2xl px-4 py-2.5 text-sm leading-6 [overflow-wrap:anywhere] sm:max-w-[80%]', message.role === 'user' ? 'bg-slate-900 text-white' : 'bg-slate-100 text-slate-800')}>{message.text}</p>
            {message.role === 'assistant' && !message.streaming && message.text && (
              <ReplayButton message={message} speaker={speaker} onSpeak={() => speakReply(message.id, message.text)} />
            )}
          </div>
        ))}
        {status === 'thinking' && <p className="flex items-center gap-1.5 text-xs text-slate-500"><Loader2 size={12} className="animate-spin" /> Thinking…</p>}
        {status === 'starting' && (
          <p className="flex items-center justify-center gap-1.5 text-xs text-amber-700"><Loader2 size={12} className="animate-spin" /> Starting the chat service — this usually takes 3–5 minutes. It connects by itself; Read aloud works meanwhile.</p>
        )}
      </div>
      <div className="space-y-2 border-t border-slate-100 p-3 sm:p-4">
        <SpeakProgress speaker={speaker} />
        <form onSubmit={send} className="flex gap-2">
          <input
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            placeholder={status === 'connecting' ? 'Connecting…' : status === 'starting' ? 'Starting the chat service…' : listening ? 'Listening… speak now' : 'Ask a question, or tap the mic'}
            disabled={status === 'connecting' || status === 'error' || !ready}
            enterKeyHint="send"
            className="h-11 min-w-0 flex-1 rounded-full border border-slate-300 px-4 text-sm focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/15 disabled:bg-slate-50"
          />
          <button
            type="button"
            onClick={toggleMic}
            disabled={status !== 'ready' || !ready}
            aria-label={listening ? 'Stop listening' : 'Speak your question'}
            className={cn('relative flex h-11 w-11 shrink-0 items-center justify-center rounded-full border disabled:opacity-40', listening ? 'border-rose-500 bg-rose-500 text-white' : 'border-slate-300 bg-white text-slate-700 hover:bg-slate-50')}
          >
            {listening && <span className="absolute inset-0 animate-ping rounded-full bg-rose-400/40" aria-hidden="true" />}
            <Mic size={16} />
          </button>
          {speaker.speaking
            ? <Button variant="danger" className="h-11 shrink-0 rounded-full px-3 sm:px-4" onClick={speaker.stop} aria-label="Stop"><Square size={14} /> <span className="hidden sm:inline">Stop</span></Button>
            : <Button type="submit" variant="dark" className="h-11 shrink-0 rounded-full px-3 sm:px-4" disabled={!draft.trim() || status !== 'ready' || !ready} aria-label="Send"><Send size={14} /> <span className="hidden sm:inline">Send</span></Button>}
        </form>
        {notice && <p className="rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-800">{notice}</p>}
        {error && <p className="rounded-lg bg-rose-50 px-3 py-2 text-sm text-rose-700">{error}</p>}
      </div>
    </div>
  );
}

// audience: 'superuser' (GPU popup, details) or 'lecturer' (tester hidden until
// the voice is ready; slotWarm = the slot's warm-up state for the estimate).
// The voice a super user last tested in this tab (sessionStorage: best effort).
const TEST_VOICE_KEY = 'vcs-studio-test-voice';
function readTestVoice() {
  try { return window.sessionStorage.getItem(TEST_VOICE_KEY) || ''; } catch { return ''; }
}
function writeTestVoice(name) {
  try { window.sessionStorage.setItem(TEST_VOICE_KEY, name); } catch { /* storage blocked: the URL still holds it */ }
}

export default function VoiceTestBench({
  voiceNames, voiceLabels = {}, header = null, audience = 'superuser', slotWarm = null,
}) {
  const [params, setParams] = useSearchParams();
  const requested = params.get('voice') || '';
  // Super users: opening the tester (or coming back to it) never prepares a voice
  // nobody chose. It fell back to the first in the list, so a GPU started for that
  // voice and the popup said "Starting a GPU with this voice" (2026-12-24). The
  // last pick in this tab comes back; otherwise nothing starts until one is chosen.
  const remembered = readTestVoice();
  const voice = voiceNames.includes(requested) ? requested
    : audience !== 'superuser' || voiceNames.length === 1 ? voiceNames[0] || ''
      : voiceNames.includes(remembered) ? remembered : '';
  const [tab, setTab] = useState('chat');
  const [pick, setPick] = useState(null);
  const shared = useSharedGpu(voice, audience === 'superuser');
  const gpu = useVoiceReady(voice, Boolean(shared.takenBy), shared.round, audience === 'superuser');
  const baseWait = useVoiceWait(voice, gpu);
  // Switching back after another super user took the GPU: say why it is switching.
  const wait = baseWait && shared.switchedBy && baseWait.state !== 'STARTING' ? {
    ...baseWait,
    title: `Switching back to ${voiceLabels[voice] || voice}`,
    message: `${shared.switchedBy.who} (another super user) had switched the shared GPU to ${voiceLabels[shared.switchedBy.voiceName] || shared.switchedBy.voiceName}. Switching it back to your voice now.`,
  } : baseWait;
  const ready = gpu.status === 'ready' && !shared.takenBy;
  const { setSwitchedBy } = shared;
  useEffect(() => { if (gpu.status === 'ready') setSwitchedBy(null); }, [gpu.status, setSwitchedBy]);
  // From this page's own check, or from the slot's warm-up (which already gave up).
  const failed = gpu.status === 'failed' || slotWarm?.state === 'VOICE_FAILED';
  useEffect(() => {
    reportActivity = audience === 'superuser' ? recordTestActivity : (voice ? () => recordVoiceActivity(voice) : null);
    noteTestActivity();
    return () => { reportActivity = null; };
  }, [audience, voice]);

  function chooseVoice(name) {
    writeTestVoice(name);
    const next = new URLSearchParams(params);
    next.set('voice', name);
    setParams(next, { replace: true });
  }

  return (
    <div className="space-y-4">
      {header}
      <Card className="flex flex-wrap items-center gap-3 px-3 py-3 sm:px-4">
        <label className="flex w-full min-w-0 items-center gap-2 text-sm font-medium text-slate-700 sm:w-auto">
          Voice
          {voiceNames.length > 1 ? (
            <select value={voice} onChange={(event) => chooseVoice(event.target.value)} className="h-10 min-w-0 flex-1 truncate rounded-lg border border-slate-300 bg-white px-2 text-sm sm:h-9 sm:w-auto sm:min-w-[220px] sm:max-w-md sm:flex-none">
              {!voice && <option value="" disabled>Choose a voice…</option>}
              {voiceNames.map((name) => <option key={name} value={name}>{voiceLabels[name] ? `${voiceLabels[name]} (${name})` : name}</option>)}
            </select>
          ) : (
            <span className="min-w-0 truncate font-semibold text-slate-900" title={voice}>{voiceLabels[voice] || voice}</span>
          )}
        </label>
        {voice && <span className={cn('inline-flex max-w-full items-center gap-1.5 rounded-full px-3 py-1 text-xs font-semibold', ready ? 'bg-emerald-50 text-emerald-700' : gpu.status === 'error' || failed ? 'bg-rose-50 text-rose-700' : 'bg-amber-50 text-amber-800')}>
          {ready ? <CheckCircle2 size={13} /> : gpu.status === 'error' || failed || shared.takenBy ? null : <Loader2 size={13} className="animate-spin" />}
          {shared.takenBy ? 'Switched by another super user' : ready ? 'Ready' : failed ? (audience === 'lecturer' ? 'Could not load your voice' : 'Voice not loaded') : gpu.status === 'error' ? 'This voice cannot be used' : audience === 'lecturer' ? 'Getting your voice ready' : (gpu.capacity?.state === 'STARTING' ? 'Starting a GPU with this voice' : gpu.capacity?.state === 'WARMING' ? 'Switching the GPU to this voice' : 'Getting this voice ready')}
        </span>}
        <div className="flex w-full gap-1 rounded-lg bg-slate-100 p-1 sm:ml-auto sm:w-auto" role="tablist" aria-label="How to test">
          {[['chat', 'Chat', MessageCircle], ['read', 'Read aloud', Volume2]].map(([value, label, Icon]) => (
            <button key={value} type="button" role="tab" aria-selected={tab === value} onClick={() => setTab(value)}
              className={cn('inline-flex flex-1 items-center justify-center gap-1.5 rounded-md px-3 py-2 text-sm font-semibold sm:flex-none sm:py-1.5', tab === value ? 'bg-white text-slate-900 shadow' : 'text-slate-500 hover:text-slate-800')}>
              <Icon size={14} /> {label}
            </button>
          ))}
        </div>
      </Card>
      {/* The cold-start popup, for everyone: shown while this person's GPU starts or switches. */}
      <GpuWaitDialog wait={shared.takenBy ? null : wait} />
      {gpu.status === 'error' && <p className="rounded-xl bg-rose-50 px-4 py-3 text-sm text-rose-700">{gpu.error}</p>}
      {gpu.status !== 'error' && gpu.error && audience === 'superuser' && <p className="rounded-xl bg-amber-50 px-4 py-3 text-sm text-amber-800">Still trying: {gpu.error}</p>}
      {!voice ? (
        <Card className="px-5 py-10 text-center text-sm text-slate-600">Choose a voice above to test it. Its GPU starts only once you pick one.</Card>
      ) : shared.takenBy ? (
        <SharedGpuTakenCard
          takenBy={shared.takenBy}
          voiceLabel={voiceLabels[voice] || voice}
          otherLabel={voiceLabels[shared.takenBy.voiceName] || shared.takenBy.voiceName}
          onSwitchBack={shared.switchBack}
        />
      ) : failed ? <VoiceFailedCard gpu={gpu} slotWarm={slotWarm} audience={audience} /> : audience === 'lecturer' && !ready ? (
        // Words can be fixed while the voice loads; they are in place when it opens.
        <div className="grid grid-cols-1 gap-4 xl:grid-cols-[minmax(0,1fr)_360px]">
          <WarmingCard gpu={gpu} slotWarm={slotWarm} />
          <PronunciationPanel voiceName={voice} />
        </div>
      ) : (
      <div className="grid grid-cols-1 gap-4 xl:grid-cols-[minmax(0,1fr)_360px]">
        {/* A bounded height so the chat scrolls inside and its input stays on screen. */}
        <Card className="flex h-[72dvh] min-h-[440px] max-h-[760px] min-w-0 flex-col overflow-hidden xl:h-[680px]">
          {tab === 'read'
            ? <ReadAloud key={voice} voiceName={voice} ready={ready} onPickWord={(word) => setPick({ word, at: Date.now() })} />
            : <VoiceChat key={voice} voiceName={voice} ready={ready} />}
        </Card>
        <div>{voice ? <PronunciationPanel voiceName={voice} prefill={pick} /> : null}</div>
      </div>
      )}
    </div>
  );
}
