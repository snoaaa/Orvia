import { CommonModule } from '@angular/common';
import { Component, EventEmitter, Input, Output } from '@angular/core';
import {
  PROCESSING_STATUSES,
  documentStatusOption
} from '../../space-documents/models/document.model';

/**
 * Processing status of a document's current version (#118): a coloured badge, animated while the
 * document is being processed. When `interactive`, it is a button that opens the processing details
 * (document managers only: the API shows processing details to them only).
 */
@Component({
  selector: 'app-document-status-badge',
  standalone: true,
  imports: [CommonModule],
  template: `
    @if (status) {
      @if (interactive) {
        <button
          type="button"
          class="badge status-badge status-badge-button"
          [ngClass]="badgeClass"
          [attr.title]="title"
          [attr.aria-label]="
            'Status: ' + label + (reason ? ' (' + reason + ')' : '') + '. Show processing details'
          "
          (click)="pressed.emit()"
        >
          <ng-container [ngTemplateOutlet]="content" />
        </button>
      } @else {
        <span class="badge status-badge" [ngClass]="badgeClass" [attr.title]="title">
          <ng-container [ngTemplateOutlet]="content" />
        </span>
        @if (reason) {
          <span class="visually-hidden">: {{ reason }}</span>
        }
      }
    } @else {
      <span class="text-muted">No file</span>
    }

    <ng-template #content>
      @if (inProgress) {
        <span class="spinner-grow status-spinner me-1" aria-hidden="true"></span>
      }
      {{ label }}
      @if (reason) {
        <i class="ti ti-info-circle ms-1" aria-hidden="true"></i>
      }
    </ng-template>
  `,
  styles: [
    `
      .status-badge {
        cursor: default;
        display: inline-flex;
        align-items: center;
      }

      .status-badge-button {
        cursor: pointer;
        font: inherit;
        font-size: 0.75em;
        font-weight: 600;

        &:hover,
        &:focus-visible {
          filter: brightness(0.95);
          text-decoration: underline;
        }
      }

      .status-spinner {
        width: 0.5rem;
        height: 0.5rem;
      }
    `
  ]
})
export class DocumentStatusBadgeComponent {
  /** Status of the current version; null or undefined for a document without a file. */
  @Input() status: string | null | undefined;
  /** Why processing failed (document managers only). */
  @Input() statusError: string | null | undefined;
  @Input() interactive = false;
  @Output() pressed = new EventEmitter<void>();

  get label(): string {
    return documentStatusOption(this.status)?.label ?? this.status ?? '';
  }

  get badgeClass(): string {
    return documentStatusOption(this.status)?.badgeClass ?? 'bg-light-secondary';
  }

  get inProgress(): boolean {
    return PROCESSING_STATUSES.has(this.status ?? '');
  }

  /** The failure reason, shown only for failed documents. */
  get reason(): string | null {
    return this.status === 'error' && this.statusError ? this.statusError : null;
  }

  get title(): string | null {
    if (this.reason) return this.reason;
    return this.interactive ? 'Show processing details' : null;
  }
}
