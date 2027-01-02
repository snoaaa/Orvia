import { HttpClient, HttpParams } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import { Observable } from 'rxjs';
import { environment } from 'src/environments/environment';
import { I18nService } from '../../../core/i18n/i18n.service';
import { apiErrorMessages, apiErrorStatus, splitFieldMessages } from '../../shared/api-error.util';
import {
  DocumentFormErrors,
  DocumentFormField,
  DocumentListFilter,
  PaginatedDocuments,
  SpaceDocument,
  UpdateDocumentPayload
} from '../models/document.model';

const FORM_FIELDS: readonly DocumentFormField[] = ['title', 'author', 'tags'];

/** Calls the documents API for the document list of a space (#114). */
@Injectable({
  providedIn: 'root'
})
export class SpaceDocumentService {
  private readonly http = inject(HttpClient);
  private readonly i18n = inject(I18nService);
  private readonly baseUrl = `${environment.apiUrl}/documents`;

  /**
   * One page of documents, newest first, with their current version (#111, #112): those of a space, or
   * every document the user may see when `spaceId` is left out.
   */
  getDocuments(filter: DocumentListFilter): Observable<PaginatedDocuments> {
    let params = new HttpParams()
      .set('page', String(filter.page))
      .set('limit', String(filter.limit));
    if (filter.spaceId) params = params.set('spaceId', filter.spaceId);
    const q = filter.q?.trim();
    if (q) params = params.set('q', q);
    const tags = filter.tags?.trim();
    if (tags) params = params.set('tags', tags);
    const statuses = typeof filter.status === 'string' ? [filter.status] : (filter.status ?? []);
    if (statuses.length > 0) params = params.set('status', statuses.join(','));
    if (filter.type) params = params.set('type', filter.type);
    return this.http.get<PaginatedDocuments>(this.baseUrl, { params });
  }

  updateDocument(id: string, payload: UpdateDocumentPayload): Observable<SpaceDocument> {
    return this.http.patch<SpaceDocument>(`${this.baseUrl}/${encodeURIComponent(id)}`, payload);
  }

  /** Soft delete (#108): the document is no longer listed, downloadable or used in answers. */
  deleteDocument(id: string): Observable<unknown> {
    return this.http.delete(`${this.baseUrl}/${encodeURIComponent(id)}`);
  }

  /**
   * The file of the current version, to show in the browser. Fetched with the session's token (the
   * interceptor adds it), which a plain link to `/stream` would not carry.
   */
  getCurrentFile(id: string): Observable<Blob> {
    return this.http.get(`${this.baseUrl}/${encodeURIComponent(id)}/stream`, {
      responseType: 'blob'
    });
  }

  /** Splits an API error of the metadata form into field messages and a message for the form. */
  formErrors(error: unknown): DocumentFormErrors {
    if (apiErrorStatus(error) === 400) {
      const { fields, unmatched } = splitFieldMessages(apiErrorMessages(error), FORM_FIELDS);
      // "Document title cannot be empty" (the service's own check) is about the title too.
      const rest = unmatched.filter((m) => {
        if (fields.title || !/\btit(le|re)\b/i.test(m)) return true;
        fields.title = m;
        return false;
      });
      return { fields, general: rest.length > 0 ? rest.join('. ') : null };
    }
    return { fields: {}, general: this.errorMessage(error, this.i18n.t('errors.documentSaveFailed')) };
  }

  /** A readable message for an error of any documents call. */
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
    }
    const messages = apiErrorMessages(error);
    return messages.length > 0 ? messages.join('. ') : fallback;
  }
}
