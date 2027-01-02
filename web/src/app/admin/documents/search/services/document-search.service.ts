import { HttpClient, HttpParams } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import { Observable } from 'rxjs';
import { environment } from 'src/environments/environment';
import { I18nService } from '../../../core/i18n/i18n.service';
import { apiErrorMessages, apiErrorStatus } from '../../shared/api-error.util';
import { PaginatedSearchResults, SearchQuery } from '../models/search.model';

/** Calls the corpus search (#281) for the search page (#282). */
@Injectable({
  providedIn: 'root'
})
export class DocumentSearchService {
  private readonly http = inject(HttpClient);
  private readonly i18n = inject(I18nService);

  /** Documents with their best passages; the API limits them to what the user may read. */
  search(query: SearchQuery): Observable<PaginatedSearchResults> {
    let params = new HttpParams().set('q', query.q.trim()).set('page', String(query.page));
    for (const key of ['spaceId', 'type', 'language', 'from', 'to'] as const) {
      if (query[key]) params = params.set(key, query[key]);
    }
    return this.http.get<PaginatedSearchResults>(`${environment.apiUrl}/search`, { params });
  }

  /** The file a passage was read in, fetched with the session's token. */
  getFile(documentId: string, versionId: string): Observable<Blob> {
    const path = `${encodeURIComponent(documentId)}/versions/${encodeURIComponent(versionId)}/stream`;
    return this.http.get(`${environment.apiUrl}/documents/${path}`, { responseType: 'blob' });
  }

  /** A readable message for a failed search. */
  searchError(error: unknown): string {
    switch (apiErrorStatus(error)) {
      case 0:
        return this.i18n.t('errors.unreachable');
      case 400: {
        const messages = apiErrorMessages(error);
        return messages.length > 0 ? messages.join('. ') : this.i18n.t('errors.searchInvalid');
      }
      case 401:
        return this.i18n.t('errors.sessionExpired');
      case 403:
        return this.i18n.t('errors.searchForbidden');
      case 429:
        return this.i18n.t('errors.searchTooMany');
      case 503:
      case 504:
        return this.i18n.t('errors.searchUnavailable');
    }
    return this.i18n.t('errors.searchFailed');
  }

  /** A readable message for a file that did not open. */
  openError(error: unknown): string {
    switch (apiErrorStatus(error)) {
      case 0:
        return this.i18n.t('errors.unreachable');
      case 401:
        return this.i18n.t('errors.sessionExpired');
      case 403:
      case 404:
        return this.i18n.t('errors.searchResultGone');
    }
    return this.i18n.t('errors.fileLoadFailed');
  }
}
