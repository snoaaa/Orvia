import { HttpClient, HttpParams } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import { Observable } from 'rxjs';
import { environment } from 'src/environments/environment';
import { formatDecimal } from '../../core/i18n/format.util';
import type { AppLocale } from '../../core/i18n/i18n.types';
import { apiErrorMessages, apiErrorStatus } from '../../documents/shared/api-error.util';

/** Periods of the dashboard: the last 7 or 30 days (one point per day) or 12 months (one per month). */
export type RagRange = '7d' | '30d' | '12m';

export const RAG_RANGE_OPTIONS: readonly { value: RagRange; label: string }[] = [
  { value: '7d', label: 'Last 7 days' },
  { value: '30d', label: 'Last 30 days' },
  { value: '12m', label: 'Last 12 months' }
];

/** Totals of `GET /rag-performance/summary` (#130); rates and latencies are null without requests. */
export interface RagSummaryTotals {
  requests: number;
  errors: number;
  errorRate: number | null;
  avgLatencyMs: number | null;
  p95LatencyMs: number | null;
  notEnoughEvidence: number;
  notEnoughEvidenceRate: number | null;
  reports: number;
}

/** One day (`YYYY-MM-DD`) or month (`YYYY-MM`) of the series, UTC. */
export interface RagSummaryPoint {
  bucket: string;
  requests: number;
  errors: number;
  avgLatencyMs: number | null;
  reports: number;
}

export interface RagSummary {
  range: RagRange;
  scope: 'platform' | 'school';
  since: string;
  totals: RagSummaryTotals;
  series: RagSummaryPoint[];
}

/** Calls the chat assistant metrics API (#130). */
@Injectable({
  providedIn: 'root'
})
export class RagMetricsService {
  private readonly http = inject(HttpClient);

  getSummary(range: RagRange, schoolId?: string): Observable<RagSummary> {
    let params = new HttpParams().set('range', range);
    if (schoolId) params = params.set('schoolId', schoolId);
    return this.http.get<RagSummary>(`${environment.apiUrl}/rag-performance/summary`, { params });
  }

  errorMessage(error: unknown, i18n?: { dict(): { metrics: { unreachableError: string; forbiddenError: string; loadFailedError: string } } }): string {
    const m = i18n?.dict().metrics;
    switch (apiErrorStatus(error)) {
      case 0:
        return m?.unreachableError ?? 'Unable to reach the API server. Please check that the backend is running.';
      case 403:
        return m?.forbiddenError ?? 'Only platform and school admins can see the chat assistant metrics.';
    }
    const messages = apiErrorMessages(error);
    return messages.length > 0
      ? messages.join('. ')
      : (m?.loadFailedError ?? 'The chat assistant metrics could not be loaded.');
  }
}

/** "1.2 s", "850 ms", or "—" when there is no value. */
export function formatLatency(ms: number | null, locale: AppLocale = 'en'): string {
  if (ms === null) return '—';
  return ms >= 1000 ? `${formatDecimal(ms / 1000, locale)} s` : `${Math.round(ms)} ms`;
}

/** 0.025 → "2.5%", 0.2 → "20%", null → "—". */
export function formatRate(rate: number | null, locale: AppLocale = 'en'): string {
  if (rate === null) return '—';
  const percent = rate * 100;
  const value = Number.isInteger(percent) ? String(percent) : formatDecimal(percent, locale);
  return locale === 'fr' ? `${value} %` : `${value}%`;
}

/** Axis label of a bucket: "Dec 8" for a day, "Dec 2026" for a month (UTC, like the API). */
export function bucketLabel(bucket: string, locale = 'en-US'): string {
  const monthly = bucket.length === 7;
  const date = new Date(monthly ? `${bucket}-01T00:00:00Z` : `${bucket}T00:00:00Z`);
  return date.toLocaleDateString(locale, {
    timeZone: 'UTC',
    month: 'short',
    ...(monthly ? { year: 'numeric' } : { day: 'numeric' })
  });
}
