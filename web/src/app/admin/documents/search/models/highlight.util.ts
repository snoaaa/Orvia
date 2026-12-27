/** Parts of a text, to show the searched words highlighted (#282). */
export interface TextPart {
  text: string;
  match: boolean;
}

/** Longest passage shown; the API can send up to 8000 characters. */
export const SNIPPET_LENGTH = 320;
/** Text kept before the first searched word when the start of a passage is cut. */
const LEAD = 60;

/** Lower case without accents, one character for one character, so positions stay the same. */
function fold(text: string): string {
  return Array.from({ length: text.length }, (_, i) => {
    const base = text[i].normalize('NFD')[0].toLowerCase();
    return base.length === 1 ? base : text[i];
  }).join('');
}

/** The searched words worth highlighting: "l'école du soir" gives "ecole" and "soir". */
function searchedWords(query: string): string[] {
  const words = [
    ...new Set(
      fold(query.normalize('NFC'))
        .split(/[^\p{L}\p{N}]+/u)
        .filter(Boolean)
    )
  ];
  const long = words.filter((word) => word.length > 2);
  const selected = long.length > 0 ? long : words;
  return selected.sort((a, b) => b.length - a.length);
}

/**
 * A passage cut around its first searched word and split into plain and highlighted parts. Words match from their
 * start, ignoring case and accents: "carte" highlights "Cartes", not "écarte".
 */
export function highlight(text: string, query: string, maxLength = SNIPPET_LENGTH): TextPart[] {
  const full = text.normalize('NFC').replace(/\s+/g, ' ').trim();
  const words = searchedWords(query);
  const pattern =
    words.length > 0 ? new RegExp(`(?<![\\p{L}\\p{N}])(?:${words.join('|')})`, 'gu') : null;

  let start = 0;
  if (full.length > maxLength) {
    const first = pattern ? fold(full).search(pattern) : -1;
    if (first > LEAD) {
      const space = full.indexOf(' ', first - LEAD);
      start = Math.min(space >= 0 && space < first ? space + 1 : first, full.length - maxLength);
    }
  }
  let shown = full.slice(start, start + maxLength);
  if (start > 0) shown = `…${shown}`;
  if (start + maxLength < full.length) shown = `${shown.trimEnd()}…`;

  const parts: TextPart[] = [];
  let at = 0;
  for (const found of pattern ? fold(shown).matchAll(pattern) : []) {
    if (found.index > at) parts.push({ text: shown.slice(at, found.index), match: false });
    at = found.index + found[0].length;
    parts.push({ text: shown.slice(found.index, at), match: true });
  }
  if (at < shown.length) parts.push({ text: shown.slice(at), match: false });
  return parts;
}
