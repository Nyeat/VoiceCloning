// What was read in an uploaded file (owner 2026-12-02). Recordings made in
// the app already send the script of the part they were recorded in. An
// uploaded file must choose: paste the script that was read, or no script (the
// speech recogniser, Whisper, writes the words, as it always did).

export const UPLOAD_SCRIPT_CHOICES = Object.freeze([
  { id: 'own', label: 'Paste the script read' },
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
