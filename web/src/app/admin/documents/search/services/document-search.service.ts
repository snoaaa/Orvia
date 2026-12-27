import { HttpClient, HttpParams } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import { Observable } from 'rxjs';
import { environment } from 'src/environments/environment';
import { apiErrorMessages, apiErrorStatus } from '../../shared/api-error.util';
import { PaginatedSearchResults, SearchQuery } from '../models/search.model';

/** Calls the corpus search (#281) for the search page (#282). */
@Injectable({
  providedIn: 'root'
})
export class DocumentSearchService {
  private readonly http = inject(HttpClient);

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
        return 'Unable to reach the API server. Please check that the backend is running.';
      case 400: {
        const messages = apiErrorMessages(error);
        return messages.length > 0 ? messages.join('. ') : 'This search is not valid.';
      }
      case 401:
        return 'Your session has expired. Please sign in again.';
      case 403:
        return 'You are not allowed to search the documents.';
      case 429:
        return 'Too many searches in a short time. Wait a moment and try again.';
      case 503:
      case 504:
        return 'The search service is not available right now. Try again in a moment.';
    }
    return 'The search failed. Try again.';
  }

  /** A readable message for a file that did not open. */
  openError(error: unknown): string {
    switch (apiErrorStatus(error)) {
      case 0:
        return 'Unable to reach the API server. Please check that the backend is running.';
      case 401:
        return 'Your session has expired. Please sign in again.';
      case 403:
      case 404:
        return 'This document is no longer available. Search again to refresh the results.';
    }
    return 'The file could not be loaded.';
  }
}
