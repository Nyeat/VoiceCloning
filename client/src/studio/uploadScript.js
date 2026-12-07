// What was read in an uploaded file (owner 2026-12-02). Recordings made in
// the app already send the script of the part they were recorded in. An
// uploaded file must choose: paste the script that was read, or no script (the
// speech recogniser, Whisper, writes the words, as it always did).

// Longest script accepted per file: ~80k words, well past a 30-minute or
// multi-hour reading. The studio Lambda allows the same (MAX_KNOWN_TEXT_LENGTH).
export const MAX_UPLOAD_SCRIPT_CHARS = 500_000;
export const SCRIPT_FILE_ACCEPT = '.txt,text/plain';

export const UPLOAD_SCRIPT_CHOICES = Object.freeze([
  { id: 'own', label: 'Paste or upload the script read (.txt)' },
  { id: 'none', label: 'No script — let AI write it' },
]);

export function uploadScriptChoices() {
  return UPLOAD_SCRIPT_CHOICES;
}

function isUpload(take) {
  return take?.source === 'upload';
}

/** The text sent for a take: an upload's chosen script, a recorded take's own. */
export function resolveKnownText(take) {
  if (!isUpload(take)) return take?.knownText || '';
  if (take.scriptChoice === 'own') return String(take.ownText || '').trim();
  return '';
}

/** Uploads still missing a usable choice (none picked, or an empty paste). */
export function uploadsMissingScript(takes) {
  return (takes || []).filter((take) => {
    if (!isUpload(take)) return false;
    if (take.scriptChoice === 'own') return !String(take.ownText || '').trim();
    return take.scriptChoice !== 'none';
  });
}

/** The text of an uploaded .txt script; throws a readable message if unusable. */
export async function readScriptFile(file) {
  if (!file) throw new Error('No file chosen.');
  const isText = /\.txt$/iu.test(file.name || '') || file.type === 'text/plain';
  if (!isText) throw new Error('Choose a plain-text (.txt) file.');
  if (file.size > MAX_UPLOAD_SCRIPT_CHARS * 4) throw new Error('That script file is too large.');
  const text = String(await file.text()).replace(/^\uFEFF/u, '').replace(/\r\n?/gu, '\n');
  if (!text.trim()) throw new Error('That file is empty.');
  if (text.length > MAX_UPLOAD_SCRIPT_CHARS) {
    throw new Error(`That script is too long (${text.length.toLocaleString()} characters; the limit is ${MAX_UPLOAD_SCRIPT_CHARS.toLocaleString()}).`);
  }
  return text;
}
