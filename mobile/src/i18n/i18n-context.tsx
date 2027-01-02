import type { AppLocale } from "@/models/preferences";
import { loadSavedLocale, saveLocale } from "@/services";
import { interpolate } from "@/utils/interpolate";
import { pickSupportedLocale, setRequestLocale } from "@/utils/request-locale";
import * as Localization from "expo-localization";
import React, { createContext, use, useCallback, useEffect, useMemo, useState } from "react";
import { en } from "./en";
import { fr } from "./fr";

type DeepStringRecord<T> = {
  readonly [K in keyof T]: T[K] extends Record<string, unknown>
    ? DeepStringRecord<T[K]>
    : string;
};

export type AppTranslations = DeepStringRecord<typeof fr>;

const DICTIONARIES: Record<AppLocale, AppTranslations> = {
  fr,
  en,
};

/**
 * French is the primary language (§6 / #131): a phone in French or English opens the app in its language, any
 * other one in French, until changed in settings.
 */
export function resolveDefaultLocale(): AppLocale {
  try {
    return pickSupportedLocale(Localization.getLocales().map((item) => item.languageCode));
  } catch {
    // Default to French when locale detection is unavailable.
    return "fr";
  }
}

interface I18nContextValue {
  locale: AppLocale;
  translations: AppTranslations;
  setLocale: (next: AppLocale) => Promise<void>;
  toggleLocale: () => Promise<void>;
  format: (template: string, params?: Record<string, string | number>) => string;
}

const I18nContext = createContext<I18nContextValue | null>(null);

export function I18nProvider({ children }: { children: React.ReactNode }) {
  const [locale, setLocaleState] = useState<AppLocale>(() => {
    const initial = resolveDefaultLocale();
    // Set before the first screen mounts, so its very first request already carries the language.
    setRequestLocale(initial);
    return initial;
  });

  useEffect(() => {
    let active = true;
    loadSavedLocale()
      .then((saved) => {
        if (active && saved) {
          setRequestLocale(saved);
          setLocaleState(saved);
        }
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, []);

  const setLocale = useCallback(async (next: AppLocale) => {
    setRequestLocale(next);
    setLocaleState(next);
    await saveLocale(next);
  }, []);

  const toggleLocale = useCallback(async () => {
    await setLocale(locale === "fr" ? "en" : "fr");
  }, [locale, setLocale]);

  const value = useMemo<I18nContextValue>(
    () => ({
      locale,
      translations: DICTIONARIES[locale],
      setLocale,
      toggleLocale,
      format: (template, params) => interpolate(template, params, locale),
    }),
    [locale, setLocale, toggleLocale],
  );

  return <I18nContext value={value}>{children}</I18nContext>;
}

export function useI18n(): I18nContextValue {
  const ctx = use(I18nContext);
  if (!ctx) {
    throw new Error("useI18n must be used within an I18nProvider");
  }
  return ctx;
}
