import { HttpClient, HttpErrorResponse } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import { Observable } from 'rxjs';
import { environment } from 'src/environments/environment';
import { I18nService } from '../../../core/i18n/i18n.service';
import { AccessOptions, AccessRule, AccessTarget } from '../models/document-access.model';
import { apiErrorMessages } from '../../shared/api-error.util';

export type AccessAction = 'load' | 'add' | 'remove';

/**
 * Calls the access APIs of a document (#117): the rules (#109, #110) and the targets it can be published
 * to. Adding uses `POST` and removing uses `DELETE` per rule; `PUT` (replace all) is not needed.
 * The API checks the scope and writes the audit and sync changes.
 */
@Injectable({
  providedIn: 'root'
})
export class DocumentAccessService {
  private readonly http = inject(HttpClient);
  private readonly i18n = inject(I18nService);
  private readonly baseUrl = `${environment.apiUrl}/documents`;

  /** The rules of the document, oldest first. */
  list(documentId: string): Observable<AccessRule[]> {
    return this.http.get<AccessRule[]>(`${this.url(documentId)}/access`);
  }

  /** The school, roles, classes and groups the document can be published to. */
  options(documentId: string): Observable<AccessOptions> {
    return this.http.get<AccessOptions>(`${this.url(documentId)}/access/options`);
  }

  /** Publishes to more targets; answers with all the rules of the document. */
  add(documentId: string, rules: AccessTarget[]): Observable<AccessRule[]> {
    return this.http.post<AccessRule[]>(`${this.url(documentId)}/access`, { rules });
  }

  /** Removes one rule (204). */
  remove(documentId: string, ruleId: string): Observable<void> {
    return this.http.delete<void>(`${this.url(documentId)}/access/${encodeURIComponent(ruleId)}`);
  }

  /** The API's reason (400 target outside the school, 403, 404...), or a readable fallback. */
  errorMessage(error: unknown, action: AccessAction): string {
    if (!(error instanceof HttpErrorResponse)) return this.fallback(action);

    const messages = apiErrorMessages(error);
    if (messages.length > 0) return messages.join('. ');

    switch (error.status) {
      case 0:
        return this.i18n.t('errors.unreachable');
      case 401:
        return this.i18n.t('errors.sessionExpired');
      case 403:
        return this.i18n.t('errors.accessForbidden');
      case 404:
        return this.i18n.t('errors.accessNotFound');
    }
    return this.fallback(action);
  }

  private fallback(action: AccessAction): string {
    switch (action) {
      case 'load':
        return this.i18n.t('errors.accessLoadFailed');
      case 'add':
        return this.i18n.t('errors.accessAddFailed');
      case 'remove':
        return this.i18n.t('errors.accessRemoveFailed');
    }
  }

  private url(documentId: string): string {
    return `${this.baseUrl}/${encodeURIComponent(documentId)}`;
  }
}
