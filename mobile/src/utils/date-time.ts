/** "2 janv. 2027, 19:48" in French, "Jan 2, 2027, 7:48 PM" in English. */
export function formatDateTime(value: string | Date, locale: "fr" | "en"): string {
  return new Date(value).toLocaleString(locale === "fr" ? "fr-FR" : "en-US", {
    dateStyle: "medium",
    timeStyle: "short",
  });
}
