// Common misspellings of big mail domains (gmial.com, gmail.co, hotmial.com …).
// Sign-in has no password, so a mistyped address silently becomes a new,
// empty account that never gets our emails: catch the usual slips first.
const DOMAIN_FIXES = {
  'gmail.com': ['gmial.com', 'gmal.com', 'gmaill.com', 'gmali.com', 'gamil.com', 'gnail.com', 'gmail.co', 'gmail.con', 'gmail.cm', 'gmail.om', 'gmail.comm', 'gmail.cim', 'gmai.com', 'gmil.com', 'gmaul.com', 'gmsil.com', 'gimail.com', 'gemail.com', 'googlemail.co'],
  'hotmail.com': ['hotmial.com', 'hotmal.com', 'hotmai.com', 'hotmail.co', 'hotmail.con', 'hotnail.com', 'homail.com'],
  'outlook.com': ['outlok.com', 'outllok.com', 'outlook.co', 'outlook.con', 'outloo.com'],
  'yahoo.com': ['yaho.com', 'yahooo.com', 'yahoo.co', 'yahoo.con', 'yhoo.com'],
  'icloud.com': ['iclod.com', 'icloud.co', 'icloud.con', 'icoud.com'],
};
const FIX_BY_TYPO = new Map(Object.entries(DOMAIN_FIXES).flatMap(([good, typos]) => typos.map((typo) => [typo, good])));

/** The address with its domain corrected, or '' when it looks fine. */
export function emailTypoFix(email) {
  const text = String(email || '').trim().toLowerCase();
  const at = text.lastIndexOf('@');
  if (at < 1) return '';
  const good = FIX_BY_TYPO.get(text.slice(at + 1));
  return good ? `${text.slice(0, at)}@${good}` : '';
}
