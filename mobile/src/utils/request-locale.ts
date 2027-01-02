/**
 * Language sent to the API as `Accept-Language` (#305): its messages and the answers of the assistant follow the
 * language chosen in the app, not the one of the phone. Set by the i18n provider, read by the API client.
 */
let requestLocale: "fr" | "en" = "fr";

export function setRequestLocale(locale: "fr" | "en"): void {
  requestLocale = locale;
}

export function getRequestLocale(): "fr" | "en" {
  return requestLocale;
}

/** First language of the phone that the app speaks; French, its main language, when there is none. */
export function pickSupportedLocale(languageCodes: readonly (string | null | undefined)[]): "fr" | "en" {
  for (const code of languageCodes) {
    const language = code?.toLowerCase();
    if (language === "fr" || language === "en") return language;
  }
  return "fr";
}
