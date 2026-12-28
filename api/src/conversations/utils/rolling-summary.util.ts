import { ROLLING_SUMMARY_MAX_LENGTH } from '../../rag-client/rag-contract.validator.js';

/** Trimmed and cut to the RAG limit; null when empty or not a string. */
export function normalizeRollingSummary(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const summary = value.trim().slice(0, ROLLING_SUMMARY_MAX_LENGTH).trim();
  return summary.length > 0 ? summary : null;
}

/**
 * The summary to keep after an answer (#251), or null to leave the stored one untouched.
 * The RAG service echoes `parameters.rollingSummary` on every answer and sets `rollingSummaryUpdated: true` only
 * when it refreshed it, so an echo of what we sent is never written back. When an older RAG service sends no flag,
 * the summary is kept only if it differs from the one we sent.
 */
export function selectRollingSummaryToStore(
  parameters: Record<string, unknown> | null | undefined,
  sentSummary: string | null | undefined,
): string | null {
  if (!parameters) return null;
  const summary = normalizeRollingSummary(parameters.rollingSummary);
  if (!summary) return null;
  const updated = parameters.rollingSummaryUpdated;
  if (updated === true) return summary;
  if (updated === false) return null;
  return summary === normalizeRollingSummary(sentSummary) ? null : summary;
}

/** `parameters` without the summary: it is kept on the conversation and never shown to clients (#251). */
export function omitRollingSummary<T extends Record<string, unknown>>(parameters: T): Omit<T, 'rollingSummary'>;
export function omitRollingSummary<T extends Record<string, unknown>>(parameters: T | null | undefined): Omit<T, 'rollingSummary'> | null;
export function omitRollingSummary<T extends Record<string, unknown>>(parameters: T | null | undefined): Omit<T, 'rollingSummary'> | null {
  if (!parameters) return null;
  const { rollingSummary: _summary, ...rest } = parameters;
  return rest;
}
