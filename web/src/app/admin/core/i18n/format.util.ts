import type { AppLocale } from './i18n.types';

const NUMBER_LOCALE: Readonly<Record<AppLocale, string>> = { en: 'en-US', fr: 'fr-FR' };

/** "3.4" in English, "3,4" in French. */
export function formatDecimal(value: number, locale: AppLocale = 'en', digits = 1): string {
  return value.toLocaleString(NUMBER_LOCALE[locale], {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits
  });
}

/** "1.5 MB" in English, "1,5 Mo" in French. */
export function formatFileSize(bytes: number, locale: AppLocale = 'en'): string {
  const [b, kb, mb] = locale === 'fr' ? ['o', 'Ko', 'Mo'] : ['B', 'KB', 'MB'];
  if (bytes < 1024) return `${bytes} ${b}`;
  if (bytes < 1024 * 1024) return `${formatDecimal(bytes / 1024, locale)} ${kb}`;
  return `${formatDecimal(bytes / (1024 * 1024), locale)} ${mb}`;
}
