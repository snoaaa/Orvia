import { CommonModule } from '@angular/common';
import { Component, DestroyRef, inject, signal } from '@angular/core';
import { ActivatedRoute, RouterModule } from '@angular/router';
import { Subscription } from 'rxjs';
import { I18nService } from '../../../core/i18n/i18n.service';
import { TranslatePipe } from '../../../core/i18n/translate.pipe';
import { apiErrorStatus } from '../../../documents/shared/api-error.util';
import { PortalSessionService } from '../../../identity/services/portal-session.service';
import {
  MonitoredConversationDetail,
  pageLabel,
  reportReasonLabel
} from '../models/monitoring.model';
import { ConversationMonitoringService } from '../services/conversation-monitoring.service';

/**
 * A monitored conversation (`/admin/conversations/:id`, #129): its metadata and **only its reported answers**,
 * each with the question it answers, its citations and its reports. The API never sends the other messages.
 */
@Component({
  selector: 'app-monitored-conversation',
  standalone: true,
  imports: [CommonModule, RouterModule, TranslatePipe],
  templateUrl: './monitored-conversation.component.html',
  styleUrls: ['./monitored-conversation.component.scss']
})
export class MonitoredConversationComponent {
  private readonly route = inject(ActivatedRoute);
  private readonly monitoringService = inject(ConversationMonitoringService);
  readonly session = inject(PortalSessionService);
  readonly i18n = inject(I18nService);

  readonly pageLabel = pageLabel;

  reasonLabel(reason: string): string {
    return reportReasonLabel(reason, this.i18n.locale());
  }

  readonly conversationId = this.route.snapshot.paramMap.get('id') ?? '';
  /** The tab to go back to on the monitoring page. */
  readonly backTab = this.route.snapshot.queryParamMap.get('from') === 'reports' ? 'reports' : null;

  readonly conversation = signal<MonitoredConversationDetail | null>(null);
  readonly isLoading = signal(true);
  readonly errorMessage = signal('');
  /** Unknown, deleted or another school's conversation (or an invalid id): nothing to retry. */
  readonly notFound = signal(false);

  private loading?: Subscription;

  constructor() {
    inject(DestroyRef).onDestroy(() => this.loading?.unsubscribe());
    this.load();
  }

  load(): void {
    this.loading?.unsubscribe();
    this.isLoading.set(true);
    this.errorMessage.set('');
    this.notFound.set(false);
    this.loading = this.monitoringService.getConversation(this.conversationId).subscribe({
      next: (conversation) => {
        this.conversation.set(conversation);
        this.isLoading.set(false);
      },
      error: (error) => {
        this.isLoading.set(false);
        const isFr = this.i18n.locale() === 'fr';
        const status = apiErrorStatus(error);
        if (status === 404 || status === 400) {
          this.notFound.set(true);
          this.errorMessage.set(
            isFr
              ? 'Cette conversation n’existe pas, a été supprimée ou appartient à une autre école.'
              : 'This conversation does not exist, was deleted, or belongs to another school.'
          );
          return;
        }
        this.errorMessage.set(
          this.monitoringService.errorMessage(
            error,
            isFr ? 'La conversation n’a pas pu être chargée.' : 'The conversation could not be loaded.'
          )
        );
      }
    });
  }
}
