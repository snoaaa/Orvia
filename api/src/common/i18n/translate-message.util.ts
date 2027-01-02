import { FR_MESSAGES } from './messages.fr.js';
import type { ApiLocale } from './request-locale.util.js';

interface Pattern {
  regex: RegExp;
  names: string[];
  target: string;
}

const PLACEHOLDER = /\{(\w+)\}/g;

/** Added by class-validator when a rule checks every item of a list. */
const EACH_PREFIX = /^each value in /;

const exact = new Map<string, string>();
const patterns: Pattern[] = [];

for (const [source, target] of Object.entries(FR_MESSAGES)) {
  const names = [...source.matchAll(PLACEHOLDER)].map((match) => match[1]);
  if (names.length === 0) {
    exact.set(source, target);
    continue;
  }
  const body = source
    .split(/\{\w+\}/)
    .map((text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('([\\s\\S]+?)');
  patterns.push({ regex: new RegExp(`^${body}$`), names, target });
}
// The most precise sentence first: a pattern with more fixed text must win over a shorter one.
patterns.sort((a, b) => b.regex.source.length - a.regex.source.length);

/** Translates one message of the API. A message that is not in the catalogue is returned as it is. */
export function translateMessage(message: string, locale: ApiLocale | null): string {
  if (locale !== 'fr') return message;
  const text = message.replace(EACH_PREFIX, '');
  const known = exact.get(text);
  if (known !== undefined) return known;
  for (const { regex, names, target } of patterns) {
    const match = regex.exec(text);
    if (!match) continue;
    const values = new Map(names.map((name, index) => [name, match[index + 1]]));
    return target.replace(PLACEHOLDER, (_, name: string) => values.get(name) ?? '');
  }
  return message;
}

/** The `message` of an error body: one text, or the list of a validation error. Anything else is left alone. */
export function translateErrorBody<T>(message: T, locale: ApiLocale | null): T {
  if (typeof message === 'string') return translateMessage(message, locale) as T;
  if (Array.isArray(message)) {
    return message.map((item: unknown) => (typeof item === 'string' ? translateMessage(item, locale) : item)) as T;
  }
  return message;
}
