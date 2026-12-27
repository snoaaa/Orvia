import { Component, DestroyRef, EventEmitter, Input, Output, inject, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { GoeyToastService } from 'goey-toast-angular';
import { apiErrorStatus } from '../../shared/api-error.util';
import { DocumentProcessingService } from '../services/document-processing.service';

/**
 * "Retry" for a failed document (#274): queues its current version again. Show it to document managers only,
 * like `POST /documents/{id}/retry`. `changed` tells the page that the status is no longer the one it shows.
 */
@Component({
  selector: 'app-retry-processing-button',
  standalone: true,
  template: `
    <button
      type="button"
      class="btn btn-sm btn-outline-danger d-inline-flex align-items-center gap-1 py-0 px-2 retry-processing"
      [attr.aria-label]="documentTitle ? 'Retry processing ' + documentTitle : 'Retry processing'"
      [disabled]="isRetrying()"
      (click)="retry()"
    >
      @if (isRetrying()) {
        <span class="spinner-border spinner-border-sm" aria-hidden="true"></span>
      } @else {
        <i class="ti ti-refresh" aria-hidden="true"></i>
      }
      <span>{{ isRetrying() ? 'Restarting...' : 'Retry' }}</span>
    </button>
  `
})
export class RetryProcessingButtonComponent {
  private readonly processingService = inject(DocumentProcessingService);
  private readonly toast = inject(GoeyToastService, { optional: true });
  private readonly destroyRef = inject(DestroyRef);

  @Input({ required: true }) documentId!: string;
  @Input() documentTitle = '';
  @Output() changed = new EventEmitter<void>();

  readonly isRetrying = signal(false);

  retry(): void {
    if (this.isRetrying()) return;
    this.isRetrying.set(true);
    this.processingService
      .retry(this.documentId)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          this.isRetrying.set(false);
          this.toast?.success('Processing restarted', {
            description: this.documentTitle
              ? `"${this.documentTitle}" is queued for processing again.`
              : 'This document is queued for processing again.'
          });
          this.changed.emit();
        },
        error: (error) => {
          this.isRetrying.set(false);
          const message = this.processingService.errorMessage(
            error,
            'Processing could not be restarted.'
          );
          const status = apiErrorStatus(error);
          if (status === 409) this.toast?.info('Already restarted', { description: message });
          else this.toast?.error('Could not retry processing', { description: message });
          // Retried or deleted by someone else meanwhile: the page is out of date.
          if (status === 409 || status === 404) this.changed.emit();
        }
      });
  }
}
