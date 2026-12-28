// Voice Studio REST calls (lambda/studio). Uses the shared axios client so
// every call carries the Microsoft token and the signed-body headers.
import { apiClient as api } from '@/services/api.js';

const enc = encodeURIComponent;

export const getMe = () => api.get('/studio/me').then((res) => res.data);

// consent: the record the lecturer accepted (super users send none).
export async function createSubmission({ label, name, specialty = '', consent = null, trainingConfig = null, forPerson = null, confirmed = false }) {
  return (await api.post('/studio/submissions', {
    label, name, ...(specialty ? { specialty } : {}), ...(consent ? { consent } : {}), ...(trainingConfig ? { trainingConfig } : {}),
    ...(forPerson?.email ? { forEmail: forPerson.email, forName: forPerson.name || '' } : {}),
    ...(confirmed ? { confirmed: true } : {}),
  })).data;
}

/**
 * Email-only sign-in; an address with no account yet gets one on the spot.
 * A super-user address answers { codeSent } instead: call again with the emailed code.
 */
export async function emailSignIn({ email, name, code }) {
  return (await api.post('/studio/auth/login', { email, ...(name ? { name } : {}), ...(code ? { code } : {}) }, { vcsOptionalAuth: true })).data;
}

/** "Sign in with Google": credential is the Google ID token from Google Identity Services. */
export async function googleSignIn(credential) {
  return (await api.post('/studio/auth/google', { credential }, { vcsOptionalAuth: true })).data;
}

// Three at a time: fast, without saturating a lecturer's uplink.
async function putAll(uploads, files, onProgress) {
  const total = files.reduce((sum, file) => sum + file.size, 0) || 1;
  const sentByIndex = new Array(files.length).fill(0);
  const report = () => onProgress?.(sentByIndex.reduce((a, b) => a + b, 0) / total);
  let next = 0;
  async function worker() {
    while (next < uploads.length) {
      const index = next;
      next += 1;
      await putWithProgress(uploads[index].url, files[index], (loaded) => { sentByIndex[index] = loaded; report(); });
      sentByIndex[index] = files[index].size;
      report();
    }
  }
  await Promise.all([worker(), worker(), worker()]);
}

/**
 * The reading scripts go to S3 by presigned PUT, not in the submit body: the
 * site's WAF refuses any request body over 8 KB, and one full standard script
 * is ~25 KB. Returns the submit-body fields that point the server at them.
 */
async function sendKnownText(target, knownText) {
  if (Object.keys(knownText).length === 0) return {};
  // A server from before the S3 upload offers no target: send them inline as before.
  if (!target?.url) return { knownText };
  const file = new File([JSON.stringify({ version: 1, knownText })], 'reading-scripts.json', { type: 'application/json' });
  await putWithProgress(target.url, file, () => {});
  return { knownTextUploaded: true };
}

/**
 * Super user: replace a trained set's audio and retrain on it (owner 2026-12-02).
 * items = [{ file, duration }]; reasons/overrides say what the retrain focuses on.
 * The old recordings and voices stay; the set goes back on the line.
 */
export async function retrainWithNewAudio(jobId, items, { reasons = [], notes = '', overrides = {}, onProgress, confirmed = false } = {}) {
  const files = items.map((item) => item.file);
  const { uploads, knownTextUpload } = (await api.post(`/studio/admin/jobs/${enc(jobId)}/new-audio`, {
    files: files.map((file) => ({ name: file.name, type: file.type || 'audio/wav', size: file.size })), confirmed,
  })).data;
  await putAll(uploads, files, onProgress);
  const seconds = {};
  const knownText = {};
  uploads.forEach((upload, index) => {
    seconds[upload.key] = Math.round(Number(items[index].duration) || 0);
    if (items[index].knownText?.trim()) knownText[upload.key] = items[index].knownText;
  });
  return (await api.post(`/studio/admin/jobs/${enc(jobId)}/new-audio/submit`, {
    keys: uploads.map((u) => u.key), seconds, reasons, notes, overrides, ...(await sendKnownText(knownTextUpload, knownText)),
  })).data;
}

/**
 * Uploads the files straight to S3 (presigned PUT), then submits the set,
 * which queues training. onProgress(fraction) reports overall bytes sent.
 */
export async function uploadAndSubmit(jobId, items, { onProgress } = {}) {
  const files = items.map((item) => item.file);
  const { uploads, knownTextUpload } = (await api.post(`/studio/submissions/${enc(jobId)}/presign`, {
    files: files.map((file) => ({ name: file.name, type: file.type || 'audio/wav', size: file.size })),
  })).data;
  await putAll(uploads, files, onProgress);

  const sources = {};
  // Measured length of each file: the server needs at least 10 minutes in total.
  const seconds = {};
  // Part 2 readings carry the text that was read; training labels their clips with it.
  const knownText = {};
  uploads.forEach((upload, index) => {
    sources[upload.key] = items[index].source;
    seconds[upload.key] = Math.round(Number(items[index].duration) || 0);
    if (items[index].knownText) knownText[upload.key] = items[index].knownText;
  });
  return (await api.post(`/studio/submissions/${enc(jobId)}/submit`, {
    keys: uploads.map((u) => u.key), sources, seconds, ...(await sendKnownText(knownTextUpload, knownText)),
  })).data;
}

// Part 2: an AI term list for a specialty (count 50 or 100), and one reading
// scenario (≤12 terms) per call so each stays well inside the API time limit.
export const generateSpecialtyTerms = ({ specialty, focus = '', count }) => api.post('/studio/specialty/terms', { specialty, focus, count }).then((res) => res.data.terms);
export const writeSpecialtyScenario = ({ specialty, terms }) => api.post('/studio/specialty/scenarios', { specialty, terms }).then((res) => res.data);

function putWithProgress(url, file, onLoaded) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('PUT', url);
    xhr.setRequestHeader('Content-Type', file.type || 'audio/wav');
    xhr.upload.onprogress = (event) => onLoaded(event.loaded);
    xhr.onload = () => (xhr.status >= 200 && xhr.status < 300 ? resolve() : reject(new Error(`Upload of ${file.name} failed (${xhr.status})`)));
    xhr.onerror = () => reject(new Error(`Upload of ${file.name} failed — check your connection`));
    xhr.send(file);
  });
}

export const withdrawSubmission = (jobId) => api.post(`/studio/submissions/${enc(jobId)}/cancel`, {}).then((res) => res.data);
// feedback: { rating, likeness, issues[], words, comment }. Sending it ends the lecturer's testing; returns their fresh view.
export const sendFeedback = (jobId, feedback) => api.post(`/studio/submissions/${enc(jobId)}/feedback`, feedback).then((res) => res.data);

export const getVoiceAccess = (voice) => api.get(`/studio/voices/${enc(voice)}/access`).then((res) => res.data);
export const getPronunciations = (voice) => api.get(`/studio/voices/${enc(voice)}/pronunciations`).then((res) => res.data);
export const savePronunciation = (voice, entry) => api.post(`/studio/voices/${enc(voice)}/pronunciations`, entry).then((res) => res.data);
// DELETE never carries a body: CloudFront's signed Lambda origin rejects a DELETE
// with one (403 "signature does not match"), so arguments go in the query string.
export const deletePronunciation = (voice, word) => api.delete(`/studio/voices/${enc(voice)}/pronunciations`, { params: { word } }).then((res) => res.data);
// The shared dictionary: every voice, every site.
export const getSharedPronunciations = (search = '') => api.get('/studio/pronunciations', { params: { search } }).then((res) => res.data);
export const saveSharedPronunciation = (entry, search = '') => api.post('/studio/pronunciations', entry, { params: { search } }).then((res) => res.data);
export const deleteSharedPronunciation = (word, search = '') => api.delete('/studio/pronunciations', { params: { word, search } }).then((res) => res.data);

export const getOverview = () => api.get('/studio/admin/overview').then((res) => res.data);
export const runTick = () => api.post('/studio/admin/tick', {}).then((res) => res.data);
export const reviewJob = (jobId, body) => api.post(`/studio/admin/jobs/${enc(jobId)}/review`, body).then((res) => res.data);
// Slots belong to people. Super users draft, edit and publish; lecturers never book.
// A test slot may carry assignees: [{ email, name }] — one slot (and GPU) each.
export const addSlot = (slot) => api.post('/studio/admin/slots', slot).then((res) => res.data);
export const editSlot = (id, changes) => api.put(`/studio/admin/slots/${enc(id)}`, changes).then((res) => res.data);
export const deleteSlot = (id) => api.delete(`/studio/admin/slots/${enc(id)}`).then((res) => res.data);
// A published test slot's saved-but-unpublished changes (slot.pending) are thrown away.
export const discardSlotChanges = (id) => api.delete(`/studio/admin/slots/${enc(id)}/pending`).then((res) => res.data);
export const publishSlots = (kind) => api.post('/studio/admin/slots/publish', { kind }).then((res) => res.data);
export const retryJob = (jobId) => api.post(`/studio/admin/jobs/${enc(jobId)}/retry`, {}).then((res) => res.data);
export const cancelJob = (jobId, { email = false, notes = '' } = {}) => api.post(`/studio/admin/jobs/${enc(jobId)}/cancel`, { email, notes }).then((res) => res.data);
export const recordTestActivity = () => api.post('/studio/admin/test-activity', {}).then((res) => res.data);
export const getSharedGpuPick = () => api.get('/studio/admin/shared-gpu').then((res) => res.data);
export const recordSharedGpuPick = (voiceName) => api.post('/studio/admin/shared-gpu', { voiceName }).then((res) => res.data);
export const recordVoiceActivity = (voiceName) => api.post(`/studio/voices/${enc(voiceName)}/activity`, {}).then((res) => res.data);
export const sendTestEmail = () => api.post('/studio/admin/test-email', {}).then((res) => res.data);
export const clearCleanupLog = () => api.delete('/studio/admin/cleanup-log').then((res) => res.data);
export const deleteJob = (jobId) => api.delete(`/studio/admin/jobs/${enc(jobId)}`).then((res) => res.data);
// The entry's time goes in the query string (CloudFront rejects a DELETE with a body).
export const deleteFeedback = (jobId, at) => api.delete(`/studio/admin/jobs/${enc(jobId)}/feedback`, { params: { at } }).then((res) => res.data);
// confirmed: the super user agreed to the train-again warning (untested voice, or test slots cancelled).
export const resetPerson = (jobId, { email = false, notes = '', confirmed = false } = {}) => api.post(`/studio/admin/jobs/${enc(jobId)}/reset-person`, { email, notes, confirmed }).then((res) => res.data);

/** The server refused until the super user confirms (untested voice, or booked test slots get cancelled). */
export const needsTrainAgainConfirm = (error) => error?.response?.status === 409 && error?.response?.data?.code === 'CONFIRM_TRAIN_AGAIN';
export const requestRecordings = (jobId, notes) => api.post(`/studio/admin/jobs/${enc(jobId)}/request-recordings`, { notes }).then((res) => res.data);
export const addSuperuser = (email, name) => api.post('/studio/admin/superusers', { email, name }).then((res) => res.data);
export const renameSuperuser = (email, name) => api.put(`/studio/admin/superusers/${enc(email)}`, { name }).then((res) => res.data);
export const removeSuperuser = (email) => api.delete(`/studio/admin/superusers/${enc(email)}`).then((res) => res.data);

export function errorText(error, fallback = 'Something went wrong') {
  return error?.response?.data?.error || error?.message || fallback;
}

const SGT = 'Asia/Singapore';
export function formatSgt(value, { withDate = true } = {}) {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  const time = new Intl.DateTimeFormat('en-SG', { timeZone: SGT, hour: 'numeric', minute: '2-digit' }).format(date);
  if (!withDate) return time;
  const day = new Intl.DateTimeFormat('en-SG', { timeZone: SGT, weekday: 'short', day: 'numeric', month: 'short' }).format(date);
  return `${day}, ${time}`;
}

export function formatRange(start, end) {
  return `${formatSgt(start)} – ${formatSgt(end, { withDate: false })} SGT`;
}

/** "2026-11-20" + "13:00" in Singapore time -> ISO string. */
export function sgtToIso(dateText, timeText) {
  if (!dateText || !timeText) return '';
  const date = new Date(`${dateText}T${timeText}:00+08:00`);
  return Number.isNaN(date.getTime()) ? '' : date.toISOString();
}

export function relativeFromNow(value, now = Date.now()) {
  const minutes = Math.round((new Date(value).getTime() - now) / 60000);
  if (!Number.isFinite(minutes)) return '';
  if (minutes <= 1) return 'any minute now';
  if (minutes < 60) return `in about ${minutes} min`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return `in about ${hours} h${rest >= 10 ? ` ${rest} min` : ''}`;
}
