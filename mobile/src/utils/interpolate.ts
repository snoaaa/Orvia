/** French counts 0 and 1 as singular, English only 1. */
function isSingular(value: string | number | undefined, locale: "fr" | "en"): boolean {
  const count = Number(value);
  return locale === "fr" ? Math.abs(count) < 2 : count === 1;
}

/** Fills `{{name}}` with a value, and `{{name|singular|plural}}` with the form that fits the value. */
export function interpolate(
  template: string,
  params?: Readonly<Record<string, string | number>>,
  locale: "fr" | "en" = "fr",
): string {
  if (!params) return template;
  return template
    .replace(/\{\{(\w+)\|([^|}]*)\|([^|}]*)\}\}/g, (_, key: string, one: string, many: string) =>
      isSingular(params[key], locale) ? one : many,
    )
    .replace(/\{\{(\w+)\}\}/g, (_, key: string) =>
      params[key] !== undefined ? String(params[key]) : `{{${key}}}`,
    );
}
