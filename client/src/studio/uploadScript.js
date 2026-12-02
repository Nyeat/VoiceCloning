// What was read in an uploaded file (owner 2026-12-02). Every uploaded file
// must say: the Part 1 script, the Part 2 script, a pasted script, or no script
// (AI writes the words: a lecture or free talk). Training labels its clips with that text instead of
// the speech recogniser's guess; clips that do not match keep the guess.

export const UPLOAD_SCRIPT_CHOICES = Object.freeze([
  { id: 'part1', label: 'Part 1 script (normal reading)' },
  { id: 'part2', label: 'Part 2 script (medical terms)' },
  { id: 'own', label: 'Paste the script read' },
  // No script: the speech recogniser (Whisper) writes the words, as it always did;
  // nothing is matched against Parts 1/2, so unrelated audio is never mislabelled.
  { id: 'none', label: 'No script — let AI write it (lecture or free talk)' },
]);

/** The choices offered: Part 2 only once there is a Part 2 script. */
export function uploadScriptChoices({ hasPartTwo = false } = {}) {
  return UPLOAD_SCRIPT_CHOICES.filter((choice) => choice.id !== 'part2' || hasPartTwo);
}

function isUpload(take) {
  return take?.source === 'upload';
}

/** The text sent for a take: an upload's chosen script, a recorded take's own. */
export function resolveKnownText(take, { partOne = '', partTwo = '' } = {}) {
  if (!isUpload(take)) return take?.knownText || '';
  if (take.scriptChoice === 'part1') return partOne;
  if (take.scriptChoice === 'part2') return partTwo;
  if (take.scriptChoice === 'own') return String(take.ownText || '').trim();
  return '';
}

/** Uploads still missing a usable choice (none picked, an empty paste, or Part 2 gone). */
export function uploadsMissingScript(takes, { hasPartTwo = false } = {}) {
  return (takes || []).filter((take) => {
    if (!isUpload(take)) return false;
    if (take.scriptChoice === 'own') return !String(take.ownText || '').trim();
    if (take.scriptChoice === 'part2') return !hasPartTwo;
    return !['part1', 'none'].includes(take.scriptChoice);
  });
}
