import { HttpClient } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import { Observable } from 'rxjs';
import { environment } from 'src/environments/environment';
import { I18nService } from '../../../core/i18n/i18n.service';
import { apiErrorMessages, apiErrorStatus } from '../../shared/api-error.util';
import { DocumentProcessingStatus, RetryResult } from '../models/processing.model';

/** Processing status and retry of a document, for document managers (#118). */
@Injectable({
  providedIn: 'root'
})
export class DocumentProcessingService {
  private readonly http = inject(HttpClient);
  private readonly i18n = inject(I18nService);
  private readonly baseUrl = `${environment.apiUrl}/documents`;

  /** Status, failure reason and processing steps of the current version (#112). */
  getStatus(documentId: string): Observable<DocumentProcessingStatus> {
    return this.http.get<DocumentProcessingStatus>(
      `${this.baseUrl}/${encodeURIComponent(documentId)}/status`
    );
  }

  /** Puts the failed current version back to `pending` and queues it again (#235). */
  retry(documentId: string): Observable<RetryResult> {
    return this.http.post<RetryResult>(
      `${this.baseUrl}/${encodeURIComponent(documentId)}/retry`,
      {}
    );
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
        return this.i18n.t('errors.documentsForbidden');
      case 404:
        return this.i18n.t('errors.documentGone');
      case 409:
        return this.i18n.t('errors.documentNotInError');
    }
    const messages = apiErrorMessages(error);
    return messages.length > 0 ? messages.join('. ') : fallback;
  }
}
