export type AppLocale = 'en' | 'fr';

export type DeepStringRecord<T> = {
  readonly [K in keyof T]: T[K] extends readonly string[]
    ? readonly string[]
    : T[K] extends Record<string, unknown>
      ? DeepStringRecord<T[K]>
      : string;
};
