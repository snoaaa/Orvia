import { DOCUMENT, registerLocaleData } from '@angular/common';
import localeFr from '@angular/common/locales/fr';
import { Injectable, computed, effect, inject, signal } from '@angular/core';
import { AppLocale } from './i18n.types';
import { EN_TRANSLATIONS } from './translations.en';
import { FR_TRANSLATIONS, TranslationDictionary } from './translations.fr';

registerLocaleData(localeFr);

export const LOCALE_STORAGE_KEY = 'orvia.web.locale';

const DICTIONARIES: Readonly<Record<AppLocale, TranslationDictionary>> = {
  en: EN_TRANSLATIONS,
  fr: FR_TRANSLATIONS
};

export function normalizeLocale(value: string | null | undefined): AppLocale | null {
  if (!value) return null;
  const code = value.trim().toLowerCase();
  if (code === 'fr' || code.startsWith('fr-')) return 'fr';
  if (code === 'en' || code.startsWith('en-')) return 'en';
  return null;
}

export function resolveInitialLocale(): AppLocale {
  try {
    if (typeof localStorage !== 'undefined') {
      const saved = normalizeLocale(localStorage.getItem(LOCALE_STORAGE_KEY));
      if (saved) return saved;
    }
  } catch {
    // Ignore storage access errors in restricted contexts.
  }

  try {
    if (typeof navigator !== 'undefined') {
      const candidates = [...(navigator.languages ?? []), navigator.language];
      for (const candidate of candidates) {
        const matched = normalizeLocale(candidate);
        if (matched) return matched;
      }
    }
  } catch {
    // Fall back to French when navigator is unavailable.
  }

  return 'fr';
}

/** French counts 0 and 1 as singular, English only 1. A text such as "1 234" is a plural. */
function isSingular(value: string | number | undefined, locale: AppLocale): boolean {
  const count = Number(value);
  return locale === 'fr' ? Math.abs(count) < 2 : count === 1;
}

/** Fills `{{name}}` with a value, and `{{name|singular|plural}}` with the form that fits the value. */
export function interpolate(
  template: string,
  params?: Readonly<Record<string, string | number>>,
  locale: AppLocale = 'en'
): string {
  if (!params) return template;
  const chosen = template.replace(/\{\{(\w+)\|([^|}]*)\|([^|}]*)\}\}/g, (_, key: string, one: string, many: string) =>
    isSingular(params[key], locale) ? one : many
  );
  return chosen.replace(/\{\{(\w+)\}\}/g, (_, key: string) =>
    params[key] !== undefined ? String(params[key]) : `{{${key}}}`
  );
}

/**
 * Signal-based EN / FR localization service for the web portal.
 */
@Injectable({ providedIn: 'root' })
export class I18nService {
  private readonly doc = inject(DOCUMENT, { optional: true });

  readonly locale = signal<AppLocale>(resolveInitialLocale());
  readonly dict = computed<TranslationDictionary>(() => DICTIONARIES[this.locale()]);
  readonly dateLocale = computed<string>(() => (this.locale() === 'fr' ? 'fr-FR' : 'en-US'));

  constructor() {
    effect(() => {
      const current = this.locale();
      if (this.doc?.documentElement) {
        this.doc.documentElement.lang = current;
      }
    });
  }

  setLocale(next: AppLocale): void {
    this.locale.set(next);
    try {
      if (typeof localStorage !== 'undefined') {
        localStorage.setItem(LOCALE_STORAGE_KEY, next);
      }
    } catch {
      // Ignore storage write failures.
    }
  }

  toggleLocale(): void {
    this.setLocale(this.locale() === 'en' ? 'fr' : 'en');
  }

  /**
   * Resolves a dotted translation path (e.g. `dashboard.usersTitle`) and interpolates `{{params}}`.
   */
  t(key: string, params?: Readonly<Record<string, string | number>>): string {
    const dictionary: unknown = this.dict();
    let current: unknown = dictionary;
    for (const part of key.split('.')) {
      if (current && typeof current === 'object' && part in current) {
        current = (current as Record<string, unknown>)[part];
      } else {
        return key;
      }
    }
    return typeof current === 'string' ? interpolate(current, params, this.locale()) : key;
  }

  format(template: string, params?: Readonly<Record<string, string | number>>): string {
    return interpolate(template, params, this.locale());
  }
}
