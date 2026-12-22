import { HttpClient } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import { Observable } from 'rxjs';
import { environment } from 'src/environments/environment';
import { apiErrorMessages, apiErrorStatus } from '../../shared/api-error.util';
import { DocumentProcessingStatus, RetryResult } from '../models/processing.model';

/** Processing status and retry of a document, for document managers (#118). */
@Injectable({
  providedIn: 'root'
})
export class DocumentProcessingService {
  private readonly http = inject(HttpClient);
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
        return 'Unable to reach the API server. Please check that the backend is running.';
      case 401:
        return 'Your session has expired. Please sign in again.';
      case 403:
        return 'You can only manage the documents of your own school(s).';
      case 404:
        return 'This document no longer exists. It may have been deleted.';
      case 409:
        return 'This document is no longer in error: it may already have been retried.';
    }
    const messages = apiErrorMessages(error);
    return messages.length > 0 ? messages.join('. ') : fallback;
  }
}
