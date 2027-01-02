import { formatDecimal } from '../../../core/i18n/format.util';
import type { AppLocale } from '../../../core/i18n/i18n.types';
import { DocumentStatus } from '../../space-documents/models/document.model';

/**
 * Processing status and retry of a document (#118). Mirrors `GET /documents/{id}/status` (#112) and
 * `POST /documents/{id}/retry` (#235).
 */

/** A run of the processing pipeline on a version (`processing_jobs`), oldest first. */
export interface ProcessingStep {
  id: string;
  versionId: string;
  /** Pipeline step, e.g. `ocr`, `segmentation`, `indexing`, `text_chunking`. */
  step: string;
  /** `pending`, `in_progress`, `completed` or `failed`. */
  status: string;
  error?: string | null;
  durationMs: number;
  pageCount: number;
  chunkCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface CurrentVersionStatus {
  id: string;
  versionNo: number;
  status: DocumentStatus;
  statusError: string | null;
  statusChangedAt: string;
}

/** Answer of `GET /documents/{id}/status` (document managers only). */
export interface DocumentProcessingStatus {
  documentId: string;
  /** Null for a document registered without a file. */
  currentVersion: CurrentVersionStatus | null;
  steps: ProcessingStep[];
}

/** Answer of `POST /documents/{id}/retry`: the version is back to `pending`. */
export interface RetryResult {
  documentId: string;
  versionId: string;
  from: string;
  status: string;
  statusChangedAt: string;
  processingJobId: string;
}

/**
 * When the document was last indexed, also while it is being indexed again: a run that succeeded is not touched
 * afterwards, a new one is added for the next indexing.
 */
export function lastIndexingOf(details: DocumentProcessingStatus): string | null {
  const version = details.currentVersion;
  if (version?.status === 'available') return version.statusChangedAt;
  return details.steps.filter((s) => s.status === 'completed').at(-1)?.updatedAt ?? null;
}

const JOB_STATUS_OPTIONS: Readonly<Record<string, { label: string; badgeClass: string }>> = {
  pending: { label: 'Waiting', badgeClass: 'bg-light-secondary text-secondary' },
  in_progress: { label: 'Running', badgeClass: 'bg-light-primary text-primary' },
  completed: { label: 'Done', badgeClass: 'bg-light-success text-success' },
  failed: { label: 'Failed', badgeClass: 'bg-light-danger text-danger' }
};

/** "text_chunking" → "Text chunking"; "ocr" → "OCR". */
export function processingStepLabel(step: string): string {
  if (step.toLowerCase() === 'ocr') return 'OCR';
  const words = step.replace(/[_-]+/g, ' ').trim();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

export function jobStatusOption(status: string): { label: string; badgeClass: string } {
  return (
    JOB_STATUS_OPTIONS[status] ?? { label: status, badgeClass: 'bg-light-secondary text-secondary' }
  );
}

/** "850 ms", "3.4 s", "2 min 5 s". */
export function formatDuration(ms: number | null | undefined, locale: AppLocale = 'en'): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms) || ms <= 0) return '—';
  if (ms < 1000) return `${Math.round(ms)} ms`;
  if (ms < 60_000) return `${formatDecimal(ms / 1000, locale)} s`;
  const minutes = Math.floor(ms / 60_000);
  const seconds = Math.round((ms % 60_000) / 1000);
  return seconds > 0 ? `${minutes} min ${seconds} s` : `${minutes} min`;
}
