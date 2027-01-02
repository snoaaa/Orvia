import { CommonModule, DOCUMENT } from '@angular/common';
import {
  Component,
  DestroyRef,
  EventEmitter,
  HostListener,
  Input,
  OnChanges,
  Output,
  SimpleChanges,
  computed,
  inject,
  signal
} from '@angular/core';
import { GoeyToastService } from 'goey-toast-angular';
import { Subscription } from 'rxjs';
import { I18nService } from '../../../core/i18n/i18n.service';
import { TranslatePipe } from '../../../core/i18n/translate.pipe';
import { apiErrorStatus } from '../../shared/api-error.util';
import { localizedFailureReason, localizedJobStatus, localizedProcessingStep } from '../../shared/doc-i18n.util';
import { PROCESSING_STATUSES } from '../../space-documents/models/document.model';
import { DocumentStatusBadgeComponent } from '../document-status-badge/document-status-badge.component';
import {
  DocumentProcessingStatus,
  formatDuration,
  lastIndexingOf
} from '../models/processing.model';
import { DocumentProcessingService } from '../services/document-processing.service';

/** How often the dialog refreshes while the document is being processed. */
export const PROCESSING_DETAILS_REFRESH_MS = 5000;

/** The document the dialog is about. */
export interface ProcessingDetailsTarget {
  id: string;
  title: string;
}

/**
 * Processing details of a document (#118): its status and since when, the failure reason, the processing
 * steps, and "Retry processing" for a failed document. Refreshes itself while the document is processing.
 * Open it by setting `document`; it emits `changed` when the status changed (or a retry was queued), so the
 * page behind can refresh, and `closed`.
 */
@Component({
  selector: 'app-processing-details-modal',
  standalone: true,
  imports: [CommonModule, DocumentStatusBadgeComponent, TranslatePipe],
  templateUrl: './processing-details-modal.component.html',
  styleUrls: ['./processing-details-modal.component.scss']
})
export class ProcessingDetailsModalComponent implements OnChanges {
  private readonly processingService = inject(DocumentProcessingService);
  private readonly toast = inject(GoeyToastService, { optional: true });
  private readonly browserDocument = inject(DOCUMENT);
  readonly i18n = inject(I18nService);

  @Input() document: ProcessingDetailsTarget | null = null;
  /** Whether the user may retry (document managers, like `POST /documents/{id}/retry`). */
  @Input() canRetry = false;
  @Output() closed = new EventEmitter<void>();
  @Output() changed = new EventEmitter<void>();

  readonly failureReason = (reason: string | null | undefined) => localizedFailureReason(this.i18n, reason);
  readonly duration = (ms: number | null | undefined) => formatDuration(ms, this.i18n.locale());

  stepLabel(step: string): string {
    return localizedProcessingStep(this.i18n, step);
  }

  jobStatus(status: string): { label: string; badgeClass: string } {
    return localizedJobStatus(this.i18n, status);
  }

  readonly details = signal<DocumentProcessingStatus | null>(null);
  readonly isLoading = signal(false);
  readonly loadError = signal<string | null>(null);
  readonly isRetrying = signal(false);
  readonly retryError = signal<string | null>(null);

  readonly status = computed(() => this.details()?.currentVersion?.status ?? null);
  readonly inProgress = computed(() => PROCESSING_STATUSES.has(this.status() ?? ''));
  readonly lastIndexing = computed(() => {
    const details = this.details();
    return details ? lastIndexingOf(details) : null;
  });
  readonly failed = computed(() => this.status() === 'error');

  private loading?: Subscription;
  private refreshTimer?: ReturnType<typeof setTimeout>;

  constructor() {
    const onVisibilityChange = () => {
      if (!this.browserDocument.hidden && this.document && this.inProgress()) this.load(true);
    };
    this.browserDocument.addEventListener('visibilitychange', onVisibilityChange);
    inject(DestroyRef).onDestroy(() => {
      this.stop();
      this.browserDocument.removeEventListener('visibilitychange', onVisibilityChange);
    });
  }

  ngOnChanges(changes: SimpleChanges): void {
    if (!changes['document']) return;
    const previous = changes['document'].previousValue as ProcessingDetailsTarget | null;
    if (previous?.id === this.document?.id) return;
    this.stop();
    this.details.set(null);
    this.loadError.set(null);
    this.retryError.set(null);
    this.isRetrying.set(false);
    if (this.document) this.load();
  }

  /** Fetches the status again; `quiet` keeps the current details on screen (automatic refresh). */
  load(quiet = false): void {
    const doc = this.document;
    if (!doc) return;
    clearTimeout(this.refreshTimer);
    this.loading?.unsubscribe();
    if (!quiet) this.isLoading.set(true);
    const before = this.status();
    this.loading = this.processingService.getStatus(doc.id).subscribe({
      next: (details) => {
        this.isLoading.set(false);
        this.loadError.set(null);
        this.details.set(details);
        if (before !== null && before !== this.status()) this.changed.emit();
        this.scheduleRefresh();
      },
      error: (error) => {
        this.isLoading.set(false);
        if (quiet) {
          // A failed automatic refresh is tried again later.
          this.scheduleRefresh();
          return;
        }
        this.loadError.set(
          this.processingService.errorMessage(
            error,
            this.i18n.locale() === 'fr'
              ? 'Les détails du traitement n’ont pas pu être chargés.'
              : 'The processing details could not be loaded.'
          )
        );
      }
    });
  }

  retry(): void {
    const doc = this.document;
    if (!doc || !this.canRetry || this.isRetrying()) return;
    const isFr = this.i18n.locale() === 'fr';
    this.isRetrying.set(true);
    this.retryError.set(null);
    this.processingService.retry(doc.id).subscribe({
      next: () => {
        this.isRetrying.set(false);
        this.toast?.success(isFr ? 'Traitement relancé' : 'Processing restarted', {
          description: isFr
            ? `« ${doc.title} » est de nouveau en file de traitement.`
            : `"${doc.title}" is queued for processing again.`
        });
        // The reload sees the status leave 'error' and tells the page behind (`changed`).
        this.load(true);
      },
      error: (error) => {
        this.isRetrying.set(false);
        const message = this.processingService.errorMessage(
          error,
          isFr ? 'Le traitement n’a pas pu être relancé.' : 'Processing could not be restarted.'
        );
        if (apiErrorStatus(error) === 409) {
          // Retried meanwhile (by someone else, or in another tab): show where it is now.
          this.toast?.info(isFr ? 'Déjà relancé' : 'Already restarted', { description: message });
          this.load(true);
          return;
        }
        this.retryError.set(message);
      }
    });
  }

  close(): void {
    if (this.isRetrying()) return;
    this.stop();
    this.closed.emit();
  }

  @HostListener('document:keydown.escape')
  onEscape(): void {
    if (this.document) this.close();
  }

  onBackdropClick(event: MouseEvent): void {
    if ((event.target as HTMLElement).classList.contains('modal')) this.close();
  }

  private scheduleRefresh(): void {
    clearTimeout(this.refreshTimer);
    if (!this.inProgress()) return;
    this.refreshTimer = setTimeout(() => {
      if (!this.browserDocument.hidden) this.load(true);
    }, PROCESSING_DETAILS_REFRESH_MS);
  }

  private stop(): void {
    clearTimeout(this.refreshTimer);
    this.loading?.unsubscribe();
    this.loading = undefined;
  }
}
