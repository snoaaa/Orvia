import { CommonModule } from '@angular/common';
import { Component, EventEmitter, Input, Output, inject } from '@angular/core';
import { I18nService } from '../../../core/i18n/i18n.service';
import { localizedDocStatus, localizedFailureReason } from '../../shared/doc-i18n.util';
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
          [attr.aria-label]="ariaLabel"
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
      <span class="text-muted">{{ i18n.t('docs.noFileBadge') }}</span>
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
  readonly i18n = inject(I18nService);

  /** Status of the current version; null or undefined for a document without a file. */
  @Input() status: string | null | undefined;
  /** Why processing failed (document managers only). */
  @Input() statusError: string | null | undefined;
  @Input() interactive = false;
  @Output() pressed = new EventEmitter<void>();

  get label(): string {
    return localizedDocStatus(this.i18n, this.status);
  }

  get badgeClass(): string {
    return documentStatusOption(this.status)?.badgeClass ?? 'bg-light-secondary';
  }

  get inProgress(): boolean {
    return PROCESSING_STATUSES.has(this.status ?? '');
  }

  /** The failure reason, shown only for failed documents. */
  get reason(): string | null {
    return this.status === 'error' ? localizedFailureReason(this.i18n, this.statusError) : null;
  }

  get title(): string | null {
    if (this.reason) return this.reason;
    if (!this.interactive) return null;
    return this.i18n.locale() === 'fr'
      ? 'Afficher les détails du traitement'
      : 'Show processing details';
  }

  get ariaLabel(): string {
    const statusWord = this.i18n.locale() === 'fr' ? 'Statut' : 'Status';
    const showDetails =
      this.i18n.locale() === 'fr' ? 'Afficher les détails du traitement' : 'Show processing details';
    return `${statusWord}: ${this.label}${this.reason ? ` (${this.reason})` : ''}. ${showDetails}`;
  }
}
