import { LEGAL_URLS } from "@/config/legal";
import { useI18n } from "@/i18n";
import {
  apiClient,
  loadHapticFeedback,
  localStorage,
  saveHapticFeedback,
  type StorageStats,
} from "@/services";
import { useAppTheme } from "@/theme";
import * as WebBrowser from "expo-web-browser";
import { useCallback, useEffect, useState } from "react";
import { useAppSession } from "./app-session-context";

export function useSettingsViewModel() {
  const session = useAppSession();
  const { locale, translations, toggleLocale } = useI18n();
  const { themePreference, resolvedScheme, cycleThemePreference } = useAppTheme();
  const [hapticFeedback, setHapticFeedbackState] = useState(true);
  const [storageStats, setStorageStats] = useState<StorageStats | null>(null);

  useEffect(() => {
    let active = true;
    loadHapticFeedback()
      .then((saved) => {
        if (active && saved !== null) {
          setHapticFeedbackState(saved);
        }
      })
      .catch(() => {});

    localStorage
      .getStats()
      .then((stats) => {
        if (active) setStorageStats(stats);
      })
      .catch(() => {});

    return () => {
      active = false;
    };
  }, []);

  const setHapticFeedback = useCallback((next: boolean) => {
    setHapticFeedbackState(next);
    void saveHapticFeedback(next);
  }, []);

  const openPrivacyPolicy = useCallback(() => {
    void WebBrowser.openBrowserAsync(LEGAL_URLS.privacyPolicy);
  }, []);

  const appearanceLabel =
    themePreference === "light"
      ? translations.settings.appearanceLight
      : themePreference === "dark"
        ? translations.settings.appearanceDark
        : translations.settings.appearanceSystem;

  return {
    email: session.user?.email ?? translations.settings.defaultEmail,
    isAuthenticated: session.isAuthenticated,
    permissionsCount: session.permissionsCount,
    locale,
    languageLabel: translations.settings.languageCode,
    toggleLanguage: toggleLocale,
    themePreference,
    resolvedScheme,
    appearanceLabel,
    cycleAppearance: cycleThemePreference,
    hapticFeedback,
    setHapticFeedback,
    apiBaseUrl: apiClient.getBaseUrl(),
    storageStats,
    openPrivacyPolicy,
    signOut: session.signOut,
  };
}
