import { DOCUMENT } from '@angular/common';
import { Component, DestroyRef, OnInit, computed, inject, input, signal } from '@angular/core';
import { Subscription } from 'rxjs';
import { I18nService } from '../../../core/i18n/i18n.service';
import { localizedFailureReason } from '../../shared/doc-i18n.util';
import { apiErrorStatus } from '../../shared/api-error.util';
import { PROCESSING_STATUSES } from '../../space-documents/models/document.model';
import { DocumentStatusBadgeComponent } from '../document-status-badge/document-status-badge.component';
import { CurrentVersionStatus } from '../models/processing.model';
import { RetryProcessingButtonComponent } from '../retry-processing-button/retry-processing-button.component';
import { DocumentProcessingService } from '../services/document-processing.service';

/** How often the status is fetched again until it is final. */
export const LIVE_STATUS_REFRESH_MS = 5000;

/**
 * Status of one document that follows its processing by itself (#274): fetched again every few seconds until it
 * is available or failed, not while the browser tab is hidden. A failure shows its reason and "Retry". For
 * document managers, like `GET /documents/{id}/status`. Shows its content until the first answer.
 */
@Component({
  selector: 'app-live-document-status',
  standalone: true,
  imports: [DocumentStatusBadgeComponent, RetryProcessingButtonComponent],
  template: `
    @if (version(); as v) {
      <div class="d-flex align-items-center flex-wrap gap-2" aria-live="polite">
        <app-document-status-badge [status]="v.status" [statusError]="v.statusError" />
        @if (v.status === 'error') {
          <app-retry-processing-button
            [documentId]="documentId()"
            [documentTitle]="documentTitle()"
            (changed)="load()"
          />
        }
      </div>
      @if (v.status === 'error') {
        <div class="text-danger text-sm mt-1 live-status-error">
          {{ failureReason(v.statusError) || (i18n.locale() === 'fr' ? 'Le traitement a échoué.' : 'Processing failed.') }}
        </div>
      }
    } @else {
      <ng-content />
    }
  `
})
export class LiveDocumentStatusComponent implements OnInit {
  private readonly processingService = inject(DocumentProcessingService);
  private readonly browserDocument = inject(DOCUMENT);
  readonly i18n = inject(I18nService);
  readonly failureReason = (reason: string | null | undefined) => localizedFailureReason(this.i18n, reason);

  readonly documentId = input.required<string>();
  readonly documentTitle = input('');

  readonly version = signal<CurrentVersionStatus | null>(null);
  private readonly isFinal = computed(
    () => this.version() !== null && !PROCESSING_STATUSES.has(this.version()?.status ?? '')
  );
  /** The document has no file, is gone, or is no longer the user's to manage: nothing to follow. */
  private stopped = false;
  private loading?: Subscription;
  private refreshTimer?: ReturnType<typeof setTimeout>;

  constructor() {
    const onVisibilityChange = () => {
      if (!this.browserDocument.hidden && !this.isFinal() && !this.stopped) this.load();
    };
    this.browserDocument.addEventListener('visibilitychange', onVisibilityChange);
    inject(DestroyRef).onDestroy(() => {
      clearTimeout(this.refreshTimer);
      this.loading?.unsubscribe();
      this.browserDocument.removeEventListener('visibilitychange', onVisibilityChange);
    });
  }

  ngOnInit(): void {
    this.load();
  }

  load(): void {
    clearTimeout(this.refreshTimer);
    this.loading?.unsubscribe();
    this.loading = this.processingService.getStatus(this.documentId()).subscribe({
      next: ({ currentVersion }) => {
        this.version.set(currentVersion);
        this.stopped = currentVersion === null;
        this.scheduleRefresh();
      },
      error: (error) => {
        this.stopped = [401, 403, 404].includes(apiErrorStatus(error) ?? 0);
        this.scheduleRefresh();
      }
    });
  }

  private scheduleRefresh(): void {
    clearTimeout(this.refreshTimer);
    if (this.isFinal() || this.stopped) return;
    this.refreshTimer = setTimeout(() => {
      if (!this.browserDocument.hidden) this.load();
    }, LIVE_STATUS_REFRESH_MS);
  }
}
