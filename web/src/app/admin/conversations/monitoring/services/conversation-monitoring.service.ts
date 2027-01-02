import { HttpClient, HttpParams } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import { Observable } from 'rxjs';
import { environment } from 'src/environments/environment';
import { I18nService } from '../../../core/i18n/i18n.service';
import { apiErrorMessages, apiErrorStatus } from '../../../documents/shared/api-error.util';
import {
  AnswerReport,
  ConversationFilter,
  MonitoredConversation,
  MonitoredConversationDetail,
  Paginated,
  ReportFilter
} from '../models/monitoring.model';

/** Calls the conversation monitoring API (#129) for platform and school admins. */
@Injectable({
  providedIn: 'root'
})
export class ConversationMonitoringService {
  private readonly http = inject(HttpClient);
  private readonly i18n = inject(I18nService);
  private readonly baseUrl = `${environment.apiUrl}/conversations`;

  /** Conversations of the admin's scope, newest activity first: metadata only. */
  getConversations(filter: ConversationFilter): Observable<Paginated<MonitoredConversation>> {
    let params = pageParams(filter.page, filter.limit);
    if (filter.schoolId) params = params.set('schoolId', filter.schoolId);
    const user = filter.user?.trim();
    if (user) params = params.set('user', user);
    if (filter.from) params = params.set('from', filter.from);
    if (filter.to) params = params.set('to', filter.to);
    if (filter.reported !== undefined) params = params.set('reported', String(filter.reported));
    return this.http.get<Paginated<MonitoredConversation>>(`${this.baseUrl}/monitoring`, {
      params
    });
  }

  /** A conversation's metadata and only its reported answers. */
  getConversation(id: string): Observable<MonitoredConversationDetail> {
    return this.http.get<MonitoredConversationDetail>(
      `${this.baseUrl}/monitoring/${encodeURIComponent(id)}`
    );
  }

  /** Reported answers of the admin's scope, newest first. */
  getReports(filter: ReportFilter): Observable<Paginated<AnswerReport>> {
    let params = pageParams(filter.page, filter.limit);
    if (filter.schoolId) params = params.set('schoolId', filter.schoolId);
    if (filter.reason) params = params.set('reason', filter.reason);
    return this.http.get<Paginated<AnswerReport>>(`${this.baseUrl}/reports`, { params });
  }

  /** A readable message for an error of these calls. */
  errorMessage(error: unknown, fallback: string): string {
    switch (apiErrorStatus(error)) {
      case null:
        return fallback;
      case 0:
        return this.i18n.t('errors.unreachable');
      case 401:
        return this.i18n.t('errors.sessionExpired');
      case 403:
        return this.i18n.t('errors.monitoringForbidden');
      case 404:
        return this.i18n.t('errors.conversationGone');
    }
    const messages = apiErrorMessages(error);
    return messages.length > 0 ? messages.join('. ') : fallback;
  }
}

function pageParams(page: number, limit: number): HttpParams {
  return new HttpParams().set('page', String(page)).set('limit', String(limit));
}
