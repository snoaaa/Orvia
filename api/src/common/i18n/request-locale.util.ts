export type ApiLocale = 'fr' | 'en';

/**
 * The language asked for by `Accept-Language` (#305): the supported one with the highest weight, or null when the
 * header is missing or names neither French nor English. The apps send the language chosen in their settings.
 */
export function resolveRequestLocale(header: string | null | undefined): ApiLocale | null {
  if (!header) return null;
  let best: { locale: ApiLocale; weight: number } | null = null;
  for (const part of header.slice(0, 500).split(',')) {
    const [tag, ...params] = part.split(';').map((item) => item.trim().toLowerCase());
    const language = tag.split('-')[0];
    if (language !== 'fr' && language !== 'en') continue;
    const q = params.find((param) => param.startsWith('q='));
    const weight = q ? Number(q.slice(2)) : 1;
    if (!(weight > 0)) continue;
    if (!best || weight > best.weight) best = { locale: language, weight };
  }
  return best?.locale ?? null;
}
